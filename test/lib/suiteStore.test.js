import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  loadSuite,
  saveSuiteBundle,
  loadTemplate,
  listSuiteNames,
  scenariosDirFor,
  codeDirFor,
  sharedDirFor,
} from '../../lib/suiteStore.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
// Fixture suites live under test/fixtures/, isolated from suites/ — the tool's own tests must not
// depend on demo content someone is free to edit or delete from the real product suites/ folder.
const SUITES_DIR = path.join(__dirname, '..', 'fixtures', 'suites');

function tmpRoot(label) {
  return path.join(os.tmpdir(), `autotest-${label}-${process.pid}-${Math.random().toString(36).slice(2)}`);
}

function baseBundle(overrides = {}) {
  return {
    name: 'tmp-suite',
    baseUrl: 'http://localhost:4545',
    logFile: '/tmp/autotest-tmp-suite.log',
    defaultTimeoutMs: 1000,
    scenarios: [],
    sharedAssertions: {},
    ...overrides,
  };
}

function singleStepScenario(id, code) {
  return {
    id,
    description: `scenario ${id}`,
    request: { method: 'GET', path: '/x', body: {} },
    expect: code ? { assertionCode: code } : {},
  };
}

test('loadSuite reads and validates a fixture suite, inlining its code file into assertionCode', () => {
  const { suite, templatesDir } = loadSuite(SUITES_DIR, 'demo-a');
  assert.equal(suite.name, 'demo-a');
  assert.equal(suite.scenarios.length, 1);
  assert.equal(suite.scenarios[0].expect.assertionCode, "await assert.logNotContains('validation failed');");
  assert.equal(templatesDir, path.join(SUITES_DIR, 'demo-a', 'templates'));
});

test('listSuiteNames finds every suite folder containing a suite.json', () => {
  const names = listSuiteNames(SUITES_DIR);
  assert.ok(names.includes('demo-a'));
  assert.ok(names.includes('demo-b'));
});

test('listSuiteNames finds a suite nested inside purely-organizational subfolders', () => {
  const root = tmpRoot('nested-suites');
  // "team" and "checkout" have no suite.json of their own — pure grouping, no data.
  fs.mkdirSync(path.join(root, 'team', 'checkout', 'order-flow', 'templates'), { recursive: true });
  fs.writeFileSync(
    path.join(root, 'team', 'checkout', 'order-flow', 'suite.json'),
    JSON.stringify({ name: 'order-flow', baseUrl: 'http://localhost', logFile: '/tmp/x.log', scenarios: [] })
  );
  fs.mkdirSync(path.join(root, 'flat-suite'), { recursive: true });
  fs.writeFileSync(
    path.join(root, 'flat-suite', 'suite.json'),
    JSON.stringify({ name: 'flat-suite', baseUrl: 'http://localhost', logFile: '/tmp/x.log', scenarios: [] })
  );

  const names = listSuiteNames(root);
  assert.deepEqual(names.sort(), ['flat-suite', 'team/checkout/order-flow']);
});

test('listSuiteNames does not mistake a suite\'s own scenarios/templates folders for nested suites', () => {
  const root = tmpRoot('nested-suites');
  fs.mkdirSync(path.join(root, 'my-suite', 'templates'), { recursive: true });
  fs.mkdirSync(path.join(root, 'my-suite', 'scenarios'), { recursive: true });
  fs.writeFileSync(
    path.join(root, 'my-suite', 'suite.json'),
    JSON.stringify({ name: 'my-suite', baseUrl: 'http://localhost', logFile: '/tmp/x.log', scenarios: [] })
  );

  const names = listSuiteNames(root);
  assert.deepEqual(names, ['my-suite']);
});

test('loadSuite throws with a readable message on an invalid meta file', () => {
  const root = tmpRoot('invalid-suites');
  fs.mkdirSync(path.join(root, 'badsuite'), { recursive: true });
  fs.writeFileSync(path.join(root, 'badsuite', 'suite.json'), JSON.stringify({ scenarios: [] }));
  assert.throws(() => loadSuite(root, 'badsuite'), /Invalid suite meta/);
});

