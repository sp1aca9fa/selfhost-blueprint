#!/usr/bin/env node
// Claude Code's status line command: saves the usage windows Claude Code passes on stdin to the
// usage file (rules in tools/usage.mjs) and prints one short line, the session's project folder
// first. A status line must never break the UI, so every failure prints a short line and exits 0,
// and usage.mjs is loaded inside the guard, since a static import that fails could not be caught.
// Wired once per machine, in
// ~/.claude/settings.json:
//   "statusLine": {"type": "command", "command": "node <blueprint>/tools/usage-statusline.mjs",
//                  "refreshInterval": 60}

import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

const FALLBACK = 'usage ?';
const clean = (text) => text.replace(/[\u0000-\u001f\u007f-\u009f]/g, '?');
// Claude Code pipes the JSON at once; a pipe still open after this is not its input.
const STDIN_WAIT_MS = 2000;

let done = false;
function finish(line) {
  if (done) return;
  done = true;
  setTimeout(() => process.exit(0), 500).unref();
  process.stdout.write(`${line}\n`, () => process.exit(0));
}
process.on('uncaughtException', () => finish(FALLBACK));
process.on('unhandledRejection', () => finish(FALLBACK));
process.stdout.on('error', () => process.exit(0));

async function readStdin() {
  if (process.stdin.isTTY) return null;
  const wait = new Promise((resolve) => setTimeout(() => resolve(null), STDIN_WAIT_MS).unref());
  const read = (async () => {
    const chunks = [];
    for await (const chunk of process.stdin) chunks.push(chunk);
    return Buffer.concat(chunks).toString('utf8');
  })();
  return Promise.race([read, wait]);
}

// The session's project folder name first, a worktree's name after it (W63):
// `selfhost-blueprint wt:g33-base`. The project from `workspace.project_dir`, else `cwd`; the
// worktree (<project>/.claude/worktrees/<name>) from `workspace.current_dir`, else `cwd`, so a
// session that moves into one mid-way shows it; a current folder outside the project keeps the
// project_dir's worktree. The first `.claude/worktrees/<name>` in the path counts, never a
// worktree's own `.claude` deeper in it (fix 2 A7). Control characters never reach the terminal.
const parts = (d) => (typeof d === 'string' ? d.split(/[\\/]+/).filter(Boolean) : []);
const first = (...dirs) => dirs.find((d) => typeof d === 'string' && d !== '');
const treeAt = (p, i) => (p[i] === '.claude' && p[i + 1] === 'worktrees' && p[i + 2]) || null;
function place(input) {
  let root = parts(first(input?.workspace?.project_dir, input?.cwd));
  const at = root.findIndex((_, i) => i >= 1 && treeAt(root, i));
  const started = at >= 1 ? treeAt(root, at) : null;
  if (started) root = root.slice(0, at);
  if (!root.length) return '';
  const here = parts(first(input?.workspace?.current_dir, input?.cwd));
  const inside = here.length >= root.length && root.every((p, i) => here[i] === p);
  const tree = inside ? treeAt(here, root.length) : started;
  return clean(`${root.at(-1)}${tree ? ` wt:${tree}` : ''}`);
}

// The session's /build task and its expected finish (W62), after the project name:
// `w62-eta ~14:00`, `~03:00 12/12` when not today (day/month, the owner's example), ` late` added
// once the finish has passed (review 1, item 4), `w62-eta paused` while a usage or owner wait holds
// it or this session's 5-hour or weekly window is at 100% (spec Limits: a task cut by a usage limit
// shows paused), `w62-eta ~?` with no readable finish (unknown stays unknown). Read from
// `<dir>/.agent-runs/*/eta.json` (dir: `workspace.project_dir`, else `cwd`), which /build's main
// session rewrites at each step boundary (format: claude/commands/build.md, "ETA (W62)"): {"task",
// "stage", "finish" (ISO with offset), "paused" (null or a reason), "done", "updated", "session"}.
// Cheap and bounded, as it runs every refresh: one readdir, the MAX_RUNS last folder names, a stat
// each, files under 4 KB and under 24 h old. Which file decides (review 1, items 1 and 2): the
// newest readable one by mtime whose `session` is this session's id, else the newest readable one;
// half-written, non-object or taskless files are skipped. A deciding file that is done shows no
// task: an older unfinished file is a crashed or another task, never this one. Any error gives ''
// (no task shown), never a broken line.
const MAX_RUNS = 64;
const MAX_AGE_MS = 24 * 3600 * 1000;
const MAX_BYTES = 4096;

