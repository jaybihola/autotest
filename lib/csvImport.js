// Hand-rolled CSV parsing + row-to-scenario-scaffold translation for the CSV import flow
// (bin/import-csv.js, and its browser-side mirror public/js/csvImport.js). No CSV library — the
// quoted-field support this needs (commas/newlines/escaped quotes inside a cell) is small and
// stable enough that a plain parser is clearer than a dependency, matching this project's
// zero-deps convention.
//
// Only meant to set up scaffolding: id, description, request.method, request.path, and (if an
// "asserts" column is present) expect.assertionCode. request.body is always {} and everything else
// a scenario can have (headers, template, overrides, dependsOn, skip) is left unset — the user
// fills those in by hand afterward, same as scoped.

// Scenario ids double as filenames on disk (see lib/schema.js's SAFE_ID) — reject anything else up
// front rather than letting a bad id fail later, deeper in the pipeline.
const SAFE_ID = /^[A-Za-z0-9_-]+$/;

// A dot-path / array-index chain for the LHS of assert(response.<field>) — e.g. "status",
// "body.userId", "body.items[0].id". Not a security boundary (assertionCode is already fully
// trusted/unsandboxed by design — see local-docs/PLAN.md §2) — this just catches CSV formatting
// mistakes early with a clear per-row error instead of a confusing generated-code syntax error.
const FIELD_PATH = /^[A-Za-z_$][A-Za-z0-9_$]*(\.[A-Za-z_$][A-Za-z0-9_$]*|\[\d+\])*$/;

// Minimal RFC4180-ish CSV tokenizer: quoted fields may contain commas/newlines/escaped `""`.
// Returns an array of rows, each an array of raw (untrimmed) cell strings.
function parseCsv(text) {
  const rows = [];
  let row = [];
  let field = '';
  let inQuotes = false;
  let i = 0;
  const n = text.length;

  function endField() {
    row.push(field);
    field = '';
  }
  function endRow() {
    endField();
    rows.push(row);
    row = [];
  }

  while (i < n) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"' && text[i + 1] === '"') {
        field += '"';
        i += 2;
        continue;
      }
      if (ch === '"') {
        inQuotes = false;
        i++;
        continue;
      }
      field += ch;
      i++;
      continue;
    }
    if (ch === '"') {
      inQuotes = true;
      i++;
      continue;
    }
    if (ch === ',') {
      endField();
      i++;
      continue;
    }
    if (ch === '\r' && text[i + 1] === '\n') {
      endRow();
      i += 2;
      continue;
    }
    if (ch === '\n' || ch === '\r') {
      endRow();
      i++;
      continue;
    }
    field += ch;
    i++;
  }
  // Trailing field/row when the file has no final newline.
  if (field.length > 0 || row.length > 0) endRow();

  // Drop wholly-blank lines (a single empty cell) — e.g. a trailing blank line before EOF.
  return rows.filter((r) => !(r.length === 1 && r[0] === ''));
}

// Header row -> lowercased/trimmed keys; every subsequent row becomes { [header]: cellValue }.
function rowsToRecords(rows) {
  if (rows.length === 0) return [];
  const header = rows[0].map((h) => h.trim().toLowerCase());
  return rows.slice(1).map((cells) => {
    const record = {};
    header.forEach((key, i) => {
      record[key] = (cells[i] ?? '').trim();
    });
    return record;
  });
}

// Numbers and true/false are emitted as literals; everything else is a quoted (and safely escaped)
// string, via JSON.stringify rather than hand-rolled quoting.
function coerceAssertValue(raw) {
  const trimmed = raw.trim();
  if (/^-?\d+(\.\d+)?$/.test(trimmed)) return trimmed;
  if (trimmed === 'true' || trimmed === 'false') return trimmed;
  return JSON.stringify(trimmed);
}

// "status=200;body.userId=1;body.title=Hello" -> one assert(...).toBe(...) line per pair. Splits
// each pair on the FIRST "=" only, so a value containing "=" (e.g. a token) still works.
function assertsToCode(asserts, rowLabel, errors) {
  if (!asserts) return '';
  const lines = [];
  for (const pair of asserts.split(';')) {
    const trimmedPair = pair.trim();
    if (!trimmedPair) continue;
    const eq = trimmedPair.indexOf('=');
    if (eq === -1) {
      errors.push(`${rowLabel}: assert "${trimmedPair}" is missing "=" (expected field=value)`);
      continue;
    }
    const field = trimmedPair.slice(0, eq).trim();
    const value = trimmedPair.slice(eq + 1);
    if (!FIELD_PATH.test(field)) {
      errors.push(`${rowLabel}: assert field "${field}" doesn't look like a valid response.<field> path`);
      continue;
    }
    lines.push(`assert(response.${field}).toBe(${coerceAssertValue(value)});`);
  }
  return lines.join('\n');
}

// Scenarios require a non-empty description — "name — description" when both are given, whichever
// one is given when only one is, and the scenario id itself as a last resort when neither is.
function combineDescription(name, description, id) {
  const trimmedName = (name ?? '').trim();
  const trimmedDescription = (description ?? '').trim();
  if (trimmedName && trimmedDescription) return `${trimmedName} — ${trimmedDescription}`;
  return trimmedName || trimmedDescription || id;
}

// One CSV record -> one scaffold scenario ({id, description, request, expect}), or null (with a
// reason pushed onto `errors`) if the row can't be converted at all (missing/invalid id or url).
function recordToScenario(record, rowNumber, errors) {
  const rowLabel = `row ${rowNumber}`;
  const id = (record.id ?? '').trim();
  if (!id) {
    errors.push(`${rowLabel}: missing "id"`);
    return null;
  }
  if (!SAFE_ID.test(id)) {
    errors.push(`${rowLabel}: id "${id}" must match ${SAFE_ID} (used as a filename on disk)`);
    return null;
  }
  const url = (record.url ?? '').trim();
  if (!url) {
    errors.push(`${rowLabel} (${id}): missing "url"`);
    return null;
  }

  const method = (record.method ?? '').trim().toUpperCase() || 'POST';
  const assertionCode = assertsToCode(record.asserts, rowLabel, errors);

  const scenario = {
    id,
    description: combineDescription(record.name, record.description, id),
    request: { method, path: url, body: {} },
    expect: {},
  };
  if (assertionCode) scenario.expect.assertionCode = assertionCode;
  return scenario;
}

// Converts full CSV text (expected columns: id, name, description, url, method, asserts — any
// order, method/asserts/name/description optional) into { scenarios, errors }. `scenarios` is ready
// to append to a suite's existing scenarios array; `errors` lists every row that couldn't be
// converted, with enough context (row number, id if known) to fix the source CSV and re-import.
function importCsv(text) {
  const records = rowsToRecords(parseCsv(text));
  const errors = [];
  const scenarios = [];
  const seenIds = new Set();

  records.forEach((record, i) => {
    const rowNumber = i + 2; // 1-indexed rows, plus the header row
    const scenario = recordToScenario(record, rowNumber, errors);
    if (!scenario) return;
    if (seenIds.has(scenario.id)) {
      errors.push(`row ${rowNumber}: duplicate id "${scenario.id}" within this CSV`);
      return;
    }
    seenIds.add(scenario.id);
    scenarios.push(scenario);
  });

  return { scenarios, errors };
}

export { parseCsv, importCsv };
