// Tests of the process check, run by the process job and by hand: node --test
// ops/process-check.test.mjs. Kept out of the normal suite on purpose, so neither CI nor the
// server's own version check runs them (docs/ci.md). Synthetic git repos only, no network, no
// clock.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, test } from 'node:test';
import {
  agreementProblems,
  floorOf,
  globToRegExp,
  parseConfig,
  parseTrailers,
  profilePathBullets,
  strayTrailers,
} from './process-check.mjs';

const OPS = import.meta.dirname;
const SCRIPT = join(OPS, 'process-check.mjs');
const ROOT = join(OPS, '..');
const ZEROS = '0'.repeat(40);
// No GIT_* from a calling hook, no user config, and no repo found above the temp folder.
const BARE_ENV = {
  PATH: process.env.PATH,
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CEILING_DIRECTORIES: tmpdir(),
};

const CONFIG = {
  tier2: ['packages/core/', 'ops/deploy.sh', 'ops/process-check.json', '.github/workflows/'],
  tier2New: ['apps/**/page.*'],
  tier0: [
    'docs/',
    '**/*.md',
    '**/*.test.*',
    'private/ops/*.csv',
    'private/ops/process-reviewed.txt',
    'private/ops/actions/',
    'private/ops/drills/',
  ],
  notFetched: { private: 'the private submodule: CI cannot fetch it' },
  reviews: {
    0: [],
    1: ['code-reviewer-light'],
    2: ['code-reviewer'],
    3: ['code-reviewer', 'triage'],
  },
  profileBullets: {},
};

const ATTRIBUTION = 'Co-Authored-By: Example Bot <bot@example.invalid>';
const message = (subject, ...trailers) =>
  [subject, '', [...trailers, ATTRIBUTION].join('\n')].join('\n');
const closed = (slug, tier = 2, reviews = 'code-reviewer') =>
  message('Change', `Ship-Task: ${slug}`, `Ship-Tier: ${tier}`, `Ship-Reviews: ${reviews}`);
const chunk = (slug, tier = 2) => message('Chunk', `Ship-Task: ${slug}`, `Ship-Tier: ${tier}`);

/**
 * A synthetic repo: two seed commits, then the commit adding the config, which is the boundary.
 * Author and dates are fixed, and the same on every commit, so nothing rests on commit dates.
 */
function makeRepo(t, { config = CONFIG, seed = true } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'process-check-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const env = {
    ...BARE_ENV,
    HOME: dir,
    GIT_AUTHOR_NAME: 'Example',
    GIT_AUTHOR_EMAIL: 'example@example.invalid',
    GIT_AUTHOR_DATE: '2026-01-01T00:00:00Z',
    GIT_COMMITTER_NAME: 'Example',
    GIT_COMMITTER_EMAIL: 'example@example.invalid',
    GIT_COMMITTER_DATE: '2026-01-01T00:00:00Z',
  };
  const gitAt = (cwd, args, input) => {
    const r = spawnSync('git', args, { cwd, env, encoding: 'utf8', input });
    assert.equal(r.status, 0, `git ${args.join(' ')}: ${r.stderr}`);
    return r.stdout.trim();
  };
  const git = (args, input) => gitAt(dir, args, input);
  const write = (path, text = 'text\n') => {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
    git(['add', '--', path]);
  };
  const commit = (text = 'Plain subject') => {
    git(['commit', '--quiet', '--allow-empty', '--cleanup=whitespace', '-F', '-'], text);
    return git(['rev-parse', 'HEAD']);
  };
  /** One file changed in one new commit. */
  const change = (path, text = 'Plain subject') => {
    write(path, `changed by ${commit.count++}\n`);
    return commit(text);
  };
  commit.count = 0;
  /** From another folder, or with more variables (a hook's), when given. */
  const runWith = ({ cwd = dir, extra = {} }, ...args) => {
    const options = { cwd, env: { ...env, ...extra }, encoding: 'utf8' };
    const r = spawnSync('node', [SCRIPT, ...args], options);
    return { status: r.status, out: r.stdout, err: r.stderr };
  };
  const run = (...args) => runWith({}, ...args);
  // As in CI: GitHub Actions sets GITHUB_ACTIONS, and only there is notFetched honored.
  const ci = (...args) => runWith({ extra: { GITHUB_ACTIONS: 'true' } }, ...args);

  git(['init', '--quiet', '-b', 'main']);
  let boundary = null;
  if (seed) {
    write('packages/core/a.ts');
    write('ops/deploy.sh');
    write('src/glue.ts');
    write('apps/web/page.tsx');
    write('docs/a.md');
    commit('Seed one');
    write('src/other.ts');
    commit('Seed two');
    write('ops/process-check.json', `${JSON.stringify(config)}\n`);
    boundary = commit('Add the process check config');
  }
  return { dir, git, gitAt, write, commit, change, run, runWith, ci, boundary };
}

const short = (sha) => sha.slice(0, 12);
/** The whole line, so a failure is told apart from a notice holding the same words. */
function hasLine(out, line) {
  assert.ok(out.split('\n').includes(line), `no line "${line}" in:\n${out}`);
}
function passes(r, text) {
  assert.equal(r.status, 0, r.out);
  assert.ok(r.out.includes(text), `no "${text}" in:\n${r.out}`);
}
function fails(r, line) {
  assert.equal(r.status, 1, r.out);
  hasLine(r.out, line);
}

describe('range and boundary', () => {
  test('older than the check: a range ending at the boundary checks nothing', (t) => {
    const repo = makeRepo(t);
    passes(repo.run(`${repo.boundary}~2`, repo.boundary), 'checked 0, older 2');
  });

  test('the boundary itself is excluded', (t) => {
    const repo = makeRepo(t);
    passes(repo.run(`${repo.boundary}~1`, repo.boundary), 'checked 0, older 1');
  });

  test('a range across the boundary counts the old part and checks the new part', (t) => {
    const repo = makeRepo(t);
    const bad = repo.change('packages/core/a.ts');
    const r = repo.run(`${repo.boundary}~2`, 'HEAD');
    fails(r, `${short(bad)} trust path: no Ship-Tier`);
    assert.match(r.out, /checked 1, older 2,/);
  });

  test('re-adding the config does not move the boundary forward', (t) => {
    const repo = makeRepo(t);
    const between = repo.change('packages/core/a.ts');
    repo.git(['rm', '--quiet', '--', 'ops/process-check.json']);
    repo.commit(closed('remove-config'));
    repo.write('ops/process-check.json', `${JSON.stringify(CONFIG)}\n`);
    repo.commit(closed('add-config-again'));
    fails(repo.run(ZEROS, 'HEAD'), `${short(between)} trust path: no Ship-Tier`);
  });

  test('the boundary is found when the config came in through a merge', (t) => {
    const repo = makeRepo(t, { seed: false });
    repo.write('packages/core/a.ts');
    repo.commit('Seed');
    repo.git(['checkout', '--quiet', '-b', 'side']);
    repo.write('ops/process-check.json', `${JSON.stringify(CONFIG)}\n`);
    const boundary = repo.commit('Add the config');
    repo.git(['checkout', '--quiet', 'main']);
    repo.write('src/x.ts');
    const mainSide = repo.commit(closed('x', 1, 'code-reviewer-light'));
    repo.git(['merge', '--quiet', '--no-ff', '-m', 'Merge', 'side']);
    const r = repo.run(ZEROS, 'HEAD');
    passes(r, 'checked 1, older 2,');
    assert.ok(!r.out.includes(short(boundary)) && !r.out.includes(short(mainSide)));
  });

  test('a config added and removed on a merged side branch still sets the boundary', (t) => {
    const repo = makeRepo(t, { seed: false });
    repo.write('packages/core/a.ts');
    repo.commit('Seed');
    repo.git(['checkout', '--quiet', '-b', 'side']);
    repo.write('ops/process-check.json', `${JSON.stringify(CONFIG)}\n`);
    repo.commit('Add the config');
    repo.git(['rm', '--quiet', '--', 'ops/process-check.json']);
    repo.commit('Remove the config');
    repo.git(['checkout', '--quiet', 'main']);
    repo.git(['merge', '--quiet', '--no-ff', '-m', 'Merge', 'side']);
    const between = repo.change('packages/core/a.ts');
    repo.write('ops/process-check.json', `${JSON.stringify(CONFIG)}\n`);
    repo.commit('Add the config again');
    fails(repo.run(ZEROS, 'HEAD'), `${short(between)} trust path: no Ship-Tier`);
  });

  test('a config that arrived by a rename still sets the boundary', (t) => {
    const repo = makeRepo(t, { seed: false });
    repo.write('packages/core/a.ts');
    repo.write('ops/old-name.json', `${JSON.stringify(CONFIG)}\n`);
    repo.commit('Seed');
    repo.git(['mv', 'ops/old-name.json', 'ops/process-check.json']);
    repo.commit('Rename');
    const bad = repo.change('packages/core/a.ts');
    const r = repo.run(ZEROS, 'HEAD');
    fails(r, `${short(bad)} trust path: no Ship-Tier`);
    assert.match(r.out, /checked 1, older 2,/);
  });

  test('no config and no workflow at after: pass', (t) => {
    const repo = makeRepo(t, { seed: false });
    repo.write('packages/core/a.ts');
    const first = repo.commit('Seed');
    repo.change('packages/core/a.ts');
    passes(repo.run(first, 'HEAD'), 'checked 0, no config and no workflow');
  });

  test('config gone but workflow present: fail', (t) => {
    const repo = makeRepo(t);
    repo.write('.github/workflows/process.yml', 'name: Process\n');
    repo.commit(closed('add-workflow'));
    const before = repo.git(['rev-parse', 'HEAD']);
    repo.git(['rm', '--quiet', '--', 'ops/process-check.json']);
    repo.commit('Remove the config');
    fails(
      repo.run(before, 'HEAD'),
      'fail: ops/process-check.json is gone but .github/workflows/process.yml is still there',
    );
  });

  test('both removed: pass, the job that would run is gone too', (t) => {
    const repo = makeRepo(t);
    repo.git(['rm', '--quiet', '--', 'ops/process-check.json']);
    repo.commit('Remove the config');
    passes(repo.run(repo.boundary, 'HEAD'), 'no config and no workflow');
  });

  test('before is zeros: boundary..after is checked, a first push', (t) => {
    const repo = makeRepo(t);
    const bad = repo.change('packages/core/a.ts');
    const r = repo.run(ZEROS, 'HEAD');
    fails(r, `${short(bad)} trust path: no Ship-Tier`);
    assert.match(r.out, /checked 1, older 3,/);
  });

  test('before not found: range unknown', (t) => {
    const repo = makeRepo(t);
    const r = repo.run('b'.repeat(40), 'HEAD');
    assert.equal(r.status, 1);
    assert.match(r.out, /range unknown/);
  });

  test('before empty or an option: range unknown, never a pass', (t) => {
    const repo = makeRepo(t);
    for (const before of ['', '--all']) {
      const r = repo.run(before, 'HEAD');
      assert.equal(r.status, 1);
      assert.match(r.out, /range unknown/);
    }
  });

  test('before not an ancestor, as after a force push: range unknown', (t) => {
    const repo = makeRepo(t);
    const dropped = repo.change('docs/a.md');
    repo.git(['reset', '--quiet', '--hard', repo.boundary]);
    repo.change('docs/b.md');
    const r = repo.run(dropped, 'HEAD');
    assert.equal(r.status, 1);
    assert.match(r.out, /range unknown/);
  });

  test('after not found: range unknown', (t) => {
    const repo = makeRepo(t);
    const r = repo.run(repo.boundary, 'c'.repeat(40));
    assert.equal(r.status, 1);
    assert.match(r.out, /range unknown/);
  });

  test('a shallow clone: range unknown, its boundary would be wrong', (t) => {
    const repo = makeRepo(t);
    const clone = mkdtempSync(join(tmpdir(), 'process-check-shallow-'));
    t.after(() => rmSync(clone, { recursive: true, force: true }));
    repo.git(['clone', '--quiet', '--depth', '1', `file://${repo.dir}`, clone]);
    const run = (...args) =>
      spawnSync('node', [SCRIPT, ...args], { cwd: clone, encoding: 'utf8', env: BARE_ENV });
    for (const args of [[ZEROS, 'HEAD'], ['--audit']]) {
      const r = run(...args);
      assert.equal(r.status, 1, r.stdout);
      assert.match(r.stdout, /range unknown: shallow/);
    }
  });

  test('an empty range passes and says it checked nothing', (t) => {
    const repo = makeRepo(t);
    passes(repo.run(repo.boundary, repo.boundary), 'pass: checked 0, older 0,');
  });

  test('after defaults to HEAD, and revisions by name work', (t) => {
    const repo = makeRepo(t);
    repo.git(['branch', 'published']);
    const bad = repo.change('packages/core/a.ts');
    fails(repo.run('published'), `${short(bad)} trust path: no Ship-Tier`);
  });

  test('runs from a subfolder', (t) => {
    const repo = makeRepo(t);
    const bad = repo.change('packages/core/a.ts');
    const r = spawnSync('node', [SCRIPT, repo.boundary], {
      cwd: join(repo.dir, 'packages'),
      encoding: 'utf8',
      env: BARE_ENV,
    });
    assert.equal(r.status, 1, r.stdout);
    hasLine(r.stdout, `${short(bad)} trust path: no Ship-Tier`);
  });

  test('outside a repo: a failure, not a pass', (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'process-check-none-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const r = spawnSync('node', [SCRIPT, ZEROS], { cwd: dir, encoding: 'utf8', env: BARE_ENV });
    assert.equal(r.status, 1, r.stdout);
    assert.match(r.stdout, /^fail: /);
  });

  test('wrong arguments: usage, exit 2', (t) => {
    const repo = makeRepo(t);
    for (const args of [
      [],
      ['a', 'b', 'c'],
      ['--audit', 'a', 'b'],
      ['--audit', '--reviewed'],
      ['--audit', '--reviewed', ''],
      ['--audit', 'a', 'b', '--reviewed', 'x'],
      ['HEAD', 'HEAD', '--reviewed', 'x'],
    ]) {
      const r = repo.run(...args);
      assert.equal(r.status, 2);
      assert.match(r.err, /usage/);
    }
  });
});

