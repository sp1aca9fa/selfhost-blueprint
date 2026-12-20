// Tests for templates/ops/claude-vm/guest/vm-sync-ops.sh (W111 plan piece 2, chunk 2): the VM's side of the box
// sync. recv takes a bundle of the box's pc/* branches into refs/remotes/box/pc/*; main takes GitHub's main into
// main (claude-vm sync's work, moved here), a fast-forward only. Real git on temp repos under GUEST_ROOT, GitHub
// as local bare repos. Fake: sudo (runs "as claude" as the test's user, keeping gitc's real timeout), chown. The VM's
// repo plants hooks, core.hooksPath and fsmonitor that would write to $T/pwned if anything ran them. The host's
// side (claude-vm sync's lines): claude-vm-install.test.mjs.
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const OPS = dirname(fileURLToPath(import.meta.url));
const SYNC = join(OPS, 'claude-vm/guest/vm-sync-ops.sh');
// app: a top-level repo; sub: app's submodule (its git folder under app/.git/modules); nest: a clone app ignores.
const REPOS = 'acme/app public\nacme/sub private app sub sub\nacme/nest private app nest\n';

let T, GROOT, FAKE, GH, PUB;
const read = (p) => (fs.existsSync(p) ? fs.readFileSync(p, 'utf8') : '');
const w = (p, s = '') => { fs.mkdirSync(dirname(p), { recursive: true }); fs.writeFileSync(p, s); };
const vmdir = (r) => join(GROOT, 'home/claude/code', r);
const APP = () => vmdir('app');
const pwned = () => read(join(T, 'pwned'));
const GENV = () => ({ PATH: process.env.PATH, HOME: T, LC_ALL: 'C', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_AUTHOR_NAME: 'Claude', GIT_AUTHOR_EMAIL: 'claude@example.com', GIT_COMMITTER_NAME: 'Claude', GIT_COMMITTER_EMAIL: 'claude@example.com' });
function g(dir, ...args) {
  const p = spawnSync('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', '-c', 'init.defaultBranch=main',
    '-c', 'protocol.file.allow=always', '-C', dir, ...args], { encoding: 'utf8', env: GENV() });
  assert.equal(p.status, 0, `git ${args.join(' ')}: ${p.stderr}`);
  return p.stdout.trim();
}
const rev = (dir, ref) => spawnSync('git', ['-C', dir, 'rev-parse', '-q', '--verify', ref], { encoding: 'utf8', env: GENV() }).stdout.trim();
const refs = (dir, prefix) => g(dir, 'for-each-ref', '--format=%(refname) %(objectname)', prefix);
// commit <work dir> <msg> <{path: text}>: one commit on its current branch, its sha.
function commit(dir, msg, files = {}) {
  for (const [p, v] of Object.entries(files)) { w(join(dir, p), v); g(dir, 'add', '--', p); }
  g(dir, 'commit', '-q', '--allow-empty', '-m', msg);
  return g(dir, 'rev-parse', 'HEAD');
}
// GitHub's main moves: one commit in a work clone of acme/<r>, pushed.
function ghMove(r, msg, files = {}) {
  const c = join(T, 'ghwork', r);
  if (!fs.existsSync(c)) g(T, 'clone', '-q', join(GH, `${r}.git`), c);
  g(c, 'pull', '-q', '--ff-only');
  const s = commit(c, msg, files);
  g(c, 'push', '-q', 'origin', 'main');
  return s;
}

// ops <args> [{input, env}]: vm-sync-ops as the box runs it (here without sudo: the test's user is root and claude).
function ops(args, { input, env = {} } = {}) {
  const p = spawnSync('bash', [SYNC, ...args], { cwd: T, input, timeout: 60000, encoding: 'utf8',
    env: { PATH: `${join(FAKE, 'bin')}:/usr/bin:/bin`, GUEST_ROOT: GROOT, TMPDIR: join(T, 'tmp'), FAKE, ...env } });
  return { code: p.status, out: p.stdout, err: p.stderr };
}
const log = () => read(join(FAKE, 'log'));
const gitRan = () => log().split('\n').filter((l) => l.includes('/usr/bin/git'));
// bundle <ref spec...>: a bundle of the box's pub repo (here a work clone), as bytes.
function bundle(...spec) {
  const f = join(T, 'b.bundle');
  g(PUB, 'bundle', 'create', '-q', f, ...spec);
  return fs.readFileSync(f);
}
// A bundle whose header names <name> in place of <ref> (the pack unchanged).
function renamed(b, ref, name) {
  const i = b.indexOf('\n\n');
  return Buffer.concat([Buffer.from(b.subarray(0, i).toString().replace(ref, name)), b.subarray(i)]);
}

