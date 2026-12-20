// W99 chunk 6 (plan: .agent-runs/2026-12-14-w99-passkey-push/plan.md, 1.2-1.4, 1.8, 1.9.6, 1.10, 5.3): the box side
// (claude-push-box.sh: install's refusals, install, dry run, a second run, removal; the minute check), the conf and
// its nft rule, enroll's live Serve commands, and `selftest` on a test root. Fakes: tailscale (Serve state as JSON
// under <root>/ts), systemctl, useradd, getent, chown (owners kept aside, shown by a stat wrapper), runuser.
import test, { before, after, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import * as k from './claude-vm-pushgate-kit.mjs';

const VM = join(k.HERE, 'claude-vm');
const HOST = `box.${k.RP}`;
// Tailscale: its state next to it (enroll_serve runs it with an empty environment)
const TS = `#!/usr/bin/env python3
import json, os, sys
D = os.path.join(os.path.dirname(os.path.abspath(__file__)), '../../ts'); a = sys.argv[1:]
os.makedirs(D, exist_ok=True)
open(D + '/log', 'a').write(' '.join(a) + '\\n')
def ld(n, d):
    try: return open(f'{D}/{n}').read()
    except FileNotFoundError: return d
s = json.loads(ld('serve.json', '{}'))
if a == ['serve', 'status', '--json']: print(json.dumps(s))
elif a == ['debug', 'prefs']: print(json.dumps({'OperatorUser': ld('operator', '')}))
elif a == ['status', '--json']: print(json.dumps({'MagicDNSSuffix': '${k.RP}.', 'Self': {'DNSName': '${HOST}.'}}))
elif os.path.exists(D + '/fail'): sys.exit(1)
elif a[:2] == ['serve', '--bg'] and len(a) == 4:
    p = a[2].split('=')[1]; s.setdefault('TCP', {})[p] = {'HTTPS': True}
    s.setdefault('Web', {})[f'${HOST}:{p}'] = {'Handlers': {'/': {'Proxy': a[3]}}}
    open(D + '/serve.json', 'w').write(json.dumps(s))
elif a[0] == 'serve' and a[-1] == 'off' and len(a) == 3:
    p = a[1].split('=')[1]
    for x in ('TCP', 'Web', 'AllowFunnel'):
        s[x] = {kk: v for kk, v in s.get(x, {}).items() if kk != p and not kk.endswith(':' + p)}
    open(D + '/serve.json', 'w').write(json.dumps(s))
else: sys.exit(2)
`;
const FAKES = {
  systemctl: `echo "systemctl $*" >>"$FAKE/log"; u="\${@: -1}"
case "$1" in
  is-enabled) grep -qx "$u" "$FAKE/enabled" 2>/dev/null && echo enabled ;;
  is-active) grep -qx "$u" "$FAKE/active" 2>/dev/null ;;
  enable | restart) [ ! -e "$FAKE/no-$u" ] || { [ "$1" != restart ] || { { grep -vx "$u" "$FAKE/active" || true; } >"$FAKE/active.n"; mv "$FAKE/active.n" "$FAKE/active"; }; exit 1; }; [ "$1" = enable ] || { grep -qx "$u" "$FAKE/active" 2>/dev/null || echo "$u" >>"$FAKE/active"; exit 0; }; echo "$u" >>"$FAKE/enabled"; [ "$2" != --now ] || echo "$u" >>"$FAKE/active" ;;
  disable) for f in enabled active; do { grep -vx "$u" "$FAKE/$f" || true; } >"$FAKE/$f.n" 2>/dev/null; mv "$FAKE/$f.n" "$FAKE/$f"; done ;;
  show) if [ -e "$FAKE/activating" ]; then echo activating; else echo inactive; fi ;;
esac`,
  useradd: 'echo "useradd $*" >>"$FAKE/log"; [ ! -e "$FAKE/no-${@: -1}" ] || exit 1; echo "${@: -1}" >>"$FAKE/users"',
  getent: '[ "$1" = passwd ] && grep -qx "$2" "$FAKE/users" 2>/dev/null && echo "$2:x:990:990::/nonexistent:/usr/sbin/nologin"',
  chown: 'echo "chown $*" >>"$FAKE/log"; mkdir -p "$FAKE/own"; echo "${2/:/ }" >"$FAKE/own/$(printf %s "$3" | sha256sum | cut -c1-16)"',
  stat: `if [ "$1" = -c ] && [ "$2" = '%U %G %a' ] && o="$FAKE/own/$(printf %s "$3" | sha256sum | cut -c1-16)" && [ -f "$o" ]; then
  m="$(/usr/bin/stat -c %a "$3")" || exit 1; echo "$(cat "$o") $m"; else exec /usr/bin/stat "$@"; fi`,
  // A142: nodejs.org, from the test's own archive (never the network); FAKE/no-net: away
  curl: 'echo "curl $*" >>"$FAKE/log"; l="$BOX_ROOT/var/lib/claude-push/run.lock"; [ ! -e "$l" ] || /usr/bin/flock -n "$l" true || echo "HELD: a download with the pusher locked" >>"$FAKE/log"; [ ! -e "$FAKE/no-net" ] || exit 6; while [ $# -gt 1 ]; do [ "$1" != -o ] || o="$2"; shift; done; case "$1" in https://nodejs.org/dist/v24.22.1/node-v24.22.1-linux-x64.tar.xz) cp "$NODETAR" "$o" ;; *) exit 22 ;; esac',
  // runuser -u <user> -- <command> <args>: the command by name, each /var/lib path under the test root
  runuser: 'echo "runuser $*" >>"$FAKE/log"; shift 3; c="$(basename "$1")"; shift; a=(); for x in "$@"; do [[ "$x" != /var/lib/* ]] || x="$BOX_ROOT$x"; a+=("$x"); done; exec "$c" "${a[@]}"',
};
// The driver: install.sh's own helpers (act, change, put, fail), then the box side's functions; the check's put
// and an alert that only prints, for watch.
const DRIVER = `set -Eeuo pipefail
NAME=claude-vm-install R="$BOX_ROOT" SRC="${VM}" SD="$BOX_ROOT/etc/systemd/system" STATE="$BOX_ROOT/var/lib/selfhost-box"
VMLIB="$BOX_ROOT/usr/local/lib/selfhost-box/claude-vm" HOSTKEY="$STATE/claude-vm-ssh-host-ed25519" VM_IP=192.168.123.10 CHANGED=0
W="$(mktemp -d)"; trap 'rm -rf "$W"' EXIT
act() { if [ "$DRY" = 1 ]; then echo "would run: $*"; else "$@"; fi; }
fail() { echo "$NAME: FAIL: $*"; exit 1; }
change() { CHANGED=1; act "$@"; }
if [ "$1" = watch ]; then put() { printf '%s\\n' "$2" >"$1.new" && mv -f "$1.new" "$1"; }
else put() { PUT=0; cmp -s "$1" "$2" && [ "$(stat -c %a "$2")" = "$3" ] && return 0; PUT=1; change install -D -m "$3" "$1" "$2"; }; fi
alert_once() { echo "ALERT $1: $2"; }
. "$SRC/claude-push-box.sh"
case "$1" in
  install) pg_refuse; pg_install; pg_pubkey; echo "PUB $PGPUB" ;;
  remove) pg_remove ;;
  # install.sh's own order (triage-2 fix 4): pg_refuse, the copy loop (here the pusher's two files), pg_install or
  # pg_remove; RUNHOLD: a tick under way holds the pusher's run lock meanwhile
  upgrade) [ -z "\${RUNHOLD:-}" ] || { exec 7<"$PGH/run.lock"; /usr/bin/flock 7; }
    pg_refuse
    for s in claude-push.py claude-push-run.sh; do put "$SRC/$s" "$VMLIB/$s" 755; done
    if [ -e "$PGH/run.lock" ] && ! /usr/bin/flock -n "$PGH/run.lock" true; then echo HELD-DURING-COPY; else echo FREE-DURING-COPY; fi
    if [ "$PUSHGATE" = on ]; then pg_install; else pg_remove; fi
    if [ ! -e "$PGH/run.lock" ] || /usr/bin/flock -n "$PGH/run.lock" true; then echo RELEASED; fi ;;
  watch) [ -z "\${HOLD:-}" ] || { exec 8>"$PGLOCK"; flock 8; }; pg_watch ;;
esac
[ "$CHANGED" = 1 ] || [ "$1" = watch ] || echo "$NAME: nothing to change"`;

let T, ROOT, FAKE;
const r = (p) => join(ROOT, p);
const rd = (p) => (fs.existsSync(p) ? fs.readFileSync(p, 'utf8') : '');
const w = (p, s) => { fs.mkdirSync(join(p, '..'), { recursive: true }); fs.writeFileSync(p, s); };
const tsLog = () => rd(r('ts/log')).split('\n').filter(Boolean);
const serve = () => JSON.parse(rd(r('ts/serve.json')) || '{}');
const mapping = (p, local) => ({ TCP: { [p]: { HTTPS: true } }, Web: { [`${HOST}:${p}`]: { Handlers: { '/': { Proxy: `http://127.0.0.1:${local}` } } } } });
const both = (a, b) => ({ TCP: { ...a.TCP, ...b.TCP }, Web: { ...a.Web, ...b.Web } });
const CONF = { PUSHGATE: 'on', PUSHGATE_TARGETS: 'vm/* fix-1', PUSHGATE_CAP: '6', PUSHGATE_HTTPS_PORT: '9443', PUSHGATE_LOCAL_PORT: '917',
  PUSHGATE_ENROLL_HTTPS_PORT: '9444', PUSHGATE_ENROLL_LOCAL_PORT: '918', PUSHGATE_OPERATOR_OK: '' };
let N, NODE; // a stand-in for node's archive, and its pin
const nodeTar = (name, says) => {
  w(join(N, name, 'node-v24.22.1-linux-x64/bin/node'), `#!/bin/bash\necho ${says}\n`);
  fs.chmodSync(join(N, name, 'node-v24.22.1-linux-x64/bin/node'), 0o755);
  const f = join(N, `${name}.tar.xz`);
  assert.equal(spawnSync('tar', ['-cJf', f, '-C', join(N, name), 'node-v24.22.1-linux-x64']).status, 0);
  return { NODETAR: f, TODO_NODE_SHA: createHash('sha256').update(fs.readFileSync(f)).digest('hex') };
};
before(() => { N = fs.mkdtempSync(join(tmpdir(), 'pg-node-')); NODE = nodeTar('a', 'v24.22.1'); });
after(() => fs.rmSync(N, { recursive: true, force: true }));
function drive(mode, env = {}) {
  const p = spawnSync('bash', ['-c', DRIVER, '_', mode], { encoding: 'utf8', timeout: 60000,
    env: { PATH: `${join(T, 'bin')}:${r('usr/bin')}:/usr/bin:/bin`, BOX_ROOT: ROOT, FAKE, TMPDIR: T, DRY: '0', LC_ALL: 'C', ...CONF, ...NODE, ...env } });
  return { code: p.status, out: p.stdout + p.stderr };
}
const tree = () => spawnSync('find', [ROOT, '-path', r('ts'), '-prune', '-o', '-printf', '%P %m\n'], { encoding: 'utf8' }).stdout.split('\n').sort().join('\n');

beforeEach(() => {
  T = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), 'pg-install-')));
  ROOT = join(T, 'root'); FAKE = join(T, 'fake');
  fs.mkdirSync(FAKE); fs.mkdirSync(r('var/lib/selfhost-box'), { recursive: true }); fs.mkdirSync(r('run'));
  for (const [n, b] of Object.entries(FAKES)) { w(join(T, 'bin', n), `#!/bin/bash\n${b}\n`); fs.chmodSync(join(T, 'bin', n), 0o755); }
  w(r('usr/bin/tailscale'), TS); fs.chmodSync(r('usr/bin/tailscale'), 0o755);
  w(r('proc/sys/net/ipv4/ip_unprivileged_port_start'), '1024\n');
  w(r('var/lib/selfhost-box/claude-vm-ssh-host-ed25519.pub'), 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIHostKeyOfTheVm0123456789abcdefghijklmnopqrstu claude-vm\n');
});
afterEach(() => fs.rmSync(T, { recursive: true, force: true }));

