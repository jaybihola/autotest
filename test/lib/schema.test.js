import { test } from 'node:test';
import assert from 'node:assert/strict';
import { validateSuite, validateSuiteMeta, validateScenario } from '../../lib/schema.js';

function validScenario(overrides = {}) {
  return {
    id: 'SC-01',
    description: 'Exact mirror, no mismatch',
    request: {
      method: 'POST',
      path: '/orders',
      template: 'order-base.json',
      overrides: { status: 'baseline' },
    },
    expect: {
      assertionCode: "await assert.logNotContains('validation failed', { timeoutMs: 3000 });",
    },
    ...overrides,
  };
}

function validSuite(scenarios = [validScenario()]) {
  return {
    name: 'demo-suite',
    baseUrl: 'http://localhost:5000',
    logFile: '/tmp/console-output.log',
    defaultTimeoutMs: 5000,
    scenarios,
  };
}

test('validateSuite accepts a well-formed suite', () => {
  assert.deepEqual(validateSuite(validSuite()), []);
});

test('validateSuite rejects missing top-level fields', () => {
  const errors = validateSuite({ scenarios: [] });
  assert.ok(errors.some((e) => e.includes('"name"')));
  assert.ok(errors.some((e) => e.includes('"baseUrl"')));
  assert.ok(errors.some((e) => e.includes('"logFile"')));
});

test('validateSuite rejects duplicate scenario ids', () => {
  const errors = validateSuite(validSuite([validScenario(), validScenario()]));
  assert.ok(errors.some((e) => e.includes('duplicate scenario id "SC-01"')));
});

test('validateScenario accepts a setup-only scenario with no assertion mechanism', () => {
  // e.g. a scenario that only exists to establish state (session, order) another scenario needs —
  // fires its request, checks nothing. Valid on purpose; the UI is what flags it as "setup".
  const scenario = validScenario({ expect: {} });
  assert.deepEqual(validateScenario(scenario, 0), []);
});

test('validateScenario rejects the retired per-step timeoutMs field', () => {
  const scenario = validScenario({ expect: { timeoutMs: 3000 } });
  const errors = validateScenario(scenario, 0);
  assert.ok(errors.some((e) => e.includes('no longer supported') && e.includes('defaultTimeoutMs')));
});

test('validateScenario accepts assertionCode-only expect', () => {
  const scenario = validScenario({ expect: { assertionCode: 'assert(response.status).toBe(200);' } });
  assert.deepEqual(validateScenario(scenario, 0), []);
});

test('validateScenario rejects the retired logContains/logNotContains fields', () => {
  const scenario = validScenario({ expect: { logContains: ['done'] } });
  const errors = validateScenario(scenario, 0);
  assert.ok(errors.some((e) => e.includes('no longer supported') && e.includes('assert.logContains')));
});

test('validateScenario rejects logNotContains too', () => {
  const scenario = validScenario({ expect: { logNotContains: ['error'] } });
  const errors = validateScenario(scenario, 0);
  assert.ok(errors.some((e) => e.includes('no longer supported')));
});

test('validateSuite accepts sharedAssertions as a string map', () => {
  const suite = validSuite();
  suite.sharedAssertions = { checkBothBounds: 'return true;' };
  assert.deepEqual(validateSuite(suite), []);
});

test('validateSuite rejects a non-string-map sharedAssertions', () => {
  const suite = validSuite();
  suite.sharedAssertions = { checkBothBounds: 123 };
  const errors = validateSuite(suite);
  assert.ok(errors.some((e) => e.includes('"sharedAssertions"')));
});

test('validateScenario rejects a non-object request', () => {
  const scenario = validScenario({ request: 'not-an-object' });
  const errors = validateScenario(scenario, 0);
  assert.ok(errors.some((e) => e.includes('"request" must be an object')));
});

// ---------- Multi-step / dependsOn / skip / capture (phase 9) ----------

function stepScenario(overrides = {}) {
  return {
    id: 'MS-01',
    description: 'two-step scenario',
    steps: [
      {
        name: 'first',
        request: { method: 'POST', path: '/example', template: 'example-base.json', overrides: {} },
        expect: {},
        capture: { token: 'response.body.token' },
      },
      {
        name: 'second',
        request: { method: 'POST', path: '/example', template: 'example-base.json', overrides: { status: '${vars.token}' } },
        expect: { assertionCode: "await assert.logContains('done');" },
      },
    ],
    ...overrides,
  };
}

test('validateScenario accepts a well-formed multi-step scenario', () => {
  assert.deepEqual(validateScenario(stepScenario(), 0), []);
});

test('validateScenario rejects a scenario with both "steps" and top-level "request"', () => {
  const scenario = stepScenario({ request: validScenario().request });
  const errors = validateScenario(scenario, 0);
  assert.ok(errors.some((e) => e.includes('not both')));
});

test('validateScenario rejects an empty "steps" array', () => {
  const errors = validateScenario(stepScenario({ steps: [] }), 0);
  assert.ok(errors.some((e) => e.includes('"steps" must be a non-empty array')));
});

test('validateScenario rejects a step missing "request"', () => {
  const scenario = stepScenario();
  delete scenario.steps[0].request;
  const errors = validateScenario(scenario, 0);
  assert.ok(errors.some((e) => e.includes('steps[0].request: must be an object')));
});

