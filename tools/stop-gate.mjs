#!/usr/bin/env node
// Stop gate (W64): a Claude Code Stop hook that enforces the auto-wrap rule (A52's sentence in the
// global rules: when a piece of work is finished, run /wrap's steps unasked; skip it for answers
// that changed nothing). Wired once per machine in ~/.claude/settings.json (hooks.Stop, command
// `node <blueprint>/tools/stop-gate.mjs`, beside the tracker tools/stop-gate-track.mjs on
// PostToolUse); docs/claude-setup.md "Stop gate" says how.
//
// Input: the hook JSON on stdin (session_id, transcript_path, cwd, stop_hook_active, ...).
// Output: nothing and exit 0 lets the stop through; {"decision":"block","reason":...} on stdout and
// exit 0 refuses it, and Claude Code hands the reason to Claude.
//
// It decides from facts, never from the model's judgment. Rules (W64, narrowed by W117):
// - stop_hook_active set: allow. Claude Code sets it when this stop follows a refusal, so the gate
//   refuses at most once in a row and can never loop.
// - Any error, bad input, git missing or slow, or the time budget (BUDGET_MS, no network) used up:
//   allow. A broken gate must never trap a session.
// - The project root: the repo of CLAUDE_PROJECT_DIR (the folder the session started in), else of
//   cwd. Claude's shell can sit inside a nested repo or a submodule (cd carries across commands),
//   so without CLAUDE_PROJECT_DIR the root climbs to the superproject of a submodule, and from a
//   repo named in NESTED (the blueprint's or Saku's `private/`) to the repo around it.
//   Not in a git repo: allow.
// - This session's edits (W117): tools/stop-gate-track.mjs, a PostToolUse hook on Edit, Write and
//   NotebookEdit, appends each edited file's path to the session's list (listPath: under the
//   project's git-ignored `.agent-runs/`, keyed by session_id). Only a path on that list can count,
//   so another session's edits never trip this one. Edits made through Bash are not on it (accepted;
//   the written auto-wrap rule covers them). No list (the tracker not wired, nothing edited, or a
//   session_id that does not match SESSION_ID): no path counts, only HEAD.
// - Otherwise refuse when something changed since the hand-off was last written (its mtime):
//   * a path in `git status` (tracked or untracked) of the root repo, of each nested repo the
//     project names (NESTED, a separate repo the outer one ignores) and of each git submodule,
//     that is on this session's list and whose mtime is newer than the hand-off. Only regular
//     files and symlinks count (a nested repo, a submodule folder or a device is not a change in
//     itself); a deleted file counts by its folder's mtime. Git-ignored paths never show in git
//     status; the hand-off itself never counts. An untracked entry that is empty or not a regular
//     file never counts, anywhere: the sandbox's stand-ins (at a repo root: .bashrc, .profile,
//     .zshrc...; under .claude/: agents, commands, settings.json...) are like that, so is a new
//     empty file, which holds no work.
//   * HEAD moved in one of those repos after the hand-off (a commit, merge, pull, reset, checkout):
//     the mtime of HEAD's reflog (`git rev-parse --git-path logs/HEAD`), which every such move
//     appends to; a fast-forward to an older commit or a reset back has no newer commit time.
//     Without a reflog (core.logAllRefUpdates off), the HEAD commit's time instead. This counts
//     whoever moved HEAD (W117 keeps it).
// - Hand-off missing: any listed status path counts as changed (no HEAD check: there is no time to
//   compare with). But a repo whose hand-off path is not git-ignored is not set up for hand-offs
//   (/wrap step 5 would not create it there), so it is never gated: allow.
// A hand-off written after the last change makes the next stop pass: that is the intended path.
// The reason is one neutral line (W117: the old paragraph read like an error in every session).
import { spawnSync } from 'node:child_process';
import { existsSync, lstatSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

// The hand-off path from the global rules, relative to the repo root. A project whose rules name
// another path sets STOP_GATE_HANDOFF (relative to the repo root, or absolute) in that project's
// own hook command or environment.
export const HANDOFF = '.agent-runs/handoff.md';
// Nested repos the projects name, relative to the repo root; checked only where one exists.
// STOP_GATE_NESTED (comma-separated; empty for none) replaces the list.
export const NESTED = ['private'];
// The whole run stays under about 2 s (W64); every git call gets only what is left of it.
export const BUDGET_MS = 1800;
const EXAMPLES = 3;
// W117: the session's list of edited files, under the project root (git-ignored there through
// `.agent-runs/`), one canonical() absolute path per line. A session_id outside SESSION_ID gets no
// list: it could name a path outside that folder.
export const LIST_DIR = '.agent-runs/.stop-gate';
export const SESSION_ID = /^[A-Za-z0-9-]+$/;
export const listPath = (top, sessionId) => join(top, ...LIST_DIR.split('/'), `${sessionId}.list`);

// A path with its folders' symlinks resolved, the file itself left as named (a symlink stays the
// link's path, as git status shows it). Folders that no longer exist are kept as named below the
// nearest one that does. The tracker writes these; the gate builds the same paths from the
// repo's real path (git never reports a path through a symlinked folder).
export function canonical(p) {
  const abs = resolve(p);
  let dir = dirname(abs);
  const tail = [basename(abs)];
  for (;;) {
    try {
      return join(realpathSync(dir), ...tail);
    } catch (e) {
      if (e.code !== 'ENOENT' && e.code !== 'ENOTDIR') throw e;
    }
    const up = dirname(dir);
    if (up === dir) return abs;
    tail.unshift(basename(dir));
    dir = up;
  }
}

// This session's edited paths, or null when it has no list.
function sessionEdits(top, sessionId) {
  if (typeof sessionId !== 'string' || !SESSION_ID.test(sessionId)) return null;
  let text;
  try {
    text = readFileSync(listPath(top, sessionId), 'utf8');
  } catch (e) {
    if (e.code === 'ENOENT' || e.code === 'ENOTDIR') return null;
    throw e;
  }
  return new Set(text.split('\n').filter(Boolean));
}

export function makeGit(deadline) {
  return (dir, args) => {
    const left = deadline - Date.now();
    if (left <= 0) throw new Error('time budget used up');
    const r = spawnSync('git', ['-C', dir, ...args], {
      encoding: 'utf8',
      timeout: left,
      maxBuffer: 64 * 1024 * 1024,
      // Never take the index lock: the gate runs while Claude's own git commands may be running.
      env: { ...process.env, GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0' },
    });
    if (r.error) throw r.error; // git missing (ENOENT) or killed at the time limit (ETIMEDOUT)
    if (r.signal) throw new Error(`git ${args[0]} killed by ${r.signal}`);
    return r;
  };
}

const lstatOrNull = (p) => {
  try {
    return lstatSync(p);
  } catch (e) {
    if (e.code === 'ENOENT' || e.code === 'ENOTDIR') return null;
    throw e;
  }
};

// Paths from `git status --porcelain=v1 -z`: "XY path", and for a rename or copy one more field
// (the old path), which is skipped: the new path stands for the change.
export function parseStatus(out) {
  const entries = [];
  const parts = out.split('\0');
  for (let i = 0; i < parts.length; i += 1) {
    const e = parts[i];
    if (e.length < 4) continue;
    const xy = e.slice(0, 2);
    entries.push({ xy, path: e.slice(3) });
    if (/[RC]/.test(xy)) i += 1;
  }
  return entries;
}

// The mtime that dates a status path, or null when the path does not count (see the rules above).
function changeTime(repo, { xy, path }, handoffAbs) {
  const abs = join(repo, path);
  // The hand-off's own mtime can never be newer than itself; skipped anyway so the rule does not
  // hang on that comparison.
  if (resolve(abs) === handoffAbs) return null;
  const st = lstatOrNull(abs);
  // Untracked and empty or not a regular file: a sandbox stand-in, or an empty file (no work).
  if (st && xy === '??' && (!(st.isFile() || st.isSymbolicLink()) || (st.isFile() && st.size === 0))) return null;
  if (st) return st.isFile() || st.isSymbolicLink() ? st.mtimeMs : null;
  // Deleted: removing a file updates its folder's mtime; walk up to the nearest folder still there.
  let dir = dirname(abs);
  for (;;) {
    const d = lstatOrNull(dir);
    if (d) return d.mtimeMs;
    if (dir === repo || dirname(dir) === dir) return Number.POSITIVE_INFINITY;
    dir = dirname(dir);
  }
}

const nestedNames = (env) => (env.STOP_GATE_NESTED === undefined
  ? NESTED
  : env.STOP_GATE_NESTED.split(',').map((s) => s.trim()).filter(Boolean));

function nestedRepos(top, git, env) {
  const found = nestedNames(env).map((n) => join(top, n));
  const modules = join(top, '.gitmodules');
  const st = lstatOrNull(modules);
  if (st && st.isFile() && st.size > 0) {
    const r = git(top, ['config', '--file', modules, '--get-regexp', '^submodule\\..*\\.path$']);
    if (r.status === 0) {
      for (const line of r.stdout.split('\n')) {
        const p = line.slice(line.indexOf(' ') + 1).trim();
        if (line.includes(' ') && p) found.push(join(top, p));
      }
    }
  }
  return [...new Set(found)].filter((d) => existsSync(join(d, '.git')));
}

// The repo whose hand-off decides (see the rules above), or null outside a git repo. The tracker
// (tools/stop-gate-track.mjs) uses it too, so the list lands where the gate looks.
export function projectRoot(cwd, git, env) {
  const toplevel = (dir) => {
    const r = git(dir, ['rev-parse', '--show-toplevel']);
    return r.status === 0 && r.stdout.trim() ? resolve(r.stdout.trim()) : null;
  };
  if (env.CLAUDE_PROJECT_DIR) {
    const t = toplevel(env.CLAUDE_PROJECT_DIR);
    if (t) return t;
  }
  let top = toplevel(cwd);
  if (top === null) return null;
  // A submodule inside a submodule: climb a few levels at most.
  for (let i = 0; i < 5; i += 1) {
    const up = git(top, ['rev-parse', '--show-superproject-working-tree']);
    const sup = up.status === 0 ? up.stdout.trim() : '';
    if (!sup) break;
    top = resolve(sup);
  }
  for (const n of nestedNames(env)) {
    const tail = `${sep}${n.split('/').join(sep)}`;
    if (!top.endsWith(tail)) continue;
    const outer = toplevel(top.slice(0, -tail.length) || sep);
    if (outer !== null) return outer;
  }
  return top;
}

// When HEAD last moved in a repo (ms), or null for a repo with no commit yet.
function headMoved(repo, git) {
  const p = git(repo, ['rev-parse', '--git-path', 'logs/HEAD']);
  if (p.status === 0 && p.stdout.trim()) {
    const st = lstatOrNull(resolve(repo, p.stdout.trim()));
    if (st) return st.mtimeMs;
  }
  const log = git(repo, ['log', '-1', '--format=%ct']);
  return log.status === 0 && log.stdout.trim() ? Number(log.stdout.trim()) * 1000 : null;
}

// The verdict for one Stop event: { block: false, why } or { block: true, reason, changes }.
export function decide(input, { env = process.env, deadline = Date.now() + BUDGET_MS } = {}) {
  if (input === null || typeof input !== 'object') throw new Error('hook input is not a JSON object');
  if (input.stop_hook_active) return { block: false, why: 'stop_hook_active: already refused once' };
  const git = makeGit(deadline);
  const cwd = typeof input.cwd === 'string' && input.cwd ? input.cwd : process.cwd();
  const top = projectRoot(cwd, git, env);
  if (top === null) return { block: false, why: 'not in a git repo' };

  const handoffRel = env.STOP_GATE_HANDOFF || HANDOFF;
  const handoffAbs = resolve(isAbsolute(handoffRel) ? handoffRel : join(top, handoffRel));
  let handoffMs = null;
  try {
    handoffMs = statSync(handoffAbs).mtimeMs;
  } catch (e) {
    if (e.code !== 'ENOENT' && e.code !== 'ENOTDIR') throw e;
  }
  if (handoffMs === null) {
    const rel = relative(top, handoffAbs);
    if (!rel.startsWith('..') && !isAbsolute(rel)) {
      const ig = git(top, ['check-ignore', '-q', '--no-index', '--', rel.split(sep).join('/')]);
      if (ig.status === 1) return { block: false, why: 'no hand-off and its path is not git-ignored: repo not set up' };
      if (ig.status !== 0) throw new Error(`git check-ignore exited ${ig.status}`);
    }
  }

  // Only paths this session edited can count (W117); without a list, only HEAD.
  const edits = sessionEdits(top, input.session_id);
  const files = [];
  const heads = [];
  for (const repo of [top, ...nestedRepos(top, git, env)]) {
    const label = (p) => relative(top, join(repo, p)).split(sep).join('/');
    const st = git(repo, ['status', '--porcelain=v1', '-z', '--untracked-files=all']);
    if (st.status !== 0) throw new Error(`git status exited ${st.status} in ${repo}`);
    // The list holds canonical() paths. Git never reports a path through a symlinked folder inside
    // the repo, so the repo's real path once is enough (W117 review F7: no realpath per entry).
    const realRepo = edits ? realpathSync(repo) : null;
    for (const entry of parseStatus(st.stdout)) {
      if (!edits || !edits.has(join(realRepo, entry.path))) continue;
      const t = changeTime(repo, entry, handoffAbs);
      if (t !== null && (handoffMs === null || t > handoffMs)) files.push(label(entry.path));
    }
    if (handoffMs !== null) {
      const moved = headMoved(repo, git);
      if (moved !== null && moved > handoffMs) {
        const where = relative(top, repo).split(sep).join('/');
        heads.push(`HEAD moved${where ? ` in ${where}/` : ''}`);
      }
    }
  }
  const changes = [...files, ...heads];
  if (!changes.length) return { block: false, why: 'nothing this session changed since the hand-off' };
  return { block: true, reason: reasonLine(files, heads.length > 0, handoffMs === null), changes };
}

// The refusal's reason: one neutral line of at most REASON_MAX characters (W117), naming up to
// EXAMPLES files, fewer when long names would not fit (the rest counted). A HEAD move may be
// another session's (W117 review F2: commits, `git stash`, a nested private/ repo), so the line
// says so instead of implying this session made them. Claude Code puts its own header above it;
// that is not ours to change.
export const REASON_MAX = 200;
export function reasonLine(files, headMovedToo, noHandoff) {
  const tail = ' (and run /wrap if the task is done).';
  const commits = 'commits were made since the hand-off (this or another session)';
  const line = (shown) => {
    let what;
    if (noHandoff) what = `files changed and there is no hand-off yet (${shown}); write it`;
    else if (!files.length) what = `${commits}; update it`;
    else if (headMovedToo) what = `files changed (${shown}) and ${commits}; update it`;
    else what = `files changed since the hand-off (${shown}); update it`;
    return `Routine check: ${what}${tail}`;
  };
  if (!files.length) return line('');
  for (let k = Math.min(EXAMPLES, files.length); k >= 1; k -= 1) {
    const r = line(files.slice(0, k).join(', ') + (files.length > k ? ` and ${files.length - k} more` : ''));
    if (r.length <= REASON_MAX) return r;
  }
  return line(`${files.length} ${files.length === 1 ? 'file' : 'files'}`);
}

function readStdin() {
  return new Promise((done, fail) => {
    let text = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (c) => (text += c));
    process.stdin.on('end', () => done(text));
    process.stdin.on('error', fail);
  });
}

async function main() {
  const deadline = Date.now() + BUDGET_MS;
  // Stdin that never closes: give up and let the stop through.
  const cap = setTimeout(() => process.exit(0), BUDGET_MS);
  try {
    const input = JSON.parse(await readStdin());
    const verdict = decide(input, { deadline });
    if (verdict.block) process.stdout.write(`${JSON.stringify({ decision: 'block', reason: verdict.reason })}\n`);
  } catch (e) {
    // Shown only in Claude Code's verbose mode; the stop goes through.
    process.stderr.write(`stop-gate: allowed after an error: ${e.message}\n`);
  }
  clearTimeout(cap);
  process.exitCode = 0;
}

// Run as a script (also through a symlink), not when imported by the tests.
if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) main();