describe('floor by path', () => {
  test('a trust-path commit with no trailers fails', (t) => {
    const repo = makeRepo(t);
    const sha = repo.change('packages/core/a.ts');
    const r = repo.run(repo.boundary, 'HEAD');
    fails(r, `${short(sha)} trust path: no Ship-Tier`);
    hasLine(r.out, `${short(sha)} trust path: no Ship-Task`);
  });

  test('a claim below the floor with no why fails', (t) => {
    const repo = makeRepo(t);
    const sha = repo.change('packages/core/a.ts', closed('low', 1, 'code-reviewer-light'));
    fails(repo.run(repo.boundary, 'HEAD'), `${short(sha)} tier 1 below floor 2`);
  });

  test('a claim below the floor with a why passes with a notice', (t) => {
    const repo = makeRepo(t);
    const sha = repo.change(
      'packages/core/a.ts',
      message('Comment only', 'Ship-Task: comment', 'Ship-Tier: 0', 'Ship-Tier-Why: comment only'),
    );
    const r = repo.run(repo.boundary, 'HEAD');
    passes(r, 'checked 1');
    hasLine(r.out, `notice ${short(sha)} tier 0 below floor 2: Ship-Tier-Why given`);
  });

  test('an empty why is no why', (t) => {
    const repo = makeRepo(t);
    const sha = repo.change(
      'packages/core/a.ts',
      message('Change', 'Ship-Task: empty-why', 'Ship-Tier: 0', 'Ship-Tier-Why:'),
    );
    fails(repo.run(repo.boundary, 'HEAD'), `${short(sha)} tier 0 below floor 2`);
  });

  test('a trust file renamed into docs/ still counts its old path', (t) => {
    const repo = makeRepo(t);
    repo.git(['mv', 'packages/core/a.ts', 'docs/old-a.md']);
    const sha = repo.commit('Move');
    fails(repo.run(repo.boundary, 'HEAD'), `${short(sha)} trust path: no Ship-Tier`);
  });

  test('a file moved into a trust path counts its new path', (t) => {
    const repo = makeRepo(t);
    repo.git(['mv', 'src/glue.ts', 'packages/core/glue.ts']);
    const sha = repo.commit('Move in');
    fails(repo.run(repo.boundary, 'HEAD'), `${short(sha)} trust path: no Ship-Tier`);
  });

  test('a file moved to a new page path counts as added', (t) => {
    const repo = makeRepo(t);
    mkdirSync(join(repo.dir, 'apps/web/new'), { recursive: true });
    repo.git(['mv', 'src/glue.ts', 'apps/web/new/page.tsx']);
    const sha = repo.commit('Move to a page');
    fails(repo.run(repo.boundary, 'HEAD'), `${short(sha)} trust path: no Ship-Tier`);
  });

  test('a deleted trust file counts', (t) => {
    const repo = makeRepo(t);
    repo.git(['rm', '--quiet', '--', 'ops/deploy.sh']);
    const sha = repo.commit('Delete');
    fails(repo.run(repo.boundary, 'HEAD'), `${short(sha)} trust path: no Ship-Tier`);
  });

  test('a test on a trust path is tier 0', (t) => {
    const repo = makeRepo(t);
    repo.change('packages/core/a.test.ts');
    passes(repo.run(repo.boundary, 'HEAD'), 'exempt 1 (tier 0)');
  });

  test('a tier2 entry naming one file beats tier0: deleting a guarding test is floor 2', (t) => {
    const guard = 'ops/process-check.test.mjs';
    const config = { ...CONFIG, tier2: [...CONFIG.tier2, guard, 'ops/*.mjs'] };
    const repo = makeRepo(t, { config });
    repo.write(guard);
    repo.commit(closed('add-guard'));
    repo.git(['rm', '--quiet', '--', guard]);
    const deleted = repo.commit('Delete the guard');
    fails(repo.run(repo.boundary, 'HEAD'), `${short(deleted)} trust path: no Ship-Tier`);
    // A pattern with a wildcard or a folder does not: a test under it stays Tier 0.
    const other = makeRepo(t, { config });
    other.change('ops/a.test.mjs');
    other.change('packages/core/a.test.ts');
    passes(other.run(other.boundary, 'HEAD'), 'exempt 2 (tier 0)');
  });

  test('a trust file next to docs is still floor 2', (t) => {
    const repo = makeRepo(t);
    repo.write('docs/a.md', 'other\n');
    repo.write('packages/core/a.ts', 'other\n');
    const sha = repo.commit('Both');
    fails(repo.run(repo.boundary, 'HEAD'), `${short(sha)} trust path: no Ship-Tier`);
  });

  test('an ordinary file is floor 1: trailers needed, tier 1 is enough', (t) => {
    const repo = makeRepo(t);
    const sha = repo.change('src/glue.ts');
    fails(repo.run(repo.boundary, 'HEAD'), `${short(sha)} floor 1: no Ship-Tier`);
    const repo2 = makeRepo(t);
    repo2.change('src/glue.ts', closed('glue', 1, 'code-reviewer-light'));
    passes(repo2.run(repo2.boundary, 'HEAD'), 'checked 1');
  });

  test('tier 0 claimed on floor 1 with no why fails', (t) => {
    const repo = makeRepo(t);
    const sha = repo.change('src/glue.ts', message('Change', 'Ship-Task: x', 'Ship-Tier: 0'));
    fails(repo.run(repo.boundary, 'HEAD'), `${short(sha)} tier 0 below floor 1`);
  });

  test('tier2New: an added file is floor 2, a changed one is not', (t) => {
    const repo = makeRepo(t);
    const added = repo.change('apps/web/new/page.tsx');
    fails(repo.run(repo.boundary, 'HEAD'), `${short(added)} trust path: no Ship-Tier`);
    const repo2 = makeRepo(t);
    const changed = repo2.change('apps/web/page.tsx');
    fails(repo2.run(repo2.boundary, 'HEAD'), `${short(changed)} floor 1: no Ship-Tier`);
  });

  test('a root commit merged in from unrelated history is read, not seen as empty', (t) => {
    const repo = makeRepo(t);
    repo.git(['checkout', '--quiet', '--orphan', 'other']);
    repo.git(['rm', '-r', '--quiet', '--force', '--', '.']);
    const root = repo.change('packages/core/from-other.ts');
    repo.git(['checkout', '--quiet', 'main']);
    repo.git(['merge', '--quiet', '--allow-unrelated-histories', '-m', 'Merge', 'other']);
    fails(repo.run(repo.boundary, 'HEAD'), `${short(root)} trust path: no Ship-Tier`);
  });
});

/** A gitlink to `sha` with no repo behind it. */
const bump = (repo, sha, path = 'private') =>
  repo.git(['update-index', '--add', '--cacheinfo', `160000,${sha},${path}`]);

/**
 * A real submodule at `path`: its own repo holding `files`, a gitlink and a `.gitmodules` entry
 * under `name` (not its path, as git allows), committed with whatever else is staged. Absorbed into
 * `.git/modules/<name>`, as `git submodule` leaves it, unless `embedded` (its own `.git` folder).
 */
function addSubmodule(repo, path, files, { name = 'plugins', embedded = false } = {}) {
  const at = join(repo.dir, path);
  mkdirSync(at, { recursive: true });
  const sub = (args) => repo.gitAt(at, args);
  sub(['init', '--quiet', '-b', 'main']);
  const put = (file, text = 'text\n') => {
    mkdirSync(dirname(join(at, file)), { recursive: true });
    writeFileSync(join(at, file), text);
    sub(['add', '--', file]);
  };
  const save = () => {
    sub(['commit', '--quiet', '--allow-empty', '-m', 'Sub change']);
    repo.git(['add', '--', path]);
  };
  for (const file of files) put(file);
  save();
  repo.git(['config', '-f', '.gitmodules', `submodule.${name}.path`, path]);
  repo.git(['config', '-f', '.gitmodules', `submodule.${name}.url`, `./${name}.git`]);
  repo.git(['add', '.gitmodules']);
  const added = repo.commit('Add a submodule');
  if (!embedded) repo.git(['submodule', '--quiet', 'absorbgitdirs', '--', path]);
  /** A change committed in the submodule, then the gitlink moved to it in one parent commit. */
  const change = (edit) => {
    edit({ put, sub });
    save();
    return repo.commit('Bump');
  };
  return { added, change };
}

/** A linked worktree of the repo, outside it, at HEAD; its submodules start uninitialized. */
function linkedWorktree(t, repo) {
  const wt = join(mkdtempSync(join(tmpdir(), 'process-check-wt-')), 'wt');
  t.after(() => rmSync(dirname(wt), { recursive: true, force: true }));
  repo.git(['worktree', 'add', '--quiet', '--detach', wt]);
  return wt;
}

describe('gitlinks and tier 0', () => {
  test('a gitlink-only commit needs no trailers', (t) => {
    const repo = makeRepo(t);
    bump(repo, 'a'.repeat(40));
    repo.commit('Bump private');
    bump(repo, 'b'.repeat(40));
    repo.commit('Bump private');
    passes(repo.ci(repo.boundary, 'HEAD'), 'checked 0, older 0, exempt 2 (gitlink)');
  });

  test('a gitlink-only commit with trailers has them checked', (t) => {
    const repo = makeRepo(t);
    bump(repo, 'a'.repeat(40));
    const sha = repo.commit(message('Bump', 'Ship-Task: Bad_Slug'));
    const r = repo.run(repo.boundary, 'HEAD');
    fails(r, `${short(sha)} bad Ship-Task`);
    assert.match(r.out, /checked 1/);
  });

  test('a not-fetched submodule listed in notFetched stays exempt, even at a trust path', (t) => {
    const listed = { ...CONFIG.notFetched, 'packages/core/vendored': 'not fetched here' };
    const repo = makeRepo(t, { config: { ...CONFIG, notFetched: listed } });
    bump(repo, 'a'.repeat(40), 'packages/core/vendored');
    repo.commit('Bump');
    passes(repo.ci(repo.boundary, 'HEAD'), 'exempt 1 (gitlink)');
  });

  test('a mixed commit is judged on its other files', (t) => {
    const repo = makeRepo(t);
    bump(repo, 'a'.repeat(40));
    repo.write('packages/core/a.ts', 'other\n');
    const trust = repo.commit('Bump and change');
    fails(repo.run(repo.boundary, 'HEAD'), `${short(trust)} trust path: no Ship-Tier`);

    const docs = makeRepo(t);
    bump(docs, 'a'.repeat(40));
    docs.write('docs/a.md', 'other\n');
    docs.commit('Bump and docs');
    passes(docs.ci(docs.boundary, 'HEAD'), 'exempt 1 (tier 0)');
  });

  test('a trust file replaced by a gitlink is judged as a file', (t) => {
    const repo = makeRepo(t);
    repo.git(['rm', '--quiet', '--cached', '--', 'packages/core/a.ts']);
    bump(repo, 'a'.repeat(40), 'packages/core/a.ts');
    const sha = repo.commit('Replace');
    fails(repo.run(repo.boundary, 'HEAD'), `${short(sha)} trust path: no Ship-Tier`);
  });

  test('a docs-only commit needs no trailers', (t) => {
    const repo = makeRepo(t);
    repo.change('docs/a.md');
    passes(
      repo.run(repo.boundary, 'HEAD'),
      'checked 0, older 0, exempt 0 (gitlink), exempt 1 (tier 0)',
    );
  });

  test('an empty commit with no trailers is tier 0', (t) => {
    const repo = makeRepo(t);
    repo.commit('Nothing');
    passes(repo.run(repo.boundary, 'HEAD'), 'exempt 1 (tier 0)');
  });

  test('a docs commit with reviews but no task fails', (t) => {
    const repo = makeRepo(t);
    const sha = repo.change('docs/a.md', message('Docs', 'Ship-Reviews: code-reviewer'));
    fails(repo.run(repo.boundary, 'HEAD'), `${short(sha)} no Ship-Task`);
  });
});

