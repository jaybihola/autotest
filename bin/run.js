#!/usr/bin/env node
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadSuite } from '../lib/suiteStore.js';
import { runSuite } from '../lib/runEngine.js';
import { saveRun } from '../lib/historyStore.js';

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

// Handles both the current itemized shape and the flat legacy shape saved by pre-upgrade runs on
// disk (see lib/assertionEngine.js / public/js/workbench.js's assertLabel for the same fallback).
// `description` is auto-captured from the source text of assert(...)'s argument (see
// lib/assertionEngine.js's injectAssertLabels) when the scenario code didn't supply its own label.
function assertLabel(a) {
  if (a.type === 'assert') {
    const desc = a.description ? a.description.replace(/\s+/g, ' ').trim() : '(value)';
    return `${desc} — ${a.negated ? 'not.' : ''}${a.matcher}()`;
  }
  if (a.type === 'logContains') return a.description ?? `logContains(${JSON.stringify(a.expected)})`;
  if (a.type === 'logNotContains') return a.description ?? `logNotContains(${JSON.stringify(a.expected)})`;
  if (a.type === 'error') return 'assertion error';
  if (a.type === 'assertionCode') return 'assertion code (legacy)';
  return a.type;
}

// Only fail/error entries print — keeps a fully green run exactly as quiet as before; this is
// itemized detail for when something needs attention, not a verbose trace of everything that ran.
function printAsserts(asserts, indent) {
  for (const a of asserts ?? []) {
    if (a.status === 'pass') continue;
    const icon = a.status === 'error' ? '⚠' : '✖';
    const src = a.source && a.source !== 'inline' ? ` [${a.source}]` : '';
    console.log(`${indent}${icon} ${assertLabel(a)}${src} — expected ${JSON.stringify(a.expected)}, got ${JSON.stringify(a.actual)}`);
  }
}

function printSummary(results) {
  const idWidth = Math.max(2, ...results.map((r) => r.id.length));
  for (const r of results) {
    const idCol = r.id.padEnd(idWidth);
    const desc = r.description ?? '';
    const line = `${statusIcon(r.status)} ${idCol}  ${desc}`;
    console.log(r.reason ? `${line}\n    ${r.reason}` : line);

    const steps = r.steps?.length ? r.steps : [r];
    const multi = steps.length > 1;
    steps.forEach((step, i) => {
      const indent = multi ? `      [${step.name ?? `step ${i + 1}`}] ` : '    ';
      printAsserts(step.asserts, indent);
    });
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
  const historyRoot = path.join(ROOT, 'history');
  const { suite, templatesDir } = loadSuite(suitesDir, args.suite);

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

  const savedPath = saveRun(historyRoot, args.suite, { suite: suite.name, startedAt, finishedAt, results });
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