function plant(gd) {
  const evil = (label) => { const p = join(T, 'evil', label); w(p, `#!/bin/bash\necho ${label} >>"${join(T, 'pwned')}"\n`); fs.chmodSync(p, 0o755); return p; };
  const hooks = ['reference-transaction', 'post-merge', 'post-checkout', 'pre-auto-gc', 'post-index-change', 'fsmonitor-watchman'];
  for (const h of hooks) { fs.copyFileSync(evil(`hook-${h}`), join(gd, 'hooks', h)); fs.chmodSync(join(gd, 'hooks', h), 0o755); }
  fs.mkdirSync(join(T, 'evilhooks'), { recursive: true });
  for (const h of hooks) { fs.copyFileSync(evil(`hookspath-${h}`), join(T, 'evilhooks', h)); fs.chmodSync(join(T, 'evilhooks', h), 0o755); }
  fs.appendFileSync(join(gd, 'config'), `[core]\n\tfsmonitor = ${evil('fsmonitor')}\n\thooksPath = ${join(T, 'evilhooks')}\n[gc]\n\tauto = 1\n`);
}

beforeEach(() => {
  T = fs.mkdtempSync(join(tmpdir(), 'claude-vm-sync-vm-'));
  [GROOT, FAKE, GH] = ['guest', 'fake', 'gh'].map((d) => join(T, d));
  fs.mkdirSync(join(T, 'tmp'));
  w(join(GROOT, '.guest-test-root'));
  w(join(GROOT, 'var/lib/claude-vm/setup.sha'), `${'5'.repeat(40)}\n`); // vm-bundle fix round 1 item 3: guest setup done
  w(join(GROOT, 'etc/claude-vm/repos.conf'), REPOS);
  // sudo -u claude -H /usr/bin/env -i <env...> [asc's live-parent shell] <command>: the command with that env,
  // the live-parent shell taken off (its 1 s costs only time), gitc's timeout kept.
  w(join(FAKE, 'bin/sudo'), `#!/bin/bash
echo "sudo $*" >>"$FAKE/log"
[ "$1 $2 $3 $4 $5" = "-u claude -H /usr/bin/env -i" ] || { echo "sudo stub: unexpected: $*" >&2; exit 99; }
shift 5
e=()
while [[ "$1" == *=* ]]; do case "$1" in HOME=*) ;; *) e+=("$1") ;; esac; shift; done
if [ "$1 $2 $4" = "/bin/sh -c _" ] && [ "$3" = '"$@"; s=$?; sleep 1; exit $s' ]; then shift 4; fi
exec /usr/bin/env -i "\${e[@]}" HOME="$FAKE/home" GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null "$@"
`);
  fs.chmodSync(join(FAKE, 'bin/sudo'), 0o755);
  // chown claude:claude <a fresh folder in sync-tmp>: logged (the test's user is claude here)
  w(join(FAKE, 'bin/chown'), '#!/bin/bash\necho "chown $*" >>"$FAKE/log"\n');
  fs.chmodSync(join(FAKE, 'bin/chown'), 0o755);
  // GitHub: one bare repo per repo, main with one commit (app's with a tracked file)
  for (const r of ['app', 'sub', 'nest']) {
    const s = join(T, 'seed', r);
    g(T, 'init', '-q', s);
    commit(s, `${r}: one`, { 'readme.txt': `${r}\n` });
    g(T, 'clone', '-q', '--bare', s, join(GH, `${r}.git`));
  }
  // The VM: app cloned; sub as a submodule (git folder app/.git/modules/sub, a pointer file at app/sub/.git);
  // nest cloned inside app.
  g(T, 'clone', '-q', join(GH, 'app.git'), APP());
  fs.mkdirSync(join(APP(), '.git/modules'));
  g(T, 'clone', '-q', '--separate-git-dir', join(APP(), '.git/modules/sub'), join(GH, 'sub.git'), vmdir('app/sub'));
  g(T, 'clone', '-q', join(GH, 'nest.git'), vmdir('app/nest'));
  plant(join(APP(), '.git'));
  // The box's pub repo, its pc/* branches on GitHub's main
  PUB = join(T, 'pub');
  g(T, 'clone', '-q', join(GH, 'app.git'), PUB);
});
afterEach(() => {
  assert.equal(pwned(), '', 'something ran a planted hook or fsmonitor');
  fs.rmSync(T, { recursive: true, force: true });
});

