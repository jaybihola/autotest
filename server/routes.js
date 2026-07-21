import fs from 'node:fs';
import path from 'node:path';
import { validateSuite, assertValid } from '../lib/schema.js';
import { loadSuite, suiteDir, suiteJsonPath, templatesDirFor, resultsDirFor, listSuiteNames } from '../lib/loadSuite.js';
import { runSuite } from '../lib/runEngine.js';
import { saveResults, listResults, loadResult } from '../lib/resultsStore.js';
import { createRun, recordEvent, finishRun, failRun, getRun } from './runRegistry.js';
import { streamRun } from './sse.js';

const SAFE_NAME = /^[a-zA-Z0-9_-]+$/;
const SAFE_FILENAME = /^[a-zA-Z0-9_.-]+\.json$/;

function safeName(name) {
  if (typeof name !== 'string' || !SAFE_NAME.test(name)) {
    throw new Error(`invalid name: "${name}"`);
  }
  return name;
}

function safeFileName(name) {
  if (typeof name !== 'string' || !SAFE_FILENAME.test(name)) {
    throw new Error(`invalid file name: "${name}"`);
  }
  return name;
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      if (chunks.length === 0) return resolve(undefined);
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch (err) {
        reject(new Error(`invalid JSON body: ${err.message}`));
      }
    });
    req.on('error', reject);
  });
}

function sendJson(res, status, body) {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(body));
}

function suiteSummary(suiteName, suite) {
  return {
    name: suiteName,
    displayName: suite.name,
    description: suite.description ?? '',
    baseUrl: suite.baseUrl,
    logFile: suite.logFile,
    scenarioCount: suite.scenarios.length,
  };
}

