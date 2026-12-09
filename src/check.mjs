// Step 2: type-check every example against the packages a developer would install today.
//
// Why type-checking? Most docs breaks are API changes: a renamed function, a removed
// export, a changed parameter. TypeScript catches those without running anything,
// so no wallet, keys, testnet or funds are needed.

import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { builtinModules } from 'node:module';

const require = createRequire(import.meta.url);
const ts = require('typescript');

const BUILTINS = new Set([...builtinModules, ...builtinModules.map((m) => `node:${m}`)]);

// TypeScript error codes, grouped by what they usually mean in a docs example.
// "break"      = the example uses an API that doesn't exist (or changed) in the current SDK
// "incomplete" = the example is a fragment that relies on code shown elsewhere on the page
const BREAK_CODES = new Map([
  [2305, 'Import no longer exists in the package'],
  [2724, 'Import no longer exists (renamed?)'],
  [2614, 'Import no longer exists in the package'],
  [2339, 'Property or method no longer exists'],
  [2551, 'Property or method renamed'],
  [2554, 'Wrong number of arguments'],
  [2555, 'Wrong number of arguments'],
  [2345, 'Argument has the wrong type'],
  [2353, 'Option no longer accepted'],
  [2561, 'Option no longer accepted (renamed?)'],
  [2307, 'Package or module not found'],
  [2351, 'Not a constructor anymore'],
  [2349, 'Not callable anymore'],
  [2741, 'Required option missing'],
  [2322, 'Value has the wrong type'],
  [1005, 'Invalid code (missing comma or bracket)'],
  [1002, 'Invalid code (unclosed text quote)'],
]);
const INCOMPLETE_CODES = new Set([2304, 2552, 2582, 1375, 1378, 18004]);