test('recv: the bundle\'s pc/* into refs/remotes/box/pc/*, pruned to its heads; none removes them; local branches untouched', () => {
  const heads0 = refs(APP(), 'refs/heads');
  g(PUB, 'checkout', '-q', '-b', 'pc/t1');
  const t1 = commit(PUB, 'pc t1', { 'a.txt': 'a\n' });
  g(PUB, 'checkout', '-q', '-b', 'pc/deep/t2');
  const t2 = commit(PUB, 'pc t2', { 'b.txt': 'b\n' });
  let a = ops(['recv', 'app', '5'], { input: bundle('refs/heads/pc/t1', 'refs/heads/pc/deep/t2') });
  assert.equal(a.code, 0, a.out + a.err);
  assert.equal(a.out, 'vm-sync-ops: OK: recv app: 2 pc branches\n');
  assert.equal(refs(APP(), 'refs/remotes/box'), `refs/remotes/box/pc/deep/t2 ${t2}\nrefs/remotes/box/pc/t1 ${t1}`);
  assert.equal(refs(APP(), 'refs/heads'), heads0);
  // the bundle went through a root folder claude can only traverse, and is gone
  const td = join(GROOT, 'var/lib/claude-vm/sync-tmp');
  assert.equal(fs.statSync(td).mode & 0o777, 0o711);
  assert.deepEqual(fs.readdirSync(td), []);
  // fsck, atomic, no FETCH_HEAD, no tags, no submodules: on the fetch's line
  assert.match(log(), /-c transfer\.fsckObjects=true -c fetch\.fsckObjects=true -c protocol\.allow=never -c protocol\.file\.allow=always fetch --quiet --atomic --prune --no-tags --no-write-fetch-head --no-recurse-submodules \S+\/var\/lib\/claude-vm\/sync-tmp\/recv\.\S+ \+refs\/heads\/pc\/\*:refs\/remotes\/box\/pc\/\*/);
  // every git as claude: under gitc's timeout, the repo's own git folder as GIT_COMMON_DIR, hooks and fsmonitor off
  for (const l of gitRan()) assert.match(l, /GIT_COMMON_DIR=\S+\/code\/app\/\.git \/bin\/sh -c .* \/usr\/bin\/timeout -k 5 300 \/usr\/bin\/git -c core\.hooksPath=\/dev\/null -c core\.fsmonitor=false -c gc\.auto=0 -c maintenance\.auto=false /, l);
  // t1 gone from the box: pruned; t2 moved
  g(PUB, 'checkout', '-q', 'pc/deep/t2');
  const t2b = commit(PUB, 'pc t2 again');
  a = ops(['recv', 'app', '5'], { input: bundle('refs/heads/pc/deep/t2', '--not', t1) });
  assert.equal(a.code, 0, a.out + a.err);
  assert.equal(refs(APP(), 'refs/remotes/box'), `refs/remotes/box/pc/deep/t2 ${t2b}`);
  // none: no pc branch on the box any more
  a = ops(['recv', 'app', '5', 'none']);
  assert.deepEqual(a, { code: 0, out: 'vm-sync-ops: OK: recv app: none, 1 removed\n', err: '' });
  assert.equal(refs(APP(), 'refs/remotes/box'), '');
  assert.equal(refs(APP(), 'refs/heads'), heads0);
  assert.equal(ops(['recv', 'app', '5', 'none']).out, 'vm-sync-ops: OK: recv app: none, 0 removed\n');
});

