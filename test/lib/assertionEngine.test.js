import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createAssert, deepEqual, injectAssertLabels } from '../../lib/assertionEngine.js';

function tempLogFile() {
  const file = path.join(os.tmpdir(), `autotest-assertionengine-${process.pid}-${Math.random().toString(36).slice(2)}.log`);
  fs.writeFileSync(file, '');
  return file;
}

function appendLine(file, line) {
  fs.appendFileSync(file, `${line}\n`);
}

function newAssert(overrides = {}) {
  const recorder = [];
  const matchedLogLines = [];
  const assertFn = createAssert({
    recorder,
    source: 'inline',
    logFile: overrides.logFile ?? tempLogFile(),
    fromOffset: overrides.fromOffset ?? 0,
    defaultTimeoutMs: overrides.defaultTimeoutMs ?? 300,
    matchedLogLines,
  });
  return { assertFn, recorder, matchedLogLines };
}

// ---------- deepEqual ----------

test('deepEqual: primitives via Object.is', () => {
  assert.equal(deepEqual(1, 1), true);
  assert.equal(deepEqual(1, 2), false);
  assert.equal(deepEqual(NaN, NaN), true);
  assert.equal(deepEqual('a', 'a'), true);
});

test('deepEqual: nested objects and arrays regardless of key order', () => {
  assert.equal(deepEqual({ a: 1, b: { c: [1, 2, 3] } }, { b: { c: [1, 2, 3] }, a: 1 }), true);
  assert.equal(deepEqual({ a: 1 }, { a: 2 }), false);
  assert.equal(deepEqual([1, 2], [1, 2, 3]), false);
  assert.equal(deepEqual({ a: 1 }, [1]), false);
});

// ---------- matchers ----------

test('assert(...).toBe: strict equality, pass and fail', () => {
  const { assertFn, recorder } = newAssert();
  assertFn(200).toBe(200);
  assertFn(200).toBe(404);
  assert.equal(recorder[0].status, 'pass');
  assert.equal(recorder[1].status, 'fail');
  assert.equal(recorder[1].expected, 404);
  assert.equal(recorder[1].actual, 200);
});

test('assert(...).toEqual: deep equality on objects/arrays', () => {
  const { assertFn, recorder } = newAssert();
  assertFn({ id: 1, tags: ['a', 'b'] }).toEqual({ tags: ['a', 'b'], id: 1 });
  assertFn({ id: 1 }).toEqual({ id: 2 });
  assert.equal(recorder[0].status, 'pass');
  assert.equal(recorder[1].status, 'fail');
});

test('assert(...).toContain / toHaveLength / toBeDefined / toBeUndefined / toBeNull', () => {
  const { assertFn, recorder } = newAssert();
  assertFn('hello world').toContain('world');
  assertFn([1, 2, 3]).toHaveLength(3);
  assertFn(undefined).toBeDefined();
  assertFn(undefined).toBeUndefined();
  assertFn(null).toBeNull();
  assert.deepEqual(recorder.map((a) => a.status), ['pass', 'pass', 'fail', 'pass', 'pass']);
});

test('assert(...).toBeTruthy / toBeFalsy / comparison matchers', () => {
  const { assertFn, recorder } = newAssert();
  assertFn(1).toBeTruthy();
  assertFn(0).toBeFalsy();
  assertFn(5).toBeGreaterThan(3);
  assertFn(5).toBeGreaterThanOrEqual(5);
  assertFn(5).toBeLessThan(3);
  assert.deepEqual(recorder.map((a) => a.status), ['pass', 'pass', 'pass', 'pass', 'fail']);
});

test('assert(...).toMatch and toBeOneOf', () => {
  const { assertFn, recorder } = newAssert();
  assertFn('hello-123').toMatch(/^hello-\d+$/);
  assertFn('nope').toMatch(/^hello-\d+$/);
  assertFn('b').toBeOneOf(['a', 'b', 'c']);
  assertFn('z').toBeOneOf(['a', 'b', 'c']);
  assert.deepEqual(recorder.map((a) => a.status), ['pass', 'fail', 'pass', 'fail']);
});

test('assert(...).not negates any matcher', () => {
  const { assertFn, recorder } = newAssert();
  assertFn(200).not.toBe(500);
  assertFn(200).not.toBe(200);
  assert.equal(recorder[0].status, 'pass');
  assert.equal(recorder[0].negated, true);
  assert.equal(recorder[1].status, 'fail');
});

test('assert(value, label) records the label as description', () => {
  const { assertFn, recorder } = newAssert();
  assertFn(200, 'status code').toBe(200);
  assert.equal(recorder[0].description, 'status code');
});

test('chained matcher calls on the same assert(...) result all record independently', () => {
  const { assertFn, recorder } = newAssert();
  assertFn(5).toBeGreaterThan(0).toBeLessThan(10);
  assert.equal(recorder.length, 2);
  assert.equal(recorder[0].status, 'pass');
  assert.equal(recorder[1].status, 'pass');
});

