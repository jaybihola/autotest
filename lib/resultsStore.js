import fs from 'node:fs';
import path from 'node:path';

function timestampForFilename(iso) {
  return iso.replace(/[:.]/g, '-');
}

// run = { suite, startedAt, finishedAt, results } — see PLAN.md §5.4. resultsDir is already
// suite-specific (suites/<name>/results/), so the filename only needs the timestamp.
function saveResults(resultsDir, run) {
  fs.mkdirSync(resultsDir, { recursive: true });
  const filename = `${timestampForFilename(run.startedAt)}.json`;
  const filePath = path.join(resultsDir, filename);
  fs.writeFileSync(filePath, JSON.stringify(run, null, 2));
  return filePath;
}

function listResults(resultsDir) {
  if (!fs.existsSync(resultsDir)) return [];
  return fs
    .readdirSync(resultsDir)
    .filter((name) => name.endsWith('.json'))
    .sort()
    .reverse()
    .map((name) => path.join(resultsDir, name));
}

function loadResult(filePath) {
  return JSON.parse(fs.readFileSync(filePath, 'utf8'));
}

export { saveResults, listResults, loadResult };
