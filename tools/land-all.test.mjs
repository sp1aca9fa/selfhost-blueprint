// Tests of tools/land-all.sh (I36): the real script, copied into throwaway git repos, run the way
// the owner runs it (executed directly, from another directory).
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';

const SCRIPT = join(import.meta.dirname, 'land-all.sh');

let dir; // everything of one test lives here
let repo; // the stand-in for the blueprint's main checkout
let env;

beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'land-all-')));
  env = {
    PATH: process.env.PATH,
    HOME: dir,
    TMPDIR: dir,
    LC_ALL: 'C',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_AUTHOR_NAME: 'Test',
    GIT_AUTHOR_EMAIL: 'test@example.invalid',
    GIT_COMMITTER_NAME: 'Test',
    GIT_COMMITTER_EMAIL: 'test@example.invalid',
  };
  repo = makeRepo(join(dir, 'blueprint'));
});

afterEach(() => rmSync(dir, { recursive: true, force: true }));

function git(cwd, ...args) {
  const r = spawnSync('git', args, { cwd, env, encoding: 'utf8' });
  assert.equal(r.status, 0, `git ${args.join(' ')}: ${r.stderr}`);
  return r.stdout.trim();
}

function commitFile(cwd, file, text, message = `edit ${file}`) {
  mkdirSync(dirname(join(cwd, file)), { recursive: true });
  writeFileSync(join(cwd, file), text);
  git(cwd, 'add', file);
  git(cwd, 'commit', '-q', '-m', message);
  return git(cwd, 'rev-parse', 'HEAD');
}

/** A repo on main with the script at <scriptDir>/land-all.sh, committed, and private/ ignored. */
function makeRepo(top, scriptDir = 'tools') {
  mkdirSync(join(top, scriptDir), { recursive: true });
  git(top, 'init', '-q', '-b', 'main');
  copyFileSync(SCRIPT, join(top, scriptDir, 'land-all.sh'));
  chmodSync(join(top, scriptDir, 'land-all.sh'), 0o755);
  writeFileSync(join(top, '.gitignore'), '/private/\n');
  writeFileSync(join(top, 'shared.txt'), 'base\n');
  git(top, 'add', '.');
  git(top, 'commit', '-q', '-m', 'init');
  mkdirSync(join(top, 'private'));
  return top;
}

/** Branch `name` from `from` with one commit writing `file`; main stays checked out. Its tip. */
function branch(name, file = `${name.replaceAll('/', '-')}.txt`, text = `${name}\n`, from = 'main') {
  git(repo, 'checkout', '-q', '-b', name, from);
  const tip = commitFile(repo, file, text, `${name}: ${file}`);
  git(repo, 'checkout', '-q', 'main');
  return tip;
}

const queuePath = () => join(repo, 'private', 'land-queue.txt');
const queue = (text) => writeFileSync(queuePath(), text);
const head = () => git(repo, 'rev-parse', 'HEAD');
const inMain = (sha) =>
  spawnSync('git', ['merge-base', '--is-ancestor', sha, 'HEAD'], { cwd: repo, env }).status === 0;

function run(args = [], { script = join(repo, 'tools', 'land-all.sh'), extraEnv = {} } = {}) {
  const r = spawnSync(script, args, { cwd: dir, env: { ...env, ...extraEnv }, encoding: 'utf8' });
  return { status: r.status, out: r.stdout, err: r.stderr };
}

/** Everything a run could change: refs, HEAD, the index file, tracked and untracked files, the queue. */
function state(top = repo) {
  const q = join(top, 'private', 'land-queue.txt');
  return {
    index: readFileSync(join(top, '.git', 'index')).toString('base64'),
    head: readFileSync(join(top, '.git', 'HEAD'), 'utf8'),
    refs: git(top, 'for-each-ref', '--format=%(refname) %(objectname)'),
    status: git(top, '--no-optional-locks', 'status', '--porcelain=v1', '--untracked-files=all', '--ignored'),
    mergeHead: existsSync(join(top, '.git', 'MERGE_HEAD')),
    queue: existsSync(q) ? readFileSync(q, 'utf8') : null,
  };
}

function expectRefused(r, reason) {
  assert.equal(r.status, 2, `exit ${r.status}\n${r.out}${r.err}`);
  assert.equal(r.out, '');
  assert.match(r.err, /^land-all: refused: /);
  assert.match(r.err, reason);
}

