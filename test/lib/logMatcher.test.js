import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { waitForMatch } from '../../lib/logMatcher.js';
import { getEOF } from '../../lib/logTailer.js';

function tempLogFile() {
  const file = path.join(os.tmpdir(), `autotest-logmatcher-${process.pid}-${Math.random().toString(36).slice(2)}.log`);
  fs.writeFileSync(file, '');
  return file;
}

test('waitForMatch passes once all logContains strings appear', async () => {
  const logFile = tempLogFile();
  const fromOffset = getEOF(logFile);
  setTimeout(() => fs.appendFileSync(logFile, 'validation failed: quantity\n'), 50);

  const result = await waitForMatch({
    logFile,
    fromOffset,
    logContains: ['validation failed', 'quantity'],
    timeoutMs: 2000,
    pollIntervalMs: 20,
  });

  assert.equal(result.status, 'pass');
  assert.equal(result.matchedLogLines.length, 1);
});

test('waitForMatch times out (as fail, per runEngine) when logContains never appears', async () => {
  const logFile = tempLogFile();
  const fromOffset = getEOF(logFile);

  const result = await waitForMatch({
    logFile,
    fromOffset,
    logContains: ['never appears'],
    timeoutMs: 200,
    pollIntervalMs: 20,
  });

  assert.equal(result.status, 'timeout');
});

test('waitForMatch fails immediately when logNotContains appears', async () => {
  const logFile = tempLogFile();
  const fromOffset = getEOF(logFile);
  setTimeout(() => fs.appendFileSync(logFile, 'validation failed\n'), 30);

  const result = await waitForMatch({
    logFile,
    fromOffset,
    logNotContains: ['validation failed'],
    timeoutMs: 2000,
    pollIntervalMs: 20,
  });

  assert.equal(result.status, 'fail');
  assert.match(result.reason, /logNotContains matched/);
});

test('waitForMatch passes if logNotContains never appears within timeout', async () => {
  const logFile = tempLogFile();
  const fromOffset = getEOF(logFile);

  const result = await waitForMatch({
    logFile,
    fromOffset,
    logNotContains: ['validation failed'],
    timeoutMs: 150,
    pollIntervalMs: 20,
  });

  assert.equal(result.status, 'pass');
});

test('waitForMatch ignores lines written before fromOffset', async () => {
  const logFile = tempLogFile();
  fs.appendFileSync(logFile, 'validation failed (stale, before request)\n');
  const fromOffset = getEOF(logFile);

  const result = await waitForMatch({
    logFile,
    fromOffset,
    logNotContains: ['validation failed'],
    timeoutMs: 150,
    pollIntervalMs: 20,
  });

  assert.equal(result.status, 'pass');
});

// ---------- asserts: per-needle pass/fail + actual value breakdown ----------

test('waitForMatch: asserts has one passing entry per logContains string, with the matched line as actual', async () => {
  const logFile = tempLogFile();
  const fromOffset = getEOF(logFile);
  setTimeout(() => fs.appendFileSync(logFile, 'validation failed: quantity\n'), 50);

  const result = await waitForMatch({
    logFile,
    fromOffset,
    logContains: ['validation failed', 'quantity'],
    timeoutMs: 2000,
    pollIntervalMs: 20,
  });

  assert.equal(result.asserts.length, 2);
  for (const a of result.asserts) {
    assert.equal(a.type, 'logContains');
    assert.equal(a.status, 'pass');
    assert.equal(a.actual, 'validation failed: quantity');
  }
  assert.deepEqual(result.asserts.map((a) => a.expected).sort(), ['quantity', 'validation failed']);
});

test('waitForMatch: asserts marks a still-missing logContains string as fail with a null actual, on timeout', async () => {
  const logFile = tempLogFile();
  const fromOffset = getEOF(logFile);
  setTimeout(() => fs.appendFileSync(logFile, 'validation failed\n'), 20);

  const result = await waitForMatch({
    logFile,
    fromOffset,
    logContains: ['validation failed', 'never appears'],
    timeoutMs: 150,
    pollIntervalMs: 20,
  });

  assert.equal(result.status, 'timeout');
  const found = result.asserts.find((a) => a.expected === 'validation failed');
  const missing = result.asserts.find((a) => a.expected === 'never appears');
  assert.equal(found.status, 'pass');
  assert.equal(found.actual, 'validation failed');
  assert.equal(missing.status, 'fail');
  assert.equal(missing.actual, null);
});

test('waitForMatch: asserts marks a matched logNotContains string as fail with the offending line as actual', async () => {
  const logFile = tempLogFile();
  const fromOffset = getEOF(logFile);
  setTimeout(() => fs.appendFileSync(logFile, 'validation failed\n'), 30);

  const result = await waitForMatch({
    logFile,
    fromOffset,
    logNotContains: ['validation failed'],
    timeoutMs: 2000,
    pollIntervalMs: 20,
  });

  assert.equal(result.asserts.length, 1);
  assert.equal(result.asserts[0].type, 'logNotContains');
  assert.equal(result.asserts[0].status, 'fail');
  assert.equal(result.asserts[0].actual, 'validation failed');
});

test('waitForMatch: asserts marks a logNotContains string that never appeared as pass with a null actual', async () => {
  const logFile = tempLogFile();
  const fromOffset = getEOF(logFile);

  const result = await waitForMatch({
    logFile,
    fromOffset,
    logNotContains: ['validation failed'],
    timeoutMs: 150,
    pollIntervalMs: 20,
  });

  assert.equal(result.asserts.length, 1);
  assert.equal(result.asserts[0].status, 'pass');
  assert.equal(result.asserts[0].actual, null);
});

test('waitForMatch: asserts is empty when neither logContains nor logNotContains is set', async () => {
  const logFile = tempLogFile();
  const fromOffset = getEOF(logFile);

  const result = await waitForMatch({ logFile, fromOffset, timeoutMs: 50, pollIntervalMs: 20 });

  assert.deepEqual(result.asserts, []);
});