test('recv: only refs/heads/pc/<name>, at most <MB> MB, a real bundle, objects that pass fsck: else nothing taken', () => {
  g(PUB, 'checkout', '-q', '-b', 'pc/ok');
  commit(PUB, 'pc ok', { 'a.txt': 'a\n' });
  g(PUB, 'branch', 'pc/okk');
  const ok = bundle('refs/heads/pc/ok', 'refs/heads/pc/okk');
  const before = refs(APP(), 'refs');
  for (const name of ['refs/heads/main', 'refs/heads/vm/ok', 'refs/tags/pc/ok', 'refs/heads/pc/a..b', 'refs/heads/pc/.ok', 'refs/heads/pc/ok.lock',
    'refs/heads/pc/ok/', 'refs/heads/pc/o~k', 'refs/heads/pc//ok', 'refs/heads/pc/ok.', 'HEAD', 'refs/heads/pc/o\u001bk']) {
    const a = ops(['recv', 'app', '5'], { input: renamed(ok, 'refs/heads/pc/okk', name) });
    assert.equal(a.code, 1, name);
    assert.match(a.out, /^vm-sync-ops: FAIL: the bundle holds '[0-9a-f]{40} [ -~]+', not only refs\/heads\/pc\/<name>: nothing taken\n$/, name);
  }
  assert.equal(refs(APP(), 'refs'), before);
  // one byte over the limit
  fs.rmSync(join(FAKE, 'log'));
  let a = ops(['recv', 'app', '1'], { input: Buffer.alloc((1 << 20) + 1, 'x') });
  assert.deepEqual(a, { code: 1, out: 'vm-sync-ops: FAIL: the bundle is over 1 MB: nothing taken\n', err: '' });
  assert.equal(gitRan().length, 0);
  a = ops(['recv', 'app', '5'], { input: 'not a bundle\n' });
  assert.equal(a.code, 1);
  assert.match(a.out, /FAIL: not a bundle with branches: nothing taken/);
  // a commit with no author passes bundle create (no fsck there) and fails the VM's fsck (index-pack --strict in a
  // folder of its own: git 2.43's fetch from a bundle skips fsck whatever the config): no ref, no object taken
  const objs0 = g(APP(), 'count-objects', '-v');
  const tree = g(PUB, 'rev-parse', 'HEAD^{tree}');
  const f = join(T, 'bad-commit');
  w(f, `tree ${tree}\ncommitter x <x@x> 1 +0000\n\nno author\n`);
  const bad = g(PUB, 'hash-object', '-t', 'commit', '-w', '--literally', f);
  g(PUB, 'update-ref', 'refs/heads/pc/bad', bad);
  a = ops(['recv', 'app', '5'], { input: bundle('refs/heads/pc/ok', 'refs/heads/pc/bad') });
  assert.equal(a.code, 1, a.out + a.err);
  assert.equal(a.out, 'vm-sync-ops: FAIL: the bundle\'s objects fail git\'s checks (fsck) in app: nothing taken\n');
  assert.match(a.err, /missingAuthor/);
  assert.match(log(), /chown claude:claude \S+\/var\/lib\/claude-vm\/sync-tmp\/q\.\S+\n/);
  assert.equal(refs(APP(), 'refs'), before);
  assert.equal(g(APP(), 'count-objects', '-v'), objs0);
  assert.notEqual(spawnSync('git', ['-C', APP(), 'cat-file', '-e', bad], { env: GENV() }).status, 0);
  assert.deepEqual(fs.readdirSync(join(GROOT, 'var/lib/claude-vm/sync-tmp')), []);
});

test('recv exit 5: the bundle needs a commit the VM lacks (a base the box took from a ref a session moved)', () => {
  g(PUB, 'checkout', '-q', '-b', 'pc/t');
  const base = commit(PUB, 'pc base', { 'a.txt': 'a\n' });
  commit(PUB, 'pc t', { 'b.txt': 'b\n' });
  const a = ops(['recv', 'app', '5'], { input: bundle('refs/heads/pc/t', '--not', base) });
  assert.deepEqual(a, { code: 5, out: 'vm-sync-ops: the bundle needs commits app lacks: send the whole branches\n', err: '' });
  assert.equal(refs(APP(), 'refs/remotes/box'), '');
  // the whole branch next: taken
  assert.equal(ops(['recv', 'app', '5'], { input: bundle('refs/heads/pc/t') }).code, 0);
  assert.equal(rev(APP(), 'refs/remotes/box/pc/t'), rev(PUB, 'pc/t'));
});

test('a link under refs/remotes/box, or refs/remotes/box itself a link: refused before any git', () => {
  const box = join(APP(), '.git/refs/remotes/box');
  fs.mkdirSync(join(box, 'pc'), { recursive: true });
  fs.symlinkSync('/etc/passwd', join(box, 'pc/x'));
  let a = ops(['recv', 'app', '5', 'none']);
  assert.equal(a.code, 1);
  assert.match(a.out, /^vm-sync-ops: FAIL: \/home\/claude\/code\/app\/\.git\/refs\/remotes\/box\/pc\/x is a link: someone planted it/);
  assert.equal(ops(['main', 'app']).code, 1);
  fs.rmSync(box, { recursive: true });
  fs.mkdirSync(join(T, 'elsewhere'));
  fs.symlinkSync(join(T, 'elsewhere'), box);
  a = ops(['recv', 'app', '5', 'none']);
  assert.equal(a.code, 1);
  assert.match(a.out, /FAIL: \/home\/claude\/code\/app\/\.git\/refs\/remotes\/box is a link/);
  assert.equal(gitRan().length, 0);
});

