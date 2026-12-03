import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { leftovers, report, nestedRepos, removeAll, RM_LINE } from './stand-ins.mjs';

const tool = path.join(path.dirname(fileURLToPath(import.meta.url)), 'stand-ins.mjs');
const DAY = 24 * 3600;

const made = [];
test.after(() => { for (const r of made) { fs.chmodSync(r, 0o755); fs.rmSync(r, { recursive: true, force: true }); } });

function repo() {
  const r = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), 'stand-ins-'));
  made.push(r);
  for (const d of ['.git', '.claude', 'src']) fs.mkdirSync(path.join(r, d));
  const put = (rel, { text = '', mode = 0o444, ageDays = 3 } = {}) => {
    const p = path.join(r, rel);
    fs.writeFileSync(p, text);
    fs.chmodSync(p, mode);
    const t = Date.now() / 1000 - ageDays * DAY;
    fs.utimesSync(p, t, t);
  };
  return { r, put };
}

test('leftovers: old empty read-only files in root, .claude and .git, and empty .git locks; nothing else', () => {
  const { r, put } = repo();
  put('.bashrc');
  put('.claude/settings.local.json');
  put('.git/config.lock');
  put('.git/gc.log.lock', { mode: 0o644 }); // a stale lock, writable: still listed
  put('.zshrc', { ageDays: 0 }); // a running command's own stand-in
  put('.mcp.json', { text: '{}' }); // a real file, read-only
  put('notes.txt', { mode: 0o644 }); // empty but writable, not a lock
  put('src/.profile'); // deeper than the scanned folders
  fs.symlinkSync('/dev/null', path.join(r, '.gitconfig'));
  const got = leftovers(r).map((f) => path.relative(r, f.path)).sort();
  assert.deepEqual(got, ['.bashrc', '.claude/settings.local.json', '.git/config.lock', '.git/gc.log.lock']);
  assert.deepEqual(leftovers(r, { ageHours: 24 * 5 }), []);
});

test('report: none, or each path then the --rm command (looked up again when run), never a frozen rm line', () => {
  assert.deepEqual(report([], 4, 24), ['stand-ins: none older than 24 h in 4 repos']);
  const lines = report([{ path: "/a/it's/.bashrc", mtime: new Date('2026-10-24T12:32:00Z') }], 1, 24);
  assert.equal(lines[0], "stand-in: /a/it's/.bashrc (2026-10-24 12:32 UTC)");
  assert.equal(lines.at(-1), RM_LINE);
  assert.ok(!lines.some((l) => l.startsWith('rm ')));
});

test('nestedRepos: repos below a top one (a .git folder or file), never in node_modules, and linked worktrees', () => {
  const { r } = repo();
  for (const d of ['a/inner', 'b/c/sub', 'node_modules/pkg', 'deep/1/2/3/4/x']) fs.mkdirSync(path.join(r, d), { recursive: true });
  fs.mkdirSync(path.join(r, 'a/inner/.git'));
  fs.writeFileSync(path.join(r, 'b/c/sub/.git'), 'gitdir: ../../../.git/modules/sub\n');
  fs.mkdirSync(path.join(r, 'node_modules/pkg/.git'));
  fs.mkdirSync(path.join(r, 'deep/1/2/3/4/x/.git'));
  const elsewhere = repo().r;
  fs.writeFileSync(path.join(elsewhere, '.git', 'x'), '');
  fs.mkdirSync(path.join(r, '.git/worktrees/wt'), { recursive: true });
  fs.writeFileSync(path.join(r, '.git/worktrees/wt/gitdir'), `${path.join(elsewhere, '.git')}\n`);
  const got = nestedRepos(r).map((p) => path.relative(r, p)).sort();
  assert.deepEqual(got, [path.relative(r, elsewhere), 'a/inner', 'b/c/sub'].sort());
});

test('removeAll: removes what is old now, keeps a fresh stand-in', () => {
  const { r, put } = repo();
  put('.bashrc');
  put('.zshrc', { ageDays: 0 });
  fs.chmodSync(r, 0o755);
  const { lines, failed } = removeAll([r], { ageHours: 24 });
  assert.equal(failed, 0);
  assert.deepEqual(lines, [`removed ${path.join(r, '.bashrc')}`, 'stand-ins: 1 removed']);
  assert.ok(fs.existsSync(path.join(r, '.zshrc')));
});

test('cli: exit 1 with the rm line when found, 0 when clean, 2 on a bad option', () => {
  const { r, put } = repo();
  const run = (...a) => spawnSync(process.execPath, [tool, ...a], { encoding: 'utf8' });
  let res = run(r);
  assert.equal(res.status, 0);
  assert.match(res.stdout, /^stand-ins: none older than 24 h in 1 repos$/m);
  put('.bashrc');
  res = run(r);
  assert.equal(res.status, 1);
  assert.equal(res.stdout.trim().split('\n').at(-1), RM_LINE);
  assert.equal(run('--age=1', r).status, 2);
  assert.equal(run(path.join(r, 'no-such-repo')).status, 2);
  res = run('--rm', r);
  assert.equal(res.status, 0);
  assert.match(res.stdout, /^removed .*\/\.bashrc$/m);
  assert.ok(!fs.existsSync(path.join(r, '.bashrc')));
});
