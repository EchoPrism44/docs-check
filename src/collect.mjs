// Step 1: find every JavaScript and TypeScript code block in a folder of Markdown/MDX files.
//
// A source can be a folder, a single .md/.mdx file, or a public git URL (cloned shallowly).
//
// To leave a block out on purpose, either:
//   - add "skip-check" after the language:          ```ts skip-check
//   - or put a comment on the line above the block: <!-- docs-check: skip -->
//                                               or  {/* docs-check: skip */}   (MDX)

import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const CODE_LANGS = new Set(['js', 'jsx', 'javascript', 'ts', 'tsx', 'typescript', 'mjs', 'cjs']);
const DOC_EXT = new Set(['.md', '.mdx', '.markdown']);
const SKIP_DIRS = new Set(['node_modules', '.git', 'dist', 'build', '.next', '.docusaurus']);
const SKIP_IN_FENCE = /(^|\s)(skip-check|nocheck|no-check)(\s|$)/i;
const SKIP_COMMENT = /^(<!--|\{\/\*)\s*docs-check:\s*skip\s*(-->|\*\/\})$/i;

/**
 * Returns { root, snippets, skipped }.
 * root:     the folder the file names are relative to.
 * snippets: [{ file, line, lang, code }], where line is the line of the opening fence.
 */
export function collectSnippets(source, { workDir, exclude = [] } = {}) {
  let root;
  let files;
  if (/^https?:\/\//.test(source)) {
    root = cloneRepo(source, workDir);
    files = [...walk(root)];
  } else {
    const abs = path.resolve(source);
    if (!fs.existsSync(abs)) throw new Error(`Docs path not found: ${source}`);
    if (fs.statSync(abs).isDirectory()) {
      root = abs;
      files = [...walk(abs)];
    } else {
      root = path.dirname(abs);
      files = [abs];
    }
  }

  const matchers = exclude.filter(Boolean).map(globToRegExp);
  const snippets = [];
  let skipped = 0;
  for (const file of files.sort()) {
    const rel = toPosix(path.relative(root, file));
    if (matchers.some((re) => re.test(rel))) continue;
    const found = fromMarkdown(fs.readFileSync(file, 'utf8'), rel);
    skipped += found.skipped;
    snippets.push(...found.snippets);
  }
  return { root, snippets, skipped };
}

function cloneRepo(url, workDir) {
  const dest = path.join(workDir, 'repo');
  fs.rmSync(dest, { recursive: true, force: true });
  console.log(`Cloning ${url} ...`);
  execFileSync('git', ['clone', '--depth', '1', '--quiet', url, dest], { stdio: 'inherit' });
  return dest;
}

function* walk(dir) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (SKIP_DIRS.has(entry.name)) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) yield* walk(full);
    else if (DOC_EXT.has(path.extname(entry.name).toLowerCase())) yield full;
  }
}

// Docs mark a section as describing removed or deprecated API with tags like these.
// Code in such a section shows old usage on purpose.
const OLD_SECTION = /<(Removed|Deprecated)Tag\b|\[!(REMOVED|DEPRECATED)\]|^#+ .*\b(removed|deprecated)\b/im;

/** Finds fenced code blocks (``` or ~~~) in Markdown or MDX text. */
export function fromMarkdown(text, file) {
  const snippets = [];
  let skipped = 0;
  const lines = text.replace(/\r\n/g, '\n').split('\n');
  let open = null; // { fence, lang, start, skip, body: [] }
  let previous = '';
  let section = []; // text since the last heading, to spot "removed" sections
  lines.forEach((raw, i) => {
    const trimmed = raw.trim();
    if (!open) {
      if (/^#{1,6}\s/.test(trimmed)) section = [];
      section.push(raw);
      const m = trimmed.match(/^(`{3,}|~{3,})\s*([\w+-]*)(.*)$/);
      if (m) {
        open = {
          fence: m[1],
          lang: m[2].toLowerCase(),
          start: i + 1,
          skip: SKIP_IN_FENCE.test(m[3]) || SKIP_COMMENT.test(previous),
          body: [],
          indent: raw.match(/^\s*/)[0],
        };
      }
      if (trimmed) previous = trimmed;
      return;
    }
    if (trimmed.startsWith(open.fence) && trimmed.replace(/[`~]/g, '') === '') {
      if (CODE_LANGS.has(open.lang)) {
        if (open.skip) skipped++;
        else {
          const snippet = { file, line: open.start, lang: normLang(open.lang), code: dedent(stripDiffMarkers(open.body, open.indent).join('\n')) };
          if (OLD_SECTION.test(section.join('\n'))) snippet.oldOnPurpose = true;
          snippets.push(snippet);
        }
      }
      open = null;
      previous = '';
      return;
    }
    open.body.push(raw);
  });
  return { snippets, skipped };
}

/** Very small glob support: ** (any folders), * (anything but /), ? (one character). */
export function globToRegExp(glob) {
  let re = '';
  const g = toPosix(glob.trim()).replace(/^\.\//, '');
  for (let i = 0; i < g.length; i++) {
    const c = g[i];
    if (c === '*' && g[i + 1] === '*') {
      re += g[i + 2] === '/' ? '(?:.*/)?' : '.*';
      i += g[i + 2] === '/' ? 2 : 1;
    } else if (c === '*') re += '[^/]*';
    else if (c === '?') re += '[^/]';
    else re += c.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  // A plain folder name ("legacy" or "legacy/") also excludes everything inside it.
  if (!/[*?]/.test(g)) re = `${re.replace(/\/$/, '')}(?:/.*)?`;
  return new RegExp(`^${re}$`);
}

function toPosix(p) {
  return p.split(path.sep).join('/');
}

function normLang(lang) {
  return ['ts', 'tsx', 'typescript'].includes(lang) ? 'ts' : 'js';
}

// Removes the indentation shared by every line. Line count is kept, so a line number inside
// the snippet maps straight back to the docs file.
function dedent(code) {
  const lines = code.replace(/\s+$/, '').split('\n');
  const indents = lines.filter((l) => l.trim()).map((l) => l.match(/^ */)[0].length);
  const min = indents.length ? Math.min(...indents) : 0;
  return lines.map((l) => l.slice(min)).join('\n');
}

// Some docs highlight added/removed lines by starting them with "+" or "-" in column 0
// while the real code is indented. Remove those markers (dropping "-" lines), so the
// block is checked as the reader would end up writing it.
export function stripDiffMarkers(lines, fenceIndent = '') {
  // A block nested in a tag is indented as a whole; markers sit at the fence's column.
  const body = fenceIndent ? lines.map((l) => (l.startsWith(fenceIndent) ? l.slice(fenceIndent.length) : l)) : lines;
  const nonBlank = body.filter((l) => l.trim());
  const marked = nonBlank.filter((l) => /^[+-](\s|$)/.test(l));
  if (marked.length === 0) return lines;
  const othersIndented = nonBlank.every((l) => /^[+-](\s|$)/.test(l) || /^\s/.test(l));
  if (!othersIndented) return lines;
  return body.filter((l) => !/^-(\s|$)/.test(l)).map((l) => (/^[+](\s|$)/.test(l) ? ' ' + l.slice(1) : l));
}
