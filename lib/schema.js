// Hand-rolled validators for the suite/scenario/expect shapes described in PLAN.md §5 and
// REDESIGN-PLAN.md's multi-step/dependsOn/skip/capture addendum. No JSON-schema library — the
// shapes are small and stable enough that plain checks are clearer.

function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value) {
  return typeof value === 'string' && value.length > 0;
}

function isStringArray(value) {
  return Array.isArray(value) && value.every((item) => typeof item === 'string');
}

function isStringMap(value) {
  return isPlainObject(value) && Object.values(value).every((v) => typeof v === 'string');
}

// Scenario ids double as filenames on disk (scenarios/<id>.json, code/<id>.js) — restricted to the
// same charset server/routes.js's SAFE_NESTED_NAME already uses per path segment, so an id can never
// escape its intended directory or collide with a reserved path character.
const SAFE_ID = /^[A-Za-z0-9_-]+$/;

// sharedAssertions keys are called as `shared.<name>()` (dot access, see runEngine.js's
// buildSharedAssertions) — stricter than SAFE_ID, must be a valid JS identifier (no dashes).
const SAFE_SHARED_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

// `where` already includes the field name, e.g. "scenarios[0] (SC-01).request" or
// "scenarios[0] (SC-01).steps[1].request" — assumes the caller already confirmed it's an object.
function validateRequestFields(request, where) {
  const errors = [];
  if (!isNonEmptyString(request.method)) {
    errors.push(`${where}: "method" must be a non-empty string`);
  }
  if (!isNonEmptyString(request.path)) {
    errors.push(`${where}: "path" must be a non-empty string`);
  }
  // A request either builds its body from a shared template + overrides, or (no template) ships a
  // literal "body" object directly — exactly one of the two mechanisms, not both.
  if (request.template !== undefined && !isNonEmptyString(request.template)) {
    errors.push(`${where}: "template" must be a non-empty string (filename in templates/) if present`);
  }
  if (request.body !== undefined && !isPlainObject(request.body)) {
    errors.push(`${where}: "body" must be an object if present`);
  }
  if (!isNonEmptyString(request.template) && request.body === undefined) {
    errors.push(`${where}: must set either "template" (with optional "overrides") or a literal "body"`);
  }
  if (request.overrides !== undefined && !isPlainObject(request.overrides)) {
    errors.push(`${where}: "overrides" must be an object if present`);
  }
  if (request.headers !== undefined && !isStringMap(request.headers)) {
    errors.push(`${where}: "headers" must be an object of string values if present`);
  }
  return errors;
}

function validateExpectFields(expect, where) {
  const errors = [];
  // Declarative logContains/logNotContains arrays are retired — log-checking now happens via
  // "await assert.logContains()/logNotContains()" calls from within assertionCode itself (see
  // lib/assertionEngine.js). Reject loudly rather than silently ignoring, so a not-yet-migrated
  // suite file fails fast at load time instead of quietly losing its log checks.
  if (expect.logContains !== undefined || expect.logNotContains !== undefined) {
    errors.push(
      `${where}: "logContains"/"logNotContains" are no longer supported — use ` +
        `"await assert.logContains()/assert.logNotContains()" inside "assertionCode" instead`
    );
  }
  // Per-step timeoutMs is retired too — a suite-wide default (suite.defaultTimeoutMs) plus a
  // per-call override (`assert.logContains(needle, { timeoutMs })`) is a simpler two-level model
  // than three, and keeps timeout tuning next to the specific check that needs it in code instead
  // of a separate form field.
  if (expect.timeoutMs !== undefined) {
    errors.push(
      `${where}: "timeoutMs" is no longer supported here — set "defaultTimeoutMs" on the suite, ` +
        `or pass { timeoutMs } to a specific "assert.logContains()/logNotContains()/logContainsAny()" call`
    );
  }
  if (expect.assertionCode !== undefined && !isNonEmptyString(expect.assertionCode)) {
    errors.push(`${where}: "assertionCode" must be a non-empty string if present`);
  }
  // A scenario/step with no assertionCode is valid — it's a "setup" step that only fires its
  // request (e.g. to establish state a later step/scenario depends on), not a real test. The UI is
  // responsible for making that visually obvious (see isSetupScenario() in
  // public/js/workbench.js) rather than the schema rejecting it.
  return errors;
}

