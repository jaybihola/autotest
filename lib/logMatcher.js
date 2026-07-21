import { readNewLines } from './logTailer.js';

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, Math.max(ms, 0)));
}

// Builds the per-needle assertion breakdown: one entry per logContains/logNotContains string, each
// with its own pass/fail and the actual log line involved (or null) — not just the aggregate
// status, so the UI can show exactly which checks passed/failed and what was actually seen.
function buildAsserts(containsState, notContainsState) {
  return [
    ...containsState.map((c) => ({
      type: 'logContains',
      expected: c.needle,
      actual: c.matchedLine,
      status: c.matchedLine !== null ? 'pass' : 'fail',
    })),
    ...notContainsState.map((c) => ({
      type: 'logNotContains',
      expected: c.needle,
      actual: c.matchedLine,
      status: c.matchedLine === null ? 'pass' : 'fail',
    })),
  ];
}

// Polls logFile from fromOffset until:
//  - all logContains strings have appeared across the accumulated new lines ("pass"), or
//  - any logNotContains string appears ("fail", short-circuits immediately), or
//  - timeoutMs elapses ("timeout" if logContains was non-empty and unsatisfied, else "pass").
// If both logContains and logNotContains are empty, returns "pass" immediately without waiting —
// PLAN.md §5.2: that shape means the scenario relies solely on a custom assertion.
async function waitForMatch({
  logFile,
  fromOffset,
  logContains = [],
  logNotContains = [],
  timeoutMs = 5000,
  pollIntervalMs = 100,
}) {
  if (logContains.length === 0 && logNotContains.length === 0) {
    return { status: 'pass', matchedLogLines: [], reason: null, asserts: [] };
  }

  const deadline = Date.now() + timeoutMs;
  let offset = fromOffset;
  const seenLines = [];
  const containsState = logContains.map((needle) => ({ needle, matchedLine: null }));
  const notContainsState = logNotContains.map((needle) => ({ needle, matchedLine: null }));

  // eslint-disable-next-line no-constant-condition
  while (true) {
    const { lines, newOffset } = readNewLines(logFile, offset);
    offset = newOffset;

    for (const line of lines) {
      seenLines.push(line);
      for (const forbidden of notContainsState) {
        if (forbidden.matchedLine === null && line.includes(forbidden.needle)) {
          forbidden.matchedLine = line;
        }
      }
      for (const needle of containsState) {
        if (needle.matchedLine === null && line.includes(needle.needle)) {
          needle.matchedLine = line;
        }
      }

      const badMatch = notContainsState.find((f) => f.matchedLine !== null);
      if (badMatch) {
        return {
          status: 'fail',
          matchedLogLines: seenLines,
          reason: `logNotContains matched: "${badMatch.needle}"`,
          asserts: buildAsserts(containsState, notContainsState),
        };
      }
    }

    if (logContains.length > 0 && containsState.every((c) => c.matchedLine !== null)) {
      return { status: 'pass', matchedLogLines: seenLines, reason: null, asserts: buildAsserts(containsState, notContainsState) };
    }

    const now = Date.now();
    if (now >= deadline) {
      if (logContains.length === 0) {
        return { status: 'pass', matchedLogLines: seenLines, reason: null, asserts: buildAsserts(containsState, notContainsState) };
      }
      const missing = containsState.filter((c) => c.matchedLine === null).map((c) => c.needle);
      return {
        status: 'timeout',
        matchedLogLines: seenLines,
        reason: `timed out waiting for: ${missing.join(', ')}`,
        asserts: buildAsserts(containsState, notContainsState),
      };
    }

    await sleep(Math.min(pollIntervalMs, deadline - now));
  }
}

export { waitForMatch };
