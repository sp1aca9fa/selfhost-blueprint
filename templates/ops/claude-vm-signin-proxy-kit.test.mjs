// K1-K6 (G52 part 5, plan section 7 A): kit.sh, the owner's box run, with fakes on PATH under BOX_ROOT, unprivileged.
// Fakes: python3 (proxy.py's subcommands; anything else runs the real python3), id, getent, useradd, userdel, runuser,
// nft, curl (serves a fake installer that installs a fake claude), script, shred, pkill, chown, chgrp, journalctl,
// sleep, openssl, find (`-user`/`-uid` of sp-fake's uid 991 matches names spf.*: the test owns every file). The fake
// claude appends what proxy.py would log, records its argv and environment, and plays Remote Control's questions.
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const KIT = join(dirname(fileURLToPath(import.meta.url)), 'claude-vm', 'signin-proxy', 'kit.sh');
const real = (c) => spawnSync('bash', ['-c', `type -P ${c}`], { encoding: 'utf8' }).stdout.trim();
const ALLOWED = 'bash env cat sed cut mkdir rm mv flock readlink dirname grep cp awk ln chmod tail head sort wc tr date timeout touch mkfifo uniq ls'.split(' ');
const SETUP = 'sk-ant-oat01-SETUPTOKENsecret0123456789abcdefXYZ';
const REALS = ['sk-ant-oat01-REALACCESSsecret0123456789abcdef', 'sk-ant-ort01-REALREFRESHsecret0123456789abcdef'];
const MSG = '{"host": "api.anthropic.com", "method": "POST", "path": "/v1/messages?beta=true", "creds": {"authorization": "fake-current"}, "swapped": ["authorization"], "status": 200, "events": []}';
let T, ROOT, F, BIN, ALLOW, K, FH;
const r = (p) => join(ROOT, p);
const w = (p, s, mode = 0o644) => { fs.mkdirSync(dirname(p), { recursive: true }); fs.writeFileSync(p, s, { mode }); };
const sh = (b) => `#!/bin/bash\n${b}\n`;

