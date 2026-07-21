import fs from 'node:fs';
import path from 'node:path';
import { loadSuite, suiteJsonPath, templatesDirFor, saveSuiteBundle, listSuiteNames } from '../lib/suiteStore.js';
import { validateSuite } from '../lib/schema.js';
import { runSuite } from '../lib/runEngine.js';
import { saveRun, listHistory, loadRun, listRunsForSuite, deleteSuiteHistory } from '../lib/historyStore.js';
import { createRun, recordEvent, finishRun, failRun, getRun } from './runRegistry.js';
import { streamRun } from './sse.js';

// Suite names are folder paths now — suites can live inside purely-organizational subfolders
// (suites/team/checkout/order-flow). The client sends a suite name through encodeURIComponent,
// which percent-encodes internal "/" as "%2F"; Node's URL.pathname preserves that undecoded, so it
// arrives here as one URL segment (parts[N]) exactly like every flat name already did — decode
// first, then validate the slash-joined path (each segment restricted, no "..", no empty/leading/
// trailing slash).
const SAFE_NESTED_NAME = /^[a-zA-Z0-9_-]+(\/[a-zA-Z0-9_-]+)*$/;
const SAFE_FILENAME = /^[a-zA-Z0-9_.-]+\.json$/;

function safeName(name) {
  let decoded;
  try {
    decoded = typeof name === 'string' ? decodeURIComponent(name) : undefined;
  } catch {
    decoded = undefined;
  }
  if (typeof decoded !== 'string' || !SAFE_NESTED_NAME.test(decoded)) {
    throw new Error(`invalid name: "${name}"`);
  }
  return decoded;
}

function safeFileName(name) {
  if (typeof name !== 'string' || !SAFE_FILENAME.test(name)) {
    throw new Error(`invalid file name: "${name}"`);
  }
  return name;
}

const SAFE_BASE_NAME = /^[a-zA-Z0-9_-]+$/;

function safeBaseName(name) {
  if (typeof name !== 'string' || !SAFE_BASE_NAME.test(name)) {
    throw new Error(`invalid name: "${name}"`);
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

function createRoutes({ suitesDir, historyRoot }) {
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

  async function handle(req, res, pathname, searchParams) {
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

    // PUT /api/suites/:suite — body is the full assembled suite object (the "bundle"); validated
    // before writing. saveSuiteBundle splits it onto disk (suite.json meta + scenarios/*.json +
    // code/*.js + shared/*.js), creating the suite's folder structure if it doesn't exist yet.
    if (req.method === 'PUT' && parts.length === 3 && parts[0] === 'api' && parts[1] === 'suites') {
      const suiteName = safeName(parts[2]);
      const body = await readJsonBody(req);
      const errors = validateSuite(body);
      if (errors.length > 0) return sendJson(res, 400, { errors });
      saveSuiteBundle(suitesDir, suiteName, body);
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

    // DELETE /api/suites/:suite/templates/:template — removes a template file. Does not check
    // whether any scenario still references it (same as deleting a shared assertion) — a scenario
    // that does will fail at run time with a clear "template not found" error instead.
    if (
      req.method === 'DELETE' &&
      parts.length === 5 &&
      parts[0] === 'api' &&
      parts[1] === 'suites' &&
      parts[3] === 'templates'
    ) {
      const suiteName = safeName(parts[2]);
      const fileName = safeFileName(parts[4]);
      const filePath = path.join(templatesDirFor(suitesDir, suiteName), fileName);
      if (!fs.existsSync(filePath)) return sendJson(res, 404, { error: `template "${fileName}" not found` });
      fs.rmSync(filePath);
      return sendJson(res, 200, { ok: true });
    }

    // POST /api/suites/:suite/templates/:template/rename — body { newName } (bare name, no
    // ".json" — matches what the "+ add template" prompt already collects). A real fs.renameSync
    // rather than a client-side write-new+delete-old, so there's no window where both or neither
    // file exists if a request fails partway through.
    if (
      req.method === 'POST' &&
      parts.length === 6 &&
      parts[0] === 'api' &&
      parts[1] === 'suites' &&
      parts[3] === 'templates' &&
      parts[5] === 'rename'
    ) {
      const suiteName = safeName(parts[2]);
      const fileName = safeFileName(parts[4]);
      const body = (await readJsonBody(req)) ?? {};
      const newFileName = `${safeBaseName(body.newName)}.json`;
      const dir = templatesDirFor(suitesDir, suiteName);
      const oldPath = path.join(dir, fileName);
      const newPath = path.join(dir, newFileName);
      if (!fs.existsSync(oldPath)) return sendJson(res, 404, { error: `template "${fileName}" not found` });
      if (newFileName !== fileName && fs.existsSync(newPath)) {
        return sendJson(res, 409, { error: `"${newFileName}" already exists` });
      }
      fs.renameSync(oldPath, newPath);
      return sendJson(res, 200, { name: newFileName });
    }

    // POST /api/runs — body { suite, filter? }. Starts the run in the background, returns { runId }
    // immediately; progress + result are retrieved via the SSE stream below.
    if (req.method === 'POST' && pathname === '/api/runs') {
      const body = (await readJsonBody(req)) ?? {};
      const suiteName = safeName(body.suite);
      if (!fs.existsSync(suiteJsonPath(suitesDir, suiteName))) {
        return sendJson(res, 400, { error: `suite "${suiteName}" not found` });
      }
      const { suite, templatesDir } = loadSuite(suitesDir, suiteName);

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
          const savedPath = saveRun(historyRoot, suiteName, { suite: suite.name, startedAt, finishedAt, results });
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

    // GET /api/history?limit=&before=&suite= — a page of every suite's runs, tagged with which suite
    // each belongs to, most recent first. Suite history is global by default; filtering to one suite
    // is a `suite` query param resolved server-side against the lightweight history/index.jsonl (see
    // lib/historyStore.js), not a client-side re-filter of one giant fetched list.
    if (req.method === 'GET' && pathname === '/api/history') {
      const limitParam = Number.parseInt(searchParams.get('limit') ?? '', 10);
      const limit = Number.isFinite(limitParam) && limitParam > 0 ? limitParam : 50;
      const before = searchParams.get('before') || undefined;
      const suite = searchParams.get('suite') || undefined;
      return sendJson(res, 200, listHistory(historyRoot, { suite, limit, before }));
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
      const filePath = path.join(historyRoot, suiteName, fileName);
      if (!fs.existsSync(filePath)) return sendJson(res, 404, { error: `result "${fileName}" not found` });
      return sendJson(res, 200, loadRun(historyRoot, suiteName, fileName));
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
      const history = listRunsForSuite(historyRoot, suiteName)
        .map(({ fileName, run }) => {
          const result = run.results.find((r) => r.id === scenarioId);
          if (!result) return null;
          return {
            fileName,
            startedAt: run.startedAt,
            status: result.status,
            reason: result.reason ?? null,
            durationMs: result.durationMs ?? null,
          };
        })
        .filter(Boolean);
      return sendJson(res, 200, history);
    }

    // DELETE /api/suites/:suite/history — removes every saved run for this suite (does not touch
    // the suite's scenarios/templates/etc., only its run history).
    if (req.method === 'DELETE' && parts.length === 4 && parts[0] === 'api' && parts[1] === 'suites' && parts[3] === 'history') {
      const suiteName = safeName(parts[2]);
      deleteSuiteHistory(historyRoot, suiteName);
      return sendJson(res, 200, { ok: true });
    }

    return sendJson(res, 404, { error: `no route for ${req.method} ${pathname}` });
  }

  return handle;
}

export { createRoutes };
