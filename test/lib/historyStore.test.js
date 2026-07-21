import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { saveRun, listHistory, loadRun, listRunsForSuite, rebuildIndex } from '../../lib/historyStore.js';

function tempHistoryRoot() {
  return path.join(os.tmpdir(), `autotest-history-store-${process.pid}-${Math.random().toString(36).slice(2)}`);
}

function run(overrides = {}) {
  return {
    suite: 'display-name',
    startedAt: '2026-01-01T00:00:00.000Z',
    finishedAt: '2026-01-01T00:00:01.000Z',
    results: [{ id: 'A-01', status: 'pass' }],
    ...overrides,
  };
}

test('saveRun writes the full run detail and an index line tagged with the routing suite name', () => {
  const root = tempHistoryRoot();
  const savedPath = saveRun(root, 'flat-suite', run({ suite: 'a totally different display name' }));

  assert.ok(fs.existsSync(savedPath));
  const { entries } = listHistory(root);
  assert.equal(entries.length, 1);
  assert.equal(entries[0].suite, 'flat-suite'); // routing name, not the mismatched display name
  assert.deepEqual(entries[0].counts, { pass: 1 });
});

test('saveRun supports suite routing names nested inside organizational subfolders', () => {
  const root = tempHistoryRoot();
  saveRun(root, 'team/checkout/order-flow', run({ results: [{ id: 'B-01', status: 'fail' }] }));

  const { entries } = listHistory(root);
  assert.equal(entries.length, 1);
  assert.equal(entries[0].suite, 'team/checkout/order-flow');
  assert.deepEqual(entries[0].counts, { fail: 1 });
});

test('listHistory sorts every suite\'s runs together by startedAt, most recent first', () => {
  const root = tempHistoryRoot();
  saveRun(root, 'suite-a', run({ startedAt: '2026-01-01T00:00:00.000Z' }));
  saveRun(root, 'suite-b', run({ startedAt: '2026-01-03T00:00:00.000Z' }));
  saveRun(root, 'suite-a', run({ startedAt: '2026-01-02T00:00:00.000Z' }));

  const { entries } = listHistory(root);
  assert.deepEqual(
    entries.map((e) => e.startedAt),
    ['2026-01-03T00:00:00.000Z', '2026-01-02T00:00:00.000Z', '2026-01-01T00:00:00.000Z']
  );
});

test('listHistory returns no entries and a null cursor when nothing has run yet', () => {
  const root = tempHistoryRoot();
  assert.deepEqual(listHistory(root), { entries: [], nextCursor: null });
});

test('listHistory paginates with limit + before, covering every entry exactly once', () => {
  const root = tempHistoryRoot();
  for (let i = 1; i <= 5; i++) {
    saveRun(root, 'suite-a', run({ startedAt: `2026-01-0${i}T00:00:00.000Z` }));
  }

  const page1 = listHistory(root, { limit: 2 });
  assert.equal(page1.entries.length, 2);
  assert.deepEqual(
    page1.entries.map((e) => e.startedAt),
    ['2026-01-05T00:00:00.000Z', '2026-01-04T00:00:00.000Z']
  );
  assert.ok(page1.nextCursor);

  const page2 = listHistory(root, { limit: 2, before: page1.nextCursor });
  assert.deepEqual(
    page2.entries.map((e) => e.startedAt),
    ['2026-01-03T00:00:00.000Z', '2026-01-02T00:00:00.000Z']
  );
  assert.ok(page2.nextCursor);

  const page3 = listHistory(root, { limit: 2, before: page2.nextCursor });
  assert.deepEqual(page3.entries.map((e) => e.startedAt), ['2026-01-01T00:00:00.000Z']);
  assert.equal(page3.nextCursor, null);
});

test('listHistory\'s compound cursor breaks ties when two entries share a startedAt timestamp', () => {
  // Two entries sharing a startedAt but with distinct fileNames — appended directly to the index
  // (rather than via two saveRun calls, which would derive the identical filename from the identical
  // startedAt and collide on disk) to isolate the cursor tie-break logic itself.
  const root = tempHistoryRoot();
  fs.mkdirSync(root, { recursive: true });
  const shared = '2026-01-01T00:00:00.000Z';
  const lines = [
    { suite: 'suite-a', fileName: 'a.json', startedAt: shared, finishedAt: shared, total: 1, counts: { pass: 1 } },
    { suite: 'suite-a', fileName: 'b.json', startedAt: shared, finishedAt: shared, total: 1, counts: { pass: 1 } },
    { suite: 'suite-a', fileName: 'c.json', startedAt: shared, finishedAt: shared, total: 1, counts: { pass: 1 } },
  ];
  fs.writeFileSync(path.join(root, 'index.jsonl'), lines.map((l) => JSON.stringify(l)).join('\n') + '\n');

  const page1 = listHistory(root, { limit: 1 });
  assert.equal(page1.entries.length, 1);
  assert.ok(page1.nextCursor);
  const page2 = listHistory(root, { limit: 1, before: page1.nextCursor });
  assert.equal(page2.entries.length, 1);
  assert.notEqual(page2.entries[0].fileName, page1.entries[0].fileName);
  const page3 = listHistory(root, { limit: 10, before: page2.nextCursor });
  assert.equal(page3.entries.length, 1);
  assert.equal(page3.nextCursor, null);
});

test('listHistory filters to one suite server-side', () => {
  const root = tempHistoryRoot();
  saveRun(root, 'suite-a', run());
  saveRun(root, 'suite-b', run());

  const { entries } = listHistory(root, { suite: 'suite-a' });
  assert.equal(entries.length, 1);
  assert.equal(entries[0].suite, 'suite-a');
});

test('loadRun returns the full detail for one saved run', () => {
  const root = tempHistoryRoot();
  saveRun(root, 'suite-a', run());
  const { entries } = listHistory(root);
  const loaded = loadRun(root, 'suite-a', entries[0].fileName);
  assert.deepEqual(loaded.results, [{ id: 'A-01', status: 'pass' }]);
});

test('listRunsForSuite returns every run for one suite, most-recent-first, with full detail', () => {
  const root = tempHistoryRoot();
  saveRun(root, 'suite-a', run({ startedAt: '2026-01-01T00:00:00.000Z' }));
  saveRun(root, 'suite-a', run({ startedAt: '2026-01-02T00:00:00.000Z' }));

  const runs = listRunsForSuite(root, 'suite-a');
  assert.equal(runs.length, 2);
  assert.equal(runs[0].run.startedAt, '2026-01-02T00:00:00.000Z');
});

test('rebuildIndex regenerates index.jsonl from the run files on disk, including nested suite names', () => {
  const root = tempHistoryRoot();
  saveRun(root, 'flat-suite', run());
  saveRun(root, 'team/checkout/order-flow', run({ results: [{ id: 'B-01', status: 'fail' }] }));

  fs.rmSync(path.join(root, 'index.jsonl'));
  rebuildIndex(root);

  const { entries } = listHistory(root);
  assert.equal(entries.length, 2);
  const suites = entries.map((e) => e.suite).sort();
  assert.deepEqual(suites, ['flat-suite', 'team/checkout/order-flow']);
});
