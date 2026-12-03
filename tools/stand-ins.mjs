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
// Usage: node tools/stand-ins.mjs [--rm] [--age-hours=24] [repo ...]
//   No repo: every git repo in ~/code/sp1aca9fa, and below each the nested repos (a `.git` folder or
//   file up to 4 levels down, node_modules skipped: worktrees, setup tests) and its linked worktrees.
//   A repo argument that is not a folder: exit 2.
// Last line: `stand-ins: none ...` (exit 0) or `stand-ins: <n> left over ...` (exit 1). The owner removes
// them by running the same command with --rm outside the sandbox (inside, those paths cannot be
// written): it looks again at that moment, leaves any that a running command still has mounted
// (`in use, left <path>`), unlinks the rest through folder handles that never follow a link, and prints
// `removed <path>` for each (exit 0; 1 when one could not be removed or was left in use). --rm with --age-hours under 1:
// exit 2.
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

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

export const RM_LINE = 'node ~/code/sp1aca9fa/selfhost-blueprint-base/tools/stand-ins.mjs --rm';

export function report(found, repos, ageHours) {
  if (!found.length) return [`stand-ins: none older than ${ageHours} h in ${repos} repos`];
  const date = (d) => d.toISOString().slice(0, 16).replace('T', ' ');
  return [
    ...found.map((f) => `stand-in: ${f.path} (${date(f.mtime)} UTC)`),
    `stand-ins: ${found.length} left over by a session that did not end cleanly; the owner runs, outside the sandbox:`,
    RM_LINE,
  ];
}

// Nested repos below a top repo: a `.git` folder or file up to `depth` levels down, never inside
// node_modules or a `.git` folder; plus the linked worktrees its `.git/worktrees/*/gitdir` names.
export function nestedRepos(top, depth = 4) {
  const out = [];
  const walk = (dir, d) => {
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      if (!e.isDirectory() || e.isSymbolicLink() || e.name === 'node_modules' || e.name === '.git') continue;
      const p = path.join(dir, e.name);
      if (fs.existsSync(path.join(p, '.git'))) out.push(p);
      if (d > 1) walk(p, d - 1);
    }
  };
  walk(top, depth);
  let wts = [];
  try { wts = fs.readdirSync(path.join(top, '.git', 'worktrees')); } catch { /* none */ }
  for (const w of wts) {
    // A session can write a worktree's gitdir file: take the worktree only when its own `.git` file
    // names this entry back and its path holds no link.
    try {
      const entry = path.join(top, '.git', 'worktrees', w);
      const wt = path.dirname(fs.readFileSync(path.join(entry, 'gitdir'), 'utf8').trim());
      const st = fs.lstatSync(path.join(wt, '.git'));
      const back = /^gitdir: (.*)$/m.exec(fs.readFileSync(path.join(wt, '.git'), 'utf8'))?.[1].trim();
      const ok = st.isFile() && back && path.resolve(wt, back) === entry && fs.realpathSync(wt) === wt;
      if (ok && !out.includes(wt)) out.push(wt);
    } catch { /* a pruned or foreign worktree */ }
  }
  return out;
}

export function defaultRepos(base = path.join(os.homedir(), 'code', 'sp1aca9fa')) {
  let names = [];
  try { names = fs.readdirSync(base); } catch { return []; }
  const tops = names.map((n) => path.join(base, n)).filter((p) => fs.existsSync(path.join(p, '.git')));
  return [...new Set(tops.flatMap((t) => [t, ...nestedRepos(t)]))];
}

// Mount points any readable process sees now (/proc/*/mountinfo field 5, octal escapes undone). A
// stand-in still bind-mounted by a running sandboxed command is one: removing it would lift that
// command's deny (the mount detaches), so --rm leaves it.
export function mountPoints(proc = '/proc') {
  const out = new Set();
  let pids = [];
  try { pids = fs.readdirSync(proc).filter((n) => /^\d+$/.test(n)); } catch { return out; }
  for (const pid of pids) {
    let text;
    try { text = fs.readFileSync(path.join(proc, pid, 'mountinfo'), 'utf8'); } catch { continue; }
    for (const line of text.split('\n')) {
      const f = line.split(' ')[4];
      if (f) out.add(f.replace(/\\([0-7]{3})/g, (_, o) => String.fromCharCode(parseInt(o, 8))));
    }
  }
  return out;
}

