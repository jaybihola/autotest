import { EventEmitter } from 'node:events';
import crypto from 'node:crypto';

// In-memory only — runs don't need to survive a server restart. Persisted results (lib/resultsStore.js)
// are the durable record; this registry exists purely so an SSE client can attach mid-run and replay
// what it missed.
const runs = new Map();

function createRun(suiteName, filter) {
  const runId = crypto.randomUUID();
  const run = {
    runId,
    suiteName,
    filter,
    status: 'running',
    events: [],
    emitter: new EventEmitter(),
    results: null,
  };
  runs.set(runId, run);
  return run;
}

function recordEvent(run, event) {
  run.events.push(event);
  run.emitter.emit('event', event);
}

function finishRun(run, results) {
  run.status = 'done';
  run.results = results;
  recordEvent(run, { type: 'run:done' });
}

function failRun(run, error) {
  run.status = 'error';
  run.error = error;
  recordEvent(run, { type: 'run:error', error });
}

function getRun(runId) {
  return runs.get(runId);
}

export { createRun, recordEvent, finishRun, failRun, getRun };
