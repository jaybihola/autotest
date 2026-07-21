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

// Suites can now live inside purely-organizational subfolders (suites/team/checkout/order-flow) —
// folders with no suite.json of their own, just grouping. Recurses to find suites at any depth,
// returning slash-joined relative paths as names (e.g. "team/checkout/order-flow"), exactly what
// suiteDir/suiteJsonPath/etc. above already expect (path.join is slash-transparent). The moment a
// directory has its own suite.json, it's a suite — stop there and don't also walk into its
// templates/results subfolders looking for further "nested suites".
function listSuiteNames(suitesRoot) {
  if (!fs.existsSync(suitesRoot)) return [];
  const names = [];

  function walk(dir, relPath) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const entryDir = path.join(dir, entry.name);
      const entryRelPath = relPath ? `${relPath}/${entry.name}` : entry.name;
      if (fs.existsSync(path.join(entryDir, 'suite.json'))) {
        names.push(entryRelPath);
      } else {
        walk(entryDir, entryRelPath);
      }
    }
  }

  walk(suitesRoot, '');
  return names.sort();
}

export { loadSuite, loadTemplate, suiteDir, suiteJsonPath, templatesDirFor, resultsDirFor, listSuiteNames };