describe('submodules', () => {
  const TRUST_PRIVATE = { ...CONFIG, tier2: [...CONFIG.tier2, 'private/core/'] };
  const edit = ({ put }) => put('core/x.ts', 'changed\n');
  const NOTICE = 'submodule not fetched, files not counted';

  test('a bump counts the files changed inside, at their full path', (t) => {
    const repo = makeRepo(t, { config: TRUST_PRIVATE });
    const plugin = addSubmodule(repo, 'private', ['core/x.ts']);
    const sha = plugin.change(edit);
    const r = repo.run(plugin.added, 'HEAD');
    fails(r, `${short(sha)} trust path: no Ship-Tier`);
    assert.ok(!r.out.includes(NOTICE), r.out);
  });

  test('a file moved inside the submodule counts its old path', (t) => {
    const repo = makeRepo(t, { config: TRUST_PRIVATE });
    const plugin = addSubmodule(repo, 'private', ['core/x.ts']);
    const sha = plugin.change(({ put, sub }) => {
      sub(['rm', '--quiet', '--', 'core/x.ts']);
      put('docs/x.md');
    });
    fails(repo.run(plugin.added, 'HEAD'), `${short(sha)} trust path: no Ship-Tier`);
  });

  test('a new submodule counts its files as added', (t) => {
    const repo = makeRepo(t);
    const { added } = addSubmodule(repo, 'apps/plugin', ['page.tsx']);
    fails(repo.run(repo.boundary, 'HEAD'), `${short(added)} trust path: no Ship-Tier`);
  });

  test('a removed submodule counts its files as deleted', (t) => {
    const repo = makeRepo(t, { config: TRUST_PRIVATE });
    const { added } = addSubmodule(repo, 'private', ['core/x.ts']);
    repo.git(['rm', '--quiet', '--', 'private']);
    const sha = repo.commit('Remove the submodule');
    fails(repo.run(added, 'HEAD'), `${short(sha)} trust path: no Ship-Tier`);
  });

  test('a submodule at a trust path is judged by its files', (t) => {
    const repo = makeRepo(t);
    const plugin = addSubmodule(repo, 'packages/core/vendored', ['lib.ts']);
    const sha = plugin.change(({ put }) => put('lib.ts', 'changed\n'));
    fails(repo.run(plugin.added, 'HEAD'), `${short(sha)} trust path: no Ship-Tier`);
  });

  test('an unlisted submodule with no repo fails, with how to fix it', (t) => {
    const repo = makeRepo(t);
    bump(repo, 'a'.repeat(40), 'private-tools');
    const sha = repo.commit('Bump');
    const r = repo.ci(repo.boundary, 'HEAD');
    fails(r, `${short(sha)} submodule not fetched: private-tools`);
    assert.ok(r.out.includes('check the submodule out (or git refuses to open it: safe.'), r.out);
    assert.ok(r.out.includes('In CI: list it in notFetched in the config'), r.out);
  });

  test('a listed submodule with no repo passes: a notice and a count, never its reason', (t) => {
    const repo = makeRepo(t, { config: { ...CONFIG, notFetched: { private: '::warning::x' } } });
    bump(repo, 'a'.repeat(40));
    const sha = repo.commit('Bump');
    const r = repo.ci(repo.boundary, 'HEAD');
    passes(r, '(gitlink), exempt 0 (tier 0), owner 0, merges 0 not checked, not fetched 1');
    hasLine(r.out, `notice ${short(sha)} private: ${NOTICE}`);
    const audit = repo.ci('--audit');
    passes(audit, 'unclaimed 0, unreviewed 0, why 0, owner 0, not fetched 1');
    assert.ok(!`${r.out}${audit.out}`.includes('::warning::'), r.out);
  });

  test('by hand, a listed submodule with no repo fails as an unlisted one does', (t) => {
    const repo = makeRepo(t);
    bump(repo, 'a'.repeat(40));
    const sha = repo.commit('Bump');
    const r = repo.run(repo.boundary, 'HEAD');
    fails(r, `${short(sha)} submodule not fetched: private`);
    assert.ok(!r.out.includes(NOTICE), r.out);
    passes(repo.run('--audit'), `unclaimed 1: ${short(sha)}`);
  });

  test('by hand, a submodule moved with .gitmodules left stale fails', (t) => {
    const repo = makeRepo(t, { config: TRUST_PRIVATE });
    const { added } = addSubmodule(repo, 'private', ['core/x.ts'], { embedded: true });
    renameSync(join(repo.dir, 'private'), join(repo.dir, 'secret'));
    repo.git(['rm', '--quiet', '--cached', '--', 'private']);
    repo.git(['add', '--', 'secret']);
    const sha = repo.commit(closed('move-it', 1, 'code-reviewer-light'));
    fails(repo.run(added, 'HEAD'), `${short(sha)} submodule not fetched: private`);
  });

  test('a repo without the ids fails, even when listed', (t) => {
    const repo = makeRepo(t);
    const { added } = addSubmodule(repo, 'private', ['core/x.ts']);
    bump(repo, 'c'.repeat(40));
    const sha = repo.commit('Bump');
    const r = repo.ci(added, 'HEAD');
    fails(r, `${short(sha)} submodule ids not found: private`);
    assert.ok(r.out.includes('check the submodule out') && !r.out.includes('notFetched'), r.out);
  });

  test('an empty folder is no repo: listed, it passes with the notice', (t) => {
    const repo = makeRepo(t);
    mkdirSync(join(repo.dir, 'private'));
    bump(repo, 'a'.repeat(40));
    const sha = repo.commit('Bump');
    const r = repo.ci(repo.boundary, 'HEAD');
    passes(r, 'not fetched 1');
    hasLine(r.out, `notice ${short(sha)} private: ${NOTICE}`);
  });

  test('a path that is not plain is not printed', (t) => {
    const repo = makeRepo(t);
    bump(repo, 'a'.repeat(40), 'odd::name');
    const sha = repo.commit('Bump');
    const r = repo.run(repo.boundary, 'HEAD');
    fails(r, `${short(sha)} submodule not fetched: (path not shown)`);
    assert.ok(!r.out.includes('odd::'), r.out);
  });

  test('a submodule inside a submodule is not read: unlisted, it fails at its full path', (t) => {
    const repo = makeRepo(t);
    const plugin = addSubmodule(repo, 'private', ['core/x.ts']);
    const sha = plugin.change(({ sub }) =>
      sub(['update-index', '--add', '--cacheinfo', `160000,${'a'.repeat(40)},inner`]),
    );
    fails(repo.run(plugin.added, 'HEAD'), `${short(sha)} submodule not fetched: private/inner`);
  });

  test("a hook's git variables do not redirect the submodule's reads", (t) => {
    const repo = makeRepo(t, { config: TRUST_PRIVATE });
    const plugin = addSubmodule(repo, 'private', ['core/x.ts'], { embedded: true });
    const sha = plugin.change(edit);
    const gitDir = join(repo.dir, '.git');
    const extra = { GIT_DIR: gitDir, GIT_WORK_TREE: repo.dir, GIT_INDEX_FILE: `${gitDir}/index` };
    fails(repo.runWith({ extra }, plugin.added, 'HEAD'), `${short(sha)} trust path: no Ship-Tier`);
  });

  for (const [embedded, title] of [
    [false, "from a linked worktree, the main checkout's modules folder is read"],
    [true, 'from a linked worktree, a submodule embedded in the main checkout is read'],
  ]) {
    test(title, (t) => {
      const repo = makeRepo(t, { config: TRUST_PRIVATE });
      const plugin = addSubmodule(repo, 'private', ['core/x.ts'], { embedded });
      const sha = plugin.change(edit);
      // Absorbed: its modules folder alone, so the main checkout's folder is no repo either.
      if (!embedded) rmSync(join(repo.dir, 'private/.git'));
      const r = repo.runWith({ cwd: linkedWorktree(t, repo) }, plugin.added, 'HEAD');
      fails(r, `${short(sha)} trust path: no Ship-Tier`);
      assert.ok(!r.out.includes(NOTICE), r.out);
    });
  }

  test('a bump that changed only docs inside is tier 0', (t) => {
    const repo = makeRepo(t);
    const plugin = addSubmodule(repo, 'private', ['core/x.ts', 'guide.md']);
    plugin.change(({ put }) => put('guide.md', 'changed\n'));
    passes(repo.run(plugin.added, 'HEAD'), 'exempt 0 (gitlink), exempt 1 (tier 0)');
  });

  test("a bump of only the submodule's notes is tier 0, of a script beside them is not", (t) => {
    const repo = makeRepo(t);
    const plugin = addSubmodule(repo, 'private', ['ops/agent-ledger.csv', 'ops/x.sh']);
    const notes = plugin.change(({ put }) => put('ops/agent-ledger.csv', 'changed\n'));
    passes(repo.run(plugin.added, 'HEAD'), 'exempt 0 (gitlink), exempt 1 (tier 0)');
    const drills = plugin.change(({ put }) => put('ops/drills/s07/case.json', 'changed\n'));
    passes(repo.run(notes, 'HEAD'), 'exempt 0 (gitlink), exempt 1 (tier 0)');
    const script = plugin.change(({ put }) => put('ops/x.sh', 'changed\n'));
    fails(repo.run(drills, 'HEAD'), `${short(script)} floor 1: no Ship-Tier`);
  });

  test('a push that lists a submodule is judged by the config before it too', (t) => {
    const repo = makeRepo(t, { config: { ...CONFIG, notFetched: undefined } });
    const before = repo.git(['rev-parse', 'HEAD']);
    repo.write('ops/process-check.json', `${JSON.stringify(CONFIG)}\n`);
    repo.commit(closed('list-private'));
    bump(repo, 'a'.repeat(40));
    const sha = repo.commit('Bump');
    const r = repo.ci(before, 'HEAD');
    fails(r, `${short(sha)} submodule not fetched: private (by the config before this push)`);
  });

  test('a submodule set to ignore = all in .gitmodules is still read', (t) => {
    const repo = makeRepo(t, { config: TRUST_PRIVATE });
    const plugin = addSubmodule(repo, 'private', ['core/x.ts']);
    const gitmodules = readFileSync(join(repo.dir, '.gitmodules'), 'utf8');
    const tools = '[submodule "tools"]\n\tpath = private-tools\n\tignore = all\n';
    repo.write('.gitmodules', `${gitmodules}\tignore = all\n${tools}`);
    bump(repo, 'a'.repeat(40), 'private-tools');
    const listed = repo.commit(closed('ignore-all'));
    const sha = plugin.change(edit);
    const r = repo.run(plugin.added, 'HEAD');
    fails(r, `${short(listed)} submodule not fetched: private-tools`);
    fails(r, `${short(sha)} trust path: no Ship-Tier`);
  });

  test('user git settings change nothing: ignore = all, renames, submodule summaries', (t) => {
    const repo = makeRepo(t, { config: TRUST_PRIVATE });
    const plugin = addSubmodule(repo, 'private', ['core/x.ts']);
    const sha = plugin.change(({ put, sub }) => {
      sub(['rm', '--quiet', '--', 'core/x.ts']);
      put('docs/x.md');
      put('.gitmodules', '[submodule "inner"]\n\tpath = inner\n');
      sub(['update-index', '--add', '--cacheinfo', `160000,${'a'.repeat(40)},inner`]);
    });
    const hostile = join(repo.dir, '.git', 'hostile-config');
    const ignore = '[submodule "plugins"]\nignore = all\n[submodule "inner"]\nignore = all\n';
    writeFileSync(hostile, `${ignore}[diff]\nrenames = copies\n[status]\nsubmoduleSummary = 1\n`);
    const r = repo.runWith({ extra: { GIT_CONFIG_GLOBAL: hostile } }, plugin.added, 'HEAD');
    fails(r, `${short(sha)} trust path: no Ship-Tier`);
    fails(r, `${short(sha)} submodule not fetched: private/inner`);
  });

  test('a submodule with its own .git, moved, is read at its other path', (t) => {
    const repo = makeRepo(t, { config: TRUST_PRIVATE });
    const { added } = addSubmodule(repo, 'private', ['core/x.ts'], { embedded: true });
    repo.git(['mv', 'private', 'secret']);
    const sha = repo.commit('Move the submodule');
    fails(repo.run(added, 'HEAD'), `${short(sha)} trust path: no Ship-Tier`);
  });

  test('from a linked worktree, a submodule initialized there and removed is read', (t) => {
    const repo = makeRepo(t, { config: TRUST_PRIVATE });
    const { added } = addSubmodule(repo, 'private', ['core/x.ts']);
    const wt = linkedWorktree(t, repo);
    const inWt = (args) => repo.gitAt(wt, args);
    inWt(['config', 'submodule.plugins.url', join(repo.dir, '.git/modules/plugins')]);
    inWt(['-c', 'protocol.file.allow=always', 'submodule', '--quiet', 'update', '--init']);
    rmSync(join(repo.dir, '.git/modules'), { recursive: true }); // the worktree's copy alone
    inWt(['rm', '--quiet', '--', 'private']);
    inWt(['commit', '--quiet', '-m', 'Remove the submodule']);
    const r = repo.runWith({ cwd: wt }, added, 'HEAD');
    fails(r, `${short(inWt(['rev-parse', 'HEAD']))} trust path: no Ship-Tier`);
  });

  test('submodule reads never fetch a missing object (GIT_NO_LAZY_FETCH)', (t) => {
    const repo = makeRepo(t);
    addSubmodule(repo, 'private', ['core/x.ts']);
    // A git first on PATH that logs each call with the variable, then runs the real one.
    const bin = mkdtempSync(join(repo.dir, '.git', 'bin-'));
    const body = `echo "[$GIT_NO_LAZY_FETCH] $*" >>'${bin}/log'\nPATH="\${PATH#*:}" exec git "$@"`;
    writeFileSync(join(bin, 'git'), `#!/bin/sh\n${body}\n`);
    chmodSync(join(bin, 'git'), 0o755);
    repo.runWith({ extra: { PATH: `${bin}:${process.env.PATH}` } }, repo.boundary, 'HEAD');
    const calls = readFileSync(join(bin, 'log'), 'utf8').split('\n');
    const reads = calls.filter((line) => /cat-file -e \w+\^\{commit\}/.test(line)); // submodule
    assert.ok(reads.length > 0 && reads.every((line) => line.startsWith('[1] ')), reads.join('\n'));
  });

  test('a file replaced by a submodule: the file side as a file, the other by its files', (t) => {
    const repo = makeRepo(t);
    repo.git(['rm', '--quiet', '--', 'packages/core/a.ts']);
    const core = addSubmodule(repo, 'packages/core/a.ts', ['x.md'], { name: 'core' });
    repo.git(['rm', '--quiet', '--', 'apps/web/page.tsx']);
    const page = addSubmodule(repo, 'apps/web/page.tsx', ['new/page.tsx'], { name: 'page' });
    const r = repo.run(repo.boundary, 'HEAD');
    fails(r, `${short(core.added)} trust path: no Ship-Tier`);
    fails(r, `${short(page.added)} trust path: no Ship-Tier`);
    assert.ok(!r.out.includes('ids not found'), r.out);
  });
});

