#!/usr/bin/env node
// Claude Code's status line command: saves the usage windows Claude Code passes on stdin to the
// usage file (rules in tools/usage.mjs) and prints one short line, the session's project folder
// first. A status line must never break the UI, so every failure prints a short line and exits 0,
// and usage.mjs is loaded inside the guard, since a static import that fails could not be caught.
// Wired once per machine, in
// ~/.claude/settings.json:
//   "statusLine": {"type": "command", "command": "node <blueprint>/tools/usage-statusline.mjs",
//                  "refreshInterval": 60}

const FALLBACK = 'usage ?';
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
  return `${root.at(-1)}${tree ? ` wt:${tree}` : ''}`.replace(/[\u0000-\u001f\u007f-\u009f]/g, '?');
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
  finish(where ? `${where} | ${line}` : line);
}

main().catch(() => finish(FALLBACK));
