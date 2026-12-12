#!/usr/bin/env node
// Nested git check (W126, the owner's G56 and C58 "a"): a Claude Code Stop hook that refuses a
// session's stop while a project repo holds a git folder that is not one the owner's settings
// protect. Such a folder (planted by a session, or a scratch clone left behind) makes any git run
// there outside the sandbox (the owner's shell, a prompt showing the branch, an editor's git panel)
// read a config and hooks a session wrote, and run their commands as the owner.
// Wired once per machine in ~/.claude/settings.json (hooks.Stop, command
// `node <blueprint-base>/tools/nested-git-check.mjs`), beside the Stop gate; docs/claude-setup.md
// "Nested git check" says how.
//
// Input: the hook JSON on stdin (session_id, stop_hook_active, ...). Output: nothing and exit 0
// lets the stop through; {"decision":"block","reason":...} on stdout and exit 0 refuses it.
//   node nested-git-check.mjs --list     prints each flagged path, one per line ("none" and exit 0
//                                        when clean; exit 1 when any; exit 2 on an error)
//   node nested-git-check.mjs --disable  makes each flagged entry inert, reversibly: a `.git` is
//                                        renamed to OFF, and a git folder's HEAD (the file git needs
//                                        to call a folder a repo) to HEAD_OFF; prints each change
// Rules:
// - Protected: a path on both deny lists of the user settings (~/.claude/settings.json):
//   `sandbox.filesystem.denyWrite` (shell commands) and `Edit(<path>)` in `permissions.deny` (the
//   Edit and Write tools). Literal paths only. `~/x` is the home folder, `//x` the absolute /x, and
//   a single leading `/` is relative to the settings file's folder (Claude Code's permission rule
//   syntax). A protected repo: a folder P whose `P/.git` is a real folder and whose
//   `P/.git/commondir` is protected. The scan roots are the protected repos not inside another one.
// - Walked: every folder below a root; links are never followed and nothing inside a `.git` folder
//   is read. Flagged:
//   * an entry named `.git` (any type) unless it is the `.git` folder of a protected repo; or a
//     regular `.git` file that is protected itself and leads (`gitdir: <path>`, at most MAX_GIT_FILE
//     bytes) to a folder whose `commondir` is protected (a submodule, like Tora's `collectors`); or
//     a linked worktree of the nearest protected repo R around it: a regular file reading
//     `gitdir: R/.git/worktrees/<n>` (one line, absolute), where that folder's `gitdir` names this
//     file back, its `commondir` reads `../..` and its `config.worktree` is missing or empty (Claude
//     Code leaves an empty one; git reads it only with extensions.worktreeConfig);
//   * a folder holding a HEAD git would accept and any of objects, refs or commondir (a bare repo or a git folder,
//     whatever its name, links followed; also a `.git` folder renamed without --disable);
//   * a link to a folder outside every root (cd follows it; git then runs in the target);
//   * a folder that cannot be listed (the owner could still cd into it): "unreadable: <path>".
// - Only regular files of at most MAX_GIT_FILE bytes are read, so a FIFO or a huge file cannot
//   stall the scan.
// - Hook mode: a scan that runs past BUDGET_MS refuses with "scan incomplete" (a session filling a
//   repo with folders must not switch the check off). BUDGET_MS stays under the hook's 10 s
//   timeout with room for node's start (W130: a warm scan of about 370k entries took 1.4 s; the
//   old 3 s refused once at a cold stop). The refusal says it is a timeout, not a find. Any other
//   error, bad input or unreadable settings: allow (a broken check must never trap a session).
// - Loops: Claude Code sets stop_hook_active after any Stop hook refused (the Stop gate's too), so
//   the flag alone says nothing. The paths this hook refused for a session are kept in
//   STATE_DIR/<session_id>.json (outside every sandbox write root; the hook runs outside the
//   sandbox); with stop_hook_active set, a stop is refused again only for a path not refused before
//   in that session. Without a valid session_id, or when the record cannot be saved,
//   stop_hook_active allows.
// Known limit: a file swapped for a FIFO between the lstat and the read stalls the scan until the
// hook's 10 s timeout, which lets the stop through.
import { lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

export const BUDGET_MS = 7000;
export const OFF = '.git-off-w126';
export const HEAD_OFF = 'HEAD-off-w126';
export const MAX_GIT_FILE = 4096;
export const STATE_DIR = '.local/state/nested-git-check';
export const INCOMPLETE = 'scan incomplete';
const SESSION_ID = /^[A-Za-z0-9-]+$/;
const EXAMPLES = 5;

const home = () => process.env.HOME || homedir();
export const settingsFile = () => join(home(), '.claude', 'settings.json');
const expand = (p, base) => {
  if (p === '~') return home();
  if (p.startsWith('~/')) return join(home(), p.slice(2));
  if (p.startsWith('//')) return p.slice(1);
  if (p.startsWith('/')) return join(base, p);
  return p;
};
const literal = (p) => typeof p === 'string' && p.startsWith('/') && !/[*?[\]{}]/.test(p);
const trim = (p) => (p.length > 1 && p.endsWith('/') ? p.slice(0, -1) : p);

// The paths on both deny lists, as absolute strings. sandbox.filesystem paths: `~/x` or absolute;
// permission rules: see expand(), base the settings file's folder.
export function protectedPaths(settingsText, base = dirname(settingsFile())) {
  const s = JSON.parse(settingsText);
  const w = s?.sandbox?.filesystem?.denyWrite;
  const d = s?.permissions?.deny;
  const W = new Set((Array.isArray(w) ? w : []).filter((x) => typeof x === 'string')
    .map((x) => trim(x.startsWith('~') ? expand(x, base) : x)).filter(literal));
  const E = new Set();
  for (const e of Array.isArray(d) ? d : []) {
    const m = typeof e === 'string' && /^Edit\((.+)\)$/.exec(e);
    if (!m) continue;
    const p = trim(expand(m[1], base));
    if (literal(p)) E.add(p);
  }
  return new Set([...W].filter((x) => E.has(x)));
}

const lst = (p) => { try { return lstatSync(p); } catch { return null; } };
const isDir = (p) => !!lst(p)?.isDirectory();
// A regular file of at most MAX_GIT_FILE bytes, else null (missing, a FIFO, a link, too big).
const read = (p) => {
  const st = lst(p);
  if (!st || !st.isFile() || st.size > MAX_GIT_FILE) return null;
  try { return readFileSync(p, 'utf8'); } catch { return null; }
};
const line = (p) => { const t = read(p); return t === null ? null : t.replace(/\n$/, ''); };
const inside = (p, root) => p.startsWith(root + sep);
// Git's own test, widened: HEAD plus objects/, refs/ or a commondir (links followed, as git does).
const exists = (p) => { try { statSync(p); return true; } catch { return !!lst(p); } };
// HEAD as git accepts it: a link, `ref: refs/...` or a bare object id (a reflog's logs/HEAD is not).
const headOk = (p) => {
  const st = lst(p);
  if (!st) return false;
  if (st.isSymbolicLink()) return true;
  if (!st.isFile()) return false;
  const t = read(p);
  return t !== null && /^(ref: refs\/[^\n]*|[0-9a-f]{40}|[0-9a-f]{64})\n?$/.test(t);
};
const isBare = (dir) => headOk(join(dir, 'HEAD')) && ['objects', 'refs', 'commondir'].some((n) => exists(join(dir, n)));

export function protectedRepos(prot) {
  const repos = [];
  for (const p of prot) {
    if (!p.endsWith(`${sep}.git${sep}commondir`)) continue;
    const repo = dirname(dirname(p));
    if (isDir(join(repo, '.git'))) repos.push(repo);
  }
  return repos;
}

function worktreeOk(file, repo) {
  const m = /^gitdir: (\/[^\n\r]+)\n?$/.exec(read(file) ?? '');
  if (!m) return false;
  const gd = m[1];
  const base = join(repo, '.git', 'worktrees');
  if (dirname(gd) !== base || gd.slice(base.length + 1).includes(sep)) return false;
  if (!isDir(gd)) return false;
  if (line(join(gd, 'gitdir')) !== file) return false;
  if (line(join(gd, 'commondir')) !== '../..') return false;
  const cw = join(gd, 'config.worktree');
  return !lst(cw) || read(cw) === '';
}

function submoduleOk(file, prot) {
  if (!prot.has(file)) return false;
  const m = /^gitdir: ([^\n\r]+)\n?$/.exec(read(file) ?? '');
  if (!m) return false;
  const gd = resolve(dirname(file), m[1]);
  return isDir(gd) && prot.has(join(gd, 'commondir'));
}

// Every flagged path (sorted), or with the deadline passed, INCOMPLETE as the last entry.
export function scan(prot, deadline = Infinity) {
  const repos = protectedRepos(prot);
  const repoSet = new Set(repos);
  const roots = repos.filter((r) => !repos.some((o) => o !== r && inside(r, o)));
  const inRoots = (p) => roots.some((r) => p === r || inside(p, r));
  const nearest = (dir) => repos.filter((r) => dir === r || inside(dir, r)).sort((a, b) => b.length - a.length)[0];
  const flagged = [];
  for (const root of roots) {
    const stack = [root];
    while (stack.length) {
      if (Date.now() > deadline) return [...flagged.sort(), INCOMPLETE];
      const dir = stack.pop();
      let entries;
      try { entries = readdirSync(dir, { withFileTypes: true }); } catch (err) {
        if (err.code !== 'ENOENT') flagged.push(`unreadable: ${dir}`);
        continue;
      }
      if (dir !== root && !repoSet.has(dir) && entries.some((e) => e.name === 'HEAD') && isBare(dir)) { flagged.push(dir); continue; }
      let i = 0;
      for (const e of entries) {
        if (++i % 1000 === 0 && Date.now() > deadline) return [...flagged.sort(), INCOMPLETE];
        const p = join(dir, e.name);
        if (e.name === '.git') {
          if (dir === root) continue;
          if (repoSet.has(dir) && e.isDirectory()) continue;
          if (e.isFile() && (submoduleOk(p, prot) || worktreeOk(p, nearest(dir)))) continue;
          flagged.push(p);
        } else if (e.isDirectory()) {
          stack.push(p);
        } else if (e.isSymbolicLink()) {
          let real = null;
          try { if (statSync(p).isDirectory()) real = realpathSync(p); } catch { /* dangling or not a folder */ }
          if (real && !inRoots(real)) flagged.push(p);
        }
      }
    }
  }
  return flagged.sort();
}

export function reason(flagged) {
  const found = flagged.filter((p) => p !== INCOMPLETE);
  const cut = found.length < flagged.length;
  const timeout = `the scan ran past its ${BUDGET_MS / 1000} s budget and stopped (a timeout, not a find: check with `
    + 'node <blueprint-base>/tools/nested-git-check.mjs --list, which has no time limit)';
  if (!found.length) return `nested-git-check (W126): ${INCOMPLETE}: ${timeout}.`;
  const shown = found.slice(0, EXAMPLES).join(', ');
  const more = found.length > EXAMPLES ? ` and ${found.length - EXAMPLES} more` : '';
  return `nested-git-check (W126): ${found.length} unprotected git folder(s) or outward link(s) in a project repo: ${shown}${more}. `
    + 'A git run there outside the sandbox would obey a config a session could write. If this session made it, '
    + 'delete it (scratch repos belong in $TMPDIR); otherwise do not run git there and file it for the owner '
    + '(node <blueprint-base>/tools/nested-git-check.mjs --disable makes them inert).'
    + (cut ? ` Also ${INCOMPLETE}: ${timeout}.` : '');
}

// --disable: one entry made inert; returns the line to print.
function disable(p) {
  if (p.startsWith('unreadable: ') || p === INCOMPLETE) return `left ${p}: fix by hand`;
  const st = lst(p);
  if (!st) return `left ${p}: gone`;
  if (st.isSymbolicLink() && !p.endsWith(`${sep}.git`)) return `left ${p}: a link to a folder outside the repos; remove it by hand`;
  let target = p;
  if (p.endsWith(`${sep}.git`)) {
    target = join(dirname(p), OFF);
    if (lst(target)) return `left ${p}: ${OFF} exists beside it`;
    renameSync(p, target);
  }
  if (lst(target)?.isDirectory() && lst(join(target, 'HEAD'))) {
    if (lst(join(target, HEAD_OFF))) return `left ${target}: ${HEAD_OFF} exists in it`;
    renameSync(join(target, 'HEAD'), join(target, HEAD_OFF));
  }
  return `made inert ${p}${target !== p ? ` -> ${OFF}` : ''}`;
}

function stateFile(sessionId) { return join(home(), STATE_DIR, `${sessionId}.json`); }
function refusedBefore(sessionId) {
  try { const v = JSON.parse(readFileSync(stateFile(sessionId), 'utf8')); return Array.isArray(v) ? v : []; } catch { return []; }
}
// True when the record was saved.
function remember(sessionId, paths) {
  try {
    mkdirSync(join(home(), STATE_DIR), { recursive: true, mode: 0o700 });
    const f = stateFile(sessionId);
    writeFileSync(`${f}.tmp`, JSON.stringify([...new Set([...refusedBefore(sessionId), ...paths])]));
    renameSync(`${f}.tmp`, f);
    return true;
  } catch { return false; }
}

export function decide(input, flagged) {
  if (!flagged.length) return null;
  const id = typeof input.session_id === 'string' && SESSION_ID.test(input.session_id) ? input.session_id : null;
  if (input.stop_hook_active) {
    if (!id) return null;
    const before = new Set(refusedBefore(id));
    if (flagged.every((p) => before.has(p))) return null;
  }
  // A record that cannot be saved would refuse every later stop: with the flag set, let it through.
  if (!(id && remember(id, flagged)) && input.stop_hook_active) return null;
  return { decision: 'block', reason: reason(flagged) };
}

function main() {
  const mode = process.argv[2];
  if (mode === '--list' || mode === '--disable') {
    try {
      const flagged = scan(protectedPaths(readFileSync(settingsFile(), 'utf8')));
      if (!flagged.length) { console.log('none'); return; }
      for (const p of flagged) console.log(mode === '--disable' ? disable(p) : p);
      process.exitCode = 1;
    } catch (err) {
      console.log(`nested-git-check: error: ${err.message}`);
      process.exitCode = 2;
    }
    return;
  }
  if (mode) { console.log('usage: nested-git-check.mjs [--list|--disable]'); process.exitCode = 2; return; }
  let text = '';
  const done = () => {
    try {
      const input = JSON.parse(text || '{}');
      const flagged = scan(protectedPaths(readFileSync(settingsFile(), 'utf8')), Date.now() + BUDGET_MS);
      const out = decide(input, flagged);
      if (out) process.stdout.write(JSON.stringify(out) + '\n');
    } catch {
      // fail open
    }
    process.exitCode = 0;
  };
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (c) => (text += c));
  process.stdin.on('end', done);
  process.stdin.on('error', () => process.exit(0));
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) main();