test('install --dry-run names every action and changes nothing; a run makes them; a second run changes nothing', () => {
  const before = tree();
  const d = drive('install', { DRY: '1' });
  assert.equal(d.code, 0, d.out);
  for (const re of [/would run: useradd --system --user-group --home-dir \/var\/lib\/claude-push --no-create-home --shell \/usr\/sbin\/nologin claude-push$/m,
    /would run: useradd .*--home-dir \/nonexistent .* claude-push-web$/m, /would run: chown -h claude-push:claude-push-web \S+\/var\/lib\/claude-push-view$/m,
    /would run: chmod 2750 \S+claude-push-view$/m, /would run: chmod 3770 \S+claude-push-inbox$/m, /would run: chmod 700 \S+\/var\/lib\/claude-push$/m,
    /would run: install -D -m 644 \S+ \S+\/etc\/selfhost-box\/claude-push\/origins$/m, /would run: runuser -u claude-push -- \/usr\/bin\/ssh-keygen /m,
    /would run: install -D -m 644 \S+ \S+\/etc\/systemd\/system\/claude-push-web.socket$/m, /would run: systemctl enable --now claude-push.timer$/m,
    /would run: timeout 30 tailscale serve --bg --https=9443 http:\/\/127.0.0.1:917$/m, /no not-apps line: .*path and socket units are not scanned/]) assert.match(d.out, re);
  assert.equal(tree(), before);
  assert.ok(tsLog().every((l) => /^(serve status --json|debug prefs|status --json)$/.test(l)), tsLog().join('\n'));
  const a = drive('install');
  assert.equal(a.code, 0, a.out);
  const e = (n) => rd(r(`etc/selfhost-box/claude-push/${n}`));
  assert.deepEqual([e('targets'), e('rp'), e('origins'), e('enroll-origin'), e('page-port'), e('enroll-port'), e('cap'), e('operator-ok')],
    ['vm/*\nfix-1\n', `${k.RP}\n`, `https://${HOST}:9443\n`, `https://${HOST}:9444\n`, '917\n', '918\n', '6\n', '\n']);
  assert.match(e('vm.known_hosts'), /^192\.168\.123\.10 ssh-ed25519 AAAA\S+\n$/);
  assert.match(rd(r('etc/systemd/system/claude-push-web.socket')), /^ListenStream=127\.0\.0\.1:917$/m);
  assert.deepEqual(serve(), mapping('9443', '917'));
  assert.match(a.out, /^PUB ssh-ed25519 AAAAC3NzaC1lZDI1NTE5\S+$/m);
  assert.equal(fs.statSync(r('var/lib/claude-push-inbox')).mode & 0o7777, 0o3770);
  assert.equal(fs.readlinkSync(r('usr/local/sbin/claude-push')), r('usr/local/lib/selfhost-box/claude-vm/claude-push.py'));
  const b = drive('install');
  assert.equal(b.code, 0, b.out);
  assert.match(b.out, /nothing to change/);
  assert.doesNotMatch(b.out, /would run|tailscale serve --bg/);
});