/** Finds the npm packages a snippet imports (e.g. "viem", "@solana/web3.js"). */
export function importedPackages(code) {
  const found = new Set();
  const re = /(?:import\s[^'"]*?from\s*|import\s*\(\s*|require\s*\(\s*|^\s*import\s*)['"]([^'"]+)['"]/gm;
  for (const m of code.matchAll(re)) {
    const spec = m[1];
    // Skip local files, Node built-ins, and project path aliases like '@/components' or '~/lib'.
    if (/^(\.|\/|@\/|~|#)/.test(spec) || BUILTINS.has(spec)) continue;
    // Skip runtime-provided modules (Bun, Cloudflare, Deno's jsr:) and placeholders like 'pkg/...' or 'pkg/$dialect$'.
    if (isRuntimeModule(spec) || isPlaceholderModule(spec)) continue;
    const parts = spec.split('/');
    found.add(spec.startsWith('@') ? parts.slice(0, 2).join('/') : parts[0]);
  }
  return [...found];
}

const isRuntimeModule = (spec) => /^(bun|bun:.*|cloudflare:.*|jsr:.*|npm:.*|deno|deno:.*|node:.*)$/.test(spec);
const isPlaceholderModule = (spec) => /\.\.\.|…|\$|[<>{}]/.test(spec);

/** Installs every package the snippets need, at the latest version (or as pinned). */
export function installPackages(workDir, packages, pins = {}) {
  fs.mkdirSync(workDir, { recursive: true });
  fs.writeFileSync(path.join(workDir, 'package.json'), JSON.stringify({ name: 'scan-work', private: true, type: 'module' }, null, 2));
  const specs = packages.map((p) => (pins[p] ? `${p}@${pins[p]}` : `${p}@latest`));
  specs.push('@types/node@latest');
  // React examples need React's type package, or every component looks wrong to the checker.
  if (packages.includes('react') || packages.includes('react-dom') || packages.includes('next') || packages.includes('react-native')) {
    specs.push('@types/react@latest', '@types/react-dom@latest');
  }
  const failed = [];
  try {
    run(workDir, specs);
  } catch {
    // One bad package name (often a typo in the docs) shouldn't stop the scan.
    // Drop the names npm doesn't know and retry together; only then fall back to one by one.
    const known = specs.filter((spec) => {
      if (existsOnNpm(spec)) return true;
      failed.push(spec.replace(/@[^@]*$/, ''));
      return false;
    });
    try {
      run(workDir, known);
    } catch {
      for (const spec of known) {
        try { run(workDir, [spec]); } catch { failed.push(spec.replace(/@[^@]*$/, '')); }
      }
    }
  }
  installMissingPeers(workDir, packages);
  const versions = {};
  for (const p of packages) {
    try {
      versions[p] = JSON.parse(fs.readFileSync(path.join(workDir, 'node_modules', p, 'package.json'), 'utf8')).version;
    } catch { /* not installed */ }
  }
  return { versions, failed };
}

// SDKs often rely on helper ("peer") packages for their types. Without them the checker
// misreads the SDK, so install any that are missing. Two rounds covers peers of peers.
function installMissingPeers(workDir, packages) {
  const nm = path.join(workDir, 'node_modules');
  let toCheck = packages;
  for (let round = 0; round < 2 && toCheck.length; round++) {
    const missing = new Map();
    for (const p of toCheck) {
      let pkg;
      try { pkg = JSON.parse(fs.readFileSync(path.join(nm, p, 'package.json'), 'utf8')); } catch { continue; }
      for (const [name, range] of Object.entries(pkg.peerDependencies || {})) {
        if (pkg.peerDependenciesMeta?.[name]?.optional) continue;
        if (!fs.existsSync(path.join(nm, name))) missing.set(name, range);
      }
    }
    for (const [name, range] of missing) {
      try { run(workDir, [`${name}@${range}`]); } catch {
        try { run(workDir, [`${name}@latest`]); } catch { /* leave it missing */ }
      }
    }
    toCheck = [...missing.keys()];
  }
}

function existsOnNpm(spec) {
  try {
    execFileSync('npm', ['view', spec, 'version', '--loglevel=error'], { stdio: ['ignore', 'pipe', 'ignore'], timeout: 60000 });
    return true;
  } catch { return false; }
}

function run(cwd, specs) {
  execFileSync('npm', ['install', '--no-fund', '--no-audit', '--legacy-peer-deps', '--loglevel=error', ...specs], { cwd, stdio: ['ignore', 'ignore', 'pipe'] });
}

/** Type-checks all snippets in one TypeScript program; returns results per snippet.
 *  `dirName` lets the fix loop check candidate fixes without touching the scan's files. */
export function typeCheck(workDir, snippets, { dirName = 'snippets' } = {}) {
  const dir = path.join(workDir, dirName);
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });

  const files = snippets.map((s, i) => {
    // Blocks labelled "ts"/"js" sometimes contain React markup; those need the tsx/jsx extension.
    const hasMarkup = /<\/[A-Za-z][\w.]*\s*>|<[A-Z][\w.]*[^<>]*\/>|<>|return\s*\(?\s*<[A-Za-z]|=>\s*\(?\s*<[A-Z]/.test(s.code);
    const ext = (s.lang === 'ts' ? 'ts' : 'js') + (hasMarkup ? 'x' : '');
    const file = path.join(dir, `snippet-${String(i + 1).padStart(3, '0')}.${ext}`);
    // "export {}" makes each snippet its own module, so names don't clash between snippets.
    fs.writeFileSync(file, `${isolateGlobals(s.code)}\nexport {};\n`);
    return file;
  });

  // Each example is checked twice: with TypeScript's strict setting on and off.
  // The strict pass is the one that counts, because SDKs like viem are designed for strict
  // mode and their types misbehave without it. The loose pass is only used to filter out
  // strict-mode nitpicks ("might be undefined") that would not stop the example running.
  const options = (strict) => compilerOptions(workDir, strict);
  const diagKey = (d) => `${d.code}:${d.start}`;

  // Pass 1 (loose): remember which errors it reports, then let the program go to free memory.
  const looseSeen = files.map(() => new Set());
  {
    const looseProgram = ts.createProgram(files, options(false));
    files.forEach((file, i) => {
      const sf = looseProgram.getSourceFile(file);
      for (const d of [...looseProgram.getSyntacticDiagnostics(sf), ...looseProgram.getSemanticDiagnostics(sf)]) looseSeen[i].add(diagKey(d));
    });
  }

  // Pass 2 (strict): keep an error unless it is a strict-only nitpick the loose pass did not report.
  const program = ts.createProgram(files, options(true));

  return files.map((file, i) => {
    const sf = program.getSourceFile(file);
    const diags = [...program.getSyntacticDiagnostics(sf), ...program.getSemanticDiagnostics(sf)]
      .filter((d) => !isNotABreak(d) && (looseSeen[i].has(diagKey(d)) || !isStrictNitpick(d)));
    const gaps = placeholderCalls(sf);
    const issues = diags.filter((d) => !isLocalImportError(d) && !isPlaceholderError(d, gaps)).map((d) => {
      const { line } = d.file && d.start != null ? d.file.getLineAndCharacterOfPosition(d.start) : { line: 0 };
      return {
        code: d.code,
        line: line + 1,
        kind: notInstalled(d, workDir) || needsGeneratedCode(d) ? 'other' : BREAK_CODES.has(d.code) ? 'break' : INCOMPLETE_CODES.has(d.code) ? 'incomplete' : 'other',
        hint: notInstalled(d, workDir) ? 'Package could not be installed, so this was not checked'
          : needsGeneratedCode(d) ? 'Depends on code the framework generates in a real project (not available here)'
          : BREAK_CODES.get(d.code) || null,
        message: ts.flattenDiagnosticMessageText(d.messageText, '\n').split('\n')[0].replaceAll(path.join(workDir, 'node_modules') + path.sep, ''),
        // The full explanation (TypeScript often adds "did you mean ..." lines); the fix loop shows it to the AI.
        detail: ts.flattenDiagnosticMessageText(d.messageText, '\n').replaceAll(path.join(workDir, 'node_modules') + path.sep, '').slice(0, 1500),
      };
    });
    return { ...snippets[i], tempFile: file, issues, status: classify(snippets[i], issues) };
  });
}

// All snippets share one TypeScript program, so a "declare global { ... }" in one docs
// example (e.g. a page on customizing types) would change the types of every other
// example. Rename such blocks so they stay local to their own snippet.
// (Same length, so error positions don't move.)
function isolateGlobals(code) {
  return code.replace(/\bdeclare\s+global\b/g, (m) => 'namespace __g'.padEnd(m.length, '_'));
}

/** The compiler settings every check uses (shared with the fix loop). */
export function compilerOptions(workDir, strict) {
  return {
    target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    allowJs: true,
    checkJs: true,
    jsx: ts.JsxEmit.ReactJSX,
    strict,
    noImplicitAny: false,
    noEmit: true,
    skipLibCheck: true,
    esModuleInterop: true,
    resolveJsonModule: true,
    types: ['node'],
    typeRoots: [path.join(workDir, 'node_modules', '@types')],
    baseUrl: workDir,
  };
}

// "Cannot find module './setup'" just means the example imports another file from
// the same tutorial. That is not a break, so it is ignored.
function missingModule(d) {
  if (d.code !== 2307) return null;
  const m = ts.flattenDiagnosticMessageText(d.messageText, '\n').match(/Cannot find module '([^']+)'/);
  return m ? m[1].trim() : null;
}

function isLocalImportError(d) {
  const mod = missingModule(d);
  return mod != null && (mod.startsWith('.') || mod.startsWith('/') || mod.startsWith('@/') || mod.startsWith('~/')
    || isRuntimeModule(mod) || isPlaceholderModule(mod));
}

// Docs often write `init({ // ... })` to mean "your options go here". The options are
// missing on purpose, so "wrong/missing argument" errors on that call are not breaks.
const PLACEHOLDER_CODES = new Set([2345, 2741, 2739, 2740, 2769, 2554, 2555]);

function placeholderCalls(sf) {
  const text = sf.getFullText();
  const ranges = [];
  for (const m of text.matchAll(/\/\/[^\n]*(\.\.\.|…)\s*$|\/\/\s*(options|config|your [\w ]+)\s*$|\/\*[^*\n]*(\.\.\.|…)\s*\*\//gim)) {
    let found = null;
    const visit = (node) => {
      if (m.index < node.getFullStart() || m.index >= node.getEnd()) return;
      if (ts.isCallExpression(node) || ts.isNewExpression(node)) found = node; // innermost wins
      ts.forEachChild(node, visit);
    };
    visit(sf);
    if (found) ranges.push([found.getStart(sf), found.getEnd()]);
  }
  return ranges;
}

function isPlaceholderError(d, ranges) {
  return PLACEHOLDER_CODES.has(d.code) && d.start != null && ranges.some(([a, b]) => d.start >= a && d.start < b);
}

// Errors that are never a docs break, in strict mode or not.
function isNotABreak(d) {
  const first = ts.flattenDiagnosticMessageText(d.messageText, '\n').split('\n')[0];
  // document.getElementById() returns HTMLElement | null; docs pass it straight to an API.
  return /^Argument of type 'HTMLElement( \| null)?' is not assignable to parameter of type 'HTML\w*Element'/.test(first);
}

// Errors that only exist because strict mode checks for missing values ("x might be
// undefined"). They are style issues, not breaks.
const STRICT_ONLY_CODES = new Set([2531, 2532, 2533, 2454, 2564, 18046, 18047, 18048, 18049, 2722, 2721, 2723]);

function isStrictNitpick(d) {
  if (STRICT_ONLY_CODES.has(d.code)) return true;
  const chain = ts.flattenDiagnosticMessageText(d.messageText, '\n').split('\n').map((l) => l.trim());
  const first = chain[0];
  const last = chain[chain.length - 1];
  return /^Type '(undefined|null)' is not assignable to type/.test(last)
    || /^(Argument of type|Type) '[^']*\| (undefined|null)' is not assignable/.test(first)
    || /^(Argument of type|Type) '(undefined|null)' is not assignable/.test(first);
}

// Some frameworks type their APIs from code generated inside a real project (TanStack
// Router's route tree, for example). Without it, a route path is "not assignable to
// undefined". That says nothing about the docs, so it is not a break.
function needsGeneratedCode(d) {
  const msg = ts.flattenDiagnosticMessageText(d.messageText, '\n').split('\n')[0];
  return d.code === 2345 && /^Argument of type '"[^"]*"' is not assignable to parameter of type 'undefined'/.test(msg);
}

// A package npm could not install can't be judged either way.
function notInstalled(d, workDir) {
  const mod = missingModule(d);
  if (mod == null) return false;
  const parts = mod.split('/');
  const pkg = mod.startsWith('@') ? parts.slice(0, 2).join('/') : parts[0];
  return !fs.existsSync(path.join(workDir, 'node_modules', pkg));
}

// Pages that show OLD code on purpose: migration guides, changelogs, and folders that
// document a previous SDK version (v0_1, v5_3_x, versioned_docs, legacy ...).
const SHOWS_OLD_CODE = /migrat|changelog|upgrad|release-notes|(^|\/)(latest-)?releases?(\/|$)|(^|\/)(v\d+([._-](\d+|x))*|versioned_docs|version-[^/]+|legacy|deprecated|archive[sd]?|old)(\/|$)/i;

function classify(snippet, issues) {
  if (issues.length === 0) return 'pass';
  // A fragment with no imports leans on code shown elsewhere on the page; can't judge it alone.
  if (importedPackages(snippet.code).length === 0) return 'incomplete';
  if (issues.some((x) => x.kind === 'break')) {
    // Migration guides and changelogs show OLD code on purpose; a person should judge those.
    const oldOnPurpose = SHOWS_OLD_CODE.test(snippet.file) || snippet.oldOnPurpose || /\/\/\s*before\b/i.test(snippet.code);
    return oldOnPurpose ? 'review' : 'broken';
  }
  if (issues.every((x) => x.kind === 'incomplete')) return 'incomplete';
  return 'review';
}