function validateStep(step, where) {
  const errors = [];
  if (!isPlainObject(step)) {
    return [`${where}: must be an object`];
  }
  if (step.name !== undefined && !isNonEmptyString(step.name)) {
    errors.push(`${where}: "name" must be a non-empty string if present`);
  }
  if (!isPlainObject(step.request)) {
    errors.push(`${where}.request: must be an object`);
  } else {
    errors.push(...validateRequestFields(step.request, `${where}.request`));
  }
  if (!isPlainObject(step.expect)) {
    errors.push(`${where}.expect: must be an object`);
  } else {
    errors.push(...validateExpectFields(step.expect, `${where}.expect`));
  }
  if (step.capture !== undefined && !isStringMap(step.capture)) {
    errors.push(`${where}: "capture" must be an object of string dot-paths (name -> source path) if present`);
  }
  return errors;
}

// Returns an array of error strings. Empty array = valid.
function validateScenario(scenario, index) {
  const errors = [];
  const where = `scenarios[${index}]${scenario && scenario.id ? ` (${scenario.id})` : ''}`;

  if (!isPlainObject(scenario)) {
    return [`${where}: must be an object`];
  }
  if (!isNonEmptyString(scenario.id)) {
    errors.push(`${where}: "id" must be a non-empty string`);
  } else if (!SAFE_ID.test(scenario.id)) {
    errors.push(`${where}: "id" must match ${SAFE_ID} (used as a filename on disk)`);
  }
  if (!isNonEmptyString(scenario.description)) {
    errors.push(`${where}: "description" must be a non-empty string`);
  }
  if (scenario.dependsOn !== undefined && !isStringArray(scenario.dependsOn)) {
    errors.push(`${where}: "dependsOn" must be an array of scenario id strings if present`);
  }
  if (scenario.skip !== undefined && typeof scenario.skip !== 'boolean') {
    errors.push(`${where}: "skip" must be a boolean if present`);
  }

  // A scenario is either multi-step ("steps": [...]) or the legacy single-step shape (top-level
  // "request"/"expect") — exactly one of the two, not both (ambiguous which would run).
  const hasSteps = scenario.steps !== undefined;
  const hasLegacyRequest = scenario.request !== undefined || scenario.expect !== undefined;

  if (hasSteps && hasLegacyRequest) {
    errors.push(`${where}: set either "steps" (multi-step) or top-level "request"/"expect" (single-step) — not both`);
  } else if (hasSteps) {
    if (!Array.isArray(scenario.steps) || scenario.steps.length === 0) {
      errors.push(`${where}: "steps" must be a non-empty array`);
    } else {
      scenario.steps.forEach((step, i) => errors.push(...validateStep(step, `${where}.steps[${i}]`)));
    }
  } else {
    if (!isPlainObject(scenario.request)) {
      errors.push(`${where}: "request" must be an object`);
    } else {
      errors.push(...validateRequestFields(scenario.request, `${where}.request`));
    }
    if (!isPlainObject(scenario.expect)) {
      errors.push(`${where}: "expect" must be an object`);
    } else {
      errors.push(...validateExpectFields(scenario.expect, `${where}.expect`));
    }
  }

  return errors;
}

// Checks dependsOn references point at real scenario ids, and that there's no dependency cycle —
// both caught here, before any request ever fires, rather than discovered mid-run.
function validateDependencyGraph(scenarios) {
  const errors = [];
  const ids = new Set(scenarios.map((s) => s?.id).filter((id) => typeof id === 'string'));
  const depsById = new Map();

  for (const scenario of scenarios) {
    if (typeof scenario?.id !== 'string') continue;
    const deps = Array.isArray(scenario.dependsOn) ? scenario.dependsOn : [];
    depsById.set(scenario.id, deps);
    for (const dep of deps) {
      if (!ids.has(dep)) {
        errors.push(`scenario "${scenario.id}": dependsOn references unknown scenario id "${dep}"`);
      }
    }
  }

  const WHITE = 0;
  const GRAY = 1;
  const BLACK = 2;
  const color = new Map([...ids].map((id) => [id, WHITE]));
  const stack = [];
  let cycle = null;

  function visit(id) {
    if (cycle) return;
    color.set(id, GRAY);
    stack.push(id);
    for (const dep of depsById.get(id) ?? []) {
      if (!ids.has(dep)) continue; // already reported above
      if (color.get(dep) === GRAY) {
        cycle = [...stack.slice(stack.indexOf(dep)), dep];
        return;
      }
      if (color.get(dep) === WHITE) visit(dep);
      if (cycle) return;
    }
    stack.pop();
    color.set(id, BLACK);
  }

  for (const id of ids) {
    if (color.get(id) === WHITE) visit(id);
    if (cycle) break;
  }

  if (cycle) {
    errors.push(`dependsOn cycle: ${cycle.join(' -> ')}`);
  }

  return errors;
}

