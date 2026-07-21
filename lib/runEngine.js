import { getEOF } from './logTailer.js';
import { createAssert, injectAssertLabels } from './assertionEngine.js';
import { buildRequest, sendRequest } from './requestClient.js';
import { resolveVars, getPath } from './templateEngine.js';

// One assertion mechanism: a scenario always writes its own inline code (Postman-style, per step),
// which runs with (request, response, matchedLogLines, assert, shared, steps) in scope. `assert` is
// the single fluent+log-polling entry point (lib/assertionEngine.js) — every call pushes one
// itemized {type, expected, actual, status} entry into this step's shared `recorder`, tagged with
// `source` ('inline' or 'shared:<name>') so contributions are distinguishable; never throws on a
// failed check, so later calls in the same block still run. `shared` exposes every
// suite.sharedAssertions entry as a callable async function — e.g. `await shared.checkX(...)` — each
// with its OWN `assert` (own `source` tag) but the SAME recorder/log-offset/matchedLogLines as the
// caller, so its checks land in the same step's results.
function buildSharedAssertions(suite, { recorder, logFile, fromOffset, timeoutMs, matchedLogLines, priorSteps }) {
  const shared = {};
  for (const [name, code] of Object.entries(suite.sharedAssertions ?? {})) {
    const source = `shared:${name}`;
    const assertFn = createAssert({ recorder, source, logFile, fromOffset, defaultTimeoutMs: timeoutMs, matchedLogLines });
    const fn = new Function(
      'request',
      'response',
      'matchedLogLines',
      'assert',
      'shared',
      'steps',
      `return (async () => {\n${injectAssertLabels(code)}\n})();`
    );
    shared[name] = (request, response, lines) => fn(request, response, lines, assertFn, shared, priorSteps);
  }
  return shared;
}

// A scenario is either multi-step ("steps": [...]) or the legacy single-step shape (top-level
// "request"/"expect") — normalize to always work with a steps array so the rest of the engine
// doesn't need to know which shape it started as.
function getScenarioSteps(scenario) {
  if (Array.isArray(scenario.steps)) return scenario.steps;
  return [{ request: scenario.request, expect: scenario.expect }];
}

// Runs one step: send its request, wait for its expected log lines/assertion, and (on success)
// apply its `capture` into `vars` for later steps in the same scenario to reference via
// `${vars.name}` overrides. `priorSteps` is exposed to this step's assertionCode as `steps` — the
// hook for "advanced testing" (step 3 asserting on what step 1 returned).
async function runStep(suite, step, { templatesDir, vars, priorSteps, now }) {
  const startedAt = now();
  const fromOffset = getEOF(suite.logFile);

  let built;
  try {
    const resolvedOverrides = resolveVars(step.request.overrides ?? {}, vars);
    built = buildRequest(suite, { request: { ...step.request, overrides: resolvedOverrides } }, templatesDir);
  } catch (err) {
    return {
      name: step.name,
      status: 'error',
      reason: `build request failed: ${err.message}`,
      asserts: [],
      durationMs: now() - startedAt,
    };
  }

  let response;
  try {
    response = await sendRequest(built);
  } catch (err) {
    return {
      name: step.name,
      status: 'error',
      reason: `request failed: ${err.message}`,
      request: built,
      asserts: [],
      durationMs: now() - startedAt,
    };
  }

  const expect = step.expect ?? {};
  // The suite-wide default is the only "outside code" timeout knob; a specific assert.log*() call
  // can still override it inline via { timeoutMs } (see lib/assertionEngine.js) — no per-step field
  // in between the two.
  const timeoutMs = suite.defaultTimeoutMs ?? 5000;
  const hasCode = typeof expect.assertionCode === 'string' && expect.assertionCode.trim().length > 0;

  const matchedLogLines = [];
  const recorder = [];

  if (hasCode) {
    const assertFn = createAssert({ recorder, source: 'inline', logFile: suite.logFile, fromOffset, defaultTimeoutMs: timeoutMs, matchedLogLines });
    const shared = buildSharedAssertions(suite, { recorder, logFile: suite.logFile, fromOffset, timeoutMs, matchedLogLines, priorSteps });
    try {
      const fn = new Function(
        'request',
        'response',
        'matchedLogLines',
        'assert',
        'shared',
        'steps',
        `return (async () => {\n${injectAssertLabels(expect.assertionCode)}\n})();`
      );
      await fn(built, response, matchedLogLines, assertFn, shared, priorSteps);
    } catch (err) {
      recorder.push({ type: 'error', source: 'inline', description: null, expected: null, actual: `threw: ${err.message}`, status: 'error' });
    }
  }

  let status = 'pass';
  let reason = null;
  const errorEntry = recorder.find((a) => a.status === 'error');
  const failEntries = recorder.filter((a) => a.status === 'fail');
  if (errorEntry) {
    status = 'error';
    reason = `assertion error: ${errorEntry.actual}`;
  } else if (failEntries.length > 0) {
    status = 'fail';
    const first = failEntries[0];
    const label = first.description ?? (first.type === 'assert' ? `assert(...).${first.negated ? 'not.' : ''}${first.matcher}()` : first.type);
    reason =
      `assertion failed (${label}): expected ${JSON.stringify(first.expected)}, got ${JSON.stringify(first.actual)}` +
      (failEntries.length > 1 ? ` (+${failEntries.length - 1} more failed check(s))` : '');
  } else if (hasCode && recorder.length === 0) {
    // Guardrail: assertionCode ran but made zero assert(...)/assert.log*() calls. Without this, any
    // not-yet-migrated "return <bool>;" snippet would silently and permanently pass forever, since
    // this engine no longer reads a function's return value at all.
    status = 'error';
    reason = 'assertionCode ran but made no assert(...)/assert.log*() calls — did you forget to migrate old return-based code?';
  }

  if (step.capture) {
    const context = { request: built, response, matchedLogLines };
    for (const [varName, dotPath] of Object.entries(step.capture)) {
      vars[varName] = getPath(context, dotPath);
    }
  }

  return {
    name: step.name,
    status,
    reason,
    request: built,
    response,
    matchedLogLines,
    asserts: recorder,
    durationMs: now() - startedAt,
  };
}

