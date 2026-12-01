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
// `w62-eta ~14:00`, `~03:00 12/12` when not today (day/month, the owner's example), `w62-eta paused`
// while a usage or owner wait holds it, `w62-eta ~?` with no readable finish (unknown stays
// unknown). Read from `<dir>/.agent-runs/*/eta.json`, which /build's main session rewrites at each
// step boundary (format: claude/commands/build.md, "ETA"): {"task", "stage", "finish" (ISO with
// offset), "paused" (null or a reason), "done", "updated"}. Cheap and bounded, as it runs every
// refresh: one readdir, the MAX_RUNS last folder names, a stat each, files under 4 KB. The newest
// by mtime that is under 24 h old, parses, names a task and is not done wins; anything else is
// skipped. Any error gives '' (no task shown), never a broken line.
const MAX_RUNS = 64;
const MAX_AGE_MS = 24 * 3600 * 1000;
const MAX_BYTES = 4096;

function taskEta(dir, nowMs) {
  try {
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
    found.sort((a, b) => b.mtime - a.mtime);
    for (const { file } of found) {
      let eta;
      try {
        eta = JSON.parse(readFileSync(file, 'utf8'));
      } catch {
        continue;
      }
      if (!eta || typeof eta !== 'object' || Array.isArray(eta) || eta.done === true) continue;
      if (typeof eta.task !== 'string' || eta.task.trim() === '') continue;
      const task = clean(eta.task.trim().slice(0, 40));
      if (eta.paused !== null && eta.paused !== undefined && eta.paused !== false && eta.paused !== '') return `${task} paused`;
      const finish = typeof eta.finish === 'string' ? new Date(eta.finish) : null;
      if (!finish || Number.isNaN(finish.getTime())) return `${task} ~?`;
      const day = (d) => new Intl.DateTimeFormat('en-GB', { year: 'numeric', month: '2-digit', day: '2-digit' }).format(d);
      const hhmm = new Intl.DateTimeFormat('en-GB', { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(finish);
      const dm = new Intl.DateTimeFormat('en-GB', { day: '2-digit', month: '2-digit' }).format(finish);
      return day(finish) === day(new Date(nowMs)) ? `${task} ~${hhmm}` : `${task} ~${hhmm} ${dm}`;
    }
    return '';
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
  const { recordStatus, usageFile } = await import('./usage.mjs');
  const { line } = recordStatus(input, { file: usageFile(), nowS: Date.now() / 1000 });
  const where = place(input);
  const dir = first(input?.workspace?.project_dir, input?.cwd);
  const task = dir ? taskEta(dir, Date.now()) : '';
  finish([where, task, line].filter(Boolean).join(' | '));
}

main().catch(() => finish(FALLBACK));