test('loadSuite throws when suite.json lists an id with no backing scenarios/<id>.json file', () => {
  const root = tmpRoot('missing-scenario-file');
  fs.mkdirSync(path.join(root, 's', 'scenarios'), { recursive: true });
  fs.writeFileSync(
    path.join(root, 's', 'suite.json'),
    JSON.stringify({ name: 's', baseUrl: 'http://localhost', logFile: '/tmp/x.log', scenarios: ['GHOST-01'] })
  );
  assert.throws(() => loadSuite(root, 's'), /scenario file not found for id "GHOST-01"/);
});

test('loadSuite throws when a scenario file\'s own id does not match its filename', () => {
  const root = tmpRoot('id-mismatch');
  fs.mkdirSync(path.join(root, 's', 'scenarios'), { recursive: true });
  fs.writeFileSync(
    path.join(root, 's', 'suite.json'),
    JSON.stringify({ name: 's', baseUrl: 'http://localhost', logFile: '/tmp/x.log', scenarios: ['SC-01'] })
  );
  fs.writeFileSync(
    path.join(root, 's', 'scenarios', 'SC-01.json'),
    JSON.stringify({ id: 'SC-99', description: 'x', request: { method: 'GET', path: '/x', body: {} }, expect: {} })
  );
  assert.throws(() => loadSuite(root, 's'), /filename\/id mismatch/);
});

test('loadTemplate resolves a template file relative to templatesDir', () => {
  const templatesDir = path.join(SUITES_DIR, 'demo-a', 'templates');
  const template = loadTemplate(templatesDir, 'example-base.json');
  assert.equal(template.status, 'baseline');
});

test('loadTemplate throws a clear error for a missing template', () => {
  const templatesDir = path.join(SUITES_DIR, 'demo-a', 'templates');
  assert.throws(() => loadTemplate(templatesDir, 'does-not-exist.json'), /template not found/);
});

// ---------- saveSuiteBundle / round-trip ----------

test('saveSuiteBundle then loadSuite round-trips to an equal bundle', () => {
  const root = tmpRoot('roundtrip');
  const bundle = baseBundle({
    scenarios: [singleStepScenario('SC-01', "assert(response.status).toBe(200);"), singleStepScenario('SC-02', null)],
    sharedAssertions: { checkX: 'return true;' },
  });

  saveSuiteBundle(root, 'my-suite', bundle);
  const { suite } = loadSuite(root, 'my-suite');

  assert.deepEqual(suite, bundle);
});

test('saveSuiteBundle writes one real .js file per scenario with code, and none for a no-code scenario', () => {
  const root = tmpRoot('code-files');
  const bundle = baseBundle({
    scenarios: [singleStepScenario('SC-01', "assert(1).toBe(1);"), singleStepScenario('SC-02', null)],
  });
  saveSuiteBundle(root, 'my-suite', bundle);

  const codeDir = codeDirFor(root, 'my-suite');
  assert.equal(fs.readFileSync(path.join(codeDir, 'SC-01.js'), 'utf8'), 'assert(1).toBe(1);');
  assert.equal(fs.existsSync(path.join(codeDir, 'SC-02.js')), false);

  const scenarioOnDisk = JSON.parse(fs.readFileSync(path.join(scenariosDirFor(root, 'my-suite'), 'SC-01.json'), 'utf8'));
  assert.equal(scenarioOnDisk.expect.assertionCode, undefined);
});

test('saveSuiteBundle writes multi-step code files with 1-indexed step suffixes', () => {
  const root = tmpRoot('multi-step-code');
  const bundle = baseBundle({
    scenarios: [
      {
        id: 'MS-01',
        description: 'two steps',
        steps: [
          { name: 'first', request: { method: 'GET', path: '/a', body: {} }, expect: { assertionCode: 'assert(1).toBe(1);' } },
          { name: 'second', request: { method: 'GET', path: '/b', body: {} }, expect: { assertionCode: 'assert(2).toBe(2);' } },
        ],
      },
    ],
  });
  saveSuiteBundle(root, 'my-suite', bundle);

  const codeDir = codeDirFor(root, 'my-suite');
  assert.equal(fs.readFileSync(path.join(codeDir, 'MS-01.step1.js'), 'utf8'), 'assert(1).toBe(1);');
  assert.equal(fs.readFileSync(path.join(codeDir, 'MS-01.step2.js'), 'utf8'), 'assert(2).toBe(2);');

  const { suite } = loadSuite(root, 'my-suite');
  assert.equal(suite.scenarios[0].steps[0].expect.assertionCode, 'assert(1).toBe(1);');
  assert.equal(suite.scenarios[0].steps[1].expect.assertionCode, 'assert(2).toBe(2);');
});

