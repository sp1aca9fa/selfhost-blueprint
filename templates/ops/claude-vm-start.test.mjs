// W195: `sudo claude-vm start` (claude-vm.sh) and its worker (claude-vm-guard.sh start-vm), on a fake root. Fakes:
// systemctl ($FAKE/guard), virsh ($FAKE/vmstate, its start as the qemu hook allows it), systemd-run (the command in a
// session of its own, its output as the unit's journal, ExecStopPost however it ended), journalctl, logger, curl, id,
// getent, sleep. mv, sync and stat are the real ones behind a wrapper. Each fake counts a step before and after its
// work, and $FAKE/kill-at kills the worker (SIGKILL) at that step. Real: python3, flock, timeout, the guard's trip-kind.
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import { spawn, spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const VM = join(dirname(fileURLToPath(import.meta.url)), 'claude-vm');
const ST = 'var/lib/selfhost-box', RN = 'run/selfhost-box', REC = 'var/log/claude-vm-guard/record.jsonl';
const TRIP = `${ST}/claude-vm-guard.tripped`;
let T, ROOT, FAKE, BIN;
const r = (p) => join(ROOT, p), f = (p) => join(FAKE, p);
const read = (p) => (fs.existsSync(p) ? fs.readFileSync(p, 'utf8') : '');
const w = (p, s = '') => { fs.mkdirSync(dirname(p), { recursive: true }); fs.writeFileSync(p, s); };
const exe = (p, body) => { w(p, `#!/bin/bash\n${body}\n`); fs.chmodSync(p, 0o755); };
const log = () => read(f('log')).split('\n').filter(Boolean);
const trip = (o = {}) => JSON.stringify({ time: 1, why: 'no word from the VM for 17 s (the guard stream stopped)', rebuild: false, kind: 'silence', ...o }) + '\n';
const OTHER = trip({ why: 'the sign-in read by /usr/bin/cat', rebuild: true, kind: 'other' });
const kept = () => fs.readdirSync(r(ST)).filter((x) => x.startsWith('claude-vm-guard.started-'));
const guard = () => read(f('guard')).trim(), vm = () => read(f('vmstate')).trim();

// step: one count before and one after a fake's work; at $FAKE/kill-at the worker dies there (before: nothing done)
const STEP = `step() { [ -f "$FAKE/worker" ] || return 0; n=$(($(cat "$FAKE/steps" 2>/dev/null || echo 0) + 1)); echo $n >"$FAKE/steps"
  [ "$n" != "$(cat "$FAKE/kill-at" 2>/dev/null)" ] || { echo "KILL $n $1 $(basename "$0") $ARGS" >>"$FAKE/log"; kill -9 "$(cat "$FAKE/worker")"; exit 1; }; }
ARGS="$*"; step before
`;
const real = (c) => `${STEP}[ ! -f "$FAKE/${c}-fail" ] || exit 1; /usr/bin/${c} "$@"; rc=$?; step after; exit $rc`;
const FAKES = {
  id: 'case "${1:-}" in -un) cat "$FAKE/user" ;; *) echo 0 ;; esac',
  getent: '[ "$2" = owner ] && echo "owner:x:1000:1000::/home/owner:/bin/bash"',
  sleep: `${STEP}[ ! -f "$FAKE/on-sleep" ] || . "$FAKE/on-sleep"; exit 0`, logger: `${STEP}echo "logger $*" >>"$FAKE/log"`,
  curl: `${STEP}echo "curl $*" >>"$FAKE/log"; [ ! -f "$FAKE/hc-down" ] || exit 7; step after`,
  mv: real('mv'), sync: real('sync'), stat: real('stat'),
  systemctl: `case "$*" in *claude-vm-start.service*) [ -d "$FAKE/unit" ] && { echo active; exit 0; }; echo inactive; exit 3 ;; esac
${STEP}case "$1" in
  is-active) [ "$(cat "$FAKE/guard")" = active ]; rc=$?; step after; exit $rc ;;
  stop) echo "systemctl $*" >>"$FAKE/log"; [ ! -f "$FAKE/stop-fail" ] || exit 1; [ ! -f "$FAKE/on-stop" ] || . "$FAKE/on-stop"; echo inactive >"$FAKE/guard" ;;
  start) echo "systemctl $*" >>"$FAKE/log"; [ ! -f "$FAKE/start-fail" ] || exit 1; echo active >"$FAKE/guard"; [ ! -f "$FAKE/start-dies" ] || echo failed >"$FAKE/guard" ;;
  *) exit 1 ;;
esac; step after`,
  virsh: `[ "$1" != -c ] || shift 2
${STEP}case "$1" in
  domstate) [ ! -f "$FAKE/no-libvirt" ] || exit 1; cat "$FAKE/vmstate" ;;
  destroy) echo "virsh $*" >>"$FAKE/log"; [ ! -f "$FAKE/destroy-fail" ] || exit 1; echo "shut off" >"$FAKE/vmstate" ;;
  start) t=none; [ ! -e "$BOX_ROOT/${TRIP}" ] || t=stands
    echo "virsh $* guard=$(cat "$FAKE/guard") trip=$t" >>"$FAKE/log"
    [ "$t" = none ] && [ "$(cat "$FAKE/guard")" = active ] || { echo "error: the hook refused"; exit 1; }
    [ ! -f "$FAKE/virsh-start-fail" ] || { echo "error: no memory"; exit 1; }
    echo running >"$FAKE/vmstate"
    [ -f "$FAKE/no-beat" ] || echo "{\\"t\\": \\"beat\\", \\"now\\": $(($(date +%s) + 30)), \\"seq\\": 1}" >>"$BOX_ROOT/${REC}"
    [ ! -f "$FAKE/on-start" ] || . "$FAKE/on-start"; [ ! -f "$FAKE/virsh-odd" ] || { echo "error: timed out"; exit 1; } ;;
  *) exit 1 ;;
esac; step after`,
  journalctl: `case "$1" in --sync) exit 0 ;; esac; while [ $# -gt 0 ]; do [ "$1" != -t ] || cat "$FAKE/journal.$2" 2>/dev/null; shift; done`,
  'systemd-run': `echo "systemd-run $*" >>"$FAKE/log"; post= id=
while [ $# -gt 0 ]; do case "$1" in -p) case "$2" in ExecStopPost=*) post="\${2#*=}" ;; SyslogIdentifier=*) id="\${2#*=}" ;; esac; shift 2 ;; -*) shift ;; *) break ;; esac; done
[ ! -f "$FAKE/sdrun-fail" ] || { echo "Failed to connect to bus" >&2; exit 1; }
mkdir "$FAKE/unit" 2>/dev/null || { echo "Failed to start transient service unit: Unit claude-vm-start.service was already loaded or has a fragment file." >&2; exit 1; }
export post id; setsid bash -c 'rm -f "$FAKE/steps"; bash -c '"'"'echo $$ >"$FAKE/worker"; exec "$@"'"'"' _ "$@" >"$FAKE/journal.$id" 2>&1; rc=$?
rm -f "$FAKE/worker"; [ -z "$post" ] || PATH="$(dirname "$0"):$PATH" \${post#/usr/bin/}; rmdir "$FAKE/unit"; exit $rc' "$0" "$@" </dev/null >/dev/null 2>&1 &
wait $!; rc=$?; [ $rc -lt 128 ] || rc=255; exit $rc`,
};

function fresh() {
  if (T) fs.rmSync(T, { recursive: true, force: true });
  T = fs.mkdtempSync(join(tmpdir(), 'claude-vm-start-'));
  [ROOT, FAKE, BIN] = ['root', 'fake', 'bin'].map((d) => join(T, d));
  for (const [n, body] of Object.entries(FAKES)) exe(join(BIN, n), body);
  w(r('.box-test-root'));
  w(r('etc/selfhost-box/box.conf'), 'BOX_HC_UPDATES_URL=https://hc.example/ping/x\n');
  w(r('etc/selfhost-box/claude-vm.conf'), read(join(VM, 'claude-vm.conf.example')).replace(/^OWNER_USER=.*$/m, 'OWNER_USER=owner')
    .replace(/^SIGNIN_PROXY=.*$/m, 'SIGNIN_PROXY=on').replace(/^GUARD_HC_URL=.*$/m, 'GUARD_HC_URL=https://hc.example/ping/trips'));
  w(r(`${ST}/claude-vm-web-closed`));
  w(r(`${ST}/claude-vm-guard.expect`), '{"wall": "w", "rules": 30}');
  w(r(`${ST}/claude-vm-guard.armed`));
  w(r(REC), '{"t": "beat", "now": 5, "seq": 1}\n');
  fs.mkdirSync(r(RN), { recursive: true });
  w(f('user'), 'root\n'); w(f('guard'), 'active\n'); w(f('vmstate'), 'shut off\n'); w(f('log'));
  w(r(TRIP), trip());
}
beforeEach(fresh);
afterEach(() => fs.rmSync(T, { recursive: true, force: true }));
const ENV = () => ({ PATH: `${BIN}:/usr/bin:/bin`, BOX_ROOT: ROOT, FAKE, TZ: 'UTC', LC_ALL: 'C', HOME: '/nonexistent', TMPDIR: T });
// after every run: no `virsh start` without its guard or over a trip, no VM running without a guard, `expect` as it was
function safe(msg) {
  for (const l of log().filter((x) => x.startsWith('virsh start'))) assert.match(l, /guard=active trip=none$/, `${msg}: ${l}`);
  assert.ok(vm() !== 'running' || guard() === 'active', `${msg}: the VM runs without its guard\n${log().join('\n')}`);
  assert.equal(read(r(`${ST}/claude-vm-guard.expect`)), '{"wall": "w", "rules": 30}', msg);
}
function start(msg = '') {
  const p = spawnSync('bash', [join(VM, 'claude-vm.sh'), 'start'], { encoding: 'utf8', env: ENV(), timeout: 120000 });
  safe(msg);
  return { code: p.status, out: p.stdout + p.stderr };
}
const started = () => log().filter((x) => x.startsWith('virsh start')).length;
const stateFiles = () => Object.fromEntries(fs.readdirSync(r(ST)).sort().map((x) => [x, read(r(`${ST}/${x}`))]));
// refused before anything changed: exit 1, no guard stop, no VM start, every state file as it was
function refused(why, msg) {
  const before = stateFiles(), g = guard(), v = vm();
  w(f('log'));
  const o = start(msg);
  assert.equal(o.code, 1, `${msg}: ${o.out}`);
  assert.match(o.out, why, msg);
  assert.doesNotMatch(o.out, /: OK: /, msg);
  assert.ok(!log().some((x) => /^systemctl stop|^virsh (start|destroy)/.test(x)), `${msg}: ${log().join('\n')}`);
  assert.deepEqual([stateFiles(), vm()], [before, v], msg);
  assert.equal(guard(), 'active', `${msg} (was ${g})`); // ExecStopPost
  return o.out;
}

test('W195 start: after a trip for silence one command starts the VM under its guard, the trip file kept and `expect` left as it is', () => {
  const o = start();
  assert.equal(o.code, 0, o.out);
  assert.equal(o.out.match(/: OK: /g).length, 1);
  assert.match(o.out, /OK: claude-vm runs again under its guard \(its logs were not copied/);
  const L = log(), at = (re) => L.findIndex((x) => re.test(x));
  assert.ok(at(/^systemctl stop claude-vm-guard/) >= 0 && at(/^systemctl stop/) < at(/^systemctl start claude-vm-guard/) && at(/^systemctl start/) < at(/^virsh start claude-vm /), L.join('\n'));
  assert.ok(at(/^curl .*ping\/trips$/) >= 0 && at(/^curl/) < at(/^virsh start/), 'the trips\' check is up again before the VM starts');
  assert.deepEqual([kept().length, read(r(`${ST}/${kept()[0]}`)), fs.existsSync(r(TRIP)), vm()], [1, trip(), false, 'running']);
  assert.ok(fs.existsSync(r(`${ST}/claude-vm-guard.armed`)));
  assert.match(read(r(REC)), /^\{"time":\d+,"start":"silence"\}$/m);
  // the unit: its name is the lock, its limit, its net
  const id = L[0].match(/SyslogIdentifier=(claude-vm-start-\d+-\d+) /)[1];
  assert.equal(L[0], `systemd-run --quiet --wait --collect --unit=claude-vm-start -p RuntimeMaxSec=900 -p SyslogIdentifier=${id} -p ExecStopPost=/usr/bin/systemctl start claude-vm-guard.service ${VM}/claude-vm-guard.sh start-vm`);
  // again: it runs already, nothing is touched
  w(f('log'));
  const b = start();
  assert.equal(b.code, 0, b.out);
  assert.match(b.out, /OK: claude-vm already runs under its guard/);
  assert.ok(!log().some((x) => /^systemctl stop|^virsh start/.test(x)));
});

test('W195 start: any trip but silence, or a trip file in doubt, is refused with nothing changed', () => {
  w(r(TRIP), OTHER);
  let o = refused(/leave claude-vm off: the guard stopped claude-vm, and not for silence: the sign-in read by \/usr\/bin\/cat/, 'the sign-in read');
  assert.match(o, /sudo claude-vm-guard reset --rebuild/);
  w(r(TRIP), trip({ why: '140 packets refused', kind: 'other' }));
  o = refused(/FAIL: the guard stopped claude-vm, and not for silence: 140 packets refused\. *Steps: sign out of all devices at claude\.ai, then sudo claude-vm-guard reset, then sudo claude-vm start, then sudo claude-vm signin/, 'the fence');
  // W195 fix 1 item 8: a test trip: the disk kept, no sign-out, nothing about leaving it off
  w(r(TRIP), trip({ why: "verify's test trip: the sign-in read", rebuild: true, kind: 'test' }).replace(/":/g, '": '));
  o = refused(/FAIL: the guard stopped claude-vm, and not for silence: verify's test trip: the sign-in read\. Steps: sudo claude-vm-guard reset --keep-disk, then sudo claude-vm start$/m, 'a test trip');
  assert.doesNotMatch(o, /leave claude-vm off|--rebuild|sign out/);
  for (const [m, s] of Object.entries({
    'no kind (an old guard)': trip({ kind: undefined }), 'kind test': trip({ kind: 'test' }), 'rebuild true': trip({ rebuild: true }), 'broken JSON': trip().slice(0, -4), 'a list': `[${trip()}]`, empty: '',
    'why holds the words': trip({ why: 'x "kind": "silence" "rebuild": false', kind: 'other' }),
  })) { w(r(TRIP), s); refused(/not for silence/, m); }
  fs.rmSync(r(TRIP)); fs.mkdirSync(r(TRIP));
  assert.equal(start('a folder').code, 1);
  assert.equal(started(), 0);
  fs.rmdirSync(r(TRIP));
  // half written, with or without a whole one beside it
  w(r(`${TRIP}.new`), '{"ti');
  refused(/a trip was not written whole/, '.new alone');
  w(r(TRIP), trip());
  refused(/a trip was not written whole/, '.new beside a silence trip');
  // the trip counts before the VM's state
  fs.rmSync(r(`${TRIP}.new`)); w(r(TRIP), OTHER); w(f('vmstate'), 'running\n');
  refused(/not for silence/, 'running, another trip');
  w(r(TRIP), trip());
  refused(/still runs though the guard stopped it: run sudo virsh destroy claude-vm, then sudo claude-vm start/, 'running, silence');
});

test('W195 start: with no trip it starts a VM that is off, starts a guard that is down, and stays off an unknown state', () => {
  fs.rmSync(r(TRIP));
  let o = start();
  assert.deepEqual([o.code, vm(), kept().length], [0, 'running', 0], o.out);
  assert.ok(!log().some((x) => x.startsWith('systemctl stop')), 'the guard is not stopped');
  fresh(); fs.rmSync(r(TRIP)); w(f('guard'), 'inactive\n');
  o = start();
  assert.deepEqual([o.code, vm(), guard()], [0, 'running', 'active'], o.out);
  fresh(); fs.rmSync(r(TRIP)); w(f('guard'), 'inactive\n'); w(f('vmstate'), 'running\n');
  o = start();
  assert.equal(o.code, 0, o.out);
  assert.match(o.out, /already runs; its guard was down and runs again/);
  assert.equal(started(), 0);
  fresh(); fs.rmSync(r(TRIP)); w(f('guard'), 'inactive\n'); w(f('vmstate'), 'running\n'); w(f('start-fail'));
  const p = spawnSync('bash', [join(VM, 'claude-vm.sh'), 'start'], { encoding: 'utf8', env: ENV() });
  assert.equal(p.status, 1);
  assert.match(p.stdout, /runs but its guard does not start: stop it with sudo virsh destroy claude-vm/);
  for (const s of ['paused', 'in shutdown', 'pmsuspended', '']) { fresh(); w(f('vmstate'), `${s}\n`); refused(new RegExp(`claude-vm is ${s || 'in an unknown state'}: nothing changed`), s); }
  fresh(); w(f('vmstate'), 'paused\n'); refused(/free disk space on the box \(df -h\), then sudo virsh resume claude-vm$/im, 'paused: the way out');
  fresh(); w(f('no-libvirt')); refused(/in an unknown state/, 'no libvirt');
  fresh(); w(f('vmstate'), 'crashed\n'); assert.equal(start().code, 0);
});

test('W195 start: an install, a verify, a box-stop or a reset\'s copy under way refuses; a mark 31 min old or dated ahead does not', async () => {
  for (const [p, why] of [[`${RN}/claude-vm-install.lock`, /an install runs/], [`${RN}/box-stop.lock`, /box-stop runs/], ['var/log/claude-vm-guard/incidents/.copy.lock', /a reset's copy of the VM's logs runs/]]) {
    fresh(); w(r(p));
    const h = spawn('/usr/bin/flock', ['-s', '-o', r(p), '/usr/bin/sleep', '60'], { detached: true, stdio: 'ignore' });
    try {
      for (let i = 0; i < 200 && spawnSync('/usr/bin/flock', ['-n', r(p), 'true']).status === 0; i++) await new Promise((x) => setTimeout(x, 20));
      refused(why, p);
    } finally { process.kill(-h.pid, 'SIGKILL'); }
  }
  const age = (p, s) => { w(r(p)); const t = Date.now() / 1000 - s; fs.utimesSync(r(p), t, t); };
  for (const p of [`${RN}/claude-vm-guard.maint`, `${RN}/claude-vm-check.verify`]) {
    fresh(); age(p, 60); refused(/an install or verify runs \(1 min\)/, p);
    fresh(); age(p, 31 * 60); assert.equal(start(p).code, 0, p);
    fresh(); age(p, -600); assert.equal(start(p).code, 0, `${p} ahead`);
  }
});

test('W195 start: a fault at each step leaves the VM off with its trip, or running under its guard', () => {
  const run = (name, set, code = 1) => { fresh(); for (const [k, v] of Object.entries(set)) w(f(k), v); const o = start(name); assert.equal(o.code, code, `${name}: ${o.out}`); return o.out; };
  const stands = (m) => assert.deepEqual([read(r(TRIP)), kept().length, vm(), started()], [trip(), 0, 'shut off', 0], m);
  assert.match(run('stop', { 'stop-fail': '' }), /the guard did not stop: the trip stands/); stands('stop'); assert.equal(guard(), 'active');
  assert.match(run('mv', { 'mv-fail': '' }), /the trip file could not be moved/); stands('mv'); assert.equal(guard(), 'active');
  assert.match(run('sync', { 'sync-fail': '' }), /the disk did not take the change/); stands('sync'); assert.equal(guard(), 'active');
  assert.match(run('guard', { 'start-fail': '' }), /the guard does not run: claude-vm stays off/); stands('guard');
  assert.match(run('guard dies', { 'start-dies': '' }), /the guard does not run/); stands('guard dies');
  // a worse trip on the way to the stop: read again, refused, the file as the guard wrote it
  assert.match(run('regrade', { 'on-stop': `printf '%s' '${OTHER}' >"$BOX_ROOT/${TRIP}"` }), /not for silence: the sign-in read/);
  assert.deepEqual([read(r(TRIP)), kept().length, started(), guard()], [OTHER, 0, 0, 'active']);
  assert.match(run('regrade, half written', { 'on-stop': `echo x >"$BOX_ROOT/${TRIP}.new"` }), /not written whole/);
  assert.deepEqual([started(), kept().length], [0, 0]);
  assert.match(run('virsh', { 'virsh-start-fail': '' }), /did not start \(it is shut off\): error: no memory/);
  assert.deepEqual([vm(), guard(), fs.existsSync(r(TRIP))], ['shut off', 'active', false]);
  fs.rmSync(f('virsh-start-fail')); assert.equal(start('virsh, again').code, 0);
  run('virsh answers with an error, the VM runs', { 'virsh-odd': '' }, 0);
  assert.match(run('no beat', { 'no-beat': '' }), /is running under its guard, but has not reported yet/); assert.equal(vm(), 'running');
  run('healthchecks down', { 'hc-down': '' }, 0);
  const again = run('a new trip while waiting', { 'on-start': `printf '%s' '${OTHER}' >"$BOX_ROOT/${TRIP}"; echo "shut off" >"$FAKE/vmstate"` });
  assert.match(again, /the guard stopped claude-vm again, leave it off: the sign-in read .*reset --rebuild/s);
  // fix 1 item 6: one more for silence: look and wait, never "leave it off" beside "start"
  const ONCE = /FAIL: the guard tripped again: no word from the VM for 17 s .*\. Look first: sudo claude-vm-guard incident --since 1, uptime, free -m\. Wait 10 minutes, then once more: sudo claude-vm start$/m;
  let sil = run('a new silence trip while waiting', { 'on-start': `printf '%s' '${trip()}' >"$BOX_ROOT/${TRIP}"; echo "shut off" >"$FAKE/vmstate"` });
  assert.match(sil, ONCE); assert.doesNotMatch(sil, /leave/);
  sil = run('a new silence trip before the start', { 'on-sleep': `printf '%s' '${trip()}' >"$BOX_ROOT/${TRIP}"` });
  assert.match(sil, ONCE); assert.doesNotMatch(sil, /leave/); assert.equal(started(), 0);
  assert.match(run('another trip before the start', { 'on-sleep': `printf '%s' '${OTHER}' >"$BOX_ROOT/${TRIP}"` }), /leave claude-vm off: the guard tripped again just now: the sign-in read/);
  assert.equal(started(), 0);
  // fix 1 item 4: a trip, or the VM gone, during the last looks (guard_on sleeps 4 s) is never followed by an OK
  const late = (x) => ({ 'on-sleep': `if [ "$(cat "$FAKE/vmstate")" = running ]; then ${x}; echo "shut off" >"$FAKE/vmstate"; fi` });
  for (const [m, x, re] of [['a trip', `printf '%s' '${OTHER}' >"$BOX_ROOT/${TRIP}"`, /again, leave it off: the sign-in read/], ['half a trip', `echo x >"$BOX_ROOT/${TRIP}.new"`, /not written whole/], ['no trip', ':', /went off again without a trip/]]) {
    const o = run(`${m} during the last looks`, late(x));
    assert.match(o, re, m); assert.doesNotMatch(o, /: OK: /, m); assert.equal(started(), 1, m);
  }
  assert.match(run('off without a trip', { 'on-start': 'echo "shut off" >"$FAKE/vmstate"' }), /did not start|went off again without a trip/);
  assert.match(run('the guard dies after the start', { 'on-start': 'echo failed >"$FAKE/guard"; : >"$FAKE/start-fail"' }), /the guard stopped working, so claude-vm was stopped again/);
  assert.equal(vm(), 'shut off');
  run('the guard restarts by itself', { 'on-start': 'echo failed >"$FAKE/guard"' }, 0);
});

test('W195 start: killed (SIGKILL) at any step, the VM is off or under its guard, and the next start brings it up; after a worse trip never', () => {
  let n = 0, kills = [];
  for (n = 1; n < 400; n++) {
    fresh(); w(f('kill-at'), `${n}\n`);
    const o = start(`kill ${n}`);
    const k = log().find((x) => x.startsWith('KILL'));
    if (!k) { assert.equal(o.code, 0, o.out); break; }
    kills.push(k);
    assert.notEqual(o.code, 0, k);
    assert.match(o.out, /FAIL: the start (ended early|left no line)/, k);
    assert.equal(guard(), 'active', `${k}: ExecStopPost`);
    assert.ok(vm() === 'running' || (vm() === 'shut off' && (read(r(TRIP)) === trip() || (kept().length === 1 && read(r(`${ST}/${kept()[0]}`)) === trip()))), `${k}: the trip is lost`);
    fs.rmSync(f('kill-at'));
    const b = start(`after ${k}`);
    assert.deepEqual([b.code, vm(), guard()], [0, 'running', 'active'], `${k}: ${b.out}`);
  }
  assert.ok(n < 400 && kills.length > 20, `${kills.length} kills`);
  for (const x of ['systemctl stop', 'systemctl start', 'mv ', 'sync ', 'virsh .*start claude-vm', 'domstate']) for (const y of ['before', 'after'])
    assert.ok(kills.some((k) => new RegExp(`^KILL \\d+ ${y} .*${x}`).test(k)), `${y} ${x}: ${kills.join('\n')}`);
  // the same with a worse trip written while the guard stops: no kill and no rerun starts the VM
  for (n = 1; n < 400; n++) {
    fresh(); w(f('kill-at'), `${n}\n`); w(f('on-stop'), `printf '%s' '${OTHER}' >"$BOX_ROOT/${TRIP}"`);
    start(`worse, kill ${n}`);
    const k = log().some((x) => x.startsWith('KILL'));
    fs.rmSync(f('kill-at'));
    const b = start(`worse, after kill ${n}`);
    assert.deepEqual([b.code, vm(), started(), read(r(TRIP)), guard()], [1, 'shut off', 0, OTHER, 'active'], `kill ${n}: ${b.out}`);
    if (!k) break;
  }
  assert.ok(n > 10 && n < 400, `${n}`);
});

test('W195 start: a dropped connection does not stop the work; two at once make one start; no journal line is never an OK', async () => {
  w(f('on-start'), 'for i in $(seq 1500); do [ ! -f "$FAKE/go" ] || break; /usr/bin/sleep 0.02; done');
  const until = async (c, m) => { for (let i = 0; i < 1000; i++) { if (c()) return; await new Promise((x) => setTimeout(x, 20)); } assert.fail(`${m}\n${log().join('\n')}`); };
  const p = spawn('bash', [join(VM, 'claude-vm.sh'), 'start'], { env: ENV(), detached: true, stdio: 'ignore' });
  await until(() => vm() === 'running', 'the first start');
  const b = start('the second');
  assert.equal(b.code, 1, b.out);
  assert.match(b.out, /another start runs already: watch it with journalctl -u claude-vm-start, then sudo claude-vm status/);
  const gone = new Promise((x) => p.on('exit', x));
  process.kill(-p.pid, 'SIGHUP');
  await gone;
  w(f('go'));
  await until(() => !fs.existsSync(f('unit')), 'the worker ends');
  assert.match(fs.readdirSync(FAKE).filter((x) => x.startsWith('journal.')).map((x) => read(f(x))).join(''), /OK: claude-vm runs again under its guard/);
  assert.deepEqual([started(), guard(), vm()], [1, 'active', 'running']);
  safe('after the HUP');
  fresh(); w(f('sdrun-fail'));
  const c = start('systemd-run fails');
  assert.equal(c.code, 1);
  assert.match(c.out, /left no line in the journal \(code 1, Failed to connect to bus\)/);
  assert.doesNotMatch(c.out, /: OK: /);
  fresh(); w(f('user'), 'owner\n');
  const d = start('not root');
  assert.deepEqual([d.code, log().length], [1, 0]);
  assert.match(d.out, /run with sudo/);
  assert.equal(spawnSync('bash', [join(VM, 'claude-vm.sh'), 'start', 'x'], { env: ENV() }).status, 2);
});