const fakes = () => ({
  python3: `case "$*" in *proxy.py*) ;; *) exec ${real('python3')} "$@" ;; esac
echo "$3" >>${F}/pypath; shift 3; echo "python3 proxy.py $*" >>${F}/log; sub=$1; shift; A1="$1"
while [ $# -gt 0 ]; do case "$1" in --state-dir) S=$2 ;; --fake-login) FL=$2 ;; --fake-token) FT=$2 ;; --log) L=$2 ;; esac; shift; done
case $sub in
  ca) mkdir -p "$A1"; for f in ca.pem ca.key leaf.key; do echo "-----$f-----" >"$A1/$f"; done ;;
  init) echo '{"seq": 1}' >"$S/state.json"
    printf '{"claudeAiOauth": {"accessToken": "fake-a1", "refreshToken": "fake-r1", "expiresAt": %s}}' "$(( $(date +%s) * 1000 + 120000 ))" >"$FL"
    echo fake-tok-1 >"$FT" ;;
  serve) echo '{"events": ["start"], "mode": "box", "seq": 1}' >>"$L"; echo "listening 127.0.0.1:45678"
    trap 'echo "proxy.py stopped" >>${F}/log; kill $!; exit 0' TERM; ${real('sleep')} 600 & wait ;;
  scan) o="$(cat ${F}/scan-out 2>/dev/null || echo 'scan: OK files=3 bytes=100 procs=1 hits=0')"; echo "$o"; [ "\${o#scan: OK}" != "$o" ] ;;
esac`,
  id: `case "$*" in
  -u) echo "\${FAKE_UID:-0}" ;; "-u owner") echo 1000 ;; "-gn owner") echo owner ;; "-gn sp-fake") echo sp-fake ;;
  "-u sp-fake") grep -qx sp-fake ${F}/users 2>/dev/null && echo 991 ;; *) exit 1 ;; esac`,
  getent: `case "$2" in owner) echo "owner:x:1000:1000::/home/owner:/bin/bash" ;;
  991) if [ -f ${F}/uid-owner ]; then echo "$(cat ${F}/uid-owner):x:991:991::/x:/bin/false"; else grep -qx sp-fake ${F}/users 2>/dev/null && echo "sp-fake:x:991:991::/x:/bin/false"; fi ;;
  *) exit 2 ;; esac`,
  install: `echo "install $*" >>${F}/log; a=(); while [ $# -gt 0 ]; do case "$1" in -o|-g) shift 2 ;; *) a+=("$1"); shift ;; esac; done; exec ${real('install')} "\${a[@]}"`,
  pgrep: `case "$1" in -u) [ ! -f ${F}/no-procs ]; exit ;;
  -f) exec ${real('pgrep')} -f "$2" ;; esac; exit 2`,
  useradd: `echo "useradd $*" >>${F}/log; echo sp-fake >>${F}/users; while [ $# -gt 1 ]; do [ "$1" != --home-dir ] || mkdir -p "$2"; shift; done`,
  userdel: `echo "userdel $*" >>${F}/log; : >${F}/users; rm -rf ${FH}`,
  runuser: `echo "runuser $*" >>${F}/log; while [ "$1" != -- ]; do shift; done; shift; exec "$@"`,
  nft: `echo "nft $*" >>${F}/log
case "$*" in "-f -") cat >${F}/nft-table ;; "list table inet signin_proxy_kit") [ -f ${F}/nft-table ] ;;
  "list chain inet signin_proxy_kit out") [ -f ${F}/nft-table ] && echo "counter packets 2 bytes 120" ;;
  "delete table inet signin_proxy_kit") rm ${F}/nft-table ;; "add rule inet signin_proxy_kit out "*) echo "$*" >>${F}/nft-table ;; *) exit 1 ;; esac`,
  curl: `echo "curl $*" >>${F}/log; while [ $# -gt 1 ]; do [ "$1" != -o ] || cp ${F}/install.sh "$2"; shift; done`,
  script: `echo "script $1" >>${F}/log; bash -c "$2" >"$3" 2>&1`,
  shred: `echo "shred $*" >>${F}/log; for a; do [ "$a" = -u ] || rm -f "$a"; done`,
  pkill: `echo "pkill $*" >>${F}/log; for p in $(cat ${F}/pids 2>/dev/null); do grep -q fake-claude /proc/$p/cmdline 2>/dev/null && kill -9 $p; done; true`,
  chown: `echo "chown $*" >>${F}/log`, chgrp: `echo "chgrp $*" >>${F}/log`, openssl: 'true',
  journalctl: '[ ! -f FF/reject ] || echo "spkit-reject IN= OUT=eth0 SRC=10.0.0.2 DST=203.0.113.9 PROTO=TCP SPT=5 DPT=443"'.replace('FF', F),
  // the kit's wait for an answer greps token-1h.out, which its background claude creates: under load the grep came first
  seq: `[ "$1" != 150 ] || for i in {1..500}; do [ ! -e ${K}/work/token-1h.out ] || break; ${real('sleep')} 0.02; done; exec ${real('seq')} "$@"`,
  sleep: `case "$1" in 600|1800) echo "sleep $1" >>${F}/log ;; esac; d=0.02; [ "$1" != 2 ] || [ -s ${K}/work/token-1h.out ] || d=0.2; exec ${real('sleep')} "$d"`,
  find: `a=(); while [ $# -gt 0 ]; do if [ "$1" = -user ] || [ "$1" = -uid ] && [ "$2" = 991 ]; then a+=(-name 'spf.*'); shift 2; else a+=("$1"); shift; fi; done
case "\${a[*]}" in *-delete*) echo "find \${a[*]}" >>${F}/log ;; esac; exec ${real('find')} "\${a[@]}"`,
});
// The fake Claude Code: logs as proxy.py would for each kind of call; $F/no-log: as if it ignored the proxy.
const claude = () => sh(`F=${F}; LOG=${K}/work/log.jsonl; { printf claude; printf ' %s' "$@"; echo; } >>$F/log
env >"$F/env.$$"
for f in /proc/$$/fd/*; do echo "\${f##*/} \$(readlink $f)"; done >"$F/fds.$$"; echo "args \$*" >>"$F/fds.$$"; [ ! -f $F/fd9 ] || echo WRITTEN >&9 2>/dev/null || true
lg() { [ -f $F/no-log ] || echo "$1" >>$LOG; }
case "$*" in
  --version) echo "9.9.9 (Claude Code)" ;;
  "auth login") mkdir -p ~/.claude; echo '{"oauthAccount": {"emailAddress": "owner@example.com"}}' >~/.claude.json
    printf '{"claudeAiOauth": {"accessToken": "${REALS[0]}", "refreshToken": "${REALS[1]}", "expiresAt": 1, "scopes": ["user:inference", "org:create_api_key", "bad scope"]}}' >~/.claude/.credentials.json ;;
  "auth logout") [ ! -f $F/logout-slow ] || { echo slow >$F/logout-started; ${real('sleep')} 3; }
    [ ! -f $F/logout-fail ] || { echo 'logout: network error'; exit 1; }
    [ ! -f $F/logout-mixed ] || { lg '{"host": "platform.claude.com", "method": "POST", "path": "/v1/oauth/token/revoke", "swapped": ["body"], "status": 400, "events": []}'
      lg '{"host": "platform.claude.com", "method": "POST", "path": "/v1/oauth/token", "swapped": ["body"], "status": 200, "events": ["revoke-or-other /v1/oauth/token 200"]}'
      lg '{"host": "platform.claude.com", "method": "GET", "path": "/x-revoke", "status": 200, "events": []}'; exit 0; }
    lg '{"host": "platform.claude.com", "method": "POST", "path": "/v1/oauth/token/revoke", "creds": "no-auth", "swapped": ["body"], "status": 200, "events": []}' ;;
  "-p --input-format"*) echo $$ >>$F/pids; while IFS= read -r l; do lg '${MSG}'; echo '{"type":"result","result":"pong","session_id":"s1"}'; done ;;
  "-p "*) e="$(grep -o '"expiresAt": [0-9]*' ~/.claude/.credentials.json 2>/dev/null | grep -o '[0-9]*$')"
    [ -z "$e" ] || [ "$e" -gt "$(date +%s%3N)" ] || lg '{"host": "platform.claude.com", "method": "POST", "path": "/v1/oauth/token", "creds": "no-auth", "status": 200, "events": ["refresh rotated seq 2"]}'
    lg '${MSG}'; echo pong ;;
  remote-control*) echo $$ >>$F/pids; printf 'Trust /w? [y/N] '; read -r -d $'\\r' a; printf '\\nEnable Remote Control? (y/n) '; read -r -d $'\\r' b
    [ "$a$b" = yy ] || exit 3; [ -f $F/rc-silent ] || { mkdir -p ~/.claude/projects/w; lg '${MSG}'
    printf '%s\\n' '{"type":"user","message":{"content":"Reply with the single word pong"}}' '{"type":"assistant","message":{"content":[{"text":"pong"}]}}' >~/.claude/projects/w/s.jsonl; }
    exec -a fake-claude ${real('sleep')} 600 ;;
esac`);