describe('refusals: nothing changes', () => {
  beforeEach(() => {
    branch('wt/ready');
    queue('wt/ready\n');
  });

  it('a linked worktree', () => {
    git(repo, 'worktree', 'add', '-q', join(dir, 'linked'), '-b', 'wt/side');
    const before = state();
    expectRefused(run([], { script: join(dir, 'linked', 'tools', 'land-all.sh') }), /linked worktree/);
    assert.deepEqual(state(), before);
  });

  it('a copy of the script outside any checkout', () => {
    mkdirSync(join(dir, 'loose', 'tools'), { recursive: true });
    copyFileSync(SCRIPT, join(dir, 'loose', 'tools', 'land-all.sh'));
    chmodSync(join(dir, 'loose', 'tools', 'land-all.sh'), 0o755);
    expectRefused(run([], { script: join(dir, 'loose', 'tools', 'land-all.sh') }), /not a directory/);
  });

  it('a .git folder below the checkout top (git finds the checkout above)', () => {
    mkdirSync(join(repo, 'sub', 'tools'), { recursive: true });
    copyFileSync(SCRIPT, join(repo, 'sub', 'tools', 'land-all.sh'));
    chmodSync(join(repo, 'sub', 'tools', 'land-all.sh'), 0o755);
    git(repo, 'add', 'sub');
    git(repo, 'commit', '-q', '-m', 'a second copy');
    mkdirSync(join(repo, 'sub', '.git'));
    const before = state();
    expectRefused(run([], { script: join(repo, 'sub', 'tools', 'land-all.sh') }), /not the top of its checkout/);
    assert.deepEqual(state(), before);
  });

  it('core.worktree pointing elsewhere', () => {
    mkdirSync(join(dir, 'elsewhere'));
    git(repo, 'config', 'core.worktree', join(dir, 'elsewhere'));
    const before = readFileSync(join(repo, '.git', 'index'));
    expectRefused(run(), /not the top of its checkout/);
    assert.deepEqual(readFileSync(join(repo, '.git', 'index')), before);
    assert.equal(inMain(git(repo, 'rev-parse', 'wt/ready')), false);
  });

  for (const [what, text] of [
    ['another directory', '../other/.git\n'],
    ['empty', ''],
    ['a dot and more', './x\n'],
  ]) {
    it(`.git/commondir: ${what}`, () => {
      writeFileSync(join(repo, '.git', 'commondir'), text);
      const before = readFileSync(join(repo, '.git', 'index'));
      expectRefused(run(), /\.git\/commondir exists and is not exactly "\."/);
      assert.deepEqual(readFileSync(join(repo, '.git', 'index')), before);
    });
  }

  it('.git/commondir as a directory', () => {
    mkdirSync(join(repo, '.git', 'commondir'));
    expectRefused(run(), /commondir/);
  });

  it('a branch other than main', () => {
    git(repo, 'checkout', '-q', '-b', 'wt/elsewhere');
    const before = state();
    expectRefused(run(), /not on branch main/);
    assert.deepEqual(state(), before);
  });

  it('a detached HEAD', () => {
    git(repo, 'checkout', '-q', '--detach', 'main');
    const before = state();
    expectRefused(run(), /not on branch main/);
    assert.deepEqual(state(), before);
  });

  it('an unstaged change to a tracked file', () => {
    writeFileSync(join(repo, 'shared.txt'), 'edited\n');
    const before = state();
    expectRefused(run(), /changes to tracked files/);
    assert.deepEqual(state(), before);
  });

  it('a staged change', () => {
    writeFileSync(join(repo, 'new.txt'), 'x\n');
    git(repo, 'add', 'new.txt');
    const before = state();
    expectRefused(run(), /changes to tracked files/);
    assert.deepEqual(state(), before);
  });

  it('a merge in progress', () => {
    writeFileSync(join(repo, '.git', 'MERGE_HEAD'), `${git(repo, 'rev-parse', 'wt/ready')}\n`);
    const before = state();
    expectRefused(run(), /in progress \(\.git\/MERGE_HEAD\)/);
    assert.deepEqual(state(), before);
  });

  it('no queue file', () => {
    rmSync(queuePath());
    const before = state();
    expectRefused(run(), /no readable queue file .*private\/land-queue\.txt/);
    assert.deepEqual(state(), before);
  });

  for (const [what, line] of [
    ['a space', 'wt/ready extra'],
    ['a semicolon', 'wt/ready;touch pwned'],
    ['a command substitution', '$(touch pwned)'],
    ['a trailing comment', 'wt/ready # reviewed'],
    ['a leading space', ' wt/ready'],
    ['a trailing space', 'wt/ready '],
    ['a tab', 'wt/ready\tx'],
    ['a carriage return', 'wt/ready\r'],
    ['capitals', 'wt/Ready'],
    ['main itself', 'main'],
    ['another prefix', 'feature/ready'],
    ['a nested name', 'wt/ready/x'],
    ['an agent branch with a non-hex id', 'worktree-agent-xyz'],
    ['a full ref', 'refs/heads/wt/ready'],
  ]) {
    it(`a queue line with ${what}, even after a good line`, () => {
      branch('wt/first');
      queue(`wt/first\n${line}\n`);
      const before = state();
      expectRefused(run(), /private\/land-queue\.txt line 2 is not one branch name/);
      assert.deepEqual(state(), before);
      assert.equal(existsSync(join(dir, 'pwned')) || existsSync(join(repo, 'pwned')), false);
    });
  }

  it('a queued name that is not a local branch', () => {
    queue('wt/ready\nwt/missing\n');
    const before = state();
    expectRefused(run(), /line 2: no local branch wt\/missing/);
    assert.deepEqual(state(), before);
  });

  it('a queued name that exists only as a remote branch', () => {
    git(repo, 'update-ref', 'refs/remotes/origin/wt/remote-only', git(repo, 'rev-parse', 'wt/ready'));
    queue('wt/remote-only\n');
    const before = state();
    expectRefused(run(), /no local branch wt\/remote-only/);
    assert.deepEqual(state(), before);
  });

  it('a queued name twice', () => {
    branch('wt/other');
    queue('wt/ready\nwt/other\nwt/ready\n');
    const before = state();
    expectRefused(run(), /line 3 repeats wt\/ready/);
    assert.deepEqual(state(), before);
  });

  it('an unknown argument', () => {
    const before = state();
    const r = run(['--force']);
    assert.equal(r.status, 2);
    assert.match(r.err, /^usage: tools\/land-all\.sh \[--dry-run\]/);
    assert.deepEqual(state(), before);
  });
});

