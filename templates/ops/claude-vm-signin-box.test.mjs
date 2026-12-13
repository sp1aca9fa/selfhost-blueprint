// W107 (G52 part 5): `claude-vm signin` and `signout` with SIGNIN_PROXY=on, run on fakes: the real sign-in goes
// into the proxy's state (the real proxy.py init), the VM gets only fakes over ssh's stdin, the proxy is stopped
// for the change and started after. Not covered here: a sign-in again over a held one and a signout that holds
// one (both call proxy.py revoke, which talks to Anthropic; the revoke itself is R36 in the proxy's tests).
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const OPS = dirname(fileURLToPath(import.meta.url));
const VM = join(OPS, 'claude-vm');
const UID = process.getuid();
const REAL_A = 'sk-ant-oat01-' + 'R'.repeat(40), REAL_R = 'sk-ant-ort01-' + 'Q'.repeat(40);
let T, ROOT, FAKE, BIN;
const r = (p) => join(ROOT, p), f = (p) => join(FAKE, p);
const read = (p) => (fs.existsSync(p) ? fs.readFileSync(p, 'utf8') : '');
const w = (p, s = '', mode = 0o644) => { fs.mkdirSync(dirname(p), { recursive: true }); fs.writeFileSync(p, s, { mode }); };
const exe = (p, body) => w(p, `#!/bin/bash\n${body}\n`, 0o755);
const log = () => read(f('log')).split('\n').filter(Boolean);
const SPD = 'var/lib/claude-signin';

beforeEach(() => {
  T = fs.mkdtempSync(join(tmpdir(), 'claude-vm-signin-'));
  [ROOT, FAKE, BIN] = ['root', 'fake', 'bin'].map((d) => join(T, d));
  fs.mkdirSync(FAKE);
  w(r('.box-test-root'));
  w(r('etc/selfhost-box/claude-vm.conf'), read(join(VM, 'claude-vm.conf.example')).replace(/^OWNER_USER=.*$/m, 'OWNER_USER=owner')
    .replace(/^SIGNIN_PROXY=off$/m, 'SIGNIN_PROXY=on').replace(/^GUARD_HC_URL=.*$/m, 'GUARD_HC_URL=https://hc.example/ping/guard'));
  w(r('home/owner/.keep'));
  fs.mkdirSync(r(`${SPD}/state`), { recursive: true, mode: 0o700 });
  fs.chmodSync(r(SPD), 0o700);
  w(r('usr/local/lib/selfhost-box/claude-vm/signin-proxy/.keep'));
  fs.symlinkSync(join(VM, 'signin-proxy', 'proxy.py'), r('usr/local/lib/selfhost-box/claude-vm/signin-proxy/proxy.py'));
  // the box's Claude Code: `auth login` leaves a real sign-in and the account file, as the real one does
  exe(r(`${SPD}/login/.local/bin/claude`), `[ "$*" = "auth login" ] || exit 2; [ ! -f "${FAKE}/login-fail" ] || exit 1
mkdir -p "$HOME/.claude"
printf '{"claudeAiOauth": {"accessToken": "${REAL_A}", "refreshToken": "${REAL_R}", "expiresAt": 1765000000000, "scopes": ["user:inference"]}}' >"$HOME/.claude/.credentials.json"
printf '{"oauthAccount": {"emailAddress": "someone@example.org", "organizationUuid": "o-1"}, "other": 1}' >"$HOME/.claude.json"`);
  fs.chmodSync(r(`${SPD}/login`), 0o700);
  const fakes = {
    id: `case "$*" in -un) echo root ;; "-u claude-signin") echo ${UID} ;; *) echo 0 ;; esac`,
    getent: '[ "$2" = owner ] && echo "owner:x:1000:1000::/home/owner:/bin/bash"',
    runuser: 'shift 2; [ "$1" = -- ] && shift; exec "$@"',
    install: 'a=(); while [ $# -gt 0 ]; do case "$1" in -o|-g) shift 2 ;; *) a+=("$1"); shift ;; esac; done; exec /usr/bin/install "${a[@]}"',
    systemctl: `echo "systemctl $*" >>"$FAKE/log"; [ "$1" != is-active ] || [ ! -f "$FAKE/proxy-down" ]`,
    // ssh: logs its command; what it reads on stdin is kept per call
    ssh: `n=$(ls "$FAKE" | grep -c '^ssh-in-' || true); c="\${@: -1}"; echo "ssh $c" >>"$FAKE/log"
[ "$c" = true ] && exit 0; cat >"$FAKE/ssh-in-$n"; [ ! -f "$FAKE/ssh-fail" ]`,
  };
  for (const [n, b] of Object.entries(fakes)) exe(join(BIN, n), b);
});
afterEach(() => fs.rmSync(T, { recursive: true, force: true }));