test('validateScenario rejects a non-string-map "capture"', () => {
  const scenario = stepScenario();
  scenario.steps[0].capture = { token: 123 };
  const errors = validateScenario(scenario, 0);
  assert.ok(errors.some((e) => e.includes('"capture"')));
});

test('validateScenario rejects a non-array "dependsOn"', () => {
  const errors = validateScenario(validScenario({ dependsOn: 'SC-01' }), 0);
  assert.ok(errors.some((e) => e.includes('"dependsOn"')));
});

test('validateScenario rejects a non-boolean "skip"', () => {
  const errors = validateScenario(validScenario({ skip: 'yes' }), 0);
  assert.ok(errors.some((e) => e.includes('"skip" must be a boolean')));
});

test('validateSuite rejects a dependsOn referencing an unknown scenario id', () => {
  const suite = validSuite([validScenario({ dependsOn: ['NOPE-01'] })]);
  const errors = validateSuite(suite);
  assert.ok(errors.some((e) => e.includes('unknown scenario id "NOPE-01"')));
});

test('validateSuite rejects a dependsOn cycle', () => {
  const a = validScenario({ id: 'A', dependsOn: ['B'] });
  const b = validScenario({ id: 'B', dependsOn: ['A'] });
  const errors = validateSuite(validSuite([a, b]));
  assert.ok(errors.some((e) => e.includes('dependsOn cycle')));
});

test('validateSuite accepts a valid dependsOn chain with no cycle', () => {
  const a = validScenario({ id: 'A' });
  const b = validScenario({ id: 'B', dependsOn: ['A'] });
  const c = validScenario({ id: 'C', dependsOn: ['B'] });
  assert.deepEqual(validateSuite(validSuite([a, b, c])), []);
});

// ---------- Scenario id / sharedAssertions charset (ids/names double as filenames on disk) ----------

test('validateScenario rejects an id containing a slash', () => {
  const errors = validateScenario(validScenario({ id: 'SC/01' }), 0);
  assert.ok(errors.some((e) => e.includes('"id" must match')));
});

test('validateScenario rejects an id containing a space', () => {
  const errors = validateScenario(validScenario({ id: 'SC 01' }), 0);
  assert.ok(errors.some((e) => e.includes('"id" must match')));
});

test('validateScenario rejects an id containing a dot', () => {
  const errors = validateScenario(validScenario({ id: 'SC.01' }), 0);
  assert.ok(errors.some((e) => e.includes('"id" must match')));
});

test('validateScenario accepts ids using only letters, digits, dash, underscore', () => {
  assert.deepEqual(validateScenario(validScenario({ id: 'SC_01-a' }), 0), []);
});

test('validateSuite rejects a sharedAssertions key containing a dash', () => {
  const suite = validSuite();
  suite.sharedAssertions = { 'check-both-bounds': 'return true;' };
  const errors = validateSuite(suite);
  assert.ok(errors.some((e) => e.includes('sharedAssertions') && e.includes('must match')));
});

test('validateSuite accepts a sharedAssertions key that is a valid JS identifier', () => {
  const suite = validSuite();
  suite.sharedAssertions = { checkBothBounds: 'return true;' };
  assert.deepEqual(validateSuite(suite), []);
});

// ---------- validateSuiteMeta (the on-disk suite.json meta file, lib/suiteStore.js) ----------

function validMeta(overrides = {}) {
  return {
    name: 'demo-suite',
    baseUrl: 'http://localhost:5000',
    logFile: '/tmp/console-output.log',
    defaultTimeoutMs: 5000,
    scenarios: ['SC-01', 'SC-02'],
    ...overrides,
  };
}

test('validateSuiteMeta accepts a well-formed meta file', () => {
  assert.deepEqual(validateSuiteMeta(validMeta()), []);
});

test('validateSuiteMeta rejects missing top-level fields', () => {
  const errors = validateSuiteMeta({ scenarios: [] });
  assert.ok(errors.some((e) => e.includes('"name"')));
  assert.ok(errors.some((e) => e.includes('"baseUrl"')));
  assert.ok(errors.some((e) => e.includes('"logFile"')));
});

test('validateSuiteMeta rejects "scenarios" as inline scenario objects instead of ids', () => {
  const errors = validateSuiteMeta(validMeta({ scenarios: [validScenario()] }));
  assert.ok(errors.some((e) => e.includes('"scenarios" must be an array of scenario id strings')));
});

test('validateSuiteMeta rejects a stray sharedAssertions key', () => {
  const errors = validateSuiteMeta(validMeta({ sharedAssertions: { checkX: 'return true;' } }));
  assert.ok(errors.some((e) => e.includes('"sharedAssertions" is not valid')));
});

test('validateSuiteMeta rejects a duplicate id in the scenarios list', () => {
  const errors = validateSuiteMeta(validMeta({ scenarios: ['SC-01', 'SC-01'] }));
  assert.ok(errors.some((e) => e.includes('duplicate scenario id "SC-01"')));
});

test('validateSuiteMeta rejects an id with an unsafe character', () => {
  const errors = validateSuiteMeta(validMeta({ scenarios: ['SC/01'] }));
  assert.ok(errors.some((e) => e.includes('must match')));
});
