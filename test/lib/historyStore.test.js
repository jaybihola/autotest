import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { listAllResults } from '../../lib/historyStore.js';

function makeSuite(root, suiteName) {
  fs.mkdirSync(path.join(root, suiteName, 'templates'), { recursive: true });
  fs.mkdirSync(path.join(root, suiteName, 'results'), { recursive: true });
  fs.writeFileSync(
    path.join(root, suiteName, 'suite.json'),
    JSON.stringify({ name: suiteName, baseUrl: 'http://localhost', logFile: '/tmp/x.log', scenarios: [] })
  );
}

function saveRun(root, suiteName, fileName, run) {
  fs.writeFileSync(path.join(root, suiteName, 'results', fileName), JSON.stringify(run));
}

function tempSuitesRoot() {
  return path.join(os.tmpdir(), `autotest-history-store-${process.pid}-${Math.random().toString(36).slice(2)}`);
}

test('listAllResults aggregates runs across every suite, tagged with the folder-derived name', () => {
  const root = tempSuitesRoot();
  makeSuite(root, 'flat-suite');
  makeSuite(root, 'team/checkout/order-flow');

  saveRun(root, 'flat-suite', '2026-01-01T00-00-00-000Z.json', {
    suite: 'a totally different display name', // deliberately mismatched from the folder name
    startedAt: '2026-01-01T00:00:00.000Z',
    finishedAt: '2026-01-01T00:00:01.000Z',
    results: [{ id: 'A-01', status: 'pass' }],
  });
  saveRun(root, 'team/checkout/order-flow', '2026-01-02T00-00-00-000Z.json', {
    suite: 'order-flow',
    startedAt: '2026-01-02T00:00:00.000Z',
    finishedAt: '2026-01-02T00:00:01.000Z',
    results: [{ id: 'B-01', status: 'fail' }],
  });

  const runs = listAllResults(root);
  assert.equal(runs.length, 2);

  // Tagged with the routing name (folder path), not the mismatched suite.json display name.
  const flat = runs.find((r) => r.fileName === '2026-01-01T00-00-00-000Z.json');
  assert.equal(flat.suite, 'flat-suite');
  assert.deepEqual(flat.counts, { pass: 1 });

  const nested = runs.find((r) => r.fileName === '2026-01-02T00-00-00-000Z.json');
  assert.equal(nested.suite, 'team/checkout/order-flow');
  assert.deepEqual(nested.counts, { fail: 1 });
});

test('listAllResults sorts every suite\'s runs together by startedAt, most recent first', () => {
  const root = tempSuitesRoot();
  makeSuite(root, 'suite-a');
  makeSuite(root, 'suite-b');

  saveRun(root, 'suite-a', '2026-01-01T00-00-00-000Z.json', {
    suite: 'suite-a',
    startedAt: '2026-01-01T00:00:00.000Z',
    finishedAt: '2026-01-01T00:00:01.000Z',
    results: [],
  });
  saveRun(root, 'suite-b', '2026-01-03T00-00-00-000Z.json', {
    suite: 'suite-b',
    startedAt: '2026-01-03T00:00:00.000Z',
    finishedAt: '2026-01-03T00:00:01.000Z',
    results: [],
  });
  saveRun(root, 'suite-a', '2026-01-02T00-00-00-000Z.json', {
    suite: 'suite-a',
    startedAt: '2026-01-02T00:00:00.000Z',
    finishedAt: '2026-01-02T00:00:01.000Z',
    results: [],
  });

  const runs = listAllResults(root);
  assert.deepEqual(
    runs.map((r) => r.startedAt),
    ['2026-01-03T00:00:00.000Z', '2026-01-02T00:00:00.000Z', '2026-01-01T00:00:00.000Z']
  );
});

test('listAllResults returns an empty array when no suite has any runs yet', () => {
  const root = tempSuitesRoot();
  makeSuite(root, 'suite-a');
  assert.deepEqual(listAllResults(root), []);
});
