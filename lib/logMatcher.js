import { readNewLines } from './logTailer.js';

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, Math.max(ms, 0)));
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
    return { status: 'pass', matchedLogLines: [], reason: null };
  }

  const deadline = Date.now() + timeoutMs;
  let offset = fromOffset;
  const seenLines = [];
  const remaining = new Set(logContains);

  // eslint-disable-next-line no-constant-condition
  while (true) {
    const { lines, newOffset } = readNewLines(logFile, offset);
    offset = newOffset;

    for (const line of lines) {
      seenLines.push(line);
      for (const forbidden of logNotContains) {
        if (line.includes(forbidden)) {
          return {
            status: 'fail',
            matchedLogLines: seenLines,
            reason: `logNotContains matched: "${forbidden}"`,
          };
        }
      }
      for (const needle of Array.from(remaining)) {
        if (line.includes(needle)) {
          remaining.delete(needle);
        }
      }
    }

    if (logContains.length > 0 && remaining.size === 0) {
      return { status: 'pass', matchedLogLines: seenLines, reason: null };
    }

    const now = Date.now();
    if (now >= deadline) {
      if (logContains.length === 0) {
        return { status: 'pass', matchedLogLines: seenLines, reason: null };
      }
      return {
        status: 'timeout',
        matchedLogLines: seenLines,
        reason: `timed out waiting for: ${Array.from(remaining).join(', ')}`,
      };
    }

    await sleep(Math.min(pollIntervalMs, deadline - now));
  }
}

export { waitForMatch };
