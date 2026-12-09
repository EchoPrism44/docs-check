// Entry point for the GitHub Action: turns the action's inputs into command-line options.
import { spawnSync } from 'node:child_process';
import path from 'node:path';

const env = process.env;
const lines = (s) => (s || '').split('\n').map((l) => l.trim()).filter((l) => l && !l.startsWith('#'));

const args = [env.DC_PATH || 'docs'];
for (const pin of lines(env.DC_PINS)) args.push('--pin', pin);
if (env.DC_VERSIONS_FROM) args.push('--versions-from', env.DC_VERSIONS_FROM);
for (const glob of lines(env.DC_EXCLUDE)) args.push('--exclude', glob);
args.push('--fail-on', env.DC_FAIL_ON || 'broken');
args.push('--report-dir', env.DC_REPORT_DIR || 'docs-check-report');

const cli = path.join(path.dirname(new URL(import.meta.url).pathname), 'cli.mjs');
const r = spawnSync(process.execPath, [cli, ...args], { stdio: 'inherit' });
process.exit(r.status ?? 2);