test('a matcher throwing (bug in caller code) records an error entry and rethrows', () => {
  const { assertFn, recorder } = newAssert();
  assert.throws(() => assertFn('x').toMatch('['), /Invalid regular expression/); // malformed regex source
  assert.equal(recorder.length, 1);
  assert.equal(recorder[0].type, 'error');
  assert.equal(recorder[0].status, 'error');
  assert.match(recorder[0].actual, /threw:/);
});

// ---------- all-checks-run-despite-earlier-failure (the core contract) ----------

test('multiple independent assert(...) calls all run even after an earlier one fails', () => {
  const { assertFn, recorder } = newAssert();
  assertFn(1).toBe(2);
  assertFn(3).toBe(3);
  assert.equal(recorder.length, 2);
  assert.equal(recorder[0].status, 'fail');
  assert.equal(recorder[1].status, 'pass');
});

// ---------- log checks: pollForNeedle via assert.logContains/logNotContains ----------

test('assert.logContains resolves as soon as a matching line is written, tagging matchedLogLines', async () => {
  const logFile = tempLogFile();
  const { assertFn, recorder, matchedLogLines } = newAssert({ logFile, defaultTimeoutMs: 1000 });
  appendLine(logFile, 'order created: id=42');

  const found = await assertFn.logContains('order created');
  assert.equal(found, true);
  assert.equal(recorder[0].type, 'logContains');
  assert.equal(recorder[0].status, 'pass');
  assert.match(recorder[0].actual, /order created: id=42/);
  assert.equal(matchedLogLines.length, 1);
});

test('assert.logContains fails after timing out when the needle never appears', async () => {
  const logFile = tempLogFile();
  const { assertFn, recorder } = newAssert({ logFile, defaultTimeoutMs: 150 });
  const found = await assertFn.logContains('never happens');
  assert.equal(found, false);
  assert.equal(recorder[0].status, 'fail');
  assert.equal(recorder[0].actual, null);
});

test('a per-call { timeoutMs } option overrides the suite-level default passed to createAssert', async () => {
  const logFile = tempLogFile();
  // A generous default (would normally make this test slow) — the per-call override below is what
  // actually governs how long this specific check waits, proving the override takes effect.
  const { assertFn, recorder } = newAssert({ logFile, defaultTimeoutMs: 5000 });
  const start = Date.now();
  const found = await assertFn.logContains('never happens', { timeoutMs: 150 });
  const elapsed = Date.now() - start;
  assert.equal(found, false);
  assert.equal(recorder[0].status, 'fail');
  assert.ok(elapsed < 1000, `expected the 150ms per-call override to govern, took ${elapsed}ms`);
});

test('assert.logNotContains passes when the forbidden string never appears within the timeout', async () => {
  const logFile = tempLogFile();
  const { assertFn, recorder } = newAssert({ logFile, defaultTimeoutMs: 150 });
  const ok = await assertFn.logNotContains('ERROR');
  assert.equal(ok, true);
  assert.equal(recorder[0].status, 'pass');
});

test('assert.logNotContains fails as soon as the forbidden string appears', async () => {
  const logFile = tempLogFile();
  const { assertFn, recorder } = newAssert({ logFile, defaultTimeoutMs: 1000 });
  appendLine(logFile, 'ERROR: something broke');
  const ok = await assertFn.logNotContains('ERROR');
  assert.equal(ok, false);
  assert.equal(recorder[0].status, 'fail');
});

test('log checks ignore content written before fromOffset', async () => {
  const logFile = tempLogFile();
  appendLine(logFile, 'stale line from a previous request: order created');
  const fromOffset = fs.statSync(logFile).size;
  const { assertFn, recorder } = newAssert({ logFile, fromOffset, defaultTimeoutMs: 150 });

  const found = await assertFn.logContains('order created');
  assert.equal(found, false, 'must not match content written before this step\'s fromOffset');
  assert.equal(recorder[0].status, 'fail');
});

test('assert.logContainsAny passes if any of several needles appears, recording exactly one entry', async () => {
  const logFile = tempLogFile();
  const { assertFn, recorder } = newAssert({ logFile, defaultTimeoutMs: 1000 });
  appendLine(logFile, 'order already existed: id=7');

  const matched = await assertFn.logContainsAny(['order created', 'order already existed']);
  assert.equal(matched, 'order already existed');
  assert.equal(recorder.length, 1);
  assert.equal(recorder[0].status, 'pass');
  assert.deepEqual(recorder[0].expected, ['order created', 'order already existed']);
});

test('assert.logContainsAny fails (one entry) when none of the needles appear within the timeout', async () => {
  const logFile = tempLogFile();
  const { assertFn, recorder } = newAssert({ logFile, defaultTimeoutMs: 150 });
  const matched = await assertFn.logContainsAny(['A', 'B']);
  assert.equal(matched, null);
  assert.equal(recorder.length, 1);
  assert.equal(recorder[0].status, 'fail');
});

