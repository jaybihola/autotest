#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadSuite, saveSuiteBundle } from '../lib/suiteStore.js';
import { importCsv } from '../lib/csvImport.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(__dirname, '..');

function parseArgs(argv) {
  const args = { overwrite: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--suite') args.suite = argv[++i];
    else if (arg === '--file') args.file = argv[++i];
    else if (arg === '--overwrite') args.overwrite = true;
    else if (arg.startsWith('--suite=')) args.suite = arg.slice('--suite='.length);
    else if (arg.startsWith('--file=')) args.file = arg.slice('--file='.length);
  }
  return args;
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  if (!args.suite || !args.file) {
    console.error('Usage: import-csv.js --suite <name> --file <path.csv> [--overwrite]');
    console.error('CSV columns: id, name, description, url, method, asserts (any order; only');
    console.error('id/url required). asserts is "field=value;field2=value2" -> assert(...).toBe(...)');
    console.error('lines. Everything else (headers, template, body, dependsOn, skip) is left blank');
    console.error('for you to fill in by hand afterward.');
    process.exit(2);
  }

  const suitesDir = path.join(ROOT, 'suites');
  const csvText = fs.readFileSync(args.file, 'utf8');
  const { scenarios: imported, errors } = importCsv(csvText);

  if (errors.length > 0) {
    console.error(`${errors.length} row(s) could not be imported:`);
    errors.forEach((e) => console.error(`  - ${e}`));
  }
  if (imported.length === 0) {
    console.error('Nothing to import.');
    process.exit(1);
  }

  const { suite } = loadSuite(suitesDir, args.suite);
  const indexById = new Map(suite.scenarios.map((s, i) => [s.id, i]));

  let added = 0;
  let replaced = 0;
  let skipped = 0;
  for (const scenario of imported) {
    if (indexById.has(scenario.id)) {
      if (!args.overwrite) {
        console.error(`  - skipping "${scenario.id}": already exists in "${args.suite}" (pass --overwrite to replace)`);
        skipped++;
        continue;
      }
      suite.scenarios[indexById.get(scenario.id)] = scenario;
      replaced++;
    } else {
      suite.scenarios.push(scenario);
      indexById.set(scenario.id, suite.scenarios.length - 1);
      added++;
    }
  }

  if (added > 0 || replaced > 0) saveSuiteBundle(suitesDir, args.suite, suite);

  console.log(`Imported into "${args.suite}": ${added} added, ${replaced} replaced, ${skipped} skipped.`);
  if (errors.length > 0 || skipped > 0) process.exit(1);
}

main();