describe('a real run', () => {
  it('merges in queue order, names each tip, and leaves the queue as it was', () => {
    const b = branch('wt/b');
    const a = branch('wt/a');
    const agent = branch('worktree-agent-0123abcd');
    commitFile(repo, 'main-moved.txt', 'x\n'); // so each one is a real merge, not a fast-forward
    queue('wt/b\nworktree-agent-0123abcd\nwt/a\n');
    const r = run();
    assert.equal(r.status, 0, r.err);
    assert.equal(r.err, '');
    assert.equal(
      r.out,
      `merged ${b.slice(0, 7)} wt/b\nmerged ${agent.slice(0, 7)} worktree-agent-0123abcd\nmerged ${a.slice(0, 7)} wt/a\n` +
        `land-all: 3 merged, main at ${head().slice(0, 7)}; push as usual\n`,
    );
    assert.equal(
      git(repo, 'log', '--first-parent', '--format=%s', '-3'),
      "Merge branch 'wt/a'\nMerge branch 'worktree-agent-0123abcd'\nMerge branch 'wt/b'",
    );
    assert.equal(git(repo, 'rev-parse', 'HEAD^2'), a);
    assert.equal(git(repo, 'rev-parse', 'HEAD~2^2'), b);
    assert.equal(readFileSync(queuePath(), 'utf8'), 'wt/b\nworktree-agent-0123abcd\nwt/a\n');
    assert.equal(git(repo, 'symbolic-ref', 'HEAD'), 'refs/heads/main');
    assert.equal(git(repo, 'status', '--porcelain', '--untracked-files=no'), '');
  });

  it('stops at a conflict: aborts it, main stays at the last good merge, nothing after it is tried', () => {
    const one = branch('wt/one');
    branch('wt/clash', 'shared.txt', 'theirs\n');
    const three = branch('wt/three');
    commitFile(repo, 'shared.txt', 'ours\n');
    queue('wt/one\nwt/clash\nwt/three\n');
    const r = run();
    assert.equal(r.status, 1);
    assert.equal(
      r.out,
      `merged ${one.slice(0, 7)} wt/one\nnot tried wt/three\nland-all: conflict at wt/clash: stopped, nothing after it merged\n`,
    );
    assert.match(r.err, /git: CONFLICT \(content\): Merge conflict in shared\.txt/);
    assert.equal(git(repo, 'log', '-1', '--format=%s'), "Merge branch 'wt/one'");
    assert.equal(git(repo, 'rev-parse', 'HEAD^2'), one);
    assert.equal(inMain(three), false);
    assert.equal(existsSync(join(repo, '.git', 'MERGE_HEAD')), false);
    assert.equal(git(repo, 'status', '--porcelain', '--untracked-files=no'), '');
    assert.equal(readFileSync(join(repo, 'shared.txt'), 'utf8'), 'ours\n');
  });

  it('a conflict on the first branch leaves main where it was', () => {
    branch('wt/clash', 'shared.txt', 'theirs\n');
    branch('wt/next');
    const start = commitFile(repo, 'shared.txt', 'ours\n');
    queue('wt/clash\nwt/next\n');
    const r = run();
    assert.equal(r.status, 1);
    assert.equal(r.out, 'not tried wt/next\nland-all: conflict at wt/clash: stopped, nothing after it merged\n');
    assert.equal(head(), start);
    assert.equal(git(repo, 'status', '--porcelain', '--untracked-files=no'), '');
  });

  it('stops on a merge git refuses (an untracked file in the way), not calling it a conflict', () => {
    const start = head();
    branch('wt/adds-x', 'x.txt', 'from the branch\n');
    branch('wt/later');
    writeFileSync(join(repo, 'x.txt'), 'untracked, mine\n');
    queue('wt/adds-x\nwt/later\n');
    const r = run();
    assert.equal(r.status, 1);
    assert.equal(
      r.out,
      "not tried wt/later\nland-all: merge of wt/adds-x failed (not a conflict; git's lines above): stopped, nothing after it merged\n",
    );
    assert.match(r.err, /git: .*untracked working tree files would be overwritten/);
    assert.equal(head(), start);
    assert.equal(readFileSync(join(repo, 'x.txt'), 'utf8'), 'untracked, mine\n');
  });

  it('skips a branch main already has', () => {
    const old = branch('wt/old');
    git(repo, 'merge', '-q', '--no-edit', 'wt/old');
    const fresh = branch('wt/new');
    queue('wt/old\nwt/new\n');
    const r = run();
    assert.equal(r.status, 0, r.err);
    assert.equal(
      r.out,
      `already in main wt/old\nmerged ${fresh.slice(0, 7)} wt/new\nland-all: 1 merged, main at ${head().slice(0, 7)}; push as usual\n`,
    );
    assert.ok(inMain(old));
    assert.ok(inMain(fresh));
  });

  it('a branch already brought in by an earlier queued one is skipped', () => {
    const base = branch('wt/base');
    const top = branch('wt/top', 'top.txt', 'top\n', 'wt/base');
    queue('wt/top\nwt/base\n');
    const r = run();
    assert.equal(r.status, 0, r.err);
    assert.match(r.out, new RegExp(`^merged ${top.slice(0, 7)} wt/top\nalready in main wt/base\nland-all: 1 merged`));
    assert.ok(inMain(base));
  });

  it('everything already in main: nothing changes', () => {
    branch('wt/old');
    git(repo, 'merge', '-q', '--no-edit', 'wt/old');
    queue('wt/old\n');
    const before = state();
    const r = run();
    assert.equal(r.status, 0, r.err);
    assert.equal(r.out, `already in main wt/old\nland-all: 0 merged, main at ${head().slice(0, 7)}; push as usual\n`);
    assert.deepEqual(state(), before);
  });

  it('a fast-forward counts as merged', () => {
    const tip = branch('wt/ahead');
    queue('wt/ahead\n');
    const r = run();
    assert.equal(r.status, 0, r.err);
    assert.equal(head(), tip);
    assert.equal(r.out, `merged ${tip.slice(0, 7)} wt/ahead\nland-all: 1 merged, main at ${tip.slice(0, 7)}; push as usual\n`);
  });

  it('skips comments and blank lines and reads a last line without a newline', () => {
    commitFile(repo, 'main-moved.txt', 'x\n');
    const a = branch('wt/a');
    const b = branch('wt/b');
    queue('# landing order\n\n   \n  # indented comment\nwt/a\n#wt/b is not this line\nwt/b');
    const r = run();
    assert.equal(r.status, 0, r.err);
    assert.match(r.out, new RegExp(`^merged ${a.slice(0, 7)} wt/a\nmerged ${b.slice(0, 7)} wt/b\nland-all: 2 merged`));
  });

  it('a queue of comments only lands nothing', () => {
    queue('# nothing waits\n\n');
    const before = state();
    const r = run();
    assert.equal(r.status, 0);
    assert.equal(r.out, 'land-all: the queue is empty: nothing to land\n');
    assert.deepEqual(state(), before);
  });

  it('merges the branch, never a tag or remote branch of the same name', () => {
    const tip = branch('wt/a');
    const decoy = branch('wt/decoy', 'decoy.txt', 'decoy\n');
    commitFile(repo, 'main-moved.txt', 'x\n');
    git(repo, 'tag', 'wt/a', decoy);
    git(repo, 'update-ref', 'refs/remotes/wt/a', decoy);
    queue('wt/a\n');
    const r = run();
    assert.equal(r.status, 0, r.err);
    assert.ok(inMain(tip));
    assert.equal(inMain(decoy), false);
    assert.equal(git(repo, 'log', '-1', '--format=%s'), "Merge branch 'wt/a'");
  });

  it('runs git from the fixed PATH, not from the caller PATH', () => {
    const fake = join(dir, 'fake-bin');
    mkdirSync(fake);
    for (const name of ['git', 'bash', 'cat', 'dirname', 'mktemp', 'sed']) {
      writeFileSync(join(fake, name), `#!/bin/sh\ntouch "${join(dir, 'fake-ran')}"\nexit 1\n`);
      chmodSync(join(fake, name), 0o755);
    }
    commitFile(repo, 'main-moved.txt', 'x\n');
    const tip = branch('wt/a');
    queue('wt/a\n');
    const r = run([], { extraEnv: { PATH: `${fake}:${process.env.PATH}` } });
    assert.equal(r.status, 0, r.err);
    assert.ok(inMain(tip));
    assert.equal(existsSync(join(dir, 'fake-ran')), false);
  });

  it('ignores GIT_DIR and GIT_WORK_TREE pointing at another repo', () => {
    const other = makeRepo(join(dir, 'other'));
    const otherBefore = state(other);
    commitFile(repo, 'main-moved.txt', 'x\n');
    const tip = branch('wt/a');
    queue('wt/a\n');
    const r = run([], { extraEnv: { GIT_DIR: join(other, '.git'), GIT_WORK_TREE: other } });
    assert.equal(r.status, 0, r.err);
    assert.ok(inMain(tip));
    assert.deepEqual(state(other), otherBefore);
  });

  it('untracked files do not block a run', () => {
    writeFileSync(join(repo, 'stand-in.txt'), '');
    mkdirSync(join(repo, '.claude'));
    writeFileSync(join(repo, '.claude', 'settings.json'), '{}\n');
    const tip = branch('wt/a');
    queue('wt/a\n');
    const r = run();
    assert.equal(r.status, 0, r.err);
    assert.ok(inMain(tip));
  });

  it('.git/commondir holding exactly "." is accepted', () => {
    writeFileSync(join(repo, '.git', 'commondir'), '.\n');
    const tip = branch('wt/a');
    queue('wt/a\n');
    const r = run();
    assert.equal(r.status, 0, r.err);
    assert.ok(inMain(tip));
  });
});