test('saveSuiteBundle cleans up stale code files when a multi-step scenario shrinks', () => {
  const root = tmpRoot('shrink-steps');
  const twoStep = baseBundle({
    scenarios: [
      {
        id: 'MS-01',
        description: 'two steps',
        steps: [
          { name: 'first', request: { method: 'GET', path: '/a', body: {} }, expect: { assertionCode: 'assert(1).toBe(1);' } },
          { name: 'second', request: { method: 'GET', path: '/b', body: {} }, expect: { assertionCode: 'assert(2).toBe(2);' } },
        ],
      },
    ],
  });
  saveSuiteBundle(root, 'my-suite', twoStep);
  const codeDir = codeDirFor(root, 'my-suite');
  assert.ok(fs.existsSync(path.join(codeDir, 'MS-01.step2.js')));

  const oneStep = baseBundle({
    scenarios: [singleStepScenario('MS-01', 'assert(1).toBe(1);')],
  });
  saveSuiteBundle(root, 'my-suite', oneStep);

  assert.equal(fs.existsSync(path.join(codeDir, 'MS-01.step2.js')), false);
  assert.equal(fs.readFileSync(path.join(codeDir, 'MS-01.js'), 'utf8'), 'assert(1).toBe(1);');
  const { suite } = loadSuite(root, 'my-suite');
  assert.deepEqual(suite, oneStep);
});

test('saveSuiteBundle removes a scenario\'s files entirely when it is dropped from the bundle', () => {
  const root = tmpRoot('remove-scenario');
  const withTwo = baseBundle({
    scenarios: [singleStepScenario('SC-01', 'assert(1).toBe(1);'), singleStepScenario('SC-02', 'assert(2).toBe(2);')],
  });
  saveSuiteBundle(root, 'my-suite', withTwo);

  const withOne = baseBundle({ scenarios: [singleStepScenario('SC-01', 'assert(1).toBe(1);')] });
  saveSuiteBundle(root, 'my-suite', withOne);

  assert.equal(fs.existsSync(path.join(scenariosDirFor(root, 'my-suite'), 'SC-02.json')), false);
  assert.equal(fs.existsSync(path.join(codeDirFor(root, 'my-suite'), 'SC-02.js')), false);
  const { suite } = loadSuite(root, 'my-suite');
  assert.deepEqual(suite, withOne);
});

test('saveSuiteBundle removes a shared assertion\'s file when it is dropped from the bundle', () => {
  const root = tmpRoot('remove-shared');
  const withShared = baseBundle({
    scenarios: [singleStepScenario('SC-01', null)],
    sharedAssertions: { checkX: 'return true;', checkY: 'return false;' },
  });
  saveSuiteBundle(root, 'my-suite', withShared);
  assert.ok(fs.existsSync(path.join(sharedDirFor(root, 'my-suite'), 'checkY.js')));

  const withoutY = baseBundle({
    scenarios: [singleStepScenario('SC-01', null)],
    sharedAssertions: { checkX: 'return true;' },
  });
  saveSuiteBundle(root, 'my-suite', withoutY);

  assert.equal(fs.existsSync(path.join(sharedDirFor(root, 'my-suite'), 'checkY.js')), false);
  const { suite } = loadSuite(root, 'my-suite');
  assert.deepEqual(suite, withoutY);
});

test('saveSuiteBundle rejects an invalid bundle before writing anything to disk', () => {
  const root = tmpRoot('invalid-bundle');
  assert.throws(() => saveSuiteBundle(root, 'my-suite', { scenarios: [] }), /Invalid suite/);
  assert.equal(fs.existsSync(path.join(root, 'my-suite')), false);
});
