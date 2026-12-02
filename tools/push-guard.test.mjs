// Tests for the push guards in claude/commands/wrap.md step 6 (W69): both forms are read from the
// doc itself, their trailing `git push` becomes `echo PUSH`, and each runs with sh in throwaway repos
// under $TMPDIR. A guard must pass a plain repo, a nested repo with its own .git and a depth-1
// submodule, and stop wherever git would use another repo's folder: a broken nested .git (git walks
// up), a broken top .git with a bare repo planted beside it, a submodule .git file naming another
// folder, and a commondir pointing elsewhere. Git reads no user or system config, and never looks
// above the scratch folder.
//   node --test tools/push-guard.test.mjs

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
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

// The two documented forms: one code span each, ending in a plain `git push`.
const span = (start) => {
  const found = [...DOC.matchAll(/`([^`\n]+)`/g)].map((m) => m[1]).filter((s) => s.startsWith(start));
  assert.equal(found.length, 1, `wrap.md has one guard starting ${start}`);
  assert.match(found[0], / && git push$/);
  return found[0].replace(/git push$/, 'echo PUSH');
};
const TOP = span('cd <repo> &&');
const SUB = span('cd <repo>/<sub> &&');

// Runs a guard from the scratch folder (the owner's shell may be anywhere): true when it reached the push.
const guard = (form, repo, sub = 'sub', extra = {}) => {
  const cmd = form.replaceAll('<repo>', `'${repo}'`).replaceAll('<sub>', sub);
  const r = spawnSync('sh', ['-c', cmd], { cwd: scratch, encoding: 'utf8', env: { ...env, ...extra } });
  if (r.stdout === 'PUSH\n') return true;
  assert.equal(r.stdout, '', `${cmd}: ${r.stdout}${r.stderr}`);
  assert.notEqual(r.status, 0);
  return false;
};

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
// A parent repo with a depth-1 submodule `sub`, each git folder holding a protected commondir.
const withSub = () => {
  const src = repo(fresh());
  const top = repo(fresh());
  git(top, 'submodule', 'add', '-q', src, 'sub');
  git(top, 'commit', '-qm', 'sub');
  protect(join(top, '.git'));
  protect(join(top, '.git/modules/sub'));
  return top;
};

describe('push guard passes', () => {
  it('a plain repo, with or without a protected commondir', () => {
    const a = repo(fresh());
    assert.equal(guard(TOP, a), true);
    protect(join(a, '.git'));
    assert.equal(guard(TOP, a), true);
  });

  it('a nested repo with its own .git, and the repo around it', () => {
    const outer = repo(fresh());
    const inner = join(outer, 'private');
    mkdirSync(inner);
    repo(inner);
    assert.equal(guard(TOP, inner), true);
    assert.equal(guard(TOP, outer), true);
  });

  it('a depth-1 submodule, and its parent', () => {
    const top = withSub();
    assert.equal(guard(SUB, top), true);
    assert.equal(guard(TOP, top), true);
  });
});

describe('push guard stops', () => {
  it('(a) a nested repo whose .git lost its HEAD: git walks up to the repo around it', () => {
    const outer = repo(fresh());
    const inner = join(outer, 'private');
    mkdirSync(inner);
    repo(inner);
    unlinkSync(join(inner, '.git/HEAD'));
    assert.equal(guard(TOP, inner), false);
  });

  it('(a) a submodule whose .git file is gone: git walks up to the parent', () => {
    const top = withSub();
    unlinkSync(join(top, 'sub/.git'));
    assert.equal(guard(SUB, top), false);
  });

  it('(b) a top .git with no HEAD and a bare repo planted beside it (its hooks would run)', () => {
    const a = repo(fresh());
    protect(join(a, '.git'));
    for (const p of ['HEAD', 'objects', 'refs', 'config']) cpSync(join(a, '.git', p), join(a, p), { recursive: true });
    unlinkSync(join(a, '.git/HEAD'));
    assert.equal(guard(TOP, a), false);
    // With bare repos refused unless named, git stops before any guard test passes.
    const explicit = { GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'safe.bareRepository', GIT_CONFIG_VALUE_0: 'explicit' };
    assert.equal(guard(TOP, a, 'sub', explicit), false);
  });

  it('(c) a submodule whose .git file names another folder', () => {
    const top = withSub();
    writeFileSync(join(top, 'sub/.git'), `gitdir: ${bare()}\n`);
    assert.equal(guard(SUB, top), false);
  });

  it('(d) a commondir pointing at another repo, top or submodule', () => {
    const a = repo(fresh());
    writeFileSync(join(a, '.git/commondir'), `${bare()}\n`);
    assert.equal(guard(TOP, a), false);
    const top = withSub();
    writeFileSync(join(top, '.git/modules/sub/commondir'), `${bare()}\n`);
    assert.equal(guard(SUB, top), false);
    writeFileSync(join(top, '.git/commondir'), `${bare()}\n`);
    assert.equal(guard(TOP, top), false);
  });
});
