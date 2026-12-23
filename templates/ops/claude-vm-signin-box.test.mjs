// W107 (G52 part 5): `claude-vm signin` and `signout` with SIGNIN_PROXY=on, run on fakes: the real sign-in goes
// into the proxy's state (the real proxy.py init), the VM gets only fakes over ssh's stdin, the proxy is stopped
// for the change and started after. proxy.py here is a stub in the test root (W107 review fixes): it logs its
// arguments and answers `revoke` itself (the real one talks to Anthropic; its revoke is R36 in the proxy's tests);
// every other command goes to the real proxy.py.
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { spawn, spawnSync } from 'node:child_process';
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
const SPD = 'var/lib/claude-signin', SPLG = 'var/lib/claude-signin-login';
const REAL_A2 = 'sk-ant-oat01-' + 'S'.repeat(40), REAL_R2 = 'sk-ant-ort01-' + 'P'.repeat(40);
const CC_CLIENT_ID = '9d1c250a-e61b-44d9-88ed-5944d1962f5e';
const pylog = () => read(f('pylog')).split('\n').filter(Boolean);
// the login the box's Claude Code leaves (FAKE/creds.json replaces it)
const creds = (o) => w(f('creds.json'), JSON.stringify(o));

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
  // STUB proxy.py: logs each call (and, for revoke, the access value the state it was given holds), answers
  // revoke from FAKE/revoke-out, revoke-code and force-code; init, scan and status run the real proxy.py
  w(r('usr/local/lib/selfhost-box/claude-vm/signin-proxy/proxy.py'), `import json, os, sys
F, REAL = ${JSON.stringify(FAKE)}, ${JSON.stringify(join(VM, 'signin-proxy', 'proxy.py'))}
rd = lambda n, d='': open(os.path.join(F, n)).read() if os.path.exists(os.path.join(F, n)) else d
a = sys.argv[1:]
with open(os.path.join(F, 'pylog'), 'a') as f: f.write(' '.join(a) + '\\n')
if a[:1] == ['revoke']:
    sd = a[a.index('--state-dir') + 1]
    j = json.load(open(os.path.join(sd, 'state.json')))
    with open(os.path.join(F, 'pylog'), 'a') as f: f.write('revoke-held ' + (j['real']['access'] or j['real']['refresh']) + '\\n' + 'revoke-pin ' + (j.get('pin') or {}).get('client_id', '') + '\\n')
    if '--force' in a: print('revoke login: forced, marked spent (nothing sent)'); sys.exit(int(rd('force-code', '0')))
    vm = os.path.basename(sd) == 'vm'    # W107 S2: the VM's own sign-in, answered from FAKE/vm-revoke-out
    print(rd('vm-revoke-out' if vm else 'revoke-out', 'revoke login: upstream 200').strip()); sys.exit(int(rd('vm-revoke-code' if vm else 'revoke-code', '0')))
if a[:1] == ['init'] and os.path.exists(os.path.join(F, 'init-clobber')):    # W107 C1: an init that broke the state, then failed
    sd = a[a.index('--state-dir') + 1]
    open(os.path.join(sd, 'state.json'), 'w').write('{"broken": true}'); sys.exit(1)
if a[:1] == ['init'] and os.path.exists(os.path.join(F, 'init-hup')):    # W195 E2: the ssh drops just after init saved the new state
    import signal, subprocess
    subprocess.run([sys.executable, '-I', '-B', REAL, *a], check=True); os.killpg(0, signal.SIGHUP)
os.execv(sys.executable, [sys.executable, '-I', '-B', REAL, *a])
`);
  // the box's Claude Code: `auth login` leaves a real sign-in and the account file, as the real one does
  // (W107 C2: \`update\` is logged, and fails with FAKE/update-fail)
  exe(r(`${SPLG}/.local/bin/claude`), `[ "$*" != update ] || { echo "claude update" >>"${FAKE}/log"; [ ! -f "${FAKE}/update-fail" ]; exit; }
[ "$*" = "auth login" ] || exit 2; [ ! -f "${FAKE}/login-fail" ] || exit 1
[ ! -f "${FAKE}/login-wait" ] || { : >"${FAKE}/login-waits"; exec sleep 30; }
mkdir -p "$HOME/.claude"
if [ -f "${FAKE}/creds.json" ]; then cat "${FAKE}/creds.json"; else
printf '{"claudeAiOauth": {"accessToken": "${REAL_A}", "refreshToken": "${REAL_R}", "expiresAt": 1765000000000, "scopes": ["user:inference", "org:create_api_key", "user:profile"]}}'; fi >"$HOME/.claude/.credentials.json"
printf '{"oauthAccount": {"emailAddress": "someone@example.org", "organizationUuid": "o-1"}, "other": 1}' >"$HOME/.claude.json"`);
  fs.chmodSync(r(SPLG), 0o700);
  const fakes = {
    id: `case "$*" in -un) echo root ;; "-u claude-signin") echo ${UID} ;; *) echo 0 ;; esac`,
    getent: '[ "$2" = owner ] && echo "owner:x:1000:1000::/home/owner:/bin/bash" || { [ "$2" = claude-signin ] && echo "claude-signin:x:990:990::/nonexistent:/usr/sbin/nologin"; }',
    // runuser: --help lists --pty unless FAKE/no-pty; each --pty run is logged
    runuser: `[ "$1" != --help ] || { [ -f "$FAKE/no-pty" ] || echo " --pty  a new pseudo-terminal"; exit 0; }
[ "$1" != --pty ] || { echo "runuser --pty" >>"$FAKE/log"; shift; }; shift 2; [ "$1" = -- ] && shift; exec "$@"`,
    setsid: 'echo "setsid $1" >>"$FAKE/log"; [ "$1" = -w ] && shift; exec "$@"',
    chown: 'echo "chown $*" >>"$FAKE/log"',
    // tar in the VM (the ssh fake runs the VM's command here): the test's VM files, exit FAKE/tar-exit
    tar: '/usr/bin/tar -C "$FAKE/../vmfs" -cf - . 2>/dev/null; exit "$(cat "$FAKE/tar-exit" 2>/dev/null || echo 0)"',
    install: 'a=(); while [ $# -gt 0 ]; do case "$1" in -o|-g) shift 2 ;; *) a+=("$1"); shift ;; esac; done; exec /usr/bin/install "${a[@]}"',
    // the proxy's unit runs until a stop (W195 E2: SPUP); FAKE/start-dead: a start that does not hold
    systemctl: `echo "systemctl $*" >>"$FAKE/log"
case "$1" in stop) : >"$FAKE/stopped" ;; start) [ -f "$FAKE/start-dead" ] || rm -f "$FAKE/stopped" ;; is-active) [ ! -f "$FAKE/proxy-down" ] && [ ! -f "$FAKE/stopped" ] ;; esac`,
    // ssh: logs its command; what it reads on stdin is kept per call; the VM's own sign-in file is FAKE/vm-creds
    ssh: `n=$(ls "$FAKE" | grep -c '^ssh-in-' || true); c="\${@: -1}"; echo "ssh $c" >>"$FAKE/log"
[ "$c" = true ] && exit 0
case "$c" in *"' read /home/claude claude") [ ! -f "$FAKE/vm-read-fail" ] || { echo 'credfile: not a plain file' >&2; exit 1; }; [ ! -f "$FAKE/vm-creds" ] || cat "$FAKE/vm-creds"; exit 0 ;; esac; cat >"$FAKE/ssh-in-$n"; [ ! -f "$FAKE/ssh-fail" ]`,
  };
  for (const [n, b] of Object.entries(fakes)) exe(join(BIN, n), b);
});
afterEach(() => fs.rmSync(T, { recursive: true, force: true }));

