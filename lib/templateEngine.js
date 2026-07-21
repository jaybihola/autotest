// Minimal dot-path override engine — PLAN.md §5.3. Deliberately not a general JSONPath
// implementation: "key", "nested.key", "arr[0].key" only. No wildcards, no conditionals.

const PATH_SEGMENT = /^([^[]+)(\[(\d+)\])?$/;

function parseSegment(segment) {
  const match = segment.match(PATH_SEGMENT);
  if (!match) {
    throw new Error(`invalid override path segment: "${segment}"`);
  }
  const key = match[1];
  const index = match[3] !== undefined ? Number(match[3]) : undefined;
  return { key, index };
}

function setPath(target, dotPath, value) {
  const segments = dotPath.split('.').map(parseSegment);
  let cursor = target;

  segments.forEach(({ key, index }, i) => {
    const isLast = i === segments.length - 1;

    if (index === undefined) {
      if (isLast) {
        cursor[key] = value;
      } else {
        if (typeof cursor[key] !== 'object' || cursor[key] === null) {
          cursor[key] = {};
        }
        cursor = cursor[key];
      }
      return;
    }

    if (!Array.isArray(cursor[key])) {
      cursor[key] = [];
    }
    if (isLast) {
      cursor[key][index] = value;
    } else {
      if (typeof cursor[key][index] !== 'object' || cursor[key][index] === null) {
        cursor[key][index] = {};
      }
      cursor = cursor[key][index];
    }
  });
}

function applyOverrides(template, overrides = {}) {
  const result = structuredClone(template);
  for (const [dotPath, value] of Object.entries(overrides)) {
    setPath(result, dotPath, value);
  }
  return result;
}

// Inverse of setPath — reads a dot-path out of an object. Used by a step's `capture` to pull a
// value (e.g. a session token) out of {request, response, matchedLogLines} into a named var for
// later steps in the same scenario. Missing intermediate keys resolve to undefined, not a throw.
function getPath(source, dotPath) {
  const segments = dotPath.split('.').map(parseSegment);
  let cursor = source;
  for (const { key, index } of segments) {
    if (cursor == null) return undefined;
    cursor = cursor[key];
    if (index !== undefined) {
      if (cursor == null) return undefined;
      cursor = cursor[index];
    }
  }
  return cursor;
}

// Whole-value substitution only — an override value of exactly "${vars.name}" is replaced with
// vars.name's actual value (preserving its type, not stringifying it). No in-string interpolation
// ("prefix-${vars.name}-suffix" is left as literal text) — deliberately minimal, matching the
// dot-path override syntax's own "no wildcards, no conditionals" philosophy.
const VAR_REF = /^\$\{vars\.([a-zA-Z_$][a-zA-Z0-9_$]*)\}$/;

function resolveVars(overrides = {}, vars = {}) {
  const resolved = {};
  for (const [dotPath, value] of Object.entries(overrides)) {
    const match = typeof value === 'string' ? value.match(VAR_REF) : null;
    resolved[dotPath] = match ? vars[match[1]] : value;
  }
  return resolved;
}

export { applyOverrides, setPath, getPath, resolveVars };
