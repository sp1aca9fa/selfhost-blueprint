// Tests for the push lines in claude/commands/wrap.md step 6 (W69): the three forms are read from the
// doc itself, each `git push --recurse-submodules=no` becomes an echo of the folder it would push
// from, and each line runs with sh in throwaway repos under $TMPDIR. A line must pass a plain repo,
// a nested repo with its own .git, a submodule with an embedded .git folder (Saku's layout: name
// `plugins` at path `private`) and one with a .git file (also with name != path), and stop wherever
// git would use another repo's folder: a broken nested .git (git walks up), a broken top .git with a
// bare repo planted beside it, a submodule .git file naming another folder, and a commondir pointing
// elsewhere. A stop prints NOT PUSHED, a stopped submodule keeps its parent from pushing, and the
// owner's shell stays where it was. Git reads no user or system config, and never looks above the
// scratch folder.
//   node --test tools/push-guard.test.mjs

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { after, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const DOC = readFileSync(join(REPO, 'claude/commands/wrap.md'), 'utf8');
const scratch = realpathSync(mkdtempSync(join(tmpdir(), 'push-guard-test-')));
after(() => rmSync(scratch, { recursive: true, force: true }));

// No GIT_* from the caller (a hook or a session may set GIT_DIR); git config from the scratch only.
const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('GIT_')));
writeFileSync(join(scratch, 'gitconfig'), '[user]\n\tname = t\n\temail = t@t\n[init]\n\tdefaultBranch = main\n'
  + '[protocol "file"]\n\tallow = always\n[commit]\n\tgpgsign = false\n[safe]\n\tbareRepository = all\n');
Object.assign(env, { GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: join(scratch, 'gitconfig'), GIT_CEILING_DIRECTORIES: scratch });

const git = (dir, ...args) => {
  const r = spawnSync('git', ['-C', dir, ...args], { encoding: 'utf8', env });
  assert.equal(r.status, 0, `git ${args.join(' ')}: ${r.stderr}`);
  return r.stdout;
};