function cli(args) {
  const p = spawnSync('bash', [join(VM, 'claude-vm.sh'), ...args], { encoding: 'utf8', timeout: 60000,
    env: { PATH: `${BIN}:/usr/bin:/bin`, BOX_ROOT: ROOT, FAKE, LANG: 'C.UTF-8', TERM: 'dumb', TMPDIR: T } });
  return { code: p.status, out: p.stdout + p.stderr };
}
// what the VM was given on stdin, in order (the calls with nothing on stdin left out)
const sshIn = () => fs.readdirSync(FAKE).filter((n) => n.startsWith('ssh-in-')).sort((x, y) => x.slice(7) - y.slice(7)).map((n) => read(f(n))).filter(Boolean);
const workLeft = () => (fs.existsSync(r('run/claude-signin')) ? fs.readdirSync(r('run/claude-signin')) : []);

test('W107 signin: the real sign-in only in the proxy\'s state; the VM gets fakes and the account entry; the proxy stopped first, started after', () => {
  const a = cli(['signin']);
  assert.equal(a.code, 0, a.out);
  assert.match(a.out, /signed in; the real sign-in stays in the box's proxy/);
  const st = JSON.parse(read(r(`${SPD}/state/state.json`)));
  assert.equal(st.real.access, REAL_A);
  assert.equal(st.real.refresh, REAL_R);
  assert.equal(fs.existsSync(r(`${SPLG}/.claude/.credentials.json`)), false, 'the login copy is shredded');
  assert.deepEqual(workLeft(), [], 'the work folder is gone');
  // X2: the pin from the box login: the constant client id (none in the file), its full scopes list (as the kit)
  assert.deepEqual(st.pin, { client_id: CC_CLIENT_ID, scope: 'user:inference org:create_api_key user:profile' });
  assert.ok(pylog().some((l) => l.startsWith('init ') && l.includes(`--client-id ${CC_CLIENT_ID} --scope user:inference org:create_api_key user:profile --fresh`)), pylog().join('\n'));
  // R4, C8: the first sign-in through the proxy: signing out of all devices only as extra advice, unverified
  assert.match(a.out, /the first sign-in through the box's proxy: the VM's own sign-in, if it had one, was ended above; as extra advice .*sign out of all devices at claude\.ai .*BEFORE you open the URL below \(not verified to end Claude Code sign-ins/);
  // R5/X5: the work folder made by root under its own parent, handed over with chown -h; the login on a pty
  assert.ok(log().some((l) => new RegExp(`^chown -h claude-signin:claude-signin ${r('run/claude-signin')}/signin\\.\\w{6}$`).test(l)), log().join('\n'));
  assert.ok(log().includes('runuser --pty'));
  const [creds, account] = sshIn();
  assert.ok(!creds.includes(REAL_A) && !creds.includes(REAL_R), 'no real value reached the VM');
  assert.equal(JSON.parse(creds).claudeAiOauth.accessToken, st.cur.access);
  assert.deepEqual(JSON.parse(account), { emailAddress: 'someone@example.org', organizationUuid: 'o-1' }, 'only oauthAccount');
  const L = log();
  const at = (re) => L.findIndex((l) => re.test(l));
  const put = /' put \/home\/claude claude$/;
  assert.ok(at(/^systemctl stop claude-signin-proxy\.service$/) >= 0 && at(/^systemctl stop/) < at(put), L.join('\n'));
  assert.ok(at(/' acct \/home\/claude claude$/) > at(put) && at(/^systemctl start claude-signin-proxy\.service$/) > at(/' acct \/home\/claude claude$/), L.join('\n'));
  // adversarial re-check 1: signin never stops the VM's sessions (a routine signin keeps Remote Control up)
  assert.ok(!L.some((l) => /^ssh .*systemctl (stop|disable)/.test(l)), L.join('\n'));
  // R4: the VM's own Claude signs out before it gets the fakes
  assert.ok(at(/^ssh sudo -u claude -H .* claude auth logout$/) >= 0 && at(/claude auth logout/) < at(put), L.join('\n'));
  // S2: the VM's own file is read first (none here: nothing revoked); C2: the box's Claude Code updated before the login
  assert.ok(at(/' read \/home\/claude claude$/) >= 0 && at(/' read \/home\/claude claude$/) < at(/^systemctl stop/), L.join('\n'));
  assert.ok(at(/^claude update$/) >= 0 && at(/^claude update$/) < at(/^runuser --pty$/), L.join('\n'));
  assert.ok(!pylog().some((l) => l.startsWith('revoke')), pylog().join('\n'));
  // A131 review: root reads, writes and removes the VM's sign-in file (the guard's admin_cred); never sudo -u claude
  // (the helper's code spans lines in the log: its first line holds the sudo form, its last the op)
  const heads = L.filter((l) => /import json, os, pwd, stat, sys$/.test(l));
  assert.equal(heads.length, 3, L.join('\n'));
  for (const h of heads) assert.match(h, /^ssh sudo \/bin\/sh -c '"\$@"; s=\$\?; sleep 1; exit \$s' _ \/usr\/bin\/python3 -I -c 'import json, os, pwd, stat, sys$/);
  assert.ok(!L.some((l) => /sudo -u claude.*(credentials|claude\.json)/.test(l)), L.join('\n'));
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
  assert.ok(log().some((l) => /' rm \/home\/claude claude$/.test(l)), log().join('\n'));
  assert.ok(!log().some((l) => /^systemctl start/.test(l)));
});

// G52 hole 9 fix C1: signin closes the VM's direct web way (the stamp, then the host wall loaded) only when the box's
// record of the last guest setup names this proxy; signout removes the stamp and loads the wall again. The real
// claude-vm-wall.sh runs on a fake nft (the table as a file) and a conntrack that finds nothing to end.
test('C1 signin writes the web stamp and reloads the wall only after a guest setup with this proxy; signout removes it and reloads', () => {
  exe(join(BIN, 'nft'), `echo "nft $*" >>"$FAKE/log"; t="$FAKE/nft-table"
case "$*" in
  "-f -") cat >"$t" ;;
  "list table inet claude_vm_wall") [ -f "$t" ] ;;
  "-j list set inet claude_vm_wall allow4" | "-j list set inet claude_vm_wall ntp4") exit 1 ;;
  "list chain inet claude_vm_wall "*) [ -f "$t" ] && grep -q "chain $5 {" "$t" ;;
  *) [ -f "$t" ] && cat "$t" ;;
esac`);
  exe(join(BIN, 'conntrack'), 'echo "conntrack $*" >>"$FAKE/log"; echo "conntrack v1.4.8 (conntrack-tools): 0 flow entries have been deleted." >&2; exit 1');
  const STAMP = r('var/lib/selfhost-box/claude-vm-web-closed'), GP = r('var/lib/selfhost-box/claude-vm-guest-proxy');
  const web = () => /@allow4 tcp dport \{ 80, 443 \} accept/.test(read(f('nft-table')));
  // no guest setup with the proxy yet: signed in, the web way stays open, the wall untouched
  let a = cli(['signin']);
  assert.equal(a.code, 0, a.out);
  assert.match(a.out, /the VM's direct web way stays open until sudo claude-vm-install has run its setup with the proxy/);
  assert.equal(fs.existsSync(STAMP), false);
  assert.ok(!log().some((l) => l === 'nft -f -'), log().join('\n'));
  // a record naming another port: the same
  w(GP, '192.168.123.1:3130\n');
  a = cli(['signin']);
  assert.equal(a.code, 0, a.out);
  assert.equal(fs.existsSync(STAMP), false);
  // the record names this proxy: the stamp, then the wall loaded without the web line, the VM's direct flows ended
  w(GP, '192.168.123.1:3129\n');
  a = cli(['signin']);
  assert.equal(a.code, 0, a.out);
  assert.match(a.out, /claude-vm: the VM's direct web way is closed: the proxy is its only way out/);
  assert.equal(fs.existsSync(STAMP), true);
  const L = log();
  assert.ok(L.indexOf('nft -f -') > L.indexOf('systemctl start claude-signin-proxy.service'), 'the wall after the proxy runs');
  assert.equal(web(), false, 'loaded without the direct web line');
  assert.match(read(f('nft-table')), /meta skuid "claude-signin" ct state new ip daddr @private4 reject with icmpx admin-prohibited/, 'the proxy user\'s output chain');
  assert.ok(L.includes('conntrack -D -s 192.168.123.10 -p tcp --dport 443'), L.join('\n'));
  // signout: the stamp goes and the wall loads with the web line again
  const n = log().filter((l) => l === 'nft -f -').length;
  const o = cli(['signout']);
  assert.equal(o.code, 0, o.out);
  assert.equal(fs.existsSync(STAMP), false);
  assert.equal(log().filter((l) => l === 'nft -f -').length, n + 1);
  assert.equal(web(), true, 'the direct web line back');
  // a wall that does not load after signin: said plainly, exit 1, the stamp removed (fix 2 R8: no stamp the
  // loaded wall does not match, so the message holds and the next load keeps the web way open)
  w(GP, '192.168.123.1:3129\n');
  exe(join(BIN, 'nft'), 'echo "nft $*" >>"$FAKE/log"; exit 1');
  a = cli(['signin']);
  assert.equal(a.code, 1, a.out);
  assert.match(a.out, /signed in, but the host wall did not load \(above\): the VM's direct web way stays open; run sudo claude-vm-install/);
  assert.equal(fs.existsSync(STAMP), false, 'R8: the stamp removed');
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
  // the VM's own command runs here, with the fake tar
  exe(join(BIN, 'ssh'), `c="\${@: -1}"; echo "ssh $c" >>"$FAKE/log"; [ ! -f "$FAKE/ssh-fail" ] || exit 255
case "$c" in *"tar -C /"*) eval "\${c#sudo }" ;; esac`);
  w(join(vmfs, 'home/claude/.claude/projects/x.jsonl'), '{"msg": "hello"}\n');
  w(join(vmfs, 'home/claude/.claude/.credentials.json'), sshIn()[0]);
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

// W107 review fixes (R3, R4, R5/X5, R7, X2, X6) below; proxy.py's revoke is the stub above.
const UNFINISHED = () => r('var/lib/selfhost-box/claude-vm-signin-unfinished');
const STARTED = /the sign-in proxy was started again/, NOTHELD = /the VM does not hold the new sign-in: run sudo claude-vm signin again/;
const loginOld = () => { const a = cli(['signin']); assert.equal(a.code, 0, a.out); fs.rmSync(f('pylog')); fs.rmSync(f('log')); };
const again = () => creds({ claudeAiOauth: { accessToken: REAL_A2, refreshToken: REAL_R2, expiresAt: 1766000000000, scopes: ['user:inference'], clientId: 'abcdef12-0000' } });

test('W107 X2: a login with no scopes list, an empty one or a malformed one is refused: shredded, no state, nothing in the VM', () => {
  for (const sc of [undefined, [], 'user:inference', ['bad scope']]) {
    creds({ claudeAiOauth: { accessToken: REAL_A, refreshToken: REAL_R, expiresAt: 1765000000000, ...(sc === undefined ? {} : { scopes: sc }) } });
    const a = cli(['signin']);
    assert.equal(a.code, 1, a.out);
    assert.match(a.out, /the new sign-in cannot be pinned/);
    assert.equal(fs.existsSync(r(`${SPLG}/.claude/.credentials.json`)), false, 'shredded');
    assert.equal(fs.existsSync(r(`${SPD}/state/state.json`)), false);
    assert.deepEqual(sshIn(), []);
    assert.ok(!pylog().some((l) => l.startsWith('init')));
    assert.ok(!log().some((l) => /^systemctl start/.test(l)));
    assert.deepEqual(workLeft(), []);
  }
});

test('W107 R3: a sign-in again logs in first, then revokes the OLD grant from the saved copy; the old values are spent; a failed revoke is an ALARM line, a dead grant is said plainly', () => {
  loginOld();
  again();
  let a = cli(['signin']);
  assert.equal(a.code, 0, a.out);
  const P = pylog();
  const init = P.findIndex((l) => l.startsWith('init ')), rev = P.findIndex((l) => l.startsWith('revoke '));
  assert.ok(init >= 0 && rev > init, P.join('\n'));
  assert.ok(P[init].includes('--client-id abcdef12-0000 --scope user:inference --fresh'), 'X2: the client id from the login file');
  assert.match(P[rev], new RegExp(`^revoke --state-dir ${r('run/claude-signin')}/signin\\.\\w{6}/old$`));
  assert.equal(P[rev + 1], `revoke-held ${REAL_A}`, 'the old grant, never the new one');
  const st = JSON.parse(read(r(`${SPD}/state/state.json`)));
  assert.equal(st.real.access, REAL_A2);
  assert.ok(st.spent.includes(REAL_A) && st.spent.includes(REAL_R), 'init --fresh: the old values spent');
  assert.match(a.out, /the old sign-in is ended upstream/);
  assert.doesNotMatch(a.out, /first sign-in through the box's proxy/);
  assert.deepEqual(workLeft(), [], 'the saved copy is gone with the work folder');
  // a failed revoke: an ALARM line, the new sign-in stands, the proxy runs
  w(f('revoke-out'), 'revoke login: upstream 503, kept'); w(f('revoke-code'), '1');
  a = cli(['signin']);
  assert.equal(a.code, 0, a.out);
  assert.match(a.out, /^claude-vm: ALARM: the old sign-in was not ended upstream/m);
  assert.ok(log().some((l) => /^systemctl start claude-signin-proxy/.test(l)));
  // a grant Anthropic already ended (400 invalid_grant)
  w(f('revoke-out'), 'revoke login: upstream 400 invalid_grant, kept');
  a = cli(['signin']);
  assert.equal(a.code, 0, a.out);
  assert.match(a.out, /the old sign-in had already ended upstream/);
  assert.doesNotMatch(a.out, /ALARM/);
  // C4: any other 400 (no code, another code) is an ALARM, never "already ended"
  for (const out of ['revoke login: upstream 400, kept', 'revoke login: upstream 400 invalid_client, kept', 'revoke login: upstream 401 invalid_grant, kept']) {
    w(f('revoke-out'), out);
    a = cli(['signin']);
    assert.equal(a.code, 0, a.out);
    assert.match(a.out, /^claude-vm: ALARM: the old sign-in was not ended upstream/m, out);
    assert.doesNotMatch(a.out, /already ended/);
  }
  // C1: a state that held no grant (exit 0, "none held") is never said to be ended upstream
  w(f('revoke-out'), 'revoke login: none held\nrevoke setup-token: none held'); w(f('revoke-code'), '0');
  a = cli(['signin']);
  assert.equal(a.code, 0, a.out);
  assert.match(a.out, /the old state held no sign-in to end/);
  assert.doesNotMatch(a.out, /is ended upstream|ALARM/);
  assert.ok(!pylog().some((l) => l.includes('--force')), 'signin never forces');
});

test('W107 C1: a sign-in again whose init fails puts the saved state back (even one init broke), revokes nothing, leaves no work folder; the next one revokes the old grant', () => {
  loginOld();
  const before = read(r(`${SPD}/state/state.json`)), given = sshIn().length;
  // a login file with no expiry: the real init refuses before any write
  creds({ claudeAiOauth: { accessToken: REAL_A2, refreshToken: REAL_R2, scopes: ['user:inference'] } });
  let a = cli(['signin']);
  assert.equal(a.code, 1, a.out);
  assert.match(a.out, /no expiry field/);
  assert.match(a.out, /proxy\.py init failed; the old sign-in is kept as it was/);
  assert.equal(read(r(`${SPD}/state/state.json`)), before);
  // an init that broke state.json before failing: the saved copy goes back
  again(); w(f('init-clobber'));
  a = cli(['signin']);
  assert.equal(a.code, 1, a.out);
  assert.equal(read(r(`${SPD}/state/state.json`)), before, 'restored from the saved copy');
  assert.ok(!fs.readdirSync(r(`${SPD}/state`)).some((n) => n.endsWith('.restore')));
  assert.ok(!pylog().some((l) => l.startsWith('revoke')), pylog().join('\n'));
  assert.equal(sshIn().length, given, 'nothing more given to the VM');
  // W195 E2: the old state is usable, so the proxy that ran before runs again after each failed init
  assert.equal(log().filter((l) => /^systemctl start/.test(l)).length, 2);
  assert.match(a.out, STARTED);
  assert.equal(fs.existsSync(UNFINISHED()), false, 'a failed init leaves no mark');
  assert.deepEqual(workLeft(), []);
  assert.equal(fs.existsSync(r(`${SPLG}/.claude/.credentials.json`)), false, 'the login copy is shredded');
  fs.rmSync(f('init-clobber'));
  a = cli(['signin']);
  assert.equal(a.code, 0, a.out);
  const P = pylog();
  assert.equal(P[P.findIndex((l) => l.startsWith('revoke --state-dir')) + 1], `revoke-held ${REAL_A}`, 'the old grant is still ended');
  assert.match(a.out, /the old sign-in is ended upstream/);
});

test('W107 C2: a failed claude update for the box\'s sign-in is a warning; the sign-in goes on', () => {
  w(f('update-fail'));
  const a = cli(['signin']);
  assert.equal(a.code, 0, a.out);
  assert.match(a.out, /^claude-vm: warning: claude update for the box's sign-in failed; the installed version signs in$/m);
  assert.match(a.out, /signed in; the real sign-in stays/);
});

const VM_R = 'sk-ant-ort01-' + 'V'.repeat(40);
test('W107 S2: a sign-in the VM holds of its own is ended upstream from the box before anything changes; never printed; refused unless 2xx or invalid_grant', () => {
  w(f('vm-creds'), JSON.stringify({ claudeAiOauth: { accessToken: 'sk-ant-oat01-' + 'W'.repeat(40), refreshToken: VM_R, expiresAt: 1 } }));
  let a = cli(['signin']);
  assert.equal(a.code, 0, a.out);
  let P = pylog();
  const rv = P.findIndex((l) => l.startsWith('revoke '));
  assert.match(P[rv], new RegExp(`^revoke --state-dir ${r('run/claude-signin')}/signin\\.\\w{6}/vm$`));
  assert.equal(P[rv + 1], `revoke-held ${VM_R}`);
  assert.equal(P[rv + 2], `revoke-pin ${CC_CLIENT_ID}`, 'the pinned client id, never one from the VM');
  assert.ok(rv < P.findIndex((l) => l.startsWith('init ')), 'before the login');
  assert.match(a.out, /the VM's own sign-in is ended upstream/);
  assert.ok(!a.out.includes(VM_R) && !read(f('log')).includes(VM_R), 'never printed or logged');
  assert.deepEqual(workLeft(), [], 'the temp state and root\'s copy are gone');
  // the VM now holds the proxy's current fake: nothing to end
  const st = JSON.parse(read(r(`${SPD}/state/state.json`)));
  w(f('vm-creds'), JSON.stringify({ claudeAiOauth: { accessToken: st.cur.access, refreshToken: st.cur.refresh } }));
  fs.rmSync(f('pylog'));
  w(f('revoke-out'), 'revoke login: upstream 200');
  a = cli(['signin']);
  assert.equal(a.code, 0, a.out);
  assert.ok(!pylog().some((l) => l.endsWith('/vm')), pylog().join('\n'));
  // the pin of the state held is the one used; invalid_grant passes
  w(f('vm-creds'), JSON.stringify({ claudeAiOauth: { refreshToken: VM_R } }));
  w(f('vm-revoke-out'), 'revoke login: upstream 400 invalid_grant, kept'); w(f('vm-revoke-code'), '1');
  fs.rmSync(f('pylog'));
  a = cli(['signin']);
  assert.equal(a.code, 0, a.out);
  assert.match(a.out, /the VM's own sign-in had already ended upstream/);
  P = pylog();
  assert.equal(P[P.findIndex((l) => l.endsWith('/vm')) + 2], `revoke-pin ${CC_CLIENT_ID}`);
  // anything else stops the sign-in before the proxy is stopped: state, VM and proxy untouched
  for (const [out, code] of [['revoke login: upstream 503, kept', '1'], ['revoke login: upstream 400, kept', '1'], ['revoke login: upstream 400 invalid_client, kept', '1'], ['revoke login: ConnectionRefusedError, kept', '1']]) {
    w(f('vm-revoke-out'), out); w(f('vm-revoke-code'), code);
    const before = read(r(`${SPD}/state/state.json`));
    fs.rmSync(f('log')); fs.rmSync(f('pylog'));
    a = cli(['signin']);
    assert.equal(a.code, 1, a.out);
    assert.match(a.out, /ALARM: the VM's own sign-in was not ended upstream \(above\); nothing changed, the sign-in stops here/);
    assert.equal(read(r(`${SPD}/state/state.json`)), before);
    assert.ok(!pylog().some((l) => l.startsWith('init')));
    assert.ok(!log().some((l) => /^systemctl|^runuser --pty|_ \/home\/claude\/\.claude\/\.credentials\.json$/.test(l)), log().join('\n'));
    assert.deepEqual(workLeft(), []);
  }
  // a file that is not JSON or has no refresh token: nothing to end; one over 64 KiB stops
  for (const t of ['not json', '{"claudeAiOauth": {"accessToken": "x"}}', '[]']) {
    w(f('vm-creds'), t); fs.rmSync(f('pylog'));
    a = cli(['signin']);
    assert.equal(a.code, 0, a.out);
    assert.ok(!pylog().some((l) => l.endsWith('/vm')));
  }
  w(f('vm-creds'), 'x'.repeat(70000));
  a = cli(['signin']);
  assert.equal(a.code, 1, a.out);
  assert.match(a.out, /the VM's sign-in file is over 64 KiB; nothing changed/);
  assert.deepEqual(workLeft(), []);
});

test('W107 R3: a sign-in again whose login fails keeps the old grant: no revoke, state untouched, the proxy that ran before started again (W195 E2)', () => {
  loginOld();
  const before = read(r(`${SPD}/state/state.json`));
  w(f('login-fail'));
  const a = cli(['signin']);
  assert.equal(a.code, 1, a.out);
  assert.ok(!pylog().some((l) => l.startsWith('revoke')), pylog().join('\n'));
  assert.equal(read(r(`${SPD}/state/state.json`)), before);
  assert.deepEqual(workLeft(), []);
  const L = log();
  assert.ok(L.lastIndexOf('systemctl start claude-signin-proxy.service') > L.indexOf('systemctl stop claude-signin-proxy.service'), L.join('\n'));
  assert.match(a.out, STARTED);
  assert.doesNotMatch(a.out, NOTHELD);
  assert.equal(fs.existsSync(UNFINISHED()), false);
});

// W195 E2: as an ssh that drops: the command's own process group gets HUP and nobody reads its output any more
async function dropped(when) {
  const p = spawn('bash', [join(VM, 'claude-vm.sh'), 'signin'], { detached: true, stdio: ['ignore', 'pipe', 'pipe'],
    env: { PATH: `${BIN}:/usr/bin:/bin`, BOX_ROOT: ROOT, FAKE, LANG: 'C.UTF-8', TERM: 'dumb', TMPDIR: T } });
  const done = new Promise((res) => p.on('exit', res));
  p.stdout.resume(); p.stderr.resume();
  if (when) {
    for (let i = 0; i < 400 && !fs.existsSync(when); i++) await new Promise((res) => setTimeout(res, 50));
    assert.ok(fs.existsSync(when), 'the login waits');
    p.stdout.destroy(); p.stderr.destroy();
    process.kill(-p.pid, 'SIGHUP');
  }
  await done;
}
const running = () => !fs.existsSync(f('stopped'));

test('W195 E2: an ssh that drops during the login starts the proxy again and leaves no work folder and no mark', async () => {
  loginOld();
  w(f('login-wait'));
  await dropped(f('login-waits'));
  assert.ok(log().includes('systemctl stop claude-signin-proxy.service'));
  assert.ok(running(), log().join('\n'));
  assert.deepEqual(workLeft(), []);
  assert.equal(fs.existsSync(UNFINISHED()), false);
});

test('W195 E2: an ssh that drops just after init saved the new state leaves the mark', async () => {
  loginOld();
  again();
  w(f('init-hup'));
  await dropped();
  assert.equal(JSON.parse(read(r(`${SPD}/state/state.json`))).real.access, REAL_A2, 'the new state is in');
  assert.ok(fs.existsSync(UNFINISHED()));
  assert.ok(running(), log().join('\n'));
});

test('W195 E2: a VM that does not take the fakes after a good init: the proxy runs again, the mark stays and each run says so until one ends well', () => {
  loginOld();
  again();
  w(f('ssh-fail'));
  let a = cli(['signin']);
  assert.equal(a.code, 1, a.out);
  assert.match(a.out, /the VM did not take the fake sign-in/);
  assert.match(a.out, STARTED);
  assert.match(a.out, NOTHELD);
  assert.ok(running() && fs.existsSync(UNFINISHED()));
  w(f('login-fail'));    // a next run that ends before its init: still not in the VM
  a = cli(['signin']);
  assert.equal(a.code, 1, a.out);
  assert.match(a.out, NOTHELD);
  assert.ok(fs.existsSync(UNFINISHED()));
  fs.rmSync(f('login-fail')); w(f('init-clobber'));    // a failed init after an unfinished sign-in keeps its mark
  a = cli(['signin']);
  assert.equal(a.code, 1, a.out);
  assert.ok(fs.existsSync(UNFINISHED()));
  for (const n of ['init-clobber', 'ssh-fail']) fs.rmSync(f(n));
  a = cli(['signin']);
  assert.equal(a.code, 0, a.out);
  assert.doesNotMatch(a.out, NOTHELD);
  assert.doesNotMatch(a.out, STARTED);
  assert.equal(fs.existsSync(UNFINISHED()), false);
});

test('W195 E2: "started again" only when the proxy runs; one that was stopped before stays stopped; a last start that does not hold keeps the mark', () => {
  loginOld();
  w(f('login-fail')); w(f('start-dead'));
  let a = cli(['signin']);
  assert.equal(a.code, 1, a.out);
  assert.doesNotMatch(a.out, STARTED);
  assert.match(a.out, /the sign-in proxy does not run: sudo claude-vm signin/);
  fs.rmSync(f('start-dead')); fs.rmSync(f('log'));    // still stopped from the run above
  a = cli(['signin']);
  assert.equal(a.code, 1, a.out);
  assert.ok(!log().some((l) => /^systemctl start/.test(l)), log().join('\n'));
  fs.rmSync(f('login-fail')); w(f('start-dead'));
  a = cli(['signin']);
  assert.equal(a.code, 1, a.out);
  assert.match(a.out, /claude-signin-proxy\.service does not run/);
  assert.ok(fs.existsSync(UNFINISHED()));
});

test('W107 R3: signout on a dead grant (upstream 400 invalid_grant) calls revoke --force once; a failed force or another failure stops with the proxy down', () => {
  loginOld();
  w(f('revoke-out'), 'revoke login: upstream 400 invalid_grant, kept'); w(f('revoke-code'), '1');
  w(f('force-code'), '1');
  let a = cli(['signout']);
  assert.equal(a.code, 1, a.out);
  assert.deepEqual(pylog().filter((l) => l.startsWith('revoke ')).map((l) => l.includes('--force')), [false, true], 'force once, never a loop');
  assert.ok(fs.existsSync(r(`${SPD}/state/state.json`)), 'kept');
  assert.ok(!log().some((l) => /^systemctl start|credentials\.json/.test(l)));
  fs.rmSync(f('pylog'));
  // C4: a 500, a 400 with no code or another code: an ALARM, the state kept, never forced
  for (const out of ['revoke login: upstream 500, kept', 'revoke login: upstream 400, kept', 'revoke login: upstream 400 invalid_client, kept']) {
    w(f('revoke-out'), out);
    a = cli(['signout']);
    assert.equal(a.code, 1, a.out);
    assert.match(a.out, /ALARM: the sign-in was not ended upstream \(above\): its state is kept and the proxy stays stopped/);
    assert.ok(!pylog().some((l) => l.includes('--force')), 'only invalid_grant forces');
    assert.ok(fs.existsSync(r(`${SPD}/state/state.json`)), 'kept');
    fs.rmSync(f('pylog'));
  }
  w(f('revoke-out'), 'revoke login: upstream 400 invalid_grant, kept'); w(f('force-code'), '0');
  a = cli(['signout']);
  assert.equal(a.code, 0, a.out);
  assert.match(a.out, /had already ended: it is marked spent/);
  assert.equal(fs.existsSync(r(`${SPD}/state/state.json`)), false);
  assert.ok(log().some((l) => /' rm \/home\/claude claude$/.test(l)));
});

test('W107 R4: with SIGNIN_PROXY switched off, signout as root still ends the sign-in the box holds, then signs the VM out on its own; with none held it is the plain logout', () => {
  loginOld();
  const c = r('etc/selfhost-box/claude-vm.conf');
  w(c, read(c).replace(/^SIGNIN_PROXY=on$/m, 'SIGNIN_PROXY=off'));
  let a = cli(['signout']);
  assert.equal(a.code, 0, a.out);
  assert.ok(pylog().some((l) => l.startsWith('revoke --state-dir')), pylog().join('\n'));
  assert.equal(fs.existsSync(r(`${SPD}/state/state.json`)), false);
  assert.ok(log().some((l) => /^ssh sudo -u claude -H .* claude auth logout$/.test(l)), log().join('\n'));
  fs.rmSync(f('pylog')); fs.rmSync(f('log'));
  a = cli(['signout']);
  assert.ok(!fs.existsSync(f('pylog')), 'no proxy call with none held');
  assert.ok(log().some((l) => /claude auth logout$/.test(l)), log().join('\n'));
});

test('W107 R5/X5: a link or a folder not claude-signin\'s is refused before anything; the login runs under setsid without --pty; a leftover login copy is removed first', () => {
  const alt = join(T, 'elsewhere');
  fs.mkdirSync(alt);
  fs.renameSync(r(SPLG), join(T, 'login-saved'));
  fs.symlinkSync(alt, r(SPLG));
  let a = cli(['signin']);
  assert.equal(a.code, 1, a.out);
  assert.match(a.out, /claude-signin-login is missing, a link or not claude-signin's/);
  assert.ok(!log().some((l) => /^ssh|^systemctl/.test(l)), log().join('\n'));
  fs.rmSync(r(SPLG)); fs.renameSync(join(T, 'login-saved'), r(SPLG));
  exe(join(BIN, 'id'), 'case "$*" in -un) echo root ;; "-u claude-signin") echo 4242 ;; *) echo 0 ;; esac');
  a = cli(['signin']);
  assert.equal(a.code, 1, a.out);
  assert.match(a.out, /is missing, a link or not claude-signin's/);
  exe(join(BIN, 'id'), `case "$*" in -un) echo root ;; "-u claude-signin") echo ${UID} ;; *) echo 0 ;; esac`);
  fs.mkdirSync(r('run'), { recursive: true });
  fs.symlinkSync(alt, r('run/claude-signin'));
  a = cli(['signin']);
  assert.equal(a.code, 1, a.out);
  assert.match(a.out, /run\/claude-signin is a link/);
  fs.rmSync(r('run/claude-signin'));
  w(f('no-pty'));
  w(r(`${SPLG}/.claude/.credentials.json`), '{"left": "by a cut run"}', 0o600);
  fs.rmSync(f('log'));
  a = cli(['signin']);
  assert.equal(a.code, 0, a.out);
  assert.ok(log().includes('setsid -w') && !log().includes('runuser --pty'), log().join('\n'));
  assert.equal(JSON.parse(read(r(`${SPD}/state/state.json`))).real.access, REAL_A, 'this run\'s login, not the leftover');
});

test('W107 R7, X6: the VM\'s tar: exit 1 (a file changed) passes, a full stream then exit 2 fails; only Claude Code\'s own folder is skipped for sk-ant- texts; the VM\'s stderr is shown short and made safe', () => {
  assert.equal(cli(['signin']).code, 0);
  const vmfs = join(T, 'vmfs');
  exe(join(BIN, 'ssh'), `c="\${@: -1}"; echo "ssh $c" >>"$FAKE/log"; printf 'tar: noise \\033[2J here\\n' >&2
case "$c" in *"tar -C /"*) eval "\${c#sudo }" ;; esac`);
  w(join(vmfs, 'home/claude/.claude/projects/x.jsonl'), '{"msg": "hello"}\n');
  w(f('tar-exit'), '1');
  let a = cli(['leak-scan']);
  assert.equal(a.code, 0, a.out);
  assert.match(a.out, /^scan: OK files=1 /m);
  assert.match(a.out, /^the VM's side said \(first 5 lines\):\ntar: noise \?\[2J here$/m);
  assert.ok(!a.out.includes('\x1b'));
  assert.ok(log().some((l) => l.includes('--warning=no-file-changed')));
  w(f('tar-exit'), '2');
  a = cli(['leak-scan']);
  assert.equal(a.code, 1, a.out);
  assert.match(a.out, /tar stream did not finish/);
  w(f('tar-exit'), '0');
  w(join(vmfs, 'home/claude/.local/share/claudeX/f'), `sk-ant-api03-${'E'.repeat(40)}`);
  a = cli(['leak-scan']);
  assert.equal(a.code, 1, a.out);
  assert.match(a.out, /^HIT tar:\.\/home\/claude\/\.local\/share\/claudeX\/f unknown-sk-ant/m);
  assert.ok(pylog().some((l) => l.includes('--sk-ant-skip home/claude/.local/share/claude/')));
});

// A131 review: the root helper for the VM's sign-in file (CREDPY), run here as the user it names: it never goes
// through a link (the file, its .new name or the .claude folder), reads only a plain file, and puts a 0600 file
test('A131 credfile helper: read, put and rm of the VM\'s sign-in file never follow a link', () => {
  const src = fs.readFileSync(join(VM, 'claude-vm.sh'), 'utf8');
  const py = src.match(/^CREDPY='([^']*)'$/m)[1];
  // it rides inside '...' in the VM's shell and "..." on the box: no quote, $ or backquote may enter it
  assert.doesNotMatch(py, /['$`\\]/);
  const me = spawnSync('id', ['-un'], { encoding: 'utf8' }).stdout.trim();
  const home = join(T, 'home'), cd = join(home, '.claude'), cf = join(cd, '.credentials.json'), out = join(T, 'outside');
  fs.mkdirSync(home);
  const run = (op, input = '') => spawnSync('/usr/bin/python3', ['-I', '-c', py, op, home, me], { input, encoding: 'utf8' });
  let p = run('read');
  assert.equal(p.status, 0, p.stderr); assert.equal(p.stdout, '', 'no folder: nothing, no failure');
  // no folder: put refuses and makes none (a watched folder: the guard would trip on it)
  p = run('put', '{"fake": 1}');
  assert.notEqual(p.status, 0); assert.match(p.stderr, /no \.claude folder/); assert.equal(fs.existsSync(cd), false);
  fs.mkdirSync(cd);
  p = run('put', '{"fake": 1}');
  assert.equal(p.status, 0, p.stderr);
  assert.equal(read(cf), '{"fake": 1}');
  assert.equal(fs.statSync(cf).mode & 0o777, 0o600);
  assert.equal(run('read').stdout, '{"fake": 1}');
  w(out, 'secret');
  // a planted link at the file: read refuses, put replaces the link itself, the target untouched
  fs.rmSync(cf); fs.symlinkSync(out, cf);
  assert.notEqual(run('read').status, 0);
  assert.equal(run('put', 'new').status, 0);
  assert.equal(fs.lstatSync(cf).isSymbolicLink(), false); assert.equal(read(out), 'secret');
  // a planted link at the old .new name: never used
  fs.symlinkSync(out, cf + '.new');
  assert.equal(run('put', 'again').status, 0);
  assert.equal(read(out), 'secret'); assert.equal(read(cf), 'again');
  // a folder or a fifo at the name: not read, and a fifo never blocks the read (O_NONBLOCK)
  fs.rmSync(cf); fs.mkdirSync(cf);
  assert.notEqual(run('read').status, 0);
  fs.rmSync(cf, { recursive: true });
  assert.equal(spawnSync('mkfifo', [cf]).status, 0);
  p = spawnSync('/usr/bin/python3', ['-I', '-c', py, 'read', home, me], { encoding: 'utf8', timeout: 5000 });
  assert.equal(p.signal, null, 'not blocked'); assert.notEqual(p.status, 0);
  fs.rmSync(cf);
  // a hard link to another file of the user's (or any other one): not read
  w(join(T, 'h1'), 'other'); fs.linkSync(join(T, 'h1'), cf);
  assert.notEqual(run('read').status, 0);
  fs.rmSync(cf);
  // folders of another user than the one named: every op refuses, the file untouched
  w(cf, 'mine');
  for (const op of ['read', 'put', 'rm', 'acct']) {
    p = spawnSync('/usr/bin/python3', ['-I', '-c', py, op, home, 'nobody'], { input: '{}', encoding: 'utf8' });
    assert.notEqual(p.status, 0, op); assert.match(p.stderr, /a folder not owned by the user/);
  }
  assert.equal(read(cf), 'mine');
  // nothing to put: refused, the old file kept
  assert.notEqual(run('put', '').status, 0); assert.equal(read(cf), 'mine');
  fs.rmSync(cf);
  // the .claude folder a link: every op refuses
  fs.rmSync(cd, { recursive: true }); fs.mkdirSync(join(T, 'elsewhere')); w(join(T, 'elsewhere/.credentials.json'), 'x');
  fs.symlinkSync(join(T, 'elsewhere'), cd);
  for (const op of ['read', 'put', 'rm']) assert.notEqual(run(op, 'y').status, 0, op);
  assert.equal(read(join(T, 'elsewhere/.credentials.json')), 'x');
  // rm: the file gone, a missing one fine
  fs.rmSync(cd); fs.mkdirSync(cd); w(cf, 'z');
  assert.equal(run('rm').status, 0); assert.equal(fs.existsSync(cf), false);
  assert.equal(run('rm').status, 0);
  // more than 64 KiB: at most 64 KiB + 1 read (the box refuses it)
  w(cf, 'a'.repeat(70000));
  assert.equal(run('read').stdout.length, 65537);
  assert.notEqual(run('frob').status, 0);
  // adversarial review 1: the new file never has a name the VM's claude could open before it is in place, and a
  // file planted at the name during the put is never taken for the fake
  const wrap = (patch, op, input) => spawnSync('/usr/bin/python3', ['-I', '-c',
    `import os, sys\npy = sys.argv.pop(1)\nD = sys.argv.pop(1)\n${patch}\nexec(compile(py, "credpy", "exec"), {"__name__": "__main__"})`,
    py, cd, op, home, me], { input, encoding: 'utf8' });
  fs.rmSync(cf);
  p = wrap(`def hook(n):
    r = getattr(os, n)
    def f(*a, **k):
        x = [e for e in os.listdir(D) if e != ".credentials.json"]
        if x: sys.exit("visible: " + ",".join(x))
        return r(*a, **k)
    setattr(os, n, f)
for n in ("fsync", "fchown", "link", "replace"): hook(n)`, 'put', 'tmp');
  assert.equal(p.status, 0, p.stderr); assert.equal(read(cf), 'tmp');
  p = wrap(`for n in ("link", "replace"):
    def f(*a, _r=getattr(os, n), **k):
        q = os.path.join(D, ".credentials.json")
        if os.path.lexists(q): os.unlink(q)
        open(q, "w").write("planted"); return _r(*a, **k)
    setattr(os, n, f)`, 'put', 'fake');
  assert.notEqual(p.status, 0); assert.equal(read(cf), 'planted');
  // acct (the account entry in ~/.claude.json): kept keys, the user's 0600 file; a link or fifo there refused
  const cj = join(home, '.claude.json');
  assert.equal(run('acct', '{"emailAddress": "e"}').status, 0);
  assert.deepEqual(JSON.parse(read(cj)), { oauthAccount: { emailAddress: 'e' } });
  assert.equal(fs.statSync(cj).mode & 0o777, 0o600);
  w(cj, '{"other": 1, "oauthAccount": {"old": 1}}');
  assert.equal(run('acct', '{"emailAddress": "f"}').status, 0);
  assert.deepEqual(JSON.parse(read(cj)), { other: 1, oauthAccount: { emailAddress: 'f' } });
  assert.notEqual(run('acct', '[1]').status, 0);
  fs.rmSync(cj); fs.symlinkSync('.claude/.credentials.json', cj);
  assert.notEqual(run('acct', '{"emailAddress": "g"}').status, 0);
  assert.equal(fs.lstatSync(cj).isSymbolicLink(), true); assert.equal(read(cf), 'planted');
  fs.rmSync(cj); assert.equal(spawnSync('mkfifo', [cj]).status, 0);
  p = spawnSync('/usr/bin/python3', ['-I', '-c', py, 'acct', home, me], { input: '{}', encoding: 'utf8', timeout: 5000 });
  assert.equal(p.signal, null, 'not blocked'); assert.notEqual(p.status, 0);
});

// A131 review round 2: a read of the VM's file the helper refuses (a link, a fifo, another user's) stops the sign-in
// before anything changes: the VM's own grant is never skipped as none
test('A131 signin: a refused read of the VM\'s sign-in file stops before the proxy or the VM changes', () => {
  w(f('vm-read-fail'));
  const a = cli(['signin']);
  assert.notEqual(a.code, 0, a.out);
  assert.match(a.out, /cannot read the VM's sign-in file; nothing changed/);
  assert.ok(!log().some((l) => /^systemctl stop|' put \/home\/claude claude$/.test(l)), log().join('\n'));
  assert.deepEqual(sshIn(), []);
});
