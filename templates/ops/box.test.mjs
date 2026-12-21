// Tests for templates/ops/box (docs/home-server.md sections 7-8). The scripts run under bash with
// fakes for every command that acts on the box and a fake clock; BOX_ROOT prefixes their paths.
// Real: flock, pgrep, /proc/locks, mawk as awk (as on Ubuntu), coreutils.
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const OPS = dirname(fileURLToPath(import.meta.url));
const BOX = join(OPS, 'box');
const UUID = 'aaaa-1111';
const OLD = '6.8.0-49-generic';
const NEW = '6.8.0-51-generic';
const URL = 'https://hc.example/ping/abc';
const ST = 'var/lib/selfhost-box';
const id = (v) => `gnulinux-advanced-${UUID}>gnulinux-${v}-advanced-${UUID}`;
const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const SERVE = '{\n  "Web": {\n    "box.example.ts.net:443": {\n      "Handlers": {\n        "/": {\n          "Proxy": "http://127.0.0.1:3000"\n        }\n      }\n    }\n  }\n}\n';
const ALLOWED = ('bash env cat ls sort tail head grep sed cut tr mkdir rm rmdir cp mv install stat flock pgrep chmod wc paste '
  + 'mktemp readlink dirname seq ln touch tee timeout').split(' ');
const which = (c) => spawnSync('bash', ['-c', `command -v ${c}`], { encoding: 'utf8' }).stdout.trim();
const REAL = Object.fromEntries([...ALLOWED, 'mawk'].map((c) => [c, which(c)]));
const LOGGED = 'systemctl grub-editenv grub-reboot grub-set-default update-grub systemd-tmpfiles curl needrestart sync hook'.split(' ');
const FAKES = {
  systemctl: `sd="$FAKE/sd"
case "$1" in
  show) if [ -f "$sd/$5.$3" ]; then cat "$sd/$5.$3"; elif [ "$3" = LoadState ]; then echo not-found; else echo; fi ;;
  is-active) f="$sd/$2.state" s=inactive
    if [ -f "$f" ]; then s="$(head -1 "$f")"; [ "$(wc -l <"$f")" -le 1 ] || sed -i 1d "$f"; fi
    echo "$s"; [ "$s" = active ] ;;
  start) shift; for u; do echo active >"$sd/$u.state"; done ;;
  stop) shift; for u; do echo inactive >"$sd/$u.state"; done; [ "$(cat "$FAKE/stop-hup" 2>/dev/null)" != "$1" ] || kill -HUP $PPID ;;
  list-units) cat "$FAKE/failed" 2>/dev/null || true ;;
  is-system-running) cat "$FAKE/sysstate" 2>/dev/null || echo stopping ;;
  reboot | poweroff) [ ! -f "$FAKE/act-fail" ] || exit 1; [ -f "$FAKE/act-stay" ] || { kill -TERM $PPID; kill -HUP $PPID; } ;; # a shutdown over ssh: TERM, then logind's HUP
esac`,
  'grub-editenv': 'case "$2" in list) cat "$1" ;; unset) sed -i "/^$3=/d" "$1" ;; esac',
  'grub-reboot': 'e="$BOX_ROOT/boot/grub/grubenv"; [ -f "$FAKE/grub-noop" ] || { sed -i /^next_entry=/d "$e"; echo "next_entry=$1" >>"$e"; }',
  'grub-set-default': 'e="$BOX_ROOT/boot/grub/grubenv"; [ -f "$FAKE/grub-noop" ] || { sed -i /^saved_entry=/d "$e"; echo "saved_entry=$1" >>"$e"; }',
  'grub-probe': 'case "$1" in --target=fs) cat "$FAKE/probe-fs" 2>/dev/null || echo ext2 ;; *) cat "$FAKE/probe-abs" 2>/dev/null || true ;; esac',
  'update-grub': '', 'systemd-tmpfiles': '', sync: '',
  curl: `url="\${@: -1}" body="" prev="" code=""
case "$url" in
  https://hc.*) [ ! -f "$FAKE/curl-fail" ] || exit 22
    for a; do case "$prev" in --data-binary) body="$(cat "\${a#@}")" ;; --data-raw) body="$a" ;; -w) code="$(cat "$FAKE/hc-code" 2>/dev/null || echo 200)" ;; esac; prev="$a"; done
    echo "$url $body" >>"$FAKE/hc"; printf %s "$code" ;;
  *) c="$(cat "$FAKE/http-code" 2>/dev/null || echo 200)"; printf %s "$c"; [ "$c" != 000 ] || exit 7 ;;
esac`,
  tailscale: 'case "$*" in "status --json") cat "$FAKE/ts-status" ;; "serve status --json") [ ! -f "$FAKE/serve-fail" ] || exit 1; cat "$FAKE/serve.json" ;; *) exit 1 ;; esac',
  needrestart: `[ ! -f "$FAKE/nr-fail" ] || exit 1
[ ! -f "$FAKE/nr-slow" ] || { [ "$(cat /proc/$PPID/comm)" = timeout ] || { echo "needrestart hung" >>"$FAKE/log"; exit 0; }; trap '' TERM; kill -ALRM $PPID; i=0; while [ $i -lt 50000 ]; do i=$((i+1)); done; kill -ALRM $PPID; while [ "$SECONDS" -lt 90 ]; do :; done; }
cat "$FAKE/needrestart" 2>/dev/null || true`, // nr-slow: hangs and ignores TERM (a hung mount); SIGALRM to timeout is its limit expiring now, the second one its -k
  uname: 'cat "$FAKE/uname"',
  id: 'echo "${FAKE_UID:-0}"',
  date: 'for a; do case "$a" in -d*) exec /usr/bin/date "$@" ;; esac; done; exec /usr/bin/date -d "@$(cat "$FAKE/clock")" "$@"',
  sleep: 'echo $(($(cat "$FAKE/clock") + ${1%%[!0-9]*})) >"$FAKE/clock"; [ ! -x "$FAKE/on-sleep" ] || "$FAKE/on-sleep"',
  hook: 'exit "$(cat "$FAKE/hook-rc" 2>/dev/null || echo 0)"',
};

let T, ROOT, FAKE, BIN, ALLOW, SCRIPTS;
const r = (p) => join(ROOT, p), f = (p) => join(FAKE, p);
const read = (p) => (fs.existsSync(p) ? fs.readFileSync(p, 'utf8') : '');
const env = () => r('boot/grub/grubenv'), trial = () => r(`${ST}/trial`), bad = () => r(`${ST}/kernels-bad`);
const log = () => read(f('log'));
const hc = () => read(f('hc')).split('\n').filter(Boolean);
const acts = () => log().split('\n').filter((l) => /^systemctl (stop|start|reboot|poweroff)|^grub-(reboot|set-default)/.test(l));
const w = (p, s = '') => { fs.mkdirSync(dirname(p), { recursive: true }); fs.writeFileSync(p, s); };
const exe = (p, body) => { w(p, `#!/bin/bash\n${body}\n`); fs.chmodSync(p, 0o755); };
const unit = (u, props) => { for (const [k, v] of Object.entries(props)) w(f(`sd/${u}.${k}`), `${v}\n`); };
const at = (hm, d = '2026-12-01') => w(f('clock'), `${Date.parse(`${d}T${hm}:00Z`) / 1000}\n`);
const conf = (extra = 'BOX_WINDOW_DRY_RUN=0') => w(r('etc/selfhost-box/box.conf'), `BOX_HC_UPDATES_URL=${URL}\nBOX_WATCHDOG_MODULE=iTCO_wdt\n${extra}\n`);

// grub.cfg as Ubuntu's 00_header and 10_linux write it (GRUB_DEFAULT=saved unless def is given).
function kernels(list, running = OLD, { def = 'saved', savedefault = false, panic = true } = {}) {
  for (const n of fs.readdirSync(r('boot'))) if (n.startsWith('vmlinuz-')) fs.rmSync(r(`boot/${n}`));
  for (const v of list) w(r(`boot/vmlinuz-${v}`));
  w(f('uname'), `${running}\n`);
  const dflt = def === 'saved' ? '"${saved_entry}"' : `"${def}"`;
  const head = `if [ "\${next_entry}" ] ; then\n   set default="\${next_entry}"\n   set next_entry=\n   save_env next_entry\nelse\n   set default=${dflt}\nfi\nfunction savedefault {\n  saved_entry="\${chosen}"\n}\n`;
  const lin = (v, extra) => `\t\tlinux\t/vmlinuz-${v} root=UUID=${UUID} ro ${extra}\n`;
  const entry = (v) => `\tmenuentry 'Ubuntu, with Linux ${v}' --class ubuntu $menuentry_id_option 'gnulinux-${v}-advanced-${UUID}' {\n`
    + `${savedefault ? '\t\tsavedefault\n' : ''}${lin(v, `quiet splash${panic ? ' panic=10' : ''} $vt_handoff`)}\t}\n`
    + `\tmenuentry 'Ubuntu, with Linux ${v} (recovery mode)' $menuentry_id_option 'gnulinux-${v}-recovery-${UUID}' {\n${lin(v, 'recovery nomodeset')}\t}\n`;
  w(r('boot/grub/grub.cfg'), `${head}menuentry 'Ubuntu' $menuentry_id_option 'gnulinux-simple-${UUID}' {\n${lin(list[0], 'quiet splash panic=10')}}\n`
    + `submenu 'Advanced options for Ubuntu' $menuentry_id_option 'gnulinux-advanced-${UUID}' {\n${list.map(entry).join('')}}\n`);
}

function fresh() {
  if (T) fs.rmSync(T, { recursive: true, force: true });
  T = fs.mkdtempSync(join(tmpdir(), 'box-'));
  [ROOT, FAKE, BIN, ALLOW, SCRIPTS] = ['root', 'fake', 'bin', 'allow', 'scripts'].map((d) => join(T, d));
  for (const [n, body] of Object.entries(FAKES)) exe(join(BIN, n), `${LOGGED.includes(n) ? `echo "${n} $*" >>"$FAKE/log"\n` : ''}${body}`);
  fs.mkdirSync(ALLOW);
  for (const c of ALLOWED) fs.symlinkSync(REAL[c], join(ALLOW, c));
  fs.symlinkSync(REAL.mawk, join(ALLOW, 'awk'));
  fs.mkdirSync(SCRIPTS);
  for (const s of ['box-stop', 'reboot-window', 'boot-check']) fs.symlinkSync(join(BOX, `${s}.sh`), join(SCRIPTS, s));
  w(r('.box-test-root'));
  conf();
  unit('selfhost-apps.target', { LoadState: 'loaded', Wants: 'myapp-app.service myapp-daily.timer' });
  unit('myapp-app.service', { LoadState: 'loaded', state: 'active', Type: 'simple' });
  unit('myapp-daily.timer', { LoadState: 'loaded', Unit: 'myapp-daily.service', state: 'active' });
  unit('apt-daily.timer', { state: 'active' });
  unit('apt-daily-upgrade.timer', { state: 'active' });
  for (const u of ['myapp-app.service', 'myapp-daily.service', 'myapp-daily.timer']) w(r(`etc/systemd/system/${u}`), '[Unit]\n');
  fs.mkdirSync(r('boot'), { recursive: true });
  fs.mkdirSync(r('run/selfhost-box/judge'), { recursive: true }); // boot-check has started on this boot
  kernels([OLD]);
  w(env(), `saved_entry=${id(OLD)}\n`);
  w(r('proc/sys/kernel/random/boot_id'), 'boot-1\n');
  w(r('proc/stat'), 'cpu 1 2 3\nbtime 1000\n');
  w(r('var/lib/dpkg/status'));
  fs.utimesSync(r('var/lib/dpkg/status'), 500, 500);
  for (const l of ['var/lib/dpkg/lock-frontend', 'var/lib/dpkg/lock', 'var/lib/apt/lists/lock', 'var/cache/apt/archives/lock',
    'run/selfhost-box/backup-pull.lock']) w(r(l));
  w(r('sys/class/watchdog/watchdog0/state'), 'active\n');
  w(r('sys/class/watchdog/watchdog0/identity'), 'iTCO_wdt\n');
  w(r(`${ST}/failed.snap`));
  w(r(`${ST}/apps.snap`), 'myapp-app.service\n');
  w(r(`${ST}/serve.snap`), SERVE);
  w(r(`${ST}/targets.snap`), 'http://127.0.0.1:3000\n');
  w(f('ts-status'), '{\n  "BackendState": "Running"\n}\n');
  w(f('serve.json'), SERVE);
  at('04:30');
}
beforeEach(fresh);
afterEach(() => fs.rmSync(T, { recursive: true, force: true }));