beforeEach(() => {
  T = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), 'spkit-test-')));
  [ROOT, F, BIN, ALLOW] = ['root', 'fake', 'bin', 'allow'].map((d) => join(T, d));
  K = r('var/lib/signin-proxy-kit'); FH = r('var/lib/signin-proxy-kit-fake');
  for (const d of [F, BIN, ALLOW, r('home/owner'), r('tmp'), r('var/tmp'), r('dev/shm'), r('run')]) fs.mkdirSync(d, { recursive: true });
  w(r('.box-test-root'), '');
  for (const c of ALLOWED) fs.symlinkSync(real(c), join(ALLOW, c));
  for (const [n, b] of Object.entries(fakes())) w(join(BIN, n), sh(b), 0o755);
  w(join(F, 'claude'), claude(), 0o755);
  w(join(F, 'install.sh'), `[ ! -f ${F}/plant ] || { ln -s ${F}/marker ~/tmp/in.fifo; ln -s ${F}/marker ~/.claude/.credentials.json; }
mkdir -p ~/.local/bin ~/.local/share/claude/versions; cp ${F}/claude ~/.local/share/claude/versions/9.9.9\nln -s ~/.local/share/claude/versions/9.9.9 ~/.local/bin/claude\n`);
});
afterEach(() => { spawnSync('bash', [join(BIN, 'pkill')]); fs.rmSync(T, { recursive: true, force: true }); });

const ENV = (x = {}) => ({ PATH: `${BIN}:${ALLOW}`, BOX_ROOT: ROOT, SUDO_USER: 'owner', LANG: 'C.UTF-8', TMPDIR: T, ...x });
const kit = (args, x, input = `${SETUP}\n`) => spawnSync(join(ALLOW, 'bash'), [KIT, ...args], { encoding: 'utf8', env: ENV(x), input, timeout: 60000 });
const flog = () => (fs.existsSync(join(F, 'log')) ? fs.readFileSync(join(F, 'log'), 'utf8') : '');
const at = (log, re) => log.split('\n').findIndex((l) => re.test(l));
const envs = () => fs.readdirSync(F).filter((n) => n.startsWith('env.')).map((n) => fs.readFileSync(join(F, n), 'utf8'));
const gone = () => !fs.existsSync(K) && !fs.existsSync(FH) && !fs.existsSync(join(F, 'nft-table')) && !fs.readFileSync(join(F, 'users'), 'utf8').trim();

