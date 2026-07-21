import fs from 'node:fs';
import path from 'node:path';
import { validateSuite, validateSuiteMeta, assertValid } from './schema.js';

// The ONLY module that touches suite/scenario/code files on disk. `loadSuite`/`saveSuiteBundle`
// assemble/split between two shapes:
//   - the "bundle" — a fully-assembled, storage-agnostic suite object (scenarios inline, each
//     step's assertionCode as a plain string, sharedAssertions as a name->code map) — byte-identical
//     to what runEngine.js/schema.js's validateSuite/the UI already consume, and to what today's
//     flat suite.json used to be. GET/PUT /api/suites/:suite already speak this shape, so it's the
//     de facto JSON import/export contract now and after any future storage backend swap.
//   - the on-disk split layout (suite.json meta + scenarios/*.json + code/*.js + shared/*.js) — an
//     implementation detail only this file knows about.
// A future SQL-backed implementation would replace this file's bodies with DB reads/writes while
// keeping the exact same loadSuite/saveSuiteBundle input/output contract.

// Every suite is a self-contained folder: suites/<name>/suite.json, suites/<name>/scenarios/*.json,
// suites/<name>/code/*.js, suites/<name>/shared/*.js, suites/<name>/templates/*.json — so a suite can
// be copied, zipped, or deleted as one unit.
function suiteDir(suitesRoot, suiteName) {
  return path.join(suitesRoot, suiteName);
}

function suiteJsonPath(suitesRoot, suiteName) {
  return path.join(suiteDir(suitesRoot, suiteName), 'suite.json');
}

function templatesDirFor(suitesRoot, suiteName) {
  return path.join(suiteDir(suitesRoot, suiteName), 'templates');
}

function scenariosDirFor(suitesRoot, suiteName) {
  return path.join(suiteDir(suitesRoot, suiteName), 'scenarios');
}

function codeDirFor(suitesRoot, suiteName) {
  return path.join(suiteDir(suitesRoot, suiteName), 'code');
}