// Shared by validateSuite (the assembled bundle) and validateSuiteMeta (the on-disk suite.json meta
// file) — both are "a suite" at the field level, they only disagree on the shape of "scenarios".
function validateSuiteFields(suite) {
  const errors = [];
  if (!isNonEmptyString(suite.name)) {
    errors.push('"name" must be a non-empty string');
  }
  if (!isNonEmptyString(suite.baseUrl)) {
    errors.push('"baseUrl" must be a non-empty string');
  }
  if (!isNonEmptyString(suite.logFile)) {
    errors.push('"logFile" must be a non-empty string');
  }
  if (suite.headers !== undefined && !isStringMap(suite.headers)) {
    errors.push('"headers" must be an object of string values if present');
  }
  if (
    suite.defaultTimeoutMs !== undefined &&
    !(typeof suite.defaultTimeoutMs === 'number' && suite.defaultTimeoutMs > 0)
  ) {
    errors.push('"defaultTimeoutMs" must be a positive number if present');
  }
  return errors;
}

// Returns an array of error strings. Empty array = valid.
function validateSuite(suite) {
  const errors = [];

  if (!isPlainObject(suite)) {
    return ['suite must be an object'];
  }
  errors.push(...validateSuiteFields(suite));
  if (suite.sharedAssertions !== undefined && !isStringMap(suite.sharedAssertions)) {
    errors.push('"sharedAssertions" must be an object of string values (name -> code) if present');
  } else if (suite.sharedAssertions !== undefined) {
    for (const name of Object.keys(suite.sharedAssertions)) {
      if (!SAFE_SHARED_NAME.test(name)) {
        errors.push(`"sharedAssertions" key "${name}" must match ${SAFE_SHARED_NAME} (called as shared.<name>())`);
      }
    }
  }
  if (!Array.isArray(suite.scenarios)) {
    errors.push('"scenarios" must be an array');
  } else {
    const seenIds = new Set();
    suite.scenarios.forEach((scenario, index) => {
      errors.push(...validateScenario(scenario, index));
      if (isNonEmptyString(scenario?.id)) {
        if (seenIds.has(scenario.id)) {
          errors.push(`scenarios[${index}]: duplicate scenario id "${scenario.id}"`);
        }
        seenIds.add(scenario.id);
      }
    });
    errors.push(...validateDependencyGraph(suite.scenarios));
  }

  return errors;
}

// Validates the ON-DISK suite.json meta file (lib/suiteStore.js) — the same suite-level fields as
// validateSuite, but "scenarios" here is an ordered list of ids (each naming a scenarios/<id>.json
// file), not inline scenario objects, and "sharedAssertions" has no place here at all (it's always
// derived from shared/*.js — a stray key is almost certainly someone pasting the old flat format back
// in, which would otherwise silently lose data on the next save).
function validateSuiteMeta(meta) {
  const errors = [];

  if (!isPlainObject(meta)) {
    return ['suite meta must be an object'];
  }
  errors.push(...validateSuiteFields(meta));
  if (meta.sharedAssertions !== undefined) {
    errors.push('"sharedAssertions" is not valid on the suite.json meta file — it is derived from shared/*.js');
  }
  if (!isStringArray(meta.scenarios)) {
    errors.push('"scenarios" must be an array of scenario id strings');
  } else {
    const seenIds = new Set();
    meta.scenarios.forEach((id, index) => {
      if (!SAFE_ID.test(id)) {
        errors.push(`scenarios[${index}]: "${id}" must match ${SAFE_ID} (used as a filename on disk)`);
      }
      if (seenIds.has(id)) {
        errors.push(`scenarios[${index}]: duplicate scenario id "${id}"`);
      }
      seenIds.add(id);
    });
  }

  return errors;
}

function assertValid(errors, label) {
  if (errors.length > 0) {
    throw new Error(`Invalid ${label}:\n  ${errors.join('\n  ')}`);
  }
}

export { validateSuite, validateSuiteMeta, validateScenario, assertValid };
