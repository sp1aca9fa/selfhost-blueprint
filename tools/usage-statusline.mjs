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
// `selfhost-blueprint wt:g33-base`. From `workspace.project_dir`, else `cwd`; worktrees are
// <project>/.claude/worktrees/<name>. Control characters never reach the terminal.
function place(input) {
  const dir = [input?.workspace?.project_dir, input?.cwd].find((d) => typeof d === 'string' && d !== '');
  if (!dir) return '';
  const parts = dir.split(/[\\/]+/).filter(Boolean);
  const at = parts.lastIndexOf('worktrees');
  const tree = at >= 2 && at < parts.length - 1 && parts[at - 1] === '.claude';
  const name = tree ? `${parts[at - 2]} wt:${parts[at + 1]}` : (parts.at(-1) ?? '');
  return name.replace(/[\u0000-\u001f\u007f-\u009f]/g, '?');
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
