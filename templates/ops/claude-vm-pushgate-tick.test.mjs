// Tests for W99 chunk 3 (the pusher; plan: .agent-runs/2026-12-14-w99-passkey-push/plan.md, 1.7 steps 3-5,
// 1.9.2-1.9.4, silent failures 4, 5, 6, 9, 14, 16): claude-push.py's tick under a test root, claude-push-run.sh
// and push_gates on real git. The VM: a clone under GUEST_ROOT, reached by a fake ssh running the real
// vm-git-serve (pusher mode for the pusher's key, the owner's mode for the owner's). GitHub: a bare repo at
// <root>/github/acme/app.git (the runner's test stand-in). A software passkey approves (the kit's).
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import * as k from './claude-vm-pushgate-kit.mjs';

const VM = join(k.HERE, 'claude-vm');
let T, LIB, ROOT, GROOT, FAKE, BIN, KEY, APP, GH, BASE;
const read = (p) => (fs.existsSync(p) ? fs.readFileSync(p, 'utf8') : '');
const w = (p, s = '') => { fs.mkdirSync(dirname(p), { recursive: true }); fs.writeFileSync(p, s); };
const exe = (p, body) => { w(p, `#!/bin/bash\n${body}\n`); fs.chmodSync(p, 0o755); };
const HOME = () => join(ROOT, 'var/lib/claude-push');
const STORE = () => join(HOME(), 'store/requests');
const INBOX = () => join(ROOT, 'var/lib/claude-push-inbox');
const RES = (vk) => read(join(GROOT, 'var/lib/claude-vm-push/results/app', vk)).trim();

