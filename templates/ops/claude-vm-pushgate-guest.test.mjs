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
  for (const c of ['bundle app', `bundle app vm/fix-1 ${TIP}`, 'heads app', 'requests', 'requests app extra', 'result app', 'push app']) {
    const p = serve(c);
    assert.equal(p.status, 1, c);
    assert.match(p.stderr, /the push gate's key: only git-upload-pack, size, requests and result, on a listed repo\)$/m, c);
  }
  for (const c of ['requests app', `result app ${vk(now())} denied`]) {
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
    'refused a', `failed ${'x'.repeat(40)}`]) {
    const p = serve(`result app ${k} ${line}`);
    assert.equal(p.status, 0, `${line}: ${p.stderr}`);
    assert.equal(read(join(RES(), 'app', k)), `${line}\n`);
  }
  assert.equal(fs.statSync(join(RES(), 'app', k)).mode & 0o777, 0o644);
  assert.equal(fs.statSync(join(RES(), 'app')).mode & 0o777, 0o755);
  assert.deepEqual(fs.readdirSync(join(RES(), 'app')), [k]);
  for (const c of [`result app ${k} open 0123`, `result app ${k} pushed ${TIP.toUpperCase()}`, `result app ${k} refused Bad`,
    `result app ${k} refused ${'x'.repeat(41)}`, `result app ${k} denied x`, `result app ${k} denied\nqueued`, `result app ${k} `,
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

test('result keeps at most 200 a repo: the oldest go, never the one just written', () => {
  const dir = join(RES(), 'app'), t = now();
  fs.mkdirSync(dir);
  for (let i = 0; i < 205; i++) {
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
  assert.equal(left.length, 200);
  assert.ok(left.includes(oldest));
  assert.equal(read(join(dir, oldest)), 'expired\n');
  // 204 others, 199 kept: the 5 oldest go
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

test('guest-setup: the pusher key line, the results folder and the push-request link, on and then off', () => {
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
  // a second run changes nothing
  assert.match(block(PUSHER).stdout, /CHANGED=0/);
  w(join(RES(), 'app', vk(now())), 'denied\n');
  // off: the owner's line alone, as before W99; the link goes; the results stay
  const off = block('');
  assert.equal(off.status, 0, off.stdout + off.stderr);
  assert.match(off.stdout, /CHANGED=1/);
  assert.equal(read(AK), `restrict,command="/usr/local/sbin/vm-git-serve" ${FETCH}\n`);
  assert.ok(!fs.existsSync(join(GROOT, 'usr/local/bin/push-request')));
  assert.equal(fs.readdirSync(join(RES(), 'app')).length, 1);
  assert.match(block('').stdout, /CHANGED=0/);
  // a push-request that is not ours is left alone
  fs.symlinkSync('/elsewhere', join(GROOT, 'usr/local/bin/push-request'));
  assert.match(block('').stdout, /CHANGED=0/);
  assert.equal(fs.readlinkSync(join(GROOT, 'usr/local/bin/push-request')), '/elsewhere');
  // a link where the results folder goes stops the setup
  fs.rmSync(join(GROOT, 'var/lib/claude-vm-push'), { recursive: true });
  fs.mkdirSync(join(GROOT, 'var/lib/claude-vm-push'));
  fs.symlinkSync(T, join(GROOT, 'var/lib/claude-vm-push/results'));
  const l = block(PUSHER);
  assert.equal(l.status, 1);
  assert.match(l.stdout, /FAIL: \/var\/lib\/claude-vm-push\/results is a link/);
});

test('managed CLAUDE.md tells sessions how to file a push request and read its state, and keeps the to-do rules', () => {
  const md = read(join(GUEST, 'managed-CLAUDE.md'));
  assert.match(md, /`push-request <repo> <branch>`/);
  assert.match(md, /`push-request status \[<repo>\]`/);
  assert.match(md, /Filing from the VM is not available yet/);
});