function createRoutes({ suitesDir }) {
  function listSuites() {
    return listSuiteNames(suitesDir).map((suiteName) => {
      try {
        const { suite } = loadSuite(suitesDir, suiteName);
        return suiteSummary(suiteName, suite);
      } catch {
        return { name: suiteName, description: '(failed to parse)', scenarioCount: 0 };
      }
    });
  }

  async function handle(req, res, pathname) {
    const parts = pathname.split('/').filter(Boolean); // e.g. ['api','suites','my-suite','results']

    // GET /api/suites
    if (req.method === 'GET' && pathname === '/api/suites') {
      return sendJson(res, 200, listSuites());
    }

    // GET /api/suites/:suite
    if (req.method === 'GET' && parts.length === 3 && parts[0] === 'api' && parts[1] === 'suites') {
      const suiteName = safeName(parts[2]);
      if (!fs.existsSync(suiteJsonPath(suitesDir, suiteName))) {
        return sendJson(res, 404, { error: `suite "${suiteName}" not found` });
      }
      const { suite } = loadSuite(suitesDir, suiteName);
      return sendJson(res, 200, suite);
    }

    // PUT /api/suites/:suite — body is the full suite object; validated before writing. Creates the
    // suite's folder (and empty templates/ + results/ subfolders) if it doesn't exist yet.
    if (req.method === 'PUT' && parts.length === 3 && parts[0] === 'api' && parts[1] === 'suites') {
      const suiteName = safeName(parts[2]);
      const body = await readJsonBody(req);
      const errors = validateSuite(body);
      if (errors.length > 0) return sendJson(res, 400, { errors });
      fs.mkdirSync(templatesDirFor(suitesDir, suiteName), { recursive: true });
      fs.mkdirSync(resultsDirFor(suitesDir, suiteName), { recursive: true });
      fs.writeFileSync(suiteJsonPath(suitesDir, suiteName), JSON.stringify(body, null, 2));
      return sendJson(res, 200, { ok: true });
    }

    // GET /api/suites/:suite/templates — list template filenames for that suite.
    if (
      req.method === 'GET' &&
      parts.length === 4 &&
      parts[0] === 'api' &&
      parts[1] === 'suites' &&
      parts[3] === 'templates'
    ) {
      const suiteName = safeName(parts[2]);
      const dir = templatesDirFor(suitesDir, suiteName);
      const files = fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => f.endsWith('.json')) : [];
      return sendJson(res, 200, files);
    }

    // GET /api/suites/:suite/templates/:template — a template's raw JSON.
    if (
      req.method === 'GET' &&
      parts.length === 5 &&
      parts[0] === 'api' &&
      parts[1] === 'suites' &&
      parts[3] === 'templates'
    ) {
      const suiteName = safeName(parts[2]);
      const fileName = safeFileName(parts[4]);
      const filePath = path.join(templatesDirFor(suitesDir, suiteName), fileName);
      if (!fs.existsSync(filePath)) return sendJson(res, 404, { error: `template "${fileName}" not found` });
      return sendJson(res, 200, JSON.parse(fs.readFileSync(filePath, 'utf8')));
    }

    // PUT /api/suites/:suite/templates/:template — create/update a template's raw JSON.
    if (
      req.method === 'PUT' &&
      parts.length === 5 &&
      parts[0] === 'api' &&
      parts[1] === 'suites' &&
      parts[3] === 'templates'
    ) {
      const suiteName = safeName(parts[2]);
      const fileName = safeFileName(parts[4]);
      const body = await readJsonBody(req);
      if (typeof body !== 'object' || body === null || Array.isArray(body)) {
        return sendJson(res, 400, { error: 'template body must be a JSON object' });
      }
      const dir = templatesDirFor(suitesDir, suiteName);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, fileName), JSON.stringify(body, null, 2));
      return sendJson(res, 200, { ok: true });
    }

    // POST /api/runs — body { suite, filter? }. Starts the run in the background, returns { runId }
    // immediately; progress + result are retrieved via the SSE stream below.
    if (req.method === 'POST' && pathname === '/api/runs') {
      const body = (await readJsonBody(req)) ?? {};
      const suiteName = safeName(body.suite);
      if (!fs.existsSync(suiteJsonPath(suitesDir, suiteName))) {
        return sendJson(res, 400, { error: `suite "${suiteName}" not found` });
      }
      const { suite, templatesDir, resultsDir } = loadSuite(suitesDir, suiteName);

      const run = createRun(suiteName, body.filter);
      sendJson(res, 202, { runId: run.runId });

      const startedAt = new Date().toISOString();
      runSuite(suite, {
        templatesDir,
        filter: body.filter,
        onProgress: (event) => recordEvent(run, event),
      })
        .then((results) => {
          const finishedAt = new Date().toISOString();
          const savedPath = saveResults(resultsDir, { suite: suite.name, startedAt, finishedAt, results });
          finishRun(run, { results, savedPath });
        })
        .catch((err) => failRun(run, err.message));
      return;
    }

    // GET /api/runs/:runId/events — SSE stream of a run's progress.
    if (req.method === 'GET' && parts.length === 4 && parts[0] === 'api' && parts[1] === 'runs' && parts[3] === 'events') {
      const runId = parts[2];
      const run = getRun(runId);
      if (!run) return sendJson(res, 404, { error: `run "${runId}" not found` });
      return streamRun(req, res, run);
    }

    // GET /api/suites/:suite/results — list past runs for that suite, lightweight summary.
    if (
      req.method === 'GET' &&
      parts.length === 4 &&
      parts[0] === 'api' &&
      parts[1] === 'suites' &&
      parts[3] === 'results'
    ) {
      const suiteName = safeName(parts[2]);
      const files = listResults(resultsDirFor(suitesDir, suiteName));
      const summaries = files.map((filePath) => {
        const run = loadResult(filePath);
        const counts = run.results.reduce((acc, r) => {
          acc[r.status] = (acc[r.status] ?? 0) + 1;
          return acc;
        }, {});
        return {
          fileName: path.basename(filePath),
          suite: run.suite,
          startedAt: run.startedAt,
          finishedAt: run.finishedAt,
          total: run.results.length,
          counts,
        };
      });
      return sendJson(res, 200, summaries);
    }

    // GET /api/suites/:suite/results/:fileName — full detail for one run.
    if (
      req.method === 'GET' &&
      parts.length === 5 &&
      parts[0] === 'api' &&
      parts[1] === 'suites' &&
      parts[3] === 'results'
    ) {
      const suiteName = safeName(parts[2]);
      const fileName = safeFileName(parts[4]);
      const filePath = path.join(resultsDirFor(suitesDir, suiteName), fileName);
      if (!fs.existsSync(filePath)) return sendJson(res, 404, { error: `result "${fileName}" not found` });
      return sendJson(res, 200, loadResult(filePath));
    }

    // GET /api/suites/:suite/scenarios/:scenarioId/history — every past run's result for one
    // scenario id, most-recent-first. Lets the Workbench show a scenario's own history quickly
    // without the client fetching every run's full detail (every other scenario in it too) just
    // to pick one id back out.
    if (
      req.method === 'GET' &&
      parts.length === 6 &&
      parts[0] === 'api' &&
      parts[1] === 'suites' &&
      parts[3] === 'scenarios' &&
      parts[5] === 'history'
    ) {
      const suiteName = safeName(parts[2]);
      const scenarioId = decodeURIComponent(parts[4]);
      const files = listResults(resultsDirFor(suitesDir, suiteName));
      const history = files
        .map((filePath) => {
          const run = loadResult(filePath);
          const result = run.results.find((r) => r.id === scenarioId);
          if (!result) return null;
          return {
            fileName: path.basename(filePath),
            startedAt: run.startedAt,
            status: result.status,
            reason: result.reason ?? null,
            durationMs: result.durationMs ?? null,
          };
        })
        .filter(Boolean);
      return sendJson(res, 200, history);
    }

    return sendJson(res, 404, { error: `no route for ${req.method} ${pathname}` });
  }

  return handle;
}

export { createRoutes };
