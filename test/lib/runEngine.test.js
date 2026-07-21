import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runSuite } from '../../lib/runEngine.js';
import { createMockServer } from '../fixtures/mockServer.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const TEMPLATES_DIR = path.join(__dirname, '..', 'fixtures', 'templates');

function tempLogFile() {
  const file = path.join(os.tmpdir(), `autotest-runengine-${process.pid}-${Math.random().toString(36).slice(2)}.log`);
  fs.writeFileSync(file, '');
  return file;
}

async function withMockServer(logFile, fn) {
  const server = createMockServer({ logFile });
  await new Promise((resolve) => server.listen(0, resolve));
  const { port } = server.address();
  try {
    await fn(`http://localhost:${port}`);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

function suiteFor(baseUrl, logFile, scenarios) {
  return { name: 'e2e-test', baseUrl, logFile, defaultTimeoutMs: 2000, scenarios };
}

test('runSuite end-to-end: passes a baseline scenario and a mismatch scenario against a real HTTP+log target', async () => {
  const logFile = tempLogFile();
  await withMockServer(logFile, async (baseUrl) => {
    const suite = suiteFor(baseUrl, logFile, [
      {
        id: 'EX-01',
        description: 'baseline, no mismatch',
        request: { method: 'POST', path: '/example', template: 'example-base.json', overrides: { status: 'baseline' } },
        expect: { assertionCode: "await assert.logNotContains('validation failed', { timeoutMs: 1000 });" },
      },
      {
        id: 'EX-02',
        description: 'status mismatch',
        request: {
          method: 'POST',
          path: '/example',
          template: 'example-base.json',
          overrides: { status: 'mismatch' },
        },
        expect: { assertionCode: "await assert.logContains('validation failed');\nawait assert.logContains('quantity');" },
      },
    ]);

    const results = await runSuite(suite, { templatesDir: TEMPLATES_DIR });

    assert.equal(results.length, 2);
    assert.equal(results[0].status, 'pass');
    assert.equal(results[1].status, 'pass');
    assert.equal(results[1].matchedLogLines.length, 2);
    assert.match(results[1].matchedLogLines[1], /quantity requested=5 actual=3/);
  });
});

test('runSuite end-to-end: fails when a mismatch scenario is expected to be clean but is not', async () => {
  const logFile = tempLogFile();
  await withMockServer(logFile, async (baseUrl) => {
    const suite = suiteFor(baseUrl, logFile, [
      {
        id: 'EX-03',
        description: 'status mismatch, wrongly expected clean',
        request: {
          method: 'POST',
          path: '/example',
          template: 'example-base.json',
          overrides: { status: 'mismatch' },
        },
        expect: { assertionCode: "await assert.logNotContains('validation failed', { timeoutMs: 500 });" },
      },
    ]);

    const results = await runSuite(suite, { templatesDir: TEMPLATES_DIR });
    assert.equal(results[0].status, 'fail');
    assert.match(results[0].reason, /logNotContains/);
    const logAssert = results[0].asserts.find((a) => a.type === 'logNotContains');
    assert.equal(logAssert.status, 'fail');
    assert.match(logAssert.actual, /validation failed/);
  });
});

test('runSuite reports onProgress events for start and done', async () => {
  const logFile = tempLogFile();
  await withMockServer(logFile, async (baseUrl) => {
    const suite = suiteFor(baseUrl, logFile, [
      {
        id: 'EX-01',
        description: 'baseline',
        request: { method: 'POST', path: '/example', template: 'example-base.json', overrides: {} },
        expect: { assertionCode: "await assert.logNotContains('validation failed', { timeoutMs: 500 });" },
      },
    ]);

    const events = [];
    await runSuite(suite, { templatesDir: TEMPLATES_DIR, onProgress: (e) => events.push(e.type) });
    assert.deepEqual(events, ['scenario:start', 'scenario:done']);
  });
});

test('runSuite: inline assertionCode runs against the real request/response and records itemized asserts', async () => {
  const logFile = tempLogFile();
  await withMockServer(logFile, async (baseUrl) => {
    const suite = suiteFor(baseUrl, logFile, [
      {
        id: 'AC-01',
        description: 'inline assertion checks response body',
        request: { method: 'POST', path: '/example', template: 'example-base.json', overrides: { status: 'baseline' } },
        expect: { assertionCode: "assert(response.body.status).toBe('baseline');" },
      },
      {
        id: 'AC-02',
        description: 'inline assertion deliberately fails',
        request: { method: 'POST', path: '/example', template: 'example-base.json', overrides: { status: 'baseline' } },
        expect: { assertionCode: "assert(response.body.status).toBe('wrong-value');" },
      },
      {
        id: 'AC-03',
        description: 'inline assertion throws',
        request: { method: 'POST', path: '/example', template: 'example-base.json', overrides: { status: 'baseline' } },
        expect: { assertionCode: 'throw new Error("boom");' },
      },
      {
        id: 'AC-04',
        description: 'unmigrated old-style return-based code makes no assert() calls',
        request: { method: 'POST', path: '/example', template: 'example-base.json', overrides: { status: 'baseline' } },
        expect: { assertionCode: 'return true;' },
      },
    ]);

    const results = await runSuite(suite, { templatesDir: TEMPLATES_DIR });
    assert.equal(results[0].status, 'pass');
    assert.equal(results[1].status, 'fail');
    assert.match(results[1].reason, /response\.body\.status/);
    assert.equal(results[2].status, 'error');
    assert.match(results[2].reason, /threw: boom/);
    assert.equal(results[3].status, 'error');
    assert.match(results[3].reason, /made no assert/);

    const passAssert = results[0].asserts.find((a) => a.type === 'assert');
    assert.equal(passAssert.status, 'pass');
    assert.equal(passAssert.matcher, 'toBe');
    assert.equal(passAssert.expected, 'baseline');
    assert.equal(passAssert.actual, 'baseline');

    const failAssert = results[1].asserts.find((a) => a.type === 'assert');
    assert.equal(failAssert.status, 'fail');
    assert.equal(failAssert.actual, 'baseline');
    assert.equal(failAssert.expected, 'wrong-value');

    const errorAssert = results[2].asserts.find((a) => a.type === 'error');
    assert.equal(errorAssert.status, 'error');
    assert.match(errorAssert.actual, /threw: boom/);

    assert.deepEqual(results[3].asserts, []);
  });
});

test('runSuite: all checks in a block run despite an earlier failure', async () => {
  const logFile = tempLogFile();
  await withMockServer(logFile, async (baseUrl) => {
    const suite = suiteFor(baseUrl, logFile, [
      {
        id: 'ALL-01',
        description: 'first check fails, second still runs and passes',
        request: { method: 'POST', path: '/example', template: 'example-base.json', overrides: {} },
        expect: { assertionCode: 'assert(1).toBe(2);\nassert(3).toBe(3);' },
      },
    ]);

    const results = await runSuite(suite, { templatesDir: TEMPLATES_DIR });
    assert.equal(results[0].status, 'fail');
    assert.equal(results[0].asserts.length, 2);
    assert.equal(results[0].asserts[0].status, 'fail');
    assert.equal(results[0].asserts[1].status, 'pass');
  });
});

test('runSuite: a thrown error halts remaining checks in the same block', async () => {
  const logFile = tempLogFile();
  await withMockServer(logFile, async (baseUrl) => {
    const suite = suiteFor(baseUrl, logFile, [
      {
        id: 'THROW-01',
        description: 'a bug in the scenario\'s own code halts later checks',
        request: { method: 'POST', path: '/example', template: 'example-base.json', overrides: {} },
        expect: { assertionCode: 'assert(1).toBe(1);\nnonexistentVar.foo;\nassert(2).toBe(2);' },
      },
    ]);

    const results = await runSuite(suite, { templatesDir: TEMPLATES_DIR });
    assert.equal(results[0].status, 'error');
    assert.equal(results[0].asserts.length, 2);
    assert.equal(results[0].asserts[0].type, 'assert');
    assert.equal(results[0].asserts[0].status, 'pass');
    assert.equal(results[0].asserts[1].type, 'error');
  });
});

test('runSuite: negation via .not', async () => {
  const logFile = tempLogFile();
  await withMockServer(logFile, async (baseUrl) => {
    const suite = suiteFor(baseUrl, logFile, [
      {
        id: 'NOT-01',
        description: 'not.toBe passes when values differ',
        request: { method: 'POST', path: '/example', template: 'example-base.json', overrides: {} },
        expect: { assertionCode: 'assert(response.status).not.toBe(500);' },
      },
      {
        id: 'NOT-02',
        description: 'not.toBe fails when values match',
        request: { method: 'POST', path: '/example', template: 'example-base.json', overrides: {} },
        expect: { assertionCode: 'assert(response.status).not.toBe(200);' },
      },
    ]);

    const results = await runSuite(suite, { templatesDir: TEMPLATES_DIR });
    assert.equal(results[0].status, 'pass');
    assert.equal(results[1].status, 'fail');
    const notAssert = results[1].asserts.find((a) => a.type === 'assert');
    assert.equal(notAssert.negated, true);
  });
});

test('runSuite: two independent log-check calls do not require chronological call order', async () => {
  const logFile = tempLogFile();
  await withMockServer(logFile, async (baseUrl) => {
    const suite = suiteFor(baseUrl, logFile, [
      {
        id: 'ORDER-01',
        description: 'checks "quantity" (2nd line) before "scenario status" (1st line) — both still pass',
        request: {
          method: 'POST',
          path: '/example',
          template: 'example-base.json',
          overrides: { status: 'mismatch' },
        },
        expect: {
          assertionCode: "await assert.logContains('quantity');\nawait assert.logContains('scenario status');",
        },
      },
    ]);

    const results = await runSuite(suite, { templatesDir: TEMPLATES_DIR });
    assert.equal(results[0].status, 'pass');
    assert.equal(results[0].asserts.every((a) => a.status === 'pass'), true);
  });
});

test('runSuite: inline assertionCode can call a suite-level shared assertion via await shared.<name>()', async () => {
  const logFile = tempLogFile();
  await withMockServer(logFile, async (baseUrl) => {
    const suite = suiteFor(baseUrl, logFile, [
      {
        id: 'AR-01',
        description: 'calls a shared assertion from inline code',
        request: { method: 'POST', path: '/example', template: 'example-base.json', overrides: { status: 'baseline' } },
        expect: { assertionCode: 'await shared.checkBaselineStatus(request, response, matchedLogLines);' },
      },
      {
        id: 'AR-02',
        description: 'combines a shared assertion with its own extra check',
        request: { method: 'POST', path: '/example', template: 'example-base.json', overrides: { status: 'baseline' } },
        expect: {
          assertionCode:
            'await shared.checkBaselineStatus(request, response, matchedLogLines);\nassert(response.status).toBe(200);',
        },
      },
    ]);
    suite.sharedAssertions = { checkBaselineStatus: "assert(response.body.status).toBe('baseline');" };

    const results = await runSuite(suite, { templatesDir: TEMPLATES_DIR });
    assert.equal(results[0].status, 'pass');
    assert.equal(results[1].status, 'pass');

    const sharedAssert = results[0].asserts.find((a) => a.source === 'shared:checkBaselineStatus');
    assert.ok(sharedAssert, 'expected an asserts entry tagged with the shared assertion name');
    assert.equal(sharedAssert.status, 'pass');

    assert.equal(results[1].asserts.length, 2);
    assert.equal(results[1].asserts[0].source, 'shared:checkBaselineStatus');
    assert.equal(results[1].asserts[1].source, 'inline');
  });
});

test('runSuite filter selects a subset of scenarios by id glob', async () => {
  const logFile = tempLogFile();
  await withMockServer(logFile, async (baseUrl) => {
    const scenario = (id) => ({
      id,
      description: id,
      request: { method: 'POST', path: '/example', template: 'example-base.json', overrides: {} },
      expect: { assertionCode: "await assert.logNotContains('validation failed', { timeoutMs: 500 });" },
    });
    const suite = suiteFor(baseUrl, logFile, [scenario('SC-01'), scenario('SC-02'), scenario('OTHER-02')]);

    const results = await runSuite(suite, { templatesDir: TEMPLATES_DIR, filter: 'SC-*' });
    assert.deepEqual(results.map((r) => r.id), ['SC-01', 'SC-02']);
  });
});

// ---------- Multi-step / dependsOn / skip / capture (phase 9) ----------

test('runSuite: multi-step scenario captures a value and passes it to a later step via ${vars.name}', async () => {
  const logFile = tempLogFile();
  await withMockServer(logFile, async (baseUrl) => {
    const suite = suiteFor(baseUrl, logFile, [
      {
        id: 'MS-01',
        description: 'two-step scenario chaining a captured value',
        steps: [
          {
            name: 'first',
            request: { method: 'POST', path: '/example', template: 'example-base.json', overrides: { status: 'baseline' } },
            expect: {},
            capture: { capturedStatus: 'response.body.status' },
          },
          {
            name: 'second',
            request: {
              method: 'POST',
              path: '/example',
              template: 'example-base.json',
              overrides: { status: '${vars.capturedStatus}' },
            },
            expect: { assertionCode: "assert(response.body.status).toBe('baseline');" },
          },
        ],
      },
    ]);

    const results = await runSuite(suite, { templatesDir: TEMPLATES_DIR });
    assert.equal(results[0].status, 'pass');
    assert.equal(results[0].steps.length, 2);
    assert.equal(results[0].steps[0].name, 'first');
    assert.equal(results[0].steps[1].name, 'second');
    assert.equal(results[0].steps[1].request.body.status, 'baseline');
  });
});

test('runSuite: multi-step scenario stops after a failing step — later steps do not run', async () => {
  const logFile = tempLogFile();
  await withMockServer(logFile, async (baseUrl) => {
    const suite = suiteFor(baseUrl, logFile, [
      {
        id: 'MS-02',
        description: 'first step fails, second must not run',
        steps: [
          {
            name: 'first',
            request: {
              method: 'POST',
              path: '/example',
              template: 'example-base.json',
              overrides: { status: 'mismatch' },
            },
            expect: { assertionCode: "await assert.logNotContains('validation failed', { timeoutMs: 300 });" },
          },
          {
            name: 'second',
            request: { method: 'POST', path: '/example', template: 'example-base.json', overrides: {} },
            expect: {},
          },
        ],
      },
    ]);

    const results = await runSuite(suite, { templatesDir: TEMPLATES_DIR });
    assert.equal(results[0].status, 'fail');
    assert.equal(results[0].steps.length, 1);
  });
});

test('runSuite: a scenario is skipped when a dependency did not pass', async () => {
  const logFile = tempLogFile();
  await withMockServer(logFile, async (baseUrl) => {
    const suite = suiteFor(baseUrl, logFile, [
      {
        id: 'DEP-01',
        description: 'deliberately fails',
        request: {
          method: 'POST',
          path: '/example',
          template: 'example-base.json',
          overrides: { status: 'mismatch' },
        },
        expect: { assertionCode: "await assert.logNotContains('validation failed', { timeoutMs: 300 });" },
      },
      {
        id: 'DEP-02',
        description: 'depends on DEP-01',
        dependsOn: ['DEP-01'],
        request: { method: 'POST', path: '/example', template: 'example-base.json', overrides: {} },
        expect: {},
      },
    ]);

    const results = await runSuite(suite, { templatesDir: TEMPLATES_DIR });
    const dep01 = results.find((r) => r.id === 'DEP-01');
    const dep02 = results.find((r) => r.id === 'DEP-02');
    assert.equal(dep01.status, 'fail');
    assert.equal(dep02.status, 'skipped');
    assert.match(dep02.reason, /dependency "DEP-01" did not pass/);
  });
});

test('runSuite: skip:true scenario never sends a request', async () => {
  const logFile = tempLogFile();
  await withMockServer(logFile, async (baseUrl) => {
    const suite = suiteFor(baseUrl, logFile, [
      {
        id: 'SKIP-01',
        description: 'manually skipped',
        skip: true,
        request: { method: 'POST', path: '/example', template: 'example-base.json', overrides: {} },
        expect: {},
      },
    ]);

    const results = await runSuite(suite, { templatesDir: TEMPLATES_DIR });
    assert.equal(results[0].status, 'skipped');
    assert.equal(results[0].reason, 'manually skipped');
    assert.equal(results[0].steps.length, 0);
    assert.equal(fs.readFileSync(logFile, 'utf8'), ''); // confirms no request was ever sent
  });
});

test('runSuite filter auto-includes transitive dependencies of the filtered-in set', async () => {
  const logFile = tempLogFile();
  await withMockServer(logFile, async (baseUrl) => {
    const scenario = (id, dependsOn) => ({
      id,
      description: id,
      ...(dependsOn ? { dependsOn } : {}),
      request: { method: 'POST', path: '/example', template: 'example-base.json', overrides: {} },
      expect: {},
    });
    const suite = suiteFor(baseUrl, logFile, [
      scenario('DEPA-01'),
      scenario('DEPA-02', ['DEPA-01']),
      scenario('OTHER-01'),
    ]);

    const results = await runSuite(suite, { templatesDir: TEMPLATES_DIR, filter: 'DEPA-02' });
    assert.deepEqual(results.map((r) => r.id), ['DEPA-01', 'DEPA-02']);
    assert.equal(results[0].status, 'pass');
    assert.equal(results[1].status, 'pass');
  });
});