test('a custom label option overrides the default log-check Check-column text', async () => {
  const logFile = tempLogFile();
  const { assertFn, recorder } = newAssert({ logFile, defaultTimeoutMs: 150 });
  await assertFn.logContains('never appears', { label: 'custom label' });
  assert.equal(recorder[0].description, 'custom label');
});

test('two independent log-check calls do not require chronological log order (no shared advancing cursor)', async () => {
  const logFile = tempLogFile();
  const { assertFn, recorder } = newAssert({ logFile, defaultTimeoutMs: 1000 });
  appendLine(logFile, 'first: A');
  appendLine(logFile, 'second: B');

  // Deliberately check for B's content before A's — an advancing shared cursor design would make
  // the second call fail here (already scrolled past "first: A"); independent fixed-offset polling
  // must not.
  const foundB = await assertFn.logContains('second: B');
  const foundA = await assertFn.logContains('first: A');
  assert.equal(foundB, true);
  assert.equal(foundA, true);
  assert.deepEqual(recorder.map((a) => a.status), ['pass', 'pass']);
});

test('a timed-out (unmatched) log call does not consume content a later independent call still needs', async () => {
  const logFile = tempLogFile();
  const { assertFn, recorder } = newAssert({ logFile, defaultTimeoutMs: 150 });
  appendLine(logFile, 'order created: id=1');

  const foundMissing = await assertFn.logContains('this needle never appears');
  const foundReal = await assertFn.logContains('order created');
  assert.equal(foundMissing, false);
  assert.equal(foundReal, true, 'the earlier timed-out call must not have consumed this content');
  assert.deepEqual(recorder.map((a) => a.status), ['fail', 'pass']);
});

// ---------- source tagging (shared-assertion distinguishability) ----------

test('createAssert tags every recorded entry with the given source', () => {
  const recorder = [];
  const matchedLogLines = [];
  const assertFn = createAssert({
    recorder,
    source: 'shared:checkBaselineStatus',
    logFile: tempLogFile(),
    fromOffset: 0,
    defaultTimeoutMs: 300,
    matchedLogLines,
  });
  assertFn(1).toBe(1);
  assert.equal(recorder[0].source, 'shared:checkBaselineStatus');
});

// ---------- injectAssertLabels (auto-labeling the Check column from source text) ----------

test('injectAssertLabels adds a source-text label to a bare, single-argument assert(...) call', () => {
  const out = injectAssertLabels("assert(response.status).toBe(200);");
  assert.equal(out, 'assert(response.status, "response.status").toBe(200);');
});

test('injectAssertLabels leaves an already-labeled assert(...) call untouched', () => {
  const code = "assert(response.status, 'status code').toBe(200);";
  assert.equal(injectAssertLabels(code), code);
});

test('injectAssertLabels does not touch assert.logContains/logNotContains', () => {
  const code = "await assert.logContains('order created');\nawait assert.logNotContains('ERROR');";
  assert.equal(injectAssertLabels(code), code);
});

test('injectAssertLabels treats a nested call with its own commas as one argument', () => {
  const out = injectAssertLabels('assert(foo(a, b)).toBe(1);');
  assert.equal(out, 'assert(foo(a, b), "foo(a, b)").toBe(1);');
});

test('injectAssertLabels is not confused by commas or parens inside string arguments', () => {
  const out = injectAssertLabels('assert("a,b(c)").toBe("a,b(c)");');
  assert.equal(out, 'assert("a,b(c)", "\\"a,b(c)\\"").toBe("a,b(c)");');
});

test('injectAssertLabels handles multiple independent assert(...) calls in one block', () => {
  const out = injectAssertLabels('assert(response.status).toBe(200);\nassert(response.body.id).toBe(1);');
  assert.equal(
    out,
    'assert(response.status, "response.status").toBe(200);\nassert(response.body.id, "response.body.id").toBe(1);'
  );
});

test('injectAssertLabels does not rewrite "assert(" mentioned inside a comment', () => {
  const code = '// assert(foo).toBe(1) is just an example in this comment\nassert(response.status).toBe(200);';
  const out = injectAssertLabels(code);
  assert.ok(out.startsWith('// assert(foo).toBe(1)'));
  assert.ok(out.includes('assert(response.status, "response.status").toBe(200);'));
});

test('injectAssertLabels round-trips through the real engine end to end', () => {
  const recorder = [];
  const assertFn = createAssert({
    recorder,
    source: 'inline',
    logFile: tempLogFile(),
    fromOffset: 0,
    defaultTimeoutMs: 300,
    matchedLogLines: [],
  });
  const code = injectAssertLabels('assert(response.status).toBe(200);');
  const fn = new Function('response', 'assert', `return (() => {\n${code}\n})();`);
  fn({ status: 200 }, assertFn);
  assert.equal(recorder[0].description, 'response.status');
});