// tty: the text typed on a terminal (a pty from python3; it echoes the typing). closed: stdout is a pipe
// whose reader is gone (an ssh drop), with SIGPIPE back to its default.
const PTY = [which('python3'), '-c', 'import os,pty,sys\nsys.exit(os.waitstatus_to_exitcode(pty.spawn(sys.argv[1:])))'];
const CLOSED = [which('bash'), '-c', '{ trap "" PIPE; while printf x 2>/dev/null; do :; done; trap - PIPE; exec "$@"; } | read -rn1 _; exit ${PIPESTATUS[0]}', 'closed'];
function run(cmd, args = [], extra = {}, tty = '', closed = false) {
  const e = { PATH: `${SCRIPTS}:${BIN}:${ALLOW}`, BOX_ROOT: ROOT, FAKE, TZ: 'UTC', LC_ALL: 'C', ...extra };
  const c = [cmd.includes('/') ? cmd : join(SCRIPTS, cmd), ...args], [x, ...a] = tty ? [...PTY, ...c] : closed ? [...CLOSED, ...c] : c;
  const p = spawnSync(x, a, { encoding: 'utf8', input: tty, env: e, timeout: 60000 }); // a hang fails, never blocks
  return { code: p.status, out: p.stdout + p.stderr };
}
// A real lock or process holder in its own process group; it prints "ok" once it holds.
async function hold(cmd, args) {
  const h = spawn(cmd, args, { detached: true, stdio: ['ignore', 'pipe', 'ignore'] });
  await new Promise((res) => h.stdout.once('data', res));
  return h;
}
const kill = (h) => { try { process.kill(-h.pid, 'SIGKILL'); } catch { /* gone */ } };
const PYLOCK = 'import fcntl,sys,time\nf=open(sys.argv[1],"r+")\nfcntl.lockf(f,fcntl.LOCK_EX)\nprint("ok",flush=True)\ntime.sleep(30)';

// box-stop
test('box-stop --check counts the apps; box-stop refuses, changing nothing, when the app list is wrong or a unit is not in it', () => {
  assert.deepEqual(run('box-stop', ['--check']), { code: 0, out: 'box-stop: OK (1 apps, 1 timers, 1 jobs)\n' });
  const cases = [
    [() => unit('selfhost-apps.target', { LoadState: 'not-found' }), /selfhost-apps.target is not-found/],
    [() => unit('selfhost-apps.target', { Wants: '' }), /no app joined selfhost-apps.target/],
    [() => unit('myapp-app.service', { LoadState: 'not-found' }), /myapp-app.service is not loaded/],
    [() => unit('selfhost-apps.target', { Wants: 'myapp-app.service ssh.service' }), /ssh.service belongs to the system/],
    [() => unit('selfhost-apps.target', { Wants: 'myapp-app.service x.socket' }), /x.socket in selfhost-apps.target is not a service/],
    [() => unit('myapp-daily.timer', { Unit: '' }), /cannot read the unit myapp-daily.timer starts/],
    [() => unit('myapp-app.service', { Type: '' }), /cannot read the type of myapp-app.service/],
    [() => w(r('etc/systemd/system/other.service')), /other.service is not in selfhost-apps.target: sudo systemctl enable other.service && sudo systemctl add-wants selfhost-apps.target other.service /],
    [() => { w(r('etc/systemd/system/other.service')); unit('other.service', { TriggeredBy: 'x.path other.timer' }); }, /other.service is not in .* enable other.timer && sudo systemctl add-wants selfhost-apps.target other.timer /],
    [() => { w(r('etc/systemd/system/other.service')); w(r('etc/systemd/system/other.timer')); }, /: other.timer is not in .* enable other.timer && sudo systemctl add-wants selfhost-apps.target other.timer /],
  ];
  for (const [setup, re] of cases) {
    fresh();
    setup();
    const a = run('box-stop', ['--check']);
    assert.equal(a.code, 1);
    assert.match(a.out, re);
    assert.equal(run('box-stop', ['--reboot']).code, 1);
    assert.deepEqual(acts(), []);
  }
  fresh();
  for (const u of ['other.service', 'snap.x.service', 'foo@.service']) w(r(`etc/systemd/system/${u}`));
  fs.symlinkSync('/dev/null', r('etc/systemd/system/masked.service'));
  w(r('etc/selfhost-box/not-apps'), 'other.service\n');
  assert.equal(run('box-stop', ['--check']).code, 0);
});

test('box-stop waits for a job that is activating, then stops the apps, syncs and reboots or powers off', () => {
  for (const act of ['reboot', 'poweroff']) {
    fresh();
    w(f('sd/myapp-daily.service.state'), 'activating\nactivating\ninactive\n');
    const a = run('box-stop', [`--${act}`]);
    assert.equal(a.code, 0, a.out);
    assert.match(a.out, /Waiting \(0 s\): myapp-daily.service/);
    assert.deepEqual(acts(), ['systemctl stop myapp-daily.timer', 'systemctl stop apt-daily.timer',
      'systemctl stop apt-daily-upgrade.timer', 'systemctl stop myapp-app.service', `systemctl ${act}`]);
    assert.ok(log().indexOf('sync') < log().indexOf(`systemctl ${act}`));
  }
});

test('box-stop stops a job still running after a yes typed on a terminal', () => {
  w(f('sd/myapp-daily.service.state'), 'active\n');
  const a = run('box-stop', ['--poweroff', '--wait', '1'], {}, 'y\n');
  assert.equal(a.code, 0, a.out);
  assert.match(a.out, /Stop them now\? Their work is redone/);
  assert.deepEqual(acts().slice(-3), ['systemctl stop myapp-app.service', 'systemctl stop myapp-daily.service', 'systemctl poweroff']);
});

test('box-stop waits for a joined oneshot like a job and never stops it; a oneshot that stays active is an app', () => {
  unit('selfhost-apps.target', { Wants: 'myapp-app.service myapp-daily.timer myapp-once.service myapp-setup.service' });
  unit('myapp-once.service', { LoadState: 'loaded', Type: 'oneshot', RemainAfterExit: 'no', state: 'activating' });
  unit('myapp-setup.service', { LoadState: 'loaded', Type: 'oneshot', RemainAfterExit: 'yes', state: 'active' });
  assert.equal(run('box-stop', ['--check']).out, 'box-stop: OK (2 apps, 1 timers, 2 jobs)\n');
  const a = run('box-stop', ['--reboot', '--wait', '1']);
  assert.equal(a.code, 75);
  assert.match(a.out, /Still running: myapp-once.service\./);
  assert.doesNotMatch(log(), /stop myapp-once/);
});

test('box-stop waits for apt and never stops it', () => {
  w(f('sd/apt-daily-upgrade.service.state'), 'active\n');
  const a = run('box-stop', ['--reboot', '--wait', '1']);
  assert.equal(a.code, 75);
  assert.match(a.out, /apt is running: nothing was shut down/);
  assert.doesNotMatch(log(), /stop apt-daily-upgrade.service|stop myapp-app/);
});

test('a second box-stop exits 75 while one runs', async () => {
  const lock = r('run/selfhost-box/box-stop.lock');
  const h = await hold('flock', [lock, 'sh', '-c', 'echo ok; exec sleep 30']);
  try {
    const a = run('box-stop', ['--reboot']);
    assert.equal(a.code, 75);
    assert.match(a.out, /another box-stop is running/);
    assert.deepEqual(acts(), []);
  } finally { kill(h); }
});

// vm-bundle approach 2 fix round 1 item 4: claude-vm-install and claude-vm-check probe box-stop's lock with a shared
// hold a moment long; box-stop waits 2 s for its own, so such a probe never makes it refuse (reboot-window runs it
// unattended), while a real second box-stop still gets 75, after the 2 s.
test('box-stop waits 2 s for its lock: a 1 s shared hold (a probe) passes; an exclusive hold gives 75 after about 2 s', async () => {
  const lock = r('run/selfhost-box/box-stop.lock');
  const p = await hold('flock', ['-s', lock, 'sh', '-c', 'echo ok; exec sleep 1']);
  try {
    const a = run('box-stop', ['--reboot']);
    assert.equal(a.code, 0, a.out);
    assert.equal(acts().at(-1), 'systemctl reboot');
  } finally { kill(p); }
  fresh();
  const h = await hold('flock', ['-x', r('run/selfhost-box/box-stop.lock'), 'sh', '-c', 'echo ok; exec sleep 30']);
  try {
    const t0 = Date.now();
    const a = run('box-stop', ['--reboot']);
    const dt = Date.now() - t0;
    assert.equal(a.code, 75, a.out);
    assert.match(a.out, /another box-stop is running/);
    assert.ok(dt >= 1900 && dt < 10000, `${dt} ms`);
    assert.deepEqual(acts(), []);
  } finally { kill(h); }
});

test('box-stop runs the hook after the apps stop and before sync; a shutdown TERM and HUP restore nothing', () => {
  const a = run('box-stop', ['--reboot', '--before-reboot', 'hook a b']);
  assert.equal(a.code, 0, a.out);
  const l = log();
  assert.ok(l.indexOf('stop myapp-app.service') < l.indexOf('hook a b') && l.indexOf('hook a b') < l.indexOf('sync'));
  assert.doesNotMatch(l, /systemctl start/);
});