describe('trailers', () => {
  test('correct trailers pass', (t) => {
    const repo = makeRepo(t);
    repo.change('packages/core/a.ts', closed('good-task'));
    passes(repo.run(repo.boundary, 'HEAD'), 'pass: checked 1,');
  });

  test('trailers in a body paragraph are not read', (t) => {
    const repo = makeRepo(t);
    const text = [
      'Subject',
      '',
      'Ship-Task: good-task',
      'Ship-Tier: 2',
      'Ship-Reviews: code-reviewer',
      '',
      'A closing sentence.',
    ].join('\n');
    const sha = repo.change('packages/core/a.ts', text);
    fails(repo.run(repo.boundary, 'HEAD'), `${short(sha)} trust path: no Ship-Tier`);
  });

  test('trailers above a separate attribution paragraph are not read', (t) => {
    const repo = makeRepo(t);
    const text = [
      'Subject',
      '',
      'Ship-Task: good-task',
      'Ship-Tier: 2',
      'Ship-Reviews: code-reviewer',
      '',
      ATTRIBUTION,
    ].join('\n');
    const sha = repo.change('packages/core/a.ts', text);
    const r = repo.run(repo.boundary, 'HEAD');
    fails(r, `${short(sha)} trust path: no Ship-Tier`);
    hasLine(r.out, `${short(sha)} Ship-Reviews outside the trailer paragraph`);
  });

  test('a last paragraph with a line that is no trailer is not read', () => {
    assert.equal(parseTrailers('S\n\nShip-Tier: 2\nA sentence.').size, 0);
  });

  test('a subject is never a trailer', (t) => {
    assert.equal(parseTrailers('Ship-Tier: 2').size, 0);
    assert.equal(parseTrailers('Ship-Tier: 2\nShip-Task: x\n\n').size, 0);
    const repo = makeRepo(t);
    const sha = repo.change('packages/core/a.ts', 'Ship-Tier: 2');
    const r = repo.run(repo.boundary, 'HEAD');
    fails(r, `${short(sha)} trust path: no Ship-Tier`);
    hasLine(r.out, `${short(sha)} Ship-Tier outside the trailer paragraph`);
  });

  test('parsing: continuation lines, CRLF, empty values, exact keys', () => {
    const folded = parseTrailers('S\n\nShip-Reviews: a,\n  b\nOther: x');
    assert.deepEqual(folded.get('Ship-Reviews'), ['a, b']);
    assert.deepEqual(parseTrailers('S\r\n\r\nShip-Tier: 2\r\n').get('Ship-Tier'), ['2']);
    assert.equal(parseTrailers('S\n\nShip-Tier:').has('Ship-Tier'), false);
    assert.equal(parseTrailers('S\n\nship-tier: 2').has('Ship-Tier'), false);
    assert.equal(parseTrailers('S\n\n  Ship-Tier: 2').size, 0);
    assert.equal(parseTrailers('').size, 0);
  });

  test('slugs are held to lowercase, digits and hyphens', (t) => {
    for (const slug of ['Upper', 'with_underscore', 'with space', 'dots.dots']) {
      const repo = makeRepo(t);
      const sha = repo.change('packages/core/a.ts', closed(slug));
      fails(repo.run(repo.boundary, 'HEAD'), `${short(sha)} bad Ship-Task`);
    }
  });

  test('a tier that is not 0 to 3 fails', (t) => {
    for (const tier of ['4', 'high', '2a', '-1']) {
      const repo = makeRepo(t);
      const sha = repo.change('packages/core/a.ts', closed('x', tier));
      fails(repo.run(repo.boundary, 'HEAD'), `${short(sha)} bad Ship-Tier`);
    }
  });

  test('a repeated trailer fails rather than picking one', (t) => {
    const repo = makeRepo(t);
    const sha = repo.change(
      'packages/core/a.ts',
      message(
        'Change',
        'Ship-Task: x',
        'Ship-Tier: 0',
        'Ship-Tier: 2',
        'Ship-Reviews: code-reviewer',
      ),
    );
    fails(repo.run(repo.boundary, 'HEAD'), `${short(sha)} more than one Ship-Tier`);
  });

  test('commit text never reaches the output', (t) => {
    const repo = makeRepo(t);
    const evil = '::error::planted';
    repo.change(
      'packages/core/a.ts',
      message(evil, `Ship-Task: ${evil}`, `Ship-Tier: ${evil}`, `Ship-Tier-Why: ${evil}`),
    );
    repo.change(
      'src/glue.ts',
      message(evil, 'Ship-Task: x', 'Ship-Tier: 0', `Ship-Tier-Why: ${evil}`),
    );
    repo.change('docs/a.md', message(evil, `Ship-Owner: ${evil}`));
    const r = repo.run(repo.boundary, 'HEAD');
    assert.equal(r.status, 1);
    assert.ok(!r.out.includes('planted'), r.out);
  });

  // W54: the reader and git's own cannot drift apart unseen. `--no-divider`, as git reads a commit
  // (a `---` line is no patch start there). Empty values count as absent here, so git's are dropped.
  // Left out on purpose: a paragraph mixing trailers with other lines, which git reads when it holds
  // a Signed-off-by or cherry-pick line and this check never does (docs/ci.md). Git keeps a CRLF
  // line's CR inside an unfolded value (`a,\r b`); the reader joins with a space, so `\r ` reads ` `.
  test('the reader agrees with git interpret-trailers --parse on generated messages', () => {
    const bodies = [[], ['A body line.'], ['Body', 'Ship-Task: in-body'], ['Key: value', '', 'More.']];
    const blanks = [[''], ['   '], ['', '']];
    const blocks = [
      [],
      ['Ship-Task: x', 'Ship-Tier: 2'],
      ['Ship-Reviews: a,', '  b', '\tc', 'Other: y'],
      ['Ship-Task:x', 'Ship-Tier:  2  ', 'K-9: v'],
      ['Ship-Task : x', 'Ship-Tier\t: 2'],
      ['Ship-Tier:', 'Ship-Task: x', 'Ship-Task: y'],
      ['Ship-Task: x', 'A sentence.'],
      ['  lead', 'Ship-Task: x'],
      ['Ship-Task: x', '---'],
      ['ship-task: x', 'Doc-Level: 1'],
      // A whitespace-led line after the cherry-pick line continues that line, never the trailer
      // before it (review round 1).
      ['Ship-Reviews: a', `(cherry picked from commit ${'a'.repeat(40)})`, '  b', '\tc', 'Ship-Tier: 2', '  d'],
      [`(cherry picked from commit ${'b'.repeat(40)})`, '  a', 'Ship-Task: x'],
    ];
    const ends = ['', '\n', '\n\n \n'];
    const byGit = (text) => {
      const r = spawnSync('git', ['interpret-trailers', '--parse', '--no-divider'], {
        input: text,
        env: BARE_ENV,
        encoding: 'utf8',
      });
      assert.equal(r.status, 0, r.stderr);
      const map = new Map();
      for (const line of r.stdout.replaceAll('\r ', ' ').split('\n').filter(Boolean)) {
        const [, key, value] = /^([^:]+): ?(.*)$/.exec(line);
        if (value.trim() !== '') map.set(key, [...(map.get(key) ?? []), value.trim()]);
      }
      return map;
    };
    let compared = 0;
    for (const body of bodies) {
      for (const blank of blanks) {
        for (const block of blocks) {
          const paragraphs = [['Change'], body, block].filter((p) => p.length > 0);
          const lines = paragraphs.flatMap((p, i) => (i === 0 ? p : [...blank, ...p]));
          for (const end of ends) {
            for (const eol of ['\n', '\r\n']) {
              const text = `${lines.join(eol)}${end.replaceAll('\n', eol)}`;
              assert.deepEqual(parseTrailers(text), byGit(text), JSON.stringify(text));
              compared += 1;
            }
          }
        }
      }
    }
    assert.equal(compared, 864);
  });
});