// The three documented forms: one code span each, every push with --recurse-submodules=no.
const PUSH = 'git push --recurse-submodules=no';
const STOP = ' || echo "NOT PUSHED from <repo>: tell Claude"';
// The lines call the protected base copy's guard; here the branch's own copy runs in its place.
const GUARD = '~/code/sp1aca9fa/selfhost-blueprint-base/tools/git-guard.sh';
const span = (start) => {
  const found = [...DOC.matchAll(/`([^`\n]+)`/g)].map((m) => m[1]).filter((s) => s.startsWith(start));
  assert.equal(found.length, 1, `wrap.md has one push line starting ${start}`);
  assert.ok(found[0].endsWith(STOP), `${found[0]} ends with${STOP}`);
  assert.equal(found[0].split('git push').length, found[0].split(PUSH).length, `every push in ${found[0]} says =no`);
  return found[0].replaceAll(PUSH, 'echo PUSHED "$(pwd -P)"').replaceAll(GUARD, `/bin/bash '${join(REPO, 'tools/git-guard.sh')}'`);
};
const ONE = span(`(${GUARD} <repo> &&`);
const PAIR_DIR = span(`(${GUARD} <repo>/<sub> && cd`);
const PAIR_FILE = span(`(${GUARD} <repo>/<sub> <repo> &&`);

// Runs a line from the scratch folder (the owner's shell may be anywhere): the folders it pushed
// from, and whether it printed NOT PUSHED; nothing else may be printed.
const run = (form, repo, { sub = 'sub', name = sub, extra = {} } = {}) => {
  const cmd = form.replaceAll('<repo>', `'${repo}'`).replaceAll('<sub>', sub).replaceAll('<name>', name);
  const r = spawnSync('sh', ['-c', cmd], { cwd: scratch, encoding: 'utf8', env: { ...env, ...extra } });
  const lines = r.stdout.split('\n').filter((l) => l && !l.startsWith('git-guard: '));
  const pushed = lines.filter((l) => l.startsWith('PUSHED ')).map((l) => l.slice('PUSHED '.length));
  const stopped = lines.filter((l) => l.startsWith('NOT PUSHED from '));
  assert.equal(pushed.length + stopped.length, lines.length, `${cmd}: ${r.stdout}${r.stderr}`);
  return { pushed, stopped: stopped.length > 0 };
};
const passes = (r, ...dirs) => assert.deepEqual(r, { pushed: dirs, stopped: false });
const stops = (r, ...dirs) => assert.deepEqual(r, { pushed: dirs, stopped: true });

let n = 0;
const fresh = () => {
  const dir = join(scratch, `r${(n += 1)}`);
  mkdirSync(dir);
  return dir;
};
const repo = (dir) => {
  git(dir, 'init', '-q');
  writeFileSync(join(dir, 'f'), 'x\n');
  git(dir, 'add', 'f');
  git(dir, 'commit', '-qm', 'one');
  return dir;
};
const protect = (gitDir) => writeFileSync(join(gitDir, 'commondir'), '.\n');
const bare = () => {
  const dir = join(fresh(), 'other.git');
  git(dirname(dir), 'init', '-q', '--bare', dir);
  return dir;
};
// A parent repo with a depth-1 submodule at `path` named `name`, its .git a file (git's default) or
// an embedded folder (a repo already at the path when it was added, as Saku's `private/`), and each
// git folder holding a protected commondir.
const withSub = ({ path = 'sub', name = path, embedded = false } = {}) => {
  const src = repo(fresh());
  const top = repo(fresh());
  if (embedded) git(top, 'clone', '-q', src, path);
  git(top, 'submodule', 'add', '-q', '--name', name, src, path);
  git(top, 'commit', '-qm', 'sub');
  const subGit = embedded ? join(top, path, '.git') : join(top, '.git/modules', name);
  assert.equal(statSync(join(top, path, '.git')).isDirectory(), embedded);
  protect(join(top, '.git'));
  protect(subGit);
  return top;
};

describe('push line passes', () => {
  it('a plain repo, with or without a protected commondir', () => {
    const a = repo(fresh());
    passes(run(ONE, a), a);
    protect(join(a, '.git'));
    passes(run(ONE, a), a);
  });

  it('a nested repo with its own .git, and the repo around it', () => {
    const outer = repo(fresh());
    const inner = join(outer, 'private');
    mkdirSync(inner);
    repo(inner);
    passes(run(ONE, inner), inner);
    passes(run(ONE, outer), outer);
  });

  it('a submodule with a .git file, then its parent', () => {
    const top = withSub();
    passes(run(PAIR_FILE, top), join(top, 'sub'), top);
  });

  it('a submodule with a .git file whose name is not its path', () => {
    const top = withSub({ path: 'collectors', name: 'ops' });
    passes(run(PAIR_FILE, top, { sub: 'collectors', name: 'ops' }), join(top, 'collectors'), top);
  });

  it("Saku's layout: an embedded .git folder, name plugins at path private", () => {
    const top = withSub({ path: 'private', name: 'plugins', embedded: true });
    passes(run(PAIR_DIR, top, { sub: 'private', name: 'plugins' }), join(top, 'private'), top);
  });

  it("each line leaves the owner's shell where it was", () => {
    const a = repo(fresh());
    const top = withSub();
    for (const [form, dir] of [[ONE, a], [PAIR_FILE, top], [PAIR_DIR, withSub({ embedded: true })], [ONE, join(scratch, 'none')]]) {
      const cmd = `${form.replaceAll('<repo>', `'${dir}'`).replaceAll('<sub>', 'sub').replaceAll('<name>', 'sub')}; echo "AT $(pwd -P)"`;
      const r = spawnSync('sh', ['-c', cmd], { cwd: scratch, encoding: 'utf8', env });
      assert.equal(r.stdout.trim().split('\n').at(-1), `AT ${scratch}`, `${cmd}: ${r.stdout}${r.stderr}`);
    }
  });
});

describe('push line stops', () => {
  it('(a) a nested repo whose .git lost its HEAD: git walks up to the repo around it', () => {
    const outer = repo(fresh());
    const inner = join(outer, 'private');
    mkdirSync(inner);
    repo(inner);
    unlinkSync(join(inner, '.git/HEAD'));
    stops(run(ONE, inner));
  });

  it('a stopped submodule prints NOT PUSHED and its parent is not pushed', () => {
    // (a) the .git file is gone: git walks up to the parent.
    const top = withSub();
    unlinkSync(join(top, 'sub/.git'));
    stops(run(PAIR_FILE, top));
    // (a) the embedded .git folder lost its HEAD.
    const saku = withSub({ path: 'private', name: 'plugins', embedded: true });
    unlinkSync(join(saku, 'private/.git/HEAD'));
    stops(run(PAIR_DIR, saku, { sub: 'private', name: 'plugins' }));
  });

  it('the wrong form for the layout stops', () => {
    const saku = withSub({ path: 'private', name: 'plugins', embedded: true });
    stops(run(PAIR_FILE, saku, { sub: 'private', name: 'plugins' }));
    const tora = withSub({ path: 'collectors', name: 'ops' });
    stops(run(PAIR_DIR, tora, { sub: 'collectors', name: 'ops' }));
    // No wrong name can be given any more: git-guard takes it from the parent's committed .gitmodules.
    passes(run(PAIR_FILE, tora, { sub: 'collectors' }), join(tora, 'collectors'), tora);
  });

  it('(b) a top .git with no HEAD and a bare repo planted beside it (its hooks would run)', () => {
    const a = repo(fresh());
    protect(join(a, '.git'));
    for (const p of ['HEAD', 'objects', 'refs', 'config']) cpSync(join(a, '.git', p), join(a, p), { recursive: true });
    unlinkSync(join(a, '.git/HEAD'));
    stops(run(ONE, a));
    // With bare repos refused unless named, git stops before any guard test passes.
    const explicit = { GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'safe.bareRepository', GIT_CONFIG_VALUE_0: 'explicit' };
    stops(run(ONE, a, { extra: explicit }));
  });

  it('(c) a submodule whose .git file names another folder', () => {
    const top = withSub();
    writeFileSync(join(top, 'sub/.git'), `gitdir: ${bare()}\n`);
    stops(run(PAIR_FILE, top));
  });

  it('(d) a commondir pointing at another repo: top, submodule or parent', () => {
    const a = repo(fresh());
    writeFileSync(join(a, '.git/commondir'), `${bare()}\n`);
    stops(run(ONE, a));
    const top = withSub();
    writeFileSync(join(top, '.git/modules/sub/commondir'), `${bare()}\n`);
    stops(run(PAIR_FILE, top));
    const saku = withSub({ path: 'private', name: 'plugins', embedded: true });
    writeFileSync(join(saku, 'private/.git/commondir'), `${bare()}\n`);
    stops(run(PAIR_DIR, saku, { sub: 'private', name: 'plugins' }));
    // The parent's planted commondir stops the submodule's push too (git-guard reads the parent's
    // committed .gitmodules through it), and the parent's own guard stops its push.
    const parent = withSub();
    writeFileSync(join(parent, '.git/commondir'), `${bare()}\n`);
    stops(run(PAIR_FILE, parent));
  });
});
