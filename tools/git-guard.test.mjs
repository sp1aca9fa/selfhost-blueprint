import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const tool = path.join(path.dirname(fileURLToPath(import.meta.url)), 'git-guard.sh');
const env = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1',
  GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@x', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@x' };
const git = (cwd, ...a) => { const r = spawnSync('git', ['-c', 'protocol.file.allow=always', ...a], { cwd, env, encoding: 'utf8' }); assert.equal(r.status, 0, r.stderr); return r.stdout.trim(); };
const guard = (...a) => spawnSync('/bin/bash', [tool, ...a], { env, encoding: 'utf8' });
const tmp = () => fs.realpathSync(fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), 'git-guard-')));
function repo(dir) { fs.mkdirSync(dir, { recursive: true }); git(dir, 'init', '-q', '-b', 'main'); fs.writeFileSync(path.join(dir, 'a'), 'a'); git(dir, 'add', 'a'); git(dir, 'commit', '-qm', 'a'); return dir; }
const ok = (r, dir) => { assert.equal(r.status, 0, r.stdout + r.stderr); assert.equal(r.stdout, `git-guard: ok ${dir}\n`); };
const refused = (r, why) => { assert.equal(r.status, 1, r.stdout + r.stderr); assert.match(r.stdout, /^git-guard: REFUSED /); assert.match(r.stdout, why); };

test('a main checkout passes; a planted commondir, a linked .git, a .git file or a subfolder are refused', () => {
  const t = tmp(), r = repo(path.join(t, 'r'));
  ok(guard(r), r);
  fs.writeFileSync(path.join(r, '.git', 'commondir'), '.\n');
  ok(guard(r), r);
  const other = repo(path.join(t, 'other'));
  fs.writeFileSync(path.join(r, '.git', 'commondir'), `${other}/.git\n`);
  refused(guard(r), /commondir is not "\."/);
  fs.rmSync(path.join(r, '.git', 'commondir'));
  fs.mkdirSync(path.join(r, 'sub'));
  refused(guard(path.join(r, 'sub')), /not the top of a git checkout/);
  const linked = path.join(t, 'linked'); fs.mkdirSync(linked); fs.symlinkSync(path.join(other, '.git'), path.join(linked, '.git'));
  refused(guard(linked), /\.git is not a real folder/);
  const file = path.join(t, 'file'); fs.mkdirSync(file); fs.writeFileSync(path.join(file, '.git'), `gitdir: ${other}/.git\n`);
  refused(guard(file), /\.git is not a real folder/);
  refused(guard(path.join(t, 'missing')), /no such folder/);
});

test('a folder planted as a bare repo is not read as one', () => {
  const t = tmp(), src = repo(path.join(t, 'src'));
  const planted = path.join(t, 'planted');
  git(t, 'clone', '-q', '--bare', src, planted);
  refused(guard(planted), /not the top of a git checkout/);
});

test('a submodule with a .git file: its git folder must be the parent\'s modules/<name> from the committed .gitmodules', () => {
  const t = tmp(), lib = repo(path.join(t, 'lib')), p = repo(path.join(t, 'p'));
  git(p, 'submodule', 'add', '-q', lib, 'mods/lib');
  git(p, 'commit', '-qm', 'sub');
  const sub = path.join(p, 'mods', 'lib');
  ok(guard(sub, p), sub);
  refused(guard(sub), /\.git is not a real folder/);
  // the .git file pointed at another repo
  const gitFile = fs.readFileSync(path.join(sub, '.git'), 'utf8');
  fs.writeFileSync(path.join(sub, '.git'), `gitdir: ${lib}/.git\n`);
  refused(guard(sub, p), /git uses .*, not .*modules\/mods\/lib/);
  fs.writeFileSync(path.join(sub, '.git'), gitFile);
  // a .gitmodules edited in the working tree only does not count
  fs.writeFileSync(path.join(p, '.gitmodules'), '[submodule "x"]\n\tpath = elsewhere\n\turl = /x\n');
  ok(guard(sub, p), sub);
  // a planted commondir in the module's git folder
  fs.writeFileSync(path.join(p, '.git', 'modules', 'mods', 'lib', 'commondir'), `${lib}/.git\n`);
  refused(guard(sub, p), /commondir is not "\."/);
});

test('usage: one or two folders', () => {
  assert.equal(guard().status, 2);
  assert.equal(guard('a', 'b', 'c').status, 2);
});
