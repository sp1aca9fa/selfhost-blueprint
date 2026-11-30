#!/usr/bin/env node
// Stop gate (W64): a Claude Code Stop hook that enforces the auto-wrap rule (A52's sentence in the
// global rules: when a piece of work is finished, run /wrap's steps unasked; skip it for answers
// that changed nothing). Wired once per machine in ~/.claude/settings.json (hooks.Stop, command
// `node <blueprint>/tools/stop-gate.mjs`); docs/claude-setup.md "Stop gate" says how.
//
// Input: the hook JSON on stdin (session_id, transcript_path, cwd, stop_hook_active, ...).
// Output: nothing and exit 0 lets the stop through; {"decision":"block","reason":...} on stdout and
// exit 0 refuses it, and Claude Code hands the reason to Claude.
//
// It decides from facts, never from the model's judgment. Rules (W64):
// - stop_hook_active set: allow. Claude Code sets it when this stop follows a refusal, so the gate
//   refuses at most once in a row and can never loop.
// - Any error, bad input, git missing or slow, or the time budget (BUDGET_MS, no network) used up:
//   allow. A broken gate must never trap a session.
// - cwd not in a git repo: allow.
// - Otherwise refuse when something changed since the hand-off was last written (its mtime):
//   * a path in `git status` (tracked or untracked) of the repo of cwd, of each nested repo the
//     project names (NESTED: the blueprint's and Saku's `private/`, a separate repo the outer one
//     ignores) and of each git submodule, whose mtime is newer than the hand-off. Only regular
//     files and symlinks count (a nested repo, a submodule folder or a device is not a change in
//     itself); a deleted file counts by its folder's mtime. Git-ignored paths never show in git
//     status; the hand-off itself never counts; the sandbox's stand-in files at a repo root
//     (STAND_INS: untracked, empty or not a regular file) never count.
//   * a commit at HEAD (of the repo or a nested repo) not older than the hand-off. Commit times
//     have whole seconds, so a commit in the same second as the hand-off counts as newer: the cost
//     is one extra refusal, never a missed hand-off update. The global rules already ask for a
//     hand-off update after each commit.
// - Hand-off missing: any status path counts as changed (no commit check: there is no time to
//   compare with). But a repo whose hand-off path is not git-ignored is not set up for hand-offs
//   (/wrap step 4 would not create it there), so it is never gated: allow.
// A hand-off written after the last change makes the next stop pass: that is the intended path.
import { spawnSync } from 'node:child_process';
import { existsSync, lstatSync, realpathSync, statSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

// The hand-off path from the global rules, relative to the repo root. A project whose rules name
// another path sets STOP_GATE_HANDOFF (relative to the repo root, or absolute) in that project's
// own hook command or environment.
export const HANDOFF = '.agent-runs/handoff.md';
// Nested repos the projects name, relative to the repo root; checked only where one exists.
// STOP_GATE_NESTED (comma-separated; empty for none) replaces the list.
export const NESTED = ['private'];
// Files the Claude Code sandbox mounts at a repo root (W52, W64). Outside the sandbox they show as
// empty untracked files; they are also in the blueprint's .gitignore.
export const STAND_INS = new Set([
  '.bash_profile', '.bashrc', '.gitconfig', '.gitmodules', '.idea', '.mcp.json', '.profile',
  '.ripgreprc', '.vscode', '.zprofile', '.zshrc',
]);
// The whole run stays under about 2 s (W64); every git call gets only what is left of it.
export const BUDGET_MS = 1800;
const EXAMPLES = 3;

function makeGit(deadline) {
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
  if (st && xy === '??' && !path.includes('/') && STAND_INS.has(path) && (!st.isFile() || st.size === 0)) return null;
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

function nestedRepos(top, git, env) {
  const names = env.STOP_GATE_NESTED === undefined
    ? NESTED
    : env.STOP_GATE_NESTED.split(',').map((s) => s.trim()).filter(Boolean);
  const found = names.map((n) => join(top, n));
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

// The verdict for one Stop event: { block: false, why } or { block: true, reason, changes }.
export function decide(input, { env = process.env, deadline = Date.now() + BUDGET_MS } = {}) {
  if (input === null || typeof input !== 'object') throw new Error('hook input is not a JSON object');
  if (input.stop_hook_active) return { block: false, why: 'stop_hook_active: already refused once' };
  const git = makeGit(deadline);
  const cwd = typeof input.cwd === 'string' && input.cwd ? input.cwd : process.cwd();
  const topR = git(cwd, ['rev-parse', '--show-toplevel']);
  if (topR.status !== 0) return { block: false, why: 'not in a git repo' };
  const top = resolve(topR.stdout.trim());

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

  const changes = [];
  for (const repo of [top, ...nestedRepos(top, git, env)]) {
    const label = (p) => relative(top, join(repo, p)).split(sep).join('/');
    const st = git(repo, ['status', '--porcelain=v1', '-z', '--untracked-files=all']);
    if (st.status !== 0) throw new Error(`git status exited ${st.status} in ${repo}`);
    for (const entry of parseStatus(st.stdout)) {
      const t = changeTime(repo, entry, handoffAbs);
      if (t !== null && (handoffMs === null || t > handoffMs)) changes.push(label(entry.path));
    }
    if (handoffMs !== null) {
      const log = git(repo, ['log', '-1', '--format=%ct %h']);
      // A repo with no commit yet exits non-zero: nothing to compare.
      if (log.status === 0 && log.stdout.trim()) {
        const [ct, hash] = log.stdout.trim().split(' ');
        if (Number(ct) >= Math.floor(handoffMs / 1000)) {
          const where = relative(top, repo).split(sep).join('/');
          changes.push(`commit ${hash}${where ? ` in ${where}/` : ''}`);
        }
      }
    }
  }
  if (!changes.length) return { block: false, why: 'nothing changed since the hand-off' };

  const shown = changes.slice(0, EXAMPLES).join(', ') + (changes.length > EXAMPLES ? ` and ${changes.length - EXAMPLES} more` : '');
  const handoffShown = relative(top, handoffAbs).split(sep).join('/');
  const reason = [
    `Stop gate (W64): files or commits changed since the hand-off (${handoffShown}) was last written`,
    `${handoffMs === null ? ' (there is none yet)' : ''}: ${shown}.`,
    ' The auto-wrap rule applies (global rules: run /wrap\'s steps unasked when a piece of work is finished).',
    ' If the task is finished, run /wrap steps 1-5 now and fold its report into your final reply.',
    ' If work is still in progress (agents running, waiting on the owner or on a usage reset), do only',
    ' /wrap steps 3-4 (list the agents, rewrite the hand-off). Then stop.',
  ].join('');
  return { block: true, reason, changes };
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