const verdictDir = (log, cases, scan = 'scan: OK files=3 bytes=10 procs=1 hits=0', nft = 'packets 0') => {
  const d = join(T, 'v'); fs.mkdirSync(d, { recursive: true });
  w(join(d, 'log.jsonl'), log.map((l) => JSON.stringify(l)).join('\n') + '\n');
  w(join(d, 'cases.tsv'), cases.map((c) => c.join('\t')).join('\n') + '\n');
  w(join(d, 'scan.txt'), scan); w(join(d, 'nft.txt'), nft); w(join(d, 'meta'), 'version=9.9.9\n');
  return kit(['verdict', d]).stdout;
};
const M = JSON.parse(MSG), ROT = { host: 'platform.claude.com', method: 'POST', path: '/v1/oauth/token', creds: 'no-auth', status: 200, events: ['refresh rotated seq 2'] };
const UP = { host: 'api.anthropic.com', method: 'GET', path: '/v1/sessions/x', creds: { authorization: 'upstream-issued' }, status: 200, events: ['fake-elsewhere api.anthropic.com/v1/messages body'] };
const good = () => [[{ events: ['start'], mode: 'box' }, M, M, M, M, UP, M, ROT, M, ROT, M],
  [['token-p', 1, 2, 'PASS', 'pong'], ['token-1h', 2, 5, 'PASS', 'replies at 0, 30, 60 min, one process'],
    ['login-rc', 5, 7, 'PASS', 'session up, prompt served (pong)'], ['login-p1', 7, 9, 'PASS', 'pong'], ['login-p2', 9, 11, 'PASS', 'pong']]];

test('K1 verdict on fixture logs: PASS lines, upstream-issued passes, fake-elsewhere listed; each FAIL with its reason', () => {
  let out = verdictDir(...good());
  for (const re of [/token\/intercept {2}-p: {2}PASS pong; proxy saw 1; swapped 1/, /1h: {2}PASS replies at 0, 30, 60 min/, /rc: {2}PASS session up.*upstream-issued passed: 1 on api.anthropic.com\/v1\/sessions\/x/,
    /refresh: PASS 2 forwarded.*Remote Control's own: 0/, /leak scan: +PASS scan: OK/, /fake-elsewhere: +api.anthropic.com\/v1\/messages body 1/,
    /^verdict: login mode works through the intercepting proxy$/m, /chunk 2 would build: claude-signin-proxy.service/, /upstream real/]) assert.match(out, re);
  assert.doesNotMatch(out, /FAIL/);
  // F1: a foreign credential fails all, naming the not-scanned replies on its host
  const [l, c] = good(); l.push({ ...M, swapped: [], creds: { authorization: 'foreign' }, status: 403, events: ['foreign authorization'] }, { ...M, not_scanned: 'br' });
  out = verdictDir(l, c);
  assert.match(out, /FAIL: +foreign authorization x1 \(1 replies on api.anthropic.com not scanned\)/); assert.match(out, /^verdict: neither$/m);
  // F7: no refresh in a -p window; F15: the RC case without a swapped /v1/messages; F2: rejects listed
  const [l2, c2] = good(); l2[7] = M; l2[6] = UP;
  out = verdictDir(l2, c2, undefined, 'packets 2\n      2 203.0.113.9:443');
  assert.match(out, /refresh: FAIL run 1: FAIL no refresh rotated in its window/); assert.match(out, /rc: {2}FAIL no swapped 2xx \/v1\/messages/);
  assert.match(out, /nft rejected: +packets 2; 2 203.0.113.9:443/); assert.match(out, /^verdict: token mode only$/m);
  // REAL REFRESH REJECTED fails all; a leak scan FAIL fails all; a REHEARSAL log never reads as a box result
  const [l3, c3] = good(); l3[7] = { ...ROT, events: ['REAL REFRESH REJECTED 400'] }; l3[0].mode = 'REHEARSAL';
  out = verdictDir(l3, c3, 'scan: FAIL hits=1 /tmp/x');
  assert.match(out, /FAIL: +REAL REFRESH REJECTED 400/);
  assert.match(out, /leak scan: +FAIL scan: FAIL hits=1/); assert.match(out, /^verdict: REHEARSAL, not a box result: neither$/m);
  // review fixes 10 and 12: fake-unknown fails all; an empty case window names its events
  const [l4, c4] = good(); l4.push({ host: 'api.anthropic.com', events: ['fake-unknown authorization'] }); c4[0] = ['token-p', l4.length - 1, l4.length + 1, 'PASS', 'pong'];
  l4.push({ host: 'api.anthropic.com', events: ['client-tls SSLError'] });
  out = verdictDir(l4, c4);
  assert.match(out, /FAIL: +fake-unknown authorization x1/); assert.match(out, /-p: {2}FAIL proxy saw no request; events: client-tls 1, fake-unknown 1/);
  assert.doesNotMatch(out, /login mode works/);
});