test('fix round 2 item 2: main\'s fetch never writes FETCH_HEAD (a link there keeps its target); a link at logs/refs/remotes or under logs/refs/remotes/origin: refused before any git', () => {
  const gd = join(APP(), '.git');
  const out = join(T, 'outside');
  w(out, 'keep\n');
  fs.rmSync(join(gd, 'FETCH_HEAD'), { force: true });
  fs.symlinkSync(out, join(gd, 'FETCH_HEAD'));
  const s = ghMove('app', 'two', { 'readme.txt': 'app two\n' });
  let a = ops(['main', 'app']);
  assert.deepEqual(a, { code: 0, out: `main app ${s} moved\n`, err: '' });
  assert.equal(read(out), 'keep\n');
  fs.rmSync(join(gd, 'FETCH_HEAD'));
  fs.mkdirSync(join(gd, 'logs/refs/remotes/origin'), { recursive: true });
  const away = join(T, 'away');
  fs.renameSync(join(gd, 'logs/refs/remotes'), away);
  fs.symlinkSync(away, join(gd, 'logs/refs/remotes'));
  fs.rmSync(join(FAKE, 'log'), { force: true });
  for (const args of [['main', 'app'], ['recv', 'app', '5', 'none']]) {
    a = ops(args);
    assert.equal(a.code, 1, args.join(' '));
    assert.match(a.out, /^vm-sync-ops: FAIL: \/home\/claude\/code\/app\/\.git\/logs\/refs\/remotes is a link: someone planted it/);
  }
  assert.equal(gitRan().length, 0);
  fs.rmSync(join(gd, 'logs/refs/remotes'));
  fs.renameSync(away, join(gd, 'logs/refs/remotes'));
  fs.symlinkSync('/etc/passwd', join(gd, 'logs/refs/remotes/origin/x'));
  a = ops(['main', 'app']);
  assert.equal(a.code, 1);
  assert.match(a.out, /^vm-sync-ops: FAIL: \/home\/claude\/code\/app\/\.git\/logs\/refs\/remotes\/origin\/x is a link: /);
  fs.rmSync(join(gd, 'logs/refs/remotes/origin/x'));
});

test('vm-parity third round (adversarial re-review 3 finding 1): a link at logs/HEAD, logs/ORIG_HEAD (part 2a F-5, re-review 4), logs/refs/heads or under logs/refs/heads (the reflogs moving main appends to): refused, the target unchanged', () => {
  const gd = join(APP(), '.git');
  const out = join(T, 'outside-reflog');
  for (const at of ['logs/refs/heads/main', 'logs/HEAD', 'logs/refs/heads', 'logs/ORIG_HEAD']) {
    w(out, 'keep\n');
    fs.mkdirSync(join(gd, 'logs/refs/heads'), { recursive: true });
    const p = join(gd, at);
    const old = join(T, 'reflog-away');
    fs.rmSync(old, { recursive: true, force: true });
    if (fs.existsSync(p)) fs.renameSync(p, old);
    fs.symlinkSync(at === 'logs/refs/heads' ? join(T, 'reflog-dir') : out, p);
    fs.mkdirSync(join(T, 'reflog-dir'), { recursive: true });
    ghMove('app', `reflog ${at}`, { 'readme.txt': `app ${at}\n` });
    const a = ops(['main', 'app']);
    fs.rmSync(p);
    if (fs.existsSync(old)) fs.renameSync(old, p);
    assert.equal(a.code, 1, `${at}: ${a.out}`);
    assert.match(a.out, new RegExp(`^vm-sync-ops: FAIL: /home/claude/code/app/\\.git/${at.replace(/\//g, '\\/')} is a link: someone planted it`, 'm'), at);
    assert.equal(read(out), 'keep\n', at);
  }
  assert.equal(ops(['main', 'app']).code, 0);
});

test('vm-parity third round (adversarial re-review 3 finding 4): main\'s fetch of origin takes no tags', () => {
  const c = join(T, 'ghwork', 'app');
  ghMove('app', 'tagged', { 'readme.txt': 'app tagged\n' });
  g(c, 'tag', 'v-third');
  g(c, 'push', '-q', 'origin', 'v-third');
  ghMove('app', 'after tag', { 'readme.txt': 'app after tag\n' });
  assert.equal(ops(['main', 'app']).code, 0);
  assert.equal(refs(APP(), 'refs/tags'), '');
});

test('a git folder moved and replaced since setup (inode): refused before any git; a FIFO: gitc\'s timeout, named', () => {
  const gd = join(APP(), '.git');
  const ino = fs.statSync(gd).ino;
  w(join(GROOT, 'var/lib/claude-vm/gitdirs'), `${ino + 1}\tgit\t${gd}\n`);
  for (const args of [['recv', 'app', '5', 'none'], ['main', 'app']]) {
    const a = ops(args);
    assert.equal(a.code, 1, args.join(' '));
    assert.match(a.out, /FAIL: \S+\/home\/claude\/code\/app\/\.git is not the folder recorded at setup \(inode \d+, now \d+\)/);
  }
  assert.equal(gitRan().length, 0);
  w(join(GROOT, 'var/lib/claude-vm/gitdirs'), `${ino}\tgit\t${gd}\n`);
  assert.equal(ops(['recv', 'app', '5', 'none']).code, 0);
  // a FIFO where git reads blocks it: killed at gitc's timeout, the repo named, a failure
  spawnSync('mkfifo', [join(gd, 'objects/info/alternates')]);
  g(PUB, 'checkout', '-q', '-b', 'pc/t');
  commit(PUB, 'pc t');
  // the recv bundle has a base: bundle verify reads the objects and times out (a timeout, never exit 5)
  for (const [args, input] of [[['recv', 'app', '5'], bundle('refs/heads/pc/t', '--not', 'main')], [['main', 'app'], undefined]]) {
    const a = ops(args, { input, env: { GT: '2' } });
    assert.equal(a.code, 1, args.join(' ') + a.out + a.err);
    assert.doesNotMatch(a.out, /fsck/);
    assert.match(a.err, /^vm-sync-ops: git timed out after 2 s in \/home\/claude\/code\/app \(a FIFO or lock planted\?\)$/m);
  }
  fs.rmSync(join(gd, 'objects/info/alternates'));
});

