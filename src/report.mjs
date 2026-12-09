// Step 3: report the results.
//   - report.md and report.json in the report folder
//   - on GitHub Actions: an error on the exact docs line, a summary on the run page, and outputs

import fs from 'node:fs';
import path from 'node:path';

const LABEL = {
  broken: 'Broken',
  review: 'Needs review',
  incomplete: 'Fragment (not checked alone)',
  pass: 'OK',
};
const ORDER = ['broken', 'review', 'incomplete', 'pass'];

export function countResults(results) {
  const counts = Object.fromEntries(ORDER.map((s) => [s, results.filter((r) => r.status === s).length]));
  return { counts, checked: results.length - counts.incomplete };
}

/** The reasons worth showing for one example, each with its line in the docs file. */
function reasons(r) {
  const notFragment = r.issues.filter((i) => i.kind !== 'incomplete');
  const shown = r.status === 'review' ? notFragment : notFragment.filter((i) => i.kind === 'break');
  return shown.map((i) => ({ ...i, docLine: r.line + i.line }));
}

function problems(results) {
  return results
    .filter((r) => r.status === 'broken' || r.status === 'review')
    .sort((a, b) => ORDER.indexOf(a.status) - ORDER.indexOf(b.status) || a.file.localeCompare(b.file) || a.line - b.line);
}

export function writeReport(outDir, { source, results, versions, failedInstalls, skipped, pinned }) {
  fs.mkdirSync(outDir, { recursive: true });
  const { counts, checked } = countResults(results);
  const date = new Date().toISOString().slice(0, 10);

  const md = [];
  md.push('# Docs code check', '');
  md.push(`- **Source:** ${source}`);
  md.push(`- **Date:** ${date}`);
  md.push(`- **Checked against:** ${pinned ? 'the versions you pinned, latest for the rest' : 'the latest published version of every package'}`);
  md.push(`- **Package versions:** ${Object.entries(versions).map(([p, v]) => `${p}@${v}`).join(', ') || 'none'}`);
  if (failedInstalls.length) md.push(`- **Could not be installed (examples using them were not judged):** ${failedInstalls.join(', ')}`);
  if (skipped) md.push(`- **Skipped on purpose (skip-check):** ${skipped}`);
  md.push('');
  md.push(`**${counts.broken} of ${checked} checkable examples are broken.**`, '');
  md.push('| Result | Count |', '| --- | --- |');
  for (const s of ORDER) md.push(`| ${LABEL[s]} | ${counts[s]} |`);
  md.push('');

  const list = problems(results);
  if (list.length) {
    md.push('## Problems', '');
    for (const r of list) {
      md.push(`### ${LABEL[r.status]}: ${r.file}, line ${r.line}`, '');
      const rs = reasons(r);
      for (const i of rs.slice(0, 5)) md.push(`- Line ${i.docLine}: ${i.hint ? `**${i.hint}.** ` : ''}${i.message}`);
      if (rs.length > 5) md.push(`- ...and ${rs.length - 5} more`);
      md.push('', '```' + r.lang, r.code, '```', '');
    }
  }

  fs.writeFileSync(path.join(outDir, 'report.md'), md.join('\n'));
  fs.writeFileSync(
    path.join(outDir, 'report.json'),
    JSON.stringify({ source, date, versions, failedInstalls, skipped, counts, results: results.map(({ tempFile, ...r }) => r) }, null, 2),
  );
  return { counts, checked };
}

/** GitHub Actions: annotations on the docs lines, a run summary, and step outputs. */
export function reportToGitHub({ root, results, counts, checked, skipped, versions, failOn }) {
  const workspace = process.env.GITHUB_WORKSPACE || process.cwd();
  const list = problems(results);

  // GitHub shows at most 10 errors and 10 warnings per step inline; the rest are in the summary.
  for (const r of list) {
    const file = path.relative(workspace, path.join(root, r.file)).split(path.sep).join('/');
    const level = r.status === 'broken' && failOn !== 'never' ? 'error' : 'warning';
    const first = reasons(r)[0];
    const line = first ? first.docLine : r.line;
    const title = first?.hint || LABEL[r.status];
    const message = first ? first.message : 'This example needs a look.';
    console.log(`::${level} file=${prop(file)},line=${line},title=${prop(title)}::${data(message)}`);
  }

  if (process.env.GITHUB_STEP_SUMMARY) {
    const s = [];
    s.push('## Docs code check', '');
    s.push(counts.broken ? `**${counts.broken} of ${checked} checkable examples are broken.**` : `**All ${checked} checkable examples passed.**`, '');
    s.push(`OK: ${counts.pass} · Broken: ${counts.broken} · Needs review: ${counts.review} · Fragments not checked alone: ${counts.incomplete}${skipped ? ` · Skipped on purpose: ${skipped}` : ''}`, '');
    if (list.length) {
      s.push('| Result | Where | Why |', '| --- | --- | --- |');
      for (const r of list.slice(0, 50)) {
        const first = reasons(r)[0];
        const why = first ? `${first.hint ? `${first.hint}: ` : ''}${first.message}` : '';
        s.push(`| ${LABEL[r.status]} | \`${r.file}:${first ? first.docLine : r.line}\` | ${cell(why)} |`);
      }
      if (list.length > 50) s.push('', `...and ${list.length - 50} more in the full report.`);
      s.push('');
    }
    s.push(`<details><summary>Package versions checked</summary>\n\n${Object.entries(versions).map(([p, v]) => `\`${p}@${v}\``).join(', ') || 'none'}\n\n</details>`, '');
    fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, s.join('\n') + '\n');
  }

  if (process.env.GITHUB_OUTPUT) {
    const out = { broken: counts.broken, review: counts.review, passed: counts.pass, checked, skipped };
    fs.appendFileSync(process.env.GITHUB_OUTPUT, Object.entries(out).map(([k, v]) => `${k}=${v}`).join('\n') + '\n');
  }
}

// Escaping rules for GitHub workflow commands.
function data(s) {
  return String(s).replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A');
}
function prop(s) {
  return data(s).replace(/:/g, '%3A').replace(/,/g, '%2C');
}
function cell(s) {
  const t = String(s).replace(/\n/g, ' ');
  return (t.length > 200 ? `${t.slice(0, 197)}...` : t).replace(/\|/g, '\\|');
}
