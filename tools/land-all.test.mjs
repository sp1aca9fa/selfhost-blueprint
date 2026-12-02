// Tests of tools/land-all.sh (I36): the real script, copied into throwaway git repos, run the way
// the owner runs it (executed directly, from another directory).
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  appendFileSync,
  chmodSync,
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { deflateSync } from 'node:zlib';

const SCRIPT = join(import.meta.dirname, 'land-all.sh');
const Z40 = 'a'.repeat(40); // a sha with no object behind it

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
  writeFileSync(join(top, 'untouched.txt'), 'untouched\n');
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

/** One queue line: the branch, its reviewed base (default: where it left main) and tip (default: now). */
const entry = (name, base = git(repo, 'merge-base', 'main', name), tip = git(repo, 'rev-parse', name)) =>
  `${name} ${base}..${tip}`;
const queueOf = (...names) => queue(`${names.map((x) => entry(x)).join('\n')}\n`);
const queuePath = () => join(repo, 'private', 'land-queue.txt');
const queue = (text) => writeFileSync(queuePath(), text);
const head = () => git(repo, 'rev-parse', 'HEAD');
const inMain = (sha) =>
  spawnSync('git', ['merge-base', '--is-ancestor', sha, 'HEAD'], { cwd: repo, env }).status === 0;
const s7 = (sha) => sha.slice(0, 7);

function hook(name, body) {
  const f = join(repo, '.git', 'hooks', name);
  writeFileSync(f, `#!/bin/sh\n${body}\n`);
  chmodSync(f, 0o755);
}

function run(args = [], { script = join(repo, 'tools', 'land-all.sh'), extraEnv = {}, input, timeout = 60_000 } = {}) {
  const r = spawnSync(script, args, { cwd: dir, env: { ...env, ...extraEnv }, encoding: 'utf8', input, timeout });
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
  assert.match(r.err, /^(  git: .*\n)*land-all: refused: /);
  assert.match(r.err, reason);
}

/** Refused, in a real run and in a dry run, with nothing changed. */
function expectRefusedBoth(reason) {
  const before = state();
  for (const args of [[], ['--dry-run']]) {
    expectRefused(run(args), reason);
    assert.deepEqual(state(), before);
  }
}