// Runs a scenario's steps in order; a failing/erroring step stops the rest (no point sending step 2
// with a captured value step 1 never produced). Scenario status is the worst status among the
// steps that actually ran. `request`/`response`/`matchedLogLines` are mirrored from the last step
// onto the top-level result for backward compatibility with single-step scenarios/UI/results — the
// full per-step detail is in `steps`.
async function runScenario(suite, scenario, { templatesDir, now = () => Date.now() }) {
  const startedAt = now();
  const steps = getScenarioSteps(scenario);
  const vars = {};
  const stepResults = [];

  for (const step of steps) {
    const result = await runStep(suite, step, { templatesDir, vars, priorSteps: stepResults, now });
    stepResults.push(result);
    if (result.status !== 'pass') break;
  }

  const last = stepResults[stepResults.length - 1];
  const status = stepResults.some((s) => s.status === 'error')
    ? 'error'
    : stepResults.some((s) => s.status === 'fail')
      ? 'fail'
      : 'pass';

  return {
    id: scenario.id,
    description: scenario.description,
    status,
    reason: last?.reason ?? null,
    request: last?.request ?? null,
    response: last?.response ?? null,
    matchedLogLines: last?.matchedLogLines ?? [],
    asserts: last?.asserts ?? [],
    durationMs: now() - startedAt,
    steps: stepResults,
  };
}

function escapeRegExp(value) {
  return value.replace(/[.+?^${}()|[\]\\]/g, '\\$&');
}

function globMatch(pattern, value) {
  const regex = new RegExp(`^${pattern.split('*').map(escapeRegExp).join('.*')}$`);
  return regex.test(value);
}

function filterScenarios(scenarios, filter) {
  if (!filter) return scenarios;
  const patterns = Array.isArray(filter) ? filter : [filter];
  return scenarios.filter((scenario) => patterns.some((pattern) => globMatch(pattern, scenario.id)));
}

// Filtering by id/glob shouldn't silently break a scenario that depends on one the filter excluded
// — auto-include every transitive dependency of the filtered-in set. (The alternative — leaving a
// dependency out and letting the dependent scenario come back "skipped: dependency not run" — was
// considered and rejected: it makes `--filter` surprising for anyone who doesn't already know about
// the dependency.)
function withTransitiveDependencies(allScenarios, targetIds) {
  const byId = new Map(allScenarios.map((s) => [s.id, s]));
  const included = new Set(targetIds);
  const stack = [...targetIds];
  while (stack.length > 0) {
    const scenario = byId.get(stack.pop());
    for (const dep of scenario?.dependsOn ?? []) {
      if (!included.has(dep) && byId.has(dep)) {
        included.add(dep);
        stack.push(dep);
      }
    }
  }
  return allScenarios.filter((s) => included.has(s.id));
}

// Orders scenarios so every dependency runs before its dependents (Kahn's algorithm), preserving
// original array order as the tie-break among scenarios with no ordering constraint between them.
// Cycles are rejected at validation time (lib/schema.js); if one slips through anyway, whatever's
// left is appended in original order rather than looping forever.
function topologicalOrder(scenarios) {
  const byId = new Map(scenarios.map((s) => [s.id, s]));
  const remaining = new Set(scenarios.map((s) => s.id));
  const ordered = [];

  while (remaining.size > 0) {
    const ready = scenarios.filter(
      (s) => remaining.has(s.id) && (s.dependsOn ?? []).every((dep) => !byId.has(dep) || !remaining.has(dep))
    );
    if (ready.length === 0) {
      for (const id of remaining) ordered.push(byId.get(id));
      break;
    }
    for (const s of ready) {
      ordered.push(s);
      remaining.delete(s.id);
    }
  }

  return ordered;
}

function skippedResult(scenario, reason) {
  return { id: scenario.id, description: scenario.description, status: 'skipped', reason, asserts: [], steps: [], durationMs: 0 };
}

// Sequential by design — PLAN.md §6. No parallelism, no correlation IDs required.
async function runSuite(suite, { templatesDir, filter, onProgress, now } = {}) {
  const targets = filterScenarios(suite.scenarios, filter);
  const included = withTransitiveDependencies(suite.scenarios, targets.map((s) => s.id));
  const ordered = topologicalOrder(included);

  const statusById = {};
  const results = [];

  for (const scenario of ordered) {
    onProgress?.({ type: 'scenario:start', id: scenario.id });

    const failedDep = (scenario.dependsOn ?? []).find((dep) => statusById[dep] !== 'pass');
    let result;
    if (scenario.skip) {
      result = skippedResult(scenario, 'manually skipped');
    } else if (failedDep !== undefined) {
      result = skippedResult(scenario, `skipped: dependency "${failedDep}" did not pass`);
    } else {
      result = await runScenario(suite, scenario, { templatesDir, now });
    }

    statusById[scenario.id] = result.status;
    results.push(result);
    onProgress?.({ type: 'scenario:done', result });
  }

  return results;
}

export { runSuite, runScenario, filterScenarios };