// Unlinks each path through folder handles opened one name at a time from / with O_NOFOLLOW, and
// checks the file again through the last handle (still empty, a plain file, read-only or a .git lock,
// old enough), so a folder swapped for a link at any moment makes it fail, never delete elsewhere.
// Node has no unlinkat, so python3 does it. Returns one result per path: 'removed' or an error word.
const UNLINK_PY = String.raw`
import json, os, stat, sys
req = json.load(sys.stdin)
out = []
for p in req["paths"]:
    fds = []
    try:
        parts = [x for x in p.split("/") if x]
        fd = os.open("/", os.O_RDONLY | os.O_DIRECTORY); fds.append(fd)
        for name in parts[:-1]:
            fd = os.open(name, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=fd); fds.append(fd)
        st = os.stat(parts[-1], dir_fd=fd, follow_symlinks=False)
        lock = len(parts) > 1 and parts[-2] == ".git" and parts[-1].endswith(".lock")
        if not stat.S_ISREG(st.st_mode) or st.st_size != 0 or st.st_mtime * 1000 > req["cutoff"]:
            out.append("changed")
        elif (st.st_mode & 0o222) and not lock:
            out.append("changed")
        else:
            os.unlink(parts[-1], dir_fd=fd); out.append("removed")
    except OSError as e:
        out.append("gone" if e.errno == 2 else "ELOOP: a link in its path" if e.errno in (40, 20) else (os.strerror(e.errno) if e.errno else str(e)))
    finally:
        for f in fds: os.close(f)
print(json.dumps(out))
`;

// Removes what leftovers finds now (looked up again, never a list from an earlier run), skipping any
// that is a mount point of a running command.
export function removeAll(repos, { now = Date.now(), ageHours = 24, proc = '/proc', found: given } = {}) {
  const found = given || repos.flatMap((r) => leftovers(r, { now, ageHours })); // given: tests only
  const mounts = mountPoints(proc);
  const lines = [];
  let failed = 0, removed = 0, left = 0;
  const todo = [];
  for (const f of found) {
    if (mounts.has(f.path)) { left++; lines.push(`in use, left ${f.path}`); continue; }
    todo.push(f.path);
  }
  let results = [];
  if (todo.length) {
    const r = spawnSync('/usr/bin/python3', ['-I', '-c', UNLINK_PY], { cwd: '/',
      input: JSON.stringify({ paths: todo, cutoff: now - ageHours * 3600 * 1000 }), encoding: 'utf8',
    });
    try { results = JSON.parse(r.stdout); } catch { results = null; }
    if (r.error || !Array.isArray(results) || results.length !== todo.length) {
      const why = r.error?.message || String(r.stderr || '').trim().split('\n').at(-1) || 'no output';
      results = todo.map(() => `python3 failed: ${why}`);
    }
  }
  todo.forEach((p, i) => {
    if (results[i] === 'removed') { removed++; lines.push(`removed ${p}`); } else if (results[i] === 'gone') lines.push(`gone already ${p}`);
    else { failed++; lines.push(`NOT removed ${p}: ${results[i]}`); }
  });
  const parts = [`${removed} removed`];
  if (left) parts.push(`${left} in use (left; run again later)`);
  if (failed) parts.push(`${failed} could not be removed`);
  lines.push(`stand-ins: ${parts.join(', ')}`);
  return { lines, failed: failed + left };
}

function main(argv) {
  let ageHours = 24, rm = false;
  const repos = [];
  for (const a of argv) {
    const m = /^--age-hours=(\d+(?:\.\d+)?)$/.exec(a);
    if (m) ageHours = Number(m[1]);
    else if (a === '--rm') rm = true;
    else if (a.startsWith('--')) { console.error(`unknown option: ${a}`); return 2; }
    else {
      const r = path.resolve(a);
      if (!fs.existsSync(r) || !fs.statSync(r).isDirectory()) { console.error(`not a folder: ${a}`); return 2; }
      repos.push(r);
    }
  }
  if (rm && ageHours < 1) { console.error('--rm needs --age-hours of 1 or more (a running command\'s stand-ins are fresh)'); return 2; }
  const list = repos.length ? repos : defaultRepos();
  if (rm) {
    const { lines, failed } = removeAll(list, { ageHours });
    for (const l of lines) console.log(l);
    return failed ? 1 : 0;
  }
  const found = list.flatMap((r) => leftovers(r, { ageHours }));
  for (const l of report(found, list.length, ageHours)) console.log(l);
  return found.length ? 1 : 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) process.exit(main(process.argv.slice(2)));
