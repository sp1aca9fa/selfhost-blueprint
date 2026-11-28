#!/usr/bin/env node
// Claude Code's status line command: saves the usage windows Claude Code passes on stdin to the
// usage file (rules in tools/usage.mjs) and prints one short line. A status line must never break
// the UI, so every failure prints a short line and exits 0, and usage.mjs is loaded inside the
// guard, since a static import that fails could not be caught. Wired once per machine, in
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
  finish(recordStatus(input, { file: usageFile(), nowS: Date.now() / 1000 }).line);
}

main().catch(() => finish(FALLBACK));