describe('Ship and Doc lines outside the trailer paragraph', () => {
  // A paragraph of trailers above a separate attribution paragraph: git reads only the last one.
  const above = (subject, ...lines) => [subject, '', lines.join('\n'), '', ATTRIBUTION].join('\n');
  const DOC_TASK = ['Ship-Task: words', 'Ship-Tier: 0', 'Doc-Level: 1', 'Doc-Reviews: doc'];
  const outside = (sha, key) => `${short(sha)} ${key} outside the trailer paragraph`;
  /** The lines naming this commit, in order: failures only, no notice. */
  const problemLines = (r, sha) => r.out.split('\n').filter((line) => line.startsWith(short(sha)));
  const strayCount = (r) =>
    r.out.split('\n').filter((line) => line.endsWith(' outside the trailer paragraph')).length;

  test('fails at floor 0, 1 and 2: one line per key, in order', (t) => {
    for (const [path, extra] of [
      ['docs/a.md', []],
      ['src/glue.ts', ['floor 1: no Ship-Tier', 'floor 1: no Ship-Task']],
      ['packages/core/a.ts', ['trust path: no Ship-Tier', 'trust path: no Ship-Task']],
    ]) {
      const repo = makeRepo(t);
      const sha = repo.change(path, above('Docs', ...DOC_TASK));
      const r = repo.run(repo.boundary, 'HEAD');
      assert.equal(r.status, 1, r.out);
      assert.deepEqual(problemLines(r, sha), [
        outside(sha, 'Ship-Task'),
        outside(sha, 'Ship-Tier'),
        outside(sha, 'Doc-Level'),
        outside(sha, 'Doc-Reviews'),
        ...extra.map((line) => `${short(sha)} ${line}`),
      ]);
      // A stray-only floor-0 commit still counts as tier 0: its failure line names it.
      if (extra.length === 0) assert.match(r.out, /^fail: checked 0, .* exempt 1 \(tier 0\)/m);
    }
  });

  test('a good trailer paragraph does not cover Doc lines in the body', (t) => {
    const repo = makeRepo(t);
    const text = [
      'Change',
      '',
      'Doc-Level: 1',
      'Doc-Reviews: doc-reviewer',
      '',
      'Ship-Task: good-task',
      'Ship-Tier: 2',
      'Ship-Reviews: code-reviewer',
      ATTRIBUTION,
    ].join('\n');
    const sha = repo.change('packages/core/a.ts', text);
    const r = repo.run(repo.boundary, 'HEAD');
    assert.equal(r.status, 1, r.out);
    const lines = [outside(sha, 'Doc-Level'), outside(sha, 'Doc-Reviews')];
    assert.deepEqual(problemLines(r, sha), lines);
  });

  test('an owner commit fails too, and its notice is still printed', (t) => {
    const repo = makeRepo(t);
    const text = ['Mine', '', 'Ship-Task: x', '', 'Ship-Owner: urgent fix', ATTRIBUTION].join('\n');
    const sha = repo.change('packages/core/a.ts', text);
    const r = repo.run(repo.boundary, 'HEAD');
    fails(r, outside(sha, 'Ship-Task'));
    hasLine(r.out, `notice ${short(sha)} Ship-Owner: no review check on this commit`);
  });

  test('an indented or quoted line is shown, not meant: passes', (t) => {
    const repo = makeRepo(t);
    const text = ['Docs', '', 'Shown:', '', '    Ship-Task: x', '', '> Ship-Task: x'];
    repo.change('docs/a.md', [...text, '', ATTRIBUTION].join('\n'));
    passes(repo.run(repo.boundary, 'HEAD'), 'exempt 1 (tier 0)');
  });

  test('a mention in running text, with good trailers, passes', (t) => {
    const repo = makeRepo(t);
    const text = closed('good-task').replace('\n\n', '\n\nIt explains the Ship-Task: line.\n\n');
    repo.change('packages/core/a.ts', text);
    passes(repo.run(repo.boundary, 'HEAD'), 'pass: checked 1,');
  });

  test('a rejected last paragraph, and a message with no blank line, are all outside', (t) => {
    const repo = makeRepo(t);
    const rejected = ['Docs', '', 'Ship-Task: words', 'Ship-Tier: 0', 'A closing sentence.'];
    const one = repo.change('docs/a.md', rejected.join('\n'));
    const two = repo.change('docs/a.md', 'Ship-Task: x');
    const r = repo.run(repo.boundary, 'HEAD');
    assert.equal(r.status, 1, r.out);
    assert.deepEqual(problemLines(r, one), [outside(one, 'Ship-Task'), outside(one, 'Ship-Tier')]);
    assert.deepEqual(problemLines(r, two), [outside(two, 'Ship-Task')]);
  });

  test('a key outside twice is named once', (t) => {
    const repo = makeRepo(t);
    const text = ['Docs', '', 'Ship-Task: a', '', 'Ship-Task: b', '', ATTRIBUTION].join('\n');
    const sha = repo.change('docs/a.md', text);
    const r = repo.run(repo.boundary, 'HEAD');
    assert.equal(r.status, 1, r.out);
    assert.deepEqual(problemLines(r, sha), [outside(sha, 'Ship-Task')]);
  });

  test('a key with a dash inside is named whole', (t) => {
    const repo = makeRepo(t);
    const sha = repo.change('docs/a.md', above('Docs', 'Ship-Tier-Why: comment only'));
    const r = repo.run(repo.boundary, 'HEAD');
    assert.equal(r.status, 1, r.out);
    assert.deepEqual(problemLines(r, sha), [outside(sha, 'Ship-Tier-Why')]);
  });

  test('--audit lists a stray-only floor-0 commit as unclaimed', (t) => {
    const repo = makeRepo(t);
    const sha = repo.change('docs/a.md', above('Docs', ...DOC_TASK));
    const r = repo.run('--audit');
    passes(r, 'unclaimed 1, unreviewed 1,');
    hasLine(r.out, `unclaimed 1: ${short(sha)}`);
  });

  test('a push that changes the config prints the line once, with no suffix', (t) => {
    const repo = makeRepo(t);
    const before = repo.git(['rev-parse', 'HEAD']);
    repo.write('ops/process-check.json', `${JSON.stringify({ ...CONFIG, tier2New: [] })}\n`);
    repo.commit(closed('harmless'));
    const sha = repo.change('docs/a.md', above('Docs', 'Ship-Task: words'));
    const r = repo.run(before, 'HEAD');
    const notice = 'notice this push changes the config: judged by both, a failure of either fails';
    hasLine(r.out, notice);
    assert.deepEqual(problemLines(r, sha), [outside(sha, 'Ship-Task')]);
    assert.equal(strayCount(r), 1, r.out);
  });

  test('strayTrailers: subject, CRLF, no blank line, empty, order, cherry-pick line', () => {
    const pick = `(cherry picked from commit ${'a'.repeat(40)})`;
    assert.deepEqual(strayTrailers('Ship-Tier: 2'), ['Ship-Tier']);
    assert.deepEqual(strayTrailers('Ship-Task: x\nShip-Tier: 0'), ['Ship-Task', 'Ship-Tier']);
    assert.deepEqual(strayTrailers(''), []);
    assert.deepEqual(strayTrailers(closed('x')), []);
    assert.deepEqual(strayTrailers('S\r\n\r\nShip-Task: x\r\n'), []);
    assert.deepEqual(strayTrailers('S\r\n\r\nShip-Task: x\r\n\r\nOther: y\r\n'), ['Ship-Task']);
    const mixed = 'S\n\nDoc-Level: 1\nShip-Task: x\nDoc-Level: 2\n\nA sentence.';
    assert.deepEqual(strayTrailers(mixed), ['Doc-Level', 'Ship-Task']);
    assert.deepEqual(strayTrailers('S\n\nship-task: x\n\nOther: y'), []);
    // A blank before the colon is still a trailer to git, so such a line here is one too (W54).
    assert.deepEqual(strayTrailers('S\n\nShip-Task : x\n\nOther: y'), ['Ship-Task']);
    for (const sha of ['a'.repeat(40), 'b'.repeat(64)]) {
      const text = `S\n\nShip-Task: x\n(cherry picked from commit ${sha})`;
      assert.deepEqual(strayTrailers(text), []);
      assert.deepEqual(parseTrailers(text).get('Ship-Task'), ['x']);
    }
    for (const last of ['(see notes)', '(cherry picked from commit abc1234)', `${pick} x`]) {
      assert.deepEqual(strayTrailers(`S\n\nShip-Task: x\n${last}`), ['Ship-Task']);
      assert.equal(parseTrailers(`S\n\nShip-Task: x\n${last}`).size, 0);
    }
  });
});

describe('Ship-From', () => {
  const REVIEWED = ['Ship-Tier: 1', 'Ship-Reviews: code-reviewer-light'];
  const task = (slug, ...more) => message('Change', `Ship-Task: ${slug}`, ...REVIEWED, ...more);
  const problemLines = (r, sha) => r.out.split('\n').filter((line) => line.startsWith(short(sha)));

  test('a known key: twice fails, alone at floor 0 is a task, empty counts as absent', (t) => {
    const repo = makeRepo(t);
    const twice = repo.change('src/glue.ts', task('twice', 'Ship-From: C41', 'Ship-From: C42'));
    const alone = repo.change('docs/a.md', message('Docs', 'Ship-From: C41'));
    const once = repo.change('src/glue.ts', task('once', 'Ship-From: W51'));
    const r = repo.run(repo.boundary, 'HEAD');
    assert.deepEqual(problemLines(r, twice), [`${short(twice)} more than one Ship-From`]);
    assert.deepEqual(problemLines(r, alone), [`${short(alone)} no Ship-Task`]);
    assert.deepEqual(problemLines(r, once), []);
    const empty = makeRepo(t);
    empty.change('docs/a.md', message('Docs', 'Ship-From:'));
    passes(empty.run(empty.boundary, 'HEAD'), 'checked 0, older 0, exempt 0 (gitlink), exempt 1');
  });

  test('only an id passes, the value is never printed, an owner commit is checked too', (t) => {
    const good = ['W51', 'G32', 'B12', 'C79', 'C-79', 'AB12', 'request 2026-11-29'];
    good.push('escape fix-alert-age', 'global A39', 'global C-79', 'global BL12');
    const bad = [
      'Acme1',
      'Shopco1',
      'ABC1',
      'w51',
      'W',
      '51',
      'C41 and C42',
      'C41,C42',
      'request yesterday',
      'request 2026-11-29 chat',
      'escape Fix_Age',
      'escape ',
      'asked in chat',
      'global',
      'global ',
      'global a39',
      'Global A39',
      'global  A39',
      'globalA39',
      'global A39 B2',
      'global request 2026-11-29',
      'global escape fix-alert-age',
      'A39 global',
    ];
    const repo = makeRepo(t);
    const from = (slug, ...values) =>
      repo.change('src/glue.ts', task(slug, ...values.map((value) => `Ship-From: ${value}`)));
    const passed = good.map((value, i) => from(`good-${i}`, value));
    const failed = bad.map((value, i) => from(`bad-${i}`, value));
    failed.push(repo.change('src/glue.ts', task('folded', 'Ship-From: C41', '  and more')));
    const two = from('two', 'Acme1', 'asked in chat');
    const mine = message('Mine', 'Ship-Owner: urgent', 'Ship-From: Acme1');
    const owner = repo.change('src/glue.ts', mine);
    const r = repo.run(repo.boundary, 'HEAD');
    assert.equal(r.status, 1, r.out);
    for (const sha of passed) assert.deepEqual(problemLines(r, sha), [], short(sha));
    for (const sha of [...failed, owner]) {
      assert.deepEqual(problemLines(r, sha), [`${short(sha)} bad Ship-From`], short(sha));
    }
    const both = [`${short(two)} bad Ship-From`, `${short(two)} more than one Ship-From`];
    assert.deepEqual(problemLines(r, two), both);
    for (const text of ['Acme1', 'Shopco1', 'yesterday', 'Fix_Age', 'chat', 'and more', 'C41']) {
      assert.ok(!r.out.includes(text), `${text} printed:\n${r.out}`);
    }
  });
});

describe('a cherry-picked commit', () => {
  test('git cherry-pick -x keeps the trailers read, as git reads them', (t) => {
    const repo = makeRepo(t);
    repo.git(['branch', 'side']);
    const code = repo.change('src/glue.ts', closed('picked', 1, 'code-reviewer-light'));
    const doc = repo.change('docs/a.md', message('Docs', 'Ship-Task: doc-picked', 'Ship-Tier: 0'));
    repo.git(['checkout', '--quiet', 'side']);
    repo.git(['cherry-pick', '-x', code, doc]);
    passes(repo.run(repo.boundary, 'side'), 'pass: checked 2,');
    for (const rev of ['side~1', 'side']) {
      const text = repo.git(['show', '-s', '--format=%B', rev]);
      assert.match(text, /[^\n]\n\(cherry picked from commit [0-9a-f]{40}\)$/);
      const byGit = repo.git(['log', '-1', '--format=%(trailers:key=Ship-Task,valueonly)', rev]);
      assert.deepEqual(parseTrailers(text).get('Ship-Task'), [byGit]);
    }
  });

  test('another closing line, or a short sha, still rejects the paragraph', (t) => {
    const repo = makeRepo(t);
    const text = closed('picked', 1, 'code-reviewer-light');
    const notes = repo.change('src/glue.ts', `${text}\n(see notes)`);
    const shortSha = repo.change('src/glue.ts', `${text}\n(cherry picked from commit abc1234)`);
    const r = repo.run(repo.boundary, 'HEAD');
    for (const sha of [notes, shortSha]) {
      hasLine(r.out, `${short(sha)} Ship-Task outside the trailer paragraph`);
      hasLine(r.out, `${short(sha)} floor 1: no Ship-Task`);
    }
  });
});

