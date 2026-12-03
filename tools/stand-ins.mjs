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
// Usage: node tools/stand-ins.mjs [--age-hours=24] [repo ...]   (no repo: every git repo in ~/code/sp1aca9fa)
// Last line: `stand-ins: none ...` (exit 0) or `stand-ins: <n> left over ...` then the rm line (exit 1).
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

export const quote = (s) => `'${s.replace(/'/g, `'\\''`)}'`;

export function report(found, repos, ageHours) {
  if (!found.length) return [`stand-ins: none older than ${ageHours} h in ${repos} repos`];
  const date = (d) => d.toISOString().slice(0, 16).replace('T', ' ');
  return [
    ...found.map((f) => `stand-in: ${f.path} (${date(f.mtime)} UTC)`),
    `stand-ins: ${found.length} left over by a session that did not end cleanly; the owner removes them outside the sandbox:`,
    `rm -f -- ${found.map((f) => quote(f.path)).join(' ')}`,
  ];
}

export function defaultRepos(base = path.join(os.homedir(), 'code', 'sp1aca9fa')) {
  let names = [];
  try { names = fs.readdirSync(base); } catch { return []; }
  return names.map((n) => path.join(base, n)).filter((p) => fs.existsSync(path.join(p, '.git')));
}

function main(argv) {
  let ageHours = 24;
  const repos = [];
  for (const a of argv) {
    const m = /^--age-hours=(\d+(?:\.\d+)?)$/.exec(a);
    if (m) ageHours = Number(m[1]);
    else if (a.startsWith('--')) { console.error(`unknown option: ${a}`); return 2; }
    else repos.push(path.resolve(a));
  }
  const list = repos.length ? repos : defaultRepos();
  const found = list.flatMap((r) => leftovers(r, { ageHours }));
  for (const l of report(found, list.length, ageHours)) console.log(l);
  return found.length ? 1 : 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) process.exit(main(process.argv.slice(2)));
