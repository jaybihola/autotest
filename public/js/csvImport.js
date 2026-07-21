// Browser-side mirror of lib/csvImport.js — same CSV parsing + row-to-scenario-scaffold logic,
// kept in sync by hand since public/js is loaded as classic (non-module) scripts and lib/ is Node
// ESM; there's no bundler in this project to share one file between the two runtimes. Only meant to
// set up scaffolding: id, description, request.method, request.path, and (if an "asserts" column is
// present) expect.assertionCode — everything else a scenario can have is left for the user to fill
// in by hand afterward. See lib/csvImport.js for the fuller design notes; keep both in step if
// either changes.

const CSV_IMPORT_SAFE_ID = /^[A-Za-z0-9_-]+$/;
const CSV_IMPORT_FIELD_PATH = /^[A-Za-z_$][A-Za-z0-9_$]*(\.[A-Za-z_$][A-Za-z0-9_$]*|\[\d+\])*$/;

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
  if (field.length > 0 || row.length > 0) endRow();

  return rows.filter((r) => !(r.length === 1 && r[0] === ''));
}

function csvRowsToRecords(rows) {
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

function coerceAssertValue(raw) {
  const trimmed = raw.trim();
  if (/^-?\d+(\.\d+)?$/.test(trimmed)) return trimmed;
  if (trimmed === 'true' || trimmed === 'false') return trimmed;
  return JSON.stringify(trimmed);
}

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
    if (!CSV_IMPORT_FIELD_PATH.test(field)) {
      errors.push(`${rowLabel}: assert field "${field}" doesn't look like a valid response.<field> path`);
      continue;
    }
    lines.push(`assert(response.${field}).toBe(${coerceAssertValue(value)});`);
  }
  return lines.join('\n');
}

function combineDescription(name, description, id) {
  const trimmedName = (name ?? '').trim();
  const trimmedDescription = (description ?? '').trim();
  if (trimmedName && trimmedDescription) return `${trimmedName} — ${trimmedDescription}`;
  return trimmedName || trimmedDescription || id;
}

function csvRecordToScenario(record, rowNumber, errors) {
  const rowLabel = `row ${rowNumber}`;
  const id = (record.id ?? '').trim();
  if (!id) {
    errors.push(`${rowLabel}: missing "id"`);
    return null;
  }
  if (!CSV_IMPORT_SAFE_ID.test(id)) {
    errors.push(`${rowLabel}: id "${id}" must match ${CSV_IMPORT_SAFE_ID} (used as a filename on disk)`);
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

// Converts full CSV text into { scenarios, errors } — see lib/csvImport.js's importCsv for the
// column/error-reporting contract this mirrors exactly.
function importCsv(text) {
  const records = csvRowsToRecords(parseCsv(text));
  const errors = [];
  const scenarios = [];
  const seenIds = new Set();

  records.forEach((record, i) => {
    const rowNumber = i + 2;
    const scenario = csvRecordToScenario(record, rowNumber, errors);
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