describe('tasks in a range', () => {
  test('a chunk then a closing commit, same slug', (t) => {
    const repo = makeRepo(t);
    repo.change('packages/core/a.ts', chunk('feature'));
    repo.change('packages/core/a.ts', closed('feature'));
    passes(repo.run(repo.boundary, 'HEAD'), 'pass: checked 2,');
  });

  test('a chunk then an empty closing commit with the reviews', (t) => {
    const repo = makeRepo(t);
    repo.change('packages/core/a.ts', chunk('feature'));
    repo.commit(message('Close', 'Ship-Task: feature', 'Ship-Reviews: code-reviewer'));
    passes(repo.run(repo.boundary, 'HEAD'), 'pass: checked 2,');
  });

  test('a chunk with no closing commit: the task is open at the end of the push', (t) => {
    const repo = makeRepo(t);
    repo.change('packages/core/a.ts', chunk('feature'));
    fails(repo.run(repo.boundary, 'HEAD'), 'task feature open');
  });

  test('a reviewed task does not cover an unreviewed one pushed with it', (t) => {
    const repo = makeRepo(t);
    repo.change('packages/core/a.ts', chunk('first'));
    repo.change('packages/core/a.ts', closed('second'));
    const r = repo.run(repo.boundary, 'HEAD');
    fails(r, 'task first open');
    assert.ok(!r.out.includes('task second'), r.out);
  });

  test('a reviewer missing from the list is named', (t) => {
    const repo = makeRepo(t);
    repo.change('packages/core/a.ts', closed('feature', 2, 'someone-else'));
    fails(repo.run(repo.boundary, 'HEAD'), 'task feature missing code-reviewer');
  });

  test('every required reviewer must be listed', (t) => {
    const repo = makeRepo(t);
    repo.change('packages/core/a.ts', closed('feature', 3, 'code-reviewer'));
    fails(repo.run(repo.boundary, 'HEAD'), 'task feature missing triage');
    const ok = makeRepo(t);
    ok.change('packages/core/a.ts', closed('feature', 3, 'triage, code-reviewer'));
    passes(ok.run(ok.boundary, 'HEAD'), 'checked 1');
    const spaced = makeRepo(t);
    spaced.change('packages/core/a.ts', closed('feature', 3, 'triage code-reviewer'));
    passes(spaced.run(spaced.boundary, 'HEAD'), 'checked 1');
  });

  test('the highest tier of the task decides, not the last one', (t) => {
    const repo = makeRepo(t);
    repo.change('packages/core/a.ts', chunk('feature', 2));
    repo.change('src/glue.ts', closed('feature', 1, 'code-reviewer-light'));
    fails(repo.run(repo.boundary, 'HEAD'), 'task feature missing code-reviewer');
  });

  test('only the last commit of the task counts: code after a review reopens it', (t) => {
    const repo = makeRepo(t);
    repo.change('packages/core/a.ts', closed('feature'));
    repo.change('packages/core/a.ts', chunk('feature'));
    fails(repo.run(repo.boundary, 'HEAD'), 'task feature open');
  });

  test('tasks may interleave', (t) => {
    const repo = makeRepo(t);
    repo.change('packages/core/a.ts', chunk('one'));
    repo.change('packages/core/a.ts', closed('two'));
    repo.change('packages/core/a.ts', closed('one'));
    passes(repo.run(repo.boundary, 'HEAD'), 'pass: checked 3,');
  });

  test('a tier 0 task needs no reviews', (t) => {
    const repo = makeRepo(t);
    repo.change('docs/a.md', message('Docs', 'Ship-Task: words', 'Ship-Tier: 0'));
    passes(repo.run(repo.boundary, 'HEAD'), 'pass: checked 1,');
  });

  test('a mistake is red once: the fix in the next push passes', (t) => {
    const repo = makeRepo(t);
    repo.change('packages/core/a.ts', chunk('feature'));
    const firstPush = repo.git(['rev-parse', 'HEAD']);
    fails(repo.run(repo.boundary, firstPush), 'task feature open');
    repo.commit(message('Close', 'Ship-Task: feature', 'Ship-Reviews: code-reviewer'));
    passes(repo.run(firstPush, 'HEAD'), 'pass: checked 1,');
  });
});

describe('owner commits, reverts and merges', () => {
  test('Ship-Owner passes with a notice', (t) => {
    const repo = makeRepo(t);
    const sha = repo.change('packages/core/a.ts', message('Mine', 'Ship-Owner: urgent fix'));
    const r = repo.run(repo.boundary, 'HEAD');
    passes(r, 'owner 1');
    hasLine(r.out, `notice ${short(sha)} Ship-Owner: no review check on this commit`);
  });

  test('no automatic exemption: an owner commit with no trailer is red', (t) => {
    const repo = makeRepo(t);
    const sha = repo.change('packages/core/a.ts', 'Plain owner commit, no attribution');
    fails(repo.run(repo.boundary, 'HEAD'), `${short(sha)} trust path: no Ship-Tier`);
  });

  test('an attribution line is not what passes a commit', (t) => {
    const repo = makeRepo(t);
    const sha = repo.change('packages/core/a.ts', message('Attributed'));
    fails(repo.run(repo.boundary, 'HEAD'), `${short(sha)} trust path: no Ship-Tier`);
  });

  test('an empty Ship-Owner is no owner', (t) => {
    const repo = makeRepo(t);
    const sha = repo.change('packages/core/a.ts', message('Mine', 'Ship-Owner:'));
    fails(repo.run(repo.boundary, 'HEAD'), `${short(sha)} trust path: no Ship-Tier`);
  });

  test('an owner commit does not close a task', (t) => {
    const repo = makeRepo(t);
    repo.change('packages/core/a.ts', chunk('feature'));
    repo.change(
      'packages/core/a.ts',
      message('Mine', 'Ship-Owner: x', 'Ship-Task: feature', 'Ship-Reviews: code-reviewer'),
    );
    fails(repo.run(repo.boundary, 'HEAD'), 'task feature open');
  });

  test('a revert has no exemption', (t) => {
    const repo = makeRepo(t);
    const reviewed = repo.change('packages/core/a.ts', closed('feature'));
    const after = repo.git(['rev-parse', 'HEAD']);
    repo.git(['revert', '--no-edit', reviewed]);
    const revert = repo.git(['rev-parse', 'HEAD']);
    fails(repo.run(after, 'HEAD'), `${short(revert)} trust path: no Ship-Tier`);
  });

  test('a merge is not checked and is counted', (t) => {
    const repo = makeRepo(t);
    repo.git(['checkout', '--quiet', '-b', 'side']);
    repo.change('docs/b.md');
    repo.git(['checkout', '--quiet', 'main']);
    repo.git(['merge', '--quiet', '--no-ff', '-m', 'Merge side', 'side']);
    const r = repo.run(repo.boundary, 'HEAD');
    passes(r, 'merges 1 not checked');
    assert.match(r.out, /checked 0, older 0, exempt 0 \(gitlink\), exempt 1 \(tier 0\)/);
  });

  test('a merge parent is checked', (t) => {
    const repo = makeRepo(t);
    repo.git(['checkout', '--quiet', '-b', 'side']);
    const parent = repo.change('packages/core/a.ts');
    repo.git(['checkout', '--quiet', 'main']);
    repo.git(['merge', '--quiet', '--no-ff', '-m', 'Merge side', 'side']);
    fails(repo.run(repo.boundary, 'HEAD'), `${short(parent)} trust path: no Ship-Tier`);
  });
});

describe('--audit', () => {
  test('one open task, one why, one owner line; exit 0', (t) => {
    const repo = makeRepo(t);
    repo.change('packages/core/a.ts', chunk('never-closed'));
    repo.change(
      'src/glue.ts',
      message('Comment', 'Ship-Task: comment', 'Ship-Tier: 0', 'Ship-Tier-Why: comment only'),
    );
    repo.change('packages/core/a.ts', message('Mine', 'Ship-Owner: urgent'));
    const r = repo.run('--audit');
    passes(r, 'open 1, unclaimed 0, unreviewed 0, why 1, owner 1');
    hasLine(r.out, 'task never-closed open');
    assert.match(r.out, /audit: tasks 2,/);
  });

  test('a task closed in a later push is not open', (t) => {
    const repo = makeRepo(t);
    repo.change('packages/core/a.ts', chunk('feature'));
    repo.commit(message('Close', 'Ship-Task: feature', 'Ship-Reviews: code-reviewer'));
    passes(repo.run('--audit'), 'open 0, unclaimed 0, unreviewed 0, why 0, owner 0');
  });

  test('a task closed with the wrong reviewer is open, by its whole-history tier', (t) => {
    const repo = makeRepo(t);
    repo.change('packages/core/a.ts', chunk('feature'));
    repo.commit(message('Close', 'Ship-Task: feature', 'Ship-Reviews: code-reviewer-light'));
    const r = repo.run('--audit');
    passes(r, 'open 1,');
    hasLine(r.out, 'task feature missing code-reviewer');
  });

  test('reads only after the boundary', (t) => {
    const repo = makeRepo(t, { seed: false });
    repo.write('packages/core/a.ts');
    repo.commit(chunk('before-the-check'));
    repo.write('ops/process-check.json', `${JSON.stringify(CONFIG)}\n`);
    repo.commit('Add the config');
    passes(
      repo.run('--audit'),
      'audit: tasks 0, open 0, unclaimed 0, unreviewed 0, why 0, owner 0',
    );
  });

  test('a merge is not read, whatever its message says', (t) => {
    const repo = makeRepo(t);
    repo.git(['checkout', '--quiet', '-b', 'side']);
    repo.change('docs/b.md');
    repo.git(['checkout', '--quiet', 'main']);
    const text = message('Merge', 'Ship-Task: in-a-merge', 'Ship-Tier: 2', 'Ship-Tier-Why: x');
    repo.git(['merge', '--quiet', '--no-ff', '-m', text, 'side']);
    passes(
      repo.run('--audit'),
      'audit: tasks 0, open 0, unclaimed 0, unreviewed 0, why 0, owner 0',
    );
  });

  test('no config: says so, exit 0', (t) => {
    const repo = makeRepo(t, { seed: false });
    repo.commit('Seed');
    passes(repo.run('--audit'), 'audit: no config');
  });

  test('takes a revision', (t) => {
    const repo = makeRepo(t);
    repo.change('packages/core/a.ts', chunk('later'));
    passes(repo.run('--audit', repo.boundary), 'audit: tasks 0,');
  });

  test('a trust commit with no trailers is unclaimed, with its sha, once; exit 0', (t) => {
    const repo = makeRepo(t);
    const bare = repo.change('packages/core/a.ts');
    repo.change('src/glue.ts', closed('fine', 1, 'code-reviewer-light'));
    const low = repo.change('packages/core/a.ts', chunk('low', 1));
    const r = repo.run('--audit');
    passes(r, 'audit: tasks 2, open 1, unclaimed 2, unreviewed 2, why 0, owner 0');
    hasLine(r.out, `unclaimed 2: ${short(bare)} ${short(low)}`);
    hasLine(r.out, `unreviewed 2: ${short(bare)} ${short(low)}`);
  });

  test('no failure prints no unclaimed list', (t) => {
    const repo = makeRepo(t);
    repo.change('packages/core/a.ts', closed('fine'));
    const r = repo.run('--audit');
    passes(r, 'unclaimed 0');
    assert.ok(!r.out.includes('unclaimed 0:'), r.out);
    assert.ok(!r.out.includes('unreviewed 0:'), r.out);
  });
});