const fullRun = (x) => kit(['run'], x);
test('K2 run: lock, prechecks, user, installer, CA, nft, hidden token, sign-in, init, shred, cases, scan, verdict, result, cleanup in order', () => {
  const full = fullRun(), out = full.stdout + full.stderr, log = flog();
  assert.match(out, /^verdict: login mode works through the intercepting proxy$/m, out);
  assert.match(out, /cleanup: OK \(revoke via fake-side logout: upstream 200; real files, CA, sp-fake and its files, nft table removed\)/);
  const order = [/^useradd --system/, /^python3 proxy.py ca /, /^curl .*install\.sh/, /^pkill -KILL -U 991/, /^nft -f -/, /^claude auth login/, /^python3 proxy.py init /,
    /^shred -u .*real-home\/\.claude\/\.credentials\.json .*token\.in/, /^python3 proxy.py serve /, /^claude -p Reply/, /^claude -p --input-format/,
    /^sleep 1800/, /^claude remote-control --name sp-kit-test/, /^sleep 600/, /^pkill -STOP -U 991/, /^python3 proxy.py scan .*--uid 991 .*--procs/,
    /^claude auth logout/, /^proxy.py stopped/, /^find .*dev\/shm.*-delete/, /^userdel -r sp-fake/, /^nft delete table/].map((re) => at(log, re));
  assert.ok(order.every((i, k) => i >= 0 && (k === 0 || i > order[k - 1])), `order ${order}\n${log}`);
  const kills = log.split('\n').map((l, i) => (/^pkill -KILL -U 991/.test(l) ? i : -1)).filter((i) => i >= 0);
  assert.ok(kills.length >= 2 && kills.some((i) => i > at(log, /^python3 proxy.py scan /) && i < at(log, /^claude auth logout/)), `kills ${kills}`);
  assert.equal(at(log, /^shred -u .*credentials/), at(log, /^python3 proxy.py init /) + 1, 'shredded right after init');
  // W107 X2/R3: the pin (Claude Code's client id, the granted scopes; a malformed word dropped) and a fresh state
  assert.match(log, /^python3 proxy.py init .* --client-id 9d1c250a-e61b-44d9-88ed-5944d1962f5e --scope user:inference org:create_api_key --fresh$/m);
  const res = fs.readFileSync(r('home/owner/signin-proxy-kit-result.txt'), 'utf8');
  assert.match(res, /^verdict: login mode works/m); assert.match(res, /^cleanup: OK/m); assert.doesNotMatch(res, /--- proxy log ---/);
  assert.ok(gone(), 'kit state left');
  assert.ok(fs.existsSync(join(T, 'root/.box-test-root')));
  // review fixes 6-8: the fake HOME is a scan root; root's own copy of proxy.py; only root and sp-fake reach the port
  assert.match(log, /^python3 proxy.py scan .* --root \S*signin-proxy-kit-fake /m);
  assert.deepEqual([...new Set(fs.readFileSync(join(F, 'pypath'), 'utf8').trim().split('\n'))], [join(K, 'proxy.py')]);
  assert.match(log, /^install -o root -m 700 \S*\/proxy.py \S*signin-proxy-kit\/proxy.py$/m);
  assert.match(log, /^nft add rule inet signin_proxy_kit out meta skuid != \{ 0, 991 \} oifname lo tcp dport 45678 reject$/m);
  assert.match(log, /^runuser -u sp-fake -- bash -c umask 077; rm -f "\$1"; cat >"\$1" _ \S*\.claude\/\.credentials\.json$/m);
  assert.match(log, /^runuser -u sp-fake -- python3 -I -c /m, 'expire runs as sp-fake');
});

