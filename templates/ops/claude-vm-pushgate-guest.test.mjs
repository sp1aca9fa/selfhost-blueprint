// Tests for W99 chunk 2 (the push gate's VM side, plan sections 1.5 and 1.9.8): push-request in a session-like
// clone under GUEST_ROOT, the real vm-git-serve in pusher mode (requests, result) and in the owner's mode,
// and guest-setup's PUSHER_PUBKEY: its checks by a real run (stopped at "no user claude" by a fake id) and the
// authorized_keys, results folder and link block, cut from guest-setup.sh between its markers and run alone.
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as ING from './actions-ingest.mjs';

const OPS = dirname(fileURLToPath(import.meta.url));
const GUEST = join(OPS, 'claude-vm/guest');
const FETCH = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIFetchKeyOfTheHostForVmGitServeOnly0123456789ab';
const PUSHER = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIPusherKeyOfTheBoxPushGateForVmGitServe0123456789';
const HEX = '0123456789abcdef';

let T, GROOT;
const read = (p) => (fs.existsSync(p) ? fs.readFileSync(p, 'utf8') : '');
const w = (p, s = '') => { fs.mkdirSync(dirname(p), { recursive: true }); fs.writeFileSync(p, s); };
const vmdir = (repo) => join(GROOT, 'home/claude/code', repo);
const RES = () => join(GROOT, 'var/lib/claude-vm-push/results');
const now = () => Math.floor(Date.now() / 1000);
const vk = (t, h = HEX) => `${t}-${h}`;