// Every abort starts again what it stopped: [case, setup, exit code, output, apps stopped by then].
const ABORTS = [
  ['a job still runs and nobody says yes', () => w(f('sd/myapp-daily.service.state'), 'active\n'), 75, /Jobs are running: waits for them until \d\d:\d\d at most \(\d+ min\), then gives up \(no terminal to ask on\)[\s\S]*Still running: myapp-daily.service\.[\s\S]*jobs still run: nothing was shut down/, ''],
  ['the hook exits 75', () => w(f('hook-rc'), '75\n'), 75, /said no \(exit 75\): nothing was shut down/, ' myapp-app.service'],
  ['the hook exits 3', () => w(f('hook-rc'), '3\n'), 1, /said no \(exit 3\): nothing was shut down/, ' myapp-app.service'],
  ['the reboot fails', () => w(f('act-fail')), 1, /systemctl reboot failed/, ' myapp-app.service'],
  ['no reboot comes', () => w(f('act-stay')), 1, /the reboot did not happen within 10 minutes/, ' myapp-app.service'],
  ['a TERM and HUP come while the system is not stopping', () => w(f('sysstate'), 'running\n'), 1, /the reboot did not happen within 10 minutes/, ' myapp-app.service'],
];
for (const [name, setup, code, re, apps] of ABORTS) {
  test(`box-stop aborts with ${code} and starts again what it stopped when ${name}`, () => {
    setup();
    const a = run('box-stop', ['--reboot', '--wait', '1', '--before-reboot', 'hook']);
    assert.equal(a.code, code, a.out);
    assert.match(a.out, re);
    assert.equal(acts().at(-1), `systemctl start myapp-daily.timer apt-daily.timer apt-daily-upgrade.timer${apps}`);
    const c = run('box-stop', ['--reboot', '--wait', '1', '--before-reboot', 'hook'], {}, '', true); // its first line after the timers stop fails
    assert.deepEqual([c.code !== 0, acts().at(-1)], [true, 'systemctl start myapp-daily.timer apt-daily.timer apt-daily-upgrade.timer'], c.out);
  });
}

test('box-stop: a HUP while it stops a timer or an app starts that unit again too', () => {
  for (const [u, back] of [['myapp-daily.timer', 'myapp-daily.timer'], ['myapp-app.service', 'myapp-daily.timer apt-daily.timer apt-daily-upgrade.timer myapp-app.service']]) {
    fresh();
    w(f('stop-hup'), `${u}\n`);
    const a = run('box-stop', ['--reboot']);
    assert.deepEqual([a.code, acts().at(-1)], [130, `systemctl start ${back}`], a.out);
  }
});

test('box-stop --dry-run changes nothing; non-root and bad usage are refused', () => {
  const a = run('box-stop', ['--poweroff', '--dry-run'], { FAKE_UID: '1000' });
  assert.equal(a.code, 0);
  assert.match(a.out, /Would stop the timers: myapp-daily.timer apt-daily.timer apt-daily-upgrade.timer[\s\S]*Would stop: myapp-app.service/);
  assert.deepEqual(acts(), []);
  assert.match(run('box-stop', ['--reboot'], { FAKE_UID: '1000' }).out, /run as root/);
  for (const args of [[], ['--reboot', '--poweroff'], ['--poweroff', '--before-reboot', 'x'], ['--check', '--reboot'], ['--wait', 'x', '--reboot']]) {
    assert.equal(run('box-stop', args).code, 2, args.join(' '));
  }
});

test('safe-shutdown.sh hands its flags to box-stop', () => {
  const ss = join(OPS, 'safe-shutdown.sh');
  exe(join(T, 'ws/box-stop'), 'echo "box-stop $*"');
  const p = { PATH: `${join(T, 'ws')}:${ALLOW}` };
  assert.equal(run(ss, [], p).out, 'box-stop --poweroff\n');
  assert.match(run(ss, ['--also', 'tora', '--wait', '5', '--no-poweroff', '--dry-run'], p).out,
    /--also tora is no longer needed[\s\S]*\nbox-stop --stop-only --wait 5 --dry-run\n$/);
  const m = run(ss, [], { PATH: ALLOW });
  assert.equal(m.code, 1);
  assert.match(m.out, /box-stop is not installed: see docs\/home-server.md section 8/);
});

test('the app timers join selfhost-apps.target; the window calendar is valid and ends at 06:00', () => {
  for (const t of ['myapp-daily.timer', 'myapp-update.timer']) assert.match(read(join(OPS, 'systemd', t)), /^WantedBy=timers.target selfhost-apps.target$/m);
  const cal = [...read(join(BOX, 'reboot-window.timer')).matchAll(/^OnCalendar=(.*)$/gm)].map((m) => m[1]);
  assert.deepEqual(cal, ['*-*-* 04:30,45:00', '*-*-* 05:00,15,30,45:00', '*-*-* 06:00:00']);
  assert.equal(spawnSync('systemd-analyze', ['calendar', ...cal]).status, 0);
});

test('W99: the push gate joins selfhost-apps.target by its timer and page; its job, path and socket are not members', () => {
  const u = (n) => read(join(OPS, 'claude-vm', n));
  assert.match(u('claude-push.timer'), /^WantedBy=timers.target selfhost-apps.target$/m);
  assert.match(u('claude-push-web.service'), /^WantedBy=selfhost-apps.target$/m);
  assert.doesNotMatch(u('claude-push.service'), /^\[Install\]/m); // a job of a member timer: box-stop counts it
  assert.match(u('claude-push.path'), /^PartOf=claude-push.timer$/m);
  for (const n of ['claude-push.path', 'claude-push-web.socket']) assert.doesNotMatch(u(n), /selfhost-apps/, n);
});

test('BOX_ROOT without its marker file is refused', () => {
  fs.rmSync(r('.box-test-root'));
  for (const s of ['box-stop', 'reboot-window', 'boot-check']) assert.match(run(s, ['--check']).out, /BOX_ROOT is set but .* missing/);
});

