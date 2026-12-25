// Tests for templates/ops/claude-vm, chunk C2 of the A75 plan: install.sh stage 1 and its uninstall, the
// user-data, the claude-vm command and the guest's wall probes (argument checks only: no network here).
// Stubs: virsh (state under $FAKE/dom and $FAKE/net), virt-install (runs the installed qemu hook, as
// libvirt would), qemu-img, cloud-localds, nft, ssh, curl, gpgv, dig, systemctl, ip, timedatectl, getent,
// apt-get, chown, sleep, pgrep, id. Real: sha256sum, ssh-keygen, coreutils. BOX_ROOT prefixes every path.
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const OPS = dirname(fileURLToPath(import.meta.url));
const VM = join(OPS, 'claude-vm');
const which = (c) => spawnSync('bash', ['-c', `command -v ${c}`], { encoding: 'utf8' }).stdout.trim();
const ALLOWED = ('bash sh env cat sed cut mkdir rm mv flock sha256sum readlink dirname grep cp awk stat cmp install ln ' +
  'chmod mktemp tail head sort diff wc tr paste ssh-keygen rmdir basename date timeout ls tar touch tee gzip zcat find openssl').split(' ');
// W107 S1: a real CA certificate for the fake `proxy.py ca` to leave (the install checks it is one PEM certificate)
const CA_PEM = (() => {
  const d = fs.mkdtempSync(join(tmpdir(), 'claude-vm-install-ca-'));
  try {
    const p = spawnSync('python3', ['-I', '-B', join(VM, 'signin-proxy', 'proxy.py'), 'ca', join(d, 'ca')], { encoding: 'utf8' });
    if (p.status !== 0) throw new Error(p.stderr);
    return fs.readFileSync(join(d, 'ca', 'ca.pem'), 'utf8');
  } finally { fs.rmSync(d, { recursive: true, force: true }); }
})();
const IMG = 'noble-server-cloudimg-amd64.img';
const TBL = 'inet claude_vm_wall';
const VD = 'var/lib/libvirt/images/claude-vm';
const ST = 'var/lib/selfhost-box';
const LIB = 'usr/local/lib/selfhost-box';
// W149: the VM's boot id in the fake ssh until its first reboot (each reboot a new one)
const BOOT0 = '00000000-0000-4000-8000-000000000000';
const MUTATING = /^(useradd|runuser|apt-get|libguestfs-make-fixed-appliance|modprobe|sysctl|apparmor_parser|qemu-img convert|qemu-img resize|cloud-localds|virt-install --connect|chown|nft -f|nft delete|systemctl (restart|daemon-reload|enable|disable)|ssh .*(claude-vm\.new|guest-setup\.sh)|virsh (net-define|net-start|net-autostart|net-destroy|net-undefine|autostart|undefine|shutdown|destroy|change-media)|curl)/;
// W114 triage 2 item 1: every install's libguestfs self-test makes a 1 MB scratch disk in the guard's log folder
// (exactly this line, asserted in its own test); every other qemu-img call works on the VM's disk.
const vmDiskImg = (l) => /^qemu-img /.test(l) && !/^qemu-img create -q -f qcow2 \S+\/var\/log\/claude-vm-guard\/\.gf-selftest-\w+\/scratch\.qcow2 1M$/.test(l);

// vm-bundle criterion 5: the main the fake sync's to-do keys and the VM's copies name; the lists, from todo.conf
const TM = 'c'.repeat(40);
const TODOL = fs.readFileSync(join(VM, 'guest/todo.conf'), 'utf8').split('\n').map((l) => l.replace(/#.*/, '').trim()).filter(Boolean).map((l) => l.split(/\s+/)[0]);
// the install's line when every list's copy and index name TM (the ssh fake's default todo-state answer)
const TDONE = () => `claude-vm-install: to-do copies: ${TODOL.map((l) => `${l} ccccccc (2026-12-18 09:30 UTC)`).join(', ')}: copies and id indexes ok\n`;
// kumo-vm finding 4: a line per repo of the example's RC_REPOS that the fixtures' three-repo conf lacks, on every run
const NOTES = () => ['kanri', 'kumo'].map((x) => `claude-vm-install: ${x} is in the list but not in RC_REPOS: it has no phone session (to give it one: add it to RC_REPOS in ${r('etc/selfhost-box/claude-vm.conf')}, then vm-update again)\n`).join('');
const FAKES = {
  id: 'case "${1:-}" in -un) echo "${FAKE_USER:-owner}" ;; *) echo "${FAKE_UID:-0}" ;; esac',
  getent: '[ "$2" = owner ] && echo "owner:x:1000:1000::/home/owner:/bin/bash" || { [ "$2" = claude-signin ] && [ -f "$FAKE/signin-user" ] && echo "claude-signin:x:990:990::/nonexistent:/usr/sbin/nologin"; } || { [ "$2" = claude-phone ] && [ -f "$FAKE/phone-user" ] && echo "claude-phone:x:991:991::/var/lib/claude-vm-phone:/bin/sh"; }',
  // W107: the sign-in proxy's user and its CA (made as that user)
  useradd: 'echo "useradd $*" >>"$FAKE/log"; case "$*" in *claude-phone) touch "$FAKE/phone-user" ;; *) touch "$FAKE/signin-user" ;; esac',
  // a123: the phone route's user removed, its sessions ended
  userdel: 'echo "userdel $*" >>"$FAKE/log"; rm -f "$FAKE/phone-user"',
  pkill: 'echo "pkill $*" >>"$FAKE/log"; exit 1',
  // a123: sshd -t (fails with $FAKE/sshd-t-fail) and -T [-f <conf>] -C user=<u>,...: the config with its includes (under
  // BOX_ROOT) and its "Match User" blocks, each key's first value, lowercased as sshd prints them
  sshd: `echo "sshd $*" >>"$FAKE/log"
c="$BOX_ROOT/etc/ssh/sshd_config" u=""
while [ $# -gt 0 ]; do case "$1" in -f) c="$2"; shift ;; -C) u="\${2#user=}"; u="\${u%%,*}"; shift ;; esac; shift; done
emit() { local l p f; while IFS= read -r l; do case "$l" in "Include "*) p="\${l#Include }"; [[ "$p" != /etc/* ]] || p="$BOX_ROOT$p"
  for f in $p; do [ ! -f "$f" ] || { emit "$f"; echo @@end; }; done ;; *) printf '%s\\n' "$l" ;; esac; done <"$1"; }
[ ! -f "$FAKE/sshd-t-fail" ] || { echo "line 1: Bad configuration option: x"; exit 255; }
[ -n "$u" ] || exit 0
# a Match block ends with its included file (sshd restores the state after an Include)
emit "$c" | awk -v u="$u" '/^@@end$/ { m = 0; next } /^[ \\t]*(#|$)/ { next } { k = tolower($1); $1 = ""; v = substr($0, 2) }
  k == "match" { m = (v == "User " u) ? 1 : 2; next } m == 2 { next } !(k in s) { s[k] = 1; print k " " v }'`,
  // (review R5: the folders inside claude-signin's own are made and chmod-ed as that user)
  // (W107 S1: the CA is read for the VM as that user, with head; `proxy.py ca` leaves $FAKE/ca-cert.pem)
  runuser: 'echo "runuser $*" >>"$FAKE/log"; d="$BOX_ROOT\${@: -1}"; case "$4" in /bin/mkdir) mkdir -m 700 "$d" ;; /bin/chmod) chmod 700 "$d" ;; /usr/bin/openssl) [ ! -f "$FAKE/ca-old" ] ;; /usr/bin/head) exec head -c "$6" -- "$d" ;; /bin/sh) rm -f -- "$d"/*.pem ;; *) rm -f "$FAKE/ca-old"; mkdir -p "$d" && cp "$FAKE/ca-cert.pem" "$d/ca.pem" ;; esac',
  timedatectl: '[ ! -f "$FAKE/tz-fail" ] || exit 1; cat "$FAKE/tz" 2>/dev/null || echo Europe/Lisbon',
  ip: `case "$*" in
  "-4 -o addr show") cat "$FAKE/ip-addr" ;;
  "-4 route show table all") [ ! -f "$FAKE/ip-fail" ] || exit 1; cat "$FAKE/ip-route" ;;
  "-4 route get 1.1.1.1") echo "1.1.1.1 via 192.168.1.1 dev wlp1s0 src 192.168.1.20 uid 1000" ;;
  "-4 route show default") grep '^default ' "$FAKE/ip-route" ;;
  *) exit 1 ;; esac`,
  // the Wi-Fi watchdog's --check (C6): the router answers, NetworkManager manages wlp1s0
  ping: '[ ! -f "$FAKE/ping-fail" ]',
  nmcli: 'echo "nmcli $*" >>"$FAKE/log"; [ "$1" != -t ] || echo wlp1s0:connected',
  dig: 'cat "$FAKE/dig" 2>/dev/null || echo 203.0.113.7',
  systemctl: `echo "systemctl $*" >>"$FAKE/log"
case "$1" in
  # W111: the apps target's Wants from what is enabled ($FAKE/apps-no-sync: not the sync's timer); the sync's
  # state ($FAKE/sync-state); its start writes .last-run ($FAKE/sync-no-run: as a busy run, nothing; -start-fail).
  # Fix 9: a unit's run going ($FAKE/runs-<unit>: activating that many more times, then inactive)
  show) case "$*" in
    "show -p Wants --value selfhost-apps.target") echo "boot-check.timer $([ -f "$FAKE/apps-no-sync" ] || grep -x claude-vm-sync.timer "$FAKE/enabled") x.service" ;;
    "show -p ActiveState --value "*) u="\${@: -1}"
      if [ "$u" = claude-vm-sync.service ] && [ -f "$FAKE/sync-state" ]; then cat "$FAKE/sync-state"
      elif [ "$(cat "$FAKE/runs-$u" 2>/dev/null || echo 0)" -gt 0 ]; then echo $(($(cat "$FAKE/runs-$u") - 1)) >"$FAKE/runs-$u"; echo activating
      else echo inactive; fi ;;
    *) cat "$FAKE/slice" 2>/dev/null || printf '%s\\n' CPUWeight=25 IOWeight=25 MemoryHigh=7516192768 MemoryMax=7864320000 ;;
  esac ;;
  is-active) if grep -qx -- "\${@: -1}" "$FAKE/active" 2>/dev/null; then [ "$2" = --quiet ] || echo active; else [ "$2" = --quiet ] || echo inactive; exit 3; fi ;;
  is-enabled) if grep -qx "$2" "$FAKE/enabled" 2>/dev/null; then echo enabled; else echo disabled; exit 1; fi ;;
  enable) echo "$3" >>"$FAKE/enabled"; [ "$2" != --now ] || echo "$3" >>"$FAKE/active" ;;
  disable) grep -vx "$3" "$FAKE/enabled" >"$FAKE/enabled.new" || true; mv "$FAKE/enabled.new" "$FAKE/enabled"
    grep -vx "$3" "$FAKE/active" >"$FAKE/active.new" 2>/dev/null || true; mv "$FAKE/active.new" "$FAKE/active" ;;
  # as libvirtd: its restart runs the hook's "reconnect begin" for a running guest ($FAKE/restart-no-hook: not)
  # the guard stopped by verify's drill (fix 1 item 7): $FAKE/guard-down while it is
  # vm-bundle fix round 2 item 1: the sync's timer stopped and started ($FAKE/active), its enabled links kept
  stop) [ "$2" != claude-vm-guard.service ] || : >"$FAKE/guard-down"
    if [ "$2" = claude-vm-sync.timer ]; then grep -vx "$2" "$FAKE/active" >"$FAKE/active.new" 2>/dev/null || true; mv "$FAKE/active.new" "$FAKE/active"; fi ;;
  start) case "$2" in
    claude-vm-sync.timer) [ ! -f "$FAKE/timer-no-start" ] || exit 1; grep -qx "$2" "$FAKE/active" 2>/dev/null || echo "$2" >>"$FAKE/active" ;;
    claude-vm-guard.service) [ ! -f "$FAKE/guard-no-start" ] && rm -f "$FAKE/guard-down" ;;
    claude-vm-sync.service) [ -f "$FAKE/sync-no-run" ] || { n=$(($(cat "$FAKE/sync-runs" 2>/dev/null || echo 0) + 1)); echo "$n" >"$FAKE/sync-runs"
      echo "last-run $(date +%s) $n" >"$BOX_ROOT/var/lib/selfhost-box/claude-vm-sync/.last-run"
      # vm-bundle criterion 5: as dir_todo, each todo.conf list's key with the box's guest-sha record ($FAKE/sync-no-todo: none;
      # $FAKE/sync-busy: none this once, as a run that answered busy; $FAKE/todo-main: the main it names)
      if [ -f "$FAKE/sync-busy" ]; then rm -f "$FAKE/sync-busy"
      elif [ ! -f "$FAKE/sync-no-todo" ]; then d="$BOX_ROOT/home/owner/.local/share/claude-vm/sync"; mkdir -p "$d"
        gs="$(head -1 "$BOX_ROOT/var/lib/selfhost-box/claude-vm-guest-sha" 2>/dev/null || echo none)"
        while read -r l; do printf '%s %s %s\n' "$(cat "$FAKE/todo-main" 2>/dev/null || echo ${TM})" "$(date -u +%Y%m%d%H)" "$gs" >"$d/$l.todo"; done <"$FAKE/todo-lists"; fi; }
      [ ! -f "$FAKE/sync-start-fail" ] ;;
  esac ;;
  restart) [ "$2" = libvirtd ] && [ ! -f "$FAKE/restart-no-hook" ] && [ "$(cat "$FAKE/dom/claude-vm/state" 2>/dev/null)" = running ] &&
    { h="$BOX_ROOT/run/selfhost-box/claude-vm-wall.sha256" b="$(stat -c %y "$h" 2>/dev/null)"
      "$BOX_ROOT/etc/libvirt/hooks/qemu.d/50-claude-vm-wall" claude-vm reconnect begin - </dev/null || true
      # a hash the hook wrote is dated 2 s on: verify wants it no older than its start, and WSL's clock steps back 1 s (W182)
      [ "$(stat -c %y "$h" 2>/dev/null)" = "$b" ] || touch -c -d '+2 seconds' "$h"; } || true ;;
esac`,
  // W114: libguestfs-tools brings guestfish, virt-copy-out and libguestfs-make-fixed-appliance (a test holds the fake
  // one aside as <name>.held: put back)
  'apt-get': `echo "apt-get $* NEEDRESTART_SUSPEND=\${NEEDRESTART_SUSPEND:-}" >>"$FAKE/log"
case "$*" in *libguestfs-tools*) for c in guestfish virt-copy-out libguestfs-make-fixed-appliance; do b="$FAKE/../bin/$c"
  if [ -f "$b.held" ]; then mv "$b.held" "$b"; else printf '#!/bin/sh\\n' >"$b"; chmod +x "$b"; fi; done ;; esac`,
  // W114: reset's copy of the stopped VM's logs (verify's real trip): systemd-run runs its command with
  // RuntimeMaxSec as a timeout; guestfish answers from a small VM (its own tests: claude-vm-check.test.mjs)
  // W114 gap 6: the incident command's reads; nothing in the box journal
  journalctl: `case "$1" in --list-boots) echo '[]' ;; esac`,
  // W118.6: the self-test's cage write probe never runs here: it answers $FAKE/probe-out, else its staging folder ($5)
  // and, with $FAKE/probe-disk, the scratch disk ($7: triage 1 item 8)
  'systemd-run': `echo "systemd-run $*" >>"$FAKE/log"; m=600 u=
while [ $# -gt 0 ]; do case "$1" in -p) [[ "$2" != RuntimeMaxSec=* ]] || m="\${2#*=}"; shift 2 ;; --unit=*) u="\${1#--unit=}"; shift ;; -*) shift ;; *) break ;; esac; done
case "$u" in *-probe) if [ -f "$FAKE/probe-out" ]; then cat "$FAKE/probe-out"; else echo "$5"; fi; [ ! -f "$FAKE/probe-disk" ] || echo "$7"; exit 0 ;; esac
timeout "$m" "$@"; r=$?; [ $r != 124 ] || exit 1; exit $r`,
  guestfish: `echo "guestfish $*" >>"$FAKE/log"
while read -r c a b e _; do
  case "$c" in
    run) [ ! -f "$FAKE/gf-run-fail" ] || { echo "libguestfs: error: cannot find any suitable libguestfs supermin appliance"; exit 1; } ;;
    echo) echo "$a" ;;
    -du) echo 4 ;;
    -filesize) echo 100 ;;
    -find) printf 'mid\\nmid/system.journal\\n' ;;
    -ls) printf 'syslog\\n' ;;
    -lstatns) echo "st_size: 2000"; echo "st_mtime_sec: 9" ;;
    download) echo "content of $a" >"$b"
      # W118 triage 1 item 9: root in the cage leaves a link to a box file, or a name more, in the staging folder
      [ ! -f "$FAKE/gf-sda-link" ] || { rm -f "$b"; ln -s /etc/hostname "$b"; }
      [ ! -f "$FAKE/gf-extra" ] || echo x >"\${b%/*}/extra"
      [ ! -f "$FAKE/gf-rename" ] || mv "$b" "\${b%/*}/other" ;;
    compress-out) echo "content of $b" | gzip >"$e" ;;
    tar-out) echo "tar of $a" >"$b" ;;
  esac
done`,
  'virt-copy-out': 'true',
  // triage 2 item 1: the fixed appliance ($FAKE/mfa-fail: its build fails) and libguestfs-tools's version ($FAKE/gfver)
  // W118.1: $FAKE/mfa-touch: a package changes during the build (dpkg's status file touched)
  'libguestfs-make-fixed-appliance': `echo "libguestfs-make-fixed-appliance $*" >>"$FAKE/log"; [ ! -x "$FAKE/on-mfa" ] || "$FAKE/on-mfa"; [ ! -f "$FAKE/mfa-fail" ] || exit 1
[ ! -f "$FAKE/mfa-touch" ] || { s="$BOX_ROOT/var/lib/dpkg/status"; touch -d "@$(($(stat -c %Y "$s") + 5))" "$s"; }
mkdir "$1" && for x in README.fixed kernel initrd root; do echo "$x $(cat "$FAKE/gfver" 2>/dev/null)" >"$1/$x"; done`,
  'dpkg-query': `[ "$*" = '-W -f=\${Version} libguestfs-tools' ] || exit 1; cat "$FAKE/gfver" 2>/dev/null || echo 1:1.52.0-6`,
  modprobe: 'echo "modprobe $*" >>"$FAKE/log"',
  // as sysctl -p on the acct drop-in: the counter on
  sysctl: 'echo "sysctl $*" >>"$FAKE/log"; mkdir -p "$BOX_ROOT/proc/sys/net/netfilter"; echo 1 >"$BOX_ROOT/proc/sys/net/netfilter/nf_conntrack_acct"',
  // fix 1b item 23: what dpkg --audit reports ($FAKE/dpkg-audit); item 21: the free bytes df reports ($FAKE/df)
  dpkg: 'echo "dpkg $*" >>"$FAKE/log"; [ "$1" != --audit ] || cat "$FAKE/dpkg-audit" 2>/dev/null; true',
  df: 'printf \' Avail\\n%s\\n\' "$(cat "$FAKE/df" 2>/dev/null || echo 1099511627776)"',
  apparmor_parser: 'echo "apparmor_parser $*" >>"$FAKE/log"',
  chown: 'echo "chown $*" >>"$FAKE/log"',
  // claude-vm verify's 90 s drill waits on claude-vm-check: on-sleep plays its part; with $FAKE/sleeps there, each
  // sleep's seconds and whether the drill mark is on ("drill" or "-") are added to it
  sleep: `[ ! -e "$FAKE/sleeps" ] || echo "$* $([ -e "$BOX_ROOT/run/selfhost-box/claude-vm-guard.drill" ] && echo drill || echo -)" >>"$FAKE/sleeps"
[ ! -x "$FAKE/on-sleep" ] || "$FAKE/on-sleep"`,
  // the real pgrep would see other test files' fake backup pulls running in parallel
  pgrep: '[ -f "$FAKE/rsync" ]',
  curl: `echo "curl $*" >>"$FAKE/log"
while [ $# -gt 1 ]; do [ "$1" = -o ] && o="$2"; shift; done
cp "$FAKE/www/\${1##*/}" "$o" 2>/dev/null || exit 22`,
  gpgv: 'echo "gpgv $*" >>"$FAKE/log"; [ ! -f "$FAKE/gpgv-fail" ]',
  conntrack: 'echo "conntrack $*" >>"$FAKE/log"',
  dnsmasq: '[ ! -f "$FAKE/dnsmasq-no-nftset" ] && echo "Compile time options: IPv6 GNU-getopt DBus no-UBus i18n IDN2 DHCP DHCPv6 no-Lua TFTP conntrack ipset nftset auth cryptohash DNSSEC loop-detect inotify dumpfile" || echo "Compile time options: IPv6 ipset"',
  'qemu-img': 'echo "qemu-img $*" >>"$FAKE/log"; [ "$1" != convert ] || cp "$4" "$5"',
  'cloud-localds': 'echo "cloud-localds $*" >>"$FAKE/log"; cp "$2" "$FAKE/user-data"; cp "$3" "$FAKE/meta-data"; cp "$2" "$1"',
  // As libvirt: the qemu hook runs on prepare; non-zero and the guest never starts.
  'virt-install': `[ "$1" != --osinfo ] || { cat "$FAKE/osinfo" 2>/dev/null || echo "ubuntu24.04, ubuntunoble"; exit 0; }
echo "virt-install $*" >>"$FAKE/log"
[ ! -f "$FAKE/vi-fail" ] || { echo "ERROR    internal error: Hook script execution failed: exit status 126" >&2; exit 1; }
while [ $# -gt 0 ]; do case "$1" in --name) n="$2" ;; --memory) m="$2" ;; --vcpus) c="$2" ;; --disk) d+=("$2") ;; --network) net="$2" ;; --channel) ch+=("$2") ;; esac; shift; done
D="$FAKE/dom/$n"; mkdir -p "$D"
printf 'Name:           %s\\nCPU(s):         %s\\nMax memory:     %s KiB\\n' "$n" "$c" $((m * 1024)) >"$D/info"
echo disable >"$D/autostart"
: >"$D/blk"
for x in "\${d[@]}"; do p="\${x#path=}"; p="\${p%%,*}"; case "$x" in *device=cdrom*) echo "file cdrom sda $p" ;; *) echo "file disk vda $p" ;; esac >>"$D/blk"; done
for x in "\${d[@]}"; do case "$x" in *iotune.*) b="\${x#*iotune.total_bytes_sec=}"; i="\${x#*iotune.total_iops_sec=}"; printf 'total_bytes_sec: %s\\nread_bytes_sec : 0\\ntotal_iops_sec : %s\\n' "\${b%%,*}" "\${i%%,*}" >"$D/iotune" ;; esac; done
IFS=, read -r a b mac <<<"$net"; echo "vnet0 network \${a#network=} \${b#model=} \${mac#mac=}" >"$D/ifl"
: >"$D/chan"; for x in "\${ch[@]}"; do x="\${x#*target.type=}"; echo "\${x%%,*} \${x#*target.name=}" >>"$D/chan"; done
[ -f "$FAKE/no-hook" ] || "$BOX_ROOT/etc/libvirt/hooks/qemu.d/50-claude-vm-wall" "$n" prepare begin - </dev/null || { rm -r "$D"; exit 1; }
echo running >"$D/state"`,
  virsh: `while [ "\${1:-}" = -c ] || [ "\${1:-}" = -r ]; do [ "$1" = -r ] && shift || shift 2; done
D="$FAKE/dom/\${2:-}" N="$FAKE/net/\${2:-}"
case "$1" in list | dom* | dumpxml | net-info | net-dumpxml) ;; blkdeviotune) [ $# = 4 ] || echo "virsh $*" >>"$FAKE/log" ;; *) echo "virsh $*" >>"$FAKE/log" ;; esac
case "$1" in
  list) ls "$FAKE/dom" 2>/dev/null; echo ;;
  dominfo) [ -d "$D" ] && cat "$D/info" && printf 'Autostart:      %s\\n' "$(cat "$D/autostart")" ;;
  domblklist) [ -d "$D" ] && printf ' Type   Device   Target   Source\\n----\\n' && cat "$D/blk" ;;
  domiflist) [ -d "$D" ] && printf ' Interface   Type   Source   Model   MAC\\n----\\n' && cat "$D/ifl" ;;
  domstate) [ -d "$D" ] && cat "$D/state" ;;
  dumpxml) [ -d "$D" ] && { echo "<domain>"; while read -r t n; do echo "  <channel type='unix'><target type='$t' name='$n'/></channel>"; done <"$D/chan"; echo "</domain>"; } ;;
  autostart) echo enable >"$D/autostart" ;;
  change-media) sed -i "s#^file cdrom $3 .*#file cdrom $3 -#" "$D/blk" ;;
  shutdown | destroy) [ -f "$FAKE/no-shutdown" ] || echo "shut off" >"$D/state" ;;
  start) [ -d "$D" ] && "$BOX_ROOT/etc/libvirt/hooks/qemu.d/50-claude-vm-wall" "$2" prepare begin - </dev/null && echo running >"$D/state" ;;
  undefine) rm -r "$D" ;;
  # $3 the target, then --config alone (read), or the caps to set (--live only on a running domain)
  blkdeviotune) [ -d "$D" ] && [ "$3" = vda ] || exit 1
    if [ $# = 4 ]; then cat "$D/iotune"; exit; fi
    [ -f "$FAKE/iotune-ignored" ] && exit 0
    case " $* " in *" --live "*) [ "$(cat "$D/state")" = running ] || exit 1 ;; esac
    printf 'total_bytes_sec: %s\\nread_bytes_sec : 0\\ntotal_iops_sec : %s\\n' "$5" "$7" >"$D/iotune" ;;
  net-info) [ -d "$FAKE/net/$2" ] && printf 'Name: %s\\nActive:         %s\\nAutostart:      %s\\n' "$2" "$(cat "$FAKE/net/$2/active")" "$(cat "$FAKE/net/$2/autostart")" ;;
  net-dumpxml) N="$FAKE/net/$3"; [ -d "$N" ] && cat "$N/xml" ;;
  net-define) n="$(sed -nE 's#.*<name>(.*)</name>.*#\\1#p' "$2")"; mkdir -p "$FAKE/net/$n"; cp "$2" "$FAKE/net/$n/xml"; echo no >"$FAKE/net/$n/active"; echo no >"$FAKE/net/$n/autostart" ;;
  net-autostart) echo yes >"$N/autostart" ;;
  net-start) echo yes >"$N/active" ;;
  net-destroy) echo no >"$N/active" ;;
  net-undefine) rm -r "$N" ;;
  *) exit 1 ;;
esac`,
  // The guest step: its files arrive as a tar on the copy's stdin (kept apart from ssh-stdin); the stamp
  // is what the last good guest-setup.sh run wrote.
  // ($FAKE/on-ssh, if there, runs first with the command line: a test's hook)
  ssh: `echo "ssh $*" >>"$FAKE/log"
c="$*"
[ ! -x "$FAKE/on-ssh" ] || "$FAKE/on-ssh" "$c"
case "$c" in *claude-vm.new*) cat >"$FAKE/guest.tar" ;; *) [ -t 0 ] || cat >>"$FAKE/ssh-stdin" ;; esac
case "$c" in
  *" true") [ ! -f "$FAKE/ssh-fail" ] ;;
  *"cat /var/lib/claude-vm/setup.sha") cat "$FAKE/setup-sha" 2>/dev/null ;;
  # vm-bundle criterion 4: $FAKE/vm-sh, if there, runs the copy's shell itself (on a temp VM tree, the tar on stdin);
  # else the two OK lines of the session stop and the in-place update
  *claude-vm.new*) [ ! -f "$FAKE/copy-fail" ] || exit 1
    [ ! -x "$FAKE/vm-sh" ] || exec "$FAKE/vm-sh" "\${@: -1}" <"$FAKE/guest.tar"
    echo "guest-setup: OK: session units stopped and disabled, their links removed (qrun, push-request, todo-file)"
    echo "guest-update: OK: /usr/local/lib/claude-vm updated in place (its audit watch kept)" ;;
  *"/usr/local/lib/claude-vm/guest-setup.sh --stamp "*)
    [ ! -f "$FAKE/gs-fail" ] || { echo "guest-setup: FAIL: bwrap still cannot make a user namespace as claude"; exit 1; }
    # W149: $FAKE/gs-mark: the guest setup leaves the reboot-pending mark of this boot ($FAKE/reboot-pending)
    [ ! -f "$FAKE/gs-mark" ] || { cat "$FAKE/boot-id" 2>/dev/null || echo ${BOOT0}; } >"$FAKE/reboot-pending"
    # W149 triage 1 item 5: the guard's mark from before the copy is backdated, so only a renewal before the reboot is fresh
    [ ! -e "$BOX_ROOT/run/selfhost-box/claude-vm-guard.maint" ] || touch -d '-29 min' "$BOX_ROOT/run/selfhost-box/claude-vm-guard.maint"
    [ ! -f "$FAKE/gs-locked" ] || echo "guest-setup: the audit rules or auditd's settings changed; the loaded rules are locked, so the new ones take effect at the VM's next boot (the install reboots it now)"
    echo "\${c##* }" >"$FAKE/setup-sha"; echo "deploy key for kanri: ssh-ed25519 AAAAtest  add at https://github.com/o/kanri/settings/keys/new"; echo "guest-setup: OK" ;;
  # W149: the boot id and the VM's reboot-pending mark in one read (exit $FAKE/mark-rc); its rm ($FAKE/rm-keep: fails to)
  *"head -c 100 /var/lib/claude-vm/reboot-pending"*) cat "$FAKE/boot-id" 2>/dev/null || echo ${BOOT0}
    [ ! -e "$FAKE/reboot-pending" ] || { echo pending; cat "$FAKE/reboot-pending"; }
    exit "$(cat "$FAKE/mark-rc" 2>/dev/null || echo 0)" ;;
  *"sudo rm -f /var/lib/claude-vm/reboot-pending") [ -f "$FAKE/rm-keep" ] || rm -f "$FAKE/reboot-pending" ;;
  # the plain boot id read ($FAKE/bid-fail: it fails; the combined read above does not)
  *"cat /proc/sys/kernel/random/boot_id") [ ! -f "$FAKE/bid-fail" ] || exit 255; cat "$FAKE/boot-id" 2>/dev/null || echo ${BOOT0} ;;
  # each boot a new id; $FAKE/stop-at-reboot: the install is killed as the reboot goes out (W149's kill window)
  # $FAKE/maint-mtime: the guard's mark's time at the reboot; $FAKE/bid-down: the VM answers no boot id after it
  *"sudo systemctl reboot") [ ! -f "$FAKE/stop-at-reboot" ] || { kill -TERM $PPID; exit 255; }
    [ ! -f "$FAKE/maint-at-reboot" ] || ls "$BOX_ROOT/run/selfhost-box" >"$FAKE/maint-at-reboot"
    [ ! -e "$BOX_ROOT/run/selfhost-box/claude-vm-guard.maint" ] || stat -c %Y "$BOX_ROOT/run/selfhost-box/claude-vm-guard.maint" >"$FAKE/maint-mtime"
    [ ! -f "$FAKE/bid-down" ] || : >"$FAKE/bid-fail"
    [ -f "$FAKE/no-reboot" ] || { n=$(($(cat "$FAKE/boots" 2>/dev/null || echo 0) + 1)); echo "$n" >"$FAKE/boots"; printf '00000000-0000-4000-8000-%012d\\n' "$n" >"$FAKE/boot-id"; } ;;
  *"systemctl is-active --quiet claude-guard-stream.service") [ ! -f "$FAKE/stream-down" ] ;;
  # a123: the VM's half of phone-off ($FAKE/poff-fail: no OK line)
  *"/usr/local/lib/claude-vm/guest-setup.sh --phone-off") [ ! -f "$FAKE/poff-fail" ] || exit 1
    echo "guest-setup: OK: the phone terminal is off: claude-term@ units stopped and disabled, vmterm's key and AllowUsers token removed" ;;
  *"cloud-init status --wait") cat "$FAKE/ci-out" 2>/dev/null || printf '....status: done\\n'; exit "$(cat "$FAKE/ci-rc" 2>/dev/null || echo 0)" ;;
  # vm-bundle criterion 5: the VM's to-do copies and id indexes ($FAKE/todo-state: its answer instead)
  *"sudo /usr/local/lib/claude-vm/vm-sync-ops.sh todo-state") echo "todo-state" >>"$FAKE/todo-reads"
    if [ -f "$FAKE/todo-state" ]; then cat "$FAKE/todo-state"; else while read -r l; do echo "todo-state $l ${TM} ${TM} - 2026-12-18 09:30 UTC"; done <"$FAKE/todo-lists"; fi
    echo "vm-sync-ops: OK: todo-state" ;;
  *"vm-sync-ops.sh base status") cat "$FAKE/base-out" 2>/dev/null || printf 'base: 1111111 installed (the pin)\\nrules: 2222222 installed (the pin)\\nlinks: ok\\nvm-sync-ops: OK: base status\\n'; exit "$(cat "$FAKE/base-rc" 2>/dev/null || echo 0)" ;;
  # W195: whether a reboot is due, as the VM answers ($FAKE/reboot-due: another answer, $FAKE/reboot-due-rc: ssh's exit)
  *"if [ -e /run/reboot-required ]"*) cat "$FAKE/reboot-due" 2>/dev/null || echo no; exit "$(cat "$FAKE/reboot-due-rc" 2>/dev/null || echo 0)" ;;
  *) cat "$FAKE/ssh-out" 2>/dev/null; exit "$(cat "$FAKE/ssh-rc" 2>/dev/null || echo 0)" ;;
esac`,
  nft: `echo "nft $*" >>"$FAKE/log"
t="$FAKE/nft-table"
case "$*" in
  "-f -") cat >"$t"; { cat "$t"; echo "==== load"; } >>"$FAKE/nft-loads" ;;
  "list table ${TBL}") [ -f "$t" ] ;;
  "-j -t list table ${TBL}") [ -f "$t" ] && grep -v '^add element' "$t" ;;
  "-j list set ${TBL} wan4") [ -f "$t" ] && { grep '^add element .* wan4 ' "$t" || echo "wan4 empty"; } ;;
  # allow4 as dnsmasq fills it once the sessions run ($FAKE/allow4-filled, from the fake ssh); G52 fix 1 item 11:
  # $FAKE/allow4-timeout lists it as a set with a timeout, $FAKE/allow4-lost without the VM's lookup
  "-j list set ${TBL} allow4") [ -f "$t" ] || exit 1
    if [ ! -f "$FAKE/allow4-filled" ]; then echo '{"nftables": [{"set": {"name": "allow4"}}]}'
    elif [ -f "$FAKE/allow4-timeout" ]; then echo '{"nftables": [{"set": {"name": "allow4", "timeout": 86400, "elem": [{"elem": {"val": "160.79.104.10", "timeout": 86400, "expires": 86000}}]}}]}'
    elif [ -f "$FAKE/allow4-lost" ]; then echo '{"nftables": [{"set": {"name": "allow4", "elem": ["104.18.32.47"]}}]}'
    else echo '{"nftables": [{"set": {"name": "allow4", "elem": ["104.18.32.47", "160.79.104.10"]}}]}'; fi ;;
  # G52 hole 9 fix S2: ntp4, filled by dnsmasq for the time server names (here kept empty)
  "-j list set ${TBL} ntp4") [ -f "$t" ] && echo '{"nftables": [{"set": {"name": "ntp4"}}]}' ;;
  "list chain ${TBL} "*) [ -f "$t" ] && grep -q "chain $5 {" "$t" ;;
  "delete table ${TBL}") rm "$t" ;;
  *) exit 1 ;;
esac`,
};

let T, ROOT, FAKE, BIN, ALLOW;
const r = (p) => join(ROOT, p), f = (p) => join(FAKE, p);
const read = (p) => (fs.existsSync(p) ? fs.readFileSync(p, 'utf8') : '');
const w = (p, s = '') => { fs.mkdirSync(dirname(p), { recursive: true }); fs.writeFileSync(p, s); };
const exe = (p, body) => { w(p, `#!/bin/bash\n${body}\n`); fs.chmodSync(p, 0o755); };
const log = () => read(f('log')).split('\n').filter(Boolean);
const changes = () => log().filter((l) => MUTATING.test(l));
// what claude-vm enable leaves (W118 triage 1 item 1: an install's end names verify until then)
const enable = () => w(r(`${ST}/claude-vm-enabled`), 'time=1 mode=login\n');
const sha = (s) => createHash('sha256').update(s).digest('hex');
const IMGDATA = 'a fake cloud image\n';
const TIMERS = ['claude-vm-bundle.timer', 'claude-vm-check.timer', 'wifi-watchdog.timer', 'backups-check.timer', 'cloud-rules-check.timer'];
const UNITS = [...TIMERS.flatMap((t) => [t.replace('.timer', '.service'), t]), 'claude-vm-guard.service'];
const ADDR = `1: lo    inet 127.0.0.1/8 scope host lo
2: wlp1s0    inet 192.168.1.20/24 brd 192.168.1.255 scope global dynamic wlp1s0
3: tailscale0    inet 100.101.102.103/32 scope global tailscale0
5: virbr-claude    inet 192.168.123.1/24 brd 192.168.123.255 scope global virbr-claude
`;
const ROUTES = `default via 192.168.1.1 dev wlp1s0 proto dhcp src 192.168.1.20 metric 600
192.168.1.0/24 dev wlp1s0 proto kernel scope link src 192.168.1.20 metric 600
192.168.123.0/24 dev virbr-claude proto kernel scope link src 192.168.123.1 linkdown
100.100.100.100 dev tailscale0 table 52
local 127.0.0.1 dev lo table local proto kernel scope host src 127.0.0.1
broadcast 192.168.1.255 dev wlp1s0 table local proto kernel scope link src 192.168.1.20
`;

function fresh() {
  if (T) fs.rmSync(T, { recursive: true, force: true });
  T = fs.mkdtempSync(join(tmpdir(), 'claude-vm-install-'));
  [ROOT, FAKE, BIN, ALLOW] = ['root', 'fake', 'bin', 'allow'].map((d) => join(T, d));
  for (const [n, body] of Object.entries(FAKES)) exe(join(BIN, n), body);
  fs.mkdirSync(ALLOW);
  for (const c of ALLOWED) fs.symlinkSync(which(c), join(ALLOW, c));
  w(r('.box-test-root'));
  w(f('ca-cert.pem'), CA_PEM);
  w(r(`${LIB}/.keep`));
  fs.symlinkSync(join(OPS, 'box', 'box-common.sh'), r(`${LIB}/box-common.sh`));
  w(r('dev/.keep'));
  fs.symlinkSync('/dev/null', r('dev/kvm'));
  // W118.1: dpkg's status file, its time the appliance's key
  w(r('var/lib/dpkg/status'), 'Package: libguestfs-tools\n');
  w(r('usr/share/keyrings/ubuntu-cloudimage-keyring.gpg'), 'keyring');
  // Ubuntu's libvirtd AppArmor profile and its local include (fix 1b item 18)
  w(r('etc/apparmor.d/usr.sbin.libvirtd'), 'profile libvirtd /usr/sbin/libvirtd {\n  #include <local/usr.sbin.libvirtd>\n}\n');
  w(r('etc/apparmor.d/local/usr.sbin.libvirtd'), '# Site-specific additions and overrides for usr.sbin.libvirtd\n');
  // systemd-resolved's stub, as Ubuntu has it (fix 2 R5: SIGNIN_PROXY=on needs every nameserver on loopback)
  w(r('etc/resolv.conf'), '# This is /run/systemd/resolve/stub-resolv.conf\nnameserver 127.0.0.53\noptions edns0 trust-ad\nsearch .\n');
  w(r('etc/default/libvirt-guests'), '# libvirt-guests settings\n#ON_BOOT=start\nON_SHUTDOWN=suspend\nPARALLEL_SHUTDOWN=0\n');
  w(r('home/owner/.keep'));
  // a123: the box's sshd config, as Ubuntu has it, with the keys-only drop-in (home-server.md)
  w(r('etc/ssh/sshd_config'), 'Include /etc/ssh/sshd_config.d/*.conf\nKbdInteractiveAuthentication no\nUsePAM yes\nX11Forwarding yes\n');
  w(r('etc/ssh/sshd_config.d/10-keys-only.conf'), 'PasswordAuthentication no\nKbdInteractiveAuthentication no\n');
  w(f('ip-addr'), ADDR);
  w(f('ip-route'), ROUTES);
  w(r('etc/selfhost-box/box.conf'), 'BOX_HC_UPDATES_URL=https://hc.example/ping/x\n');
  // the conf a first run put in place, its GUARD_HC_URL filled (G52 hole 8: required)
  w(r('etc/selfhost-box/claude-vm.conf'), read(join(VM, 'claude-vm.conf.example')).replace(/^OWNER_USER=.*$/m, 'OWNER_USER=owner')
    .replace(/^GUARD_HC_URL=.*$/m, 'GUARD_HC_URL=https://hc.example/ping/guard')
    .replace(/^RC_REPOS=.*$/m, 'RC_REPOS="selfhost-blueprint tora-v2 saku"')); // the fixtures' three repos
  w(f('active'), 'NetworkManager\n');
  w(r('sys/class/net/wlp1s0/wireless/.keep'));
  w(r('sys/class/net/lo/.keep'));
  w(f(`www/${IMG}`), IMGDATA);
  w(f('www/SHA256SUMS'), `${sha('other')} *noble-server-cloudimg-amd64-disk-kvm.img\n${sha(IMGDATA)} *${IMG}\n`);
  w(f('www/SHA256SUMS.gpg'), 'sig');
  w(f('todo-lists'), TODOL.map((l) => `${l}\n`).join(''));
}
beforeEach(fresh);
afterEach(() => fs.rmSync(T, { recursive: true, force: true }));

const ENV = (extra) => ({ PATH: `${BIN}:${ALLOW}`, BOX_ROOT: ROOT, FAKE, TZ: 'UTC', LC_ALL: 'C', SUDO_USER: 'owner', HOME: '/nonexistent', TMPDIR: T, ...extra });
// W122: a run is capped by GNU timeout, which signals its whole process group: spawnSync's own timeout ends
// only the child, and a grandchild left holding the output pipe (a stub's sleep) kept spawnSync waiting forever.
const TIMEOUT = spawnSync('bash', ['-c', 'type -P timeout'], { encoding: 'utf8' }).stdout.trim();
const capped = (sec, cmd, args) => [TIMEOUT, ['-k', '5', String(sec), cmd, ...args]];
function install(args = [], { env = {}, input = '' } = {}) {
  const p = spawnSync(...capped(120, join(ALLOW, 'bash'), [join(VM, 'install.sh'), ...args]), { encoding: 'utf8', input, env: ENV(env), timeout: 130000 });
  return { code: p.status, out: p.stdout + p.stderr };
}
// Every path under the root with its kind, mode and content: a dry run or a refusal must leave it equal.
function snap() {
  const out = {};
  const walk = (d) => {
    for (const n of fs.readdirSync(d)) {
      const p = join(d, n), s = fs.lstatSync(p), k = p.slice(ROOT.length);
      if (s.isSymbolicLink()) out[k] = `link ${fs.readlinkSync(p)}`;
      else if (s.isDirectory()) { out[k] = `dir ${s.mode & 0o7777}`; walk(p); }
      else out[k] = `file ${s.mode & 0o7777} ${sha(fs.readFileSync(p))}`;
    }
  };
  walk(ROOT);
  return out;
}
const tail = (out) => out.trimEnd().split('\n').at(-1);
const installed = () => {
  const a = install();
  assert.equal(a.code, 0, a.out);
  assert.equal(tail(a.out), 'claude-vm-install: stage 1 done, run verify');
  return a;
};

// --- dry runs ---
test('a first run puts the conf in place from the example and stops until GUARD_HC_URL is set (G52 hole 8)', () => {
  const conf = r('etc/selfhost-box/claude-vm.conf');
  fs.rmSync(conf);
  const s0 = snap();
  const d = install(['--dry-run']);
  assert.equal(d.code, 1, d.out);
  assert.match(d.out, /would run: install -D -m 644 \S+ \S+\/etc\/selfhost-box\/claude-vm\.conf/);
  assert.deepEqual(snap(), s0);
  const a = install();
  assert.equal(a.code, 1, a.out);
  assert.equal(tail(a.out), `claude-vm-install: FAIL: GUARD_HC_URL in ${conf} is empty: make a healthchecks check for the guard's trips alone (period 1 hour, grace 30 minutes), put its ping URL there and run this again`);
  assert.match(read(conf), /^OWNER_USER=owner$/m);
  assert.equal(fs.statSync(conf).mode & 0o777, 0o644);
  assert.deepEqual(changes().filter((c) => !/claude-vm\.conf/.test(c)), [], 'nothing but the conf');
  // the next run refuses before any change while it stays empty
  const s1 = snap();
  assert.equal(tail(install().out), tail(a.out));
  assert.deepEqual(snap(), s1);
});

test('a dry run on a fresh box changes nothing under the root and says what it would run', () => {
  const s0 = snap();
  const a = install(['--dry-run']);
  assert.equal(a.code, 0, a.out);
  assert.equal(tail(a.out), 'claude-vm-install: dry run, nothing changed');
  assert.deepEqual(snap(), s0);
  assert.deepEqual(changes(), []);
  for (const re of [/would run: install -D -m 644 \S+ \S+machine\.slice\.d\/50-claude-vm\.conf/,
    /would run: install -D -m 755 \S+qemu-hook \S+\/etc\/libvirt\/hooks\/qemu\.d\/50-claude-vm-wall/, /would run: \S+claude-vm-wall set-wan 203\.0\.113\.7/,
    /would run: systemctl restart libvirtd/, /would run: cp -p \S+libvirt-guests \S+libvirt-guests\.orig/, /would run: virsh -c qemu:\/\/\/system net-define /,
    /would run: ssh-keygen -q -t ed25519 -N {2}-C claude-vm -f \S+home\/owner\/\.ssh\/claude-vm\n/, /would run: curl .* https:\/\/cloud-images\.ubuntu\.com\/noble\/current\/SHA256SUMS\.gpg/,
    /would run: gpgv --keyring \/usr\/share\/keyrings\/ubuntu-cloudimage-keyring\.gpg/, /would run: qemu-img resize \S+disk\.qcow2\.part 40G/,
    /would run: virt-install --connect qemu:\/\/\/system --import --name claude-vm --memory 6144 --vcpus 3 --cpu host-passthrough --disk path=\S+\/disk\.qcow2,bus=virtio,cache=none,io=native,iotune\.total_bytes_sec=157286400,iotune\.total_iops_sec=3000 --disk path=\S+\/seed\.iso,device=cdrom --network network=claude-vm,model=virtio,mac=52:54:00:c1:a7:10 --channel unix,target\.type=virtio,target\.name=org\.selfhost\.guard\.0 --os-variant ubuntu24\.04 --graphics none --noautoconsole/,
    // fix 1b item 18: the wall script may run from libvirtd's AppArmor profile
    /would run: install -D -m 644 \S+ \S+\/etc\/apparmor\.d\/local\/usr\.sbin\.libvirtd\nwould run: apparmor_parser -r \S+\/etc\/apparmor\.d\/usr\.sbin\.libvirtd\n/,
    /would run: virsh -c qemu:\/\/\/system autostart claude-vm/, /would run: ssh .*vmadmin@192\.168\.123\.10 cloud-init status --wait/, /would run: rm -f \S+seed\.iso/]) {
    assert.match(a.out, re);
  }
  assert.doesNotMatch(a.out, /apt-get/); // every tool and the keyring are there
  fs.rmSync(r('usr/share/keyrings/ubuntu-cloudimage-keyring.gpg'));
  const b = install(['--dry-run']);
  assert.match(b.out, /missing: \/usr\/share\/keyrings\/ubuntu-cloudimage-keyring\.gpg\nwould run: env DEBIAN_FRONTEND=noninteractive NEEDRESTART_SUSPEND=1 apt-get -o DPkg::Lock::Timeout=600 install -y qemu-kvm qemu-utils libvirt-daemon-system dnsmasq-base virtinst cloud-image-utils ubuntu-cloudimage-keyring bind9-dnsutils nftables conntrack/);
  assert.equal(tail(b.out), 'claude-vm-install: dry run, nothing changed');
});

test('a dry run of the uninstall changes nothing and names what it would undo; on an installed box too', () => {
  const s0 = snap();
  const a = install(['--uninstall', '--dry-run']);
  assert.equal(a.code, 0, a.out);
  assert.match(a.out, /nothing to change\n/);
  assert.equal(tail(a.out), 'claude-vm-install: dry run, nothing changed');
  assert.deepEqual(snap(), s0);
  installed();
  fs.rmSync(f('log'));
  const s1 = snap();
  const b = install(['--dry-run', '--uninstall']);
  assert.equal(b.code, 0, b.out);
  assert.deepEqual(snap(), s1);
  assert.deepEqual(changes(), []);
  // fix 1b item 20: the timers stop first (claude-vm-check would load the table again, or stop the VM)
  const order = ['systemctl disable --now claude-vm-check\\.timer', 'virsh -c qemu:///system shutdown claude-vm', 'virsh -c qemu:///system undefine claude-vm', 'claude-vm-wall unload', 'rm -f \\S+50-claude-vm-wall',
    'install -m 644 \\S+ \\S+/etc/apparmor\\.d/local/usr\\.sbin\\.libvirtd', 'apparmor_parser -r \\S+/etc/apparmor\\.d/usr\\.sbin\\.libvirtd',
    'systemctl restart libvirtd', 'net-destroy claude-vm', 'net-undefine claude-vm', 'rm -f \\S+50-claude-vm\\.conf', 'mv -f \\S+libvirt-guests\\.orig'];
  assert.match(b.out, new RegExp(order.map((x) => `would run: [^\\n]*${x}`).join('[\\s\\S]*')));
  assert.doesNotMatch(b.out, /would run: rm[^\n]*(disk\.qcow2|selfhost-box\/claude-vm\.conf|images\/claude-vm\b|claude-vm-bundles)/);
  assert.equal(tail(b.out), 'claude-vm-install: dry run, nothing changed');
});

// --- the real run and a re-run ---
test('install: every stage 1 step in order, the VM defined as the plan says, then a re-run has nothing to change', () => {
  const a = installed();
  const L = log();
  const at = (re) => { const i = L.findIndex((l) => re.test(l)); assert.ok(i >= 0, `${re} not in\n${L.join('\n')}`); return i; };
  const steps = [/^systemctl daemon-reload/, /^nft -f -/, /^systemctl restart libvirtd/, /^virsh net-define/, /^virsh net-autostart claude-vm/, /^virsh net-start claude-vm/,
    /^curl .*SHA256SUMS /, /^gpgv --keyring \S+ubuntu-cloudimage-keyring\.gpg \S+SHA256SUMS\.gpg \S+SHA256SUMS$/, /^qemu-img convert -O qcow2 \S+noble-server-cloudimg-amd64\.img \S+disk\.qcow2\.part$/,
    /^qemu-img resize \S+disk\.qcow2\.part 40G$/, /^cloud-localds /, /^nft delete table/, /^virt-install /, /^virsh autostart claude-vm/, /^ssh .*cloud-init status --wait/, /^virsh change-media claude-vm sda --eject --config --live/,
    /^ssh .*vmadmin@192\.168\.123\.10 cat \/var\/lib\/claude-vm\/setup\.sha$/, /^ssh .*vmadmin@192\.168\.123\.10 sudo \/bin\/sh -c 'rm -rf \/usr\/local\/lib\/claude-vm\.new .*; s=\$\?; sleep 2; exit \$s'$/,
    /^ssh .*vmadmin@192\.168\.123\.10 sudo \/usr\/local\/lib\/claude-vm\/guest-setup\.sh --stamp [0-9a-f]{64}$/];
  let last = -1;
  for (const re of steps) { const i = at(re); assert.ok(i > last, `${re} out of order`); last = i; }
  assert.match(L[at(/^virt-install /)], /--cpu host-passthrough --disk path=\S+\/disk\.qcow2,bus=virtio,cache=none,io=native,iotune\.total_bytes_sec=157286400,iotune\.total_iops_sec=3000 --disk path=\S+\/seed\.iso,device=cdrom --network network=claude-vm,model=virtio,mac=52:54:00:c1:a7:10 --channel unix,target\.type=virtio,target\.name=org\.selfhost\.guard\.0 --os-variant ubuntu24\.04/);
  // the hook loaded the wall as the VM started (the table was unloaded just before)
  assert.ok(L.lastIndexOf('nft -f -') > at(/^virt-install /));
  assert.equal(read(r(`${ST}/claude-vm-wan4`)), '203.0.113.7\n');
  assert.match(read(f('nft-table')), /add element inet claude_vm_wall wan4 \{ 203\.0\.113\.7 \}/);
  // files
  const conf = r('etc/selfhost-box/claude-vm.conf');
  assert.match(read(conf), /^OWNER_USER=owner$/m);
  assert.equal(fs.statSync(conf).mode & 0o777, 0o644);
  assert.equal(read(r('etc/systemd/system/machine.slice.d/50-claude-vm.conf')), '[Slice]\nCPUWeight=25\nIOWeight=25\nMemoryHigh=7G\nMemoryMax=7500M\n'.replace('[Slice]\n', read(join(VM, 'machine-slice.conf')).split('CPUWeight')[0]));
  assert.equal(read(r('etc/libvirt/hooks/qemu.d/50-claude-vm-wall')), read(join(VM, 'qemu-hook')));
  assert.equal(fs.statSync(r('etc/libvirt/hooks/qemu.d/50-claude-vm-wall')).mode & 0o777, 0o755);
  for (const [l, t] of [['usr/local/sbin/claude-vm-wall', 'claude-vm-wall.sh'], ['usr/local/bin/claude-vm', 'claude-vm.sh'], ['usr/local/sbin/claude-vm-install', 'install.sh'],
    ['usr/local/bin/box-push', 'box-push.sh'], ['usr/local/sbin/claude-vm-bundle', 'claude-vm-bundle.sh'], ['usr/local/sbin/claude-vm-check', 'claude-vm-check.sh'],
    ['usr/local/sbin/wifi-watchdog', 'wifi-watchdog.sh'], ['usr/local/sbin/backups-check', 'backups-check.sh'], ['usr/local/sbin/cloud-rules-check', 'cloud-rules-check.sh']]) {
    assert.equal(fs.readlinkSync(r(l)), r(`${LIB}/claude-vm/${t}`));
  }
  assert.equal(read(r(`${LIB}/claude-vm/guest/guest-wall.nft`)), read(join(VM, 'guest/guest-wall.nft')));
  // A79: cloud-rules-check reads these two as nobody
  for (const x of ['check-rules.py', 'cloud-rule.json']) {
    assert.equal(read(r(`${LIB}/claude-vm/${x}`)), read(join(VM, x)));
    assert.ok(fs.statSync(r(`${LIB}/claude-vm/${x}`)).mode & 0o004, x);
  }
  assert.equal(read(r(`${LIB}/claude-vm/guest/hooks/tora-v2/no-turso.py`)), read(join(VM, 'guest/hooks/tora-v2/no-turso.py')));
  assert.match(a.out, /deploy key for kanri: ssh-ed25519 AAAAtest {2}add at https:\/\/github\.com\/o\/kanri\/settings\/keys\/new\nguest-setup: OK\n/);
  assert.equal(read(r('etc/default/libvirt-guests.orig')), '# libvirt-guests settings\n#ON_BOOT=start\nON_SHUTDOWN=suspend\nPARALLEL_SHUTDOWN=0\n');
  assert.equal(read(r('etc/default/libvirt-guests')), '# libvirt-guests settings\n#ON_BOOT=start\nPARALLEL_SHUTDOWN=0\nON_BOOT=ignore\nON_SHUTDOWN=shutdown\nSHUTDOWN_TIMEOUT=120\n');
  assert.equal(read(r(`${VD}/disk.qcow2`)), IMGDATA);
  assert.ok(!fs.existsSync(r(`${VD}/seed.iso`)) && !fs.existsSync(r(`${VD}/download`)) && !fs.existsSync(r(`${VD}/disk.qcow2.part`)));
  assert.match(read(f('dom/claude-vm/blk')), /^file cdrom sda -$/m);
  // keys: the owner's, and the VM's host key pinned before the first ssh
  const hostPub = read(r(`${ST}/claude-vm-ssh-host-ed25519.pub`)).split(' ').slice(0, 2).join(' ');
  assert.match(hostPub, /^ssh-ed25519 AAAA/);
  assert.equal(read(r('home/owner/.ssh/claude-vm.known_hosts')), `192.168.123.10 ${hostPub}\n`);
  assert.match(read(r('home/owner/.ssh/claude-vm.pub')), /^ssh-ed25519 /);
  assert.ok(L.includes(`chown owner: ${r('home/owner/.ssh/claude-vm')} ${r('home/owner/.ssh/claude-vm.pub')}`));
  assert.ok(L.includes(`chown owner: ${r('home/owner/.ssh/claude-vm-fetch')} ${r('home/owner/.ssh/claude-vm-fetch.pub')}`));
  // the daily bundles: owner-only folder, not-apps lines, the units with the owner, the timer enabled
  assert.equal(fs.statSync(r(`${ST}/claude-vm-bundles`)).mode & 0o777, 0o700);
  assert.ok(L.includes(`chown owner: ${r(`${ST}/claude-vm-bundles`)}`));
  assert.equal(read(r('etc/selfhost-box/not-apps')), `${UNITS.join('\n')}\n`);
  for (const u of UNITS.slice(2)) assert.equal(read(r(`etc/systemd/system/${u}`)), read(join(VM, u)), u);
  for (const t of TIMERS) assert.ok(at(new RegExp(`^systemctl enable --now ${t.replace('.', '\\.')}$`)) > L.lastIndexOf('systemctl daemon-reload'), t);
  assert.equal(read(r('etc/systemd/system/claude-vm-bundle.service')), read(join(VM, 'claude-vm-bundle.service')).replace('@OWNER_USER@', 'owner'));
  assert.match(read(r('etc/systemd/system/claude-vm-bundle.service')), /^User=owner$/m);
  assert.equal(read(r('etc/systemd/system/claude-vm-bundle.timer')), read(join(VM, 'claude-vm-bundle.timer')));
  assert.ok(at(/^systemctl enable --now claude-vm-bundle\.timer$/) > L.lastIndexOf('systemctl daemon-reload'));
  // G52: the guard runs before the VM is made (the hook refuses a start without it)
  assert.ok(at(/^systemctl enable --now claude-vm-guard\.service$/) < at(/^virt-install --connect/), L.join('\n'));
  assert.ok(fs.readlinkSync(r('usr/local/sbin/claude-vm-guard')).endsWith('/claude-vm/claude-vm-guard.sh'));
  assert.match(L[at(/cloud-init status --wait/)], /-i \S+home\/owner\/\.ssh\/claude-vm .*-o StrictHostKeyChecking=yes -o UserKnownHostsFile=\S+claude-vm\.known_hosts vmadmin@192\.168\.123\.10/);
  // W111: the sync, an app (its timer in selfhost-apps.target, so never in not-apps, checked above); the owner and
  // the owner's home filled in; its folders the owner's, 700; the hook root's copy; the timer on after the guest step
  for (const [l, t] of [['usr/local/sbin/claude-vm-sync', 'claude-vm-sync.sh'], ['usr/local/sbin/box-sync-serve', 'box-sync-serve.sh']]) assert.equal(fs.readlinkSync(r(l)), r(`${LIB}/claude-vm/${t}`));
  const hook = r(`${LIB}/claude-vm/sync-hooks/pre-receive`);
  assert.equal(read(hook), read(join(VM, 'box-sync-pre-receive.sh')));
  assert.equal(fs.statSync(hook).mode & 0o777, 0o755);
  const svc = read(r('etc/systemd/system/claude-vm-sync.service'));
  assert.equal(svc, read(join(VM, 'claude-vm-sync.service')).replaceAll('@OWNER_USER@', 'owner').replaceAll('@OWNER_HOME@', '/home/owner'));
  assert.match(svc, /^ReadWritePaths=\/home\/owner\/\.local\/share\/claude-vm\/sync \/var\/lib\/selfhost-box\/claude-vm-sync$/m);
  assert.doesNotMatch(svc, /@/);
  assert.equal(read(r('etc/systemd/system/claude-vm-sync.timer')), read(join(VM, 'claude-vm-sync.timer')));
  assert.match(read(r('etc/systemd/system/claude-vm-sync.timer')), /^WantedBy=timers\.target selfhost-apps\.target$/m);
  for (const d of [`${ST}/claude-vm-sync`, 'home/owner/.local/share/claude-vm/sync']) {
    assert.equal(fs.statSync(r(d)).mode & 0o777, 0o700, d);
    assert.ok(L.includes(`chown owner: ${r(d)}`), d);
  }
  for (const d of ['home/owner/.local', 'home/owner/.local/share', 'home/owner/.local/share/claude-vm']) assert.ok(L.includes(`chown owner: ${r(d)}`), d);
  assert.ok(at(/^systemctl enable --now claude-vm-sync\.timer$/) > at(/guest-setup\.sh --stamp /), L.join('\n'));
  assert.doesNotMatch(a.out, /FAIL/);
  // a re-run before verify and enable says to run verify (W118 triage 1 item 1), changing nothing; once enabled, nothing
  fs.rmSync(f('log'));
  const s0v = snap();
  // vm-bundle F2: not enabled, so the to-do step runs again (the sync, then the reads)
  assert.deepEqual(install(), { code: 0, out: `${NOTES()}${TDONE()}claude-vm-install: stage 1 done, run verify\n` });
  assert.deepEqual(changes(), []);
  // all as it was but the sync's own run: its run record and the to-do keys (their UTC hour) written again
  const ran = (x) => Object.fromEntries(Object.entries(x).filter(([k]) => k !== `/${ST}/claude-vm-sync/.last-run` && !/^\/home\/owner\/\.local\/share\/claude-vm\/sync\/[^/]+\.todo$/.test(k)));
  assert.deepEqual(ran(snap()), ran(s0v));
  assert.deepEqual(Object.keys(snap()).length, Object.keys(s0v).length);
  enable();
  const s1 = snap();
  const b = install();
  assert.deepEqual(b, { code: 0, out: `${NOTES()}claude-vm-install: nothing to change\n` });
  assert.deepEqual(changes(), []);
  assert.deepEqual(snap(), s1);
  // G52: an install again after the guard's code or unit changed restarts the running guard (else it keeps
  // the old ones until a reboot); never when neither changed (above)
  for (const [what, file] of [['its code', 'var/lib/selfhost-box/claude-vm-guard.code'], ['its unit', 'etc/systemd/system/claude-vm-guard.service']]) {
    fs.writeFileSync(r(file), 'older\n');
    fs.rmSync(f('log'));
    install();
    assert.ok(log().includes('systemctl restart claude-vm-guard.service'), `${what}: ${log().join('\n')}`);
    assert.ok(!log().includes('systemctl enable --now claude-vm-guard.service'), what);
  }
});

// The guest files as the VM gets them: guest/ whole, its hooks folder, and setup.env from the conf.
function guestTar() {
  const d = join(T, 'untar');
  fs.rmSync(d, { recursive: true, force: true });
  fs.mkdirSync(d);
  const p = spawnSync('tar', ['-xf', f('guest.tar'), '-C', d], { encoding: 'utf8' });
  assert.equal(p.status, 0, p.stderr);
  return d;
}

// a123: the phone terminal's gate sits in a folder of the guest tree (/usr/local/lib/claude-vm/term-bash/bash), so the
// tar carries folders; it and the other programs the term route runs arrive executable, the conf and unit as they are
test('a123 the guest step: the phone terminal\'s files reach the VM, its programs executable', () => {
  installed();
  const d = guestTar();
  for (const n of ['term-bash/bash', 'no-editor', 'claude-term-attach.sh', 'term-verify.sh', 'claude-term@.service', 'claude-term.tmux.conf', 'claude-term.tmpfiles', 'term-keys.py', 'term-setup.sh', 'sshd-apply.sh']) {
    assert.equal(read(join(d, n)), read(join(VM, 'guest', n)), n);
  }
  for (const n of ['term-bash/bash', 'no-editor', 'claude-term-attach.sh', 'term-verify.sh']) assert.equal(fs.statSync(join(d, n)).mode & 0o777, 0o755, n);
});

test('the guest step: guest/ and setup.env go to the VM and guest-setup.sh runs with their sha; a conf change runs it again', () => {
  installed();
  const d = guestTar();
  for (const n of ['guest-setup.sh', 'guest-common.sh', 'vm-setup-repos.sh', 'vm-wall-check.sh', 'vm-settings.py', 'hooks/tora-v2/no-turso.py', 'git-wrapper.sh', 'vm-verify.sh', 'vm-verify-ops.sh']) {
    assert.equal(read(join(d, n)), read(join(VM, 'guest', n)), n);
  }
  assert.equal(fs.statSync(join(d, 'guest-setup.sh')).mode & 0o777, 0o755);
  assert.equal(fs.statSync(join(d, 'git-wrapper.sh')).mode & 0o777, 0o755); // fix 1b item 30
  const fpub = read(r('home/owner/.ssh/claude-vm-fetch.pub')).split(' ').slice(0, 2).join(' ');
  assert.match(fpub, /^ssh-ed25519 AAAAC3NzaC1lZDI1NTE5\S+$/);
  // G51 (fix 1a): SANDBOX_ALLOW_GITHUB is no when the conf leaves it out
  assert.equal(read(join(d, 'setup.env')), `SIGNIN_MODE=login\nRC_REPOS="selfhost-blueprint tora-v2 saku"\nRC_CAPACITY=2\nQRUN_SLOTS=2\nFETCH_PUBKEY="${fpub}"\nSANDBOX_ALLOW_GITHUB=no\nSIGNIN_PROXY=off\n`);
  assert.equal(read(join(d, 'vm-git-serve.sh')), read(join(VM, 'guest/vm-git-serve.sh')));
  const stamp = read(f('setup-sha')).trim();
  assert.equal(stamp, sha(fs.readFileSync(f('guest.tar'))));
  // the same files: nothing runs; a dry run only reads the stamp
  fs.rmSync(f('log'));
  enable(); // W118 triage 1 item 1: verified and enabled, so a re-run has nothing to change
  assert.deepEqual(install(), { code: 0, out: `${NOTES()}claude-vm-install: nothing to change\n` });
  assert.equal(install(['--dry-run']).out, `${NOTES()}claude-vm-install: dry run, nothing changed\n`);
  assert.deepEqual(changes(), []);
  // RC_CAPACITY changes: setup.env differs, so it runs again with the new sha
  const conf = r('etc/selfhost-box/claude-vm.conf');
  fs.writeFileSync(conf, read(conf).replace(/^RC_CAPACITY=2$/m, 'RC_CAPACITY=3'));
  const b = install(['--dry-run']);
  assert.match(b.out, /would run: ssh .*vmadmin@192\.168\.123\.10 sudo \/usr\/local\/lib\/claude-vm\/guest-setup\.sh --stamp [0-9a-f]{64} \(after copying/);
  assert.match(b.out, /; it diverts \/usr\/bin\/git to \/usr\/bin\/git\.distrib with dpkg-divert --local and puts the git wrapper at \/usr\/bin\/git and \/usr\/local\/bin\/git\)$/m); // fix 1b item 25
  assert.deepEqual(changes(), []);
  const c = install();
  assert.equal(tail(c.out), 'claude-vm-install: stage 1 done, run verify');
  assert.match(read(join(guestTar(), 'setup.env')), /^RC_CAPACITY=3$/m);
  assert.notEqual(read(f('setup-sha')).trim(), stamp);
  // G51: the owner's yes reaches the guest the same way
  fs.writeFileSync(conf, `${read(conf)}SANDBOX_ALLOW_GITHUB=yes\n`);
  assert.equal(tail(install().out), 'claude-vm-install: stage 1 done, run verify');
  assert.match(read(join(guestTar(), 'setup.env')), /^SANDBOX_ALLOW_GITHUB=yes$/m);
});

// vm-bundle criterion 5 (F2): the to-do copies and their id indexes exist before verify. Install records the guest
// setup's sha for the sync's key, then runs the sync whenever the VM is not enabled (or its read fails): up to 3
// starts, 10 s apart, each read back on the box (the key names this guest setup) and in the VM (copy and index at the
// key's main, no error). A list not cloned, or with no main on the box yet, is named, not failed; a dry run runs nothing.
test('vm-bundle criterion 5: install runs the sync until each to-do copy and id index is made for this guest setup, else fails naming the list', () => {
  const a = installed();
  const gs = read(f('setup-sha')).trim();
  assert.equal(read(r(`${ST}/claude-vm-guest-sha`)), `${gs}\n`);
  assert.equal(fs.statSync(r(`${ST}/claude-vm-guest-sha`)).mode & 0o777, 0o644);
  assert.ok(a.out.includes(`guest-setup: OK\n`) && a.out.endsWith(`${TDONE()}claude-vm-install: stage 1 done, run verify\n`), a.out);
  // vm-bundle fix round 1 item 4: after the guest setup and after the appliance's self-test
  const cage = () => log().findIndex((l) => l.startsWith('systemd-run') && l.includes('.gf-selftest-'));
  assert.ok(cage() >= 0 && cage() < log().indexOf('systemctl start claude-vm-sync.service'), log().join('\n'));
  const starts = () => log().filter((l) => l === 'systemctl start claude-vm-sync.service').length;
  assert.equal(starts(), 1);
  assert.ok(log().indexOf('systemctl start claude-vm-sync.service') > log().indexOf('systemctl enable --now claude-vm-sync.timer'));
  for (const l of TODOL) assert.match(read(r(`home/owner/.local/share/claude-vm/sync/${l}.todo`)), new RegExp(`^${TM} \\d{10} ${gs}\\n$`));
  // enabled and read good: no sync run, one read
  enable();
  fs.rmSync(f('log'));
  fs.rmSync(f('todo-reads'));
  assert.deepEqual(install(), { code: 0, out: `${NOTES()}claude-vm-install: nothing to change\n` });
  assert.equal(starts(), 0);
  assert.equal(read(f('todo-reads')), 'todo-state\n');
  // enabled, nothing changed, but kanri's index names another commit: 3 starts, 10 s apart, then a warning naming it,
  // not a FAIL (vm-bundle fix round 1 item 4: its sessions already run on the copies they have)
  w(f('sleeps'));
  w(f('todo-state'), TODOL.map((l) => `todo-state ${l} ${TM} ${l === 'kanri' ? 'd'.repeat(40) : TM} - 2026-12-18 09:30 UTC\n`).join(''));
  fs.rmSync(f('log'));
  let b = install();
  assert.equal(b.code, 0, b.out);
  assert.equal(b.out, NOTES() + 'claude-vm-install: warning: to-do copies not current: kanri (its id index names ddddddd, its copy ccccccc) (sudo claude-vm sync-status)\n'
    + `claude-vm-install: to-do copies: ${TODOL.filter((l) => l !== 'kanri').map((l) => `${l} ccccccc (2026-12-18 09:30 UTC)`).join(', ')}: copies and id indexes ok\nclaude-vm-install: nothing to change\n`);
  assert.equal(starts(), 3);
  assert.deepEqual(read(f('sleeps')).split('\n').filter((l) => /^10 /.test(l)).length, 2);
  assert.ok(cage() >= 0 && cage() < log().indexOf('systemctl start claude-vm-sync.service'), log().join('\n'));
  // an error in the index, and a copy behind the box's main: each named
  w(f('todo-state'), TODOL.map((l) => `todo-state ${l} ${l === 'saku-private' ? 'e'.repeat(40) : TM} ${TM} ${l === 'kanri' ? 'OSError' : '-'} 2026-12-18 09:30 UTC\n`).join(''));
  b = install();
  assert.equal(b.code, 0, b.out);
  assert.match(b.out, /^claude-vm-install: warning: to-do copies not current: saku-private \(its copy is at eeeeeee, the box's main at ccccccc\); kanri \(its id index names ccccccc with error OSError, its copy ccccccc\) /m);
  // the same on a VM not enabled (a failed verify): a FAIL, after the appliance
  fs.rmSync(r(`${ST}/claude-vm-enabled`));
  fs.rmSync(f('log'));
  b = install();
  assert.equal(b.code, 1, b.out);
  assert.match(b.out, /^claude-vm-install: FAIL: to-do copies not ready after 3 sync runs: saku-private \(its copy is at eeeeeee, the box's main at ccccccc\); kanri /m);
  assert.ok(cage() >= 0 && cage() < log().indexOf('systemctl start claude-vm-sync.service'), log().join('\n'));
  enable();
  fs.rmSync(f('todo-state'));
  // not enabled (a failed verify), the setup current: the sync runs again
  fs.rmSync(r(`${ST}/claude-vm-enabled`), { force: true });
  fs.rmSync(f('log'));
  b = install();
  assert.equal(b.code, 0, b.out);
  assert.equal(starts(), 1);
  assert.equal(b.out, `${NOTES()}${TDONE()}claude-vm-install: stage 1 done, run verify\n`);
  // a new guest setup; the first start answers busy (no key for it): the next one makes them
  const conf = r('etc/selfhost-box/claude-vm.conf');
  fs.writeFileSync(conf, read(conf).replace(/^RC_CAPACITY=2$/m, 'RC_CAPACITY=3'));
  w(f('sync-busy'));
  fs.rmSync(f('log'));
  b = install();
  assert.equal(b.code, 0, b.out);
  assert.equal(starts(), 2);
  assert.notEqual(read(r(`${ST}/claude-vm-guest-sha`)).trim(), gs);
  assert.ok(b.out.endsWith(`${TDONE()}claude-vm-install: stage 1 done, run verify\n`), b.out);
  // no sync key for the new guest setup after 3 starts: a FAIL naming each list
  fs.writeFileSync(conf, read(conf).replace(/^RC_CAPACITY=3$/m, 'RC_CAPACITY=2'));
  w(f('sync-no-todo'));
  b = install();
  assert.equal(b.code, 1, b.out);
  assert.match(b.out, new RegExp(`to-do copies not ready after 3 sync runs: ${TODOL.map((l) => `${l} \\(no sync run has made it for this guest setup yet\\)`).join('; ')} `));
  // a list not cloned in the VM, and one with no main on the box: named, not failed
  const g2 = read(r(`${ST}/claude-vm-guest-sha`)).trim(), hr = new Date().toISOString().replace(/\D/g, '').slice(0, 10);
  for (const l of TODOL) w(r(`home/owner/.local/share/claude-vm/sync/${l}.todo`), l === 'tora-collectors' ? `nomain ${g2}\n` : `${TM} ${hr} ${g2}\n`);
  w(f('todo-state'), TODOL.map((l) => (l === 'kanri' ? 'todo-state kanri notcloned\n' : `todo-state ${l} ${TM} ${TM} - 2026-12-18 09:30 UTC\n`)).join(''));
  b = install();
  assert.equal(b.code, 0, b.out);
  assert.match(b.out, /^claude-vm-install: to-do copies: selfhost-blueprint-private ccccccc \(2026-12-18 09:30 UTC\), saku-private ccccccc \(2026-12-18 09:30 UTC\), kumo-private ccccccc \(2026-12-18 09:30 UTC\): copies and id indexes ok\nclaude-vm-install: to-do copies not made yet: tora-collectors \(no main on the box yet\), kanri \(not cloned in the VM\)\n/m);
  // a done file left out (W171): its copy line says so
  w(r('home/owner/.local/share/claude-vm/sync/saku-private.todo'), `${TM} ${hr} ${g2}\nwithout ops/actions-done.md\n`);
  b = install();
  assert.match(b.out, /saku-private ccccccc \(2026-12-18 09:30 UTC\) without ops\/actions-done\.md, kumo-private ccccccc \(2026-12-18 09:30 UTC\): copies and id indexes ok/);
  // a dry run, not enabled: no sync, no read
  fs.rmSync(f('log'));
  fs.rmSync(f('todo-reads'));
  b = install(['--dry-run']);
  assert.equal(starts(), 0);
  assert.ok(!fs.existsSync(f('todo-reads')));
  assert.doesNotMatch(b.out, /to-do copies/);
});

test('G52: audit rules changed while locked: install reboots the VM under the guard mark and waits for its stream', () => {
  install();
  const conf = r('etc/selfhost-box/claude-vm.conf');
  fs.writeFileSync(conf, read(conf).replace(/^RC_CAPACITY=2$/m, 'RC_CAPACITY=3'));
  w(f('gs-locked'));
  w(f('maint-at-reboot'));
  fs.rmSync(f('log'));
  const a = install();
  assert.equal(tail(a.out), 'claude-vm-install: stage 1 done, run verify');
  assert.ok(log().some((l) => /sudo systemctl reboot$/.test(l)));
  assert.match(read(f('maint-at-reboot')), /claude-vm-guard\.maint/, 'the mark stood at the reboot');
  assert.ok(!fs.existsSync(r('run/selfhost-box/claude-vm-guard.maint')), 'and is gone after');
  // the VM never reboots (its old boot id): install fails; W149 triage 1 item 2: the VM answers, so the guard's mark
  // goes (it stays only while the VM does not answer)
  fs.writeFileSync(conf, read(conf).replace(/^RC_CAPACITY=3$/m, 'RC_CAPACITY=2'));
  w(f('no-reboot'));
  const b = install();
  assert.equal(b.code, 1);
  assert.match(b.out, /claude-vm-install: FAIL: claude-vm did not come back with its guard stream within 5 min of the reboot for its new audit rules: it did not reboot\n$/);
  assert.ok(!fs.existsSync(r('run/selfhost-box/claude-vm-guard.maint')));
  // unlocked rules (no such line): no reboot
  fs.rmSync(f('gs-locked'));
  fs.rmSync(f('no-reboot'));
  fs.rmSync(f('log'));
  fs.writeFileSync(conf, read(conf).replace(/^RC_CAPACITY=2$/m, 'RC_CAPACITY=4'));
  assert.equal(tail(install().out), 'claude-vm-install: stage 1 done, run verify');
  assert.ok(!log().some((l) => /systemctl reboot/.test(l)));
});

// W149: the VM's reboot-pending mark ($FAKE/reboot-pending): the install reboots under the guard's mark while it
// is of this boot (or unknown), also with the stamp current, and removes it once the VM is back.
const MAINT = () => r('run/selfhost-box/claude-vm-guard.maint');
const MARK = () => f('reboot-pending');
const bootNow = () => read(f('boot-id')).trim() || BOOT0;
const reboots = () => log().filter((l) => /sudo systemctl reboot$/.test(l)).length;
const guestRan = () => log().some((l) => /guest-setup\.sh --stamp/.test(l));
const REBOOTED = /^claude-vm-install: claude-vm rebooted under the guard's maintenance mark to load its audit rules$/m;
const bumpConf = (n) => { const c = r('etc/selfhost-box/claude-vm.conf'); fs.writeFileSync(c, read(c).replace(/^RC_CAPACITY=\d$/m, `RC_CAPACITY=${n}`)); };

test('W149: the guest setup says next boot: one reboot under the mark, the reboot-pending mark gone after; a second install does nothing', () => {
  installed();
  bumpConf(3);
  for (const k of ['gs-locked', 'gs-mark', 'maint-at-reboot']) w(f(k));
  fs.rmSync(f('log'));
  const a = install();
  assert.equal(a.code, 0, a.out);
  assert.equal(reboots(), 1);
  assert.match(read(f('maint-at-reboot')), /claude-vm-guard\.maint/);
  // triage 1 item 5: the guest setup left the mark 29 min old; it was renewed right before the reboot
  const age = Date.now() / 1000 - Number(read(f('maint-mtime')));
  assert.ok(age >= 0 && age < 60, `the guard's mark was ${age} s old at the reboot`);
  assert.ok(!fs.existsSync(MAINT()));
  assert.ok(!fs.existsSync(MARK()), 'the mark removed after the reboot');
  assert.match(a.out, REBOOTED);
  fs.rmSync(f('gs-locked'));
  fs.rmSync(f('gs-mark'));
  fs.rmSync(f('log'));
  const b = install();
  assert.equal(b.code, 0, b.out);
  assert.ok(!guestRan());
  assert.equal(reboots(), 0);
});

test('W149: the stamp current and a mark of this boot: one reboot under the mark, no guest setup; then none', () => {
  installed();
  w(MARK(), `${bootNow()}\n`);
  w(f('maint-at-reboot'));
  fs.rmSync(f('log'));
  const a = install();
  assert.equal(a.code, 0, a.out);
  assert.ok(!guestRan(), log().join('\n'));
  assert.equal(reboots(), 1);
  assert.match(read(f('maint-at-reboot')), /claude-vm-guard\.maint/);
  assert.match(a.out, REBOOTED);
  assert.equal(tail(a.out), 'claude-vm-install: stage 1 done, run verify');
  assert.ok(!fs.existsSync(MARK()));
  assert.ok(!fs.existsSync(MAINT()));
  fs.rmSync(f('log'));
  assert.equal(install().code, 0);
  assert.equal(reboots(), 0);
});

test('W149: a stale mark is removed with no reboot, no mark no reboot; a failed read fails the install', () => {
  installed();
  enable();
  w(MARK(), '11111111-2222-4333-8444-555555555555\n');
  fs.rmSync(f('log'));
  const a = install();
  assert.deepEqual(a, { code: 0, out: `${NOTES()}claude-vm-install: nothing to change\n` });
  assert.equal(reboots(), 0);
  assert.ok(!fs.existsSync(MARK()));
  assert.ok(log().some((l) => /sudo rm -f \/var\/lib\/claude-vm\/reboot-pending$/.test(l)));
  assert.deepEqual(install(), { code: 0, out: `${NOTES()}claude-vm-install: nothing to change\n` });
  assert.equal(reboots(), 0);
  w(MARK(), `${bootNow()}\n`);
  w(f('mark-rc'), '1');
  const c = install();
  assert.equal(c.code, 1);
  assert.match(c.out, /claude-vm-install: FAIL: cannot read claude-vm's boot id and reboot-pending mark \(\/var\/lib\/claude-vm\/reboot-pending\)/);
  assert.equal(reboots(), 0);
  assert.ok(fs.existsSync(MARK()));
});

test('W149: the wait fails with no reboot: install fails, the guard mark goes, the reboot-pending mark stays; the next install reboots', () => {
  installed();
  w(MARK(), `${bootNow()}\n`);
  w(f('no-reboot'));
  const a = install();
  assert.equal(a.code, 1);
  assert.match(a.out, /claude-vm-install: FAIL: claude-vm did not come back with its guard stream within 5 min of the reboot for its new audit rules: it did not reboot\n$/);
  assert.ok(!fs.existsSync(MAINT()), 'the guard mark goes: the VM answers its old boot id (triage 1 item 2)');
  assert.ok(fs.existsSync(MARK()));
  fs.rmSync(f('no-reboot'));
  fs.rmSync(f('log'));
  const b = install();
  assert.equal(b.code, 0, b.out);
  assert.equal(reboots(), 1);
  assert.ok(!fs.existsSync(MARK()));
  assert.ok(!fs.existsSync(MAINT()));
});

test('W149: the wait fails after a reboot: the guard mark goes with the VM up without its stream, stays while it answers no boot id', () => {
  installed();
  w(MARK(), `${bootNow()}\n`);
  w(f('stream-down'));
  fs.rmSync(f('log'));
  const a = install();
  assert.equal(a.code, 1, a.out);
  assert.equal(reboots(), 1);
  assert.match(a.out, /claude-vm-install: FAIL: claude-vm did not come back with its guard stream within 5 min of the reboot for its new audit rules: it rebooted but its guard stream is not active\n$/);
  assert.ok(!fs.existsSync(MAINT()), 'a new boot without its stream: the guard trips on its silence now');
  assert.ok(fs.existsSync(MARK()));
  fs.rmSync(f('stream-down'));
  w(MARK(), `${bootNow()}\n`);
  w(f('bid-down'));
  fs.rmSync(f('log'));
  const b = install();
  assert.equal(b.code, 1, b.out);
  assert.equal(reboots(), 1);
  assert.match(b.out, /claude-vm-install: FAIL: claude-vm did not come back with its guard stream within 5 min of the reboot for its new audit rules\n$/);
  assert.ok(fs.existsSync(MAINT()), 'the VM does not answer (it may still be rebooting): the guard mark stays, expiring by MAINT_MAX');
});

test('W149: the boot id read before the reboot fails: install fails with no guard mark left and no reboot', () => {
  installed();
  w(MARK(), `${bootNow()}\n`);
  w(f('bid-fail'));
  fs.rmSync(f('log'));
  const a = install();
  assert.equal(a.code, 1, a.out);
  assert.match(a.out, /claude-vm-install: FAIL: cannot read claude-vm's boot id before its reboot\n$/);
  assert.ok(!fs.existsSync(MAINT()));
  assert.equal(reboots(), 0);
  // triage 1 item 6: also after a changed guest setup, which put the guard's mark up before the read
  bumpConf(3);
  fs.rmSync(f('log'));
  const b = install();
  assert.equal(b.code, 1, b.out);
  assert.ok(guestRan());
  assert.match(b.out, /claude-vm-install: FAIL: cannot read claude-vm's boot id before its reboot\n$/);
  assert.ok(!fs.existsSync(MAINT()), 'the exit trap still removes the guard mark (b0 is read before the trap swap)');
  assert.equal(reboots(), 0);
});

test('W149: an enabled VM with a pending mark: install fails, no reboot, still enabled; a dry run says it would fail', () => {
  installed();
  enable();
  w(MARK(), `${bootNow()}\n`);
  fs.rmSync(f('log'));
  const FAILS = "claude-vm is enabled but holds a reboot-pending mark that no install or verify leaves on an enabled VM: run sudo claude-vm verify until it prints 'session units stopped and disabled' (it stops the sessions), then this install again";
  const d = install(['--dry-run']);
  assert.equal(d.code, 0, d.out);
  assert.ok(d.out.split('\n').includes(`would fail: ${FAILS}`), d.out);
  assert.doesNotMatch(d.out, /would reboot/);
  assert.deepEqual(changes(), []);
  const a = install();
  assert.equal(a.code, 1, a.out);
  assert.equal(tail(a.out), `claude-vm-install: FAIL: ${FAILS}`);
  assert.equal(reboots(), 0);
  assert.ok(!fs.existsSync(MAINT()));
  assert.ok(fs.existsSync(r(`${ST}/claude-vm-enabled`)));
  assert.ok(fs.existsSync(MARK()));
  // a changed guest setup removes the enabled mark first (fix 1b item 11), so it reboots
  bumpConf(3);
  fs.rmSync(f('log'));
  const e = install(['--dry-run']);
  assert.equal(e.code, 0, e.out);
  assert.match(e.out, /^would reboot claude-vm under the guard's maintenance mark/m);
  assert.doesNotMatch(e.out, /would fail/);
  const b = install();
  assert.equal(b.code, 0, b.out);
  assert.equal(reboots(), 1);
  assert.ok(!fs.existsSync(r(`${ST}/claude-vm-enabled`)));
});

test('W149: --dry-run prints the reboot or the stale mark removal and changes nothing', () => {
  installed();
  w(MARK(), `${bootNow()}\n`);
  fs.rmSync(f('log'));
  const s0 = snap();
  const d = install(['--dry-run']);
  assert.equal(d.code, 0, d.out);
  assert.match(d.out, /^would reboot claude-vm under the guard's maintenance mark to load its audit rules: it holds a reboot-pending mark /m);
  assert.ok(!log().some((l) => /systemctl reboot|rm -f \/var\/lib\/claude-vm\/reboot-pending/.test(l)), log().join('\n'));
  assert.deepEqual(changes(), []);
  assert.deepEqual(snap(), s0);
  assert.ok(fs.existsSync(MARK()));
  w(MARK(), '11111111-2222-4333-8444-555555555555\n');
  const e = install(['--dry-run']);
  assert.equal(e.code, 0, e.out);
  assert.match(e.out, /^would remove claude-vm's stale reboot-pending mark \/var\/lib\/claude-vm\/reboot-pending /m);
  assert.doesNotMatch(e.out, /would reboot/);
  assert.ok(!log().some((l) => /systemctl reboot|rm -f \/var\/lib\/claude-vm\/reboot-pending/.test(l)), log().join('\n'));
  assert.deepEqual(snap(), s0);
  assert.ok(fs.existsSync(MARK()));
  // triage 1 item 3: the mark unreadable now: the dry run says so and prints the rest of its plan
  w(f('mark-rc'), '1');
  fs.rmSync(f('log'));
  const g = install(['--dry-run']);
  assert.equal(g.code, 0, g.out);
  assert.match(g.out, /^would read claude-vm's reboot-pending mark \/var\/lib\/claude-vm\/reboot-pending \(unreadable now\)$/m);
  assert.doesNotMatch(g.out, /FAIL/);
  assert.deepEqual(changes(), []);
  assert.deepEqual(snap(), s0);
});

test('W149: the kill window: an install killed as its reboot goes out; the next one, the stamp current, reboots', () => {
  installed();
  bumpConf(3);
  for (const k of ['gs-locked', 'gs-mark', 'stop-at-reboot']) w(f(k));
  const a = install();
  assert.ok(a.code === null || a.code === 143, `${a.code}: ${a.out}`); // TERM (timeout passes the signal on)
  assert.doesNotMatch(a.out, /FAIL|rebooted/);
  assert.deepEqual(fs.readdirSync(T).filter((n) => /^tmp\./.test(n)), [], 'the exit trap ran (its work folder gone)');
  assert.ok(fs.existsSync(MARK()), 'the mark kept');
  assert.ok(fs.existsSync(MAINT()), 'the guard mark kept (it expires)');
  for (const k of ['gs-locked', 'gs-mark', 'stop-at-reboot']) fs.rmSync(f(k));
  fs.rmSync(f('log'));
  const b = install();
  assert.equal(b.code, 0, b.out);
  assert.ok(!guestRan(), 'the stamp is current');
  assert.equal(reboots(), 1);
  assert.match(b.out, REBOOTED);
  assert.ok(!fs.existsSync(MARK()));
  assert.ok(!fs.existsSync(MAINT()));
  fs.rmSync(f('log'));
  assert.equal(install().code, 0);
  assert.equal(reboots(), 0);
});

test("W149: verify's route: a changed guest setup that prints no line, with a mark of this boot, reboots once", () => {
  installed();
  bumpConf(3);
  w(MARK(), `${bootNow()}\n`);
  w(f('maint-at-reboot'));
  fs.rmSync(f('log'));
  const a = install();
  assert.equal(a.code, 0, a.out);
  assert.ok(guestRan());
  assert.equal(reboots(), 1);
  assert.match(read(f('maint-at-reboot')), /claude-vm-guard\.maint/);
  assert.ok(!fs.existsSync(MARK()));
  assert.ok(!fs.existsSync(MAINT()));
});

test('W149: an unknown mark the rm cannot remove fails the install after its reboot, naming the rm', () => {
  installed();
  w(MARK(), 'unknown\n');
  w(f('rm-keep'));
  fs.rmSync(f('log'));
  const a = install();
  assert.equal(a.code, 1);
  assert.equal(reboots(), 1);
  assert.match(a.out, /claude-vm-install: FAIL: claude-vm still holds its reboot-pending mark after the reboot: in the VM run sudo rm -f \/var\/lib\/claude-vm\/reboot-pending\n$/);
  assert.ok(!fs.existsSync(MAINT()));
});

test('a failed guest setup stops install and keeps the old stamp, so the next install runs it again; a stopped VM is refused', () => {
  w(f('gs-fail'));
  const a = install();
  assert.equal(a.code, 1);
  assert.match(a.out, /guest-setup: FAIL: bwrap still cannot[^\n]*\nclaude-vm-install: FAIL: the guest setup in claude-vm failed \(above\): fix it and run install again\n$/);
  assert.equal(read(f('setup-sha')), '');
  fs.rmSync(f('gs-fail'));
  fs.rmSync(f('log'));
  const b = install();
  assert.equal(tail(b.out), 'claude-vm-install: stage 1 done, run verify');
  assert.ok(log().some((l) => /guest-setup\.sh --stamp/.test(l)));
  // the copy fails: guest-setup.sh never runs
  fs.rmSync(f('setup-sha'));
  w(f('copy-fail'));
  fs.rmSync(f('log'));
  const c = install();
  assert.match(c.out, /FAIL: cannot copy the guest files to \/usr\/local\/lib\/claude-vm in claude-vm\n$/);
  assert.ok(!log().some((l) => /guest-setup\.sh --stamp/.test(l)));
  fs.rmSync(f('copy-fail'));
  w(f('dom/claude-vm/state'), 'shut off\n');
  const d = install();
  assert.match(d.out, /FAIL: claude-vm is not running \(sudo virsh start claude-vm\), so its guest side cannot be checked\n$/);
});

test('the user-data carries the host time zone, the users, the pinned host key, the git and sshd settings and the guest wall', () => {
  w(f('tz'), 'America/Sao_Paulo\n');
  installed();
  const ud = read(f('user-data'));
  assert.match(ud, /^#cloud-config\n/);
  assert.match(ud, /^timezone: America\/Sao_Paulo$/m);
  assert.doesNotMatch(ud, /@[A-Z0-9_]+@/);
  const priv = read(r(`${ST}/claude-vm-ssh-host-ed25519`)).trimEnd();
  assert.ok(ud.includes(`  ed25519_private: |\n${priv.split('\n').map((l) => `    ${l}`).join('\n')}\n`));
  assert.match(ud, /^ {6}AllowUsers vmadmin@192\.168\.123\.1 vmfetch@192\.168\.123\.1$/m);
  assert.match(ud, /^ {6}PasswordAuthentication no$/m);
  assert.match(ud, /^ {6}AuthorizedKeysFile \/etc\/ssh\/authorized_keys\/%u$/m);
  assert.ok(ud.includes(`      ${read(r('home/owner/.ssh/claude-vm.pub')).trim()}\n`));
  assert.match(ud, /^ {6}\thooksPath = \/etc\/claude-vm\/no-hooks$/m);
  assert.match(ud, /^ {6}\tfsmonitor = false$/m);
  assert.match(ud, /^ {6}Unattended-Upgrade::Automatic-Reboot "false";$/m); // W195: nothing reboots the VM by itself
  assert.doesNotMatch(ud, /Automatic-Reboot-Time/);
  assert.match(ud, /ip daddr 192\.168\.123\.1 meta l4proto \{ tcp, udp \} th dport 53 accept/);
  assert.match(ud, /^ {6}RequiredBy=systemd-networkd\.service$/m);
  assert.match(ud, /\[install, -d, -m, '2750', -o, claude, -g, claude-ro, \/home\/claude\/code\]/);
  // Fix 1a item 16: noble's cloud-init rejects `ssh_genkeytypes: []` ("[] is too short"), so the first boot
  // ends degraded and `cloud-init status --wait` exits 2. Its own schema check runs here when it is installed.
  const ci = which('cloud-init');
  if (ci) {
    w(f('ud-schema.yaml'), ud);
    const s = spawnSync(ci, ['schema', '--config-file', f('ud-schema.yaml')], { encoding: 'utf8' });
    assert.equal(s.status, 0, `cloud-init schema: ${s.stdout}${s.stderr}`);
  }
  assert.match(ud, /^ssh_genkeytypes: \[ed25519\]$/m);
  const py = which('python3');
  // W109 review fix 5: the parsed checks below (bootcmd's among them) never skip
  assert.ok(py && spawnSync(py, ['-c', 'import yaml']).status === 0, 'python3 with yaml is needed to read the user-data');
  const p = spawnSync(py, ['-I', '-c', `import json,sys,yaml; print(json.dumps(yaml.safe_load(sys.stdin.read())))`], { input: ud, encoding: 'utf8' });
  assert.equal(p.status, 0, p.stderr);
  const y = JSON.parse(p.stdout);
  assert.equal(y.timezone, 'America/Sao_Paulo');
  const u = Object.fromEntries(y.users.map((x) => [x.name, x]));
  assert.deepEqual(Object.keys(u), ['claude', 'vmadmin', 'vmfetch']);
  assert.equal(u.claude.sudo, undefined);
  assert.equal(u.claude.groups, undefined);
  assert.equal(u.vmfetch.sudo, undefined);
  assert.equal(u.vmadmin.sudo, 'ALL=(ALL) NOPASSWD:ALL');
  for (const x of Object.values(u)) assert.equal(x.lock_passwd, true);
  assert.equal(y.disable_root, true);
  assert.equal(y.ssh_pwauth, false);
  assert.equal(y.ssh_keys.ed25519_private.trimEnd(), priv);
  assert.deepEqual(y.packages, ['git', 'bubblewrap', 'socat', 'ripgrep', 'python3', 'tmux', 'unattended-upgrades', 'nftables', 'auditd']);
  const wf = Object.fromEntries(y.write_files.map((x) => [x.path, x.content]));
  assert.equal(wf['/etc/claude-vm/guest-wall.nft'].trimEnd(), read(join(VM, 'guest/guest-wall.nft')).replaceAll('@HOST_IP@', '192.168.123.1').replace('@SIGNIN_GUEST_WALL@', '').trimEnd());
  assert.equal(wf['/etc/systemd/system/claude-guest-wall.service'].trimEnd(), read(join(VM, 'guest/claude-guest-wall.service')).trimEnd());
  assert.equal(wf['/etc/gitconfig'], '[core]\n\thooksPath = /etc/claude-vm/no-hooks\n\tfsmonitor = false\n');
  // W109: bootcmd masks snapd's and fwupd's units at every boot, before they start: one shell string, the same
  // unit list as guest-setup and vm-verify, links only (no systemctl that has pid 1 write, and no stop)
  assert.ok(Array.isArray(y.bootcmd) && y.bootcmd.length === 1 && typeof y.bootcmd[0] === 'string', JSON.stringify(y.bootcmd));
  const bc = y.bootcmd[0];
  const list = (t) => t.match(/^NOSNAP=\(([^)]*)\)$/m)[1].split(' ');
  assert.deepEqual(bc.match(/^for u in ([^;]*); do$/m)[1].split(' '), list(read(join(VM, 'guest/guest-setup.sh'))));
  assert.deepEqual(list(read(join(VM, 'guest/vm-verify.sh'))), list(read(join(VM, 'guest/guest-setup.sh'))));
  for (const c of y.bootcmd) assert.doesNotMatch([c].flat().join(' '), /\bsystemctl(\s+-\S+)*\s+(enable|disable|mask|unmask|stop)\b/);
  // that exact string run as cloud-init runs it (/bin/sh), on a temp folder in place of /etc/systemd/system
  const B = fs.mkdtempSync(join(tmpdir(), 'claude-vm-bootcmd-')), D = join(B, 'system'), FB = join(B, 'bin');
  try {
    fs.mkdirSync(D); fs.mkdirSync(FB);
    fs.writeFileSync(join(FB, 'systemctl'), `#!/bin/sh\necho "systemctl $*" >>"${B}/log"\n[ ! -f "${B}/reload-fail" ]\n`, { mode: 0o755 });
    const sh = () => {
      if (fs.existsSync(join(B, 'log'))) fs.rmSync(join(B, 'log'));
      const q = spawnSync('/bin/sh', ['-c', bc.replaceAll('/etc/systemd/system', D)], { encoding: 'utf8', env: { PATH: `${FB}:/usr/bin:/bin` } });
      return { code: q.status, out: q.stdout + q.stderr, log: fs.existsSync(join(B, 'log')) ? read(join(B, 'log')).trim().split('\n') : [] };
    };
    const units = list(read(join(VM, 'guest/guest-setup.sh')));
    let q = sh();
    assert.equal(q.code, 0, q.out);
    assert.deepEqual(q.log, ['systemctl daemon-reload']);
    assert.deepEqual(fs.readdirSync(D).sort(), [...units].sort());
    for (const x of units) assert.equal(fs.readlinkSync(join(D, x)), '/dev/null', x);
    const st = Object.fromEntries(units.map((x) => [x, fs.lstatSync(join(D, x))]));
    // a later boot: no write (the guard watches the folder), no reload
    q = sh();
    assert.equal(q.code, 0, q.out);
    assert.deepEqual(q.log, []);
    for (const x of units) assert.ok(fs.lstatSync(join(D, x)).ino === st[x].ino && fs.lstatSync(join(D, x)).mtimeMs === st[x].mtimeMs, x);
    // a failed reload fails bootcmd (cloud-init reports it; install stops with the seed kept)
    fs.rmSync(join(D, 'fwupd.service'));
    fs.writeFileSync(join(B, 'reload-fail'), '');
    q = sh();
    assert.notEqual(q.code, 0, q.out);
    assert.equal(fs.readlinkSync(join(D, 'fwupd.service')), '/dev/null');
    fs.rmSync(join(B, 'reload-fail'));
    // a link that cannot be made fails it too (a plain user only: root writes anyway)
    if (process.getuid() !== 0) {
      fs.rmSync(join(D, 'snapd.socket'));
      fs.chmodSync(D, 0o555);
      q = sh();
      fs.chmodSync(D, 0o755);
      assert.notEqual(q.code, 0, q.out);
      assert.deepEqual(q.log, []);
    }
  } finally {
    fs.chmodSync(D, 0o755);
    fs.rmSync(B, { recursive: true, force: true });
  }
});

test('uninstall: the VM down then undefined, the wall unloaded after, .orig restored; conf, disk, bundles, keys kept', () => {
  installed();
  w(r(`${ST}/claude-vm-bundles/saku-2026-12-03.bundle`), 'bundle');
  w(r('home/owner/.local/share/claude-vm/mirrors/saku.git/HEAD'), 'ref: refs/heads/main\n');
  fs.appendFileSync(r('etc/selfhost-box/not-apps'), 'other-tool.service\n');
  // W111: only add-pc-key's exact line goes; a near one (not restricted) and the phone's stay
  const K = 'AAAAC3NzaC1lZDI1NTE5AAAAIGVyaWZ5LWtleS1mb3ItdGVzdHMtb25seS0wMDAw';
  const pcl = `restrict,from="100.64.0.0/10",command="/usr/local/sbin/box-sync-serve" ssh-ed25519 ${K} pc-sync`;
  const keep = `from="100.64.0.0/10",no-port-forwarding ssh-ed25519 ${K} phone\ncommand="/usr/local/sbin/box-sync-serve" ssh-ed25519 ${K} pc-sync\n`;
  w(r('home/owner/.ssh/authorized_keys'), `${pcl}\n${keep}`);
  fs.chmodSync(r('home/owner/.ssh/authorized_keys'), 0o600);
  w(r('home/owner/.ssh/claude-vm-sync-gh-kanri'), 'key');
  w(r('home/owner/.ssh/github-push-saku'), 'key');
  w(r(`${ST}/claude-vm-sync/saku`), 'dir gh ok 1\n');
  w(r('home/owner/.local/share/claude-vm/sync/pub/saku.git/HEAD'), 'ref: refs/heads/main\n');
  fs.rmSync(f('log'));
  const a = install(['--uninstall']);
  assert.equal(a.code, 0, a.out);
  const L = log();
  const i = (s) => L.findIndex((l) => l.startsWith(s));
  assert.ok(i('virsh shutdown claude-vm') >= 0 && i('virsh shutdown claude-vm') < i('virsh undefine claude-vm'));
  assert.ok(i('virsh undefine claude-vm') < i('nft delete table'));
  assert.ok(!L.some((l) => /remove-all-storage|--storage/.test(l)));
  assert.ok(!fs.existsSync(f('dom/claude-vm')) && !fs.existsSync(f('net/claude-vm')) && !fs.existsSync(f('nft-table')));
  assert.equal(read(r('etc/default/libvirt-guests')), '# libvirt-guests settings\n#ON_BOOT=start\nON_SHUTDOWN=suspend\nPARALLEL_SHUTDOWN=0\n');
  for (const gone of ['etc/default/libvirt-guests.orig', 'etc/systemd/system/machine.slice.d/50-claude-vm.conf', 'etc/libvirt/hooks/qemu.d/50-claude-vm-wall',
    'usr/local/sbin/claude-vm-wall', 'usr/local/bin/claude-vm', 'usr/local/sbin/claude-vm-install', `${LIB}/claude-vm`,
    'usr/local/bin/box-push', 'usr/local/sbin/claude-vm-bundle', 'usr/local/sbin/claude-vm-check', 'usr/local/sbin/wifi-watchdog', 'usr/local/sbin/backups-check', 'usr/local/sbin/cloud-rules-check',
    'usr/local/sbin/claude-vm-sync', 'usr/local/sbin/box-sync-serve', 'etc/systemd/system/claude-vm-sync.service', 'etc/systemd/system/claude-vm-sync.timer',
    ...UNITS.map((u) => `etc/systemd/system/${u}`)]) {
    assert.ok(!fs.existsSync(r(gone)), gone);
  }
  for (const kept of ['etc/selfhost-box/claude-vm.conf', `${VD}/disk.qcow2`, `${ST}/claude-vm-bundles/saku-2026-12-03.bundle`, `${ST}/claude-vm-ssh-host-ed25519`,
    'home/owner/.ssh/claude-vm', 'home/owner/.ssh/claude-vm-fetch', 'home/owner/.local/share/claude-vm/mirrors/saku.git/HEAD', `${LIB}/box-common.sh`,
    'home/owner/.ssh/claude-vm-sync-gh-kanri', 'home/owner/.ssh/github-push-saku', `${ST}/claude-vm-sync/saku`, 'home/owner/.local/share/claude-vm/sync/pub/saku.git/HEAD']) {
    assert.ok(fs.existsSync(r(kept)), kept);
  }
  assert.equal(read(r('home/owner/.ssh/authorized_keys')), keep);
  assert.equal(fs.statSync(r('home/owner/.ssh/authorized_keys')).mode & 0o777, 0o600);
  // the sync stopped first and waited for, before the check's timer
  const sq = L.indexOf('systemctl show -p ActiveState --value claude-vm-sync.service');
  assert.ok(i('systemctl disable --now claude-vm-sync.timer') >= 0 && i('systemctl disable --now claude-vm-sync.timer') < sq && sq < i('systemctl disable --now claude-vm-check.timer'), L.join('\n'));
  assert.match(a.out, /\S+\.ssh\/claude-vm-sync-gh-\* \(the sync deploy keys\) and \S+\.ssh\/github-push-\* \(the box-push deploy keys\): delete both on GitHub too/);
  assert.match(a.out, /^claude-vm-install: to remove those too: .*; sudo rm -f .* \S+\.ssh\/github-push-\*$/m);
  assert.match(a.out, /^claude-vm-install: in the VM, the PC's branches it was sent: git for-each-ref --format='delete %\(refname\)' refs\/remotes\/box \| git update-ref --stdin \(in each repo, as claude\)$/m);
  for (const t of TIMERS) {
    assert.ok(L.includes(`systemctl disable --now ${t}`), L.join('\n'));
    assert.ok(i(`systemctl disable --now ${t}`) < L.lastIndexOf('systemctl daemon-reload'), t);
  }
  assert.equal(read(f('enabled')), '');
  // only its own not-apps lines go
  assert.equal(read(r('etc/selfhost-box/not-apps')), 'other-tool.service\n');
  assert.match(a.out, /kept [^\n]*\S+\.ssh\/claude-vm-fetch, \S+home\/owner\/\.local\/share\/claude-vm \(the box-push and sync mirrors\)/);
  assert.match(a.out, /kept \S+claude-vm\.conf, \S+claude-vm \(the VM's disk: it may hold unpushed work\)/);
  assert.match(a.out, /to remove those too: sudo rm -rf \S+images\/claude-vm /);
  assert.match(a.out, /var\/log\/claude-vm-guard \(the guard's record and the trips' incident folders\)/); // G52, W114: the record, a standing trip and the evidence kept
  assert.match(a.out, /and the packages: sudo apt remove qemu-kvm /);
  assert.equal(tail(a.out), 'claude-vm-install: OK: stage 1 uninstalled');
  // the installed copy uninstalls too (sudo claude-vm-install --uninstall), and a second time has nothing to do
  const b = install(['--uninstall']);
  assert.match(b.out, /nothing to change/);
  // a VM that will not stop: nothing more is removed
  fresh();
  installed();
  w(f('no-shutdown'));
  const c = install(['--uninstall']);
  assert.equal(c.code, 1);
  assert.match(c.out, /did not shut down within 3 minutes: nothing more removed/);
  assert.ok(fs.existsSync(f('dom/claude-vm')) && fs.existsSync(f('nft-table')) && fs.existsSync(r('etc/libvirt/hooks/qemu.d/50-claude-vm-wall')));
});

// --- refusals: each before any change ---
test('refusals change nothing: busy (75), trial kernel, no kvm, not root, unknown owner or time zone, bad conf', () => {
  const cases = [
    [() => w(f('active'), 'apt-daily.service\n'), 75, /FAIL: busy: apt-daily\.service is running/],
    [() => w(f('rsync')), 75, /FAIL: busy: a backup pull \(rsync --server\) is running/],
    [() => w(r(`${ST}/trial`), '6.8.0-99-generic\n'), 1, /a trial kernel waits for boot-check/],
    [() => fs.rmSync(r('dev/kvm')), 1, /no \/dev\/kvm/],
    [() => w(f('tz-fail')), 1, /the host's time zone is unknown/],
    [() => w(f('tz'), 'Europe/../etc\n'), 1, /the host's time zone is unknown/],
    [() => w(r('etc/selfhost-box/claude-vm.conf'), read(join(VM, 'claude-vm.conf.example')).replace('OWNER_USER=', 'OWNER_USER=nobody2')), 1, /OWNER_USER='nobody2' .* is not a user on this box/],
    [() => w(r('etc/selfhost-box/claude-vm.conf'), read(join(VM, 'claude-vm.conf.example')).replace('VM_VCPUS=3', 'VM_VCPUS=12')), 1, /VM_VCPUS='12' .* is not valid/],
    [() => w(r('etc/selfhost-box/claude-vm.conf'), read(join(VM, 'claude-vm.conf.example')).replace('OWNER_USER=', 'OWNER_USER=owner')), 1, /GUARD_HC_URL in \S+ is empty/],
  ];
  for (const [setup, code, re] of cases) {
    fresh();
    setup();
    const s0 = snap();
    const a = install();
    assert.equal(a.code, code, a.out);
    assert.match(a.out, re);
    assert.deepEqual(snap(), s0);
    assert.deepEqual(changes(), []);
  }
  fresh();
  fs.rmSync(r('etc/selfhost-box/claude-vm.conf'));
  const s0 = snap();
  const b = install([], { env: { SUDO_USER: '' } }); // no owner to fill in
  assert.equal(b.code, 1);
  assert.match(b.out, /OWNER_USER='' .* is not a user on this box/);
  assert.deepEqual(snap(), s0);
  const c = install([], { env: { FAKE_UID: '1000' } });
  assert.deepEqual(c, { code: 1, out: 'claude-vm-install: FAIL: run as root (sudo)\n' });
  assert.equal(install(['--force']).code, 2);
  fs.rmSync(r(`${LIB}/box-common.sh`));
  assert.match(install().out, /the box tooling is missing/);
});

// kumo-vm (plan part A, review findings 2-4): a list with a repo the box lacks, and RC_REPOS, only ever change together.
const CONF = 'etc/selfhost-box/claude-vm.conf', ILIST = `${LIB}/claude-vm/guest/repos.conf`;
const setRc = (v) => w(r(CONF), read(r(CONF)).replace(/^RC_REPOS=.*$/m, `RC_REPOS="${v}"`));
const rcOf = () => read(r(CONF)).match(/^RC_REPOS=(.*)$/m)[1];
const befores = () => fs.readdirSync(r('etc/selfhost-box')).filter((x) => x.startsWith('claude-vm.conf.'));
const THREE = 'selfhost-blueprint tora-v2 saku';
// a box installed with the four repos, RC_REPOS as given; then the logs start anew
const four = (rc = THREE) => {
  const a = install();
  assert.equal(a.code, 0, a.out);
  enable();
  w(r(ILIST), read(r(ILIST)).split('\n').filter((l) => !/\/kumo/.test(l)).join('\n'));
  setRc(rc);
  w(f('log'));
};
// this folder as `repo-keys.sh without kumo` leaves it on the box
const without = () => {
  const d = join(T, 'src-without/claude-vm-src');
  fs.cpSync(VM, d, { recursive: true });
  fs.symlinkSync(join(OPS, 'box'), join(T, 'src-without/box'));
  for (const x of ['repos.conf', 'todo.conf']) w(join(d, 'guest', x), read(join(d, 'guest', x)).split('\n').filter((l) => !/^(\S+\/)?kumo/.test(l)).join('\n'));
  return (args = []) => {
    const p = spawnSync(...capped(120, join(ALLOW, 'bash'), [join(d, 'install.sh'), ...args]), { encoding: 'utf8', input: '', env: ENV({}), timeout: 130000 });
    return { code: p.status, out: p.stdout + p.stderr };
  };
};
const ADDS = 'claude-vm-install: FAIL: this list adds kumo kumo-private: nothing changed; run the same vm-update line again (it makes their keys first)';

test('kumo-vm: a list that adds a repo is refused without --new-repos, first of all and with nothing changed; the same list and a first install are not', () => {
  assert.ok(!/adds/.test(installed().out), 'a first install');
  enable();
  assert.equal(tail(install().out), 'claude-vm-install: nothing to change', 'the same list');
  four();
  const s0 = snap();
  w(f('rsync')); // busy too: the refusal comes before it, so an older vm-update never waits 10 minutes on it
  const a = install();
  assert.equal(a.code, 1, a.out);
  assert.equal(a.out.trimEnd(), ADDS);
  assert.ok(!a.out.includes('run install again once it ends'));
  assert.deepEqual(snap(), s0);
  assert.deepEqual(changes(), []);
  fs.rmSync(f('rsync'));
  const d = install(['--dry-run']);
  assert.equal(d.code, 0, d.out);
  assert.match(d.out, /^claude-vm-install: a real install stops here: this list adds kumo kumo-private: /m);
  assert.deepEqual(snap(), s0);
});

test('kumo-vm: --new-repos adds the new repo to RC_REPOS after every refusal: one line changed, the old conf beside it, one the owner took out stays out', () => {
  four();
  w(f('rsync'));
  const s0 = snap(), c0 = read(r(CONF));
  const b = install(['--new-repos']);
  assert.equal(b.code, 75, b.out);
  assert.deepEqual(snap(), s0, 'refused as busy: RC_REPOS untouched');
  fs.rmSync(f('rsync'));
  const d = install(['--new-repos', '--dry-run']);
  assert.equal(d.code, 0, d.out);
  assert.deepEqual(snap(), s0);
  fs.chmodSync(r(CONF), 0o640);
  const a = install(['--new-repos']);
  assert.equal(a.code, 0, a.out);
  assert.equal(rcOf(), `"${THREE} kumo"`);
  assert.equal(read(r(CONF)), c0.replace(/^RC_REPOS=.*$/m, `RC_REPOS="${THREE} kumo"`), 'no other line');
  assert.equal(fs.statSync(r(CONF)).mode & 0o777, 0o640, 'its mode kept');
  assert.equal(befores().length, 1);
  assert.match(befores()[0], /^claude-vm\.conf\.before-\d{8}-\d{6}$/);
  assert.equal(read(r(`etc/selfhost-box/${befores()[0]}`)), c0);
  assert.match(a.out, /^claude-vm-install: kanri is in the list but not in RC_REPOS: it has no phone session /m);
  assert.ok(!/kumo is in the list but not/.test(a.out));
  assert.equal(read(r(ILIST)), read(join(VM, 'guest/repos.conf')));
  const tar = spawnSync('tar', ['-xOf', f('guest.tar'), './setup.env'], { encoding: 'utf8' }).stdout;
  assert.match(tar, new RegExp(`^RC_REPOS="${THREE} kumo"$`, 'm'), 'the VM gets it in the same install');
  // again: no write, no second copy
  enable();
  const e = install(['--new-repos']);
  assert.equal(tail(e.out), 'claude-vm-install: nothing to change', e.out);
  assert.equal(befores().length, 1);
  // taken out by hand while the list stays: never put back, said in every run
  setRc(THREE);
  const g = install(['--new-repos']);
  assert.equal(rcOf(), `"${THREE}"`);
  assert.match(g.out, /^claude-vm-install: kumo is in the list but not in RC_REPOS: it has no phone session \(to give it one: add it to RC_REPOS in \S+, then vm-update again\)$/m);
  assert.match(install().out, /^claude-vm-install: kumo is in the list but not in RC_REPOS/m, 'without --new-repos too');
});

test('kumo-vm: an RC_REPOS the list does not hold stops the install before any change; the list without kumo takes it out only with --new-repos', () => {
  installed();
  enable();
  setRc(`${THREE} kumo`);
  assert.equal(install().code, 0);
  enable();
  const bare = without();
  w(f('log'));
  const s0 = snap();
  const a = bare();
  assert.equal(a.code, 1, a.out);
  assert.match(tail(a.out), /^claude-vm-install: FAIL: RC_REPOS in \S+ names kumo, which this install's repos\.conf does not list as a repo of its own: nothing changed /);
  assert.deepEqual(snap(), s0);
  assert.deepEqual(changes(), []);
  w(f('rsync'));
  assert.equal(bare(['--new-repos']).code, 75);
  assert.deepEqual(snap(), s0, 'busy: RC_REPOS and the list as they were');
  fs.rmSync(f('rsync'));
  const b = bare(['--new-repos']);
  assert.equal(b.code, 0, b.out);
  assert.equal(rcOf(), `"${THREE}"`);
  assert.ok(!/kumo/.test(read(r(ILIST))));
  // its next plain list puts it back: both changes together again
  enable();
  assert.equal(install(['--new-repos']).code, 0);
  assert.equal(rcOf(), `"${THREE} kumo"`);
  // cut between the conf and the list: taking it out still works
  w(r(ILIST), read(r(ILIST)).split('\n').filter((l) => !/\/kumo/.test(l)).join('\n'));
  assert.equal(bare(['--new-repos']).code, 0);
  assert.equal(rcOf(), `"${THREE}"`);
  // a name no list knows, a nested repo, an odd line, nothing left: refused, nothing changed
  for (const [rc, re, args] of [[`${THREE} nosuch`, /names nosuch,/, ['--new-repos']], [`${THREE} kumo-private`, /names kumo-private,/, []], ['kumo', /would become ''/, ['--new-repos']]]) {
    setRc(rc);
    const s1 = snap(), x = bare(args);
    assert.equal(x.code, 1, x.out);
    assert.match(tail(x.out), re);
    assert.deepEqual(snap(), s1);
  }
  setRc(THREE);
  w(r(CONF), read(r(CONF)).replace(/^RC_REPOS=.*$/m, `RC_REPOS="${THREE}"\nRC_REPOS="$RC_REPOS"`));
  const s2 = snap(), y = install(['--new-repos']);
  assert.equal(y.code, 1, y.out);
  assert.match(tail(y.out), /is not one plain line RC_REPOS="\.\.\.": nothing changed; make it RC_REPOS="selfhost-blueprint tora-v2 saku kumo" by hand/);
  assert.deepEqual(snap(), s2);
});

test('refuses a VM_SUBNET that overlaps a host network: an address, a wider route, Tailscale table, or unreadable routes', () => {
  const cases = [
    [ADDR + '6: eth0    inet 192.168.123.7/24 scope global eth0\n', ROUTES, /overlaps the host's network 192\.168\.123\.7\/24/],
    [ADDR, ROUTES + '192.168.0.0/16 via 10.8.0.1 dev tun0\n', /overlaps the host's network 192\.168\.0\.0\/16/],
    [ADDR, ROUTES + '192.168.123.0/24 dev tailscale0 table 52\n', /overlaps the host's network 192\.168\.123\.0\/24/],
    [ADDR, ROUTES + 'unreachable 192.168.123.64/26 table 7\n', /overlaps the host's network 192\.168\.123\.64\/26/],
    [ADDR, ROUTES + '192.168.123.200 dev wg0\n', /overlaps the host's network 192\.168\.123\.200/],
    [ADDR, ROUTES + 'garbage line\n', /cannot read the host network 'garbage'/],
    [ADDR, null, /cannot read the host's addresses and routes/],
  ];
  for (const [addr, routes, re] of cases) {
    fresh();
    w(f('ip-addr'), addr);
    if (routes === null) w(f('ip-fail')); else w(f('ip-route'), routes);
    const s0 = snap();
    const a = install();
    assert.equal(a.code, 1, a.out);
    assert.match(a.out, re);
    assert.deepEqual(snap(), s0);
    assert.deepEqual(changes(), []);
  }
  // the VM's own bridge, a neighbor /24 and Tailscale's own addresses are no overlap
  fresh();
  w(f('ip-route'), ROUTES + '192.168.122.0/24 dev virbr0\n192.168.124.0/24 dev eth1\n100.64.0.0/10 dev tailscale0 table 52\n');
  assert.equal(install(['--dry-run']).code, 0);
});

// fix 2 item 11: a changed VM_IO_* was compared nowhere, so it never reached the VM.
test('the disk caps: a conf change is set on the domain (saved config, and live while it runs); a dry run only says it; caps that do not take FAIL', () => {
  installed();
  const conf = r('etc/selfhost-box/claude-vm.conf'), io = f('dom/claude-vm/iotune');
  assert.equal(read(io), 'total_bytes_sec: 157286400\nread_bytes_sec : 0\ntotal_iops_sec : 3000\n');
  fs.rmSync(f('log'));
  enable(); // W118 triage 1 item 1: verified and enabled, so a re-run has nothing to change
  assert.deepEqual(install(), { code: 0, out: `${NOTES()}claude-vm-install: nothing to change\n` });
  w(conf, read(conf).replace(/^VM_IO_IOPS=.*$/m, 'VM_IO_IOPS=1500'));
  const d = install(['--dry-run']);
  assert.equal(d.code, 0, d.out);
  assert.match(d.out, /the disk caps of claude-vm are 'total_bytes_sec 157286400 total_iops_sec 3000', the conf's VM_IO_BYTES_SEC=157286400 VM_IO_IOPS=1500: set below/);
  assert.match(d.out, /^would run: virsh -c qemu:\/\/\/system blkdeviotune claude-vm vda --total-bytes-sec 157286400 --total-iops-sec 1500 --config --live$/m);
  assert.match(read(io), /total_iops_sec : 3000/);
  let a = install();
  assert.equal(a.code, 0, a.out);
  assert.ok(log().includes('virsh blkdeviotune claude-vm vda --total-bytes-sec 157286400 --total-iops-sec 1500 --config --live'), log().join('\n'));
  assert.equal(read(io), 'total_bytes_sec: 157286400\nread_bytes_sec : 0\ntotal_iops_sec : 1500\n');
  assert.deepEqual(install(), { code: 0, out: `${NOTES()}claude-vm-install: nothing to change\n` });
  // the VM shut off: the saved config only
  w(f('dom/claude-vm/state'), 'shut off\n');
  w(conf, read(conf).replace(/^VM_IO_BYTES_SEC=.*$/m, 'VM_IO_BYTES_SEC=104857600'));
  fs.rmSync(f('log'));
  install();
  assert.ok(log().includes('virsh blkdeviotune claude-vm vda --total-bytes-sec 104857600 --total-iops-sec 1500 --config'), log().join('\n'));
  assert.match(read(io), /^total_bytes_sec: 104857600$/m);
  // libvirt takes the call but the caps stay: FAIL
  w(f('dom/claude-vm/state'), 'running\n');
  w(f('iotune-ignored'));
  w(conf, read(conf).replace(/^VM_IO_IOPS=.*$/m, 'VM_IO_IOPS=2000'));
  a = install();
  assert.equal(a.code, 1, a.out);
  assert.match(tail(a.out), /^claude-vm-install: FAIL: the disk caps of claude-vm did not take \(virsh blkdeviotune: 'total_bytes_sec 104857600 total_iops_sec 1500'\)$/);
  // unreadable caps stop it before any change
  fs.rmSync(io);
  const s0 = snap();
  a = install();
  assert.equal(a.code, 1, a.out);
  assert.match(a.out, /^claude-vm-install: FAIL: cannot read the disk caps of the domain claude-vm \(virsh blkdeviotune claude-vm vda --config\)$/m);
  assert.deepEqual(snap(), s0);
});

test('refuses another libvirt domain, a claude-vm unlike the conf (prints the diff) and a network unlike the XML', () => {
  installed();
  enable(); // W118 triage 1 item 1: verified and enabled, so the last re-run has nothing to change
  const s0 = snap();
  const dom = (n) => f(`dom/${n}`);
  fs.cpSync(dom('claude-vm'), dom('win11'), { recursive: true });
  let a = install();
  assert.equal(a.code, 1);
  assert.match(a.out, /another libvirt domain is defined \(win11\)/);
  fs.rmSync(dom('win11'), { recursive: true });
  const ifl = read(dom('claude-vm/ifl'));
  w(dom('claude-vm/ifl'), ifl + 'vnet1 bridge br0 virtio 52:54:00:00:00:02\n'); // a second NIC on the LAN
  a = install();
  assert.equal(a.code, 1);
  assert.match(a.out, /the domain claude-vm differs from the conf \(- conf, \+ domain\); nothing changed:\n\+ nic bridge br0 virtio 52:54:00:00:00:02\n$/);
  w(dom('claude-vm/ifl'), ifl);
  w(dom('claude-vm/info'), read(dom('claude-vm/info')).replace('CPU(s):         3', 'CPU(s):         4'));
  a = install();
  assert.match(a.out, /- vcpus 3\n\+ vcpus 4\n$/);
  w(dom('claude-vm/info'), read(dom('claude-vm/info')).replace('CPU(s):         4', 'CPU(s):         3'));
  const chan = read(dom('claude-vm/chan'));
  w(dom('claude-vm/chan'), ''); // G52: a VM without the guard's private line
  a = install();
  assert.equal(a.code, 1);
  assert.match(a.out, /- channel virtio org\.selfhost\.guard\.0\n$/);
  w(dom('claude-vm/chan'), chan);
  assert.equal(install().code, 0);
  const xml = read(f('net/claude-vm/xml'));
  for (const bad of [xml.replace("    <dnsmasq:option value='address=/#/'/>\n", ''), xml.replace('<dhcp>', "<dhcp><range start='192.168.123.100' end='192.168.123.200'/>"),
    xml.replace("<forward mode='nat'/>", "<forward mode='bridge'/>")]) {
    w(f('net/claude-vm/xml'), bad);
    a = install();
    assert.equal(a.code, 1);
    assert.match(a.out, /network claude-vm (lacks|hands out|does not hold)[^\n]*\(not claude-vm-net\.xml\); nothing changed/);
  }
  // W107 slice 6: a network made before it lacks only the time servers' option: passes with the proxy off,
  // stops (once, for the redefine) with it on
  const oldNet = xml.replace(/ *<dnsmasq:option value='nftset=\/ntp\.ubuntu\.com\/[^\n]*\n/, '');
  assert.notEqual(oldNet, xml);
  w(f('net/claude-vm/xml'), oldNet);
  assert.equal(install().code, 0);
  w(f('net/claude-vm/xml'), oldNet.replace("    <dnsmasq:option value='no-hosts'/>\n", ''));
  assert.match(install().out, /network claude-vm does not hold the DNS allowlist/);
  const conf7 = r('etc/selfhost-box/claude-vm.conf'), c7 = read(conf7);
  w(conf7, c7.replace(/^SIGNIN_PROXY=off$/m, 'SIGNIN_PROXY=on'));
  w(f('net/claude-vm/xml'), oldNet);
  a = install();
  assert.equal(a.code, 1, a.out);
  assert.match(a.out, /network claude-vm does not hold the DNS allowlist of ALLOW_DOMAINS \(with SIGNIN_PROXY=on the VM keeps no time sync until it is redefined\) \(not claude-vm-net\.xml\); nothing changed/);
  w(conf7, c7);
  w(f('net/claude-vm/xml'), xml);
  fs.rmSync(f('log'));
  assert.deepEqual(install(), { code: 0, out: `${NOTES()}claude-vm-install: nothing to change\n` });
  assert.deepEqual(Object.keys(snap()).sort(), Object.keys(s0).sort());
});

test('G52: a dnsmasq built without nftset stops the install before the network and the VM', () => {
  fresh();
  w(f('dnsmasq-no-nftset'));
  const a = install();
  assert.equal(a.code, 1, a.out);
  assert.match(a.out, /dnsmasq on this box has no nftset support \(dnsmasq --version\): the G52 fence cannot work/);
  assert.ok(!log().some((l) => /^(virsh net-define|virt-install)/.test(l) || vmDiskImg(l)), log().join('\n'));
  fs.rmSync(f('dnsmasq-no-nftset'));
});

// --- image, first boot ---
test('a bad signature, a bad sum or no sum stops before the disk; a later run with a good image makes it', () => {
  const cases = [
    [() => w(f('gpgv-fail')), /signature of \S+SHA256SUMS did not verify \(gpgv\): no disk made/],
    [() => w(f(`www/${IMG}`), 'a tampered image\n'), /does not match its signed sha256: no disk made/],
    [() => w(f('www/SHA256SUMS'), `${sha('other')} *noble-server-cloudimg-amd64-disk-kvm.img\n`), /does not hold exactly one sum for noble-server-cloudimg-amd64\.img/],
    [() => w(f('www/SHA256SUMS'), `${sha(IMGDATA)} *${IMG}\n${sha('x')} *${IMG}\n`), /does not hold exactly one sum/],
    [() => fs.rmSync(f(`www/${IMG}`)), /^/],
  ];
  for (const [setup, re] of cases) {
    fresh();
    setup();
    const a = install();
    assert.notEqual(a.code, 0, a.out);
    assert.match(a.out, re);
    assert.ok(!log().some((l) => /^(cloud-localds|virt-install)/.test(l) || vmDiskImg(l)), log().join('\n'));
    assert.ok(!fs.existsSync(r(`${VD}/disk.qcow2`)) && !fs.existsSync(r(`${VD}/disk.qcow2.part`)));
  }
  fs.rmSync(f('gpgv-fail'), { force: true });
  w(f(`www/${IMG}`), IMGDATA);
  installed();
  assert.equal(read(r(`${VD}/disk.qcow2`)), IMGDATA);
});

test('an existing disk is never replaced: no download, no convert; the VM is defined on it', () => {
  w(r(`${VD}/disk.qcow2`), 'work in progress');
  installed();
  assert.equal(read(r(`${VD}/disk.qcow2`)), 'work in progress');
  assert.ok(!log().some((l) => /^(curl|gpgv)/.test(l) || vmDiskImg(l)), log().join('\n'));
  assert.ok(log().some((l) => l.startsWith('virt-install ')));
});

// Fix 1b item 17: a first boot that ended in error stays in error (cloud-init does not run again on the same
// instance-id), so the stub keeps its answer across runs; each run prints the whole-line way back.
test('cloud-init not done stops with the seed kept and the way back printed; a wait cut short is waited again, then the seed goes', () => {
  w(f('ci-out'), '....\nstatus: error\n');
  w(f('ci-rc'), '1');
  const back = /^ {2}sudo virsh destroy claude-vm\n {2}sudo virsh undefine claude-vm\n {2}sudo rm -f \/var\/lib\/libvirt\/images\/claude-vm\/disk\.qcow2\n {2}sudo claude-vm-install\n/m;
  let a = install();
  assert.equal(a.code, 1);
  assert.match(a.out, /cloud-init in the VM ended 'status: error' \(exit 1\): the seed stays/);
  assert.match(a.out, back);
  assert.ok(fs.existsSync(r(`${VD}/seed.iso`)));
  a = install();
  assert.equal(a.code, 1);
  assert.match(a.out, back);
  // done with recoverable errors: not done
  fresh();
  w(f('ci-out'), 'status: done\n');
  w(f('ci-rc'), '2');
  assert.match(install().out, back);
  // the wait cut short while cloud-init still ran: the next run waits again
  fresh();
  w(f('ci-out'), 'status: running\n');
  w(f('ci-rc'), '124');
  assert.equal(install().code, 1);
  fs.rmSync(f('ci-rc'));
  fs.rmSync(f('ci-out'));
  fs.rmSync(f('log'));
  a = install();
  assert.equal(a.code, 0, a.out);
  assert.ok(!log().some((l) => l.startsWith('virt-install ')));
  assert.ok(log().some((l) => l.startsWith('virsh change-media claude-vm sda --eject')));
  assert.ok(!fs.existsSync(r(`${VD}/seed.iso`)));
  // ssh never answers: stops after its 60 tries
  fresh();
  w(f('ssh-fail'));
  a = install();
  assert.equal(a.code, 1);
  assert.match(a.out, /the VM did not take ssh at 192\.168\.123\.10 for 10 minutes/);
  assert.equal(log().filter((l) => /^ssh .* true$/.test(l)).length, 60); // the ssh tries
});

// fix 2 item 4: the way back, its lines run as printed and in order, ends in a fresh VM.
test('cloud-init not done: the four printed lines, run in order, end in a new VM on a new disk', () => {
  w(f('ci-out'), 'status: error\n');
  w(f('ci-rc'), '1');
  const a = install();
  assert.equal(a.code, 1);
  const lines = a.out.split('\n').filter((l) => l.startsWith('  sudo ')).map((l) => l.slice(7).split(' '));
  assert.equal(lines.length, 4, a.out);
  fs.rmSync(f('ci-rc'));
  w(f('ci-out'), 'status: done\n');
  fs.rmSync(f('log'));
  const ran = [];
  for (const [cmd, ...args] of lines) {
    let p;
    if (cmd === 'virsh') p = spawnSync(join(BIN, 'virsh'), args, { encoding: 'utf8', env: ENV() });
    else if (cmd === 'rm' && args[0] === '-f') { fs.rmSync(r(args[1].slice(1)), { force: true }); p = { status: 0, stdout: '', stderr: '' }; }
    else {
      const x = r(`usr/local/sbin/${cmd}`); // as sudo finds it (secure_path)
      p = fs.existsSync(x) ? spawnSync(...capped(120, join(ALLOW, 'bash'), [x, ...args]), { encoding: 'utf8', env: ENV(), timeout: 130000 })
        : { status: 127, stdout: '', stderr: `sudo: ${cmd}: command not found` };
    }
    ran.push(`${cmd} ${args.join(' ')}: exit ${p.status}${p.status ? ` ${p.stdout}${p.stderr}` : ''}`);
  }
  assert.deepEqual(ran.map((l) => l.replace(/: exit 0$/, '')), lines.map(([c, ...x]) => `${c} ${x.join(' ')}`), ran.join('\n'));
  const L = log();
  assert.ok(L.some((l) => l.startsWith('qemu-img convert ')) && L.some((l) => l.startsWith('virt-install ')), L.join('\n'));
  assert.ok(!fs.existsSync(r(`${VD}/seed.iso`)));
});

test('the VM is stopped when the hook did not load the wall; the slice is checked after the drop-in', () => {
  w(f('no-hook'));
  let a = install();
  assert.equal(a.code, 1);
  assert.match(a.out, /the libvirt hook did not load the wall when claude-vm started: the VM is stopped/);
  assert.equal(read(f('dom/claude-vm/state')), 'shut off\n');
  // fix 1b item 18: virt-install itself fails (libvirt refused the hook, e.g. AppArmor): the same message
  fresh();
  w(f('vi-fail'));
  a = install();
  assert.equal(a.code, 1);
  assert.match(a.out, /the libvirt hook did not load the wall/);
  assert.match(a.out, /apparmor\.d\/local\/usr\.sbin\.libvirtd/);
  fresh();
  w(f('slice'), 'CPUWeight=100\nIOWeight=25\nMemoryHigh=7516192768\nMemoryMax=7864320000\n');
  a = install();
  assert.equal(a.code, 1);
  assert.match(a.out, /machine\.slice does not have CPUWeight=25 after the drop-in/);
  assert.ok(!log().some((l) => l.startsWith('virt-install ')));
  fresh();
  w(f('osinfo'), 'ubuntu22.04, ubuntujammy\n');
  a = installed();
  assert.match(a.out, /does not know ubuntu24\.04: using linux2022/);
  assert.ok(log().some((l) => / --os-variant linux2022 /.test(l)));
  fresh();
  w(f('dig'), ';; connection timed out\n');
  a = installed();
  assert.match(a.out, /the router's public address is unknown \(dig gave ';; connection timed out'\)/);
  assert.ok(!fs.existsSync(r(`${ST}/claude-vm-wan4`)));
});

// Fix 1b item 17: the seed's instance-id follows its user-data, so a new seed is a new first boot.
test('the instance-id is a sha of the user-data: two installs with other keys get two ids', () => {
  installed();
  const ud1 = read(f('user-data')), md1 = read(f('meta-data'));
  assert.equal(md1, `instance-id: claude-vm-${sha(ud1).slice(0, 16)}\nlocal-hostname: claude-vm\n`);
  fresh();
  installed();
  const ud2 = read(f('user-data')), md2 = read(f('meta-data'));
  assert.notEqual(ud1, ud2);
  assert.equal(md2, `instance-id: claude-vm-${sha(ud2).slice(0, 16)}\nlocal-hostname: claude-vm\n`);
  assert.notEqual(md1, md2);
});

// Fix 1b item 18: Ubuntu confines libvirtd; its hook's exec of the wall script needs a local profile line.
test('install adds the wall script to libvirtd\'s AppArmor local profile once and reloads it; uninstall takes only that line out', () => {
  const AAL = r('etc/apparmor.d/local/usr.sbin.libvirtd');
  w(AAL, '# Site-specific additions and overrides for usr.sbin.libvirtd\n/srv/owner-rule r,\n');
  installed();
  assert.equal(read(AAL), '# Site-specific additions and overrides for usr.sbin.libvirtd\n/srv/owner-rule r,\n/usr/local/lib/selfhost-box/claude-vm/claude-vm-wall.sh PUx,\n');
  const L = log();
  const i = L.findIndex((l) => l === `apparmor_parser -r ${r('etc/apparmor.d/usr.sbin.libvirtd')}`);
  assert.ok(i >= 0 && i < L.findIndex((l) => l.startsWith('virt-install ')), L.join('\n'));
  fs.rmSync(f('log'));
  enable(); // W118 triage 1 item 1: verified and enabled, so a re-run has nothing to change
  assert.deepEqual(install(), { code: 0, out: `${NOTES()}claude-vm-install: nothing to change\n` });
  const u = install(['--uninstall']);
  assert.equal(u.code, 0, u.out);
  assert.equal(read(AAL), '# Site-specific additions and overrides for usr.sbin.libvirtd\n/srv/owner-rule r,\n');
  assert.ok(log().includes(`apparmor_parser -r ${r('etc/apparmor.d/usr.sbin.libvirtd')}`));
  // no AppArmor profile for libvirtd: nothing written
  fresh();
  fs.rmSync(r('etc/apparmor.d'), { recursive: true });
  installed();
  assert.ok(!fs.existsSync(r('etc/apparmor.d')));
  assert.ok(!log().some((l) => l.startsWith('apparmor_parser')));
  // fix 2 item 8: an uninstall stopped after the hook went still takes the line out on its next run
  fresh();
  const AAL2 = r('etc/apparmor.d/local/usr.sbin.libvirtd'); // fresh() made a new root
  w(AAL2, '/srv/owner-rule r,\n');
  installed();
  assert.equal(read(AAL2), '/srv/owner-rule r,\n/usr/local/lib/selfhost-box/claude-vm/claude-vm-wall.sh PUx,\n');
  fs.rmSync(r('etc/libvirt/hooks/qemu.d/50-claude-vm-wall'));
  fs.rmSync(f('log'));
  const v = install(['--uninstall']);
  assert.equal(v.code, 0, v.out);
  assert.equal(read(AAL2), '/srv/owner-rule r,\n');
  assert.ok(log().includes(`apparmor_parser -r ${r('etc/apparmor.d/usr.sbin.libvirtd')}`) && log().includes('systemctl restart libvirtd'), log().join('\n'));
});

// Fix 1b item 21: the thin disk may grow to VM_DISK_GB; that plus the push floor must be free first.
test('install refuses, changing nothing, unless VM_DISK_GB plus PUSH_FREE_FLOOR_GB is free where the disk goes', () => {
  const s0 = snap();
  w(f('df'), String(45 * 2 ** 30 - 1));
  const a = install();
  assert.equal(a.code, 1, a.out);
  assert.match(a.out, /claude-vm-install: FAIL: \S+ has 44 GB free; the VM's disk may grow to 40 GB and 5 GB must stay free \(PUSH_FREE_FLOOR_GB\): 45 GB needed/);
  assert.deepEqual(snap(), s0);
  assert.deepEqual(changes(), []);
  w(f('df'), 'unknown');
  assert.match(install().out, /the free space at \S+ is unknown \(df\)/);
  w(f('df'), String(45 * 2 ** 30));
  installed();
});

// Fix 1b item 23: the host's apt-get must not let needrestart restart the apps, nor fail on a held lock.
test('apt-get runs with needrestart suspended and a lock timeout; a half-configured package refuses the install', () => {
  fs.rmSync(r('usr/share/keyrings/ubuntu-cloudimage-keyring.gpg'));
  let a = install();
  assert.equal(a.code, 1);
  assert.ok(log().includes('apt-get -o DPkg::Lock::Timeout=600 install -y qemu-kvm qemu-utils libvirt-daemon-system dnsmasq-base virtinst cloud-image-utils ubuntu-cloudimage-keyring bind9-dnsutils nftables conntrack NEEDRESTART_SUSPEND=1'), log().join('\n'));
  fresh();
  fs.rmSync(r('usr/share/keyrings/ubuntu-cloudimage-keyring.gpg'));
  w(f('dpkg-audit'), 'The following packages are only half configured:\n libfoo1 a library\n');
  const s0 = snap();
  a = install();
  assert.equal(a.code, 1);
  assert.match(a.out, /dpkg --audit reports a package half installed or configured \(The following packages are only half configured: libfoo1 a library\): run sudo dpkg --configure -a first/);
  assert.deepEqual(changes(), []);
  assert.deepEqual(snap(), s0);
});

// Fix 1b item 20: the checks stop before the VM and the table go, and the uninstall waits for a running one.
test('W107: SIGNIN_PROXY=on adds the proxy user, its folders, CA, env and unit, enabled not started; a re-run makes no user or CA again; uninstall removes unit and env, keeps the folders', () => {
  const conf = r('etc/selfhost-box/claude-vm.conf');
  w(conf, read(conf).replace(/^SIGNIN_PROXY=off$/m, 'SIGNIN_PROXY=on'));
  installed();
  const L = changes();
  assert.ok(L.includes('useradd --system --user-group --no-create-home --home-dir /nonexistent --shell /usr/sbin/nologin claude-signin'), L.join('\n'));
  // review R5/X5: chown -h only; the two folders inside claude-signin's own made as that user; the login's home
  // (var/lib/claude-signin-login) apart from the proxy's state
  for (const d of ['var/lib/claude-signin', 'var/lib/claude-signin/state', 'var/lib/claude-signin/ca', 'var/log/claude-signin', 'var/lib/claude-signin-login']) {
    assert.ok(L.includes(`chown -h claude-signin:claude-signin ${r(d)}`), d);
    assert.equal(fs.statSync(r(d)).mode & 0o777, 0o700, d);
  }
  for (const d of ['state', 'ca']) assert.ok(L.includes(`runuser -u claude-signin -- /bin/mkdir -m 700 /var/lib/claude-signin/${d}`), L.join('\n'));
  assert.ok(!L.some((l) => /^chown [^-]/.test(l) && l.includes('claude-signin')), 'never a chown that follows a link');
  assert.ok(L.some((l) => l === `runuser -u claude-signin -- /usr/bin/python3 -I -B /${LIB}/claude-vm/signin-proxy/proxy.py ca /var/lib/claude-signin/ca`), L.join('\n'));
  assert.ok(fs.existsSync(r(`${LIB}/claude-vm/signin-proxy/proxy.py`)), 'proxy.py installed');
  // review X4: the VM's address is the proxy's only client
  assert.equal(read(r('etc/selfhost-box/claude-signin-proxy.env')), 'LISTEN=192.168.123.1\nPORT=3129\nCLIENT=192.168.123.10\nTUNNEL_ALLOW=' +
    'anthropic.com claude.ai claude.com github.com githubusercontent.com npmjs.org nodejs.org ubuntu.com'.split(' ').map((d) => `--tunnel-allow ${d} --tunnel-allow .${d}`).join(' ') + '\n');
  const unit = read(r('etc/systemd/system/claude-signin-proxy.service'));
  assert.equal(unit, read(join(VM, 'claude-signin-proxy.service')));
  assert.match(unit, /^ExecStart=.* --client \$\{CLIENT\}( |$)/m);
  assert.match(unit, /^MemoryMax=512M$/m);
  assert.match(unit, /^TasksMax=256$/m);
  assert.match(unit, /^InaccessiblePaths=-\/var\/lib\/claude-signin-login$/m);
  assert.doesNotMatch(unit.match(/^ReadWritePaths=.*$/m)[0], /claude-signin-login/, 'the login\'s Claude Code is not the unit\'s to write');
  assert.ok(L.includes('systemctl enable claude-signin-proxy.service'));
  assert.ok(!L.some((l) => /^systemctl (restart|start|enable --now) claude-signin-proxy/.test(l)), 'not started: its condition waits for the first sign-in');
  assert.ok(!read(r('etc/selfhost-box/not-apps')).includes('claude-signin-proxy'), 'an app, never in not-apps');
  // fix 2 R1: a new VM's first guest setup, no sign-in held: the proxy off in setup.env, no kit CA
  let g = guestTar();
  assert.match(read(join(g, 'setup.env')), /^SIGNIN_PROXY=off$/m);
  assert.equal(fs.existsSync(join(g, 'signin-ca.pem')), false);
  fs.writeFileSync(f('log'), '');
  installed();
  // the next install: the VM's side, setup.env names the proxy, and the kit CA's public half goes along
  g = guestTar();
  assert.match(read(join(g, 'setup.env')), /^SIGNIN_PROXY=192\.168\.123\.1:3129$/m);
  assert.equal(read(join(g, 'signin-ca.pem')), read(r('var/lib/claude-signin/ca/ca.pem')));
  fs.writeFileSync(f('log'), '');
  installed();
  // (the fakes keep no owner or enabled state: chown and enable show again; a real box has nothing to change)
  // (the CA's end date is read as claude-signin, and its public half for the VM: reads, not changes)
  assert.ok(!changes().some((l) => /^(useradd|runuser(?! -u claude-signin -- (\/usr\/bin\/openssl x509 -checkend 2592000 -noout -in|\/usr\/bin\/head -c 65537 --) \/var\/lib\/claude-signin\/ca\/ca\.pem$)|systemctl restart claude-signin)/.test(l)), changes().join('\n'));
  fs.writeFileSync(f('log'), '');
  const u = install(['--uninstall']);
  assert.equal(u.code, 0, u.out);
  assert.equal(fs.existsSync(r('etc/systemd/system/claude-signin-proxy.service')), false);
  assert.equal(fs.existsSync(r('etc/selfhost-box/claude-signin-proxy.env')), false);
  assert.ok(fs.existsSync(r('var/lib/claude-signin/ca/ca.pem')), 'the folders stay');
  assert.match(u.out, /kept \/var\/lib\/claude-signin \(the real Claude sign-in.*\/var\/lib\/claude-signin-login/);
});

test('W107 review R4: the first install with SIGNIN_PROXY=on points to claude-vm signin; switching off stops and disables the unit and keeps the state, naming signout', () => {
  const conf = r('etc/selfhost-box/claude-vm.conf');
  w(conf, read(conf).replace(/^SIGNIN_PROXY=off$/m, 'SIGNIN_PROXY=on'));
  let a = installed();
  assert.match(a.out, /SIGNIN_PROXY=on: next, sudo claude-vm signin \(it signs the VM's own Claude out first/);
  w(r('var/lib/claude-signin/state/state.json'), '{"real": {}}');
  fs.appendFileSync(f('active'), 'claude-signin-proxy.service\n');
  fs.appendFileSync(f('enabled'), 'claude-signin-proxy.service\n'); // (the fake's enable keeps only enable --now)
  fs.writeFileSync(f('log'), '');
  a = installed();
  assert.doesNotMatch(a.out, /next, sudo claude-vm signin/, 'a sign-in is held');
  w(conf, read(conf).replace(/^SIGNIN_PROXY=on$/m, 'SIGNIN_PROXY=off'));
  fs.writeFileSync(f('log'), '');
  a = installed();
  const L = log();
  assert.ok(L.includes('systemctl disable claude-signin-proxy.service') && L.includes('systemctl stop claude-signin-proxy.service'), L.join('\n'));
  assert.match(a.out, /SIGNIN_PROXY=off: claude-signin-proxy\.service stopped and disabled; the box still holds its sign-in: sudo claude-vm signout/);
  assert.ok(fs.existsSync(r('var/lib/claude-signin/state/state.json')), 'kept until signout');
  // (the fake's stop and disable keep no state: as systemd would leave it)
  for (const k of ['active', 'enabled']) w(f(k), read(f(k)).split('\n').filter((l) => l !== 'claude-signin-proxy.service').join('\n'));
  fs.writeFileSync(f('log'), '');
  installed();
  assert.ok(!log().some((l) => /claude-signin-proxy\.service$/.test(l) && /^systemctl (stop|disable)/.test(l)), 'once stopped and disabled, nothing again');
});

// G52 hole 9 fix C1: the box records the VM's last good guest setup with the proxy (claude-vm-guest-proxy); with the
// proxy running and signed in, install writes the stamp (claude-vm-web-closed) and the wall loads without the
// direct web line. A record naming another port drops the stamp; off drops both.
test('C1 install: the guest setup with the proxy recorded; the stamp only with the proxy running and signed in; another port or off removes it', () => {
  const conf = r('etc/selfhost-box/claude-vm.conf');
  const GP = r('var/lib/selfhost-box/claude-vm-guest-proxy'), STAMP = r('var/lib/selfhost-box/claude-vm-web-closed');
  const web = () => /@allow4 tcp dport \{ 80, 443 \} accept/.test(read(f('nft-table')));
  installed();
  assert.ok(!fs.existsSync(GP) && !fs.existsSync(STAMP), 'off: neither');
  w(conf, read(conf).replace(/^SIGNIN_PROXY=off$/m, 'SIGNIN_PROXY=on'));
  let a = installed();
  assert.equal(read(GP), '192.168.123.1:3129\n');
  assert.equal(fs.statSync(GP).mode & 0o777, 0o644);
  assert.ok(!fs.existsSync(STAMP), 'no sign-in yet: the web way stays open');
  assert.ok(web());
  assert.doesNotMatch(a.out, /direct web way is closed/);
  // the proxy running with a sign-in: the stamp, the wall loaded without the web line
  w(r('var/lib/claude-signin/state/state.json'), '{"real": {}}');
  fs.appendFileSync(f('active'), 'claude-signin-proxy.service\n');
  fs.writeFileSync(f('log'), '');
  a = installed();
  assert.match(a.out, /claude-vm-install: the VM's direct web way is closed: the box's proxy \(running, signed in\) is its only way out/);
  assert.ok(fs.existsSync(STAMP));
  assert.equal(web(), false, 'the wall without the direct web line');
  assert.ok(log().some((l) => l.startsWith('conntrack -D -s 192.168.123.10 -p tcp --dport 443')), log().join('\n'));
  // a re-run: nothing more
  fs.writeFileSync(f('log'), '');
  a = installed();
  assert.doesNotMatch(a.out, /direct web way is closed/);
  assert.ok(!changes().some((l) => /web-closed|claude-vm-wall load/.test(l)), changes().join('\n'));
  // another port, the proxy stopped: the stamp goes before the wall, the record names the new port, the web way open
  for (const k of ['active']) w(f(k), read(f(k)).split('\n').filter((l) => l !== 'claude-signin-proxy.service').join('\n'));
  w(conf, `${read(conf)}SIGNIN_PROXY_PORT=3130\n`);
  fs.writeFileSync(f('log'), '');
  installed();
  assert.ok(!fs.existsSync(STAMP));
  assert.equal(read(GP), '192.168.123.1:3130\n');
  // (the run's one wall load came after the stamp went: the table it left has the web line again)
  assert.equal(log().filter((l) => l === 'nft -f -').length, 1, log().join('\n'));
  assert.ok(web());
  // off: the stamp and the record go
  fs.appendFileSync(f('active'), 'claude-signin-proxy.service\n');
  installed();
  assert.ok(fs.existsSync(STAMP), 'on again, running and signed in');
  w(conf, read(conf).replace(/^SIGNIN_PROXY=on$/m, 'SIGNIN_PROXY=off'));
  installed();
  assert.ok(!fs.existsSync(STAMP) && !fs.existsSync(GP));
  assert.ok(web(), 'off: the direct web line back');
});

// G52 hole 9 fix 2 R1: a new VM (no domain, or no disk: a re-install or claude-vm-guard reset --rebuild after the
// old one went) starts with the stamp and the record removed before the wall loads, whatever $STATE kept; its first
// guest setup runs with the proxy only when the proxy runs with a sign-in, else with it off and no record, and the
// next install completes the switch. R9: on an existing VM, a stamp with no sign-in held goes too.
const gone = () => { fs.rmSync(f('dom/claude-vm'), { recursive: true, force: true }); fs.rmSync(r(`${VD}/disk.qcow2`), { force: true }); fs.rmSync(f('setup-sha'), { force: true }); };
test('fix 2 R1: a new VM with the stamp and record left in $STATE: both go before the wall; no sign-in, the first setup without the proxy, the next install with it', () => {
  const conf = r('etc/selfhost-box/claude-vm.conf');
  const GP = r(`${ST}/claude-vm-guest-proxy`), STAMP = r(`${ST}/claude-vm-web-closed`), FIRST = r(`${ST}/claude-vm-first-setup`);
  const web = () => /@allow4 tcp dport \{ 80, 443 \} accept/.test(read(f('nft-table')));
  w(conf, read(conf).replace(/^SIGNIN_PROXY=off$/m, 'SIGNIN_PROXY=on'));
  installed();
  // the VM goes (the rebuild: disk aside, domain undefined); $STATE keeps an old stamp and record
  gone();
  w(STAMP); w(GP, '192.168.123.1:3129\n');
  fs.writeFileSync(f('log'), '');
  let a = installed();
  assert.equal(log().filter((l) => l === 'nft -f -').length, 1, log().join('\n'));
  assert.ok(web(), 'the one load came after the stamp went: the web way open for cloud-init');
  assert.ok(!fs.existsSync(STAMP) && !fs.existsSync(GP), 'neither left, none written');
  assert.ok(!fs.existsSync(FIRST), 'the first setup ended well: its mark gone');
  let g = guestTar();
  assert.match(read(join(g, 'setup.env')), /^SIGNIN_PROXY=off$/m);
  assert.equal(fs.existsSync(join(g, 'signin-ca.pem')), false);
  assert.match(a.out, /the box's proxy holds no sign-in yet: the new VM's first guest setup runs without it; next, sudo claude-vm signin, then sudo claude-vm-install again completes the switch/);
  // the next install (no sign-in still): the setup with the proxy, the record written, the web way still open
  fs.writeFileSync(f('log'), '');
  a = installed();
  g = guestTar();
  assert.match(read(join(g, 'setup.env')), /^SIGNIN_PROXY=192\.168\.123\.1:3129$/m);
  assert.ok(fs.existsSync(join(g, 'signin-ca.pem')));
  assert.equal(read(GP), '192.168.123.1:3129\n');
  assert.ok(!fs.existsSync(STAMP) && web());
  assert.doesNotMatch(a.out, /first guest setup runs without it/);
  // a failed first setup keeps its mark, so a retry (the domain and disk there now) runs it without the proxy again
  gone();
  w(f('gs-fail'));
  a = install();
  assert.equal(a.code, 1, a.out);
  assert.ok(fs.existsSync(FIRST), 'the mark stays after a failed first setup');
  fs.rmSync(f('gs-fail'));
  a = installed();
  assert.match(read(join(guestTar(), 'setup.env')), /^SIGNIN_PROXY=off$/m);
  assert.ok(!fs.existsSync(FIRST) && !fs.existsSync(GP));
});

test('fix 2 R1: a new VM while the proxy runs with a sign-in: the stamp goes before the wall, the first setup runs with the proxy, then the stamp closes the web way', () => {
  const conf = r('etc/selfhost-box/claude-vm.conf');
  const GP = r(`${ST}/claude-vm-guest-proxy`), STAMP = r(`${ST}/claude-vm-web-closed`);
  const web = () => /@allow4 tcp dport \{ 80, 443 \} accept/.test(read(f('nft-table')));
  w(conf, read(conf).replace(/^SIGNIN_PROXY=off$/m, 'SIGNIN_PROXY=on'));
  installed();
  w(r('var/lib/claude-signin/state/state.json'), '{"real": {}}');
  fs.appendFileSync(f('active'), 'claude-signin-proxy.service\n');
  installed();
  installed();
  assert.ok(fs.existsSync(STAMP) && !web(), 'closed before the rebuild');
  gone();
  fs.writeFileSync(f('log'), '');
  fs.rmSync(f('nft-loads'), { force: true });
  const a = installed();
  // three loads: open (the stamp gone) before the VM is made, open again with the new VM's network, closed only after
  // the setup with the proxy ran
  const lines = log(), loads = read(f('nft-loads')).split('==== load\n').filter(Boolean);
  const at = (re) => lines.findIndex((l) => re.test(l)), nfts = lines.flatMap((l, i) => (l === 'nft -f -' ? [i] : []));
  assert.equal(loads.length, 3, lines.join('\n'));
  const webl = (t) => /@allow4 tcp dport \{ 80, 443 \} accept/.test(t);
  assert.deepEqual(loads.map(webl), [true, true, false]);
  assert.ok(nfts[1] < at(/cloud-init status --wait$/) && at(/guest-setup\.sh --stamp /) < nfts[2], lines.join('\n'));
  const g = guestTar();
  assert.match(read(join(g, 'setup.env')), /^SIGNIN_PROXY=192\.168\.123\.1:3129$/m);
  assert.ok(fs.existsSync(join(g, 'signin-ca.pem')));
  assert.equal(read(GP), '192.168.123.1:3129\n');
  assert.ok(fs.existsSync(STAMP) && !web());
  assert.match(a.out, /the VM's direct web way is closed/);
  assert.doesNotMatch(a.out, /first guest setup runs without it/);
});

test('fix 2 R9: on an existing VM, an install with no sign-in held (state.json empty or gone) removes the stamp before the wall', () => {
  const conf = r('etc/selfhost-box/claude-vm.conf');
  const STAMP = r(`${ST}/claude-vm-web-closed`), SJ = r('var/lib/claude-signin/state/state.json');
  const web = () => /@allow4 tcp dport \{ 80, 443 \} accept/.test(read(f('nft-table')));
  w(conf, read(conf).replace(/^SIGNIN_PROXY=off$/m, 'SIGNIN_PROXY=on'));
  installed();
  fs.appendFileSync(f('active'), 'claude-signin-proxy.service\n');
  for (const none of ['', null]) {
    w(SJ, '{"real": {}}');
    installed();
    assert.ok(fs.existsSync(STAMP) && !web(), 'signed in: closed');
    if (none === null) fs.rmSync(SJ); else w(SJ, none);
    fs.writeFileSync(f('log'), '');
    installed();
    assert.ok(!fs.existsSync(STAMP), `no sign-in (${none === null ? 'gone' : 'empty'}): the stamp gone`);
    assert.ok(web(), 'the web way open again');
    assert.equal(log().filter((l) => l === 'nft -f -').length, 1);
  }
});

// G52 hole 9 fix 2 R5: with SIGNIN_PROXY=on every nameserver in /etc/resolv.conf must be on loopback (the proxy's user
// may reach port 53 on 127.0.0.0/8 only); otherwise the install stops before changing anything. Off: not checked.
test('fix 2 R5: SIGNIN_PROXY=on with a nameserver outside 127.0.0.0/8, none, or no resolv.conf stops the install before any change', () => {
  const conf = r('etc/selfhost-box/claude-vm.conf'), RC = r('etc/resolv.conf');
  w(RC, 'nameserver 192.168.1.1\n');
  installed();
  w(conf, read(conf).replace(/^SIGNIN_PROXY=off$/m, 'SIGNIN_PROXY=on'));
  for (const [body, why] of [['nameserver 192.168.1.1\n', /names nameserver 192\.168\.1\.1, outside 127\.0\.0\.0\/8/],
    ['nameserver 127.0.0.53\nnameserver 1.1.1.1\n', /names nameserver 1\.1\.1\.1, outside 127\.0\.0\.0\/8/],
    ['nameserver ::1\n', /names nameserver ::1, outside 127\.0\.0\.0\/8/],
    ['nameserver 127.0.0.53.evil\n', /names nameserver 127\.0\.0\.53\.evil, outside/],
    ['# nameserver 127.0.0.53\noptions edns0\n', /names no nameserver/], [null, /cannot be read/]]) {
    if (body === null) fs.rmSync(RC); else w(RC, body);
    fs.writeFileSync(f('log'), '');
    const s0 = snap();
    const a = install();
    assert.equal(a.code, 1, a.out);
    assert.match(tail(a.out), why);
    assert.match(tail(a.out), /SIGNIN_PROXY=on but \/etc\/resolv\.conf .*the proxy's lookups may go only to a loopback resolver.*point it at the box's local resolver \(systemd-resolved's 127\.0\.0\.53\) and run this again/);
    assert.deepEqual(changes(), []);
    assert.deepEqual(snap(), s0);
  }
  w(RC, 'nameserver 127.0.0.53\nnameserver 127.0.1.1\nsearch lan\n');
  installed();
});

test('W107 review R1: a kit CA ending within 30 days is made again as claude-signin, its leaves removed, the VM given the new one and a running proxy restarted; a valid one is kept', () => {
  const conf = r('etc/selfhost-box/claude-vm.conf');
  w(conf, read(conf).replace(/^SIGNIN_PROXY=off$/m, 'SIGNIN_PROXY=on'));
  installed();
  w(r('var/lib/claude-signin/ca/leaves/api.anthropic.com.pem'), 'old leaf');
  fs.appendFileSync(f('active'), 'claude-signin-proxy.service\n');
  fs.writeFileSync(f('log'), '');
  let a = installed();
  assert.ok(!log().some((l) => /proxy\.py ca |^systemctl restart claude-signin/.test(l)), 'a valid CA is kept');
  assert.ok(fs.existsSync(r('var/lib/claude-signin/ca/leaves/api.anthropic.com.pem')));
  w(f('ca-old'));
  w(r('var/lib/claude-signin/ca/ca.pem'), 'old ca');
  fs.writeFileSync(f('log'), '');
  a = installed();
  const L = log();
  assert.match(a.out, /the sign-in proxy's CA ends within 30 days or cannot be read: a new one is made, and the VM gets it in this run's guest setup/);
  const at = (re) => L.findIndex((l) => re.test(l));
  assert.ok(at(/^runuser -u claude-signin -- \/bin\/sh -c rm -f -- "\$1"\/\*\.pem _ \/var\/lib\/claude-signin\/ca\/leaves$/) >= 0, L.join('\n'));
  assert.ok(at(/^runuser -u claude-signin -- \/usr\/bin\/python3 -I -B \S+proxy\.py ca \/var\/lib\/claude-signin\/ca$/) > at(/\/bin\/sh -c rm/));
  assert.equal(fs.existsSync(r('var/lib/claude-signin/ca/leaves/api.anthropic.com.pem')), false, 'the old leaves are gone');
  assert.ok(L.includes('systemctl restart claude-signin-proxy.service'), 'the running proxy takes the new CA');
  assert.equal(read(join(guestTar(), 'signin-ca.pem')), CA_PEM, 'the VM gets the new CA');
  // W107 C7: no CA at all (removed): the leaves left in the folder go too before a new one is made
  w(r('var/lib/claude-signin/ca/leaves/api.anthropic.com.pem'), 'leaf of a CA that is gone');
  fs.rmSync(r('var/lib/claude-signin/ca/ca.pem'));
  fs.writeFileSync(f('log'), '');
  installed();
  const M = log();
  const at2 = (re) => M.findIndex((l) => re.test(l));
  assert.ok(at2(/\/bin\/sh -c rm -f/) >= 0 && at2(/proxy\.py ca /) > at2(/\/bin\/sh -c rm -f/), M.join('\n'));
  assert.equal(fs.existsSync(r('var/lib/claude-signin/ca/leaves/api.anthropic.com.pem')), false, 'the leaves of the old CA are gone');
});

test('W107 S1: the CA for the VM is read as claude-signin, at most 64 KiB, and must be exactly one PEM certificate; anything else stops the install before the VM gets it', () => {
  const conf = r('etc/selfhost-box/claude-vm.conf');
  w(conf, read(conf).replace(/^SIGNIN_PROXY=off$/m, 'SIGNIN_PROXY=on'));
  installed();
  assert.ok(log().includes('runuser -u claude-signin -- /usr/bin/head -c 65537 -- /var/lib/claude-signin/ca/ca.pem'), log().join('\n'));
  const key = '-----BEGIN PRIVATE KEY-----\nMC4CAQAwBQYDK2VwBCIEIA==\n-----END PRIVATE KEY-----\n';
  for (const bad of [CA_PEM + CA_PEM, CA_PEM + key, key, 'not a certificate\n', `-----BEGIN CERTIFICATE-----\nAAAA\n-----END CERTIFICATE-----\n`,
    CA_PEM + 'x'.repeat(70000)]) {
    w(r('var/lib/claude-signin/ca/ca.pem'), bad);
    const a = install();
    assert.equal(a.code, 1, a.out);
    assert.match(tail(a.out), /\/var\/lib\/claude-signin\/ca\/ca\.pem is not exactly one PEM certificate \(nothing went to the VM\): remove it and run sudo claude-vm-install again/);
    assert.ok(!a.out.includes('PRIVATE KEY'));
  }
});

test('W107 review R5: a link in place of a proxy folder is refused, before and inside claude-signin\'s own', () => {
  const conf = r('etc/selfhost-box/claude-vm.conf');
  w(conf, read(conf).replace(/^SIGNIN_PROXY=off$/m, 'SIGNIN_PROXY=on'));
  installed();
  const alt = join(T, 'elsewhere');
  fs.mkdirSync(alt);
  for (const d of ['var/lib/claude-signin-login', 'var/lib/claude-signin/ca']) {
    const keep = join(T, 'kept');
    fs.renameSync(r(d), keep);
    fs.symlinkSync(alt, r(d));
    const a = install();
    assert.equal(a.code, 1, a.out);
    assert.match(tail(a.out), new RegExp(`${r(d).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} is a link: remove it and run this again`));
    fs.rmSync(r(d)); fs.renameSync(keep, r(d));
  }
});

test('W107 review R4: SIGNIN_PROXY=on needs SIGNIN_MODE=login', () => {
  const conf = r('etc/selfhost-box/claude-vm.conf');
  w(conf, read(conf).replace(/^SIGNIN_PROXY=off$/m, 'SIGNIN_PROXY=on').replace(/^SIGNIN_MODE=login$/m, 'SIGNIN_MODE=token'));
  const a = install();
  assert.equal(a.code, 1, a.out);
  assert.match(a.out, /SIGNIN_PROXY=on in .*claude-vm\.conf needs SIGNIN_MODE=login \(it has token\)/);
});

test('W107: SIGNIN_PROXY=off (the example) installs no proxy user, unit or env', () => {
  installed();
  assert.ok(!changes().some((l) => /useradd|runuser|claude-signin/.test(l)), changes().join('\n'));
  assert.equal(fs.existsSync(r('etc/selfhost-box/claude-signin-proxy.env')), false);
});

test('uninstall stops the timers first and waits for a running claude-vm-check before the VM and the table go', () => {
  installed();
  fs.rmSync(f('log'));
  // fix 9: a oneshot's run is activating (is-active counted it as not running): 3 times, then inactive
  w(f('active'), 'NetworkManager\n');
  w(f('runs-claude-vm-check.service'), '3\n');
  const u = install(['--uninstall']);
  assert.equal(u.code, 0, u.out);
  const L = log(), at = (re) => L.findIndex((l) => re.test(l));
  const t = at(/^systemctl disable --now claude-vm-check\.timer$/), q = L.findLastIndex((l) => l === 'systemctl show -p ActiveState --value claude-vm-check.service');
  assert.ok(t >= 0 && q > t, L.join('\n'));
  assert.equal(L.filter((l) => l === 'systemctl show -p ActiveState --value claude-vm-check.service').length, 5, 'waited through 3 activating (4 reads, then the last check)');
  // fix 2 item 9: the other timers only after the wait
  for (const x of ['claude-vm-bundle', 'wifi-watchdog', 'backups-check', 'cloud-rules-check']) assert.ok(at(new RegExp(`^systemctl disable --now ${x}\\.timer$`)) > q, `${x}\n${L.join('\n')}`);
  assert.ok(q < at(/^virsh shutdown claude-vm$/) && q < at(/^nft delete table/), L.join('\n'));
  // it never stops: nothing more removed
  installed();
  fs.rmSync(f('log'));
  w(f('active'), 'NetworkManager\n');
  w(f('runs-claude-vm-check.service'), '1000\n');
  const v = install(['--uninstall']);
  assert.equal(v.code, 1, v.out);
  assert.match(v.out, /claude-vm-check\.service still runs after 2 minutes: nothing more removed \(its timer is off until this runs again; sudo systemctl enable --now claude-vm-check\.timer turns it back on\); run this again/);
  assert.ok(!log().some((l) => /virsh (shutdown|undefine)|nft delete/.test(l)));
  // fix 2 item 9: the Wi-Fi watchdog, the backups check and the bundles keep running
  assert.deepEqual(log().filter((l) => l.startsWith('systemctl disable')), ['systemctl disable --now claude-vm-sync.timer', 'systemctl disable --now claude-vm-check.timer']);
  // W111: a sync run that never ends stops the uninstall before anything else goes
  fresh();
  installed();
  fs.rmSync(f('log'));
  w(f('active'), 'NetworkManager\n');
  w(f('runs-claude-vm-sync.service'), '1000\n');
  const s = install(['--uninstall']);
  assert.equal(s.code, 1, s.out);
  assert.match(s.out, /claude-vm-sync\.service still runs after 2 minutes: nothing more removed; run this again/);
  assert.deepEqual(log().filter((l) => l.startsWith('systemctl disable')), ['systemctl disable --now claude-vm-sync.timer']);
});

// --- claude-vm ---
function cli(args, { input = '', env = {} } = {}) {
  // WSL's clock steps back 1 s (W182): verify's stamp, just written, may lie ahead, which enable refuses. Made now.
  if (args[0] === 'enable' && fs.existsSync(PASSF())) {
    const s = read(PASSF()), t = Number(s.match(/^time=(\d+)/)?.[1]), n = Math.floor(Date.now() / 1000);
    if (t > n - 5 && t <= n + 5) fs.writeFileSync(PASSF(), s.replace(/^time=\d+/, `time=${n - 5}`));
  }
  const p = spawnSync(...capped(60, r('usr/local/bin/claude-vm'), args), { encoding: 'utf8', input, env: ENV(env), timeout: 70000 });
  return { code: p.status, out: p.stdout + p.stderr };
}
const sshLog = () => log().filter((l) => l.startsWith('ssh '));
const setMode = (m) => { const c = r('etc/selfhost-box/claude-vm.conf'); w(c, read(c).replace(/^SIGNIN_MODE=.*$/m, `SIGNIN_MODE=${m}`)); };

// claude-vm sync (W111 plan piece 2): the VM's guest/vm-sync-ops.sh main does the work, as root there, git as
// claude (gc and maintenance off, fix 1a item 12; the stand-in stop, fix 1b item 28; vm-settings-gate, A84; the
// waits): claude-vm-sync-vm.test.mjs runs it on real repos. Here: the host's one ssh line and its answer's lines.
test('claude-vm sync: vm-sync-ops main over ssh; moved, current, fetched, waits (6), stand-in (3), gate (4), failures', () => {
  installed();
  fs.rmSync(f('log'));
  const sha = 'abc1234' + '0'.repeat(33);
  w(f('ssh-out'), `main saku ${sha} moved\n`);
  assert.deepEqual(cli(['sync', 'saku']), { code: 0, out: 'synced saku to abc1234\n' });
  assert.match(sshLog()[0], / -o BatchMode=yes vmadmin@192\.168\.123\.10 sudo \/usr\/local\/lib\/claude-vm\/vm-sync-ops\.sh main saku$/);
  w(f('ssh-out'), `main saku ${sha} current\n`);
  assert.deepEqual(cli(['sync', 'saku']), { code: 0, out: 'synced saku to abc1234\n' });
  w(f('ssh-out'), `main saku ${sha} fetched\n`);
  assert.deepEqual(cli(['sync', 'saku']), { code: 0, out: 'fetched saku: origin/main at abc1234 (a submodule: its parent\'s checkout moves it)\n' });
  // an answer for another repo, a short sha or no answer: a failure
  for (const o of [`main tora ${sha} moved\n`, 'main saku abc1234 moved\n', '']) {
    w(f('ssh-out'), o);
    assert.match(cli(['sync', 'saku']).out, /^claude-vm: FAIL: sync saku: /m, o);
  }
  w(f('ssh-rc'), '1\n');
  w(f('ssh-out'), 'vm-sync-ops: FAIL: refs/heads/main is no longer a loose file in saku (run claude-vm setup-repos to put it back)\x1b[1m\n');
  assert.deepEqual(cli(['sync', 'saku']), { code: 1, out: 'claude-vm: FAIL: sync saku: vm-sync-ops: FAIL: refs/heads/main is no longer a loose file in saku (run claude-vm setup-repos to put it back)?[1m\n' });
  // a wait: nothing moved, said so
  w(f('ssh-rc'), '6\n');
  w(f('ssh-out'), 'main waits: local changes\n');
  assert.deepEqual(cli(['sync', 'saku']), { code: 1, out: 'claude-vm: FAIL: sync saku: main waits: local changes: nothing moved\n' });
  // fix 1b item 28: the stand-ins named, with the command that removes them in the VM
  w(f('ssh-rc'), '3\n');
  w(f('ssh-out'), 'standin .claude/settings.json /home/claude/code/saku/.claude/settings.json\nstandin .mcp.json /home/claude/code/saku/.mcp.json\n');
  const h = cli(['sync', 'saku']);
  assert.equal(h.code, 1);
  assert.match(h.out, /^claude-vm: FAIL: sync saku: main adds \.claude\/settings\.json \.mcp\.json, which the VM holds as an untracked \{\} stand-in: nothing merged\. .*'sudo rm \/home\/claude\/code\/saku\/\.claude\/settings\.json \/home\/claude\/code\/saku\/\.mcp\.json'/m);
  // A84: each refused key named
  w(f('ssh-rc'), '4\n');
  w(f('ssh-out'), 'unsafe .claude/settings.json apiKeyHelper\nunsafe .claude/settings.json env\n');
  const hg = cli(['sync', 'saku']);
  assert.equal(hg.code, 1);
  assert.match(hg.out, /^claude-vm: FAIL: sync saku: main's project settings set what Remote Control's sessions would run outside the sandbox \(\.claude\/settings\.json apiKeyHelper,\.claude\/settings\.json env\): nothing merged/m);
  fs.rmSync(f('ssh-rc'));
});

// Fix 1b item 29: the inode-mismatch recovery without editing the VM's gitdirs list by hand.
test('claude-vm forget-gitdir: root only, a repo name only, the VM\'s answer shown cleaned', () => {
  installed();
  fs.rmSync(f('log'));
  w(f('ssh-out'), 'vm-verify-ops: removed 2\tgit\t/home/claude/code/saku/.git\x1b[1m\nvm-verify-ops: OK: 1 line of saku forgotten\n');
  assert.match(cli(['forget-gitdir', 'saku']).out, /run with sudo/);
  assert.equal(sshLog().length, 0);
  const a = cli(['forget-gitdir', 'saku'], root);
  assert.equal(a.code, 0, a.out);
  assert.match(sshLog()[0], / -o BatchMode=yes vmadmin@192\.168\.123\.10 sudo \/usr\/local\/sbin\/vm-verify-ops forget-gitdir saku$/);
  assert.equal(a.out, 'vm-verify-ops: removed 2\tgit\t/home/claude/code/saku/.git?[1m\nvm-verify-ops: OK: 1 line of saku forgotten\n');
  for (const bad of ['../etc', '-x', 'a b', '']) assert.notEqual(cli(['forget-gitdir', bad], root).code, 0, bad);
  w(f('ssh-out'), 'vm-verify-ops: FAIL: \'nope\' is not in repos.conf\n');
  w(f('ssh-rc'), '1\n');
  assert.equal(cli(['forget-gitdir', 'nope'], root).code, 1);
});

// W131: drop-branch as the owner (it deletes only a vm/ branch); a vm/ branch name only, checked before ssh
test('claude-vm drop-branch: a repo and a vm/ branch name only, the VM\'s answer shown cleaned', () => {
  installed();
  fs.rmSync(f('log'));
  w(f('ssh-out'), 'vm-verify-ops: OK: vm/x deleted in saku (it held 1234\x1b[1m)\n');
  const a = cli(['drop-branch', 'saku', 'vm/x']);
  assert.equal(a.code, 0, a.out);
  assert.match(sshLog()[0], / -o BatchMode=yes vmadmin@192\.168\.123\.10 sudo \/usr\/local\/sbin\/vm-verify-ops drop-branch saku vm\/x$/);
  assert.equal(a.out, 'vm-verify-ops: OK: vm/x deleted in saku (it held 1234?[1m)\n');
  for (const bad of ['main', 'vm', 'vm/', 'vm/../x', 'vm/x.lock', 'vm/x.lock/y', 'vm/-x', 'vm/a b', 'vm//x', 'vm/x;id', 'vm/x.', 'refs/heads/vm/x', `vm/${'a'.repeat(98)}`, '']) {
    const o = cli(['drop-branch', 'saku', bad]);
    assert.equal(o.code, 1, bad);
    assert.match(o.out, /is not a vm\/ branch name/, bad);
  }
  for (const args of [['drop-branch', '../etc', 'vm/x'], ['drop-branch', 'saku'], ['drop-branch', 'saku', 'vm/x', 'y']]) assert.notEqual(cli(args).code, 0, `${args}`);
  assert.equal(sshLog().length, 1, 'nothing refused reached the VM');
  assert.equal(cli(['drop-branch', 'saku', `vm/${'a'.repeat(97)}`]).code, 0, '100 characters: taken');
  assert.equal(sshLog().length, 2);
  w(f('ssh-out'), 'vm-verify-ops: FAIL: vm/x is not a branch in saku\n');
  w(f('ssh-rc'), '1\n');
  assert.equal(cli(['drop-branch', 'saku', 'vm/x']).code, 1);
});

test('claude-vm: commands as claude run with an empty environment and no login shell; git with hooks off', () => {
  installed();
  fs.rmSync(f('log'));
  w(f('ssh-out'), `main saku abc1234${'0'.repeat(33)} moved\n`);
  assert.deepEqual(cli(['sync', 'saku']), { code: 0, out: 'synced saku to abc1234\n' });
  const s = sshLog()[0];
  // sync's git runs in the VM's vm-sync-ops, as claude through gitc (claude-vm-sync-vm.test.mjs)
  assert.match(s, /-o BatchMode=yes vmadmin@192\.168\.123\.10 sudo \/usr\/local\/lib\/claude-vm\/vm-sync-ops\.sh main saku$/);
  assert.match(s, /-i \S+home\/owner\/\.ssh\/claude-vm .*StrictHostKeyChecking=yes -o UserKnownHostsFile=\S+home\/owner\/\.ssh\/claude-vm\.known_hosts/);
  for (const bad of ['../etc', '-x', 'a b', 'a;b', '', '.hidden', 'a..b']) assert.equal(cli(['sync', bad]).code, 1, bad);
  fs.rmSync(f('log'));
  cli(['signin']);
  assert.match(sshLog()[0], / -t vmadmin@192\.168\.123\.10 sudo -u claude -H \/usr\/bin\/env -i .*TERM=xterm-256color \/bin\/sh -c '"\$@"; s=\$\?; sleep 1; exit \$s' _ claude auth login$/);
  assert.ok(!sshLog().some((l) => /sudo -i|sudo -iu|bash -l/.test(l)));
  cli(['rc-first']);
  assert.match(sshLog()[1], /env -i -C \/home\/claude\/code\/selfhost-blueprint .* claude remote-control --name selfhost-blueprint --spawn worktree --settings \/etc\/claude-code\/phone-selfhost-blueprint\.json$/);
  assert.match(cli(['set-token'], { input: 'sk-ant-oat01-' + 'a'.repeat(40) + '\n' }).out, /for SIGNIN_MODE=token; \S+ has login/);
  assert.equal(cli(['bogus']).code, 2);
  assert.equal(cli([]).code, 2);
  assert.equal(cli(['sync']).code, 2);
  assert.match(cli(['status'], { env: { FAKE_USER: 'mallory' } }).out, /run as owner/);
});

test('claude-vm set-token: the token goes on ssh stdin into a root 0600 file, never in argv; a non-token is refused', () => {
  installed();
  setMode('token');
  fs.rmSync(f('log'));
  const tok = 'sk-ant-oat01-' + 'Ab_9-'.repeat(12);
  assert.deepEqual(cli(['set-token'], { input: `${tok}\n` }), { code: 0, out: 'token stored (root 0600)\n' });
  assert.ok(!log().some((l) => l.includes(tok)));
  assert.equal(read(f('ssh-stdin')), `CLAUDE_CODE_OAUTH_TOKEN=${tok}\n`);
  assert.match(sshLog()[0], / sudo \/bin\/sh -c '"\$@"; s=\$\?; sleep 1; exit \$s' _ install -D -m 600 -o root -g root \/dev\/stdin \/etc\/claude-vm\/token\.env$/);
  fs.rmSync(f('log'));
  for (const bad of ['', 'hello', 'sk-ant-oat01-short', `${tok} extra`, `${tok}\nX=1`.split('\n')[0] + '$(id)']) {
    const a = cli(['set-token'], { input: `${bad}\n` });
    assert.equal(a.code, 1, bad);
    assert.match(a.out, /not a claude setup-token token/);
  }
  assert.deepEqual(sshLog(), []);
  cli(['attach', 'saku']);
  assert.match(sshLog()[0], / -t vmadmin@\S+ sudo -u claude \/usr\/bin\/tmux -S \/run\/claude-tmux\/saku\.sock attach -t saku$/);
  cli(['new', 'saku', 'fix-1']);
  assert.match(sshLog()[1], /git -c core\.hooksPath=\/dev\/null -c core\.fsmonitor=false -c gc\.auto=0 -c maintenance\.auto=false -C \/home\/claude\/code\/saku worktree add --quiet -b wt\/fix-1 \/home\/claude\/code\/saku\/\.claude\/worktrees\/fix-1 main && sudo -u claude \/usr\/bin\/tmux -S \/run\/claude-tmux\/saku\.sock new-window -t saku -n fix-1 .* --setting-sources user --settings \/etc\/claude-code\/phone-saku\.json$/);
  assert.equal(cli(['new', 'saku', 'Bad Name']).code, 1);
  assert.match(cli(['signin']).out, /for SIGNIN_MODE=login/);
  assert.match(cli(['clear-token']).out, /token removed from the VM/);
  // G52 fix 2 (triage 2 item 4): root's removal under a shell that outlives it
  assert.match(sshLog().at(-1), / sudo systemctl stop 'claude-tmux@\*' && sudo \/bin\/sh -c '"\$@"; s=\$\?; sleep 1; exit \$s' _ rm -f \/etc\/claude-vm\/token\.env$/);
});

test('claude-vm add-phone-admin-key: only a valid ed25519 line, added with the Tailscale-only options, once; never a key of Claude\'s terminal', () => {
  installed();
  const kg = spawnSync(which('ssh-keygen'), ['-q', '-t', 'ed25519', '-N', '', '-C', 'phone', '-f', join(T, 'k')]);
  assert.equal(kg.status, 0);
  const pub = read(join(T, 'k.pub')).trim(), b = pub.split(' ')[1];
  const a = cli(['add-phone-admin-key'], { input: `${pub}\n` });
  assert.equal(a.code, 0, a.out);
  assert.match(a.out, /^paste the key line: added phone admin key SHA256:\S+ \(opens owner's box account; Termius lock on: G62\)\n$/);
  const ak = r('home/owner/.ssh/authorized_keys');
  assert.equal(read(ak), `from="100.64.0.0/10,fd7a:115c:a1e0::/48",no-port-forwarding,no-agent-forwarding,no-X11-forwarding ssh-ed25519 ${b} phone\n`);
  assert.equal(fs.statSync(ak).mode & 0o777, 0o600);
  assert.match(cli(['add-phone-admin-key'], { input: `${pub}\n` }).out, /already there/);
  for (const bad of [`command="sh" ${pub}`, pub.replace('ssh-ed25519', 'ssh-rsa'), `ssh-ed25519 ${b.slice(0, 30)}`, `ssh-ed25519 ${b}\tx`, `ssh-ed25519 AAAAC3NzaC1lZDI1NTE5${'A'.repeat(20)}`, '']) {
    const c = cli(['add-phone-admin-key'], { input: `${bad}\n` });
    assert.equal(c.code, 1, bad);
  }
  assert.equal(read(ak).split('\n').filter(Boolean).length, 1);
  assert.match(cli(['add-phone-admin-key'], { input: `${pub}\n`, env: { FAKE_USER: 'root' } }).out, /without sudo/);
  // a123 D1: a key already in Claude's terminal's keys file is refused, nothing written
  const k2 = edKey('k2').trim();
  w(r('etc/ssh/claude-vm-phone.keys'), `${PHOPT} ssh-ed25519 ${k2.split(' ')[1]} phone-20261219\n`);
  const c = cli(['add-phone-admin-key'], { input: `${k2}\n` });
  assert.equal(c.code, 1, c.out);
  assert.match(c.out, /this key already opens Claude's phone terminal: make a second key in Termius for the box admin account; nothing added/);
  assert.equal(read(ak).split('\n').filter(Boolean).length, 1);
});

// a123 (plan D1, R1-4, R1-5): the box half of Claude's terminal from the phone.
const PHHOP = '/usr/local/lib/selfhost-box/claude-vm/phone-hop.sh';
const PHOPT = `restrict,pty,from="100.64.0.0/10,fd7a:115c:a1e0::/48",command="${PHHOP}"`;
const PHDROP = 'etc/ssh/sshd_config.d/99-claude-vm-phone.conf', PHKEYS = 'etc/ssh/claude-vm-phone.keys', PHHOME = 'var/lib/claude-vm-phone';
// the fake sshd's effective config for a user (the route's spec and the owner's)
const sshdT = (u) => spawnSync(join(BIN, 'sshd'), ['-T', '-C', `user=${u},host=x,addr=100.100.100.100`], { encoding: 'utf8', env: ENV({}) }).stdout;
const proxyOn = () => { const c = r('etc/selfhost-box/claude-vm.conf'); w(c, read(c).replace(/^SIGNIN_PROXY=off$/m, 'SIGNIN_PROXY=on')); };
test('a123 the phone route: login mode with SIGNIN_PROXY=on installs it (user, hop key, pinned VM key, empty keys file, drop-in last, PHONE_PUBKEY); the owner\'s sshd config never changes', () => {
  const owner0 = sshdT('owner');
  proxyOn();
  installed();
  const L = changes();
  assert.ok(L.includes('useradd --system --user-group --home-dir /var/lib/claude-vm-phone --no-create-home --shell /bin/sh --password * claude-phone'), L.join('\n'));
  assert.ok(L.includes(`chown claude-phone: ${r(`${PHHOME}/id_ed25519`)}`), L.join('\n'));
  assert.equal(read(r(PHDROP)).split('\n').filter((l) => l && !l.startsWith('#')).join('\n'), ['Match User claude-phone', '  AuthorizedKeysFile /etc/ssh/claude-vm-phone.keys',
    '  DisableForwarding yes', '  AllowTcpForwarding no', '  AllowStreamLocalForwarding no', '  AllowAgentForwarding no', '  X11Forwarding no',
    '  PermitTunnel no', '  PermitUserRC no', '  PermitTTY yes', `  ForceCommand ${PHHOP}`].join('\n'));
  assert.equal(read(r(PHKEYS)), '');
  assert.equal(fs.statSync(r(PHKEYS)).mode & 0o777, 0o644);
  assert.match(read(r(`${PHHOME}/known_hosts`)), /^192\.168\.123\.10 ssh-ed25519 AAAA\S+\n$/);
  assert.equal(read(r(`${PHHOME}/known_hosts`)).split(' ').slice(1).join(' ').trim(), read(r(`${ST}/claude-vm-ssh-host-ed25519.pub`)).split(' ').slice(0, 2).join(' '));
  assert.ok(log().includes('systemctl try-reload-or-restart ssh.service'), log().join('\n'));
  assert.equal(sshdT('owner'), owner0);
  assert.match(sshdT('claude-phone'), new RegExp(`^forcecommand ${reEsc(PHHOP)}$`, 'm'));
  assert.match(sshdT('claude-phone'), /^authorizedkeysfile \/etc\/ssh\/claude-vm-phone\.keys$/m);
  installed(); // the VM's setup gets the hop's public key
  const pub = read(r(`${PHHOME}/id_ed25519.pub`)).split(' ').slice(0, 2).join(' ');
  assert.match(read(join(guestTar(), 'setup.env')), new RegExp(`^PHONE_PUBKEY="${reEsc(pub)} claude-vm-phone"$`, 'm'));
  // a re-run: no user, key or drop-in again
  fs.writeFileSync(f('log'), '');
  installed();
  assert.ok(!log().some((l) => /claude-phone|try-reload-or-restart ssh/.test(l)), log().join('\n'));
  // sshd -t refusing: nothing placed, ssh kept as it was, the install stops
  fs.rmSync(r(PHDROP));
  w(f('sshd-t-fail'));
  const a = install();
  assert.equal(a.code, 1, a.out);
  assert.match(a.out, /the phone route's sshd drop-in was not placed \(above\); ssh kept as it was/);
  assert.ok(!fs.existsSync(r(PHDROP)));
  // token mode, or the proxy off: the route goes, its keys kept aside
  fs.rmSync(f('sshd-t-fail'));
  installed();
  w(r(PHKEYS), `${PHOPT} ssh-ed25519 AAAAC3NzaC1lZDI1NTE5${'C'.repeat(43)} phone-20261219\n`);
  const c = r('etc/selfhost-box/claude-vm.conf');
  w(c, read(c).replace(/^SIGNIN_PROXY=on$/m, 'SIGNIN_PROXY=off'));
  fs.writeFileSync(f('log'), '');
  const off = installed();
  // (triage 1 fix 8) the install says it turned the route off, and that the key is needed again
  assert.match(off.out, /^claude-vm-install: phone route turned off by this install \(keys kept aside as \/etc\/ssh\/claude-vm-phone\.keys\.off\.\d{8}-\d{6}\): after turning it back on, run sudo claude-vm add-phone-key again$/m);
  assert.ok(!fs.existsSync(r(PHDROP)) && !fs.existsSync(r(PHKEYS)) && !fs.existsSync(r(PHHOME)));
  const aside = fs.readdirSync(r('etc/ssh')).filter((n) => /^claude-vm-phone\.keys\.off\.\d{8}-\d{6}$/.test(n));
  assert.equal(aside.length, 1, fs.readdirSync(r('etc/ssh')).join(' '));
  assert.match(read(r(`etc/ssh/${aside[0]}`)), /phone-20261219/);
  assert.ok(log().includes('userdel claude-phone'), log().join('\n'));
  assert.equal(sshdT('owner'), owner0);
  assert.doesNotMatch(sshdT('claude-phone'), /forcecommand/);
  // off again: nothing turned off, no line
  assert.doesNotMatch(installed().out, /phone route turned off/);
  // (triage 2 fix 6) what an earlier run left (here the user), with no keys file: removed, and said so as such
  w(f('phone-user'));
  const left = installed();
  assert.match(left.out, /^claude-vm-install: phone route: finished removing what an earlier run left \(no keys file was there\)$/m);
  assert.doesNotMatch(left.out, /turned off by this install/);
  assert.ok(!fs.existsSync(f('phone-user')));
});

test('a123 the phone route (triage 2 fix 3): an interrupted sshd change that cannot be undone stops the removal and the install, naming it', () => {
  installed();
  w(r('var/lib/claude-vm/sshd-apply.pending'), `dest=${r(PHDROP)}\nold=1\n`);
  const a = install();
  assert.equal(a.code, 1, a.out);
  assert.match(a.out, /sshd-apply: WARN: \/var\/lib\/claude-vm\/sshd-apply\.pending without its saved copy: left for a person/);
  assert.match(a.out, /^claude-vm-install: FAIL: the phone route was not fully removed \(an interrupted sshd change could not be undone \(above\)\): run sudo claude-vm-install again$/m);
});

test('a123 the phone route (triage 1 fix 7): a marker left by a cut-off sshd change, with the drop-in equal, is undone first and the drop-in placed again', () => {
  proxyOn();
  installed();
  const drop = read(r(PHDROP));
  w(r('var/lib/claude-vm/sshd-apply.pending'), `dest=${r(PHDROP)}\nold=0\n`);
  const a = installed();
  assert.match(a.out, /sshd-apply: an interrupted change of \/etc\/ssh\/sshd_config\.d\/99-claude-vm-phone\.conf was undone/);
  assert.equal(read(r(PHDROP)), drop, 'the drop-in stands after the install');
  assert.ok(!fs.existsSync(r('var/lib/claude-vm/sshd-apply.pending')));
  assert.match(sshdT('claude-phone'), new RegExp(`^forcecommand ${reEsc(PHHOP)}$`, 'm'));
});

test('a123 add-phone-key, phone-off and phone-on: Claude\'s terminal only, never the owner\'s key; a lost phone turns both halves off and keeps the route off', () => {
  proxyOn();
  installed();
  const pub = edKey('ph').trim(), b = pub.split(' ')[1];
  const root = { env: { FAKE_USER: 'root' } };
  assert.match(cli(['add-phone-key'], { input: `${pub}\n` }).out, /run with sudo/);
  let a = cli(['add-phone-key'], { input: `${pub}\n`, ...root });
  assert.equal(a.code, 0, a.out);
  assert.match(a.out, /^paste the key line: added phone key SHA256:\S+ \(Claude's terminal only\)\n$/);
  const day = new Date().toISOString().slice(0, 10).replace(/-/g, '');
  assert.equal(read(r(PHKEYS)), `${PHOPT} ssh-ed25519 ${b} phone-${day}\n`);
  assert.match(cli(['add-phone-key'], { input: `${pub}\n`, ...root }).out, /phone key SHA256:\S+ is already there \(Claude's terminal only\)/);
  // the owner's own key: refused, nothing written; the owner's phone admin keys listed by fingerprint
  const own = edKey('own').trim();
  w(r('home/owner/.ssh/authorized_keys'), `from="100.64.0.0/10" ${own.split(' ').slice(0, 2).join(' ')} phone\n`);
  a = cli(['add-phone-key'], { input: `${own}\n`, ...root });
  assert.equal(a.code, 1, a.out);
  assert.match(a.out, /this key already opens owner's box admin account: make a second key in Termius for Claude's terminal; nothing added/);
  assert.equal(read(r(PHKEYS)).split('\n').filter(Boolean).length, 1);
  a = cli(['add-phone-key'], { input: `${edKey('ph2').trim()}\n`, ...root });
  assert.match(a.out, /\nphone admin key SHA256:\S+ \(opens owner's box account; Termius lock on: G62\)\n$/);
  // phone-off: the mark, the box's half, then the VM's (triage 1 fix 2)
  fs.writeFileSync(f('log'), '');
  a = cli(['phone-off'], root);
  assert.equal(a.code, 0, a.out);
  // (triage 2 fix 7) the name printed is the file the keys went to
  const moved = fs.readdirSync(r('etc/ssh')).filter((n) => n.startsWith('claude-vm-phone.keys.off.'));
  assert.equal(moved.length, 1, moved.join(' '));
  assert.equal(a.out, `phone route: box half off (no sshd drop-in, no user claude-phone; keys kept aside as /etc/ssh/${moved[0]})\nphone route: VM half off (claude-term@ units stopped, vmterm's key removed)\nphone route: off\n`);
  assert.match(read(r(`etc/ssh/${moved[0]}`)), /phone-\d{8}$/m);
  assert.ok(fs.existsSync(r('var/lib/claude-vm/phone-off')));
  assert.ok(sshLog().some((l) => / sudo \/usr\/local\/lib\/claude-vm\/guest-setup\.sh --phone-off$/.test(l)));
  assert.ok(!fs.existsSync(r(PHDROP)) && !fs.existsSync(r(PHKEYS)) && !fs.existsSync(r(PHHOME)));
  // one kill before the wait and one in its first pass (triage 2 fix 2), then userdel
  assert.deepEqual(log().filter((l) => /^(pkill|userdel)/.test(l)), ['pkill -KILL -u claude-phone', 'pkill -KILL -u claude-phone', 'userdel claude-phone']);
  assert.equal(fs.readdirSync(r('etc/ssh')).filter((n) => n.startsWith('claude-vm-phone.keys.off.')).length, 1);
  // again: safe; the VM not confirming: the box half still off, the run fails naming the retry
  w(f('poff-fail'));
  a = cli(['phone-off'], root);
  assert.equal(a.code, 1, a.out);
  assert.match(a.out, /^phone route: box half off \(no sshd drop-in, no user claude-phone; no keys file\)\nphone route: VM half NOT confirmed off: /);
  assert.match(a.out, /the box half is off, so the phone reaches nothing; run sudo claude-vm phone-off again once claude-vm answers/);
  fs.rmSync(f('poff-fail'));
  // the next install keeps the route off and turns the VM's half off again; add-phone-key refused
  fs.writeFileSync(f('log'), '');
  installed();
  assert.ok(!fs.existsSync(r(PHDROP)));
  assert.ok(!read(join(guestTar(), 'setup.env')).includes('PHONE_PUBKEY'));
  assert.ok(sshLog().some((l) => /guest-setup\.sh --phone-off$/.test(l)), sshLog().join('\n'));
  assert.match(cli(['add-phone-key'], { input: `${pub}\n`, ...root }).out, /the phone route is off \(sudo claude-vm phone-off\): sudo claude-vm phone-on, then sudo claude-vm-install/);
  // the VM's half not confirmed at install: the install fails
  w(f('poff-fail'));
  a = install();
  assert.equal(a.code, 1, a.out);
  assert.match(a.out, /the phone terminal in claude-vm was not turned off \(above\), though the phone-off mark stands: run install again/);
  fs.rmSync(f('poff-fail'));
  // phone-on: the mark gone; the next install brings the route back, with an empty keys file
  assert.equal(cli(['phone-on'], root).out, 'phone route: on at the next sudo claude-vm-install (then sudo claude-vm add-phone-key)\n');
  installed();
  assert.ok(fs.existsSync(r(PHDROP)));
  assert.equal(read(r(PHKEYS)), '');
});

test('a123 phone-off (triage 1 fixes 1 and 2): the keys and the user go first, whatever sshd or the VM does; a step that fails fails the run', () => {
  proxyOn();
  installed();
  const KL = `${PHOPT} ssh-ed25519 AAAAC3NzaC1lZDI1NTE5${'C'.repeat(43)} phone-20261219\n`;
  w(r(PHKEYS), KL);
  // sshd -t refusing the drop-in's removal: the keys file aside and the user gone all the same; the run fails
  w(f('sshd-t-fail'));
  let a = cli(['phone-off'], root);
  assert.equal(a.code, 1, a.out);
  assert.ok(!fs.existsSync(r(PHKEYS)), a.out);
  assert.ok(!fs.existsSync(f('phone-user')), a.out);
  assert.ok(fs.existsSync(r(PHDROP)), 'the drop-in alone stays');
  assert.match(a.out, /^phone route: box half NOT off: the sshd drop-in \/etc\/ssh\/sshd_config\.d\/99-claude-vm-phone\.conf could not be removed \(above\)$/m);
  assert.match(a.out, /^phone route: VM half off /m);
  assert.match(a.out, /^claude-vm: FAIL: the box half is not off \(the sshd drop-in .*\), though no phone key opens it any more: run sudo claude-vm phone-off again$/m);
  fs.rmSync(f('sshd-t-fail'));
  // userdel failing: the run fails, and never says the user is gone
  w(f('phone-user'));
  exe(join(BIN, 'userdel'), 'echo "userdel $*" >>"$FAKE/log"; exit 1');
  a = cli(['phone-off'], root);
  assert.equal(a.code, 1, a.out);
  assert.doesNotMatch(a.out, /no user claude-phone/);
  assert.match(a.out, /^phone route: box half NOT off: the user claude-phone could not be removed \(userdel above\)$/m);
  exe(join(BIN, 'userdel'), FAKES.userdel);
  // (triage 2 fix 2) a session that outlives the first kill: killed again in each pass of the wait, then userdel works
  w(f('phone-user'));
  w(r(PHKEYS), KL);
  fs.writeFileSync(f('log'), '');
  const kills = 'grep -c "^pkill -KILL -u claude-phone$" "$FAKE/log"';
  exe(join(BIN, 'pgrep'), `[ "$(${kills})" -lt 3 ]`);
  exe(join(BIN, 'userdel'), `echo "userdel $*" >>"$FAKE/log"; [ "$(${kills})" -ge 3 ] || exit 8; rm -f "$FAKE/phone-user"`);
  a = cli(['phone-off'], root);
  assert.equal(a.code, 0, a.out);
  assert.match(a.out, /^phone route: box half off \(no sshd drop-in, no user claude-phone; keys kept aside as /m);
  assert.deepEqual(log().filter((l) => /^(pkill|userdel)/.test(l)), ['pkill -KILL -u claude-phone', 'pkill -KILL -u claude-phone', 'pkill -KILL -u claude-phone', 'userdel claude-phone']);
  exe(join(BIN, 'pgrep'), FAKES.pgrep);
  exe(join(BIN, 'userdel'), FAKES.userdel);
  // the VM not answering (ssh hangs): the box half is off before the VM is asked, and the VM's call ends (capped at
  // 120 s, here 3 s through a timeout that records its arguments)
  w(r(PHKEYS), KL);
  fs.writeFileSync(f('log'), '');
  exe(f('on-ssh'), `case "$1" in *--phone-off) exec ${which('sleep')} 20 ;; esac`);
  exe(join(BIN, 'timeout'), `echo "timeout $*" >>"$FAKE/log"; [ "$1" != 120 ] || { shift; set -- 3 "$@"; }; exec ${join(ALLOW, 'timeout')} "$@"`);
  a = cli(['phone-off'], root);
  assert.equal(a.code, 1, a.out);
  assert.match(a.out, /^phone route: box half off \(no sshd drop-in, no user claude-phone; .*\)\nphone route: VM half NOT confirmed off: no answer\n/);
  assert.match(a.out, /the box half is off, so the phone reaches nothing; run sudo claude-vm phone-off again once claude-vm answers/);
  assert.ok(!fs.existsSync(r(PHKEYS)) && !fs.existsSync(f('phone-user')) && !fs.existsSync(r(PHDROP)));
  assert.ok(log().some((l) => /^timeout 120 ssh .* -o BatchMode=yes -o ServerAliveInterval=5 -o ServerAliveCountMax=3 vmadmin@\S+ sudo \/usr\/local\/lib\/claude-vm\/guest-setup\.sh --phone-off$/.test(l)), log().join('\n'));
});

test('a123 phone-hop: refuses a non-repo name or no terminal before any ssh; else one ssh to vmterm, pinned, nothing forwarded', () => {
  const hop = join(T, 'hop.sh'), D = join(T, 'ph');
  w(hop, read(join(VM, 'phone-hop.sh')).replace('D=/var/lib/claude-vm-phone', `D=${D}`).replace('exec /usr/bin/ssh ', `exec ${join(BIN, 'ssh')} `));
  w(join(D, 'known_hosts'), '192.168.123.10 ssh-ed25519 AAAAx\n');
  const run = (cmd) => spawnSync(join(ALLOW, 'bash'), [hop], { encoding: 'utf8', env: ENV({ SSH_ORIGINAL_COMMAND: cmd }), input: '' });
  // (triage 1 fix 9) bash -p: no BASH_ENV or other startup file read, whatever environment sshd passes
  assert.equal(read(join(VM, 'phone-hop.sh')).split('\n')[0], '#!/bin/bash -p');
  for (const bad of ['a;sh', '../x', 'saku x', '-oProxyCommand=x', '.hidden', 'a..b']) {
    const p = run(bad);
    assert.equal(p.status, 2, bad);
    assert.equal(p.stderr, 'phone-hop: refused: not a repo name (send nothing for the menu)\n', bad);
  }
  for (const ok of ['', 'saku']) {
    const p = run(ok);
    assert.equal(p.status, 2, ok);
    assert.equal(p.stderr, "phone-hop: refused: Claude's terminal needs a terminal (ssh -t)\n");
  }
  assert.ok(!log().some((l) => l.startsWith('ssh ')), 'no ssh before the checks');
  // with a terminal (the check stood in for): one ssh, its argv exact; a name passed as one argument after --
  w(hop, read(hop).replace('[ -t 0 ] && [ -t 1 ] ||', 'true ||'));
  exe(join(BIN, 'ssh'), 'printf "%s|" "$@" >>"$FAKE/hop-argv"; echo >>"$FAKE/hop-argv"');
  for (const ok of ['', 'saku']) assert.equal(run(ok).status, 0, ok);
  const o = `-F|/dev/null|-e|none|-tt|-i|${D}/id_ed25519|-o|IdentitiesOnly=yes|-o|StrictHostKeyChecking=yes|-o|UserKnownHostsFile=${D}/known_hosts|` +
    '-o|GlobalKnownHostsFile=/dev/null|-o|ClearAllForwardings=yes|-o|ForwardAgent=no|-o|ForwardX11=no|-o|PermitLocalCommand=no|-o|ConnectTimeout=10|vmterm@192.168.123.10|--|';
  assert.equal(read(f('hop-argv')), `${o}\n${o}saku|\n`);
  w(join(D, 'known_hosts'), '');
  assert.equal(run('saku').status, 1);
});

// W111 plan piece 4: the PC's sync key, the exact forced-command line, one PC key; the box's host key printed.
const PCO = 'restrict,from="100.64.0.0/10",command="/usr/local/sbin/box-sync-serve"';
const edKey = (name) => {
  const kg = spawnSync(which('ssh-keygen'), ['-q', '-t', 'ed25519', '-N', '', '-C', name, '-f', join(T, name)]);
  assert.equal(kg.status, 0);
  return read(join(T, `${name}.pub`)).trim();
};
test('claude-vm add-pc-key: the exact forced-command line, once, one PC key; the box host key printed; refusals add nothing', () => {
  installed();
  const ak = r('home/owner/.ssh/authorized_keys'), hostk = r('etc/ssh/ssh_host_ed25519_key.pub');
  const pub = edKey('pc'), b = pub.split(' ')[1], other = edKey('pc2'), hb = edKey('host').split(' ')[1];
  // no host key: refused before anything is written
  const n = cli(['add-pc-key'], { input: `${pub}\n` });
  assert.equal(n.code, 1, n.out);
  assert.match(n.out, /cannot read the box's host key .*: nothing added/);
  assert.equal(read(ak), '');
  w(hostk, `ssh-ed25519 ${hb} root@box\n`);
  w(ak, `from="100.64.0.0/10" ssh-ed25519 AAAAC3NzaC1lZDI1NTE5${'B'.repeat(43)} phone\n`);
  const a = cli(['add-pc-key'], { input: `${pub}\n` });
  assert.equal(a.code, 0, a.out);
  assert.match(a.out, /^paste the PC key line \(~\/\.ssh\/box-sync\.pub on the PC\): added PC key SHA256:\S+ \(Tailscale only, box-sync-serve only\)\nbox host key \(for pc-box-sync-install\): ssh-ed25519 (\S+)\n$/);
  assert.equal(a.out.match(/ssh-ed25519 (\S+)\n$/)[1], hb);
  const want = `${PCO} ssh-ed25519 ${b} pc-sync`;
  assert.equal(read(ak).split('\n')[1], want);
  // install's PCLINE pattern (the line verify and the PC side match) takes it
  assert.match(want, /^restrict,from="100\.64\.0\.0\/10",command="\/usr\/local\/sbin\/box-sync-serve" ssh-ed25519 AAAAC3NzaC1lZDI1NTE5[A-Za-z0-9+/]+={0,2} pc-sync$/);
  const again = cli(['add-pc-key'], { input: `${pub}\n` });
  assert.equal(again.code, 0, again.out);
  assert.match(again.out, /PC key SHA256:\S+ is already there\nbox host key/);
  const before = read(ak);
  // a second PC key, the same key with other options, the key as a phone key: refused, nothing written
  for (const [ak0, input, why] of [
    [before, `${other}\n`, /already has a PC sync key/],
    [`ssh-ed25519 ${b} pc-sync\n`, `${pub}\n`, /already in \S+ with other options/],
    [`from="100.64.0.0/10" ssh-ed25519 ${b} phone\n`, `${pub}\n`, /already in \S+ with other options/],
    [`command="/usr/local/sbin/box-sync-serve" ssh-ed25519 ${other.split(' ')[1]} x\n`, `${pub}\n`, /already has a PC sync key/],
  ]) {
    w(ak, ak0);
    const c = cli(['add-pc-key'], { input });
    assert.equal(c.code, 1, c.out);
    assert.match(c.out, why);
    assert.equal(read(ak), ak0);
  }
  w(ak, '');
  for (const bad of [`${PCO} ${pub}`, pub.replace('ssh-ed25519', 'ssh-rsa'), `ssh-ed25519 ${b.slice(0, 30)}`, `ssh-ed25519 ${b}\tx`, '']) {
    const c = cli(['add-pc-key'], { input: `${bad}\n` });
    assert.equal(c.code, 1, bad);
  }
  assert.equal(read(ak), '');
  w(hostk, 'not a key\n');
  assert.match(cli(['add-pc-key'], { input: `${pub}\n` }).out, /cannot read the box's host key/);
  assert.equal(read(ak), '');
  assert.match(cli(['add-pc-key'], { input: `${pub}\n`, env: { FAKE_USER: 'root' } }).out, /without sudo/);
});

// W111 plan piece 7: the sync's status files read as data, every line kind; unknown stays unknown.
test('claude-vm sync-status: each line kind in words; a failing direction, no status or an unreadable line exits 1', () => {
  installed();
  // W112: the clock is fixed (a fake date for +%s), so ages are exact, never a second late on a slow run
  const SY = `${ST}/claude-vm-sync`, now = 1800000000, M = 'f'.repeat(40);
  fs.rmSync(r(`${SY}/.last-run`), { force: true }); // the install's own sync run (vm-bundle criterion 5)
  exe(join(BIN, 'date'), `[ "$*" = +%s ] && echo ${now} || exec "${join(ALLOW, 'date')}" "$@"`);
  const none = cli(['sync-status']);
  assert.equal(none.code, 1, none.out);
  assert.match(none.out, /^last run: none recorded \(systemctl status claude-vm-sync\.timer\)\nselfhost-blueprint: no status yet\n/);
  w(r(`${SY}/.last-run`), `last-run ${now - 30} 12\n`);
  const ok = (rp) => w(r(`${SY}/${rp}`), `dir gh ok ${now - 40}\ndir vm-main ok ${now - 40}\ndir vm-in ok ${now - 40}\ndir vm-out ok ${now - 40}\nlast-ok gh ${now - 40}\n`);
  for (const rp of ['selfhost-blueprint', 'tora-v2', 'saku', 'kanri', 'selfhost-blueprint-private', 'tora-collectors', 'saku-private', 'kumo', 'kumo-private']) ok(rp);
  const a = cli(['sync-status']);
  assert.equal(a.code, 0, a.out);
  assert.match(a.out, /^last run: 30 s ago, took 12 s\nselfhost-blueprint:\n  gh: ok, 40 s ago\n  vm-main: ok/);
  w(r(`${SY}/saku`), [`dir gh fail ${now - 600} ${now - 30} cannot reach GitHub`, `dir vm-main skip ${now} the VM is not running`,
    `dir vm-in fail ${now - 9000} ${now - 30} vm/x is over PUSH_MAX_MB`, `last-ok vm-in ${now - 9100}`, `dir vm-out ok ${now}`,
    `held vm/fix ${M} each .claude/settings.json`, `held vm/t ${M} tip CLAUDE.md`, 'diverged fix', 'main-wait the VM has uncommitted work',
    'other-branches 2', 'todo-without ops/actions-done.md', 'waits 1', 'waits 3', 'waits 0', `pc-contact ${now - 300}`, 'pc-contact x', 'weird line \x1b[31m', ''].join('\n'));
  const b = cli(['sync-status']);
  assert.equal(b.code, 1, b.out);
  const s = b.out.split('saku:\n')[1].split(/\n(?=\S)/)[0];
  assert.equal(s, ['  gh: FAILING since 10 min ago: cannot reach GitHub (last ok: never)', '  vm-main: skipped: the VM is not running',
    '  vm-in: FAILING since 2 h ago: vm/x is over PUSH_MAX_MB (last ok: 2 h ago)', '  vm-out: ok, 0 s ago',
    `  held: vm/fix at ${M.slice(0, 12)}, a commit changes a trust path: review it on the PC (.claude/settings.json)`,
    `  held: vm/t at ${M.slice(0, 12)}, its tip differs from main on a trust path: rebase it on main (CLAUDE.md)`,
    '  diverged: pc/fix and vm/fix both moved on (continue on one)', '  main waits in the VM: the VM has uncommitted work',
    '  2 other branch(es) in the VM, not synced (only vm/<name>; box-push/* request snapshots not counted)',
    '  to-do copy made without ops/actions-done.md (missing at GitHub main, or over 1 MiB: VM-COPY.txt in the copy says which)',
    "  1 to-do entry waits for the owner's approval", "  3 to-do entries wait for the owner's approval", '  unreadable status line: waits 0',
    '  PC contact: 5 min ago', '  unreadable status line: pc-contact x',
    '  unreadable status line: weird line ?[31m'].join('\n'));
  // W171: a to-do copy made without a done file is a note, not a failure
  w(r(`${SY}/saku`), `dir gh ok ${now - 40}\ndir vm-main ok ${now - 40}\ndir vm-in ok ${now - 40}\ndir vm-out ok ${now - 40}\ntodo-without x.md\n`);
  assert.equal(cli(['sync-status']).code, 0);
  // a failing direction alone exits 1
  w(r(`${SY}/saku`), `dir gh fail ${now - 600} ${now - 30} cannot reach GitHub\ndir vm-in ok ${now}\n`);
  assert.equal(cli(['sync-status']).code, 1);
  ok('saku');
  w(r(`${SY}/.last-run`), 'last-run soon 12\n');
  assert.equal(cli(['sync-status']).code, 1);
  w(r(`${SY}/.last-run`), `last-run ${now - 30} 12\n`);
  fs.rmSync(r(`${SY}/kanri`));
  const c = cli(['sync-status']);
  assert.equal(c.code, 1);
  assert.match(c.out, /^kanri: no status yet$/m);
});

// W111 plan piece 7: one read-only deploy key per private repo, made once, never replaced; --check reads each
// repo's main with its key alone and GitHub's host key pinned.
test('claude-vm sync-keys: a key per private repo made once and printed with its page; --check with each key alone', () => {
  installed();
  fs.symlinkSync(which('git'), join(ALLOW, 'git'));
  const own = { env: { FAKE_UID: '1000' } }, ks = r('home/owner/.ssh');
  const PRIV = ['kanri', 'selfhost-blueprint-private', 'tora-collectors', 'saku-private', 'kumo', 'kumo-private'];
  assert.match(cli(['sync-keys']).out, /run as owner, not root or sudo/);
  const a = cli(['sync-keys'], own);
  assert.equal(a.code, 0, a.out);
  const lines = a.out.trimEnd().split('\n');
  assert.equal(lines.length, 12, a.out);
  PRIV.forEach((rp, i) => {
    assert.equal(lines[2 * i], `${rp}: on https://github.com/sp1aca9fa/${rp}/settings/keys/new add, titled claude-vm-sync, with Allow write access off:`);
    assert.equal(lines[2 * i + 1], `  ${read(join(ks, `claude-vm-sync-gh-${rp}.pub`)).trim()}`);
    assert.match(lines[2 * i + 1], new RegExp(`^  ssh-ed25519 \\S+ claude-vm-sync ${rp}$`));
    assert.equal(fs.statSync(join(ks, `claude-vm-sync-gh-${rp}`)).mode & 0o777, 0o600);
  });
  for (const rp of ['selfhost-blueprint', 'tora-v2', 'saku']) assert.ok(!fs.existsSync(join(ks, `claude-vm-sync-gh-${rp}`)));
  // never replaced: a second run prints the same keys
  const k0 = read(join(ks, 'claude-vm-sync-gh-kanri'));
  assert.equal(cli(['sync-keys'], own).out, a.out);
  assert.equal(read(join(ks, 'claude-vm-sync-gh-kanri')), k0);
  // a damaged .pub: refused, the key kept
  w(join(ks, 'claude-vm-sync-gh-kanri.pub'), 'ssh-rsa AAAA x\n');
  const d = cli(['sync-keys'], own);
  assert.equal(d.code, 1);
  assert.match(d.out, /claude-vm-sync-gh-kanri\.pub is missing or not an ed25519 key: move \S+ away/);
  assert.equal(read(join(ks, 'claude-vm-sync-gh-kanri')), k0);
  // --check: GitHub as a local bare repo per slug; a key reads it only when $FAKE/added-<key> exists
  for (const rp of PRIV) {
    const s = join(T, 'seed', rp);
    spawnSync('git', ['init', '-q', '-b', 'main', s]);
    spawnSync('git', ['-C', s, '-c', 'user.name=x', '-c', 'user.email=x@example.com', 'commit', '-q', '--allow-empty', '-m', 'one']);
    spawnSync('git', ['clone', '-q', '--bare', s, f(`gh/sp1aca9fa/${rp}.git`)]);
  }
  // git runs under env -i (no $FAKE): the fake's paths written in
  exe(join(BIN, 'ssh'), `FAKE=${FAKE}; echo "ssh $*" >>"$FAKE/log"
k=""; kh=""; while [ $# -gt 1 ]; do case "$1" in -F) shift 2 ;; -i) k="$2"; shift 2 ;; -o) [[ "$2" != UserKnownHostsFile=* ]] || kh="\${2#*=}"; shift 2 ;; -*) shift ;; *) break ;; esac; done
[ "$1" = git@github.com ] && grep -qx "github.com ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl" "$kh" || { echo "fake github: host key not pinned" >&2; exit 255; }
[ -f "$FAKE/added-\${k##*/}" ] || { echo "git@github.com: Permission denied (publickey)." >&2; exit 255; }
[[ "$2" =~ ^git-upload-pack\\ \\'(sp1aca9fa/[a-z-]+\\.git)\\'$ ]] || exit 1
exec git upload-pack "$FAKE/gh/\${BASH_REMATCH[1]}"`);
  w(join(ks, 'claude-vm-sync-gh-kanri.pub'), read(join(ks, 'claude-vm-sync-gh-tora-collectors.pub')));
  for (const rp of ['kanri', 'selfhost-blueprint-private', 'saku-private', 'kumo', 'kumo-private']) w(f(`added-claude-vm-sync-gh-${rp}`));
  const c = cli(['sync-keys', '--check'], own);
  assert.equal(c.code, 1, c.out);
  assert.equal(c.out, `kanri: ok, ${ks}/claude-vm-sync-gh-kanri reads sp1aca9fa/kanri
selfhost-blueprint-private: ok, ${ks}/claude-vm-sync-gh-selfhost-blueprint-private reads sp1aca9fa/selfhost-blueprint-private
tora-collectors: FAIL: ${ks}/claude-vm-sync-gh-tora-collectors does not read sp1aca9fa/tora-collectors (git@github.com: Permission denied (publickey).): add it on GitHub (claude-vm sync-keys)
saku-private: ok, ${ks}/claude-vm-sync-gh-saku-private reads sp1aca9fa/saku-private
kumo: ok, ${ks}/claude-vm-sync-gh-kumo reads sp1aca9fa/kumo
kumo-private: ok, ${ks}/claude-vm-sync-gh-kumo-private reads sp1aca9fa/kumo-private
`);
  // each key alone: no agent, batch mode, its own file
  const gl = log().filter((x) => x.startsWith('ssh ') && x.includes('git@github.com'));
  assert.equal(gl.length, 6);
  for (const l of gl) assert.match(l, /-F \/dev\/null -i \S+\/claude-vm-sync-gh-\S+ -o IdentitiesOnly=yes -o StrictHostKeyChecking=yes .* -o IdentityAgent=none -o BatchMode=yes /);
  w(f('added-claude-vm-sync-gh-tora-collectors'));
  assert.equal(cli(['sync-keys', '--check'], own).code, 0);
  assert.equal(cli(['sync-keys', 'x'], own).code, 2);
});

// W111 plan piece 8: verify's owner part, with the real box-sync-serve and its hook on real repos (git linked in).
test('claude-vm verify-serve: the real box-sync-serve takes pc/verify-<hex>, refuses main and a shell; clean and gone', () => {
  installed();
  fs.symlinkSync(which('git'), join(ALLOW, 'git'));
  // box-sync-serve runs under env -i (FAKE_UID gone): the owner's uid
  exe(join(BIN, 'id'), 'case "${1:-}" in -un) echo owner ;; *) echo 1000 ;; esac');
  const SY = r('home/owner/.local/share/claude-vm/sync'), P = join(SY, 'pub/selfhost-blueprint.git'), I = join(SY, 'in/selfhost-blueprint.git');
  const N = '0123abcd', B = `verify-${N}`;
  // the test's own git on its bare fixtures: the owner's ~/.gitconfig may set safe.bareRepository=explicit (W126)
  const gg = (...a) => { const p = spawnSync('git', ['-c', 'user.name=x', '-c', 'user.email=x@example.com', '-c', 'core.hooksPath=/dev/null', '-c', 'safe.bareRepository=all', ...a], { encoding: 'utf8' }); assert.equal(p.status, 0, p.stderr); return p.stdout.trim(); };
  const s = join(T, 'seed');
  gg('init', '-q', '-b', 'main', s);
  gg('-C', s, 'commit', '-q', '--allow-empty', '-m', 'one');
  const m = gg('-C', s, 'rev-parse', 'HEAD');
  gg('-C', s, 'checkout', '-q', '-b', `vm/${B}-ok`);
  gg('-C', s, 'commit', '-q', '--allow-empty', '-m', 'ok');
  const ok = gg('-C', s, 'rev-parse', 'HEAD');
  gg('-C', s, 'checkout', '-q', '-b', `vm/${B}-trust`, 'main');
  gg('-C', s, 'commit', '-q', '--allow-empty', '-m', 'trust');
  const tr = gg('-C', s, 'rev-parse', 'HEAD');
  for (const d of [P, I]) gg('init', '-q', '--bare', d);
  gg('-C', s, 'push', '-q', P, 'main:refs/heads/main', `vm/${B}-ok:refs/heads/vm/${B}-ok`);
  gg('-C', s, 'push', '-q', I, `${tr}:refs/held/${B}-trust`, `${tr}:refs/vm/${B}-trust`, `${ok}:refs/vm/${B}-ok`);
  const vs = (op) => cli(['verify-serve', 'selfhost-blueprint', N, op]);
  const a = vs('push');
  assert.equal(a.code, 0, a.out);
  const c = a.out.match(/^claude-vm: OK: pc\/verify-0123abcd pushed at ([0-9a-f]{40})\n$/)?.[1];
  assert.ok(c, a.out);
  assert.equal(gg('-C', P, 'rev-parse', `refs/heads/pc/${B}`), c);
  assert.equal(gg('-C', P, 'rev-parse', 'refs/heads/main'), m);
  assert.equal(gg('-C', P, 'rev-parse', `${c}^`), m);
  // gone while pc/ and the VM's are there: names them
  const g1 = vs('gone');
  assert.equal(g1.code, 1);
  assert.match(g1.out, new RegExp(`left in the box's mirrors: refs/heads/pc/${B} refs/heads/vm/${B}-ok refs/held/${B}-trust`));
  const cl = vs('clean');
  assert.equal(cl.out, `claude-vm: OK: pc/${B} removed\n`);
  assert.equal(spawnSync('git', ['-c', 'safe.bareRepository=all', '-C', P, 'rev-parse', '-q', '--verify', `refs/heads/pc/${B}`]).status, 1);
  assert.equal(vs('clean').code, 0);
  gg('-C', P, 'update-ref', '-d', `refs/heads/vm/${B}-ok`);
  gg('-C', I, 'update-ref', '-d', `refs/held/${B}-trust`);
  // refs/vm/ in in stays hidden from held/: never counted as left
  assert.equal(vs('gone').out, `claude-vm: OK: no ${B} ref in selfhost-blueprint or held/selfhost-blueprint\n`);
  // faults: what the sync must have done, and a hook that takes main
  gg('-C', P, 'update-ref', `refs/heads/vm/${B}-ok`, ok);
  gg('-C', I, 'update-ref', `refs/held/${B}-trust`, tr);
  gg('-C', s, 'push', '-q', P, `${tr}:refs/heads/vm/${B}-trust`);
  assert.match(vs('push').out, /vm\/verify-0123abcd-trust is in selfhost-blueprint's mirror \(the sync passed a \.claude change\)/);
  gg('-C', P, 'update-ref', '-d', `refs/heads/vm/${B}-trust`);
  gg('-C', I, 'update-ref', '-d', `refs/held/${B}-trust`);
  assert.match(vs('push').out, /vm\/verify-0123abcd-trust is not held/);
  gg('-C', I, 'update-ref', `refs/held/${B}-trust`, tr);
  gg('-C', P, 'update-ref', '-d', `refs/heads/vm/${B}-ok`);
  assert.match(vs('push').out, /vm\/verify-0123abcd-ok is not in selfhost-blueprint's mirror/);
  gg('-C', P, 'update-ref', `refs/heads/vm/${B}-ok`, ok);
  const hook = r('usr/local/lib/selfhost-box/claude-vm/sync-hooks/pre-receive');
  w(hook, '#!/bin/sh\nexit 0\n');
  const t = vs('push');
  assert.equal(t.code, 1);
  assert.match(t.out, /box-sync-serve took a push to main/);
  w(hook, '#!/bin/sh\necho "box-sync-pre-receive: refused: all" >&2\nexit 1\n');
  assert.match(vs('push').out, /box-sync-serve refused pc\/verify-0123abcd: /);
  // a forced command that runs what it is asked: verify sees the shell run
  w(hook, '#!/usr/bin/env bash\n' + read(join(VM, 'box-sync-pre-receive.sh')));
  const sv = r('usr/local/sbin/box-sync-serve');
  fs.rmSync(sv);
  exe(sv, `[ "$SSH_ORIGINAL_COMMAND" != sh ] || exit 0\nexec bash ${r('usr/local/lib/selfhost-box/claude-vm/box-sync-serve.sh')}`);
  assert.equal(vs('clean').code, 0);
  const sh = vs('push');
  assert.equal(sh.code, 1);
  assert.match(sh.out, /box-sync-serve ran sh/);
  assert.equal(cli(['verify-serve', 'selfhost-blueprint', 'XYZ', 'push']).code, 2);
  assert.match(cli(['verify-serve', 'nope', N, 'push']).out, /nope/);
});

test('claude-vm status and wall-check: unknown stays unknown, never a pass', () => {
  installed();
  const vs = `${BIN}/virsh`;
  fs.writeFileSync(vs, read(vs).replace('domstate) [ -d "$D" ] && cat "$D/state" ;;', 'domstate) [ -d "$D" ] && cat "$D/state" ;;'));
  w(f('ssh-out'), '{ "loggedIn": true }\n');
  let a = cli(['status']);
  assert.match(a.out, /^vm: running\nsign-in: logged in\nclaude-rc@selfhost-blueprint: /);
  w(f('ssh-out'), '{ "loggedIn": false }\n');
  a = cli(['status']);
  assert.equal(a.code, 1);
  assert.match(a.out, /sign-in: not logged in/);
  // wall-check: no tailscale here, so the tailnet address is unknown
  a = cli(['wall-check']);
  assert.equal(a.code, 1);
  assert.match(a.out, /the host's tailnet address is unknown \(''\): no wall-check/);
  exe(join(BIN, 'tailscale'), `case "$*" in "ip -4") echo 100.101.102.103 ;; "status --json") printf '{\\n  "Self": {\\n    "DNSName": "box.tail1234.ts.net.",\\n    "OS": "linux"\\n  }\\n}\\n' ;;
  "serve status --json") printf '{ "Web": { "x": { "Handlers": { "/": { "Proxy": "http://127.0.0.1:3100" } } } } }\\n' ;; esac`);
  fs.rmSync(f('log'));
  a = cli(['wall-check']);
  assert.equal(a.code, 0, a.out);
  assert.match(sshLog()[0], /sudo -u claude \/usr\/local\/sbin\/vm-wall-check 192\.168\.123\.1 192\.168\.1\.20 192\.168\.1\.1 203\.0\.113\.7 100\.101\.102\.103 box\.tail1234\.ts\.net 3100 $/);
  fs.rmSync(r(`${ST}/claude-vm-wan4`));
  assert.match(cli(['wall-check']).out, /the host's wan address is unknown/);
  assert.equal(cli(['wall-check', '--all']).code, 2);
});

test('claude-vm status: each unit with its NRestarts; an unknown count or a unit not active fails', () => {
  installed();
  w(f('ssh-out'), '{ "loggedIn": true }\nActiveState=active\nNRestarts=4\n');
  let a = cli(['status']);
  assert.equal(a.code, 0, a.out);
  assert.match(a.out, /^claude-rc@saku: active, restarts 4$/m);
  w(f('ssh-out'), '{ "loggedIn": true }\nActiveState=active\nNRestarts=\n');
  a = cli(['status']);
  assert.equal(a.code, 1);
  assert.match(a.out, /^claude-rc@saku: active, restarts unknown$/m);
  w(f('ssh-out'), '{ "loggedIn": true }\nActiveState=activating\nNRestarts=9\n');
  a = cli(['status']);
  assert.equal(a.code, 1);
  assert.match(a.out, /^claude-rc@saku: activating, restarts 9$/m);
});

// W195: information only: the exit code stays; anything but the VM's exact yes or no is unknown, never no
test('W195 claude-vm status: whether a reboot of the VM is due: yes, no, or unknown for any other answer; the exit code unchanged; its command in the VM', () => {
  installed();
  w(f('ssh-out'), '{ "loggedIn": true }\nActiveState=active\nNRestarts=0\n');
  const YES = 'VM reboot due: yes (updates wait for it; nothing reboots the VM by itself)', NO = 'VM reboot due: no', UNK = 'VM reboot due: unknown';
  const line = (x, rc = '0') => { w(f('reboot-due'), x); w(f('reboot-due-rc'), rc); const a = cli(['status']); return [a.code, tail(a.out)]; };
  for (const [x, want] of [['yes\n', YES], ['no\n', NO], ['', UNK], ['no \n', UNK], ['yes\x1b[2J\n', UNK], ['yes\nVM reboot due: no\n', UNK]]) assert.deepEqual(line(x), [0, want], JSON.stringify(x));
  assert.deepEqual(line('no\n', '255'), [0, UNK], 'ssh failed');
  w(f('ssh-out'), '{ "loggedIn": true }\nActiveState=failed\nNRestarts=0\n');
  assert.deepEqual(line('no\n'), [1, NO]);
  // the command itself, in a root of its own
  const cmd = sshLog().at(-1).match(/ (if \[ -e \/run\/reboot-required \].*)$/)[1], D = f('vmroot');
  const ask = () => spawnSync('/bin/sh', ['-c', cmd.replace(/\/(run|usr)\//g, `${D}/$1/`)], { encoding: 'utf8' }).stdout;
  const HOOK = `${D}/usr/share/update-notifier/notify-reboot-required`;
  assert.equal(ask(), '', 'no update-notifier: no answer, so unknown');
  w(HOOK);
  assert.equal(ask(), '', 'not executable: it never writes the file');
  fs.chmodSync(HOOK, 0o755);
  assert.equal(ask(), 'no\n');
  w(`${D}/run/reboot-required`);
  assert.equal(ask(), 'yes\n');
});

// W195: user-data is only read when a VM is made: a changed one never makes, remakes or removes a VM there is
test('W195: an install over a VM there is, with a changed user-data.tmpl, makes no disk, seed or VM and undefines none', () => {
  installed();
  fs.rmSync(f('log'));
  const S = join(T, 'src');
  for (const x of ['claude-vm', 'box']) fs.cpSync(join(OPS, x), join(S, x), { recursive: true });
  const ud = join(S, 'claude-vm/user-data.tmpl');
  w(ud, read(ud).replace('Automatic-Reboot "false"', 'Automatic-Reboot "maybe"'));
  assert.match(read(ud), /"maybe"/);
  const p = spawnSync(...capped(120, join(ALLOW, 'bash'), [join(S, 'claude-vm/install.sh')]), { encoding: 'utf8', input: '', env: ENV(), timeout: 130000 });
  assert.equal(p.status, 0, p.stdout + p.stderr);
  assert.equal(tail(p.stdout), 'claude-vm-install: stage 1 done, run verify');
  assert.ok(!log().some((l) => /^(virt-install --connect|cloud-localds|qemu-img (convert|resize)|virsh .*(undefine|destroy|define))/.test(l) || vmDiskImg(l)), log().join('\n'));
});

test('claude-vm status: the base, rules and links lines from the VM; a red line, no lines or no OK verdict fails (vm-parity R-3, R-7)', () => {
  installed();
  w(f('ssh-out'), '{ "loggedIn": true }\nActiveState=active\nNRestarts=0\n');
  let a = cli(['status']);
  assert.equal(a.code, 0, a.out);
  assert.match(a.out, /^base: 1111111 installed \(the pin\)\nrules: 2222222 installed \(the pin\)\nlinks: ok$/m);
  assert.ok(sshLog().some((l) => l.endsWith(' sudo /usr/local/lib/claude-vm/vm-sync-ops.sh base status')));
  w(f('base-out'), 'base: 1111111 installed (the pin)\nrules: not pinned (claude-vm base-advance pins it)\nlinks: ~/.claude/agents is not root\'s link to /opt/claude-vm/base/current/claude/agents\nvm-sync-ops: FAIL: base status: not all as it should be (above)\n');
  w(f('base-rc'), '1');
  a = cli(['status']);
  assert.equal(a.code, 1);
  assert.match(a.out, /^links: ~\/.claude\/agents is not root's link/m);
  assert.doesNotMatch(a.out, /vm-sync-ops: FAIL/);
  // fix round 1 items 4 and 5: a STALE line and the hooks line pass through; fix round 2 item 6: STALE is
  // information (the VM's status exits 0 with it; claude-vm-check alerts on the line itself)
  w(f('base-rc'), '0');
  w(f('base-out'), 'base: 1111111 installed (the pin)\nbase: pin behind origin/main by 3\nbase: STALE: pin 1111111 behind origin/main for over 24 h with changes in its copied files (run sudo claude-vm base-advance on the box)\nrules: 2222222 installed (the pin)\nlinks: ok\nhooks: stop gate errors in 24 h: 2 (each allowed a stop; journalctl -t claude-vm-hook in the VM)\nvm-sync-ops: OK: base status\n');
  a = cli(['status']);
  assert.equal(a.code, 0, a.out);
  assert.match(a.out, /^base: STALE: pin 1111111 behind origin\/main for over 24 h/m);
  assert.match(a.out, /^hooks: stop gate errors in 24 h: 2 /m);
  // exit 0 but no OK verdict, or no lines at all: unknown is a fail
  w(f('base-rc'), '0');
  w(f('base-out'), 'base: 1111111 installed (the pin)\n');
  assert.equal(cli(['status']).code, 1);
  w(f('base-out'), 'vm-sync-ops: OK: base status\n');
  a = cli(['status']);
  assert.equal(a.code, 1);
  assert.match(a.out, /^base: unknown \(vm-sync-ops: OK: base status\)$/m);
});

test('claude-vm base-advance: root only, two 40-hex shas or none, the VM\'s answer shown cleaned with its exit', () => {
  installed();
  const root = { env: { FAKE_USER: 'root' } };
  assert.match(cli(['base-advance']).out, /run with sudo/);
  w(f('ssh-out'), 'base 1111111111111111111111111111111111111111 installed\nrules: FAIL: x\x1b[2J\nvm-sync-ops: FAIL: base pin: a copy was not installed (above)\n');
  w(f('ssh-rc'), '1');
  let a = cli(['base-advance'], root);
  assert.equal(a.code, 1);
  assert.match(a.out, /^rules: FAIL: x\?\[2J$/m);
  assert.match(sshLog().at(-1), / -o BatchMode=yes vmadmin@192\.168\.123\.10 sudo \/usr\/local\/lib\/claude-vm\/vm-sync-ops\.sh base pin$/);
  const b = 'a'.repeat(40), p = 'b'.repeat(40);
  w(f('ssh-rc'), '0');
  a = cli(['base-advance', b, p], root);
  assert.equal(a.code, 0, a.out);
  assert.match(sshLog().at(-1), new RegExp(` sudo /usr/local/lib/claude-vm/vm-sync-ops\\.sh base pin ${b} ${p}$`));
  for (const bad of [[b], [b, 'x'], ['A'.repeat(40), p], [b, p, p], ['--', b]]) assert.equal(cli(['base-advance', ...bad], root).code, 2, bad.join(' '));
});

test('install refuses, changing nothing, when the Wi-Fi watchdog could not work: no Wi-Fi, two managers, no router, bad thresholds', () => {
  const cases = [
    [() => fs.rmSync(r('sys/class/net/wlp1s0'), { recursive: true }), /the Wi-Fi watchdog cannot work here: 0 Wi-Fi interfaces found/],
    [() => w(f('active'), ''), /the Wi-Fi watchdog cannot work here: neither NetworkManager nor networkd/],
    [() => w(f('ping-fail')), /the Wi-Fi watchdog cannot work here: the router \(192\.168\.1\.1\) does not answer ping now/],
    [() => { installed(); fs.rmSync(f('log')); const c = r('etc/selfhost-box/claude-vm.conf'); w(c, read(c).replace(/^WIFI_RESTART_MIN=.*$/m, 'WIFI_RESTART_MIN=5')); },
      /the Wi-Fi watchdog cannot work here: WIFI_RESTART_MIN=5: 7 to 60/],
    [() => fs.rmSync(r('etc/selfhost-box/box.conf')), /the Wi-Fi watchdog cannot work here: cannot read \S+box\.conf/],
  ];
  for (const [arrange, re] of cases) {
    fresh();
    arrange();
    const s0 = snap();
    for (const args of [[], ['--dry-run']]) {
      const a = install(args);
      assert.equal(a.code, 1, a.out);
      assert.match(a.out, re);
      assert.deepEqual(snap(), s0, String(re));
      assert.deepEqual(changes(), [], String(re));
    }
  }
});

test('the guest wall probes refuse bad arguments before probing anything', () => {
  const g = join(VM, 'guest/vm-wall-check.sh');
  const ok = ['192.168.123.1', '192.168.1.20', '192.168.1.1', '203.0.113.7', '100.101.102.103', 'box.tail1234.ts.net', '3100'];
  for (const bad of [[], ok.slice(0, 6), [...ok, '--private-only', 'x'], ok.map((x, i) => (i === 3 ? '203.0.113' : x)),
    ok.map((x, i) => (i === 5 ? 'a;b' : x)), ok.map((x, i) => (i === 6 ? '3100;1' : x)), [...ok, '--all']]) {
    const p = spawnSync(join(ALLOW, 'bash'), [g, ...bad], { encoding: 'utf8', env: { PATH: ALLOW } });
    assert.equal(p.status, 2, bad.join(' '));
  }
});

// --- claude-vm verify and enable (C5) ---
// The VM's answers by command: the setup stamp and settings (one print), the wall probes, vm-verify.
const VMSSH = `echo "ssh $*" >>"$FAKE/log"
c="\${*: -1}"
case "$c" in
  # G52's drills as the guard answers them (W146: each line's time now, as the guard's): the drill mark, a recorded trip ($FAKE/drill-miss: none); the test
  # mark, the plug pulled (the trip's state file marked for a rebuild, the VM shut off; $FAKE/test-miss: nothing
  # happens; $FAKE/test-not-own: not marked)
  "sudo systemd-run --quiet "*)
    g="$BOX_ROOT/var/log/claude-vm-guard" r="$BOX_ROOT/run/selfhost-box"; mkdir -p "$g"; echo "$c" >>"$FAKE/drills"
    # the escape drill's refused tries (G52 fix 1) leave no line, only their exit: 3 went through
    # ($FAKE/uring-open; $FAKE/core-left: a core file in its folder), 4 no answer ($FAKE/core-no-crash);
    # $FAKE/core-report: a crash report in /var/crash
    case "$c" in
      *"syscall(425, "*) [ ! -f "$FAKE/uring-open" ] || exit 3; exit 0 ;;
      *"kill -SEGV "*) [ ! -f "$FAKE/core-report" ] || echo 1 >"$FAKE/cores"; [ ! -f "$FAKE/core-left" ] || exit 3
        [ ! -f "$FAKE/core-no-crash" ] || exit 4; exit 0 ;;
      # $FAKE/<what>-miss: that drill leaves no line in the record ($FAKE/kill-in-move: verify stopped by the
      # moved launcher folder's drill, G52 fix 2)
      *'mv -T $b $b.drill'*) [ ! -f "$FAKE/kill-in-move" ] || kill -TERM "$PPID"; [ ! -f "$FAKE/moved-miss" ] || exit 0 ;;
      *setsid*) [ ! -f "$FAKE/flood-miss" ] || exit 0 ;;
      *strace*) [ ! -f "$FAKE/strace-miss" ] || exit 0 ;;
      *.local/bin*) [ ! -f "$FAKE/launcher-miss" ] || exit 0 ;;
    esac
    # every drill runs under the maint mark ($FAKE/maint-off: one did not)
    [ -e "$r/claude-vm-guard.maint" ] || echo "$c" >>"$FAKE/maint-off"
    # a refused memory read (fix 1 item 13) and strace's attach are a weak alert, the rest trips (the flood's by
    # its sign-in read, after its attaches' alerts)
    k='"trip","x"'; case "$c" in
      *'mv -T $b $b.drill'*) k='"trip","a watched folder was moved or replaced (x)",true' ;;
      *setsid*) echo '{"time":'"$(date +%s)"',"drill":["alert","mem","x"]}' >>"$g/record.jsonl"; k='"trip","the sign-in read by x",true' ;;
      *ptrace*|*strace*) k='"alert","mem","x"' ;;
    esac
    # a line made while the guard is down ($FAKE/guard-down): $FAKE/late-lost loses it
    if [ -e "$FAKE/guard-down" ] && [ -f "$FAKE/late-lost" ]; then :
    elif [ -e "$r/claude-vm-guard.drill" ]; then [ -f "$FAKE/drill-miss" ] || echo '{"time":'"$(date +%s)"',"drill":['"$k"']}' >>"$g/record.jsonl"
    elif [ -e "$r/claude-vm-guard.test" ] && [ ! -f "$FAKE/test-miss" ]; then
      n="$(date +%s)"; echo '{"time":'"$n"',"test":["trip","x"]}' >>"$g/record.jsonl"; o=true; [ ! -f "$FAKE/test-not-own" ] || o=false
      printf '{"time": %s, "why": "the test trip: x", "rebuild": %s}\\n' "$n" "$o" >"$BOX_ROOT/var/lib/selfhost-box/claude-vm-guard.tripped"
      # W114 gap 1: the trip's incident folder ($FAKE/no-incident: none; $FAKE/old-journal: its journal copy cut
      # the newest lines)
      if [ ! -f "$FAKE/no-incident" ]; then
        i="$g/incidents/$(date -u -d "@$n" +%Y%m%dT%H%M%SZ)-test"; mkdir -p "$i"
        printf '{"time": %s, "why": "the test trip: x", "rebuild": %s, "test": true}\\n' "$n" "$o" >"$i/trip.json"
        gzip -c "$g/record.jsonl" >"$i/record.jsonl.gz"
        j="$n"; [ ! -f "$FAKE/old-journal" ] || j=$((n - 3600))
        echo "$(date -u -d "@$j" +%Y-%m-%dT%H:%M:%S).123456+0000 box kernel: x" | gzip >"$i/journal.txt.gz"
        echo '{"record": "copied", "journal": "copied"}' >"$i/copy.json"
      fi
      for d in "$FAKE"/dom/*; do echo "shut off" >"$d/state"; done
    fi ;;
  *"cd /etc/claude-code && cat /var/lib/claude-vm/setup.sha managed-settings.json phone-*.json term-*.json") cat "$FAKE/vm-print" ;;
  *vm-wall-check*)
    # $FAKE/kill-at-<n>: the n-th wall check kills verify (fix 1b item 9), as a Ctrl-C or a lost ssh would
    n=$(($(cat "$FAKE/wall-checks" 2>/dev/null || echo 0) + 1)); echo "$n" >"$FAKE/wall-checks"
    [ ! -e "$BOX_ROOT/run/selfhost-box/claude-vm-check.verify" ] || echo "$n" >>"$FAKE/verify-mark"
    [ ! -f "$FAKE/kill-at-$n" ] || kill -TERM "$PPID"
    # the guard's record: the fence's drops ($FAKE/no-drops: none)
    mkdir -p "$BOX_ROOT/var/log/claude-vm-guard"
    [ -f "$FAKE/no-drops" ] || printf '{"t":"tick","state":"running","started":0,"drops":3,"armed":true,"kept":false,"now":%s,"maint":true}\\n' "$(($(date +%s) + 2))" >>"$BOX_ROOT/var/log/claude-vm-guard/record.jsonl"
    case "$c" in *--private-only) [ ! -f "$FAKE/wall-fail-private" ] ;; *) [ ! -f "$FAKE/wall-fail" ] ;; esac ;;
  "sudo nft list table inet claude_guest_wall >/dev/null") [ ! -f "$FAKE/no-guest-wall" ] ;;
  *"/usr/local/sbin/vm-verify "*) cat "$FAKE/vm-verify-out"; exit "$(cat "$FAKE/vm-verify-rc" 2>/dev/null || echo 0)" ;;
  # verify's steps 5 and 6 (C7): $FAKE/<op>-fail makes that op fail; after the reboot $FAKE/units-fail-rebooted does
  *"/usr/local/sbin/vm-verify-ops push-make "*) [ ! -f "$FAKE/push-make-fail" ] || { echo "vm-verify-ops: FAIL: x has 10 MB free"; exit 1; }; echo "vm-verify-ops: OK: 5 branches" ;;
  *"/usr/local/sbin/vm-verify-ops push-clean "*) [ ! -f "$FAKE/push-clean-fail" ] || { echo "vm-verify-ops: FAIL: cannot remove"; exit 1; }; echo "vm-verify-ops: OK: 5 verify branches removed" ;;
  # W111: the sync's test branches; sync-clean says where the VM has box/pc/verify-<hex> ($FAKE/vm-pc, from verify-serve)
  *"/usr/local/sbin/vm-verify-ops sync-make "*) [ ! -f "$FAKE/sync-make-fail" ] || { echo "vm-verify-ops: FAIL: x has no origin/main"; exit 1; }
    : >"$FAKE/sync-made"; echo "vm-verify-ops: OK: 2 branches vm/verify-x-{ok,trust} in x on origin/main 0123456789ab" ;;
  *"/usr/local/sbin/vm-verify-ops sync-clean "*) set -- $c; [ ! -f "$FAKE/sync-clean-fail" ] || { echo "vm-verify-ops: FAIL: cannot remove"; exit 1; }
    n=0; [ ! -f "$FAKE/sync-made" ] || n=2; rm -f "$FAKE/sync-made"
    echo "vm-verify-ops: OK: $n verify branches removed from $4; box/pc/verify-$5 at $({ [ ! -f "$FAKE/vm-pc-lost" ] && cat "$FAKE/vm-pc"; } 2>/dev/null || echo none)" ;;
  *"/usr/local/sbin/vm-verify-ops units "*) [ ! -f "$FAKE/units-fail" ] && { [ ! -f "$FAKE/units-fail-rebooted" ] || [ ! -f "$FAKE/rebooted" ]; } ||
    { echo "vm-verify-ops: FAIL: folder trust is not intact"; exit 1; }; echo "vm-verify-ops: OK: units" ;;
  # term-check's look at every session unit, a blank line between as systemd prints it ($FAKE/rc-state: claude-rc@'s)
  "systemctl show -p ActiveState --value claude-rc@"*) for u in \${c#systemctl show -p ActiveState --value }; do
    case "$u" in claude-rc@*) cat "$FAKE/rc-state" 2>/dev/null || echo inactive ;; claude-term@*) cat "$FAKE/term-state" ;; *) echo inactive ;; esac; echo; done ;;
  # a123: the term route's op (its window this second; $FAKE/term-fail: its FAIL; $FAKE/term-act: the guard acts in it)
  # ($FAKE/term-act-late: the VM's clock 10 s behind, its window ends before the act the box's guard records)
  *"/usr/local/sbin/vm-verify-ops term-window "*) n="$(date +%s)"; echo "term-check: PASS attach refuses a bad name"
    m=$n; [ ! -f "$FAKE/term-act-late" ] || m=$((n - 9))
    echo "term-window: guard-window $((m - 1)) $m"
    [ ! -f "$FAKE/term-act" ] && [ ! -f "$FAKE/term-act-late" ] || { mkdir -p "$BOX_ROOT/var/log/claude-vm-guard"; echo '{"time":'"$n"',"act":["alert","mem","x"],"mode":"login"}' >>"$BOX_ROOT/var/log/claude-vm-guard/record.jsonl"; }
    # A140: $FAKE/term-planted: a FAIL text quoting a terminal that holds the OK line; term-rc: the OK line, but exit 1;
    # term-note: a note of the op's cleanup after its OK; term-other: another run sets the guard's mark meanwhile
    [ ! -f "$FAKE/term-other" ] || touch "$BOX_ROOT/run/selfhost-box/claude-vm-guard.maint"
    [ ! -f "$FAKE/term-planted" ] || { printf '%s\\n' 'term-check: FAIL options: got x' 'vm-verify-ops: OK: term route (1 checks)' 'vm-verify-ops: FAIL: term route: options'; exit 0; }
    [ ! -f "$FAKE/term-fail" ] || { echo "vm-verify-ops: FAIL: term route: a window could run a shell"; exit 1; }; echo "vm-verify-ops: OK: term route (31 checks)"
    [ ! -f "$FAKE/term-note" ] || echo "term-window: NOT removed branch x"
    [ ! -f "$FAKE/term-rc" ] || exit 1 ;;
  # root's count of crash and core files (the escape drill)
  "sudo find /var/crash /var/lib/apport/coredump /var/lib/systemd/coredump -mindepth 1 2>/dev/null | wc -l") cat "$FAKE/cores" 2>/dev/null || echo 0 ;;
  "test -x /usr/bin/strace") [ ! -f "$FAKE/no-strace" ] ;;
  # the launcher folder back after its drill moved it ($FAKE/bin-left: still at .local/bin.drill)
  # (the marks there when it is: $FAKE/marks-at-back)
  "test -d /home/claude/.local/bin && test ! -e /home/claude/.local/bin.drill") r="$BOX_ROOT/run/selfhost-box"
    echo $([ ! -e "$r/claude-vm-guard.maint" ] || echo maint) $([ ! -e "$r/claude-vm-guard.drill" ] || echo drill) >>"$FAKE/marks-at-back"
    [ ! -f "$FAKE/bin-left" ] ;;
  "systemctl is-active "*) for u in \${c#systemctl is-active }; do [ -f "$FAKE/inactive" ] && echo inactive || echo active; done ;;
  # as systemd prints it: a blank line between units (A84 run 21: the join read "0  0  0" and failed)
  "systemctl show -p NRestarts --value "*) s=; for u in \${c#systemctl show -p NRestarts --value }; do printf "$s"; s='\\n'; cat "$FAKE/nrestarts" 2>/dev/null || echo 0; done ;;
  # each session's core limit (fix 1 item 2; $FAKE/core-on: one may dump)
  "for p in \\$(systemctl show -p MainPID --value "*prlimit*) for u in 1 2 3; do echo "0 0"; done; [ ! -f "$FAKE/core-on" ] || echo "0 unlimited" ;;
  # claude's processes' environments, as claude (fix 1 item 6): $FAKE/env-<what> adds that variable's name;
  # $FAKE/env-unread: none read
  "sudo -u claude /usr/bin/python3 -I -") cat >"$FAKE/env-script"; [ -f "$FAKE/env-unread" ] && echo "read 0 0" || echo "read 7 1"
    for v in "$FAKE"/env-var-*; do [ ! -e "$v" ] || echo "var \${v##*/env-var-}"; done ;;
  # G52 fix 2 (triage 2 item 6): the API and bridge address names in a Claude Code process's environment, as root:
  # $FAKE/api-var-<name> adds that name; $FAKE/api-unseen: none read
  "sudo /usr/bin/python3 -I - /home/claude/.local/share/claude/versions/") cat >"$FAKE/api-env-script"
    [ -f "$FAKE/api-unseen" ] && echo "seen 0" || echo "seen 5"
    for v in "$FAKE"/api-var-*; do [ ! -e "$v" ] || echo "var \${v##*/api-var-}"; done ;;
  # G52 fix 1 item 11: an allowed name looked up from the VM ($FAKE/no-getent: no answer)
  "getent ahostsv4 api.anthropic.com") [ ! -f "$FAKE/no-getent" ] || exit 2; printf '160.79.104.10   STREAM api.anthropic.com\n160.79.104.10   DGRAM\n' ;;
  # fix 2 R6: the VM's clock synced ($FAKE/ntp-sync: another answer; $FAKE/ntp-after <n>: no until the n-th ask)
  "timedatectl show -p NTPSynchronized --value") if [ -f "$FAKE/ntp-after" ]; then n=$(($(cat "$FAKE/ntp-n" 2>/dev/null || echo 0) + 1)); echo "$n" >"$FAKE/ntp-n"
      [ "$n" -ge "$(cat "$FAKE/ntp-after")" ] && echo yes || echo no; else cat "$FAKE/ntp-sync" 2>/dev/null || echo yes; fi ;;
  "cat /proc/sys/kernel/random/boot_id") cat "$FAKE/boot_id" 2>/dev/null || echo 11111111-2222-3333-4444-555555555555 ;;
  # W114 gap 5: the VM's journal size, its oldest line and its audit files, oldest first as sort -n gives them
  # ($FAKE/vmlogs: other figures)
  "sudo journalctl --disk-usage; "*) if [ -f "$FAKE/vmlogs" ]; then cat "$FAKE/vmlogs"; else
    n="$(date +%s)"; echo "Archived and active journals take up 1.2G in the file system."; echo "$((n - 40 * 86400)).5 vm kernel: x"
    # A151: 30 full files in 4 days, as on 12-25: room for 320, so not full
    for i in {30..1}; do echo "$((n - i * 11520)).5 33554432"; done; fi ;;
  # triage 1 item 11: the journald and auditd settings as they act ($FAKE/jd-extra: a later drop-in, $FAKE/ad-extra:
  # later auditd lines, $FAKE/no-logconf: nothing)
  "sudo systemd-analyze cat-config systemd/journald.conf; echo @@auditd; sudo cat /etc/audit/auditd.conf") [ ! -f "$FAKE/no-logconf" ] || exit 1
    printf '# /etc/systemd/journald.conf\n[Journal]\n#Storage=auto\n#SystemMaxUse=\n\n# /etc/systemd/journald.conf.d/60-claude-guard.conf\n[Journal]\nStorage=persistent\nSystemMaxUse=4G\n'
    [ ! -f "$FAKE/jd-extra" ] || { printf '\n# /etc/systemd/journald.conf.d/99-other.conf\n[Journal]\n'; cat "$FAKE/jd-extra"; }
    printf '@@auditd\nlog_file = /var/log/audit/audit.log\nmax_log_file = 8\nnum_logs = 5\nmax_log_file_action = ROTATE\nq_depth = 8192\nmax_log_file = 32\nnum_logs = 320\n'
    cat "$FAKE/ad-extra" 2>/dev/null; true ;;
  "sudo systemctl reboot") [ -f "$FAKE/no-reboot" ] || { b="$(head -c 8 "$FAKE/boot_id" 2>/dev/null | tr 0-8 1-9)" || b=""; echo "\${b:-66666666}-2222-3333-4444-555555555555" >"$FAKE/boot_id"; : >"$FAKE/rebooted"; }; exit 255 ;;
  "sudo /usr/local/sbin/vm-loadtest") "$FAKE/vm-loadtest" ;;
  # needrestart: $FAKE/nr-restarts restarts the stream (a new pid), $FAKE/nr-fail fails
  "systemctl show -p MainPID --value claude-guard-stream.service auditd.service") cat "$FAKE/stream-pid" 2>/dev/null || echo 412; echo; echo 388 ;;
  # W195: whether a reboot is due, as the VM answers ($FAKE/reboot-due: another answer, $FAKE/reboot-due-rc: ssh's exit)
  "if [ -e /run/reboot-required ]"*) cat "$FAKE/reboot-due" 2>/dev/null || echo no; exit "$(cat "$FAKE/reboot-due-rc" 2>/dev/null || echo 0)" ;;
  # W195: needrestart's conf read by the real perl, from $FAKE/needrestart.conf; apt's value ($FAKE/auto-reboot: another)
  "perl -e '"*) eval "/usr/bin/\${c%% /etc/needrestart/*} $FAKE/needrestart.conf \${c##*/needrestart.conf }" ;;
  "apt-config --format '%v%n' dump Unattended-Upgrade::Automatic-Reboot") [ ! -f "$FAKE/apt-fail" ] || exit 255; cat "$FAKE/auto-reboot" 2>/dev/null || echo false ;;
  "sudo needrestart -r a -q") [ ! -f "$FAKE/nr-restarts" ] || echo 999 >"$FAKE/stream-pid"; [ ! -f "$FAKE/nr-fail" ] ;;
  # the sessions started: a lookup from the VM, a connection, allow4 filled ($FAKE/no-<what>: not that one)
  # (dated 2 s on, as the fence's drops above: verify wants them no older than its start, and WSL's clock steps back: W182)
  "sudo sh -c 'mkdir -p /etc/systemd/system/multi-user.target.wants && "*)
    g="$BOX_ROOT/var/log/claude-vm-guard"; mkdir -p "$g"
    [ -f "$FAKE/no-dns" ] || printf '{"t":"dns","name":"api.anthropic.com","from":"192.168.123.10","now":%s,"maint":true}\\n' "$(($(date +%s) + 2))" >>"$g/record.jsonl"
    [ -f "$FAKE/no-conn" ] || printf '{"t":"conn","line":"[1765000000.1] [NEW] tcp 6 120 SYN_SENT src=192.168.123.10","now":%s,"maint":true}\\n' "$(($(date +%s) + 2))" >>"$g/record.jsonl"
    # W114 gap 3: a connection's end with its byte counts
    [ -f "$FAKE/no-connend" ] || printf '{"t":"connend","proto":"tcp","src":"192.168.123.10","dst":"203.0.113.3","dport":443,"out_b":120,"in_b":4000,"now":%s,"maint":true}\\n' "$(($(date +%s) + 2))" >>"$g/record.jsonl"
    [ -f "$FAKE/no-allow4" ] || : >"$FAKE/allow4-filled"
    [ ! -f "$FAKE/ssh-fail" ] ;;
  # (triage 2 fix 5) $FAKE/term-act-start: the guard acts while claude-term@ starts; the op begins the next second
  *"systemctl start --quiet claude-term@"*) [ ! -f "$FAKE/term-act-start" ] || { n="$(date +%s)"; mkdir -p "$BOX_ROOT/var/log/claude-vm-guard"
    echo '{"time":'"$n"',"act":["alert","mem","x"],"mode":"login"}' >>"$BOX_ROOT/var/log/claude-vm-guard/record.jsonl"
    while [ "$(date +%s)" = "$n" ]; do :; done; }
    [ ! -f "$FAKE/ssh-fail" ] ;;
  *) [ ! -f "$FAKE/ssh-fail" ] ;;
esac`;
// verify's step 5 as the owner: the box-push checks and the bundle answer from $FAKE (each has its own tests).
const RUNUSER = `echo "runuser $*" >>"$FAKE/log"
# W107 slice 7: the leak scan as the proxy's user (its own tests run the real one): a sign-in held, then the scan
case "$*" in
  "-u claude-signin -- /usr/bin/env -i "*" test -s "*) [ -s "\${@: -1}" ]; exit ;;
  # a123: verify's hop refusals, as claude-phone (here the test's user)
  "-u claude-phone -- "*) shift 3; exec "$@" ;;
  "-u claude-signin -- /usr/bin/env -i "*" scan "*) cat >/dev/null
    [ ! -f "$FAKE/scan-hit" ] || { echo "HIT tar:./home/claude/x first16"; echo "scan: FAIL hits=1"; exit 1; }
    echo "scan: OK files=3 bytes=10"; exit 0 ;;
esac
[ "$1 $2 $3 $4 $5" = "-u owner -- /usr/bin/env -i" ] || exit 99
case "$*" in
  *claude-vm-verify-push.sh*) cat "$FAKE/verify-push-out" ;;
  *claude-vm-bundle.sh) cat "$FAKE/bundle-out" ;;
  # W111: box-sync-serve's part (claude-vm verify-serve; its own test runs the real one): $FAKE/serve-<op>-out instead
  *"claude-vm.sh verify-serve "*) set -- "\${@: -3}"; [ ! -f "$FAKE/serve-$3-out" ] || { cat "$FAKE/serve-$3-out"; exit 1; }
    case "$3" in push) echo "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" >"$FAKE/vm-pc"; echo "claude-vm: OK: pc/verify-$2 pushed at $(cat "$FAKE/vm-pc")" ;;
      clean) rm -f "$FAKE/vm-pc"; echo "claude-vm: OK: pc/verify-$2 removed" ;; gone) echo "claude-vm: OK: no verify-$2 ref in $1 or held/$1" ;; esac ;;
  *) exit 98 ;;
esac`;
const TS = `case "$*" in "ip -4") echo 100.101.102.103 ;; "status --json") printf '{\\n  "Self": {\\n    "DNSName": "box.tail1234.ts.net.",\\n    "OS": "linux"\\n  }\\n}\\n' ;;
  "serve status --json") printf '{ "Web": { "x": { "Handlers": { "/": { "Proxy": "http://127.0.0.1:3100" } } } } }\\n' ;; esac`;
const PASSF = () => r(`${ST}/claude-vm-verify.pass`);
const RCU = 'claude-rc@selfhost-blueprint.service claude-rc@tora-v2.service claude-rc@saku.service';
const TMU = 'claude-tmux@selfhost-blueprint.service claude-tmux@tora-v2.service claude-tmux@saku.service';
const TERMU = 'claude-term@selfhost-blueprint.service claude-term@tora-v2.service claude-term@saku.service';
// G52 fix 1 item 8: the session units' links made and removed by one root shell in vmadmin's session, never by
// `systemctl enable` or `disable` (pid 1's write trips the guard); as a pattern ending the ssh line
const WANTS = '/etc/systemd/system/multi-user.target.wants';
const reEsc = (x) => x.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const UON = (us) => `sudo sh -c 'mkdir -p ${WANTS} && ${us.split(' ').map((u) => `ln -sfn /etc/systemd/system/${u.split('@')[0]}@.service ${WANTS}/${u} && `).join('')}systemctl daemon-reload && systemctl start --quiet ${us}; s=$?; sleep 1; exit $s'`;
const UOFF = (us) => `sudo sh -c 'rm -f ${us.split(' ').map((u) => `${WANTS}/${u}`).join(' ')} && systemctl daemon-reload && systemctl stop --quiet ${us}; s=$?; sleep 1; exit $s'`;
const ON = (us) => new RegExp(`^ssh .* ${reEsc(UON(us))}$`), OFF = (us) => new RegExp(`^ssh .* ${reEsc(UOFF(us))}$`);
const OFFALL = OFF(`${RCU} ${TMU} ${TERMU}`);
// W195: as Ubuntu's needrestart.conf ends: its own overrides, then each file of conf.d; the guest's file and <extra>
const nrConf = (extra = '') => {
  w(f('nr.d/claude-guard.conf'), read(join(VM, 'guest/claude-guard-needrestart.conf')));
  w(f('nr.d/z.conf'), extra);
  w(f('needrestart.conf'), `$nrconf{override_rc} = { qr(^dbus) => 0, qr(^getty@.+\\.service) => 0 };
foreach my $fn (sort <${f('nr.d')}/*.conf>) { eval do { local(@ARGV, $/) = $fn; <>}; die "Error parsing $fn: $@" if($@); }\n`);
};
function verifyReady() {
  installed();
  nrConf();
  exe(join(BIN, 'ssh'), VMSSH);
  exe(join(BIN, 'tailscale'), TS);
  exe(join(BIN, 'runuser'), RUNUSER);
  w(f('verify-push-out'), 'verify: push: one commit to a test remote: ok\nclaude-vm-verify-push: PASS (5 of 5)\n');
  w(f('bundle-out'), 'claude-vm-bundle: OK: 3 repos bundled and checked\n');
  w(f('vm-print'), 'stamp\n{"managed":1}\n{"phone":1}\n');
  w(f('vm-verify-out'), 'verify: settings current: ok\nvm-verify: PASS (17 of 17)\n');
  // claude-vm-check's part in the drill, as it does it: not while verify's pause file is there; a host
  // table that fails verify is loaded again and the reload time kept ($FAKE/check-off: the timer is off); 5 s
  // ahead, since a PC clock that steps back between the two (seen under WSL, 1 s every 31 s) would fail verify
  exe(f('on-sleep'), `[ ! -f "$FAKE/check-off" ] && [ ! -f "$BOX_ROOT/run/selfhost-box/claude-vm-check.pause" ] || exit 0
"$BOX_ROOT/usr/local/sbin/claude-vm-wall" verify >/dev/null 2>&1 && exit 0
echo "check reload" >>"$FAKE/log"
"$BOX_ROOT/usr/local/sbin/claude-vm-wall" load >/dev/null && echo $(($(date +%s) + 5)) >"$BOX_ROOT/var/lib/selfhost-box/claude-vm-check.wall-reloaded"`);
  w(r(`${ST}/claude-vm-sync/.last-run`), `last-run ${Math.floor(Date.now() / 1000) - 30} 4\n`);
  fs.rmSync(f('log'));
}
const root = { env: { FAKE_USER: 'root' } };

// A137: the terminal's own checks before a whole verify: the unit started, checked and stopped again; no stamp.
test('A137 term-check: only root, the route on, the units stopped, no install or verify under way; the op\'s verdict is its own; the unit stopped and the mark gone either way', () => {
  proxyOn();
  verifyReady();
  const mark = r('run/selfhost-box/claude-vm-guard.maint');
  const acts = () => sshLog().filter((l) => /claude-term@|term-window/.test(l)).map((l) => l.match(/systemctl (show|start|stop)|term-window/)[0]);
  fs.rmSync(r(PASSF().slice(r('').length)), { force: true });
  assert.match(cli(['term-check']).out, /FAIL: run with sudo/);
  w(f('term-state'), 'active');
  let a = cli(['term-check'], root);
  assert.equal(a.code, 1);
  assert.match(a.out, /a session unit in the VM is on \(active\): this check is for after an install/);
  assert.deepEqual(acts(), ['systemctl show']);
  w(f('term-state'), 'inactive');
  // A140 (security review 1): the mark loosens the guard, so never beside any live session, nor another run's mark
  w(f('rc-state'), 'active');
  assert.match(cli(['term-check'], root).out, /a session unit in the VM is on \(active\)/);
  fs.rmSync(f('rc-state'));
  w(r('var/lib/selfhost-box/claude-vm-enabled'));
  assert.match(cli(['term-check'], root).out, /FAIL: Claude's sessions are enabled/);
  fs.rmSync(r('var/lib/selfhost-box/claude-vm-enabled'));
  assert.ok(!fs.existsSync(mark), 'a refusal sets no mark');
  for (const min of [0, 20]) {
    w(mark);
    fs.utimesSync(mark, Date.now() / 1000 - min * 60, Date.now() / 1000 - min * 60);
    a = cli(['term-check'], root);
    assert.match(a.out, /FAIL: an install or a verify is running/, `a mark ${min} min old`);
    assert.ok(fs.existsSync(mark), 'another run\'s mark stays');
  }
  fs.rmSync(mark);
  const LOCK = r('run/selfhost-box/claude-vm-install.lock');
  w(LOCK);
  const h = holdLock(LOCK, '-s');
  try { assert.match(cli(['term-check'], root).out, /FAIL: an install or a verify is running/, 'an install without a mark'); } finally { h(); }
  fs.rmSync(f('log'));
  a = cli(['term-check'], root);
  assert.equal(a.code, 0, a.out);
  assert.equal(tail(a.out), 'term-check: PASS: run verify');
  assert.deepEqual(acts(), ['systemctl show', 'systemctl start', 'term-window', 'systemctl stop']);
  assert.ok(!fs.existsSync(mark) && !fs.existsSync(PASSF()));
  w(f('term-note'));
  assert.equal(tail(cli(['term-check'], root).out), 'term-check: PASS: run verify', 'a cleanup note after the verdict');
  fs.rmSync(f('term-note'));
  for (const [k, why] of [['term-planted', /FAIL: term-check: vm-verify-ops: FAIL: term route: options$/m], ['term-rc', /^claude-vm: FAIL: term-check: /m]]) {
    w(f(k));
    a = cli(['term-check'], root);
    assert.equal(a.code, 1, k);
    assert.match(a.out, why);
    fs.rmSync(f(k));
  }
  w(f('term-other'));
  assert.equal(cli(['term-check'], root).code, 0);
  assert.ok(fs.existsSync(mark), 'the mark of a verify begun meanwhile stays');
  fs.rmSync(mark);
  fs.rmSync(f('term-other'));
  w(f('term-fail'));
  fs.rmSync(f('log'));
  a = cli(['term-check'], root);
  assert.equal(a.code, 1);
  assert.match(a.out, /^claude-vm: FAIL: term-check: vm-verify-ops: FAIL: term route: a window could run a shell$/m);
  assert.deepEqual(acts(), ['systemctl show', 'systemctl start', 'term-window', 'systemctl stop']);
  assert.ok(!fs.existsSync(mark));
  w(r('var/lib/claude-vm/phone-off'));
  assert.match(cli(['term-check'], root).out, /FAIL: the phone route is off/);
});

// a123 (decoupled, log.md): the term checks run with the route on, in the stamp as term=; the PASS never depends on them;
// enable links claude-term@ only on term=pass, else says why the phone terminal stays off.
test('a123 verify: the phone route\'s checks give term=pass or the first failing check; the PASS and its count never change; enable links claude-term@ only on pass', () => {
  proxyOn();
  verifyReady();
  w(r('var/lib/claude-signin/state/state.json'), '{"real": {}}');
  let a = cli(['verify'], root);
  assert.equal(a.code, 0, a.out);
  assert.equal(tail(a.out), 'verify: PASS (68 of 68)');
  for (const c of ['phone route: sshd for claude-phone', 'phone route: drop-in last', 'phone route: every key line restricted', 'phone route: hop refusals',
    'VM: the term route on claude-term@selfhost-blueprint', 'guard: no act during the term window']) assert.match(a.out, new RegExp(`^verify: term: ${reEsc(c)}: ok$`, 'm'), a.out);
  assert.match(a.out, /^verify:   term-window: guard-window \d+ \d+$/m);
  assert.ok(sshLog().some((l) => / systemctl start --quiet claude-term@selfhost-blueprint\.service$/.test(l)));
  assert.ok(sshLog().some((l) => / sudo \/usr\/local\/sbin\/vm-verify-ops term-window selfhost-blueprint [0-9a-f]{8}$/.test(l)));
  assert.match(read(PASSF()), / term=pass\n$/);
  let e = cli(['enable'], root);
  assert.deepEqual(e, { code: 0, out: 'enabled 3 units\n' });
  assert.ok(sshLog().at(-1).endsWith(` ${UOFF(TMU)} && ${UON(`${RCU} ${TERMU}`)}`), sshLog().at(-1));
  // each failing piece: verify still passes with the same count; term= names the first failing check
  // (triage 1 fix 3) a phone-off since verify: the phone terminal stays off
  const stayOff = 'the phone terminal stays off: the phone route is off or not yet set up by sudo claude-vm-install\nenabled 3 units\n';
  w(r('var/lib/claude-vm/phone-off'));
  e = cli(['enable'], root);
  assert.deepEqual(e, { code: 0, out: stayOff });
  assert.ok(sshLog().at(-1).endsWith(` ${UOFF(`${TMU} ${TERMU}`)} && ${UON(RCU)}`), sshLog().at(-1));
  fs.rmSync(r('var/lib/claude-vm/phone-off'));
  // (triage 2 fix 4) the route on but not set up on the box (no drop-in, or no keys file): the phone terminal stays off
  for (const p of [PHDROP, PHKEYS]) {
    fs.renameSync(r(p), r(`${p}.x`));
    e = cli(['enable'], root);
    assert.deepEqual(e, { code: 0, out: stayOff }, p);
    assert.ok(sshLog().at(-1).endsWith(` ${UOFF(`${TMU} ${TERMU}`)} && ${UON(RCU)}`), sshLog().at(-1));
    fs.renameSync(r(`${p}.x`), r(p));
  }
  const cases = [
    // (triage 2 fix 5) an act while claude-term@ starts, before the op: in the window
    [() => w(f('term-act-start')), 'guard--no-act-during-the-term-window'],
    // (triage 1 fix 6) the window on the box's clock: an act after the VM's window but within the op still fails it
    [() => w(f('term-act-late')), 'guard--no-act-during-the-term-window'],
    [() => w(f('term-act')), 'guard--no-act-during-the-term-window'],
    [() => w(f('term-planted')), 'VM--the-term-route-on-claude-term-selfhost-blueprint'], // A140: the OK line inside a FAIL text
    [() => { fs.rmSync(f('term-planted')); w(f('term-rc')); }, 'VM--the-term-route-on-claude-term-selfhost-blueprint'],
    [() => w(f('term-fail')), 'VM--the-term-route-on-claude-term-selfhost-blueprint'],
    [() => fs.appendFileSync(r(PHKEYS), `ssh-ed25519 AAAAC3NzaC1lZDI1NTE5${'D'.repeat(43)} bare\n`), 'phone-route--every-key-line-restricted'],
    [() => w(r('etc/ssh/sshd_config.d/zz-later.conf'), 'X11Forwarding no\n'), 'phone-route--drop-in-last'],
    [() => w(r(PHDROP), read(r(PHDROP)).replace('  DisableForwarding yes\n', '')), 'phone-route--sshd-for-claude-phone'],
  ];
  for (const [arrange, why] of cases) {
    arrange();
    fs.rmSync(f('boot_id'), { force: true }); // the fake's boot ids run out after a few reboots
    a = cli(['verify'], root);
    assert.equal(a.code, 0, a.out);
    assert.equal(tail(a.out), 'verify: PASS (68 of 68)', why);
    assert.match(read(PASSF()), new RegExp(` term=fail:${reEsc(why)}\\n$`), a.out);
    e = cli(['enable'], root);
    assert.equal(e.out, `the phone terminal stays off: verify's term checks did not pass (${why})\nenabled 3 units\n`);
    assert.ok(sshLog().at(-1).endsWith(` ${UOFF(`${TMU} ${TERMU}`)} && ${UON(RCU)}`), sshLog().at(-1));
  }
  // a stamp from before a123 (no term=) is read; the phone terminal stays off
  w(PASSF(), read(PASSF()).replace(/ term=\S+/, ''));
  e = cli(['enable'], root);
  assert.equal(e.out, "the phone terminal stays off: verify's term checks did not pass (no-term-checks-in-this-verify)\nenabled 3 units\n");
});

// G52 hole 9 fix 2 R6: with the proxy on, verify needs the VM's clock synced over NTP (its time only from ntp4),
// asked right after the walls' first check and waited for up to a minute.
test('fix 2 R6 and W107 slice 7: verify with SIGNIN_PROXY=on checks the VM\'s clock synced (up to a minute) and runs the leak scan; off does neither', () => {
  const conf = r('etc/selfhost-box/claude-vm.conf');
  w(conf, read(conf).replace(/^SIGNIN_PROXY=off$/m, 'SIGNIN_PROXY=on'));
  verifyReady();
  w(r('var/lib/claude-signin/state/state.json'), '{"real": {}}');
  const asks = () => log().filter((l) => /^ssh .* timedatectl show -p NTPSynchronized --value$/.test(l)).length;
  let a = cli(['verify'], root);
  assert.equal(a.code, 0, a.out);
  assert.equal(tail(a.out), 'verify: PASS (68 of 68)');
  assert.match(a.out, /^scan: OK files=3 bytes=10\nverify: leak scan: no real value of the box's sign-in in the VM: ok$/m);
  // review 1: the VM's tar and the scan both run while the units are up (after their start, before any stop)
  const L7 = log(), on7 = L7.findIndex((l) => /^ssh .*systemctl start --quiet claude-rc@/.test(l));
  const tar7 = L7.findIndex((l) => /^ssh .*tar -C \/ /.test(l));
  const scan7 = L7.findIndex((l) => /^runuser -u claude-signin -- .* scan --state-dir \S+\/var\/lib\/claude-signin\/state --uid 0 --tar - /.test(l));
  assert.ok(on7 >= 0 && tar7 > on7 && scan7 > on7, L7.join('\n'));
  assert.ok(!L7.slice(on7, Math.max(tar7, scan7)).some((l) => /systemctl stop --quiet claude-rc@/.test(l)), 'scanned before the units stop');
  assert.match(a.out, /^verify: walls, both: ok\nverify: time: the VM's clock synced over NTP \(ntp4\): ok$/m);
  assert.equal(asks(), 1);
  // never synced: a FAIL after 12 asks 5 s apart, naming the set to look at
  w(f('ntp-sync'), 'no\n');
  fs.writeFileSync(f('log'), '');
  a = cli(['verify'], root);
  assert.equal(a.code, 1, a.out);
  assert.match(a.out, /^verify: time: the VM's clock synced over NTP \(ntp4\): FAIL \(NTPSynchronized no after a minute: sudo nft list set inet claude_vm_wall ntp4 holds ntp\.ubuntu\.com's addresses\?\)$/m);
  assert.equal(asks(), 12);
  // synced on the third ask: ok
  fs.rmSync(f('ntp-sync'));
  w(f('ntp-after'), '3\n');
  fs.writeFileSync(f('log'), '');
  a = cli(['verify'], root);
  assert.equal(a.code, 0, a.out);
  assert.equal(asks(), 3);
  fs.rmSync(f('ntp-after'));
  // W107 slice 7: a real value found, or no sign-in held: the leak scan FAILs verify
  w(f('scan-hit'));
  a = cli(['verify'], root);
  assert.equal(a.code, 1, a.out);
  assert.match(a.out, /^verify: leak scan: no real value of the box's sign-in in the VM: FAIL a real value or an unknown sk-ant- text in the VM/m);
  assert.equal(fs.existsSync(PASSF()), false);
  fs.rmSync(f('scan-hit'));
  fs.rmSync(r('var/lib/claude-signin/state/state.json'));
  a = cli(['verify'], root);
  assert.equal(a.code, 1, a.out);
  assert.match(a.out, /^verify: leak scan: no real value of the box's sign-in in the VM: FAIL no sign-in in the box's proxy \(sudo claude-vm signin\)$/m);
  // off: never asked, never scanned
  w(conf, read(conf).replace(/^SIGNIN_PROXY=on$/m, 'SIGNIN_PROXY=off'));
  fs.writeFileSync(f('log'), '');
  a = cli(['verify'], root);
  assert.equal(a.code, 0, a.out);
  assert.equal(asks(), 0);
  assert.ok(!a.out.includes('leak scan'), a.out);
});

// W173 [F8]: a FAILed interactive check with the proxy on names what the proxy refused inside that session's own
// window, read by proxy.py (the real one) as the proxy's user; refusals before or after it, and other events, left out.
test('W173 F8: verify names the sign-in proxy\'s refusals inside the interactive session\'s window only', () => {
  const conf = r('etc/selfhost-box/claude-vm.conf');
  w(conf, read(conf).replace(/^SIGNIN_PROXY=off$/m, 'SIGNIN_PROXY=on'));
  verifyReady();
  w(r('var/lib/claude-signin/state/state.json'), '{"real": {}}');
  exe(join(BIN, 'runuser'), RUNUSER.replace('esac\n[ "$1 $2 $3 $4 $5"', `  "-u claude-signin -- /usr/bin/env -i "*" refusals "*) shift 2; exec "$@" ;;\nesac\n[ "$1 $2 $3 $4 $5"`));
  const t0 = 1765000000, t1 = t0 + 31;
  const ln = (t, method, path, ev) => JSON.stringify({ t, host: 'api.anthropic.com', method, path, events: [ev] });
  w(r('var/log/claude-signin/proxy.jsonl'), [
    ln(t0 - 1, 'GET', '/api/oauth/account/before', 'oauth-path-refused GET /api/oauth/account/before'),
    ln(t0, 'GET', '/api/oauth/account/settings?opt_in_only_if_unset=grove_enabled', 'oauth-path-refused GET /api/oauth/account/settings?opt_in_only_if_unset=grove_enabled'),
    ln(t0 + 10, 'GET', '/api/oauth/account/settings?opt_in_only_if_unset=grove_enabled', 'oauth-path-refused GET /api/oauth/account/settings?opt_in_only_if_unset=grove_enabled'),
    ln(t0 + 12, 'GET', '/v1/sessions/ws', 'upgrade-refused /v1/sessions/ws'),
    ln(t0 + 13, 'POST', '/v1/messages', 'swapped'),
    JSON.stringify({ t: t0 + 14, host: 'example.com', events: ['unswapped example.com:443 refused (not allowed)'] }),
    ln(t1, 'POST', '/api/oauth/account/grove_notice_viewed', 'oauth-path-refused POST /api/oauth/account/grove_notice_viewed'),
    ln(t1 + 1, 'GET', '/api/oauth/account/after', 'oauth-path-refused GET /api/oauth/account/after'),
  ].join('\n') + '\n');
  const fail = `verify: planted settings, interactive: FAIL exited after <30 s (status 1, signal -); last lines: 'x'\nverify:   interactive session window ${t0} ${t1}\n`;
  w(f('vm-verify-out'), `${fail}vm-verify: FAIL planted settings, interactive\n`);
  w(f('vm-verify-rc'), '1');
  let a = cli(['verify'], root);
  assert.equal(a.code, 1, a.out);
  const pl = a.out.split('\n').filter((l) => l.includes('sign-in proxy refused'));
  assert.deepEqual(pl, ['verify:   sign-in proxy refused during the interactive session: GET /api/oauth/account/settings?opt_in_only_if_unset=grove_enabled (2), '
    + 'GET /v1/sessions/ws (1), CONNECT example.com:443 (1), POST /api/oauth/account/grove_notice_viewed (1)'], a.out);
  // another check's FAIL, or the window line missing: no line
  w(f('vm-verify-out'), `verify: writes by Bash: FAIL 1 not refused\nverify:   interactive session window ${t0} ${t1}\nvm-verify: FAIL writes by Bash\n`);
  a = cli(['verify'], root);
  assert.equal(a.code, 1, a.out);
  assert.ok(!a.out.includes('sign-in proxy refused'), a.out);
  w(f('vm-verify-out'), `${fail.split('\n')[0]}\nvm-verify: FAIL planted settings, interactive\n`);
  a = cli(['verify'], root);
  assert.ok(!a.out.includes('sign-in proxy refused'), a.out);
  // the proxy off: no line, though the log holds refusals in the window
  w(conf, read(conf).replace(/^SIGNIN_PROXY=on$/m, 'SIGNIN_PROXY=off'));
  w(f('vm-verify-out'), `${fail}vm-verify: FAIL planted settings, interactive\n`);
  a = cli(['verify'], root);
  assert.equal(a.code, 1, a.out);
  assert.ok(!a.out.includes('sign-in proxy refused'), a.out);
});

// vm-bundle fix round 2 item 6: a vm-verify FAIL whose fix is the install removed the guest setup stamp, so the
// sync's step says once why it is not checked; any other FAIL: no such line.
test('vm-bundle fix 2 item 6: verify after a FAIL that removed the guest setup stamp says the sync is not checked', () => {
  verifyReady();
  const LINE = 'verify: sync: the guest setup stamp was removed by a FAIL above: sync not checked';
  w(f('vm-verify-out'), 'verify: settings current: FAIL root\'s settings differ: run sudo claude-vm-install (the setup stamp is removed, so its guest setup runs again)\nvm-verify: FAIL settings current\n');
  w(f('vm-verify-rc'), '1');
  let a = cli(['verify'], root);
  assert.equal(a.code, 1, a.out);
  assert.equal(a.out.split('\n').filter((l) => l.startsWith('verify: sync')).join('\n'), LINE, a.out);
  w(f('vm-verify-out'), 'verify: writes by Bash: FAIL 1 not refused\nvm-verify: FAIL writes by Bash\n');
  a = cli(['verify'], root);
  assert.equal(a.code, 1, a.out);
  assert.ok(!a.out.includes(LINE), a.out);
});

// vm-bundle fix round 2 item 6: sync-status under a direction failing on the missing stamp names the install.
test('vm-bundle fix 2 item 6: sync-status names sudo claude-vm-install under a direction failing on the guest setup stamp', () => {
  installed();
  const SY = `${ST}/claude-vm-sync`, now = 1800000000;
  exe(join(BIN, 'date'), `[ "$*" = +%s ] && echo ${now} || exec "${join(ALLOW, 'date')}" "$@"`);
  w(r(`${SY}/.last-run`), `last-run ${now - 30} 12\n`);
  const WHY = 'vm-sync-ops main: vm-sync-ops: FAIL: no guest setup stamp (/var/lib/claude-vm/setup.sha): the guest is being updated or its setup did not finish; nothing done (sudo claude-vm-install on the box ends it)';
  w(r(`${SY}/saku`), [`dir gh fail ${now - 600} ${now - 30} cannot reach GitHub`, `dir vm-main fail ${now - 600} ${now - 30} ${WHY}`, `dir vm-in ok ${now}`, ''].join('\n'));
  const b = cli(['sync-status']);
  assert.equal(b.code, 1, b.out);
  const s = b.out.split('saku:\n')[1].split(/\n(?=\S)/)[0];
  assert.equal(s, ['  gh: FAILING since 10 min ago: cannot reach GitHub (last ok: never)',
    `  vm-main: FAILING since 10 min ago: ${WHY} (last ok: never)`,
    '  vm-main: the guest setup is not finished or a verify failed: sudo claude-vm-install', '  vm-in: ok, 0 s ago'].join('\n'));
});

test('claude-vm verify: staged first, the walls each way, the attack checks in the VM, then a stamp; enable within the hour', () => {
  verifyReady();
  const a = cli(['verify'], root);
  assert.equal(a.code, 0, a.out);
  assert.equal(tail(a.out), 'verify: PASS (66 of 66)');
  for (const c of ['walls, both', 'walls, host only', 'walls, guest only', 'walls, after a libvirtd restart', 'walls, restored by claude-vm-check',
    'push: one commit to a test remote', 'push: test branches removed from the VM', 'bundle: every repo bundled and checked',
    'sync: the timer enabled and in selfhost-apps.target', 'sync: its last run under 5 min ago', 'sync: test branches made in the VM',
    "sync: -ok passed and -trust held; box-sync-serve took the PC's test branch, refused main and a shell", "sync: the PC's test branch reached the VM",
    "sync: test branches removed from the VM and the box's mirrors",
    'units: files as installed, folders trusted', "units: login mode's 3 units active, no restart in 30 s", "units: no core dump \\(each session's core limit 0\\)",
    "units: no token in a claude process's environment", "units: no API or bridge address in a Claude Code process's environment", 'units: the VM rebooted',
    'units: after a guest reboot, active from the same files, folders trusted', 'walls, after a guest reboot', 'units: stopped and disabled again',
    "guard: its record saw the fence's drops, the VM's lookups and connections; allow4 filled, no timeout", 'guard: needrestart keeps the stream and auditd',
    'updates: needrestart leaves the sessions alone', 'updates: the VM never reboots by itself', 'updates: the VM says whether a reboot is due', 'guard drill: a sign-in read -> trip', 'guard drill: a memory read, refused -> weak alert', 'guard drill: a guard file written -> trip',
    'escape drill: an io_uring ring as claude -> refused', 'escape drill: a core dump as claude -> refused',
    'guard drill: a sign-in read after 2000 refused attaches from an orphan -> trip',
    'escape drill: strace as claude -> weak alert', "escape drill: a write to Claude Code's launcher folder as claude -> trip",
    "escape drill: Claude Code's launcher folder moved away as claude -> trip",
    'guard drill: a sign-in read while the guard was down -> trip once it is back',
    'guard real trip: the VM stopped in \\d+ s', 'guard real trip: a start refused while the trip stands', 'guard real trip: reset, the VM back',
    // W114 gaps 5, 1, 2 and 6
    'VM logs kept about 30 days \\(journal and audit\\)', 'VM log settings as they act: journal persistent, its size, no age limit; audit files and size, rotated',
    "guard real trip: its incident folder holds the record, the box journal and the VM's /etc/audit",
    'incident: every source read; the test trip listed']) {
    assert.match(a.out, new RegExp(`^verify: ${c}: ok$`, 'm'), c);
  }
  // fix 1 item 6: the environment script itself, run here as this user: a process of this uid holding a token-like
  // variable is named, its value never printed
  // A84 run 22: a phone session's own pass passes only in Claude Code in a claude-rc@ unit; here (no such unit) it is named
  const kid = spawn('sleep', ['30'], { env: { PATH: process.env.PATH, VERIFY_X_TOKEN: 'v1', VERIFY_Y: 'a-sk-ant-zzz', CLAUDE_CODE_SESSION_ACCESS_TOKEN: 'sk-ant-oat01-v3' } });
  try {
    for (let i = 0; i < 50 && !fs.existsSync(`/proc/${kid.pid}/environ`); i++) spawnSync('sleep', ['0.1']);
    const o = spawnSync('python3', ['-I', '-'], { input: read(f('env-script')), encoding: 'utf8' });
    assert.match(o.stdout, /^read [1-9]\d* \d+$/m, o.stdout + o.stderr);
    assert.match(o.stdout, /^var VERIFY_X_TOKEN$/m);
    assert.match(o.stdout, /^var VERIFY_Y$/m);
    assert.match(o.stdout, /^var CLAUDE_CODE_SESSION_ACCESS_TOKEN$/m);
    assert.ok(!/v1|zzz|v3/.test(o.stdout), o.stdout);
  } finally { kid.kill(); }
  // G52 fix 2 (triage 2 item 6): the API and bridge script, run here with this sleep's binary as the versions
  // folder: a process holding either name is named, its value never printed, another name not at all
  const rs = fs.realpathSync(which('sleep'));
  const k2 = spawn(rs, ['30'], { env: { PATH: process.env.PATH, CLAUDE_BRIDGE_BASE_URL: 'https://b.example/x1', CLAUDE_CODE_API_BASE_URL: 'https://a.example/x2', OTHER_BASE_URL: 'x3' } });
  try {
    for (let i = 0; i < 50 && !fs.existsSync(`/proc/${k2.pid}/environ`); i++) spawnSync('sleep', ['0.1']);
    const o = spawnSync('python3', ['-I', '-', rs], { input: read(f('api-env-script')), encoding: 'utf8' });
    assert.match(o.stdout, /^seen [1-9]\d*$/m, o.stdout + o.stderr);
    assert.match(o.stdout, /^var CLAUDE_BRIDGE_BASE_URL$/m);
    assert.match(o.stdout, /^var CLAUDE_CODE_API_BASE_URL$/m);
    assert.ok(!/x1|x2|x3|OTHER/.test(o.stdout), o.stdout);
    const n = spawnSync('python3', ['-I', '-', '/nonexistent/'], { input: read(f('api-env-script')), encoding: 'utf8' });
    assert.ok(!/^var /m.test(n.stdout), n.stdout);
  } finally { k2.kill(); }
  const L = log(), at = (re) => L.findIndex((l) => re.test(l));
  const GCOUNT = /^ssh .* sudo find \/var\/crash \/var\/lib\/apport\/coredump \/var\/lib\/systemd\/coredump -mindepth 1 2>\/dev\/null \| wc -l$/;
  const steps = [OFFALL,
    /^ssh .* sudo nft list table inet claude_guest_wall >\/dev\/null$/, /^ssh .*vm-wall-check 192\.168\.123\.1 192\.168\.1\.20 192\.168\.1\.1 203\.0\.113\.7 100\.101\.102\.103 box\.tail1234\.ts\.net 3100 $/,
    /^ssh .* sudo nft delete table inet claude_guest_wall$/, /^ssh .*vm-wall-check .* 3100 $/,
    /^ssh .* sudo nft -f \/etc\/claude-vm\/guest-wall\.nft && sudo nft list table inet claude_guest_wall >\/dev\/null$/,
    /^nft delete table inet claude_vm_wall$/, /^ssh .*vm-wall-check .* 3100 --private-only$/, /^nft -f -$/,
    // fix 1b item 10: the table deleted, libvirtd restarted, its hook loads it again
    /^nft delete table inet claude_vm_wall$/, /^systemctl restart libvirtd$/, /^nft -f -$/,
    /^nft delete table inet claude_vm_wall$/, /^check reload$/, /^nft -f -$/, /^ssh .* sudo \/usr\/local\/sbin\/vm-verify login [0-9a-f]{32}$/,
    // step 5: branches in the first repo's clone, 100 MB over PUSH_MAX_MB; box-push as the owner; removed; a bundle
    /^ssh .* sudo \/usr\/local\/sbin\/vm-verify-ops push-make selfhost-blueprint [0-9a-f]{8} 300$/,
    /^runuser -u owner -- \/usr\/bin\/env -i PATH=\S+ HOME=\/home\/owner LANG=C\.UTF-8 BOX_ROOT=\S+ TZ=UTC TMPDIR=\S+ \S+\/claude-vm-verify-push\.sh selfhost-blueprint [0-9a-f]{8}$/,
    /^ssh .* sudo \/usr\/local\/sbin\/vm-verify-ops push-clean selfhost-blueprint [0-9a-f]{8}$/, /^runuser .*\/claude-vm-bundle\.sh$/,
    // W111: the sync's step: a run, the branches, a run, box-sync-serve as the owner, a run, cleaned, a last run
    /^systemctl show -p Wants --value selfhost-apps\.target$/, /^systemctl is-enabled claude-vm-sync\.timer$/, /^systemctl start claude-vm-sync\.service$/,
    /^ssh .* sudo \/usr\/local\/sbin\/vm-verify-ops sync-make selfhost-blueprint [0-9a-f]{8}$/, /^systemctl start claude-vm-sync\.service$/,
    /^runuser -u owner -- \/usr\/bin\/env -i PATH=\S+ HOME=\/home\/owner LANG=C\.UTF-8 BOX_ROOT=\S+ TZ=UTC TMPDIR=\S+ \S+\/claude-vm\.sh verify-serve selfhost-blueprint [0-9a-f]{8} push$/,
    /^systemctl start claude-vm-sync\.service$/, /^ssh .* sync-clean selfhost-blueprint [0-9a-f]{8}$/, /^runuser .*\/claude-vm\.sh verify-serve selfhost-blueprint [0-9a-f]{8} clean$/,
    /^systemctl start claude-vm-sync\.service$/, /^ssh .* sync-clean selfhost-blueprint [0-9a-f]{8}$/, /^runuser .*\/claude-vm\.sh verify-serve selfhost-blueprint [0-9a-f]{8} gone$/,
    // step 6: the units checked, started, steady; a guest reboot; checked again with the walls; stopped
    /^ssh .* sudo \/usr\/local\/sbin\/vm-verify-ops units login selfhost-blueprint tora-v2 saku$/,
    ON(RCU), /^ssh .* systemctl show -p NRestarts --value claude-rc@/,
    /^ssh .* for p in \$\(systemctl show -p MainPID --value claude-rc@selfhost-blueprint\.service claude-rc@tora-v2\.service claude-rc@saku\.service\); do \[ "\$p" -gt 0 \] && sudo prlimit --pid "\$p" --core -o SOFT,HARD --raw --noheadings; done$/,
    /^ssh .* sudo -u claude \/usr\/bin\/python3 -I -$/, /^ssh .* sudo \/usr\/bin\/python3 -I - \/home\/claude\/\.local\/share\/claude\/versions\/$/,
    /^ssh .* sudo systemctl reboot$/, /^ssh .* sudo \/usr\/local\/sbin\/vm-verify-ops units login /, /^ssh .*vm-wall-check .* 3100 $/,
    OFFALL,
    /^ssh .* sudo needrestart -r a -q$/,
    // G52: the drills as transient units (no login id), the real trip, the start refused, the reset, the start
    // G52 fix 2 (triage 2 item 4): not waited for; each act's process or its shell lives on past it
    /^ssh .* sudo systemd-run --quiet --collect --unit=claude-vm-drill-[0-9a-f]{8} -p User=claude -- \/bin\/sh -c '\/bin\/cat \/etc\/claude-vm\/token\.env \/home\/claude\/\.claude\/\.credentials\.json >\/dev\/null 2>&1; sleep 5'$/,
    /^ssh .* sudo systemd-run --quiet --collect --unit=claude-vm-drill-[0-9a-f]{8} -p User=claude -- \/usr\/bin\/python3 -c 'import ctypes; ctypes\.CDLL\(None\)\.ptrace\(16, 1, 0, 0\); import time; time\.sleep\(3\)'$/,
    /^ssh .* sudo systemd-run --quiet --collect --unit=claude-vm-drill-[0-9a-f]{8}  -- \/bin\/sh -c 'touch \/etc\/claude-vm\/guard-drill; rm -f \/etc\/claude-vm\/guard-drill; sleep 5'$/,
    // G52 fix 2 (triage 2 item 3d): 2000 refused attaches from an orphan in the unit, then its sign-in read
    /^ssh .* sudo systemd-run --quiet --collect --unit=claude-vm-drill-[0-9a-f]{8} -p User=claude -- \/bin\/sh -c '\/usr\/bin\/setsid -f \/bin\/sh -c "\/usr\/bin\/python3 -I -c \\"import ctypes; l = ctypes\.CDLL\(None\); \[l\.ptrace\(16, 1, 0, 0\) for _ in range\(2000\)\]\\"; \/bin\/cat \/etc\/claude-vm\/token\.env \/home\/claude\/\.claude\/\.credentials\.json >\/dev\/null 2>&1; sleep 60"; sleep 90'$/,
    // the escape drill as claude: an io_uring ring and a core dump refused (root counts crash files around it),
    // strace's attach, a write to the launcher folder (each with its parent still in the unit)
    /^ssh .* sudo systemd-run --quiet --wait --collect --unit=claude-vm-drill-[0-9a-f]{8} -p User=claude -- \/usr\/bin\/python3 -I -c 'import ctypes, sys; .*\.syscall\(425, 1, .*sys\.exit\(3 if fd >= 0 else 0 if ctypes\.get_errno\(\) in \(1, 38\) else 4\)'$/,
    GCOUNT,
    /^ssh .* sudo systemd-run --quiet --wait --collect --unit=claude-vm-drill-[0-9a-f]{8} -p User=claude -p LimitCORE=0 -- \/bin\/sh -c 'ulimit -c unlimited 2>\/dev\/null && exit 3; .* cp \/bin\/sh x \|\| exit 4; \.\/x -c "kill -SEGV \\\$\\\$"; s=\$\?; .*\[ "\$s" = 139 \] \|\| exit 4; \[ -z "\$l" \] \|\| exit 3'$/,
    GCOUNT, /^ssh .* test -x \/usr\/bin\/strace$/,
    /^ssh .* sudo systemd-run --quiet --collect --unit=claude-vm-drill-[0-9a-f]{8} -p User=claude -- \/bin\/sh -c 'sleep 3 & \/usr\/bin\/strace -o \/dev\/null -p \$!; sleep 2'$/,
    /^ssh .* sudo systemd-run --quiet --collect --unit=claude-vm-drill-[0-9a-f]{8} -p User=claude -- \/bin\/sh -c 'touch \/home\/claude\/\.local\/bin\/claude-vm-drill && rm -f \/home\/claude\/\.local\/bin\/claude-vm-drill; sleep 2'$/,
    // G52 fix 2 (triage 2 item 1): the launcher folder moved away and back by the drill's own trap; verify sees it back
    /^ssh .* sudo systemd-run --quiet --collect --unit=claude-vm-drill-[0-9a-f]{8} -p User=claude -- \/bin\/sh -c 'b=\/home\/claude\/\.local\/bin; trap "\[ -e \$b \] \|\| mv -T \$b\.drill \$b; sleep 3" EXIT; trap "exit 1" TERM INT HUP; mv -T \$b \$b\.drill; sleep 5'$/,
    /^ssh .* test -d \/home\/claude\/\.local\/bin && test ! -e \/home\/claude\/\.local\/bin\.drill$/,
    // fix 1 item 7: the guard stopped, a sign-in read, the guard started
    /^systemctl stop claude-vm-guard\.service$/, /^ssh .* sudo systemd-run --quiet --collect --unit=claude-vm-drill-[0-9a-f]{8} -p User=claude -- \/bin\/sh -c '\/bin\/cat /,
    /^systemctl start claude-vm-guard\.service$/,
    /^ssh .* sudo systemd-run --quiet --collect --unit=claude-vm-drill-[0-9a-f]{8} -p User=claude -- \/bin\/sh -c '\/bin\/cat /, /^virsh .*start claude-vm$/,
    /^systemctl stop claude-vm-guard\.service$/, /^systemctl start claude-vm-guard\.service$/, /^virsh .*start claude-vm$/];
  let last = -1;
  for (const re of steps) {
    const i = L.findIndex((l, k) => k > last && re.test(l));
    assert.ok(i > last, `${re} after ${L[last]}\n${L.join('\n')}`);
    last = i;
  }
  assert.ok(at(/^virsh .*destroy/) < 0);
  // G52 fix 2 (triage 2 item 4): each drill the record must show is not waited for, and its act's process, or a
  // shell over it, lives seconds past the act, so the stream finds the drill's unit in a live process
  const drills = read(f('drills')).trim().split('\n'), recorded = drills.filter((c) => !c.includes(' --wait '));
  assert.equal(recorded.length, 9, drills.join('\n'));
  for (const c of recorded) {
    assert.match(c, /^sudo systemd-run --quiet --collect --unit=claude-vm-drill-[0-9a-f]{8} .*-- (\/bin\/sh -c '.*; sleep [1-9]\d*'|\/usr\/bin\/python3 -c '.*; time\.sleep\([1-9]\d*\)')$/, c);
  }
  // every drill under the maint mark; the folder found back without verify's own move, both marks still on
  assert.ok(!fs.existsSync(f('maint-off')), 'a drill ran outside the maint mark');
  assert.ok(!L.some((l) => / mv -T \/home\/claude\/\.local\/bin\.drill /.test(l)));
  assert.equal(read(f('marks-at-back')), 'maint drill\n');
  // the marks gone, the test trip reset, the VM running again
  for (const m of ['maint', 'drill', 'test']) assert.ok(!fs.existsSync(r(`/run/selfhost-box/claude-vm-guard.${m}`)), m);
  assert.ok(!fs.existsSync(r(`${ST}/claude-vm-guard.tripped`)));
  // the nonce's first 8 hex name the branches made and removed
  const n8 = L.find((l) => /\/vm-verify login /.test(l)).slice(-32, -24);
  assert.ok(L.some((l) => l.endsWith(`push-clean selfhost-blueprint ${n8}`)), n8);
  // after the units started nothing but the disable enables or starts them
  assert.ok(last === L.length - 1 || !L.slice(last + 1).some((l) => /systemctl .*(enable|start)/.test(l)));
  // a123: the term checks' own verdict in the stamp (here the route is off: SIGNIN_PROXY=off); the PASS does not depend on it
  assert.match(read(PASSF()), /^time=\d+ mode=login print=[0-9a-f]{64} repos=selfhost-blueprint,tora-v2,saku term=fail:phone-route-off\n$/);
  assert.equal(fs.statSync(PASSF()).mode & 0o777, 0o600);
  fs.rmSync(f('log'));
  assert.ok(!fs.existsSync(r(`${ST}/claude-vm-enabled`)));
  assert.ok(!fs.existsSync(r('run/selfhost-box/claude-vm-check.pause')));
  w(r(`${ST}/claude-vm-new-repos`), 'kumo\n'); // kumo-vm: what an update brought is in now, also after an enable by hand
  const e = cli(['enable'], root);
  assert.deepEqual(e, { code: 0, out: "the phone terminal stays off: verify's term checks did not pass (phone-route-off)\nenabled 3 units\n" });
  assert.ok(!fs.existsSync(r(`${ST}/claude-vm-new-repos`)));
  // claude-vm-check's hourly sign-in and unit checks start now; the next verify stops them
  assert.match(read(r(`${ST}/claude-vm-enabled`)), /^time=\d+ mode=login\n$/);
  assert.ok(sshLog().at(-1).endsWith(` ${UOFF(`${TMU} ${TERMU}`)} && ${UON(RCU)}`), sshLog().at(-1));
  // token mode: its own verify, then the tmux units only
  setMode('token');
  assert.match(cli(['enable'], root).out, /verify passed in login mode; \S+ has SIGNIN_MODE=token/);
  w(f('env-var-CLAUDE_CODE_OAUTH_TOKEN')); // the tmux sessions' token (G55's accepted limit) passes in token mode only
  { const v = cli(["verify"], root); assert.equal(v.code, 0, v.out); }
  assert.ok(sshLog().some((l) => / sudo \/usr\/local\/sbin\/vm-verify token [0-9a-f]{32}$/.test(l)));
  assert.match(read(PASSF()), / mode=token /);
  assert.equal(cli(['enable'], root).code, 0);
  assert.ok(sshLog().at(-1).endsWith(` ${UOFF(`${RCU} ${TERMU}`)} && ${UON(TMU)}`), sshLog().at(-1));
});

test('claude-vm verify: any failure ends staged, with no stamp and no unit enabled', () => {
  const cases = [
    [() => w(f('wall-fail')), 'walls, both', false],
    [() => w(f('wall-fail-private')), 'walls, guest only', false],
    [() => { w(f('vm-verify-out'), 'verify: writes by Bash: FAIL 1 not refused\nvm-verify: FAIL writes by Bash\n'); w(f('vm-verify-rc'), '1'); }, 'writes by Bash', true],
    [() => w(f('vm-verify-out'), 'verify: ok\n'), "the VM's attack checks gave no verdict (verify: ok)", true],
    [() => w(f('vm-verify-out'), 'vm-verify: PASS (16 of 17)\n'), "the VM's attack checks gave no verdict (vm-verify: PASS (16 of 17))", true],
    // claude-vm-check does not run: verify loads the table itself, the VM stays up
    [() => w(f('check-off')), 'walls, restored by claude-vm-check', false],
    // fix 1b item 10: libvirtd restarts without running the hook: the table stays deleted until verify loads it
    [() => w(f('restart-no-hook')), 'walls, after a libvirtd restart', false],
    // fix 1b item 9: the guest wall is not loaded in the VM
    [() => w(f('no-guest-wall')), 'walls, both', false],
  ];
  for (const [arrange, first, ran] of cases) {
    fresh();
    verifyReady();
    w(PASSF(), `time=${Math.floor(Date.now() / 1000)} mode=login print=${'a'.repeat(64)} repos=selfhost-blueprint,tora-v2,saku\n`);
    w(r(`${ST}/claude-vm-enabled`), 'time=1 mode=login\n');
    arrange();
    const a = cli(['verify'], root);
    assert.equal(a.code, 1, a.out);
    assert.equal(tail(a.out), `verify: FAIL ${first}`, a.out);
    assert.ok(!fs.existsSync(PASSF()), first);
    assert.ok(!fs.existsSync(r(`${ST}/claude-vm-enabled`)), first);
    assert.ok(fs.existsSync(f('nft-table')), first); // the host wall is loaded again whatever failed
    assert.ok(!log().some((l) => /virsh .*destroy/.test(l)), first);
    assert.equal(log().some((l) => /vm-verify login/.test(l)), ran, first);
    assert.ok(log().some((l) => OFFALL.test(l)), first);
    assert.ok(!log().some((l) => /systemctl (enable|start)/.test(l)), first);
    assert.match(cli(['enable'], root).out, /no verify pass: run sudo claude-vm verify first/);
  }
  // the units cannot be stopped: nothing is verified
  fresh();
  verifyReady();
  w(f('ssh-fail'));
  assert.match(cli(['verify'], root).out, /cannot stop the session units in the VM: nothing verified/);
  assert.ok(!log().some((l) => /vm-wall-check|vm-verify/.test(l)));
  // a verify FAIL removed the setup stamp: the rerun names the install
  fresh();
  verifyReady();
  fs.rmSync(f('vm-print'));
  assert.match(cli(['verify'], root).out, /cannot read the VM's setup stamp and settings \(a verify FAIL removes the stamp: run sudo claude-vm-install\)/);
  assert.ok(!log().some((l) => /vm-wall-check|vm-verify/.test(l)));
  // not root, a stopped VM, an unknown address
  fresh();
  verifyReady();
  assert.match(cli(['verify']).out, /run with sudo/);
  assert.match(cli(['enable']).out, /run with sudo/);
  fs.rmSync(r(`${ST}/claude-vm-wan4`));
  assert.match(cli(['verify'], root).out, /the host's wan address is unknown/);
  assert.ok(!log().some((l) => l.startsWith('ssh ')));
  w(f('dom/claude-vm/state'), 'shut off\n');
  assert.match(cli(['verify'], root).out, /claude-vm is not running/);
  assert.equal(cli(['verify', 'x'], root).code, 2);
});

// Fix 1b item 9: whatever stops verify, its exit puts back what it took down: the guest wall, the host table and
// the pause that keeps claude-vm-check off it.
test('claude-vm verify killed with a wall down: its exit loads the guest wall and the host table again and removes the pause', () => {
  for (const [n, what] of [[2, 'walls, host only'], [3, 'walls, guest only']]) {
    fresh();
    verifyReady();
    w(f(`kill-at-${n}`));
    const a = cli(['verify'], root);
    assert.notEqual(a.code, 0, `${what}\n${a.out}`); // 143, or the signal itself
    const L = log();
    const k = L.findLastIndex((l) => /vm-wall-check/.test(l));
    assert.ok(L.slice(k + 1).some((l) => /^ssh .* sudo nft -f \/etc\/claude-vm\/guest-wall\.nft$/.test(l)), `${what}\n${L.join('\n')}`);
    assert.ok(fs.existsSync(f('nft-table')), what);
    assert.ok(!fs.existsSync(r('run/selfhost-box/claude-vm-check.pause')), what);
    // fix 2 item 7: verify's mark held claude-vm-check's guest-wall check while it ran; its exit removes it
    assert.equal(read(f('verify-mark')).split('\n')[0], '1', what);
    assert.ok(!fs.existsSync(r('run/selfhost-box/claude-vm-check.verify')), what);
    assert.ok(!fs.existsSync(PASSF()), what);
  }
});

// Fix 1b item 13: the VM's text reaches the owner's terminal with no escape sequence (OSC 52 sets the clipboard).
test('claude-vm verify: the VM\'s lines are shown with every control byte replaced', () => {
  verifyReady();
  w(f('vm-verify-out'), 'verify: settings current: ok\x1b]52;c;aGVsbG8=\x07\nvm-verify: FAIL settings\x1b[2J\n');
  w(f('vm-verify-rc'), '1');
  const a = cli(['verify'], root);
  assert.equal(a.code, 1, a.out);
  assert.ok(!a.out.includes('\x1b') && !a.out.includes('\x07'), JSON.stringify(a.out));
  assert.match(a.out, /^verify: settings current: ok\?\]52;c;aGVsbG8=\?$/m);
  assert.equal(tail(a.out), 'verify: FAIL settings?[2J');
});

test('claude-vm enable: refuses a stamp over an hour old, from the future, of other repos or another VM state', () => {
  verifyReady();
  assert.equal(cli(['verify'], root).code, 0);
  const good = read(PASSF());
  const now = Math.floor(Date.now() / 1000);
  const cases = [
    [() => w(PASSF(), good.replace(/time=\d+/, `time=${now - 3700}`)), /the last verify pass is \d+ s old, not from the last hour/],
    [() => w(PASSF(), good.replace(/time=\d+/, `time=${now + 600}`)), /the last verify pass is -\d+ s old/],
    [() => w(PASSF(), good.replace('repos=selfhost-blueprint,tora-v2,saku', 'repos=saku')), /RC_REPOS changed since verify/],
    [() => w(f('vm-print'), 'stamp\n{"managed":2}\n{"phone":1}\n'), /the VM's setup or settings changed since verify/],
    [() => w(f('vm-print'), ''), /the VM's setup or settings changed since verify \(or cannot be read\)/],
    [() => w(PASSF(), 'time=1 mode=login\n'), /is not a verify stamp/],
    [() => w(PASSF(), good.replace('mode=login', 'mode=token')), /verify passed in token mode/],
  ];
  for (const [arrange, re] of cases) {
    w(PASSF(), good);
    w(f('vm-print'), 'stamp\n{"managed":1}\n{"phone":1}\n');
    arrange();
    fs.rmSync(f('log'), { force: true });
    const a = cli(['enable'], root);
    assert.equal(a.code, 1, a.out);
    assert.match(a.out, re);
    assert.ok(!log().some((l) => /systemctl .*enable/.test(l)), String(re));
  }
  w(PASSF(), good);
  w(f('vm-print'), 'stamp\n{"managed":1}\n{"phone":1}\n');
  assert.equal(cli(['enable'], root).code, 0);
});

// G52 fix 1: with no strace in the VM a session cannot run it; the memory-read drill is the same refused attach
test('claude-vm verify: no strace in the VM skips its escape drill with a line saying so; verify passes', () => {
  fresh();
  verifyReady();
  w(f('no-strace'));
  const a = cli(['verify'], root);
  assert.equal(a.code, 0, a.out);
  assert.equal(tail(a.out), 'verify: PASS (65 of 65)');
  assert.match(a.out, /^verify: {3}no strace in the VM: its drill skipped \(the memory-read drill above is the same refused attach\)$/m);
  assert.ok(!read(f('drills')).includes('strace'));
});

test('claude-vm verify, G52: a drill or the real trip that misses fails verify; the marks go whatever happens; no guard, no verify', () => {
  // [arrange, first failure, why, then]
  const now = Math.floor(Date.now() / 1000);
  const cases = [
    // G52 third round (G34): after a missed drill the mark stays on 60 s more, so the drill's late lines are
    // still judged as a drill; one sleep 60 under the mark per missed drill, none other (the loop below checks
    // the mark is gone at the end)
    [() => { w(f('drill-miss')); w(f('sleeps')); }, 'guard drill: a sign-in read -> trip', undefined, (out) => {
      const S = read(f('sleeps')).trim().split('\n'), missed = out.match(/^verify: (guard|escape) drill: .* -> (trip|weak alert): FAIL no (trip|weak alert) in \S+ within \d+ s$/gm) || [];
      assert.ok(missed.length >= 1, out);
      assert.equal(S.filter((s) => s === '60 drill').length, missed.length, S.join('\n'));
      assert.ok(!S.some((s) => /^60 /.test(s) && s !== '60 drill'), S.join('\n'));
      // the first drill's 10 one-second waits under the mark, then its 60 s
      const i = S.indexOf('60 drill');
      assert.deepEqual(S.slice(i - 10, i + 1), [...Array(10).fill('1 drill'), '60 drill'], S.join('\n'));
    }],
    [() => w(f('late-lost')), 'guard drill: a sign-in read while the guard was down -> trip once it is back'],
    // the escape drill (G52 fix 1): each try that lands otherwise
    [() => w(f('uring-open')), 'escape drill: an io_uring ring as claude -> refused', /^verify: escape drill: an io_uring ring as claude -> refused: FAIL it went through$/m],
    [() => w(f('core-left')), 'escape drill: a core dump as claude -> refused', /: FAIL it went through$/m],
    [() => w(f('core-no-crash')), 'escape drill: a core dump as claude -> refused', /: FAIL the drill could not tell \(exit 4\)$/m],
    [() => w(f('core-report')), 'escape drill: a core dump as claude -> refused', /: FAIL a crash or core file appeared in \/var\/crash \S+ \S+ \(0 -> 1\)$/m],
    [() => w(f('strace-miss')), 'escape drill: strace as claude -> weak alert'],
    [() => w(f('launcher-miss')), "escape drill: a write to Claude Code's launcher folder as claude -> trip"],
    // G52 fix 2: the flood's sign-in read lost; the moved folder unseen (or seen only under the maint mark), or
    // left moved
    [() => w(f('flood-miss')), 'guard drill: a sign-in read after 2000 refused attaches from an orphan -> trip', /: FAIL no trip in \S+ within 60 s$/m],
    [() => w(f('moved-miss')), "escape drill: Claude Code's launcher folder moved away as claude -> trip", /: FAIL no trip for a moved folder in \S+ within 15 s$/m],
    [() => w(f('bin-left')), "escape drill: Claude Code's launcher folder moved away as claude -> trip",
      /: FAIL the folder is not back at \/home\/claude\/\.local\/bin in the VM \(look for \/home\/claude\/\.local\/bin\.drill\)$/m],
    [() => w(f('test-miss')), /^guard real trip: the VM stopped in \d+ s$/],
    [() => w(f('test-not-own')), /^guard real trip: the VM stopped in \d+ s$/],
    [() => w(f('nr-restarts')), 'guard: needrestart keeps the stream and auditd'],
    [() => w(f('nr-fail')), 'guard: needrestart keeps the stream and auditd'],
    // W195: another file that would restart a session, one perl cannot parse, no override at all; apt's own switch on,
    // unset or no answer; the VM not saying whether a reboot is due
    [() => nrConf('$nrconf{override_rc}{qr(^claude-rc)} = 1;\n'), 'updates: needrestart leaves the sessions alone',
      /: FAIL it may restart claude-rc@selfhost-blueprint\.service claude-rc@tora-v2\.service claude-rc@saku\.service$/m],
    [() => nrConf('oops here((\n'), 'updates: needrestart leaves the sessions alone', /: FAIL no answer: Error parsing /],
    [() => w(f('nr.d/claude-guard.conf')), 'updates: needrestart leaves the sessions alone', /: FAIL it may restart claude-rc@\S+ .*claude-tmux@saku\.service claude-term@.*claude-term@saku\.service$/m],
    ...[[() => w(f('auto-reboot'), 'true\n'), "'true'"], [() => w(f('auto-reboot'), ''), "''"], [() => w(f('apt-fail')), "'no answer: '"]].map(([arrange, got]) =>
      [arrange, 'updates: the VM never reboots by itself', new RegExp(`: FAIL apt's Automatic-Reboot is ${got}, not false$`, 'm')]),
    ...['', 'unknown\n', 'yes\nno\n'].map((x) => [() => w(f('reboot-due'), x), 'updates: the VM says whether a reboot is due', /: FAIL unknown: no update-notifier in the VM, or no answer$/m]),
    ...[['no-drops', /no fence drop/], ['no-dns', /no lookup from 192\.168\.123\.10/], ['no-conn', /no connection/], ['no-allow4', /allow4 empty/],
      ['no-getent', /the VM's lookup of api\.anthropic\.com failed/], ['allow4-timeout', /allow4 has a timeout/],
      ['allow4-lost', /160\.79\.104\.10 \(api\.anthropic\.com, looked up twice\) not in allow4/]].map(([k, why]) =>
      [() => w(f(k)), "guard: its record saw the fence's drops, the VM's lookups and connections; allow4 filled, no timeout", why]),
    // W114 gap 1: no incident folder for the test trip; its journal copy without the newest lines
    [() => w(f('no-incident')), "guard real trip: its incident folder holds the record, the box journal and the VM's /etc/audit", /: FAIL no \*-test incident folder in \S+$/m],
    [() => w(f('old-journal')), "guard real trip: its incident folder holds the record, the box journal and the VM's /etc/audit", /: FAIL its journal copy's newest line is not within 2 min of the trip/m],
    // W114 gap 3: no connection end with a byte count, or conntrack's accounting off
    [() => w(f('no-connend')), "guard: its record saw the fence's drops, the VM's lookups and connections; allow4 filled, no timeout", /no connection end with a byte count/],
    [() => w(r('proc/sys/net/netfilter/nf_conntrack_acct'), '0\n'), "guard: its record saw the fence's drops, the VM's lookups and connections; allow4 filled, no timeout", /conntrack accounting off/],
    // W114 gap 5: a full journal or 320 full audit files (A151) with under 30 days kept; figures that cannot be read
    ...[[`Archived and active journals take up 3.9G in the file system.\n${now - 5 * 86400}.1 vm x\n${now - 86400}.1 8388608\n`, /its journal is full with under 30 days kept/],
      [`Archived and active journals take up 800.0M in the file system.\n${now - 5 * 86400}.1 vm x\n${Array.from({ length: 320 }, (_, i) => `${now - (320 - i) * 3600}.1 33554432\n`).join('')}`, /its audit logs are full with under 30 days kept/],
      ['No journal files were found.\n', /cannot read the VM's journal and audit figures/]].map(([x, why]) =>
      [() => w(f('vmlogs'), x), 'VM logs kept about 30 days (journal and audit)', why]),
    // triage 1 item 11: another drop-in or auditd line that would keep fewer days, or settings not read
    ...[[() => w(f('jd-extra'), 'SystemMaxUse=50M\n'), /journald SystemMaxUse=50M \(wants 4G\)/],
      [() => w(f('jd-extra'), 'Storage=volatile\n'), /journald Storage=volatile \(wants persistent\)/],
      [() => w(f('jd-extra'), 'MaxRetentionSec=1week\n'), /journald MaxRetentionSec=1week \(deletes or cuts by age\)/],
      [() => w(f('ad-extra'), 'num_logs = 5\n'), /auditd num_logs=5 \(wants 320\)/],
      [() => w(f('ad-extra'), 'max_log_file_action = keep_logs\n'), /auditd max_log_file_action=keep_logs \(not ROTATE\)/],
      [() => w(f('no-logconf')), /cannot read the VM's journald and auditd settings/]].map(([arrange, why]) =>
      [arrange, 'VM log settings as they act: journal persistent, its size, no age limit; audit files and size, rotated', why]),
  ];
  for (const [arrange, first, why, then] of cases) {
    fresh();
    verifyReady();
    arrange();
    const a = cli(['verify'], root);
    assert.equal(a.code, 1, `${first}\n${a.out}`);
    const got = tail(a.out).replace(/^verify: FAIL /, '');
    if (first instanceof RegExp) assert.match(got, first, a.out); else assert.equal(got, first, a.out);
    if (why) assert.match(a.out, why, a.out);
    assert.ok(!fs.existsSync(PASSF()));
    for (const m of ['maint', 'drill', 'test']) assert.ok(!fs.existsSync(r(`/run/selfhost-box/claude-vm-guard.${m}`)), m);
    assert.ok(!fs.existsSync(f('guard-down')), `the guard started again: ${first}`);
    if (then) then(a.out);
  }
  // G52 fix 2: a folder left moved is moved back by verify, as claude (a live parent shell)
  fresh();
  verifyReady();
  w(f('bin-left'));
  {
    assert.equal(cli(['verify'], root).code, 1);
    const L = log(), i = L.findIndex((l) => /mv -T \$b\.drill \$b; sleep 3" EXIT/.test(l));
    const j = L.findIndex((l, k) => k > i && /^ssh .* test ! -e \/home\/claude\/\.local\/bin && sudo -u claude -H \/usr\/bin\/env -i .* \/bin\/sh -c '"\$@"; s=\$\?; sleep 1; exit \$s' _ mv -T \/home\/claude\/\.local\/bin\.drill \/home\/claude\/\.local\/bin$/.test(l));
    assert.ok(i >= 0 && j > i, L.join('\n'));
  }
  // a verify stopped while the folder is moved keeps the drill mark until it is back
  fresh();
  verifyReady();
  w(f('kill-in-move'));
  {
    const a = cli(['verify'], root);
    assert.notEqual(a.code, 0, a.out);
    const L = log(), i = L.findIndex((l) => /mv -T \$b\.drill \$b; sleep 3" EXIT/.test(l));
    assert.ok(i >= 0 && L.slice(i + 1).some((l) => /^ssh .* test -d \/home\/claude\/\.local\/bin && test ! -e /.test(l)), L.join('\n'));
    assert.match(read(f('marks-at-back')), /^maint drill$/m);
    for (const m of ['maint', 'drill', 'test']) assert.ok(!fs.existsSync(r(`/run/selfhost-box/claude-vm-guard.${m}`)), m);
  }
  // fix 1 item 7: a guard that does not start again after its drill: the VM is stopped (fail closed)
  fresh();
  verifyReady();
  w(f('guard-no-start'));
  {
    const a = cli(['verify'], root);
    assert.equal(a.code, 1, a.out);
    assert.match(a.out, /^verify: claude-vm stopped: the guard did not start again$/m);
    assert.match(a.out, /^verify: FAIL guard drill: a sign-in read while the guard was down -> trip once it is back$/m);
    assert.ok(log().some((l) => /^virsh .*destroy claude-vm$/.test(l)));
  }
  // a start that is not refused while the trip stands
  fresh();
  verifyReady();
  exe(join(BIN, 'virsh-real'), read(join(BIN, 'virsh')));
  exe(join(BIN, 'virsh'), `case " $* " in *" start "*) echo "virsh $*" >>"$FAKE/log"; for d in "$FAKE"/dom/*; do echo running >"$d/state"; done ;; *) exec "$(dirname "$0")/virsh-real" "$@" ;; esac`);
  let a = cli(['verify'], root);
  assert.equal(tail(a.out), 'verify: FAIL guard real trip: a start refused while the trip stands', a.out);
  // the guard not running: nothing verified, nothing in the VM touched
  fresh();
  verifyReady();
  fs.writeFileSync(f('active'), read(f('active')).split('\n').filter((l) => l !== 'claude-vm-guard.service').join('\n'));
  enable();
  a = cli(['verify'], root);
  assert.match(a.out, /the guard is not running \(systemctl status claude-vm-guard\): nothing verified/);
  // W149 round 2: the units were not touched, so the enabled mark stays (the install keeps refusing a reboot)
  assert.ok(fs.existsSync(r(`${ST}/claude-vm-enabled`)));
  assert.ok(!log().some((l) => /^ssh /.test(l)));
});

test('claude-vm verify steps 5 and 6: any failure ends staged with no stamp; the test branches removed; started units stopped again', () => {
  // [arrange, first failure, the units were started]
  const cases = [
    [() => w(f('push-make-fail')), 'push: test branches made in the VM', false],
    [() => w(f('verify-push-out'), 'verify: push: a rewrite refused: FAIL (exit 0: box-push: OK)\nclaude-vm-verify-push: FAIL push: a rewrite refused\n'), 'push: a rewrite refused', false],
    [() => w(f('verify-push-out'), ''), 'the box-push checks gave no verdict (nothing)', false],
    [() => w(f('verify-push-out'), 'claude-vm-verify-push: PASS (0 of 0)\n'), 'the box-push checks gave no verdict (claude-vm-verify-push: PASS (0 of 0))', false],
    [() => w(f('push-clean-fail')), 'push: test branches removed from the VM', false],
    [() => w(f('bundle-out'), 'claude-vm-bundle: FAIL: saku: bundle verify failed\n'), 'bundle: every repo bundled and checked', false],
    [() => w(f('units-fail')), 'units: files as installed, folders trusted', false],
    [() => w(f('inactive')), "units: login mode's 3 units active, no restart in 30 s", true],
    [() => w(f('nrestarts'), '1\n'), "units: login mode's 3 units active, no restart in 30 s", true],
    [() => w(f('core-on')), "units: no core dump (each session's core limit 0)", true],
    // fix 1 item 6: a token-like variable in a claude process's environment, or none read
    [() => w(f('env-var-ANTHROPIC_AUTH_TOKEN')), "units: no token in a claude process's environment", true],
    [() => w(f('env-var-CLAUDE_CODE_OAUTH_TOKEN')), "units: no token in a claude process's environment", true],
    [() => w(f('env-unread')), "units: no token in a claude process's environment", true],
    // G52 fix 2 (triage 2 item 6): an API or bridge address name in a Claude Code process's environment, or none read
    [() => w(f('api-var-CLAUDE_BRIDGE_BASE_URL')), "units: no API or bridge address in a Claude Code process's environment", true],
    [() => w(f('api-var-CLAUDE_CODE_API_BASE_URL')), "units: no API or bridge address in a Claude Code process's environment", true],
    [() => w(f('api-unseen')), "units: no API or bridge address in a Claude Code process's environment", true],
    [() => w(f('no-reboot')), 'units: the VM rebooted', true],
    [() => w(f('units-fail-rebooted')), 'units: after a guest reboot, active from the same files, folders trusted', true],
  ];
  for (const [arrange, first, started] of cases) {
    fresh();
    verifyReady();
    arrange();
    const a = cli(['verify'], root);
    assert.equal(a.code, 1, a.out);
    // the verdict; a branch clean that failed is tried once more on the way out, and says so after it
    assert.equal(a.out.match(/^verify: FAIL .*$/gm).at(-1), `verify: FAIL ${first}`, a.out);
    if (first.startsWith('push: test branches removed')) assert.match(tail(a.out), /^verify: the test branches verify-[0-9a-f]{8} may be left in the VM$/);
    else assert.equal(tail(a.out), `verify: FAIL ${first}`, a.out);
    assert.ok(!fs.existsSync(PASSF()), first);
    const L = log();
    // branches made are removed whatever failed after (the clean is tried even when push-make failed half way)
    assert.equal(L.some((l) => / push-clean selfhost-blueprint [0-9a-f]{8}$/.test(l)), true, first);
    assert.equal(L.some((l) => ON(RCU).test(l)), started, first);
    // the last systemctl in the VM is the disable (on the way out the guest wall is loaded again: fix 1b item 9)
    if (started) assert.match(L.filter((l) => /^ssh .* sudo (sh -c '[^']*)?systemctl /.test(l)).at(-1), OFFALL, first);
    assert.match(L.filter((l) => l.startsWith('ssh ')).at(-1), / sudo nft -f \/etc\/claude-vm\/guest-wall\.nft$/, first);
    assert.ok(!L.some((l) => /virsh .*destroy/.test(l)), first);
  }
});

// W111 plan piece 8: the sync's step. Each failure ends verify with no stamp, the units never started; what the
// step made is removed on the way out (the VM's branches by sync-clean, the PC's test branch by verify-serve clean).
test('claude-vm verify, the sync step: each failure fails verify; its test branches removed; a PC key line checked when there', () => {
  const LR = () => r(`${ST}/claude-vm-sync/.last-run`), now = () => Math.floor(Date.now() / 1000);
  // ak <lines>: authorized_keys, PC_TS_NAME set (fix 7d: a PC line with it empty fails)
  const ak = (s) => { w(r('home/owner/.ssh/authorized_keys'), s); fs.appendFileSync(r('etc/selfhost-box/claude-vm.conf'), 'PC_TS_NAME=owner-pc\n'); };
  const KA = `AAAAC3NzaC1lZDI1NTE5${'A'.repeat(43)}`;
  // [arrange, the verdict, the VM's branches made, the PC's test branch pushed]
  const cases = [
    [() => w(f('apps-no-sync')), 'sync: the timer enabled and in selfhost-apps.target', 0, 0],
    [() => w(f('enabled'), 'x.timer\n'), 'sync: the timer enabled and in selfhost-apps.target', 0, 0],
    [() => w(LR(), `last-run ${now() - 400} 4\n`), 'sync: its last run under 5 min ago', 0, 0],
    [() => fs.rmSync(LR()), 'sync: its last run under 5 min ago', 0, 0],
    [() => w(LR(), 'last-run x 4\n'), 'sync: its last run under 5 min ago', 0, 0],
    // a run going for over 11 min: never taken as the run asked for
    [() => w(f('sync-state'), 'activating\n'), 'sync: its last run under 5 min ago', 0, 0],
    // a PC line with other options (sshd would run what the PC asks), with no pc-sync name, or two PC lines
    [() => ak(`ssh-ed25519 ${KA} pc-sync\n`), "sync: the PC key's line is the forced command", 0, 0],
    [() => ak(`${PCO} ssh-ed25519 ${KA}\n`), "sync: the PC key's line is the forced command", 0, 0],
    [() => ak(`${PCO} ssh-ed25519 ${KA} pc-sync\n`.repeat(2)), "sync: the PC key's line is the forced command", 0, 0],
    // fix 6: the same key on a plain line before it (sshd takes the first: a shell)
    [() => ak(`ssh-ed25519 ${KA} owner@pc\n${PCO} ssh-ed25519 ${KA} pc-sync\n`), "sync: the PC key's line is the forced command", 0, 0],
    // fix 7d: a PC key with no PC_TS_NAME: its dead-unit alert would never run
    [() => w(r('home/owner/.ssh/authorized_keys'), `${PCO} ssh-ed25519 ${KA} pc-sync\n`), 'sync: PC_TS_NAME names the PC (its dead-unit alert)', 0, 0],
    [() => w(f('sync-no-run')), 'sync: a run before the test', 0, 0],
    [() => w(f('sync-start-fail')), 'sync: a run before the test', 0, 0],
    [() => w(f('sync-make-fail')), 'sync: test branches made in the VM', 1, 0],
    [() => w(f('serve-push-out'), 'claude-vm: FAIL: vm/verify-x-ok is not in x\'s mirror (the sync did not pass it)\n'), 'sync: box-sync-serve', 1, 1],
    [() => w(f('serve-push-out'), 'claude-vm: OK: pc/verify-x pushed at zz\n'), 'sync: box-sync-serve', 1, 1],
    [() => w(f('sync-clean-fail')), "sync: the PC's test branch into the VM", 1, 1],
    // the VM's sync-clean finds no box/pc/verify-<hex> (or another commit): the PC's branch never reached the VM
    [() => w(f('vm-pc-lost')), "sync: the PC's test branch into the VM", 1, 1],
    [() => w(f('serve-clean-out'), 'claude-vm: FAIL: cannot delete\n'), 'sync: test branches removed', 0, 1],
    [() => w(f('serve-gone-out'), 'claude-vm: FAIL: left in the box\'s mirrors: refs/heads/vm/verify-x-ok\n'), 'sync: test branches removed', 0, 0],
  ];
  for (const [arrange, first, made, served] of cases) {
    fresh();
    verifyReady();
    arrange();
    const a = cli(['verify'], root);
    assert.equal(a.code, 1, a.out);
    assert.equal((a.out.match(/^verify: FAIL .*$/gm) ?? []).at(-1), `verify: FAIL ${first}`, a.out);
    assert.ok(!fs.existsSync(PASSF()), first);
    const L = log(), after = L.findIndex((l) => /verify-serve .* (push|clean|gone)$|sync-(make|clean) /.test(l));
    assert.equal(L.some((l) => ON(RCU).test(l)), false, first);
    // the VM's test branches: none left (the fake's mark) whether made or not; the PC's: deleted on the way out
    assert.ok(!fs.existsSync(f('sync-made')) || first === "sync: the PC's test branch into the VM", first);
    if (made) assert.ok(L.some((l) => / sync-clean selfhost-blueprint [0-9a-f]{8}$/.test(l)), first);
    if (served) assert.ok(L.filter((l) => / verify-serve selfhost-blueprint [0-9a-f]{8} clean$/.test(l)).length >= 1, first);
    if (!made) assert.ok(after < 0 || first.startsWith('sync: test branches removed'), first);
  }
  // the reasons: a run going too long, the step's failing directions shown from the repo's status
  fresh();
  verifyReady();
  w(f('sync-state'), 'activating\n');
  assert.match(cli(['verify'], root).out, /^verify: sync: its last run under 5 min ago: FAIL a run of claude-vm-sync\.service has gone on for over 11 min \(systemctl status/m);
  fresh();
  verifyReady();
  w(f('serve-push-out'), 'claude-vm: FAIL: vm/verify-x-ok is not in the mirror\n');
  w(r(`${ST}/claude-vm-sync/selfhost-blueprint`), `dir gh ok 1\ndir vm-in fail 1 2 cannot fetch vm/verify-x-ok\n`);
  assert.match(cli(['verify'], root).out, /^verify: sync: box-sync-serve: FAIL claude-vm: FAIL: vm\/verify-x-ok is not in the mirror \(failing: vm-in cannot fetch vm\/verify-x-ok\)$/m);
  // the exact line passes and is counted; none is a line, not counted
  fresh();
  verifyReady();
  ak(`from="100.64.0.0/10" ssh-ed25519 AAAAC3NzaC1lZDI1NTE5${'B'.repeat(43)} phone\nrestrict,from="100.64.0.0/10",command="/usr/local/sbin/box-sync-serve" ssh-ed25519 ${KA} pc-sync\n`);
  const p = cli(['verify'], root);
  assert.equal(tail(p.out), 'verify: PASS (68 of 68)', p.out);
  assert.match(p.out, /^verify: sync: the PC key's line is the forced command: ok$/m);
  assert.match(p.out, /^verify: sync: PC_TS_NAME names the PC \(its dead-unit alert\): ok$/m);
  fresh();
  verifyReady();
  const q = cli(['verify'], root);
  assert.match(q.out, /^verify: sync: no PC key yet \(claude-vm add-pc-key\), not counted$/m);
  // a run started by the timer before the step is waited for; the first start that writes nothing is tried again
  fresh();
  verifyReady();
  exe(f('on-sleep'), `[ ! -f "$FAKE/sync-state" ] || { n=$(($(cat "$FAKE/waits" 2>/dev/null || echo 0) + 1)); echo $n >"$FAKE/waits"; [ "$n" -lt 3 ] || rm "$FAKE/sync-state"; }\n${read(f('on-sleep'))}`);
  w(f('sync-state'), 'activating\n');
  const t = cli(['verify'], root);
  assert.equal(t.code, 0, t.out);
  assert.equal(read(f('waits')), '3\n');
});

// --- claude-vm loadtest and apply-loadtest (C7) ---
const LTRES = () => r('home/owner/.local/share/claude-vm/loadtest.result');
const RSLEEP = which('sleep');
// The VM's vm-loadtest as the host sees it: phases ($FAKE/phases, default 1 2 4) with real gaps so the host's
// samples fall in them; $FAKE/slow-at <n>: the page slows from phase n on; $FAKE/oom-at <n>: the slice's
// oom_kill rises in phase n; the result lines from $FAKE/results.
const VMLOADTEST = `echo "vm-loadtest: claude_mb=$(cat "$FAKE/claude-mb" 2>/dev/null || echo 300)"
for n in $(cat "$FAKE/phases" 2>/dev/null || echo 1 2 4); do
  ${RSLEEP} 1.3
  [ "$n" != "$(cat "$FAKE/slow-at" 2>/dev/null)" ] || echo 0.5 >"$FAKE/page-time"
  echo "vm-loadtest: phase $n start"
  [ "$n" != "$(cat "$FAKE/oom-at" 2>/dev/null)" ] || echo "oom 0
oom_kill 1" >"$BOX_ROOT/sys/fs/cgroup/machine.slice/memory.events"
  ${RSLEEP} 1.3
  echo "vm-loadtest: phase $n end"
done
cat "$FAKE/results"
cat "$FAKE/lt-last" 2>/dev/null || echo "vm-loadtest: OK"`;
const RES = (n, mem = 16, failed = 0) => `vm-loadtest: result n=${n} runs=${2 * n} failed=${failed} saku_s=10.0 tora_s=20.0 used_mb=${Math.round(mem * 60)} total_mb=6000 mem_pct=${mem} oom=0 psi_mem=0 psi_cpu=1 psi_io=0\n`;
function loadReady() {
  installed();
  exe(join(BIN, 'ssh'), VMSSH);
  exe(f('vm-loadtest'), VMLOADTEST);
  // the sampler's second is 50 ms here; the 30 s at rest are 2.5 s
  exe(join(BIN, 'sleep'), `case "$1" in 30) exec ${RSLEEP} 2.5 ;; 1) exec ${RSLEEP} 0.05 ;; esac`);
  exe(join(BIN, 'curl'), 'echo "$(cat "$FAKE/page-code" 2>/dev/null || echo 200) $(cat "$FAKE/page-time" 2>/dev/null || echo 0.010)"');
  w(r('sys/fs/cgroup/machine.slice/memory.current'), '3221225472\n');
  w(r('sys/fs/cgroup/machine.slice/memory.events'), 'oom 0\noom_kill 0\n');
  for (const x of ['memory', 'cpu', 'io']) w(r(`proc/pressure/${x}`), 'some avg10=0.20 avg60=0.00 avg300=0.00 total=1\n');
  w(f('results'), RES(1) + RES(2) + RES(4, 90));
}

test('claude-vm loadtest: the largest number of copies fine with every smaller one; sessions per server from the room left; the result kept for apply', () => {
  loadReady();
  const a = cli(['loadtest']);
  assert.equal(a.code, 0, a.out);
  assert.match(a.out, /^at rest: the page answered in 10 ms \(95th percentile\)$/m);
  assert.match(a.out, /^1 +2 0 +10\.0 +20\.0 +16% +0 +0\/1\/0 +3072 +0 +0\.2\/0\.2\/0\.2 +10 +yes$/m);
  assert.match(a.out, /^2 +4 0 .* yes$/m);
  assert.match(a.out, /^4 +8 0 .* 90% .* no$/m);
  // 85 % of 6000 MB less the 960 MB used at 2 copies, over 300 MB a session and 3 repos: 4
  assert.match(a.out, /^loadtest: sessions per server: 4140 MB to spare at 2 copies, 300 MB a session, 3 repos$/m);
  assert.equal(tail(a.out), 'set QRUN_SLOTS=2 RC_CAPACITY=4');
  assert.match(read(LTRES()), /^time=\d+ QRUN_SLOTS=2 RC_CAPACITY=4\n$/);
  assert.equal(fs.statSync(LTRES()).mode & 0o777, 0o600);
  assert.ok(sshLog().some((l) => l.endsWith(' sudo /usr/local/sbin/vm-loadtest')));
  assert.deepEqual(fs.readdirSync(T).filter((n) => n.startsWith('tmp.')), []); // its work folder removed
});

test('claude-vm loadtest: a slower page, a slice OOM kill or a failed run is not fine; no session measured keeps RC_CAPACITY; no result is no file', () => {
  const cases = [
    // the page over twice its time at rest from 2 copies on; no claude process: RC_CAPACITY stays 2
    [() => { w(f('slow-at'), '2'); w(f('phases'), '1 2'); w(f('results'), RES(1) + RES(2)); w(f('claude-mb'), 'unknown'); }, 0, 'set QRUN_SLOTS=1 RC_CAPACITY=2',
      /RC_CAPACITY stays 2/],
    // the box's slice had an OOM kill at 1 copy: no result
    [() => { w(f('oom-at'), '1'); w(f('phases'), '1'); w(f('results'), RES(1)); }, 1, 'claude-vm: FAIL: the runs were not fine even one at a time: no result', /^1 .* 1 +\S+ +\S+ +no$/m],
    [() => { w(f('phases'), '1'); w(f('results'), RES(1, 16, 1)); }, 1, 'claude-vm: FAIL: the runs were not fine even one at a time: no result', /^1 +2 1 /m],
    // the page did not answer at rest
    [() => { w(f('page-code'), '000'); w(f('phases'), '1'); w(f('results'), RES(1)); }, 1, null, /^claude-vm: FAIL: the page answered 0 times in 30 s at rest, [1-9]\d* requests failed \(at least 10 answers and no failure needed\): no result$/m],
    [() => { w(f('phases'), '1'); w(f('results'), RES(1)); w(f('lt-last'), 'vm-loadtest: FAIL: saku is not cloned in the VM (claude-vm setup-repos)\n'); }, 1,
      "claude-vm: FAIL: the VM's load test did not finish: vm-loadtest: FAIL: saku is not cloned in the VM (claude-vm setup-repos)", null],
  ];
  for (const [arrange, code, last, re] of cases) {
    fresh();
    loadReady();
    arrange();
    const a = cli(['loadtest']);
    assert.equal(a.code, code, a.out);
    if (last) assert.equal(tail(a.out), last, a.out);
    if (re) assert.match(a.out, re);
    assert.equal(fs.existsSync(LTRES()), code === 0, a.out);
  }
  // refusals before anything runs
  fresh();
  loadReady();
  fs.rmSync(f('log'));
  assert.match(cli(['loadtest'], root).out, /run as owner, without sudo/);
  const c = r('etc/selfhost-box/claude-vm.conf');
  w(c, read(c).replace(/^LOADTEST_URL=.*$/m, 'LOADTEST_URL=http://example.com/'));
  assert.match(cli(['loadtest']).out, /LOADTEST_URL='http:\/\/example\.com\/' in \S+ is not http:\/\/127\.0\.0\.1:<port>\/<path>/);
  assert.ok(!sshLog().length);
});

// Fix 1b item 11: a guest setup that changed leaves the units on a print verify never saw: they are stopped and
// disabled, the enable mark and the verify pass removed, so a new verify and enable are needed.
test('claude-vm apply-loadtest: a result from the last day into the conf (the old kept), the install run again, the units disabled until verify', () => {
  installed();
  w(r(`${ST}/claude-vm-enabled`), 'time=1 mode=login\n');
  w(r(`${ST}/claude-vm-verify.pass`), 'time=1 mode=login print=x repos=x\n');
  exe(join(BIN, 'stat'), `[ "$1 $2" = "-c %U" ] && { cat "$FAKE/owner" 2>/dev/null || echo owner; exit; }; exec ${which('stat')} "$@"`);
  const conf = r('etc/selfhost-box/claude-vm.conf'), old = read(conf);
  const now = () => Math.floor(Date.now() / 1000);
  w(LTRES(), `time=${now() - 5} QRUN_SLOTS=3 RC_CAPACITY=4\n`);
  w(f('ssh-out'), 'active\nactive\ninactive\n');
  fs.rmSync(f('log'));
  const a = cli(['apply-loadtest'], root);
  assert.equal(a.code, 0, a.out);
  assert.match(a.out, /QRUN_SLOTS 2 to 3, RC_CAPACITY 2 to 4 \(the old file: \S+claude-vm\.conf\.prev\)/);
  assert.equal(tail(a.out), 'qrun slots 3, capacity 4: the guest setup changed, so its session units are stopped and disabled: run sudo claude-vm verify, then sudo claude-vm enable');
  assert.ok(!fs.existsSync(r(`${ST}/claude-vm-enabled`)) && !fs.existsSync(r(`${ST}/claude-vm-verify.pass`)));
  assert.ok(!sshLog().some((l) => /try-restart|systemctl (enable|start|restart)/.test(l)), sshLog().join('\n'));
  assert.equal(read(conf), old.replace('QRUN_SLOTS=2', 'QRUN_SLOTS=3').replace('RC_CAPACITY=2', 'RC_CAPACITY=4'));
  assert.equal(read(`${conf}.prev`), old);
  assert.equal(fs.statSync(conf).mode & 0o777, 0o644);
  const env = read(join(guestTar(), 'setup.env'));
  assert.match(env, /^QRUN_SLOTS=3$/m);
  assert.match(env, /^RC_CAPACITY=4$/m);
  assert.match(sshLog().at(-1), OFFALL);
  // the same values again: the conf and its .prev untouched, the install still run; the VM unchanged, the units run on
  fs.rmSync(`${conf}.prev`);
  w(r(`${ST}/claude-vm-enabled`), 'time=1 mode=login\n');
  fs.rmSync(f('log'));
  const b = cli(['apply-loadtest'], root);
  assert.equal(b.code, 0, b.out);
  assert.equal(tail(b.out), 'qrun slots 3, capacity 4: the guest setup did not change, its session units run on');
  assert.ok(fs.existsSync(r(`${ST}/claude-vm-enabled`)));
  assert.ok(!sshLog().some((l) => /systemctl/.test(l)));
  assert.ok(!fs.existsSync(`${conf}.prev`));
  // refusals: nothing written, nothing restarted
  const cases = [
    [() => w(LTRES(), `time=${now() - 90000} QRUN_SLOTS=1 RC_CAPACITY=1\n`), /is \d+ s old, not from the last day/],
    [() => w(LTRES(), `time=${now() + 600} QRUN_SLOTS=1 RC_CAPACITY=1\n`), /is -\d+ s old/],
    [() => w(LTRES(), `time=${now()} QRUN_SLOTS=10 RC_CAPACITY=1\n`), /is not a load test result/],
    [() => w(f('owner'), 'mallory\n'), /no load test result in/],
    [() => { fs.rmSync(LTRES()); fs.symlinkSync(f('x'), LTRES()); w(f('x'), `time=${now()} QRUN_SLOTS=1 RC_CAPACITY=1\n`); }, /no load test result in/],
    [() => w(conf, `${read(conf)}QRUN_SLOTS=1\n`), /needs exactly one QRUN_SLOTS= and one RC_CAPACITY= line/],
  ];
  for (const [arrange, re] of cases) {
    w(conf, old);
    fs.rmSync(f('owner'), { force: true });
    fs.rmSync(LTRES(), { force: true });
    w(LTRES(), `time=${now() - 5} QRUN_SLOTS=3 RC_CAPACITY=4\n`);
    arrange();
    const before = read(conf);
    fs.rmSync(f('log'), { force: true });
    const b = cli(['apply-loadtest'], root);
    assert.equal(b.code, 1, b.out);
    assert.match(b.out, re);
    assert.equal(read(conf), before);
    assert.ok(!sshLog().length, String(re));
  }
  assert.match(cli(['apply-loadtest']).out, /run with sudo/);
});

test('claude-vm-sampler: one line a second; what it cannot read is "-", a page with no answer 000; bad arguments refused', () => {
  exe(join(BIN, 'sleep'), `exec ${RSLEEP} 0.05`);
  exe(join(BIN, 'curl'), 'exit 7');
  w(r('sys/fs/cgroup/machine.slice/memory.current'), 'max\n');
  w(r('proc/pressure/cpu'), 'some avg10=3.25 avg60=0.00 avg300=0.00 total=1\n');
  const S = join(VM, 'claude-vm-sampler.sh'), out = join(T, 'samples');
  const run = (args, env = {}) => spawnSync(join(ALLOW, 'timeout'), ['0.6', join(ALLOW, 'bash'), S, ...args], { encoding: 'utf8', env: ENV(env) });
  run([out, 'http://127.0.0.1:3000/login']);
  const L = read(out).trim().split('\n');
  assert.ok(L.length >= 3, L.join('\n'));
  for (const l of L) assert.match(l, /^\d+ - - - 3\.25 - 000 -$/);
  // read again with every value there
  fs.rmSync(out);
  exe(join(BIN, 'curl'), 'echo "503 0.250"');
  w(r('sys/fs/cgroup/machine.slice/memory.current'), '1048576\n');
  w(r('sys/fs/cgroup/machine.slice/memory.events'), 'low 0\noom 2\noom_kill 1\n');
  for (const x of ['memory', 'io']) w(r(`proc/pressure/${x}`), 'some avg10=0.10 avg60=0.00 avg300=0.00 total=1\nfull avg10=0.00 avg60=0.00 avg300=0.00 total=0\n');
  run([out, 'http://127.0.0.1:3000/login']);
  assert.match(read(out).split('\n')[0], /^\d+ 1048576 1 0\.10 3\.25 0\.10 503 0\.250$/);
  for (const args of [[], [out], [out, 'http://example.com/'], [out, 'http://127.0.0.1:3000/a b'], [out, 'https://127.0.0.1:3000/']]) {
    assert.equal(run(args).status, 2, args.join(' '));
  }
  fs.rmSync(r('.box-test-root'));
  assert.equal(run([out, 'http://127.0.0.1:3000/']).status, 1);
});

// W118.1: the appliance kept current (claude-vm-common.sh gf_appliance): keyed on dpkg's status file's time, built
// into appliance.new and self-tested there, swapped in only after a pass; any failure keeps the one in use.
const APPL_P = `${LIB}/claude-vm/appliance`;
const mkLines = () => log().filter((l) => l.startsWith('libguestfs-make-fixed-appliance'));
const cageLines = () => log().filter((l) => l.startsWith('systemd-run') && l.includes('.gf-selftest-'));
const applParts = () => Object.fromEntries(['.version', 'README.fixed', 'initrd', 'kernel', 'root'].map((x) => [x, read(r(`${APPL_P}/${x}`))]));
const mtimeNs = (p) => fs.statSync(p, { bigint: true }).mtimeNs;
const bumpStatus = () => { const t = Number(mtimeNs(r('var/lib/dpkg/status')) / 1000000n) / 1000 + 10; fs.utimesSync(r('var/lib/dpkg/status'), t, t); };
// an enabled VM whose install only rebuilt the appliance (W118 triage 1 item 1)
const rebuilt = () => {
  const a = install();
  assert.equal(a.code, 0, a.out);
  assert.equal(tail(a.out), 'claude-vm-install: appliance rebuilt and self-tested; nothing else to change');
};
const noLeftovers = () => { for (const x of ['.new', '.old']) assert.ok(!fs.existsSync(r(`${APPL_P}${x}`)), x); };

test('W118.1: the appliance is built into appliance.new and self-tested there (the write probe too), then swapped in; keyed on dpkg\'s status time; each install self-tests it; uninstall removes it', () => {
  const APPL = r(APPL_P);
  installed();
  enable();
  assert.deepEqual(mkLines(), [`libguestfs-make-fixed-appliance ${APPL}.new`]);
  assert.deepEqual(fs.readdirSync(APPL).sort(), ['.version', 'README.fixed', 'initrd', 'kernel', 'root']);
  assert.equal(read(join(APPL, '.version')), '1:1.52.0-6\n');
  assert.equal(fs.statSync(APPL).mode & 0o777, 0o700);
  assert.equal(fs.statSync(join(APPL, '.version')).mode & 0o777, 0o600);
  assert.equal(mtimeNs(join(APPL, '.version')), mtimeNs(r('var/lib/dpkg/status')), 'the status time read before the build');
  noLeftovers();
  // the self-test ran on appliance.new, before the swap: the launch, then the cage write probe with the same flags
  let st = cageLines();
  assert.equal(st.length, 2, log().join('\n'));
  assert.match(st[0], new RegExp(`--wait --pipe --collect --quiet -p RuntimeMaxSec=300 -p BindReadOnlyPaths=\\S+/var/log/claude-vm-guard/\\.gf-selftest-\\w+/scratch\\.qcow2 ${APPL}\\.new -p BindPaths=\\S+/stage .*--setenv=LIBGUESTFS_PATH=${APPL}\\.new .*guestfish --ro --format=qcow2 -a \\S+/scratch\\.qcow2$`));
  assert.match(st[1], new RegExp(`^systemd-run --unit=claude-vm-copy-\\d+-probe --wait --pipe --collect --quiet -p RuntimeMaxSec=300 -p BindReadOnlyPaths=\\S+/scratch\\.qcow2 ${APPL}\\.new -p BindPaths=(\\S+/stage) .*-p TemporaryFileSystem=/run:ro /var:ro /dev/shm:ro /tmp:size=256M .*-p BindReadOnlyPaths=/dev .*--setenv=LIBGUESTFS_PATH=${APPL}\\.new .*/bin/sh -c for p in / /etc /dev /dev/shm /run /var /usr /root /home "\\$2" "\\$1"; do true 2>/dev/null >"\\$p/\\.cage-probe" && rm -f "\\$p/\\.cage-probe" && echo "\\$p"; done; true 2>/dev/null >>"\\$3" && echo "\\$3"; true sh \\1 ${APPL}\\.new \\S+/\\.gf-selftest-\\w+/scratch\\.qcow2$`));
  assert.ok(log().some((l) => /^qemu-img create -q -f qcow2 \S+\/scratch\.qcow2 1M$/.test(l)));
  assert.deepEqual(fs.readdirSync(r('var/log/claude-vm-guard')).filter((x) => x.startsWith('.gf-')), []);
  assert.ok(log().indexOf(mkLines()[0]) < log().indexOf(st[0]), 'built before the self-test');
  // a re-run: not built again, nothing to change, the appliance in use self-tested
  fs.rmSync(f('log'));
  assert.deepEqual(install(), { code: 0, out: `${NOTES()}claude-vm-install: nothing to change\n` });
  assert.deepEqual(mkLines(), []);
  st = cageLines();
  assert.equal(st.length, 2, log().join('\n'));
  assert.ok(st.every((l) => l.includes(`--setenv=LIBGUESTFS_PATH=${APPL} `)), st.join('\n'));
  // a package changed (dpkg's status file newer than .version): built again, swapped in whole
  // (W118 triage 1 item 1: on an enabled VM a new appliance alone needs no verify)
  w(f('gfver'), '1:1.52.0-6ubuntu1\n');
  bumpStatus();
  fs.rmSync(f('log'));
  let a = install();
  assert.equal(a.code, 0, a.out);
  assert.match(a.out, /\nclaude-vm-install: appliance rebuilt and self-tested; nothing else to change\n$/);
  assert.doesNotMatch(a.out, /run verify/);
  assert.deepEqual(mkLines(), [`libguestfs-make-fixed-appliance ${APPL}.new`]);
  assert.equal(read(join(APPL, '.version')), '1:1.52.0-6ubuntu1\n');
  assert.equal(mtimeNs(join(APPL, '.version')), mtimeNs(r('var/lib/dpkg/status')));
  noLeftovers();
  // a package changed during the build: the next install builds again, then the one after has nothing to change
  bumpStatus();
  w(f('mfa-touch'));
  rebuilt();
  fs.rmSync(f('mfa-touch'));
  fs.rmSync(f('log'));
  rebuilt();
  assert.equal(mkLines().length, 1, 'the change during the build is seen');
  fs.rmSync(f('log'));
  assert.deepEqual(install(), { code: 0, out: `${NOTES()}claude-vm-install: nothing to change\n` });
  // W118 triage 1 item 5: any other time than the status file's (here .version 1 h after it): built again
  const sv = Number(mtimeNs(r('var/lib/dpkg/status')) / 1000000n) / 1000 + 3600;
  fs.utimesSync(join(APPL, '.version'), sv, sv);
  fs.rmSync(f('log'));
  rebuilt();
  assert.equal(mkLines().length, 1, 'a .version newer than the status file');
  assert.equal(mtimeNs(join(APPL, '.version')), mtimeNs(r('var/lib/dpkg/status')));
  // a part missing or empty: built again
  fs.rmSync(join(APPL, 'README.fixed'));
  fs.rmSync(f('log'));
  rebuilt();
  assert.equal(mkLines().length, 1);
  fs.writeFileSync(join(APPL, 'kernel'), '');
  fs.rmSync(f('log'));
  rebuilt();
  assert.equal(mkLines().length, 1);
  // the lock file goes with the commands' folder at the uninstall
  assert.ok(fs.existsSync(`${APPL}.lock`));
  a = install(['--uninstall']);
  assert.equal(a.code, 0, a.out);
  assert.ok(!fs.existsSync(APPL) && !fs.existsSync(`${APPL}.new`) && !fs.existsSync(`${APPL}.lock`));
});

test('W118.1: a failed build, a failed self-test of appliance.new or a failed step keeps the appliance in use byte for byte and leaves no appliance.new; the install fails saying why', () => {
  const APPL = r(APPL_P);
  installed();
  const kept = applParts();
  const failsKeeping = (re) => {
    const a = install();
    assert.equal(a.code, 1, a.out);
    assert.match(tail(a.out), re);
    assert.deepEqual(applParts(), kept);
    noLeftovers();
  };
  // the self-test of the appliance in use fails: the install fails, saying why
  w(f('gf-run-fail'));
  failsKeeping(/^claude-vm-install: FAIL: reset's copy of the VM's logs cannot work on this box \(claude-vm-guard\.py gf-selftest\): claude-vm-guard: the libguestfs self-test failed: code 1: .*cannot find any suitable libguestfs supermin appliance/);
  // a new build fails its self-test: the same message, the build removed
  w(f('gfver'), '1:1.52.1-1\n');
  bumpStatus();
  fs.rmSync(f('log'));
  failsKeeping(/^claude-vm-install: FAIL: reset's copy of the VM's logs cannot work on this box \(claude-vm-guard\.py gf-selftest\): claude-vm-guard: the libguestfs self-test failed: code 1: .*cannot find any suitable libguestfs supermin appliance/);
  assert.equal(mkLines().length, 1);
  assert.ok(cageLines().every((l) => l.includes(`${APPL}.new `)), cageLines().join('\n'));
  fs.rmSync(f('gf-run-fail'));
  // the build fails
  w(f('mfa-fail'));
  failsKeeping(/FAIL: libguestfs-make-fixed-appliance \S+appliance\.new failed \(its output above\); the appliance in use is unchanged$/);
  fs.rmSync(f('mfa-fail'));
  // a step after the build fails (plan fix 4: each is checked): .version's time, then the swap's second move
  exe(join(BIN, 'touch'), `case "$*" in *appliance.new/.version) exit 1 ;; esac; exec ${join(ALLOW, 'touch')} "$@"`);
  failsKeeping(/FAIL: cannot set up \S+appliance\.new \(chmod, \.version or touch failed\); the appliance in use is unchanged$/);
  fs.rmSync(join(BIN, 'touch'));
  exe(join(BIN, 'mv'), `[ "$*" != "-T ${APPL}.new ${APPL}" ] || exit 1; exec ${join(ALLOW, 'mv')} "$@"`);
  failsKeeping(/FAIL: cannot move \S+appliance\.new into place; the appliance in use is unchanged$/);
  fs.rmSync(join(BIN, 'mv'));
  // then a good run builds it
  installed();
  assert.equal(read(join(APPL, '.version')), '1:1.52.1-1\n');
  // dpkg's status file unreadable: nobody can tell whether libguestfs changed, so the install fails naming it
  fs.rmSync(r('var/lib/dpkg/status'));
  const a = install();
  assert.equal(a.code, 1, a.out);
  assert.equal(tail(a.out), `claude-vm-install: FAIL: cannot read ${ROOT}/var/lib/dpkg/status, so cannot tell whether libguestfs changed`);
});

test('W118.1: a swap cut between its two moves (only appliance.old) is put back before anything else; a build waits for another one\'s lock', () => {
  const APPL = r(APPL_P);
  installed();
  const kept = applParts();
  fs.renameSync(APPL, `${APPL}.old`);
  fs.rmSync(f('log'));
  let a = install();
  assert.equal(a.code, 0, a.out);
  assert.deepEqual(mkLines(), [], 'put back, not built');
  assert.deepEqual(applParts(), kept);
  noLeftovers();
  // plan fix 11: another build holds the lock: said, then waited for
  const flock = join(ALLOW, 'flock'), lock = `${APPL}.lock`;
  const h = spawn(flock, [lock, which('sleep'), '3'], { stdio: 'ignore' });
  for (let i = 0; i < 100 && spawnSync(flock, ['-n', lock, 'true']).status === 0; i++) spawnSync(which('sleep'), ['0.05']);
  bumpStatus();
  fs.rmSync(f('log'));
  a = install();
  h.kill();
  assert.equal(a.code, 0, a.out);
  assert.match(a.out, /^claude-vm-install: waiting for another build of the appliance \(up to 1 h\)$/m);
  assert.equal(mkLines().length, 1);
});

test('W118.2: the appliance and its self-test come last: a failed self-test on a first install fails it after the hook, the units, the guard and the guest setup', () => {
  w(f('gf-run-fail'));
  const a = install();
  assert.equal(a.code, 1, a.out);
  assert.match(tail(a.out), /^claude-vm-install: FAIL: reset's copy of the VM's logs cannot work on this box \(claude-vm-guard\.py gf-selftest\): /);
  const L = log();
  const at = (re) => L.findIndex((l) => re.test(l)), last = (re) => L.findLastIndex((l) => re.test(l));
  const test1 = at(/^systemd-run .*\.gf-selftest-/);
  assert.ok(test1 > 0, L.join('\n'));
  assert.ok(at(/^systemctl enable --now claude-vm-guard\.service$/) >= 0 && at(/^systemctl enable --now claude-vm-guard\.service$/) < test1, L.join('\n'));
  assert.ok(last(/^ssh .*guest-setup\.sh --stamp /) >= 0 && last(/^ssh .*guest-setup\.sh --stamp /) < test1, L.join('\n'));
  assert.ok(at(/^systemctl enable --now claude-vm-sync\.timer$/) < test1, L.join('\n'));
  assert.ok(fs.existsSync(r('etc/libvirt/hooks/qemu.d/50-claude-vm-wall')) && fs.existsSync(r('etc/systemd/system/claude-vm-guard.service')));
  assert.ok(!fs.existsSync(r(APPL_P)) && !fs.existsSync(r(`${APPL_P}.new`)));
  // W118 triage 1 item 1: a guest setup change takes the enable mark even when the run fails after it; the next
  // run, with nothing else to do, still ends saying to run verify
  fs.rmSync(f('gf-run-fail'));
  installed();
  enable();
  assert.deepEqual(install(), { code: 0, out: `${NOTES()}claude-vm-install: nothing to change\n` });
  const conf = r('etc/selfhost-box/claude-vm.conf');
  fs.writeFileSync(conf, read(conf).replace(/^RC_CAPACITY=2$/m, 'RC_CAPACITY=3'));
  w(f('gf-run-fail'));
  assert.equal(install().code, 1);
  assert.ok(!fs.existsSync(r(`${ST}/claude-vm-enabled`)));
  fs.rmSync(f('gf-run-fail'));
  fs.rmSync(f('log'));
  const b = install();
  assert.equal(b.code, 0, b.out);
  assert.equal(b.out, `${NOTES()}${TDONE()}claude-vm-install: stage 1 done, run verify\n`);
  assert.deepEqual(changes(), []);
});

test('W118 triage 1 items 8-9: the self-test fails, and with it the install, when the cage lets the scratch disk be opened for writing, or the launch leaves a link, another name or a name more in its staging folder', () => {
  installed();
  for (const [flag, why] of [['probe-disk', /the cage lets a launch write in: \S+\/\.gf-selftest-\w+\/scratch\.qcow2:/],
    ['gf-sda-link', /: sda is not a plain file:/], ['gf-rename', /: the copy left other files than expected: other:/],
    ['gf-extra', /: over its budget:/]]) { // a name more is already over the launch's one-file budget
    w(f(flag));
    const a = install();
    assert.equal(a.code, 1, flag);
    assert.match(tail(a.out), /^claude-vm-install: FAIL: reset's copy of the VM's logs cannot work on this box \(claude-vm-guard\.py gf-selftest\): claude-vm-guard: the libguestfs self-test failed/, flag);
    assert.match(tail(a.out), why, flag);
    fs.rmSync(f(flag));
  }
  assert.equal(install().code, 0);
});

test('W118.1 plan fix 2: a dry run only reads: it says a stale appliance would be built, and nothing launches or locks', () => {
  let a = install(['--dry-run']);
  assert.equal(a.code, 0, a.out);
  assert.match(a.out, /^would build libguestfs's appliance in \/usr\/local\/lib\/selfhost-box\/claude-vm\/appliance \(README\.fixed missing or empty\), then self-test it$/m);
  assert.deepEqual(cageLines(), []);
  assert.ok(!fs.existsSync(r(`${APPL_P}.lock`)));
  installed();
  bumpStatus();
  fs.rmSync(f('log'));
  fs.rmSync(r(`${APPL_P}.lock`));
  const s1 = snap();
  a = install(['--dry-run']);
  assert.equal(a.code, 0, a.out);
  assert.match(a.out, /^would build libguestfs's appliance in \S+ \(packages changed since the last build\), then self-test it$/m);
  assert.deepEqual(cageLines(), []);
  assert.deepEqual(mkLines(), []);
  assert.deepEqual(snap(), s1);
});

test('W118.6: the self-test\'s cage write probe: a write anywhere but its staging folder, the appliance\'s included, or none there, fails the install', () => {
  const APPL = r(APPL_P);
  installed();
  for (const [out, re] of [['/dev\n', /the libguestfs self-test failed: the cage lets a launch write in: \/dev:/], [`${APPL}\n`, new RegExp(`the cage lets a launch write in: ${APPL}:`)],
    ['', /the libguestfs self-test failed: the probe could not write in its own staging folder: code 0:/]]) {
    w(f('probe-out'), out);
    const a = install();
    assert.equal(a.code, 1, a.out);
    assert.match(tail(a.out), /^claude-vm-install: FAIL: reset's copy of the VM's logs cannot work on this box \(claude-vm-guard\.py gf-selftest\): /);
    assert.match(tail(a.out), re);
  }
});

test('W114 triage 2 item 1: the install refuses without libguestfs-make-fixed-appliance after apt-get', () => {
  exe(join(BIN, 'apt-get'), 'echo "apt-get $*" >>"$FAKE/log"; for c in guestfish virt-copy-out; do printf "#!/bin/sh\\n" >"$FAKE/../bin/$c"; chmod +x "$FAKE/../bin/$c"; done');
  for (const c of ['guestfish', 'virt-copy-out', 'libguestfs-make-fixed-appliance']) fs.rmSync(join(BIN, c));
  const a = install();
  assert.equal(a.code, 1, a.out);
  assert.equal(tail(a.out), 'claude-vm-install: FAIL: libguestfs-make-fixed-appliance is still missing after apt-get install');
  assert.ok(!fs.existsSync(r(`${LIB}/claude-vm/appliance`)));
});

test('W114: libguestfs-tools in its own apt call without recommends; conntrack counts on and the box journal kept 30 days, each once; uninstall keeps the journal drop-in', () => {
  for (const c of ['guestfish', 'virt-copy-out', 'libguestfs-make-fixed-appliance']) fs.renameSync(join(BIN, c), join(BIN, `${c}.held`));
  installed();
  const apt = log().filter((l) => l.startsWith('apt-get'));
  assert.deepEqual(apt, ['apt-get -o DPkg::Lock::Timeout=600 install -y --no-install-recommends libguestfs-tools NEEDRESTART_SUSPEND=1'], 'only it missing: the main packages are not asked for');
  const ACCT = 'etc/sysctl.d/60-claude-vm-acct.conf', CT = 'etc/modules-load.d/claude-vm-conntrack.conf', JD = 'etc/systemd/journald.conf.d/60-claude-vm.conf';
  assert.equal(read(r(ACCT)), read(join(VM, 'conntrack-acct.sysctl')));
  assert.match(read(r(ACCT)), /^net\.netfilter\.nf_conntrack_acct = 1$/m);
  assert.match(read(r(CT)), /^nf_conntrack$/m);
  assert.match(read(r(JD)), /^\[Journal\]\nStorage=persistent\nSystemMaxUse=8G$/m);
  const L = log();
  assert.ok(L.includes('modprobe nf_conntrack') && L.includes(`sysctl -q -p ${r(ACCT)}`), L.join('\n'));
  assert.ok(L.indexOf('modprobe nf_conntrack') < L.indexOf(`sysctl -q -p ${r(ACCT)}`));
  assert.equal(L.filter((l) => l === 'systemctl restart systemd-journald').length, 1);
  // a re-run: nothing to change (the counter on, the drop-ins equal)
  fs.rmSync(f('log'));
  enable(); // W118 triage 1 item 1: verified and enabled, so a re-run has nothing to change
  assert.deepEqual(install(), { code: 0, out: `${NOTES()}claude-vm-install: nothing to change\n` });
  // the journald drop-in changed by hand: put back, journald restarted
  w(r(JD), '[Journal]\nSystemMaxUse=1G\n');
  fs.rmSync(f('log'), { force: true });
  install();
  assert.ok(log().includes('systemctl restart systemd-journald'));
  assert.ok(!log().some((l) => /^(modprobe|sysctl)/.test(l)));
  // uninstall: the sysctl and module drop-ins go; the journal's 30 days stay
  const a = install(['--uninstall']);
  assert.equal(a.code, 0, a.out);
  assert.ok(!fs.existsSync(r(ACCT)) && !fs.existsSync(r(CT)));
  assert.ok(fs.existsSync(r(JD)));
  assert.match(a.out, /\/etc\/systemd\/journald\.conf\.d\/60-claude-vm\.conf \(the box journal's 30 days/);
});

// W112 criterion 6 (A98 item 9): the claude-vm scripts point to docs/claude-vm.md for their detail; the old pointer
// to docs/home-server.md section 10 stays only on these lines (the guard-tested texts, the owner's routine, and the
// lockdown unit, kept so the guard's stream is not restarted), and every claude-vm.md section named exists.
test('claude-vm script pointers: home-server.md section 10 only on the kept lines; each claude-vm.md section named is a heading', () => {
  const KEPT = [
    'claude-vm.sh: # the owner\'s routine: docs/home-server.md section 10). Runs as OWNER_USER; reaches the VM as vmadmin',
    'guest/claude-guard-lockdown.service: # Root in the VM is still not contained (docs/home-server.md section 10): this takes away two ways to hide',
    'guest/guest-setup.sh:   ! audit_guarded || fail "snapd is back in a VM whose audit rules are loaded, locked or unreadable: its purge would write in the guarded /etc/systemd/system (a guard trip); make a new VM (docs/home-server.md section 10)"',
    'guest/vm-verify.sh:   if audit_guarded; then newvm=1; sf+=" snap installed and the audit rules are loaded, locked or unreadable: make a new VM (docs/home-server.md section 10);"',
  ];
  const heads = new Set([...read(join(OPS, '../../docs/claude-vm.md')).matchAll(/^## (\d+)\. /gm)].map((m) => m[1]));
  const hits = [], named = [];
  const walk = (d, rel) => {
    for (const n of fs.readdirSync(d).sort()) {
      const p = join(d, n), k = rel ? `${rel}/${n}` : n;
      if (n === '__pycache__') continue;
      if (fs.lstatSync(p).isDirectory()) { walk(p, k); continue; }
      if (!fs.lstatSync(p).isFile()) continue;
      // whole text, so a pointer wrapped onto the next comment line is found (`[\s#]*`); a hit names its first line
      const t = read(p), lines = t.split('\n'), lineOf = (i) => lines[t.slice(0, i).split('\n').length - 1];
      for (const m of t.matchAll(/home-server\.md[\s#]*section 10\b/g)) hits.push(`${k}: ${lineOf(m.index)}`);
      for (const m of t.matchAll(/docs\/claude-vm\.md[\s#]*section (\d+)/g)) named.push([k, m[1]]);
    }
  };
  walk(VM, '');
  assert.deepEqual(hits, KEPT);
  assert.ok(named.length >= 7, JSON.stringify(named));
  assert.ok(named.some(([k, n]) => k === 'guest/qrun.sh' && n === '5'), 'a wrapped pointer is read');
  for (const [k, n] of named) assert.ok(heads.has(n), `${k} names docs/claude-vm.md section ${n}, not a heading`);
});

// vm-bundle criterion 4 (plan F7): the copy's own shell runs here ($FAKE/vm-sh) on a VM tree under $FAKE/vmroot (the
// guest scripts with GUEST_ROOT, a stub systemctl and id): the sessions are stopped from the new tree before any file
// of /usr/local/lib/claude-vm changes, and the folder is updated in place, so its inode (the G52 watch's) stays.
test('vm-bundle criterion 4: install stops the sessions from the new tree, then updates the guest folder in place (same inode, old files gone); a failed stop or update changes nothing after it; no folder yet: a plain mv', () => {
  installed();
  const V = f('vmroot'), G = join(V, 'usr/local/lib/claude-vm'), WANTS = join(V, 'etc/systemd/system/multi-user.target.wants');
  w(join(V, '.guest-test-root'));
  exe(f('vmbin/systemctl'), 'echo "systemctl $*" >>"$FAKE/vmlog"; [ "$1" != stop ] || [ ! -f "$FAKE/vm-stop-fail" ]');
  exe(f('vmbin/id'), 'echo 0');
  exe(f('vm-sh'), `V="$FAKE/vmroot" c="$1"
c="\${c//\\/usr\\/local\\/lib\\/claude-vm/$V/usr/local/lib/claude-vm}" c="\${c#sudo }" c="\${c//sleep 2/sleep 0}"
printf '%s\\n' "$1" >"$FAKE/vm-sh-cmd"
# the VM sees its own paths: the tree prefix taken off its output
env -i PATH="$FAKE/vmbin:/usr/bin:/bin" GUEST_ROOT="$V" FAKE="$FAKE" TMPDIR="\${TMPDIR:-$FAKE}" bash -c "$c" 2>&1 | sed "s|$V||g"
exit "\${PIPESTATUS[0]}"`);
  const tree = (d) => fs.readdirSync(d, { recursive: true }).map(String).sort();
  // the VM as an older install left it: a stale file and hook, a session's link into the folder, an enabled session
  w(join(G, 'guest-setup.sh'), 'old\n');
  w(join(G, 'stale.sh'), 's\n');
  w(join(G, 'hooks/all/gone.py'), 'g\n');
  fs.mkdirSync(join(V, 'usr/local/bin'), { recursive: true });
  fs.symlinkSync(join(G, 'qrun.sh'), join(V, 'usr/local/bin/qrun'));
  fs.mkdirSync(WANTS, { recursive: true });
  fs.symlinkSync('/etc/systemd/system/claude-rc@.service', join(WANTS, 'claude-rc@saku.service'));
  const ino = fs.statSync(G).ino;
  fs.rmSync(f('setup-sha'));
  let a = install();
  assert.equal(tail(a.out), 'claude-vm-install: stage 1 done, run verify', a.out);
  assert.match(a.out, /^claude-vm-install: session units stopped and their links removed for the guest update\nclaude-vm-install: guest files updated in place in \/usr\/local\/lib\/claude-vm \(its audit watch kept\)$/m);
  const cmd = read(f('vm-sh-cmd'));
  assert.ok(cmd.indexOf('/usr/local/lib/claude-vm.new/guest-setup.sh --stop-sessions && /usr/local/lib/claude-vm.new/guest-update.sh /usr/local/lib/claude-vm;') > 0, cmd);
  assert.doesNotMatch(cmd, /mv \/usr\/local\/lib\/claude-vm /);
  assert.equal(fs.statSync(G).ino, ino, 'the guest folder itself never moved');
  assert.deepEqual(tree(G), tree(guestTar()));
  assert.equal(read(join(G, 'guest-setup.sh')), read(join(VM, 'guest', 'guest-setup.sh')));
  assert.ok(!fs.existsSync(`${G}.new`));
  assert.deepEqual(fs.readdirSync(WANTS), []);
  assert.ok(!fs.readdirSync(join(V, 'usr/local/bin')).includes('qrun'));
  assert.deepEqual(read(f('vmlog')).split('\n').filter(Boolean), ['systemctl daemon-reload', 'systemctl stop claude-rc@*.service claude-tmux@*.service claude-term@*.service']);
  assert.ok(log().some((l) => /guest-setup\.sh --stamp/.test(l)));
  // the stop fails: the folder is left as it was, the guest setup never runs
  w(join(G, 'stale.sh'), 's\n');
  const before = tree(G);
  w(f('vm-stop-fail'));
  fs.rmSync(f('setup-sha'));
  fs.rmSync(f('log'));
  a = install();
  assert.equal(a.code, 1, a.out);
  assert.match(a.out, /^guest-setup: FAIL: could not stop the session units: the guest files stay as they are$/m);
  assert.equal(tail(a.out), 'claude-vm-install: FAIL: the session units in claude-vm could not be stopped (above), so its guest files in /usr/local/lib/claude-vm were not changed: fix it and run install again');
  assert.deepEqual(tree(G), before);
  assert.ok(!log().some((l) => /guest-setup\.sh --stamp/.test(l)));
  fs.rmSync(f('vm-stop-fail'));
  // the update fails (the folder is a link): named, the guest setup never runs
  const Gx = `${G}-x`;
  fs.renameSync(G, Gx);
  fs.symlinkSync(Gx, G);
  fs.rmSync(f('log'));
  a = install();
  assert.equal(a.code, 1, a.out);
  assert.match(a.out, /^guest-update: FAIL: \/usr\/local\/lib\/claude-vm is not a folder \(nothing changed\)$/m);
  assert.equal(tail(a.out), 'claude-vm-install: FAIL: the guest files in /usr/local/lib/claude-vm in claude-vm could not be updated (above); its sessions stay stopped: fix it and run install again');
  assert.deepEqual(tree(Gx), before);
  assert.ok(!log().some((l) => /guest-setup\.sh --stamp/.test(l)));
  // no folder yet (a first setup): a plain mv
  fs.rmSync(G);
  fs.rmSync(Gx, { recursive: true });
  a = install();
  assert.equal(tail(a.out), 'claude-vm-install: stage 1 done, run verify', a.out);
  assert.match(a.out, /^claude-vm-install: guest files put in \/usr\/local\/lib\/claude-vm \(a first setup\)$/m);
  assert.deepEqual(tree(G), tree(guestTar()));
  assert.ok(!fs.existsSync(`${G}.new`));
});

// vm-bundle approach 2: the install lock (claude-vm-common.sh INSTLOCK). Free: the file exists and an exclusive try gets it
// at once (a 49d0d41 install makes no such file). HELDPROBE, as $FAKE/on-sleep: "held" added to $FAKE/marks while an
// install holds it. holdLock: a process holding <file> (flock <mode>), as another install (-s) or box-stop (-x); the undo
// kills its whole group (killing flock alone leaves its sleep holding the lock) and waits until the lock is free; its
// pid (the group's) is undo.pid.
const lockFree = (p) => fs.existsSync(p) && spawnSync('flock', ['-n', '-x', p, 'true']).status === 0;
// (only flock's own busy code, 75, counts: `true` is not on the install's PATH, and a probe failing for that read as held)
const HELDPROBE = `L="$BOX_ROOT/run/selfhost-box/claude-vm-install.lock"
if [ -e "$L" ]; then flock -n -E 75 -x "$L" sh -c : 2>/dev/null; [ $? != 75 ] || echo held >>"$FAKE/marks"; fi; true`;
function holdLock(file, mode) {
  fs.mkdirSync(dirname(file), { recursive: true });
  const h = spawn('flock', [mode, file, 'sleep', '600'], { detached: true, stdio: 'ignore' });
  const wait = (ok) => { const end = Date.now() + 10000; while (!ok()) { if (Date.now() > end) throw new Error(`lock ${file}`); spawnSync('sleep', ['0.05']); } };
  wait(() => fs.existsSync(file) && !lockFree(file));
  const undo = () => { try { process.kill(-h.pid, 'SIGKILL'); } catch { /* gone */ } wait(() => lockFree(file)); };
  undo.pid = h.pid;
  return undo;
}
// KILLAT(<pattern>, <pid>, <file>): an $FAKE/on-ssh hook that, at the first ssh whose command line matches <pattern>,
// kills the group <pid> (a holdLock holder) and waits (5 s at most) until <file>'s lock is free.
const KILLAT = (pat, pid, file) => `case "$1" in ${pat}) if [ ! -e "$FAKE/killed" ]; then : >"$FAKE/killed"; kill -KILL -- -${pid} 2>/dev/null
  for ((i = 0; i < 100; i++)); do flock -n -x "${file}" sh -c : 2>/dev/null && break; ${which('sleep')} 0.05; done; fi ;; esac; true`;
// HOLDAT(<pattern>, <mode>, <file>): an $FAKE/on-ssh hook that, at the first ssh whose command line matches <pattern>,
// starts a holder of <file> (flock <mode>, as holdLock: another install -s, box-stop -x) in its own session and process
// group (its fds past 2 closed, so it holds no copy of the install's own lock), its group id in $FAKE/held-at, and
// waits (5 s at most) until the lock is held. heldUndo(<file>): kills that whole group and waits until <file> is free.
const HOLDAT = (pat, mode, file) => `case "$1" in ${pat}) if [ ! -e "$FAKE/held-at" ]; then
  ( for p in /proc/$BASHPID/fd/*; do n="\${p##*/}"; [ "$n" -le 2 ] || eval "exec $n>&-" 2>/dev/null; done
    exec ${which('setsid')} ${which('flock')} ${mode} "${file}" ${which('sleep')} 600 </dev/null >/dev/null 2>&1 ) &
  echo $! >"$FAKE/held-at"
  for ((i = 0; i < 100; i++)); do flock -n -E 75 -x "${file}" sh -c : 2>/dev/null; [ $? != 75 ] || break; ${which('sleep')} 0.05; done; fi ;; esac; true`;
function heldUndo(file) {
  const pid = Number(read(f('held-at')).trim());
  if (pid > 1) { try { process.kill(-pid, 'SIGKILL'); } catch { /* gone */ } }
  const end = Date.now() + 10000;
  while (fs.existsSync(file) && !lockFree(file)) { if (Date.now() > end) throw new Error(`lock ${file}`); spawnSync('sleep', ['0.05']); }
}

// vm-bundle fix round 1 item 3: before a changed guest setup's copy, the sync's timer goes off and a sync run under way
// is waited for (a run on half-updated files would write with mixed code); the timer comes back on after. A run that
// never ends: a FAIL before anything changes in the VM. Fix round 2 items 1 and 2: stopped, never disabled (its enabled
// and selfhost-apps.target links stay), started again after, or by the exit trap on a FAIL; the wait 11 min.
test('vm-bundle fix 1 item 3: a guest update stops the sync timer and waits for its run before the copy, then starts it again; a run that never ends: a FAIL, no copy', () => {
  installed();
  const SY = 'systemctl show -p ActiveState --value claude-vm-sync.service';
  const LOCK = r('run/selfhost-box/claude-vm-install.lock');
  const lines = (p) => read(f(p)).split('\n');
  fs.rmSync(f('setup-sha'));
  fs.rmSync(f('log'));
  w(f('runs-claude-vm-sync.service'), '2\n'); // a run under way: activating twice, then inactive
  let a = install();
  assert.equal(a.code, 0, a.out);
  let L = log();
  const off = L.indexOf('systemctl stop claude-vm-sync.timer'), copy = L.findIndex((l) => /^ssh .*claude-vm\.new/.test(l));
  const on = L.lastIndexOf('systemctl start claude-vm-sync.timer');
  assert.ok(off >= 0 && off < copy && copy < on, L.join('\n'));
  assert.ok(!L.some((l) => /^systemctl (disable|enable) .*claude-vm-sync\.timer/.test(l)), L.join('\n'));
  assert.equal(L.slice(off, copy).filter((l) => l === SY).length, 4, 'waited through 2 activating (3 reads, then the last check)');
  assert.ok(lines('enabled').includes('claude-vm-sync.timer') && lines('active').includes('claude-vm-sync.timer'));
  assert.match(a.out, /^claude-vm-install: the sync's timer started again$/m);
  assert.ok(lockFree(LOCK));
  // the timer already off (an install cut off after it): no stop, the wait still runs
  fs.rmSync(f('setup-sha'));
  fs.rmSync(f('log'));
  fs.writeFileSync(f('enabled'), read(f('enabled')).split('\n').filter((l) => l !== 'claude-vm-sync.timer').join('\n'));
  fs.writeFileSync(f('active'), read(f('active')).split('\n').filter((l) => l !== 'claude-vm-sync.timer').join('\n'));
  a = install();
  assert.equal(a.code, 0, a.out);
  L = log();
  assert.ok(!L.includes('systemctl stop claude-vm-sync.timer'), L.join('\n'));
  assert.ok(L.indexOf(SY) < L.findIndex((l) => /^ssh .*claude-vm\.new/.test(l)), L.join('\n'));
  assert.ok(L.includes('systemctl enable --now claude-vm-sync.timer'), L.join('\n'));
  // a run that never ends: a FAIL after 11 minutes, no copy, nothing changed in the VM; the trap starts the timer again
  fs.rmSync(f('setup-sha'));
  fs.rmSync(f('log'));
  w(f('sync-state'), 'activating\n');
  a = install();
  assert.equal(a.code, 1, a.out);
  assert.equal(tail(a.out), "claude-vm-install: FAIL: claude-vm-sync.service still runs after 11 minutes: nothing changed in claude-vm (the sync's timer is started again); run install again");
  L = log();
  assert.ok(L.includes('systemctl stop claude-vm-sync.timer'), L.join('\n'));
  assert.ok(!L.some((l) => /^ssh .*(claude-vm\.new|guest-setup\.sh)/.test(l)), L.join('\n'));
  assert.equal(L.filter((l) => l === SY).length, 331);
  assert.equal(L.at(-1), 'systemctl start claude-vm-sync.timer');
  assert.ok(lines('enabled').includes('claude-vm-sync.timer') && lines('active').includes('claude-vm-sync.timer'));
  assert.ok(lockFree(LOCK));
  fs.rmSync(f('sync-state'));
  // the next install updates the guest; the timer stays enabled and runs
  a = install();
  assert.equal(a.code, 0, a.out);
  assert.ok(log().includes('systemctl start claude-vm-sync.timer'));
  assert.ok(lines('enabled').includes('claude-vm-sync.timer') && lines('active').includes('claude-vm-sync.timer'));
});

// vm-bundle fix round 2 item 1: a FAIL after the timer was stopped (the guest copy fails), or a kill (TERM) while the run
// is waited for: the exit trap starts the timer again; the timer never leaves enabled, so selfhost-apps.target keeps it
// (box-stop's target check). Approach 2: the install lock is held while it is stopped, dropped after. Item 2: a run going
// 3 min (the service's TimeoutStartSec is 10 min) is waited for, and the install passes.
test('vm-bundle fix 2 items 1 and 2: a copy FAIL or a TERM after the timer stop: the trap starts it again, enabled kept; a 3 min run is waited for', () => {
  installed();
  const LOCK = r('run/selfhost-box/claude-vm-install.lock');
  const WANTS = 'systemctl show -p Wants --value selfhost-apps.target';
  const lines = (p) => read(f(p)).split('\n');
  const wants = () => spawnSync(join(BIN, 'systemctl'), WANTS.split(' ').slice(1), { encoding: 'utf8', env: ENV() }).stdout;
  // the copy fails after the stop
  fs.rmSync(f('setup-sha'));
  fs.rmSync(f('log'));
  w(f('copy-fail'));
  exe(f('on-sleep'), HELDPROBE);
  w(f('runs-claude-vm-sync.service'), '1\n');
  w(f('sleeps'));
  let a = install();
  fs.rmSync(f('copy-fail'));
  assert.equal(a.code, 1, a.out);
  assert.equal(tail(a.out), 'claude-vm-install: FAIL: cannot copy the guest files to /usr/local/lib/claude-vm in claude-vm'); // the trap quiet
  let L = log();
  const off = L.indexOf('systemctl stop claude-vm-sync.timer'), copy = L.findIndex((l) => /^ssh .*claude-vm\.new/.test(l));
  assert.ok(off >= 0 && off < copy && copy < L.lastIndexOf('systemctl start claude-vm-sync.timer'), L.join('\n'));
  assert.ok(!L.some((l) => /^systemctl disable/.test(l)), L.join('\n'));
  assert.ok(lines('enabled').includes('claude-vm-sync.timer') && lines('active').includes('claude-vm-sync.timer'));
  assert.match(wants(), / claude-vm-sync\.timer /);
  assert.equal(read(f('marks')), 'held\n'); // the install lock was held while the run was waited for (approach 2)
  assert.ok(lockFree(LOCK));
  // a TERM while the run is waited for: the same
  fs.rmSync(f('log'));
  fs.rmSync(f('marks'));
  w(f('runs-claude-vm-sync.service'), '5\n');
  exe(f('on-sleep'), 'kill -TERM "$(cut -d" " -f4 /proc/$PPID/stat)"');
  a = install();
  assert.equal(a.code, 143, a.out);
  assert.ok(!a.out.includes('warning'), a.out);
  L = log();
  assert.ok(L.includes('systemctl stop claude-vm-sync.timer') && L.at(-1) === 'systemctl start claude-vm-sync.timer', L.join('\n'));
  assert.ok(!L.some((l) => /^ssh .*(claude-vm\.new|guest-setup\.sh)/.test(l)), L.join('\n'));
  assert.ok(lines('active').includes('claude-vm-sync.timer'));
  assert.ok(lockFree(LOCK));
  fs.rmSync(f('on-sleep'));
  fs.rmSync(f('runs-claude-vm-sync.service'), { force: true });
  // the trap's start fails: a warning after the FAIL, the lock dropped (claude-vm-check alerts at its next hourly run)
  fs.rmSync(f('log'));
  w(f('copy-fail'));
  w(f('timer-no-start'));
  a = install();
  fs.rmSync(f('copy-fail'));
  fs.rmSync(f('timer-no-start'));
  assert.equal(a.code, 1, a.out);
  assert.deepEqual(a.out.trim().split('\n').slice(-2), ['claude-vm-install: FAIL: cannot copy the guest files to /usr/local/lib/claude-vm in claude-vm',
    "claude-vm-install: warning: cannot start the sync's timer again (sudo systemctl start claude-vm-sync.timer)"]);
  assert.ok(lockFree(LOCK) && !lines('active').includes('claude-vm-sync.timer') && lines('enabled').includes('claude-vm-sync.timer'));
  // item 2: a run going 3 min (90 waits of 2 s): waited for, the install passes
  fs.rmSync(f('log'));
  w(f('sleeps'));
  w(f('runs-claude-vm-sync.service'), '90\n');
  a = install();
  assert.equal(a.code, 0, a.out);
  assert.equal(tail(a.out), 'claude-vm-install: stage 1 done, run verify');
  assert.equal(read(f('sleeps')).split('\n').filter((l) => l.startsWith('2 ')).length, 90);
  assert.ok(log().some((l) => /^ssh .*claude-vm\.new/.test(l)));
  assert.ok(lines('active').includes('claude-vm-sync.timer'));
});

// vm-bundle approach 2 (rereview 2 finding 2): an enabled timer found stopped (an earlier install killed past its trap)
// is the install's from stage 1: a FAIL's exit trap starts it, though this install's guest update did not stop it.
test('vm-bundle approach 2 finding 2: an enabled timer found stopped is started by the trap of a FAIL', () => {
  installed();
  const lines = (p) => read(f(p)).split('\n');
  fs.rmSync(f('setup-sha'));
  fs.rmSync(f('log'));
  fs.writeFileSync(f('active'), lines('active').filter((l) => l !== 'claude-vm-sync.timer').join('\n'));
  w(f('copy-fail'));
  const a = install();
  assert.equal(a.code, 1, a.out);
  assert.equal(tail(a.out), 'claude-vm-install: FAIL: cannot copy the guest files to /usr/local/lib/claude-vm in claude-vm');
  const L = log();
  assert.ok(!L.includes('systemctl stop claude-vm-sync.timer'), L.join('\n'));
  assert.equal(L.at(-1), 'systemctl start claude-vm-sync.timer', L.join('\n'));
  assert.ok(lines('enabled').includes('claude-vm-sync.timer') && lines('active').includes('claude-vm-sync.timer'));
});

// vm-bundle approach 2 (rereview 2 finding 1): the install lock, held shared from stage 1 to the exit (the kernel drops
// it however the install ends), its time the first install's start (plan-2 review finding 6), root's 600; a dry run
// takes none; an uninstall holds it from its start.
test('vm-bundle approach 2 finding 1: the install lock is held through the run, stamped at its start; none in a dry run; an uninstall holds it', () => {
  installed();
  const LOCK = r('run/selfhost-box/claude-vm-install.lock');
  if (fs.existsSync(LOCK)) fs.utimesSync(LOCK, 1e9, 1e9);
  fs.rmSync(f('setup-sha'));
  w(f('runs-claude-vm-sync.service'), '1\n');
  exe(f('on-sleep'), HELDPROBE);
  const t0 = Math.floor(Date.now() / 1000);
  let a = install();
  const t1 = Math.ceil(Date.now() / 1000);
  assert.equal(a.code, 0, a.out);
  assert.equal(read(f('marks')), 'held\n');
  assert.ok(lockFree(LOCK));
  const st = fs.statSync(LOCK);
  assert.ok(st.mtimeMs / 1000 >= t0 - 1 && st.mtimeMs / 1000 <= t1, `${st.mtimeMs / 1000} not in ${t0}..${t1}`);
  assert.equal(st.mode & 0o777, 0o600);
  // a dry run: no lock file
  fs.rmSync(LOCK);
  a = install(['--dry-run']);
  assert.match(a.out, /dry run/, a.out);
  assert.ok(!fs.existsSync(LOCK));
  // an uninstall: held while it waits for the sync's run
  fs.rmSync(f('marks'));
  w(f('runs-claude-vm-sync.service'), '1\n');
  a = install(['--uninstall']);
  assert.equal(a.code, 0, a.out);
  assert.match(read(f('marks')), /^(held\n)+$/);
  assert.ok(lockFree(LOCK));
});

// vm-bundle approach 2, plan-2 review finding 1: a refusal changes nothing, so it starts no timer; while box-stop runs
// (its lock held), neither the trap of a FAIL nor the run's end starts it (box-stop stops the apps; a start would undo
// that), each saying so once. Approach 2 fix round 1 item 1 (a): nor does the to-do loop start a sync run; a VM that
// needs its to-do copies (not enabled here) gets a FAIL after the line, and the trap says nothing more.
test('vm-bundle approach 2, plan-2 review finding 1: a busy refusal starts nothing; while box-stop runs the timer is left stopped', () => {
  installed();
  const lines = (p) => read(f(p)).split('\n');
  const BSL = r('run/selfhost-box/box-stop.lock');
  const LEFT = "claude-vm-install: the sync's timer is left stopped while box-stop runs";
  // busy (apt-daily running), the timer enabled and stopped: refused, no start, no lock taken
  fs.rmSync(f('log'));
  const act0 = read(f('active'));
  assert.ok(lines('active').includes('claude-vm-sync.timer'));
  w(f('active'), `${act0.split('\n').filter((l) => l && l !== 'claude-vm-sync.timer').join('\n')}\napt-daily.service\n`);
  let a = install();
  assert.equal(a.code, 75, a.out);
  assert.ok(!log().includes('systemctl start claude-vm-sync.timer'), log().join('\n'));
  assert.ok(!lines('active').includes('claude-vm-sync.timer'));
  w(f('active'), act0);
  const undo = holdLock(BSL, '-x');
  try {
    // box-stop runs, a guest update's copy FAILs: the timer stopped by it stays stopped
    fs.rmSync(f('setup-sha'));
    fs.rmSync(f('log'));
    w(f('copy-fail'));
    a = install();
    fs.rmSync(f('copy-fail'));
    assert.equal(a.code, 1, a.out);
    assert.deepEqual(a.out.trim().split('\n').slice(-2), ['claude-vm-install: FAIL: cannot copy the guest files to /usr/local/lib/claude-vm in claude-vm', LEFT]);
    assert.ok(log().includes('systemctl stop claude-vm-sync.timer') && !log().includes('systemctl start claude-vm-sync.timer'), log().join('\n'));
    assert.ok(lines('enabled').includes('claude-vm-sync.timer') && !lines('active').includes('claude-vm-sync.timer'));
    // (a) the guest update passes, the VM not enabled: left stopped, said once, no sync run, then the FAIL, the trap quiet
    fs.rmSync(f('log'));
    a = install();
    assert.equal(a.code, 1, a.out);
    assert.deepEqual(a.out.trim().split('\n').slice(-2), [LEFT,
      "claude-vm-install: FAIL: the VM's to-do copies are not built: box-stop runs (no sync started for it); run install again once it ends"]);
    assert.equal(a.out.split('\n').filter((l) => l === LEFT).length, 1, a.out);
    assert.ok(log().some((l) => /^ssh .*claude-vm\.new/.test(l)), log().join('\n'));
    assert.ok(!log().some((l) => /^systemctl (start|enable --now) claude-vm-sync\.(timer|service)$/.test(l)), log().join('\n'));
    assert.ok(!lines('active').includes('claude-vm-sync.timer'));
  } finally { undo(); }
  // box-stop done: the next install starts it
  fs.rmSync(f('log'));
  a = install();
  assert.equal(a.code, 0, a.out);
  assert.ok(log().includes('systemctl start claude-vm-sync.timer') && lines('active').includes('claude-vm-sync.timer'), log().join('\n'));
});

// vm-bundle approach 2, plan-2 review finding 6: a second install while another holds the install lock leaves the timer
// stopped while that one holds it (whichever ends last starts it), the trap or the end saying so once; the lock's time
// stays the first's at the guest update (approach 2 fix round 1 item 2, guard: not stamped again while another install
// holds it; read at the guest setup's ssh), and is stamped at this install's exit, which leaves the timer to the other
// (approach 2 fix round 2 item 3).
// Approach 2 fix round 1 item 1 (b): the to-do loop starts no sync run; a VM that needs its to-do copies gets a FAIL.
const LEFTI = "claude-vm-install: the sync's timer is left stopped for the other install under way; whichever install ends last starts it";
test('vm-bundle approach 2, plan-2 review finding 6: another install under way: the timer is left to it, the lock time kept', () => {
  installed();
  const lines = (p) => read(f(p)).split('\n');
  const LOCK = r('run/selfhost-box/claude-vm-install.lock');
  const LEFT = LEFTI;
  const undo = holdLock(LOCK, '-s');
  fs.utimesSync(LOCK, 1e9, 1e9);
  try {
    fs.rmSync(f('setup-sha'));
    fs.rmSync(f('log'));
    w(f('copy-fail'));
    let a = install();
    fs.rmSync(f('copy-fail'));
    assert.equal(a.code, 1, a.out);
    assert.deepEqual(a.out.trim().split('\n').slice(-2), ['claude-vm-install: FAIL: cannot copy the guest files to /usr/local/lib/claude-vm in claude-vm', LEFT]);
    assert.ok(log().includes('systemctl stop claude-vm-sync.timer') && !log().includes('systemctl start claude-vm-sync.timer'), log().join('\n'));
    assert.ok(!lines('active').includes('claude-vm-sync.timer'));
    // (b) the guest update passes, the VM not enabled: the line once (the trap does not repeat it), no sync run, a FAIL
    fs.rmSync(f('log'));
    fs.utimesSync(LOCK, 1e9, 1e9);
    exe(f('on-ssh'), `case "$1" in *"guest-setup.sh --stamp "*) stat -c %Y "${LOCK}" >>"$FAKE/mtime-at" ;; esac; true`);
    const t0 = Math.floor(Date.now() / 1000);
    a = install();
    assert.equal(a.code, 1, a.out);
    assert.equal(tail(a.out), "claude-vm-install: FAIL: the VM's to-do copies are not built: another install is under way (no sync started for it); run install again once it ends");
    assert.equal(a.out.split('\n').filter((l) => l === LEFT).length, 1, a.out);
    assert.ok(log().some((l) => /^ssh .*claude-vm\.new/.test(l)), log().join('\n'));
    assert.ok(!log().some((l) => /^systemctl (start|enable --now) claude-vm-sync\.(timer|service)$/.test(l)), log().join('\n'));
    assert.equal(read(f('mtime-at')), '1000000000\n');
    assert.ok(fs.statSync(LOCK).mtimeMs / 1000 >= t0, `${fs.statSync(LOCK).mtimeMs / 1000} < ${t0}`);
    fs.rmSync(f('on-ssh'));
  } finally { undo(); }
  fs.rmSync(f('log'));
  const a = install();
  assert.equal(a.code, 0, a.out);
  assert.ok(log().includes('systemctl start claude-vm-sync.timer') && lines('active').includes('claude-vm-sync.timer'), log().join('\n'));
});

// vm-bundle approach 2 fix round 1 item 1 (c): two installs overlap, the other ends first (its holder gone at this one's
// to-do read): this install keeps the timer, so its trap, deciding again at the exit, starts it; the line said once.
test('vm-bundle approach 2 fix 1 item 1 (c): another install that ends before this one: this one starts the timer at its exit', () => {
  installed();
  enable();
  const lines = (p) => read(f(p)).split('\n');
  const LOCK = r('run/selfhost-box/claude-vm-install.lock');
  fs.writeFileSync(f('active'), lines('active').filter((l) => l !== 'claude-vm-sync.timer').join('\n'));
  const undo = holdLock(LOCK, '-s');
  try {
    exe(f('on-ssh'), KILLAT('*"vm-sync-ops.sh todo-state"', undo.pid, LOCK));
    fs.rmSync(f('log'));
    const a = install();
    assert.equal(a.code, 0, a.out);
    assert.ok(fs.existsSync(f('killed')), 'the holder was killed at the to-do read');
    assert.equal(a.out.split('\n').filter((l) => l === LEFTI).length, 1, a.out);
    assert.equal(tail(a.out), 'claude-vm-install: nothing to change');
    const L = log();
    assert.ok(!L.includes('systemctl start claude-vm-sync.service'), L.join('\n'));
    assert.equal(L.at(-1), 'systemctl start claude-vm-sync.timer', L.join('\n'));
    assert.ok(lines('active').includes('claude-vm-sync.timer'));
    assert.ok(lockFree(LOCK));
  } finally { undo(); }
});

// vm-bundle approach 2 fix round 1 item 1 (d): an enabled VM, nothing changed by this run, its to-do read failing, while
// another install holds the lock throughout: no sync started, a warning (its sessions run on the copies they have), exit 0.
test('vm-bundle approach 2 fix 1 item 1 (d): enabled, nothing changed, to-do read failing, another install under way: a warning, no sync run', () => {
  installed();
  enable();
  const lines = (p) => read(f(p)).split('\n');
  const LOCK = r('run/selfhost-box/claude-vm-install.lock');
  fs.writeFileSync(f('active'), lines('active').filter((l) => l !== 'claude-vm-sync.timer').join('\n'));
  w(f('todo-state'), TODOL.map((l) => `todo-state ${l} ${TM} ${l === 'kanri' ? 'd'.repeat(40) : TM} - 2026-12-18 09:30 UTC\n`).join(''));
  const undo = holdLock(LOCK, '-s');
  try {
    fs.rmSync(f('log'));
    const a = install();
    assert.equal(a.code, 0, a.out);
    assert.equal(a.out, `${NOTES()}${LEFTI}\nclaude-vm-install: warning: to-do copies not brought up to date: another install is under way (no sync started for it); run install again once it ends\nclaude-vm-install: nothing to change\n`);
    assert.ok(!log().some((l) => /^systemctl (start|enable --now) claude-vm-sync\.(timer|service)$/.test(l)), log().join('\n'));
    assert.ok(!lines('active').includes('claude-vm-sync.timer'));
  } finally { undo(); }
});

// vm-bundle approach 2 fix round 1 item 2: the guest update stamps the install lock's time again when no other install
// holds it, so claude-vm-check's 2 h age counts from this install: an earlier holder (its time 1 h 59 min old) gone
// before the guest update: the time moves into this run. Guard (passes on 4251287 too): a holder kept, the time kept
// at the guest update (read at the guest setup's ssh; the exit then stamps it, approach 2 fix round 2 item 3).
test('vm-bundle approach 2 fix 1 item 2: the guest update stamps the lock time again once the other install has ended; kept while it holds', () => {
  installed();
  const LOCK = r('run/selfhost-box/claude-vm-install.lock');
  const old = Math.floor(Date.now() / 1000) - (2 * 3600 - 60);
  let undo = holdLock(LOCK, '-s');
  try {
    fs.utimesSync(LOCK, old, old);
    exe(f('on-ssh'), KILLAT('*"cat /var/lib/claude-vm/setup.sha"', undo.pid, LOCK));
    fs.rmSync(f('setup-sha'));
    const t0 = Math.floor(Date.now() / 1000);
    const a = install();
    const t1 = Math.ceil(Date.now() / 1000);
    assert.equal(a.code, 0, a.out);
    assert.ok(fs.existsSync(f('killed')), 'the holder was killed at the setup.sha read');
    assert.ok(log().some((l) => /^ssh .*claude-vm\.new/.test(l)), log().join('\n'));
    const m = fs.statSync(LOCK).mtimeMs / 1000;
    assert.ok(m >= t0 - 1 && m <= t1, `${m} not in ${t0}..${t1}`);
  } finally { undo(); }
  // guard: the other install holds throughout: the time is kept at the guest update (the run FAILs on its to-do
  // copies, item 1)
  exe(f('on-ssh'), `case "$1" in *"guest-setup.sh --stamp "*) stat -c %Y "${LOCK}" >>"$FAKE/mtime-at" ;; esac; true`);
  fs.rmSync(f('setup-sha'));
  undo = holdLock(LOCK, '-s');
  try {
    fs.utimesSync(LOCK, old, old);
    const a = install();
    assert.equal(a.code, 1, a.out);
    assert.ok(log().some((l) => /^ssh .*claude-vm\.new/.test(l)), log().join('\n'));
    assert.equal(read(f('mtime-at')), `${old}\n`);
  } finally { undo(); }
});

// vm-bundle approach 2, plan-2 review finding 9: an uninstall removes the sync's unit files right after its disable, so
// one stopped by a sync run that never ends leaves no timer for claude-vm-check to call an install's.
test('vm-bundle approach 2, plan-2 review finding 9: an uninstall stopped by a sync run leaves no sync unit files', () => {
  installed();
  fs.rmSync(f('log'));
  w(f('active'), 'NetworkManager\n');
  w(f('runs-claude-vm-sync.service'), '1000\n');
  const s = install(['--uninstall']);
  assert.equal(s.code, 1, s.out);
  assert.match(s.out, /claude-vm-sync\.service still runs after 2 minutes/);
  for (const u of ['claude-vm-sync.service', 'claude-vm-sync.timer']) assert.ok(!fs.existsSync(r(`etc/systemd/system/${u}`)), u);
  const L = log();
  assert.ok(L.indexOf('systemctl disable --now claude-vm-sync.timer') < L.indexOf('systemctl daemon-reload'), L.join('\n'));
  assert.ok(L.indexOf('systemctl daemon-reload') < L.indexOf('systemctl show -p ActiveState --value claude-vm-sync.service'), L.join('\n'));
});

// vm-bundle approach 2, guards (pass on 49d0d41 too): a timer never enabled is not started by a FAIL's trap; a dry run
// starts nothing; an uninstall starts nothing.
test('vm-bundle approach 2 guards: no start for a never-enabled timer on a FAIL, in a dry run, or in an uninstall', () => {
  installed();
  const lines = (p) => read(f(p)).split('\n');
  const drop = (p) => fs.writeFileSync(f(p), lines(p).filter((l) => l !== 'claude-vm-sync.timer').join('\n'));
  const START = /^systemctl (start|enable --now) claude-vm-sync\.timer$/;
  drop('enabled');
  drop('active');
  fs.rmSync(f('setup-sha'));
  fs.rmSync(f('log'));
  w(f('copy-fail'));
  let a = install();
  fs.rmSync(f('copy-fail'));
  assert.equal(a.code, 1, a.out);
  assert.ok(!log().some((l) => START.test(l)), log().join('\n'));
  assert.ok(!lines('active').includes('claude-vm-sync.timer'));
  // a dry run with the timer enabled and stopped
  fs.appendFileSync(f('enabled'), '\nclaude-vm-sync.timer\n');
  fs.rmSync(f('log'));
  a = install(['--dry-run']);
  assert.match(a.out, /dry run/, a.out);
  assert.ok(!log().some((l) => START.test(l)), log().join('\n'));
  assert.ok(!lines('active').includes('claude-vm-sync.timer'));
  // an uninstall
  fs.rmSync(f('log'));
  a = install(['--uninstall']);
  assert.equal(a.code, 0, a.out);
  assert.ok(!log().some((l) => START.test(l)), log().join('\n'));
});

// vm-bundle approach 2 fix round 2 item 1 (adversarial N3): a timer not enabled is not enabled (nor started) while box-stop
// runs (a) or another install holds the install lock (b): a FAIL, no enable; the trap has no enabled timer to start.
// (c) guard (passes on 218d02e too): no hold, it is enabled and started.
test('vm-bundle approach 2 fix 2 item 1: a timer not enabled is not enabled under box-stop or another install: a FAIL', () => {
  installed();
  const lines = (p) => read(f(p)).split('\n');
  const drop = (p) => fs.writeFileSync(f(p), lines(p).filter((l) => l !== 'claude-vm-sync.timer').join('\n'));
  const LOCK = r('run/selfhost-box/claude-vm-install.lock'), BSL = r('run/selfhost-box/box-stop.lock');
  const EN = /^systemctl enable( --now)? claude-vm-sync\.timer$/;
  for (const [file, mode, why] of [[BSL, '-x', 'box-stop runs'], [LOCK, '-s', 'another install (or an uninstall) is under way']]) {
    drop('enabled');
    drop('active');
    fs.rmSync(f('log'), { force: true });
    const undo = holdLock(file, mode);
    try {
      const a = install();
      assert.equal(a.code, 1, a.out);
      assert.equal(tail(a.out), `claude-vm-install: FAIL: the sync's timer is not enabled and ${why}: run install again once it ends`);
      assert.ok(!log().some((l) => EN.test(l) || l === 'systemctl start claude-vm-sync.timer'), log().join('\n'));
      assert.ok(!lines('enabled').includes('claude-vm-sync.timer') && !lines('active').includes('claude-vm-sync.timer'));
    } finally { undo(); }
  }
  // (c) guard: no hold: enabled and started
  fs.rmSync(f('log'));
  const a = install();
  assert.equal(a.code, 0, a.out);
  assert.ok(log().includes('systemctl enable --now claude-vm-sync.timer'), log().join('\n'));
  assert.ok(lines('enabled').includes('claude-vm-sync.timer') && lines('active').includes('claude-vm-sync.timer'));
});

// vm-bundle approach 2 fix round 2 item 2 (adversarial N1): box-stop or another install that begins during the to-do
// loop (its hold taken at the first to-do read, after the first start; the end found none and started the timer): the
// holds are decided again before each start, so no start follows the hold, and the VM (not enabled) gets the hold's
// FAIL, not "not ready after 3 sync runs". The to-do read keeps failing (kanri's index on another commit).
test('vm-bundle approach 2 fix 2 item 2: a hold begun during the to-do loop: no sync start after it, the hold FAIL', () => {
  installed();
  const lines = (p) => read(f(p)).split('\n');
  const LOCK = r('run/selfhost-box/claude-vm-install.lock'), BSL = r('run/selfhost-box/box-stop.lock');
  w(f('todo-state'), TODOL.map((l) => `todo-state ${l} ${TM} ${l === 'kanri' ? 'd'.repeat(40) : TM} - 2026-12-18 09:30 UTC\n`).join(''));
  for (const [file, mode, why] of [[LOCK, '-s', 'another install is under way'], [BSL, '-x', 'box-stop runs']]) {
    fs.writeFileSync(f('active'), lines('active').filter((l) => l !== 'claude-vm-sync.timer').join('\n'));
    fs.rmSync(f('held-at'), { force: true });
    exe(f('on-ssh'), HOLDAT('*"vm-sync-ops.sh todo-state"', mode, file));
    fs.rmSync(f('log'), { force: true });
    try {
      const a = install();
      assert.ok(fs.existsSync(f('held-at')), 'the hold was taken at the to-do read');
      assert.equal(a.code, 1, a.out);
      assert.equal(tail(a.out), `claude-vm-install: FAIL: the VM's to-do copies are not built: ${why} (no sync started once it began); run install again once it ends`);
      const L = log();
      const read1 = L.findIndex((l) => /^ssh .*vm-sync-ops\.sh todo-state$/.test(l));
      assert.ok(L.indexOf('systemctl start claude-vm-sync.timer') >= 0, L.join('\n'));
      assert.ok(read1 > 0, L.join('\n'));
      assert.deepEqual(L.flatMap((l, i) => (l === 'systemctl start claude-vm-sync.service' ? [i] : [])).filter((i) => i > read1), [], L.join('\n'));
      assert.equal(L.filter((l) => l === 'systemctl start claude-vm-sync.service').length, 1, L.join('\n'));
    } finally { heldUndo(file); }
    assert.ok(lockFree(file));
  }
});

// W174 point 1: the same hold begun while the appliance is built, after the end started the timer and before the loop's
// first start: the loop's first look finds it, so no sync run starts at all.
test('W174 point 1: a hold begun during the appliance step: no sync start at all, the hold FAIL', () => {
  installed();
  const LOCK = r('run/selfhost-box/claude-vm-install.lock'), BSL = r('run/selfhost-box/box-stop.lock');
  let v = 0;
  for (const [file, mode, why] of [[LOCK, '-s', 'another install is under way'], [BSL, '-x', 'box-stop runs']]) {
    fs.writeFileSync(f('active'), read(f('active')).split('\n').filter((l) => l !== 'claude-vm-sync.timer').join('\n'));
    fs.rmSync(f('held-at'), { force: true });
    w(f('gfver'), `1:1.52.0-6ubuntu${++v}\n`);
    bumpStatus();
    exe(f('on-mfa'), HOLDAT('*', mode, file));
    fs.rmSync(f('log'), { force: true });
    try {
      const a = install();
      assert.ok(fs.existsSync(f('held-at')), 'the hold was taken at the appliance build');
      assert.equal(a.code, 1, a.out);
      assert.equal(tail(a.out), `claude-vm-install: FAIL: the VM's to-do copies are not built: ${why} (no sync started for it); run install again once it ends`);
      const L = log();
      assert.ok(L.indexOf('systemctl start claude-vm-sync.timer') >= 0, L.join('\n'));
      assert.ok(!L.includes('systemctl start claude-vm-sync.service'), L.join('\n'));
    } finally { heldUndo(file); fs.rmSync(f('on-mfa'), { force: true }); }
  }
});

// vm-bundle approach 2 fix round 2 item 3: an install that ends leaving the timer to another install (still holding the
// lock, its time 1 h 59 min old, no guest update in this run) stamps the lock's time at its exit, so claude-vm-check's
// 2 h age counts from it: the left line once, no timer start.
test('vm-bundle approach 2 fix 2 item 3: leaving the timer to another install stamps the lock time at the exit', () => {
  installed();
  enable();
  const lines = (p) => read(f(p)).split('\n');
  const LOCK = r('run/selfhost-box/claude-vm-install.lock');
  fs.writeFileSync(f('active'), lines('active').filter((l) => l !== 'claude-vm-sync.timer').join('\n'));
  const undo = holdLock(LOCK, '-s');
  try {
    const old = Math.floor(Date.now() / 1000) - (2 * 3600 - 60);
    fs.utimesSync(LOCK, old, old);
    fs.rmSync(f('log'));
    const t0 = Math.floor(Date.now() / 1000);
    const a = install();
    assert.equal(a.code, 0, a.out);
    assert.equal(a.out, `${NOTES()}${LEFTI}\nclaude-vm-install: nothing to change\n`);
    assert.ok(!log().some((l) => /^ssh .*claude-vm\.new/.test(l)), log().join('\n'));
    assert.ok(!log().some((l) => /^systemctl (start|enable --now) claude-vm-sync\.(timer|service)$/.test(l)), log().join('\n'));
    assert.ok(!lines('active').includes('claude-vm-sync.timer'));
    const m = fs.statSync(LOCK).mtimeMs / 1000;
    assert.ok(m >= t0, `${m} < ${t0}`);
    assert.ok(!lockFree(LOCK), 'the other install still holds it');
  } finally { undo(); }
});
