# Sourced after box-common.sh by the claude-vm scripts (docs/claude-vm.md; A75 plan).
# Reads /etc/selfhost-box/claude-vm.conf (root-owned, readable: no secret in it; never overwritten by
# install) and checks every value a script puts into a file or a command: a value outside its pattern
# stops the script, never a guess.
VMCONF="$R/etc/selfhost-box/claude-vm.conf"
WAN4="$STATE/claude-vm-wan4" WALLHASH="$RUN/claude-vm-wall.sha256" WALLLOCK="$RUN/claude-vm-wall.lock"
# claude-vm-check (C6): the time of its last wall reload (verify's 90 s drill reads it), the pause verify sets
# while it tests the guest wall alone (5 min at most), and the mark claude-vm enable leaves (verify removes it):
# the hourly sign-in and unit checks run only once the units are meant to run.
CHECKRELOADED="$STATE/claude-vm-check.wall-reloaded" CHECKPAUSE="$RUN/claude-vm-check.pause" VMENABLED="$STATE/claude-vm-enabled"
# Verify's 90 s drill (fix 1b item 15): while this mark is under 120 s old, claude-vm-check's reload alert
# goes under its own key, so the drill does not use up the day's real wall-reloaded alert.
CHECKDRILL="$RUN/claude-vm-check.drill"
# Fix 2 item 7: the mark claude-vm verify keeps while it runs (its exit removes it; one under 30 min old holds
# claude-vm-check's guest-wall check, since verify removes that wall for a step), and the time of the VM's
# last start, written by the qemu hook as it loads the wall (the check waits 5 min after it: the guest wall
# loads as the VM boots). Both in /run, so a host reboot clears them.
CHECKVERIFY="$RUN/claude-vm-check.verify" VMSTARTED="$RUN/claude-vm.started"
# vm-bundle approach 2 (rereview 2 findings 1-3): the lock every real install holds from its first change (stage 1)
# to its exit, and an uninstall from its start: shared, so two installs both show; its mtime is the first one's start
# (install.sh inst_lock). The kernel drops it with the process, however it ends. claude-vm-check reads it hourly: an
# install under 2 h holds the sync's stale and timer-off alerts. Replaces the sync-stopped mark of fix round 2.
INSTLOCK="$RUN/claude-vm-install.lock"
# lock_held <file> <-s|-x> [<wait s>]: 0 when another process holds a lock on <file> that a shared (-s) or exclusive
# (-x) lock of ours would meet, 1 when it is free or missing, 2 when the probe fails. A taking probe, held a moment:
# /proc/locks cannot be read instead, since it hides a lock taken by `flock <fd>` once that flock process has ended (as
# install and box-stop take theirs). The file is opened read-only: never made, never truncated.
lock_held() {
  local fd rc=0
  [ -e "$1" ] || return 1
  { exec {fd}<"$1"; } 2>/dev/null || return 2
  if [ -n "${3:-}" ]; then flock -w "$3" -E 75 "$2" "$fd" 2>/dev/null || rc=$?
  else flock -n -E 75 "$2" "$fd" 2>/dev/null || rc=$?; fi
  exec {fd}<&-
  case "$rc" in 0) return 1 ;; 75) return 0 ;; *) return 2 ;; esac
}
# G52 hole 9 fix C1: the VM's direct web way closes only once the switch to the proxy is complete. GUESTPROXY
# holds the proxy address (HOST_IP:PORT) of the last guest setup that ran with SIGNIN_PROXY on (install writes
# it after that setup, from its own record, never the VM's word); WEBCLOSED is written at the end of a
# successful `claude-vm signin` (or by install when the proxy already runs with a sign-in) while GUESTPROXY
# matches the conf. Install with SIGNIN_PROXY=off and `claude-vm signout` remove WEBCLOSED; each write or
# removal reloads the wall. Both root's, in $STATE.
GUESTPROXY="$STATE/claude-vm-guest-proxy" WEBCLOSED="$STATE/claude-vm-web-closed"

# Text from the VM shown on the owner's terminal: printable ASCII, tabs and newlines only (no escapes such
# as OSC 52, which would write the owner's clipboard; fix 1b item 13).
clean() { LC_ALL=C tr -c '\11\12\40-\176' '?'; }

