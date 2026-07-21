import path from 'node:path';
import { listSuiteNames, resultsDirFor } from './loadSuite.js';
import { listResults, loadResult } from './resultsStore.js';

// Aggregates every suite's run history into one list, each entry tagged with which suite it
// belongs to — backs the Workbench's global "Suite history" view (filtered by suite client-side,
// against this one fetched list, rather than re-fetched per suite). Tags with the folder-derived
// routing name (what listSuiteNames returns, and what every other suite-scoped endpoint expects),
// not the run's own `suite` field (that's suite.json's display name — the two aren't guaranteed to
// match, and the routing name is what the client needs to fetch this run's full detail).
function listAllResults(suitesRoot) {
  const runs = [];
  for (const suiteName of listSuiteNames(suitesRoot)) {
    for (const filePath of listResults(resultsDirFor(suitesRoot, suiteName))) {
      const run = loadResult(filePath);
      const counts = run.results.reduce((acc, r) => {
        acc[r.status] = (acc[r.status] ?? 0) + 1;
        return acc;
      }, {});
      runs.push({
        suite: suiteName,
        fileName: path.basename(filePath),
        startedAt: run.startedAt,
        finishedAt: run.finishedAt,
        total: run.results.length,
        counts,
      });
    }
  }
  runs.sort((a, b) => (a.startedAt < b.startedAt ? 1 : a.startedAt > b.startedAt ? -1 : 0));
  return runs;
}

export { listAllResults };