function sharedDirFor(suitesRoot, suiteName) {
  return path.join(suiteDir(suitesRoot, suiteName), 'shared');
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// Deterministic, never hand-authored or stored as a field (unlike request.template, which IS an
// explicit ref because templates are legitimately reused across scenarios — assertion code is
// scenario/step-specific, and reuse is already served by shared/*.js). stepIndex is 0-based; null
// means "single-step legacy shape".
function codeFileName(id, stepIndex) {
  return stepIndex === null ? `${id}.js` : `${id}.step${stepIndex + 1}.js`;
}

// Every code/<id>.* file this scenario currently has on disk, given its CURRENT shape — used both to
// know what to write and (diffed against a fresh directory listing) what stale files to remove, e.g.
// a multi-step scenario shrunk from 3 steps to 2 leaves a stale code/<id>.step3.js that a same-id
// diff alone wouldn't catch.
function codeFilePattern(id) {
  return new RegExp(`^${escapeRegExp(id)}\\.(js|step\\d+\\.js)$`);
}

// Splits a scenario into its steps for code-file purposes, mirroring runEngine.js's
// getScenarioSteps: multi-step ("steps": [...]) or the legacy single-step shape (top-level
// request/expect), normalized so the rest of this module doesn't care which shape it's looking at.
function stepsOf(scenario) {
  if (Array.isArray(scenario.steps)) return scenario.steps;
  return [scenario];
}

function isMultiStep(scenario) {
  return Array.isArray(scenario.steps);
}

function loadTemplate(templatesDir, filename) {
  const templatePath = path.join(templatesDir, filename);
  if (!fs.existsSync(templatePath)) {
    throw new Error(`template not found: ${templatePath}`);
  }
  return JSON.parse(fs.readFileSync(templatePath, 'utf8'));
}

// Suites can live inside purely-organizational subfolders (suites/team/checkout/order-flow) —
// folders with no suite.json of their own, just grouping. Recurses to find suites at any depth,
// returning slash-joined relative paths as names (e.g. "team/checkout/order-flow"), exactly what
// suiteDir/suiteJsonPath/etc. above already expect (path.join is slash-transparent). The moment a
// directory has its own suite.json, it's a suite — stop there and don't also walk into its
// scenarios/templates subfolders looking for further "nested suites".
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

function readScenarioFile(scenariosDir, id) {
  const scenarioPath = path.join(scenariosDir, `${id}.json`);
  if (!fs.existsSync(scenarioPath)) {
    throw new Error(`scenario file not found for id "${id}" listed in suite.json: ${scenarioPath}`);
  }
  const scenario = JSON.parse(fs.readFileSync(scenarioPath, 'utf8'));
  if (scenario.id !== id) {
    throw new Error(`scenario file "${scenarioPath}" has id "${scenario.id}", expected "${id}" (filename/id mismatch)`);
  }
  return scenario;
}

// Inlines each step's code/*.js content (if present) into expect.assertionCode — mutates and
// returns `scenario`. A step with no corresponding code file gets no assertionCode at all, same as
// today's valid "setup step" (fires its request, asserts nothing).
function inlineCode(codeDir, scenario) {
  const steps = stepsOf(scenario);
  steps.forEach((step, i) => {
    const stepIndex = isMultiStep(scenario) ? i : null;
    const codePath = path.join(codeDir, codeFileName(scenario.id, stepIndex));
    if (fs.existsSync(codePath)) {
      step.expect = step.expect ?? {};
      step.expect.assertionCode = fs.readFileSync(codePath, 'utf8');
    }
  });
  return scenario;
}

// Reads suite.json meta + every scenarios/<id>.json + code/*.js + shared/*.js, and assembles them
// into the fully-inlined "bundle" shape runEngine.js/schema.js's validateSuite/the UI already
// consume — identical to what today's flat suite.json used to be.
function loadSuite(suitesRoot, suiteName) {
  const suitePath = suiteJsonPath(suitesRoot, suiteName);
  const meta = JSON.parse(fs.readFileSync(suitePath, 'utf8'));
  assertValid(validateSuiteMeta(meta), `suite meta "${suitePath}"`);

  const scenariosDir = scenariosDirFor(suitesRoot, suiteName);
  const codeDir = codeDirFor(suitesRoot, suiteName);
  const sharedDir = sharedDirFor(suitesRoot, suiteName);

  const scenarios = meta.scenarios.map((id) => inlineCode(codeDir, readScenarioFile(scenariosDir, id)));

  const sharedAssertions = {};
  if (fs.existsSync(sharedDir)) {
    for (const file of fs.readdirSync(sharedDir)) {
      if (!file.endsWith('.js')) continue;
      const name = file.slice(0, -'.js'.length);
      sharedAssertions[name] = fs.readFileSync(path.join(sharedDir, file), 'utf8');
    }
  }

  const suite = { ...meta, scenarios, sharedAssertions };
  assertValid(validateSuite(suite), `suite "${suitePath}"`);

  return {
    suite,
    suitePath,
    templatesDir: templatesDirFor(suitesRoot, suiteName),
  };
}

function existingIdsIn(dir, ext) {
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir)
    .filter((f) => f.endsWith(ext))
    .map((f) => f.slice(0, -ext.length));
}