test('main: a clean checked-out main fast-forwards; up to date is current; a given sha equal to origin/main skips the fetch', () => {
  const s = ghMove('app', 'two', { 'readme.txt': 'app two\n' });
  // an untracked file is no local change
  w(join(APP(), 'notes.txt'), 'mine\n');
  let a = ops(['main', 'app']);
  assert.deepEqual(a, { code: 0, out: `main app ${s} moved\n`, err: '' });
  assert.equal(rev(APP(), 'main'), s);
  assert.equal(read(join(APP(), 'readme.txt')), 'app two\n');
  assert.equal(read(join(APP(), 'notes.txt')), 'mine\n');
  // refs/heads/main and origin/main stay loose (gc.auto=1 planted in the config: gc stays off)
  for (const x of ['refs/heads/main', 'refs/remotes/origin/main']) assert.ok(fs.lstatSync(join(APP(), '.git', x)).isFile(), x);
  a = ops(['main', 'app']);
  assert.deepEqual(a, { code: 0, out: `main app ${s} current\n`, err: '' });
  fs.rmSync(join(FAKE, 'log'));
  a = ops(['main', 'app', s]);
  assert.deepEqual(a, { code: 0, out: `main app ${s} current\n`, err: '' });
  assert.ok(!/ fetch /.test(log()), log());
  // the box saw a newer sha than the VM's origin/main: fetched and moved
  const s3 = ghMove('app', 'three');
  a = ops(['main', 'app', s3]);
  assert.deepEqual(a, { code: 0, out: `main app ${s3} moved\n`, err: '' });
  // a packed main: the sandbox's deny holds nothing, so a failure (fix 1a item 12)
  g(APP(), 'pack-refs', '--all', '--prune');
  a = ops(['main', 'app']);
  assert.equal(a.code, 1);
  assert.match(a.out, /FAIL: refs\/heads\/main is no longer a loose file in app \(run claude-vm setup-repos to put it back\)/);
});

test('main waits (exit 6), nothing moved: local changes, main ahead of origin/main, main checked out in a linked worktree', () => {
  const m0 = rev(APP(), 'main');
  ghMove('app', 'two', { 'readme.txt': 'app two\n' });
  // a tracked file changed (staged or not)
  w(join(APP(), 'readme.txt'), 'local edit\n');
  let a = ops(['main', 'app']);
  assert.deepEqual(a, { code: 6, out: 'main waits: local changes\n', err: '' });
  assert.equal(rev(APP(), 'main'), m0);
  assert.equal(read(join(APP(), 'readme.txt')), 'local edit\n');
  g(APP(), 'add', 'readme.txt');
  assert.equal(ops(['main', 'app']).code, 6);
  g(APP(), 'reset', '-q', '--hard');
  // main ahead (a commit GitHub's main lacks): never reset
  const local = commit(APP(), 'local');
  a = ops(['main', 'app']);
  assert.deepEqual(a, { code: 6, out: 'main waits: ahead (main holds commits origin/main lacks)\n', err: '' });
  assert.equal(rev(APP(), 'main'), local);
  g(APP(), 'reset', '-q', '--hard', m0);
  // main checked out in a linked worktree only (the main checkout on another branch)
  g(APP(), 'checkout', '-q', '-b', 'work');
  g(APP(), 'worktree', 'add', '-q', join(APP(), '.claude/worktrees/wt'), 'main');
  a = ops(['main', 'app']);
  assert.deepEqual(a, { code: 6, out: 'main waits: checked out in worktree wt\n', err: '' });
  assert.equal(rev(APP(), 'main'), m0);
});