describe('--audit --reviewed', () => {
  // The file sits beside the checkout's own files and is never committed: the audit reads revisions.
  const auditWith = (repo, text) => {
    if (text !== undefined) writeFileSync(join(repo.dir, 'reviewed.txt'), text);
    return repo.run('--audit', '--reviewed', 'reviewed.txt');
  };

  test('prints unclaimed and unreviewed, with the shas not listed; exit 0', (t) => {
    const repo = makeRepo(t);
    const one = repo.change('packages/core/a.ts');
    const two = repo.change('packages/core/a.ts');
    const r = auditWith(repo, `${one}\n`);
    passes(r, 'unclaimed 2, unreviewed 1,');
    hasLine(r.out, `unclaimed 2: ${short(one)} ${short(two)}`);
    hasLine(r.out, `unreviewed 1: ${short(two)}`);
    assert.ok(!r.out.includes(`unreviewed 1: ${short(one)}`), r.out);
  });

  test('every sha listed: nothing open', (t) => {
    const repo = makeRepo(t);
    const one = repo.change('packages/core/a.ts');
    const two = repo.change('packages/core/a.ts');
    const r = auditWith(repo, `${one}\n${two}\n`);
    passes(r, 'unclaimed 2, unreviewed 0,');
    assert.ok(!r.out.includes('unreviewed 0:'), r.out);
  });

  test('a missing file, and an empty one, list nothing: every unclaimed sha counts', (t) => {
    const repo = makeRepo(t);
    repo.change('packages/core/a.ts');
    passes(repo.run('--audit', '--reviewed', 'absent.txt'), 'unclaimed 1, unreviewed 1,');
    passes(auditWith(repo, ''), 'unclaimed 1, unreviewed 1,');
    passes(auditWith(repo, '\n\n'), 'unclaimed 1, unreviewed 1,');
  });

  test('any sha length from 7, blank lines and a CRLF file read the same', (t) => {
    const repo = makeRepo(t);
    const one = repo.change('packages/core/a.ts');
    for (const line of [one, short(one), one.slice(0, 7)]) {
      passes(auditWith(repo, `\n${line}\r\n\n`), 'unreviewed 0,');
    }
  });

  test('a sha of another commit, or one that only shares a few digits, lists nothing', (t) => {
    const repo = makeRepo(t);
    const one = repo.change('packages/core/a.ts');
    const notAt = (i) => (one[i] === 'a' ? 'b' : 'a');
    passes(auditWith(repo, `${notAt(0).repeat(40)}\n`), 'unreviewed 1,');
    passes(auditWith(repo, `${one.slice(0, 7)}${notAt(7)}\n`), 'unreviewed 1,');
  });

  test('a line that is not a sha fails, naming the line, and is never skipped', (t) => {
    const repo = makeRepo(t);
    const one = repo.change('packages/core/a.ts');
    for (const [text, line] of [
      [`${one}\nnot a sha\n`, 2],
      [`abc123\n`, 1],
      [`${one.toUpperCase()}\n`, 1],
      [`${one} looked at it\n`, 1],
      [`${'a'.repeat(41)}\n`, 1],
    ]) {
      const r = auditWith(repo, text);
      assert.equal(r.status, 1, text);
      assert.match(
        r.out,
        new RegExp(`^fail: reviewed\\.txt: line ${line} is not a sha$`, 'm'),
        text,
      );
    }
  });

  test('a path that cannot be read fails', (t) => {
    const repo = makeRepo(t);
    repo.change('packages/core/a.ts');
    const r = repo.run('--audit', '--reviewed', 'packages');
    assert.equal(r.status, 1, r.out);
    assert.match(r.out, /^fail: packages: could not be read$/m);
  });

  test('takes a revision on either side of the flag', (t) => {
    const repo = makeRepo(t);
    const one = repo.change('packages/core/a.ts');
    repo.change('packages/core/a.ts');
    passes(repo.run('--audit', '--reviewed', 'absent.txt', one), 'unclaimed 1, unreviewed 1,');
    passes(repo.run('--audit', one, '--reviewed', 'absent.txt'), 'unclaimed 1, unreviewed 1,');
  });

  test('a push check takes no such flag, and the audit needs no file', (t) => {
    const repo = makeRepo(t);
    repo.change('packages/core/a.ts');
    assert.equal(repo.run(ZEROS, '--reviewed', 'x').status, 2);
    passes(repo.run('--audit'), 'unclaimed 1, unreviewed 1,');
  });

  test('a new unreviewed commit plus a config change: a count would not move, the shas do', (t) => {
    const repo = makeRepo(t);
    const old = repo.change('src/glue.ts', chunk('old-low', 0));
    passes(auditWith(repo, `${old}\n`), 'unclaimed 1, unreviewed 0,');
    // The config stops failing the old commit, and a new one fails: still one unclaimed.
    const relaxed = { ...CONFIG, tier0: [...CONFIG.tier0, 'src/'] };
    repo.write('ops/process-check.json', `${JSON.stringify(relaxed)}\n`);
    repo.commit(closed('relax'));
    const fresh = repo.change('packages/core/b.ts');
    const r = auditWith(repo);
    passes(r, 'unclaimed 1, unreviewed 1,');
    hasLine(r.out, `unclaimed 1: ${short(fresh)}`);
    hasLine(r.out, `unreviewed 1: ${short(fresh)}`);
  });

  test('a config tightening makes a reviewed task read unclaimed, until it is looked at', (t) => {
    const repo = makeRepo(t);
    const done = repo.change('src/glue.ts', closed('fine', 1, 'code-reviewer-light'));
    passes(auditWith(repo, ''), 'unclaimed 0, unreviewed 0,');
    const tighter = { ...CONFIG, tier2: [...CONFIG.tier2, 'src/'] };
    repo.write('ops/process-check.json', `${JSON.stringify(tighter)}\n`);
    repo.commit(closed('tighten'));
    const before = auditWith(repo);
    passes(before, 'unclaimed 1, unreviewed 1,');
    hasLine(before.out, `unreviewed 1: ${short(done)}`);
    passes(auditWith(repo, `${done}\n`), 'unclaimed 1, unreviewed 0,');
  });
});

describe('a push that changes the config', () => {
  const edited = (over) => `${JSON.stringify({ ...CONFIG, ...over })}\n`;

  test('emptying a reviewer list fails by the rules from before the push', (t) => {
    const repo = makeRepo(t);
    const before = repo.git(['rev-parse', 'HEAD']);
    repo.write('ops/process-check.json', edited({ reviews: { ...CONFIG.reviews, 2: [] } }));
    const weakened = repo.commit(chunk('weaken'));
    const r = repo.run(before, 'HEAD');
    fails(r, 'task weaken open (by the config before this push)');
    hasLine(
      r.out,
      'notice this push changes the config: judged by both, a failure of either fails',
    );
    // The new rules alone pass it, which is the hole. Red once: the next push starts from them.
    passes(repo.run(weakened, 'HEAD'), 'checked 0');
    repo.change('packages/core/a.ts', chunk('next'));
    passes(repo.run(weakened, 'HEAD'), 'checked 1');
  });

  test('moving a trust path to tier 0 fails by the rules from before the push', (t) => {
    const repo = makeRepo(t);
    const before = repo.git(['rev-parse', 'HEAD']);
    repo.write('ops/process-check.json', edited({ tier0: [...CONFIG.tier0, 'packages/core/'] }));
    repo.commit(closed('reword'));
    const trust = repo.change('packages/core/a.ts');
    const r = repo.run(before, 'HEAD');
    fails(r, `${short(trust)} trust path: no Ship-Tier (by the config before this push)`);
    fails(r, `${short(trust)} trust path: no Ship-Task (by the config before this push)`);
  });

  test('a rule the push adds counts too, with no suffix', (t) => {
    const repo = makeRepo(t);
    const before = repo.git(['rev-parse', 'HEAD']);
    repo.write(
      'ops/process-check.json',
      edited({ reviews: { ...CONFIG.reviews, 2: ['code-reviewer', 'triage'] } }),
    );
    repo.commit(closed('tighten'));
    fails(repo.run(before, 'HEAD'), 'task tighten missing triage');
  });

  test('a failure under both rules prints once, with no suffix', (t) => {
    const repo = makeRepo(t);
    const before = repo.git(['rev-parse', 'HEAD']);
    repo.write('ops/process-check.json', edited({ tier2New: [] }));
    const bare = repo.commit('No trailers');
    const r = repo.run(before, 'HEAD');
    fails(r, `${short(bare)} trust path: no Ship-Tier`);
    assert.equal(r.out.split(`${short(bare)} trust path: no Ship-Tier`).length, 2, r.out);
  });

  test('passes when both rules pass, and says it read both', (t) => {
    const repo = makeRepo(t);
    const before = repo.git(['rev-parse', 'HEAD']);
    repo.write('ops/process-check.json', edited({ tier2New: [] }));
    repo.commit(closed('harmless'));
    const r = repo.run(before, 'HEAD');
    passes(r, 'checked 1');
    hasLine(
      r.out,
      'notice this push changes the config: judged by both, a failure of either fails',
    );
  });

  test('in CI, the config before the push honors notFetched too', (t) => {
    const repo = makeRepo(t);
    const before = repo.git(['rev-parse', 'HEAD']);
    repo.write('ops/process-check.json', edited({ tier2New: [] }));
    repo.commit(closed('harmless'));
    bump(repo, 'a'.repeat(40));
    const sha = repo.commit('Bump');
    const r = repo.ci(before, 'HEAD');
    passes(r, 'not fetched 1');
    hasLine(r.out, `notice ${short(sha)} private: submodule not fetched, files not counted`);
    // By hand both configs fail it, so the line prints once, with no suffix.
    fails(repo.run(before, 'HEAD'), `${short(sha)} submodule not fetched: private`);
  });

  test('an unchanged config is read once: no notice', (t) => {
    const repo = makeRepo(t);
    const before = repo.git(['rev-parse', 'HEAD']);
    repo.change('packages/core/a.ts', closed('plain'));
    const r = repo.run(before, 'HEAD');
    passes(r, 'checked 1');
    assert.ok(!r.out.includes('judged by both'), r.out);
  });

  test('no config before the push: the new rules alone, no notice', (t) => {
    const repo = makeRepo(t);
    const r = repo.run(`${repo.boundary}~1`, repo.boundary);
    passes(r, 'checked 0');
    assert.ok(!r.out.includes('judged by both'), r.out);
    assert.ok(!repo.run(ZEROS, 'HEAD').out.includes('judged by both'));
  });

  test('a config before the push that it cannot use fails, naming which', (t) => {
    const repo = makeRepo(t);
    repo.write('ops/process-check.json', 'not json\n');
    const broken = repo.commit(closed('break'));
    repo.write('ops/process-check.json', `${JSON.stringify(CONFIG)}\n`);
    repo.commit(closed('repair'));
    fails(repo.run(broken, 'HEAD'), 'fail: ops/process-check.json before this push: not JSON');
  });
});

describe('the failure message', () => {
  test('says what to do with a commit that has no task to close', (t) => {
    const repo = makeRepo(t);
    const before = repo.git(['rev-parse', 'HEAD']);
    repo.change('packages/core/a.ts');
    const r = repo.run(before, 'HEAD');
    assert.equal(r.status, 1, r.out);
    const text = r.out.replace(/\s+/g, ' ');
    // The server's side is the docs': whether a red run holds it depends on its update script.
    assert.ok(text.includes('also for what a red run does to the server'), r.out);
    assert.ok(!/hold back/.test(text), r.out);
    assert.ok(text.includes('A commit with no Ship-Task has no task to close'), r.out);
    assert.ok(text.includes('--audit lists it as unclaimed'), r.out);
  });
});

describe('config', () => {
  test('notFetched maps plain submodule paths to reasons, or fails the run', () => {
    for (const notFetched of [
      [],
      'private',
      { 'private/*': 'x' },
      { 'a/../b': 'x' },
      { './a': 'x' },
      { 'a/': 'x' },
      { '/a': 'x' },
      { private: '' },
      { private: ' ' },
      { private: 1 },
      null,
    ]) {
      assert.throws(() => parseConfig(JSON.stringify({ ...CONFIG, notFetched })), /notFetched/);
    }
    const parsed = (value) => parseConfig(JSON.stringify({ ...CONFIG, notFetched: value }));
    assert.deepEqual(parsed(undefined).notFetched, {});
    assert.deepEqual(parsed({ 'a/b.c': 'x' }).notFetched, { 'a/b.c': 'x' });
  });

  test('a config it cannot use fails the run', (t) => {
    const broken = [
      'not json',
      'null',
      '[]',
      JSON.stringify({ ...CONFIG, tier2: 'packages/core/' }),
      JSON.stringify({ ...CONFIG, tier0: undefined }),
      JSON.stringify({ ...CONFIG, tier2New: [1] }),
      JSON.stringify({ ...CONFIG, reviews: undefined }),
      JSON.stringify({ ...CONFIG, reviews: { 0: [], 1: [], 2: [] } }),
      JSON.stringify({ ...CONFIG, reviews: { ...CONFIG.reviews, 2: ['Bad Name'] } }),
      JSON.stringify({ ...CONFIG, profileBullets: [] }),
      JSON.stringify({ ...CONFIG, tier2: ['packages/{core,db}/'] }),
    ];
    for (const text of broken) {
      assert.throws(() => parseConfig(text));
    }
    const repo = makeRepo(t);
    repo.write('ops/process-check.json', 'not json\n');
    repo.commit(closed('break-config'));
    const r = repo.run(repo.boundary, 'HEAD');
    assert.equal(r.status, 1);
    assert.match(r.out, /^fail: ops\/process-check\.json: not JSON/m);
  });

  test('the config is read from the commit, not the working tree', (t) => {
    const repo = makeRepo(t);
    const sha = repo.change('packages/core/a.ts');
    writeFileSync(
      join(repo.dir, 'ops/process-check.json'),
      JSON.stringify({ ...CONFIG, tier2: [] }),
    );
    fails(repo.run(repo.boundary, 'HEAD'), `${short(sha)} trust path: no Ship-Tier`);
  });

  test('patterns', () => {
    const cases = [
      ['packages/core/', 'packages/core/a.ts', true],
      ['packages/core/', 'packages/core/deep/a.ts', true],
      ['packages/core/', 'packages/core', false],
      ['packages/core/', 'packages/core-extra/a.ts', false],
      ['packages/core/', 'other/packages/core/a.ts', false],
      ['ops/deploy.sh', 'ops/deploy.sh', true],
      ['ops/deploy.sh', 'ops/deployXsh', false],
      ['ops/deploy.sh', 'ops/deploy.sh.bak', false],
      ['ops/*.sh', 'ops/deploy.sh', true],
      ['ops/*.sh', 'ops/sub/deploy.sh', false],
      ['ops/?.sh', 'ops/a.sh', true],
      ['ops/?.sh', 'ops/ab.sh', false],
      ['**/*.md', 'README.md', true],
      ['**/*.md', 'a/b/c.md', true],
      ['**/*.md', 'a/b/c.mdx', false],
      ['**/*.test.*', 'packages/core/a.test.ts', true],
      ['apps/**/page.*', 'apps/page.tsx', true],
      ['apps/**/page.*', 'apps/web/src/app/x/page.tsx', true],
      ['apps/**/page.*', 'apps/web/src/app/x/subpage.tsx', false],
      ['.github/workflows/', '.github/workflows/ci.yml', true],
      ['.github/workflows/', 'xgithub/workflows/ci.yml', false],
      ['a/**', 'a/b/c', true],
      ['a+b/', 'a+b/c', true],
      ['a+b/', 'aab/c', false],
    ];
    for (const [pattern, path, expected] of cases) {
      assert.equal(globToRegExp(pattern).test(path), expected, `${pattern} on ${path}`);
    }
    for (const bad of ['', '/abs', './rel', 'a/[bc]/', 'a/{b,c}', '!a', 'a**/b', 'a\\b', 5]) {
      assert.throws(() => globToRegExp(bad), /bad pattern/, String(bad));
    }
  });
});