const GENV = () => ({ PATH: process.env.PATH, HOME: T, TMPDIR: T, LC_ALL: 'C', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_AUTHOR_NAME: 'Claude', GIT_AUTHOR_EMAIL: 'claude@example.com', GIT_COMMITTER_NAME: 'Claude', GIT_COMMITTER_EMAIL: 'claude@example.com' });
function git(dir, ...args) {
  const p = spawnSync('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'init.defaultBranch=main', '-C', dir, ...args], { encoding: 'utf8', env: GENV() });
  assert.equal(p.status, 0, `git ${args.join(' ')}: ${p.stderr}`);
  return p.stdout.trim();
}
const gitOk = (dir, ...args) => spawnSync('git', ['-C', dir, ...args], { encoding: 'utf8', env: GENV() }).status === 0;
function commit(dir, msg) { git(dir, 'commit', '-q', '--allow-empty', '-m', msg); return git(dir, 'rev-parse', 'HEAD'); }
const refs = (repo, ...pats) => git(vmdir(repo), 'for-each-ref', '--format=%(refname)', ...pats).split('\n').filter(Boolean);

// The session's helper and the box's ops, as the session and as sshd's forced command run them.
// prIn <folder>: run there (status with no repo acts on that folder's repo); pr runs in T, in no repo.
const prIn = (cwd, ...args) => spawnSync('bash', [join(GUEST, 'push-request.sh'), ...args], { cwd, encoding: 'utf8', env: { ...GENV(), GUEST_ROOT: GROOT } });
const pr = (...args) => prIn(T, ...args);
const serve = (cmd, mode = ['pusher']) => spawnSync('bash', [join(GUEST, 'vm-git-serve.sh'), ...mode],
  { encoding: 'utf8', input: '0000', env: { PATH: process.env.PATH, TMPDIR: T, GUEST_ROOT: GROOT, SSH_ORIGINAL_COMMAND: cmd } });
const requests = (repo = 'app') => { const p = serve(`requests ${repo}`); assert.equal(p.status, 0, p.stderr); return p.stdout.split('\n').filter(Boolean); };
// pair <repo> <vmkey> <branch> <target> [<sha>]: a request as push-request makes it, planted directly.
function pair(repo, k, br, tg) {
  git(vmdir(repo), 'symbolic-ref', `refs/box-push/${k}/${tg}`, `refs/heads/${br}`);
  git(vmdir(repo), 'update-ref', `refs/heads/box-push/${k}`, 'HEAD');
}

let TIP;
beforeEach(() => {
  T = fs.mkdtempSync(join(tmpdir(), 'pushgate-guest-'));
  GROOT = join(T, 'groot');
  w(join(GROOT, '.guest-test-root'));
  // root's copy (vm-git-serve) and the sessions' (push-request, W148), as guest-setup writes both
  for (const d of ['claude-vm', 'claude-session']) w(join(GROOT, `etc/${d}/repos.conf`), 'acme/app public\nacme/tool public\nacme/inner private app sub/inner\n');
  fs.mkdirSync(RES(), { recursive: true });
  for (const [repo, dir] of [['app', vmdir('app')], ['tool', vmdir('tool')], ['inner', join(vmdir('app'), 'sub/inner')]]) {
    fs.mkdirSync(dir, { recursive: true });
    git(dir, 'init', '-q');
    commit(dir, `${repo} 1`);
    git(dir, 'branch', 'vm/fix-1');
  }
  TIP = git(vmdir('app'), 'rev-parse', 'HEAD');
});
afterEach(() => fs.rmSync(T, { recursive: true, force: true }));

test('push-request files a snapshot branch and a symref; the pusher lists it; the snapshot stays when the branch moves', () => {
  const p = pr('app', 'vm/fix-1');
  assert.equal(p.status, 0, p.stderr);
  const m = /filed ([0-9]{10}-[0-9a-f]{16}): push vm\/fix-1 \([0-9a-f]{12}\) to vm\/fix-1 in app/.exec(p.stdout);
  assert.ok(m, p.stdout);
  const k = m[1];
  assert.ok(Math.abs(Number(k.split('-')[0]) - now()) < 60);
  assert.equal(git(vmdir('app'), 'rev-parse', `refs/heads/box-push/${k}`), TIP);
  assert.equal(git(vmdir('app'), 'symbolic-ref', `refs/box-push/${k}/vm/fix-1`), 'refs/heads/vm/fix-1');
  assert.deepEqual(requests(), [`${k} vm/fix-1 vm/fix-1`]);
  git(vmdir('app'), 'checkout', '-q', 'vm/fix-1');
  const moved = commit(vmdir('app'), 'later');
  assert.notEqual(moved, TIP);
  assert.equal(git(vmdir('app'), 'rev-parse', `refs/heads/box-push/${k}`), TIP);
  assert.deepEqual(requests(), [`${k} vm/fix-1 vm/fix-1`]);
  // the snapshot is a branch: the pusher's size and upload-pack take it as is
  const s = serve(`size app box-push/${k} ${TIP}`);
  assert.equal(s.status, 0, s.stderr);
  assert.deepEqual(requests('tool'), []);
});

test('push-request: another target, a repo inside another, and requests newest first', () => {
  const a = pr('app', 'vm/fix-1', 'vm/other');
  assert.equal(a.status, 0, a.stderr);
  const p = pr('inner', 'vm/fix-1');
  assert.equal(p.status, 0, p.stderr);
  assert.match(requests('app')[0], /^[0-9]{10}-[0-9a-f]{16} vm\/fix-1 vm\/other$/);
  assert.match(requests('inner')[0], /^[0-9]{10}-[0-9a-f]{16} vm\/fix-1 vm\/fix-1$/);
  const t = now();
  for (let i = 1; i <= 25; i++) pair('tool', vk(t - 1000 + i, i.toString(16).padStart(16, '0')), 'vm/fix-1', 'vm/fix-1');
  const l = requests('tool');
  assert.equal(l.length, 20);
  assert.equal(l[0], `${vk(t - 975, (25).toString(16).padStart(16, '0'))} vm/fix-1 vm/fix-1`);
  assert.deepEqual(l, [...l].sort().reverse());
  assert.equal(l.at(-1).split(' ')[0], vk(t - 994, (6).toString(16).padStart(16, '0')));
});

test('requests skips every pair that is not a whole, plain one', () => {
  const d = vmdir('app'), t = now();
  const good = vk(t - 10, 'f'.repeat(16));
  pair('app', good, 'vm/fix-1', 'vm/fix-1');
  git(d, 'update-ref', `refs/heads/box-push/${vk(t - 20, 'a'.repeat(16))}`, 'HEAD'); // snapshot only
  git(d, 'symbolic-ref', `refs/box-push/${vk(t - 30, 'b'.repeat(16))}/vm/fix-1`, 'refs/heads/vm/fix-1'); // symref only
  git(d, 'update-ref', `refs/box-push/${vk(t - 40, 'c'.repeat(16))}/vm/fix-1`, 'HEAD'); // a plain ref, not a symref
  git(d, 'update-ref', `refs/heads/box-push/${vk(t - 40, 'c'.repeat(16))}`, 'HEAD');
  git(d, 'tag', 't1');
  git(d, 'symbolic-ref', `refs/box-push/${vk(t - 50, 'd'.repeat(16))}/vm/fix-1`, 'refs/tags/t1'); // outside refs/heads
  git(d, 'update-ref', `refs/heads/box-push/${vk(t - 50, 'd'.repeat(16))}`, 'HEAD');
  git(d, 'branch', 'vm/a@b');
  pair('app', vk(t - 60, 'e'.repeat(16)), 'vm/a@b', 'vm/fix-1'); // a branch name outside bname
  pair('app', vk(t - 70, '1'.repeat(16)), 'vm/fix-1', 'vm/x@y'); // a target name outside bname
  pair('app', vk(t - 80, '2'.repeat(16)), 'box-push/' + vk(t - 10, 'f'.repeat(16)), 'vm/fix-1'); // a snapshot as the branch
  pair('app', vk(t - 90, '3'.repeat(16)), 'vm/fix-1', 'vm/fix-1'); // two symrefs for one vmkey
  git(d, 'symbolic-ref', `refs/box-push/${vk(t - 90, '3'.repeat(16))}/vm/two`, 'refs/heads/vm/fix-1');
  pair('app', vk(t - 8 * 86400, '4'.repeat(16)), 'vm/fix-1', 'vm/fix-1'); // over 7 days old
  pair('app', vk(t + 2 * 86400, '5'.repeat(16)), 'vm/fix-1', 'vm/fix-1'); // over 1 day ahead
  git(d, 'branch', 'vm/gone');
  pair('app', vk(t - 110, '7'.repeat(16)), 'vm/gone', 'vm/gone');
  git(d, 'branch', '-D', 'vm/gone'); // its branch deleted: the symref dangles
  git(d, 'update-ref', `refs/heads/box-push/${t - 120}-xyz`, 'HEAD'); // not a vmkey
  git(d, 'symbolic-ref', `refs/box-push/${t - 120}-xyz/vm/fix-1`, 'refs/heads/vm/fix-1');
  assert.deepEqual(requests(), [`${good} vm/fix-1 vm/fix-1`]);
  // a pair one day ahead (the VM's clock may lag the box's) still counts
  pair('app', vk(t + 86000, '8'.repeat(16)), 'vm/fix-1', 'vm/fix-1');
  assert.equal(requests()[0], `${vk(t + 86000, '8'.repeat(16))} vm/fix-1 vm/fix-1`);
});

test('pusher mode allows only upload-pack, size, requests and result; the owner key keeps its ops; any other mode is refused', () => {
  for (const c of ['bundle app', `bundle app vm/fix-1 ${TIP}`, 'heads app', 'requests', 'requests app extra', 'result app', 'push app', 'todos', 'todos app x', 'todos ../app', 'todo-ok app', 'todo-ok\n']) {
    const p = serve(c);
    assert.equal(p.status, 1, c);
    assert.match(p.stderr, /the push gate's key: only git-upload-pack, size, requests, result and todos, on a listed repo, and todo-ok\)$/m, c);
  }
  for (const c of ['requests app', `result app ${vk(now())} denied`, 'todos app', 'todo-ok']) {
    const p = serve(c, []);
    assert.equal(p.status, 1, c);
    assert.match(p.stderr, /refused: '.*' \(only git-upload-pack, size, bundle and heads, on a listed repo\)$/m, c);
  }
  const h = serve('heads app', []);
  assert.equal(h.status, 0, h.stderr);
  assert.match(h.stdout, new RegExp(`^${TIP} main$`, 'm'));
  for (const mode of [['owner'], ['pusher', 'x'], ['Pusher'], ['']]) {
    const p = serve('requests app', mode);
    assert.equal(p.status, 1, mode.join(','));
    assert.match(p.stderr, /refused: mode/);
  }
  assert.match(serve('requests nope').stderr, /'nope' is not in repos.conf/);
  assert.match(serve('git-upload-pack \'app\'').stdout, /^[0-9a-f]{4}[0-9a-f]{40} /);
});

test('result writes only the grammar, by rename, 0644, in the repo folder', () => {
  const k = vk(now());
  for (const line of ['queued', `open ${HEX}`, 'refused moved-tip', 'denied', 'expired', `pushed ${TIP}`, 'failed push-failed', 'unknown',
    'refused a', 'filed V12', 'filed check-3', 'waiting github-away', `failed ${'x'.repeat(40)}`]) {
    const p = serve(`result app ${k} ${line}`);
    assert.equal(p.status, 0, `${line}: ${p.stderr}`);
    assert.equal(read(join(RES(), 'app', k)), `${line}\n`);
  }
  assert.equal(fs.statSync(join(RES(), 'app', k)).mode & 0o777, 0o644);
  assert.equal(fs.statSync(join(RES(), 'app')).mode & 0o777, 0o755);
  assert.deepEqual(fs.readdirSync(join(RES(), 'app')), [k]);
  for (const c of [`result app ${k} open 0123`, `result app ${k} pushed ${TIP.toUpperCase()}`, `result app ${k} refused Bad`,
    `result app ${k} refused ${'x'.repeat(41)}`, `result app ${k} denied x`, `result app ${k} denied\nqueued`, `result app ${k} `,
    `result app ${k} filed`, `result app ${k} filed -V1`, `result app ${k} filed V1 x`, `result app ${k} filed ${'V'.repeat(41)}`, `result app ${k} waiting`, `result app ${k} waiting X`,
    `result app ${k} failed`, `result app ${k} refused 1x`, `result app ../x ${'1'.repeat(10)}-${HEX} denied`,
    `result app 123-${HEX} denied`, `result app ${k.toUpperCase()}X denied`, `result app ${k}/x denied`, `result ../app ${k} denied`]) {
    const p = serve(c);
    assert.equal(p.status, 1, c);
    assert.match(p.stderr, /refused: /, c);
  }
  assert.equal(read(join(RES(), 'app', k)), `${'failed ' + 'x'.repeat(40)}\n`);
  assert.match(serve(`result nope ${k} denied`).stderr, /'nope' is not in repos.conf/);
  // the folder is guest-setup's: absent (the gate off) or a link, nothing is written
  fs.rmSync(join(RES(), 'tool'), { recursive: true, force: true });
  fs.symlinkSync(join(T, 'elsewhere'), join(RES(), 'tool'));
  fs.mkdirSync(join(T, 'elsewhere'));
  const l = serve(`result tool ${k} denied`);
  assert.equal(l.status, 1);
  assert.match(l.stderr, /results\/tool is a link/);
  assert.deepEqual(fs.readdirSync(join(T, 'elsewhere')), []);
  fs.rmSync(RES(), { recursive: true });
  const off = serve(`result app ${k} denied`);
  assert.equal(off.status, 1);
  assert.match(off.stderr, /no results folder \/var\/lib\/claude-vm-push\/results \(the push gate is off/);
});

test('result keeps at most 4000 a repo: the oldest go, never the one just written', () => {
  const dir = join(RES(), 'app'), t = now();
  fs.mkdirSync(dir);
  for (let i = 0; i < 4005; i++) {
    const p = join(dir, vk(t - 10000 + i, i.toString(16).padStart(16, '0')));
    w(p, 'queued\n');
    fs.utimesSync(p, t - 10000 + i, t - 10000 + i);
  }
  w(join(dir, 'notes'), 'x\n'); // not a vmkey: never counted or removed
  // the one written is the oldest name and was the oldest file: it stays all the same
  const oldest = vk(t - 10000, (0).toString(16).padStart(16, '0'));
  const p = serve(`result app ${oldest} expired`);
  assert.equal(p.status, 0, p.stderr);
  const left = fs.readdirSync(dir).filter((n) => n !== 'notes').sort();
  assert.equal(left.length, 4000);
  assert.ok(left.includes(oldest));
  assert.equal(read(join(dir, oldest)), 'expired\n');
  // 4004 others, 3999 kept: the 5 oldest go
  for (let i = 1; i <= 5; i++) assert.ok(!left.includes(vk(t - 10000 + i, i.toString(16).padStart(16, '0'))), String(i));
  assert.ok(left.includes(vk(t - 10000 + 6, (6).toString(16).padStart(16, '0'))));
  assert.ok(fs.existsSync(join(dir, 'notes')));
});

test('push-request deletes its pairs older than 7 days, dangling symrefs included, and keeps younger ones', () => {
  const d = vmdir('app'), t = now();
  const old1 = vk(t - 8 * 86400, 'a'.repeat(16)), old2 = vk(t - 9 * 86400, 'b'.repeat(16)), young = vk(t - 6 * 86400, 'c'.repeat(16));
  pair('app', old1, 'vm/fix-1', 'vm/fix-1');
  git(d, 'branch', 'vm/gone');
  pair('app', old2, 'vm/gone', 'vm/gone');
  git(d, 'branch', '-D', 'vm/gone');
  git(d, 'symbolic-ref', `refs/box-push/${vk(t - 10 * 86400, 'd'.repeat(16))}/vm/lone`, 'refs/heads/vm/fix-1'); // a symref with no snapshot
  pair('app', young, 'vm/fix-1', 'vm/fix-1');
  git(d, 'pack-refs', '--all');
  const p = pr('app', 'vm/fix-1');
  assert.equal(p.status, 0, p.stderr);
  const k = /filed (\S+):/.exec(p.stdout)[1];
  assert.deepEqual(refs('app', 'refs/heads/box-push/').sort(), [`refs/heads/box-push/${k}`, `refs/heads/box-push/${young}`].sort());
  assert.deepEqual(fs.readdirSync(join(d, '.git/refs/box-push')).sort(), [k, young].sort());
  assert.ok(gitOk(d, 'symbolic-ref', `refs/box-push/${young}/vm/fix-1`));
  // each delete is no-deref (git's option holds for one command): no symref's branch goes with it
  assert.equal(git(d, 'rev-parse', 'refs/heads/vm/fix-1'), TIP);
  assert.equal(git(d, 'rev-parse', 'refs/heads/main'), TIP);
  assert.deepEqual(requests().map((l) => l.split(' ')[0]), [k, young]);
});

test('push-request refuses what the box would not take, and files nothing', () => {
  const none = () => assert.deepEqual(refs('app', 'refs/heads/box-push/', 'refs/box-push/'), []);
  for (const [args, re] of [
    [['app', 'vm/none'], /no branch 'vm\/none' in app/],
    [['nope', 'vm/fix-1'], /'nope' is not a repo in this VM/],
    [['app', 'box-push/x'], /'box-push\/x' is not a branch name/],
    [['app', 'vm/fix-1', 'box-push/x'], /'box-push\/x' is not a target name/],
    [['app', 'vm/fix-1', 'vm/a..b'], /'vm\/a..b' is not a target name/],
    [['app', 'vm/fix-1', '-x'], /'-x' is not a target name/],
    [['../app', 'vm/fix-1'], /'..\/app' is not a repo name/],
    [['app', 'vm/fix-1', 'vm/x', 'more'], /usage/],
    [['app'], /usage/],
    [[], /usage/],
  ]) {
    const p = pr(...args);
    assert.notEqual(p.status, 0, args.join(' '));
    assert.match(p.stderr, re, args.join(' '));
  }
  none();
  fs.rmSync(RES(), { recursive: true });
  const off = pr('app', 'vm/fix-1');
  assert.equal(off.status, 1);
  assert.match(off.stderr, /the push gate is off in this VM/);
  none();
  const s = pr('status');
  assert.equal(s.status, 1);
  assert.match(s.stderr, /the push gate is off in this VM/);
});

test('push-request status: each result in words; none yet is waiting, then not picked up after 5 min', () => {
  const t = now(), dir = join(RES(), 'app');
  const ks = {};
  const lines = { queued: /picked up by the box, being prepared/, [`open ${HEX}`]: /waiting for the owner's approval on the phone \(request 0123456789abcdef\)/,
    'refused moved-tip': /refused by the box: moved-tip/, denied: /the owner declined it/, expired: /expired before the owner approved it/,
    [`pushed ${TIP}`]: new RegExp(`pushed ${TIP} to GitHub`), 'failed push-failed': /the push failed: push-failed/,
    unknown: /the box does not know this request/, 'pushed nothex': /unreadable result from the box/ };
  fs.mkdirSync(dir);
  Object.keys(lines).forEach((l, i) => {
    const k = vk(t - 100 - i, i.toString(16).padStart(16, '0'));
    ks[l] = k;
    pair('app', k, 'vm/fix-1', 'vm/fix-1');
    w(join(dir, k), `${l}\n`);
  });
  const fresh = vk(t - 30, 'e'.repeat(16)), stale = vk(t - 400, 'f'.repeat(16));
  pair('app', fresh, 'vm/fix-1', 'vm/other');
  pair('tool', stale, 'vm/fix-1', 'vm/fix-1');
  const p = pr('status');
  assert.equal(p.status, 0, p.stderr);
  assert.match(p.stdout, /^app:$/m);
  assert.match(p.stdout, /^tool:$/m);
  assert.match(p.stdout, new RegExp(`^  ${fresh} vm/fix-1 -> vm/other: waiting for the box to pick it up$`, 'm'));
  assert.match(p.stdout, new RegExp(`^  ${stale} vm/fix-1 -> vm/fix-1: not picked up after 5 min`, 'm'));
  for (const [l, re] of Object.entries(lines)) {
    const row = p.stdout.split('\n').find((x) => x.startsWith(`  ${ks[l]} `));
    assert.ok(row, l);
    assert.match(row, re, l);
  }
  const one = pr('status', 'tool');
  assert.equal(one.status, 0, one.stderr);
  assert.doesNotMatch(one.stdout, /^app:/m);
  assert.match(pr('status', 'a/b').stderr, /'a\/b' is not a repo name/);
});

test('push-request W148: reads /etc/claude-session/repos.conf; only the old path is a refusal, status too; a repo it cannot see is named on stderr when asked for, on stdout in the no-repo list', () => {
  fs.rmSync(join(GROOT, 'etc/claude-session'), { recursive: true });
  for (const args of [['app', 'vm/fix-1'], ['status'], ['status', 'app']]) {
    const p = pr(...args);
    assert.equal(p.status, 1, args.join(' '));
    assert.equal(p.stderr, 'push-request: cannot read /etc/claude-session/repos.conf\n', args.join(' '));
    assert.equal(p.stdout, '', args.join(' '));
  }
  assert.deepEqual(refs('app', 'refs/heads/box-push/', 'refs/box-push/'), []);
  w(join(GROOT, 'etc/claude-session/repos.conf'), read(join(GROOT, 'etc/claude-vm/repos.conf')));
  const f = pr('app', 'vm/fix-1');
  assert.equal(f.status, 0, f.stderr);
  // tool's clone gone (or hidden by the session's read block): in the no-repo list a stdout line without the
  // push-request: prefix (sessions report those as errors), the others still listed, exit 0; asked for by name:
  // an error on stderr
  fs.rmSync(vmdir('tool'), { recursive: true });
  const p = pr('status');
  assert.equal(p.status, 0, p.stderr);
  assert.equal(p.stderr, '');
  assert.match(p.stdout, /^tool: not visible from this session \(or not cloned\)$/m);
  assert.match(p.stdout, /^app:$/m);
  assert.doesNotMatch(p.stdout, /^tool:$/m);
  assert.equal(pr('status', 'tool').stderr, 'push-request: tool: not visible from this session (or not cloned)\n');
});

// W148 fix round 1: a session sees only its own repo, so status with no repo acts on the current folder's (by git's
// common dir: a worktree or a submodule's checkout too); a folder in no listed repo gets every repo.
test('push-request W148: status with no repo: the current folder\'s repo (a worktree, a folder inside, a submodule), else every repo', () => {
  for (const x of ['app', 'tool', 'inner']) assert.equal(pr(x, 'vm/fix-1').status, 0, x);
  // inner as a submodule: its git folder in app's .git/modules, a .git file in its checkout
  const inner = join(vmdir('app'), 'sub/inner'), mod = join(vmdir('app'), '.git/modules/inner');
  // W135 part 2b (C1): a submodule is a 5-field row, its git folder found from the row, never from its checkout
  for (const d of ['claude-vm', 'claude-session']) w(join(GROOT, `etc/${d}/repos.conf`), 'acme/app public\nacme/tool public\nacme/inner private app sub/inner inner\n');
  fs.mkdirSync(dirname(mod), { recursive: true });
  fs.renameSync(join(inner, '.git'), mod);
  w(join(inner, '.git'), `gitdir: ${mod}\n`);
  git(inner, 'config', 'core.worktree', inner);
  git(vmdir('app'), 'worktree', 'add', '-q', join(T, 'wt'), 'vm/fix-1');
  fs.rmSync(vmdir('tool'), { recursive: true }); // hidden from the session: never named when not asked for
  w(join(vmdir('app'), 'src/x'), '');
  const only = (cwd, repo) => {
    const p = prIn(cwd, 'status');
    assert.deepEqual([p.status, p.stderr], [0, ''], cwd);
    assert.deepEqual(p.stdout.split('\n').filter((l) => /^\S/.test(l)), [`${repo}:`], cwd);
  };
  only(join(T, 'wt'), 'app');
  only(join(vmdir('app'), 'src'), 'app');
  only(vmdir('app'), 'app');
  only(inner, 'inner');
  // in no listed repo (no repo at all, or another one): every repo, the hidden one named
  fs.mkdirSync(join(T, 'other')); git(join(T, 'other'), 'init', '-q');
  for (const cwd of [T, join(T, 'other')]) {
    const p = prIn(cwd, 'status');
    assert.equal(p.status, 0, p.stderr);
    assert.equal(p.stderr, '', cwd);
    assert.deepEqual(p.stdout.split('\n').filter((l) => /^\S/.test(l)),
      ['app:', 'tool: not visible from this session (or not cloned)', 'inner:'], cwd);
  }
});

// --- guest-setup ---
// --- W135 part 2b (plan C1, C2): todo-file, and push-request reaching a private repo by its git folder ---
// layout() (the one fixture builder, cut e): the shipped repos.conf and todo.conf; each repo as setup leaves it (a
// submodule's git folder in its parent's .git/modules with a relative core.worktree, the blueprint's private/ a
// nested clone), origin/main set by hand, a linked worktree of each top-level repo, and root's read-only copy of
// each list (its kinds, and items with the ids A3 and W7).
const C = (p) => join(GROOT, 'home/claude/code', p);
const WT = (repo) => C(`${repo}/.claude/worktrees/w`);
let GD;
const gdOf = () => ({ kanri: C('kanri/.git'), 'saku-private': C('saku/.git/modules/plugins'), 'tora-collectors': C('tora-v2/.git/modules/collectors'),
  'selfhost-blueprint-private': C('selfhost-blueprint/private/.git') });
const TOPS = ['saku', 'tora-v2', 'kanri', 'selfhost-blueprint'];
// --work-tree: a submodule's core.worktree may name a checkout a test removed
const gdo = (gd, ...a) => git(T, `--git-dir=${gd}`, `--work-tree=${T}`, ...a);
const ENTRY = /^todo-file: vm\/todo-([0-9]{10}-[0-9a-f]{16}) ([0-9a-f]{12}) in (\S+)$/m;
function layout() {
  GD = gdOf();
  for (const d of ['claude-vm', 'claude-session']) w(join(GROOT, `etc/${d}/repos.conf`), read(join(GUEST, 'repos.conf')));
  w(join(GROOT, 'etc/claude-session/todo.conf'), read(join(GUEST, 'todo.conf')));
  for (const repo of TOPS) { fs.mkdirSync(C(repo), { recursive: true }); git(C(repo), 'init', '-q'); commit(C(repo), repo); }
  const top = { kanri: C('kanri'), 'saku-private': C('saku/private'), 'tora-collectors': C('tora-v2/collectors'), 'selfhost-blueprint-private': C('selfhost-blueprint/private') };
  for (const [list, up] of [['saku-private', '../../../private'], ['tora-collectors', '../../../collectors'], ['selfhost-blueprint-private', '']]) {
    fs.mkdirSync(top[list], { recursive: true });
    if (up) { fs.mkdirSync(dirname(GD[list]), { recursive: true }); git(T, 'init', '-q', `--separate-git-dir=${GD[list]}`, top[list]); git(top[list], 'config', 'core.worktree', up); } else git(top[list], 'init', '-q');
  }
  for (const [list, gd] of Object.entries(GD)) {
    w(join(top[list], 'list.md'), `${list}\n`); git(top[list], 'add', 'list.md'); commit(top[list], `${list} 1`);
    gdo(gd, 'update-ref', 'refs/remotes/origin/main', 'HEAD');
  }
  for (const repo of TOPS) git(C(repo), 'worktree', 'add', '-q', '-b', 'w', WT(repo));
  for (const l of read(join(GUEST, 'todo.conf')).split('\n').filter((x) => x && !x.startsWith('#'))) {
    const [list, , dir] = l.split(/\s+/), d = join(GROOT, `opt/claude-vm/todo/${list}/current/${dir}`);
    w(join(d, '_config.json'), JSON.stringify({ sections: ['step', 'comment', 'idea'].map((kind) => ({ kind, heading: kind })) }));
    for (const id of ['A3', 'W7']) w(join(d, `${id}.md`), `---\nid: ${id}\nkind: step\ntitle: x\n---\nbody\n`);
  }
  reindex();
}
// reindex(): each list's id index from its copy (W157 D2b), by vm-base.py's own id_index and put_index, as its todo
// run writes it after a copy; run again after a test edits a copy.
const VB = `import importlib.util, sys
s = importlib.util.spec_from_file_location("vb", sys.argv[1]); m = importlib.util.module_from_spec(s); s.loader.exec_module(m)
for l in open(sys.argv[3]):
    w = l.split()
    if w and not w[0].startswith("#"):
        m.put_index(sys.argv[2] + "/opt/claude-vm/todo-ids", w[0], m.id_index(sys.argv[2] + "/opt/claude-vm/todo/" + w[0] + "/current", w[1:], "0" * 40, "2026-12-18 09:00 UTC"))`;
function reindex() {
  const p = spawnSync('python3', ['-I', '-c', VB, join(GUEST, 'vm-base.py'), GROOT, join(GROOT, 'etc/claude-session/todo.conf')], { encoding: 'utf8' });
  assert.equal(p.status, 0, p.stderr);
}
// tf <folder> <args> [<stdin>] [<env>]: todo-file as a session runs it (python3 -I; push-request beside it).
const tf = (cwd, args, input = '', env = {}) => spawnSync('python3', ['-I', join(GUEST, 'todo-file.py'), ...args],
  { cwd, input, encoding: 'utf8', env: { ...GENV(), GUEST_ROOT: GROOT, TZ: 'UTC', ...env } });
const prAt = (cwd, ...args) => spawnSync('bash', [join(GUEST, 'push-request.sh'), ...args], { cwd, encoding: 'utf8', env: { ...GENV(), GUEST_ROOT: GROOT } });
// gsnap(): every ref of every git folder, each index (size, mtime) and each checkout's status, minus the refs an
// entry and its request add (plan F5). GIT_OPTIONAL_LOCKS=0: the status never rewrites an index itself.
function gsnap() {
  const o = {};
  for (const gd of [...Object.values(GD), C('saku/.git'), C('tora-v2/.git'), C('selfhost-blueprint/.git')]) {
    o[gd] = gdo(gd, 'for-each-ref', '--format=%(refname) %(objectname)').split('\n').filter((l) => !/^refs\/(heads\/vm\/todo-|heads\/box-push\/|box-push\/)/.test(l)).join('\n');
    for (const f of fs.readdirSync(gd, { recursive: true }).filter((x) => /(^|\/)index$/.test(x))) o[`${gd}/${f}`] = `${fs.statSync(join(gd, f)).size}:${fs.statSync(join(gd, f)).mtimeMs}`;
  }
  for (const d of [...TOPS.flatMap((r) => [C(r), WT(r)]), C('saku/private'), C('tora-v2/collectors'), C('selfhost-blueprint/private')]) {
    o[d] = spawnSync('git', ['-C', d, 'status', '--porcelain', '--ignored'], { encoding: 'utf8', env: { ...GENV(), GIT_OPTIONAL_LOCKS: '0' } }).stdout;
  }
  return o;
}
const entries = (gd) => gdo(gd, 'for-each-ref', '--format=%(refname)', 'refs/heads/vm/', 'refs/heads/verify-*').split('\n').filter(Boolean);
const noEntries = () => { for (const gd of Object.values(GD)) assert.deepEqual(entries(gd), [], gd); };

test('todo-file F5, F6, F16: from a worktree of saku, tora-v2 and kanri, the blueprint main checkout and a submodule, one plumbing commit on origin/main in the list\'s own git folder, then its push request; nothing else changed', () => {
  layout();
  const before = gsnap();
  for (const [cwd, list, me] of [[WT('saku'), 'saku-private', 'saku'], [WT('tora-v2'), 'tora-collectors', 'tora-v2'], [WT('kanri'), 'kanri', 'kanri'],
    [C('selfhost-blueprint'), 'selfhost-blueprint-private', 'selfhost-blueprint'], [C('saku/private'), 'saku-private', 'saku-private']]) {
    const p = tf(cwd, ['new', 'step', 'W', `Rehearsal ${me} #1`], 'Owner: renew the domain\nsee A122\n');
    assert.equal(p.status, 0, `${cwd}: ${p.stderr}`);
    const m = ENTRY.exec(p.stdout);
    assert.ok(m, p.stdout);
    const [, key, sha, where] = m, gd = GD[list], br = `refs/heads/vm/todo-${key}`;
    assert.equal(where, list);
    const f = new RegExp(`filed ([0-9]{10}-[0-9a-f]{16}): push vm/todo-${key} \\(${sha}\\) to vm/todo-${key} in ${list}\\b`).exec(p.stdout);
    assert.ok(f, p.stdout);
    assert.equal(gdo(gd, 'log', '-1', '--format=%P', br), gdo(gd, 'rev-parse', 'refs/remotes/origin/main'));
    assert.equal(gdo(gd, 'diff-tree', '-r', '--no-renames', '--name-status', `${br}^`, br), `A\tvm-todo/${key}.md`);
    assert.equal(gdo(gd, 'cat-file', 'blob', `${br}:vm-todo/${key}.md`),
      `vm-todo 1\nkey: ${key}\nkind: step\nprefix: W\ntitle: Rehearsal ${me} #1\nfrom: ${me}\n---\nOwner: renew the domain\nsee A122`);
    assert.equal(gdo(gd, 'log', '-1', '--format=%an <%ae>|%cn <%ce>|%s', br), `Claude VM <vm@invalid>|Claude VM <vm@invalid>|vm-todo: step W: Rehearsal ${me} #1`);
    // fix 1: the message is that one line and its newline, nothing else; the PC's filer rebuilds the same bytes
    const raw = spawnSync('git', [`--git-dir=${gd}`, 'cat-file', 'commit', br], { env: GENV() }).stdout;
    const msg = raw.subarray(raw.indexOf('\n\n') + 2).toString('utf8');
    assert.equal(msg, `vm-todo: step W: Rehearsal ${me} #1\n`);
    if (ING.subjectOf) assert.equal(ING.subjectOf(ING.parseEntry(gdo(gd, 'cat-file', 'blob', `${br}:vm-todo/${key}.md`), key)), msg);
    assert.equal(gdo(gd, 'symbolic-ref', `refs/box-push/${f[1]}/vm/todo-${key}`), br);
  }
  assert.deepEqual(gsnap(), before);
  for (const r of ['saku', 'tora-v2', 'selfhost-blueprint']) assert.deepEqual(entries(C(`${r}/.git`)), [], r);
  // a note: a comment entry naming the id
  const n = tf(WT('kanri'), ['note', 'A3'], 'Seen from the phone.\n');
  assert.equal(n.status, 0, n.stderr);
  const k = ENTRY.exec(n.stdout)[1];
  assert.equal(gdo(GD.kanri, 'cat-file', 'blob', `vm/todo-${k}:vm-todo/${k}.md`), `vm-todo 1\nkey: ${k}\nkind: comment\nprefix: A\nnote: A3\nfrom: kanri\n---\nSeen from the phone.`);
  assert.equal(gdo(GD.kanri, 'log', '-1', '--format=%B', `vm/todo-${k}`), 'vm-todo: note on A3');
  assert.equal(ING.subjectOf?.(ING.parseEntry(gdo(GD.kanri, 'cat-file', 'blob', `vm/todo-${k}:vm-todo/${k}.md`), k)), 'vm-todo: note on A3\n');
  // an empty body: the header alone
  const e = tf(WT('kanri'), ['new', 'idea', 'W', 'No body'], '');
  assert.equal(e.status, 0, e.stderr);
  const ek = ENTRY.exec(e.stdout)[1];
  assert.equal(gdo(GD.kanri, 'cat-file', 'blob', `vm/todo-${ek}:vm-todo/${ek}.md`), `vm-todo 1\nkey: ${ek}\nkind: idea\nprefix: W\ntitle: No body\nfrom: kanri\n---`);
});

test('todo-file F1: the saku submodule\'s checkout gone, todo-file and push-request still reach its git folder, through the VM\'s git wrapper', () => {
  layout();
  // the wrapper as guest-setup installs it (its own root; the package's git as git.distrib; the exec path) and the
  // git folders setup records
  const root = fs.realpathSync(GROOT), bin = join(root, 'opt/claude-vm/bin'), wrap = join(bin, 'git'), ex = join(root, 'opt/claude-vm/git-exec');
  const realGit = spawnSync('bash', ['-c', 'type -P git'], { encoding: 'utf8' }).stdout.trim();
  w(wrap, read(join(GUEST, 'git-wrapper.sh')).replace(/^ROOT=""$/m, `ROOT=${JSON.stringify(root)}`));
  fs.chmodSync(wrap, 0o755);
  fs.mkdirSync(join(root, 'usr/bin'), { recursive: true });
  fs.symlinkSync(realGit, join(root, 'usr/bin/git.distrib'));
  const gx = spawnSync(realGit, ['--exec-path'], { encoding: 'utf8' }).stdout.trim();
  fs.mkdirSync(ex);
  for (const n of fs.readdirSync(gx)) if (n !== 'git') fs.symlinkSync(join(gx, n), join(ex, n));
  fs.symlinkSync(wrap, join(ex, 'git'));
  const gds = [...Object.values(GD), C('saku/.git'), C('tora-v2/.git'), C('selfhost-blueprint/.git')].map((g) => fs.realpathSync(g));
  w(join(root, 'var/lib/claude-vm/gitdirs'), gds.map((g) => `${fs.statSync(g).ino}\tgit\t${g}\n`).join(''));
  fs.rmSync(C('saku/private'), { recursive: true });
  const env = { PATH: `${bin}:${process.env.PATH}` }, cwd = fs.realpathSync(WT('saku'));
  // the wrapper is the git these runs meet: a git folder it does not know is refused
  const refused = spawnSync('git', ['status'], { cwd, encoding: 'utf8', env: { ...GENV(), ...env, GIT_DIR: join(T, 'nowhere') } });
  assert.match(refused.stderr, /^git \(claude-vm\): refused: /);
  const p = tf(cwd, ['new', 'idea', 'A', 'Checkout gone'], 'x\n', env);
  assert.equal(p.status, 0, p.stderr);
  assert.match(p.stdout, /^todo-file: vm\/todo-\S+ [0-9a-f]{12} in saku-private$/m);
  assert.match(p.stdout, /filed [0-9]{10}-[0-9a-f]{16}: push vm\/todo-/);
  const s = spawnSync('bash', [join(GUEST, 'push-request.sh'), 'status', 'saku-private'], { cwd, encoding: 'utf8', env: { ...GENV(), GUEST_ROOT: GROOT, ...env } });
  assert.deepEqual([s.status, s.stderr], [0, '']);
  assert.match(s.stdout, /vm\/todo-\S+ -> vm\/todo-\S+/);
  assert.equal(entries(GD['saku-private']).length, 1);
  assert.equal(tf(cwd, ['list'], '', env).stdout.split('\n')[0], 'todo-file: saku-private: 1 not pushed, 0 pushed (last 30 days)');
});

test('todo-file F2: the caller\'s GIT_* variables are dropped: the entry goes to the session\'s own list, its objects to that git folder', () => {
  layout();
  const objs = join(T, 'objs');
  fs.mkdirSync(objs);
  const p = tf(WT('kanri'), ['new', 'step', 'A', 'Env'], '', { GIT_DIR: C('saku/.git'), GIT_WORK_TREE: C('saku'), GIT_OBJECT_DIRECTORY: objs, GIT_INDEX_FILE: join(T, 'ix') });
  assert.equal(p.status, 0, p.stderr);
  assert.match(p.stdout, / in kanri$/m);
  const k = ENTRY.exec(p.stdout)[1];
  assert.match(gdo(GD.kanri, 'cat-file', 'blob', `vm/todo-${k}:vm-todo/${k}.md`), /^from: kanri$/m);
  assert.deepEqual(fs.readdirSync(objs), []);
  for (const gd of [GD['saku-private'], C('saku/.git')]) assert.deepEqual(entries(gd), [], gd);
  assert.ok(!fs.existsSync(join(T, 'ix')));
  // push-request alone drops them too
  const q = spawnSync('bash', [join(GUEST, 'push-request.sh'), 'where'], { cwd: WT('kanri'), encoding: 'utf8', env: { ...GENV(), GUEST_ROOT: GROOT, GIT_DIR: C('saku/.git') } });
  assert.equal(q.stdout, 'kanri\n');
});

test('todo-file F4, F7, F22: a blueprint worktree, a hidden git folder and a gate off are refused before any write; --verify makes no vm/ ref and files no request', () => {
  layout();
  const refuse = (cwd, args, msg) => {
    const p = tf(cwd, args, 'x\n');
    assert.deepEqual([p.status, p.stdout, p.stderr], [1, '', `todo-file: ${msg}\n`], `${cwd} ${args}`);
  };
  const NOLIST = 'no list reachable from here: put it in your reply';
  refuse(WT('selfhost-blueprint'), ['new', 'step', 'W', 'From the phone'], NOLIST);
  refuse(WT('selfhost-blueprint'), ['list'], NOLIST);
  fs.renameSync(GD['tora-collectors'], `${GD['tora-collectors']}.x`);
  refuse(WT('tora-v2'), ['new', 'step', 'W', 'Hidden'], NOLIST);
  fs.renameSync(`${GD['tora-collectors']}.x`, GD['tora-collectors']);
  refuse(T, ['new', 'step', 'W', 'Nowhere'], `this folder is in no repo of this VM: ${NOLIST}`);
  gdo(GD.kanri, 'update-ref', '-d', 'refs/remotes/origin/main');
  refuse(WT('kanri'), ['new', 'step', 'W', 'No origin'], NOLIST);
  gdo(GD.kanri, 'update-ref', 'refs/remotes/origin/main', 'HEAD');
  noEntries();
  fs.rmSync(RES(), { recursive: true });
  for (const a of [['new', 'step', 'W', 'Gate off'], ['note', 'A3'], ['list']]) refuse(WT('kanri'), a, 'push gate off: put it in your reply');
  noEntries();
  const v = tf(WT('kanri'), ['--verify', '0123abcd', 'new', 'comment', 'A', 'verify 0123abcd'], '0123abcd\n');
  assert.equal(v.status, 0, v.stderr);
  assert.match(v.stdout, /^todo-file: verify-0123abcd-todo-[0-9]{10}-[0-9a-f]{16} [0-9a-f]{12} in kanri\n$/);
  assert.deepEqual(entries(GD.kanri).map((r) => r.replace(/[0-9]{10}-[0-9a-f]{16}$/, 'K')), ['refs/heads/verify-0123abcd-todo-K']);
  assert.equal(gdo(GD.kanri, 'for-each-ref', 'refs/box-push/', 'refs/heads/box-push/'), '');
  for (const bad of [['--verify', '0123ABCD', 'list'], ['--verify', '0123abcd', 'list'], ['--verify']]) assert.equal(tf(WT('kanri'), bad).status, 2, bad.join(' '));
});

test('todo-file refuses bad input before any write (F21 and the owner-line refusal on the VM side); the cap; a base holding vm-todo/', () => {
  layout();
  const no = (args, input, re) => {
    const p = tf(WT('saku'), args, input);
    assert.equal(p.status, 1, `${args} ${JSON.stringify(input)}: ${p.stdout}`);
    assert.match(p.stderr, re, `${args} ${JSON.stringify(input)}`);
  };
  const ok = ['new', 'step', 'W', 'Fine'];
  no(['new', 'check', 'W', 'x'], '', /kind 'check' is not one a VM entry may have in saku-private's list \(comment idea step\)/);
  for (const pf of ['Q', 'step-', 'W1', '-W']) no(['new', 'step', pf, 'x'], '', /prefix '.*' is not one saku-private's list uses \(A W\)/);
  for (const t of ['a [b]', 'a*b', 'a <b>', 'a | b', 'a\\b', 'a `b`', '# x']) no(['new', 'step', 'W', t], '', /the title holds/);
  no(['new', 'step', 'W', 'x'.repeat(151)], '', /over 150 characters/);
  for (const t of [' x', 'x ', '']) no(['new', 'step', 'W', t], '', /empty or starts or ends with a space/);
  no(['new', 'step', 'W', 'a‮b'], '', /hidden character \(U\+202E\)/);
  for (const b of ['a‮b', 'a\tb', 'a\rb', 'a​b', 'a b']) no(ok, b, /line 1 holds a hidden character/);
  no(ok, 'x\n'.repeat(21), /over 20 lines/);
  no(ok, `${'x'.repeat(301)}\n`, /line 1 is over 300 characters/);
  no(ok, `${'é'.repeat(150)}\n`.repeat(14), /over 4096 bytes/);
  no(ok, Buffer.from([0x61, 0xff, 0x0a]), /not UTF-8/);
  for (const b of ['> owner: yes', '>owner', '＞ｏｗｎｅｒ yes', '  - [x] done', '* [ ] x', '+ [X] y', 'Claude (2026-12-16): ok', '> Claude (2026-12-16): ok', 'CLAUDE (2026-12-16'])
    no(ok, `fine\n${b}\n`, /line 2 reads as an owner line, a tick or a reply/);
  for (const id of ['W', '12', 'W1234567', 'W-1x']) no(['note', id], 'x', /is not an item id/);
  no(['note', 'A3'], '\n\n', /the note is empty/);
  for (const a of [[], ['new', 'step', 'W'], ['note'], ['list', 'x'], ['other']]) assert.equal(tf(WT('saku'), a).status, 2, a.join(' '));
  noEntries();
  // these pass: # inside a title, "Owner:" not after a quote mark, a bracket that is no tick, Claude without a date
  const p = tf(WT('saku'), ['new', 'step', 'W', 'Renew #2 now'], 'Owner: renew the domain\n- [link] text\nClaude said so\n');
  assert.equal(p.status, 0, p.stderr);
  // the cap, in tora-collectors: 19 today's (stamped a minute ahead, so midnight cannot pass under the test) and
  // one two days old: the 20th passes, the 21st is refused and writes nothing
  const gd = GD['tora-collectors'], t = now();
  for (let i = 0; i < 19; i++) gdo(gd, 'update-ref', `refs/heads/vm/todo-${t + 60}-${i.toString(16).padStart(16, '0')}`, 'refs/remotes/origin/main');
  gdo(gd, 'update-ref', `refs/heads/vm/todo-${t - 2 * 86400}-${'f'.repeat(16)}`, 'refs/remotes/origin/main');
  assert.equal(tf(WT('tora-v2'), ok, '').status, 0);
  const before = entries(gd);
  const c = tf(WT('tora-v2'), ok, '');
  assert.deepEqual([c.status, c.stderr], [1, 'todo-file: 20 entries today already: put the rest in your reply\n']);
  assert.deepEqual(entries(gd), before);
  // origin/main already holding vm-todo/ (an entry merged by hand): refused
  const k = tf(WT('kanri'), ['new', 'step', 'A', 'first'], '');
  assert.equal(k.status, 0, k.stderr);
  gdo(GD.kanri, 'update-ref', 'refs/remotes/origin/main', `vm/todo-${ENTRY.exec(k.stdout)[1]}`);
  const m = tf(WT('kanri'), ['new', 'step', 'A', 'second'], '');
  assert.equal(m.status, 1);
  assert.match(m.stderr, /kanri's origin\/main already holds vm-todo\//);
});

test('todo-file fixes 3, 5, 6a, 8: kinds from vmKinds (never waiting), the index flag, UTF-16 title length, NFKC title characters, 20 body lines', () => {
  layout();
  const no = (args, input, re, cwd = WT('saku')) => {
    const p = tf(cwd, args, input);
    assert.equal(p.status, 1, `${args} ${JSON.stringify(input)}: ${p.stdout}`);
    assert.match(p.stderr, re, `${args} ${JSON.stringify(input)}`);
  };
  // 6a: fullwidth forms, as the PC reads them after NFKC
  for (const t of ['＃1 renew', 'Check ［draft］', 'a ＊ b']) no(['new', 'step', 'W', t], '', /the title holds/);
  // 3: the index's own flag, any case, width or spacing
  for (const t of ['Deploy (your reply waits)', 'Deploy （ｙｏｕｒ ｒｅｐｌｙ ｗａｉｔｓ）', 'YOUR  reply\u00a0waits']) no(['new', 'step', 'W', t], '', /holds "your reply waits", the index's own flag/);
  // 5: UTF-16 units, as actions-index.mjs counts: 130 x and 20 emoji are 150 code points, 170 units
  no(['new', 'step', 'W', `${'x'.repeat(130)}${'\u{1F600}'.repeat(20)}`], '', /over 150 characters \(UTF-16 units/);
  // 8: 20 lines pass, 21 do not
  no(['new', 'step', 'W', 'Long'], 'x\n'.repeat(21), /over 20 lines/);
  noEntries();
  assert.equal(tf(WT('saku'), ['new', 'step', 'W', `${'x'.repeat(130)}${'\u{1F600}'.repeat(10)}`], 'x\n'.repeat(20)).status, 0);
  // 3b: vmKinds; waiting refused even when listed and a section; no _config.json: the index's defaults
  const cfg = (list, o) => {
    const [, , dir] = read(join(GUEST, 'todo.conf')).split('\n').map((l) => l.split(/\s+/)).find((x) => x[0] === list);
    const p = join(GROOT, `opt/claude-vm/todo/${list}/current/${dir}/_config.json`);
    if (o === null) fs.rmSync(p); else w(p, JSON.stringify(o));
    reindex();
  };
  const all = ['step', 'check', 'decision', 'comment', 'idea', 'waiting'].map((kind) => ({ kind, heading: kind }));
  cfg('kanri', { sections: all, vmKinds: ['step', 'waiting'] });
  no(['new', 'waiting', 'A', 'Queue it'], '', /kind 'waiting' is not one a VM entry may have in kanri's list \(step\)/, WT('kanri'));
  no(['new', 'idea', 'A', 'An idea'], '', /kind 'idea' is not one a VM entry may have in kanri's list \(step\)/, WT('kanri'));
  no(['note', 'A3'], 'x', /kanri's list takes no comment from the VM/, WT('kanri'));
  cfg('kanri', { sections: all });
  no(['new', 'check', 'A', 'Check it'], '', /kind 'check' is not one a VM entry may have in kanri's list \(comment decision idea step\)/, WT('kanri'));
  no(['new', 'waiting', 'A', 'Queue it'], '', /kind 'waiting' is not one/, WT('kanri'));
  assert.equal(tf(WT('kanri'), ['new', 'decision', 'A', 'Pick one'], '').status, 0);
  cfg('kanri', null);
  assert.equal(tf(WT('kanri'), ['new', 'decision', 'A', 'Pick two'], '').status, 0);
  no(['new', 'check', 'A', 'Check it'], '', /kind 'check' is not one a VM entry may have in kanri's list \(comment decision idea step\)/, WT('kanri'));
});

// Triage 2 fix 3 (re-review N2): a list holding split ids (check-3) puts check- among its prefixes; check is no VM kind, yet
// check- gives split's <kind>-<n> ids, which new refuses: refused here, for an item and a note. Fix 5 (adversarial
// re-review A3): Hangul fillers and the braille blank are hidden characters, so they cannot fake the index's flag.
test('todo-file triage 2 fixes 3 and 5: a split <kind>- prefix of any section refused; fillers and the braille blank hidden', () => {
  layout();
  const no = (args, input, re) => {
    const p = tf(WT('kanri'), args, input);
    assert.equal(p.status, 1, `${args} ${JSON.stringify(input)}: ${p.stdout}`);
    assert.match(p.stderr, re, `${args} ${JSON.stringify(input)}`);
  };
  const [, , dir] = read(join(GUEST, 'todo.conf')).split('\n').map((l) => l.split(/\s+/)).find((x) => x[0] === 'kanri');
  const d = join(GROOT, `opt/claude-vm/todo/kanri/current/${dir}`);
  w(join(d, '_config.json'), JSON.stringify({ sections: ['step', 'check', 'decision', 'comment', 'idea'].map((kind) => ({ kind, heading: kind })) }));
  w(join(d, 'check-3.md'), '---\nid: check-3\nkind: check\ntitle: x\n---\nbody\n');
  reindex();
  no(['new', 'step', 'check-', 'Check it'], '', /prefix 'check-' is not one kanri's list uses/);
  no(['note', 'check-3'], 'x', /prefix 'check-' is not one kanri's list uses/);
  for (const c of ['\u2800', '\u3164', '\u115f', '\u1160', '\uffa0']) {
    no(['new', 'step', 'A', `Deploy (your${c}reply${c}waits)`], '', new RegExp(`the title holds a hidden character \\(U\\+${c.codePointAt(0).toString(16).toUpperCase().padStart(4, '0')}\\)`));
    no(['new', 'step', 'A', 'Fine'], `a${c}b`, /line 1 holds a hidden character/);
  }
  noEntries();
});

test('push-request state and where, and todo-file list: the newest request\'s word; pushed ones counted, the others listed with the line to rerun', () => {
  layout();
  const st = (br) => prAt(WT('kanri'), 'state', 'kanri', br).stdout;
  const keys = [];
  for (const t of ['one', 'two', 'three', 'four']) { const p = tf(WT('kanri'), ['new', 'step', 'A', t], ''); assert.equal(p.status, 0, p.stderr); keys.push(ENTRY.exec(p.stdout)[1]); }
  const req = (k) => /^refs\/box-push\/([0-9]{10}-[0-9a-f]{16})\//.exec(gdo(GD.kanri, 'for-each-ref', '--format=%(refname) %(symref)', 'refs/box-push/').split('\n').find((l) => l.endsWith(` refs/heads/vm/todo-${k}`)))[1];
  const res = (k, line) => w(join(RES(), 'kanri', req(k)), `${line}\n`);
  res(keys[0], `open ${HEX}`); res(keys[1], `pushed ${'a'.repeat(40)}`); res(keys[2], 'pushed nothex');
  assert.equal(st(`vm/todo-${keys[0]}`), `${req(keys[0])} open\n`);
  assert.equal(st(`vm/todo-${keys[2]}`), `${req(keys[2])} unknown\n`);
  assert.equal(st(`vm/todo-${keys[3]}`), `${req(keys[3])} none\n`);
  // the newest of two requests for one branch counts; one whose snapshot is gone does not
  const old = req(keys[0]), newer = `${Number(old.split('-')[0]) + 5}-${'9'.repeat(16)}`, newest = `${Number(old.split('-')[0]) + 9}-${'8'.repeat(16)}`;
  pair('kanri', newer, `vm/todo-${keys[0]}`, `vm/todo-${keys[0]}`);
  git(C('kanri'), 'symbolic-ref', `refs/box-push/${newest}/vm/todo-${keys[0]}`, `refs/heads/vm/todo-${keys[0]}`);
  w(join(RES(), 'kanri', newer), 'denied\n');
  assert.equal(st(`vm/todo-${keys[0]}`), `${newer} denied\n`);
  gdo(GD.kanri, 'branch', 'vm/todo-1700000000-0000000000000000', 'refs/remotes/origin/main');
  assert.equal(st('vm/todo-1700000000-0000000000000000'), '- none\n');
  const l = tf(WT('kanri'), ['list']);
  assert.equal(l.status, 0, l.stderr);
  assert.equal(l.stdout.split('\n')[0], 'todo-file: kanri: 3 not pushed, 1 pushed (last 30 days)');
  assert.match(l.stdout, new RegExp(`^  ${keys[0]} denied: step A: one \\(denied; again: push-request kanri vm/todo-${keys[0]}\\)$`, 'm'));
  assert.match(l.stdout, new RegExp(`^  ${keys[2]} unknown: step A: three \\(unknown; again: push-request kanri vm/todo-${keys[2]}\\)$`, 'm'));
  assert.match(l.stdout, new RegExp(`^  ${keys[3]} none: step A: four \\(not picked up by the box yet\\)$`, 'm'));
  assert.doesNotMatch(l.stdout, /two|1700000000/);
  res(keys[3], `open ${HEX}`);
  assert.match(tf(WT('kanri'), ['list']).stdout, new RegExp(`^  ${keys[3]} open: step A: four \\(waiting for the owner's approval\\)$`, 'm'));
  const t = now();
  gdo(GD.kanri, 'branch', `vm/todo-${t}-${'1'.repeat(16)}`, 'refs/remotes/origin/main');
  assert.match(tf(WT('kanri'), ['list']).stdout, new RegExp(`^  ${t}-1{16} none: kanri 1 \\(no push request; again: push-request kanri vm/todo-${t}-1{16}\\)$`, 'm'));
  // where: the session's repo from each place; none outside
  for (const [cwd, r] of [[WT('saku'), 'saku'], [C('saku/private'), 'saku-private'], [C('tora-v2/collectors'), 'tora-collectors'], [WT('selfhost-blueprint'), 'selfhost-blueprint'], [C('selfhost-blueprint/private'), 'selfhost-blueprint-private'], [join(C('kanri'), 'sub'), 'kanri']]) {
    fs.mkdirSync(cwd, { recursive: true });
    assert.equal(prAt(cwd, 'where').stdout, `${r}\n`, cwd);
  }
  const x = prAt(T, 'where');
  assert.deepEqual([x.status, x.stderr], [1, 'push-request: this folder is in no repo of this VM\n']);
  for (const a of [['state', 'kanri'], ['state', 'kanri', '../x'], ['where', 'x']]) assert.notEqual(prAt(WT('kanri'), ...a).status, 0, a.join(' '));
});

test('the git folder rule F3: guest-common.sh, push-request and todo-file agree on every row of the shipped repos.conf', () => {
  layout();
  const conf = join(GUEST, 'repos.conf'), rows = read(conf).split('\n').filter((l) => l && !l.startsWith('#')).map((l) => l.split(/\s+/)[0].split('/')[1]);
  const env = { PATH: process.env.PATH, TMPDIR: T, GUEST_ROOT: GROOT };
  const gc = spawnSync('bash', ['-c', `. "${join(GUEST, 'guest-common.sh')}" && REPOS_CONF="${conf}" && read_repos &&
    for r in ${rows.join(' ')}; do BASE_REPO=$r; base_git base; echo "$r $KG"; done`], { encoding: 'utf8', env });
  const pr2 = spawnSync('bash', ['-c', `CONF="${conf}" CODE="${C('kanri').replace(/\/kanri$/, '')}"; die() { echo "$*" >&2; exit 1; }
    eval "$(sed -n '/^repo_dir() /p; /^git_dir() /p; /^row() {/,/^}/p' "${join(GUEST, 'push-request.sh')}")"
    for r in ${rows.join(' ')}; do echo "$r $(git_dir $r)"; done`], { encoding: 'utf8', env });
  const py = spawnSync('python3', ['-I', '-c', `import importlib.util as u, sys
s = u.spec_from_file_location("tf", sys.argv[1]); m = u.module_from_spec(s); s.loader.exec_module(m)
c = m.rows()
for r in sys.argv[2:]: print(r, m.git_dir(c, r))`, join(GUEST, 'todo-file.py'), ...rows], { encoding: 'utf8', env });
  for (const p of [gc, pr2, py]) assert.equal(p.status, 0, p.stderr);
  assert.equal(rows.length, 9);
  assert.equal(pr2.stdout, gc.stdout);
  assert.equal(py.stdout, gc.stdout);
  for (const [list, gd] of Object.entries(GD)) assert.match(gc.stdout, new RegExp(`^${list} ${gd}$`, 'm'));
});

// kumo-vm: a private repo with its private/ a clone of its own inside (the shipped rows), as setup leaves both.
test('kumo-vm: push requests from a Kumo worktree and from its private/ go to their own git folders; its list, a nested clone, is refused in a worktree and reached from the main checkout', () => {
  layout();
  const gd = { kumo: C('kumo/.git'), 'kumo-private': C('kumo/private/.git') };
  for (const x of ['kumo', 'kumo/private']) { fs.mkdirSync(C(x), { recursive: true }); git(C(x), 'init', '-q'); commit(C(x), x); git(C(x), 'update-ref', 'refs/remotes/origin/main', 'HEAD'); }
  git(C('kumo'), 'worktree', 'add', '-q', '-b', 'w', WT('kumo'));
  const conf = join(GUEST, 'repos.conf');
  const gc = spawnSync('bash', ['-c', `. "${join(GUEST, 'guest-common.sh')}" && REPOS_CONF="${conf}" && read_repos && for r in kumo kumo-private; do BASE_REPO=$r; base_git base; echo "$r $KG"; done`],
    { encoding: 'utf8', env: { PATH: process.env.PATH, TMPDIR: T, GUEST_ROOT: GROOT } });
  assert.equal(gc.stdout, `kumo ${gd.kumo}\nkumo-private ${gd['kumo-private']}\n`, gc.stderr);
  for (const [cwd, repo] of [[WT('kumo'), 'kumo'], [C('kumo/private'), 'kumo-private']]) {
    assert.equal(prAt(cwd, 'where').stdout, `${repo}\n`);
    git(cwd, 'checkout', '-q', '-b', 'vm/fix'); commit(cwd, `${repo} fix`);
    const p = prAt(cwd, repo, 'vm/fix');
    assert.equal(p.status, 0, `${repo}: ${p.stderr}`);
    const refs = gdo(gd[repo], 'for-each-ref', '--format=%(symref)', 'refs/box-push/');
    assert.equal(refs, 'refs/heads/vm/fix', repo);
  }
  for (const x of Object.values(GD)) assert.equal(gdo(x, 'for-each-ref', 'refs/box-push/'), '', 'no other repo\'s');
  const no = tf(WT('kumo'), ['new', 'step', 'W', 'From a worktree'], '');
  assert.deepEqual([no.status !== 0, no.stderr.includes('no list reachable from here: put it in your reply')], [true, true], no.stderr);
  const yes = tf(C('kumo'), ['new', 'step', 'W', 'From the main checkout'], '');
  assert.equal(yes.status, 0, yes.stderr);
  assert.equal(ENTRY.exec(yes.stdout)[3], 'kumo-private');
});

function setupEnv(extra) {
  const lib = join(T, 'lib');
  fs.cpSync(GUEST, lib, { recursive: true });
  w(join(lib, 'setup.env'), `SIGNIN_MODE=login\nRC_REPOS="app"\nRC_CAPACITY=1\nQRUN_SLOTS=1\nFETCH_PUBKEY="${FETCH}"\n${extra}`);
  w(join(T, 'fake/id'), '#!/bin/bash\n[ "${1:-}" = -u ] && { echo 0; exit 0; }\nexit 1\n');
  fs.chmodSync(join(T, 'fake/id'), 0o755);
  return spawnSync('bash', [join(lib, 'guest-setup.sh'), '--stamp', 'a'.repeat(64)],
    { encoding: 'utf8', env: { PATH: `${join(T, 'fake')}:${process.env.PATH}`, TMPDIR: T, GUEST_ROOT: GROOT } });
}

test('guest-setup: PUSHER_PUBKEY is optional, an ed25519 key, and never the fetch key', () => {
  for (const extra of ['', 'PUSHER_PUBKEY=""\n', `PUSHER_PUBKEY="${PUSHER}"\n`]) {
    const p = setupEnv(extra);
    assert.equal(p.status, 1, extra);
    assert.match(p.stdout, /FAIL: no user claude/, `${extra}: ${p.stdout}`); // past every setup.env check
  }
  for (const [extra, re] of [
    ['PUSHER_PUBKEY="ssh-rsa AAAAB3NzaC1yc2EAAAADAQABAAABAQ"\n', /PUSHER_PUBKEY is not an ssh-ed25519 key/],
    [`PUSHER_PUBKEY="${PUSHER} comment"\n`, /PUSHER_PUBKEY is not an ssh-ed25519 key/],
    [`PUSHER_PUBKEY="${PUSHER}"x\n`, /PUSHER_PUBKEY is not an ssh-ed25519 key/],
    [`PUSHER_PUBKEY="${FETCH}"\n`, /PUSHER_PUBKEY is FETCH_PUBKEY/],
    ['PUSHER_KEY=x\n', /unknown key 'PUSHER_KEY'/],
  ]) {
    const p = setupEnv(extra);
    assert.equal(p.status, 1, extra);
    assert.match(p.stdout, re, extra);
  }
});

// The block from "# The host's fetch key" to the W99 block's end, run with put as guest-common has it and fix
// recorded (its real chown needs root and a vmfetch user).
function block(pusherKey, glib = '/usr/local/lib/claude-vm') {
  const s = read(join(GUEST, 'guest-setup.sh'));
  const a = s.indexOf("# The host's fetch key (box-push, bundles)");
  const b = s.indexOf('\nfor l in vm-setup-repos.sh:vm-setup-repos', a);
  assert.ok(a > 0 && b > a, 'markers in guest-setup.sh');
  const prog = `set -euo pipefail
R="$GROOT" GLIB="$GLIB" CHANGED=0
fail() { echo "FAIL: $*"; exit 1; }
put() { cmp -s "$1" "$2" && [ "$(stat -c %a "$2")" = "$3" ] && return 0; CHANGED=1; install -D -m "$3" "$1" "$2"; }
fix() { echo "fix $1 $2 \${3#"$R"}" >>"$LOG"; }
${s.slice(a, b)}
echo "CHANGED=$CHANGED"`;
  return spawnSync('bash', ['-c', prog], { encoding: 'utf8',
    env: { PATH: process.env.PATH, TMPDIR: T, GROOT, GLIB: glib, LOG: join(T, 'fixlog'), FETCH_PUBKEY: FETCH, PUSHER_PUBKEY: pusherKey } });
}

test('guest-setup: the pusher key line, the results folder and the push-request and todo-file links, on and then off', () => {
  fs.rmSync(join(GROOT, 'var/lib/claude-vm-push'), { recursive: true });
  fs.mkdirSync(join(GROOT, 'usr/local/bin'), { recursive: true });
  const AK = join(GROOT, 'etc/ssh/authorized_keys/vmfetch');
  const on = block(PUSHER);
  assert.equal(on.status, 0, on.stdout + on.stderr);
  assert.match(on.stdout, /CHANGED=1/);
  assert.equal(read(AK), `restrict,command="/usr/local/sbin/vm-git-serve" ${FETCH}\nrestrict,command="/usr/local/sbin/vm-git-serve pusher" ${PUSHER}\n`);
  assert.equal(fs.statSync(AK).mode & 0o777, 0o644);
  for (const x of ['var/lib/claude-vm-push', 'var/lib/claude-vm-push/results']) assert.equal(fs.statSync(join(GROOT, x)).mode & 0o777, 0o755, x);
  assert.deepEqual(read(join(T, 'fixlog')).trim().split('\n'), ['fix root 755 /var/lib/claude-vm-push', 'fix vmfetch 755 /var/lib/claude-vm-push/results']);
  assert.equal(fs.readlinkSync(join(GROOT, 'usr/local/bin/push-request')), '/usr/local/lib/claude-vm/push-request.sh');
  assert.equal(fs.readlinkSync(join(GROOT, 'usr/local/bin/todo-file')), '/usr/local/lib/claude-vm/todo-file.py');
  // a second run changes nothing
  assert.match(block(PUSHER).stdout, /CHANGED=0/);
  w(join(RES(), 'app', vk(now())), 'denied\n');
  // off: the owner's line alone, as before W99; the link goes; the results stay
  const off = block('');
  assert.equal(off.status, 0, off.stdout + off.stderr);
  assert.match(off.stdout, /CHANGED=1/);
  assert.equal(read(AK), `restrict,command="/usr/local/sbin/vm-git-serve" ${FETCH}\n`);
  for (const n of ['push-request', 'todo-file']) assert.ok(!fs.existsSync(join(GROOT, `usr/local/bin/${n}`)), n);
  assert.equal(fs.readdirSync(join(RES(), 'app')).length, 1);
  assert.match(block('').stdout, /CHANGED=0/);
  // a push-request that is not ours is left alone
  for (const n of ['push-request', 'todo-file']) fs.symlinkSync('/elsewhere', join(GROOT, `usr/local/bin/${n}`));
  assert.match(block('').stdout, /CHANGED=0/);
  for (const n of ['push-request', 'todo-file']) assert.equal(fs.readlinkSync(join(GROOT, `usr/local/bin/${n}`)), '/elsewhere', n);
  // on again: a todo-file link pointing elsewhere is put right (only a session-proof root folder holds it)
  for (const n of ['push-request', 'todo-file']) fs.rmSync(join(GROOT, `usr/local/bin/${n}`));
  assert.match(block(PUSHER).stdout, /CHANGED=1/);
  fs.rmSync(join(GROOT, 'usr/local/bin/todo-file'));
  fs.symlinkSync('/elsewhere', join(GROOT, 'usr/local/bin/todo-file'));
  assert.match(block(PUSHER).stdout, /CHANGED=1/);
  assert.equal(fs.readlinkSync(join(GROOT, 'usr/local/bin/todo-file')), '/usr/local/lib/claude-vm/todo-file.py');
  assert.match(block(PUSHER).stdout, /CHANGED=0/);
  block('');
  // a link where the results folder goes stops the setup
  fs.rmSync(join(GROOT, 'var/lib/claude-vm-push'), { recursive: true });
  fs.mkdirSync(join(GROOT, 'var/lib/claude-vm-push'));
  fs.symlinkSync(T, join(GROOT, 'var/lib/claude-vm-push/results'));
  const l = block(PUSHER);
  assert.equal(l.status, 1);
  assert.match(l.stdout, /FAIL: \/var\/lib\/claude-vm-push\/results is a link/);
});

// W159 plan C1: --for global checks kind, prefix and a note's id against the global list's copy, marks the entry
// (file and message), and leaves it unmarked in the global list's own repo; everything else as without the flag.
test('todo-file --for global (W159): checked against the global copy before any write, marked in a project list, unmarked in the global list\'s own repo', () => {
  layout();
  const copy = (list) => join(GROOT, `opt/claude-vm/todo/${list}/current/${read(join(GUEST, 'todo.conf')).split('\n').map((l) => l.split(/\s+/)).find((x) => x[0] === list)[2]}`);
  const item = (list, id) => w(join(copy(list), `${id}.md`), `---\nid: ${id}\nkind: step\ntitle: x\n---\nbody\n`);
  item('kanri', 'K1'); item('selfhost-blueprint-private', 'I2');
  w(join(copy('kanri'), '_config.json'), JSON.stringify({ sections: ['step', 'decision', 'comment', 'idea'].map((kind) => ({ kind, heading: kind })) }));
  reindex();
  const no = (args, input, msg, cwd = WT('kanri')) => {
    const p = tf(cwd, args, input);
    assert.deepEqual([p.status, p.stdout, p.stderr], [1, '', `todo-file: ${msg}\n`], args.join(' '));
  };
  const blob = (gd, k) => gdo(gd, 'cat-file', 'blob', `vm/todo-${k}:vm-todo/${k}.md`);
  const rawMsg = (gd, k) => { const r = spawnSync('git', [`--git-dir=${gd}`, 'cat-file', 'commit', `vm/todo-${k}`], { env: GENV() }).stdout; return r.subarray(r.indexOf('\n\n') + 2).toString('utf8'); };
  // refused before any write: another value, the global list's prefixes, kinds and ids; the id before the body
  no(['new', 'idea', 'I', 'Other', '--for', 'kanri'], '', '--for takes only the value global');
  no(['new', 'step', 'K', 'Kanri only', '--for', 'global'], '', "prefix 'K' is not one the global list uses (A I W)");
  no(['new', 'idea', 'I', 'Global only'], '', "prefix 'I' is not one kanri's list uses (A K W)");
  no(['new', 'decision', 'A', 'Pick', '--for', 'global'], '', "kind 'decision' is not one a VM entry may have in the global list (comment idea step)");
  // the id's file, not an open prefix (triage 1 fix 6); the message names the copy's lag (fix 11)
  no(['note', 'W99998', '--for', 'global'], '', 'no item W99998 in the global list\'s copy (commit 0000000 of 2026-12-18 09:00 UTC, GitHub\'s main then; up to an hour behind it): check the id; for an item filed since, put the note in your reply');
  no(['note', 'K1', '--for', 'global'], 'x', 'no item K1 in the global list\'s copy (commit 0000000 of 2026-12-18 09:00 UTC, GitHub\'s main then; up to an hour behind it): check the id; for an item filed since, put the note in your reply');
  no(['new', 'idea', 'I', 'From a worktree', '--for', 'global'], '', 'no list reachable from here: put it in your reply', WT('selfhost-blueprint'));
  for (const a of [['new', 'step', 'W', 'x', '--for'], ['note', 'A3', '--for'], ['list', '--for', 'global'], ['new', 'step', 'W', 'x', '--for', 'global', 'y'],
    ['new', 'step', 'W', 'x', '--fo', 'global'], ['note', 'A3', 'global', '--for'], ['--for', 'global', 'note', 'A3']]) assert.equal(tf(WT('kanri'), a, 'x').status, 2, a.join(' '));
  noEntries();
  assert.equal(tf(WT('kanri'), ['new', 'step', 'K', 'Kanri only'], '').status, 0);
  assert.equal(tf(WT('kanri'), ['new', 'decision', 'A', 'Pick'], '').status, 0);
  // marked: "for: global" after from, the message's MARK; the PC's filer rebuilds the same bytes
  const n = tf(WT('kanri'), ['new', 'idea', 'I', 'Setup idea', '--for', 'global'], 'line one\n');
  assert.equal(n.status, 0, n.stderr);
  const [, k, , where] = ENTRY.exec(n.stdout);
  assert.equal(where, 'kanri');
  assert.equal(blob(GD.kanri, k), `vm-todo 1\nkey: ${k}\nkind: idea\nprefix: I\ntitle: Setup idea\nfrom: kanri\nfor: global\n---\nline one`);
  assert.equal(rawMsg(GD.kanri, k), `${ING.MARK}idea I: Setup idea\n`);
  assert.equal(ING.subjectOf(ING.parseEntry(blob(GD.kanri, k), k)), rawMsg(GD.kanri, k));
  const o = tf(WT('saku'), ['note', 'W7', '--for', 'global'], 'Done.\n');
  assert.equal(o.status, 0, o.stderr);
  const ok = ENTRY.exec(o.stdout)[1];
  assert.equal(blob(GD['saku-private'], ok), `vm-todo 1\nkey: ${ok}\nkind: comment\nprefix: W\nnote: W7\nfrom: saku\nfor: global\n---\nDone.`);
  assert.equal(rawMsg(GD['saku-private'], ok), `${ING.MARK}note on W7\n`);
  // a closed id, only in the global copy's detail/, no open C item (triage 1 fix 6): filed
  w(join(copy('selfhost-blueprint-private'), 'detail', 'C3.md'), '# C3: done\n');
  reindex();
  const c3 = tf(WT('kanri'), ['note', 'C3', '--for', 'global'], 'Seen.\n');
  assert.equal(c3.status, 0, c3.stderr);
  assert.match(blob(GD.kanri, ENTRY.exec(c3.stdout)[1]), /\nprefix: C\nnote: C3\nfrom: kanri\nfor: global\n---\nSeen\.$/);
  // the global list's own repo: unmarked, the flag's checks still made
  const g = tf(C('selfhost-blueprint'), ['new', 'idea', 'I', 'Own', '--for', 'global'], '');
  assert.equal(g.status, 0, g.stderr);
  const gk = ENTRY.exec(g.stdout)[1], gd = GD['selfhost-blueprint-private'];
  assert.equal(blob(gd, gk), `vm-todo 1\nkey: ${gk}\nkind: idea\nprefix: I\ntitle: Own\nfrom: selfhost-blueprint\n---`);
  assert.equal(rawMsg(gd, gk), 'vm-todo: idea I: Own\n');
  // --verify, then --for
  const v = tf(WT('kanri'), ['--verify', '0123abcd', 'new', 'comment', 'A', 'verify 0123abcd', '--for', 'global'], '0123abcd\n');
  assert.equal(v.status, 0, v.stderr);
  assert.match(gdo(GD.kanri, 'log', '-1', '--format=%B', `verify-0123abcd-todo-${/todo-([0-9]{10}-[0-9a-f]{16})/.exec(v.stdout)[1]}`), /^vm-todo for global: comment A: verify 0123abcd/);
  // no global row in todo.conf: the flag refused, the rest as before
  const tc = join(GROOT, 'etc/claude-session/todo.conf');
  w(tc, read(tc).split('\n').filter((l) => !l.startsWith('selfhost-blueprint-private ')).join('\n'));
  no(['new', 'idea', 'W', 'No row', '--for', 'global'], '', 'todo.conf names no global list (global-actions.md): put it in your reply');
  assert.equal(tf(WT('kanri'), ['new', 'idea', 'W', 'No row'], '').status, 0);
});

// W157 D2b: todo-file reads each list's id index, never its copy, so a saku session (which may read only saku-private's
// copy) still checks --for global; the index must be root's plain file with no group or other write.
// A142: the global list's entries with no tap: a blob under refs/vm-todo/<key> in the session's own repo, read by the
// box's todos op. stamp(<age>): the box's todo-ok, that many seconds ago. NOW: no wait for a result nobody writes.
const stamp = (age = 0) => { const p = serve('todo-ok'); assert.equal(p.status, 0, p.stderr); const t = now() - age; fs.utimesSync(join(RES(), '.todo-direct'), t, t); };
const NOW = { GUEST_TEST_TODO_WAIT: '0' };
const SAVED = /^todo-file: saved ([0-9]{10}-[0-9a-f]{16}) for the global list \(no tap needed\)$/m;
const todos = (repo) => { const p = serve(`todos ${repo}`); assert.equal(p.status, 0, p.stderr); return p.stdout.split('\n').filter(Boolean).map((l) => l.split(' ')); };
const vt = (gd) => gdo(gd, 'for-each-ref', '--format=%(refname)', 'refs/vm-todo/', 'refs/vm-todo-verify/').split('\n').filter(Boolean);
const BP = () => C('selfhost-blueprint/.git');
const putBlob = (gd, input) => { const p = spawnSync('git', [`--git-dir=${gd}`, 'hash-object', '-w', '--stdin'], { input, encoding: 'utf8', env: GENV() }); assert.equal(p.status, 0, p.stderr); return p.stdout.trim(); };

test('todo-file A142: while the box files, new, note, answer and done for the global list go with no tap from a blueprint worktree and a project, in order, as the box reads them', () => {
  layout(); stamp();
  const before = gsnap();
  const keys = [], run = (cwd, args, input) => {
    const p = tf(cwd, args, input, NOW);
    assert.equal(p.status, 0, `${args}: ${p.stderr}`);
    assert.match(p.stdout, /not in the list yet\. It is saved and the box tries again each minute/);
    keys.push(SAVED.exec(p.stdout)[1]);
  };
  const B = WT('selfhost-blueprint');
  run(B, ['new', 'step', 'W', 'From the phone'], 'line one\n');
  run(B, ['answer', 'A3'], 'Yes, build it.\n');
  run(B, ['done', 'A3', '--for', 'global'], 'Built.\n');
  run(B, ['note', 'V12'], 'An id filed a minute ago, not in the copy.\n');
  run(C('selfhost-blueprint'), ['new', 'idea', 'A', 'Main checkout'], '');
  run(WT('kanri'), ['done', 'W7', '--for', 'global'], 'Done from kanri.\n');
  const got = todos('selfhost-blueprint');
  assert.deepEqual(got.map((x) => x[0]), keys.slice(0, 5)); // strictly later keys: the answer before its done
  const text = got.map(([, b]) => Buffer.from(b, 'base64').toString('utf8'));
  assert.equal(text[0], `vm-todo 1\nkey: ${keys[0]}\nkind: step\nprefix: W\ntitle: From the phone\nfrom: selfhost-blueprint\nfor: global\n---\nline one\n`);
  assert.equal(text[1], `vm-todo 1\nkey: ${keys[1]}\nkind: answer\nprefix: A\nnote: A3\nfrom: selfhost-blueprint\nfor: global\n---\nYes, build it.\n`);
  assert.match(text[2], /\nkind: done\nprefix: A\nnote: A3\n/);
  assert.match(text[3], /\nkind: comment\nprefix: V\nnote: V12\n/);
  text.forEach((x, i) => ING.parseEntry(x, keys[i], { direct: true })); // the box's own reader takes each
  const kb = Buffer.from(todos('kanri')[0][1], 'base64').toString('utf8');
  assert.match(kb, /\nkind: done\nprefix: W\nnote: W7\nfrom: kanri\nfor: global\n/);
  ING.parseEntry(kb, keys[5], { direct: true });
  // no branch, no commit, no push request, no checkout touched: only the refs
  noEntries();
  assert.equal(gdo(BP(), 'for-each-ref', 'refs/box-push/', 'refs/heads/box-push/'), '');
  const after = gsnap();
  for (const k of Object.keys(after)) after[k] = after[k].split('\n').filter((l) => !l.startsWith('refs/vm-todo/')).join('\n');
  assert.deepEqual(after, before);
  // it travels with nothing the owner or the gate fetches or a session pushes
  assert.doesNotMatch(serve('heads selfhost-blueprint', []).stdout, /vm-todo/);
  const dst = join(T, 'public.git');
  git(T, 'init', '-q', '--bare', dst);
  git(B, 'push', '-q', dst, '--all');
  git(B, 'push', '-q', dst, '--tags');
  assert.equal(git(dst, 'for-each-ref', 'refs/vm-todo/'), '');
  assert.equal(gitOk(dst, 'cat-file', '-e', gdo(BP(), 'rev-parse', `refs/vm-todo/${keys[0]}`)), false);
});

test('todo-file A142: the box\'s result in words; waiting and nothing yet are no errors; --no-wait; list shows each', () => {
  layout(); stamp();
  const B = WT('selfhost-blueprint');
  // the box as a loop beside the command: it answers the first entry newer than <last> with <line>
  const box = `(for i in $(seq 100); do
    k="$(git --git-dir="$1" for-each-ref --sort=-refname --count=1 --format='%(refname:lstrip=2)' refs/vm-todo/)"
    if [ -n "$k" ] && [ "$k" != "$2" ]; then mkdir -p "$3"; echo "$4" >"$3/.t"; mv "$3/.t" "$3/$k"; exit; fi
    sleep 0.1; done) & python3 -I "$5" "\${@:6}"; r=$?; wait; exit $r`;
  const withBox = (args, line) => {
    const last = (vt(BP()).sort().pop() || '').slice('refs/vm-todo/'.length);
    return spawnSync('bash', ['-c', box, 'x', BP(), last, join(RES(), 'selfhost-blueprint'), line, join(GUEST, 'todo-file.py'), ...args],
      { cwd: B, input: 'text\n', encoding: 'utf8', env: { ...GENV(), GUEST_ROOT: GROOT, TZ: 'UTC', GUEST_TEST_TODO_WAIT: '15' } });
  };
  for (const [args, line, re] of [[['new', 'step', 'W', 'One'], 'filed V12', /^todo-file: filed as V12 \(/m],
    [['answer', 'A3'], 'filed A3', /^todo-file: answer added to A3 \(/m], [['done', 'A3'], 'filed A3', /^todo-file: closed A3 \(/m]]) {
    const p = withBox(args, line);
    assert.equal(p.status, 0, p.stderr);
    assert.match(p.stdout, re);
  }
  const bad = withBox(['done', 'W7'], 'refused owner-unread');
  assert.equal(bad.status, 1);
  assert.match(bad.stderr, /^todo-file: refused, the list is unchanged: the item holds a line of the owner's .* \(owner-unread\)$/m);
  assert.match(withBox(['done', 'W7'], 'refused some-new-code').stderr, /refused, the list is unchanged: some-new-code \(some-new-code\)/);
  const nw = tf(B, ['new', 'step', 'W', 'Two', '--for', 'global', '--no-wait'], ''); // would wait 100 s without the flag
  assert.equal(nw.status, 0, nw.stderr);
  assert.match(nw.stdout, /the box files it within about 2 minutes: todo-file list shows the result/);
  const k = SAVED.exec(nw.stdout)[1];
  assert.equal(serve(`result selfhost-blueprint ${k} waiting list-not-clean-a79`).status, 0);
  assert.match(tf(B, ['list']).stdout, /does not pass its own check, at item A79: undoing the last edit of that item on github\.com is enough/);
  assert.equal(serve(`result selfhost-blueprint ${k} waiting github-away`).status, 0);
  const l = tf(B, ['list']);
  assert.equal(l.status, 0, l.stderr);
  const lines = l.stdout.trim().split('\n');
  assert.equal(lines[0], 'todo-file: global list, no tap, from selfhost-blueprint: 1 not in the list yet, 2 refused, 3 filed (last 30 days)');
  assert.equal(lines[1], `  ${k} waiting: step: Two (the box cannot reach GitHub)`);
  assert.match(l.stdout, /^ {2}\S+ filed: answer on A3 \(A3\)$/m);
  assert.match(l.stdout, /^ {2}\S+ refused: done on W7 \(the item holds/m);
  // in a project: its own list first, then the global one's
  const j = tf(WT('kanri'), ['list']);
  assert.match(j.stdout, /^todo-file: kanri: 0 not pushed, 0 pushed .*\ntodo-file: global list, no tap, from kanri: 0 not in the list yet, 0 refused, 0 filed /);
});

test('todo-file A142: a stamp that is old, ahead, a link or absent is the tap route; answer and done are refused; a project\'s own list keeps its tap', () => {
  layout();
  const B = WT('selfhost-blueprint'), K = WT('kanri'), NOLIST = 'todo-file: no list reachable from here: put it in your reply\n';
  const off = (why) => {
    const p = tf(B, ['new', 'step', 'W', 'x'], '', NOW);
    assert.deepEqual([p.status, p.stderr], [1, NOLIST], why);
    for (const [cwd, c] of [[B, 'done'], [K, 'answer']]) {
      const q = tf(cwd, [c, 'A3', '--for', 'global'], 'x', NOW);
      assert.equal(q.status, 1, why);
      assert.match(q.stderr, new RegExp(`^todo-file: ${c} needs the route without a tap, and the box has not confirmed it`), why);
    }
  };
  off('absent');
  stamp(601); off('old');
  stamp(-700); off('ahead');
  const real = join(T, 'real'), st = join(RES(), '.todo-direct');
  fs.renameSync(st, real);
  fs.utimesSync(real, now(), now());
  fs.symlinkSync(real, st); off('a link');
  fs.rmSync(st);
  noEntries();
  const g = tf(K, ['note', 'A3', '--for', 'global'], 'x\n', NOW);
  assert.equal(g.status, 0, g.stderr);
  assert.match(g.stdout, ENTRY);
  assert.match(g.stdout, /saved; it needs the owner's approval on the phone, then it enters the list when the PC is back\n$/);
  stamp();
  assert.match(tf(K, ['new', 'step', 'A', 'Own list'], '', NOW).stdout, ENTRY);
  const c = tf(K, ['done', 'A3'], 'x', NOW);
  assert.deepEqual([c.status, c.stderr], [1, "todo-file: done works on the global list only (--for global); for an item of this repo's list: todo-file note <id>\n"]);
  // a private part's own checkout: the box does not ask there, so the tap route
  assert.match(tf(C('saku/private'), ['note', 'A3', '--for', 'global'], 'x\n', NOW).stdout, ENTRY);
  for (const gd of [BP(), ...Object.values(GD)]) assert.deepEqual(vt(gd), [], gd);
});

test('todo-file A142: form errors leave no ref; 500 a day; old refs go only after their result; a key is later than every earlier one', () => {
  layout(); stamp();
  const B = WT('selfhost-blueprint'), gd = BP(), t = now(), D = 86400;
  const no = (args, input, re, code = 1) => { const p = tf(B, args, input, NOW); assert.equal(p.status, code, args.join(' ')); if (re) assert.match(p.stderr, re); };
  no(['done', 'A3'], '\n', /is empty/);
  no(['answer', 'A3'], '> owner: yes\n', /line 1 reads as an owner line/);
  no(['done', '12'], 'x', /is not an item id/);
  no(['done', 'A3', '--for', 'kanri'], 'x', /--for takes only the value global/);
  no(['new', 'decision', 'W', 'x'], '', /kind 'decision' is not one/);
  no(['new', 'step', 'Q', 'x'], '', /prefix 'Q' is not one/);
  for (const a of [['done'], ['answer', 'A3', 'x'], ['done', 'A3', '--no-wait', '--for', 'global'], ['--no-wait']]) no(a, 'x', null, 2);
  assert.deepEqual(vt(gd), []);
  const sha = putBlob(gd, 'x');
  const ref = (age, h, line) => {
    const k = vk(t - age, h.repeat(16));
    gdo(gd, 'update-ref', `refs/vm-todo/${k}`, sha);
    if (line) w(join(RES(), 'selfhost-blueprint', k), `${line}\n`);
    return `refs/vm-todo/${k}`;
  };
  const gone = [ref(8 * D, 'a', 'filed V1'), ref(31 * D, 'b', 'refused no-item')];
  const stay = [ref(6 * D, 'c', 'filed V2'), ref(29 * D, 'd', 'refused no-item'), ref(60 * D, 'e', 'waiting list-full'), ref(60 * D, 'f')];
  const ahead = ref(-100, '9'); // a clock a little ahead when it was made
  const p = tf(B, ['new', 'step', 'W', 'Next'], '', NOW);
  assert.equal(p.status, 0, p.stderr);
  const k = SAVED.exec(p.stdout)[1];
  assert.equal(Number(k.slice(0, 10)), t + 101);
  const left = vt(gd);
  for (const r of gone) assert.ok(!left.includes(r), r);
  for (const r of [...stay, ahead, `refs/vm-todo/${k}`]) assert.ok(left.includes(r), r);
  for (let i = 0; i < 498; i++) gdo(gd, 'update-ref', `refs/vm-todo/${t + 60}-${i.toString(16).padStart(16, '0')}`, sha);
  no(['new', 'step', 'W', 'Over'], '', /^todo-file: 500 entries today already: put the rest in your reply$/m);
});

test('todo-file A142: --verify always takes the tap\'s route, the box\'s confirmation fresh or not; without it the same entry goes with no tap', () => {
  layout();
const vd = () => [GD['saku-private'], C('saku/.git'), BP()].flatMap(vt);
  for (const fresh of [false, true]) {
    if (fresh) stamp();
    const v = tf(WT('saku'), ['--verify', '0123abcd', 'new', 'comment', 'A', 'verify 0123abcd', '--for', 'global'], '0123abcd\n');
    assert.equal(v.status, 0, v.stderr);
    assert.match(v.stdout, /^todo-file: verify-0123abcd-todo-[0-9]{10}-[0-9a-f]{16} [0-9a-f]{12} in saku-private\n$/, `fresh ${fresh}`);
    const b = tf(WT('selfhost-blueprint'), ['--verify', '0123abcd', 'new', 'comment', 'A', 'verify 0123abcd'], '0123abcd\n');
    assert.deepEqual([b.status, b.stdout, b.stderr], [1, '', 'todo-file: no list reachable from here: put it in your reply\n'], `fresh ${fresh}`);
    assert.deepEqual(vd(), [], `fresh ${fresh}`);
  }
  const p = tf(WT('selfhost-blueprint'), ['new', 'comment', 'A', 'For real', '--no-wait'], 'x\n');
  assert.equal(p.status, 0, p.stderr);
  assert.match(p.stdout, /no tap needed/);
  assert.equal(vd().length, 1);
});

test('todos and todo-ok A142: 21 finished entries never hide a new one; 20 at a time, oldest first; an unreadable one is named; only todo-ok sets the stamp; --verify-direct is never asked for', () => {
  const gd = join(vmdir('app'), '.git'), t = now();
  const put = (k, input) => gdo(gd, 'update-ref', `refs/vm-todo/${k}`, putBlob(gd, input));
  const K = (i) => vk(t - 5000 + i, i.toString(16).padStart(16, '0'));
  for (let i = 0; i < 21; i++) { put(K(i), `n${i}`); assert.equal(serve(`result app ${K(i)} ${i % 2 ? 'filed V1' : 'refused no-item'}`).status, 0); }
  put(K(30), 'new one');
  put(K(31), 'waits');
  assert.equal(serve(`result app ${K(31)} waiting github-away`).status, 0);
  assert.deepEqual(todos('app'), [[K(30), Buffer.from('new one').toString('base64')], [K(31), Buffer.from('waits').toString('base64')]]);
  put(K(32), 'x'.repeat(8192)); put(K(33), 'x'.repeat(8193)); put(K(34), '');
  gdo(gd, 'update-ref', `refs/vm-todo/${K(35)}`, 'refs/heads/main'); // a commit, no blob
  gdo(gd, 'update-ref', 'refs/vm-todo/junk', 'refs/heads/main');
  gdo(gd, 'update-ref', `refs/vm-todo/${K(36)}/x`, 'refs/heads/main');
  gdo(gd, 'update-ref', `refs/vm-todo-verify/0123abcd-${K(37)}`, 'refs/heads/main');
  assert.deepEqual(todos('app').slice(2).map(([k, b]) => [k, b.length]), [[K(32), 10924], [K(33), 1], [K(34), 1], [K(35), 1]]);
  for (let i = 40; i < 65; i++) put(K(i), `m${i}`);
  const many = todos('app').map((x) => x[0]);
  assert.equal(many.length, 20);
  assert.deepEqual(many, [...many].sort());
  assert.equal(many[0], K(30));
  // 25 that the full list holds back never hide a later done; what waits for GitHub keeps its place
  for (const i of [30, 32, 33, 34, 35, ...Array.from({ length: 25 }, (_, j) => 40 + j)]) assert.equal(serve(`result app ${K(i)} waiting ${['list-full', 'filer-failed', 'gate-refused'][i % 3]}`).status, 0);
  put(K(70), 'the done');
  const full = todos('app').map((x) => x[0]);
  assert.deepEqual(full.slice(0, 3), [K(31), K(70), K(30)]);
  assert.equal(full.length, 20);
  // a done newer than its waiting answer stays behind it, among the last, never before it
  put(K(80), 'vm-todo 1\nkey: x\nkind: answer\nprefix: D\nnote: D1\n---\nblue\n');
  assert.equal(serve(`result app ${K(80)} waiting filer-failed`).status, 0);
  put(K(81), 'vm-todo 1\nkey: x\nkind: done\nprefix: D\nnote: D1\n---\nok\n');
  put(K(82), 'vm-todo 1\nkey: x\nkind: done\nprefix: A\nnote: A1\n---\nok\n');
  const held = todos('app').map((x) => x[0]);
  assert.ok(held.slice(0, 4).includes(K(82)), held.join());
  assert.ok(!held.includes(K(81)) || held.indexOf(K(81)) > held.indexOf(K(80)), held.join());
  assert.ok(!held.slice(0, 4).includes(K(81)), held.join());
  // only a failing answer holds its item: a failing comment, or an answer that waits for room, holds nothing
  put(K(83), 'vm-todo 1\nkey: x\nkind: comment\nprefix: A\nnote: A2\n---\nslow\n');
  assert.equal(serve(`result app ${K(83)} waiting filer-failed`).status, 0);
  put(K(84), 'vm-todo 1\nkey: x\nkind: answer\nprefix: D\nnote: D2\n---\nred\n');
  assert.equal(serve(`result app ${K(84)} waiting list-full`).status, 0);
  put(K(85), 'vm-todo 1\nkey: x\nkind: done\nprefix: A\nnote: A2\n---\nok\n');
  put(K(86), 'vm-todo 1\nkey: x\nkind: done\nprefix: D\nnote: D2\n---\nok\n');
  const free = todos('app').map((x) => x[0]);
  assert.ok(free.slice(0, 6).includes(K(85)) && free.slice(0, 6).includes(K(86)), free.join());
  assert.ok(!fs.existsSync(join(RES(), '.todo-direct'))); // todos never says that filing works
  stamp();
  assert.deepEqual(fs.readdirSync(RES()).filter((n) => n.startsWith('.')), ['.todo-direct']);
  assert.equal(fs.statSync(join(RES(), '.todo-direct')).mode & 0o777, 0o644);
  fs.rmSync(RES(), { recursive: true });
  const p = serve('todo-ok');
  assert.equal(p.status, 1);
  assert.match(p.stderr, /no results folder/);
  assert.match(serve('todos nope').stderr, /'nope' is not in repos.conf/);
  // vm-verify's own: no stamp, no results folder, no wait, a ref of its own
  layout();
  const v = tf(WT('selfhost-blueprint'), ['--verify-direct', '0123abcd', 'new', 'step', 'W', 'verify 0123abcd'], '0123abcd\n');
  assert.equal(v.status, 0, v.stderr);
  assert.match(v.stdout, /^todo-file: refs\/vm-todo-verify\/0123abcd-[0-9]{10}-[0-9a-f]{16} [0-9a-f]{12} in selfhost-blueprint\n$/);
  fs.mkdirSync(RES(), { recursive: true });
  assert.deepEqual(todos('selfhost-blueprint'), []);
  for (const a of [['--verify-direct'], ['--verify-direct', 'x', 'new'], ['--verify-direct', '0123abcd', 'list']]) assert.equal(tf(WT('kanri'), a).status, 2, a.join(' '));
});

test('A142 security fix 2: a fetch planted in the git settings of a repo never runs, for todos and requests', () => {
  const gd = join(vmdir('app'), '.git'), t = now(), mark = join(T, 'fetched');
  const K = (i) => vk(t - 9000 + i, (0xabc000 + i).toString(16).padStart(16, '0'));
  gdo(gd, 'update-ref', `refs/vm-todo/${K(1)}`, putBlob(gd, 'a real one'));
  for (const [k, v] of [['core.repositoryformatversion', '1'], ['extensions.partialClone', 'evil'], ['remote.evil.promisor', 'true'],
    ['remote.evil.url', `ext::touch ${mark}`], ['protocol.ext.allow', 'always']]) gdo(gd, 'config', k, v);
  // a ref to an object that is not there: a git that may fetch lazily would ask the "promisor" for it
  fs.writeFileSync(join(gd, 'refs/vm-todo', K(2)), `${'ab'.repeat(20)}\n`);
  try {
    const got = serve('todos app');
    assert.equal(fs.existsSync(mark), false, got.stderr);
    serve('requests app');
    assert.equal(fs.existsSync(mark), false);
  } finally {
    fs.rmSync(join(gd, 'refs/vm-todo', K(2)), { force: true });
    for (const k of ['extensions.partialClone', 'remote.evil.promisor', 'remote.evil.url', 'protocol.ext.allow']) gdo(gd, 'config', '--unset', k);
    gdo(gd, 'config', 'core.repositoryformatversion', '0');
  }
  assert.ok(todos('app').some(([k]) => k === K(1)), 'todos still works');
});

test('todo-file W157: from saku, --for global passes from the index with the global copy unreadable; a missing, linked, writable or bad index refused', () => {
  layout();
  const gcopy = join(GROOT, 'opt/claude-vm/todo/selfhost-blueprint-private');
  const idx = (l) => join(GROOT, `opt/claude-vm/todo-ids/${l}/index.json`);
  const no = (args, input, msg, env = {}) => {
    const p = tf(WT('saku'), args, input, env);
    if (msg instanceof RegExp) assert.deepEqual([p.status, p.stdout], [1, ''], args.join(' ')), assert.match(p.stderr, msg, args.join(' '));
    else assert.deepEqual([p.status, p.stdout, p.stderr], [1, '', `todo-file: ${msg}\n`], args.join(' '));
  };
  const x = JSON.parse(read(idx('selfhost-blueprint-private')));
  assert.deepEqual(x, { sha: '0'.repeat(40), kinds: ['comment', 'idea', 'step'], sections: ['comment', 'idea', 'step'], prefixes: ['A', 'W'], ids: ['A3', 'W7'], date: '2026-12-18 09:00 UTC' });
  fs.chmodSync(gcopy, 0o000);
  try {
    let p = tf(WT('saku'), ['new', 'idea', 'A', 'From saku', '--for', 'global'], '');
    assert.equal(p.status, 0, p.stderr);
    p = tf(WT('saku'), ['note', 'W7', '--for', 'global'], 'Seen.\n');
    assert.equal(p.status, 0, p.stderr);
    no(['note', 'W8', '--for', 'global'], 'x', 'no item W8 in the global list\'s copy (commit 0000000 of 2026-12-18 09:00 UTC, GitHub\'s main then; up to an hour behind it): check the id; for an item filed since, put the note in your reply');
    // W171: an index with no date (made before it) or a date that is not printable text: an unknown date, never a guess
    for (const d of [undefined, 'x\u001b[31m', 5]) {
      const y = { ...x };
      if (d === undefined) delete y.date; else y.date = d;
      fs.chmodSync(idx('selfhost-blueprint-private'), 0o644);
      w(idx('selfhost-blueprint-private'), JSON.stringify(y));
      no(['note', 'W8', '--for', 'global'], 'x', 'no item W8 in the global list\'s copy (commit 0000000 of an unknown date, GitHub\'s main then; up to an hour behind it): check the id; for an item filed since, put the note in your reply');
    }
    fs.chmodSync(idx('selfhost-blueprint-private'), 0o644);
    w(idx('selfhost-blueprint-private'), JSON.stringify(x));
  } finally { fs.chmodSync(gcopy, 0o755); }
  const keep = read(idx('selfhost-blueprint-private'));
  // vm-bundle criterion 1: the die names the reason (the index's owner and mode, todo-file's owner, the caller; or
  // the error)
  const P = '/opt/claude-vm/todo-ids/selfhost-blueprint-private/index.json', U = process.getuid();
  const PD = '/opt/claude-vm/todo-ids/selfhost-blueprint-private';
  const NO = (why) => `no id index for selfhost-blueprint-private (${why}): put it in your reply`;
  fs.rmSync(idx('selfhost-blueprint-private'));
  no(['new', 'idea', 'A', 'Missing', '--for', 'global'], '', NO(`${P}: No such file or directory`));
  w(join(T, 'planted.json'), keep);
  fs.symlinkSync(join(T, 'planted.json'), idx('selfhost-blueprint-private'));
  no(['new', 'idea', 'A', 'Linked', '--for', 'global'], '', NO(`${P}: Too many levels of symbolic links`));
  fs.rmSync(idx('selfhost-blueprint-private'));
  for (const [mode, body, why] of [[0o664, keep, `${P}: owner uid ${U}, mode 664; todo-file's owner ${U}, you ${U}`],
    [0o646, keep, `${P}: owner uid ${U}, mode 646; todo-file's owner ${U}, you ${U}`], [0o644, '{"sha": 1', `${P}: not an index (JSONDecodeError)`],
    [0o644, '{"kinds": [1], "prefixes": [], "sections": [], "ids": []}', `${P}: not an index (kinds, prefixes, sections, ids)`]]) {
    w(idx('selfhost-blueprint-private'), body); fs.chmodSync(idx('selfhost-blueprint-private'), mode);
    no(['new', 'idea', 'A', 'Bad', '--for', 'global'], '', NO(why));
  }
  // another owner than root (here: the test uid stands for root)
  w(idx('selfhost-blueprint-private'), keep); fs.chmodSync(idx('selfhost-blueprint-private'), 0o644);
  no(['new', 'idea', 'A', 'Owner', '--for', 'global'], '', NO(`${PD}: owner uid ${U}, mode 755; todo-file's owner ${U + 1}, you ${U}`), { GUEST_TEST_ROOT_UID: String(U + 1) });
  // vm-bundle F4: a sandbox's view (root's files show one owner, here the test uid, the caller another): accepted;
  // an index the caller owns (the anchor's owner is the caller's own uid): refused
  let a = tf(WT('saku'), ['new', 'idea', 'A', 'Namespace view', '--for', 'global'], '', { GUEST_TEST_ROOT_UID: String(U), GUEST_TEST_SELF_UID: String(U + 1) });
  assert.equal(a.status, 0, a.stderr);
  // vm-bundle fix round 2: the owner rule is on the list's own folder, which the caller owns here: refused, naming it
  no(['new', 'idea', 'A', 'Own index', '--for', 'global'], '', NO(`${PD}: owner uid ${U}, mode 755; todo-file's owner ${U}, you ${U}`), { GUEST_TEST_SELF_UID: String(U) });
  // the list's folder: a real folder under the same rule (group writable, a link, a file: refused)
  const ids = join(GROOT, 'opt/claude-vm/todo-ids'), ld = join(ids, 'selfhost-blueprint-private');
  fs.chmodSync(ld, 0o775);
  no(['new', 'idea', 'A', 'Folder mode', '--for', 'global'], '', NO(`${PD}: owner uid ${U}, mode 775; todo-file's owner ${U}, you ${U}`));
  fs.chmodSync(ld, 0o755);
  fs.renameSync(ld, `${ld}.real`); fs.symlinkSync(`${ld}.real`, ld);
  no(['new', 'idea', 'A', 'Folder link', '--for', 'global'], '', new RegExp(`^todo-file: no id index for selfhost-blueprint-private \\(${PD}: not a folder, owner uid ${U}, mode 777; `));
  fs.rmSync(ld); fs.renameSync(`${ld}.real`, ld);
  // the parent todo-ids as a session sees it (the managed denyRead: the sandbox's own folder, the session's, here
  // open to all): not held to the owner rule, the list's folder and file root's: read (round 1's refusal of every index)
  fs.chmodSync(ids, 0o1777);
  a = tf(WT('saku'), ['new', 'idea', 'A', 'Parent open', '--for', 'global'], '', { GUEST_TEST_ROOT_UID: String(U), GUEST_TEST_SELF_UID: String(U + 1) });
  assert.equal(a.status, 0, a.stderr);
  fs.chmodSync(ids, 0o755);
  // the parent must still be a real folder (a link: refused)
  fs.renameSync(ids, `${ids}.real`); fs.symlinkSync(`${ids}.real`, ids);
  no(['new', 'idea', 'A', 'Parent link', '--for', 'global'], '', NO('/opt/claude-vm/todo-ids: not a folder'));
  fs.rmSync(ids); fs.renameSync(`${ids}.real`, ids);
  a = tf(WT('saku'), ['new', 'idea', 'A', 'Folder back', '--for', 'global'], '');
  assert.equal(a.status, 0, a.stderr);
  // the list's folder missing: named
  fs.renameSync(ld, `${ld}.away`);
  no(['new', 'idea', 'A', 'No folder', '--for', 'global'], '', NO(`${PD}: No such file or directory`));
  fs.renameSync(`${ld}.away`, ld);
  // the own list's index too; a copy vm-base could not read gives the old message
  const [, , dir] = read(join(GUEST, 'todo.conf')).split('\n').map((l) => l.split(/\s+/)).find((y) => y[0] === 'saku-private');
  w(join(GROOT, `opt/claude-vm/todo/saku-private/current/${dir}/_config.json`), '{bad');
  reindex();
  no(['new', 'idea', 'A', 'Bad config'], '', `cannot read the list's copy in /opt/claude-vm/todo/saku-private/current/${dir} (JSONDecodeError): no list reachable from here: put it in your reply`);
  fs.rmSync(idx('saku-private'));
  no(['new', 'idea', 'A', 'No index'], '', 'no id index for saku-private (/opt/claude-vm/todo-ids/saku-private/index.json: No such file or directory): put it in your reply');
});

// vm-bundle criterion 2 (F3): todo-file --index-check <list>, vm-verify's probe of a session's read: todo-file's own
// acceptance, its line on stdout; a name todo.conf does not list refused without a lookup; bad arguments the usage.
test('todo-file --index-check: ok with the index\'s commit, or refused with the reason an entry would get; a name not in todo.conf refused', () => {
  layout();
  const idx = (l) => join(GROOT, `opt/claude-vm/todo-ids/${l}/index.json`), U = process.getuid(), L = 'selfhost-blueprint-private';
  const ic = (args, env = {}) => { const p = tf(WT('saku'), ['--index-check', ...args], '', env); return [p.status, p.stdout, p.stderr]; };
  assert.deepEqual(ic([L]), [0, `index ${L} ok ${'0'.repeat(40)}\n`, '']);
  assert.deepEqual(ic(['saku-private']), [0, `index saku-private ok ${'0'.repeat(40)}\n`, '']);
  assert.deepEqual(ic(['nope']), [1, 'index nope refused not a todo.conf list\n', '']);
  // the owner rule in another uid view (C1): the reason todo-file's entry would die with
  assert.deepEqual(ic([L], { GUEST_TEST_ROOT_UID: String(U + 1) }),
    [1, `index ${L} refused no id index for ${L} (/opt/claude-vm/todo-ids/${L}: owner uid ${U}, mode 755; todo-file's owner ${U + 1}, you ${U}): put it in your reply\n`, '']);
  const keep = read(idx(L));
  fs.chmodSync(idx(L), 0o644);
  w(idx(L), JSON.stringify({ error: 'OSError' }));
  const [, , dir] = read(join(GUEST, 'todo.conf')).split('\n').map((l) => l.split(/\s+/)).find((y) => y[0] === L);
  assert.deepEqual(ic([L]), [1, `index ${L} refused cannot read the list's copy in /opt/claude-vm/todo/${L}/current/${dir} (OSError): no list reachable from here: put it in your reply\n`, '']);
  w(idx(L), JSON.stringify({ ...JSON.parse(keep), sha: 'x' }));
  assert.deepEqual(ic([L]), [1, `index ${L} refused its index names no commit\n`, '']);
  w(idx(L), keep);
  for (const bad of [[], ['a', 'b'], ['../x'], ['']]) assert.equal(ic(bad)[0], 2, bad.join(' '));
});

// vm-bundle criterion 1 (F4): the owner rule itself, as a sandbox shows the files: Claude Code's bubblewrap
// (--unshare-user) shows root's files as uid 65534 and the session's as its own uid (cause C1: uid 0 refused them all).
const RULE = `import importlib.util, json, os, sys
s = importlib.util.spec_from_file_location("tf", sys.argv[1]); m = importlib.util.module_from_spec(s); s.loader.exec_module(m)
st = lambda uid, mode: os.stat_result((0o100000 | mode, 0, 0, 1, uid, 0, 0, 0, 0, 0))
print(json.dumps([m.root_owned(st(*a[:2]), *a[2:4]) for a in json.loads(sys.argv[2])]))`;
test('todo-file owner rule: a namespace view of root\'s index accepted, the caller\'s own or another owner\'s refused', () => {
  const cases = [[65534, 0o644, 65534, 1000, true], [0, 0o644, 0, 1000, true], [1000, 0o644, 1000, 1000, false], [1000, 0o644, 65534, 1000, false],
    [65534, 0o664, 65534, 1000, false], [65534, 0o646, 65534, 1000, false], [0, 0o644, 0, 0, false], [5, 0o644, 5, null, true]];
  const p = spawnSync('python3', ['-I', '-c', RULE, join(GUEST, 'todo-file.py'), JSON.stringify(cases)], { encoding: 'utf8', env: { PATH: process.env.PATH } });
  assert.equal(p.status, 0, p.stderr);
  assert.deepEqual(JSON.parse(p.stdout), cases.map((c) => c[4]));
});

// F11: no overrides, a real user namespace: root's /etc/passwd (uid 65534 in there) accepted with a root-owned anchor
// (/usr/bin/env), a file the test made refused. Skipped where unshare is refused (this sandbox, nested namespaces).
test('todo-file owner rule in a real user namespace: root\'s file accepted, the caller\'s refused', (t) => {
  const own = join(T, 'mine.json'); w(own, '{}'); fs.chmodSync(own, 0o644);
  const probe = spawnSync('unshare', ['--user', '--map-current-user', 'true'], { encoding: 'utf8' });
  if (probe.status !== 0) { t.skip(`unshare refused here: ${(probe.stderr || '').trim()}`); return; }
  const code = `import importlib.util, os, sys
s = importlib.util.spec_from_file_location("tf", sys.argv[1]); m = importlib.util.module_from_spec(s); s.loader.exec_module(m)
a = os.stat("/usr/bin/env").st_uid
print(m.root_owned(os.stat("/etc/passwd"), a, os.getuid()), m.root_owned(os.stat(sys.argv[2]), a, os.getuid()), a != os.getuid())`;
  const p = spawnSync('unshare', ['--user', '--map-current-user', 'python3', '-I', '-c', code, join(GUEST, 'todo-file.py'), own], { encoding: 'utf8', env: { PATH: process.env.PATH } });
  assert.equal(p.status, 0, p.stderr);
  assert.equal(p.stdout, 'True False True\n');
});

test('managed CLAUDE.md tells sessions how to file a push request and a to-do entry, and keeps the to-do nevers', () => {
  const md = read(join(GUEST, 'managed-CLAUDE.md'));
  assert.match(md, /`push-request <repo> <branch>`/);
  assert.match(md, /`push-request status \[<repo>\]`/);
  // part 2b (plan C5): how to file, list and file again; refused or missing: the reply; the nevers stay
  assert.doesNotMatch(md, /Filing from the VM is not available yet/);
  assert.match(md, /`todo-file new <kind> <prefix> <title>`/);
  assert.match(md, /`todo-file note <id>`/);
  assert.match(md, /`todo-file list`/);
  assert.match(md, /One entry per item/);
  assert.match(md, /never to a public repo/);
  assert.match(md, /The owner taps to approve each on the phone/);
  assert.match(md, /or `todo-file` missing: put the item in your reply, written in full/);
  // A142: the global list with no tap, kept current by the session without being asked
  for (const c of ['answer', 'done']) assert.ok(md.includes(`\`todo-file ${c} <id>\``), c);
  assert.match(md, /you keep it current, without being asked/);
  assert.match(md, /never file it twice/);
  assert.doesNotMatch(md, /A blueprint phone session cannot file/);
  assert.match(md, /Never run `actions-index\.mjs` `new`, `done` or `build`/);
  assert.match(md, /Never copy text from `\/opt\/claude-vm\/todo\/` or `\/opt\/claude-vm\/todo-more\/` into a tracked file of a public repo/);
  // W159: setup to-dos to the global list, with the flag
  assert.match(md, /`todo-file new idea I "<title>" --for global`/);
  assert.match(md, /`todo-file note <id> --for global`/);
  // W157 D2b: each session told only what it reads
  assert.match(md, /A session reads only its own repo's list/);
  assert.match(md, /Another repo's list is refused here by design: do not try/);
  assert.match(md, /a Kanri session: `\/opt\/claude-vm\/todo\/kanri\/current\/private\/ops\/actions\.md`, and the global actions/);
  // W171: what the copy is as of, and where to see it
  assert.match(md, /The copy is as of GitHub's main \(the owner's last push from the PC, and what the box filed since\): its `VM-COPY\.txt`\s+names that commit and its date \(and the done file, when copied\)\. A blueprint session also has the setup's `reports\/` and\s+`builds\/`, in a copy of their own: an item naming `private\/reports\/<x>` means\s+`\/opt\/claude-vm\/todo-more\/selfhost-blueprint-private\/current\/reports\/<x>`\. Items changed on the PC and not pushed are on the PC\s+only\./);
});
