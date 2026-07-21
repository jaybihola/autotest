import { readNewLines } from './logTailer.js';

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, Math.max(ms, 0)));
}

// Recursive structural equality — not JSON.stringify (key order would produce false negatives for
// structurally-equal objects) — arrays, plain objects, and primitives via Object.is.
function deepEqual(a, b) {
  if (Object.is(a, b)) return true;
  if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null) return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  const aKeys = Object.keys(a);
  const bKeys = Object.keys(b);
  if (aKeys.length !== bKeys.length) return false;
  return aKeys.every((key) => Object.prototype.hasOwnProperty.call(b, key) && deepEqual(a[key], b[key]));
}

// Each matcher: (actual, ...args) => { pass, expected }. `expected` is what gets recorded/rendered
// alongside `actual` — not necessarily the raw arg (e.g. toMatch renders the RegExp source).
const MATCHERS = {
  toBe: (a, e) => ({ pass: Object.is(a, e), expected: e }),
  toEqual: (a, e) => ({ pass: deepEqual(a, e), expected: e }),
  toContain: (a, e) => ({ pass: (typeof a === 'string' || Array.isArray(a)) && a.includes(e), expected: e }),
  toHaveLength: (a, e) => ({ pass: a != null && a.length === e, expected: e }),
  toBeDefined: (a) => ({ pass: a !== undefined, expected: '(defined)' }),
  toBeUndefined: (a) => ({ pass: a === undefined, expected: '(undefined)' }),
  toBeNull: (a) => ({ pass: a === null, expected: null }),
  toBeTruthy: (a) => ({ pass: !!a, expected: '(truthy)' }),
  toBeFalsy: (a) => ({ pass: !a, expected: '(falsy)' }),
  toBeGreaterThan: (a, e) => ({ pass: typeof a === 'number' && a > e, expected: `> ${e}` }),
  toBeGreaterThanOrEqual: (a, e) => ({ pass: typeof a === 'number' && a >= e, expected: `>= ${e}` }),
  toBeLessThan: (a, e) => ({ pass: typeof a === 'number' && a < e, expected: `< ${e}` }),
  toBeLessThanOrEqual: (a, e) => ({ pass: typeof a === 'number' && a <= e, expected: `<= ${e}` }),
  toMatch: (a, e) => {
    const re = e instanceof RegExp ? e : new RegExp(e);
    return { pass: typeof a === 'string' && re.test(a), expected: String(re) };
  },
  toBeOneOf: (a, e) => ({ pass: Array.isArray(e) && e.some((item) => deepEqual(a, item)), expected: e }),
};

// Polls readNewLines from a FIXED fromOffset (never advanced across calls — see
// lib/assertionEngine.js design note in the plan: an advancing shared cursor would let one timed-
// out call silently consume log content a later, independent call still needs, and would require
// assert.log*() calls to be written in exact chronological log order). Every call only ever sees
// content written at-or-after this step's own request — never anything stale from before it.
// `needles` is always an array here — logContains/logNotContains pass a single-element array,
// logContainsAny passes the full OR set — so "does any needle match this batch of lines" is one
// piece of logic shared by both.
async function pollForNeedles(logFile, fromOffset, needles, { timeoutMs, pollIntervalMs = 100 }) {
  const deadline = Date.now() + timeoutMs;
  // eslint-disable-next-line no-constant-condition
  while (true) {
    const { lines } = readNewLines(logFile, fromOffset);
    for (const line of lines) {
      const needle = needles.find((n) => line.includes(n));
      if (needle !== undefined) return { found: true, line, needle };
    }
    const now = Date.now();
    if (now >= deadline) return { found: false, line: null, needle: null };
    await sleep(Math.min(pollIntervalMs, deadline - now));
  }
}

