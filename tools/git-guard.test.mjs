// Unit tests for tools/git-guard.sh (W85): what it refuses, with a scratch HOME whose
// .claude/settings.json holds the sandbox denyWrite list it reads. The push lines: push-guard.test.mjs.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const tool = path.join(path.dirname(fileURLToPath(import.meta.url)), 'git-guard.sh');
const home = fs.realpathSync(fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), 'git-guard-home-')));
test.after(() => fs.rmSync(home, { recursive: true, force: true }));
fs.writeFileSync(path.join(home, '.gitconfig'), '[user]\n\tname = t\n\temail = t@x\n[protocol "file"]\n\tallow = always\n[commit]\n\tgpgsign = false\n');
const deny = new Set();
const save = () => {
  fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
  fs.writeFileSync(path.join(home, '.claude/settings.json'), JSON.stringify({
    sandbox: { filesystem: { denyWrite: [...deny] } },
    permissions: { deny: [...deny].map((p) => `Edit(${p}${p.endsWith('/hooks') ? '/**' : ''})`) },
  }));
};
save();
const env = { ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('GIT_'))), HOME: home };
const git = (cwd, ...a) => { const r = spawnSync('git', a, { cwd, env, encoding: 'utf8' }); assert.equal(r.status, 0, r.stderr); return r.stdout.trim(); };
const guard = (...a) => spawnSync('/bin/bash', [tool, ...a], { env, encoding: 'utf8' });
const tmp = () => fs.realpathSync(fs.mkdtempSync(path.join(home, 't-')));
const protect = (gd) => { fs.writeFileSync(path.join(gd, 'commondir'), '.\n'); deny.add(path.join(gd, 'commondir')); save(); };
function repo(dir) { fs.mkdirSync(dir, { recursive: true }); git(dir, 'init', '-q', '-b', 'main'); fs.writeFileSync(path.join(dir, 'a'), 'a'); git(dir, 'add', 'a'); git(dir, 'commit', '-qm', 'a'); return dir; }
const ok = (r, dir) => { assert.equal(r.status, 0, r.stdout + r.stderr); assert.equal(r.stdout, `git-guard: ok ${dir}\n`); };
const refused = (r, why) => { assert.equal(r.status, 1, r.stdout + r.stderr); assert.match(r.stdout, /^git-guard: REFUSED /); assert.match(r.stdout, why); };

test('a protected checkout passes; unprotected, a planted commondir, a linked .git, a .git file or a subfolder are refused', () => {
  const t = tmp(), r = repo(path.join(t, 'r'));
  refused(guard(r), /commondir is missing/);
  fs.writeFileSync(path.join(r, '.git', 'commondir'), '.\n');
  refused(guard(r), /not on both deny lists/);
  protect(path.join(r, '.git'));
  ok(guard(r), r);
  const other = repo(path.join(t, 'other'));
  fs.writeFileSync(path.join(r, '.git', 'commondir'), `${other}/.git\n`);
  refused(guard(r), /commondir/);
  fs.writeFileSync(path.join(r, '.git', 'commondir'), '.\n');
  fs.mkdirSync(path.join(r, 'sub'));
  refused(guard(path.join(r, 'sub')), /\.git is not a real folder/);
  const linked = path.join(t, 'linked'); fs.mkdirSync(linked); fs.symlinkSync(path.join(other, '.git'), path.join(linked, '.git'));
  refused(guard(linked), /\.git is not a real folder/);
  const file = path.join(t, 'file'); fs.mkdirSync(file); fs.writeFileSync(path.join(file, '.git'), `gitdir: ${other}/.git\n`);
  refused(guard(file), /\.git is not a real folder/);
  refused(guard(path.join(t, 'missing')), /no such folder/);
  const link = path.join(t, 'link'); fs.symlinkSync(r, link);
  refused(guard(link), /a link in its path/);
  ok(spawnSync('/bin/bash', [tool, r], { env: { ...env, GIT_DIR: path.join(other, '.git') }, encoding: 'utf8' }), r); // GIT_* dropped
});

test('a folder planted as a bare repo is not read as one', () => {
  const t = tmp(), src = repo(path.join(t, 'src'));
  const planted = path.join(t, 'planted');
  git(t, 'clone', '-q', '--bare', src, planted);
  refused(guard(planted), /\.git is not a real folder/);
});

test("a submodule with a .git file: the parent is checked, and the module's git folder must be modules/<name> from both .gitmodules", () => {
  const t = tmp(), lib = repo(path.join(t, 'lib')), p = repo(path.join(t, 'p'));
  git(p, 'submodule', 'add', '-q', lib, 'mods/lib');
  git(p, 'commit', '-qm', 'sub');
  const sub = path.join(p, 'mods', 'lib'), gd = path.join(p, '.git/modules/mods/lib');
  protect(path.join(p, '.git'));
  protect(gd);
  for (const x of [path.join(sub, '.git'), path.join(gd, 'config'), path.join(gd, 'hooks')]) deny.add(x);
  save();
  ok(guard(sub, p), sub);
  refused(guard(sub), /\.git is not a real folder/);
  // the .git file pointed at another repo
  const gitFile = fs.readFileSync(path.join(sub, '.git'), 'utf8');
  fs.writeFileSync(path.join(sub, '.git'), `gitdir: ${lib}/.git\n`);
  refused(guard(sub, p), /does not lead to/);
  fs.writeFileSync(path.join(sub, '.git'), gitFile);
  // the working-tree .gitmodules and HEAD's disagree
  const wt = fs.readFileSync(path.join(p, '.gitmodules'), 'utf8');
  fs.writeFileSync(path.join(p, '.gitmodules'), '[submodule "x"]\n\tpath = mods/lib\n\turl = /x\n');
  refused(guard(sub, p), /names x at mods\/lib, its HEAD names mods\/lib/);
  fs.writeFileSync(path.join(p, '.gitmodules'), wt);
  // the parent unprotected
  fs.writeFileSync(path.join(p, '.git', 'commondir'), `${lib}/.git\n`);
  refused(guard(sub, p), /the parent: /);
  fs.writeFileSync(path.join(p, '.git', 'commondir'), '.\n');
  // a planted commondir in the module's git folder
  fs.writeFileSync(path.join(gd, 'commondir'), `${lib}/.git\n`);
  refused(guard(sub, p), /commondir/);
});

test('usage: one or two folders, --push anywhere', () => {
  assert.equal(guard().status, 2);
  assert.equal(guard('a', 'b', 'c').status, 2);
  assert.equal(guard('--push').status, 2);
});
