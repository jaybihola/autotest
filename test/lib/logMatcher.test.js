import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { waitForMatch } from '../../lib/logMatcher.js';
import { getEOF } from '../../lib/logTailer.js';

function tempLogFile() {
  const file = path.join(os.tmpdir(), `autotest-logmatcher-${process.pid}-${Math.random().toString(36).slice(2)}.log`);
  fs.writeFileSync(file, '');
  return file;
}

test('waitForMatch passes once all logContains strings appear', async () => {
  const logFile = tempLogFile();
  const fromOffset = getEOF(logFile);
  setTimeout(() => fs.appendFileSync(logFile, 'validation failed: quantity\n'), 50);

  const result = await waitForMatch({
    logFile,
    fromOffset,
    logContains: ['validation failed', 'quantity'],
    timeoutMs: 2000,
    pollIntervalMs: 20,
  });

  assert.equal(result.status, 'pass');
  assert.equal(result.matchedLogLines.length, 1);
});

test('waitForMatch times out (as fail, per runEngine) when logContains never appears', async () => {
  const logFile = tempLogFile();
  const fromOffset = getEOF(logFile);

  const result = await waitForMatch({
    logFile,
    fromOffset,
    logContains: ['never appears'],
    timeoutMs: 200,
    pollIntervalMs: 20,
  });

  assert.equal(result.status, 'timeout');
});

test('waitForMatch fails immediately when logNotContains appears', async () => {
  const logFile = tempLogFile();
  const fromOffset = getEOF(logFile);
  setTimeout(() => fs.appendFileSync(logFile, 'validation failed\n'), 30);

  const result = await waitForMatch({
    logFile,
    fromOffset,
    logNotContains: ['validation failed'],
    timeoutMs: 2000,
    pollIntervalMs: 20,
  });

  assert.equal(result.status, 'fail');
  assert.match(result.reason, /logNotContains matched/);
});

test('waitForMatch passes if logNotContains never appears within timeout', async () => {
  const logFile = tempLogFile();
  const fromOffset = getEOF(logFile);

  const result = await waitForMatch({
    logFile,
    fromOffset,
    logNotContains: ['validation failed'],
    timeoutMs: 150,
    pollIntervalMs: 20,
  });

  assert.equal(result.status, 'pass');
});

test('waitForMatch ignores lines written before fromOffset', async () => {
  const logFile = tempLogFile();
  fs.appendFileSync(logFile, 'validation failed (stale, before request)\n');
  const fromOffset = getEOF(logFile);

  const result = await waitForMatch({
    logFile,
    fromOffset,
    logNotContains: ['validation failed'],
    timeoutMs: 150,
    pollIntervalMs: 20,
  });

  assert.equal(result.status, 'pass');
});