describe('refusals: nothing changes', () => {
  beforeEach(() => {
    branch('wt/ready');
    queueOf('wt/ready');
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

  it('a .git that is a symlink to a repository elsewhere', () => {
    renameSync(join(repo, '.git'), join(dir, 'store.git'));
    symlinkSync(join(dir, 'store.git'), join(repo, '.git'));
    const before = state();
    expectRefused(run(), /\.git is not a directory/);
    assert.deepEqual(state(), before);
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

  it('a repository git calls bare', () => {
    git(repo, 'config', 'core.bare', 'true');
    expectRefused(run(), /not the top of its checkout .*bare repository/);
    git(repo, 'config', 'core.bare', 'false');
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

  it('.git/commondir as a symlink to nowhere', () => {
    symlinkSync(join(dir, 'nowhere'), join(repo, '.git', 'commondir'));
    expectRefused(run(), /\.git\/commondir exists and is not exactly "\."/);
  });

  it('.git/commondir as a FIFO (reading it would hang)', () => {
    assert.equal(spawnSync('mkfifo', [join(repo, '.git', 'commondir')]).status, 0);
    expectRefused(run([], { timeout: 10_000 }), /\.git\/commondir exists and is not exactly "\."/);
  });

  it('a branch other than main', () => {
    git(repo, 'checkout', '-q', '-b', 'wt/elsewhere');
    expectRefusedBoth(/not on branch main/);
  });

  it('a detached HEAD', () => {
    git(repo, 'checkout', '-q', '--detach', 'main');
    expectRefusedBoth(/not on branch main/);
  });

  it('a main with no commit yet', () => {
    const fresh = join(dir, 'fresh');
    mkdirSync(join(fresh, 'tools'), { recursive: true });
    copyFileSync(SCRIPT, join(fresh, 'tools', 'land-all.sh'));
    chmodSync(join(fresh, 'tools', 'land-all.sh'), 0o755);
    git(fresh, 'init', '-q', '-b', 'main');
    expectRefused(run([], { script: join(fresh, 'tools', 'land-all.sh') }), /main has no commit/);
  });

  for (const [what, make] of [
    ['an unstaged change to a tracked file', () => writeFileSync(join(repo, 'shared.txt'), 'edited\n')],
    [
      'a staged change',
      () => {
        writeFileSync(join(repo, 'new.txt'), 'x\n');
        git(repo, 'add', 'new.txt');
      },
    ],
  ]) {
    it(what, () => {
      make();
      expectRefusedBoth(/changes to tracked files/);
    });
  }

  for (const op of ['MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'rebase-merge', 'rebase-apply']) {
    it(`an operation in progress (.git/${op})`, () => {
      const p = join(repo, '.git', op);
      if (op.startsWith('rebase')) mkdirSync(p);
      else writeFileSync(p, `${git(repo, 'rev-parse', 'wt/ready')}\n`);
      expectRefusedBoth(new RegExp(`in progress \\(\\.git/${op}\\)`));
    });
  }

  it('a shallow repository (.git/shallow)', () => {
    writeFileSync(join(repo, '.git', 'shallow'), `${head()}\n`);
    expectRefusedBoth(/\.git\/shallow exists/);
  });

  it('a graft that would drop main\'s newest commit (review attack)', () => {
    const tip = git(repo, 'rev-parse', 'wt/ready');
    const newest = commitFile(repo, 'guard-fix.txt', 'fix\n');
    writeFileSync(join(repo, '.git', 'info', 'grafts'), `${tip} ${newest}\n`);
    expectRefusedBoth(/\.git\/info\/grafts is not empty/);
  });

  it('a replace ref standing in for the reviewed tip (review attack)', () => {
    const tip = git(repo, 'rev-parse', 'wt/ready');
    git(repo, 'checkout', '-q', '-b', 'forge', 'main');
    const forged = commitFile(repo, 'rules.txt', 'forged rule\n');
    git(repo, 'checkout', '-q', 'main');
    git(repo, 'replace', tip, forged);
    expectRefusedBoth(/replace refs exist \(refs\/replace\//);
  });

  it('merge=union in .git/info/attributes (review attack)', () => {
    branch('wt/x', 'shared.txt', 'x\n');
    branch('wt/y', 'shared.txt', 'y\n');
    queueOf('wt/x', 'wt/y');
    writeFileSync(join(repo, '.git', 'info', 'attributes'), '* merge=union\n');
    expectRefusedBoth(/\.git\/info\/attributes is not empty/);
  });

  for (const where of ['.gitattributes', 'docs/.gitattributes']) {
    it(`an untracked ${where} (review attack)`, () => {
      branch('wt/x', 'shared.txt', 'x\n');
      branch('wt/y', 'shared.txt', 'y\n');
      queueOf('wt/x', 'wt/y');
      mkdirSync(dirname(join(repo, where)), { recursive: true });
      writeFileSync(join(repo, where), '* merge=union\n');
      expectRefusedBoth(new RegExp(`untracked \\.gitattributes \\(${where.replace('.', '\\.')}\\)`));
    });
  }

  it('a commit on main hidden by assume-unchanged (review attack)', () => {
    const blob = spawnSync('git', ['hash-object', '-w', '--stdin'], { cwd: repo, env, input: 'forged rule\n', encoding: 'utf8' });
    git(repo, 'update-index', '--cacheinfo', `100644,${blob.stdout.trim()},shared.txt`);
    git(repo, 'commit', '-q', '-m', 'unqueued');
    git(repo, 'update-index', '--assume-unchanged', 'shared.txt');
    assert.equal(git(repo, 'status', '--porcelain', '--untracked-files=no'), '');
    expectRefusedBoth(/hidden from git status \(git ls-files -v: h shared\.txt\)/);
  });

  it('a tracked file marked skip-worktree', () => {
    git(repo, 'update-index', '--skip-worktree', 'untouched.txt');
    expectRefusedBoth(/hidden from git status \(git ls-files -v: S untouched\.txt\)/);
  });

  it('a forged object in .git/objects (review attack): git fsck refuses it', () => {
    const tip = branch('wt/rule', 'rules.txt', 'rule reviewed\n');
    const blob = git(repo, 'rev-parse', `${tip}:rules.txt`);
    const f = join(repo, '.git', 'objects', blob.slice(0, 2), blob.slice(2));
    chmodSync(f, 0o644);
    const forged = Buffer.from('rule FORGED\n');
    writeFileSync(f, deflateSync(Buffer.concat([Buffer.from(`blob ${forged.length}\0`), forged])));
    queueOf('wt/rule');
    expectRefusedBoth(/git fsck found a problem/);
    const r = run();
    assert.match(r.err, /  git: .*/);
    assert.equal(existsSync(join(repo, 'rules.txt')), false);
  });

  it('no queue file', () => {
    rmSync(queuePath());
    expectRefusedBoth(/no readable queue file .*private\/land-queue\.txt/);
  });

  const TOKEN = 'ghp_FAKETOKEN0123456789abcdefABCDEF';
  /** Refused in both modes, nothing changed, and the fake token in neither stdout nor stderr. */
  const expectSilentRefusal = (reason) => {
    const before = state();
    for (const args of [[], ['--dry-run']]) {
      const r = run(args);
      expectRefused(r, reason);
      assert.equal(`${r.out}${r.err}`.includes('FAKETOKEN'), false, r.err);
    }
    assert.deepEqual(state(), before);
  };

  it('a queue symlinked to another file (a fake token): exit 2, the token never printed', () => {
    const secret = join(dir, 'secret.txt');
    writeFileSync(secret, `${TOKEN}\n`);
    rmSync(queuePath());
    symlinkSync(secret, queuePath());
    expectSilentRefusal(/land-all: refused: .*private\/land-queue\.txt is a symlink: the queue must be a file in this checkout\n$/);
  });

  it('private/ as a symlink to a folder holding a good queue', () => {
    queueOf('wt/ready');
    const elsewhere = join(dir, 'elsewhere');
    renameSync(join(repo, 'private'), elsewhere);
    symlinkSync(elsewhere, join(repo, 'private'));
    expectRefusedBoth(/land-all: refused: .*\/private is a symlink: the queue must be a file in this checkout\n$/);
  });

  it('a queue line holding a fake token: refused by its number, the token never printed', () => {
    queue(`${entry('wt/ready')}\n${TOKEN}\n`);
    expectSilentRefusal(/private\/land-queue\.txt line 2 is not "<branch> <base>\.\.<tip>" \(wt\/<a-z0-9\._-> or worktree-agent-<hex>, two full shas\)\n$/);
  });

  const range = () => `${git(repo, 'rev-parse', 'main')}..${git(repo, 'rev-parse', 'wt/ready')}`;
  for (const [what, line] of [
    ['a name only', () => 'wt/ready'],
    ['no name', () => range()],
    ['short shas', () => `wt/ready ${s7(head())}..${s7(git(repo, 'rev-parse', 'wt/ready'))}`],
    ['capital hex', () => `wt/ready ${range().toUpperCase()}`],
    ['three dots', () => `wt/ready ${range().replace('..', '...')}`],
    ['one sha', () => `wt/ready ${git(repo, 'rev-parse', 'wt/ready')}`],
    ['two spaces', () => `wt/ready  ${range()}`],
    ['a semicolon', () => `wt/ready;touch pwned ${range()}`],
    ['a command substitution', () => `$(touch pwned) ${range()}`],
    ['a trailing comment', () => `wt/ready ${range()} # reviewed`],
    ['a leading space', () => ` wt/ready ${range()}`],
    ['a trailing space', () => `wt/ready ${range()} `],
    ['a tab', () => `wt/ready\t${range()}`],
    ['a carriage return', () => `wt/ready ${range()}\r`],
    ['capitals in the name', () => `wt/Ready ${range()}`],
    ['main itself', () => `main ${range()}`],
    ['another prefix', () => `feature/ready ${range()}`],
    ['a nested name', () => `wt/ready/x ${range()}`],
    ['an agent branch with a non-hex id', () => `worktree-agent-xyz ${range()}`],
    ['a full ref', () => `refs/heads/wt/ready ${range()}`],
  ]) {
    it(`a queue line with ${what}, even after a good line`, () => {
      branch('wt/first');
      queue(`${entry('wt/first')}\n${line()}\n`);
      expectRefusedBoth(/private\/land-queue\.txt line 2 is not "<branch> <base>\.\.<tip>" \([^\n]*two full shas\)\n$/);
      assert.equal(existsSync(join(dir, 'pwned')) || existsSync(join(repo, 'pwned')), false);
    });
  }

  it('a name outside a to z in a UTF-8 locale', () => {
    const tip = branch('wt/café');
    queue(`wt/café ${head()}..${tip}\n`);
    const before = state();
    expectRefused(run([], { extraEnv: { LC_ALL: 'en_US.UTF-8' } }), /line 1 is not "<branch> <base>\.\.<tip>"/);
    assert.deepEqual(state(), before);
  });

  it('a queued name that is not a local branch', () => {
    queue(`${entry('wt/ready')}\nwt/missing ${range()}\n`);
    expectRefusedBoth(/line 2: no local branch wt\/missing/);
  });

  it('a queued name that exists only as a remote branch', () => {
    git(repo, 'update-ref', 'refs/remotes/origin/wt/remote-only', git(repo, 'rev-parse', 'wt/ready'));
    queue(`wt/remote-only ${range()}\n`);
    expectRefusedBoth(/no local branch wt\/remote-only/);
  });

  it('a queued name twice', () => {
    branch('wt/other');
    queue(`${entry('wt/ready')}\n${entry('wt/other')}\n${entry('wt/ready')}\n`);
    expectRefusedBoth(/line 3 repeats wt\/ready/);
  });

  it('a branch that moved since review (a fix round committed after it)', () => {
    const reviewed = git(repo, 'rev-parse', 'wt/ready');
    git(repo, 'checkout', '-q', 'wt/ready');
    const later = commitFile(repo, 'unreviewed.txt', 'x\n');
    git(repo, 'checkout', '-q', 'main');
    queue(`wt/ready ${head()}..${reviewed}\n`);
    expectRefusedBoth(new RegExp(`wt/ready moved since review: queued ${s7(reviewed)}, now ${s7(later)}`));
  });

  it('a base that is not in the tip\'s history', () => {
    const tip = git(repo, 'rev-parse', 'wt/ready');
    const moved = commitFile(repo, 'main-moved.txt', 'x\n');
    queue(`wt/ready ${moved}..${tip}\n`);
    expectRefusedBoth(new RegExp(`line 1: ${s7(moved)} is not in the history of ${s7(tip)}`));
  });

  it('a base with no commit behind it', () => {
    queue(`wt/ready ${Z40}..${git(repo, 'rev-parse', 'wt/ready')}\n`);
    expectRefusedBoth(/git cannot tell whether aaaaaaa is in the history of/);
  });

  it('a stacked branch whose base is neither in main nor in an earlier line', () => {
    const lower = branch('wt/lower');
    branch('wt/upper', 'upper.txt', 'upper\n', 'wt/lower');
    queue(`${entry('wt/ready')}\n${entry('wt/upper', lower)}\n`);
    expectRefusedBoth(new RegExp(`wt/upper needs ${s7(lower)} in main first`));
  });

  it('--help says what the base and the tip of a queue line are', () => {
    const r = run(['--help']);
    assert.equal(r.status, 0);
    assert.equal(r.out, '');
    assert.match(r.err, /^usage: tools\/land-all\.sh \[--dry-run\]\n/);
    assert.match(r.err, /<base>: where the branch started at its first review, main's tip then or the tip of\nthe branch it was built on \(that branch needs its own earlier line\)\. <tip>: its last reviewed tip\./);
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
    queueOf('wt/b', 'worktree-agent-0123abcd', 'wt/a');
    const q = readFileSync(queuePath(), 'utf8');
    const r = run();
    assert.equal(r.status, 0, r.err);
    assert.equal(r.err, '');
    assert.equal(
      r.out,
      `merged ${s7(b)} wt/b\nmerged ${s7(agent)} worktree-agent-0123abcd\nmerged ${s7(a)} wt/a\n` +
        `land-all: 3 merged, main at ${s7(head())}; push as usual\n`,
    );
    assert.equal(
      git(repo, 'log', '--first-parent', '--format=%s', '-3'),
      "Merge branch 'wt/a'\nMerge branch 'worktree-agent-0123abcd'\nMerge branch 'wt/b'",
    );
    assert.equal(git(repo, 'rev-parse', 'HEAD^2'), a);
    assert.equal(git(repo, 'rev-parse', 'HEAD~2^2'), b);
    assert.equal(readFileSync(queuePath(), 'utf8'), q);
    assert.equal(git(repo, 'symbolic-ref', 'HEAD'), 'refs/heads/main');
    assert.equal(git(repo, 'status', '--porcelain', '--untracked-files=no'), '');
  });

  it('stops at a conflict: aborts it, main stays at the last good merge, nothing after it is tried', () => {
    const one = branch('wt/one');
    branch('wt/clash', 'shared.txt', 'theirs\n');
    const three = branch('wt/three');
    commitFile(repo, 'shared.txt', 'ours\n');
    queueOf('wt/one', 'wt/clash', 'wt/three');
    const r = run();
    assert.equal(r.status, 1);
    assert.equal(
      r.out,
      `merged ${s7(one)} wt/one\nnot tried wt/three\nland-all: conflict at wt/clash: stopped, nothing after it merged\n`,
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
    queueOf('wt/clash', 'wt/next');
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
    queueOf('wt/adds-x', 'wt/later');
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
    queueOf('wt/old');
    const oldLine = readFileSync(queuePath(), 'utf8');
    git(repo, 'merge', '-q', '--no-edit', 'wt/old');
    const fresh = branch('wt/new');
    queue(`${oldLine}${entry('wt/new')}\n`);
    const r = run();
    assert.equal(r.status, 0, r.err);
    assert.equal(r.out, `already in main wt/old\nmerged ${s7(fresh)} wt/new\nland-all: 1 merged, main at ${s7(head())}; push as usual\n`);
    assert.ok(inMain(old));
    assert.ok(inMain(fresh));
  });

  it('a branch already brought in by an earlier queued one is skipped', () => {
    const lower = branch('wt/lower');
    const upper = branch('wt/upper', 'upper.txt', 'upper\n', 'wt/lower');
    queueOf('wt/upper', 'wt/lower');
    const r = run();
    assert.equal(r.status, 0, r.err);
    assert.match(r.out, new RegExp(`^merged ${s7(upper)} wt/upper\nalready in main wt/lower\nland-all: 1 merged`));
    assert.ok(inMain(lower));
  });

  it('a stacked branch whose base an earlier line lands', () => {
    const lower = branch('wt/lower');
    const upper = branch('wt/upper', 'upper.txt', 'upper\n', 'wt/lower');
    commitFile(repo, 'main-moved.txt', 'x\n');
    queue(`${entry('wt/lower')}\n${entry('wt/upper', lower)}\n`);
    const dry = run(['--dry-run']);
    assert.equal(dry.status, 0, dry.err);
    assert.equal(dry.out, `would merge ${s7(lower)} wt/lower\nwould merge ${s7(upper)} wt/upper\nland-all: dry run: 2 would merge, nothing changed\n`);
    const r = run();
    assert.equal(r.status, 0, r.err);
    assert.match(r.out, /land-all: 2 merged/);
    assert.ok(inMain(upper));
  });

  it('everything already in main: nothing changes', () => {
    branch('wt/old');
    queueOf('wt/old');
    git(repo, 'merge', '-q', '--no-edit', 'wt/old');
    const before = state();
    const r = run();
    assert.equal(r.status, 0, r.err);
    assert.equal(r.out, `already in main wt/old\nland-all: 0 merged, main at ${s7(head())}; push as usual\n`);
    assert.deepEqual(state(), before);
  });

  it('a fast-forward counts as merged', () => {
    const tip = branch('wt/ahead');
    queueOf('wt/ahead');
    const r = run();
    assert.equal(r.status, 0, r.err);
    assert.equal(head(), tip);
    assert.equal(r.out, `merged ${s7(tip)} wt/ahead\nland-all: 1 merged, main at ${s7(tip)}; push as usual\n`);
  });

  it('skips comments and blank lines and reads a last line without a newline', () => {
    commitFile(repo, 'main-moved.txt', 'x\n');
    const a = branch('wt/a');
    const b = branch('wt/b');
    queue(`# landing order\n\n   \n  # indented comment\n${entry('wt/a')}\n#${entry('wt/b')}\n${entry('wt/b')}`);
    const r = run();
    assert.equal(r.status, 0, r.err);
    assert.match(r.out, new RegExp(`^merged ${s7(a)} wt/a\nmerged ${s7(b)} wt/b\nland-all: 2 merged`));
  });

  it('a queue of comments only lands nothing', () => {
    queue('# nothing waits\n\n');
    const before = state();
    const r = run();
    assert.equal(r.status, 0);
    assert.equal(r.out, 'land-all: the queue is empty: nothing to land\n');
    assert.deepEqual(state(), before);
  });

  it('merges the queued tip even when the branch moves during the run', () => {
    commitFile(repo, 'main-moved.txt', 'x\n');
    const a = branch('wt/a');
    const b = branch('wt/b');
    git(repo, 'checkout', '-q', '-b', 'wt/later', 'wt/b');
    const later = commitFile(repo, 'unreviewed.txt', 'x\n');
    git(repo, 'checkout', '-q', 'main');
    queueOf('wt/a', 'wt/b');
    hook('post-merge', `git update-ref refs/heads/wt/b ${later}`); // after wt/a, before wt/b
    const r = run();
    assert.equal(r.status, 0, r.err);
    assert.match(r.out, new RegExp(`^merged ${s7(a)} wt/a\nmerged ${s7(b)} wt/b\n`));
    assert.equal(git(repo, 'rev-parse', 'HEAD^2'), b);
    assert.equal(inMain(later), false);
  });

  it('runs git from the fixed PATH, not from the caller PATH', () => {
    const fake = join(dir, 'fake-bin');
    mkdirSync(fake);
    for (const name of ['git', 'bash', 'cat', 'dirname', 'grep', 'sed']) {
      writeFileSync(join(fake, name), `#!/bin/sh\ntouch "${join(dir, 'fake-ran')}"\nexit 1\n`);
      chmodSync(join(fake, name), 0o755);
    }
    commitFile(repo, 'main-moved.txt', 'x\n');
    const tip = branch('wt/a');
    queueOf('wt/a');
    const r = run([], { extraEnv: { PATH: `${fake}:${process.env.PATH}` } });
    assert.equal(r.status, 0, r.err);
    assert.ok(inMain(tip));
    assert.equal(existsSync(join(dir, 'fake-ran')), false);
  });

  // Each variable from the caller's shell, alone, set to do harm: the run lands the reviewed tip
  // in this repo as if it were not set.
  const decoy = () => makeRepo(join(dir, 'decoy'));
  for (const [name, setup] of [
    ['GIT_DIR', () => ({ GIT_DIR: join(decoy(), '.git') })],
    ['GIT_WORK_TREE', () => ({ GIT_WORK_TREE: decoy() })],
    ['GIT_COMMON_DIR', () => ({ GIT_COMMON_DIR: join(decoy(), '.git') })],
    ['GIT_INDEX_FILE', () => ({ GIT_INDEX_FILE: join(dir, 'other-index') })],
    ['GIT_OBJECT_DIRECTORY', () => (mkdirSync(join(dir, 'no-objects')), { GIT_OBJECT_DIRECTORY: join(dir, 'no-objects') })],
    ['GIT_SHALLOW_FILE', () => (writeFileSync(join(dir, 'shallow'), `${head()}\n`), { GIT_SHALLOW_FILE: join(dir, 'shallow') })],
    ['GIT_CONFIG_PARAMETERS', () => ({ GIT_CONFIG_PARAMETERS: "'merge.ff'='only'" })],
    ['GIT_CONFIG_COUNT', () => ({ GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'merge.ff', GIT_CONFIG_VALUE_0: 'only' })],
    [
      'GIT_GRAFT_FILE (grafts are off)',
      () => {
        writeFileSync(join(dir, 'grafts'), `${git(repo, 'rev-parse', 'wt/a')} ${head()}\n`);
        return { GIT_GRAFT_FILE: join(dir, 'grafts') };
      },
    ],
    [
      'GIT_REPLACE_REF_BASE (replace refs are off)',
      () => {
        git(repo, 'checkout', '-q', '-b', 'forge', 'wt/a');
        const forged = commitFile(repo, 'rules.txt', 'forged rule\n');
        git(repo, 'checkout', '-q', 'main');
        git(repo, 'update-ref', `refs/decoy/${git(repo, 'rev-parse', 'wt/a')}`, forged);
        return { GIT_REPLACE_REF_BASE: 'refs/decoy/' };
      },
    ],
  ]) {
    it(`ignores ${name} from the caller's shell`, () => {
      const a = branch('wt/a', 'rules.txt', 'reviewed rule\n');
      const moved = commitFile(repo, 'main-moved.txt', 'x\n');
      queueOf('wt/a');
      const extraEnv = setup();
      const other = existsSync(join(dir, 'decoy')) ? state(join(dir, 'decoy')) : null;
      const r = run([], { extraEnv });
      assert.equal(r.status, 0, r.err);
      assert.match(r.out, new RegExp(`^merged ${s7(a)} wt/a\nland-all: 1 merged`));
      assert.equal(git(repo, 'rev-parse', 'HEAD^1'), moved);
      assert.equal(git(repo, 'rev-parse', 'HEAD^2'), a);
      assert.equal(git(repo, 'show', 'HEAD:rules.txt'), 'reviewed rule');
      assert.equal(git(repo, 'status', '--porcelain', '--untracked-files=no'), '');
      if (other) assert.deepEqual(state(join(dir, 'decoy')), other);
    });
  }

  it('refuses a tip whose objects only GIT_ALTERNATE_OBJECT_DIRECTORIES lends', () => {
    const lender = join(dir, 'lender');
    cpSync(repo, lender, { recursive: true });
    const lent = commitFile(lender, 'lent.txt', 'x\n');
    mkdirSync(join(repo, '.git', 'refs', 'heads', 'wt'), { recursive: true });
    writeFileSync(join(repo, '.git', 'refs', 'heads', 'wt', 'lent'), `${lent}\n`);
    queue(`wt/lent ${head()}..${lent}\n`);
    const before = state();
    expectRefused(run([], { extraEnv: { GIT_ALTERNATE_OBJECT_DIRECTORIES: join(lender, '.git', 'objects') } }), /git fsck found a problem/);
    assert.deepEqual(state(), before);
  });

  it('untracked files do not block a run', () => {
    writeFileSync(join(repo, 'stand-in.txt'), '');
    mkdirSync(join(repo, '.claude'));
    writeFileSync(join(repo, '.claude', 'settings.json'), '{}\n');
    const tip = branch('wt/a');
    queueOf('wt/a');
    const r = run();
    assert.equal(r.status, 0, r.err);
    assert.ok(inMain(tip));
  });

  it('.git/commondir holding exactly "." is accepted', () => {
    writeFileSync(join(repo, '.git', 'commondir'), '.\n');
    const tip = branch('wt/a');
    queueOf('wt/a');
    const r = run();
    assert.equal(r.status, 0, r.err);
    assert.ok(inMain(tip));
  });

  it('nothing git starts reads the owner\'s terminal (a merge driver inherits it; git closes it for hooks)', () => {
    commitFile(repo, '.gitattributes', 'shared.txt merge=probe\n');
    const tip = branch('wt/a', 'shared.txt', 'theirs\n');
    commitFile(repo, 'shared.txt', 'ours\n');
    queueOf('wt/a');
    git(repo, 'config', 'merge.probe.driver', `cat > "${join(dir, 'driver-stdin')}"; cat %B > %A`);
    hook('post-merge', `cat > "${join(dir, 'hook-stdin')}"`);
    const r = run([], { input: 'typed by the owner\n' });
    assert.equal(r.status, 0, r.err);
    assert.ok(inMain(tip));
    assert.equal(git(repo, 'show', 'HEAD:shared.txt'), 'theirs');
    assert.equal(readFileSync(join(dir, 'driver-stdin'), 'utf8'), '');
    assert.equal(readFileSync(join(dir, 'hook-stdin'), 'utf8'), '');
  });
});

describe('a real run: after main has moved', () => {
  beforeEach(() => {
    branch('wt/a');
    branch('wt/b');
    commitFile(repo, 'main-moved.txt', 'x\n');
    queueOf('wt/a', 'wt/b');
  });

  for (const [what, body] of [
    ['main loses the merge', 'git reset -q --hard HEAD~1'],
    ['main loses its own commits (moved to the branch tip)', 'git reset -q --hard wt/a'],
    ['another branch is checked out', 'git branch wt/elsewhere && git symbolic-ref HEAD refs/heads/wt/elsewhere'],
    ['a tracked file changes', 'echo more >> untouched.txt'],
    ['a tracked file is hidden from git status', 'git update-index --assume-unchanged untouched.txt'],
  ]) {
    it(`stops when, after a merge, ${what}`, () => {
      hook('post-merge', body);
      const r = run();
      assert.equal(r.status, 1);
      assert.equal(r.out, '');
      assert.match(r.err, /^land-all: STOPPED after merging wt\/a: main does not hold \w{7} on top of \w{7} with a clean tree/);
      assert.equal(inMain(git(repo, 'rev-parse', 'wt/b')), false);
    });
  }

  it('stops (exit 1, not a refusal) when git cannot read main after a merge', () => {
    hook('post-merge', 'git update-ref -d refs/heads/main');
    const r = run();
    assert.equal(r.status, 1);
    assert.equal(r.out, '');
    assert.match(r.err, /^land-all: STOPPED: git cannot tell whether \w{7} is in the history of /);
  });

  it('a failed merge that leaves a tracked change: not back, stops', () => {
    hook('pre-merge-commit', 'echo more >> untouched.txt\nexit 1');
    const start = head();
    const r = run();
    assert.equal(r.status, 1);
    assert.equal(r.out, '');
    assert.match(r.err, new RegExp(`land-all: STOPPED at wt/a and main is not back at ${s7(start)} with a clean tree: run git status\n$`));
    assert.equal(head(), start);
    assert.equal(inMain(git(repo, 'rev-parse', 'wt/b')), false);
  });

  it('a failed merge git cannot abort: stops, saying so', () => {
    hook('pre-merge-commit', 'echo more >> wt-a.txt\nexit 1');
    const r = run();
    assert.equal(r.status, 1);
    assert.match(r.err, /land-all: STOPPED at wt\/a and git merge --abort failed: the checkout is mid-merge; run git status\n$/);
    assert.equal(inMain(git(repo, 'rev-parse', 'wt/b')), false);
  });
});

describe('a dry run', () => {
  it('prints what it would merge and changes nothing', () => {
    branch('wt/old');
    const oldLine = entry('wt/old');
    git(repo, 'merge', '-q', '--no-edit', 'wt/old');
    const a = branch('wt/a');
    git(repo, 'checkout', '-q', '-b', 'wt/two', 'main');
    commitFile(repo, 'two-1.txt', '1\n');
    const two = commitFile(repo, 'two-2.txt', '2\n');
    git(repo, 'checkout', '-q', 'main');
    queue(`${entry('wt/a')}\n${oldLine}\n${entry('wt/two')}\n`);
    const before = state();
    const r = run(['--dry-run']);
    assert.equal(r.status, 0, r.err);
    assert.equal(r.err, '');
    assert.equal(
      r.out,
      `would merge ${s7(a)} wt/a\nalready in main wt/old\nwould merge ${s7(two)} wt/two\n` +
        'land-all: dry run: 2 would merge, nothing changed\n',
    );
    assert.deepEqual(state(), before);
  });

  it('does not even refresh the index file after a touched tracked file', () => {
    branch('wt/a');
    queueOf('wt/a');
    const later = new Date(Date.now() + 120_000);
    utimesSync(join(repo, 'untouched.txt'), later, later);
    const before = state();
    const r = run(['--dry-run']);
    assert.equal(r.status, 0, r.err);
    assert.deepEqual(state(), before);
  });

  it('counts a branch an earlier line brings in as already in main', () => {
    branch('wt/lower');
    const upper = branch('wt/upper', 'upper.txt', 'upper\n', 'wt/lower');
    queueOf('wt/upper', 'wt/lower');
    const r = run(['--dry-run']);
    assert.equal(r.out, `would merge ${s7(upper)} wt/upper\nalready in main wt/lower\nland-all: dry run: 1 would merge, nothing changed\n`);
  });

  it('does not predict a conflict: the real run finds it', () => {
    branch('wt/clash', 'shared.txt', 'theirs\n');
    commitFile(repo, 'shared.txt', 'ours\n');
    queueOf('wt/clash');
    assert.match(run(['--dry-run']).out, /^would merge \w{7} wt\/clash/);
    assert.match(run().out, /land-all: conflict at wt\/clash/);
  });
});