test('install refuses, changing nothing: an operator, low ports, the page port taken or open to the internet, the enroll port in use, no tailscale', () => {
  const cases = [
    [() => w(r('ts/operator'), 'alice'), {}, /FAIL: operator set: refused/],
    [() => w(r('proc/sys/net/ipv4/ip_unprivileged_port_start'), '80\n'), {}, /FAIL: low-ports-open/],
    [() => w(r('proc/sys/net/ipv4/ip_unprivileged_port_start'), 'x\n'), {}, /FAIL: Tailscale's state cannot be read \(lowport-unreadable\)/],
    [() => w(r('ts/serve.json'), JSON.stringify(mapping('9443', '3000'))), {}, /FAIL: serve port taken: refused/],
    [() => w(r('ts/serve.json'), JSON.stringify({ ...mapping('9443', '917'), AllowFunnel: { [`${HOST}:9443`]: true } })), {}, /FAIL: serve port taken: refused/],
    [() => w(r('ts/serve.json'), JSON.stringify(mapping('9444', '918'))), {}, /FAIL: serve port taken: refused \(.*9444/],
    [() => fs.renameSync(r('usr/bin/tailscale'), r('usr/bin/ts-away')), {}, /FAIL: PUSHGATE=on but tailscale is not installed/],
  ];
  for (const [set, env, re] of cases) {
    const before = tree();
    set();
    const a = drive('install', env);
    assert.equal(a.code, 1, a.out);
    assert.match(a.out, re);
    assert.ok(!fs.existsSync(r('etc/systemd/system')) && !rd(join(FAKE, 'log')), a.out);
    if (fs.existsSync(r('usr/bin/ts-away'))) fs.renameSync(r('usr/bin/ts-away'), r('usr/bin/tailscale'));
    fs.rmSync(r('ts'), { recursive: true, force: true });
    w(r('proc/sys/net/ipv4/ip_unprivileged_port_start'), '1024\n');
    assert.equal(tree(), before);
  }
  w(r('ts/operator'), 'alice'); // the one tolerated operator (plan 1.10)
  assert.equal(drive('install', { PUSHGATE_OPERATOR_OK: 'alice' }).code, 0);
  assert.equal(rd(r('etc/selfhost-box/claude-push/operator-ok')), 'alice\n');
});

test('removal (PUSHGATE=off, --uninstall): our page mapping, the units and the command go; state, settings and users stay; another\'s mapping is left', () => {
  assert.equal(drive('install').code, 0);
  w(r('var/lib/claude-push/store/requests/x.json'), '{}');
  const a = drive('remove', { PUSHGATE: 'off' });
  assert.equal(a.code, 0, a.out);
  assert.ok(tsLog().includes('serve --https=9443 off'));
  assert.deepEqual(serve(), { TCP: {}, Web: {}, AllowFunnel: {} });
  assert.deepEqual(fs.readdirSync(r('etc/systemd/system')), []);
  assert.ok(!fs.existsSync(r('usr/local/sbin/claude-push')));
  assert.match(rd(join(FAKE, 'log')), /systemctl disable --now claude-push.timer/);
  assert.ok(fs.existsSync(r('var/lib/claude-push/store/requests/x.json')) && fs.existsSync(r('etc/selfhost-box/claude-push/origins')));
  assert.doesNotMatch(rd(join(FAKE, 'log')), /userdel/);
  assert.match(a.out, /kept: the users claude-push and claude-push-web/);
  w(r('ts/serve.json'), JSON.stringify(mapping('9443', '3000')));
  const b = drive('remove', { PUSHGATE: 'off' });
  assert.match(b.out, /points elsewhere \(not the page\): left as it is/);
  assert.deepEqual(serve(), mapping('9443', '3000'));
  fs.rmSync(r('etc/selfhost-box/claude-push'), { recursive: true });
  fs.rmSync(r('ts'), { recursive: true });
  assert.match(drive('remove', { PUSHGATE: 'off' }).out, /^claude-vm-install: nothing to change\n$/); // never on: no tailscale call
  assert.deepEqual(tsLog(), []);
});

test('the minute check: ok and fresh; bad states written with last-bad; a leftover enroll mapping removed unless an enroll holds the lock', () => {
  assert.equal(drive('install').code, 0);
  const st = () => rd(r('run/claude-push-check/state'));
  w(r('var/lib/claude-push/state/last-tick'), 'x');
  let a = drive('watch');
  assert.match(st(), /^ok \d+\n$/);
  assert.match(rd(r('run/claude-push-check/last-bad')), /^bad \d+\n$/); // no state before (a reboot): the first ok marks it (triage fix 1)
  assert.doesNotMatch(a.out, /ALERT/);
  w(r('run/claude-push-check/last-bad'), 'bad 1\n');
  drive('watch'); // ok after ok: last-bad left as it is
  assert.equal(rd(r('run/claude-push-check/last-bad')), 'bad 1\n');
  // an enroll window (its lock held) keeps its mapping and the state ok; none held: removed and said
  w(r('ts/serve.json'), JSON.stringify(both(mapping('9443', '917'), mapping('9444', '918'))));
  a = drive('watch', { HOLD: '1' });
  assert.match(st(), /^ok /);
  assert.ok(serve().TCP['9444']);
  a = drive('watch');
  assert.match(a.out, /ALERT pushgate-enroll-left/);
  assert.deepEqual(Object.keys(serve().TCP), ['9443']);
  assert.match(st(), /^ok /);
  for (const [set, code] of [
    [() => w(r('ts/serve.json'), '{}'), 'unmapped'],
    [() => w(r('ts/operator'), 'alice'), 'operator-set'],
    [() => w(r('ts/serve.json'), JSON.stringify(both(mapping('9443', '917'), mapping('9444', '3000')))), 'enroll-port-taken'],
    [() => w(r('etc/selfhost-box/claude-push/origins'), 'https://old.example-tail.ts.net:9443\n'), 'origins-stale'],
    [() => w(join(FAKE, 'active'), ''), 'socket-down'],
  ]) {
    drive('remove', { PUSHGATE: 'off' }); fs.rmSync(r('ts'), { recursive: true, force: true }); drive('install');
    w(r('var/lib/claude-push/state/last-tick'), 'x');
    set();
    a = drive('watch');
    assert.match(st(), new RegExp(`^bad ${code} \\d+\\n$`), a.out);
    assert.match(rd(r('run/claude-push-check/last-bad')), /^bad \d+\n$/);
    assert.match(a.out, /ALERT pushgate-serve: .*\(/);
  }
  fs.rmSync(r('var/lib/claude-push/state/last-tick'));
  w(r('var/lib/claude-push/state/inbox-stuck'), 'x');
  a = drive('watch');
  assert.match(a.out, /ALERT pushgate-tick/);
  assert.match(a.out, /ALERT pushgate-inbox/);
});

test('triage fix 1: the first ok after a bad state (or none, or garbled) moves last-bad to now, so a request made in between is refused', () => {
  assert.equal(drive('install').code, 0);
  w(r('var/lib/claude-push/state/last-tick'), 'x');
  const lb = () => rd(r('run/claude-push-check/last-bad'));
  const t1 = k.now() - 30;
  for (const prev of [`bad unmapped ${t1}\n`, null, 'garbled\n']) {
    if (prev === null) fs.rmSync(r('run/claude-push-check/state'), { force: true });
    else w(r('run/claude-push-check/state'), prev);
    w(r('run/claude-push-check/last-bad'), `bad ${t1}\n`);
    const a = drive('watch');
    assert.match(rd(r('run/claude-push-check/state')), /^ok \d+\n$/, a.out);
    const t2 = Number(lb().split(' ')[1]);
    assert.ok(t2 >= t1 + 25, `${String(prev)}: last-bad ${lb()}`);
  }
  // the whole chain: last-bad T1 (bad), a request at T1 + 5, the ok check at T2: approval refused serve-was-bad
  w(r('run/claude-push-check/state'), `bad unmapped ${t1}\n`);
  w(r('run/claude-push-check/last-bad'), `bad ${t1}\n`);
  drive('watch');
  const key = k.newKey();
  const root = k.makeRoot(fs.mkdtempSync(join(T, 'v-')), [key]);
  const rec = k.record({ created: t1 + 5, expires: t1 + 605 });
  k.writeRecord(root, rec);
  k.put(root, 'run/claude-push-check/last-bad', lb());
  assert.equal(k.verify(root, k.assertion(key, rec)).out, 'refused serve-was-bad');
});

test('triage-2 fix 2: an ok over 3 minutes old (no check in between) or dated ahead counts as a gap: the next ok moves last-bad; a recent ok leaves it', () => {
  assert.equal(drive('install').code, 0);
  w(r('var/lib/claude-push/state/last-tick'), 'x');
  const lb = () => rd(r('run/claude-push-check/last-bad'));
  const t1 = k.now() - 3600;
  for (const [prev, moved] of [[300, true], [181, true], [-120, true], [60, false], [0, false]]) {
    w(r('run/claude-push-check/state'), `ok ${k.now() - prev}\n`);
    w(r('run/claude-push-check/last-bad'), `bad ${t1}\n`);
    const a = drive('watch');
    assert.match(rd(r('run/claude-push-check/state')), /^ok \d+\n$/, a.out);
    if (moved) assert.ok(Number(lb().split(' ')[1]) >= k.now() - 5, `ok ${prev} s ago: last-bad ${lb()}`);
    else assert.equal(lb(), `bad ${t1}\n`, `ok ${prev} s ago`);
  }
  // leading zeros are not ours: garbled, a gap
  w(r('run/claude-push-check/state'), `ok 0${k.now()}\n`);
  w(r('run/claude-push-check/last-bad'), `bad ${t1}\n`);
  drive('watch');
  assert.notEqual(lb(), `bad ${t1}\n`);
});

test('triage fix 2: the minute check maps a missing page mapping again (bad that minute, ok the next); never a port in another use', () => {
  assert.equal(drive('install').code, 0);
  w(r('var/lib/claude-push/state/last-tick'), 'x');
  const st = () => rd(r('run/claude-push-check/state'));
  const maps = () => tsLog().filter((l) => l.startsWith('serve --bg')).length;
  w(r('ts/serve.json'), '{}'); // a `serve reset` elsewhere
  let n = maps();
  let a = drive('watch', { HOLD: '1' }); // an enroll holds the lock: left alone
  assert.equal(maps(), n, a.out);
  a = drive('watch');
  assert.deepEqual(tsLog().filter((l) => l.startsWith('serve --bg')).slice(n), ['serve --bg --https=9443 http://127.0.0.1:917']);
  assert.match(st(), /^bad unmapped \d+\n$/);
  assert.match(a.out, /ALERT pushgate-remapped/);
  assert.deepEqual(serve(), mapping('9443', '917'));
  a = drive('watch');
  assert.match(st(), /^ok \d+\n$/, a.out);
  // third round (G34, code-reviewer-3 #1): unmapped page plus a Funnel 443 whose Proxy is a bare port onto ours: never re-mapped
  const bare = { TCP: { 443: { HTTPS: true } }, Web: { [`${HOST}:443`]: { Handlers: { '/': { Proxy: '917' } } } }, AllowFunnel: { [`${HOST}:443`]: true } };
  for (const [sv, code] of [[mapping('9443', '3000'), 'serve-taken'], [{ ...mapping('9443', '917'), AllowFunnel: { [`${HOST}:9443`]: true } }, 'funnel-on'], [bare, 'serve-taken']]) {
    w(r('ts/serve.json'), JSON.stringify(sv));
    n = maps();
    a = drive('watch');
    assert.equal(maps(), n, a.out);
    assert.match(st(), new RegExp(`^bad ${code} `));
    assert.doesNotMatch(a.out, /remapped/);
    assert.equal(tsLog().filter((l) => l.startsWith('serve --bg')).length, n, a.out);
  }
  w(r('ts/serve.json'), '{}');
  w(r('ts/operator'), 'alice');
  n = maps();
  drive('watch');
  assert.equal(maps(), n);
  assert.match(st(), /^bad operator-set /);
});

test('triage fix 3: removal while a push is under way stops after the wait, keeping the units and the command', () => {
  assert.equal(drive('install').code, 0);
  w(join(FAKE, 'activating'), '');
  w(join(T, 'sleepbin/sleep'), '#!/bin/bash\necho "sleep $*" >>"$FAKE/sleeps"\n');
  fs.chmodSync(join(T, 'sleepbin/sleep'), 0o755);
  const units = fs.readdirSync(r('etc/systemd/system')).sort();
  const before = rd(join(FAKE, 'log')).length;
  const a = drive('remove', { PUSHGATE: 'off', PATH: `${join(T, 'sleepbin')}:${join(T, 'bin')}:${r('usr/bin')}:/usr/bin:/bin` });
  assert.equal(a.code, 1, a.out);
  assert.match(a.out, /FAIL: a push is under way \(claude-push.service\); run this again in a few minutes/);
  assert.equal(rd(join(FAKE, 'sleeps')).split('\n').filter(Boolean).length, 60);
  assert.deepEqual(fs.readdirSync(r('etc/systemd/system')).sort(), units);
  assert.ok(fs.lstatSync(r('usr/local/sbin/claude-push')).isSymbolicLink());
  assert.match(rd(join(FAKE, 'log')).slice(before), /systemctl disable --now claude-push.timer/);
  assert.doesNotMatch(rd(join(FAKE, 'log')).slice(before), /daemon-reload/);
  fs.rmSync(join(FAKE, 'activating'));
  assert.equal(drive('remove', { PUSHGATE: 'off' }).code, 0); // run again later: done
  assert.deepEqual(fs.readdirSync(r('etc/systemd/system')), []);
});

test('triage-2 fix 3: an uninstall stopped by a push under way names the uninstall to run again, removing nothing of the gate', () => {
  assert.equal(drive('install').code, 0);
  w(join(FAKE, 'activating'), '');
  w(join(T, 'sleepbin/sleep'), '#!/bin/bash\n');
  fs.chmodSync(join(T, 'sleepbin/sleep'), 0o755);
  const units = fs.readdirSync(r('etc/systemd/system')).sort();
  const a = drive('remove', { UN: '1', PATH: `${join(T, 'sleepbin')}:${join(T, 'bin')}:${r('usr/bin')}:/usr/bin:/bin` });
  assert.equal(a.code, 1, a.out);
  assert.match(a.out, /FAIL: a push is under way \(claude-push.service\); run sudo claude-vm-install --uninstall again in a few minutes$/m);
  assert.deepEqual(fs.readdirSync(r('etc/systemd/system')).sort(), units);
  assert.ok(fs.lstatSync(r('usr/local/sbin/claude-push')).isSymbolicLink());
});

test('third round (G34, adversarial-3 #3): claude-push.service has no start limit, so ticks refused while an install holds the lock never fail claude-push.path', () => {
  assert.match(fs.readFileSync(join(VM, 'claude-push.service'), 'utf8'), /^\[Unit\]\n(?:[^[\n].*\n|\n)*StartLimitIntervalSec=0\n(?:[^[\n].*\n|\n)*\[Service\]/m);
});

test('triage-2 fix 4: install.sh replaces the pusher\'s code only between pg_refuse and pg_install/pg_remove', () => {
  const src = fs.readFileSync(join(VM, 'install.sh'), 'utf8').split('\n');
  const at = (re) => src.findIndex((l) => re.test(l));
  const [refuse, copy, inst] = [at(/^pg_refuse$/), at(/^for s in "\$SRC"\/\* /), at(/^if \[ "\$PUSHGATE" = on \]; then pg_install; else pg_remove; fi$/)];
  assert.ok(refuse > 0 && copy > refuse && inst > copy, `${refuse} ${copy} ${inst}`);
  // nothing between them takes the lock again or exits the shell's hold: no other pg_ call
  assert.deepEqual(src.slice(refuse + 1, inst).filter((l) => /\bpg_[a-z]+\b/.test(l) && !/^\s*#/.test(l)), []);
});

test('triage-2 fix 4: an install waits for a tick holding the pusher\'s run lock, then stops, replacing nothing; a free lock installs and is let go', () => {
  assert.equal(drive('install').code, 0);
  const lockf = r('var/lib/claude-push/run.lock');
  w(lockf, '');
  const lib = (n) => r(`usr/local/lib/selfhost-box/claude-vm/${n}`);
  for (const n of ['claude-push.py', 'claude-push-run.sh']) { w(lib(n), 'old\n'); fs.chmodSync(lib(n), 0o755); }
  // flock as installed, its wait cut to 1 s here (the 120 is checked from the log)
  w(join(T, 'flockbin/flock'), '#!/bin/bash\necho "flock $*" >>"$FAKE/flocks"; a=("$@"); [ "$1" != -w ] || a[1]=1; exec /usr/bin/flock "${a[@]}"\n');
  fs.chmodSync(join(T, 'flockbin/flock'), 0o755);
  const P = `${join(T, 'flockbin')}:${join(T, 'bin')}:${r('usr/bin')}:/usr/bin:/bin`;
  const before = tree();
  for (const gate of ['on', 'off']) {
    const a = drive('upgrade', { RUNHOLD: '1', PATH: P, PUSHGATE: gate });
    assert.equal(a.code, 1, a.out);
    assert.match(a.out, /FAIL: a push is under way; run this again in a few minutes$/m);
    assert.match(rd(join(FAKE, 'flocks')), /^flock -w 120 \d+$/m);
    for (const n of ['claude-push.py', 'claude-push-run.sh']) assert.equal(rd(lib(n)), 'old\n', n);
    assert.equal(tree(), before);
  }
  // a link or anything but a plain file: refused before any open
  fs.rmSync(lockf); fs.symlinkSync('/dev/null', lockf);
  assert.match(drive('upgrade', { PATH: P }).out, /FAIL: \/var\/lib\/claude-push\/run.lock is a link/);
  fs.rmSync(lockf); spawnSync('mkfifo', [lockf]);
  assert.match(drive('upgrade', { PATH: P }).out, /FAIL: \/var\/lib\/claude-push\/run.lock is not a plain file/);
  for (const n of ['claude-push.py', 'claude-push-run.sh']) assert.equal(rd(lib(n)), 'old\n', n);
  fs.rmSync(lockf); w(lockf, '');
  const b = drive('upgrade', { PATH: P });
  assert.equal(b.code, 0, b.out);
  assert.match(b.out, /^HELD-DURING-COPY$/m);
  assert.match(b.out, /^RELEASED$/m);
  for (const n of ['claude-push.py', 'claude-push-run.sh']) assert.equal(rd(lib(n)), rd(join(VM, n)), n);
  // no lock file (no tick ever ran): nothing to wait for, and none is made
  fs.rmSync(lockf);
  const c = drive('upgrade', { PATH: P, PUSHGATE: 'off' });
  assert.equal(c.code, 0, c.out);
  assert.match(c.out, /^FREE-DURING-COPY$/m);
  assert.ok(!fs.existsSync(lockf));
  // a dry run takes no lock
  w(lockf, '');
  const n = rd(join(FAKE, 'flocks')).length;
  const d = drive('upgrade', { RUNHOLD: '1', PATH: P, DRY: '1' });
  assert.equal(d.code, 0, d.out);
  assert.equal(rd(join(FAKE, 'flocks')).slice(n), '');
});

test('enroll_serve live: the exact map and unmap commands; refusals change nothing; another\'s mapping is never removed', () => {
  const root = k.makeRoot(T);
  fs.mkdirSync(join(root, 'usr/bin'), { recursive: true });
  fs.copyFileSync(r('usr/bin/tailscale'), join(root, 'usr/bin/tailscale'));
  fs.chmodSync(join(root, 'usr/bin/tailscale'), 0o755);
  k.put(root, 'etc/selfhost-box/claude-push/page-port', '917\n');
  k.put(root, 'etc/selfhost-box/claude-push/operator-ok', '\n');
  k.put(root, 'proc/sys/net/ipv4/ip_unprivileged_port_start', '1024\n');
  const L = () => rd(join(root, 'ts/log')).split('\n').filter((l) => l && !/status|prefs/.test(l));
  const es = (on) => spawnSync('python3', ['-I', '-B', '-c', `import importlib.util as u, sys
s = u.spec_from_file_location('cp', sys.argv[1]); m = u.module_from_spec(s); s.loader.exec_module(m)
try:
    m.enroll_serve(m.test_root(sys.argv[2]), sys.argv[3] == 'on', 9444, 918); print('ok')
except Exception as e: print(type(e).__name__, e)`, k.PUSH, root, on ? 'on' : 'off'], { encoding: 'utf8', env: k.ENV }).stdout.trim();
  fs.mkdirSync(join(root, 'ts'));
  fs.writeFileSync(join(root, 'ts/serve.json'), JSON.stringify(mapping('9443', '917')));
  assert.equal(es(true), 'ok');
  assert.deepEqual(L(), ['serve --bg --https=9444 http://127.0.0.1:918']);
  assert.equal(es(false), 'ok');
  assert.deepEqual(L().slice(1), ['serve --https=9444 off']);
  assert.equal(es(false), 'ok'); // gone already: nothing to do
  for (const [set, re] of [[() => fs.writeFileSync(join(root, 'ts/operator'), 'alice'), /^ServeRefused .*operator-set/],
    [() => k.put(root, 'proc/sys/net/ipv4/ip_unprivileged_port_start', '0\n'), /^ServeRefused .*low-ports-open/],
    [() => fs.writeFileSync(join(root, 'ts/serve.json'), JSON.stringify({ ...mapping('9443', '917'), AllowFunnel: { [`${HOST}:9443`]: true } })), /^ServeRefused .*funnel-on/],
    [() => fs.writeFileSync(join(root, 'ts/serve.json'), JSON.stringify(mapping('9444', '3000'))), /^ServeRefused .*the enroll port taken/]]) {
    const n = L().length;
    set();
    assert.match(es(true), re);
    assert.equal(L().length, n);
    fs.rmSync(join(root, 'ts/operator'), { force: true });
    k.put(root, 'proc/sys/net/ipv4/ip_unprivileged_port_start', '1024\n');
  }
  assert.match(es(false), /^RuntimeError .*points elsewhere/); // 9444 is another's: left
  assert.deepEqual(JSON.parse(rd(join(root, 'ts/serve.json'))), mapping('9444', '3000'));
});

test('selftest on a test root: the nine cases pass', () => {
  const root = k.makeRoot(T);
  const p = spawnSync('python3', ['-I', '-B', k.PUSH, '--test-root', root, 'selftest'], { encoding: 'utf8', env: k.ENV, timeout: 300000 });
  assert.equal(p.status, 0, p.stdout + p.stderr);
  assert.match(p.stdout, new RegExp(`^selftest ok: ok\nselftest bad-signature: ok\nselftest replay: ok\nselftest moved-target: ok\nselftest trust: ok\nselftest private-copy: ok\nselftest private-edit: ok\n` +
    `selftest private-message: ok\nselftest private-target: ok\nclaude-push selftest: PASS \\(9 of 9\\)\n$`));
});

test('conf: the PUSHGATE names checked; on adds the nft rule that keeps all but root off the two local ports', () => {
  const c = (over) => {
    const d = fs.mkdtempSync(join(T, 'c-'));
    fs.writeFileSync(join(d, '.box-test-root'), '');
    w(join(d, 'etc/selfhost-box/claude-vm.conf'), rd(join(VM, 'claude-vm.conf.example')) + Object.entries(over).map(([a, b]) => `${a}='${b}'\n`).join(''));
    const p = spawnSync('bash', ['-c', `NAME=t; . "${k.HERE}/box/box-common.sh" && . "${VM}/claude-vm-common.sh" && { load_vm_conf || { echo "$VMWHY"; exit 1; }; } && printf '%s' "$SIGNIN_EGRESS"`],
      { encoding: 'utf8', env: { PATH: '/usr/bin:/bin', BOX_ROOT: d, LC_ALL: 'C' } });
    return { code: p.status, out: p.stdout + p.stderr };
  };
  assert.deepEqual(c({}), { code: 0, out: '' });
  const on = c({ PUSHGATE: 'on' });
  assert.equal(on.code, 0, on.out);
  assert.match(on.out, /^chain output \{\n {4}type filter hook output priority -10; policy accept;\n {4}ip daddr 127\.0\.0\.1 tcp dport \{ 917, 918 \} ct state new meta skuid != 0 reject with tcp reset\n {2}\}$/);
  for (const bad of [{ PUSHGATE: 'yes' }, { PUSHGATE_LOCAL_PORT: '8080' }, { PUSHGATE_ENROLL_LOCAL_PORT: '917' }, { PUSHGATE_HTTPS_PORT: '70000' },
    { PUSHGATE_TARGETS: 'main ../x' }, { PUSHGATE: 'on', PUSHGATE_TARGETS: '' }, { PUSHGATE_CAP: '0' }, { PUSHGATE_OPERATOR_OK: 'Bad User' }]) {
    assert.equal(c(bad).code, 1, JSON.stringify(bad));
  }
});

// --- A142: the to-do filer's box side (todo_install, todo_node, todo_watch) ---
const OFF = () => r('etc/selfhost-box/claude-push/todo-off');
const NODEBIN = () => r('usr/local/lib/selfhost-box/node');
test('A142 install: the filer\'s user, its units, node as pinned; the socket on; a second run and a removal', () => {
  const d = drive('install', { DRY: '1' });
  for (const re of [/would run: useradd .*--home-dir \/nonexistent .*nologin claude-todo$/m, /would run: timeout 600 curl .*https:\/\/nodejs\.org\/dist\/v24\.22\.1\/node-v24\.22\.1-linux-x64\.tar\.xz$/m,
    /would run: systemctl enable --now claude-todo\.socket$/m]) assert.match(d.out, re);
  assert.equal(rd(join(FAKE, 'log')).includes('curl'), false);
  const a = drive('install');
  assert.equal(a.code, 0, a.out);
  assert.equal(spawnSync(NODEBIN(), ['--version'], { encoding: 'utf8' }).stdout, 'v24.22.1\n');
  assert.equal(fs.statSync(NODEBIN()).mode & 0o7777, 0o755);
  assert.equal(fs.existsSync(OFF()), false);
  assert.match(rd(join(FAKE, 'log')), /systemctl enable --now claude-todo\.socket/);
  const sock = rd(r('etc/systemd/system/claude-todo.socket')), unit = rd(r('etc/systemd/system/claude-todo@.service'));
  for (const l of ['ListenStream=/run/claude-todo/filer.sock', 'Accept=yes', 'SocketUser=claude-push', 'SocketMode=0600']) assert.ok(sock.split('\n').includes(l), l);
  for (const l of ['User=claude-todo', 'PrivateNetwork=yes', 'RestrictAddressFamilies=none', 'ProtectSystem=strict', 'ProtectHome=yes', 'PrivateTmp=yes', 'NoNewPrivileges=yes', 'CapabilityBoundingSet=',
    'MemoryMax=512M', 'RuntimeMaxSec=20', 'SystemCallErrorNumber=EPERM', 'CollectMode=inactive-or-failed']) assert.ok(unit.split('\n').includes(l), l);
  assert.doesNotMatch(unit, /ReadWritePaths|claude-push$/m);
  const n = rd(join(FAKE, 'log')).length;
  assert.match(drive('install').out, /nothing to change/);
  assert.doesNotMatch(rd(join(FAKE, 'log')).slice(n), /curl|systemctl (enable|restart)/);
  // another pin: fetched again, with the pusher's lock let go; a node changed on the box: put back
  w(r('var/lib/claude-push/run.lock'), '');
  const b = nodeTar('b', 'v24.22.1 again');
  assert.equal(drive('install', b).code, 0);
  assert.match(rd(NODEBIN()), /again/);
  assert.doesNotMatch(rd(join(FAKE, 'log')), /HELD/);
  fs.appendFileSync(NODEBIN(), 'echo evil\n');
  assert.equal(drive('install', b).code, 0);
  assert.doesNotMatch(rd(NODEBIN()), /evil/);
  const c = drive('remove', { PUSHGATE: 'off' });
  assert.match(rd(join(FAKE, 'log')), /systemctl disable --now claude-todo\.socket/);
  assert.deepEqual(fs.readdirSync(r('etc/systemd/system')), [], c.out);
});

test('A142 install: no user or no socket turns filing off with the reason, and the install goes on; the next one puts it right', () => {
  for (const [x, why] of [['claude-todo', /the user claude-todo could not be made$/m], ['claude-todo.socket', /claude-todo\.socket could not be started$/m]]) {
    w(join(FAKE, `no-${x}`), '');
    const a = drive('install');
    assert.equal(a.code, 0, a.out);
    assert.match(a.out, /^PUB ssh-ed25519/m);
    assert.match(rd(OFF()), why);
    fs.rmSync(join(FAKE, `no-${x}`));
  }
  assert.equal(drive('install').code, 0);
  assert.equal(fs.existsSync(OFF()), false);
  // a changed unit: the socket is started again; when that fails, the same
  w(join(FAKE, 'no-claude-todo.socket'), '');
  fs.appendFileSync(r('etc/systemd/system/claude-todo.socket'), '# old\n');
  const b = drive('install');
  assert.equal(b.code, 0, b.out);
  assert.match(rd(OFF()), /claude-todo\.socket could not be started again$/m);
  // the next install with nothing changed starts the stopped socket before it turns filing back on (code re-review N2)
  fs.rmSync(join(FAKE, 'no-claude-todo.socket'));
  assert.equal(drive('install').code, 0);
  assert.equal(fs.existsSync(OFF()), false);
  assert.match(rd(join(FAKE, 'active')), /^claude-todo\.socket$/m);
});

test('A142 install: no pin, a wrong sum or no download turns filing off with the reason, and the install goes on', () => {
  const pin = /^NODESHA=(.*)$/m.exec(fs.readFileSync(join(VM, 'claude-push-box.sh'), 'utf8'))[1];
  assert.match(pin, /^[0-9a-f]{64}$/);
  const cases = [[{ TODO_NODE_SHA: 'PLACEHOLDER' }, /has no sha256 in claude-push-box\.sh/], [{ TODO_NODE_SHA: 'a'.repeat(64) }, /is not the pinned one/], [{}, /could not be downloaded/]];
  for (const [env, why] of cases) {
    if (why.source.includes('downloaded')) w(join(FAKE, 'no-net'), '');
    const a = drive('install', env);
    assert.equal(a.code, 0, a.out);
    assert.match(a.out, /^PUB ssh-ed25519/m); // the rest of the install was done
    assert.match(a.out, /warning: to-do filing is off: /);
    assert.match(rd(OFF()), /^by install \d{4}-\d\d-\d\d \d\d:\d\d:\d\d: .*node 24\.22\.1 /);
    assert.match(rd(OFF()), why);
    assert.equal(fs.existsSync(NODEBIN()), false);
    assert.doesNotMatch(rd(join(FAKE, 'log')), /enable --now claude-todo/);
    const was = rd(OFF());
    drive('install', env);
    assert.equal(rd(OFF()), was, 'the same reason is not written again');
  }
  fs.rmSync(join(FAKE, 'no-net'));
  assert.equal(drive('install').code, 0);
  assert.equal(fs.existsSync(OFF()), false, 'install takes back its own switch');
  // the owner's stays
  for (const l of ['', 'off for the trip\n']) {
    w(OFF(), l);
    assert.match(drive('install').out, /to-do filing stays off/);
    drive('install', { TODO_NODE_SHA: 'PLACEHOLDER' });
    assert.equal(rd(OFF()), l);
  }
});

test('A142 the minute check: the switch, a wait, a repo not read, no check, no run; the day\'s first 30 minutes after a start', () => {
  assert.equal(drive('install').code, 0);
  w(r('var/lib/claude-push/state/last-tick'), 'x');
  const now = k.now(), f = r('var/lib/claude-push/state/todo-watch');
  const run = (s, at = 0) => {
    fs.rmSync(f, { force: true });
    if (s !== null) { w(f, s); if (at) fs.utimesSync(f, at, at); }
    return (drive('watch').out.match(/ALERT .*/g) ?? []).filter((l) => l.startsWith('ALERT todo')).join('\n');
  };
  const old = now - 1900;
  assert.equal(run(`0 - ${now} -\n`), '');
  assert.equal(run(`${now - 1700} list-full ${now} -\n`), '', 'under 30 min');
  assert.match(run(`${old} list-full ${now} -\n`), /^ALERT todo-waits-list-full: .* list-full /);
  assert.match(run(`${old} vm-read ${now} -\n`), /^ALERT todo-vm-read: /);
  assert.match(run(`0 - ${old} list-not-clean\n`), /^ALERT todo-stale: .*30 min: list-not-clean /);
  assert.match(run(`0 - ${now} -\n`, old), /^ALERT todo-step: .*has not run/);
  for (const bad of ['', 'x\n', `0 - ${now} - more\n`, `${old} $(reboot) ${now} -\n`]) assert.match(run(bad), bad ? /^ALERT todo-step: .*cannot be read/ : /^$/);
  // never written: counted from the first time it was missed
  assert.equal(run(null), '');
  fs.utimesSync(r('run/claude-push-check/todo-missing'), old, old);
  assert.match(run(null), /^ALERT todo-step: .*has not run/);
  assert.equal(run(`0 - ${now} -\n`), '');
  // just started: the record is from before; later it counts
  w(r('proc/uptime'), '300.12 1000.00\n');
  assert.equal(run(`${old} list-full ${old} -\n`, old), '');
  w(r('proc/uptime'), '1900.12 1000.00\n');
  assert.match(run(`${old} list-full ${old} -\n`), /todo-waits-list-full/);
  // the switch: the owner's says nothing, install's does; nothing else is said while it is there
  for (const [l, re] of [['', /^$/], ['off for now\n', /^$/], ['by install 2026-12-22: no node\n', /^ALERT todo-off: .*\(install 2026-12-22: no node\)/]]) {
    w(OFF(), l);
    assert.match(run(`${old} list-full ${old} -\n`), re);
  }
});
