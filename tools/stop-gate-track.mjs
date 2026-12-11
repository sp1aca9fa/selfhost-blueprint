#!/usr/bin/env node
// Stop gate tracker (W117): a Claude Code PostToolUse hook on Edit, Write and NotebookEdit that
// records which files this session edited, so the Stop gate (tools/stop-gate.mjs) counts only this
// session's own changes and another session's edits never trip it. Wired once per machine in
// ~/.claude/settings.json beside the gate; docs/claude-setup.md "Stop gate" says how.
//
// Input: the hook JSON on stdin (session_id, cwd, tool_name, tool_input: file_path for Edit, Write
// and MultiEdit, notebook_path for NotebookEdit). Output: none, exit 0, always: it never blocks
// or comments on a tool call (a PostToolUse hook that exits 0 with no output changes nothing).
//
// Rules:
// - It appends the edited file's path (canonical(): its folders' symlinks resolved, as the gate
//   compares) to the session's list, listPath(project root, session_id) in stop-gate.mjs:
//   `.agent-runs/.stop-gate/<session_id>.list`, one path per line, each path once. When the file
//   itself is a symlink, the edit landed on its target, which is what git status shows: the
//   target's real path is recorded too, when it is inside the project (W117 review F3).
// - The project root is found exactly as the gate finds it (projectRoot: CLAUDE_PROJECT_DIR, else
//   cwd, out of a submodule or a nested private/), so the list lands where the gate looks.
// - Skipped, writing nothing: another tool; no path; a path with a line break (it would split the
//   list); a session_id that does not match SESSION_ID (it could name a path outside the folder);
//   not in a git repo; a file outside the project (the gate never counts it); and a list path
//   that is not git-ignored (a project not set up for hand-offs: the list would show up in its
//   git status).
// - Any error, bad input, git missing or slow, or TRACK_BUDGET_MS used up: exit 0 with nothing
//   written; the whole run stays within about 1 s. A note goes to stderr, which Claude Code shows
//   only in verbose mode for an exit 0.
// - stop-gate.mjs is loaded inside that error handling (W117 review F1): hooks run from the live
//   checkout, and one that has no stop-gate.mjs, or an older one without the exports below, must
//   not turn every Edit into a hook error. The tests import track() with the module passed in.
import { appendFileSync, lstatSync, mkdirSync, readFileSync, realpathSync } from 'node:fs';
import { dirname, isAbsolute, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

// Git calls get this much in all; the process gives up at CAP_MS whatever it is doing.
export const TRACK_BUDGET_MS = 800;
const CAP_MS = 1000;
export const TOOLS = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit']);
// What the tracker needs from stop-gate.mjs; an older gate lacks them.
export const NEEDS = ['LIST_DIR', 'SESSION_ID', 'canonical', 'listPath', 'makeGit', 'projectRoot'];

const isSymlink = (p) => {
  try {
    return lstatSync(p).isSymbolicLink();
  } catch (e) {
    if (e.code === 'ENOENT' || e.code === 'ENOTDIR') return false;
    throw e;
  }
};

// Records one tool call: { recorded: [paths], list } or { skipped: <why> }; throws on bad input.
// gate: the stop-gate.mjs module.
export function track(input, gate, { env = process.env, deadline = Date.now() + TRACK_BUDGET_MS } = {}) {
  const missing = NEEDS.filter((k) => !(k in gate));
  if (missing.length) throw new Error(`stop-gate.mjs lacks ${missing.join(', ')} (older than W117)`);
  const { LIST_DIR, SESSION_ID, canonical, listPath, makeGit, projectRoot } = gate;
  if (input === null || typeof input !== 'object') throw new Error('hook input is not a JSON object');
  const sid = input.session_id;
  if (typeof sid !== 'string' || !SESSION_ID.test(sid)) return { skipped: 'no usable session_id' };
  if (!TOOLS.has(input.tool_name)) return { skipped: `tool ${input.tool_name} is not tracked` };
  const ti = input.tool_input && typeof input.tool_input === 'object' ? input.tool_input : {};
  const p = typeof ti.file_path === 'string' && ti.file_path ? ti.file_path : ti.notebook_path;
  if (typeof p !== 'string' || !p) return { skipped: 'no file path' };
  if (/[\r\n]/.test(p)) return { skipped: 'a file path with a line break' };

  const cwd = typeof input.cwd === 'string' && input.cwd ? input.cwd : process.cwd();
  const git = makeGit(deadline);
  const top = projectRoot(cwd, git, env);
  if (top === null) return { skipped: 'not in a git repo' };
  const abs = isAbsolute(p) ? p : resolve(cwd, p);
  const paths = [canonical(abs)];
  if (isSymlink(abs)) {
    try {
      paths.push(realpathSync(abs));
    } catch (e) {
      // A dangling link: its target is not there to record.
      if (e.code !== 'ENOENT' && e.code !== 'ENOTDIR' && e.code !== 'ELOOP') throw e;
    }
  }
  const realTop = realpathSync(top);
  const inside = (f) => {
    const rel = relative(realTop, f);
    return rel && !rel.startsWith('..') && !isAbsolute(rel) && !/[\r\n]/.test(rel);
  };
  const files = [...new Set(paths.filter(inside))];
  if (!files.length) return { skipped: 'outside the project' };

  const ig = git(top, ['check-ignore', '-q', '--no-index', '--', `${LIST_DIR}/${sid}.list`]);
  if (ig.status === 1) return { skipped: 'the list path is not git-ignored: project not set up' };
  if (ig.status !== 0) throw new Error(`git check-ignore exited ${ig.status}`);

  const list = listPath(top, sid);
  let text = '';
  try {
    text = readFileSync(list, 'utf8');
  } catch (e) {
    if (e.code !== 'ENOENT') throw e;
  }
  const have = new Set(text.split('\n'));
  const fresh = files.filter((f) => !have.has(f));
  if (!fresh.length) return { skipped: 'already listed', list };
  mkdirSync(dirname(list), { recursive: true });
  // One short append per call: concurrent hooks may at worst list a path twice, which is harmless.
  appendFileSync(list, fresh.map((f) => `${f}\n`).join(''));
  return { recorded: fresh, list };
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
  const deadline = Date.now() + TRACK_BUDGET_MS;
  // Stdin that never closes, or anything else slow: give up, the tool call stands as it is.
  const cap = setTimeout(() => process.exit(0), CAP_MS);
  try {
    const gate = await import('./stop-gate.mjs');
    track(JSON.parse(await readStdin()), gate, { deadline });
  } catch (e) {
    process.stderr.write(`stop-gate-track: skipped after an error: ${e.message}\n`);
  }
  clearTimeout(cap);
  process.exitCode = 0;
}

// Run as a script (also through a symlink), not when imported by the tests.
if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) main();