test('K3 refusals: earlier state, user, table, managed settings or a held lock: exit 1, the trap never set, nothing removed', async () => {
  const cases = [[() => fs.mkdirSync(K, { recursive: true }), /run `sudo kit.sh cleanup` first/], [() => w(join(F, 'users'), 'sp-fake\n'), /cleanup` first/],
    [() => w(join(F, 'nft-table'), 'x'), /cleanup` first/], [() => w(r('etc/claude-code/managed-settings.json'), '{}'), /managed-settings.json exists/]];
  for (const [set, re] of cases) {
    fs.rmSync(K, { recursive: true, force: true }); fs.rmSync(join(F, 'users'), { force: true }); fs.rmSync(join(F, 'nft-table'), { force: true });
    fs.rmSync(r('etc'), { recursive: true, force: true }); fs.rmSync(join(F, 'log'), { force: true }); set();
    const p = kit(['run']);
    assert.equal(p.status, 1); assert.match(p.stdout, re); assert.doesNotMatch(p.stdout, /cleanup: /);
    assert.doesNotMatch(flog(), /userdel|nft delete|shred|useradd|pkill/);
  }
  assert.ok(fs.existsSync(r('etc/claude-code/managed-settings.json')));
  fs.rmSync(r('etc'), { recursive: true }); fs.mkdirSync(join(K, 'real'), { recursive: true }); w(join(F, 'users'), 'sp-fake\n'); fs.rmSync(join(F, 'log'), { force: true });
  const lock = r('run/signin-proxy-kit.lock');
  const h = spawn(real('flock'), ['-o', lock, '-c', 'echo held; exec sleep 30'], { stdio: ['ignore', 'pipe', 'ignore'], detached: true });
  await new Promise((res) => h.stdout.once('data', res));
  for (const a of [['run'], ['cleanup']]) {
    const p = kit(a);
    assert.equal(p.status, 1); assert.match(p.stdout, /another kit run or cleanup is live; nothing done/);
  }
  const ended = new Promise((res) => h.once('exit', res)); process.kill(-h.pid, 'SIGKILL'); await ended;
  assert.equal(flog(), ''); assert.ok(fs.existsSync(join(K, 'real')));
  assert.equal(kit(['run'], { FAKE_UID: '1000' }).stdout.trim(), 'signin-proxy-kit: FAIL: run as root (sudo)');
});

test('K4 cleanup twice: logout through the proxy, proxy stopped, sp-fake files deleted before userdel, listing check; then a no-op', () => {
  w(join(K, 'real/state.json'), '{"seq": 3}', 0o600); w(join(K, 'fake.uid'), '991\n'); w(join(K, 'ca/ca.key'), 'k');
  w(join(K, 'work/fake-creds.json'), '{"claudeAiOauth": {"accessToken": "fake-a3", "refreshToken": "fake-r3", "expiresAt": 1}}');
  w(join(K, 'work/log.jsonl'), '');
  w(join(F, 'users'), 'sp-fake\n'); w(join(F, 'nft-table'), 'x');
  spawnSync('bash', [join(F, 'install.sh')], { env: { HOME: FH, PATH: `${BIN}:${ALLOW}` } });
  for (const p of ['tmp/spf.a', 'var/tmp/spf.b', 'dev/shm/spf.c', 'run/spf.d', 'home/owner/keep.txt']) w(r(p), 'x');
  let p = kit(['cleanup']);
  const log = flog();
  assert.match(p.stdout, /^cleanup: OK \(revoke via fake-side logout: upstream 200; real files, CA, sp-fake and its files, nft table removed\)$/m, p.stdout + log);
  const i = ['python3 proxy.py serve', 'claude auth logout', 'proxy.py stopped', 'find', 'userdel -r sp-fake', 'nft delete table'].map((s) => at(log, new RegExp(`^${s}`)));
  assert.ok(i.every((x, k) => x >= 0 && (k === 0 || x > i[k - 1])), `${i}\n${log}`);
  assert.match(log, /shred -u .*state\.json/);
  for (const f of ['tmp/spf.a', 'var/tmp/spf.b', 'dev/shm/spf.c', 'run/spf.d']) assert.ok(!fs.existsSync(r(f)), f);
  assert.ok(fs.existsSync(r('home/owner/keep.txt')) && fs.existsSync(r('.box-test-root')) && gone());
  fs.rmSync(join(F, 'log'));
  p = kit(['cleanup']);
  assert.equal(p.status, 0); assert.equal(p.stdout.trim(), 'cleanup: OK (nothing left)'); assert.doesNotMatch(flog(), /claude|userdel|nft delete/);
});

test('K5 no secret value in any argv, environment, kit output or result file; the fake token only in CLAUDE_CODE_OAUTH_TOKEN', () => {
  const full = fullRun();
  const seen = [flog(), ...envs(), full.stdout, full.stderr, fs.readFileSync(r('home/owner/signin-proxy-kit-result.txt'), 'utf8')].join('\n');
  for (const v of [SETUP, ...REALS, SETUP.slice(0, 16), SETUP.slice(-16), REALS[1].slice(-16)]) assert.ok(!seen.includes(v), `found ${v.slice(0, 12)}`);
  const lines = seen.split('\n').filter((l) => l.includes('fake-tok-1'));
  assert.ok(lines.length >= 2 && lines.every((l) => /(^| )CLAUDE_CODE_OAUTH_TOKEN=fake-tok-1( |$)/.test(l) && !l.replace(/CLAUDE_CODE_OAUTH_TOKEN=fake-tok-1/g, '').includes('fake-tok-1')), lines.join('\n'));
});

