#!/usr/bin/env node
// Leftover sandbox stand-ins (W91). While a sandboxed command runs, Claude Code's sandbox puts empty
// read-only files at protected paths that do not exist yet (a repo's `.bashrc`, `.mcp.json`,
// `.claude/settings.local.json`, `.git/config.lock`...) and removes them when the command ends. A
// session that did not end cleanly leaves them: a stale `.git/config.lock` makes every `git config`
// fail, and a root one hides a real file of that name. This lists, in each repo, the empty files with
// no write bit in its root, `.claude/` and `.git/`, plus any empty `.git/*.lock`, older than --age-hours
// (default 24: a running command's own stand-ins are minutes old), and prints one line the owner runs
// outside the sandbox (inside it those paths cannot be written).
//
// Usage: node tools/stand-ins.mjs [--rm] [--age-hours=24] [repo ...]
//   No repo: every git repo in ~/code/sp1aca9fa, and below each the nested repos (a `.git` folder or
//   file up to 4 levels down, node_modules skipped: worktrees, setup tests) and its linked worktrees.
//   A repo argument that is not a folder: exit 2.
// Last line: `stand-ins: none ...` (exit 0) or `stand-ins: <n> left over ...` (exit 1). The owner removes
// them by running the same command with --rm outside the sandbox (inside, those paths cannot be
// written): it looks again at that moment, so a stand-in of a command running then is never touched,
// and prints `removed <path>` for each (exit 0, or 1 when one could not be removed).
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';

export function leftovers(repo, { now = Date.now(), ageHours = 24 } = {}) {
  const out = [];
  const cutoff = now - ageHours * 3600 * 1000;
  for (const sub of ['', '.claude', '.git']) {
    const dir = path.join(repo, sub);
    let names;
    try { if (!fs.lstatSync(dir).isDirectory()) continue; names = fs.readdirSync(dir); } catch { continue; }
    for (const name of names) {
      const p = path.join(dir, name);
      let st;
      try { st = fs.lstatSync(p); } catch { continue; }
      if (!st.isFile() || st.size !== 0 || st.mtimeMs > cutoff) continue;
      const readOnly = (st.mode & 0o222) === 0;
      const lock = sub === '.git' && name.endsWith('.lock');
      if (readOnly || lock) out.push({ path: p, mtime: new Date(st.mtimeMs) });
    }
  }
  return out;
}

export const RM_LINE = 'node ~/code/sp1aca9fa/selfhost-blueprint-base/tools/stand-ins.mjs --rm';

export function report(found, repos, ageHours) {
  if (!found.length) return [`stand-ins: none older than ${ageHours} h in ${repos} repos`];
  const date = (d) => d.toISOString().slice(0, 16).replace('T', ' ');
  return [
    ...found.map((f) => `stand-in: ${f.path} (${date(f.mtime)} UTC)`),
    `stand-ins: ${found.length} left over by a session that did not end cleanly; the owner runs, outside the sandbox:`,
    RM_LINE,
  ];
}

// Nested repos below a top repo: a `.git` folder or file up to `depth` levels down, never inside
// node_modules or a `.git` folder; plus the linked worktrees its `.git/worktrees/*/gitdir` names.
export function nestedRepos(top, depth = 4) {
  const out = [];
  const walk = (dir, d) => {
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      if (!e.isDirectory() || e.isSymbolicLink() || e.name === 'node_modules' || e.name === '.git') continue;
      const p = path.join(dir, e.name);
      if (fs.existsSync(path.join(p, '.git'))) out.push(p);
      if (d > 1) walk(p, d - 1);
    }
  };
  walk(top, depth);
  let wts = [];
  try { wts = fs.readdirSync(path.join(top, '.git', 'worktrees')); } catch { /* none */ }
  for (const w of wts) {
    try {
      const gitFile = fs.readFileSync(path.join(top, '.git', 'worktrees', w, 'gitdir'), 'utf8').trim();
      const wt = path.dirname(gitFile);
      if (!out.includes(wt) && fs.existsSync(wt)) out.push(wt);
    } catch { /* a pruned worktree */ }
  }
  return out;
}

export function defaultRepos(base = path.join(os.homedir(), 'code', 'sp1aca9fa')) {
  let names = [];
  try { names = fs.readdirSync(base); } catch { return []; }
  const tops = names.map((n) => path.join(base, n)).filter((p) => fs.existsSync(path.join(p, '.git')));
  return [...new Set(tops.flatMap((t) => [t, ...nestedRepos(t)]))];
}

// Removes what leftovers finds now (looked up again, never a list from an earlier run).
export function removeAll(repos, opts) {
  let failed = 0;
  const lines = [];
  for (const f of repos.flatMap((r) => leftovers(r, opts))) {
    try { fs.unlinkSync(f.path); lines.push(`removed ${f.path}`); } catch (e) { failed++; lines.push(`NOT removed ${f.path}: ${e.code || e.message}`); }
  }
  lines.push(failed ? `stand-ins: ${failed} could not be removed` : `stand-ins: ${lines.length} removed`);
  return { lines, failed };
}

function main(argv) {
  let ageHours = 24, rm = false;
  const repos = [];
  for (const a of argv) {
    const m = /^--age-hours=(\d+(?:\.\d+)?)$/.exec(a);
    if (m) ageHours = Number(m[1]);
    else if (a === '--rm') rm = true;
    else if (a.startsWith('--')) { console.error(`unknown option: ${a}`); return 2; }
    else {
      const r = path.resolve(a);
      if (!fs.existsSync(r) || !fs.statSync(r).isDirectory()) { console.error(`not a folder: ${a}`); return 2; }
      repos.push(r);
    }
  }
  const list = repos.length ? repos : defaultRepos();
  if (rm) {
    const { lines, failed } = removeAll(list, { ageHours });
    for (const l of lines) console.log(l);
    return failed ? 1 : 0;
  }
  const found = list.flatMap((r) => leftovers(r, { ageHours }));
  for (const l of report(found, list.length, ageHours)) console.log(l);
  return found.length ? 1 : 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) process.exit(main(process.argv.slice(2)));