# Bytes of a systemd size (plain number, K, M, G: powers of 1024 as systemd reads them).
size_bytes() {
  [[ "$1" =~ ^([0-9]{1,7})([KMG]?)$ ]] || return 1
  local n=$((10#${BASH_REMATCH[1]}))
  case "${BASH_REMATCH[2]}" in K) echo $((n << 10)) ;; M) echo $((n << 20)) ;; G) echo $((n << 30)) ;; *) echo "$n" ;; esac
}
octet='(25[0-5]|2[0-4][0-9]|1[0-9]{2}|[1-9]?[0-9])'
# W195: "silence" when a trip file says so for certain (claude-vm-guard.py trip_read: read as JSON, since its `why`
# can hold text the VM chose), else "other": missing, unreadable, odd, from before the kind, or python failed.
trip_kind() {
  local k
  k="$(/usr/bin/python3 -I "$SRC/claude-vm-guard.py" trip-kind "$1" 2>/dev/null)" && [ "$k" = silence ] || k=other
  echo "$k"
}
# G52 holes 10 and 11: the owner's steps after a trip, read from its state file. A trip for the VM's own
# act ("rebuild": true, written by claude-vm-guard) needs a new VM; after any, a new sign-in. W195: one for silence
# needs only `sudo claude-vm start`, without a sign-out when the VM holds only the proxy's fake sign-ins. A test trip
# (verify's, or pull-plug by hand) is nobody's theft: the VM is kept and nobody signs out. Its kind cannot come from
# `why`: JSON escapes the quotes there. signin_step: the sign-in this conf takes (the proxy's runs as root).
signin_step() {
  if [ "${SIGNIN_MODE:-}" = token ]; then echo "claude-vm set-token (a new token)"
  elif [ "${SIGNIN_PROXY:-}" = on ]; then echo "sudo claude-vm signin"
  else echo "claude-vm signin"; fi
}
trip_steps() {
  local r=", then sudo claude-vm start" si
  si="$(signin_step)"
  if grep -q '"kind": *"test"' "$1" 2>/dev/null; then echo "sudo claude-vm-guard reset --keep-disk, then sudo claude-vm start"; return; fi
  ! grep -q '"rebuild": *true' "$1" 2>/dev/null || r=" --rebuild (a new VM: its disk is not trusted after its own act)"
  if [ "$(trip_kind "$1")" = silence ]; then
    if [ "${SIGNIN_PROXY:-}" = on ] && [ -e "$WEBCLOSED" ]; then echo "sudo claude-vm start"
    else echo "sign out of all devices at claude.ai, then sudo claude-vm start, then $si"; fi
    return
  fi
  echo "sign out of all devices at claude.ai, then sudo claude-vm-guard reset$r, then $si"
}
valid_ip4() { [[ "$1" =~ ^$octet\.$octet\.$octet\.$octet$ ]]; }