// Splits the fully-assembled bundle back onto disk. Write order matters: everything a scenario/
// shared-assertion needs is written BEFORE suite.json meta is rewritten (the cutover point), so a
// crash mid-save never leaves suite.json pointing at a scenario file that doesn't exist yet. Orphan
// cleanup (files for ids/names no longer in the bundle) only happens after that cutover.
//
// Note: cleanup treats the scenarios/ and shared/ DIRECTORY LISTING as ground truth, not suite.json's
// id list — a stray hand-added file in those folders will be deleted on the next save if it isn't
// present in the saved bundle. This is deliberate (a directory scan is more robust than trusting a
// second, driftable list) but worth knowing if you're hand-editing files between saves.
function saveSuiteBundle(suitesRoot, suiteName, bundle) {
  assertValid(validateSuite(bundle), `suite "${suiteName}"`);

  const scenariosDir = scenariosDirFor(suitesRoot, suiteName);
  const codeDir = codeDirFor(suitesRoot, suiteName);
  const sharedDir = sharedDirFor(suitesRoot, suiteName);
  const templatesDir = templatesDirFor(suitesRoot, suiteName);

  const oldIds = existingIdsIn(scenariosDir, '.json');
  const oldSharedNames = existingIdsIn(sharedDir, '.js');
  const codeFilesBefore = fs.existsSync(codeDir) ? fs.readdirSync(codeDir) : [];

  fs.mkdirSync(scenariosDir, { recursive: true });
  fs.mkdirSync(codeDir, { recursive: true });
  fs.mkdirSync(sharedDir, { recursive: true });
  fs.mkdirSync(templatesDir, { recursive: true });

  for (const scenario of bundle.scenarios) {
    const { id } = scenario;
    const steps = stepsOf(scenario);
    const neededFiles = new Map(); // filename -> code
    steps.forEach((step, i) => {
      const code = step.expect?.assertionCode;
      if (typeof code === 'string' && code.trim().length > 0) {
        neededFiles.set(codeFileName(id, isMultiStep(scenario) ? i : null), code);
      }
    });

    const pattern = codeFilePattern(id);
    for (const file of codeFilesBefore.filter((f) => pattern.test(f))) {
      if (!neededFiles.has(file)) fs.rmSync(path.join(codeDir, file));
    }
    for (const [filename, code] of neededFiles) {
      fs.writeFileSync(path.join(codeDir, filename), code);
    }

    const onDiskScenario = structuredClone(scenario);
    for (const step of stepsOf(onDiskScenario)) {
      if (step.expect) delete step.expect.assertionCode;
    }
    fs.writeFileSync(path.join(scenariosDir, `${id}.json`), JSON.stringify(onDiskScenario, null, 2));
  }

  for (const [name, code] of Object.entries(bundle.sharedAssertions ?? {})) {
    fs.writeFileSync(path.join(sharedDir, `${name}.js`), code);
  }

  const meta = {
    name: bundle.name,
    description: bundle.description,
    baseUrl: bundle.baseUrl,
    logFile: bundle.logFile,
    defaultTimeoutMs: bundle.defaultTimeoutMs,
    headers: bundle.headers,
    scenarios: bundle.scenarios.map((s) => s.id),
  };
  fs.writeFileSync(suiteJsonPath(suitesRoot, suiteName), JSON.stringify(meta, null, 2));

  const newIds = new Set(bundle.scenarios.map((s) => s.id));
  for (const id of oldIds) {
    if (newIds.has(id)) continue;
    const scenarioPath = path.join(scenariosDir, `${id}.json`);
    if (fs.existsSync(scenarioPath)) fs.rmSync(scenarioPath);
    const pattern = codeFilePattern(id);
    for (const file of codeFilesBefore.filter((f) => pattern.test(f))) {
      const filePath = path.join(codeDir, file);
      if (fs.existsSync(filePath)) fs.rmSync(filePath);
    }
  }

  const newSharedNames = new Set(Object.keys(bundle.sharedAssertions ?? {}));
  for (const name of oldSharedNames) {
    if (newSharedNames.has(name)) continue;
    const sharedPath = path.join(sharedDir, `${name}.js`);
    if (fs.existsSync(sharedPath)) fs.rmSync(sharedPath);
  }
}

export {
  loadSuite,
  saveSuiteBundle,
  loadTemplate,
  suiteDir,
  suiteJsonPath,
  templatesDirFor,
  scenariosDirFor,
  codeDirFor,
  sharedDirFor,
  listSuiteNames,
};
