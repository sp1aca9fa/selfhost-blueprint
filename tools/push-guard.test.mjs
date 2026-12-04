// Tests for the push lines in claude/commands/wrap.md step 6 (W69, W85): the three forms are read from
// the doc itself; each calls tools/git-guard.sh with --push, here with GITGUARD_ECHO=1 so a push prints
// `PUSHED <dir>` in place of pushing. Each line runs with sh in throwaway repos under the scratch folder,
// HOME there too (its .claude/settings.json holds the sandbox denyWrite list the guard reads). A line
// must pass a plain repo, a nested repo with its own .git, a submodule with an embedded .git folder
// (Saku's layout: name `plugins` at path `private`) and one with a .git file (also with name != path),
// each with its git folder protected (commondir "." and on the deny list), and stop wherever git would
// use another repo's folder or the repo is not protected. A stop prints NOT PUSHED, a stopped submodule
// keeps its parent from pushing, and the owner's shell stays where it was.
//   node --test tools/push-guard.test.mjs

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { after, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const TOOL = join(REPO, 'tools/git-guard.sh');
const DOC = readFileSync(join(REPO, 'claude/commands/wrap.md'), 'utf8');
const scratch = realpathSync(mkdtempSync(join(tmpdir(), 'push-guard-test-')));
after(() => rmSync(scratch, { recursive: true, force: true }));

// No GIT_* from the caller; git config from the scratch HOME only.
const base = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('GIT_')));
writeFileSync(join(scratch, '.gitconfig'), '[user]\n\tname = t\n\temail = t@t\n[init]\n\tdefaultBranch = main\n'
  + '[protocol "file"]\n\tallow = always\n[commit]\n\tgpgsign = false\n');
const env = { ...base, HOME: scratch, GIT_CONFIG_NOSYSTEM: '1' }; // setup only
const lineEnv = { ...base, HOME: scratch, GITGUARD_ECHO: '1' }; // the owner's shell
const deny = new Set();
const writeSettings = () => {
  mkdirSync(join(scratch, '.claude'), { recursive: true });
  // Both lists, as the live settings hold them: denyWrite in ~ form, the Edit twin (a folder's as /**).
  const tilde = (p) => p.replace(scratch, '~');
  writeFileSync(join(scratch, '.claude/settings.json'), JSON.stringify({
    sandbox: { filesystem: { denyWrite: [...deny].map(tilde) } },
    permissions: { deny: [...deny].map((p) => `Edit(${tilde(p)}${p.endsWith('/hooks') ? '/**' : ''})`) },
  }));
};
writeSettings();

const git = (dir, ...args) => {
  const r = spawnSync('git', ['-C', dir, ...args], { encoding: 'utf8', env });
  assert.equal(r.status, 0, `git ${args.join(' ')}: ${r.stderr}`);
  return r.stdout;
};

