// Fast tests with no network access. Run: npm test
import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { collectSnippets, fromMarkdown, globToRegExp } from '../src/collect.mjs';
import { parseArgs, pinsFromPackageJson } from '../src/cli.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const docs = path.join(here, 'fixtures', 'docs');

test('finds JS/TS blocks and records the line of the opening fence', () => {
  const { snippets } = fromMarkdown('# Title\n\n```ts\nconst a = 1\n```\n\n```bash\nnpm i\n```\n', 'a.md');
  assert.equal(snippets.length, 1);
  assert.deepEqual(snippets[0], { file: 'a.md', line: 3, lang: 'ts', code: 'const a = 1' });
});

test('keeps line count so errors map back to the docs line', () => {
  const { snippets } = fromMarkdown('```js\n\n  foo()\n  bar()\n```', 'b.md');
  assert.equal(snippets[0].code, '\nfoo()\nbar()');
});

test('skip markers: fence option, HTML comment and MDX comment', () => {
  const text = [
    '```ts skip-check', 'a()', '```',
    '<!-- docs-check: skip -->', '```ts', 'b()', '```',
    '{/* docs-check: skip */}', '', '```ts', 'c()', '```',
    '```ts', 'd()', '```',
  ].join('\n');
  const { snippets, skipped } = fromMarkdown(text, 'c.md');
  assert.equal(skipped, 3);
  assert.deepEqual(snippets.map((s) => s.code), ['d()']);
});

test('a skip comment only applies to the block right after it', () => {
  const text = ['<!-- docs-check: skip -->', 'Some text.', '```ts', 'a()', '```'].join('\n');
  assert.equal(fromMarkdown(text, 'd.md').snippets.length, 1);
});

test('globs', () => {
  assert.ok(globToRegExp('legacy/**').test('legacy/a/b.md'));
  assert.ok(globToRegExp('legacy').test('legacy/b.md'));
  assert.ok(globToRegExp('**/changelog.md').test('changelog.md'));
  assert.ok(globToRegExp('**/changelog.md').test('x/y/changelog.md'));
  assert.ok(!globToRegExp('*.md').test('x/y.md'));
  assert.ok(!globToRegExp('legacy').test('legacy-guide.md'));
});

test('collects the fixture docs, honouring skips and excludes', () => {
  const { snippets, skipped } = collectSnippets(docs, { exclude: ['legacy/**'] });
  assert.equal(skipped, 2);
  assert.deepEqual(snippets.map((s) => `${s.file}:${s.line}`), [
    'guides/connect.mdx:8',
    'guides/migration.md:5',
    'quickstart.md:5',
    'quickstart.md:15',
    'quickstart.md:29',
  ]);
});

test('parses options', () => {
  const o = parseArgs(['docs', '--pin', '@scope/pkg=^1.2', '--pin', 'viem=2.0.0', '--exclude', 'a/**', '--fail-on', 'never']);
  assert.equal(o.source, 'docs');
  assert.deepEqual(o.pins, { '@scope/pkg': '^1.2', viem: '2.0.0' });
  assert.deepEqual(o.exclude, ['a/**']);
  assert.equal(o.failOn, 'never');
  assert.throws(() => parseArgs(['docs', '--fail-on', 'sometimes']));
  assert.throws(() => parseArgs(['docs', '--pin', 'viem']));
});

test('versions from package.json, ignoring local links', () => {
  const pins = pinsFromPackageJson(path.join(here, 'fixtures', 'package.json'), ['ethers', 'viem']);
  assert.deepEqual(pins, { ethers: '^5.7.2' });
});
