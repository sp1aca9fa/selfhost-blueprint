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
  // A linked worktree whose .git file names this entry back is taken.
  const wt = fs.realpathSync(fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), 'stand-ins-wt-')));
  made.push(wt);
  const top = fs.realpathSync(r);
  fs.mkdirSync(path.join(top, '.git/worktrees/wt'), { recursive: true });
  fs.writeFileSync(path.join(top, '.git/worktrees/wt/gitdir'), `${path.join(wt, '.git')}\n`);
  fs.writeFileSync(path.join(wt, '.git'), `gitdir: ${path.join(top, '.git/worktrees/wt')}\n`);
  // A gitdir a session pointed at another repo (whose .git does not name the entry back) is not.
  const elsewhere = fs.realpathSync(repo().r);
  fs.mkdirSync(path.join(top, '.git/worktrees/evil'), { recursive: true });
  fs.writeFileSync(path.join(top, '.git/worktrees/evil/gitdir'), `${path.join(elsewhere, '.git')}\n`);
  const got = nestedRepos(top).map((p) => path.relative(top, p)).sort();
  assert.deepEqual(got, [path.relative(top, wt), 'a/inner', 'b/c/sub'].sort());
});

test('removeAll: a folder swapped for a link after the listing is never followed', () => {
  const { r, put } = repo();
  const top = fs.realpathSync(r);
  fs.mkdirSync(path.join(top, 'x/.git'), { recursive: true });
  const victim = fs.realpathSync(repo().r);
  fs.writeFileSync(path.join(victim, 'settings.json'), '');
  fs.chmodSync(path.join(victim, 'settings.json'), 0o444);
  const t = Date.now() / 1000 - 3 * DAY;
  fs.utimesSync(path.join(victim, 'settings.json'), t, t);
  // The walk saw a real folder x; by the time of the unlink x is a link to the victim folder.
  fs.renameSync(path.join(top, 'x'), path.join(top, 'x-real'));
  fs.symlinkSync(victim, path.join(top, 'x'));
  const real = path.join(top, 'x', 'settings.json');
  const res = removeAll([], { ageHours: 24, found: [{ path: real, mtime: new Date() }] });
  assert.equal(res.failed, 1, res.lines.join('\n'));
  assert.match(res.lines[0], /^NOT removed .*: ELOOP/);
  assert.ok(fs.existsSync(path.join(victim, 'settings.json')));
  void put;
});

test('removeAll: a stand-in a running command still has mounted is left', () => {
  const { r, put } = repo();
  const top = fs.realpathSync(r);
  put('.bashrc');
  put('.profile');
  const proc = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), 'stand-ins-proc-'));
  made.push(proc);
  fs.mkdirSync(path.join(proc, '4242'));
  fs.writeFileSync(path.join(proc, '4242/mountinfo'), `1 2 0:1 / ${path.join(top, '.bashrc')} ro - tmpfs x ro\n`);
  const { lines, failed } = removeAll([top], { ageHours: 24, proc });
  assert.equal(failed, 1); // left in use: exit 1, run again later
  assert.deepEqual(lines, [`in use, left ${path.join(top, '.bashrc')}`, `removed ${path.join(top, '.profile')}`,
    'stand-ins: 1 removed, 1 in use (left; run again later)']);
  assert.ok(fs.existsSync(path.join(top, '.bashrc')));
});

test('removeAll: removes what is old now, keeps a fresh stand-in', () => {
  const { r, put } = repo();
  put('.bashrc');
  put('.zshrc', { ageDays: 0 });
  fs.chmodSync(r, 0o755);
  const top = fs.realpathSync(r);
  const { lines, failed } = removeAll([top], { ageHours: 24 });
  assert.equal(failed, 0);
  assert.deepEqual(lines, [`removed ${path.join(top, '.bashrc')}`, 'stand-ins: 1 removed']);
  assert.ok(fs.existsSync(path.join(top, '.zshrc')));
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
  assert.equal(run('--rm', '--age-hours=0', r).status, 2);
  res = run('--rm', fs.realpathSync(r));
  assert.equal(res.status, 0);
  assert.match(res.stdout, /^removed .*\/\.bashrc$/m);
  assert.ok(!fs.existsSync(path.join(r, '.bashrc')));
});

test('removeAll: a stand-in gone already is no failure', () => {
  const { r } = repo();
  const top = fs.realpathSync(r);
  const res = removeAll([], { ageHours: 24, found: [{ path: path.join(top, '.nothing'), mtime: new Date() }] });
  assert.equal(res.failed, 0);
  assert.deepEqual(res.lines, [`gone already ${path.join(top, '.nothing')}`, 'stand-ins: 0 removed']);
});
