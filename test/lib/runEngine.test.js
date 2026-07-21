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
        expect: { logNotContains: ['validation failed'], timeoutMs: 1000 },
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
        expect: { logContains: ['validation failed', 'quantity'] },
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
        expect: { logNotContains: ['validation failed'], timeoutMs: 500 },
      },
    ]);

    const results = await runSuite(suite, { templatesDir: TEMPLATES_DIR });
    assert.equal(results[0].status, 'fail');
    assert.match(results[0].reason, /logNotContains matched/);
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
        expect: { logNotContains: ['validation failed'], timeoutMs: 500 },
      },
    ]);

    const events = [];
    await runSuite(suite, { templatesDir: TEMPLATES_DIR, onProgress: (e) => events.push(e.type) });
    assert.deepEqual(events, ['scenario:start', 'scenario:done']);
  });
});

test('runSuite: inline assertionCode runs against the real request/response and can fail a scenario', async () => {
  const logFile = tempLogFile();
  await withMockServer(logFile, async (baseUrl) => {
    const suite = suiteFor(baseUrl, logFile, [
      {
        id: 'AC-01',
        description: 'inline assertion checks response body',
        request: { method: 'POST', path: '/example', template: 'example-base.json', overrides: { status: 'baseline' } },
        expect: { timeoutMs: 500, assertionCode: 'return response.body.status === "baseline";' },
      },
      {
        id: 'AC-02',
        description: 'inline assertion deliberately fails',
        request: { method: 'POST', path: '/example', template: 'example-base.json', overrides: { status: 'baseline' } },
        expect: { timeoutMs: 500, assertionCode: 'return response.body.status === "wrong-value";' },
      },
      {
        id: 'AC-03',
        description: 'inline assertion throws',
        request: { method: 'POST', path: '/example', template: 'example-base.json', overrides: { status: 'baseline' } },
        expect: { timeoutMs: 500, assertionCode: 'throw new Error("boom");' },
      },
    ]);

    const results = await runSuite(suite, { templatesDir: TEMPLATES_DIR });
    assert.equal(results[0].status, 'pass');
    assert.equal(results[1].status, 'fail');
    assert.match(results[1].reason, /assertion returned false/);
    assert.equal(results[2].status, 'error');
    assert.match(results[2].reason, /assertion threw: boom/);

    const passAssert = results[0].asserts.find((a) => a.type === 'assertionCode');
    assert.equal(passAssert.status, 'pass');
    assert.equal(passAssert.expected, true);
    assert.equal(passAssert.actual, true);

    const failAssert = results[1].asserts.find((a) => a.type === 'assertionCode');
    assert.equal(failAssert.status, 'fail');
    assert.equal(failAssert.actual, false);

    const errorAssert = results[2].asserts.find((a) => a.type === 'assertionCode');
    assert.equal(errorAssert.status, 'error');
    assert.match(errorAssert.actual, /threw: boom/);
  });
});

test('runSuite: inline assertionCode can call a suite-level shared assertion via shared.<name>()', async () => {
  const logFile = tempLogFile();
  await withMockServer(logFile, async (baseUrl) => {
    const suite = suiteFor(baseUrl, logFile, [
      {
        id: 'AR-01',
        description: 'calls a shared assertion from inline code',
        request: { method: 'POST', path: '/example', template: 'example-base.json', overrides: { status: 'baseline' } },
        expect: { timeoutMs: 500, assertionCode: 'return shared.checkBaselineStatus(request, response, matchedLogLines);' },
      },
      {
        id: 'AR-02',
        description: 'combines a shared assertion with its own extra check',
        request: { method: 'POST', path: '/example', template: 'example-base.json', overrides: { status: 'baseline' } },
        expect: {
          timeoutMs: 500,
          assertionCode: 'return shared.checkBaselineStatus(request, response, matchedLogLines) && response.status === 200;',
        },
      },
    ]);
    suite.sharedAssertions = { checkBaselineStatus: 'return response.body.status === "baseline";' };

    const results = await runSuite(suite, { templatesDir: TEMPLATES_DIR });
    assert.equal(results[0].status, 'pass');
    assert.equal(results[1].status, 'pass');
  });
});

test('runSuite filter selects a subset of scenarios by id glob', async () => {
  const logFile = tempLogFile();
  await withMockServer(logFile, async (baseUrl) => {
    const scenario = (id) => ({
      id,
      description: id,
      request: { method: 'POST', path: '/example', template: 'example-base.json', overrides: {} },
      expect: { logNotContains: ['validation failed'], timeoutMs: 500 },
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
            expect: { timeoutMs: 500 },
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
            expect: { timeoutMs: 500, assertionCode: 'return response.body.status === "baseline";' },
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
            expect: { logNotContains: ['validation failed'], timeoutMs: 300 },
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
        expect: { logNotContains: ['validation failed'], timeoutMs: 300 },
      },
      {
        id: 'DEP-02',
        description: 'depends on DEP-01',
        dependsOn: ['DEP-01'],
        request: { method: 'POST', path: '/example', template: 'example-base.json', overrides: {} },
        expect: { timeoutMs: 300 },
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
        expect: { timeoutMs: 300 },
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
      expect: { timeoutMs: 300 },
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