test('no real box command is reachable and no script names an absolute command path', () => {
  for (const c of ['reboot', 'shutdown', 'apt', 'apt-get', 'dpkg', 'ssh', 'modprobe', 'python3', 'perl']) {
    assert.notEqual(run(join(ALLOW, 'bash'), ['-c', `command -v ${c}`]).code, 0, c);
  }
  for (const s of [...fs.readdirSync(BOX).filter((n) => n.endsWith('.sh')), '../safe-shutdown.sh']) {
    const lines = read(join(BOX, s)).split('\n').filter((l) => !/^\s*#/.test(l) && /(^|[^\w}])\/(usr\/)?(local\/)?s?bin\//.test(l));
    assert.deepEqual(lines, [], s);
  }
});

// reboot-window
test('window: nothing needed pings healthchecks and takes the snapshot; outside 04:30-06:14 nothing runs', () => {
  w(f('failed'), 'x.service loaded failed failed X\n');
  assert.deepEqual(run('reboot-window'), { code: 0, out: 'reboot-window: nothing to do\n' });
  assert.deepEqual(hc(), [`${URL} nothing to do (kernel ${OLD})`]);
  assert.equal(read(r(`${ST}/failed.snap`)), 'x.service\n');
  assert.equal(read(r(`${ST}/apps.snap`)), 'myapp-app.service\n');
  assert.equal(read(r(`${ST}/targets.snap`)), 'http://127.0.0.1:3000\n');
  assert.deepEqual(run('reboot-window', ['--check']), { code: 0, out: 'reboot-window: OK\n' });
  assert.equal(hc().at(-1), `${URL}/log check`);
  w(r('run/reboot-required'));
  w(f('sd/myapp-app.service.state'), 'activating\n'); // mid-restart: busy, and the earlier snapshot stays
  const b = run('reboot-window');
  assert.deepEqual([b.code, b.out.split('\n').at(-2), read(r(`${ST}/apps.snap`)), acts()], [75, 'reboot-window: busy: myapp-app.service is restarting, no snapshot to judge by', 'myapp-app.service\n', []], b.out);
  fresh();
  at('06:15');
  assert.equal(run('reboot-window').out, 'reboot-window: nothing to do (outside the window)\n');
  assert.equal(log(), '');
});

test('window: a newer kernel (no /run/reboot-required after a power cut) boots once on trial', () => {
  kernels([OLD, NEW]);
  const a = run('reboot-window');
  assert.equal(a.code, 0, a.out);
  assert.match(a.out, new RegExp(`reboot needed \\(kernel ${NEW} is installed, ${OLD} runs\\)[\\s\\S]*rebooting \\(trial kernel ${NEW}\\)`));
  assert.match(read(trial()), new RegExp(`^${NEW} ${esc(id(NEW))} boot-1 \\d+\\n$`));
  assert.match(read(env()), new RegExp(`next_entry=${esc(id(NEW))}`));
  assert.equal(acts().at(-1), 'systemctl reboot');
  assert.equal(read(r(`${ST}/due-since`)), '2026-12-01\n');
});

test('window: a package asking for a reboot, or a running kernel marked bad, reboots to the default (committed) kernel', () => {
  w(r('run/reboot-required'));
  kernels([OLD], OLD, { def: '0' }); // grub.cfg does not boot saved_entry: no reboot at all
  assert.match(run('reboot-window').out, /a reboot is needed \(.*\) but grub.cfg does not boot saved_entry \(GRUB_DEFAULT is not saved\): no reboot/);
  assert.deepEqual(acts(), []);
  kernels([OLD]);
  assert.match(run('reboot-window').out, /rebooting \(default kernel\)/);
  fresh();
  const BAD = '6.8.0-52-generic'; // OLD committed, NEW never tried, BAD running and marked bad
  kernels([OLD, NEW, BAD], BAD);
  w(bad(), `${BAD}\n`);
  w(f('probe-fs'), 'btrfs\n'); // a trial would be refused, and it is too late for one
  at('05:45');
  assert.match(run('reboot-window').out, new RegExp(`the running kernel ${BAD} is marked bad[\\s\\S]*rebooting \\(default kernel\\)`));
  assert.doesNotMatch(log(), /grub-reboot/);
  assert.equal(acts().at(-1), 'systemctl reboot');
});

const BUSY = [
  ['a POSIX lock on dpkg lock-frontend', () => hold('python3', ['-c', PYLOCK, r('var/lib/dpkg/lock-frontend')]), /lock-frontend is locked/],
  ['a shared flock on the pull lock', () => hold('flock', ['-s', r('run/selfhost-box/backup-pull.lock'), 'sh', '-c', 'echo ok; exec sleep 30']), /backup-pull.lock is locked/],
  ['a backup pull process', () => hold('bash', ['-c', 'exec -a "rsync --server" bash -c "echo ok; sleep 30; exit 0"']), /a backup pull \(rsync --server\) is running/],
  ['apt-daily.service running', () => w(f('sd/apt-daily.service.state'), 'active\n'), /apt-daily.service is running/],
];
for (const [name, start, re] of BUSY) {
  test(`window and hook: busy with ${name}, nothing armed`, async () => {
    kernels([OLD, NEW]);
    const h = await start();
    try {
      const a = run('reboot-window');
      assert.equal(a.code, 75, a.out);
      assert.match(a.out, re);
      const b = run('reboot-window', ['--hook', NEW]);
      assert.equal(b.code, 75);
      assert.match(b.out, re);
      assert.equal(fs.existsSync(trial()), false);
      assert.deepEqual(acts(), []);
    } finally { if (h) kill(h); }
  });
}

// [case, setup, reason, a block in GRUB itself (G36: never a reboot into the kept kernel)]
const BLOCKED = [
  ['GRUB_DEFAULT is not saved', () => kernels([OLD, NEW], OLD, { def: '0' }), /does not boot saved_entry/, true],
  ['GRUB_SAVEDEFAULT is true', () => kernels([OLD, NEW], OLD, { savedefault: true }), /saves every booted entry/, true],
  ['/boot/grub is on btrfs', () => w(f('probe-fs'), 'btrfs\n'), /cannot write grubenv on btrfs/, true],
  ['/boot/grub is on LVM', () => w(f('probe-abs'), 'lvm\n'), /cannot write grubenv on ext2 over lvm/, true],
  ['the watchdog is not active', () => w(r('sys/class/watchdog/watchdog0/state'), 'inactive\n'), /no active hardware watchdog/, false],
  ['the watchdog is softdog', () => w(r('sys/class/watchdog/watchdog0/identity'), 'Software Watchdog\n'), /no active hardware watchdog/, false],
  ['saved_entry is unknown', () => w(env(), 'saved_entry=gnulinux-advanced-x>gone\n'), /saved_entry is not exactly one installed kernel/, true],
  ['the entry has no panic=10', () => kernels([OLD, NEW], OLD, { panic: false }), /has no panic=10/, true],
  ['Tailscale is not running', () => w(f('ts-status'), '{"BackendState": "Stopped"}\n'), /Tailscale is not running/, false],
];
for (const [name, setup, re] of BLOCKED) {
  test(`window: no trial and no reboot when ${name}; alerted once a day`, () => {
    kernels([OLD, NEW]);
    setup();
    const a = run('reboot-window');
    assert.equal(a.code, 1);
    assert.match(a.out, re);
    assert.match(run('reboot-window').out, /\(alerted today\)/);
    assert.equal(hc().length, 1);
    assert.match(hc()[0], new RegExp(`^${esc(URL)}/fail reboot-window: a reboot is needed .* cannot be tried: .* No reboot\\.$`));
    assert.deepEqual(acts(), []);
  });
}

test('window: a blocked trial also names the services on old libraries', () => {
  kernels([OLD, NEW]);
  w(f('probe-fs'), 'btrfs\n');
  nrDue();
  assert.equal(run('reboot-window').code, 1);
  assert.match(hc()[0], /cannot be tried: GRUB cannot write grubenv on btrfs\. No reboot; services also run old libraries: foo\.service bar\.service\.$/);
});

// G36 (Claude's call under G46, 2026-12-02): a trial that cannot run lets services on old libraries reboot
// into the kept kernel (the running one, GRUB's saved default, no next_entry), at most once a day; never
// on a GRUB block. The window alerts why the new kernel waits; the hook queues the reboot's own alert and
// sends it before the reboot (re-review 1); a failed reboot drops it.
const NRS = 'foo.service bar.service', TS_DOWN = 'Tailscale is not running, so boot-check could not judge';
const LATE = 'too late for a trial today (after 05:30)', T0 = Date.parse('2026-12-01T00:00:00Z') / 1000;
const kept = () => r(`${ST}/kept-reboot`), stage = () => r(`${ST}/kept-reboot-alert`), OB = () => r(`${ST}/alerts-pending`);
const queued = () => (fs.existsSync(OB()) ? fs.readdirSync(OB()).sort().map((n) => read(join(OB(), n))) : []);
const staged = () => (fs.existsSync(stage()) ? fs.readdirSync(stage()) : []); // one file per window run (re-review 3)
const tsDown = () => w(f('ts-status'), '{"BackendState": "Stopped"}\n');
const keptQueued = (why) => `reboot-window: rebooting into the kept kernel ${OLD} for the services on old libraries: ${NRS}; kernel ${NEW} waits: ${why}\n`;
const keptSent = (why) => `${URL}/fail ${keptQueued(why).trim()}`;
// Through box-stop into OLD; GRUB untouched; the day marked; its alert sent before the reboot (re-review 1),
// or with healthchecks down (sent = false) left queued, named with the boot id and the run's pid (re-review 2).
const keptDone = (why, mark = '2026-12-01 boot-1', sent = true) => {
  const l = log(), re = l.indexOf('systemctl reboot');
  assert.ok(l.indexOf('systemctl stop myapp-app.service') < re);
  assert.ok(l.search(/^curl .*\.kept https:/m) > -1 && l.search(/^curl .*\.kept https:/m) < re, l);
  assert.deepEqual([acts().at(-1), /grub-(reboot|set-default)/.test(l), read(env()), fs.existsSync(trial()), read(kept()), staged()],
    ['systemctl reboot', false, `saved_entry=${id(OLD)}\n`, false, `${mark}\n`, []]);
  if (sent) assert.deepEqual([hc().at(-1), queued()], [keptSent(why), []]);
  else {
    assert.deepEqual([hc().includes(keptSent(why)), queued()], [false, [keptQueued(why)]]);
    assert.match(fs.readdirSync(OB())[0], new RegExp(`^\\d+\\.${esc(mark.split(' ')[1])}\\.\\d+\\.kept$`));
  }
};
const keptAlert = (why) => `a reboot is needed (kernel ${NEW} is installed, ${OLD} runs) but kernel ${NEW} cannot be tried: ${why}.`;
for (const [name, setup, re, grub] of BLOCKED) {
  test(`window (G36): services on old libraries and ${name}: ${grub ? 'no reboot (a GRUB block)' : 'a reboot into the kept kernel, alerted'}`, () => {
    kernels([OLD, NEW]);
    setup();
    nrDue();
    const a = run('reboot-window');
    if (grub) {
      assert.deepEqual([a.code, acts(), fs.existsSync(kept())], [1, [], false], a.out);
      assert.match(hc()[0], new RegExp(`cannot be tried: .* No reboot; services also run old libraries: ${NRS}\\.$`));
      return;
    }
    assert.equal(a.code, 0, a.out);
    assert.match(a.out, new RegExp(`reboot needed \\(services run old libraries: ${NRS}; kernel ${NEW} waits: [^\\n]*\\): stopping the apps[\\s\\S]*rebooting \\(kept kernel ${OLD}\\)`));
    assert.equal(hc().length, 2);
    const why = hc()[0].match(/cannot be tried: (.*)\.$/)[1];
    assert.match(why, re);
    assert.equal(hc()[0], `${URL}/fail reboot-window: ${keptAlert(why)}`);
    keptDone(why);
  });
}

test('window (G36): a GRUB block behind a Tailscale block still keeps the box from rebooting', () => {
  kernels([OLD, NEW], OLD, { panic: false });
  tsDown();
  nrDue();
  assert.deepEqual([run('reboot-window').code, acts()], [1, []]);
  assert.match(hc()[0], new RegExp(`cannot be tried: the GRUB entry for kernel ${NEW} has no panic=10\\. No reboot; services also`));
});

test('window (G36): services on old libraries while the trial can run: the trial, not the kept kernel', () => {
  kernels([OLD, NEW]);
  nrDue();
  assert.equal(run('reboot-window').code, 0);
  assert.deepEqual([acts().slice(-2), fs.existsSync(kept()), hc()], [[`grub-reboot ${id(NEW)}`, 'systemctl reboot'], false, []]);
});

test('window (G36): too late for a trial, services on old libraries reboot into the kept kernel; only its own alert', () => {
  kernels([OLD, NEW]);
  nrDue();
  at('05:45');
  const a = run('reboot-window');
  assert.equal(a.code, 0, a.out);
  assert.match(a.out, new RegExp(`reboot needed \\(services run old libraries: ${NRS}; kernel ${NEW} waits: too late for a trial today \\(after 05:30\\)\\): stopping`));
  keptDone(LATE);
  assert.deepEqual(hc(), [keptSent(LATE)]);
});

test('window (G36): no reboot when nothing needs it (no service listed; only the kernel package asked)', () => {
  kernels([OLD, NEW]);
  tsDown();
  w(r('run/reboot-required'));
  nrDue();
  w(f('needrestart'), 'NEEDRESTART-VER: 3.6\nNEEDRESTART-KSTA: 3\n');
  assert.deepEqual([run('reboot-window').code, acts(), fs.existsSync(kept())], [1, [], false]);
  assert.deepEqual(hc(), [`${URL}/fail reboot-window: a reboot is needed (kernel ${NEW} is installed, ${OLD} runs) but kernel ${NEW} cannot be tried: ${TS_DOWN}. No reboot.`]);
});

// No kept kernel GRUB boots next, or one such reboot already today: [case, setup, need, reason].
const A = '6.8.0-45-generic';
const KEPTNOT = [
  ['GRUB\'s default is another kernel', () => { kernels([A, OLD, NEW]); w(env(), `saved_entry=${id(A)}\n`); }, '', () => `GRUB's default is not the running kernel ${OLD}`],
  ['a one-shot next_entry is left set', () => w(env(), `saved_entry=${id(OLD)}\nnext_entry=${id(NEW)}\n`), '', () => `GRUB's one-shot next_entry is set (${id(NEW)})`],
  ['the running kernel is marked bad', () => w(bad(), `${OLD}\n`), `the running kernel ${OLD} is marked bad`, () => `the running kernel ${OLD} is marked bad`],
  ['it rebooted into it earlier today', () => w(kept(), '2026-12-01 boot-0\n'), '', () => 'the box already rebooted into the kept kernel today'],
  ['its day mark is unreadable and was written today', () => { w(kept(), 'garbage\n'); fs.utimesSync(kept(), T0, T0); }, '', () => `${kept()} is unreadable and was written today`],
];
for (const [name, setup, need, why] of KEPTNOT) {
  test(`window (G36): no reboot into the kept kernel when ${name}; the alert says why`, () => {
    kernels([OLD, NEW]);
    tsDown();
    setup();
    nrDue();
    assert.deepEqual([run('reboot-window').code, acts()], [1, []]);
    assert.deepEqual(hc(), [`${URL}/fail reboot-window: a reboot is needed (${need || `kernel ${NEW} is installed, ${OLD} runs`}) but kernel ${NEW} cannot be tried: ${TS_DOWN}. No reboot (none into the kept kernel: ${why()}); services also run old libraries: ${NRS}.`]);
  });
}

test('window (G36): at most one reboot into the kept kernel a day; a mark from this boot (no reboot came) does not count', () => {
  kernels([OLD, NEW]);
  tsDown();
  nrDue();
  w(kept(), '2026-12-01 boot-1\n');
  assert.equal(run('reboot-window').code, 0);
  keptDone(TS_DOWN);
  const n = hc().length;
  fs.rmSync(f('log')); // back up on boot-2, and dpkg ran again since (btime 1500 < 2000)
  w(r('proc/sys/kernel/random/boot_id'), 'boot-2\n');
  w(r('proc/stat'), 'cpu 1 2 3\nbtime 1500\n');
  at('04:45');
  const b = run('reboot-window');
  assert.deepEqual([b.code, acts()], [1, []], b.out);
  assert.match(b.out, /No reboot \(none into the kept kernel: the box already rebooted into the kept kernel today\); .*\(alerted today\)/);
  assert.equal(hc().length, n); // nothing new: the first reboot's alert left before it
  at('04:30', '2026-12-02');
  assert.equal(run('reboot-window').code, 0);
  keptDone(TS_DOWN, '2026-12-02 boot-2');
});

test('window (G36): the hook checks the kept kernel again right before the reboot; no plain reboot with next_entry set', () => {
  kernels([OLD, NEW]);
  tsDown();
  nrDue();
  w(f('sd/myapp-daily.service.state'), 'activating\nactivating\ninactive\n'); // box-stop waits for the job...
  exe(f('on-sleep'), `e="$BOX_ROOT/boot/grub/grubenv"; sed -i /^next_entry=/d "$e"; echo "next_entry=${id(NEW)}" >>"$e"`); // ...while a one-shot entry is set
  const a = run('reboot-window');
  assert.equal(a.code, 1, a.out);
  assert.match(a.out, new RegExp(`reboot-window: FAIL: no reboot into the kept kernel: GRUB's one-shot next_entry is set \\(${esc(id(NEW))}\\)`));
  assert.deepEqual([acts().includes('systemctl reboot'), fs.existsSync(kept()), acts().at(-1)],
    [false, false, 'systemctl start myapp-daily.timer apt-daily.timer apt-daily-upgrade.timer myapp-app.service']);
  assert.equal(hc().at(-1), `${URL}/fail reboot-window: the reboot (kept kernel ${OLD}) failed: reboot-window: FAIL: no reboot into the kept kernel: GRUB's one-shot next_entry is set (${id(NEW)})`);
  assert.deepEqual([queued(), staged(), hc().some((l) => /rebooting into the kept/.test(l))], [[], [], false]);
  fresh();
  w(env(), `saved_entry=${id(A)}\n`);
  assert.deepEqual(run('reboot-window', ['--hook', 'kept']), { code: 1, out: `reboot-window: FAIL: no reboot into the kept kernel: GRUB's default is not the running kernel ${OLD}\n` });
  kernels([OLD, NEW], OLD, { def: '0' });
  w(env(), `saved_entry=${id(OLD)}\n`);
  assert.deepEqual(run('reboot-window', ['--hook', 'kept']), { code: 1, out: 'reboot-window: FAIL: no reboot into the kept kernel: grub.cfg does not boot saved_entry\n' });
  kernels([OLD, NEW]);
  for (const ne of [id(OLD), '']) {
    w(env(), `saved_entry=${id(OLD)}\n${ne && `next_entry=${ne}\n`}`);
    assert.deepEqual(run('reboot-window', ['--hook', 'default']), ne
      ? { code: 1, out: `reboot-window: FAIL: GRUB's one-shot next_entry is set (${id(OLD)}): no reboot\n` } : { code: 0, out: 'reboot-window: rebooting (default kernel)\n' });
  }
  assert.deepEqual([acts(), fs.existsSync(kept())], [[], false]);
});

test('window (G36): observe mode and --dry-run only say they would reboot into the kept kernel; busy or outside the window, no reboot', () => {
  const setup = () => { kernels([OLD, NEW]); tsDown(); nrDue(); };
  setup();
  const msg = `reboot-window: would reboot (kept kernel ${OLD}): services run old libraries: ${NRS}; kernel ${NEW} waits: ${TS_DOWN}\n`;
  const al = keptAlert(TS_DOWN), ao = `${al.slice(0, -1)}; would reboot into the kept kernel ${OLD}.`; // observe mode names its plan (re-review 4)
  assert.deepEqual(run('reboot-window', ['--dry-run'], { FAKE_UID: '1000' }), { code: 0, out: `reboot-window: FAIL: ${al}\n${msg}` });
  assert.deepEqual([hc(), acts(), fs.existsSync(kept()), fs.existsSync(r(`${ST}/due-since`)), staged()], [[], [], false, false, []]);
  conf('BOX_WINDOW_DRY_RUN=1');
  assert.deepEqual(run('reboot-window'), { code: 0, out: `reboot-window: FAIL: ${ao}\n${msg}` });
  assert.deepEqual([hc(), acts(), fs.existsSync(kept()), staged(), queued()], [[`${URL}/fail reboot-window: ${ao}`], [], false, [], []]);
  fresh();
  setup();
  w(f('sd/myapp-daily.service.state'), 'active\n'); // a job runs on: box-stop gives up; nothing says it rebooted
  const b = run('reboot-window');
  assert.deepEqual([b.code, acts().includes('systemctl reboot'), fs.existsSync(kept())], [75, false, false], b.out);
  assert.deepEqual([hc(), queued(), staged()], [[`${URL}/fail reboot-window: ${al}`], [], []]);
  fresh();
  setup();
  at('06:15');
  assert.deepEqual([run('reboot-window').out, log()], ['reboot-window: nothing to do (outside the window)\n', '']);
});

test('window (G36): "No reboot" at 04:30, then services on old libraries at 04:45: the reboot is still alerted (healthchecks down: after it)', () => {
  kernels([OLD, NEW]);
  tsDown();
  assert.equal(run('reboot-window').code, 1);
  assert.deepEqual(hc(), [`${URL}/fail reboot-window: ${keptAlert(TS_DOWN)} No reboot.`]);
  nrDue();
  at('04:45');
  w(f('curl-fail'));
  const a = run('reboot-window');
  assert.equal(a.code, 0, a.out);
  assert.match(a.out, /cannot be tried: .*\(alerted today\)[\s\S]*its alert stays queued \(healthchecks did not answer\)/);
  keptDone(TS_DOWN, undefined, false);
  assert.equal(hc().length, 1);
  fs.rmSync(f('curl-fail'));
  w(r('proc/sys/kernel/random/boot_id'), 'boot-2\n'); // boot-check sends it first thing after the boot
  w(f('sd/myapp-app.service.state'), 'active\n');
  run('boot-check');
  assert.deepEqual([hc()[1], queued()], [keptSent(TS_DOWN), []]);
});

test('window (G36): an unreadable day mark written before today does not block the reboot into the kept kernel', () => {
  kernels([OLD, NEW]);
  tsDown();
  nrDue();
  w(kept(), 'garbage\n');
  fs.utimesSync(kept(), T0 - 1, T0 - 1);
  assert.equal(run('reboot-window').code, 0);
  keptDone(TS_DOWN);
});

test('window (G36): too late and no reboot into the kept kernel: the missed-days alert says why', () => {
  kernels([OLD, NEW]);
  nrDue();
  w(env(), `saved_entry=${id(OLD)}\nnext_entry=${id(NEW)}\n`);
  w(r(`${ST}/due-since`), '2026-11-29\n');
  at('06:00');
  assert.deepEqual([run('reboot-window').code, acts()], [75, []]);
  assert.deepEqual(hc(), [`${URL}/fail reboot-window: a needed reboot has waited 3 days (kernel ${NEW} is installed, ${OLD} runs): too late for a trial; none into the kept kernel: GRUB's one-shot next_entry is set (${id(NEW)})`]);
});

test('window (G36): tailscaled itself down fails the snapshot first: an alert, no reboot into the kept kernel', () => {
  kernels([OLD, NEW]);
  tsDown();
  w(f('serve-fail'));
  nrDue();
  assert.deepEqual([run('reboot-window').code, acts(), fs.existsSync(kept())], [1, [], false]);
  assert.deepEqual(hc(), [`${URL}/fail reboot-window: cannot take the snapshot (systemctl or tailscale failed)`]);
});

test('window (G36): the hook refuses when it cannot write the day mark or queue the alert; no reboot', () => {
  kernels([OLD, NEW]);
  fs.mkdirSync(r(`${ST}/kept-reboot.new`), { recursive: true });
  const h = run('reboot-window', ['--hook', 'kept']);
  assert.equal(h.code, 1);
  assert.match(h.out, new RegExp(`^reboot-window: FAIL: cannot write ${esc(kept())}: no reboot$`, 'm'));
  tsDown();
  nrDue();
  const a = run('reboot-window');
  assert.equal(a.code, 1, a.out);
  assert.deepEqual([acts().includes('systemctl reboot'), fs.existsSync(kept()), queued(), staged()], [false, false, [], []]);
  assert.equal(hc().at(-1), `${URL}/fail reboot-window: the reboot (kept kernel ${OLD}) failed: reboot-window: FAIL: cannot write ${kept()}: no reboot`);
  fs.rmdirSync(r(`${ST}/kept-reboot.new`)); // no alert staged (run by hand, or not by that run): no reboot either
  fs.mkdirSync(stage(), { recursive: true }); // with no pid, never the whole staging directory
  for (const [hk, p] of [['kept', 'none'], ['kept:1', '1']]) { // a mark from this boot does not count
    const b = run('reboot-window', ['--hook', hk]);
    assert.equal(b.code, 1);
    assert.match(b.out, new RegExp(`^reboot-window: FAIL: cannot queue its alert \\(${esc(stage())}/${p}\\): no reboot$`, 'm'));
  }
  assert.deepEqual([acts().includes('systemctl reboot'), read(kept()), queued()], [false, '2026-12-01 boot-1\n', []]);
  w(join(stage(), '1'), 'reboot-window: run 1\n'); // run 1's own: queued as <ts>.<boot id>.<pid>.kept; kept queued when not sent
  w(f('curl-fail'));
  assert.deepEqual(run('reboot-window', ['--hook', 'kept:1']),
    { code: 0, out: `reboot-window: its alert stays queued (healthchecks did not answer)\nreboot-window: rebooting (kept kernel ${OLD})\n` });
  assert.deepEqual([fs.readdirSync(OB()).map((n) => n.replace(/^\d+\./, 'T.')), queued(), staged()], [['T.boot-1.1.kept'], ['reboot-window: run 1\n'], []]);
});

test('window (G36): the reboot\'s alert cannot be staged: an alert, no reboot into the kept kernel', () => {
  kernels([OLD, NEW]);
  tsDown();
  nrDue();
  w(stage(), ''); // a file where the staging directory goes
  assert.deepEqual([run('reboot-window').code, acts(), fs.existsSync(kept()), queued()], [1, [], false, []]);
  assert.equal(hc().at(-1), `${URL}/fail reboot-window: cannot write in ${stage()}: no reboot into the kept kernel`);
});

test('window (G36): a failed reboot into the kept kernel drops only its own alert; sent already, the failure follows it', () => {
  const setup = () => { kernels([OLD, NEW]); tsDown(); nrDue(); w(f('act-fail')); };
  const other = () => [r(`${ST}/alerts-pending/100.boot-1.1.kept`), join(stage(), '1')]; // another run's (pid 1), queued and staged
  const fail = new RegExp(`^${esc(URL)}/fail reboot-window: the reboot \\(kept kernel ${OLD}\\) failed: .*systemctl reboot failed`);
  setup();
  const a = run('reboot-window');
  assert.equal(a.code, 1, a.out);
  assert.deepEqual([hc().length, hc()[1], queued(), staged()], [3, keptSent(TS_DOWN), [], []]);
  assert.match(hc()[2], fail);
  fresh();
  setup();
  for (const o of other()) w(o, 'reboot-window: the other run\n');
  w(f('curl-fail')); // not sent: dropped from the queue, never sent after
  assert.equal(run('reboot-window').code, 1);
  assert.deepEqual([queued().filter((q) => /rebooting into/.test(q)), other().map((o) => fs.existsSync(o)), staged()], [[], [true, true], ['1']]);
  for (const o of other()) fs.rmSync(o);
  fs.rmSync(f('curl-fail'));
  w(r('proc/sys/kernel/random/boot_id'), 'boot-2\n'); // a later boot's boot-check sends the queue
  w(f('sd/myapp-app.service.state'), 'active\n');
  run('boot-check');
  assert.deepEqual([hc().some((l) => /rebooting into/.test(l)), queued()], [false, []]);
  assert.match(hc().join('\n'), new RegExp(fail.source.slice(1), 'm'));
});

test('window: no plain reboot while a one-shot next_entry is set: an alert once a day, the apps left running', () => {
  nrDue();
  w(env(), `saved_entry=${id(OLD)}\nnext_entry=${id(OLD)}\n`);
  assert.equal(run('reboot-window').code, 1);
  assert.match(run('reboot-window').out, /\(alerted today\)\n$/);
  assert.deepEqual([acts(), hc()], [[], [`${URL}/fail reboot-window: a reboot is needed (services run old libraries: ${NRS}) but GRUB's one-shot next_entry is set (${id(OLD)}): no reboot`]]);
});

test('window: a trial is not armed after 05:30 unless --now', () => {
  kernels([OLD, NEW]);
  at('05:45');
  const a = run('reboot-window');
  assert.equal(a.code, 75);
  assert.match(a.out, /too late for a trial today \(after 05:30\)/);
  assert.deepEqual(acts(), []);
  assert.match(run('reboot-window', ['--now']).out, /rebooting \(trial kernel/);
});

test('window: a reboot that fails after arming disarms the trial and alerts', () => {
  kernels([OLD, NEW]);
  w(f('act-fail'));
  const a = run('reboot-window');
  assert.equal(a.code, 1);
  assert.match(log(), /grub-reboot/);
  assert.equal(fs.existsSync(trial()), false);
  assert.doesNotMatch(read(env()), /next_entry/);
  assert.match(hc()[0], new RegExp(`/fail reboot-window: the reboot \\(trial kernel ${NEW}\\) failed: .*systemctl reboot failed`));
});

test('a trial armed in this boot that never rebooted is disarmed, never judged or marked bad', () => {
  kernels([OLD, NEW]);
  w(trial(), `${NEW} ${id(NEW)} boot-1 1\n`);
  w(env(), `saved_entry=${id(OLD)}\nnext_entry=${id(NEW)}\n`);
  assert.match(run('reboot-window').out, new RegExp(`the trial of kernel ${NEW} never rebooted: disarmed`));
  assert.deepEqual(run('boot-check'), { code: 0, out: `boot-check: the trial of kernel ${NEW} was armed in this boot: nothing to judge\n` });
  assert.equal(fs.existsSync(bad()), false);
});

test('window: busy while an earlier boot\'s trial waits for boot-check', () => {
  kernels([OLD, NEW]);
  w(trial(), `${NEW} ${id(NEW)} boot-0 1\n`);
  const a = run('reboot-window');
  assert.equal(a.code, 75);
  assert.match(a.out, new RegExp(`boot-check has not judged the trial of kernel ${NEW} yet`));
  assert.equal(read(trial()), `${NEW} ${id(NEW)} boot-0 1\n`);
});

// Each way a needed reboot does not happen counts the days (W37: alert on the third), with no ping:
// [case, setup, exit code, the need named, the reason].
const MISSED = [
  ['box-stop gave up', () => w(f('sd/myapp-daily.service.state'), 'active\n'), 75, 'a package asked for a reboot', 'box-stop: FAIL: jobs still run: nothing was shut down'],
  ['apt is busy', () => w(f('sd/apt-daily.service.state'), 'active\n'), 75, 'a package asked for a reboot', 'apt-daily.service is running'],
  ['the trial waits for boot-check', () => w(trial(), `${NEW} ${id(NEW)} boot-0 1\n`), 75, '', 'boot-check has not judged the trial'],
  ['a trial is too late', () => kernels([OLD, NEW]), 75, `kernel ${NEW} is installed, ${OLD} runs`, 'too late for a trial'],
  ['observe mode', () => conf('BOX_WINDOW_DRY_RUN=1'), 0, 'a package asked for a reboot', `observe mode (BOX_WINDOW_DRY_RUN=1): would reboot (default kernel ${OLD})`],
];
for (const [name, setup, code, need, why] of MISSED) {
  test(`window: missed 3 days (${name}) alerts once, counted at or after 06:00 only`, () => {
    w(r('run/reboot-required'));
    setup();
    w(r(`${ST}/due-since`), '2026-11-29\n');
    at('06:00', '2026-11-30');
    run('reboot-window');
    at('05:45');
    run('reboot-window');
    assert.deepEqual(hc(), []);
    at('06:00');
    assert.equal(run('reboot-window').code, code);
    assert.match(run('reboot-window').out, /\(alerted today\)\n$/);
    assert.deepEqual(hc(), [`${URL}/fail reboot-window: a needed reboot has waited 3 days${need && ` (${need})`}: ${why}`]);
  });
}

test('window: missed days are calendar days across a DST change', () => {
  w(r('run/reboot-required'));
  conf('BOX_WINDOW_DRY_RUN=1');
  w(r(`${ST}/due-since`), '2026-03-07\n');
  at('10:00', '2026-03-09'); // 06:00 in New York, the day after the clocks went forward
  run('reboot-window', [], { TZ: 'America/New_York' });
  assert.deepEqual(hc(), [`${URL}/fail reboot-window: a needed reboot has waited 3 days (a package asked for a reboot): observe mode (BOX_WINDOW_DRY_RUN=1): would reboot (default kernel ${OLD})`]);
});

test('an alert stays queued until healthchecks takes it; no success ping meanwhile', () => {
  kernels([OLD, NEW]);
  w(f('probe-fs'), 'btrfs\n');
  w(f('curl-fail'));
  assert.match(run('reboot-window').out, /alert queued/);
  const outbox = r(`${ST}/alerts-pending`);
  assert.equal(fs.readdirSync(outbox).length, 1);
  kernels([OLD]);
  assert.equal(run('reboot-window').out, 'reboot-window: queued alerts not sent yet\nreboot-window: nothing to do\n');
  assert.doesNotMatch(log(), /--data-raw/);
  fs.rmSync(f('curl-fail'));
  run('reboot-window');
  assert.deepEqual(hc().map((l) => l.split(' ')[0]), [`${URL}/fail`, URL]);
  assert.equal(fs.readdirSync(outbox).length, 0);
});

test('an alert that cannot be queued (a full disk) is sent once at once, else says so', () => {
  w(r(`${ST}/alerts-pending`)); // a file: the queue folder cannot be made
  w(f('ts-status'), '{}\n');
  w(f('curl-fail'));
  assert.match(run('boot-check').out, /alert not sent: healthchecks did not answer and .* cannot be written/);
  fs.rmSync(f('curl-fail'));
  assert.equal(run('boot-check').code, 1);
  assert.deepEqual(hc(), [`${URL}/fail boot-check: after boot: Tailscale is not running`]);
});

// needrestart (Q1, G31): after dpkg ran in this boot, a listed service makes a reboot needed (same path as a
// package asking); an unknown alerts, no reboot for it.
const NR = 'NEEDRESTART-VER: 3.6\nNEEDRESTART-KSTA: 1\nNEEDRESTART-SVC: foo.service\nNEEDRESTART-SVC: bar.service\n';
const nrDue = () => { fs.utimesSync(r('var/lib/dpkg/status'), 2000, 2000); w(f('needrestart'), NR); };
test('window: needrestart listing services after dpkg ran reboots through box-stop to the default kernel; an empty list does not', () => {
  nrDue();
  w(f('needrestart'), 'NEEDRESTART-VER: 3.6\nNEEDRESTART-KSTA: 1\n');
  assert.deepEqual([run('reboot-window'), hc(), acts()], [{ code: 0, out: 'reboot-window: nothing to do\n' }, [`${URL} nothing to do (kernel ${OLD})`], []]);
  nrDue();
  const a = run('reboot-window');
  assert.equal(a.code, 0, a.out);
  assert.match(a.out, /reboot needed \(services run old libraries: foo.service bar.service\): stopping the apps[\s\S]*rebooting \(default kernel\)/);
  assert.match(log(), /needrestart -b -r l/);
  assert.doesNotMatch(log(), /systemctl restart|grub-reboot/);
  assert.deepEqual([acts().at(-1), read(r(`${ST}/due-since`))], ['systemctl reboot', '2026-12-01\n']);
  fresh(); // after the reboot dpkg's status is older than the boot: needrestart is not asked
  w(f('needrestart'), NR);
  assert.deepEqual(run('reboot-window'), { code: 0, out: 'reboot-window: nothing to do\n' });
  assert.doesNotMatch(log(), /needrestart/);
});

const NRUNKNOWN = [
  ['needrestart fails', () => w(f('nr-fail')), 'needrestart -b failed or ran over 5 min'],
  ['needrestart is missing', () => fs.rmSync(join(BIN, 'needrestart')), 'needrestart is not installed'],
  ['the boot time is unreadable', () => w(r('proc/stat'), 'cpu 1 2 3\n'), 'cannot read the boot time or dpkg\'s status'],
  ['dpkg\'s status is unreadable', () => fs.rmSync(r('var/lib/dpkg/status')), 'cannot read the boot time or dpkg\'s status'],
];
for (const [name, setup, why] of NRUNKNOWN) {
  test(`window: ${name} is unknown: an alert once a day, no ping, no reboot for it; another reason still reboots`, () => {
    nrDue();
    w(r(`${ST}/due-since`), '2026-11-30\n');
    setup();
    const a = run('reboot-window');
    assert.equal(a.code, 1, a.out);
    assert.deepEqual([hc(), acts(), read(r(`${ST}/due-since`))],
      [[`${URL}/fail reboot-window: cannot tell whether services run old libraries (${why}): no reboot for them`], [], '2026-11-30\n']);
    assert.match(run('reboot-window').out, /\(alerted today\)\n$/);
    w(r('run/reboot-required'));
    assert.equal(run('reboot-window').code, 0);
    assert.equal(acts().at(-1), 'systemctl reboot');
  });
}

test('window: a needrestart that hangs is unknown after 5 min; a newer kernel still boots on trial', () => {
  nrDue();
  w(f('nr-slow'));
  kernels([OLD, NEW]);
  assert.equal(run('reboot-window').code, 0);
  assert.deepEqual([hc(), acts().slice(-2), /needrestart hung/.test(log())], [[`${URL}/fail reboot-window: cannot tell whether services run old libraries (needrestart -b failed or ran over 5 min): no reboot for them`], [`grub-reboot ${id(NEW)}`, 'systemctl reboot'], false]);
});

test('window: before boot-check has copied this boot\'s snapshot, no snapshot and no reboot (exit 75)', () => {
  fs.rmSync(r('run/selfhost-box/judge'), { recursive: true });
  w(r('proc/stat'), `cpu 1 2 3\nbtime ${Number(read(f('clock')).trim()) - 600}\n`); // up 10 minutes
  w(r(`${ST}/apps.snap`), 'myapp-app.service\nother-app.service\n');
  w(r('run/reboot-required'));
  const a = run('reboot-window');
  assert.equal(a.code, 75, a.out);
  assert.match(a.out, /busy: boot-check has not started on this boot/);
  assert.equal(fs.readFileSync(r(`${ST}/apps.snap`), 'utf8'), 'myapp-app.service\nother-app.service\n');
  assert.ok(!acts().includes('systemctl reboot'));
});

test('window: up over 30 min with no boot-check copy alerts once, no snapshot and no reboot', () => {
  fs.rmSync(r('run/selfhost-box/judge'), { recursive: true });
  w(r('run/reboot-required'));
  const a = run('reboot-window');
  assert.equal(a.code, 1, a.out);
  assert.deepEqual(hc(), [`${URL}/fail reboot-window: boot-check has not copied its snapshot on this boot (not run, or failed: journalctl -u boot-check): no snapshot, no reboot`]);
  assert.ok(!acts().includes('systemctl reboot'));
});

test('window: --check fails when needrestart is not installed', () => {
  fs.rmSync(join(BIN, 'needrestart'));
  assert.deepEqual(run('reboot-window', ['--check']), { code: 1, out: 'reboot-window: FAIL: needrestart is not installed (sudo apt install needrestart)\n' });
});

test('window: observe mode (BOX_WINDOW_DRY_RUN=1) reports a needrestart reboot, never pings, alerts on day 3; 0 or no line reboots', () => {
  conf('BOX_WINDOW_DRY_RUN=1');
  nrDue();
  const msg = `reboot-window: would reboot (default kernel ${OLD}): services run old libraries: foo.service bar.service\n`;
  for (const d of ['2026-11-29', '2026-11-30']) { at('06:00', d); assert.deepEqual(run('reboot-window'), { code: 0, out: msg }); }
  assert.deepEqual([hc(), acts()], [[], []]);
  at('06:00', '2026-12-01');
  assert.deepEqual(run('reboot-window'), { code: 0, out: `${msg}reboot-window: FAIL: a needed reboot has waited 3 days (services run old libraries: foo.service bar.service): observe mode (BOX_WINDOW_DRY_RUN=1): would reboot (default kernel ${OLD})\n` });
  assert.deepEqual([hc().length, acts()], [1, []]);
  for (const c of ['BOX_WINDOW_DRY_RUN=0', '']) {
    conf(c);
    at('04:30');
    assert.equal(run('reboot-window').code, 0);
    assert.equal(acts().at(-1), 'systemctl reboot', c);
    fs.rmSync(f('log'));
  }
});

test('window: a BOX_WINDOW_DRY_RUN other than 0 or 1 fails closed: no reboot, an alert, --check FAIL', () => {
  for (const v of ['yes', '']) { // an empty value is not "no line"
    fresh();
    w(r('run/reboot-required'));
    conf(`BOX_WINDOW_DRY_RUN=${v}`);
    const fail = `BOX_WINDOW_DRY_RUN=${v} in ${r('etc/selfhost-box/box.conf')} is neither 0 (reboots) nor 1 (only reports): no reboot`;
    assert.deepEqual(run('reboot-window'), { code: 1, out: `reboot-window: FAIL: ${fail}\n` });
    assert.deepEqual([hc(), acts()], [[`${URL}/fail reboot-window: ${fail}`], []]);
    assert.deepEqual(run('reboot-window', ['--check']), { code: 1, out: `reboot-window: FAIL: ${fail}\n` });
  }
});

test('window: box-stop\'s refusal reaches the alert body', () => {
  w(r('etc/systemd/system/other.service'));
  assert.equal(run('reboot-window').code, 1);
  assert.deepEqual(hc(), [`${URL}/fail reboot-window: cannot stop the apps safely, no reboot: other.service is not in selfhost-apps.target: sudo systemctl enable other.service && sudo systemctl add-wants selfhost-apps.target other.service (or list it in /etc/selfhost-box/not-apps)`]);
});

test('window: --dry-run and BOX_WINDOW_DRY_RUN=1 report the reboot and change nothing', () => {
  kernels([OLD, NEW]);
  const msg = `reboot-window: would reboot (trial kernel ${NEW}): kernel ${NEW} is installed, ${OLD} runs\n`;
  assert.deepEqual(run('reboot-window', ['--dry-run'], { FAKE_UID: '1000' }), { code: 0, out: msg });
  assert.deepEqual(hc(), []);
  assert.equal(fs.existsSync(r(`${ST}/due-since`)), false);
  conf('BOX_WINDOW_DRY_RUN=1');
  assert.deepEqual(run('reboot-window'), { code: 0, out: msg });
  assert.deepEqual(hc(), []); // no ping while a reboot is due (missed 3 days: an alert)
  assert.deepEqual(acts(), []);
  assert.equal(fs.existsSync(trial()), false);
});

test('a missing config or an empty healthchecks URL fails closed', () => {
  fs.rmSync(r('etc/selfhost-box/box.conf'));
  for (const s of ['reboot-window', 'boot-check']) assert.match(run(s).out, /FAIL: cannot read .*box.conf/);
  w(r('etc/selfhost-box/box.conf'), 'BOX_HC_UPDATES_URL=\n');
  for (const s of ['reboot-window', 'boot-check']) assert.equal(run(s).code, 1);
  assert.match(run('reboot-window').out, /BOX_HC_UPDATES_URL is empty/);
  assert.deepEqual(acts(), []);
});

// boot-check
const trialBoot = () => { kernels([OLD, NEW], NEW); w(trial(), `${NEW} ${id(NEW)} boot-0 1\n`); };
const committed = () => new RegExp(`saved_entry=${esc(id(NEW))}`).test(read(env()));

test('boot-check commits a trial kernel that passes', () => {
  trialBoot();
  assert.deepEqual(run('boot-check'), { code: 0, out: `boot-check: OK: kernel ${NEW} committed\nboot-check: OK\n` });
  assert.ok(committed());
  assert.equal(fs.existsSync(trial()), false);
  assert.equal(fs.existsSync(bad()), false);
});

test('boot-check marks a trial kernel that did not boot bad', () => {
  trialBoot();
  w(f('uname'), `${OLD}\n`);
  const a = run('boot-check');
  assert.equal(a.code, 1);
  assert.match(a.out, new RegExp(`^boot-check: FAIL: kernel ${NEW} did not pass its boot \\(panic, hang, emergency or rescue mode, or no verdict in 25 min; GRUB fell back to ${OLD}\\): marked bad$`, 'm'));
  assert.equal(read(bad()), `${NEW}\n`);
  assert.equal(fs.existsSync(trial()), false);
  assert.equal(committed(), false);
});

test('boot-check: an app not answering marks the trial kernel bad and reboots to the committed one; a busy reboot back alerts', () => {
  trialBoot();
  w(f('http-code'), '000\n');
  w(f('failed'), 'x.service loaded failed failed X\n');
  const a = run('boot-check');
  assert.equal(a.code, 1);
  assert.match(a.out, new RegExp(`kernel ${NEW} failed the check after boot, marked bad; back to the committed kernel now: http://127.0.0.1:3000 does not answer \\(HTTP 000\\)`));
  assert.match(a.out, /rebooting \(default kernel\)/);
  assert.equal(read(bad()), `${NEW}\n`);
  assert.equal(acts().at(-1), 'systemctl reboot');
  assert.equal(committed(), false);
  assert.equal(read(r(`${ST}/failed.snap`)), '');
  assert.equal(Number(read(f('clock'))), Date.parse('2026-12-01T04:30:00Z') / 1000 + 15 * 30);
  fresh();
  trialBoot();
  w(f('http-code'), '000\n');
  w(f('sd/apt-daily.service.state'), 'active\n');
  assert.match(run('boot-check').out, /the reboot back to the committed kernel did not happen \(exit 75\)/);
});

const CHECKS = [
  ['Tailscale not running', () => w(f('ts-status'), '{"BackendState": "Stopped"}\n'), /Tailscale is not running/],
  ['the Serve config changed', () => w(f('serve.json'), SERVE.replace('3000', '3001')), /Serve config is not the one from before/],
  ['the Serve config unreadable', () => w(f('serve-fail')), /cannot read the Tailscale Serve config/],
  ['no snapshot', () => fs.rmSync(r(`${ST}/apps.snap`)), /no snapshot from before the reboot/],
  ['an app not active', () => w(f('sd/myapp-app.service.state'), 'inactive\n'), /myapp-app.service is not active/],
  ['a system unit newly failed', () => w(f('failed'), 'foo.service loaded failed failed Foo\n'), /: foo.service failed/],
  ['a target answering 500', () => w(f('http-code'), '500\n'), /does not answer \(HTTP 500\)/],
];
for (const [name, setup, re] of CHECKS) {
  test(`boot-check: ${name} alone keeps the trial kernel from being committed`, () => {
    trialBoot();
    setup();
    const a = run('boot-check');
    assert.equal(a.code, 1);
    assert.match(a.out, re);
    assert.equal(read(bad()), `${NEW}\n`);
    assert.equal(committed(), false);
  });
}

test('boot-check judges by the snapshot from its start when a window run retakes it during the polls', () => {
  w(f('sd/myapp-app.service.state'), 'inactive\n');
  exe(f('on-sleep'), `: >"$BOX_ROOT/${ST}/apps.snap"`);
  const a = run('boot-check');
  assert.deepEqual([a.code, hc()], [1, [`${URL}/fail boot-check: after boot: myapp-app.service is not active`]], a.out);
});

test('boot-check checks only the Serve targets that answered at the snapshot', () => {
  w(f('http-code'), '000\n');
  assert.equal(run('reboot-window').code, 0);
  assert.equal(read(r(`${ST}/targets.snap`)), '');
  trialBoot();
  assert.equal(run('boot-check').code, 0);
  assert.ok(committed());
});

test('boot-check: a job failing during the check alerts and the kernel is still committed', () => {
  trialBoot();
  w(f('failed'), 'myapp-daily.service loaded failed failed Daily\n');
  const a = run('boot-check');
  assert.equal(a.code, 1);
  assert.match(a.out, /OK: kernel .* committed[\s\S]*FAIL: after boot: myapp-daily.service failed/);
  assert.ok(committed());
  assert.equal(fs.existsSync(bad()), false);
});

test('boot-check: a commit that does not read back alerts and marks nothing bad', () => {
  trialBoot();
  w(f('grub-noop'));
  const a = run('boot-check');
  assert.equal(a.code, 1);
  assert.match(a.out, /kernel 6.8.0-51-generic passed but grub-set-default did not save it/);
  assert.equal(fs.existsSync(bad()), false);
  assert.equal(fs.existsSync(trial()), false);
});

test('boot-check without a trial: commits the running kernel when saved_entry is unknown, else alerts', () => {
  w(env(), '');
  assert.deepEqual(run('boot-check'), { code: 0, out: `boot-check: OK: kernel ${OLD} committed\nboot-check: OK\n` });
  assert.equal(read(env()), `saved_entry=${id(OLD)}\n`);
  kernels([OLD, NEW]);
  w(env(), `saved_entry=${id(NEW)}\n`);
  assert.match(run('boot-check').out, new RegExp(`kernel ${OLD} runs but GRUB's default is ${NEW}`));
  fresh();
  w(env(), `saved_entry=${id(OLD)}\nnext_entry=${id(OLD)}\n`);
  assert.match(run('boot-check').out, /next_entry was still set after boot/);
  assert.equal(read(env()), `saved_entry=${id(OLD)}\n`);
  fresh();
  w(f('ts-status'), '{}\n');
  const a = run('boot-check');
  assert.equal(a.code, 1);
  assert.match(a.out, /FAIL: after boot: Tailscale is not running/);
  assert.deepEqual(acts(), []);
  assert.equal(fs.existsSync(bad()), false);
  for (const setup of [() => { kernels([OLD, NEW]); w(bad(), `${OLD}\n`); }, () => w(f('sd/myapp-app.service.state'), 'inactive\n')]) {
    fresh();
    w(env(), '');
    setup();
    const b = run('boot-check');
    assert.equal(b.code, 1);
    assert.match(b.out, new RegExp(`kernel ${OLD} is marked bad or failed the check: nothing committed \\(on a good kernel: sudo boot-check --commit-running\\)`));
    assert.equal(read(env()), '');
  }
});

test('boot-check --commit-running refuses a kernel marked bad and a trial waiting for its verdict', () => {
  for (const setup of [() => { kernels([OLD, NEW]); w(bad(), `${OLD}\n`); }, () => w(trial(), `${NEW} ${id(NEW)} boot-0 1\n`)]) {
    fresh();
    setup();
    assert.deepEqual([run('boot-check', ['--commit-running']), acts()], [{ code: 1, out: `boot-check: FAIL: not committed: kernel ${OLD} is in ${bad()}, or the trial in ${trial()} waits for its verdict\n` }, []]);
  }
});

test('boot-check --fallback reboots only a trial kernel armed in an earlier boot; emergency, rescue and the deadline run it', () => {
  for (const [file, running, acted] of [[`${NEW} ${id(NEW)} boot-0 1`, NEW, ['systemctl reboot --force']],
    [`${NEW} ${id(NEW)} boot-1 1`, NEW, []], [`${NEW} ${id(NEW)} boot-0 1`, OLD, []], ['', NEW, []]]) {
    fresh();
    kernels([OLD, NEW], running);
    if (file) w(trial(), `${file}\n`);
    fs.rmSync(r('etc/selfhost-box/box.conf')); // read only after --fallback
    const o = run('boot-check', ['--fallback']).out; // silent when it does nothing, a missing trial file too
    assert.deepEqual([acts(), o === ''], [acted, acted.length === 0], `${file} on ${running}: ${o}`);
  }
  for (const u of ['trial-fallback.conf', 'trial-deadline.service']) assert.match(read(join(BOX, u)), /^Exec(StartPre=-|Start=)\/usr\/local\/sbin\/boot-check --fallback$/m, u);
  assert.match(read(join(BOX, 'trial-deadline.service')), /^ConditionPathExists=\/var\/lib\/selfhost-box\/trial$/m);
  assert.match(read(join(BOX, 'trial-deadline.timer')), /^OnBootSec=25min$/m);
});

test('boot-check: an unreadable trial file is removed and alerted, nothing marked', () => {
  w(trial(), 'garbage\n');
  const a = run('boot-check');
  assert.equal(a.code, 1);
  assert.match(a.out, /the trial file is unreadable: removed, no kernel judged/);
  assert.equal(fs.existsSync(trial()), false);
  assert.equal(fs.existsSync(bad()), false);
});

// install.sh
const INSTALL = join(BOX, 'install.sh');
const INSTALLED = ['etc/systemd/system/reboot-window.timer', 'etc/systemd/system/selfhost-apps.target', 'etc/default/grub.d/99-selfhost-box.cfg',
  'etc/systemd/system.conf.d/50-selfhost-watchdog.conf', 'etc/needrestart/conf.d/50-selfhost-box.conf', 'usr/local/lib/selfhost-box/box-common.sh',
  'etc/systemd/system/selfhost-watchdog.service', 'etc/systemd/system/trial-deadline.timer', 'etc/systemd/system/emergency.service.d/50-selfhost-box.conf',
  'etc/systemd/system/rescue.service.d/50-selfhost-box.conf', 'usr/local/sbin/boot-check'];
const ENABLED = 'reboot-window.timer boot-check.timer trial-deadline.timer selfhost-watchdog.service';

test('install keeps box.conf, installs and enables, commits the running kernel and takes the snapshot', () => {
  const conf0 = read(r('etc/selfhost-box/box.conf'));
  w(env(), '');
  fs.rmSync(r(`${ST}/apps.snap`));
  const a = run(INSTALL);
  assert.equal(a.code, 0, a.out);
  assert.match(a.out, /install: OK\. Reboot once/);
  assert.equal(read(r('etc/selfhost-box/box.conf')), conf0);
  for (const p of INSTALLED) assert.ok(fs.existsSync(r(p)), p);
  assert.equal(fs.readlinkSync(r('usr/local/sbin/box-stop')), r('usr/local/lib/selfhost-box/box-stop.sh'));
  assert.match(read(r('etc/systemd/system/selfhost-watchdog.service')), // by name, before sysinit: past the module blacklist
    /^DefaultDependencies=no\nBefore=sysinit.target\n[\s\S]*^EnvironmentFile=\/etc\/selfhost-box\/box.conf\nExecStart=\/sbin\/modprobe \$\{BOX_WATCHDOG_MODULE\}\n[\s\S]*^WantedBy=sysinit.target$/m);
  assert.match(log(), new RegExp(`systemctl daemon-reload[\\s\\S]*update-grub[\\s\\S]*systemctl enable ${ENABLED}\nsystemctl start reboot-window.timer`));
  assert.ok(hc().includes(`${URL}/log install`));
  assert.equal(run('box-stop', ['--check']).code, 0); // the installed units are not apps
  assert.equal(read(env()), `saved_entry=${id(OLD)}\n`);
  assert.equal(read(r(`${ST}/apps.snap`)), 'myapp-app.service\n');
});

test('install writes box.conf from the example and fails closed until the URL is set; --dry-run changes nothing', () => {
  fs.rmSync(r('etc/selfhost-box/box.conf'));
  const d0 = run(INSTALL, ['--dry-run']); // a fresh box: it reads the example, and says a real run would stop
  assert.equal(d0.code, 1, d0.out);
  assert.match(d0.out, /would run: update-grub[\s\S]*a real run stops before installing anything until BOX_HC_UPDATES_URL is set/);
  assert.match(d0.out, /would run: install -D -m 0600 \S*box.conf.example \S*\/etc\/selfhost-box\/box.conf\n[\s\S]*would run: update-grub/);
  assert.equal(fs.existsSync(r('etc/selfhost-box/box.conf')), false);
  const a = run(INSTALL);
  assert.equal(a.code, 1);
  assert.match(a.out, /BOX_HC_UPDATES_URL is empty/);
  assert.equal(read(r('etc/selfhost-box/box.conf')), read(join(BOX, 'box.conf.example')));
  assert.match(read(join(BOX, 'box.conf.example')), /^BOX_WINDOW_DRY_RUN=1$/m); // the first week only reports (G31)
  assert.equal(fs.statSync(r('etc/selfhost-box/box.conf')).mode & 0o777, 0o600);
  conf();
  const d = run(INSTALL, ['--dry-run']);
  assert.equal(d.code, 0, d.out);
  assert.match(d.out, /would run: update-grub/);
  assert.equal(fs.existsSync(r('usr/local')), false);
  assert.doesNotMatch(log(), /daemon-reload|update-grub|enable|tmpfiles|systemctl (start|stop)/);
});

test('install and --check fail closed when healthchecks does not take a ping', () => {
  for (const code of ['404', '301']) {
    w(f('hc-code'), `${code}\n`);
    assert.match(run('reboot-window', ['--check']).out, new RegExp(`FAIL: healthchecks answered HTTP ${code} at ${esc(URL)}/log`));
  }
  w(f('curl-fail'));
  const a = run(INSTALL);
  assert.equal(a.code, 1);
  assert.match(a.out, /install: FAIL: healthchecks answered HTTP none/);
  assert.equal(fs.existsSync(r('usr/local')), false);
});

test('install refuses while a trial waits or apt is busy', () => {
  w(trial(), `${NEW} ${id(NEW)} boot-0 1\n`);
  assert.match(run(INSTALL).out, /a trial kernel waits for boot-check/);
  fs.rmSync(trial());
  w(f('sd/apt-daily.service.state'), 'active\n');
  assert.equal(run(INSTALL).code, 75);
  assert.equal(fs.existsSync(r('usr/local')), false);
});

test('uninstall refuses while a kernel marked bad is installed, then removes the box files and keeps conf and state', () => {
  assert.equal(run(INSTALL).code, 0);
  kernels([OLD, NEW]);
  w(bad(), `${NEW}\n`);
  const a = run(INSTALL, ['--uninstall']);
  assert.equal(a.code, 1);
  assert.match(a.out, new RegExp(`kernel ${NEW} is marked bad and still installed\\. First: sudo apt purge linux-image-${NEW}$`, 'm'));
  // newer kernels: the image is in linux-image-unsigned-<v>; every installed package of the version is named
  const st = r('var/lib/dpkg/status');
  const keep = fs.readFileSync(st, 'utf8');
  const pkg = (n, s = 'install ok installed') => `Package: ${n}\nStatus: ${s}\nVersion: 1\n\n`;
  fs.writeFileSync(st, keep + pkg(`linux-image-unsigned-${NEW}`) + pkg(`linux-modules-${NEW}`, 'hold ok installed') +
    pkg(`linux-image-${NEW}`, 'deinstall ok config-files') + pkg(`linux-modules-${NEW}x`));
  const c = run(INSTALL, ['--uninstall']);
  assert.equal(c.code, 1);
  assert.match(c.out, new RegExp(`First: sudo apt purge linux-image-unsigned-${NEW} linux-modules-${NEW}$`, 'm'));
  fs.writeFileSync(st, keep);
  assert.ok(fs.existsSync(r(INSTALLED[0])));
  kernels([OLD]);
  const b = run(INSTALL, ['--uninstall']);
  assert.equal(b.code, 0, b.out);
  assert.match(b.out, /install: OK: uninstalled \(kept/);
  for (const p of INSTALLED) assert.equal(fs.existsSync(r(p)), false, p);
  assert.equal(fs.existsSync(r('usr/local/lib/selfhost-box')), false);
  assert.ok(fs.existsSync(r('etc/selfhost-box/box.conf')) && fs.existsSync(bad()));
  assert.ok(log().includes(`systemctl disable --now ${ENABLED}`));
});