test('K6 the fake side gets exactly the allowlist, both cases of each proxy variable, no ALL_PROXY; no proxy log: "proxy saw no request"', () => {
  fullRun();
  const allow = 'DISABLE_AUTOUPDATER DISABLE_ERROR_REPORTING DISABLE_TELEMETRY HOME HTTPS_PROXY HTTP_PROXY LANG NODE_EXTRA_CA_CERTS NO_PROXY PATH TERM TMPDIR http_proxy https_proxy no_proxy';
  const side = envs().map((e) => Object.fromEntries(e.split('\n').filter(Boolean).map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)])))
    .filter((e) => e.HOME === FH);
  assert.ok(side.length >= 5, `${side.length} fake-side runs`);
  for (const e of side) {
    for (const k of ['PWD', 'SHLVL', '_', 'OLDPWD']) delete e[k];
    const tok = e.CLAUDE_CODE_OAUTH_TOKEN; delete e.CLAUDE_CODE_OAUTH_TOKEN;
    assert.ok(tok === undefined || tok === 'fake-tok-1');
    assert.equal(Object.keys(e).sort().join(' '), allow);
    for (const k of ['HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'http_proxy']) assert.equal(e[k], 'http://127.0.0.1:45678');
    assert.equal(e.NO_PROXY, '127.0.0.1,localhost'); assert.equal(e.NODE_EXTRA_CA_CERTS, `${FH}/kit-ca.pem`);
  }
  assert.equal(envs().filter((e) => /^CLAUDE_CODE_OAUTH_TOKEN=/m.test(e)).length, 2); // the two token cases only
  for (const f of fs.readdirSync(F).filter((n) => n.startsWith('env.'))) fs.rmSync(join(F, f));
  fs.rmSync(join(F, 'log')); w(join(F, 'no-log'), ''); w(join(F, 'users'), '');
  const out = fullRun().stdout;
  for (const c of ['-p:  FAIL proxy saw no request; events: none', '1h:  FAIL proxy saw no request', 'rc:  FAIL proxy saw no request']) assert.ok(out.includes(c), out);
  assert.match(out, /^verdict: neither$/m); assert.match(out, /cleanup: OK \(revoke via fake-side logout: no revoke request seen;/);
  assert.match(fs.readFileSync(r('home/owner/signin-proxy-kit-result.txt'), 'utf8'), /--- proxy log ---/);
});

test('K7 symlinks sp-fake plants at the FIFO and the credentials file are never followed by root (review fixes 3, 4)', () => {
  w(join(F, 'plant'), ''); w(join(F, 'marker'), 'MARKER\n');
  const out = fullRun().stdout;
  assert.match(out, /^verdict: login mode works/m, out);
  assert.equal(fs.readFileSync(join(F, 'marker'), 'utf8'), 'MARKER\n');
  assert.doesNotMatch(fs.readFileSync(join(F, 'env.' + fs.readdirSync(F).find((n) => n.startsWith('env.')).slice(4)), 'utf8'), /MARKER/);
});

test('K8 uid safety: a uid owning files at useradd is refused, nothing deleted; cleanup leaves a uid now another user\'s', () => {
  w(r('tmp/spf.old'), 'theirs');
  const p = fullRun();
  assert.equal(p.status, 1);
  assert.match(p.stdout, /FAIL: uid 991 of the new user sp-fake already owns files \(\S*spf\.old\)/);
  assert.ok(fs.existsSync(r('tmp/spf.old')), 'never deleted');
  assert.doesNotMatch(flog(), /^find .*-delete/m);
  w(join(K, 'fake.uid'), '991\n'); w(join(F, 'uid-owner'), 'postgres');
  const c = kit(['cleanup']);
  assert.match(c.stdout, /uid 991 now belongs to postgres: not touched/);
  assert.ok(fs.existsSync(r('tmp/spf.old')));
  assert.doesNotMatch(flog().split('\n').slice(-20).join('\n'), /pkill -KILL -U 991|-delete/);
});

test('K9 Ctrl-C during cleanup\'s logout: cleanup still finishes; a second cleanup is not refused', async () => {
  w(join(F, 'logout-slow'), '');
  const p = spawn(join(ALLOW, 'bash'), [KIT, 'run'], { env: ENV(), stdio: ['pipe', 'pipe', 'pipe'] });
  let out = ''; p.stdout.on('data', (d) => { out += d; }); p.stdin.end(`${SETUP}\n`);
  for (let i = 0; i < 600 && !fs.existsSync(join(F, 'logout-started')); i++) await new Promise((res) => setTimeout(res, 50));
  assert.ok(fs.existsSync(join(F, 'logout-started')), out);
  p.kill('SIGINT');
  const code = await new Promise((res) => p.on('exit', res));
  assert.match(out, /cleanup: OK/, out); assert.ok(gone());
  assert.notEqual(code, null);
  const c = kit(['cleanup']);
  assert.equal(c.status, 0, c.stdout); assert.equal(c.stdout.trim(), 'cleanup: OK (nothing left)');
});

test('K10 a failed logout is named and warns the grant is not revoked; no sp-fake process alive: the scan runs without --procs', () => {
  w(join(F, 'logout-fail'), ''); w(join(F, 'no-procs'), '');
  const p = fullRun();
  assert.match(p.stdout, /cleanup: OK \(revoke via fake-side logout: logout exit 1: logout: network error; no revoke request seen; WARN grant not revoked/);
  const res = fs.readFileSync(r('home/owner/signin-proxy-kit-result.txt'), 'utf8');
  assert.match(res, /WARN grant not revoked/); assert.match(res, /procs: none alive/);
  assert.doesNotMatch(flog(), /^python3 proxy.py scan .*--procs/m);
  assert.match(res, /leak scan: +PASS/);
});

test('K11 a stale proxy.pid naming another process is never killed; a cleanup after $K was removed still deletes sp-fake\'s files (r2 fixes 4, 8)', async () => {
  const other = spawn('sleep', ['30']);
  try {
    w(join(K, 'proxy.pid'), `${other.pid}\n`); w(join(K, 'fake.uid'), '991\n');
    kit(['cleanup']);
    assert.equal(other.exitCode, null, 'the unrelated process lives');
    assert.ok(other.kill(0));
  } finally { other.kill(); }
  fs.rmSync(K, { recursive: true, force: true });
  w(join(F, 'users'), 'sp-fake\n'); w(r('tmp/spf.left'), 'x');
  const c = kit(['cleanup']);
  assert.ok(!fs.existsSync(r('tmp/spf.left')), c.stdout + flog());
  assert.match(flog(), /^find .*-delete/m);
});

test('K12 adversarial r2 fixes 1, 2: no sp-fake process holds fds 7-9 or can write the lock; the credentials go in through runuser as sp-fake', () => {
  w(join(F, 'fd9'), '');
  const out = fullRun().stdout;
  assert.match(out, /^verdict: login mode works/m, out);
  const fds = fs.readdirSync(F).filter((n) => n.startsWith('fds.'));
  const fake = fds.filter((n) => !/signin-proxy-kit\/bin\/claude$/m.test(fs.readFileSync(join(F, n), 'utf8')));
  assert.ok(fake.length >= 4, fake.join());
  for (const n of fake) assert.doesNotMatch(fs.readFileSync(join(F, n), 'utf8'), /^[789] /m, n + fs.readFileSync(join(F, n), 'utf8'));
  assert.equal(fs.readFileSync(r('run/signin-proxy-kit.lock'), 'utf8'), '');
  const log = flog();
  assert.match(log, /^runuser -u sp-fake -- bash -c umask 077; rm -f "\$1"; cat >"\$1" _ \S*\/\.claude\/\.credentials\.json$/m);
  assert.doesNotMatch(log, /^install .*\.credentials\.json/m);
});

test('K13 adversarial r2 fixes 3, 4, 5: only the swapped revoke POST counts; the proxy\'s refusals fail the verdict; served() reads regular files only', () => {
  w(join(F, 'logout-mixed'), '');
  const out = fullRun().stdout;
  assert.match(out, /cleanup: .*upstream 400; WARN grant not revoked/, out);
  for (const e of ['fake-in-body /api/x', 'fake-refresh-in-auth', 'bad-request-shape', 'host-mismatch']) {
    const [l, c] = good(); l.push({ host: 'platform.claude.com', local: true, status: 400, events: [e] });
    const v = verdictDir(l, c);
    assert.doesNotMatch(v, /login mode works/, e); assert.match(v, new RegExp(`FAIL: +${e.split(' ')[0]}`), e);
  }
  assert.match(fs.readFileSync(KIT, 'utf8'), /timeout 20 find "\$FH\/\.claude\/projects" -type f -name '\*\.jsonl'/);
});
