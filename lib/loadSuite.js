import fs from 'node:fs';
import path from 'node:path';
import { validateSuite, assertValid } from './schema.js';

// Every suite is a self-contained folder: suites/<name>/suite.json, suites/<name>/templates/*.json,
// suites/<name>/results/*.json — so a suite can be copied, zipped, or deleted as one unit.
function suiteDir(suitesRoot, suiteName) {
  return path.join(suitesRoot, suiteName);
}

function suiteJsonPath(suitesRoot, suiteName) {
  return path.join(suiteDir(suitesRoot, suiteName), 'suite.json');
}

function templatesDirFor(suitesRoot, suiteName) {
  return path.join(suiteDir(suitesRoot, suiteName), 'templates');
}

function resultsDirFor(suitesRoot, suiteName) {
  return path.join(suiteDir(suitesRoot, suiteName), 'results');
}

function loadSuite(suitesRoot, suiteName) {
  const suitePath = suiteJsonPath(suitesRoot, suiteName);
  const raw = fs.readFileSync(suitePath, 'utf8');
  const suite = JSON.parse(raw);
  assertValid(validateSuite(suite), `suite "${suitePath}"`);
  return {
    suite,
    suitePath,
    templatesDir: templatesDirFor(suitesRoot, suiteName),
    resultsDir: resultsDirFor(suitesRoot, suiteName),
  };
}

function loadTemplate(templatesDir, filename) {
  const templatePath = path.join(templatesDir, filename);
  if (!fs.existsSync(templatePath)) {
    throw new Error(`template not found: ${templatePath}`);
  }
  return JSON.parse(fs.readFileSync(templatePath, 'utf8'));
}

function listSuiteNames(suitesRoot) {
  if (!fs.existsSync(suitesRoot)) return [];
  return fs
    .readdirSync(suitesRoot, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && fs.existsSync(suiteJsonPath(suitesRoot, entry.name)))
    .map((entry) => entry.name);
}

export { loadSuite, loadTemplate, suiteDir, suiteJsonPath, templatesDirFor, resultsDirFor, listSuiteNames };
