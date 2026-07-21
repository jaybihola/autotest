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
