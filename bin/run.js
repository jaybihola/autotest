#!/usr/bin/env node
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadSuite } from '../lib/loadSuite.js';
import { runSuite } from '../lib/runEngine.js';
import { saveResults } from '../lib/resultsStore.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(__dirname, '..');

function parseArgs(argv) {
  const args = { filter: [] };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--suite') args.suite = argv[++i];
    else if (arg === '--filter') args.filter.push(argv[++i]);
    else if (arg.startsWith('--suite=')) args.suite = arg.slice('--suite='.length);
    else if (arg.startsWith('--filter=')) args.filter.push(arg.slice('--filter='.length));
  }
  return args;
}

function statusIcon(status) {
  return { pass: '✔', fail: '✖', error: '⚠', skipped: '⏭' }[status] ?? '?';
}

function printSummary(results) {
  const idWidth = Math.max(2, ...results.map((r) => r.id.length));
  for (const r of results) {
    const idCol = r.id.padEnd(idWidth);
    const desc = r.description ?? '';
    const line = `${statusIcon(r.status)} ${idCol}  ${desc}`;
    console.log(r.reason ? `${line}\n    ${r.reason}` : line);
  }

  const counts = results.reduce((acc, r) => {
    acc[r.status] = (acc[r.status] ?? 0) + 1;
    return acc;
  }, {});
  console.log('');
  console.log(
    `${results.length} scenarios — ${counts.pass ?? 0} passed, ${counts.fail ?? 0} failed, ${counts.error ?? 0} errored, ${counts.skipped ?? 0} skipped`
  );
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (!args.suite) {
    console.error('Usage: run.js --suite <name> [--filter <id-or-glob>]...');
    process.exit(2);
  }

  const suitesDir = path.join(ROOT, 'suites');
  const { suite, templatesDir, resultsDir } = loadSuite(suitesDir, args.suite);

  const startedAt = new Date().toISOString();
  const results = await runSuite(suite, {
    templatesDir,
    filter: args.filter.length > 0 ? args.filter : undefined,
    onProgress: (event) => {
      if (event.type === 'scenario:start') {
        console.log(`… running ${event.id}`);
      }
    },
  });
  const finishedAt = new Date().toISOString();

  console.log('');
  printSummary(results);

  const savedPath = saveResults(resultsDir, { suite: suite.name, startedAt, finishedAt, results });
  console.log(`\nSaved results to ${savedPath}`);

  // "skipped" (manual, or cascaded from a failed dependency) doesn't independently fail the run —
  // a deliberately skipped scenario isn't a bug, and a dependency's own fail/error already trips
  // this below on its own.
  const hasFailures = results.some((r) => r.status === 'fail' || r.status === 'error');
  process.exit(hasFailures ? 1 : 0);
}

main().catch((err) => {
  console.error(err.stack ?? err.message);
  process.exit(1);
});