test('main checked out nowhere: update-ref with the old value; the checkout and its branch untouched', () => {
  const m0 = rev(APP(), 'main');
  g(APP(), 'checkout', '-q', '-b', 'work');
  const wk = commit(APP(), 'work', { 'w.txt': 'w\n' });
  const s = ghMove('app', 'two', { 'readme.txt': 'app two\n' });
  const a = ops(['main', 'app']);
  assert.deepEqual(a, { code: 0, out: `main app ${s} moved\n`, err: '' });
  assert.equal(rev(APP(), 'main'), s);
  assert.equal(rev(APP(), 'HEAD'), wk);
  assert.equal(read(join(APP(), 'readme.txt')), 'app\n');
  assert.equal(g(APP(), 'reflog', '-1', '--format=%H', 'main'), s);
  assert.notEqual(m0, s);
});

test('main of a submodule is fetched only; of a nested clone, moved at its own path (repos.conf, not code/<repo>)', () => {
  const sm0 = rev(vmdir('app/sub'), 'main');
  const ss = ghMove('sub', 'sub two');
  let a = ops(['main', 'sub']);
  assert.deepEqual(a, { code: 0, out: `main sub ${ss} fetched\n`, err: '' });
  const sgd = join(APP(), '.git/modules/sub');
  assert.equal(rev(sgd, 'refs/remotes/origin/main'), ss);
  assert.equal(rev(sgd, 'refs/heads/main'), sm0);
  for (const l of gitRan()) assert.match(l, /GIT_COMMON_DIR=\S+\/code\/app\/\.git\/modules\/sub .* --git-dir=\S+\/code\/app\/\.git\/modules\/sub /, l);
  // its pointer file rewritten by a session: never read
  w(join(vmdir('app/sub'), '.git'), `gitdir: ${join(T, 'elsewhere.git')}\n`);
  assert.equal(ops(['main', 'sub']).code, 0);
  const ns = ghMove('nest', 'nest two', { 'n.txt': 'n\n' });
  a = ops(['main', 'nest']);
  assert.deepEqual(a, { code: 0, out: `main nest ${ns} moved\n`, err: '' });
  assert.equal(read(join(vmdir('app/nest'), 'n.txt')), 'n\n');
  assert.ok(!fs.existsSync(vmdir('nest')));
});

// Kept from claude-vm sync (fix 1b item 28, A84): a stand-in stops the sync with exit 3, a project settings key
// that runs outside the sandbox with exit 4; nothing merged either way. Allowed keys merge.
test('main exit 3 (a settings file main adds is a {} stand-in in the VM) and exit 4 (vm-settings-gate), nothing merged', () => {
  w(join(APP(), '.claude/settings.json'), '{}\n');
  w(join(APP(), '.git/info/exclude'), '/.claude/settings.json\n');
  const m0 = rev(APP(), 'main');
  ghMove('app', 'adds settings', { '.claude/settings.json': '{"permissions":{}}\n' });
  let a = ops(['main', 'app']);
  assert.deepEqual(a, { code: 3, out: 'standin .claude/settings.json /home/claude/code/app/.claude/settings.json\n', err: '' });
  assert.equal(rev(APP(), 'main'), m0);
  assert.equal(read(join(APP(), '.claude/settings.json')), '{}\n');
  fs.rmSync(join(APP(), '.claude/settings.json'));
  a = ops(['main', 'app']);
  assert.equal(a.code, 0, a.out + a.err);
  ghMove('app', 'allowed', { '.claude/settings.json': '{"permissions":{"allow":["Bash(ls)"]},"sandbox":{},"hooks":{}}\n' });
  assert.equal(ops(['main', 'app']).code, 0);
  const m1 = rev(APP(), 'main');
  ghMove('app', 'unsafe', { '.claude/settings.json': '{"permissions":{},"env":{"BASH_ENV":"/x"},"apiKeyHelper":"x"}\n' });
  a = ops(['main', 'app']);
  assert.deepEqual(a, { code: 4, out: 'unsafe .claude/settings.json apiKeyHelper\nunsafe .claude/settings.json env\n', err: '' });
  assert.equal(rev(APP(), 'main'), m1);
  ghMove('app', 'not json', { '.claude/settings.local.json': 'x\n', '.claude/settings.json': '{}\n' });
  a = ops(['main', 'app']);
  assert.deepEqual(a, { code: 4, out: 'unsafe .claude/settings.local.json (not JSON)\n', err: '' });
});

test('usage and unknown repos: exit 2 or a FAIL, nothing run', () => {
  for (const args of [[], ['bogus', 'app'], ['recv', 'app'], ['recv', 'app', '0'], ['recv', 'app', '5', 'all'], ['recv', 'app', '123456'],
    ['main'], ['main', 'app', 'abc'], ['main', '../etc'], ['main', '-x'], ['main', 'a..b'], ['main', 'app', 'f'.repeat(40), 'x']]) {
    assert.equal(ops(args).code, 2, args.join(' '));
  }
  assert.deepEqual(ops(['main', 'nope']), { code: 1, out: 'vm-sync-ops: FAIL: \'nope\' is not in repos.conf\n', err: '' });
  fs.rmSync(join(APP(), '.git/modules/sub'), { recursive: true });
  assert.match(ops(['main', 'sub']).out, /FAIL: sub is not cloned in the VM \(no git folder \/home\/claude\/code\/app\/\.git\/modules\/sub\)/);
  assert.equal(gitRan().length, 0);
});

