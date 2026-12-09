#!/usr/bin/env node
// ChainManual docs-check: finds JavaScript and TypeScript examples in your docs that no longer
// work with the packages a developer installs today.
//
// Usage: node src/cli.mjs <docs folder | file | git URL> [options]   (see --help)

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import v8 from 'node:v8';
import { spawnSync } from 'node:child_process';
import { collectSnippets } from './collect.mjs';
import { importedPackages, installPackages, typeCheck } from './check.mjs';
import { reportToGitHub, writeReport } from './report.mjs';

const HELP = `
docs-check: find code examples in your docs that no longer work.

  node src/cli.mjs <source> [options]

Source:
  a folder of .md/.mdx files, a single file, or a public git URL

Options:
  --pin name=version       check against this version (or range) instead of the latest.
                           Repeat for more packages.
  --versions-from <file>   take versions from a package.json (dependencies, devDependencies,
                           peerDependencies) for the packages your examples import
  --exclude <glob>         leave out matching files, relative to the source folder,
                           e.g. "legacy/**" or "**/changelog.md". Repeatable.
  --fail-on <level>        broken (default): exit 1 when an example is broken
                           review:  also exit 1 for examples that need a look
                           never:   always exit 0, just report
  --report-dir <dir>       where to write report.md and report.json (default: docs-check-report)
  --work-dir <dir>         scratch folder for installed packages (default: system temp)

Leave a block out on purpose with \`\`\`ts skip-check, or a comment on the line above it:
  <!-- docs-check: skip -->     or in MDX:  {/* docs-check: skip */}
`;

export function parseArgs(argv) {
  const opts = { source: null, pins: {}, versionsFrom: null, exclude: [], failOn: 'broken', reportDir: 'docs-check-report', workDir: null };
  const next = (i, flag) => {
    if (i >= argv.length) throw new Error(`${flag} needs a value`);
    return argv[i];
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '-h' || a === '--help') opts.help = true;
    else if (a === '--pin') addPin(opts.pins, next(++i, a));
    else if (a === '--versions-from') opts.versionsFrom = next(++i, a);
    else if (a === '--exclude') opts.exclude.push(next(++i, a));
    else if (a === '--fail-on') opts.failOn = next(++i, a);
    else if (a === '--report-dir') opts.reportDir = next(++i, a);
    else if (a === '--work-dir') opts.workDir = next(++i, a);
    else if (a.startsWith('--')) throw new Error(`Unknown option: ${a}`);
    else if (!opts.source) opts.source = a;
    else throw new Error(`Unexpected argument: ${a}`);
  }
  if (!['broken', 'review', 'never'].includes(opts.failOn)) throw new Error('--fail-on must be broken, review or never');
  return opts;
}

function addPin(pins, spec) {
  const s = spec.trim();
  if (!s) return;
  // "name=version", also allowing scoped names like @scope/pkg=1.2.3
  const at = s.lastIndexOf('=');
  if (at < 1) throw new Error(`--pin expects name=version, e.g. --pin viem=2.21.0 (got "${spec}")`);
  pins[s.slice(0, at).trim()] = s.slice(at + 1).trim();
}

/** Versions from a package.json, for the given packages. Local links (workspace:, file:) are ignored. */
export function pinsFromPackageJson(file, packages) {
  const pkg = JSON.parse(fs.readFileSync(file, 'utf8'));
  const all = { ...pkg.peerDependencies, ...pkg.devDependencies, ...pkg.dependencies };
  const pins = {};
  for (const name of packages) {
    const range = all[name];
    if (range && !/^(workspace|file|link|portal|git|github|https?):/.test(range)) pins[name] = range;
  }
  return pins;
}

// Large docs sites need more memory than Node allows by default; restart with a bigger limit.
function ensureMemory() {
  const limitMb = v8.getHeapStatistics().heap_size_limit / 1024 / 1024;
  if (limitMb >= 4000 || process.env.DOCS_CHECK_RESPAWNED) return;
  const wantMb = Math.min(8192, Math.max(4096, Math.floor((os.totalmem() / 1024 / 1024) * 0.6)));
  const r = spawnSync(process.execPath, [`--max-old-space-size=${wantMb}`, ...process.argv.slice(1)], {
    stdio: 'inherit',
    env: { ...process.env, DOCS_CHECK_RESPAWNED: '1' },
  });
  process.exit(r.status ?? 2);
}

export async function main(argv) {
  const opts = parseArgs(argv);
  if (opts.help || !opts.source) {
    console.log(HELP);
    return opts.help ? 0 : 2;
  }
  const onGitHub = process.env.GITHUB_ACTIONS === 'true';
  const workDir = path.resolve(opts.workDir || fs.mkdtempSync(path.join(process.env.RUNNER_TEMP || os.tmpdir(), 'docs-check-')));
  fs.mkdirSync(workDir, { recursive: true });

  const { root, snippets, skipped } = collectSnippets(opts.source, { workDir, exclude: opts.exclude });
  console.log(`Found ${snippets.length} JS/TS code examples${skipped ? ` (${skipped} more skipped on purpose)` : ''}.`);
  if (snippets.length === 0) {
    console.log('Nothing to check. Is the docs path right?');
    return 0;
  }

  const packages = [...new Set(snippets.flatMap((s) => importedPackages(s.code)))].sort();
  const pins = { ...(opts.versionsFrom ? pinsFromPackageJson(opts.versionsFrom, packages) : {}), ...opts.pins };
  for (const [name, version] of Object.entries(pins)) console.log(`  pinned: ${name}@${version}`);
  console.log(`Installing ${packages.length} package(s): ${packages.join(', ') || '(none)'}`);
  const { versions, failed } = installPackages(workDir, packages, pins);
  if (failed.length) console.log(`  could not install: ${failed.join(', ')}`);

  console.log('Type-checking examples ...');
  const results = typeCheck(workDir, snippets);

  const reportDir = path.resolve(opts.reportDir);
  const { counts, checked } = writeReport(reportDir, {
    source: opts.source,
    results,
    versions,
    failedInstalls: failed,
    skipped,
    pinned: Object.keys(pins).length > 0,
  });
  if (onGitHub) reportToGitHub({ root, results, counts, checked, skipped, versions, failOn: opts.failOn });

  console.log('');
  console.log(`Result: ${counts.broken} of ${checked} checkable examples are broken.`);
  console.log(`  OK: ${counts.pass}   Broken: ${counts.broken}   Needs review: ${counts.review}   Fragments not checked alone: ${counts.incomplete}`);
  console.log(`Full report: ${path.relative(process.cwd(), path.join(reportDir, 'report.md')) || reportDir}`);

  if (opts.failOn === 'never') return 0;
  if (counts.broken > 0) return 1;
  if (opts.failOn === 'review' && counts.review > 0) return 1;
  return 0;
}

// Run only when started directly (not when imported by the tests).
if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname)) {
  ensureMemory();
  main(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (err) => {
      console.error(`Error: ${err.message}`);
      process.exit(2);
    },
  );
}