describe('the config agrees with the profile', () => {
  const profile = (paths) => `# Agent profile

## Trust territory (Tier 2)

Areas: where a mistake is silent.

Paths (a changed file here makes the change Tier 2):
${paths}

## Domain checklist

- Not a path bullet.
`;
  const base = {
    tier2: ['packages/core/', 'ops/deploy.sh'],
    tier2New: [],
    profileBullets: {
      '`packages/core/`': { patterns: ['packages/core/'] },
      '`ops/deploy.sh`': { patterns: ['ops/deploy.sh'] },
    },
  };
  const text = profile('- `packages/core/`\n- `ops/deploy.sh`');

  test('agreeing files have no problems', () => {
    assert.deepEqual(agreementProblems(base, text), []);
  });

  test('a new bullet with no entry is a problem', () => {
    const problems = agreementProblems(
      base,
      profile('- `packages/core/`\n- `ops/deploy.sh`\n- any page'),
    );
    assert.deepEqual(problems, ['bullet with no profileBullets entry: any page']);
  });

  test('a reworded bullet is a problem both ways', () => {
    const problems = agreementProblems(base, profile('- `packages/core/`\n- the deploy script'));
    assert.ok(problems.includes('bullet with no profileBullets entry: the deploy script'));
    assert.ok(problems.includes('entry that is no longer a bullet: `ops/deploy.sh`'));
  });

  test('a pattern that belongs to no bullet is a problem', () => {
    const config = { ...base, tier2: [...base.tier2, 'secret/'] };
    assert.deepEqual(agreementProblems(config, text), [
      'pattern that belongs to no bullet: secret/',
    ]);
  });

  test('a tier2New pattern belongs to a bullet too', () => {
    const config = { ...base, tier2New: ['apps/**/page.*'] };
    assert.deepEqual(agreementProblems(config, text), [
      'pattern that belongs to no bullet: apps/**/page.*',
    ]);
  });

  test('a bullet naming a pattern nothing enforces is a problem', () => {
    const config = { ...base, tier2: ['packages/core/'] };
    assert.deepEqual(agreementProblems(config, text), [
      'bullet pattern not enforced: ops/deploy.sh',
    ]);
  });

  test('a bullet may give a reason instead of patterns; an entry with neither is a problem', () => {
    const paths = profile('- `packages/core/`\n- `ops/deploy.sh`\n- `private/` code');
    const withReason = {
      ...base,
      profileBullets: {
        ...base.profileBullets,
        '`private/` code': { reason: 'not visible to CI' },
      },
    };
    assert.deepEqual(agreementProblems(withReason, paths), []);
    for (const entry of [{}, { reason: '  ' }, { patterns: [] }, null, 'text']) {
      const config = {
        ...base,
        profileBullets: { ...base.profileBullets, '`private/` code': entry },
      };
      assert.deepEqual(agreementProblems(config, paths), [
        'entry with neither patterns nor a reason: `private/` code',
      ]);
    }
  });

  test('a profile with no Paths list is a problem, not a pass', () => {
    const empty = { ...base, tier2: [], profileBullets: {} };
    for (const body of [
      '# Agent profile\n',
      '## Trust territory\n\nAreas: x\n\n## Next\n\nPaths:\n- `a`\n',
    ]) {
      assert.deepEqual(agreementProblems(empty, body), [
        'no trust-territory Paths list in the profile',
      ]);
    }
  });

  test('bullets: a blank line after the Paths line, wrapped bullets, normalized spaces', () => {
    const body = `## Trust territory (Tier 2)

Areas: x.

Paths (a changed file here makes
the change Tier 2):

- \`a/\`,   \`b/\`
- \`c.sh\`, \`d.sh\`,
  \`e.sh\`

Some later paragraph.

- Not a path bullet.
`;
    assert.deepEqual(profilePathBullets(body), ['`a/`, `b/`', '`c.sh`, `d.sh`, `e.sh`']);
    const config = {
      tier2: [],
      tier2New: [],
      profileBullets: {
        '`a/`, `b/`': { reason: 'x' },
        '`c.sh`,   `d.sh`,\n `e.sh`': { reason: 'x' },
      },
    };
    assert.deepEqual(agreementProblems(config, body), []);
  });

  test('this repo: the config parses and agrees with docs/agents.md', () => {
    const config = parseConfig(readFileSync(join(OPS, 'process-check.json'), 'utf8'));
    const problems = agreementProblems(config, readFileSync(join(ROOT, 'docs/agents.md'), 'utf8'));
    assert.deepEqual(problems, []);
  });

  test('this repo: the process files and the CI workflows are on trust paths', () => {
    const config = parseConfig(readFileSync(join(OPS, 'process-check.json'), 'utf8'));
    const floor = (path, status) => floorOf([{ path, status }], config.matchers);
    for (const path of [
      '.github/workflows/process.yml',
      '.github/workflows/ci.yml',
      // A workflow with `.test.` in its name is still a workflow: tier0 names test extensions only.
      '.github/workflows/x.test.yml',
      'ops/process-check.mjs',
      'ops/process-check.json',
      'ops/ci-status.sh',
      // The tests that guard the check and the gates: changed or deleted, never Tier 0.
      'ops/process-check.test.mjs',
      'ops/ci-status.test.mjs',
      'ops/update-server.sh',
      'ops/update-server.test.mjs',
    ]) {
      for (const status of ['A', 'M', 'D']) assert.equal(floor(path, status), 2, `${path} ${status}`);
    }
    // Tests elsewhere stay Tier 0, on trust paths too.
    for (const path of ['packages/core/a.test.ts', 'apps/web/a.test.tsx', 'ops/other.test.mjs']) {
      assert.equal(floor(path, 'M'), 0, path);
    }
  });

  // What limits a Claude session never floors below Tier 2 (W84): the sandbox switch and the deny
  // list (settings), hook scripts, MCP servers, and the rules every session follows.
  test('this repo: what limits a Claude session is on trust paths', () => {
    const config = parseConfig(readFileSync(join(OPS, 'process-check.json'), 'utf8'));
    const floor = (path, status) => floorOf([{ path, status }], config.matchers);
    for (const path of [
      '.claude/settings.json',
      '.claude/settings.local.json',
      '.claude/hooks/no-push.py',
      '.claude/hooks/lib/guard.sh',
      // A symlinked hooks folder is one file at the folder's own path.
      '.claude/hooks',
      '.mcp.json',
      // Markdown all, so `**/*.md` matches them: an entry naming one file beats tier0 (W66).
      'CLAUDE.md',
      '.claude/CLAUDE.md',
      // The rules file CLAUDE.md names, in the private submodule: judged where it is checked out.
      'private/ops/claude-rules.md',
    ]) {
      for (const status of ['A', 'M', 'D']) assert.equal(floor(path, status), 2, `${path} ${status}`);
    }
    // A project's agent file of the same name replaces a shared reviewer: editing it changes the
    // review itself. So each reviewer the config requires has its file named here.
    const reviewers = new Set(Object.values(config.reviews).flat());
    assert.ok(reviewers.size > 0, 'no reviewer in reviews');
    for (const name of reviewers) {
      for (const status of ['A', 'M', 'D']) {
        assert.equal(floor(`.claude/agents/${name}.md`, status), 2, `${name} ${status}`);
      }
    }
    // A doc elsewhere stays Tier 0, in the private submodule too.
    const docs = ['README.md', 'docs/setup.md', 'private/ops/notes.md', 'ops/claude-rules.md'];
    for (const path of docs) assert.equal(floor(path, 'M'), 0, path);
    // Everything Claude Code loads floors at 2 (W87): `.claude/` docs and tests too, and a CLAUDE.md
    // or CLAUDE.local.md at any depth, though `**/*.md` and the test globs match them.
    for (const path of ['.claude/hooks/README.md', '.claude/commands/x.md', '.claude/skills/a/SKILL.md',
      '.claude/rules/r.md', '.claude/agents/other.md', '.claude/hooks/guard.test.mjs', 'apps/web/CLAUDE.md',
      'CLAUDE.local.md', 'packages/x/CLAUDE.local.md', '.mcp.json', 'apps/web/.claude/skills/x/SKILL.md',
      'collectors/.claude/agents/a.md', 'apps/web/.claude/settings.json', 'apps/web/.mcp.json', '.claude',
      'apps/web/.claude']) {
      for (const status of ['A', 'M', 'D']) assert.equal(floor(path, status), 2, `${path} ${status}`);
    }
    // Names that only look alike stay docs or tests.
    for (const path of ['README.md', 'docs/x.md', 'a.test.ts', 'docs/CLAUDE.md.bak.md', 'x.claude/a.md', 'NOTCLAUDE.md',
      'apps/x.claude/a.md', 'docs/mcp.json.md']) {
      assert.equal(floor(path, 'M'), 0, path);
    }
  });

  test('a file Claude Code loads is never Tier 0, whatever the config says (W87)', () => {
    const config = parseConfig(JSON.stringify({ tier2: [], tier2New: [], tier0: ['**'], notFetched: {}, reviews: { 0: [], 1: [], 2: [], 3: [] }, profileBullets: {} }));
    const floor = (path) => floorOf([{ path, status: 'M' }], config.matchers);
    for (const path of ['.claude/x.md', '.claude/settings.json', 'CLAUDE.md', 'a/b/CLAUDE.local.md', '.mcp.json',
      'apps/web/.claude/x.md', 'apps/web/.mcp.json', '.claude', 'docs/.claude']) assert.equal(floor(path), 1, path);
    for (const path of ['README.md', 'src/a.ts', 'a.mcp.json', 'x.claude/a.md', 'NOTCLAUDE.md']) assert.equal(floor(path), 0, path);
  });

  test("this repo's config, by hand: a rules edit, at the root or in the submodule, fails", (t) => {
    const template = JSON.parse(readFileSync(join(OPS, 'process-check.json'), 'utf8'));
    const repo = makeRepo(t, { config: template });
    repo.write('CLAUDE.md');
    repo.commit(closed('add-rules'));
    const root = repo.change('CLAUDE.md');
    fails(repo.run(repo.boundary, 'HEAD'), `${short(root)} trust path: no Ship-Tier`);
    const files = ['ops/claude-rules.md', 'ops/notes.md'];
    const plugin = addSubmodule(repo, 'private', files, { name: 'private' });
    const notes = plugin.change(({ put }) => put('ops/notes.md', 'changed\n'));
    passes(repo.run(plugin.added, 'HEAD'), 'exempt 0 (gitlink), exempt 1 (tier 0)');
    const rules = plugin.change(({ put }) => put('ops/claude-rules.md', 'changed\n'));
    fails(repo.run(notes, 'HEAD'), `${short(rules)} trust path: no Ship-Tier`);
  });
});

describe('the workflow and the gate agree', () => {
  /** Job ids and whether any job sets `name:`, read by indent: no YAML parser here. */
  function readJobs(yaml) {
    const lines = yaml.split('\n');
    const start = lines.indexOf('jobs:');
    assert.notEqual(start, -1, 'no jobs: key');
    const ids = [];
    const names = [];
    for (const line of lines.slice(start + 1)) {
      if (/^\S/.test(line)) break;
      const id = /^ {2}([A-Za-z0-9_-]+):\s*$/.exec(line);
      if (id) ids.push(id[1]);
      const name = /^ {4}name:\s*(.*)$/.exec(line);
      if (name) names.push(name[1]);
    }
    return { ids, names };
  }
  const workflow = readFileSync(join(ROOT, '.github/workflows/process.yml'), 'utf8');
  const status = readFileSync(join(OPS, 'ci-status.sh'), 'utf8');

  test('the job id in the workflow is the name the gate drops', () => {
    const dropped = /const PROCESS_JOB = "([^"]+)";/.exec(status);
    assert.ok(dropped, 'ops/ci-status.sh names no process job');
    const { ids, names } = readJobs(workflow);
    assert.deepEqual(ids, [dropped[1]]);
    // A `name:` would rename the check run, and the gate would count it.
    assert.deepEqual(names, []);
  });

  test('push to main only, the whole history, tests and the range check both run', () => {
    assert.match(workflow, /^on:\n {2}push:\n {4}branches: \[main\]\n\n/m);
    assert.ok(!workflow.includes('pull_request'));
    assert.match(workflow, /fetch-depth: 0/);
    assert.match(workflow, /run: node --test ops\/process-check\.test\.mjs$/m);
    assert.match(workflow, /BEFORE: \$\{\{ github\.event\.before \}\}/);
    assert.match(workflow, /AFTER: \$\{\{ github\.sha \}\}/);
    assert.match(workflow, /run: node ops\/process-check\.mjs "\$BEFORE" "\$AFTER"$/m);
    assert.ok(!workflow.includes('continue-on-error'));
  });
});