// The run folders' eta.json paths that pass the bounds, newest mtime first.
function etaFiles(dir, nowMs) {
  const runs = join(dir, '.agent-runs');
  const names = readdirSync(runs, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort()
    .reverse()
    .slice(0, MAX_RUNS);
  const found = [];
  for (const name of names) {
    try {
      const file = join(runs, name, 'eta.json');
      const stat = statSync(file);
      if (stat.isFile() && stat.size <= MAX_BYTES && nowMs - stat.mtimeMs <= MAX_AGE_MS) found.push({ file, mtime: stat.mtimeMs });
    } catch {
      // No eta.json in this run folder.
    }
  }
  return found.sort((a, b) => b.mtime - a.mtime).map(({ file }) => file);
}

// The deciding file's content (rule above), or null when none is readable.
function pickEta(files, sessionId) {
  let newest = null;
  for (const file of files) {
    let eta;
    try {
      eta = JSON.parse(readFileSync(file, 'utf8'));
    } catch {
      continue;
    }
    if (!eta || typeof eta !== 'object' || Array.isArray(eta)) continue;
    if (typeof eta.task !== 'string' || eta.task.trim() === '') continue;
    if (sessionId && eta.session === sessionId) return eta;
    newest ??= eta;
  }
  return newest;
}

function taskEta(dir, { nowMs, sessionId, cut }) {
  try {
    const eta = pickEta(etaFiles(dir, nowMs), typeof sessionId === 'string' && sessionId !== '' ? sessionId : null);
    if (!eta || eta.done === true) return '';
    const task = clean(eta.task.trim().slice(0, 40));
    const held = eta.paused !== null && eta.paused !== undefined && eta.paused !== false && eta.paused !== '';
    if (held || cut) return `${task} paused`;
    const finish = typeof eta.finish === 'string' ? new Date(eta.finish) : null;
    if (!finish || Number.isNaN(finish.getTime())) return `${task} ~?`;
    const day = (d) => new Intl.DateTimeFormat('en-GB', { year: 'numeric', month: '2-digit', day: '2-digit' }).format(d);
    const hhmm = new Intl.DateTimeFormat('en-GB', { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(finish);
    const dm = new Intl.DateTimeFormat('en-GB', { day: '2-digit', month: '2-digit' }).format(finish);
    const when = day(finish) === day(new Date(nowMs)) ? `~${hhmm}` : `~${hhmm} ${dm}`;
    return `${task} ${when}${finish.getTime() < nowMs ? ' late' : ''}`;
  } catch {
    return '';
  }
}

async function main() {
  const text = await readStdin();
  if (text === null) return finish(FALLBACK);
  let input;
  try {
    input = JSON.parse(text);
  } catch {
    return finish(FALLBACK);
  }
  const { checkWindow, recordStatus, usageFile, WINDOWS } = await import('./usage.mjs');
  const { line } = recordStatus(input, { file: usageFile(), nowS: Date.now() / 1000 });
  const where = place(input);
  const dir = first(input?.workspace?.project_dir, input?.cwd);
  const nowMs = Date.now();
  // A window at 100% or more cuts the task (review 1, item 3), counted only as checkWindow vouches
  // for it (valid, not past its reset); an unknown window never pauses it.
  const limits = input && typeof input.rate_limits === 'object' ? input.rate_limits : null;
  const cut = !!limits && WINDOWS.some((spec) => (checkWindow(limits[spec.key], spec, nowMs / 1000).window?.used_percentage ?? 0) >= 100);
  const task = dir ? taskEta(dir, { nowMs, sessionId: input?.session_id, cut }) : '';
  finish([where, task, line].filter(Boolean).join(' | '));
}

main().catch(() => finish(FALLBACK));