// The three documented forms: one code span each, every one through the guard with --push.
const GUARD = '~/code/sp1aca9fa/selfhost-blueprint-base/tools/git-guard.sh';
const STOP = ' || echo "NOT PUSHED from <repo>: tell Claude"';
const span = (start) => {
  const found = [...DOC.matchAll(/`([^`\n]+)`/g)].map((m) => m[1]).filter((s) => s.startsWith(start));
  assert.equal(found.length, 1, `wrap.md has one push line starting ${start}`);
  assert.ok(found[0].endsWith(STOP), `${found[0]} ends with${STOP}`);
  assert.ok(!/git push/.test(found[0]), `${found[0]}: the push runs inside the guard`);
  assert.equal(found[0].split(GUARD).length - 1, found[0].split(' --push').length - 1, `every guard call in ${found[0]} pushes`);
  return found[0].replaceAll(GUARD, `/bin/bash '${TOOL}'`);
};
const ONE = span(`${GUARD} <repo> --push`);
const PAIR_DIR = span(`${GUARD} <repo>/<sub> --push &&`);
const PAIR_FILE = span(`${GUARD} <repo>/<sub> <repo> --push`);

// Runs a line from the scratch folder: the folders it pushed from, and whether it printed NOT PUSHED;
// nothing else may be printed but the guard's own lines.
const run = (form, repo, { sub = 'sub', extra = {} } = {}) => {
  const cmd = form.replaceAll('<repo>', `'${repo}'`).replaceAll('<sub>', sub);
  const r = spawnSync('sh', ['-c', cmd], { cwd: scratch, encoding: 'utf8', env: { ...lineEnv, ...extra } });
  const lines = r.stdout.split('\n').filter((l) => l && !l.startsWith('git-guard: '));
  const pushed = lines.filter((l) => l.startsWith('PUSHED ')).map((l) => l.slice('PUSHED '.length));
  const stopped = lines.filter((l) => l.startsWith('NOT PUSHED from '));
  assert.equal(pushed.length + stopped.length, lines.length, `${cmd}: ${r.stdout}${r.stderr}`);
  return { pushed, stopped: stopped.length > 0, out: r.stdout };
};
const passes = (r, ...dirs) => assert.deepEqual({ pushed: r.pushed, stopped: r.stopped }, { pushed: dirs, stopped: false }, r.out);
const stops = (r, ...dirs) => assert.deepEqual({ pushed: r.pushed, stopped: r.stopped }, { pushed: dirs, stopped: true }, r.out);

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
const denyPath = (p) => { deny.add(p); writeSettings(); };
// A protected git folder: commondir "." and on the sandbox deny list (what the user settings hold).
const protect = (gitDir) => { writeFileSync(join(gitDir, 'commondir'), '.\n'); denyPath(join(gitDir, 'commondir')); };
const bare = () => {
  const dir = join(fresh(), 'other.git');
  git(dirname(dir), 'init', '-q', '--bare', dir);
  return dir;
};
// A parent repo with a depth-1 submodule at `path` named `name`, its .git a file (git's default) or
// an embedded folder (Saku's `private/`), every git folder protected as the live settings do.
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
  if (!embedded) for (const p of [join(top, path, '.git'), join(subGit, 'config'), join(subGit, 'hooks')]) denyPath(p);
  return top;
};
const plain = () => { const a = repo(fresh()); protect(join(a, '.git')); return a; };

describe('push line passes', () => {
  it('a plain protected repo', () => {
    const a = plain();
    passes(run(ONE, a), a);
  });

  it('a nested protected repo with its own .git, and the repo around it', () => {
    const outer = plain();
    const inner = join(outer, 'private');
    mkdirSync(inner);
    repo(inner);
    protect(join(inner, '.git'));
    passes(run(ONE, inner), inner);
    passes(run(ONE, outer), outer);
  });

  it('a submodule with a .git file, then its parent; also with a name that is not its path', () => {
    const top = withSub();
    passes(run(PAIR_FILE, top), join(top, 'sub'), top);
    const tora = withSub({ path: 'collectors', name: 'ops' });
    passes(run(PAIR_FILE, tora, { sub: 'collectors' }), join(tora, 'collectors'), tora);
  });

  it("Saku's layout: an embedded .git folder, name plugins at path private", () => {
    const top = withSub({ path: 'private', name: 'plugins', embedded: true });
    passes(run(PAIR_DIR, top, { sub: 'private' }), join(top, 'private'), top);
  });

  it("each line leaves the owner's shell where it was", () => {
    for (const [form, dir] of [[ONE, plain()], [PAIR_FILE, withSub()], [PAIR_DIR, withSub({ embedded: true })], [ONE, join(scratch, 'none')]]) {
      const cmd = `${form.replaceAll('<repo>', `'${dir}'`).replaceAll('<sub>', 'sub')}; echo "AT $(pwd -P)"`;
      const r = spawnSync('sh', ['-c', cmd], { cwd: scratch, encoding: 'utf8', env: lineEnv });
      assert.equal(r.stdout.trim().split('\n').at(-1), `AT ${scratch}`, `${cmd}: ${r.stdout}${r.stderr}`);
    }
  });
});

describe('GIT_* in the shell', () => {
  it('is dropped, not obeyed: a GIT_DIR naming another repo still pushes the checked one', () => {
    const a = plain();
    const other = plain();
    passes(run(ONE, a, { extra: { GIT_DIR: join(other, '.git'), GIT_ASKPASS: '/bin/false' } }), a);
  });
});

describe('push line stops', () => {
  it('a repo whose git folder is not protected: no commondir, or not on the deny list', () => {
    const a = repo(fresh());
    stops(run(ONE, a));
    writeFileSync(join(a, '.git/commondir'), '.\n');
    stops(run(ONE, a));
  });

  it('a link in the folder path', () => {
    const a = plain();
    const link = join(fresh(), 'link');
    symlinkSync(a, link);
    stops(run(ONE, link));
  });

  it('a planted json.py in the current folder is never imported', () => {
    const a = plain();
    writeFileSync(join(scratch, 'json.py'), 'raise SystemExit("PLANTED")\n');
    try { passes(run(ONE, a), a); } finally { rmSync(join(scratch, 'json.py')); }
  });

  it('(a) a nested repo whose .git lost its HEAD: git would walk up to the repo around it', () => {
    const outer = plain();
    const inner = join(outer, 'private');
    mkdirSync(inner);
    repo(inner);
    protect(join(inner, '.git'));
    unlinkSync(join(inner, '.git/HEAD'));
    stops(run(ONE, inner));
  });

  it('a stopped submodule prints NOT PUSHED and its parent is not pushed', () => {
    const top = withSub();
    unlinkSync(join(top, 'sub/.git'));
    stops(run(PAIR_FILE, top));
    const saku = withSub({ path: 'private', name: 'plugins', embedded: true });
    unlinkSync(join(saku, 'private/.git/HEAD'));
    stops(run(PAIR_DIR, saku, { sub: 'private' }));
  });

  it('the wrong form for the layout stops', () => {
    const saku = withSub({ path: 'private', name: 'plugins', embedded: true });
    stops(run(PAIR_FILE, saku, { sub: 'private' }));
    const tora = withSub({ path: 'collectors', name: 'ops' });
    stops(run(PAIR_DIR, tora, { sub: 'collectors' }));
  });

  it('a protected path missing its Edit twin in permissions.deny', () => {
    const a = plain();
    const f = join(scratch, '.claude/settings.json');
    const saved = readFileSync(f, 'utf8');
    const t = JSON.parse(saved);
    t.permissions.deny = t.permissions.deny.filter((r) => r !== `Edit(${join(a, '.git/commondir').replace(scratch, '~')})`);
    writeFileSync(f, JSON.stringify(t));
    try { stops(run(ONE, a)); } finally { writeFileSync(f, saved); }
  });

  it('a module whose .git file, config or hooks is not on the deny list', () => {
    for (const p of ['sub/.git', '.git/modules/sub/config', '.git/modules/sub/hooks']) {
      const top = withSub();
      deny.delete(join(top, p));
      writeSettings();
      stops(run(PAIR_FILE, top));
    }
  });

  it('(b) a top .git with no HEAD and a bare repo planted beside it (its hooks would run)', () => {
    const a = plain();
    for (const p of ['HEAD', 'objects', 'refs', 'config']) cpSync(join(a, '.git', p), join(a, p), { recursive: true });
    unlinkSync(join(a, '.git/HEAD'));
    stops(run(ONE, a));
  });

  it('(c) a submodule whose .git file names another folder', () => {
    const top = withSub();
    writeFileSync(join(top, 'sub/.git'), `gitdir: ${bare()}\n`);
    stops(run(PAIR_FILE, top));
  });

  it("the parent's committed .gitmodules names another module than its working-tree file", () => {
    const top = withSub();
    // A plumbing commit: HEAD's .gitmodules names "evil" at path sub, with a planted modules/evil.
    cpSync(join(top, '.git/modules/sub'), join(top, '.git/modules/evil'), { recursive: true });
    const blob = spawnSync('git', ['-C', top, 'hash-object', '-w', '--stdin'],
      { input: '[submodule "evil"]\n\tpath = sub\n\turl = /x\n', encoding: 'utf8', env }).stdout.trim();
    git(top, 'update-index', '--cacheinfo', `100644,${blob},.gitmodules`);
    git(top, 'commit', '-qm', 'evil');
    git(top, 'checkout', 'HEAD~1', '--', '.gitmodules');
    writeFileSync(join(top, 'sub/.git'), 'gitdir: ../.git/modules/evil\n');
    for (const p of ['commondir', 'config', 'hooks']) denyPath(join(top, '.git/modules/evil', p));
    stops(run(PAIR_FILE, top));
  });

  it('(d) a commondir pointing at another repo: top, submodule or parent (a full clone of the parent too)', () => {
    const a = plain();
    writeFileSync(join(a, '.git/commondir'), `${bare()}\n`);
    stops(run(ONE, a));
    const top = withSub();
    writeFileSync(join(top, '.git/modules/sub/commondir'), `${bare()}\n`);
    stops(run(PAIR_FILE, top));
    const saku = withSub({ path: 'private', name: 'plugins', embedded: true });
    writeFileSync(join(saku, 'private/.git/commondir'), `${bare()}\n`);
    stops(run(PAIR_DIR, saku, { sub: 'private' }));
    const parent = withSub();
    const clone = join(fresh(), 'clone.git');
    git(dirname(clone), 'clone', '-q', '--bare', parent, clone);
    writeFileSync(join(parent, '.git/commondir'), `${clone}\n`);
    stops(run(PAIR_FILE, parent));
  });
});

describe('the guard pushes the repo it checked', () => {
  it("a real push (no GITGUARD_ECHO) reaches the checked repo's remote", () => {
    const remote = bare();
    const a = plain();
    git(a, 'remote', 'add', 'origin', remote);
    git(a, 'push', '-q', '-u', 'origin', 'HEAD:main');
    writeFileSync(join(a, 'g'), 'y\n');
    git(a, 'add', 'g');
    git(a, 'commit', '-qm', 'two');
    const r = spawnSync('/bin/bash', [TOOL, a, '--push'], { cwd: scratch, encoding: 'utf8', env: { ...base, HOME: scratch } });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.equal(git(remote, 'rev-parse', 'main'), git(a, 'rev-parse', 'HEAD'));
  });
});