describe('a dry run', () => {
  it('prints what it would merge and changes nothing', () => {
    branch('wt/old');
    git(repo, 'merge', '-q', '--no-edit', 'wt/old');
    const a = branch('wt/a');
    git(repo, 'checkout', '-q', '-b', 'wt/two', 'main');
    commitFile(repo, 'two-1.txt', '1\n');
    const two = commitFile(repo, 'two-2.txt', '2\n');
    git(repo, 'checkout', '-q', 'main');
    queue('wt/a\nwt/old\nwt/two\n');
    const before = state();
    const r = run(['--dry-run']);
    assert.equal(r.status, 0, r.err);
    assert.equal(r.err, '');
    assert.equal(
      r.out,
      `would merge ${a.slice(0, 7)} wt/a (1 commit not in main)\nalready in main wt/old\n` +
        `would merge ${two.slice(0, 7)} wt/two (2 commits not in main)\nland-all: dry run: 2 would merge, nothing changed\n`,
    );
    assert.deepEqual(state(), before);
  });

  it('refuses what a real run refuses', () => {
    branch('wt/a');
    queue('wt/a;x\n');
    expectRefused(run(['--dry-run']), /line 1 is not one branch name/);
    writeFileSync(join(repo, 'shared.txt'), 'edited\n');
    queue('wt/a\n');
    expectRefused(run(['--dry-run']), /changes to tracked files/);
  });

  it('does not predict a conflict: the real run finds it', () => {
    branch('wt/clash', 'shared.txt', 'theirs\n');
    commitFile(repo, 'shared.txt', 'ours\n');
    queue('wt/clash\n');
    assert.match(run(['--dry-run']).out, /^would merge \w{7} wt\/clash/);
    assert.match(run().out, /land-all: conflict at wt\/clash/);
  });
});