const GENV = { PATH: process.env.PATH, HOME: '/nonexistent', LC_ALL: 'C', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_AUTHOR_NAME: 'Claude', GIT_AUTHOR_EMAIL: 'claude@example.com', GIT_COMMITTER_NAME: 'Claude', GIT_COMMITTER_EMAIL: 'claude@example.com' };
function g(dir, ...args) {
  const p = spawnSync('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'init.defaultBranch=main', '-C', dir, ...args], { encoding: 'utf8', env: GENV });
  assert.equal(p.status, 0, `git ${args.join(' ')}: ${p.stderr}`);
  return p.stdout.trim();
}
const ghRef = (ref) => spawnSync('git', ['-C', GH, 'rev-parse', '-q', '--verify', ref], { encoding: 'utf8', env: GENV }).stdout.trim();
function commit(dir, msg, files) {
  for (const [p, v] of Object.entries(files)) { w(join(dir, p), v); g(dir, 'add', '--', p); }
  g(dir, 'commit', '-q', '-m', msg);
  return g(dir, 'rev-parse', 'HEAD');
}

beforeEach(() => {
  T = fs.mkdtempSync(join(tmpdir(), 'pushgate-tick-'));
  [FAKE, BIN, GROOT] = ['fake', 'bin', 'groot'].map((d) => join(T, d));
  fs.mkdirSync(FAKE);
  fs.mkdirSync(join(T, 'tmp'));
  // the box's copy of the scripts, as install lays them out, with the test's repos.conf
  LIB = join(T, 'lib/claude-vm');
  fs.cpSync(VM, LIB, { recursive: true, filter: (s) => !s.includes('__pycache__') });
  fs.copyFileSync(join(k.HERE, 'box/box-common.sh'), join(T, 'lib/box-common.sh'));
  w(join(LIB, 'guest/repos.conf'), 'acme/app public\n');
  fs.mkdirSync(join(T, 'r'));
  KEY = k.newKey();
  ROOT = k.makeRoot(join(T, 'r'), [KEY]);
  w(join(ROOT, 'etc/selfhost-box/claude-vm.conf'), read(join(VM, 'claude-vm.conf.example')).replace(/^OWNER_USER=$/m, 'OWNER_USER=owner')
    .replace(/^PUSH_FREE_FLOOR_GB=.*$/m, 'PUSH_FREE_FLOOR_GB=0'));
  w(join(HOME(), 'keys/vmfetch'), 'not a real key\n');
  for (const d of [INBOX(), join(ROOT, 'var/lib/claude-push-view')]) fs.mkdirSync(d, { recursive: true });
  // the VM: app on main (c1), a session's branch vm/fix-1 one commit ahead; GitHub has main
  w(join(GROOT, '.guest-test-root'));
  w(join(GROOT, 'etc/claude-vm/repos.conf'), 'acme/app public\n');
  fs.mkdirSync(join(GROOT, 'var/lib/claude-vm-push/results'), { recursive: true });
  APP = join(GROOT, 'home/claude/code/app');
  fs.mkdirSync(APP, { recursive: true });
  g(APP, 'init', '-q');
  BASE = commit(APP, 'c1', { 'README.md': 'app\n', 'src/a.txt': 'a\n' });
  GH = join(ROOT, 'github/acme/app.git');
  g(T, 'init', '-q', '--bare', GH);
  g(APP, 'push', '-q', GH, 'main');
  g(APP, 'checkout', '-q', '-b', 'vm/fix-1');
  commit(APP, 'Fix the dates', { 'src/a.txt': 'a fixed\n' });
  g(APP, 'checkout', '-q', 'main');
  const SERVE = join(LIB, 'guest/vm-git-serve.sh');
  exe(join(BIN, 'ssh'), `key=""
while [ $# -gt 0 ]; do
  case "$1" in
    -i) key="$2"; shift 2 ;;
    -[FopSlcEJLRDWwbBeIm]) shift 2 ;;
    -*) shift ;;
    *) break ;;
  esac
done
host="$1"; shift
echo "$key $host $*" >>"${FAKE}/ssh.log"
[ ! -f "${FAKE}/vm-down" ] || exit 255
case "$key" in */var/lib/claude-push/keys/vmfetch) mode=pusher ;; */.ssh/claude-vm-fetch) mode="" ;; *) echo "fake ssh: key $key" >&2; exit 255 ;; esac
exec env -i "PATH=${process.env.PATH}" "TMPDIR=${join(T, 'tmp')}" GUEST_ROOT="${GROOT}" "SSH_ORIGINAL_COMMAND=$*" bash "${SERVE}" $mode`);
  exe(join(BIN, 'id'), `u="$(cat "${FAKE}/user" 2>/dev/null || echo claude-push)"
case "$1" in -u) echo 1000 ;; -un) echo "$u" ;; *) echo "uid=1000($u)" ;; esac`);
  exe(join(BIN, 'getent'), '[ "$1 $2" = "passwd owner" ] && echo "owner:x:1000:1000::/home/owner:/bin/bash"');
});
afterEach(() => fs.rmSync(T, { recursive: true, force: true }));

const ENV = (pre = '') => ({ PATH: `${pre}${BIN}:${process.env.PATH}`, LANG: 'C.UTF-8' });
function tick({ poll = false, pre = '' } = {}) {
  if (poll) fs.rmSync(join(HOME(), 'state/last-poll'), { force: true });
  const p = spawnSync('python3', ['-I', '-B', join(LIB, 'claude-push.py'), '--test-root', ROOT, 'tick'], { encoding: 'utf8', env: ENV(pre), timeout: 120000 });
  assert.equal(p.status, 0, p.stderr);
  assert.equal(p.stdout, 'ok\n', p.stderr);
  return p.stderr;
}
// a request as push-request files it: the snapshot branch and the symref naming branch and target
function file(target = 'vm/fix-1', branch = 'vm/fix-1', t = k.now()) {
  const vk = `${t}-${k.hex(8)}`;
  g(APP, 'symbolic-ref', `refs/box-push/${vk}/${target}`, `refs/heads/${branch}`);
  g(APP, 'update-ref', `refs/heads/box-push/${vk}`, `refs/heads/${branch}`);
  return vk;
}
const recs = () => fs.readdirSync(STORE()).filter((n) => /^[0-9a-f]{16}\.json$/.test(n)).map((n) => JSON.parse(read(join(STORE(), n))));
const recOf = (vk) => recs().filter((r) => r.vmkey === vk).sort((a, b) => a.created - b.created);
const inbox = (kind, id, msg = { id }, mode = 0o644) => k.put(ROOT, `var/lib/claude-push-inbox/${kind}-${id}-${k.hex(8)}.json`, typeof msg === 'string' ? msg : JSON.stringify(msg), mode);
const approve = (r, o) => { inbox('assert', r.id, k.assertion(KEY, r, o)); return tick(); };
const TIP = () => g(APP, 'rev-parse', 'vm/fix-1');

test('P1 a request prepared from the box\'s own facts, approved with the passkey, pushes exactly its tip; results and view', () => {
  const vk = file();
  const err0 = tick({ poll: true });
  const [r] = recOf(vk);
  assert.equal(r.state, 'open', err0);
  assert.deepEqual([r.repo, r.slug, r.branch, r.target, r.tip, r.base, r.main, r.snap], ['app', 'acme/app', 'vm/fix-1', 'vm/fix-1', TIP(), 'none', BASE, `box-push/${vk}`]);
  assert.equal(r.expires - r.created, 600);
  assert.equal(r.challenge, k.b64u(k.challengeOf(r)));
  assert.deepEqual(r.facts, { files: 1, paths: ['src/a.txt'], bytes: r.facts.bytes, count: 1 });
  assert.ok(r.facts.bytes > 0);
  assert.equal(r.commits.length, 1);
  assert.equal(r.commits[0].sha, TIP());
  assert.match(r.commits[0].text, /Fix the dates/);
  assert.equal(RES(vk), `open ${r.id}`);
  const view = JSON.parse(read(join(ROOT, 'var/lib/claude-push-view/view.json')));
  assert.equal(fs.statSync(join(ROOT, 'var/lib/claude-push-view/view.json')).mode & 0o777, 0o640);
  assert.deepEqual([view.v, view.rp, view.check, view.keys], [1, k.RP, 'ok', [KEY.id]]);
  assert.equal(view.requests[0].id, r.id);
  assert.ok(view.requests[0].left > 590 && view.requests[0].left <= 600);
  for (const x of ['nonce', 'vmkey', 'snap']) assert.ok(!(x in view.requests[0]), x);
  assert.equal(ghRef('refs/heads/vm/fix-1'), '');
  // only the pusher's key and home: never the owner's
  fs.rmSync(join(FAKE, 'ssh.log'));
  approve(r);
  assert.equal(recOf(vk)[0].state, 'pushed');
  assert.equal(ghRef('refs/heads/vm/fix-1'), r.tip);
  assert.equal(RES(vk), `pushed ${r.tip}`);
  assert.deepEqual(k.events(ROOT).filter((e) => e.id === r.id).map((e) => e.to), ['open', 'pushing', 'pushed']);
  assert.deepEqual(fs.readdirSync(INBOX()), []);
  assert.ok(fs.existsSync(join(HOME(), 'mirrors/app.git')));
  for (const l of read(join(FAKE, 'ssh.log')).trim().split('\n')) assert.match(l, /^\S+\/var\/lib\/claude-push\/keys\/vmfetch vmfetch@/);
  assert.ok(fs.existsSync(join(HOME(), 'state/last-tick')));
  // held: a later poll prepares nothing again; a replayed approval moves nothing
  tick({ poll: true });
  approve(r);
  assert.equal(recs().length, 1);
  assert.equal(recOf(vk)[0].state, 'pushed');
});

test('P2 the snapshot moved or deleted after prepare: failed moved-tip, nothing pushed', () => {
  const a = file(), b = file();
  tick({ poll: true });
  const [ra] = recOf(a), [rb] = recOf(b);
  g(APP, 'checkout', '-q', 'vm/fix-1');
  const other = commit(APP, 'later', { 'src/b.txt': 'b\n' });
  g(APP, 'checkout', '-q', 'main');
  g(APP, 'update-ref', `refs/heads/box-push/${a}`, other);
  g(APP, 'update-ref', '-d', `refs/heads/box-push/${b}`);
  approve(ra, { counter: 1 });
  approve(rb, { counter: 2 });
  assert.deepEqual([recOf(a)[0].state, recOf(a)[0].reason], ['failed', 'moved-tip']);
  assert.deepEqual([recOf(b)[0].state, recOf(b)[0].reason], ['failed', 'moved-tip']);
  assert.equal(ghRef('refs/heads/vm/fix-1'), '');
  assert.equal(RES(a), 'failed moved-tip');
});

test('P3 GitHub\'s target moved after prepare: failed moved-target, GitHub left as it was', () => {
  const vk = file();
  tick({ poll: true });
  const [r] = recOf(vk);
  g(APP, 'push', '-q', GH, `${BASE}:refs/heads/vm/fix-1`);
  approve(r);
  assert.deepEqual([recOf(vk)[0].state, recOf(vk)[0].reason], ['failed', 'moved-target']);
  assert.equal(ghRef('refs/heads/vm/fix-1'), BASE);
});

test('P4 trust paths: refused at prepare; at push when the gate changed since (the copy\'s rules); a target outside the list', () => {
  g(APP, 'checkout', '-q', '-b', 'vm/hook', 'main');
  commit(APP, 'settings', { '.claude/settings.json': '{}\n' });
  g(APP, 'checkout', '-q', 'main');
  const bad = file('vm/hook', 'vm/hook'), main = file('main'), ok = file();
  tick({ poll: true });
  assert.deepEqual([recOf(bad)[0].state, recOf(bad)[0].reason], ['refused', 'trust-path']);
  assert.equal(RES(bad), 'refused trust-path');
  assert.deepEqual([recOf(main)[0].state, recOf(main)[0].reason], ['refused', 'bad-target']);
  assert.ok(!read(join(FAKE, 'ssh.log')).includes(`box-push/${main}`), 'no git work for a refused target');
  assert.equal(recOf(ok)[0].state, 'open');
  fs.appendFileSync(join(LIB, 'claude-vm-git.sh'), '\ntrust_why() { [ "${1,,}" != src/a.txt ] || echo "a trust path (test)"; }\n');
  approve(recOf(ok)[0]);
  assert.deepEqual([recOf(ok)[0].state, recOf(ok)[0].reason], ['failed', 'trust-path']);
  assert.equal(ghRef('refs/heads/vm/fix-1'), '');
});

test('P5 the cap: 6 preparations in an hour, the 7th refused cap; refusals before any git work do not count', () => {
  const pre = [file('main'), file('main')];
  const ks = Array.from({ length: 7 }, (_, i) => file('vm/fix-1', 'vm/fix-1', k.now() - i));
  tick({ poll: true });
  for (const vk of pre) assert.equal(recOf(vk)[0].reason, 'bad-target');
  const st = ks.map((vk) => recOf(vk)[0]);
  assert.equal(st.filter((r) => r.state === 'open').length, 6, JSON.stringify(st.map((r) => r.state)));
  const capped = st.filter((r) => r.state === 'refused');
  assert.equal(capped.length, 1);
  assert.equal(capped[0].reason, 'cap');
  assert.equal(RES(capped[0].vmkey), 'refused cap');
  // the cap read from the rendered file only: missing is bad-config (never a default)
  fs.rmSync(join(ROOT, 'etc/selfhost-box/claude-push/cap'));
  const late = file();
  tick({ poll: true });
  assert.equal(recOf(late)[0].reason, 'bad-config');
});

test('P6 deny moves an open request to denied; an approval after it pushes nothing', () => {
  const vk = file();
  tick({ poll: true });
  const [r] = recOf(vk);
  inbox('deny', r.id);
  tick();
  assert.equal(recOf(vk)[0].state, 'denied');
  assert.equal(RES(vk), 'denied');
  approve(r);
  assert.equal(recOf(vk)[0].state, 'denied');
  assert.equal(ghRef('refs/heads/vm/fix-1'), '');
});

test('P7 an expired request prepared again: a new record from it, once; an open one is never prepared again', () => {
  const vk = file();
  tick({ poll: true });
  const [r] = recOf(vk);
  inbox('prepare', r.id);
  tick();
  assert.equal(recs().length, 1, 'open: not prepared again');
  const old = { ...r, created: r.created - 700, expires: r.created - 100 };
  old.challenge = k.b64u(k.challengeOf(old));
  k.writeRecord(ROOT, old);
  tick();
  assert.equal(recOf(vk)[0].state, 'expired');
  assert.equal(RES(vk), 'expired');
  inbox('prepare', r.id);
  tick();
  const [, n] = recOf(vk);
  assert.deepEqual([n.state, n.from, n.vmkey, n.tip], ['open', r.id, vk, r.tip]);
  assert.notEqual(n.nonce, r.nonce);
  assert.equal(RES(vk), `open ${n.id}`);
  inbox('prepare', r.id);
  tick();
  assert.equal(recOf(vk).length, 2);
  approve(n);
  assert.equal(ghRef('refs/heads/vm/fix-1'), r.tip);
});

test('P8 a run stopped between pushing and its record: the next tick marks it unknown, never pushes it', () => {
  const vk = file();
  tick({ poll: true });
  const [r] = recOf(vk);
  const v = k.verify(ROOT, k.assertion(KEY, r), join(LIB, 'claude-push.py'));
  assert.equal(v.out, 'ok', v.err);
  assert.equal(recOf(vk)[0].state, 'pushing');
  tick();
  assert.deepEqual([recOf(vk)[0].state, recOf(vk)[0].reason], ['unknown', 'found pushing: a run stopped mid-push']);
  assert.equal(RES(vk), 'unknown');
  assert.equal(ghRef('refs/heads/vm/fix-1'), '');
});

test('P9 the inbox (R9): links, a hard link, too big, a fifo, bad names, another id, folders, old and fresh .tmp, over 50', () => {
  const vk = file();
  tick({ poll: true });
  const [r] = recOf(vk);
  const good = JSON.stringify(k.assertion(KEY, r));
  const out = join(T, 'outside.json');
  w(out, good);
  fs.symlinkSync(out, join(INBOX(), `assert-${r.id}-${k.hex(8)}.json`));
  fs.linkSync(inbox('assert', r.id, good), join(T, 'second-link.json'));
  inbox('assert', r.id, good.replace('}', `,"pad":"${'x'.repeat(16 << 10)}"}`));
  spawnSync('mkfifo', [join(INBOX(), `assert-${r.id}-${k.hex(8)}.json`)]);
  inbox('assert', r.id, good, 0o666);
  w(join(INBOX(), `approve-${r.id}-${k.hex(8)}.json`), good);
  w(join(INBOX(), 'x.json'), good);
  inbox('assert', k.hex(8), good); // its name's id is not the message's
  fs.mkdirSync(join(INBOX(), `deny-${r.id}-${k.hex(8)}.json`));
  const full = join(INBOX(), `prepare-${r.id}-${k.hex(8)}.json`);
  w(join(full, 'inside'), 'x');
  const fresh = join(INBOX(), `.tmp-${k.hex(8)}`), old = join(INBOX(), `.tmp-${k.hex(8)}`);
  w(fresh, good);
  w(old, good);
  fs.utimesSync(old, k.now() - 60, k.now() - 60);
  const err = tick();
  assert.equal(recOf(vk)[0].state, 'open', err);
  assert.deepEqual(fs.readdirSync(INBOX()).sort(), [fresh, full].map((p) => p.split('/').pop()).sort());
  assert.match(read(join(HOME(), 'state/inbox-stuck')), new RegExp(`^[0-9]+ prepare-${r.id}-`));
  assert.match(err, /inbox: .* removed/);
  fs.rmSync(full, { recursive: true });
  fs.rmSync(fresh);
  for (let i = 0; i < 55; i++) inbox('deny', k.hex(8));
  tick();
  assert.deepEqual(fs.readdirSync(INBOX()), []);
  assert.ok(!fs.existsSync(join(HOME(), 'state/inbox-stuck')));
  approve(r);
  assert.equal(recOf(vk)[0].state, 'pushed');
});

test('P10 R4: an awk that fails stops box-push and the runner at the trust step, never read as "no trust path"; push_gates called plainly; W157: so does a failing private-content check', () => {
  exe(join(T, 'badawk/awk'), 'exit 1');
  const vk = file();
  tick({ poll: true, pre: `${join(T, 'badawk')}:` });
  assert.deepEqual([recOf(vk)[0].state, recOf(vk)[0].reason], ['refused', 'gate-error']);
  // box-push, the owner's tool, with verify's test remote in place of GitHub
  w(join(FAKE, 'user'), 'owner');
  const H = join(ROOT, 'home/owner');
  w(join(H, '.ssh/claude-vm-fetch'), 'not a real key\n');
  const tr = join(H, '.local/share/claude-vm/verify-push-0123abcd/remote.git');
  g(T, 'clone', '-q', '--bare', GH, tr);
  // W157: test mode's corpus stand-ins beside it, the private one holding text no public file holds; the same
  // text as the runner's private repo on its GitHub stand-in
  const ps = join(T, 'ps');
  g(T, 'init', '-q', ps);
  commit(ps, 'p', { 'p.md': 'private words that no public file of this test holds anywhere\n' });
  for (const [n, d] of [['private', ps], ['public', APP]]) {
    g(T, 'init', '-q', '--bare', join(tr, `../corpus-src/${n}.git`));
    g(d, 'push', '-q', join(tr, `../corpus-src/${n}.git`), 'main');
  }
  const py = spawnSync('bash', ['-c', 'command -v python3'], { encoding: 'utf8' }).stdout.trim();
  exe(join(T, 'badpy/python3'), `case " $* " in *" content "*) echo content failed >&2; exit 3 ;; esac\nexec ${py} "$@"`);
  const run = (pre) => spawnSync('bash', [join(LIB, 'box-push.sh'), 'app', 'vm/fix-1'], { encoding: 'utf8', input: 'yes\n',
    env: { ...ENV(pre), BOX_ROOT: ROOT, HOME: H, LC_ALL: 'C', TMPDIR: join(T, 'tmp'), BOX_PUSH_TEST_REMOTE: tr } });
  const p = run(`${join(T, 'badawk')}:`);
  assert.equal(p.status, 1, p.stdout + p.stderr);
  assert.match(p.stdout, /box-push: FAIL: cannot check the (commits|whole) of vm\/fix-1 .*nothing pushed/);
  const b = run(`${join(T, 'badpy')}:`);
  assert.equal(b.status, 1, b.stdout + b.stderr);
  assert.match(b.stdout, /content failed\nbox-push: FAIL: the private-content check failed \(exit 3, above\): nothing pushed/);
  const q = run('');
  assert.equal(q.status, 0, q.stdout + q.stderr);
  assert.match(q.stdout, /box-push: checking vm\/fix-1 against the private repos' text/);
  assert.equal(spawnSync('git', ['-C', tr, 'rev-parse', 'refs/heads/vm/fix-1'], { encoding: 'utf8', env: GENV }).stdout.trim(), TIP());
  // the runner, with a private repo in the box's repos.conf: refused gate-error, then open with the real check
  fs.appendFileSync(join(LIB, 'guest/repos.conf'), 'acme/secret private\n');
  g(T, 'init', '-q', '--bare', join(ROOT, 'github/acme/secret.git'));
  g(ps, 'push', '-q', join(ROOT, 'github/acme/secret.git'), 'main');
  w(join(FAKE, 'user'), 'claude-push');
  const v2 = file();
  tick({ poll: true, pre: `${join(T, 'badpy')}:` });
  assert.deepEqual([recOf(v2)[0].state, recOf(v2)[0].reason], ['refused', 'gate-error']);
  const v3 = file();
  tick({ poll: true });
  assert.equal(recOf(v3)[0].state, 'open', JSON.stringify(recOf(v3)[0]));
  // every caller: push_gates alone on its line
  for (const f of fs.readdirSync(VM).filter((n) => n.endsWith('.sh'))) {
    for (const l of read(join(VM, f)).split('\n').filter((x) => /push_gates/.test(x) && !/^\s*#/.test(x))) {
      if (f === 'claude-vm-git.sh' && /^push_gates\(\) \{$/.test(l)) continue;
      assert.equal(l.trim(), 'push_gates', `${f}: ${l}`);
    }
  }
  assert.equal(read(join(VM, 'box-push.sh')).split('\n').filter((l) => l === 'push_gates').length, 1);
  assert.equal(read(join(VM, 'claude-push-run.sh')).split('\n').filter((l) => l === 'push_gates').length, 1);
});

test('P11 the VM down: no record, no heartbeat lost; the runner refuses names, another user and a home not 0700', () => {
  file();
  w(join(FAKE, 'vm-down'));
  const err = tick({ poll: true });
  assert.match(err, /could not be read/);
  assert.equal(recs().length, 0);
  fs.rmSync(join(FAKE, 'vm-down'));
  const run = (...a) => spawnSync('bash', [join(LIB, 'claude-push-run.sh'), ...a], { encoding: 'utf8', env: { ...ENV(), BOX_ROOT: ROOT } });
  for (const a of [['prepare', '../app', `${k.now()}-${k.hex(8)}`, 'vm/x'], ['prepare', 'app', 'x', 'vm/x'], ['prepare', 'app', `${k.now()}-${k.hex(8)}`, 'vm/../x'],
    ['push', 'app', `${k.now()}-${k.hex(8)}`, 'vm/x', 'abc', 'none', 'acme/app'],
    ['push', 'app', `${k.now()}-${k.hex(8)}`, 'vm/x', '1'.repeat(40), 'none', 'acme/../app'], ['push', 'app', `${k.now()}-${k.hex(8)}`, 'vm/x', '1'.repeat(40), 'none', 'app']]) {
    const p = run(...a);
    assert.equal(p.status, 1, a.join(' '));
    assert.equal(p.stdout, 'refused bad-name\n', a.join(' '));
  }
  assert.equal(run('bundle').status, 2);
  assert.equal(run('push', 'app', `${k.now()}-${k.hex(8)}`, 'vm/x', '1'.repeat(40), 'none').status, 2); // the slug is required
  w(join(FAKE, 'user'), 'owner');
  assert.equal(run('requests').stdout, 'refused bad-setup\n');
  w(join(FAKE, 'user'), 'claude-push');
  fs.chmodSync(HOME(), 0o750);
  assert.equal(run('requests').stdout, 'refused bad-setup\n');
  fs.chmodSync(HOME(), 0o700);
  assert.equal(run('requests').status, 0);
});

test('P12 approve: the swap window (last-bad) and the rendered targets, checked again at approval', () => {
  const one = (rec, prep) => {
    const key = k.newKey();
    const root = k.makeRoot(fs.mkdtempSync(join(T, 'v-')), [key]);
    const r = k.record(rec);
    k.writeRecord(root, r);
    prep?.(root, r);
    return k.verify(root, k.assertion(key, r)).out;
  };
  const bad = (t) => (root) => k.put(root, 'run/claude-push-check/last-bad', `bad ${t}\n`);
  const t = k.now() - 30;
  assert.equal(one({ created: t, expires: t + 600 }, bad(t)), 'refused serve-was-bad');
  assert.equal(one({ created: t, expires: t + 600 }, bad(t + 5)), 'refused serve-was-bad');
  assert.equal(one({ created: t, expires: t + 600 }, bad(t - 1)), 'ok');
  assert.equal(one({}, (root) => k.put(root, 'run/claude-push-check/last-bad', 'bad\n')), 'refused serve-unchecked');
  assert.equal(one({}, (root) => k.put(root, 'run/claude-push-check/last-bad', `bad ${t}\n`, 0o666)), 'refused serve-unchecked');
  assert.equal(one({}, (root) => fs.rmSync(join(root, 'etc/selfhost-box/claude-push/targets'))), 'refused bad-config');
  assert.equal(one({}, (root) => k.put(root, 'etc/selfhost-box/claude-push/targets', 'vm/* main\n')), 'refused bad-config');
  assert.equal(one({}, (root) => k.put(root, 'etc/selfhost-box/claude-push/targets', 'vm/other/*\nmain\n')), 'refused bad-target');
  assert.equal(one({}, (root) => k.put(root, 'etc/selfhost-box/claude-push/targets', 'main\nvm/fix-1\n')), 'ok');
});

// A VM gone wrong: an ssh that answers `requests app` with 1,000 lines (vm-git-serve itself lists at most 20).
function flood() {
  const d = join(T, 'flood');
  exe(join(d, 'ssh'), `for a; do last="$a"; done
if [ "$last" = "requests app" ]; then t=$(date +%s); for ((i = 1; i <= 1000; i++)); do printf '%s-%016x vm/r%d vm/fix-1\n' "$t" "$i" "$i"; done; exit 0; fi
exec "${join(BIN, 'ssh')}" "$@"`);
  return `${d}:`;
}

test('P13 triage fix 8: the runner passes at most 20 requests a repo from the VM and says it skipped the rest', () => {
  const p = spawnSync('bash', [join(LIB, 'claude-push-run.sh'), 'requests'], { encoding: 'utf8', env: { ...ENV(flood()), BOX_ROOT: ROOT } });
  assert.equal(p.status, 0, p.stderr);
  const lines = p.stdout.split('\n').filter(Boolean);
  assert.equal(lines.length, 20, p.stdout.slice(0, 300));
  assert.ok(lines.every((l) => /^req app \d{10}-[0-9a-f]{16} vm\/r\d+ vm\/fix-1$/.test(l)));
  assert.match(p.stderr, /claude-push-run: over 20 requests from the VM for app: rest skipped/);
});

test('P14 triage fix 4 (c): a poll prepares at most 20 new requests a repo, whatever the runner passes', () => {
  // the runner's own limit lifted in the box's copy, so the poll's is what holds
  const run = join(LIB, 'claude-push-run.sh');
  const src = read(run);
  assert.ok(src.includes('[ "$n" -lt 20 ]'));
  w(run, src.replace('[ "$n" -lt 20 ]', '[ "$n" -lt 2000 ]'));
  k.put(ROOT, 'etc/selfhost-box/claude-push/cap', '99\n');
  const err = tick({ poll: true, pre: flood() });
  assert.equal(recs().length, 20, err.slice(-500));
  assert.equal(recs().filter((r) => r.reason === 'cap').length, 0);
});

test('P15 triage fix 4 (b): past 10 refusals before any git work in a repo\'s hour, more write no record (said once), tried again next poll', () => {
  const ks = Array.from({ length: 13 }, (_, i) => file('main', 'vm/fix-1', k.now() - i));
  const err = tick({ poll: true });
  assert.equal(recs().length, 10);
  assert.ok(recs().every((r) => r.state === 'refused' && r.reason === 'bad-target'));
  assert.equal(err.match(/over 10 requests refused before any git work this hour/g)?.length, 1, err);
  const err2 = tick({ poll: true });
  assert.equal(recs().length, 10);
  assert.match(err2, /over 10 requests refused before any git work/);
  // the git-work requests still go through; refusals out of the hour count no more
  const ok = file();
  tick({ poll: true });
  assert.equal(recOf(ok)[0].state, 'open');
  for (const r of recs().filter((x) => x.reason === 'bad-target')) k.writeRecord(ROOT, { ...r, created: r.created - 3700, expires: r.expires - 3700 });
  tick({ poll: true });
  assert.equal(ks.filter((vk) => recOf(vk).length).length, 13);
});

test('P16 triage fix 4 (d): closed records over 8 days old move to store/old (kept); open, pushing, unknown and newer stay; the cap counts the same', () => {
  const t = k.now();
  const old = (state, reason, days) => { const c = t - Math.round(days * 86400); const r = k.record({ repo: 'app', created: c, expires: c + 600, state, reason }); k.writeRecord(ROOT, r); return r; };
  const gone = [old('pushed', 'pushed', 9), old('refused', 'bad-target', 9), old('expired', 'expired', 8.1), old('failed', 'moved-tip', 30), old('denied', 'denied on the page', 9)];
  const kept = [old('open', null, 9), old('unknown', 'found pushing: a run stopped mid-push', 9), old('pushed', 'pushed', 7.9)];
  const recent = Array.from({ length: 5 }, () => old('pushed', 'pushed', 0.001));
  const before = gone.map((r) => read(k.recPath(ROOT, r.id)));
  const a = file(), b = file();
  tick({ poll: true });
  const left = new Set(recs().map((r) => r.id));
  for (const r of gone) assert.ok(!left.has(r.id), `${r.state} archived`);
  assert.deepEqual(gone.map((r) => read(join(STORE(), 'old', `${r.id}.json`))), before);
  assert.equal(fs.statSync(join(STORE(), 'old')).mode & 0o777, 0o700);
  for (const r of [...kept, ...recent]) assert.ok(left.has(r.id), `${r.state} kept`);
  const fresh = [recOf(a)[0], recOf(b)[0]];
  assert.deepEqual(fresh.map((r) => r.state).sort(), ['open', 'refused']); // 5 recent + 1 = 6, the 7th is cap
  assert.equal(fresh.find((r) => r.state === 'refused').reason, 'cap');
  assert.equal(recs().find((r) => r.id === kept[0].id).state, 'expired'); // the open one expired this run
  const clash = old('pushed', 'pushed', 9); // another file of its name in old: never written over, it stays
  w(join(STORE(), 'old', `${clash.id}.json`), '{"other": 1}');
  const twice = old('pushed', 'pushed', 9); // the same bytes there already (a run stopped after the link): moves on
  w(join(STORE(), 'old', `${twice.id}.json`), read(k.recPath(ROOT, twice.id)));
  const err = tick({ poll: true }); // the next run archives the expired one, closed now; the rest stay
  assert.ok(fs.existsSync(k.recPath(ROOT, clash.id)));
  assert.equal(read(join(STORE(), 'old', `${clash.id}.json`)), '{"other": 1}');
  assert.match(err, new RegExp(`${clash.id} not archived`));
  assert.ok(!fs.existsSync(k.recPath(ROOT, twice.id)));
  assert.deepEqual(fs.readdirSync(join(STORE(), 'old')).sort(), [...gone, kept[0], clash, twice].map((r) => `${r.id}.json`).sort());
  for (const r of [kept[1], kept[2], ...recent]) assert.ok(fs.existsSync(k.recPath(ROOT, r.id)));
});

test('P17 triage fix 6: Prepare again after the snapshot moved since the request is refused moved-tip, no new card', () => {
  const vk = file();
  tick({ poll: true });
  const [r] = recOf(vk);
  const old = { ...r, created: r.created - 700, expires: r.created - 100 };
  old.challenge = k.b64u(k.challengeOf(old));
  k.writeRecord(ROOT, old);
  tick();
  assert.equal(recOf(vk)[0].state, 'expired');
  g(APP, 'checkout', '-q', 'vm/fix-1');
  const other = commit(APP, 'later', { 'src/b.txt': 'b\n' });
  g(APP, 'checkout', '-q', 'main');
  g(APP, 'update-ref', `refs/heads/box-push/${vk}`, other);
  inbox('prepare', r.id);
  tick();
  const [, n] = recOf(vk);
  assert.deepEqual([n.state, n.reason, n.from], ['refused', 'moved-tip', r.id]);
  assert.equal(recs().filter((x) => x.state === 'open').length, 0);
  assert.equal(RES(vk), 'refused moved-tip');
});

test('P18 triage fix 7: records dated after now (the clock went back) count toward the cap', () => {
  const t = k.now();
  for (let i = 0; i < 6; i++) k.writeRecord(ROOT, k.record({ repo: 'app', created: t + 1800, expires: t + 2400, state: 'pushed', reason: 'pushed' }));
  const vk = file();
  tick({ poll: true });
  assert.deepEqual([recOf(vk)[0].state, recOf(vk)[0].reason], ['refused', 'cap']);
});

test('P19 triage fix 9: the repo\'s GitHub address changed between request and approval: failed bad-slug, nothing pushed', () => {
  const vk = file();
  tick({ poll: true });
  const [r] = recOf(vk);
  assert.equal(r.slug, 'acme/app');
  w(join(LIB, 'guest/repos.conf'), 'other/app public\n');
  g(T, 'init', '-q', '--bare', join(ROOT, 'github/other/app.git'));
  approve(r);
  assert.deepEqual([recOf(vk)[0].state, recOf(vk)[0].reason], ['failed', 'bad-slug']);
  assert.equal(RES(vk), 'failed bad-slug');
  assert.equal(ghRef('refs/heads/vm/fix-1'), '');
  assert.equal(spawnSync('git', ['-C', join(ROOT, 'github/other/app.git'), 'for-each-ref'], { encoding: 'utf8', env: GENV }).stdout, '');
});

test('P20 triage-2 fix 5: past 10 refusals before any git work, a Prepare again refused cap still writes its record (with from); a VM request writes none', () => {
  const vk = file();
  tick({ poll: true });
  const [r] = recOf(vk);
  const old = { ...r, created: r.created - 700, expires: r.created - 100 };
  old.challenge = k.b64u(k.challengeOf(old));
  k.writeRecord(ROOT, old);
  tick();
  assert.equal(recOf(vk)[0].state, 'expired');
  const t = k.now();
  for (let i = 0; i < 6; i++) k.writeRecord(ROOT, k.record({ repo: 'app', created: t - 60, expires: t + 540, state: 'pushed', reason: 'pushed' }));
  for (let i = 0; i < 10; i++) k.writeRecord(ROOT, k.record({ repo: 'app', created: t - 30, expires: t + 570, state: 'refused', reason: 'bad-target' }));
  const n0 = recs().length;
  inbox('prepare', r.id);
  tick();
  const again = recOf(vk).filter((x) => x.from === r.id);
  assert.equal(again.length, 1, 'the owner\'s Prepare again is never quiet');
  assert.deepEqual([again[0].state, again[0].reason], ['refused', 'cap']);
  assert.equal(RES(vk), 'refused cap');
  assert.equal(recs().length, n0 + 1);
  const vm = file();
  tick({ poll: true });
  assert.equal(recOf(vm).length, 0, 'a VM request past the quiet limit: no record');
});