function cli(args) {
  const p = spawnSync('bash', [join(VM, 'claude-vm.sh'), ...args], { encoding: 'utf8', timeout: 60000,
    env: { PATH: `${BIN}:/usr/bin:/bin`, BOX_ROOT: ROOT, FAKE, LANG: 'C.UTF-8', TERM: 'dumb' } });
  return { code: p.status, out: p.stdout + p.stderr };
}
const sshIn = () => fs.readdirSync(FAKE).filter((n) => n.startsWith('ssh-in-')).sort().map((n) => read(f(n)));

test('W107 signin: the real sign-in only in the proxy\'s state; the VM gets fakes and the account entry; the proxy stopped first, started after', () => {
  const a = cli(['signin']);
  assert.equal(a.code, 0, a.out);
  assert.match(a.out, /signed in; the real sign-in stays in the box's proxy/);
  const st = JSON.parse(read(r(`${SPD}/state/state.json`)));
  assert.equal(st.real.access, REAL_A);
  assert.equal(st.real.refresh, REAL_R);
  assert.equal(fs.existsSync(r(`${SPD}/login/.claude/.credentials.json`)), false, 'the login copy is shredded');
  assert.equal(fs.existsSync(r(`${SPD}/work`)), false, 'the work folder is gone');
  const [creds, account] = sshIn();
  assert.ok(!creds.includes(REAL_A) && !creds.includes(REAL_R), 'no real value reached the VM');
  assert.equal(JSON.parse(creds).claudeAiOauth.accessToken, st.cur.access);
  assert.deepEqual(JSON.parse(account), { emailAddress: 'someone@example.org', organizationUuid: 'o-1' }, 'only oauthAccount');
  const L = log();
  const at = (re) => L.findIndex((l) => re.test(l));
  assert.ok(at(/^systemctl stop claude-signin-proxy\.service$/) >= 0 && at(/^systemctl stop/) < at(/credentials\.json/), L.join('\n'));
  assert.ok(at(/^systemctl start claude-signin-proxy\.service$/) > at(/\.claude\.json/), L.join('\n'));
  assert.match(L[at(/credentials\.json/)], /^ssh sudo -u claude -H \/usr\/bin\/env -i HOME=\/home\/claude \/bin\/sh -c 'umask 077 .*mv -f .* _ \/home\/claude\/\.claude\/\.credentials\.json$/);
});

test('W107 signin: a sign-in that does not finish changes nothing in the VM and leaves no state', () => {
  w(f('login-fail'));
  const a = cli(['signin']);
  assert.equal(a.code, 1, a.out);
  assert.match(a.out, /the sign-in did not finish/);
  assert.deepEqual(sshIn(), []);
  assert.equal(fs.existsSync(r(`${SPD}/state/state.json`)), false);
  assert.ok(!log().some((l) => /^systemctl start/.test(l)));
});

test('W107 signin and signout need root with the proxy on; signout with no sign-in held removes the VM\'s fakes and leaves the proxy stopped', () => {
  exe(join(BIN, 'id'), 'case "$*" in -un) echo owner ;; *) echo 1000 ;; esac');
  assert.match(cli(['signin']).out, /with SIGNIN_PROXY=on: sudo claude-vm signin/);
  assert.match(cli(['signout']).out, /with SIGNIN_PROXY=on: sudo claude-vm signout/);
  exe(join(BIN, 'id'), `case "$*" in -un) echo root ;; "-u claude-signin") echo ${UID} ;; *) echo 0 ;; esac`);
  const o = cli(['signout']);
  assert.equal(o.code, 0, o.out);
  assert.ok(log().includes('ssh sudo -u claude rm -f /home/claude/.claude/.credentials.json'), log().join('\n'));
  assert.ok(!log().some((l) => /^systemctl start/.test(l)));
});

const PY = join(VM, 'signin-proxy', 'proxy.py');
const pstatus = (logLines) => {
  w(r('var/log/claude-signin/proxy.jsonl'), logLines.map((l) => JSON.stringify(l)).join('\n') + '\n');
  const p = spawnSync('python3', ['-I', '-B', PY, 'status', '--state-dir', r(`${SPD}/state`), '--log', r('var/log/claude-signin/proxy.jsonl')], { encoding: 'utf8' });
  return { code: p.status, out: p.stdout + p.stderr };
};

test('W107 proxy.py status: no sign-in, a held one, a refresh refused upstream (cleared by a later one), alarms in 24 h only; never a value', () => {
  let s = pstatus([]);
  assert.equal(s.code, 1);
  assert.match(s.out, /^sign-in: none/);
  assert.equal(cli(['signin']).code, 0);
  const now = Date.now() / 1000;
  s = pstatus([{ t: now - 7200, events: ['refresh rotated seq 1'] }]);
  assert.equal(s.code, 0, s.out);
  assert.match(s.out, /^sign-in: held, refreshed 0 times$/m);
  assert.match(s.out, /^alarms \(24 h\): none$/m);
  s = pstatus([{ t: now - 7200, events: ['refresh rotated seq 1'] }, { t: now - 60, events: ['REAL REFRESH REJECTED: sign in again'] }]);
  assert.equal(s.code, 1);
  assert.match(s.out, /^problem: refresh REJECTED upstream at .*: sudo claude-vm signin$/m);
  s = pstatus([{ t: now - 7200, events: ['REAL REFRESH REJECTED: sign in again'] }, { t: now - 60, events: ['refresh rotated seq 2'] }]);
  assert.equal(s.code, 0, s.out);
  s = pstatus([{ t: now - 90000, events: ['REAL VALUE FROM CLIENT'] }, { t: now - 10, events: ['fake-elsewhere x.example/p body', 'ae-narrowed'] }, 'not json', { events: 'x' }]);
  assert.equal(s.code, 1);
  assert.match(s.out, /^alarms \(24 h\): fake-elsewhere 1$/m);
  const st = read(r(`${SPD}/state/state.json`));
  for (const v of Object.values(JSON.parse(st).real)) assert.ok(!s.out.includes(String(v)) || typeof v === 'number');
  assert.ok(!s.out.includes(REAL_A) && !s.out.includes(REAL_R));
});

test('W107 claude-vm status with the proxy on: the proxy\'s state and status as root, a pointer to sudo otherwise, a stopped proxy fails', () => {
  assert.equal(cli(['signin']).code, 0);
  exe(join(BIN, 'virsh'), 'echo running');
  const fakeVm = (b) => exe(join(BIN, 'ssh'), `c="\${@: -1}"; echo "ssh $c" >>"$FAKE/log"; ${b}`);
  fakeVm('case "$c" in *"systemctl show"*) printf "ActiveState=active\\nNRestarts=0\\n" ;; *"base status"*) printf "base: ok\\nvm-sync-ops: OK: base status\\n" ;; esac');
  let a = cli(['status']);
  assert.match(a.out, /^sign-in proxy: running$/m);
  assert.match(a.out, /^sign-in: held, refreshed 0 times$/m);
  assert.ok(!log().some((l) => /auth status/.test(l)), 'the VM\'s fakes are not asked');
  w(f('proxy-down'));
  a = cli(['status']);
  assert.equal(a.code, 1);
  assert.match(a.out, /^sign-in proxy: not running/m);
  exe(join(BIN, 'id'), 'case "$*" in -un) echo owner ;; *) echo 1000 ;; esac');
  a = cli(['status']);
  assert.match(a.out, /^sign-in: details need root \(sudo claude-vm status\)$/m);
});

test('W107 claude-vm leak-scan: the VM\'s tar stream scanned on the box; a real value, an unknown sk-ant- text, a broken stream or nothing fail it; names made safe', () => {
  assert.equal(cli(['signin']).code, 0);
  const vmfs = join(T, 'vmfs');
  const tarVm = () => exe(join(BIN, 'ssh'), `c="\${@: -1}"; echo "ssh $c" >>"$FAKE/log"; [ ! -f "$FAKE/ssh-fail" ] || exit 255
case "$c" in *"tar -C /"*) tar -C "${vmfs}" -cf - . ;; esac`);
  tarVm();
  w(join(vmfs, 'home/claude/.claude/projects/x.jsonl'), '{"msg": "hello"}\n');
  w(join(vmfs, 'home/claude/.claude/.credentials.json'), read(f('ssh-in-0')));
  let a = cli(['leak-scan']);
  assert.equal(a.code, 0, a.out);
  assert.match(a.out, /^scan: OK files=2 /m);
  w(join(vmfs, 'home/claude/code/r/notes\x1b[2J.txt'), `token ${REAL_R.slice(0, -2)}zz piece ${REAL_A.slice(13, 29)}\n`);
  a = cli(['leak-scan']);
  assert.equal(a.code, 1);
  assert.match(a.out, /^HIT tar:\.\/home\/claude\/code\/r\/notes\?\?2J\.txt first16,last16,unknown-sk-ant\(ort01 [0-9a-f]{8}\)$/m);
  assert.ok(!a.out.includes(REAL_A) && !a.out.includes(REAL_R) && !a.out.includes('\x1b'));
  fs.rmSync(join(vmfs, 'home/claude/code'), { recursive: true });
  w(join(vmfs, 'proc-42'), `X=sk-ant-oat01-${'Z'.repeat(40)}\0`);
  a = cli(['leak-scan']);
  assert.equal(a.code, 1);
  assert.match(a.out, /^HIT tar:\.\/proc-42 unknown-sk-ant\(oat01 [0-9a-f]{8}\)/m);
  w(join(vmfs, 'home/claude/.local/share/claude/versions/2/claude'), `sk-ant-api03-${'E'.repeat(40)}`);
  fs.rmSync(join(vmfs, 'proc-42'));
  assert.equal(cli(['leak-scan']).code, 0, 'Claude Code\'s own program: real values only');
  w(f('ssh-fail'));
  a = cli(['leak-scan']);
  assert.equal(a.code, 1);
  assert.match(a.out, /tar stream did not finish|scan: FAIL/);
});
