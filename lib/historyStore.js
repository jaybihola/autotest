import fs from 'node:fs';
import path from 'node:path';

// history/ is the single, top-level, cross-suite run-history store (superseding each suite's own
// results/ folder — "global history" already treats every suite's runs as one collection, so they
// live in one place rather than scattered per suite). history/index.jsonl is a lightweight,
// append-only metadata index — one line per run — so listing/pagination never has to parse every
// full run-detail file, only the (much smaller) index. Same SQL-migration-seam note as
// lib/suiteStore.js: saveRun/listHistory/loadRun/listRunsForSuite are the only filesystem-touching
// functions here; a future SQL-backed implementation swaps their bodies for DB reads/writes while
// keeping this same input/output contract — GET /api/history stays the de facto export surface.

function indexPath(historyRoot) {
  return path.join(historyRoot, 'index.jsonl');
}

function runDir(historyRoot, suiteName) {
  return path.join(historyRoot, suiteName);
}

function timestampForFilename(iso) {
  return iso.replace(/[:.]/g, '-');
}

function summarize(suiteName, fileName, run) {
  const counts = run.results.reduce((acc, r) => {
    acc[r.status] = (acc[r.status] ?? 0) + 1;
    return acc;
  }, {});
  return { suite: suiteName, fileName, startedAt: run.startedAt, finishedAt: run.finishedAt, total: run.results.length, counts };
}

// run = { suite, startedAt, finishedAt, results }. Writes the full-detail file under
// history/<suiteName>/, appends one lightweight summary line to history/index.jsonl. Returns the
// saved file's path. fs.appendFileSync is atomic-enough for this tool's real concurrency profile
// (one long-lived serve.js process, occasionally alongside a manually-invoked CLI run) — not a
// multi-writer-safe design; rebuildIndex() below is the recovery path if the index ever drifts.
function saveRun(historyRoot, suiteName, run) {
  const dir = runDir(historyRoot, suiteName);
  fs.mkdirSync(dir, { recursive: true });
  const fileName = `${timestampForFilename(run.startedAt)}.json`;
  const filePath = path.join(dir, fileName);
  fs.writeFileSync(filePath, JSON.stringify(run, null, 2));
  fs.appendFileSync(indexPath(historyRoot), `${JSON.stringify(summarize(suiteName, fileName, run))}\n`);
  return filePath;
}

function readIndexEntries(historyRoot) {
  const idxPath = indexPath(historyRoot);
  if (!fs.existsSync(idxPath)) return [];
  return fs
    .readFileSync(idxPath, 'utf8')
    .split('\n')
    .filter((line) => line.trim().length > 0)
    .map((line) => JSON.parse(line));
}

// Sort key: (startedAt desc, fileName desc) — fileName is the tie-break so two runs sharing a
// millisecond timestamp still get a stable, unambiguous order and a well-defined pagination cursor.
function compareDesc(a, b) {
  if (a.startedAt !== b.startedAt) return a.startedAt < b.startedAt ? 1 : -1;
  if (a.fileName !== b.fileName) return a.fileName < b.fileName ? 1 : -1;
  return 0;
}

function cursorOf(entry) {
  return `${entry.startedAt}|${entry.fileName}`;
}

function parseCursor(cursor) {
  const idx = cursor.lastIndexOf('|');
  return { startedAt: cursor.slice(0, idx), fileName: cursor.slice(idx + 1) };
}

// Reads the whole index (cheap — metadata only, never run bodies), optionally filters by suite,
// sorts most-recent-first, and returns one page starting strictly after `before` (a cursor from a
// previous page's nextCursor; omitted for page 1). nextCursor is null once nothing's left.
function listHistory(historyRoot, { suite, limit = 50, before } = {}) {
  let entries = readIndexEntries(historyRoot);
  if (suite) entries = entries.filter((e) => e.suite === suite);
  entries.sort(compareDesc);

  if (before) {
    const cursor = parseCursor(before);
    entries = entries.filter((e) => compareDesc(e, cursor) > 0);
  }

  const page = entries.slice(0, limit);
  const nextCursor = entries.length > limit ? cursorOf(page[page.length - 1]) : null;
  return { entries: page, nextCursor };
}

function loadRun(historyRoot, suiteName, fileName) {
  return JSON.parse(fs.readFileSync(path.join(runDir(historyRoot, suiteName), fileName), 'utf8'));
}

// Every past run's full detail for one suite, most-recent-first — backs the per-scenario-history
// route, which needs full run bodies (the index carries no per-scenario detail).
function listRunsForSuite(historyRoot, suiteName) {
  const dir = runDir(historyRoot, suiteName);
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir)
    .filter((name) => name.endsWith('.json'))
    .sort()
    .reverse()
    .map((fileName) => ({ fileName, run: loadRun(historyRoot, suiteName, fileName) }));
}

// Finds every "suite run directory" under historyRoot — a directory containing *.json run files
// directly — recursing through organizational-only subfolders first, exactly mirroring
// suiteStore.js's listSuiteNames (a suite/run-holding dir is a leaf; keep recursing until one is
// found). Needed because suite routing names may themselves contain "/" (nested suites), so a
// single-level readdir of historyRoot isn't enough to find every run dir.
function collectSuiteRunDirs(dir, relPath, out) {
  const entries = fs.readdirSync(dir, { withFileTypes: true });
  if (entries.some((e) => e.isFile() && e.name.endsWith('.json'))) {
    out.push(relPath);
    return;
  }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const entryRelPath = relPath ? `${relPath}/${entry.name}` : entry.name;
    collectSuiteRunDirs(path.join(dir, entry.name), entryRelPath, out);
  }
}

// Rescans every history/<suite>/*.json and regenerates index.jsonl from scratch — recovery if the
// index ever gets out of sync/corrupted/deleted, and what the one-off suite-layout migration uses to
// backfill the index after moving pre-existing result files into history/.
function rebuildIndex(historyRoot) {
  if (!fs.existsSync(historyRoot)) return;
  const suiteDirs = [];
  collectSuiteRunDirs(historyRoot, '', suiteDirs);

  const lines = [];
  for (const suiteName of suiteDirs) {
    for (const { fileName, run } of listRunsForSuite(historyRoot, suiteName)) {
      lines.push(JSON.stringify(summarize(suiteName, fileName, run)));
    }
  }
  fs.writeFileSync(indexPath(historyRoot), lines.length > 0 ? `${lines.join('\n')}\n` : '');
}

// Deletes every saved run for one suite and rebuilds the index from what's left on disk, rather than
// surgically filtering index.jsonl in place — reuses rebuildIndex's existing "directory listing is
// ground truth" recovery logic instead of a second, parallel way of keeping the index consistent.
function deleteSuiteHistory(historyRoot, suiteName) {
  const dir = runDir(historyRoot, suiteName);
  if (fs.existsSync(dir)) fs.rmSync(dir, { recursive: true, force: true });
  rebuildIndex(historyRoot);
}

export { saveRun, listHistory, loadRun, listRunsForSuite, rebuildIndex, deleteSuiteHistory };