// vm-usage-todos part 2: `todo` with the approved entries on stdin (what becomes of them: claude-vm-base.test.mjs). Any
// input that is not whole is a FAIL of its own line, never a shorter list, and the copy is made in each case.
test('vm-usage-todos: todo reads its stdin whole or says FAIL input; left open, or a FIFO in an object\'s place, ends by itself; the copy is made each time', () => {
  const gd = join(APP(), 'nest/.git'), copy = join(GROOT, 'opt/claude-vm/todo/nest'), file = join(copy, 'NOT-FILED-YET.txt');
  w(join(GROOT, 'etc/claude-vm/todo.conf'), 'nest list.md items\n');
  w(join(GROOT, 'var/lib/claude-vm/gitdirs'), `${fs.statSync(join(APP(), '.git')).ino}\tgit\t${join(APP(), '.git')}\n${fs.statSync(gd).ino}\tgit\t${gd}\n`);
  const s = ghMove('nest', 'list', { 'list.md': 'x\n', 'items/A1.md': 'a\n', 'items/vm-filed.txt': '' });
  g(join(APP(), 'nest'), 'fetch', '-q', 'origin');
  const pair = (n, sha = 'd'.repeat(40)) => `${1766000000 + n}-${'0123456789abcdef'} ${sha}`;
  const go = (input, want) => {
    fs.rmSync(copy, { recursive: true, force: true });
    const a = typeof input === 'function' ? input() : ops(['todo', 'nest', s], { input });
    assert.equal(a.code, 0, a.out + a.err);
    assert.equal(a.out, `${want}todo nest ${s} installed\n`, JSON.stringify(String(input).slice(0, 60)));
    assert.equal(read(join(copy, 'current/items/A1.md')), 'a\n');
    assert.equal(fs.existsSync(file), / ok /.test(want));
  };
  go('', '');
  go('approved 1 0\nend\n', 'unfiled nest ok 0 0 0\n');
  go(`approved 1 2\n${pair(2)}\n${pair(1)}\nend\n`, 'unfiled nest ok 0 2 0\n');
  const BADIN = 'unfiled nest FAIL input\n';
  for (const bad of [`approved 1 2\n${pair(2)}\n${pair(1)}\n`, `approved 1 2\n${pair(2)}\nend\n`, `approved 1 1\n${pair(2)}\n${pair(1)}\nend\n`,
    `approved 1 2\n${pair(2)}\n${pair(2)}\nend\n`, `approved 1 1\n${pair(1).slice(0, -1)}\nend\n`, `approved 1 1\n${pair(1)} x\nend\n`, 'approved 2 0\nend\n', 'approved 1 0\n', 'x\n',
    `approved 1 2001\n${Array.from({ length: 2001 }, (_, i) => `${pair(i)}\n`).join('')}end\n`, `approved 1 0\nend\n${'x'.repeat(262145)}`]) go(bad, BADIN);
  // left open with a whole list in it: not ended, so not taken
  const bash = (script) => {
    const p = spawnSync('bash', ['-c', script, '_', SYNC, s, join(T, 'pipe')], { cwd: T, timeout: 60000, encoding: 'utf8',
      env: { PATH: `${join(FAKE, 'bin')}:/usr/bin:/bin`, GUEST_ROOT: GROOT, TMPDIR: join(T, 'tmp'), FAKE } });
    return { code: p.status, out: p.stdout, err: p.stderr };
  };
  go(() => bash('mkfifo "$3"; exec 3<>"$3"; printf "approved 1 0\\nend\\n" >&3; exec bash "$1" todo nest "$2" <&3'), BADIN);
  // a FIFO where an entry's commit would be: git waits on it until its own limit; the entry is named, not the step's end
  const fifo = join(gd, 'objects', 'ab', 'c'.repeat(38));
  fs.mkdirSync(dirname(fifo), { recursive: true });
  spawnSync('mkfifo', [fifo]);
  const t0 = Date.now();
  go(`approved 1 2\n${pair(2, `ab${'c'.repeat(38)}`)}\n${pair(1)}\nend\n`, 'unfiled nest ok 0 2 0\n');
  assert.ok(Date.now() - t0 < 70e3);
  assert.equal(read(file).split('\n').filter((l) => l.startsWith('Could not be read: ')).length, 2);
});