// Builds the single `assert` binding exposed to scenario/shared-assertion code: callable
// (`assert(value, label?)` → chainable matchers, never throws on a failed check so subsequent
// calls in the same code block always still run) plus `.logContains`/`.logNotContains` (async,
// polling-based) hanging off the same function object — one identifier, matching the calling
// convention the user asked for (`Assert.LogContains`-style), not a separate expect/assert split.
function createAssert({ recorder, source = 'inline', logFile, fromOffset, defaultTimeoutMs, matchedLogLines }) {
  function buildChain(actual, negated, label) {
    const chain = {};
    Object.defineProperty(chain, 'not', { get: () => buildChain(actual, !negated, label) });
    for (const [name, matcher] of Object.entries(MATCHERS)) {
      chain[name] = (...args) => {
        let result;
        try {
          result = matcher(actual, ...args);
        } catch (err) {
          recorder.push({
            type: 'error',
            source,
            description: label ?? null,
            expected: null,
            actual: `threw: ${err.message}`,
            status: 'error',
          });
          throw err; // a bug in the user's own code (e.g. malformed regex) — halts remaining checks
        }
        const pass = negated ? !result.pass : result.pass;
        recorder.push({
          type: 'assert',
          matcher: name,
          negated,
          source,
          description: label ?? null,
          expected: result.expected,
          actual,
          status: pass ? 'pass' : 'fail',
        });
        return chain;
      };
    }
    return chain;
  }

  function assertFn(actual, label) {
    return buildChain(actual, false, label);
  }

  assertFn.logContains = async (needle, opts = {}) => {
    const { found, line } = await pollForNeedles(logFile, fromOffset, [needle], {
      timeoutMs: opts.timeoutMs ?? defaultTimeoutMs,
    });
    if (found) matchedLogLines.push(line);
    recorder.push({
      type: 'logContains',
      source,
      description: opts.label ?? null,
      expected: needle,
      actual: line,
      status: found ? 'pass' : 'fail',
    });
    return found;
  };

  assertFn.logNotContains = async (needle, opts = {}) => {
    const { found, line } = await pollForNeedles(logFile, fromOffset, [needle], {
      timeoutMs: opts.timeoutMs ?? defaultTimeoutMs,
    });
    if (found) matchedLogLines.push(line);
    recorder.push({
      type: 'logNotContains',
      source,
      description: opts.label ?? null,
      expected: needle,
      actual: found ? line : null,
      status: found ? 'fail' : 'pass',
    });
    return !found;
  };

  // "AND" across log checks needs no dedicated API — calling logContains/logNotContains several
  // times already requires every one of them to pass for the step to pass. "OR" does need its own
  // primitive: independently calling logContains('A') then logContains('B') would record two rows,
  // one of which legitimately "fails" even when the OR as a whole should pass — logContainsAny
  // polls for every needle in the same pass and records exactly one itemized entry, pass if any of
  // them showed up.
  assertFn.logContainsAny = async (needles, opts = {}) => {
    const { found, line, needle } = await pollForNeedles(logFile, fromOffset, needles, {
      timeoutMs: opts.timeoutMs ?? defaultTimeoutMs,
    });
    if (found) matchedLogLines.push(line);
    recorder.push({
      type: 'logContains',
      source,
      description: opts.label ?? `any of ${JSON.stringify(needles)}`,
      expected: needles,
      actual: found ? line : null,
      status: found ? 'pass' : 'fail',
    });
    return found ? needle : null;
  };

  return assertFn;
}

function isIdentifierChar(ch) {
  return ch !== undefined && /[A-Za-z0-9_$]/.test(ch);
}

// Skips a quoted string/template literal starting at the opening `quote` char (index i); returns
// the index of the closing quote (not past it — the caller's own loop advances past it).
// Unterminated strings walk to the end of the code rather than looping forever.
function skipStringLiteral(code, i, quote) {
  let j = i + 1;
  while (j < code.length) {
    if (code[j] === '\\') {
      j += 2;
      continue;
    }
    if (code[j] === quote) return j;
    j++;
  }
  return j;
}

