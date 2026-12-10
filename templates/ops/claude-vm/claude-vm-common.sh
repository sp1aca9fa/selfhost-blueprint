# Sourced after box-common.sh by the claude-vm scripts (docs/home-server.md section 10; A75 plan).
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
# G52 holes 10 and 11: the owner's steps after a trip, read from its state file. A trip for the VM's own
# act ("rebuild": true, written by claude-vm-guard) needs a new VM; after any, a new sign-in.
trip_steps() {
  local r="" si="claude-vm signin"
  ! grep -q '"rebuild": *true' "$1" 2>/dev/null || r=" --rebuild (a new VM: its disk is not trusted after its own act)"
  [ "${SIGNIN_MODE:-}" != token ] || si="claude-vm set-token (a new token)"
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
  # Fix 1b item 19: VM_HC_URL, a healthchecks check of its own for the VM's alerts; empty uses the box's.
  # Item 21: the VM disk's libvirt iotune caps; absent (a conf from before them) takes the example's values.
  # G52 part 4: what a tripwire does (stop pulls the VM's plug; alert only tells, for a first week of watching)
  # and the trips' own healthchecks check (install refuses it empty; the guard then falls back to VM_HC_URL's).
  GUARD_ACT="${GUARD_ACT:-stop}" GUARD_HC_URL="${GUARD_HC_URL:-}"
  # W114: the VM logs a reset copies (MB), and all the trips' incident folders together (GB)
  FORENSIC_COPY_MAX_MB="${FORENSIC_COPY_MAX_MB:-4096}" INCIDENTS_MAX_GB="${INCIDENTS_MAX_GB:-20}"
  VM_HC_URL="${VM_HC_URL:-}" VM_IO_BYTES_SEC="${VM_IO_BYTES_SEC:-157286400}" VM_IO_IOPS="${VM_IO_IOPS:-3000}"
  local pats=("SIGNIN_MODE:^(login|token)$" "VM_NAME:^[a-z][a-z0-9-]{0,30}$" "VM_NET:^[a-z][a-z0-9-]{0,30}$"
    "VM_BRIDGE:^virbr-[a-z0-9]{1,9}$" "VM_SUBNET:^$octet\.$octet\.$octet$" "VM_MAC:^52:54:00(:[0-9a-f]{2}){3}$"
    "VM_RAM_MB:^[1-9][0-9]{3,5}$" "VM_VCPUS:^[1-9]$" "VM_DISK_GB:^[1-9][0-9]{1,3}$" "VM_DIR:^/[A-Za-z0-9._/-]+$"
    "SLICE_CPU_WEIGHT:^[1-9][0-9]{0,3}$" "SLICE_IO_WEIGHT:^[1-9][0-9]{0,3}$"
    "SLICE_MEMORY_HIGH:^[1-9][0-9]{0,6}[KMG]?$" "SLICE_MEMORY_MAX:^[1-9][0-9]{0,6}[KMG]?$"
    "RC_CAPACITY:^[1-9]$" "QRUN_SLOTS:^[1-9]$" "SANDBOX_ALLOW_GITHUB:^(no|yes)$"
    "VM_HC_URL:^(https://[A-Za-z0-9.-]+(:[0-9]{1,5})?/[A-Za-z0-9._/-]+)?$" "VM_IO_BYTES_SEC:^[1-9][0-9]{6,10}$" "VM_IO_IOPS:^[1-9][0-9]{2,6}$"
    "GUARD_ACT:^(stop|alert)$" "GUARD_HC_URL:^(https://[A-Za-z0-9.-]+(:[0-9]{1,5})?/[A-Za-z0-9._/-]+)?$"
    "FORENSIC_COPY_MAX_MB:^[1-9][0-9]{1,5}$" "INCIDENTS_MAX_GB:^[1-9][0-9]{0,4}$")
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
  # G52 hole 7: an answer stays in dnsmasq's cache at most an hour, so a set emptied by a reboot or a failed
  # read fills again within the hour (a cached answer never passes through nftset).
  DNS_OPTIONS+="    <dnsmasq:option value='max-cache-ttl=3600'/>"$'\n'"    <dnsmasq:option value='log-queries'/>"
  [[ "$VM_DIR" != *..* ]] || { VMWHY="VM_DIR='$VM_DIR' holds '..'"; return 1; }
  # 10.x, 172.16-31.x or 192.168.x only, so the walls drop it beyond the bridge like every private range.
  [[ "$VM_SUBNET" =~ ^(10\.|172\.(1[6-9]|2[0-9]|3[01])\.|192\.168\.) ]] || { VMWHY="VM_SUBNET='$VM_SUBNET' is not a private range"; return 1; }
  HOST_IP="$VM_SUBNET.1" VM_IP="$VM_SUBNET.10"
  b="$(size_bytes "$SLICE_MEMORY_HIGH")" && [ "$b" -lt "$(size_bytes "$SLICE_MEMORY_MAX")" ] ||
    { VMWHY="SLICE_MEMORY_HIGH ($SLICE_MEMORY_HIGH) must be below SLICE_MEMORY_MAX ($SLICE_MEMORY_MAX)"; return 1; }
  [ "$b" -ge $(((VM_RAM_MB + 512) << 20)) ] || { VMWHY="SLICE_MEMORY_HIGH ($SLICE_MEMORY_HIGH) is under VM_RAM_MB plus 512M"; return 1; }
}

# Prints template $1 with each @KEY@ replaced by the checked value; fails if any @KEY@ is left.
render() {
  local out k
  out="$(<"$1")" || return 1
  for k in DNS_OPTIONS VM_NAME VM_NET VM_BRIDGE VM_SUBNET VM_MAC HOST_IP VM_IP SLICE_CPU_WEIGHT SLICE_IO_WEIGHT SLICE_MEMORY_HIGH SLICE_MEMORY_MAX; do
    out="${out//@$k@/${!k}}"
  done
  ! [[ "$out" =~ @[A-Z0-9_]+@ ]] || { echo "$NAME: FAIL: ${BASH_REMATCH[0]} left unfilled in $1" >&2; return 1; }
  printf '%s\n' "$out"
}
