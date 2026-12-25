// Tests for templates/ops/claude-vm, chunk C6 of the A75 plan: the host checks. wifi-watchdog (plan section
// 10), claude-vm-check (sections 1, 2, 6, 8, 12) and backups-check (section 11), run on a fake root with a
// fake clock and uptime. Stubs: systemctl ($FAKE/sd/<unit>.<prop>), ip, ping, nmcli, networkctl, box-stop
// (runs its hook, then ends its caller as the shutdown would), reboot-window, virsh, dig, claude-vm-wall,
// claude-vm, curl (healthchecks: what it sends), logger, pgrep, id, getent, date, sleep. Real: gzip, flock,
// stat, timeout, coreutils. BOX_ROOT prefixes every path.
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import { gzipSync, gunzipSync } from 'node:zlib';
import { tmpdir } from 'node:os';
import { join, dirname, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const OPS = dirname(fileURLToPath(import.meta.url));
const VM = join(OPS, 'claude-vm');
const which = (c) => spawnSync('bash', ['-c', `command -v ${c}`], { encoding: 'utf8' }).stdout.trim();
const ALLOWED = ('bash sh env cat sed cut mkdir rm mv flock readlink dirname grep cp awk stat head tail sort tr paste ls ' +
  'timeout gzip wc mktemp touch basename python3 find du chmod').split(' ');
const ST = 'var/lib/selfhost-box', RN = 'run/selfhost-box';
const DAY = 86400;

const FAKES = {
  id: 'case "${1:-}" in -un) echo root ;; *) echo "${FAKE_UID:-0}" ;; esac',
  getent: '[ "$2" = owner ] && echo "owner:x:1000:1000::/home/owner:/bin/bash"',
  date: 'for a; do case "$a" in -d*) exec /usr/bin/date "$@" ;; esac; done; exec /usr/bin/date -d "@$(cat "$FAKE/clock")" "$@"',
  sleep: `echo $(($(cat "$FAKE/clock") + \${1%%[!0-9]*})) >"$FAKE/clock"
[ ! -f "$FAKE/up-after-sleep" ] || { rm -f "$FAKE/up-after-sleep"; echo active >"$FAKE/sd/claude-vm-guard.service.state"; }`,
  pgrep: '[ -f "$FAKE/rsync" ]',
  // W107 S3: runuser logs its call and runs the command (the test runs as one user)
  runuser: 'echo "runuser $*" >>"$FAKE/runuser"; [ "$1" != -u ] || shift 2; [ "$1" != -- ] || shift; exec "$@"',
  logger: 'shift 2; [ "$1" != -- ] || shift; echo "$*" >>"$FAKE/journal"',
  curl: `echo "curl $*" >>"$FAKE/log"; [ ! -f "$FAKE/hc-down" ] || exit 7
for a; do case "$a" in @*) cat "\${a#@}" >>"$FAKE/sent" ;; esac; done`,
  // W118.5: list-units answers the running incident units from $FAKE/incident-units ($FAKE/list-units-fail: fails),
  // only to the exact query (triage 1 item 3; each call in $FAKE/sysctl), and notes whether the copy's lock is
  // held as it asks (item 2: a free lock is taken, so 0, else 1; in $FAKE/locks)
  systemctl: `sd="$FAKE/sd"
case "$1" in
  list-units) echo "systemctl $*" >>"$FAKE/sysctl"
    flock -n "$BOX_ROOT/var/log/claude-vm-guard/incidents/.copy.lock" true 2>/dev/null; echo "query copylock $?" >>"$FAKE/locks"
    [ ! -f "$FAKE/list-units-fail" ] || exit 1
    [ "$*" = 'list-units --state=active,activating --plain --no-legend claude-vm-incident-*' ] || exit 0
    cat "$FAKE/incident-units" 2>/dev/null || true ;;
  show) if [ -f "$sd/$5.$3" ]; then cat "$sd/$5.$3"; elif [ "$3" = LoadState ]; then echo not-found; else echo; fi ;;
  is-active) u="\${@: -1}"; s="$(cat "$sd/$u.state" 2>/dev/null || echo inactive)"; [ "$2" = --quiet ] || echo "$s"; [ "$s" = active ] ;;
  is-enabled) s="$(cat "$sd/$2.enabled" 2>/dev/null || echo disabled)"; echo "$s"; [ "$s" = enabled ] ;;
  *) echo "systemctl $*" >>"$FAKE/log"; [ ! -f "$FAKE/systemctl-fail" ] ;;
esac`,
  ip: 'case "$*" in "-4 route show default") cat "$FAKE/route" 2>/dev/null ;; *) exit 1 ;; esac',
  ping: 'echo "ping $*" >>"$FAKE/log"; [ ! -f "$FAKE/router-down" ]',
  nmcli: 'echo "nmcli $*" >>"$FAKE/log"; [ "$1" != -t ] || echo "wlp1s0:$(cat "$FAKE/nm-state" 2>/dev/null || echo connected)"; [ "$1" != radio ] || [ ! -f "$FAKE/restart-fail" ]',
  networkctl: 'echo "networkctl $*" >>"$FAKE/log"; [ "$1" != list ] || echo "3 wlp1s0 wlan routable configured"; [ "$1" != reconfigure ] || [ ! -f "$FAKE/restart-fail" ]',
  // As box-stop: its own refusal (exit 75 or 1) from $FAKE/box-stop-rc; else the hook, then the shutdown
  // ends the caller (box-stop never returns from a reboot under way).
  'box-stop': `echo "box-stop $*" >>"$FAKE/log"
if [ -f "$FAKE/box-stop-rc" ]; then echo "box-stop: FAIL: $(cat "$FAKE/box-stop-out" 2>/dev/null || echo busy)"; exit "$(cat "$FAKE/box-stop-rc")"; fi
while [ $# -gt 0 ]; do [ "$1" = --before-reboot ] && read -ra H <<<"$2"; shift; done
rc=0; "\${H[@]}" || rc=$?
[ "$rc" = 0 ] || { echo "box-stop: FAIL: the check before the reboot said no (exit $rc): nothing was shut down"; [ "$rc" = 75 ] && exit 75; exit 1; }
echo reboot >>"$FAKE/log"
# the shutdown's TERM reaches the watchdog (the caller of the $(...) that ran this) and that subshell
kill -TERM "$(awk '{ print $4 }' /proc/$PPID/stat)" $PPID; exit 0`,
  'reboot-window': 'echo "reboot-window $*" >>"$FAKE/log"; exit "$(cat "$FAKE/window-rc" 2>/dev/null || echo 0)"',
  virsh: `[ "$1" != -c ] || shift 2
case "$1" in
  domstate) [ ! -f "$FAKE/virsh-fail" ] && cat "$FAKE/vmstate" ;;
  start) echo "virsh $*" >>"$FAKE/log"; [ ! -f "$FAKE/start-fail" ] || { echo "error: no memory"; exit 1; }; echo running >"$FAKE/vmstate" ;;
  destroy) echo "virsh $*" >>"$FAKE/log"; echo "shut off" >"$FAKE/vmstate" ;;
  dominfo) [ ! -f "$FAKE/virsh-fail" ] && [ -f "$FAKE/vmstate" ] ;;
  list) [ ! -f "$FAKE/virsh-fail" ] ;;
  domblklist) printf ' Type   Device   Target   Source\n------------------------------------\n file   disk     vda      /var/lib/libvirt/images/claude-vm/disk.qcow2\n file   cdrom    sda      -\n' ;;
  undefine) echo "virsh $*" >>"$FAKE/log"; rm -f "$FAKE/vmstate" ;;
  *) exit 1 ;;
esac`,
  // W114: systemd-run runs its command (RuntimeMaxSec as a timeout); guestfish answers its script from a fixed
  // small VM: transcripts 8 KiB, history 100 bytes, one 2 MB audit log ($FAKE/audit-files: "name bytes [mode]" lines), two journal files and two syslogs of 2 MB
  // W118.6: the self-test's cage write probe never runs here: it answers its staging folder ($5)
  // W118 triage 1 items 2, 4c and 7: each launch of reset's copy (not the self-test's) notes in $FAKE/locks whether
  // the copy's lock and the appliance's are held (1) or free (0), and what the copy's lock reserves
  'systemd-run': `echo "systemd-run $*" >>"$FAKE/log"; m=600 u= all="$*"
while [ $# -gt 0 ]; do case "$1" in -p) [[ "$2" != RuntimeMaxSec=* ]] || m="\${2#*=}"; shift 2 ;; --unit=*) u="\${1#--unit=}"; shift ;; -*) shift ;; *) break ;; esac; done
case "$u" in *-probe) echo "$5"; exit 0 ;; esac
case "$u $all" in claude-vm-copy-*.gf-selftest-*) ;; claude-vm-copy-*)
  i="$BOX_ROOT/var/log/claude-vm-guard/incidents" a="$BOX_ROOT/usr/local/lib/selfhost-box/claude-vm/appliance.lock"
  flock -n "$i/.copy.lock" true 2>/dev/null; c=$?; flock -n "$a" true 2>/dev/null
  echo "launch \${u##*-} copylock $c appllock $? reserve $(cat "$i/.copy.lock" 2>/dev/null | tr -d '\\n')" >>"$FAKE/locks" ;; esac
timeout "$m" "$@"; r=$?; [ $r != 124 ] || exit 1; exit $r`,
  // W118.1: reset brings the appliance up to date ($FAKE/mfa-fail: the build fails); the self-test's scratch disk
  'libguestfs-make-fixed-appliance': `echo "libguestfs-make-fixed-appliance $*" >>"$FAKE/log"; [ ! -f "$FAKE/mfa-fail" ] || exit 1
mkdir "$1" && for x in README.fixed kernel initrd root; do echo "$x new" >"$1/$x"; done`,
  'dpkg-query': `[ "$*" = '-W -f=\${Version} libguestfs-tools' ] || exit 1; echo 1:1.52.0-6`,
  'qemu-img': 'echo "qemu-img $*" >>"$FAKE/log"; [ "$1" = create ] && : >"$5"',
  guestfish: `echo "guestfish $*" >>"$FAKE/log"
while read -r c a b e _; do
  echo "gf $c $a" >>"$FAKE/gf"
  case "$c" in
    run) [ ! -f "$FAKE/gf-run-fail" ] || { echo "libguestfs: error: cannot find any suitable libguestfs supermin appliance"; exit 1; } ;;
    echo) echo "$a" ;;
    -du) case "$a" in /home/claude/.claude/projects) echo 8 ;; /etc/audit) echo 1 ;; *) echo "libguestfs: error: du: $a: No such file" >&2 ;; esac ;;
    -filesize) echo 100 ;;
    -find) [ ! -f "$FAKE/many-names" ] || { head -c 2200000 /dev/zero | tr -c a a; echo; }; printf 'mid\nmid/system.journal\nmid/user-1001.journal\nmid/bad name.journal\n' ;;
    -ls) if [ "$a" = /var/log/audit ]; then cut -d' ' -f1 "$FAKE/audit-files" 2>/dev/null || echo audit.log; else printf 'syslog\nsyslog.2.gz\nauth.log\n'; fi ;;
    -lstatns) [ ! -f "$FAKE/gf-lstat-fail" ] || { echo "libguestfs: error: lstatns: broken"; exit 1; }
      if [ -f "$FAKE/audit-files" ] && [[ "$a" = /var/log/audit/* ]]; then awk -v n="\${a##*/}" '$1 == n { print "st_size: " $2; print "st_mode: " ($3 ? $3 : 33184) }' "$FAKE/audit-files"; continue; fi
      case "$a" in */user-1001.journal) [ -f "$FAKE/gf-nosize" ] || echo "st_size: 2000000" ;; *) echo "st_size: 2000000" ;; esac; case "$a" in *system.journal) echo "st_mtime_sec: 9" ;; *) echo "st_mtime_sec: 5" ;; esac ;;
    download) echo "content of $a" >"$b" ;;
    compress-out) [ "$a" = gzip ] || exit 1
      case "$b" in /var/log/journal/*) [ ! -f "$FAKE/gf-journal-fail" ] || { echo partial >"$e"; exit 1; } ;; esac
      if [ -f "$FAKE/history-big" ] && [ "$b" = /home/claude/.claude/history.jsonl ]; then head -c 3000000 /dev/urandom >"$e"; sleep 1; exit 0; fi
      echo "content of $b" | gzip >"$e" ;;
    tar-out) [ ! -f "$FAKE/gf-hang" ] || [ "$a" != /home/claude/.claude/projects ] || exec /bin/sleep 30
      [ ! -f "$FAKE/gf-many-files" ] || [ "$a" != /home/claude/.claude/projects ] || { for ((i = 0; i < 50; i++)); do : >"\${b%/*}/f$i"; done; /bin/sleep 2; }
      echo "tar of $a" | gzip >"$b" ;;
  esac
done`,
  dig: 'echo "dig $*" >>"$FAKE/log"; cat "$FAKE/dig" 2>/dev/null || echo 203.0.113.7',
  tailscale: '[ "$*" = "status --json" ] && cat "$FAKE/ts"',
  'claude-vm-wall': `echo "claude-vm-wall $*" >>"$FAKE/log"
case "$1" in
  verify) [ ! -f "$FAKE/wall-bad" ] || { echo "claude-vm-wall: FAIL: the table differs from its hash"; exit 1; } ;;
  load) [ ! -f "$FAKE/load-fail" ] || { echo "claude-vm-wall: FAIL: nft -f failed"; exit 1; }; rm -f "$FAKE/wall-bad" ;;
  set-wan) echo "$2" >"$BOX_ROOT/var/lib/selfhost-box/claude-vm-wan4"; echo "claude-vm-wall: wan4 $2" ;;
esac`,
  'claude-vm': `echo "claude-vm $*" >>"$FAKE/log"
case "$1" in
  status) cat "$FAKE/status" 2>/dev/null; exit "$(cat "$FAKE/status-rc" 2>/dev/null || echo 0)" ;;
  wall-check) echo "wall-check: PASS"; exit "$(cat "$FAKE/wc-rc" 2>/dev/null || echo 0)" ;;
  guest-wall) [ ! -f "$FAKE/gw-fail" ] || { echo "claude-vm: FAIL: the guest wall (table inet claude_guest_wall) is not loaded in claude-vm"; exit 1; }; echo "guest wall: loaded" ;;
esac`,
};

let T, ROOT, FAKE, BIN, ALLOW;
const r = (p) => join(ROOT, p), f = (p) => join(FAKE, p);
const read = (p) => (fs.existsSync(p) ? fs.readFileSync(p, 'utf8') : '');
const w = (p, s = '') => { fs.mkdirSync(dirname(p), { recursive: true }); fs.writeFileSync(p, s); };
const exe = (p, body) => { w(p, `#!/bin/bash\n${body}\n`); fs.chmodSync(p, 0o755); };
const log = () => read(f('log')).split('\n').filter(Boolean);
const sent = () => read(f('sent'));
const journal = () => read(f('journal'));
const now = () => Number(read(f('clock')).trim());
const T0 = Date.parse('2026-12-04T12:30:00Z') / 1000;
let UP = 0;
const setUp = (s) => { UP = s; w(r('proc/uptime'), `${s}.42 1000.00\n`); };
const tick = (s) => { w(f('clock'), `${now() + s}\n`); setUp(UP + s); };
const unit = (u, props) => { for (const [k, v] of Object.entries(props)) w(f(`sd/${u}.${k}`), `${v}\n`); };
const conf = (k, v) => { const c = r('etc/selfhost-box/claude-vm.conf'); w(c, read(c).replace(new RegExp(`^${k}=.*$`, 'm'), `${k}=${v}`)); };
// A fake reboot: /run is emptied, the uptime starts again, a new boot id.
const reboot = (s = 60) => { fs.rmSync(r('run'), { recursive: true, force: true }); setUp(s); w(r('proc/sys/kernel/random/boot_id'), `boot-${now()}\n`); };

function fresh() {
  if (T) fs.rmSync(T, { recursive: true, force: true });
  T = fs.mkdtempSync(join(tmpdir(), 'claude-vm-check-'));
  [ROOT, FAKE, BIN, ALLOW] = ['root', 'fake', 'bin', 'allow'].map((d) => join(T, d));
  for (const [n, body] of Object.entries(FAKES)) exe(join(BIN, n), body);
  fs.symlinkSync(join(VM, 'wifi-watchdog.sh'), join(BIN, 'wifi-watchdog')); // box-stop's hook, by PATH
  fs.mkdirSync(ALLOW);
  for (const c of ALLOWED) fs.symlinkSync(which(c), join(ALLOW, c));
  w(r('.box-test-root'));
  w(r('etc/selfhost-box/box.conf'), 'BOX_HC_UPDATES_URL=https://hc.example/ping/x\n');
  w(r('etc/selfhost-box/claude-vm.conf'), read(join(VM, 'claude-vm.conf.example')).replace(/^OWNER_USER=.*$/m, 'OWNER_USER=owner'));
  w(f('clock'), `${T0}\n`);
  unit('claude-vm-guard.service', { state: 'active' });
  setUp(3600);
  w(r('proc/sys/kernel/random/boot_id'), 'boot-1\n');
  // the Wi-Fi: wlp1s0 under NetworkManager; the router 192.168.1.1
  w(r('sys/class/net/wlp1s0/phy80211'));
  w(r('sys/class/net/lo/.keep'));
  unit('NetworkManager', { state: 'active' });
  w(f('route'), 'default via 192.168.1.1 dev wlp1s0 proto dhcp src 192.168.1.20 metric 600\n');
  // the apps: one service and one timer's job
  unit('selfhost-apps.target', { LoadState: 'loaded', Wants: 'myapp.service myapp-daily.timer' });
  unit('myapp.service', { LoadState: 'loaded', Type: 'simple', RemainAfterExit: 'no', state: 'active' });
  unit('myapp-daily.timer', { LoadState: 'loaded', Unit: 'myapp-daily.service' });
  // the VM, its wall and the router's public address
  w(f('vmstate'), 'running\n');
  w(r(`${ST}/claude-vm-wan4`), '203.0.113.7\n');
  w(r('proc/sys/net/netfilter/nf_conntrack_acct'), '1\n');
  w(r('sys/fs/cgroup/machine.slice/memory.events'), 'low 0\nhigh 4\nmax 0\noom 0\noom_kill 0\noom_group_kill 0\n');
  // W114 triage 2: the fixed libguestfs appliance the install builds; W118.1: current (.version carries dpkg's
  // status file's time; triage 1 item 5: any other time is stale)
  for (const x of ['README.fixed', 'kernel', 'initrd', 'root', '.version']) w(r(`usr/local/lib/selfhost-box/claude-vm/appliance/${x}`), 'x');
  w(r('var/lib/dpkg/status'), 'Package: libguestfs-tools\n');
  for (const x of ['var/lib/dpkg/status', 'usr/local/lib/selfhost-box/claude-vm/appliance/.version']) fs.utimesSync(r(x), 1000000, 1000000);
}
beforeEach(fresh);
afterEach(() => fs.rmSync(T, { recursive: true, force: true }));

const ENV = (extra) => ({ PATH: `${BIN}:${ALLOW}`, BOX_ROOT: ROOT, FAKE, TZ: 'UTC', LC_ALL: 'C', HOME: '/nonexistent', TMPDIR: T, ...extra });
function run(script, args = [], env = {}) {
  const p = spawnSync(join(ALLOW, 'bash'), [join(VM, script), ...args], { encoding: 'utf8', env: ENV(env), timeout: 60000 });
  return { code: p.status, signal: p.signal, out: p.stdout + p.stderr };
}
const wd = (args, env) => run('wifi-watchdog.sh', args, env);
const check = (env) => run('claude-vm-check.sh', [], env);
const backups = (env) => run('backups-check.sh', [], env);
const COUNT = () => read(r(`${ST}/wifi-watchdog.state`));

// --- wifi-watchdog ---
test('wifi-watchdog: the router answering changes nothing; down 6.9 min nothing, 7 min one restart (alerted), 17 min a reboot through box-stop', () => {
  let a = wd();
  assert.deepEqual([a.code, sent()], [0, ''], a.out);
  assert.ok(Math.abs(Number(read(r(`${RN}/wifi-watchdog.last`))) - now()) <= 1);
  assert.ok(!log().some((l) => /nmcli radio|box-stop/.test(l)));
  w(f('router-down'));
  assert.equal(wd().code, 0);
  assert.equal(read(r(`${RN}/wifi-watchdog.down`)), '3600\n');
  assert.match(journal(), /the router \(192\.168\.1\.1\) does not answer/);
  tick(414); // 6.9 min
  wd();
  assert.ok(!log().some((l) => /nmcli radio/.test(l)));
  tick(6); // 7 min
  a = wd();
  assert.equal(a.code, 0, a.out);
  assert.deepEqual(log().filter((l) => /nmcli radio/.test(l)), ['nmcli radio wifi off', 'nmcli radio wifi on']);
  assert.match(sent(), /^wifi-watchdog: the router has not answered for 7 min: Wi-Fi restarted \(NetworkManager, wlp1s0; restart 1 of this outage\)\n$/);
  // within 10 min of the last restart: none; then the second, logged only
  tick(300);
  wd();
  assert.equal(log().filter((l) => l === 'nmcli radio wifi off').length, 1);
  tick(299); // 16.98 min
  wd();
  assert.equal(log().filter((l) => l === 'nmcli radio wifi off').length, 1);
  tick(1); // 17 min: a reboot, not a restart
  a = wd();
  assert.equal(a.signal, 'SIGTERM', a.out);
  assert.ok(log().includes('box-stop --reboot --wait 0 --before-reboot wifi-watchdog --hook'), log().join('\n'));
  assert.ok(log().includes('reboot-window --hook default'));
  assert.ok(log().indexOf('reboot-window --hook default') < log().indexOf('reboot'));
  assert.equal(COUNT(), `count=1 last=${now()}\n`);
  assert.match(sent(), /wifi-watchdog: the router has not answered for 17 min: watchdog reboot 1 in a row \(the next waits 1 h\)\n$/);
  assert.equal(log().filter((l) => l === 'nmcli radio wifi off').length, 1);
});

test('wifi-watchdog: the backoff on disk survives reboots: the second reboot 1 h after the first, then one a day', () => {
  w(f('router-down'));
  w(r(`${ST}/wifi-watchdog.state`), `count=1 last=${now()}\n`);
  reboot(60);
  wd();
  tick(17 * 60);
  let a = wd(); // 17 min down, but 18 min since reboot 1: held, the Wi-Fi restarted instead
  assert.equal(a.code, 0, a.out);
  assert.ok(!log().some((l) => l.startsWith('box-stop')));
  assert.match(journal(), /no reboot yet: reboot 2 in a row waits until 2026-12-04 13:30:00/);
  assert.ok(log().includes('nmcli radio wifi off'));
  const n = journal().split('\n').filter((l) => /no reboot yet/.test(l)).length;
  tick(30);
  wd();
  assert.equal(journal().split('\n').filter((l) => /no reboot yet/.test(l)).length, n, 'the same hold is logged once');
  w(f('clock'), `${T0 + 3600}\n`);
  a = wd();
  assert.equal(a.signal, 'SIGTERM', a.out);
  assert.equal(COUNT(), `count=2 last=${T0 + 3600}\n`);
  assert.match(sent(), /watchdog reboot 2 in a row \(the next waits 24 h\)/);
  // reboot 3: a day after reboot 2, not before
  reboot(60);
  fs.rmSync(f('log'));
  wd();
  tick(17 * 60);
  wd();
  assert.ok(!log().some((l) => l.startsWith('box-stop')));
  w(f('clock'), `${T0 + 3600 + DAY - 1}\n`);
  wd();
  assert.ok(!log().some((l) => l.startsWith('box-stop')));
  w(f('clock'), `${T0 + 3600 + DAY}\n`);
  assert.equal(wd().signal, 'SIGTERM');
  assert.equal(COUNT(), `count=3 last=${T0 + 3600 + DAY}\n`);
  // the router answers: the count goes, with an alert naming what happened
  reboot(60);
  fs.rmSync(f('router-down'));
  fs.rmSync(f('sent'));
  assert.equal(wd().code, 0);
  assert.equal(COUNT(), '');
  assert.match(sent(), /^wifi-watchdog: the router 192\.168\.1\.1 answers again \(Wi-Fi restarts: 0; watchdog reboots in a row: 3, count reset\)\n$/);
});

test('wifi-watchdog: no reboot while a job runs, apt or a backup pull is busy, a trial kernel waits, or box-stop refuses', () => {
  const cases = [
    [() => unit('myapp-daily.service', { state: 'active' }), 'myapp-daily.service is running'],
    [() => unit('apt-daily-upgrade.service', { state: 'activating' }), 'apt-daily-upgrade.service is running'],
    [() => w(f('rsync')), 'a backup pull (rsync --server) is running'],
    [() => w(r(`${ST}/trial`), '6.8.0-50-generic\n'), 'a trial kernel waits for boot-check'],
    [() => unit('reboot-window.service', { state: 'active' }), 'reboot-window.service is running'],
    [() => unit('selfhost-apps.target', { LoadState: 'not-found' }), 'the apps are unknown: selfhost-apps.target is not-found (run install.sh)'],
    [() => { w(f('box-stop-rc'), '75'); w(f('box-stop-out'), 'another box-stop is running'); }, 'box-stop: another box-stop is running'],
    [() => w(f('window-rc'), '75'), 'box-stop: the check before the reboot said no (exit 75): nothing was shut down'],
  ];
  for (const [arrange, why] of cases) {
    fresh();
    w(f('router-down'));
    wd();
    tick(17 * 60);
    arrange();
    const a = wd();
    assert.equal(a.code, 0, `${why}\n${a.out}`);
    assert.equal(read(r(`${RN}/wifi-watchdog.hold`)), `${why}\n`, a.out);
    assert.match(journal(), new RegExp(`no reboot yet: ${why.replace(/[().]/g, '\\$&')}`));
    assert.equal(COUNT(), '', why);
    assert.ok(!log().includes('reboot'), why);
    assert.ok(!sent().includes('wifi-watchdog: FAIL'), why);
  }
  // box-stop fails another way: an alert, once a day
  fresh();
  w(f('router-down'));
  wd();
  tick(17 * 60);
  w(f('box-stop-rc'), '1');
  w(f('box-stop-out'), 'cannot stop myapp.service');
  wd();
  tick(30);
  wd();
  assert.equal(sent().split('\n').filter((l) => /box-stop did not reboot \(exit 1\): box-stop: FAIL: cannot stop myapp\.service/.test(l)).length, 1, sent());
});

test('wifi-watchdog: a short outage is only logged; the restart method is found at run time (networkd), and refused when neither or both', () => {
  w(f('router-down'));
  wd();
  tick(180);
  wd();
  fs.rmSync(f('router-down'));
  tick(30);
  wd();
  assert.equal(sent(), '');
  assert.match(journal(), /the router 192\.168\.1\.1 answers again after 4 min/);
  assert.ok(!fs.existsSync(r(`${RN}/wifi-watchdog.down`)));
  // networkd only (netplan's wpa unit): its own restart
  fresh();
  unit('NetworkManager', { state: 'inactive' });
  unit('systemd-networkd', { state: 'active' });
  unit('netplan-wpa-wlp1s0.service', { LoadState: 'loaded' });
  assert.match(wd(['--check']).out, /^wifi-watchdog: OK: wlp1s0 by networkd; the router 192\.168\.1\.1 answers\n$/);
  w(f('router-down'));
  wd();
  tick(7 * 60);
  wd();
  assert.ok(log().includes('systemctl restart netplan-wpa-wlp1s0.service'), log().join('\n'));
  assert.ok(log().includes('networkctl reconfigure wlp1s0'));
  assert.ok(!log().some((l) => /nmcli radio/.test(l)));
  // both: refused, never guessed; an alert, and no restart
  fresh();
  unit('systemd-networkd', { state: 'active' });
  unit('netplan-wpa-wlp1s0.service', { LoadState: 'loaded' });
  w(f('router-down'));
  wd();
  tick(7 * 60);
  wd();
  assert.ok(!log().some((l) => /nmcli radio|systemctl restart|reconfigure/.test(l)));
  assert.match(sent(), /no Wi-Fi restart: both NetworkManager and networkd manage wlp1s0/);
  // neither (NetworkManager leaves it unmanaged)
  fresh();
  w(f('nm-state'), 'unmanaged');
  const c = wd(['--check']);
  assert.equal(c.code, 1);
  assert.match(c.out, /FAIL: neither NetworkManager nor networkd \(netplan-wpa-wlp1s0\.service\) manages wlp1s0/);
  // two Wi-Fi interfaces, or none
  w(r('sys/class/net/wlp2s0/wireless/.keep'));
  assert.match(wd(['--check']).out, /2 Wi-Fi interfaces found/);
  // a restart command that fails: an alert
  fresh();
  w(f('restart-fail'));
  w(f('router-down'));
  wd();
  tick(7 * 60);
  wd();
  assert.match(sent(), /the router has not answered for 7 min: the Wi-Fi restart failed \(NetworkManager, wlp1s0\)/);
});

test('wifi-watchdog: thresholds under 7 min or a reboot under restart plus 5 are refused; an unreadable count or a clock before it holds the reboot', () => {
  for (const [k, v, re] of [['WIFI_RESTART_MIN', '6', /WIFI_RESTART_MIN=6: 7 to 60/], ['WIFI_REBOOT_MIN', '11', /WIFI_REBOOT_MIN=11: from WIFI_RESTART_MIN plus 5/],
    ['WIFI_RESTART_MIN', 'x', /must be numbers/], ['WIFI_REBOOT_MIN', '241', /WIFI_REBOOT_MIN=241/]]) {
    fresh();
    conf(k, v);
    const a = wd();
    assert.equal(a.code, 1, k);
    assert.match(a.out, re);
    assert.match(sent(), re);
    assert.equal(wd(['--check']).code, 1);
  }
  // unreadable count: the longest wait (a day) from its file time
  fresh();
  w(f('router-down'));
  w(r(`${ST}/wifi-watchdog.state`), 'garbage');
  fs.utimesSync(r(`${ST}/wifi-watchdog.state`), now() - 3700, now() - 3700);
  wd();
  tick(17 * 60);
  wd();
  assert.ok(!log().some((l) => l.startsWith('box-stop')));
  assert.match(journal(), /no reboot yet: reboot 3 in a row waits until 2026-12-05 11:28:20/);
  // the clock before the last reboot: held, with an alert
  fresh();
  w(f('router-down'));
  w(r(`${ST}/wifi-watchdog.state`), `count=1 last=${now() + 7200}\n`);
  wd();
  tick(17 * 60);
  wd();
  assert.ok(!log().some((l) => l.startsWith('box-stop')));
  assert.match(sent(), /no reboot: the clock is before the last watchdog reboot/);
  // the hook cannot write the count: no reboot
  fresh();
  fs.mkdirSync(r(`${ST}/wifi-watchdog.state.new`), { recursive: true });
  w(r(`${ST}/wifi-watchdog.state.new/x`));
  const h = wd(['--hook']);
  assert.equal(h.code, 1);
  assert.match(h.out, /cannot write \S+wifi-watchdog\.state: no reboot/);
  assert.equal(wd(['--bogus']).code, 2);
  assert.equal(wd(['--check', '/nonexistent']).code, 2);
  assert.match(wd([], { FAKE_UID: '1000' }).out, /run as root/);
});

test('wifi-watchdog: hourly while up, the method is checked and claude-vm-check must have run in the last 5 min', () => {
  unit('claude-vm-check.timer', { enabled: 'enabled' });
  wd();
  assert.match(sent(), /claude-vm-check has not finished a run in 5 min \(last: never since boot\)/);
  fs.rmSync(f('sent'));
  fs.rmSync(r(`${ST}/alerted`));
  w(r(`${RN}/claude-vm-check.last`), `${now()}\n`);
  tick(3600);
  wd();
  assert.match(sent(), /claude-vm-check has not finished a run in 5 min \(last: 2026-12-04 12:30:00\)/);
  fs.rmSync(f('sent'));
  fs.rmSync(r(`${ST}/alerted`));
  tick(3600);
  w(r(`${RN}/claude-vm-check.last`), `${now() - 60}\n`);
  wd();
  assert.equal(sent(), '');
  // early in a boot: not yet
  reboot(120);
  wd();
  assert.equal(sent(), '');
});

test('wifi-watchdog --test: one restart, timed, in the journal', () => {
  const a = wd(['--test']);
  assert.equal(a.code, 0, a.out);
  assert.match(journal(), /wifi restart: testing \(NetworkManager, wlp1s0\)\nwifi restart: back after 2 s\n/);
  w(f('router-down'));
  assert.equal(wd(['--test']).code, 1);
  assert.match(journal(), /wifi restart: FAIL: the router did not answer within 120 s/);
});

// --- claude-vm-check ---
const fileTime = (p, t) => fs.utimesSync(p, t, t);

test('claude-vm-check: all well sends nothing and stamps its run; a wall off its hash is reloaded and alerted; a wall that will not load stops the VM', () => {
  let a = check();
  assert.deepEqual([a.code, sent()], [0, ''], a.out);
  assert.equal(read(r(`${RN}/claude-vm-check.last`)), `${now()}\n`);
  assert.ok(log().includes('claude-vm-wall verify'));
  w(f('wall-bad'));
  tick(60);
  a = check();
  assert.equal(a.code, 0, a.out);
  assert.ok(log().includes('claude-vm-wall load'));
  assert.equal(read(r(`${ST}/claude-vm-check.wall-reloaded`)), `${now()}\n`);
  assert.match(sent(), /^claude-vm-check: the host wall was not as loaded \(the table differs from its hash\): reloaded\n$/);
  // again the same day: reloaded, alerted once
  w(f('wall-bad'));
  tick(60);
  check();
  assert.equal(read(r(`${ST}/claude-vm-check.wall-reloaded`)), `${now()}\n`);
  assert.equal(sent().split('\n').filter(Boolean).length, 1);
  // a reload that fails: fail closed
  w(f('wall-bad'));
  w(f('load-fail'));
  tick(60);
  check();
  assert.ok(log().includes('virsh destroy claude-vm'), log().join('\n'));
  assert.equal(read(f('vmstate')), 'shut off\n');
  assert.match(sent(), /the host wall did not load again \(claude-vm-wall: FAIL: nft -f failed\): claude-vm stopped \(virsh destroy\)/);
  // the VM stopped: the wall is not checked (the hook loads it as the VM starts)
  fs.rmSync(f('log'));
  tick(60);
  check();
  assert.ok(!log().some((l) => l.startsWith('claude-vm-wall')));
});

test("claude-vm-check: verify's pause leaves the wall to verify for 5 min at most", () => {
  w(f('wall-bad'));
  w(r(`${RN}/claude-vm-check.pause`));
  fileTime(r(`${RN}/claude-vm-check.pause`), now() - 100);
  const a = check();
  assert.match(a.out, /left to verify/);
  assert.ok(!log().includes('claude-vm-wall load'));
  fileTime(r(`${RN}/claude-vm-check.pause`), now() - 301);
  check();
  assert.ok(log().includes('claude-vm-wall load'));
});

// Fix 1b item 15: verify's 90 s drill reloads the wall through this check; under its own key it does not use
// up the day's real alert.
test("claude-vm-check: a reload during verify's drill is a log line only (W113); a real reload after it still alerts", () => {
  const D = r(`${RN}/claude-vm-check.drill`);
  w(D, `${now()}\n`);
  fileTime(D, now() - 30);
  w(f('wall-bad'));
  check();
  assert.ok(log().includes('claude-vm-wall load'));
  assert.match(log().join('\n'), /^curl .*verify's drill: the host wall was not as loaded.*\/log$/m);
  assert.doesNotMatch(log().join('\n'), /\/fail$/m, 'the check is not marked down');
  assert.equal(sent().split('\n').filter(Boolean).length, 0);
  // the drill is over (its mark over 120 s old): a real reload the same day alerts
  fileTime(D, now() - 121);
  tick(60);
  w(f('wall-bad'));
  check();
  assert.equal(sent().split('\n').filter(Boolean).length, 1, sent());
  assert.match(sent().split('\n').filter(Boolean)[0], /^claude-vm-check: the host wall was not as loaded/);
});

// Fix 1b item 9: an interrupted verify, or anything else, can leave the VM without its own wall.
test('claude-vm-check hourly: the guest wall is listed in the VM while it runs; missing alerts', () => {
  check();
  assert.ok(log().includes('claude-vm guest-wall'));
  assert.equal(sent(), '');
  w(f('gw-fail'));
  tick(3600);
  check();
  assert.match(sent(), /the VM's own wall is not loaded \(claude-vm: FAIL: the guest wall \(table inet claude_guest_wall\) is not loaded in claude-vm\)/);
  fs.rmSync(f('log'));
  w(f('vmstate'), 'shut off\n');
  tick(3600);
  check();
  assert.ok(!log().includes('claude-vm guest-wall'));
});

// Fix 2 item 7: verify removes the guest wall for a step, and a booting VM loads it late: neither alerts; the
// check waits, due, and runs on the first minute after.
test('claude-vm-check: the guest wall waits while verify runs (30 min at most) and in the VM\'s first 5 min, then is checked', () => {
  const V = () => r(`${RN}/claude-vm-check.verify`), S = () => r(`${RN}/claude-vm.started`); // fresh() makes a new root
  const gw = () => log().filter((l) => l === 'claude-vm guest-wall').length;
  w(f('gw-fail'));
  w(V());
  fileTime(V(), now() - 600);
  let a = check();
  assert.match(a.out, /the VM's own wall is checked once claude-vm verify ends/);
  assert.deepEqual([gw(), sent()], [0, '']);
  tick(60);
  check();
  assert.deepEqual([gw(), sent()], [0, '']);
  // verify ended (its exit removes the mark): the next minute checks it, once
  fs.rmSync(V());
  tick(60);
  check();
  assert.equal(gw(), 1);
  assert.match(sent(), /the VM's own wall is not loaded/);
  tick(60);
  check();
  assert.equal(gw(), 1);
  // a mark 30 min old is a verify that died: no wait
  fresh();
  w(f('gw-fail'));
  w(V());
  fileTime(V(), now() - 1800);
  check();
  assert.equal(gw(), 1);
  assert.match(sent(), /the VM's own wall is not loaded/);
  // the VM started 2 min ago: waits until it is up 5 min
  fresh();
  w(f('gw-fail'));
  w(S(), `${now() - 120}\n`);
  a = check();
  assert.match(a.out, /the VM's own wall is checked once the VM is up 5 min/);
  assert.deepEqual([gw(), sent()], [0, '']);
  tick(120);
  check();
  assert.equal(gw(), 0);
  tick(60);
  check();
  assert.equal(gw(), 1);
  assert.match(sent(), /the VM's own wall is not loaded/);
  // a start or a mark from the future holds nothing; the VM stopped clears the due check
  fresh();
  w(f('gw-fail'));
  w(S(), `${now() + 600}\n`);
  w(V());
  fileTime(V(), now() + 600);
  check();
  assert.equal(gw(), 1);
  fresh();
  w(V());
  fileTime(V(), now() - 60);
  check();
  w(f('vmstate'), 'shut off\n');
  fs.rmSync(V());
  tick(60);
  check();
  assert.equal(gw(), 0);
  assert.ok(!fs.existsSync(r(`${RN}/claude-vm-check.guest-wall-due`)));
});

// Fix 2 item 5: a VM check of its own goes up again once the VM is fine: an hourly success ping.
test('claude-vm-check: with VM_HC_URL an hourly run with nothing to alert pings success; an alert, sent or sent today, or a queued one holds it', () => {
  const pings = () => log().filter((l) => /^curl .* https:\/\/hc\.example\/ping\/vm$/.test(l)).length;
  check();
  assert.ok(!log().some((l) => /^curl /.test(l)), log().join('\n')); // the box's check never gets one
  conf('VM_HC_URL', 'https://hc.example/ping/vm');
  tick(3600);
  check();
  assert.equal(pings(), 1);
  assert.ok(log().some((l) => /--data-raw claude-vm-check: OK: nothing to alert in the hourly run https:\/\/hc\.example\/ping\/vm$/.test(l)), log().join('\n'));
  tick(60);
  check();
  assert.equal(pings(), 1); // hourly only
  // the VM down: its alert, then the same alert already sent today, each hold the hourly ping (W195: the
  // alert's own ping just before it is the one more)
  w(f('vmstate'), 'shut off\n');
  for (let i = 0; i < 4; i++) { tick(60); check(); }
  assert.match(sent(), /claude-vm is shut off for 3 min/);
  tick(3600);
  const a = check();
  assert.match(a.out, /claude-vm is shut off .*\(alerted today\)/);
  assert.equal(pings(), 2);
  // up again: the next hourly run pings
  w(f('vmstate'), 'running\n');
  tick(3600);
  check();
  assert.equal(pings(), 3);
  // an alert queued (healthchecks down): no ping while it waits
  w(f('hc-down'));
  w(f('wall-bad'));
  tick(3600);
  check();
  assert.equal(pings(), 3);
  assert.ok(fs.readdirSync(r(`${ST}/claude-vm-alerts-pending`)).length > 0);
  // still down an hour later, nothing new: the queue holds the ping
  tick(3600);
  check();
  assert.equal(pings(), 3);
  // healthchecks back: the next run sends the queued alert first, and that run does not ping
  fs.rmSync(f('hc-down'));
  tick(3600);
  check();
  assert.equal(pings(), 3);
  assert.deepEqual(fs.readdirSync(r(`${ST}/claude-vm-alerts-pending`)), []);
  assert.match(sent(), /the host wall was not as loaded/);
  tick(3600);
  check();
  assert.equal(pings(), 4);
});

// Fix 1b item 19: VM_HC_URL sends the VM's alerts to a check of their own.
test('claude-vm-check: with VM_HC_URL its alerts go there, not to the box\'s check', () => {
  conf('VM_HC_URL', 'https://hc.example/ping/vm');
  w(f('wall-bad'));
  check();
  assert.match(sent(), /the host wall was not as loaded/);
  assert.ok(log().some((l) => /^curl .*https:\/\/hc\.example\/ping\/vm\/fail$/.test(l)), log().join('\n'));
  assert.ok(!log().some((l) => /ping\/x/.test(l)));
  conf('VM_HC_URL', 'http://hc.example/x');
  tick(60);
  assert.notEqual(check().code, 0);
});

test("claude-vm-check: the router's new public address goes to the wall, checked every 10 min; unknown for an hour alerts and keeps the last", () => {
  check();
  assert.equal(log().filter((l) => l.startsWith('dig ')).length, 1);
  assert.ok(!log().some((l) => l.startsWith('claude-vm-wall set-wan')));
  w(f('dig'), '198.51.100.9\n');
  tick(540);
  check();
  assert.equal(log().filter((l) => l.startsWith('dig ')).length, 1);
  tick(60);
  check();
  assert.ok(log().includes('claude-vm-wall set-wan 198.51.100.9'));
  assert.equal(read(r(`${ST}/claude-vm-wan4`)), '198.51.100.9\n');
  for (const bad of ['', ';; connection timed out\n', '256.1.1.1\n', '198.51.100.9; rm -rf /\n']) {
    w(f('dig'), bad);
    tick(600);
    check();
  }
  assert.equal(log().filter((l) => l.startsWith('claude-vm-wall set-wan')).length, 1);
  assert.equal(sent(), '');
  tick(600);
  check();
  tick(600);
  check(); // 50 min unknown
  assert.equal(sent(), '');
  tick(600);
  check();
  assert.match(sent(), /the router's public address has been unknown for 60 min .*: the wall keeps 198\.51\.100\.9/);
  assert.equal(read(r(`${ST}/claude-vm-wan4`)), '198.51.100.9\n');
  // set-wan refused: an alert
  fresh();
  exe(join(BIN, 'claude-vm-wall'), 'echo "claude-vm-wall $*" >>"$FAKE/log"; [ "$1" != set-wan ] || { echo "claude-vm-wall: FAIL: nft failed"; exit 1; }');
  w(f('dig'), '198.51.100.9\n');
  check();
  assert.match(sent(), /the router's public address is now 198\.51\.100\.9, but the wall did not take it: claude-vm-wall: FAIL: nft failed/);
});

test('claude-vm-check: qemu OOM-killed is started once in 24 h with an alert; a second kill within 24 h leaves it stopped', () => {
  const ev = () => r('sys/fs/cgroup/machine.slice/memory.events');
  const kill = (n) => w(ev(), read(ev()).replace(/^oom_kill \d+$/m, `oom_kill ${n}`));
  check();
  kill(1);
  w(f('vmstate'), 'shut off\n');
  tick(60);
  let a = check();
  assert.equal(a.code, 0, a.out);
  assert.ok(log().includes('virsh start claude-vm'));
  assert.match(sent(), /^claude-vm-check: qemu was OOM-killed \(oom_kill 0 -> 1\): claude-vm started again \(once per 24 h/);
  // a second kill 2 h later: no start
  kill(2);
  w(f('vmstate'), 'shut off\n');
  tick(7200);
  fs.rmSync(f('log'));
  check();
  assert.ok(!log().some((l) => / start /.test(l)));
  assert.match(sent(), /qemu was OOM-killed again within 24 h \(oom_kill 1 -> 2\): claude-vm stays stopped/);
  // it stays down: the down alert follows, the kill is not acted on again
  tick(60);
  check();
  tick(180);
  check();
  assert.ok(!log().some((l) => / start /.test(l)));
  assert.match(sent(), /claude-vm is shut off for 4 min: sudo claude-vm start/);
  // a day after the first start: the next kill starts it again
  w(f('vmstate'), 'running\n');
  w(f('clock'), `${T0 + 60 + DAY}\n`);
  check();
  kill(3);
  w(f('vmstate'), 'crashed\n');
  tick(60);
  check();
  assert.ok(log().some((l) => / start claude-vm$/.test(l)));
});

test('claude-vm-check: a kill seen while libvirt still says running is acted on when it says shut off; a failed start alerts', () => {
  const ev = () => r('sys/fs/cgroup/machine.slice/memory.events');
  check();
  w(ev(), read(ev()).replace(/^oom_kill 0$/m, 'oom_kill 1'));
  tick(60);
  check();
  assert.match(sent(), /an OOM kill in machine\.slice \(oom_kill 0 -> 1\) while claude-vm is running/);
  w(f('vmstate'), 'shut off\n');
  w(f('start-fail'));
  tick(60);
  check();
  assert.match(sent(), /qemu was OOM-killed \(oom_kill 0 -> 1\) and claude-vm did not start again: error: no memory/);
  // over 10 min later: the kill is no longer acted on
  fresh();
  check();
  w(ev(), read(ev()).replace(/^oom_kill 0$/m, 'oom_kill 1'));
  tick(60);
  check();
  w(f('vmstate'), 'shut off\n');
  tick(601);
  fs.rmSync(f('log'));
  check();
  assert.ok(!log().some((l) => / start /.test(l)));
});

test('claude-vm-check: an unreadable OOM counter alerts and starts nothing; no slice yet with the VM never started is quiet; an unknown VM state is not "down" quiet', () => {
  const ev = () => r('sys/fs/cgroup/machine.slice/memory.events');
  w(ev(), 'oom_kill many\n');
  w(f('vmstate'), 'shut off\n');
  check();
  assert.match(sent(), /cannot read oom_kill in \S+memory\.events: an OOM kill of the VM would go unseen \(no restart\)/);
  assert.ok(!log().some((l) => / start /.test(l)));
  fresh();
  fs.rmSync(ev());
  w(f('vmstate'), 'running\n');
  check();
  assert.match(sent(), /cannot read oom_kill/);
  fresh();
  fs.rmSync(ev());
  w(f('vmstate'), 'shut off\n');
  setUp(100);
  check();
  assert.equal(sent(), '');
  // virsh fails: the wall is still checked, and 3 min later the state alerts as unknown
  fresh();
  w(f('virsh-fail'));
  check();
  assert.ok(log().includes('claude-vm-wall verify'));
  tick(180);
  check();
  assert.match(sent(), /claude-vm is unknown \(virsh\) for 3 min/);
});

test('a123 claude-vm-check hourly: the phone terminal\'s claude-term@ units are watched for restarts as the others', () => {
  w(r(`${ST}/claude-vm-enabled`), 'time=1 mode=login\n');
  w(f('status'), 'vm: running\nsign-in: logged in\nclaude-rc@saku: active, restarts 0\nclaude-term@saku: active, restarts 0\n');
  check();
  assert.equal(read(r(`${ST}/claude-vm-check.nrestarts`)), `time=${now()}\nclaude-rc@saku 0\nclaude-term@saku 0\n`);
  w(f('status'), 'vm: running\nsign-in: logged in\nclaude-rc@saku: active, restarts 0\nclaude-term@saku: active, restarts 4\n');
  tick(3600);
  check();
  assert.match(sent(), /session units restarting \(NRestarts up 3 or more in an hour\): claude-term@saku 0 -> 4/);
});

test('claude-vm-check hourly: status and NRestarts only once enabled; a rise of 3 in an hour alerts, 2 does not', () => {
  w(f('status'), 'vm: running\nsign-in: logged in\nclaude-rc@saku: active, restarts 1\nclaude-rc@kanri: active, restarts 0\n');
  check();
  assert.ok(!log().some((l) => l.startsWith('claude-vm status')));
  w(r(`${ST}/claude-vm-enabled`), 'time=1 mode=login\n');
  fs.rmSync(r(`${RN}/claude-vm-check.hourly`));
  check();
  assert.ok(log().includes('claude-vm status'));
  assert.equal(read(r(`${ST}/claude-vm-check.nrestarts`)), `time=${now()}\nclaude-rc@saku 1\nclaude-rc@kanri 0\n`);
  tick(1800);
  fs.rmSync(f('log'));
  check();
  assert.ok(!log().some((l) => l.startsWith('claude-vm status')), 'hourly');
  w(f('status'), 'vm: running\nsign-in: logged in\nclaude-rc@saku: active, restarts 3\nclaude-rc@kanri: active, restarts 0\n');
  tick(1800);
  check();
  assert.ok(log().includes('claude-vm status'));
  assert.equal(sent(), '');
  w(f('status'), 'vm: running\nsign-in: logged in\nclaude-rc@saku: active, restarts 6\nclaude-rc@kanri: active, restarts 0\n');
  tick(3600);
  check();
  assert.match(sent(), /session units restarting \(NRestarts up 3 or more in an hour\): claude-rc@saku 3 -> 6/);
  // a sample over 2 h old is a new base, not a rise
  fs.rmSync(f('sent'));
  w(f('status'), 'vm: running\nsign-in: logged in\nclaude-rc@saku: active, restarts 20\nclaude-rc@kanri: active, restarts 0\n');
  w(f('clock'), `${now() + 3 * 3600 + DAY}\n`);
  check();
  assert.equal(sent(), '');
  // status failing: an alert with its lines
  w(f('status'), 'vm: running\nsign-in: not logged in\nclaude-rc@saku: failed, restarts 20\n');
  w(f('status-rc'), '1');
  tick(3600);
  check();
  assert.match(sent(), /claude-vm status \(exit 1\): sign-in: not logged in; claude-rc@saku: failed, restarts 20/);
  // the VM not running: no status
  fs.rmSync(f('log'));
  w(f('vmstate'), 'shut off\n');
  tick(3600);
  check();
  assert.ok(!log().some((l) => l.startsWith('claude-vm status')));
});

test('claude-vm-check hourly: a ~/.claude link replaced in the VM reaches the status alert by name (vm-parity R-7)', () => {
  w(r(`${ST}/claude-vm-enabled`), 'time=1 mode=login\n');
  w(f('status'), "vm: running\nsign-in: logged in\nclaude-rc@saku: active, restarts 0\nbase: 1111111 installed (the pin)\nrules: 2222222 installed (the pin)\nlinks: ~/.claude/agents is not root's link to /opt/claude-vm/base/current/claude/agents\n");
  w(f('status-rc'), '1');
  check();
  assert.ok(log().includes('claude-vm status'));
  assert.match(sent(), /claude-vm status \(exit 1\): .*links: ~\/\.claude\/agents is not root's link to \/opt\/claude-vm\/base\/current\/claude\/agents/);
});

test('claude-vm-check hourly (vm-parity fix round 2 item 5, part 2a F-1): stop gate errors alert when the newest is later than the last run saw, also when an old one aged out the same hour; the same errors ping; a count from before F-1 is compared once', () => {
  w(r(`${ST}/claude-vm-enabled`), 'time=1 mode=login\n');
  conf('VM_HC_URL', 'https://hc.example/ping/vm');
  const pings = () => log().filter((l) => /^curl .* https:\/\/hc\.example\/ping\/vm$/.test(l)).length;
  const ok = 'vm: running\nsign-in: logged in\nclaude-rc@saku: active, restarts 0\nbase: 1111111 installed (the pin)\nrules: 2222222 installed (the pin)\nlinks: ok\n';
  const hooks = (n, t) => w(f('status'), `${ok}hooks: stop gate errors in 24 h: ${n}${n ? ` (last at ${t ?? 'unknown'}; each allowed a stop; journalctl -t claude-vm-hook in the VM)` : ''}\n`);
  const at = (t) => new Date(t * 1000).toISOString().replace(/^(\S+)T(\d\d:\d\d).*/, '$1 $2 UTC').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const HKE = r(`${ST}/claude-vm-hook-errors.last`);
  const T = now() - 3600; // part 2a review item 2: a time over 15 min ahead of the box counts as no time
  w(f('status-rc'), '0');
  hooks(0);
  check();
  assert.equal(sent(), '');
  assert.equal(pings(), 1);
  assert.equal(read(HKE), '0\n');
  // a rise from the count 0 (the form before F-1): compared as a count once, then the epoch is kept
  hooks(3, T);
  tick(3600);
  check();
  assert.match(sent(), new RegExp(`claude-vm: stop gate errors in 24 h: 3 \\(was 0 at the last hourly check; the last at ${at(T)}; each allowed a stop\\): a session may have ended without its hand-off check \\(journalctl -t claude-vm-hook in the VM; tell Claude\\)`));
  assert.equal(pings(), 1);
  assert.equal(read(HKE), `${T}\n`);
  // the next run, the same errors: no alert, and it pings (round 1 held the ping all day)
  fs.rmSync(f('sent'));
  tick(3600);
  check();
  assert.equal(sent(), '');
  assert.equal(pings(), 2);
  // a newer error: alerted with its time
  hooks(4, T + 100);
  tick(3600);
  check();
  assert.match(sent(), new RegExp(`claude-vm: stop gate error at ${at(T + 100)}, new since the last hourly check \\(4 in 24 h; each allowed a stop\\)`));
  // F-1: an old error aged out and a new one came in the same hour: the count is unchanged, still alerted
  fs.rmSync(f('sent'));
  hooks(4, T + 200);
  tick(3600);
  check();
  assert.match(sent(), new RegExp(`stop gate error at ${at(T + 200)}, new since`));
  assert.equal(read(HKE), `${T + 200}\n`);
  // fewer, the same newest: no alert; unknown and none: nothing alerted, the epoch kept
  fs.rmSync(f('sent'));
  hooks(1, T + 200);
  tick(3600);
  check();
  w(f('status'), `${ok}hooks: unknown (the journal could not be read)\n`);
  tick(3600);
  check();
  hooks(0);
  tick(3600);
  check();
  assert.equal(sent(), '');
  assert.equal(read(HKE), `${T + 200}\n`);
  // errors with no time (part 2a review item 2: a guest older than the box): a rise over the last count alerts
  // once, the same count on the next run does not and pings; the epoch kept
  hooks(2);
  tick(3600);
  check();
  assert.match(sent(), /claude-vm: stop gate errors in 24 h: 2, time unknown \(each allowed a stop\)/);
  assert.equal(read(HKE), `${T + 200}\n`);
  fs.rmSync(f('sent'));
  const p0 = pings();
  tick(3600);
  check();
  assert.equal(sent(), '');
  assert.equal(pings(), p0 + 1);
  // the old form (no "(last at" at all), a rise: alerted once
  w(f('status'), `${ok}hooks: stop gate errors in 24 h: 3\n`);
  tick(3600);
  check();
  assert.match(sent(), /stop gate errors in 24 h: 3, time unknown/);
  fs.rmSync(f('sent'));
  tick(3600);
  check();
  assert.equal(sent(), '');
  // dated ahead of the box (VM clock ahead): never stored, so a real error after it still alerts
  hooks(4, now() + 7200);
  tick(3600);
  check();
  assert.match(sent(), /stop gate errors in 24 h: 4, time unknown \(dated ahead of the box: VM clock ahead\?\)/);
  assert.equal(read(HKE), `${T + 200}\n`);
  fs.rmSync(f('sent'));
  hooks(5, now() + 3000); // 10 min before the next hourly run
  tick(3600);
  check();
  assert.match(sent(), /stop gate error at .*, new since the last hourly check \(5 in 24 h/);
  fs.rmSync(f('sent'));
  // a count from before F-1 above the new count: no alert, the epoch stored
  w(HKE, '5\n');
  hooks(2, T + 300);
  tick(3600);
  check();
  assert.equal(sent(), '');
  assert.equal(read(HKE), `${T + 300}\n`);
  // part 2a re-review B: (1) the VM clock stepped back: a new error dated before the stored epoch, the count rising
  const HKC = r(`${ST}/claude-vm-hook-errors.count`), HKF = r(`${ST}/claude-vm-hook-errors.future`);
  hooks(3, T + 300 - 1800);
  tick(3600);
  check();
  assert.match(sent(), /stop gate error at .*, new since the last hourly check \(3 in 24 h/);
  fs.rmSync(f('sent'));
  // (2) one dated ahead with the count unchanged (an older one aged out): alerted once, not on the next run
  w(HKC, '1\n');
  fs.rmSync(HKF, { force: true });
  hooks(1, now() + 3600 + 7200);
  tick(3600);
  check();
  assert.match(sent(), /stop gate errors in 24 h: 1, time unknown \(dated ahead of the box: VM clock ahead\?\)/);
  fs.rmSync(f('sent'));
  tick(3600);
  check();
  assert.equal(sent(), '');
  // (3) the stored epoch in the future (a box clock corrected back), a new error now, the count rising
  w(HKE, `${now() + 7200}\n`);
  w(HKC, '1\n');
  hooks(2, now() + 3600 - 60);
  tick(3600);
  check();
  assert.match(sent(), /stop gate error at .*, new since the last hourly check \(2 in 24 h/);
});

test('claude-vm-check hourly (vm-parity fix round 2 item 6): a STALE pin, with the status green, alerts once per kind and pin under its own state, again after 24 h; the runs between ping', () => {
  w(r(`${ST}/claude-vm-enabled`), 'time=1 mode=login\n');
  conf('VM_HC_URL', 'https://hc.example/ping/vm');
  const pings = () => log().filter((l) => /^curl .* https:\/\/hc\.example\/ping\/vm$/.test(l)).length;
  const ok = 'vm: running\nsign-in: logged in\nclaude-rc@saku: active, restarts 0\nrules: 2222222 installed (the pin)\nlinks: ok\nhooks: stop gate errors in 24 h: 0\n';
  const stale = (k, p) => `${k}: STALE: pin ${p} behind origin/main for over 24 h with changes in its copied files (run sudo claude-vm base-advance on the box)\n`;
  const BST = r(`${ST}/claude-vm-base-stale`);
  w(f('status-rc'), '0');
  // (a) the first STALE run: its own alert (never the vm-status one: the status exits 0)
  w(f('status'), `${ok}base: 1111111 installed (the pin)\n${stale('base', '1111111')}`);
  check();
  assert.match(sent(), /^claude-vm-check: claude-vm: base: STALE: pin 1111111 behind origin\/main for over 24 h with changes in its copied files \(run sudo claude-vm base-advance on the box\)$/m);
  assert.doesNotMatch(sent(), /claude-vm status \(exit/);
  assert.equal(pings(), 0);
  assert.match(read(BST), /^base 1111111 \d+\n$/);
  // (b) the next hour, the same pin: no alert, the run pings
  fs.rmSync(f('sent'));
  tick(3600);
  check();
  assert.equal(sent(), '');
  assert.equal(pings(), 1);
  // (c) 24 h after the alert: a reminder
  tick(23 * 3600);
  check();
  assert.match(sent(), /claude-vm: base: STALE: pin 1111111 /);
  // a second kind, then a new pin: each alerted at once; the old pin's entry goes
  fs.rmSync(f('sent'));
  w(f('status'), `${ok}base: 1111111 installed (the pin)\n${stale('base', '1111111')}${stale('rules', '2222222')}`);
  tick(3600);
  check();
  assert.match(sent(), /claude-vm: rules: STALE: pin 2222222 /);
  assert.doesNotMatch(sent(), /base: STALE/);
  fs.rmSync(f('sent'));
  w(f('status'), `${ok}base: 3333333 installed (the pin)\n${stale('base', '3333333')}${stale('rules', '2222222')}`);
  tick(3600);
  check();
  assert.match(sent(), /claude-vm: base: STALE: pin 3333333 /);
  assert.doesNotMatch(sent(), /rules: STALE/);
  assert.match(read(BST), /^base 3333333 \d+\nrules 2222222 \d+\n$/);
  // vm-parity third round (code review 3 finding 3): the VM half of status fails (base: unknown, no links: line):
  // the state stays, so the next STALE run of the same pins raises no alert
  fs.rmSync(f('sent'), { force: true });
  w(f('status'), 'vm: running\nsign-in: logged in\nbase: unknown (the VM did not answer)\nrules: unknown (the VM did not answer)\n');
  tick(3600);
  check();
  assert.match(read(BST), /^base 3333333 \d+\nrules 2222222 \d+\n$/);
  fs.rmSync(f('sent'), { force: true });
  w(f('status'), `${ok}base: 3333333 installed (the pin)\n${stale('base', '3333333')}${stale('rules', '2222222')}`);
  tick(3600);
  check();
  assert.doesNotMatch(fs.existsSync(f('sent')) ? read(f('sent')) : '', /STALE/);
  w(f('sent'), '');
  // no longer STALE (base-advance): the state goes, the run pings
  fs.rmSync(f('sent'));
  const p0 = pings();
  w(f('status'), `${ok}base: 3333333 installed (the pin)\n`);
  tick(3600);
  check();
  assert.equal(sent(), '');
  assert.ok(!fs.existsSync(BST));
  assert.equal(pings(), p0 + 1);
});

test('claude-vm-check hourly: the bundles (none after 36 h, the newest over 36 h old, a FAIL) and the other timers last runs', () => {
  const B = () => r(`${ST}/claude-vm-bundles`);
  check();
  assert.equal(sent(), '');
  w(r(`${ST}/claude-vm-check.first`), `${now() - 37 * 3600}\n`);
  tick(3600);
  check();
  assert.match(sent(), /no bundle in \S+claude-vm-bundles after 36 h/);
  fresh();
  w(join(B(), '2026-12-02/saku.bundle'), 'b');
  fileTime(join(B(), '2026-12-02/saku.bundle'), now() - 35 * 3600);
  w(join(B(), '2026-12-01/saku.bundle'), 'b');
  fileTime(join(B(), '2026-12-01/saku.bundle'), now() - 60 * 3600);
  w(join(B(), 'last-run'), '2026-12-03T03:00:00Z claude-vm-bundle: OK: 3 bundles\n');
  check();
  assert.equal(sent(), '');
  fileTime(join(B(), '2026-12-02/saku.bundle'), now() - 37 * 3600);
  w(join(B(), 'last-run'), '2026-12-02T03:00:00Z claude-vm-bundle: OK: 3 bundles\n2026-12-03T03:00:00Z claude-vm-bundle: FAIL: tora-v2: ssh failed\n');
  tick(3600);
  check();
  assert.match(sent(), /the newest bundle in \S+ is 38 h old \(over 36 h\)/);
  assert.match(sent(), /the last bundle run failed: tora-v2: ssh failed/);
  // fix 2 item 6: an OK run that skipped a branch alerts, naming it and the copy kept
  fileTime(join(B(), '2026-12-02/saku.bundle'), now() - 3600);
  w(join(B(), 'last-run'), '2026-12-03T03:00:00Z claude-vm-bundle: OK: 2 repos bundled in /x (1M); 1 branch(es) skipped (over twice PUSH_MAX_MB): saku big (kept: 2026-11-01/saku.bundle); 0 old day(s) removed, 30 days kept\n');
  tick(3600);
  check();
  assert.match(sent(), /^claude-vm-check: the last bundle run skipped branches over twice PUSH_MAX_MB, in none of its bundles \(split or delete them in the VM; box-push refuses them over PUSH_MAX_MB\): saku big \(kept: 2026-11-01\/saku\.bundle\)$/m);
  // the timers: each once enabled, from its own stamp
  fresh();
  unit('wifi-watchdog.timer', { enabled: 'enabled' });
  unit('backups-check.timer', { enabled: 'enabled' });
  w(r(`${RN}/wifi-watchdog.last`), `${now() - 30}\n`);
  w(r(`${ST}/backups-check.last`), `${now() - 25 * 3600}\n`);
  check();
  assert.equal(sent(), '');
  w(r(`${RN}/wifi-watchdog.last`), `${now() - 301}\n`);
  w(r(`${ST}/backups-check.last`), `${now() - 27 * 3600}\n`);
  tick(3600);
  check();
  assert.match(sent(), /wifi-watchdog last finished a run 65 min ago \(over 5 min\)/);
  assert.match(sent(), /backups-check last finished a run 1680 min ago \(over 1560 min\)/);
  // never ran: wifi-watchdog from the boot, backups-check from this check's first run
  fresh();
  unit('wifi-watchdog.timer', { enabled: 'enabled' });
  unit('backups-check.timer', { enabled: 'enabled' });
  check();
  assert.match(sent(), /wifi-watchdog has not finished a run \(over 5 min waited\)/);
  assert.doesNotMatch(sent(), /backups-check/);
});

test('claude-vm-check: cloud-rules-check last ran over 26 h ago, or never since its timer file came: an alert; a box whose own checks are older than that file: none', () => {
  const aged = (h) => { const t = r('etc/systemd/system/cloud-rules-check.timer'); w(t, '[Timer]\n'); fileTime(t, now() - h * 3600); };
  const first = () => { w(r(`${ST}/claude-vm-check.first`), `${now() - 30 * 86400}\n`); unit('cloud-rules-check.timer', { enabled: 'enabled' }); };
  for (const [h, last, want] of [[1, null, null], [25, null, null], [27, null, /cloud-rules-check has not finished a run \(over 1560 min waited\)/],
    [900, 25, null], [900, 27, /cloud-rules-check last finished a run 1620 min ago \(over 1560 min\)/]]) {
    fresh();
    first();
    aged(h);
    if (last) w(r(`${ST}/cloud-rules-check.last`), `${now() - last * 3600}\n`);
    check();
    const s = sent().split('\n').filter((l) => /cloud-rules/.test(l)).join('\n');
    if (want) assert.match(s, want, `${h} ${last}`); else assert.equal(s, '', `${h} ${last}`);
  }
  // not installed or not enabled: nothing said
  fresh();
  check();
  assert.doesNotMatch(sent(), /cloud-rules/);
});

test('claude-vm-check: the quick check after a boot runs wall-check once per boot, from 10 min up', () => {
  setUp(300);
  check();
  assert.ok(!log().some((l) => l.startsWith('claude-vm wall-check')));
  setUp(600);
  check();
  tick(60);
  check();
  assert.equal(log().filter((l) => l === 'claude-vm wall-check').length, 1);
  reboot(600);
  w(f('wc-rc'), '1');
  tick(60);
  check();
  assert.equal(log().filter((l) => l === 'claude-vm wall-check').length, 2);
  assert.match(sent(), /after the boot, claude-vm wall-check failed: wall-check: PASS/);
});

test('claude-vm-check: one run at a time; not root, a bad conf or arguments stop it', () => {
  fs.mkdirSync(r(RN), { recursive: true });
  const p = spawnSync(join(ALLOW, 'bash'), ['-c', `exec 9>"${r(`${RN}/claude-vm-check.lock`)}"; flock -n 9; "${join(ALLOW, 'bash')}" "${join(VM, 'claude-vm-check.sh')}"; echo "exit $?"`], { encoding: 'utf8', env: ENV() });
  assert.equal(p.stdout, 'exit 0\n');
  assert.ok(!log().length, 'nothing ran under the held lock');
  assert.match(check({ FAKE_UID: '1000' }).out, /run as root/);
  assert.equal(run('claude-vm-check.sh', ['x']).code, 2);
  conf('VM_NAME', 'BadName');
  const a = check();
  assert.equal(a.code, 1);
  assert.match(sent(), /VM_NAME='BadName' .* is not valid: the VM is unchecked/);
});

// --- backups-check ---
const HOME = 'home/owner/.local/share';
const dayOf = (d) => new Date((T0 + d * DAY) * 1000).toISOString().slice(0, 10);
function backup(app, d, { body = gzipSync('SQLite format 3\0data'), mtime } = {}) {
  const p = r(`${HOME}/${app}/backups/${app}-${dayOf(d)}.db.gz`);
  w(p, body);
  fs.chmodSync(p, 0o600);
  const t = mtime ?? T0 + d * DAY - 12 * 3600 + 600; // 00:10 that day
  fileTime(p, t);
  return p;
}
function backupsReady() {
  for (const app of ['tora', 'saku']) {
    fs.mkdirSync(r(`${HOME}/${app}/backups`), { recursive: true });
    fs.chmodSync(r(`${HOME}/${app}/backups`), 0o700);
    for (let d = -29; d <= 0; d++) backup(app, d);
    backup(app, -64); // the monthly first ones
    backup(app, -34);
  }
}

test('backups-check: fresh, whole, private copies pass and stamp the run; an empty, corrupt or stale newest fails', () => {
  backupsReady();
  let a = backups();
  assert.equal(a.code, 0, a.out);
  assert.match(a.out, /^backups-check: tora: newest 2026-12-04, 32 copies in \S+tora\/backups\nbackups-check: tora: OK\n/);
  assert.match(a.out, /backups-check: OK\n$/);
  assert.equal(read(r(`${ST}/backups-check.last`)), `${now()}\n`);
  assert.equal(sent(), '');
  const cases = [
    [() => backup('tora', 0, { mtime: T0 - 37 * 3600 }), /tora: the newest copy \(tora-2026-12-04\.db\.gz\) is 37 h old \(over 36 h\)/],
    [() => { fs.rmSync(backup('tora', 0)); backup('tora', -1, { mtime: T0 - 37 * 3600 }); }, /tora: the newest copy \(tora-2026-12-03\.db\.gz\) is 37 h old/],
    [() => backup('tora', 0, { body: '' }), /tora: tora-2026-12-04\.db\.gz is empty/],
    [() => backup('saku', 0, { body: gzipSync('x').subarray(0, 12) }), /saku: saku-2026-12-04\.db\.gz fails gzip -t/],
    [() => { for (let d = -3; d <= 0; d++) fs.rmSync(backup('saku', d)); }, /saku: the newest copy is dated 2026-11-30 \(over 3 days before today\)/],
    // fix 1b item 22: with every folder above it open to others, the alert names the command
    [() => fs.chmodSync(r(`${HOME}/tora/backups`), 0o755), /tora: others can list \S+ \(mode 755\): run chmod 700 \/home\/owner\/\.local\/share\/tora\/backups$/m],
    [() => { fs.chmodSync(r(`${HOME}/tora/backups`), 0o711); fs.chmodSync(backup('tora', -5), 0o644); }, /others can read the copies in \S+ \(folder mode 711, tora-2026-11-29\.db\.gz readable\)/],
    [() => fs.rmSync(r(`${HOME}/saku/backups`), { recursive: true }), /saku: \S+saku\/backups is missing/],
    [() => { for (const n of fs.readdirSync(r(`${HOME}/saku/backups`))) fs.rmSync(r(`${HOME}/saku/backups/${n}`)); }, /saku: no saku-<date>\.db\.gz in \S+/],
    [() => conf('OWNER_USER', 'nobody'), /tora: its folder is unknown: set TORA_BACKUP_DIR/],
    [() => conf('SAKU_BACKUP_DIR', 'relative/dir'), /saku: its folder is unknown/],
    [() => conf('SAKU_BACKUP_DIR', '/srv/../etc'), /saku: its folder is unknown/],
  ];
  for (const [arrange, re] of cases) {
    fresh();
    backupsReady();
    arrange();
    a = backups();
    assert.equal(a.code, 1, `${re}\n${a.out}`);
    assert.match(a.out, /backups-check: FAIL \(\d apps\)\n$/);
    assert.match(sent(), re, a.out);
  }
  // Saku's own rule allows 3 days (a long weekend); a copy dated after tomorrow is left out
  fresh();
  backupsReady();
  for (let d = -2; d <= 0; d++) fs.rmSync(backup('saku', d));
  backup('tora', 5);
  a = backups();
  assert.equal(a.code, 0, a.out);
  assert.match(a.out, /tora: newest 2026-12-04, 33 copies/);
  // fix 1b item 22: a 755 folder under a parent others cannot pass (750) is private
  fresh();
  backupsReady();
  fs.chmodSync(r(`${HOME}/tora/backups`), 0o755);
  fs.chmodSync(backup('tora', -5), 0o644);
  fs.chmodSync(r(`${HOME}/tora`), 0o750);
  a = backups();
  assert.equal(a.code, 0, a.out);
  assert.equal(sent(), '');
  fs.chmodSync(r(`${HOME}/tora`), 0o755);
});

test('backups-check: a copy dated within 30 days that the last run saw is gone: an alert; an older one going is the apps own pruning', () => {
  backupsReady();
  assert.equal(backups().code, 0);
  fs.rmSync(backup('tora', -10));
  fs.rmSync(backup('tora', -64));
  w(f('clock'), `${T0 + 600}\n`);
  let a = backups();
  assert.equal(a.code, 1);
  assert.match(sent(), /tora: copies dated within 30 days are gone: 2026-11-24$/m);
  // the next day: the app pruned its oldest (today-30): fine
  fresh();
  backupsReady();
  backups();
  w(f('clock'), `${T0 + DAY}\n`);
  backup('tora', 1);
  backup('saku', 1);
  fs.rmSync(backup('tora', -29));
  a = backups();
  assert.equal(a.code, 0, a.out);
  // a folder this check has seen for 30 days must hold 30 days: the oldest under 29 days fails
  fresh();
  backupsReady();
  for (const d of [-64, -34, -29, -28, -27]) fs.rmSync(backup('saku', d));
  w(r(`${ST}/backups-check.saku.since`), `${dayOf(-31)}\n`);
  a = backups();
  assert.match(sent(), /saku: the oldest copy is 2026-11-08: under 30 days kept/);
  w(r(`${ST}/backups-check.saku.since`), `${dayOf(-5)}\n`);
  fs.rmSync(f('sent'));
  fs.rmSync(r(`${ST}/alerted`));
  assert.equal(backups().code, 0);
  // a conf folder, under the root
  fresh();
  backupsReady();
  fs.renameSync(r(`${HOME}/tora/backups`), r('srv-tora'));
  conf('TORA_BACKUP_DIR', '/srv-tora');
  a = backups();
  assert.equal(a.code, 0, a.out);
  assert.match(a.out, /tora: newest 2026-12-04, 32 copies in \S+\/srv-tora\n/);
  assert.equal(run('backups-check.sh', ['x']).code, 2);
  assert.match(backups({ FAKE_UID: '1000' }).out, /run as root/);
});

test('G52: a guard down at all three looks stops a running VM (not under install or verify\'s mark), else alerts once a day; a VM stopped by a trip alerts the reset steps, not the down alert, and is not started', () => {
  w(f('vmstate'), 'running\n');
  // a guard caught between a crash and its restart (RestartSec=2) is not down: no alert
  unit('claude-vm-guard.service', { state: 'activating' });
  w(f('up-after-sleep'));
  check();
  assert.doesNotMatch(sent(), /is not running/);
  // install or verify under way (the guard's maint mark under 30 min old): the VM keeps running, an alert
  unit('claude-vm-guard.service', { state: 'failed' });
  w(r('run/selfhost-box/claude-vm-guard.maint'));
  fs.utimesSync(r('run/selfhost-box/claude-vm-guard.maint'), now() - 1700, now() - 1700);
  check();
  assert.ok(!log().includes('virsh destroy claude-vm'), log().join('\n'));
  assert.match(sent(), /claude-vm-guard\.service is not running: claude-vm is unwatched/);
  fs.rmSync(f('sent'), { force: true });
  // the mark gone stale: the VM stops, said each time (the hook keeps it down until the guard runs)
  fs.utimesSync(r('run/selfhost-box/claude-vm-guard.maint'), now() - 1800, now() - 1800);
  tick(60);
  check();
  assert.ok(log().includes('virsh destroy claude-vm'), log().join('\n'));
  assert.match(sent(), /claude-vm-guard\.service is not running: claude-vm was stopped \(virsh destroy\) rather than left unwatched/);
  fs.rmSync(f('sent'), { force: true });
  tick(60);
  check();
  assert.doesNotMatch(read(f('sent')) ?? '', /not running/, 'stopped now: the day\'s down alert is already sent');
  unit('claude-vm-guard.service', { state: 'active' });
  w(r('var/lib/selfhost-box/claude-vm-guard.tripped'), '{"why":"the sign-in read by cat"}\n');
  w(f('vmstate'), 'shut off\n');
  for (let i = 0; i < 6; i++) { tick(60); check(); }
  assert.match(sent(), /claude-vm stays stopped after the guard tripped \(the sign-in read by cat\): sign out of all devices at claude\.ai, then sudo claude-vm-guard reset/);
  assert.doesNotMatch(sent(), /is shut off for/);
  assert.ok(!log().some((l) => / start /.test(l)));
});

test('G52: verify\'s own test trip is not alerted while verify runs (its mark under 30 min old), and is once that mark is stale', () => {
  w(r('var/lib/selfhost-box/claude-vm-guard.tripped'), '{"why":"verify\'s test trip: the sign-in read by cat"}\n');
  w(f('vmstate'), 'shut off\n');
  w(r('run/selfhost-box/claude-vm-check.verify'));
  fs.utimesSync(r('run/selfhost-box/claude-vm-check.verify'), T0, T0);
  const a = check();
  assert.match(a.out, /stopped by verify's test trip \(verify resets it\)/);
  assert.doesNotMatch(sent(), /stays stopped/);
  fs.utimesSync(r('run/selfhost-box/claude-vm-check.verify'), T0 - 1800, T0 - 1800);
  check();
  assert.match(sent(), /stays stopped after the guard tripped/);
});

test('G52: claude-vm-guard alert: trips to GUARD_HC_URL (else VM_HC_URL, else the box), weak signs to the VM\'s check (else the box), + a log line; reset marks the trips\' check up', () => {
  const g = (args) => run('claude-vm-guard.sh', args);
  const urls = () => log().filter((l) => /^curl /.test(l)).map((l) => l.split(' ').pop());
  let a = g(['alert', '-', 'tripped']);
  assert.deepEqual(urls(), ['https://hc.example/ping/x/fail'], a.out);
  fs.rmSync(f('log'), { force: true });
  conf('VM_HC_URL', 'https://hc.example/ping/vm');
  g(['alert', '-', 'tripped']);
  g(['alert', 'drops', 'three drops']);
  // W195 fix 1 item 2: a success before each, so a check already down says it too
  const vm2 = ['https://hc.example/ping/vm', 'https://hc.example/ping/vm/fail'];
  assert.deepEqual(urls(), [...vm2, ...vm2]);
  g(['alert', 'drops', 'three more']);
  assert.deepEqual(urls().length, 4, 'a weak alert of the day already sent: neither');
  fs.rmSync(f('log'), { force: true });
  conf('GUARD_HC_URL', 'https://hc.example/ping/guard');
  g(['alert', '-', 'tripped']);
  g(['alert', 'names', 'evil.example']);
  a = g(['alert', '+', 'verify test']);
  assert.deepEqual(urls(), ['https://hc.example/ping/guard', 'https://hc.example/ping/guard/fail', ...vm2, 'https://hc.example/ping/guard/log'], a.out);
  fs.rmSync(f('log'), { force: true });
  conf('VM_HC_URL', '');
  g(['alert', 'mod', 'a module']);
  assert.deepEqual(urls(), ['https://hc.example/ping/x/fail'], 'a weak sign without VM_HC_URL: the box, never the trips\' check');
  fs.rmSync(f('log'), { force: true });
  w(r('var/lib/selfhost-box/claude-vm-guard.tripped'), '{"why":"x"}\n');
  w(r('var/lib/selfhost-box/claude-vm-guard.expect'), '{"wall":"w","rules":30}');
  w(f('vmstate'), 'shut off\n');
  // the guard stops before the trip is cleared (the old one, the file gone, tripped again): no stop, no clear
  w(f('systemctl-fail'));
  a = g(['reset']);
  assert.equal(a.code, 1, a.out);
  assert.match(a.out, /the guard did not stop .*the trip stands/);
  assert.ok(fs.existsSync(r('var/lib/selfhost-box/claude-vm-guard.tripped')));
  fs.rmSync(f('systemctl-fail'));
  fs.rmSync(f('log'), { force: true });
  a = g(['reset']);
  assert.equal(a.code, 0, a.out);
  assert.ok(!fs.existsSync(r('var/lib/selfhost-box/claude-vm-guard.tripped')));
  assert.ok(!fs.existsSync(r('var/lib/selfhost-box/claude-vm-guard.expect')), 'the reset takes the VM as it is');
  assert.deepEqual(urls(), ['https://hc.example/ping/guard']);
  assert.deepEqual(log().filter((l) => l.startsWith('systemctl')), ['systemctl stop claude-vm-guard.service', 'systemctl start claude-vm-guard.service']);
  // without GUARD_HC_URL the reset pings nothing (the VM's check is claude-vm-check's to mark up)
  fs.rmSync(f('log'), { force: true });
  conf('GUARD_HC_URL', '');
  g(['reset']);
  assert.deepEqual(urls(), []);
  // status: the last 20 record lines across both files (just after a rotation the current one is short)
  fs.rmSync(r('var/log/claude-vm-guard'), { recursive: true, force: true }); // the resets' lines and copies (W114)
  assert.match(g(['status']).out, /no record yet/);
  w(r('var/log/claude-vm-guard/record.jsonl.1'), Array.from({ length: 30 }, (_, i) => `{"n":${i}}`).join('\n') + '\n');
  w(r('var/log/claude-vm-guard/record.jsonl'), '{"n":30}\n');
  a = g(['status']);
  assert.equal(a.code, 0, a.out);
  assert.match(a.out, /\{"n":11\}[^]*\{"n":29\}\n\{"n":30\}/);
  assert.doesNotMatch(a.out, /\{"n":10\}/);
});

test('G52 holes 10 and 11: after a trip for the VM\'s own act the reset needs --rebuild (disk kept aside, a new VM through the install) or --keep-disk; each names the sign-in after', () => {
  // a copy of the lib, so $SRC/install.sh is a fake that logs (the real one would build a VM)
  const lib = join(T, 'lib'), TR = r('var/lib/selfhost-box/claude-vm-guard.tripped');
  for (const n of ['claude-vm-guard.sh', 'claude-vm-common.sh', 'claude-vm-guard.py']) w(join(lib, 'claude-vm', n), read(join(VM, n)));
  w(join(lib, 'box', 'box-common.sh'), read(join(OPS, 'box', 'box-common.sh')));
  exe(join(lib, 'claude-vm', 'install.sh'), 'echo "install $*" >>"$FAKE/log"; [ -e "$BOX_ROOT/var/lib/libvirt/images/claude-vm/disk.qcow2" ] && echo "disk there" >>"$FAKE/log"; [ ! -f "$FAKE/install-fail" ]');
  const g = (args) => {
    const p = spawnSync(join(ALLOW, 'bash'), [join(lib, 'claude-vm', 'claude-vm-guard.sh'), ...args], { encoding: 'utf8', env: ENV({}), timeout: 60000 });
    return { code: p.status, out: p.stdout + p.stderr };
  };
  const disk = r('var/lib/libvirt/images/claude-vm/disk.qcow2'), own = '{"time": 1, "why": "the sign-in read by cat", "rebuild": true}\n';
  w(disk, 'old disk');
  w(f('vmstate'), 'shut off\n');
  w(TR, own);
  // a plain reset changes nothing and says why and what each choice costs
  let a = g(['reset']);
  assert.equal(a.code, 1, a.out);
  assert.match(a.out, /the trip was for the VM's own act .*reset --rebuild makes a new VM through the install .*about an hour.*--keep-disk keeps this VM as it is\. Nothing changed/);
  assert.equal(read(TR), own);
  assert.ok(!log().some((l) => /restart|install/.test(l)), log().join('\n'));
  assert.equal(g(['reset', '--other']).code !== 0, true);
  // the check's alert and the hook name the rebuild too
  tick(3600);
  check();
  assert.match(sent(), /stays stopped after the guard tripped .*then sudo claude-vm-guard reset --rebuild \(a new VM: its disk is not trusted after its own act\), then claude-vm signin/);
  // a running VM is not rebuilt; nor without libvirt; nothing moved
  w(f('vmstate'), 'running\n');
  a = g(['reset', '--rebuild']);
  assert.match(a.out, /claude-vm is running: stop it first .*Nothing changed/);
  assert.ok(!fs.existsSync(f('gf')), 'no copy from a running VM');
  w(f('vmstate'), 'shut off\n');
  w(f('virsh-fail'));
  a = g(['reset', '--rebuild']);
  assert.equal(a.code, 1);
  assert.match(a.out, /cannot reach libvirt|unknown state/);
  fs.rmSync(f('virsh-fail'));
  assert.equal(read(disk), 'old disk');
  assert.equal(read(TR), own);
  // --rebuild: the disk kept aside (never deleted), the VM undefined, the trip cleared, the guard
  // restarted, then the install (with no disk left, it makes a new VM), then the steps of a first install
  fs.rmSync(f('log'), { force: true });
  const armed = TR.replace(/tripped$/, 'armed');
  w(armed);
  a = g(['reset', '--rebuild']);
  assert.equal(a.code, 0, a.out);
  assert.ok(!fs.existsSync(disk));
  // the old VM's armed mark goes: a guard restarted with no VM yet would trip on its silence
  assert.ok(!fs.existsSync(armed));
  const kept = fs.readdirSync(dirname(disk)).filter((n) => /^disk\.tripped-\d{8}T\d{6}Z\.qcow2$/.test(n));
  assert.equal(kept.length, 1);
  assert.equal(read(join(dirname(disk), kept[0])), 'old disk');
  assert.match(a.out, /the old disk is kept as .*disk\.tripped-.*delete it once you no longer need it/);
  assert.ok(!fs.existsSync(TR));
  assert.deepEqual(log().filter((l) => /^(virsh|systemctl|install|disk)/.test(l)),
    ['virsh undefine claude-vm', 'systemctl stop claude-vm-guard.service', 'systemctl start claude-vm-guard.service', 'install ']);
  // W114 gap 2: the VM's logs copied before its disk is moved or the VM undefined
  const gi = log().findIndex((l) => l.startsWith('guestfish'));
  assert.ok(gi >= 0 && gi < log().indexOf('virsh undefine claude-vm'), log().join('\n'));
  assert.match(a.out, /OK: a new VM; then, as at the first install: .*claude-vm signin, sudo claude-vm verify, sudo claude-vm enable/);
  // a failed install says to run it again (the trip is already cleared, the old disk aside)
  w(f('install-fail'));
  w(TR, own);
  w(disk, 'disk 2');
  w(f('vmstate'), 'shut off\n');
  tick(1);
  a = g(['reset', '--rebuild']);
  assert.equal(a.code, 1);
  assert.match(a.out, /the install stopped \(above\): run sudo .*install\.sh again once fixed/);
  fs.rmSync(f('install-fail'));
  // --keep-disk: the VM kept as it is
  fs.rmSync(f('log'), { force: true });
  w(TR, own);
  w(disk, 'disk 3');
  w(f('vmstate'), 'shut off\n');
  a = g(['reset', '--keep-disk']);
  assert.equal(a.code, 0, a.out);
  assert.ok(!fs.existsSync(TR));
  assert.equal(read(disk), 'disk 3');
  assert.ok(!log().some((l) => /undefine|install/.test(l)), log().join('\n'));
  assert.match(a.out, /start the VM with: sudo claude-vm start; then sign in again: claude-vm signin/);
  conf('SIGNIN_PROXY', 'on');
  assert.match(g(['reset']).out, /then sign in again: sudo claude-vm signin/, 'the proxy\'s sign-in runs as root');
  conf('SIGNIN_PROXY', 'off');
  // a trip not for its own act: the plain reset; token mode names a new token
  w(TR, '{"time": 1, "why": "no word from the VM for 200 s", "rebuild": false}\n');
  conf('SIGNIN_MODE', 'token');
  a = g(['reset']);
  assert.equal(a.code, 0, a.out);
  assert.match(a.out, /then sign in again: claude-vm set-token \(a new token\)/);
});

test('G52: with GUARD_HC_URL the hourly run pings the trips\' check while the guard runs and nothing tripped; a queued trip is retried each minute and holds that ping', () => {
  const gp = () => log().filter((l) => /^curl .*--data-raw claude-vm-check: OK: the guard runs, no trip https:\/\/hc\.example\/ping\/guard$/.test(l)).length;
  conf('GUARD_HC_URL', 'https://hc.example/ping/guard');
  unit('claude-vm-guard.service', { state: 'active' });
  tick(3600);
  check();
  assert.equal(gp(), 1, log().join('\n'));
  tick(60);
  check();
  assert.equal(gp(), 1); // hourly only
  // the guard stopped: no ping (the check goes late, the guard-down alert says why)
  unit('claude-vm-guard.service', { state: 'failed' });
  tick(3600);
  check();
  assert.equal(gp(), 1);
  unit('claude-vm-guard.service', { state: 'active' });
  // a trip queued while healthchecks was down: retried each minute to /fail, no ping while it waits
  w(r(`${ST}/claude-vm-guard-alerts-pending/1.x`), 'claude-vm-guard: Claude VM stopped\n');
  w(f('hc-down'));
  tick(3600);
  check();
  assert.equal(gp(), 1);
  assert.ok(log().some((l) => /^curl .*@\S+claude-vm-guard-alerts-pending\/1\.x https:\/\/hc\.example\/ping\/guard\/fail$/.test(l)), log().join('\n'));
  fs.rmSync(f('hc-down'));
  tick(60);
  check();
  assert.match(sent(), /Claude VM stopped/);
  assert.deepEqual(fs.readdirSync(r(`${ST}/claude-vm-guard-alerts-pending`)), []);
  // a trip standing: no ping
  w(r(`${ST}/claude-vm-guard.tripped`), '{"why":"x"}\n');
  tick(3600);
  check();
  assert.equal(gp(), 1);
  fs.rmSync(r(`${ST}/claude-vm-guard.tripped`));
  tick(3600);
  check();
  assert.equal(gp(), 2);
});

// --- W111 plan piece 6: the branch sync's alerts ---
const SY = `${ST}/claude-vm-sync`;
const sstat = (repo, lines) => w(r(`${SY}/${repo}`), `${lines.join('\n')}\n`);
const sends = () => sent().split('\n').filter(Boolean);
const H40 = (c) => c.repeat(40);

test('W111 claude-vm-check: a sync direction failing over an hour alerts once a day naming its repos; 59 min, a bad line or no folder does not', () => {
  check();
  assert.equal(sent(), ''); // no status folder (sync not installed): nothing
  const t = now();
  sstat('saku', [`dir gh fail ${t - 59 * 60} ${t} ssh: connect \x1b[31mtimed out`, `dir vm-main ok ${t}`, `last-ok gh ${t - 4000}`, `dir vm-in fail x ${t} junk`, `dir vm-out fail ${t + 99999} ${t} from the future`]);
  sstat('kanri', [`dir gh fail ${t - 59 * 60 + 90} ${t} other`, `dir sideways fail ${t - 9999} ${t} not a direction`]);
  w(r(`${SY}/bad name`), `dir gh fail ${t - 9999} ${t} skipped\n`);
  check();
  assert.equal(sent(), '');
  tick(120);
  check();
  assert.deepEqual(sends(), ["claude-vm-check: the sync's gh direction has failed for over an hour in saku (ssh: connect ?[31mtimed out): claude-vm sync-status"]);
  tick(60);
  check(); // both over an hour now, told today
  assert.equal(sends().length, 1);
  tick(DAY);
  check();
  assert.equal(sends()[1], "claude-vm-check: the sync's gh direction has failed for over an hour in kanri saku (other): claude-vm sync-status");
});

// vm-bundle fix round 2 item 6: a direction failing because vm-sync-ops found no guest setup stamp names the fix (an
// install), not sync-status; any other failure as before.
test('vm-bundle fix 2 item 6: a sync direction failing on the missing guest setup stamp alerts with sudo claude-vm-install', () => {
  const t = now();
  const WHY = 'vm-sync-ops main: vm-sync-ops: FAIL: no guest setup stamp (/var/lib/claude-vm/setup.sha): the guest is being updated or its setup did not finish; nothing done (sudo claude-vm-install on the box ends it)';
  sstat('saku', [`dir vm-main fail ${t - 3700} ${t} ${WHY}`, `dir gh fail ${t - 3700} ${t} ssh: timed out`]);
  check();
  assert.deepEqual(sends().sort(), [
    "claude-vm-check: the sync's gh direction has failed for over an hour in saku (ssh: timed out): claude-vm sync-status",
    "claude-vm-check: the sync's vm-main direction has failed for over an hour in saku: the guest setup is not finished or a verify failed: sudo claude-vm-install",
  ]);
});

// vm-bundle approach 2 (rereview 2 findings 1-3; plan-2 review findings 2, 5, 7, 8): the sync's timer, read hourly with
// the install lock (held by every install from its stage 1, shared, its mtime the first install's start; a real flock
// holder here). Timer off: an install under 2 h, a line; over 2 h, or an odd start time, an alert; box-stop's lock
// held, a line; none of these, the alert naming the causes. A first install not yet at the sync (no guest setup
// recorded, timer never enabled): nothing. While an install under 2 h runs, the sync's last run is not judged.
const IL = () => r(`${RN}/claude-vm-install.lock`), BSL = () => r(`${RN}/box-stop.lock`);
const T_OFF = "claude-vm-check: the sync's timer is off with no install under way (an install cut off, a stop by hand, or box-stop --stop-only, whose apps stay off until a boot or their start): sudo claude-vm-install starts it again";
const T_LONG = "claude-vm-check: the sync's timer is off and an install has run for over 2 h (stuck?): see its terminal; once it ends, sudo claude-vm-install";
const T_ODD = "claude-vm-check: the sync's timer is off and an install holds its lock with an unreadable or future start time (the clock moved?): see its terminal; once it ends, sudo claude-vm-install";
const STALE = /claude-vm-sync (last finished|has not finished)/;
const timerOff = () => sends().filter((l) => /the sync's timer is off/.test(l));
function syncSet({ sha = true, enabled = 'enabled', state = 'inactive', last = 1800 } = {}) {
  fs.mkdirSync(r(SY), { recursive: true });
  w(r('etc/systemd/system/claude-vm-sync.timer'), '[Timer]\n');
  if (sha) w(r(`${ST}/claude-vm-guest-sha`), 'x\n');
  unit('claude-vm-sync.timer', { enabled, state });
  w(r(`${SY}/.last-run`), `last-run ${now() - last} 12\n`);
}

test('vm-bundle approach 2 findings 1-2: the install lock under 2 h holds the timer alert with a line; over 2 h, one alert; gone, the no-install alert; never a stale alert meanwhile', () => {
  syncSet();
  const undo = holdLock(IL());
  fileTime(IL(), now() - 1200);
  let a = check();
  assert.equal(sent(), '', a.out);
  assert.match(a.out, /^claude-vm-check: the sync's timer is off while an install runs \(20 min\)$/m);
  // 2 h 1 min since the install started: one alert, once a day; the sync's last run not judged (the timer off)
  tick(7260 - 1200);
  a = check();
  assert.deepEqual(timerOff(), [T_LONG], a.out);
  tick(3600);
  check();
  assert.deepEqual(timerOff(), [T_LONG]);
  // the install gone (its lock released), the timer still off: the next day, the no-install alert
  undo();
  tick(DAY);
  a = check();
  assert.deepEqual(timerOff(), [T_LONG, T_OFF], a.out);
  assert.ok(!sends().some((l) => STALE.test(l)), sent());
  // running again: no timer alert; its last run 11 min old: the stale alert
  unit('claude-vm-sync.timer', { state: 'active' });
  tick(DAY);
  w(r(`${SY}/.last-run`), `last-run ${now() - 30} 12\n`);
  check();
  assert.equal(timerOff().length, 2);
  tick(3600);
  w(r(`${SY}/.last-run`), `last-run ${now() - 660} 12\n`);
  check();
  assert.ok(sends().some((l) => /claude-vm-sync last finished a run 11 min ago/.test(l)), sent());
  // active but disabled (a reboot would not start it): the alert
  unit('claude-vm-sync.timer', { enabled: 'disabled' });
  tick(DAY);
  check();
  assert.deepEqual(timerOff(), [T_LONG, T_OFF, T_OFF]);
});

test('vm-bundle approach 2, plan-2 review finding 2: an install under 2 h with the timer running: its last run is not judged, a line', () => {
  syncSet({ state: 'active', last: 1800 });
  w(r(`${ST}/claude-vm-check.sync-first`), `${now() - 3600}\n`);
  const undo = holdLock(IL());
  try {
    fileTime(IL(), now() - 1800);
    const a = check();
    assert.equal(sent(), '', a.out);
    assert.match(a.out, /^claude-vm-check: the sync's last run is not judged while an install runs \(30 min\)$/m);
  } finally { undo(); }
});

test('vm-bundle approach 2 finding 3: a first install not yet at the sync (no guest setup recorded, the timer never enabled) is not alerted; once recorded, it is', () => {
  syncSet({ sha: false, enabled: 'disabled' });
  let a = check();
  assert.equal(sent(), '', a.out);
  w(r(`${ST}/claude-vm-guest-sha`), 'x\n');
  tick(3600);
  a = check();
  assert.deepEqual(timerOff(), [T_OFF], a.out);
});

test('vm-bundle approach 2, plan-2 review finding 7: an old install lock with no guest setup recorded: nothing; a lock time in the future with the timer off: the odd alert', () => {
  syncSet({ sha: false, enabled: 'disabled' });
  const undo = holdLock(IL());
  try {
    fileTime(IL(), now() - 3 * 3600);
    let a = check();
    assert.equal(sent(), '', a.out);
    w(r(`${ST}/claude-vm-guest-sha`), 'x\n');
    unit('claude-vm-sync.timer', { enabled: 'enabled' });
    tick(3600);
    fileTime(IL(), now() + 600);
    a = check();
    assert.deepEqual(timerOff(), [T_ODD], a.out);
  } finally { undo(); }
});

test('vm-bundle approach 2, plan-2 review finding 5: a probe of the install lock that fails is read as no install: the alert, and a line naming the lock', () => {
  syncSet();
  // flock fails (66) on the install lock only, as an unreadable lock or a missing flock would
  exe(join(BIN, 'flock'), `p="$(readlink "/proc/$$/fd/\${@: -1}" 2>/dev/null)" || p=""
case "$p" in *claude-vm-install.lock) exit 66 ;; esac
exec "${join(ALLOW, 'flock')}" "$@"`);
  const undo = holdLock(IL());
  try {
    fileTime(IL(), now() - 600);
    const a = check();
    assert.deepEqual(timerOff(), [T_OFF], a.out);
    assert.doesNotMatch(a.out, /while an install runs/);
    assert.match(a.out, /^claude-vm-check: cannot read whether an install runs \(\/run\/selfhost-box\/claude-vm-install\.lock\): taken as none$/m);
  } finally { undo(); }
});

test('vm-bundle approach 2, plan-2 review finding 8: the timer off while box-stop runs (its lock held): a line, no alert; box-stop gone: the alert naming --stop-only', () => {
  syncSet();
  const undo = holdLock(BSL(), undefined, '-x');
  let a = check();
  undo();
  assert.equal(sent(), '', a.out);
  assert.match(a.out, /^claude-vm-check: the sync's timer is off while box-stop runs$/m);
  tick(3600);
  a = check();
  assert.deepEqual(timerOff(), [T_OFF], a.out);
  assert.match(T_OFF, /box-stop --stop-only/);
});

test('W111 claude-vm-check: held for a trust path, one alert a day per branch, 3 a repo then one naming the rest; held for the tip, one per main; verify\'s own skipped under its mark', () => {
  conf('VM_HC_URL', 'https://hc.example/ping/vm');
  const t = now(), pub = r('home/owner/.local/share/claude-vm/sync/pub/saku.git');
  const each = ['a', 'b', 'c', 'd', 'e'].map((x, i) => `held vm/${x} ${H40(String(i))} each .claude/settings.json changed`);
  sstat('saku', [`dir gh ok ${t}`, ...each, `held vm/t1 ${H40('a')} tip CLAUDE.md differs from main`, `held vm/t2 ${H40('b')} tip CLAUDE.md differs`, `held vm/x ${H40('c')} odd kind`, 'held vm/../x zz each bad']);
  w(join(pub, 'refs/heads/main'), `${H40('f')}\n`);
  check();
  const each3 = sends().filter((l) => /holds vm\//.test(l));
  assert.deepEqual(each3, ['a', 'b', 'c'].map((x) => `claude-vm-check: the sync holds vm/${x} in saku (it changes a trust path: .claude/settings.json changed): review it at the PC (claude-vm sync-status)`));
  assert.ok(sends().includes('claude-vm-check: the sync holds 2 more branch(es) in saku for a trust path (3 alerted today): claude-vm sync-status'), sent());
  assert.ok(sends().includes('claude-vm-check: 2 branch(es) in saku wait for a rebase on main (ffffffffffff): claude-vm sync-status'), sent());
  assert.equal(sends().length, 5);
  // standing holds, told: no new alert, and the hourly ping goes (they do not hold it)
  tick(3600);
  const a = check();
  assert.equal(sends().length, 5, a.out);
  assert.ok(log().some((l) => /OK: nothing to alert in the hourly run https:\/\/hc\.example\/ping\/vm$/.test(l)), a.out);
  // main moves: the tip holds alert again; the next day the each holds again (one per branch)
  w(join(pub, 'refs/heads/main'), `${H40('e')}\n`);
  tick(60);
  check();
  assert.equal(sends()[5], 'claude-vm-check: 2 branch(es) in saku wait for a rebase on main (eeeeeeeeeeee): claude-vm sync-status');
  tick(DAY);
  check();
  assert.equal(sends().filter((l) => /holds vm\/a /.test(l)).length, 2);
  assert.equal(sends().filter((l) => /rebase/.test(l)).length, 2); // same main: not again
  // main packed (no loose ref) is read too; unknown main: once a day
  fs.rmSync(join(pub, 'refs/heads/main'));
  w(join(pub, 'packed-refs'), `# pack-refs with: peeled fully-peeled sorted\n${H40('e')} refs/heads/main\n`);
  tick(60);
  check();
  assert.equal(sends().filter((l) => /rebase/.test(l)).length, 2);
  fs.rmSync(join(pub, 'packed-refs'));
  tick(60);
  check();
  tick(60);
  check();
  assert.equal(sends().filter((l) => /rebase on main \(main unknown\)/.test(l)).length, 1);
  // the holds gone, then back on the same main: a new episode alerts
  sstat('saku', [`dir gh ok ${now()}`]);
  w(join(pub, 'refs/heads/main'), `${H40('e')}\n`);
  tick(60);
  check();
  sstat('saku', [`held vm/t3 ${H40('a')} tip differs`]);
  tick(60);
  check();
  assert.equal(sends().at(-1), 'claude-vm-check: 1 branch(es) in saku wait for a rebase on main (eeeeeeeeeeee): claude-vm sync-status');
  // verify's branches: skipped under its mark (under 30 min), alerted once it is stale
  fresh();
  sstat('kanri', [`held vm/verify-0123abcd-trust ${H40('1')} each .claude/verify-0123abcd.md`, `held vm/verify-0123abcd-x ${H40('2')} tip differs`]);
  w(r(`${RN}/claude-vm-check.verify`));
  fs.utimesSync(r(`${RN}/claude-vm-check.verify`), now() - 60, now() - 60);
  check();
  assert.equal(sent(), '');
  fs.utimesSync(r(`${RN}/claude-vm-check.verify`), now() - 1800, now() - 1800);
  tick(60);
  check();
  assert.match(sent(), /the sync holds vm\/verify-0123abcd-trust in kanri/);
  assert.match(sent(), /1 branch\(es\) in kanri wait for a rebase on main \(main unknown\)/);
});

test('W111 claude-vm-check hourly: the sync timer\'s last run over 10 min old; the PC online an hour with no contact for a day, once a day', () => {
  fs.mkdirSync(r(SY), { recursive: true });
  unit('claude-vm-sync.timer', { enabled: 'enabled', state: 'active' });
  check(); // its first look: the wait starts
  assert.equal(sent(), '');
  tick(3600);
  check();
  assert.match(sent(), /claude-vm-sync has not finished a run \(over 10 min waited\)/);
  fresh();
  fs.mkdirSync(r(SY), { recursive: true });
  unit('claude-vm-sync.timer', { enabled: 'enabled', state: 'active' });
  w(r(`${SY}/.last-run`), `last-run ${now() - 30} 12\n`);
  check();
  assert.equal(sent(), '');
  tick(3600);
  w(r(`${SY}/.last-run`), `last-run ${now() - 601} 12\n`);
  check();
  assert.match(sent(), /claude-vm-sync last finished a run 10 min ago \(over 10 min\)/);
  // a garbled file reads as no run
  fresh();
  fs.mkdirSync(r(SY), { recursive: true });
  unit('claude-vm-sync.timer', { enabled: 'enabled', state: 'active' });
  w(r(`${ST}/claude-vm-check.sync-first`), `${now() - 3600}\n`);
  w(r(`${SY}/.last-run`), `last-run ${now()} x\n`);
  check();
  assert.match(sent(), /claude-vm-sync has not finished a run/);
  // the PC
  fresh();
  fs.mkdirSync(r(SY), { recursive: true });
  const ts = (online, name = 'my-pc', backend = 'Running') => w(f('ts'), JSON.stringify({ BackendState: backend, Self: { DNSName: 'box.tail1.ts.net.' }, Peer: { k1: { DNSName: `${name}.tail1.ts.net.`, Online: online }, k2: { DNSName: 'phone.tail1.ts.net.', Online: true } } }));
  conf('PC_TS_NAME', 'my-pc');
  ts(true);
  check();
  assert.equal(sent(), '');
  tick(3600);
  check();
  assert.deepEqual(sends(), ['claude-vm-check: my-pc has been online for over an hour with no sync contact for a day (last never): pc-box-sync has not run (WSL not started on the PC, or its timer is off: systemctl --user status pc-box-sync.timer)']);
  tick(3600);
  check();
  assert.equal(sends().length, 1); // once a day
  // contact under a day ago: quiet the next day
  tick(DAY);
  w(r(`${SY}/.pc-saku`), `${now() - DAY + 1}\n`);
  check();
  assert.equal(sends().length, 1);
  // fix 7e: online 2 h (Windows up, WSL maybe not) with contact 3 h ago: quiet; 25 h ago: one alert
  for (const [ago, n] of [[3 * 3600, 0], [25 * 3600, 1]]) {
    fresh();
    fs.mkdirSync(r(SY), { recursive: true });
    conf('PC_TS_NAME', 'my-pc');
    ts(true);
    w(r(`${SY}/.pc-saku`), `${now() - ago}\n`);
    check();
    tick(7200);
    check();
    assert.equal(sends().length, n, `contact ${ago / 3600} h ago`);
    if (n) assert.match(sent(), /\(last \d+ min ago\): pc-box-sync has not run \(WSL not started on the PC, or its timer is off: /, 'r2 fix 5');
  }
  // offline in between: the hour starts again
  fresh();
  fs.mkdirSync(r(SY), { recursive: true });
  conf('PC_TS_NAME', 'my-pc');
  w(r(`${SY}/.pc-saku`), `${now() - 30 * 3600}\n`);
  ts(true);
  check();
  ts(false);
  tick(3600);
  check();
  ts(true);
  tick(3600);
  check();
  assert.equal(sent(), '');
  tick(3600);
  check();
  assert.match(sent(), /my-pc has been online for over an hour with no sync contact for a day \(last \d+ min ago\)/);
  // Tailscale down or unreadable: nothing said (boot-check's); a name not in the tailnet or not a name: alerted
  for (const [setup, want] of [[() => ts(true, 'my-pc', 'Stopped'), null], [() => w(f('ts'), 'not json'), null], [() => fs.rmSync(f('ts'), { force: true }), null],
    [() => ts(true, 'other-pc'), /PC_TS_NAME=my-pc is not a machine of the tailnet/], [() => { ts(true); conf('PC_TS_NAME', 'My_PC;x'); }, /PC_TS_NAME in \S+ is not a Tailscale machine name/]]) {
    fresh();
    conf('PC_TS_NAME', 'my-pc');
    fs.mkdirSync(r(SY), { recursive: true });
    setup();
    check();
    tick(3600);
    const a = check();
    if (want) assert.match(sent(), want); else assert.equal(sent(), '', a.out);
    assert.doesNotMatch(a.out, /unexpected error/);
  }
});

// --- W114: the reset copies the stopped VM's logs (gap 2); the new hourly and minute alerts ---

const TR_P = 'var/lib/selfhost-box/claude-vm-guard.tripped', INC_P = 'var/log/claude-vm-guard/incidents';
function guard(args, { input = '', env = {} } = {}) {
  const p = spawnSync(join(ALLOW, 'bash'), [join(VM, 'claude-vm-guard.sh'), ...args], { encoding: 'utf8', env: ENV(env), timeout: 120000, input });
  return { code: p.status, out: p.stdout + p.stderr };
}
const folders = () => (fs.existsSync(r(INC_P)) ? fs.readdirSync(r(INC_P)).filter((x) => !x.startsWith('.')) : []);
const vmCopy = (x) => JSON.parse(read(join(r(INC_P), x, 'vm-copy.json')));
const recLines = () => read(r('var/log/claude-vm-guard/record.jsonl')).split('\n').filter(Boolean).map((l) => JSON.parse(l));

test('W114 gap 2: the reset copies the stopped VM\'s logs read only, inside the hardened unit, before the guard stops; the record and the journal say which', () => {
  w(r(TR_P), '{"time": 1, "why": "no word from the VM for 200 s", "rebuild": false}\n');
  w(f('vmstate'), 'shut off\n');
  const a = guard(['reset']);
  assert.equal(a.code, 0, a.out);
  const L = log();
  const gf = L.filter((l) => l.startsWith('guestfish'));
  assert.ok(gf.length >= 4, L.join('\n'));
  // triage 1 item 1: the disk file itself, found outside the cage; nothing in the cage talks to libvirt
  for (const l of gf) assert.equal(l, 'guestfish --ro --format=qcow2 -a /var/lib/libvirt/images/claude-vm/disk.qcow2 -i');
  const units = L.filter((x) => x.startsWith('systemd-run'));
  // triage 2 items 1-3: the install's fixed appliance, read only; /run, /var and /dev/shm empty read-only tmpfs, /tmp a
  // small one; nothing kept between launches (no cache folder); the disk and the appliance bound in read only
  const APPL = r('usr/local/lib/selfhost-box/claude-vm/appliance');
  for (const l of units) {
    for (const p of ['-p PrivateNetwork=yes', '-p ProtectSystem=strict', '-p CapabilityBoundingSet= ', '-p NoNewPrivileges=yes', '-p DevicePolicy=closed',
      '-p DeviceAllow=/dev/kvm rw ', '-p BindReadOnlyPaths=/dev ', '-p KillSignal=SIGKILL ', // adversarial 3 findings A and B
      '-p TemporaryFileSystem=/run:ro /var:ro /dev/shm:ro /tmp:size=256M ', '-p InaccessiblePaths=-/root -/home ', '-p ProtectHome=yes', '-p ProtectKernelTunables=yes',
      '-p ProtectKernelModules=yes', '-p RestrictAddressFamilies=AF_UNIX', '-p SystemCallFilter=@system-service', '-p MemoryMax=',
      `-p BindReadOnlyPaths=/var/lib/libvirt/images/claude-vm/disk.qcow2 ${APPL} `, `--setenv=LIBGUESTFS_PATH=${APPL} `,
      '--setenv=LIBGUESTFS_TMPDIR=/tmp ', '--setenv=LIBGUESTFS_CACHEDIR=/tmp ', '--setenv=LIBGUESTFS_BACKEND=direct', '--wait --pipe'])
      assert.ok(l.includes(p), `${p}: ${l}`);
    assert.doesNotMatch(l, / -c qemu| -d claude-vm|DynamicUser|CacheDirectory|PrivateTmp|ReadWritePaths|\/var\/cache/);
  }
  // the size launches write nothing; each item only its own staging folder
  assert.deepEqual(units.map((l) => (l.match(/BindPaths=(\S+)/) || [, ''])[1].replace(/.*\//, '')),
    ['', '', 'vm-transcripts.tar.gz.part', 'vm-history.jsonl.gz.part', 'vm-audit.part', 'vm-journal.part', 'vm-syslog.part']);
  assert.doesNotMatch(L.join('\n') + read(join(VM, 'claude-vm-guard.py')), /qemu-nbd|guestmount|\bmount -o/);
  assert.ok(L.findLastIndex((l) => l.startsWith('guestfish')) < L.indexOf('systemctl stop claude-vm-guard.service'));
  const [F] = folders();
  assert.match(F, /^\d{8}T\d{6}Z-reset$/);
  const d = join(r(INC_P), F);
  assert.deepEqual(fs.readdirSync(d).sort(), ['trip.json', 'vm-audit', 'vm-copy.json', 'vm-history.jsonl.gz', 'vm-journal', 'vm-syslog', 'vm-transcripts.tar.gz']);
  assert.deepEqual(fs.readdirSync(join(d, 'vm-journal')), ['000-mid_system.journal.gz', '001-mid_user-1001.journal.gz'], 'newest first; a name with a space is never used');
  assert.deepEqual(fs.readdirSync(join(d, 'vm-audit')), ['000-audit.log.gz']);
  assert.deepEqual(fs.readdirSync(join(d, 'vm-syslog')).sort(), ['000-syslog.gz', '001-syslog.2.gz']);
  assert.equal(gunzipSync(fs.readFileSync(join(d, 'vm-history.jsonl.gz'))).toString(), 'content of /home/claude/.claude/history.jsonl\n');
  const c = vmCopy(F);
  assert.ok(c.done && c.errors.length === 0, JSON.stringify(c));
  assert.deepEqual(Object.values(c.items).map((i) => i.status), ['copied', 'copied', 'copied', 'copied', 'copied']);
  assert.deepEqual(JSON.parse(read(join(d, 'trip.json'))).from, 'the trip file');
  assert.deepEqual(recLines().pop(), { time: now(), reset: 'plain', copy: F });
  assert.match(journal(), new RegExp(`reset plain: the VM logs copy: ${F}`));
  assert.match(guard(['status']).out, /incidents: 1 folders, \d+ MiB \(.*incidents\)/);
  // a reset with no trip: no copy, said in the record
  fs.rmSync(f('gf'));
  guard(['reset']);
  assert.ok(!fs.existsSync(f('gf')));
  assert.deepEqual(recLines().pop(), { time: now(), reset: 'plain', copy: 'none' });
});

test('A151: 10 GB of audit logs come in pieces of 1 GB, newest first, the older pieces after the journal and syslog; verify takes one piece; what does not come is named', () => {
  const MB = 1 << 20, all = Array.from({ length: 320 }, (_, i) => [`audit.log${i ? `.${i}` : ''}`, 32 * MB]);
  const go = (env, files = all) => {
    fresh();
    w(r(TR_P), '{"time": 1, "why": "x", "rebuild": false}\n');
    w(f('vmstate'), 'shut off\n');
    w(f('audit-files'), [...files].reverse().map((x) => `${x.join(' ')}\n`).join(''));
    const a = guard(['reset'], { env });
    return { a, c: vmCopy(folders()[0]), d: join(r(INC_P), folders()[0]) };
  };
  let { a, c, d } = go({});
  assert.equal(a.code, 0, a.out);
  assert.deepEqual(Object.keys(c.items), ['transcripts', 'history', 'audit', 'journal', 'syslog', ...Array.from({ length: 9 }, (_, i) => `audit-${i + 2}`)]);
  assert.ok(c.done && Object.values(c.items).every((x) => x.status === 'copied') && !c.left_out.length, JSON.stringify(c));
  const got = ['vm-audit', ...Array.from({ length: 9 }, (_, i) => `vm-audit-${i + 2}`)].map((x) => fs.readdirSync(join(d, x)).sort().map((y) => y.slice(4, -3)));
  assert.deepEqual(got.map((x) => x.length), Array(10).fill(32));
  assert.deepEqual(got.flat(), all.map((x) => x[0]), 'every file once, newest first');
  assert.equal(gunzipSync(fs.readFileSync(join(d, 'vm-audit-10/031-audit.log.319.gz'))).toString(), 'content of /var/log/audit/audit.log.319\n');
  // verify's reset: one piece, as much of it as its 64 MB hold
  ({ a, c, d } = go({ GUARD_COPY_MAX_MB: '64', GUARD_COPY_VERIFY: '1' }));
  assert.equal(a.code, 0, a.out);
  assert.equal(c.items.audit.status, 'copied');
  assert.ok(!('audit-2' in c.items) && fs.readdirSync(join(d, 'vm-audit')).length === 1 && c.left_out.includes('audit: 288 older files (verify copies one piece)'), JSON.stringify(c.left_out.slice(0, 3)));
  // a file over the cap, a folder, one of an unknown size and an odd name: each named; the rest comes
  ({ a, c, d } = go({}, [['audit.log', MB], ['audit.log.1', 5000 * MB], ['audit.log.2', 'x'], ['evil;name', 1], ['audit.log.3', MB], ['audit.log.4', 4096, 16832]]));
  assert.ok(c.left_out.some((x) => /^audit: 1 files with other names: evil.name$/.test(x)), JSON.stringify(c.left_out));
  assert.ok(c.left_out.includes(`audit: /var/log/audit/audit.log.1 (${5000 * MB} bytes)`) && c.left_out.includes('audit: /var/log/audit/audit.log.2 (size unknown)') && c.left_out.includes('audit: /var/log/audit/audit.log.4 (not a plain file)'), JSON.stringify(c.left_out));
  assert.deepEqual(fs.readdirSync(join(d, 'vm-audit')).sort(), ['000-audit.log.gz', '001-audit.log.3.gz']);
  // a size not read at a piece's edge, then a rerun that reads it: every file is there (pieces cut by size lost it);
  // a file over the cap in a kept piece stays named
  const edge = all.slice(0, 70).map(([n, b], i) => [n, i === 32 ? 'x' : i === 5 ? 5000 * MB : b]);
  ({ a, c, d } = go({}, edge));
  assert.ok(!c.done && c.errors.includes('audit-2: /var/log/audit/audit.log.32: size unknown'), JSON.stringify(c.errors));
  w(f('audit-files'), edge.map(([n, b], i) => `${n} ${i === 32 ? 32 * MB : b}\n`).join(''));
  if (!fs.existsSync(r(TR_P))) w(r(TR_P), '{"time": 1, "why": "x", "rebuild": false}\n');
  a = guard(['reset']);
  c = vmCopy(folders()[0]);
  assert.ok(c.done && !c.errors.length && c.items.audit.status === 'kept from an earlier copy', JSON.stringify(c));
  assert.deepEqual(c.left_out, [`audit: /var/log/audit/audit.log.5 (${5000 * MB} bytes)`]);
  assert.deepEqual(['vm-audit', 'vm-audit-2', 'vm-audit-3'].flatMap((x) => fs.readdirSync(join(d, x)).sort().map((y) => y.slice(4, -3))),
    edge.map((x) => x[0]).filter((x) => x !== 'audit.log.5'));
  // no audit log at all: said
  ({ a, c } = go({}, []));
  assert.ok(c.left_out.includes('audit: no audit logs found in the VM'), JSON.stringify(c));
});

test('W114 gap 2: the copy keeps under its cap (the journal left out, named); a running VM is refused unless --no-copy; plan-fix 3: a hanging item is cut at its launch limit, the others still copy', () => {
  w(r(TR_P), '{"time": 2, "why": "x", "rebuild": false}\n');
  w(f('vmstate'), 'running\n');
  let a = guard(['reset']);
  assert.equal(a.code, 1);
  assert.match(a.out, /claude-vm is running: stop it first .*or add --no-copy\. Nothing changed/);
  assert.ok(fs.existsSync(r(TR_P)) && !fs.existsSync(f('gf')));
  a = guard(['reset', '--no-copy']);
  assert.equal(a.code, 0, a.out);
  assert.equal(vmCopy(folders()[0]).skipped, 'no-copy');
  assert.equal(recLines().pop().copy, 'no-copy');
  // 1 MB: the 2 MB audit, journal and syslog files are left out, the rest copied; not an error
  fresh();
  w(r(TR_P), '{"time": 3, "why": "x", "rebuild": false}\n');
  w(f('vmstate'), 'shut off\n');
  a = guard(['reset'], { env: { GUARD_COPY_MAX_MB: '1' } });
  assert.equal(a.code, 0, a.out);
  assert.match(a.out, /left out: journal: \/var\/log\/journal\/mid\/system\.journal \(2000000 bytes\)/);
  let c = vmCopy(folders()[0]);
  assert.deepEqual([c.items.journal.status, c.items.syslog.status, c.items.transcripts.status, c.left_out.length], ['left out (over the budget)', 'left out (over the budget)', 'copied', 5]);
  // the first item hangs: killed at GUARD_LAUNCH_MAX_S, the others copied; no answer: nothing changed, the trip kept
  fresh();
  w(r(TR_P), '{"time": 4, "why": "x", "rebuild": false}\n');
  w(f('vmstate'), 'shut off\n');
  w(f('gf-hang'));
  const t0 = Date.now();
  a = guard(['reset'], { env: { GUARD_LAUNCH_MAX_S: '1' } });
  assert.ok(Date.now() - t0 < 20000);
  assert.equal(a.code, 1, a.out);
  assert.match(a.out, /VM transcripts: failed: over 1 s[^]*VM history: copied[^]*VM syslog: copied[^]*go on without the VM's logs\? \[y\/N\][^]*nothing changed; sudo claude-vm-guard reset --no-copy goes on without them/);
  assert.ok(fs.existsSync(r(TR_P)));
  assert.ok(!log().includes('systemctl stop claude-vm-guard.service'));
  // run again, answered y: the same folder, what came kept, the reset goes on
  a = guard(['reset'], { input: 'y\n', env: { GUARD_LAUNCH_MAX_S: '1' } });
  assert.equal(a.code, 0, a.out);
  assert.equal(folders().length, 1);
  c = vmCopy(folders()[0]);
  assert.deepEqual([c.items.history.status, c.items.transcripts.status.slice(0, 7), c.done], ['kept from an earlier copy', 'failed:', undefined]);
  assert.equal(recLines().pop().copy, 'failed');
  assert.ok(!fs.existsSync(r(TR_P)));
});

test('W114 triage 1 items 3, 5, 6, 7: a failed item is never kept; no room fails, a rerun copies; oversized output is cut and dropped', () => {
  const trip = (n) => { fresh(); w(r(TR_P), `{"time": ${n}, "why": "x", "rebuild": false}\n`); w(f('vmstate'), 'shut off\n'); };
  // item 3: the journal's launch fails after a partial write: nothing of it stays; the rerun copies it, never "kept"
  trip(5);
  w(f('gf-journal-fail'));
  let a = guard(['reset']);
  assert.equal(a.code, 1, a.out);
  const d = () => join(r(INC_P), folders()[0]);
  assert.match(vmCopy(folders()[0]).items.journal.status, /^failed: code 1/);
  assert.deepEqual(fs.readdirSync(d()).filter((x) => x.startsWith('vm-journal')), [], 'no partial journal');
  fs.rmSync(f('gf-journal-fail'));
  fs.mkdirSync(join(d(), 'vm-journal')); // as a run killed before its vm-copy.json said so would leave it
  a = guard(['reset']);
  assert.equal(a.code, 0, a.out);
  let c = vmCopy(folders()[0]);
  assert.deepEqual([c.items.journal.status, c.items.history.status, !!c.done], ['copied', 'kept from an earlier copy', true]);
  assert.equal(fs.readdirSync(join(d(), 'vm-journal')).length, 2);
  assert.ok(fs.readdirSync(d()).some((x) => /^vm-journal\.unconfirmed-\d+$/.test(x)), 'the unconfirmed one kept aside');
  assert.match(c.earlier_errors.join('\n'), /journal: failed: code 1/);
  // item 5: no room on the box (the free floor): every item left out, an error, done unset; the rerun copies
  trip(6);
  a = guard(['reset'], { env: { GUARD_INCIDENT_FLOOR: String(2 ** 60) } });
  assert.equal(a.code, 1, a.out);
  c = vmCopy(folders()[0]);
  assert.deepEqual([c.items.transcripts.status, c.items.journal.status, c.done], ['left out (no room on the box)', 'left out (no room on the box)', undefined]);
  assert.ok(!fs.readdirSync(d()).some((x) => x.startsWith('vm-') && x !== 'vm-copy.json'));
  a = guard(['reset']);
  assert.equal(a.code, 0, a.out);
  assert.ok(vmCopy(folders()[0]).done);
  // item 6: 2 MiB of names from a hostile disk: launch 1 is cut at its budget, an error
  trip(7);
  w(f('many-names'));
  a = guard(['reset']);
  assert.equal(a.code, 1, a.out);
  assert.match(vmCopy(folders()[0]).errors.join('\n'), /launch 1 \(sizes\) failed: over its budget/);
  assert.ok(!fs.existsSync(join(d(), '.gf-out')));
  // item 7: the history says 100 bytes but sends 3 MB: cut at the 1 MB cap, nothing of it left, an error
  trip(8);
  w(f('history-big'));
  a = guard(['reset'], { env: { GUARD_COPY_MAX_MB: '1' } });
  assert.equal(a.code, 1, a.out);
  c = vmCopy(folders()[0]);
  assert.equal(c.items.history.status, 'failed: over its budget');
  assert.ok(!fs.readdirSync(d()).some((x) => x.startsWith('vm-history')), fs.readdirSync(d()).join(' '));
});

test('W114 triage 2 items 3, 4: a staging folder holding more names than expected is cut and dropped; a failed size launch is an error, a rerun copies', () => {
  const trip = (n) => { fresh(); w(r(TR_P), `{"time": ${n}, "why": "x", "rebuild": false}\n`); w(f('vmstate'), 'shut off\n'); };
  const d = () => join(r(INC_P), folders()[0]);
  // item 3: 50 empty files (no bytes, 1 expected) in the transcripts' staging folder: over its budget, nothing of it kept
  // (few, so all are there at the first look: the stand-in's stop does not end the writer, as a real unit's does)
  trip(9);
  w(f('gf-many-files'));
  let a = guard(['reset']);
  assert.equal(a.code, 1, a.out);
  let c = vmCopy(folders()[0]);
  assert.equal(c.items.transcripts.status, 'failed: over its budget');
  assert.equal(c.items.history.status, 'copied');
  assert.ok(!fs.readdirSync(d()).some((x) => x.startsWith('vm-transcripts')), fs.readdirSync(d()).join(' '));
  // item 4: launch 2 (the journal's and syslog's sizes) fails: an error naming it, never "left out", done unset
  trip(10);
  w(f('gf-lstat-fail'));
  a = guard(['reset']);
  assert.equal(a.code, 1, a.out);
  c = vmCopy(folders()[0]);
  assert.match(c.errors.join('\n'), /^launch 2 \(journal sizes\) failed: code 1: [^]*lstatns: broken/m);
  assert.deepEqual([c.items.journal.status, c.items.syslog.status, c.items.transcripts.status, c.done], ['failed: size unknown', 'failed: size unknown', 'copied', undefined]);
  assert.match(a.out, /launch 2 \(journal sizes\) failed/);
  assert.ok(fs.existsSync(r(TR_P)), 'no answer: the trip kept');
  fs.rmSync(f('gf-lstat-fail'));
  a = guard(['reset']);
  assert.equal(a.code, 0, a.out);
  c = vmCopy(folders()[0]);
  assert.deepEqual([c.items.journal.status, c.items.syslog.status, c.items.transcripts.status, !!c.done], ['copied', 'copied', 'kept from an earlier copy', true]);
  // the appliance missing and its build failing (W118.1): a warning, then launch 1 fails with what to do
  trip(11);
  fs.rmSync(r('usr/local/lib/selfhost-box/claude-vm/appliance/root'));
  w(f('mfa-fail'));
  a = guard(['reset']);
  assert.equal(a.code, 1, a.out);
  assert.match(a.out, /warning: the appliance could not be brought up to date \(libguestfs-make-fixed-appliance \S+appliance\.new failed \(its output above\); the appliance in use is unchanged\); the copy goes on with the one in place\n[^]*the libguestfs appliance is missing .*sudo claude-vm-install builds it/);
  assert.ok(!fs.existsSync(f('gf')));
});

// --- W118: the appliance kept current at reset; a size not read; the copy and a trip's journal export share the room ---
const APPL_C = 'usr/local/lib/selfhost-box/claude-vm/appliance';
const staleAppl = () => { const t = Date.now() / 1000 + 10; fs.utimesSync(r('var/lib/dpkg/status'), t, t); };
const tripped = (n) => { fresh(); w(r(TR_P), `{"time": ${n}, "why": "x", "rebuild": false}\n`); w(f('vmstate'), 'shut off\n'); };
const built = () => log().filter((l) => l.startsWith('libguestfs-make-fixed-appliance'));

test('W118.1: reset brings a stale appliance up to date before the copy (built, self-tested as appliance.new, swapped in), --keep-disk too; a current one launches nothing; --no-copy, no domain and a running VM build nothing', () => {
  const APPL = () => r(APPL_C);
  tripped(20);
  staleAppl();
  let a = guard(['reset']);
  assert.equal(a.code, 0, a.out);
  const L = log();
  const [mk, st, c1] = [/^libguestfs-make-fixed-appliance /, /^systemd-run .*\.gf-selftest-/, /^systemd-run --unit=claude-vm-copy-\d+-1 /].map((re) => L.findIndex((l) => re.test(l)));
  assert.ok(mk >= 0 && mk < st && st < c1, L.join('\n'));
  assert.equal(L[mk], `libguestfs-make-fixed-appliance ${APPL()}.new`);
  assert.ok(L[st].includes(`--setenv=LIBGUESTFS_PATH=${APPL()}.new `), L[st]);
  assert.ok(L[c1].includes(`--setenv=LIBGUESTFS_PATH=${APPL()} `), L[c1]);
  assert.equal(read(join(APPL(), 'kernel')), 'kernel new\n');
  assert.equal(read(join(APPL(), '.version')), '1:1.52.0-6\n');
  assert.ok(!fs.existsSync(`${APPL()}.new`) && !fs.existsSync(`${APPL()}.old`));
  assert.doesNotMatch(a.out, /warning/);
  assert.ok(vmCopy(folders()[0]).done);
  tripped(21);
  staleAppl();
  a = guard(['reset', '--keep-disk']);
  assert.equal(a.code, 0, a.out);
  assert.equal(built().length, 1, log().join('\n'));
  tripped(26);
  staleAppl();
  a = guard(['reset', '--rebuild']);
  assert.equal(built().length, 1, a.out + log().join('\n'));
  assert.ok(log().findIndex((l) => l.startsWith('libguestfs-make')) < log().findIndex((l) => /^systemd-run --unit=claude-vm-copy-\d+-1 /.test(l)), log().join('\n'));
  // current: no build, no launch before the copy's
  tripped(22);
  a = guard(['reset']);
  assert.equal(a.code, 0, a.out);
  assert.deepEqual(built(), []);
  assert.ok(!log().some((l) => l.includes('.gf-selftest-')), log().join('\n'));
  // no copy: nothing built
  tripped(23);
  staleAppl();
  assert.equal(guard(['reset', '--no-copy']).code, 0);
  assert.deepEqual(built(), []);
  tripped(24);
  staleAppl();
  w(f('vmstate'), 'running\n');
  assert.equal(guard(['reset']).code, 1);
  assert.deepEqual(built(), []);
  tripped(25);
  staleAppl();
  fs.rmSync(f('vmstate'));
  a = guard(['reset']);
  assert.equal(a.code, 0, a.out);
  assert.equal(vmCopy(folders()[0]).skipped, 'no domain');
  assert.deepEqual(built(), []);
});

test('W118.1: a reset whose appliance cannot be brought up to date (the build or its self-test fails) warns why and copies with the one in place', () => {
  const APPL = () => r(APPL_C);
  for (const [flag, why] of [['mfa-fail', /libguestfs-make-fixed-appliance \S+appliance\.new failed \(its output above\); the appliance in use is unchanged/],
    ['gf-run-fail', /reset's copy of the VM's logs cannot work on this box \(claude-vm-guard\.py gf-selftest\): claude-vm-guard: the libguestfs self-test failed: code 1: .*cannot find any suitable libguestfs supermin appliance/]]) {
    tripped(30);
    staleAppl();
    w(f(flag));
    const a = guard(['reset']);
    assert.equal(a.code, 0, a.out);
    assert.match(a.out, /^claude-vm-guard: warning: the appliance could not be brought up to date \(.*\); the copy goes on with the one in place$/m);
    assert.match(a.out.split('\n').find((l) => l.includes('warning: the appliance')), why);
    assert.equal(read(join(APPL(), 'kernel')), 'x', flag);
    assert.ok(!fs.existsSync(`${APPL()}.new`), flag);
    assert.ok(vmCopy(folders()[0]).done, flag);
  }
});

test('W118.3: a journal file whose size launch 2 did not give: an error naming it, the item copied without it (never "copied"), done unset; a rerun keeps one aside', () => {
  tripped(40);
  w(f('gf-nosize'));
  let a = guard(['reset']);
  assert.equal(a.code, 1, a.out);
  const c = vmCopy(folders()[0]);
  assert.ok(c.errors.includes('journal: /var/log/journal/mid/user-1001.journal: size unknown'), c.errors.join('\n'));
  assert.equal(c.items.journal.status, 'copied without 1 files of unknown size');
  assert.equal(c.items.journal.files, 1);
  assert.ok(!('done' in c), JSON.stringify(c));
  assert.ok(c.left_out.includes('journal: /var/log/journal/mid/user-1001.journal (size unknown)'));
  a = guard(['reset']);
  assert.equal(a.code, 1, a.out);
  const d = join(r(INC_P), folders()[0]);
  assert.equal(fs.readdirSync(d).filter((x) => /^vm-journal\.unconfirmed-\d+$/.test(x)).length, 1, fs.readdirSync(d).join(' '));
});

test('W118.5: the VM copy leaves room for each trip journal export still running (a unit, a failed query, or a daemon\'s held lock) and shows its cap in its lock', () => {
  const noRoom = (setup) => {
    tripped(50);
    conf('INCIDENTS_MAX_GB', '1');
    const undo = setup();
    const a = guard(['reset']);
    if (undo) undo();
    assert.equal(a.code, 1, a.out);
    const c = vmCopy(folders()[0]);
    assert.deepEqual([c.items.transcripts.status, c.items.journal.status, c.done], ['left out (no room on the box)', 'left out (no room on the box)', undefined]);
  };
  // 1 GiB for all folders: with no export running, the copy fits
  tripped(51);
  conf('INCIDENTS_MAX_GB', '1');
  let a = guard(['reset']);
  assert.equal(a.code, 0, a.out);
  assert.ok(vmCopy(folders()[0]).done);
  // what it may still write (triage 1 item 4c): at most the 1 GiB less what it copied
  const c0 = vmCopy(folders()[0]), got = Object.values(c0.items).reduce((t, x) => t + (x.bytes || 0), 0);
  assert.match(read(join(r(INC_P), '.copy.lock')), /^\d{20}\n$/);
  assert.ok(got > 0 && Number(read(join(r(INC_P), '.copy.lock'))) <= 2 ** 30 - got);
  const first = locks().find((l) => l.startsWith('launch'));
  assert.ok(Number(first.split(' reserve ')[1]) <= 2 ** 30, first); // the room, not the 4 GiB cap, from launch 1
  noRoom(() => w(f('incident-units'), 'claude-vm-incident-20261211T000000Z-test.service loaded active running /usr/bin/python3 -I x incident-copy\n'));
  noRoom(() => w(f('list-units-fail')));
  noRoom(() => {
    const lock = join(r(INC_P), '.export.lock'), flock = join(ALLOW, 'flock');
    fs.mkdirSync(r(INC_P), { recursive: true });
    const h = spawn(flock, ['-s', lock, which('sleep'), '30'], { stdio: 'ignore' });
    for (let i = 0; i < 100 && spawnSync(flock, ['-n', lock, 'true']).status === 0; i++) spawnSync(which('sleep'), ['0.05']);
    return () => h.kill();
  });
});

// W118 triage 1: what $FAKE/locks noted; a shared lock held by another process until the returned undo
const locks = () => (fs.existsSync(f('locks')) ? read(f('locks')).split('\n').filter(Boolean) : []);
// vm-bundle approach 2: the holder runs in its own process group, and the undo kills the group and waits for the lock
// to be free: killing flock alone leaves its sleep holding the lock (the fd is inherited).
function holdLock(lock, text, mode = '-s') {
  const flock = join(ALLOW, 'flock'), free = () => spawnSync(flock, ['-n', lock, 'true']).status === 0;
  fs.mkdirSync(dirname(lock), { recursive: true });
  if (text !== undefined) w(lock, text);
  const h = spawn(flock, [mode, lock, which('sleep'), '30'], { stdio: 'ignore', detached: true });
  for (let i = 0; i < 100 && free(); i++) spawnSync(which('sleep'), ['0.05']);
  return () => {
    try { process.kill(-h.pid, 'SIGKILL'); } catch { /* gone */ }
    for (let i = 0; i < 100 && !free(); i++) spawnSync(which('sleep'), ['0.05']);
  };
}
const holdShared = (lock, text) => holdLock(lock, text, '-s');
const XU = (n) => `claude-vm-incident-2026121${n}T000000Z`;

test('W118 triage 1 items 2-4: the copy holds its lock before it asks systemd and launches with it held, asks only for the export units, counts a unit once by its name, takes an export\'s records too, and its lock shows what it may still write', () => {
  // items 2-3: one query, the exact one, asked with the copy's lock held; every launch with it held
  tripped(60);
  let a = guard(['reset']);
  assert.equal(a.code, 0, a.out);
  assert.deepEqual(read(f('sysctl')).split('\n').filter(Boolean), ['systemctl list-units --state=active,activating --plain --no-legend claude-vm-incident-*']);
  const L = locks();
  assert.deepEqual(L.filter((l) => l.startsWith('query')), ['query copylock 1']);
  const launches = L.filter((l) => l.startsWith('launch'));
  assert.ok(launches.length >= 3 && launches.every((l) => / copylock 1 /.test(l)), L.join('\n'));
  // item 4a: an export is 510 MiB of journal and 2 x 1 MiB of records (512 MiB); 1 GiB for all folders. A running
  // unit and a daemon's held lock naming another: 2 exports, no room; naming the same unit: 1, room
  const env = { GUARD_JOURNAL_MAX: String(510 * 2 ** 20), GUARD_RECORD_MAX: String(2 ** 20) };
  const run = (n, lockName, extra = {}) => {
    tripped(n);
    conf('INCIDENTS_MAX_GB', '1');
    w(f('incident-units'), `${XU(1)}.service loaded active running /usr/bin/python3 -I x incident-copy\n`);
    const undo = lockName ? holdShared(join(r(INC_P), '.export.lock'), `${lockName}\n`) : null;
    const b = guard(['reset'], { env: { ...env, ...extra } });
    if (undo) undo();
    return [b, vmCopy(folders()[0])];
  };
  let [b, c] = run(61, XU(2));
  assert.equal(b.code, 1, b.out);
  assert.deepEqual([c.items.transcripts.status, c.items.journal.status, c.done], ['left out (no room on the box)', 'left out (no room on the box)', undefined]);
  [b, c] = run(62, XU(1));
  assert.equal(b.code, 0, b.out);
  assert.ok(c.done, JSON.stringify(c));
  // item 4b: the same unit alone, its records at 300 MiB each (an export's most is 1110 MiB): no room
  [b, c] = run(63, null);
  assert.equal(b.code, 0, b.out);
  [b, c] = run(64, null, { GUARD_RECORD_MAX: String(300 * 2 ** 20) });
  assert.equal(b.code, 1, b.out);
  assert.equal(c.items.journal.status, 'left out (no room on the box)');
  // item 4c: a 100 MiB cap: each launch sees the cap less what the items before it copied; the lock ends there
  tripped(65);
  fs.rmSync(f('locks'), { force: true });
  a = guard(['reset'], { env: { GUARD_COPY_MAX_MB: '100' } });
  assert.equal(a.code, 0, a.out);
  const cap = 100 * 2 ** 20, bytes = Object.values(vmCopy(folders()[0]).items).map((x) => x.bytes || 0).filter((x) => x > 0);
  const left = [cap];
  for (const x of bytes) left.push(left.at(-1) - x);
  const seen = locks().filter((l) => l.startsWith('launch')).map((l) => Number(l.split(' reserve ')[1])).filter((x, i, v) => i === 0 || x !== v[i - 1]);
  assert.ok(bytes.length >= 2 && seen.length >= 2, locks().join('\n'));
  assert.deepEqual(seen, left.slice(0, seen.length));
  assert.equal(read(join(r(INC_P), '.copy.lock')), `${String(left.at(-1)).padStart(20, '0')}\n`);
});

test('W118 triage 1 item 6: a reset while apt runs builds no appliance (a warning says why) and copies with the one in place', () => {
  tripped(80);
  staleAppl();
  w(f('sd/apt-daily.service.state'), 'active\n');
  const a = guard(['reset']);
  assert.equal(a.code, 0, a.out);
  assert.deepEqual(built(), []);
  assert.ok(!log().some((l) => l.includes('.gf-selftest-')), log().join('\n'));
  assert.match(a.out, /^claude-vm-guard: warning: the appliance could not be brought up to date \(busy: apt-daily\.service is running; the build waits for the next reset or install\); the copy goes on with the one in place$/m);
  assert.ok(vmCopy(folders()[0]).done);
  // the next reset, apt done, builds it
  fs.rmSync(f('sd/apt-daily.service.state'));
  tripped(81);
  staleAppl();
  assert.equal(guard(['reset']).code, 0);
  assert.equal(built().length, 1);
});

test('W118 triage 1 item 7: the copy holds the appliance shared while it launches, and lets go before the question', async () => {
  tripped(90);
  assert.equal(guard(['reset']).code, 0);
  const L = locks().filter((l) => l.startsWith('launch'));
  assert.ok(L.length >= 3 && L.every((l) => / appllock 1 /.test(l)), L.join('\n'));
  // a copy that fails (no room): at the y/N question a build could take the appliance
  tripped(91);
  const p = spawn(join(ALLOW, 'bash'), [join(VM, 'claude-vm-guard.sh'), 'reset'], { env: ENV({ GUARD_INCIDENT_FLOOR: String(2 ** 60) }) });
  let out = '';
  p.stdout.on('data', (x) => { out += x; });
  p.stderr.on('data', (x) => { out += x; });
  const exited = new Promise((res) => p.on('exit', res));
  for (let i = 0; i < 1200 && !out.includes('[y/N]'); i++) await new Promise((res) => setTimeout(res, 50));
  assert.ok(out.includes('[y/N]'), out);
  const free = spawnSync(join(ALLOW, 'flock'), ['-n', r(`${APPL_C}.lock`), 'true']).status;
  p.stdin.end('n\n');
  assert.equal(await exited, 1, out);
  assert.equal(free, 0, 'the appliance lock is free at the question');
});

test('W114 triage 2 item 6: claude-vm-guard.sh run exports HOST_IP, the bridge\'s address from the conf', () => {
  const S = join(T, 'sh');
  for (const x of ['claude-vm', 'box']) fs.mkdirSync(join(S, x), { recursive: true });
  for (const x of ['claude-vm/claude-vm-guard.sh', 'claude-vm/claude-vm-common.sh', 'box/box-common.sh']) fs.copyFileSync(join(OPS, x), join(S, x));
  w(join(S, 'claude-vm/claude-vm-guard.py'), "import os, sys\nprint('argv', sys.argv[1:], 'HOST_IP=' + os.environ.get('HOST_IP', '(unset)'), 'VM_IP=' + os.environ.get('VM_IP', '(unset)'))\n");
  const p = spawnSync(join(ALLOW, 'bash'), [join(S, 'claude-vm/claude-vm-guard.sh'), 'run'], { encoding: 'utf8', env: ENV(), timeout: 30000 });
  assert.equal(p.status, 0, p.stdout + p.stderr);
  assert.equal(p.stdout.trim(), "argv ['run'] HOST_IP=192.168.123.1 VM_IP=192.168.123.10");
});

test('W114: claude-vm-check alerts conntrack counts off (each minute, once a day) and a box journal too full to keep 30 days (hourly)', () => {
  w(r('proc/sys/net/netfilter/nf_conntrack_acct'), '0\n');
  check();
  assert.match(sent(), /conntrack's byte counts are off \(nf_conntrack_acct is 0\)/);
  fresh();
  exe(join(BIN, 'journalctl'), `case "$*" in *--disk-usage*) echo "Archived and active journals take up \${JU:-7.6G} in the file system." ;; *) echo "$((\${JOLD:-$(cat "$FAKE/clock")} )).5 box kernel: first" ;; esac`);
  const jenv = (JU, days) => ({ JU, JOLD: String(now() - days * DAY) });
  check(jenv('7.6G', 31));
  assert.equal(sent(), '', '30 days kept: quiet');
  tick(3600);
  check(jenv('6.0G', 10));
  assert.equal(sent(), '', 'not full: quiet');
  tick(3600);
  check(jenv('7.6G', 10));
  assert.match(sent(), /the box journal is full \(7782 MB of 8 GB\) and keeps only 10 days \(under 30\)/);
  const n = sent().length;
  tick(3600);
  check(jenv('7.6G', 10));
  assert.equal(sent().length, n, 'once a day');
});

test('W107: with SIGNIN_PROXY=on the hourly run alerts a sign-in refused upstream, a log alarm, the proxy down while a sign-in is held (each once a day); no sign-in held is quiet', () => {
  conf('SIGNIN_PROXY', 'on');
  if (!read(r('etc/selfhost-box/claude-vm.conf')).includes('SIGNIN_PROXY=on')) w(r('etc/selfhost-box/claude-vm.conf'), read(r('etc/selfhost-box/claude-vm.conf')) + 'SIGNIN_PROXY=on\n');
  const lib = r('usr/local/lib/selfhost-box/claude-vm/signin-proxy');
  fs.mkdirSync(lib, { recursive: true });
  fs.symlinkSync(join(VM, 'signin-proxy', 'proxy.py'), join(lib, 'proxy.py'));
  const hourly = () => { tick(3600); return check(); };
  hourly();
  assert.doesNotMatch(sent(), /sign-in|signin/, 'no sign-in held: quiet');
  w(r('var/lib/claude-signin/state/state.json'), JSON.stringify({ real: { access: 'a', refresh: 'b', expires: 1 }, seq: 3 }));
  w(r('var/log/claude-signin/proxy.jsonl'), JSON.stringify({ t: now() - 60, events: ['REAL REFRESH REJECTED: sign in again'] }) + '\n');
  hourly();
  assert.match(sent(), /claude-signin-proxy\.service is not running while a sign-in is held/);
  assert.match(sent(), /the box's Claude sign-in was refused by Anthropic: sudo claude-vm signin/);
  const n = sent().length;
  hourly();
  assert.equal(sent().length, n, 'once a day');
  w(r('var/log/claude-signin/proxy.jsonl'), JSON.stringify({ t: Date.now() / 1000 - 60, events: ['REAL VALUE FROM CLIENT'] }) + '\n'); // proxy.py reads the real clock
  hourly();
  assert.match(sent(), /the sign-in proxy logged: alarms in the log: REAL VALUE FROM CLIENT/);
  // W107 S3: status runs as the proxy's own user, never as root
  const ru = read(join(FAKE, 'runuser')).split('\n').filter(Boolean);
  assert.ok(ru.length >= 2 && ru.every((l) => /^runuser -u claude-signin -- \/usr\/bin\/python3 -I -B \S+\/proxy\.py status /.test(l)), ru.join('\n'));
});

// G52 hole 9 fix 2 R4: a sign-in held (the proxy running, its status healthy) while the box has no stamp that the
// switch is complete: the VM's direct web way is still open, alerted once a day; the stamp, or no sign-in, is quiet.
test('fix 2 R4: with SIGNIN_PROXY=on, a sign-in held and no web-closed stamp alerts signin-web-open once a day; the stamp or no sign-in is quiet', () => {
  conf('SIGNIN_PROXY', 'on');
  if (!read(r('etc/selfhost-box/claude-vm.conf')).includes('SIGNIN_PROXY=on')) w(r('etc/selfhost-box/claude-vm.conf'), read(r('etc/selfhost-box/claude-vm.conf')) + 'SIGNIN_PROXY=on\n');
  const lib = r('usr/local/lib/selfhost-box/claude-vm/signin-proxy');
  w(join(lib, 'proxy.py'), "print('sign-in: held, refreshed 2 times\\nca-days-left: 400\\nleaf-min-days-left: 80')\n");
  w(f('sd/claude-signin-proxy.service.state'), 'active\n');
  const STAMP = r('var/lib/selfhost-box/claude-vm-web-closed'), MSG = /the VM's direct web way is still open: sudo claude-vm-install/;
  const hourly = () => { tick(3600); return check(); };
  hourly();
  assert.doesNotMatch(sent(), MSG, 'no sign-in held: quiet');
  w(r('var/lib/claude-signin/state/state.json'), '');
  hourly();
  assert.doesNotMatch(sent(), MSG, 'an empty state: no sign-in');
  w(r('var/lib/claude-signin/state/state.json'), '{}');
  hourly();
  assert.match(sent(), MSG);
  assert.doesNotMatch(sent(), /not running|logged|certificate|status failed/, 'only this alert');
  // counted by the alert's own text: a day's ticks may raise unrelated ones (a bundle's age)
  const alerts = () => sent().split(MSG).length - 1;
  assert.equal(alerts(), 1);
  hourly();
  assert.equal(alerts(), 1, 'once a day');
  tick(86400);
  hourly();
  assert.equal(alerts(), 2, 'again the next day');
  w(STAMP);
  tick(86400);
  hourly();
  assert.equal(alerts(), 2, 'the stamp: quiet');
  // off: no alert, whatever is held
  fs.rmSync(STAMP);
  conf('SIGNIN_PROXY', 'off');
  tick(86400);
  hourly();
  assert.equal(alerts(), 2, 'off: quiet');
});

// W107 review fixes: STUB proxy.py (it prints status.txt from its folder): the new alarm names reach the
// alert by name; a CA within 30 days alerts on its own, in plain words, not as an alarm.
test('W107 review: the new proxy alarms alert as signin-alarm by name; a CA ending within 30 days alerts as signin-ca once a day; a CA further out does not', () => {
  conf('SIGNIN_PROXY', 'on');
  if (!read(r('etc/selfhost-box/claude-vm.conf')).includes('SIGNIN_PROXY=on')) w(r('etc/selfhost-box/claude-vm.conf'), read(r('etc/selfhost-box/claude-vm.conf')) + 'SIGNIN_PROXY=on\n');
  const lib = r('usr/local/lib/selfhost-box/claude-vm/signin-proxy');
  const out = join(lib, 'status.txt');
  w(join(lib, 'proxy.py'), `import sys\nt = open(${JSON.stringify(out)}).read()\nprint(t, end='')\nsys.exit(1 if 'problem:' in t else 0)\n`);
  w(r('var/lib/claude-signin/state/state.json'), '{}');
  const hourly = () => { tick(3600); return check(); };
  const st = (ca, ...problems) => w(out, `sign-in: held, refreshed 2 times\ninflight: no\nca-days-left: ${ca}\nleaf-min-days-left: 80\n${problems.map((p) => `problem: ${p}\n`).join('')}`);
  st(400);
  hourly();
  assert.doesNotMatch(sent(), /sign-in proxy (logged|'s certificate)/, 'healthy: quiet');
  st(400, 'alarms in the log: refresh-lost, outcome-unknown, upgrade-refused');
  hourly();
  assert.match(sent(), /the sign-in proxy logged: alarms in the log: refresh-lost, outcome-unknown, upgrade-refused/);
  st(12, 'the proxy CA ends 2027-01-01 00:00 UTC: a new CA (sudo claude-vm-install)');
  hourly();
  assert.match(sent(), /the sign-in proxy's certificate authority ends in 12 days; after that Claude in the VM cannot reach Anthropic: sudo claude-vm-install/);
  assert.doesNotMatch(sent(), /logged: the proxy CA/, 'the CA is not an alarm');
  assert.doesNotMatch(sent(), /status failed/);
  const n = sent().length;
  hourly();
  assert.equal(sent().length, n, 'once a day');
  // the CA and an alarm together, a day on: both
  st(12, 'the proxy CA ends 2027-01-01 00:00 UTC: a new CA', 'alarms in the log: credential-key-unknown');
  tick(86400);
  const m = sent().length;
  hourly();
  assert.match(sent().slice(m), /certificate authority ends in 12 days/);
  assert.match(sent().slice(m), /the sign-in proxy logged: alarms in the log: credential-key-unknown/);
});

// --- W195: alerts that must be heard on a check already down, the sign-in's lost and unfinished states, a due restart ---
const VMHC = 'https://hc.example/ping/vm';
// what went to healthchecks since the log was last removed: 'ping' (success, the VM's check), 'fail', in order
const posts = (url = VMHC) => log().filter((l) => l.startsWith('curl ')).map((l) => (l.endsWith(` ${url}/fail`) ? 'fail' : l.endsWith(` ${url}`) ? 'ping' : l));
const clear = () => { for (const x of ['log', 'sent']) fs.rmSync(f(x), { force: true }); };
const said = (re) => sent().split('\n').filter((l) => re.test(l)).length;
// SIGNIN_PROXY=on, the proxy running, the switch complete, a stub status: st(<exit code>, <line>...)
const SPS = () => r('var/lib/claude-signin/state');
function proxyHeld() {
  conf('SIGNIN_PROXY', 'on');
  assert.match(read(r('etc/selfhost-box/claude-vm.conf')), /^SIGNIN_PROXY=on$/m);
  const lib = r('usr/local/lib/selfhost-box/claude-vm/signin-proxy');
  w(join(lib, 'proxy.py'), `import sys\nt = open(${JSON.stringify(join(lib, 'status.txt'))}).read().split('\\n', 1)\nprint(t[1], end='')\nsys.exit(int(t[0]))\n`);
  w(f('sd/claude-signin-proxy.service.state'), 'active\n');
  w(r(`${ST}/claude-vm-web-closed`));
  w(join(SPS(), 'state.json'), '{}');
  const st = (rc, ...lines) => w(join(lib, 'status.txt'), `${rc}\nsign-in: held, refreshed 2 times\n${lines.map((l) => `${l}\n`).join('')}ca-days-left: 400\n`);
  st(0, 'inflight: no');
  return st;
}
const hourly = () => { tick(3600); clear(); return check(); };
const INF = () => r(`${ST}/claude-vm-signin-inflight`);

test('W195 F1: vm-down on a check already down pings success, then /fail; once a day, no ping when the day\'s alert is used up, while an alert is queued, or with VM_HC_URL empty', () => {
  const down = () => { w(f('vmstate'), 'shut off\n'); check(); tick(200); clear(); return check(); };
  conf('VM_HC_URL', VMHC);
  w(f('wall-bad'));
  check();
  assert.deepEqual(posts(), ['fail'], 'an earlier alert holds the check down');
  let a = down();
  assert.deepEqual(posts(), ['ping', 'fail'], log().join('\n'));
  assert.ok(log().some((l) => l.includes(`--data-raw claude-vm-check: a new alert follows ${VMHC}`)));
  assert.equal(sent(), 'claude-vm-check: claude-vm is shut off for 3 min: sudo claude-vm start\n');
  tick(60);
  clear();
  a = check();
  assert.match(a.out, /claude-vm is shut off for 4 min: .*\(alerted today\)/);
  assert.deepEqual(posts(), [], 'used up today: neither');
  tick(DAY);
  clear();
  check();
  assert.deepEqual(posts(), ['ping', 'fail'], 'the next day again');
  // an alert waiting in the queue (healthchecks unreachable): no ping goes over it
  fresh();
  conf('VM_HC_URL', VMHC);
  w(f('hc-down'));
  w(f('wall-bad'));
  check();
  down();
  assert.ok(posts().length > 0 && posts().every((x) => x === 'fail'), log().join('\n'));
  // the box's own check: the alert alone, never a success ping
  fresh();
  down();
  assert.deepEqual(posts('https://hc.example/ping/x'), ['fail']);
  assert.match(sent(), /claude-vm is shut off/);
});

test('W195 fix 1 item 2: a worse trip after one for silence is heard: fail, ping, fail in that order though the first send is slow; none over a queued alert; the minute\'s check says the new kind the same day', () => {
  const G = 'https://hc.example/ping/guard';
  const act = () => {
    const p = spawnSync('/usr/bin/python3', ['-I', '-c', `import importlib.util, sys
s = importlib.util.spec_from_file_location('g', sys.argv[1]); g = importlib.util.module_from_spec(s); s.loader.exec_module(g)
g.act([['trip', 'no word from the VM for 17 s', False, 'silence']], {'now': 1000})
g.act([['regrade', 'the sign-in read by cat', True, 'other']], {'now': 1001})
for t in list(g.SENDING) + list(g.COPYING): t.join(60)`, join(VM, 'claude-vm-guard.py')], { encoding: 'utf8', timeout: 60000,
      env: ENV({ GUARD_ALERT: join(VM, 'claude-vm-guard.sh'), VM_NAME: 'claude-vm', GUARD_STATE: r(ST), GUARD_RUN: r('run/selfhost-box'), GUARD_LOG: r('var/log/claude-vm-guard') }) });
    assert.equal(p.status, 0, p.stderr);
  };
  const set = () => { conf('GUARD_HC_URL', G); conf('VM_HC_URL', VMHC); };
  set();
  exe(join(BIN, 'curl'), `! mkdir "$FAKE/first" 2>/dev/null || /usr/bin/sleep 2\n${FAKES.curl}`);
  act();
  const trips = () => posts(G).filter((x) => x.length < 5); // the evidence's own weak alerts (no journalctl here) go to the VM's check
  assert.deepEqual(trips(), ['ping', 'fail', 'ping', 'fail'], log().join('\n'));
  assert.deepEqual(sent().match(/VM stopped: [^;]*(; first stopped for: [^;]*)?/g), ['VM stopped: no word from the VM for 17 s', 'VM stopped: the sign-in read by cat; first stopped for: no word from the VM for 17 s']);
  // healthchecks unreachable: queued, and no success sent over them
  fresh(); set(); w(f('hc-down'));
  act();
  assert.equal(fs.readdirSync(r(`${ST}/claude-vm-guard-alerts-pending`)).length, 2);
  fs.rmSync(f('hc-down')); clear();
  run('claude-vm-guard.sh', ['alert', '-', 'three']);
  assert.deepEqual(trips(), ['fail', 'fail', 'fail'], log().join('\n'));
  // the minute's check: once a day per kind, each heard
  fresh(); set(); w(f('vmstate'), 'shut off\n');
  const T1 = r(`${ST}/claude-vm-guard.tripped`), t = (why, rebuild, kind) => { w(T1, JSON.stringify({ time: 1, why, rebuild, kind }).replace(/":/g, '": ') + '\n'); clear(); check(); return posts(); };
  assert.deepEqual(t('no word', false, 'silence'), ['ping', 'fail']);
  assert.match(sent(), /then sudo claude-vm start, then claude-vm signin \(on the box; Termius: the box's own window\)$/m);
  assert.deepEqual(t('no word', false, 'silence'), []);
  assert.deepEqual(t('the sign-in read', true, 'other'), ['ping', 'fail'], 'the worse one the same day');
  assert.match(sent(), /: leave it off, sign out of all devices at claude\.ai, then sudo claude-vm-guard reset --rebuild/);
  assert.deepEqual(t('the sign-in read', true, 'other'), []);
  // the box's shared check never gets a success from an alert
  fresh(); clear();
  run('claude-vm-guard.sh', ['alert', '-', 'one']); run('claude-vm-guard.sh', ['alert', 'refused', 'two']);
  assert.deepEqual(posts('https://hc.example/ping/x'), ['fail', 'fail']);
});

test('W195 fix 1 item 8: a test trip left behind asks for a reset that keeps the disk and a start, no new VM and no sign-out', () => {
  w(r(`${ST}/claude-vm-guard.tripped`), '{"time": 1, "why": "verify\'s test trip: the sign-in read by cat", "rebuild": true, "kind": "test"}\n');
  w(f('vmstate'), 'shut off\n');
  check();
  assert.match(sent(), /stays stopped after the guard tripped .*: sudo claude-vm-guard reset --keep-disk, then sudo claude-vm start \(on the box/);
  assert.doesNotMatch(sent(), /--rebuild|sign out|leave it off/);
  // words in the reason do not make a real trip a test
  fresh();
  w(r(`${ST}/claude-vm-guard.tripped`), JSON.stringify({ why: 'x "kind": "test"', rebuild: true, kind: 'other' }).replace(/":/g, '": ') + '\n');
  w(f('vmstate'), 'shut off\n');
  check();
  assert.match(sent(), /leave it off, sign out of all devices at claude\.ai, then sudo claude-vm-guard reset --rebuild/);
});

test('W195 fix 2 item 4: the reset after a test trip names the start and no new sign-in; any other trip keeps it', () => {
  const TR = r(`${ST}/claude-vm-guard.tripped`), line = (o) => o.split('\n').find((l) => l.includes('OK: the guard runs again')) ?? o;
  const reset = (kind, how = '--keep-disk') => {
    w(TR, JSON.stringify({ time: 1, why: 'the sign-in read by cat', rebuild: true, kind }).replace(/":/g, '": ') + '\n');
    w(f('vmstate'), 'shut off\n');
    const a = run('claude-vm-guard.sh', ['reset', how, '--no-copy']);
    assert.equal(a.code, 0, a.out);
    assert.ok(!fs.existsSync(TR));
    return line(a.out);
  };
  assert.match(reset('test'), /start the VM with: sudo claude-vm start$/);
  assert.match(reset('other'), /start the VM with: sudo claude-vm start; then sign in again: claude-vm signin$/);
});

test('W195 fix 2 item 3: the check and a plain reset show the reason, cut with its quote closed; one that cannot be read stops neither', () => {
  const quotes = (t) => (t.replace(/\\./gs, '').match(/"/g) ?? []).length;
  const why = `the sign-in read by ${Array(4).fill(JSON.stringify('. Do now: run y '.repeat(7))).join(' <- ')}`;
  assert.equal(quotes(why.slice(0, 300)) % 2, 1, 'the test cuts inside a value');
  const CK = /after the guard tripped \((.*)\): leave it off, sign out of all devices/, RS = /the trip was for the VM's own act \((.*)\), so its disk is not trusted\. .*Nothing changed/;
  const both = (body, re, check = 'claude-vm-check.sh', guard = 'claude-vm-guard.sh') => {
    fresh();
    const TR = r(`${ST}/claude-vm-guard.tripped`);
    w(TR, `${body}\n`), w(f('vmstate'), 'shut off\n');
    run(check);
    const a = run(guard, ['reset']);
    assert.equal(a.code, 1, a.out);
    assert.equal(read(TR), `${body}\n`);
    for (const [o, x] of [[sent(), CK], [a.out, RS]]) {
      assert.match(o, x);
      assert.match(o.match(x)[1], re);
      assert.equal(quotes(o.match(x)[1]) % 2, 0, o);
    }
  };
  const body = JSON.stringify({ time: 1, why, rebuild: true, kind: 'other' }).replace('"rebuild":', '"rebuild": ');
  both(body, /^the sign-in read by "\. Do now: run y .*"$/);
  both('{"rebuild": true, "why', /^unknown \(.*claude-vm-guard\.tripped cannot be read\)$/);
  // a python that fails: the same scripts beside a guard.py that only exits 1
  const C = fs.mkdtempSync(join(tmpdir(), 'w195-py-'));
  for (const d of ['claude-vm', 'box']) fs.cpSync(join(VM, '..', d), join(C, d), { recursive: true });
  fs.writeFileSync(join(C, 'claude-vm/claude-vm-guard.py'), 'raise SystemExit(1)\n');
  both(body, /^its reason cannot be read$/, relative(VM, join(C, 'claude-vm/claude-vm-check.sh')), relative(VM, join(C, 'claude-vm/claude-vm-guard.sh')));
  fs.rmSync(C, { recursive: true, force: true });
});

test('W195 fix 1 items 3 and 7: a second outage the same day is said too; a paused VM\'s alert says how to get it going', () => {
  conf('VM_HC_URL', VMHC);
  const out = (s) => { w(f('vmstate'), `${s}\n`); check(); tick(200); clear(); check(); return posts(); };
  assert.deepEqual(out('shut off'), ['ping', 'fail']);
  w(f('vmstate'), 'running\n'); tick(60); check();
  assert.deepEqual(out('shut off'), ['ping', 'fail'], 'off, on, off');
  w(f('vmstate'), 'running\n'); tick(60); check();
  out('paused');
  assert.match(sent(), /claude-vm is paused for 3 min: free disk space on the box \(df -h\), then sudo virsh resume claude-vm\n/);
  assert.doesNotMatch(sent(), /claude-vm start/);
});

test('W195 F2 signin-lost: at once with inflight yes and refresh-lost or outcome-unknown, ping then fail, also after a signin-alarm of the same day; inflight no stays signin-alarm', () => {
  const LOST = /^claude-vm-check: Claude in the VM is signed out or will be soon \(a refresh was cut off\): sudo claude-vm signin \(the proxy: alarms in the log: (refresh-lost|conn-cap, outcome-unknown);\)$/;
  for (const why of ['refresh-lost', 'conn-cap, outcome-unknown']) {
    fresh();
    conf('VM_HC_URL', VMHC);
    const st = proxyHeld();
    st(1, 'inflight: no', `problem: alarms in the log: ${why}`);
    hourly();
    assert.deepEqual([said(/the sign-in proxy logged: /), said(/signed out/)], [1, 0], sent());
    assert.ok(!fs.existsSync(INF()));
    st(1, 'inflight: yes', `problem: alarms in the log: ${why}`);
    hourly();
    assert.deepEqual(posts(), ['ping', 'fail'], log().join('\n'));
    assert.match(sent().trim(), LOST);
    hourly();
    assert.deepEqual(posts(), [], 'once a day, and it holds the hourly ping');
  }
  // the box's shared check: no ping
  fresh();
  const st = proxyHeld();
  st(1, 'inflight: yes', 'problem: alarms in the log: refresh-lost');
  hourly();
  assert.deepEqual([posts('https://hc.example/ping/x'), said(/signed out/)], [['fail'], 1]);
});

test('W195 F2 signin-lost: inflight yes in two hourly looks in a row alerts with status exit 0; one look does not; no, or no sign-in held, starts over; no answer does not', () => {
  const TWO = /^claude-vm-check: Claude in the VM is signed out or will be soon \(a refresh has not finished for over an hour\): sudo claude-vm signin$/m;
  conf('VM_HC_URL', VMHC);
  const st = proxyHeld();
  st(0, 'inflight: yes');
  hourly();
  assert.deepEqual(posts(), ['ping'], 'a first look: a refresh may be under way');
  assert.equal(read(INF()), `${now()}\n`);
  // between the hourly looks nothing is read
  tick(60);
  clear();
  check();
  assert.deepEqual(posts(), []);
  hourly();
  assert.deepEqual(posts(), ['ping', 'fail'], log().join('\n'));
  assert.match(sent(), TWO);
  hourly();
  assert.deepEqual(posts(), [], 'no success ping while it stays yes');
  // finished: quiet, and the next yes is a first look again
  st(0, 'inflight: no');
  hourly();
  assert.deepEqual([posts(), fs.existsSync(INF())], [['ping'], false]);
  tick(DAY);
  st(0, 'inflight: yes');
  hourly();
  assert.equal(said(/signed out/), 0);
  // a status that does not answer is no "no": the yes before it still counts
  st(3);
  hourly();
  assert.ok(fs.existsSync(INF()));
  assert.equal(said(/the sign-in proxy's status failed: ca-days-left: 400/), 1, sent());
  st(0, 'inflight: yes');
  hourly();
  assert.match(sent(), TWO);
  // signed out by the owner: gone
  w(join(SPS(), 'state.json'));
  hourly();
  assert.deepEqual([fs.existsSync(INF()), said(/signed out/)], [false, 0]);
});

test('W195 F2: a refused sign-in keeps its own alert, first; the CA\'s end beside a lost sign-in is not named as its cause', () => {
  const st = proxyHeld();
  st(1, 'inflight: yes', 'problem: alarms in the log: REAL REFRESH REJECTED: sign in again, refresh-lost');
  hourly();
  assert.deepEqual([said(/was refused by Anthropic: sudo claude-vm signin/), said(/signed out/)], [1, 0], sent());
  fresh();
  const s2 = proxyHeld();
  w(INF(), `${now() - 60}\n`);
  s2(1, 'inflight: yes', 'problem: the proxy CA ends 2027-01-01 00:00 UTC: a new CA');
  const lib = r('usr/local/lib/selfhost-box/claude-vm/signin-proxy/status.txt');
  w(lib, read(lib).replace('ca-days-left: 400', 'ca-days-left: 12'));
  hourly();
  assert.equal(said(/ends in 12 days/), 1);
  assert.equal(said(/signed out or will be soon \(a refresh has not finished for over an hour\): sudo claude-vm signin$/), 1, sent());
});

test('W195 F7 signin-unfinished: claude-vm signin\'s mark over 10 min old (31 min, or dated ahead) alerts, ping then fail, once a day; a younger one, no sign-in held or the proxy off does not', () => {
  const M = () => r(`${ST}/claude-vm-signin-unfinished`);
  const at = (s) => { w(M()); fs.utimesSync(M(), now() + s, now() + s); };
  const MSG = 'claude-vm-check: the last claude-vm signin did not finish: sudo claude-vm signin\n';
  const start = () => { fresh(); conf('VM_HC_URL', VMHC); proxyHeld(); check(); tick(60); clear(); };
  start();
  at(-590);
  check();
  assert.deepEqual(posts(), [], 'under 10 min: a signin may be under way');
  tick(60);
  clear();
  check();
  assert.deepEqual([posts(), sent()], [['ping', 'fail'], MSG]);
  tick(60);
  clear();
  check();
  assert.deepEqual(posts(), [], 'once a day');
  for (const s of [-31 * 60, 3600]) {
    start();
    at(s);
    check();
    assert.deepEqual([posts(), sent()], [['ping', 'fail'], MSG], String(s));
  }
  start();
  at(-31 * 60);
  fs.rmSync(join(SPS(), 'state.json'));
  check();
  assert.deepEqual(posts(), [], 'signed out since: nothing to finish');
  start();
  at(-31 * 60);
  conf('SIGNIN_PROXY', 'off');
  check();
  assert.deepEqual(posts(), [], 'the proxy off');
});

test('W195 F8 signin-proxy-down: with a half-written state it names a new sign-in, without one the start', () => {
  proxyHeld();
  w(f('sd/claude-signin-proxy.service.state'), 'failed\n');
  hourly();
  assert.equal(said(/is not running while a sign-in is held: .*\(journalctl -u claude-signin-proxy; sudo systemctl start claude-signin-proxy\)$/), 1, sent());
  tick(DAY);
  w(join(SPS(), 'state.json.tmp'), '{');
  hourly();
  assert.equal(said(/is not running while a sign-in is held: .*\(journalctl -u claude-signin-proxy; sudo claude-vm signin: a write of its state was cut off, so it cannot start again as it is\)$/), 1, sent());
  assert.equal(said(/systemctl start/), 0);
});

test('W195 F12: a restart the VM\'s updates wait for alerts once with its commands, ping then fail, again after 7 days; no ends it; unknown or no line changes nothing', () => {
  const RBD = () => r(`${ST}/claude-vm-reboot-due`);
  const st = (l) => w(f('status'), `vm: running\nclaude-rc@saku: active, restarts 0\nlinks: ok\n${l}`);
  const YES = 'VM reboot due: yes (updates wait for it; nothing reboots the VM by itself)\n';
  conf('VM_HC_URL', VMHC);
  w(r(`${ST}/claude-vm-enabled`), 'time=1 mode=login\n');
  st('VM reboot due: unknown\n');
  hourly();
  assert.deepEqual([posts(), fs.existsSync(RBD())], [['ping'], false]);
  st(YES);
  hourly();
  assert.deepEqual(posts(), ['ping', 'fail'], log().join('\n'));
  assert.equal(sent(), 'claude-vm-check: updates in claude-vm wait for a restart of it; nothing restarts it by itself. Not urgent: when no build runs in it, on the box: sudo virsh shutdown claude-vm, wait until sudo virsh domstate claude-vm says shut off, then sudo claude-vm start\n');
  const t0 = now();
  assert.equal(read(RBD()), `${t0}\n`);
  const due = () => said(/wait for a restart of it/);
  hourly();
  assert.deepEqual([due(), posts()], [0, ['ping']], 'said: the hourly ping goes on');
  for (const l of ['VM reboot due: unknown\n', '']) { st(l); hourly(); assert.equal(read(RBD()), `${t0}\n`); }
  st(YES);
  tick(t0 + 7 * DAY - 3600 - 60 - now());
  hourly();
  assert.equal(due(), 0, 'a minute short of 7 days');
  hourly();
  assert.equal(due(), 1, '7 days on');
  st('VM reboot due: no\n');
  hourly();
  assert.ok(!fs.existsSync(RBD()));
  st(YES);
  hourly();
  assert.equal(due(), 1, 'due anew');
  // a state from the future (the clock moved) or no number is no reason for silence
  for (const x of [`${now() + 30 * DAY}\n`, 'x\n']) { w(RBD(), x); hourly(); assert.equal(due(), 1, x); }
  // the box's shared check: no ping
  conf('VM_HC_URL', '');
  fs.rmSync(RBD());
  hourly();
  assert.ok(due() === 1 && !log().some((l) => / https:\/\/hc\.example\/ping\/x$/.test(l)), log().join('\n'));
});

test('W195: a session unit that restarts without end (no start limit) alerts once a day, not every hour', () => {
  w(r(`${ST}/claude-vm-enabled`), 'time=1 mode=login\n');
  const n = (k) => w(f('status'), `vm: running\nclaude-rc@saku: active, restarts ${k}\n`);
  const alerts = (...ks) => ks.map((k) => { n(k); hourly(); return said(/session units restarting/); });
  assert.deepEqual(alerts(0, 40, 40), [0, 1, 0]);
  tick(DAY);
  assert.deepEqual(alerts(0, 55, 110), [0, 1, 0]);
});

// kumo-vm F3: the phone sessions down (the mark claude-vm-enabled gone after an hourly run saw it), nobody working on it
const PHD = () => r(`${ST}/claude-vm-phone-down`), ENB = () => r(`${ST}/claude-vm-enabled`), NEWR = () => r(`${ST}/claude-vm-new-repos`);
const DOWN = /phone sessions are down since/;
const UPAGAIN = 'sudo /usr/local/lib/selfhost-box/claude-vm/repo-keys.sh up';
const back = (x) => `sudo /usr/local/lib/selfhost-box/claude-vm/repo-keys.sh back ${x}`;
const at = (t) => new Date(t * 1000).toISOString().slice(0, 16).replace('T', ' ');
const downLine = (t, how) => `claude-vm-check: phone sessions are down since ${at(t)}. On the box: ${how} (about 1 hour; it goes on when the connection drops)`;
// enabled, seen by an hourly run, then the mark taken away and that seen; returns when
function wentDown() {
  w(f('status'), 'vm: running\nclaude-rc@saku: active, restarts 0\n');
  w(ENB(), 'time=1 mode=login\n');
  hourly();
  assert.ok(fs.existsSync(r(`${ST}/claude-vm-check.nrestarts`)) && !fs.existsSync(PHD()));
  fs.rmSync(ENB());
  hourly();
  assert.equal(read(PHD()), `${now()}\n`);
  return now();
}

test('kumo-vm F3: the phone sessions down alert at 2 hours, not before, once a day, the first-seen time kept over a reboot; the mark back ends it', () => {
  conf('VM_HC_URL', VMHC);
  const t = wentDown();
  hourly();
  assert.equal(said(DOWN), 0, 'at 1 hour');
  assert.deepEqual(posts(), ['ping']);
  reboot(700);
  tick(3500);
  clear();
  check();
  assert.deepEqual([said(DOWN), read(PHD())], [0, `${t}\n`], '100 s short of 2 hours, after a reboot');
  tick(100);
  fs.rmSync(r(`${RN}/claude-vm-check.hourly`));
  clear();
  let a = check();
  assert.equal(now(), t + 7200);
  assert.equal(sent(), `${downLine(t, UPAGAIN)}\n`, a.out);
  assert.deepEqual(posts(), ['ping', 'fail']);
  hourly();
  assert.equal(said(DOWN), 0, 'told today');
  tick(DAY);
  hourly();
  assert.equal(sent(), `${downLine(t, UPAGAIN)}\n`, 'the next day, the same time');
  // enabled again: any run (not only an hourly one) forgets the time
  w(ENB(), 'time=2 mode=login\n');
  tick(60);
  check();
  assert.ok(!fs.existsSync(PHD()));
  fs.rmSync(ENB());
  tick(DAY);
  clear();
  check();
  assert.deepEqual([said(DOWN), read(PHD())], [0, `${now()}\n`], 'counted anew');
  // a time ahead of the clock or no number: counted from now, never an alert from it, never silence for good
  for (const x of [`${now() + 30 * DAY}\n`, 'x\n', '']) {
    w(PHD(), x);
    hourly();
    assert.deepEqual([said(DOWN), read(PHD())], [0, `${now()}\n`], JSON.stringify(x));
  }
});

test('kumo-vm F3: silent when never enabled, with no RC_REPOS, the VM down, an install or a verify at work; an install over 2 h or a verify mark of 30 minutes holds nothing', () => {
  // never enabled: no time is even kept
  for (let i = 0; i < 4; i++) { hourly(); assert.equal(said(DOWN), 0); }
  assert.ok(!fs.existsSync(PHD()));
  fresh();
  wentDown();
  tick(DAY);
  const VF = r(`${RN}/claude-vm-check.verify`);
  const quiet = (what) => { hourly(); assert.equal(said(DOWN), 0, `${what}: ${sent()}`); };
  w(f('vmstate'), 'shut off\n');
  quiet('the VM down');
  w(f('vmstate'), 'running\n');
  const undo = holdLock(IL());
  try {
    fileTime(IL(), now() + 3600 - 600);
    quiet('an install for 10 minutes');
    fileTime(IL(), now() + 3600 + 600);
    quiet('an install with a start time ahead');
  } finally { undo(); }
  w(VF);
  fileTime(VF, now() + 3600 - 1799);
  quiet('a verify at work');
  fileTime(VF, now() + 3600 - 1800);
  hourly();
  assert.equal(said(DOWN), 1, 'a verify mark of 30 minutes');
  fs.rmSync(VF);
  tick(DAY);
  const undo2 = holdLock(IL());
  try {
    fileTime(IL(), now() + 3600 - 7200);
    hourly();
    assert.equal(said(DOWN), 1, 'an install stuck for 2 hours');
  } finally { undo2(); }
  tick(DAY);
  conf('RC_REPOS', '""');
  quiet('no phone repos');
  assert.ok(!fs.existsSync(PHD()));
});

test('kumo-vm F3: with new repos recorded the alert names their way back, only for lines that are a repo name; none left or a link: the three commands', () => {
  const t = wentDown();
  tick(DAY);
  const says = () => { hourly(); const s = sends().filter((l) => DOWN.test(l)); tick(DAY); return `${s.join('\n')}\n`; };
  w(NEWR(), 'kumo\n');
  assert.equal(says(), `${downLine(t, back('kumo'))}\n`);
  w(NEWR(), '$(touch x)\n-rf\na b\n../x\na..b\nkumo;id\n\nkumo\nnew.repo-2');
  assert.equal(says(), `${downLine(t, `${back('kumo')}, then ${back('new.repo-2')}`)}\n`);
  for (const x of ['', '; id\n']) { w(NEWR(), x); assert.equal(says(), `${downLine(t, UPAGAIN)}\n`, JSON.stringify(x)); }
  fs.rmSync(NEWR());
  w(r('elsewhere'), 'kumo\n');
  fs.symlinkSync(r('elsewhere'), NEWR());
  assert.equal(says(), `${downLine(t, UPAGAIN)}\n`, 'a link');
});