// Finds the ')' matching the '(' at openIndex, skipping over nested parens/brackets/strings/
// comments so a paren inside a string or a nested call doesn't confuse the depth count.
function findMatchingParen(code, openIndex) {
  let depth = 0;
  for (let i = openIndex; i < code.length; i++) {
    const ch = code[i];
    if (ch === '"' || ch === "'" || ch === '`') {
      i = skipStringLiteral(code, i, ch);
      continue;
    }
    if (ch === '/' && code[i + 1] === '/') {
      const nl = code.indexOf('\n', i);
      i = nl === -1 ? code.length : nl;
      continue;
    }
    if (ch === '/' && code[i + 1] === '*') {
      const close = code.indexOf('*/', i + 2);
      i = close === -1 ? code.length : close + 1;
      continue;
    }
    if (ch === '(') depth++;
    else if (ch === ')') {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

// Splits a call's argument text on top-level commas only — e.g. distinguishes `a, b` (two args)
// from `foo(a, b)` (one arg, itself a call) by tracking paren/bracket/brace depth and skipping
// over string contents.
function splitTopLevelArgs(text) {
  const args = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === '"' || ch === "'" || ch === '`') {
      i = skipStringLiteral(text, i, ch);
      continue;
    }
    if (ch === '(' || ch === '[' || ch === '{') depth++;
    else if (ch === ')' || ch === ']' || ch === '}') depth--;
    else if (ch === ',' && depth === 0) {
      args.push(text.slice(start, i));
      start = i + 1;
    }
  }
  args.push(text.slice(start));
  return args;
}

// Rewrites bare `assert(<expr>)` calls (a single argument, no explicit label already given) into
// `assert(<expr>, "<expr source text>")`, so the Check column can show what was actually being
// tested (e.g. "response.status") instead of a generic "assert(...).toBe()" for every row. Only
// touches `assert(` — not `assert.logContains(`/`assert.logNotContains(` (already have a clear
// needle-based label) and not calls that already pass a label (a top-level comma in the argument
// list). This is a purely static, textual source rewrite: the sandbox has no runtime reflection
// over the caller's source, so capturing "what expression was this" can only happen by scanning
// the code text itself, once, before it's compiled into a Function (see lib/runEngine.js).
function injectAssertLabels(code) {
  let result = '';
  let i = 0;
  while (i < code.length) {
    const ch = code[i];
    if (ch === '"' || ch === "'" || ch === '`') {
      const end = skipStringLiteral(code, i, ch);
      result += code.slice(i, end + 1);
      i = end + 1;
      continue;
    }
    if (ch === '/' && code[i + 1] === '/') {
      const nl = code.indexOf('\n', i);
      const stop = nl === -1 ? code.length : nl;
      result += code.slice(i, stop);
      i = stop;
      continue;
    }
    if (ch === '/' && code[i + 1] === '*') {
      const close = code.indexOf('*/', i + 2);
      const stop = close === -1 ? code.length : close + 2;
      result += code.slice(i, stop);
      i = stop;
      continue;
    }

    const isBareAssertCall =
      code.startsWith('assert', i) &&
      !isIdentifierChar(code[i - 1]) &&
      code[i + 6] !== '.' &&
      /^\s*\(/.test(code.slice(i + 6, i + 26));
    if (isBareAssertCall) {
      const parenStart = code.indexOf('(', i + 6);
      const parenEnd = findMatchingParen(code, parenStart);
      if (parenEnd !== -1) {
        const argText = code.slice(parenStart + 1, parenEnd);
        const args = splitTopLevelArgs(argText).map((a) => a.trim());
        const hasExactlyOneArg = args.length === 1 && args[0].length > 0;
        result += hasExactlyOneArg ? `assert(${args[0]}, ${JSON.stringify(args[0])})` : code.slice(i, parenEnd + 1);
        i = parenEnd + 1;
        continue;
      }
    }

    result += ch;
    i++;
  }
  return result;
}

export { createAssert, deepEqual, injectAssertLabels };
