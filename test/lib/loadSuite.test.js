import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadSuite, loadTemplate, listSuiteNames } from '../../lib/loadSuite.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
// Fixture suites live under test/fixtures/, isolated from suites/ — the tool's own tests must not
// depend on demo content someone is free to edit or delete from the real product suites/ folder.
const SUITES_DIR = path.join(__dirname, '..', 'fixtures', 'suites');

test('loadSuite reads and validates a fixture suite from its own folder', () => {
  const { suite, templatesDir, resultsDir } = loadSuite(SUITES_DIR, 'demo-a');
  assert.equal(suite.name, 'demo-a');
  assert.equal(suite.scenarios.length, 1);
  assert.equal(templatesDir, path.join(SUITES_DIR, 'demo-a', 'templates'));
  assert.equal(resultsDir, path.join(SUITES_DIR, 'demo-a', 'results'));
});

test('listSuiteNames finds every suite folder containing a suite.json', () => {
  const names = listSuiteNames(SUITES_DIR);
  assert.ok(names.includes('demo-a'));
  assert.ok(names.includes('demo-b'));
});

test('listSuiteNames finds a suite nested inside purely-organizational subfolders', () => {
  const root = path.join(os.tmpdir(), `autotest-nested-suites-${process.pid}-${Math.random().toString(36).slice(2)}`);
  // "team" and "checkout" have no suite.json of their own — pure grouping, no data.
  fs.mkdirSync(path.join(root, 'team', 'checkout', 'order-flow', 'templates'), { recursive: true });
  fs.mkdirSync(path.join(root, 'team', 'checkout', 'order-flow', 'results'), { recursive: true });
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

test('listSuiteNames does not mistake a suite\'s own templates/results folders for nested suites', () => {
  const root = path.join(os.tmpdir(), `autotest-nested-suites-${process.pid}-${Math.random().toString(36).slice(2)}`);
  fs.mkdirSync(path.join(root, 'my-suite', 'templates'), { recursive: true });
  fs.mkdirSync(path.join(root, 'my-suite', 'results'), { recursive: true });
  fs.writeFileSync(
    path.join(root, 'my-suite', 'suite.json'),
    JSON.stringify({ name: 'my-suite', baseUrl: 'http://localhost', logFile: '/tmp/x.log', scenarios: [] })
  );

  const names = listSuiteNames(root);
  assert.deepEqual(names, ['my-suite']);
});

test('listSuiteNames returns an empty array for a folder with only organizational subfolders and no suites', () => {
  const root = path.join(os.tmpdir(), `autotest-nested-suites-${process.pid}-${Math.random().toString(36).slice(2)}`);
  fs.mkdirSync(path.join(root, 'empty-team', 'empty-project'), { recursive: true });

  assert.deepEqual(listSuiteNames(root), []);
});

test('loadSuite throws with a readable message on an invalid suite', () => {
  const badSuitesRoot = path.join(os.tmpdir(), `autotest-invalid-suites-${process.pid}`);
  fs.mkdirSync(path.join(badSuitesRoot, 'badsuite'), { recursive: true });
  fs.writeFileSync(path.join(badSuitesRoot, 'badsuite', 'suite.json'), JSON.stringify({ scenarios: [] }));
  assert.throws(() => loadSuite(badSuitesRoot, 'badsuite'), /Invalid suite/);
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