# Fails with VMWHY set to the first bad value. Plan section 1: the slice caps hold the VM below the
# apps, so MemoryHigh is under MemoryMax (the guest slows before qemu is killed) and at least the
# guest's RAM plus 512 MiB for qemu itself (else the cap would throttle a guest that only uses its RAM).
load_vm_conf() {
  local v k b
  VMWHY=""
  [ -r "$VMCONF" ] || { VMWHY="cannot read $VMCONF"; return 1; }
  . "$VMCONF"
  # G51: the sandboxed sessions reach github.com only when the owner sets yes; absent is no.
  SANDBOX_ALLOW_GITHUB="${SANDBOX_ALLOW_GITHUB:-no}"
  # W107 (G52 part 5): the box's sign-in proxy; off until its box run passes and the VM is switched to it.
  SIGNIN_PROXY="${SIGNIN_PROXY:-off}" SIGNIN_PROXY_PORT="${SIGNIN_PROXY_PORT:-3129}"
  # Fix 1b item 19: VM_HC_URL, a healthchecks check of its own for the VM's alerts; empty uses the box's.
  # Item 21: the VM disk's libvirt iotune caps; absent (a conf from before them) takes the example's values.
  # G52 part 4: what a tripwire does (stop pulls the VM's plug; alert only tells, for a first week of watching)
  # and the trips' own healthchecks check (install refuses it empty; the guard then falls back to VM_HC_URL's).
  GUARD_ACT="${GUARD_ACT:-stop}" GUARD_HC_URL="${GUARD_HC_URL:-}"
  # A79: cloud-rules-check's own healthchecks check; empty = the rule is not watched yet
  RULES_HC_URL="${RULES_HC_URL:-}"
  # W114: the VM logs a reset copies (MB), and all the trips' incident folders together (GB)
  FORENSIC_COPY_MAX_MB="${FORENSIC_COPY_MAX_MB:-4096}" INCIDENTS_MAX_GB="${INCIDENTS_MAX_GB:-20}"
  VM_HC_URL="${VM_HC_URL:-}" VM_IO_BYTES_SEC="${VM_IO_BYTES_SEC:-157286400}" VM_IO_IOPS="${VM_IO_IOPS:-3000}"
  # W99 (plan 1.8): the passkey push gate; off installs nothing of it.
  PUSHGATE="${PUSHGATE:-off}" PUSHGATE_TARGETS="${PUSHGATE_TARGETS-vm/*}" PUSHGATE_CAP="${PUSHGATE_CAP:-6}"
  PUSHGATE_HTTPS_PORT="${PUSHGATE_HTTPS_PORT:-9443}" PUSHGATE_LOCAL_PORT="${PUSHGATE_LOCAL_PORT:-917}"
  PUSHGATE_ENROLL_HTTPS_PORT="${PUSHGATE_ENROLL_HTTPS_PORT:-9444}" PUSHGATE_ENROLL_LOCAL_PORT="${PUSHGATE_ENROLL_LOCAL_PORT:-918}"
  PUSHGATE_OPERATOR_OK="${PUSHGATE_OPERATOR_OK:-}"
  local pats=("SIGNIN_MODE:^(login|token)$" "VM_NAME:^[a-z][a-z0-9-]{0,30}$" "VM_NET:^[a-z][a-z0-9-]{0,30}$"
    "VM_BRIDGE:^virbr-[a-z0-9]{1,9}$" "VM_SUBNET:^$octet\.$octet\.$octet$" "VM_MAC:^52:54:00(:[0-9a-f]{2}){3}$"
    "VM_RAM_MB:^[1-9][0-9]{3,5}$" "VM_VCPUS:^[1-9]$" "VM_DISK_GB:^[1-9][0-9]{1,3}$" "VM_DIR:^/[A-Za-z0-9._/-]+$"
    "SLICE_CPU_WEIGHT:^[1-9][0-9]{0,3}$" "SLICE_IO_WEIGHT:^[1-9][0-9]{0,3}$"
    "SLICE_MEMORY_HIGH:^[1-9][0-9]{0,6}[KMG]?$" "SLICE_MEMORY_MAX:^[1-9][0-9]{0,6}[KMG]?$"
    "RC_CAPACITY:^[1-9]$" "QRUN_SLOTS:^[1-9]$" "SANDBOX_ALLOW_GITHUB:^(no|yes)$" "SIGNIN_PROXY:^(off|on)$" "SIGNIN_PROXY_PORT:^[1-9][0-9]{3,4}$"
    "VM_HC_URL:^(https://[A-Za-z0-9.-]+(:[0-9]{1,5})?/[A-Za-z0-9._/-]+)?$" "VM_IO_BYTES_SEC:^[1-9][0-9]{6,10}$" "VM_IO_IOPS:^[1-9][0-9]{2,6}$"
    "GUARD_ACT:^(stop|alert)$" "GUARD_HC_URL:^(https://[A-Za-z0-9.-]+(:[0-9]{1,5})?/[A-Za-z0-9._/-]+)?$"
    "RULES_HC_URL:^(https://[A-Za-z0-9.-]+(:[0-9]{1,5})?/[A-Za-z0-9._/-]+)?$"
    "FORENSIC_COPY_MAX_MB:^[1-9][0-9]{1,5}$" "INCIDENTS_MAX_GB:^[1-9][0-9]{0,4}$"
    "PUSHGATE:^(off|on)$" "PUSHGATE_CAP:^[1-9][0-9]?$" "PUSHGATE_HTTPS_PORT:^[1-9][0-9]{0,4}$" "PUSHGATE_ENROLL_HTTPS_PORT:^[1-9][0-9]{0,4}$"
    "PUSHGATE_LOCAL_PORT:^[1-9][0-9]{0,3}$" "PUSHGATE_ENROLL_LOCAL_PORT:^[1-9][0-9]{0,3}$" "PUSHGATE_OPERATOR_OK:^([a-z_][a-z0-9_-]{0,31})?$")
  for v in "${pats[@]}"; do
    k="${v%%:*}"
    [[ "${!k:-}" =~ ${v#*:} ]] || { VMWHY="$k='${!k:-}' in $VMCONF is not valid"; return 1; }
  done
  # G52 fence: the DNS allowlist, checked name by name (it goes into the network XML and dnsmasq's options).
  ALLOW_DOMAINS="${ALLOW_DOMAINS-anthropic.com claude.ai claude.com github.com githubusercontent.com npmjs.org nodejs.org ubuntu.com}"
  local d n=0 names="" lab='[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?'
  DNS_OPTIONS=""
  for d in $ALLOW_DOMAINS; do
    [[ "$d" =~ ^$lab(\.$lab)+$ ]] && [ ${#d} -le 253 ] || { VMWHY="ALLOW_DOMAINS: '$d' in $VMCONF is not a host name"; return 1; }
    n=$((n + 1)) names+="/$d"
    DNS_OPTIONS+="    <dnsmasq:option value='server=/$d/9.9.9.9'/>"$'\n'"    <dnsmasq:option value='server=/$d/1.1.1.1'/>"$'\n'
  done
  [ "$n" -ge 1 ] && [ "$n" -le 30 ] || { VMWHY="ALLOW_DOMAINS in $VMCONF names $n hosts (1 to 30)"; return 1; }
  # Every other name gets no answer (the longest match wins in dnsmasq); each answer for a listed name goes
  # into the wall's allow4 set before the VM gets it; every query goes to the journal for the guard.
  # A84: address=/#/ alone still forwards to the box's resolv.conf (dnsmasq 2.91: the box's tailnet and every
  # other name answered); no-resolv drops those servers, no-hosts the box's /etc/hosts.
  DNS_OPTIONS+="    <dnsmasq:option value='no-resolv'/>"$'\n'"    <dnsmasq:option value='no-hosts'/>"$'\n'
  DNS_OPTIONS+="    <dnsmasq:option value='address=/#/'/>"$'\n'"    <dnsmasq:option value='nftset=$names/4#inet#claude_vm_wall#allow4'/>"$'\n'
  # G52 hole 9 fix S2: the VM's time server names (Ubuntu's systemd-timesyncd: ntp.ubuntu.com, its
  # FallbackNTP) also go into ntp4, the only addresses the VM's udp 123 reaches with SIGNIN_PROXY on. The
  # longest match wins in dnsmasq, so this line names allow4 too. Always rendered: the network's XML stays
  # the same in both modes, so a switch needs no new network (a box made earlier redefines it once).
  DNS_OPTIONS+="    <dnsmasq:option value='nftset=/ntp.ubuntu.com/4#inet#claude_vm_wall#allow4,4#inet#claude_vm_wall#ntp4'/>"$'\n'
  # G52 hole 7: an answer stays in dnsmasq's cache at most an hour, so a set emptied by a reboot or a failed
  # read fills again within the hour (a cached answer never passes through nftset).
  DNS_OPTIONS+="    <dnsmasq:option value='max-cache-ttl=3600'/>"$'\n'"    <dnsmasq:option value='log-queries'/>"
  [[ "$VM_DIR" != *..* ]] || { VMWHY="VM_DIR='$VM_DIR' holds '..'"; return 1; }
  # 10.x, 172.16-31.x or 192.168.x only, so the walls drop it beyond the bridge like every private range.
  [[ "$VM_SUBNET" =~ ^(10\.|172\.(1[6-9]|2[0-9]|3[01])\.|192\.168\.) ]] || { VMWHY="VM_SUBNET='$VM_SUBNET' is not a private range"; return 1; }
  HOST_IP="$VM_SUBNET.1" VM_IP="$VM_SUBNET.10"
  # W107 review R4: the proxy carries login mode's sign-in only (token mode keeps its token in the VM).
  [ "$SIGNIN_PROXY" = off ] || [ "$SIGNIN_MODE" = login ] || { VMWHY="SIGNIN_PROXY=on in $VMCONF needs SIGNIN_MODE=login (it has $SIGNIN_MODE)"; return 1; }
  [ "$SIGNIN_PROXY_PORT" -le 65535 ] || { VMWHY="SIGNIN_PROXY_PORT='$SIGNIN_PROXY_PORT' in $VMCONF is not a port"; return 1; }
  # W99 plan 1.8: the local ports below 1024 (R3: no unprivileged user may bind them), four distinct ports; each
  # target an exact branch name or <prefix>/* (git's full name rules: claude-push.py's targets_parse, at install).
  local p
  for p in PUSHGATE_HTTPS_PORT PUSHGATE_ENROLL_HTTPS_PORT; do [ "${!p}" -le 65535 ] || { VMWHY="$p='${!p}' in $VMCONF is not a port"; return 1; }; done
  for p in PUSHGATE_LOCAL_PORT PUSHGATE_ENROLL_LOCAL_PORT; do [ "${!p}" -le 1023 ] || { VMWHY="$p='${!p}' in $VMCONF is not a port below 1024"; return 1; }; done
  # bash alone: the wall and the qemu hook load this conf with a bare PATH (no sort or wc there)
  local -A seen=()
  for p in PUSHGATE_HTTPS_PORT PUSHGATE_ENROLL_HTTPS_PORT PUSHGATE_LOCAL_PORT PUSHGATE_ENROLL_LOCAL_PORT; do
    [ -z "${seen[${!p}]+x}" ] || { VMWHY="the four PUSHGATE_*_PORT values in $VMCONF must differ"; return 1; }
    seen[${!p}]=1
  done
  local -a tg
  read -ra tg <<<"$PUSHGATE_TARGETS" # no glob: vm/* stays as written
  for p in "${tg[@]}"; do
    [[ "$p" =~ ^[A-Za-z0-9_][A-Za-z0-9._/-]{0,199}(/\*)?$ ]] && [[ "$p" != *..* ]] ||
      { VMWHY="PUSHGATE_TARGETS: '$p' in $VMCONF is not a branch name or <prefix>/*"; return 1; }
  done
  [ "$PUSHGATE" = off ] || [ "${#tg[@]}" -ge 1 ] || { VMWHY="PUSHGATE_TARGETS in $VMCONF is empty"; return 1; }
  # W107 review X8: the host wall's one rule for the proxy, only with it on: the VM's address to the box's
  # bridge address at the proxy's port, tcp; off leaves the line empty (claude-vm-wall.nft, @SIGNIN_WALL@).
  SIGNIN_WALL=""
  [ "$SIGNIN_PROXY" = off ] || SIGNIN_WALL="iifname \"$VM_BRIDGE\" ip saddr $VM_IP ip daddr $HOST_IP tcp dport $SIGNIN_PROXY_PORT accept"
  # W107 chunk C: the guest wall's twin (guest/guest-wall.nft, @SIGNIN_GUEST_WALL@): the VM may reach that port only.
  SIGNIN_GUEST_WALL=""
  [ "$SIGNIN_PROXY" = off ] || SIGNIN_GUEST_WALL="ip daddr $HOST_IP tcp dport $SIGNIN_PROXY_PORT accept"
  # G52 hole 9: the VM's direct web way to the allowed names (claude-vm-wall.nft, @SIGNIN_WEB_WALL@), only with
  # the proxy off; with it on the proxy is the only way out (names checked on the box, apt over its plain relay).
  # Fix C1: closed only with the proxy on AND the box's stamp that the switch is complete (WEBCLOSED above):
  # until then the guest setup's fetches and the old direct sign-in keep working.
  SIGNIN_WEB_WALL=""
  [ "$SIGNIN_PROXY" = on ] && [ -f "$WEBCLOSED" ] || SIGNIN_WEB_WALL="iifname \"$VM_BRIDGE\" ip daddr @allow4 tcp dport { 80, 443 } accept"
  # Fix S2: with the proxy on, the VM's udp 123 reaches only the time servers' addresses (ntp4), not every
  # allowed name's; off keeps allow4 as before.
  SIGNIN_NTP_SET=@allow4
  [ "$SIGNIN_PROXY" = off ] || SIGNIN_NTP_SET=@ntp4
  # Fix 2 R2: the same two limits in the kernel for flows already running (claude-vm-wall.nft,
  # @SIGNIN_FLOW_WALL@, before the established accept): with the stamp, no packet from the bridge (any source
  # address on it) to port 80 or 443 out of the box (the proxy is on the input chain, not here); with the proxy
  # on, no udp 123 to an address outside ntp4. The load's conntrack flush (claude-vm-wall.sh) stays.
  SIGNIN_FLOW_WALL=""
  [ -n "$SIGNIN_WEB_WALL" ] || SIGNIN_FLOW_WALL="iifname \"$VM_BRIDGE\" meta l4proto tcp th dport { 80, 443 } counter name vm_drops drop"
  [ "$SIGNIN_PROXY" = off ] || SIGNIN_FLOW_WALL="${SIGNIN_FLOW_WALL:+$SIGNIN_FLOW_WALL
    }iifname \"$VM_BRIDGE\" udp dport 123 ip daddr != @ntp4 counter name vm_drops drop"
  # Fix S1: with the proxy on, the proxy's own user (claude-signin, made by install before the wall loads)
  # starts no connection to a private, loopback (but the box's resolver at port 53) or router address, and
  # none over IPv6: a name that answers such an address cannot turn the proxy into a way into the LAN.
  # Only once that user exists: nft resolves the name at load, so a conf switched on before the install made
  # it would fail every load (and the check would stop the VM); with no such user no process runs as it. The
  # install's load after it makes the user renders the chain (the render hash changes with it).
  # Fix 2 R3: refused with an ICMP admin-prohibited answer, never a silent drop, so a box-side claude login or
  # update run as claude-signin fails at once instead of hanging until its timeout.
  # W99 plan 1.4 (R3): with PUSHGATE on, only root (tailscaled, the enroll listener's owner) opens a connection to
  # the page's and the enroll listener's local ports, in the same output chain (rendered when either is on).
  local eg=""
  [ "$PUSHGATE" = off ] || eg="
    ip daddr 127.0.0.1 tcp dport { $PUSHGATE_LOCAL_PORT, $PUSHGATE_ENROLL_LOCAL_PORT } ct state new meta skuid != 0 reject with tcp reset"
  [ "$SIGNIN_PROXY" = off ] || ! getent passwd claude-signin >/dev/null 2>&1 || eg+="
    meta skuid \"claude-signin\" ip daddr 127.0.0.0/8 meta l4proto { tcp, udp } th dport 53 accept
    meta skuid \"claude-signin\" ct state new ip daddr @private4 reject with icmpx admin-prohibited
    meta skuid \"claude-signin\" ct state new ip daddr @wan4 reject with icmpx admin-prohibited
    meta skuid \"claude-signin\" meta nfproto ipv6 reject with icmpx admin-prohibited"
  SIGNIN_EGRESS=""
  [ -z "$eg" ] || SIGNIN_EGRESS="chain output {
    type filter hook output priority -10; policy accept;$eg
  }"
  b="$(size_bytes "$SLICE_MEMORY_HIGH")" && [ "$b" -lt "$(size_bytes "$SLICE_MEMORY_MAX")" ] ||
    { VMWHY="SLICE_MEMORY_HIGH ($SLICE_MEMORY_HIGH) must be below SLICE_MEMORY_MAX ($SLICE_MEMORY_MAX)"; return 1; }
  [ "$b" -ge $(((VM_RAM_MB + 512) << 20)) ] || { VMWHY="SLICE_MEMORY_HIGH ($SLICE_MEMORY_HIGH) is under VM_RAM_MB plus 512M"; return 1; }
}

# Prints template $1 with each @KEY@ replaced by the checked value; fails if any @KEY@ is left.
render() {
  local out k
  out="$(<"$1")" || return 1
  for k in DNS_OPTIONS SIGNIN_WALL SIGNIN_GUEST_WALL SIGNIN_WEB_WALL SIGNIN_FLOW_WALL SIGNIN_NTP_SET SIGNIN_EGRESS VM_NAME VM_NET VM_BRIDGE VM_SUBNET VM_MAC HOST_IP VM_IP SLICE_CPU_WEIGHT SLICE_IO_WEIGHT SLICE_MEMORY_HIGH SLICE_MEMORY_MAX; do
    out="${out//@$k@/${!k}}"
  done
  ! [[ "$out" =~ @[A-Z0-9_]+@ ]] || { echo "$NAME: FAIL: ${BASH_REMATCH[0]} left unfilled in $1" >&2; return 1; }
  printf '%s\n' "$out"
}

# W118.1: libguestfs's fixed appliance (kernel, initrd, root; root's, 0700, read only in reset's cage), kept
# current by the install and by claude-vm-guard reset before each VM-log copy. It is stale when a part is
# missing or empty, or when dpkg's status file's time differs from the build's (any package upgrade,
# libguestfs's or the kernel's: .version carries the status file's time as it was read before the build, so a
# change during a build makes the next call build again; W118 triage 1 item 5: any difference, also a status file
# older than the build after a restore or a clock step, never only a newer one). A build goes to <appl>.new and is self-tested there (one launch in
# the cage on a blank disk, claude-vm-guard.py gf-selftest); only a passing build replaces the one in use, and
# a failed one is removed. The 4th argument: `install` also self-tests the appliance in use when current;
# `reset` self-tests only a new build (W118 plan fix 9) and builds none while apt, dpkg or a backup pull is busy
# (box-common's busy; W118 triage 1 item 6: the install refuses to start then, a reset goes on with the one in
# place). One build at a time (<appl>.lock, exclusive, up to 1 h; reset's copy holds it shared, gf_read_lock).
# Sets GF_BUILT (1 when a new appliance went in) and, on failure, GFWHY. Under DRY it only reads.
# The lock's fd is closed in every child it starts, so no child keeps the lock past the call.
gf_appliance() {
  local a="$1" py="$2" logs="$3" mode="${4:-}" fd snap gfver why
  GF_BUILT=0 GFWHY=""
  if [ "$DRY" = 1 ]; then
    gf_stale "$a" || return 1
    # a current appliance's self-test changes nothing, so a dry run with nothing to change says only that
    [ -z "$GFSTALE" ] || echo "would build libguestfs's appliance in ${a#"$R"} ($GFSTALE), then self-test it"
    return 0
  fi
  exec {fd}>>"$a.lock" || { GFWHY="cannot open ${a#"$R"}.lock"; return 1; }
  if ! flock -n "$fd"; then
    echo "$NAME: waiting for another build of the appliance (up to 1 h)"
    flock -w 3600 "$fd" || { GFWHY="another build of the appliance held ${a#"$R"}.lock for 1 h"; gf_end "$fd" 1; return; }
  fi
  # W118 plan fix 10: a swap cut between its two moves leaves only <appl>.old; it goes back first
  if [ ! -e "$a" ] && [ -d "$a.old" ]; then
    mv -T "$a.old" "$a" || { GFWHY="cannot move ${a#"$R"}.old, left by a cut swap, back to ${a#"$R"}"; gf_end "$fd" 1; return; }
  fi
  gf_stale "$a" || { gf_end "$fd" 1; return; }
  if [ -z "$GFSTALE" ]; then
    [ "$mode" != install ] || gf_selftest "$a" "$py" "$logs" "$fd" || { gf_end "$fd" 1; return; }
    gf_end "$fd" 0; return
  fi
  if [ "$mode" = reset ]; then
    why="$(busy {fd}>&-)"
    [ -z "$why" ] || { GFWHY="busy: $why; the build waits for the next reset or install"; gf_end "$fd" 1; return; }
  fi
  snap="$(stat -c %.9Y "$R/var/lib/dpkg/status" {fd}>&-)" && [ -n "$snap" ] ||
    { GFWHY="cannot read the time of ${R}/var/lib/dpkg/status"; gf_end "$fd" 1; return; }
  gfver="$(dpkg-query -W -f='${Version}' libguestfs-tools 2>/dev/null {fd}>&-)" || gfver=""
  [ -n "$gfver" ] || { GFWHY="cannot read libguestfs-tools's version (dpkg-query -W libguestfs-tools)"; gf_end "$fd" 1; return; }
  echo "$NAME: building libguestfs's appliance for libguestfs-tools $gfver in ${a#"$R"} ($GFSTALE; a few minutes)"
  rm -rf "$a.new" "$a.old" {fd}>&- || { GFWHY="cannot remove the leftover ${a#"$R"}.new or ${a#"$R"}.old"; gf_end "$fd" 1; return; }
  libguestfs-make-fixed-appliance "$a.new" {fd}>&- ||
    { rm -rf "$a.new" {fd}>&-; GFWHY="libguestfs-make-fixed-appliance ${a#"$R"}.new failed (its output above); the appliance in use is unchanged"; gf_end "$fd" 1; return; }
  if ! { chmod 700 "$a.new" {fd}>&- && (umask 077 && printf '%s\n' "$gfver" >"$a.new/.version") &&
         touch -d "@$snap" "$a.new/.version" {fd}>&-; }; then
    rm -rf "$a.new" {fd}>&-; GFWHY="cannot set up ${a#"$R"}.new (chmod, .version or touch failed); the appliance in use is unchanged"; gf_end "$fd" 1; return
  fi
  gf_selftest "$a.new" "$py" "$logs" "$fd" || { rm -rf "$a.new" {fd}>&-; gf_end "$fd" 1; return; }
  if [ -e "$a" ] && ! mv -T "$a" "$a.old" {fd}>&-; then
    rm -rf "$a.new" {fd}>&-; GFWHY="cannot move ${a#"$R"} aside for the new build; the appliance in use is unchanged"; gf_end "$fd" 1; return
  fi
  if ! mv -T "$a.new" "$a" {fd}>&-; then
    [ ! -e "$a.old" ] || mv -T "$a.old" "$a" {fd}>&-
    rm -rf "$a.new" {fd}>&-; GFWHY="cannot move ${a#"$R"}.new into place; the appliance in use is unchanged"; gf_end "$fd" 1; return
  fi
  GF_BUILT=1
  rm -rf "$a.old" {fd}>&- || echo "$NAME: warning: cannot remove ${a#"$R"}.old (the next build removes it)"
  gf_end "$fd" 0
}
# Sets GFSTALE to why <appl> $1 needs a build, or empty when it is current; fails with GFWHY when dpkg's status
# file cannot be read (then nobody can tell whether libguestfs changed: never taken as current).
gf_stale() {
  local p
  GFSTALE=""
  [ -r "$R/var/lib/dpkg/status" ] || { GFWHY="cannot read ${R}/var/lib/dpkg/status, so cannot tell whether libguestfs changed"; return 1; }
  for p in README.fixed kernel initrd root .version; do
    [ -s "$1/$p" ] || { GFSTALE="${p} missing or empty"; return 0; }
  done
  local s v
  s="$(stat -c %.9Y "$R/var/lib/dpkg/status")" v="$(stat -c %.9Y "$1/.version")" || v=""
  [ -n "$s" ] && [ "$s" = "$v" ] || GFSTALE="packages changed since the last build"
}
# One launch in reset's cage with appliance $1 (claude-vm-guard.py $2 gf-selftest, logs under $3), the lock fd $4
# closed in it; fails with GFWHY naming the self-test's first 600 characters.
gf_selftest() {
  local x fd="$4"
  x="$(GUARD_LOG="$3" GUARD_APPLIANCE="$1" /usr/bin/python3 -I "$2" gf-selftest 2>&1 {fd}>&-)" && return 0
  GFWHY="reset's copy of the VM's logs cannot work on this box (claude-vm-guard.py gf-selftest): $(head -c 900 <<<"${x:-no output}" | clean | tr '\n' ' ')"
  return 1
}
gf_end() { local fd="$1"; exec {fd}>&-; return "$2"; }
# W118 triage 1 item 7: reset's copy reads appliance $1 under a shared lock on <appl>.lock, so a build elsewhere
# swaps it only after the copy (waits up to 1 h for one running, then goes on without: the copy may then fail and
# asks). Sets GFLK to the fd, empty when not held; the caller closes it (exec {GFLK}>&-) before any prompt.
gf_read_lock() {
  local fd
  GFLK=""
  [ "$DRY" = 0 ] || return 0
  { exec {fd}>>"$1.lock"; } 2>/dev/null || { echo "$NAME: warning: cannot open ${1#"$R"}.lock: a build during the copy is not held off"; return 0; }
  if ! flock -s -n "$fd"; then
    echo "$NAME: waiting for a build of the appliance to end (up to 1 h)"
    flock -s -w 3600 "$fd" || { echo "$NAME: warning: a build of the appliance held ${1#"$R"}.lock for 1 h; the copy goes on without the lock"; exec {fd}>&-; return 0; }
  fi
  GFLK="$fd"
}

# todo_check (vm-bundle criterion 5; install.sh and repo-keys.sh copies): every to-do list's copy and id index in the VM
# is made for this guest setup and at the box's main; install.sh says why it reads these two and never the sync's word.
# The caller sets SSHVM (the VM as vmadmin), TDSYNC (the sync's folder) and gsha (the guest setup's sha).
todo_check() {
  local o l k f1 f2 f3 line c x e d wo
  TDOK=0 TDLINE=() TDBAD=() TDNAMED=()
  o="$("${SSHVM[@]}" "sudo /usr/local/lib/claude-vm/vm-sync-ops.sh todo-state" </dev/null 2>/dev/null)" || o=""
  grep -qx "vm-sync-ops: OK: todo-state" <<<"$o" || { TDBAD=("the VM's to-do copies cannot be read (vm-sync-ops todo-state)"); return 1; }
  for l in $(sed 's/#.*//' "$SRC/guest/todo.conf" | awk 'NF { print $1 }'); do
    line="$(awk -v l="$l" '$1 == "todo-state" && $2 == l { print; exit }' <<<"$o" | head -c 300)" || line=""
    if [ "$line" = "todo-state $l notcloned" ]; then TDNAMED+=("$l (not cloned in the VM)"); continue; fi
    k="$(head -c 300 "$TDSYNC/$l.todo" 2>/dev/null | head -1)" || k=""
    read -r f1 f2 f3 _ <<<"$k" || true
    if [ "$f1" = nomain ] && [ "$f2" = "$gsha" ]; then TDNAMED+=("$l (no main on the box yet)"); continue; fi
    if ! [[ "$f1" =~ ^[0-9a-f]{40}$ ]] || [ "$f3" != "$gsha" ]; then TDBAD+=("$l (no sync run has made it for this guest setup yet)"); continue; fi
    [ -n "$line" ] || { TDBAD+=("$l (the VM named no copy)"); continue; }
    read -r _ _ c x e d <<<"$line" || true
    if [ "$c" != "$f1" ]; then TDBAD+=("$l (its copy is at ${c:0:7}, the box's main at ${f1:0:7})")
    elif [ "$x" != "$f1" ] || [ "$e" != - ]; then
      [ "$e" != - ] || e=""
      TDBAD+=("$l (its id index names ${x:0:7}${e:+ with error $e}, its copy ${c:0:7})")
    else
      wo="$(head -c 600 "$TDSYNC/$l.todo" 2>/dev/null | sed -n '2s/^without //p')" || wo=""
      TDLINE+=("$l ${c:0:7} (${d:-unknown date})${wo:+ without $wo}")
    fi
  done
  [ "${#TDBAD[@]}" = 0 ] && TDOK=1
}
