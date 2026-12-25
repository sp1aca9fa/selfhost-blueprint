#!/usr/bin/env bash
# Claude's VM, stage 1 (A75 plan sections 1-3 and 12; docs/claude-vm.md section 3). Root only.
#   install.sh [--dry-run]              host steps, the VM and its first boot; then `claude-vm verify`
#   install.sh --new-repos [--dry-run]  the same, for vm-update once a new repo's keys work: takes a list that adds a
#                                       repo, and writes RC_REPOS in the conf to go with it
#   install.sh --uninstall [--dry-run]  undoes them; keeps the conf, the disk, bundles and state
# Refuses before any change: not root, no box tooling, a trial kernel, busy (75), no /dev/kvm, another
# libvirt domain (the slice caps are shared by every guest), a claude-vm domain or network unlike the
# conf, a list with a repo the box lacks (without --new-repos), an RC_REPOS the list does not hold, a VM_SUBNET the
# host already uses, an unknown owner or time zone. Every change goes through act;
# each step looks first, so a re-run prints "nothing to change". An existing disk is never replaced.
set -euo pipefail
NAME=claude-vm-install
SRC="$(dirname "$(readlink -f "$0")")"
LIB="${BOX_ROOT:-}/usr/local/lib/selfhost-box"
[ -r "$LIB/box-common.sh" ] || { echo "$NAME: FAIL: the box tooling is missing ($LIB/box-common.sh): install it first (docs/home-server.md section 7)"; exit 1; }
. "$LIB/box-common.sh"
. "$SRC/claude-vm-common.sh"
UN=0 NEWREPOS=0
for a in "$@"; do
  case "$a" in "") ;; --dry-run) DRY=1 ;; --uninstall) UN=1 ;; --new-repos) NEWREPOS=1 ;;
    *) echo "usage: sudo install.sh [--new-repos] [--dry-run] | sudo install.sh --uninstall [--dry-run]" >&2; exit 2 ;; esac
done
need_root
VMLIB="$LIB/claude-vm" SD="$R/etc/systemd/system"
DROPIN="$SD/machine.slice.d/50-claude-vm.conf" HOOK="$R/etc/libvirt/hooks/qemu.d/50-claude-vm-wall"
GUESTS="$R/etc/default/libvirt-guests" KEYRING="$R/usr/share/keyrings/ubuntu-cloudimage-keyring.gpg"
WALL="$R/usr/local/sbin/claude-vm-wall" HOSTKEY="$STATE/claude-vm-ssh-host-ed25519"
LINKS=("claude-vm-wall.sh:$WALL" "claude-vm.sh:$R/usr/local/bin/claude-vm" "install.sh:$R/usr/local/sbin/claude-vm-install"
  "box-push.sh:$R/usr/local/bin/box-push" "claude-vm-bundle.sh:$R/usr/local/sbin/claude-vm-bundle"
  "claude-vm-check.sh:$R/usr/local/sbin/claude-vm-check" "wifi-watchdog.sh:$R/usr/local/sbin/wifi-watchdog"
  "backups-check.sh:$R/usr/local/sbin/backups-check" "cloud-rules-check.sh:$R/usr/local/sbin/cloud-rules-check" "claude-vm-guard.sh:$R/usr/local/sbin/claude-vm-guard"
  "claude-vm-sync.sh:$R/usr/local/sbin/claude-vm-sync" "box-sync-serve.sh:$R/usr/local/sbin/box-sync-serve")
# The host's units: the daily bundles (C4) and the checks (C6: claude-vm-check, wifi-watchdog, backups-check; A79: cloud-rules-check),
# their not-apps lines (box-stop refuses a unit it cannot place), and the bundles' folder, owner-only. G52: the
# guard (claude-vm-guard.service), enabled before the VM is made or started: the hook refuses a start without it.
UNITS=(claude-vm-bundle.service claude-vm-bundle.timer claude-vm-check.service claude-vm-check.timer
  wifi-watchdog.service wifi-watchdog.timer backups-check.service backups-check.timer cloud-rules-check.service cloud-rules-check.timer claude-vm-guard.service)
TIMERS=(claude-vm-bundle.timer claude-vm-check.timer wifi-watchdog.timer backups-check.timer cloud-rules-check.timer)
NOTAPPS="$R/etc/selfhost-box/not-apps" BD="$STATE/claude-vm-bundles"
# W107 (G52 part 5): the sign-in proxy, an app of the box (never in not-apps), under its own system user.
# W107 review R5/X5: the box login's own home (Claude Code installed there for `claude-vm signin`), apart from
# the proxy's folders: the unit cannot write it (outside its ReadWritePaths, and inaccessible to it).
SPU=claude-signin SPD="$R/var/lib/claude-signin" SPL="$R/var/log/claude-signin" SPLG="$R/var/lib/claude-signin-login"
SPENV="$R/etc/selfhost-box/claude-signin-proxy.env" SPUNIT="$SD/claude-signin-proxy.service"
# W111: the branch sync, an app of the box (its timer joins selfhost-apps.target, so box-stop waits for it; never
# in not-apps); its state and mirrors folders are the owner's (ProtectHome stops it making its own), its
# pre-receive hook root's. The PC key's line (claude-vm add-pc-key) is that marker and command only.
SYNCUNITS=(claude-vm-sync.service claude-vm-sync.timer) SYST="$STATE/claude-vm-sync"
PCLINE='^restrict,from="100\.64\.0\.0/10",command="/usr/local/sbin/box-sync-serve" ssh-ed25519 AAAAC3NzaC1lZDI1NTE5[A-Za-z0-9+/]+={0,2} pc-sync$'
# Ubuntu confines libvirtd with AppArmor; its hook execs the wall script, which the profile may not allow:
# one line in the profile's local include lets it (fix 1b item 18). Only that line is ever added or removed.
AAP="$R/etc/apparmor.d/usr.sbin.libvirtd" AAL="$R/etc/apparmor.d/local/usr.sbin.libvirtd"
AALINE="${VMLIB#"$R"}/claude-vm-wall.sh PUx,"
PKGS=(qemu-kvm qemu-utils libvirt-daemon-system dnsmasq-base virtinst cloud-image-utils ubuntu-cloudimage-keyring bind9-dnsutils nftables conntrack)
TOOLS=(virsh virt-install qemu-img cloud-localds gpgv nft dig ssh-keygen dnsmasq conntrack)
# W114: libguestfs (reset's read-only copy of the stopped VM's logs) without its recommends (mdadm, lvm2 and
# the like: docs/claude-vm.md section 3); conntrack's byte counts on at every boot; the box journal kept 30 days
# Triage 2 item 1: libguestfs-make-fixed-appliance (libguestfs-tools, /usr/sbin) builds the copy's appliance
GFTOOLS=(guestfish virt-copy-out libguestfs-make-fixed-appliance)
ACCT="$R/etc/sysctl.d/60-claude-vm-acct.conf" CTMOD="$R/etc/modules-load.d/claude-vm-conntrack.conf"
JDROP="$R/etc/systemd/journald.conf.d/60-claude-vm.conf"
IMGURL=https://cloud-images.ubuntu.com/noble/current IMG=noble-server-cloudimg-amd64.img
V=(virsh -c qemu:///system)
CHANGED=0
W="$(mktemp -d)"
# One exit trap: the work folder; the guard's maintenance mark while RMMNT=1 (maint_on); the install lock (inst_lock)
# closed; the sync's timer. A hangup, Ctrl-C or kill (TERM) exits through it too.
# vm-bundle approach 2 (rereview 2 finding 2): from stage 1 on (SYNCOWN=1, a real install; plan-2 review finding 1: never
# on a refusal, which changes nothing, and never in an uninstall) an install never exits leaving an enabled sync timer
# stopped, whatever stopped it (its own guest update, an earlier install killed past this trap): it starts it, quiet, so
# a FAIL stays the last line; a start that fails prints a warning (claude-vm-check alerts at its next hourly run). Not
# while box-stop runs (its lock held), nor while another install still holds the install lock as this one exits (review
# finding 6; approach 2 fix round 1 item 1: each install keeps its ownership and decides again here, after closing its
# own hold, so whichever install ends last starts it): a line after the FAIL says so. The end below decides first: it
# sets SYNCOWN=0 when box-stop runs (the trap stays quiet), SYNCSAID=1 when another install holds the lock (the trap
# does not say it twice), and TDHOLD to why it runs no to-do sync. Approach 2 fix round 2 item 3: leaving the timer to
# another install, it stamps the install lock's time, so claude-vm-check's 2 h age counts from this exit, never from an
# earlier install's start (a stuck other install is then reported up to this one's run time later).
RMMNT=0 SYNCOWN=0 SYNCSAID=0 TDHOLD="" LK=""
on_exit() {
  rm -rf "$W"
  # a123 D8: an sshd drop-in change cut off between its swap and its reload is undone (sshd-apply.sh)
  ! declare -F sshd_recover >/dev/null || sshd_recover || true
  [ "$RMMNT" = 0 ] || rm -f "$RUN/claude-vm-guard.maint"
  [ -z "$LK" ] || exec {LK}>&-
  if [ "$SYNCOWN" = 1 ] && [ "$(systemctl is-enabled claude-vm-sync.timer 2>/dev/null)" = enabled ] &&
    ! systemctl is-active --quiet claude-vm-sync.timer 2>/dev/null; then
    if lock_held "$INSTLOCK" -x 2; then touch -c "$INSTLOCK" 2>/dev/null || true; [ "$SYNCSAID" = 1 ] || echo "$NAME: the sync's timer is left stopped for the other install under way; whichever install ends last starts it"
    elif lock_held "$RUN/box-stop.lock" -s; then echo "$NAME: the sync's timer is left stopped while box-stop runs"
    else systemctl start claude-vm-sync.timer >/dev/null 2>&1 || echo "$NAME: warning: cannot start the sync's timer again (sudo systemctl start claude-vm-sync.timer)"; fi
  fi
}
trap on_exit EXIT
trap 'exit 129' HUP
trap 'exit 130' INT
trap 'exit 143' TERM

fail() { echo "$NAME: FAIL: $*"; exit 1; }
change() { CHANGED=1; act "$@"; }
# vm-bundle approach 2: the install lock (claude-vm-common.sh INSTLOCK), held from here to the exit (the trap closes it);
# real runs only. Plan-2 review finding 6: tried exclusive first (2 s: claude-vm-check's probe holds it a moment), so the
# first install stamps its start as the file's time, then kept shared (two installs both show); one that finds another
# install holding it keeps it shared without the stamp. Cannot open or take it: a warning (claude-vm-check may then
# alert on the sync's timer during this install), never a FAIL.
inst_lock() {
  local um
  [ "$DRY" = 0 ] || return 0
  um="$(umask)"
  umask 077
  if ! mkdir -p "$RUN" 2>/dev/null || ! { exec {LK}>>"$INSTLOCK"; } 2>/dev/null; then
    umask "$um"; LK=""
    echo "$NAME: warning: cannot open ${INSTLOCK#"$R"}: claude-vm-check may alert on the sync's timer during this install"; return 0
  fi
  umask "$um"
  chmod 600 "$INSTLOCK" 2>/dev/null || true
  if flock -w 2 -x "$LK" 2>/dev/null; then touch -c "$INSTLOCK" 2>/dev/null || true; fi
  flock -w 10 -s "$LK" 2>/dev/null ||
    echo "$NAME: warning: cannot take ${INSTLOCK#"$R"}: claude-vm-check may alert on the sync's timer during this install"
}
# another_install: 0 when another install holds the install lock too (this one's own hold tried exclusive for 2 s, then
# taken shared again: flock(2) converts a lock by dropping it first, so it is taken again whatever the try gave).
another_install() {
  local rc=1
  [ -n "$LK" ] || return 1
  flock -w 2 -x "$LK" 2>/dev/null || rc=0
  flock -w 10 -s "$LK" 2>/dev/null || echo "$NAME: warning: the install lock ${INSTLOCK#"$R"} was lost"
  return "$rc"
}
# going <unit>: a run under way; a oneshot's run is "activating", which is-active does not count (fix 9).
going() { case "$(systemctl show -p ActiveState --value "$1" 2>/dev/null)" in activating | deactivating) return 0 ;; esac; return 1; }
# put <file> <dest> <mode>: installs it when the copy is missing, differs or has another mode.
put() {
  PUT=0
  cmp -s "$1" "$2" && [ "$(stat -c %a "$2")" = "$3" ] && return 0
  PUT=1
  change install -D -m "$3" "$1" "$2"
}
has_virsh() { command -v virsh >/dev/null; }
# W99: the passkey push gate's box side (its functions only; PUSHGATE in the conf turns it on)
. "$SRC/claude-push-box.sh"
# a123: Claude's terminal from the phone, the box half (its functions only; ph_route says whether it stands)
. "$SRC/phone-box.sh"
domstate() { "${V[@]}" domstate "$VM_NAME" 2>/dev/null || true; }

# The conf: installed once from the example (OWNER_USER from sudo), never overwritten. A dry run, and an
# uninstall that finds none, read the example.
NEWCONF=0
if [ ! -e "$VMCONF" ]; then
  u="${SUDO_USER:-}"
  [[ "$u" =~ ^[a-z_][a-z0-9_-]{0,31}$ ]] && [ "$u" != root ] || u=""
  sed "s/^OWNER_USER=.*/OWNER_USER=$u/" "$SRC/claude-vm.conf.example" >"$W/claude-vm.conf"
  [ "$UN" = 1 ] || NEWCONF=1
  VMCONF_REAL="$VMCONF" VMCONF="$W/claude-vm.conf"
fi
load_vm_conf || fail "$VMWHY"
VD="$R$VM_DIR"
OWNER_OK=0
if [[ "${OWNER_USER:-}" =~ ^[a-z_][a-z0-9_-]{0,31}$ ]] && [ "$OWNER_USER" != root ]; then
  OHOME="$(getent passwd "$OWNER_USER" | cut -d: -f6)" || OHOME=""
  [ -z "$OHOME" ] || OWNER_OK=1 OSSH="$R$OHOME/.ssh"
fi
[ "$OWNER_OK" = 0 ] || OKEY="$OSSH/claude-vm" OKH="$OSSH/claude-vm.known_hosts" FKEY="$OSSH/claude-vm-fetch"

SSHVM=()
# ServerAlive: a VM gone mid-command (the guard stopped it, box 2026-12-20) ends the command in 1 min, not never
[ "$OWNER_OK" = 0 ] || SSHVM=(ssh -F /dev/null -i "$OKEY" -o IdentitiesOnly=yes -o BatchMode=yes -o ConnectTimeout=10 -o ServerAliveInterval=15 -o ServerAliveCountMax=4 -o StrictHostKeyChecking=yes -o "UserKnownHostsFile=$OKH" "vmadmin@$VM_IP")

# --- uninstall: the reverse of stage 1. The table goes only once the VM is down. ---
if [ "$UN" = 1 ]; then
  inst_lock
  # The checks first (fix 1b item 20): a claude-vm-check run during the uninstall would reload the table or
  # alert on a VM being removed. A run under way is waited for (2 min at most), else nothing more goes.
  hasunits=0
  for u in "${UNITS[@]}" "${SYNCUNITS[@]}"; do [ ! -e "$SD/$u" ] || hasunits=1; done
  # The sync first, a run under way waited for (2 min at most): its scripts go below.
  [ "$(systemctl is-enabled claude-vm-sync.timer 2>/dev/null)" != enabled ] || change systemctl disable --now claude-vm-sync.timer
  # vm-bundle approach 2 (plan-2 review finding 9): its unit files go right after, so an uninstall that stops below
  # leaves no sync unit: claude-vm-check then reads the sync as not installed, never as a timer to start by an install.
  x=0
  for u in "${SYNCUNITS[@]}"; do [ ! -e "$SD/$u" ] || { change rm -f "$SD/$u"; x=1; }; done
  [ "$x" = 0 ] || change systemctl daemon-reload
  if [ "$DRY" = 0 ]; then
    for ((i = 0; i < 60; i++)); do going claude-vm-sync.service || break; sleep 2; done
    ! going claude-vm-sync.service || fail "claude-vm-sync.service still runs after 2 minutes: nothing more removed; run this again"
  fi
  # Only the check's timer before the wait (fix 2 item 9): a wait that fails then leaves the Wi-Fi watchdog
  # and the backups check running; the others go after it.
  if [ "$hasunits" = 1 ]; then
    [ "$(systemctl is-enabled claude-vm-check.timer 2>/dev/null)" != enabled ] || change systemctl disable --now claude-vm-check.timer
    if [ "$DRY" = 0 ]; then
      for ((i = 0; i < 60; i++)); do going claude-vm-check.service || break; sleep 2; done
      ! going claude-vm-check.service ||
        fail "claude-vm-check.service still runs after 2 minutes: nothing more removed (its timer is off until this runs again; sudo systemctl enable --now claude-vm-check.timer turns it back on); run this again"
    fi
    for u in "${TIMERS[@]}"; do
      [ "$u" = claude-vm-check.timer ] || [ "$(systemctl is-enabled "$u" 2>/dev/null)" != enabled ] || change systemctl disable --now "$u"
    done
  fi
  if has_virsh && "${V[@]}" dominfo "$VM_NAME" >/dev/null 2>&1; then
    # The guest's git diversion (fix 1b item 25) is undone in the VM first: the kept disk then holds a plain git.
    if [ "$(domstate)" = running ] && [ -e "${OKEY:-/nonexistent}" ]; then
      change "${SSHVM[@]}" "sudo /usr/local/lib/claude-vm/guest-setup.sh --remove-git-wrapper" </dev/null ||
        echo "$NAME: the git wrapper and its diversion stay in the VM's kept disk (the VM did not answer); a new install puts them back anyway"
    fi
    if [ "$(domstate)" != "shut off" ]; then
      change "${V[@]}" shutdown "$VM_NAME"
      if [ "$DRY" = 0 ]; then
        for ((i = 0; i < 36; i++)); do [ "$(domstate)" = "shut off" ] && break; sleep 5; done
        [ "$(domstate)" = "shut off" ] || fail "$VM_NAME did not shut down within 3 minutes: nothing more removed (sudo virsh destroy $VM_NAME stops it at once; then run this again)"
      fi
    fi
    change "${V[@]}" undefine "$VM_NAME" # its disk stays: it may hold unpushed work
  fi
  # W107: the sign-in proxy once the VM is gone; its folders stay (they hold the real sign-in: claude-vm signout
  # before an uninstall ends it upstream), and so does its user, who owns them.
  [ ! -e "$SPUNIT" ] || { [ "$(systemctl is-enabled claude-signin-proxy.service 2>/dev/null)" != enabled ] || change systemctl disable --now claude-signin-proxy.service; change rm -f "$SPUNIT"; change systemctl daemon-reload; }
  [ ! -e "$SPENV" ] || change rm -f "$SPENV"
  pg_remove
  # The guard only once the VM is gone (G52): until then it watches the VM's shutdown.
  [ "$(systemctl is-enabled claude-vm-guard.service 2>/dev/null)" != enabled ] || change systemctl disable --now claude-vm-guard.service
  [ ! -x "$WALL" ] || change "$WALL" unload
  # The AppArmor line goes whether or not the hook is still there (fix 2 item 8): a run stopped between the
  # two would otherwise keep the PUx line for good.
  x=0
  if [ -e "$HOOK" ]; then change rm -f "$HOOK"; x=1; fi
  if grep -qxF "$AALINE" "$AAL" 2>/dev/null; then
    { grep -vxF "$AALINE" "$AAL" || true; } >"$W/aa-local"
    change install -m 644 "$W/aa-local" "$AAL"
    [ ! -e "$AAP" ] || change apparmor_parser -r "$AAP"
    x=1
  fi
  [ "$x" = 0 ] || change systemctl restart libvirtd
  if has_virsh && x="$("${V[@]}" net-info "$VM_NET" 2>/dev/null)"; then
    ! grep -qE '^Active: +yes' <<<"$x" || change "${V[@]}" net-destroy "$VM_NET"
    change "${V[@]}" net-undefine "$VM_NET"
  fi
  [ ! -e "$DROPIN" ] || { change rm -f "$DROPIN"; change systemctl daemon-reload; }
  if [ "$hasunits" = 1 ]; then
    for u in "${UNITS[@]}" "${SYNCUNITS[@]}"; do [ ! -e "$SD/$u" ] || change rm -f "$SD/$u"; done
    change systemctl daemon-reload
  fi
  x=()
  for u in "${UNITS[@]}"; do x+=(-e "$u"); done
  if grep -qxF "${x[@]}" "$NOTAPPS" 2>/dev/null; then
    { grep -vxF "${x[@]}" "$NOTAPPS" || true; } >"$W/not-apps"
    change install -m 644 "$W/not-apps" "$NOTAPPS"
  fi
  [ ! -e "$GUESTS.orig" ] || change mv -f "$GUESTS.orig" "$GUESTS"
  for f in "$ACCT" "$CTMOD"; do [ ! -e "$f" ] || change rm -f "$f"; done
  for l in "${LINKS[@]}"; do [ ! -L "${l#*:}" ] || change rm -f "${l#*:}"; done
  # a123: the phone route first (its drop-in names the hop in $VMLIB); its keys file kept aside, never deleted
  ph_remove || fail "the phone route was not fully removed ($PH_WHY): nothing else uninstalled after it"
  [ "$PH_CH" = 0 ] || CHANGED=1
  [ ! -d "$VMLIB" ] || change rm -rf "${VMLIB:?}"
  # The PC key's line: only one with exactly add-pc-key's options and marker (the file's owner and mode kept).
  ak="${OSSH:-/nonexistent}/authorized_keys"
  if [ -f "$ak" ] && [ ! -L "$ak" ] && grep -qE "$PCLINE" "$ak"; then
    { grep -vE "$PCLINE" "$ak" || true; } >"$W/ak"
    change cp "$W/ak" "$ak"
  fi
  [ "$CHANGED" = 1 ] || echo "$NAME: nothing to change"
  [ ! -d "$SPD" ] || echo "$NAME: kept ${SPD#"$R"} (the real Claude sign-in, if one was made: claude-vm signout before an uninstall ends it), ${SPLG#"$R"} and ${SPL#"$R"}, owned by the system user $SPU"
  echo "$NAME: kept ${VMCONF_REAL:-$VMCONF}, $VD (the VM's disk: it may hold unpushed work), $STATE/claude-vm-* (bundles, WAN address, the VM's host key, the checks' state, a standing guard trip), $R/var/log/claude-vm-guard (the guard's record and the trips' incident folders), ${JDROP#"$R"} (the box journal's 30 days: removed, journald would delete its logs past its 4 GB default), $STATE/wifi-watchdog.state, $STATE/backups-check.*, $STATE/cloud-rules-check.*${OKEY:+, $OKEY, $FKEY, $R$OHOME/.local/share/claude-vm (the box-push and sync mirrors), $OSSH/claude-vm-sync-gh-* (the sync deploy keys) and $OSSH/github-push-* (the box-push deploy keys): delete both on GitHub too}"
  echo "$NAME: to remove those too: sudo rm -rf $VD $STATE/claude-vm-* $R/var/log/claude-vm-guard $STATE/wifi-watchdog.state $STATE/backups-check.* $STATE/cloud-rules-check.*${OKEY:+ $R$OHOME/.local/share/claude-vm}; sudo rm -f ${VMCONF_REAL:-$VMCONF}${OKEY:+ $OKEY $OKEY.pub $OKH $FKEY $FKEY.pub $OSSH/claude-vm-sync-gh-* $OSSH/github-push-*}"
  echo "$NAME: in the VM, the PC's branches it was sent: git for-each-ref --format='delete %(refname)' refs/remotes/box | git update-ref --stdin (in each repo, as claude)"
  echo "$NAME: and the packages: sudo apt remove ${PKGS[*]} libguestfs-tools"
  if [ "$DRY" = 1 ]; then echo "$NAME: dry run, nothing changed"; else echo "$NAME: OK: stage 1 uninstalled"; fi
  exit 0
fi

# --- refusals: nothing has changed yet ---
# A repo the box does not have yet needs its keys on GitHub first: its clone would fail with the sessions stopped, and a
# missing push key stops every public push. vm-update looks at the keys, then says --new-repos. This is first, before the
# busy check: an older vm-update meets it at once. No list on the box: a first install, nothing to stop.
rl() { awk -v all="$1" '$1 !~ /^#/ && NF && (all || NF == 2) { sub(/^.*\//, "", $1); print $1 }' "$2"; } # <1 all|0 top-level> <list>
NEWL="$SRC/guest/repos.conf" OLDL="$VMLIB/guest/repos.conf"
added="" OLDTOPS="" NEWTOPS="$(rl 0 "$NEWL")" EXRC="$(sed -n 's/^RC_REPOS="\([^"]*\)".*/\1/p' "$SRC/claude-vm.conf.example")"
if [ -f "$OLDL" ]; then
  OLDTOPS="$(rl 0 "$OLDL")"
  added="$(rl 1 "$NEWL" | { grep -vxF -f <(rl 1 "$OLDL") || true; } | paste -sd' ' -)"
fi
if [ -n "$added" ] && [ "$NEWREPOS" = 0 ]; then
  why="this list adds $added: nothing changed; run the same vm-update line again (it makes their keys first)"
  [ "$DRY" = 1 ] || fail "$why"
  echo "$NAME: a real install stops here: $why"
fi
# RC_REPOS and the list change together or not at all (plan review 2-4): the guest setup refuses a name the list lacks
# only after it stopped the sessions. --new-repos adds each repo new on this box that the example's RC_REPOS holds (one
# the owner took out stays out) and drops one whose row is gone (vm-update --without). RCNEW: the value to write, below.
RCNEW="" RCREAL="${VMCONF_REAL:-$VMCONF}"
# shellcheck disable=SC2086 # names, split on spaces
for x in ${RC_REPOS:-}; do
  if in_list "$x" $NEWTOPS; then RCNEW+=" $x"
  elif [ "$NEWREPOS" = 0 ] || ! in_list "$x" $OLDTOPS $EXRC; then
    fail "RC_REPOS in $RCREAL names $x, which this install's repos.conf does not list as a repo of its own: nothing changed (vm-update <commit> --without=$x takes it out, or edit that line)"
  fi
done
# shellcheck disable=SC2086
[ "$NEWREPOS" = 0 ] || [ -z "$OLDTOPS" ] || for x in $EXRC; do
  ! in_list "$x" $NEWTOPS || in_list "$x" $OLDTOPS $RCNEW || RCNEW+=" $x"
done
RCNEW="${RCNEW# }"
if [ "$NEWREPOS" = 1 ] && [ "$RCNEW" != "$(paste -sd' ' - < <(printf '%s\n' ${RC_REPOS:-}))" ]; then
  [[ "$RCNEW" =~ ^[A-Za-z0-9._-]+(\ [A-Za-z0-9._-]+)*$ ]] || fail "RC_REPOS in $RCREAL would become '$RCNEW': nothing changed"
  [ ! -L "$VMCONF" ] && [ "$(grep -c '^[^#]*RC_REPOS' "$VMCONF")" = 1 ] && grep -qE '^RC_REPOS="[A-Za-z0-9._ -]*"[[:space:]]*(#.*)?$' "$VMCONF" ||
    fail "RC_REPOS in $RCREAL is not one plain line RC_REPOS=\"...\": nothing changed; make it RC_REPOS=\"$RCNEW\" by hand and run this again"
  sed -E "s/^RC_REPOS=\"[^\"]*\"/RC_REPOS=\"$RCNEW\"/" "$VMCONF" >"$W/rc.conf"
  # shellcheck disable=SC1091
  cmp -s <(grep -v '^RC_REPOS=' "$VMCONF") <(grep -v '^RC_REPOS=' "$W/rc.conf") && (. "$W/rc.conf" && [ "$RC_REPOS" = "$RCNEW" ]) ||
    fail "cannot make the new RC_REPOS line of $RCREAL: nothing changed"
fi
[ ! -f "$TRIAL" ] || fail "a trial kernel waits for boot-check ($TRIAL): try after its verdict"
why="$(busy)"
[ -z "$why" ] || { echo "$NAME: FAIL: busy: $why"; exit 75; }
[ -c "$R/dev/kvm" ] || fail "no /dev/kvm: turn on virtualization (VT-x) in the firmware settings"
[ "$OWNER_OK" = 1 ] || fail "OWNER_USER='${OWNER_USER:-}' in ${VMCONF_REAL:-$VMCONF} is not a user on this box: set it to your box user (a first run with sudo from that user fills it)"
[[ "$OHOME" =~ ^/[A-Za-z0-9._/-]+$ ]] || fail "$OWNER_USER's home '$OHOME' is not a plain path (the sync unit names it)"
# The guard is always on: its trips need a check of their own (G52 hole 8), never the shared VM_HC_URL one
# that an earlier alert may hold down. A first run puts the conf in place (stage 1) and stops there.
GHC="GUARD_HC_URL in ${VMCONF_REAL:-$VMCONF} is empty: make a healthchecks check for the guard's trips alone (period 1 hour, grace 30 minutes), put its ping URL there and run this again"
[ "$NEWCONF" = 1 ] || [ -n "${GUARD_HC_URL:-}" ] || fail "$GHC"
TZONE="$(timedatectl show -p Timezone --value 2>/dev/null)" || TZONE=""
[[ "$TZONE" =~ ^[A-Za-z0-9_+-]+(/[A-Za-z0-9_+-]+)*$ ]] || fail "the host's time zone is unknown (timedatectl gave '$TZONE'): the VM's clock and logs use it"
# G52 hole 9 fix 2 R5: with SIGNIN_PROXY=on the proxy's own lookups may go only to a loopback resolver (its user's
# output chain lets port 53 through to 127.0.0.0/8 alone, claude-vm-common.sh SIGNIN_EGRESS): every nameserver in
# /etc/resolv.conf must be in 127.0.0.0/8. An unreadable file or none listed is not taken as fine.
if [ "$SIGNIN_PROXY" = on ]; then
  RHOW="point it at the box's local resolver (systemd-resolved's 127.0.0.53) and run this again"
  ns="$(awk '$1 == "nameserver" { print $2 }' "$R/etc/resolv.conf" 2>/dev/null)" ||
    fail "SIGNIN_PROXY=on but /etc/resolv.conf cannot be read: the proxy's lookups may go only to a loopback resolver; $RHOW"
  [ -n "$ns" ] || fail "SIGNIN_PROXY=on but /etc/resolv.conf names no nameserver: the proxy's lookups may go only to a loopback resolver; $RHOW"
  for x in $ns; do
    [[ "$x" =~ ^127\.[0-9]{1,3}\.[0-9]{1,3}\.[0-9]{1,3}$ ]] ||
      fail "SIGNIN_PROXY=on but /etc/resolv.conf names nameserver $x, outside 127.0.0.0/8: the proxy's lookups may go only to a loopback resolver (its wall refuses the rest); $RHOW"
  done
fi
# W99: with PUSHGATE=on, Tailscale's state as plan 1.9.6 requires (operator, low ports, the two Serve ports)
pg_refuse

# The host's own networks: every IPv4 address and route in every table (Tailscale's too), except the
# VM's bridge. The VM's /24 must share no address with them, or its traffic to them would stay on the
# bridge, outside the walls. Unreadable or unparsable stops: an unknown overlap is not "none".
# shellcheck disable=SC2086 # split on the dots
ip2int() { local IFS=.; set -- $1; echo $((($1 << 24) | ($2 << 16) | ($3 << 8) | $4)); }
host_nets() {
  awk -v br="$VM_BRIDGE" '$2 != br { print $4 }' <<<"$1"
  awk -v br="$VM_BRIDGE" '{ for (i = 1; i < NF; i++) if ($i == "dev" && $(i + 1) == br) next
    x = $1; if (x ~ /^(local|broadcast|unicast|anycast|multicast|blackhole|unreachable|prohibit|throw|nat)$/) x = $2
    if (x != "default") print x }' <<<"$2"
}
subnet_clash() {
  local a l x ad p m n mine
  a="$(ip -4 -o addr show)" && l="$(ip -4 route show table all)" || { echo "cannot read the host's addresses and routes (ip)"; return 0; }
  mine="$(ip2int "$VM_SUBNET.0")"
  while read -r x; do
    [ -n "$x" ] || continue
    [[ "$x" =~ ^([0-9.]+)(/([0-9]{1,2}))?$ ]] && ad="${BASH_REMATCH[1]}" p="${BASH_REMATCH[3]:-32}" &&
      valid_ip4 "$ad" && [ "$p" -le 32 ] || { echo "cannot read the host network '$x' (ip)"; return 0; }
    m=$((p < 24 ? p : 24))
    n=$(((0xFFFFFFFF << (32 - m)) & 0xFFFFFFFF))
    [ $(($(ip2int "$ad") & n)) != $((mine & n)) ] ||
      { echo "VM_SUBNET $VM_SUBNET.0/24 overlaps the host's network $x: set another VM_SUBNET in ${VMCONF_REAL:-$VMCONF}"; return 0; }
  done < <(host_nets "$a" "$l")
}
why="$(subnet_clash)"
[ -z "$why" ] || fail "$why"
[ ! -e "$AAP" ] || command -v apparmor_parser >/dev/null || fail "libvirtd has an AppArmor profile ($AAP) but apparmor_parser is missing: the wall script's line could not be loaded"

# Room for the thin disk (fix 1b item 21): it may grow to VM_DISK_GB, and PUSH_FREE_FLOOR_GB must stay free
# for box-push and the apps. What an existing disk already holds counts as used. Unknown free space stops.
[[ "${PUSH_FREE_FLOOR_GB:-}" =~ ^[0-9]{1,4}$ ]] || fail "PUSH_FREE_FLOOR_GB='${PUSH_FREE_FLOOR_GB:-}' in ${VMCONF_REAL:-$VMCONF} is not 0-9999"
p="$VD"
while [ ! -d "$p" ] && [ "$p" != / ] && [ -n "$p" ]; do p="$(dirname "$p")"; done
free="$(df -B1 --output=avail "$p" 2>/dev/null | tail -1 | tr -d ' ')" || free=""
[[ "$free" =~ ^[0-9]{1,16}$ ]] || fail "the free space at $p is unknown (df): nothing changed"
grow=$((VM_DISK_GB << 30)) floor=$((PUSH_FREE_FLOOR_GB << 30))
if [ -f "$VD/disk.qcow2" ]; then
  used="$(stat -c '%b %B' "$VD/disk.qcow2")" && used=$((${used% *} * ${used#* })) || fail "cannot read the size of $VD/disk.qcow2"
  grow=$((grow > used ? grow - used : 0))
fi
need=$((grow + floor))
[ "$free" -ge "$need" ] || fail "$p has $((free >> 30)) GB free; the VM's disk may grow to $VM_DISK_GB GB and $PUSH_FREE_FLOOR_GB GB must stay free (PUSH_FREE_FLOOR_GB): $(((need + (1 << 30) - 1) >> 30)) GB needed"

# Packages: only when a tool or the image keyring is missing; never on a dpkg left half done (fix 1b item 23).
missing=""
for c in "${TOOLS[@]}"; do command -v "$c" >/dev/null || missing+=" $c"; done
gfmiss=""
for c in "${GFTOOLS[@]}"; do command -v "$c" >/dev/null || gfmiss+=" $c"; done
missing+="$gfmiss"
[ -r "$KEYRING" ] || missing+=" ${KEYRING#"$R"}"
if [ -n "$missing" ]; then
  a="$(dpkg --audit 2>&1)" || true
  [ -z "$a" ] || fail "dpkg --audit reports a package half installed or configured ($(sed 's/^ *//' <<<"$a" | head -c 400 | paste -sd' ' -)): run sudo dpkg --configure -a first"
fi
# The Wi-Fi watchdog (plan section 10): its thresholds, one Wi-Fi interface with exactly one manager, and
# the router answering. Without them it could never bring the box back, so nothing is installed.
x="$("$SRC/wifi-watchdog.sh" --check "$VMCONF" 2>&1)" || fail "the Wi-Fi watchdog cannot work here: $(tail -1 <<<"$x" | sed 's/^wifi-watchdog: FAIL: //')"

# libvirt: one guest only, and an existing claude-vm or network must be the conf's.
HAVE_DOM=0
# G52 part 3: the virtio-serial channel the guard stream reaches the box by (no network).
GUARDPORT=org.selfhost.guard.0
want_facts() { printf '%s\n' "vcpus $VM_VCPUS" "memory $((VM_RAM_MB * 1024)) KiB" "disk file $VD/disk.qcow2" "nic network $VM_NET virtio $VM_MAC" "channel virtio $GUARDPORT" | sort; }
dom_facts() {
  local i b f x
  i="$("${V[@]}" dominfo "$VM_NAME")" && b="$("${V[@]}" domblklist "$VM_NAME" --details)" && f="$("${V[@]}" domiflist "$VM_NAME")" &&
    x="$("${V[@]}" dumpxml "$VM_NAME" --inactive)" || return 1
  { sed -nE 's/^Max memory: +([0-9]+) KiB$/memory \1 KiB/p; s/^CPU\(s\): +([0-9]+)$/vcpus \1/p' <<<"$i"
    awk 'NR > 2 && $2 == "disk" { print "disk", $1, $4 }' <<<"$b"
    awk 'NR > 2 && NF { print "nic", $2, $3, $4, $5 }' <<<"$f"
    sed -nE "s/.*<target type='virtio' name='([^']*)'.*/channel virtio \1/p" <<<"$x"; } | sort
}
# The disk's caps (fix 2 item 11): libvirt's iotune of the domain's disk, in its saved config, as
# "total_bytes_sec <n> total_iops_sec <n>" (virsh prints "name : value", spaced unevenly). Fails when unread.
IOT_SET=0 IODEV=""
iot_got() {
  local x
  x="$("${V[@]}" blkdeviotune "$VM_NAME" "$IODEV" --config)" || return 1
  awk -F: '{ k = $1; v = $2; gsub(/[ \t]/, "", k); gsub(/[ \t]/, "", v) } k == "total_bytes_sec" || k == "total_iops_sec" { a[k] = v }
    END { if (!("total_bytes_sec" in a) || !("total_iops_sec" in a)) exit 1; print "total_bytes_sec", a["total_bytes_sec"], "total_iops_sec", a["total_iops_sec"] }' <<<"$x"
}
net_bad() {
  local x p
  x="$("${V[@]}" net-dumpxml --inactive "$VM_NET")" || { echo "cannot read network $VM_NET"; return 0; }
  for p in "<forward mode='nat'" "<bridge name='$VM_BRIDGE'" \
    "<ip address='$HOST_IP' netmask='255.255.255.0'>" "<host mac='$VM_MAC' name='$VM_NAME' ip='$VM_IP'/>"; do
    grep -qF -- "$p" <<<"$x" || { echo "network $VM_NET lacks $p"; return 0; }
  done
  # G52 fence: the DNS allowlist exactly as the conf renders it (a changed ALLOW_DOMAINS redefines it).
  # A network made before W107 slice 6 lacks only the time servers' option (ntp4); with the proxy off ntp4 is
  # not used (ubuntu.com's allow4 entry covers the name), so it passes until SIGNIN_PROXY=on, which stops here
  # once for the redefine: the running VM's first install of this version needs no network change.
  if ! diff -q <(grep -F '<dnsmasq:option ' <<<"$x" | sed 's/^ *//') <(sed 's/^ *//' <<<"$DNS_OPTIONS") >/dev/null; then
    { [ "$SIGNIN_PROXY" = off ] &&
      diff -q <(grep -F '<dnsmasq:option ' <<<"$x" | sed 's/^ *//') <(sed 's/^ *//' <<<"$DNS_OPTIONS" | grep -vxF "<dnsmasq:option value='nftset=/ntp.ubuntu.com/4#inet#claude_vm_wall#allow4,4#inet#claude_vm_wall#ntp4'/>") >/dev/null; } ||
      { echo "network $VM_NET does not hold the DNS allowlist of ALLOW_DOMAINS$([ "$SIGNIN_PROXY" = off ] || echo ' (with SIGNIN_PROXY=on the VM keeps no time sync until it is redefined)')"; return 0; }
  fi
  [ "$(grep -c '<ip ' <<<"$x")" = 1 ] || { echo "network $VM_NET has more than one address"; return 0; }
  ! grep -q '<range ' <<<"$x" || echo "network $VM_NET hands out a DHCP range"
}
if has_virsh; then
  doms="$("${V[@]}" list --all --name)" || fail "cannot list the libvirt domains (virsh)"
  # shellcheck disable=SC2086 # one name per line
  for d in $doms; do
    [ "$d" = "$VM_NAME" ] || fail "another libvirt domain is defined ($d): the caps on machine.slice would hold it too, so only $VM_NAME may exist (plan section 1)"
    HAVE_DOM=1
  done
  if [ "$HAVE_DOM" = 1 ]; then
    got="$(dom_facts)" || fail "cannot read the domain $VM_NAME (virsh)"
    diff <(want_facts) <(printf '%s\n' "$got") >"$W/dom.diff" ||
      { echo "$NAME: FAIL: the domain $VM_NAME differs from the conf (- conf, + domain); nothing changed:"; grep '^[<>]' "$W/dom.diff" | sed 's/^</-/; s/^>/+/'; exit 1; }
    # The caps are set in place below (virsh blkdeviotune), so a changed VM_IO_* takes without a new VM.
    IODEV="$("${V[@]}" domblklist "$VM_NAME" --details | awk -v s="$VD/disk.qcow2" '$2 == "disk" && $4 == s { print $3 }')"
    [[ "$IODEV" =~ ^[a-z]{2,4}[a-z0-9]{0,4}$ ]] || fail "cannot find the target of $VD/disk.qcow2 in the domain $VM_NAME (virsh domblklist)"
    iot="$(iot_got)" || fail "cannot read the disk caps of the domain $VM_NAME (virsh blkdeviotune $VM_NAME $IODEV --config)"
    if [ "$iot" != "total_bytes_sec $VM_IO_BYTES_SEC total_iops_sec $VM_IO_IOPS" ]; then
      IOT_SET=1
      echo "$NAME: the disk caps of $VM_NAME are '$iot', the conf's VM_IO_BYTES_SEC=$VM_IO_BYTES_SEC VM_IO_IOPS=$VM_IO_IOPS: set below"
    fi
  fi
  if "${V[@]}" net-info "$VM_NET" >/dev/null 2>&1; then
    why="$(net_bad)"
    [ -z "$why" ] || fail "$why (not claude-vm-net.xml); nothing changed. To redefine it: sudo virsh shutdown $VM_NAME and wait until sudo virsh domstate $VM_NAME says shut off (a running VM loses its network), then sudo virsh net-destroy $VM_NET; sudo virsh net-undefine $VM_NET; then run this again"
  fi
fi

# --- stage 1 ---
# vm-bundle approach 2: the install lock and the sync's timer owned from here (on_exit), never on a refusal above.
inst_lock
[ "$DRY" = 1 ] || SYNCOWN=1
[ "$NEWCONF" = 0 ] || { change install -D -m 644 "$VMCONF" "$VMCONF_REAL"; VMCONF="$VMCONF_REAL"; [ "$DRY" = 1 ] || VMCONF_REAL=""; }
[ -n "${GUARD_HC_URL:-}" ] || { [ "$DRY$NEWCONF" != 11 ] || GHC="$GHC (a dry run writes no conf: run once without --dry-run, it writes the conf and stops here)"; fail "$GHC"; }

# Packages (missing: above). needrestart suspended: Ubuntu's stock one may restart the apps' services when a
# shared library upgrades; a held dpkg lock (unattended-upgrades) is waited for up to 10 min (fix 1b item 23).
if [ -n "$missing" ]; then
  echo "$NAME: missing:$missing"
  [ "$missing" = "$gfmiss" ] || change env DEBIAN_FRONTEND=noninteractive NEEDRESTART_SUSPEND=1 apt-get -o DPkg::Lock::Timeout=600 install -y "${PKGS[@]}"
  [ -z "$gfmiss" ] || change env DEBIAN_FRONTEND=noninteractive NEEDRESTART_SUSPEND=1 apt-get -o DPkg::Lock::Timeout=600 install -y --no-install-recommends libguestfs-tools
  if [ "$DRY" = 0 ]; then
    for c in "${TOOLS[@]}" "${GFTOOLS[@]}"; do command -v "$c" >/dev/null || fail "$c is still missing after apt-get install"; done
    [ -r "$KEYRING" ] || fail "${KEYRING#"$R"} is still missing after apt-get install"
  fi
fi
# G52 fence: libvirt's dnsmasq must fill the wall's allow4 set (nftset); one built without it would leave
# the VM with no reachable address at all.
if [ "$DRY" = 0 ] || command -v dnsmasq >/dev/null; then
  dnsmasq --version 2>/dev/null | grep -qw nftset || fail "dnsmasq on this box has no nftset support (dnsmasq --version): the G52 fence cannot work"
fi

# RC_REPOS (decided and checked above), then at once the list it goes with: only that line, the old conf kept beside.
if [ -f "$W/rc.conf" ]; then
  change cp -p -- "$VMCONF" "$VMCONF.before-$(date +%Y%m%d-%H%M%S)"
  change cp -p -- "$VMCONF" "$VMCONF.new"
  change cp --no-preserve=all -- "$W/rc.conf" "$VMCONF.new"
  change mv -fT -- "$VMCONF.new" "$VMCONF"
  echo "$NAME: RC_REPOS in $RCREAL: '${RC_REPOS:-}' becomes '$RCNEW'"
  RC_REPOS="$RCNEW"
fi
# shellcheck disable=SC2086
for x in $EXRC; do
  ! in_list "$x" $NEWTOPS || in_list "$x" ${RC_REPOS:-} ||
    echo "$NAME: $x is in the list but not in RC_REPOS: it has no phone session (to give it one: add it to RC_REPOS in $RCREAL, then vm-update again)"
done

# This folder, the commands and the hook.
for s in "$SRC"/* "$SRC"/guest/* "$SRC"/guest/hooks/*/* "$SRC"/signin-proxy/proxy.py "$SRC"/claude-push-page/* "$SRC"/list/*; do
  [ -f "$s" ] || continue
  m=644 && [ ! -x "$s" ] || m=755
  put "$s" "$VMLIB/${s#"$SRC"/}" "$m"
done
for l in "${LINKS[@]}"; do
  [ "$(readlink "${l#*:}" 2>/dev/null)" = "$VMLIB/${l%%:*}" ] && continue
  [ -d "$(dirname "${l#*:}")" ] || change mkdir -p "$(dirname "${l#*:}")"
  change ln -sfn "$VMLIB/${l%%:*}" "${l#*:}"
done
# W114 triage 2 items 1-3, W118.1: libguestfs's fixed appliance, kept current and self-tested at the end (below).
APPL="$VMLIB/appliance"
put "$SRC/qemu-hook" "$HOOK" 755
HOOKNEW="$PUT"
# W114: conntrack's accounting (the key exists only once the module is loaded: its modules-load line keeps it on
# after a reboot) and the box journal's 30 days (journald restarted only when its drop-in changed)
put "$SRC/conntrack.modules" "$CTMOD" 644
put "$SRC/conntrack-acct.sysctl" "$ACCT" 644
if [ "$(cat "$R/proc/sys/net/netfilter/nf_conntrack_acct" 2>/dev/null)" != 1 ]; then
  change modprobe nf_conntrack
  change sysctl -q -p "$ACCT"
fi
put "$SRC/journald-box.conf" "$JDROP" 644
[ "$PUT" = 0 ] || change systemctl restart systemd-journald
put "$SRC/box-sync-pre-receive.sh" "$VMLIB/sync-hooks/pre-receive" 755
# All the units: not-apps lines first (box-stop refuses a unit it cannot place), the units with the owner
# filled in; the guard started now, before any VM start (the hook refuses one without it).
for u in "${UNITS[@]}"; do
  grep -qxF "$u" "$NOTAPPS" 2>/dev/null && continue
  { cat "$NOTAPPS" 2>/dev/null || true; echo "$u"; } >"$W/not-apps"
  change install -D -m 644 "$W/not-apps" "$NOTAPPS"
done
UP=0 GUP=0
for u in "${UNITS[@]}" "${SYNCUNITS[@]}"; do
  sed -e "s/@OWNER_USER@/$OWNER_USER/g" -e "s#@OWNER_HOME@#$OHOME#g" "$SRC/$u" >"$W/$u"
  put "$W/$u" "$SD/$u" 644
  UP=$((UP | PUT))
  [ "$u" != claude-vm-guard.service ] || GUP=$PUT
done
[ "$UP" = 0 ] || change systemctl daemon-reload
# An install again is the update: a running guard keeps its unit and code until it restarts, so a change to
# either (its code by this hash) restarts it now, never at the next reboot. The VM keeps running; the
# guard's baseline is kept in its expect file.
cat "$SRC/claude-vm-guard.py" "$SRC/claude-vm-guard.sh" "$SRC/claude-vm-common.sh" | sha256sum | cut -d' ' -f1 >"$W/guard-code"
put "$W/guard-code" "$STATE/claude-vm-guard.code" 644
GUP=$((GUP | PUT))
if [ "$(systemctl is-enabled claude-vm-guard.service 2>/dev/null)" != enabled ]; then change systemctl enable --now claude-vm-guard.service
elif [ "$GUP" = 1 ]; then change systemctl restart claude-vm-guard.service; fi
[ "$DRY" = 1 ] || systemctl is-active --quiet claude-vm-guard.service || fail "claude-vm-guard.service does not run (journalctl -u claude-vm-guard): no VM starts without it"
# W107 (G52 part 5): the sign-in proxy, with SIGNIN_PROXY=on only: its user, folders (each its own, 0700, never
# a link), CA (made once, as that user), the unit's env from the conf (the bridge's address, the port, the VM's
# address as its only client, the tunnel list from ALLOW_DOMAINS) and the unit; a change to either or to
# proxy.py restarts a running one. Off (review R4): a unit left from on is stopped and disabled; its state (a
# held sign-in) stays until `sudo claude-vm signout`.
if [ "$SIGNIN_PROXY" = on ]; then
  getent passwd "$SPU" >/dev/null || change useradd --system --user-group --no-create-home --home-dir /nonexistent --shell /usr/sbin/nologin "$SPU"
  # Review R5: root makes and chowns (-h: never through a link) only the folders whose parent is root's
  # (/var/lib, /var/log); the two inside claude-signin's own folder are made and chmod-ed as that user, so a
  # link it planted there is never followed by root (chown -h changes only a link itself).
  for d in "$SPD" "$SPLG" "$SPL"; do
    [ ! -L "$d" ] || fail "$d is a link: remove it and run this again"
    [ "$(stat -c '%U %G %a' "$d" 2>/dev/null)" = "$SPU $SPU 700" ] || { change install -d -m 700 "$d"; change chown -h "$SPU:$SPU" "$d"; }
  done
  for d in "$SPD/state" "$SPD/ca"; do
    [ ! -L "$d" ] || fail "$d is a link: remove it and run this again"
    [ -e "$d" ] || [ ! -d "$SPD" ] || change runuser -u "$SPU" -- /bin/mkdir -m 700 "${d#"$R"}"
    [ "$(stat -c '%U %G' "$d" 2>/dev/null)" = "$SPU $SPU" ] || change chown -h "$SPU:$SPU" "$d"
    [ "$(stat -c '%a' "$d" 2>/dev/null)" = 700 ] || change runuser -u "$SPU" -- /bin/chmod 700 "${d#"$R"}"
    [ "$DRY" = 1 ] || { [ -d "$d" ] && [ ! -L "$d" ]; } || fail "$d is not a folder (or became a link): remove it and run this again"
  done
  # W107 review R1: a CA that ends within 30 days (the first kit's lasted 30) or cannot be read is made again (5
  # years), read and replaced as claude-signin. The new public half goes to the VM in this run's guest setup
  # (signin-ca.pem below changes its stamp), and a running proxy restarts on it. W107 C7: whenever a CA is made
  # (none there, or a new one), the leaves left in the folder go first: a leaf signed by another CA never serves.
  spca=0
  if [ ! -e "$SPD/ca/ca.pem" ]; then spca=1
  elif ! runuser -u "$SPU" -- /usr/bin/openssl x509 -checkend $((30 * 86400)) -noout -in "${SPD#"$R"}/ca/ca.pem" >/dev/null 2>&1; then
    spca=2
    echo "$NAME: the sign-in proxy's CA ends within 30 days or cannot be read: a new one is made, and the VM gets it in this run's guest setup"
  fi
  if [ "$spca" != 0 ]; then
    change runuser -u "$SPU" -- /bin/sh -c 'rm -f -- "$1"/*.pem' _ "${SPD#"$R"}/ca/leaves"
    change runuser -u "$SPU" -- /usr/bin/python3 -I -B "${VMLIB#"$R"}/signin-proxy/proxy.py" ca "${SPD#"$R"}/ca"
  fi
  ta=""
  for d in $ALLOW_DOMAINS; do ta+=" --tunnel-allow $d --tunnel-allow .$d"; done
  printf 'LISTEN=%s\nPORT=%s\nCLIENT=%s\nTUNNEL_ALLOW=%s\n' "$HOST_IP" "$SIGNIN_PROXY_PORT" "$VM_IP" "${ta# }" >"$W/sp.env"
  put "$W/sp.env" "$SPENV" 644
  SPUP=$PUT
  [ "$spca" = 0 ] || SPUP=1
  put "$SRC/claude-signin-proxy.service" "$SPUNIT" 644
  [ "$PUT" = 0 ] || { SPUP=1; change systemctl daemon-reload; }
  sha256sum <"$SRC/signin-proxy/proxy.py" | cut -d' ' -f1 >"$W/sp-code"
  put "$W/sp-code" "$STATE/claude-signin-proxy.code" 644
  SPUP=$((SPUP | PUT))
  # Enabled now; it starts at the first sign-in (its condition), and a running one restarts on a change.
  [ "$(systemctl is-enabled claude-signin-proxy.service 2>/dev/null)" = enabled ] || change systemctl enable claude-signin-proxy.service
  [ "$SPUP" = 0 ] || ! systemctl is-active --quiet claude-signin-proxy.service || change systemctl restart claude-signin-proxy.service
  # Review R4: the first switch to the proxy: `claude-vm signin` signs the VM's own Claude out first.
  [ -s "$SPD/state/state.json" ] || echo "$NAME: SIGNIN_PROXY=on: next, sudo claude-vm signin (it signs the VM's own Claude out first; docs/claude-vm.md section 11)"
elif [ -e "$SPUNIT" ]; then
  ! systemctl is-active --quiet claude-signin-proxy.service || change systemctl stop claude-signin-proxy.service
  [ "$(systemctl is-enabled claude-signin-proxy.service 2>/dev/null)" != enabled ] || change systemctl disable claude-signin-proxy.service
  [ ! -s "$SPD/state/state.json" ] || echo "$NAME: SIGNIN_PROXY=off: claude-signin-proxy.service stopped and disabled; the box still holds its sign-in: sudo claude-vm signout ends it upstream, then claude-vm signin signs the VM in on its own"
fi
if [ -e "$AAP" ] && ! grep -qxF "$AALINE" "$AAL" 2>/dev/null; then
  { cat "$AAL" 2>/dev/null || true; echo "$AALINE"; } >"$W/aa-local"
  change install -D -m 644 "$W/aa-local" "$AAL"
  change apparmor_parser -r "$AAP"
fi

# Caps on machine.slice, then proof systemd took them.
render "$SRC/machine-slice.conf" >"$W/slice.conf" || fail "cannot render machine-slice.conf"
put "$W/slice.conf" "$DROPIN" 644
[ "$PUT" = 0 ] || change systemctl daemon-reload
if [ "$DRY" = 0 ]; then
  x="$(systemctl show machine.slice -p CPUWeight -p IOWeight -p MemoryHigh -p MemoryMax)" || fail "cannot read machine.slice"
  for p in "CPUWeight=$SLICE_CPU_WEIGHT" "IOWeight=$SLICE_IO_WEIGHT" "MemoryHigh=$(size_bytes "$SLICE_MEMORY_HIGH")" "MemoryMax=$(size_bytes "$SLICE_MEMORY_MAX")"; do
    grep -qx "$p" <<<"$x" || fail "machine.slice does not have $p after the drop-in ($DROPIN): it shows $(tr '\n' ' ' <<<"$x")"
  done
fi

# G52 hole 9 fix C1: the VM's direct web way closes only once the switch to the proxy is complete
# (claude-vm-common.sh, WEBCLOSED). Off: the stamp and the record of a guest setup with the proxy go, so the
# wall below opens the web way again. On with a record that names another proxy address (the port changed, or
# no setup with the proxy yet): the stamp goes too, until this run's guest setup and the sign-in complete it.
# Fix 2 R9: on, the stamp also goes when the proxy holds no sign-in (state.json empty or missing): it never
# outlives the sign-in. (A size test as root: nothing of the file is read.)
# Fix 2 R1: a VM made by this run (no domain yet, or no disk: a first install, a re-install, claude-vm-guard
# reset --rebuild) starts with the web way open, whatever $STATE kept: cloud-init's first boot fetches its
# packages directly. Its first guest setup is marked (FIRSTSETUP, the box's own record) until one ends well.
FIRSTSETUP="$STATE/claude-vm-first-setup"
NEWVM=0
[ "$HAVE_DOM" = 1 ] && [ -f "$VD/disk.qcow2" ] || NEWVM=1
if [ "$SIGNIN_PROXY" != on ] || [ "$NEWVM" = 1 ]; then
  for x in "$WEBCLOSED" "$GUESTPROXY"; do [ ! -e "$x" ] || change rm -f "$x"; done
elif [ -e "$WEBCLOSED" ] && { [ "$(cat "$GUESTPROXY" 2>/dev/null)" != "$HOST_IP:$SIGNIN_PROXY_PORT" ] || [ ! -s "$SPD/state/state.json" ]; }; then
  change rm -f "$WEBCLOSED"
fi
[ "$NEWVM" = 0 ] || [ -e "$FIRSTSETUP" ] || change touch "$FIRSTSETUP"
# The host wall: the router's public address first (unknown stays unknown: the check learns it), then
# the table, loaded now so the network never starts without it. libvirtd reads a new hook on restart.
wan="$(dig +short +time=5 +tries=2 myip.opendns.com @resolver1.opendns.com 2>/dev/null | tail -1)" || wan=""
if ! valid_ip4 "$wan"; then
  echo "$NAME: the router's public address is unknown (dig gave '${wan}'): wan4 stays as it is until the check learns it"
elif [ "$(cat "$WAN4" 2>/dev/null)" != "$wan" ]; then
  change "$WALL" set-wan "$wan"
fi
if [ "$DRY" = 1 ]; then
  [ -s "$WALLHASH" ] || echo "would run: $WALL load"
elif ! "$WALL" verify >/dev/null 2>&1; then
  change "$WALL" load
fi
[ "$HOOKNEW" = 0 ] || change systemctl restart libvirtd

# libvirt-guests: the box's shutdown stops the VM cleanly; its boot leaves the start to autostart.
{ grep -vE '^(ON_BOOT|ON_SHUTDOWN|SHUTDOWN_TIMEOUT)=' "$GUESTS" 2>/dev/null || true; printf '%s\n' ON_BOOT=ignore ON_SHUTDOWN=shutdown SHUTDOWN_TIMEOUT=120; } >"$W/guests"
if ! cmp -s "$W/guests" "$GUESTS"; then
  [ -e "$GUESTS.orig" ] || [ ! -e "$GUESTS" ] || change cp -p "$GUESTS" "$GUESTS.orig"
  put "$W/guests" "$GUESTS" 644
fi

# The network.
if ! has_virsh || ! "${V[@]}" net-info "$VM_NET" >/dev/null 2>&1; then
  render "$SRC/claude-vm-net.xml" >"$W/net.xml" || fail "cannot render claude-vm-net.xml"
  change "${V[@]}" net-define "$W/net.xml"
fi
x="$(has_virsh && "${V[@]}" net-info "$VM_NET" 2>/dev/null)" || x=""
grep -qE '^Autostart: +yes' <<<"$x" || change "${V[@]}" net-autostart "$VM_NET"
grep -qE '^Active: +yes' <<<"$x" || change "${V[@]}" net-start "$VM_NET"

# Keys: the owner's key into the VM (no passphrase: it opens only the VM), and the VM's host key, made
# here and pinned, so the first ssh is already checked.
[ -d "$OSSH" ] || { change mkdir -p "$OSSH"; change chmod 700 "$OSSH"; change chown "$OWNER_USER:" "$OSSH"; }
[ -e "$OKEY" ] || { change ssh-keygen -q -t ed25519 -N "" -C claude-vm -f "$OKEY"; change chown "$OWNER_USER:" "$OKEY" "$OKEY.pub"; }
# box-push's and the bundles' key: in the VM it can run only vm-git-serve, as vmfetch (plan section 8).
[ -e "$FKEY" ] || { change ssh-keygen -q -t ed25519 -N "" -C claude-vm-fetch -f "$FKEY"; change chown "$OWNER_USER:" "$FKEY" "$FKEY.pub"; }
[ -d "$STATE" ] || change mkdir -p "$STATE"
[ -e "$HOSTKEY" ] || change ssh-keygen -q -t ed25519 -N "" -C "$VM_NAME" -f "$HOSTKEY"
if [ -e "$HOSTKEY.pub" ]; then
  printf '%s %s\n' "$VM_IP" "$(cut -d' ' -f1,2 "$HOSTKEY.pub")" >"$W/known_hosts"
  put "$W/known_hosts" "$OKH" 644
  [ "$PUT" = 0 ] || change chown "$OWNER_USER:" "$OKH"
else
  echo "would run: pin the VM's host key ($HOSTKEY.pub) in $OKH"
fi
# W99: the passkey push gate (docs/claude-vm.md, Passkey push approval); off: its units and mapping go, state stays
if [ "$PUSHGATE" = on ]; then pg_install; else pg_remove; fi
# a123 (plan D1, R1-5): Claude's terminal from the phone, the box half; off (no route, or the phone-off mark): removed
PHPUB=""
if ph_route; then ph_setup
else
  ph_remove || fail "the phone route was not fully removed ($PH_WHY): run sudo claude-vm-install again"
  [ "$PH_CH" = 0 ] || CHANGED=1
  # (a123 triage 1 fix 8) a route this install took down: its keys were moved aside, so turning it back on takes the key
  # again. Only real runs (a dry run printed what it would do).
  if [ "$PH_CH" = 1 ] && [ "$DRY" = 0 ]; then
    if [ -n "$PH_ASIDE" ]; then echo "$NAME: phone route turned off by this install (keys kept aside as ${PH_ASIDE#"$R"}): after turning it back on, run sudo claude-vm add-phone-key again"
    else echo "$NAME: phone route: finished removing what an earlier run left (no keys file was there)"; fi
  fi
fi

# The image, only to make a missing disk: the signed list, then the image's sum; any miss stops here.
DL="$VD/download"
if [ ! -e "$VD/disk.qcow2" ]; then
  [ -d "$DL" ] || change mkdir -p "$DL"
  for g in SHA256SUMS SHA256SUMS.gpg "$IMG"; do change curl -fsSL --proto =https --retry 3 -o "$DL/$g" "$IMGURL/$g"; done
  if [ "$DRY" = 1 ]; then
    echo "would run: gpgv --keyring ${KEYRING#"$R"} $DL/SHA256SUMS.gpg $DL/SHA256SUMS; sha256sum -c (the $IMG line)"
  else
    gpgv --keyring "$KEYRING" "$DL/SHA256SUMS.gpg" "$DL/SHA256SUMS" >/dev/null 2>&1 ||
      fail "the signature of $IMGURL/SHA256SUMS did not verify (gpgv): no disk made"
    grep -E "^[0-9a-f]{64} \*?$IMG\$" "$DL/SHA256SUMS" >"$W/img.sum" || true
    [ "$(wc -l <"$W/img.sum")" = 1 ] || fail "the signed list does not hold exactly one sum for $IMG: no disk made"
    (cd "$DL" && sha256sum -c --ignore-missing "$W/img.sum" >/dev/null 2>&1) || fail "$IMG does not match its signed sha256: no disk made"
  fi
  change qemu-img convert -O qcow2 "$DL/$IMG" "$VD/disk.qcow2.part"
  change qemu-img resize "$VD/disk.qcow2.part" "${VM_DISK_GB}G"
  change mv "$VD/disk.qcow2.part" "$VD/disk.qcow2"
  change rm -f "$DL/$IMG" "$DL/SHA256SUMS" "$DL/SHA256SUMS.gpg"
  change rmdir "$DL"
fi

# First boot: the seed (user-data holds the VM's host key: root 0600, deleted once cloud-init is done),
# then the domain. The table is unloaded first, so a running VM with the table proves the hook loads it.
indent() { sed "2,\$s/^/$(printf '%*s' "$1" '')/" <<<"$2"; }
if [ "$HAVE_DOM" = 0 ]; then
  ud="$(<"$SRC/user-data.tmpl")"
  if [ -e "$HOSTKEY" ] && [ -e "$OKEY.pub" ]; then
    priv="$(<"$HOSTKEY")" pub="$(<"$HOSTKEY.pub")" admin="$(<"$OKEY.pub")"
  else
    priv="(made at install)" pub="ssh-ed25519 (made at install)" admin="ssh-ed25519 (made at install)"
  fi
  ud="${ud//"@TIMEZONE@"/"$TZONE"}"
  ud="${ud//"@HOSTKEY_PRIV@"/"$(indent 4 "$priv")"}"
  ud="${ud//"@HOSTKEY_PUB@"/"$pub"}"
  ud="${ud//"@ADMIN_PUBKEY@"/"$admin"}"
  ud="${ud//"@GUEST_WALL@"/"$(indent 6 "$(<"$SRC/guest/guest-wall.nft")")"}"
  ud="${ud//"@GUEST_WALL_UNIT@"/"$(indent 6 "$(<"$SRC/guest/claude-guest-wall.service")")"}"
  (umask 077 && printf '%s\n' "$ud" >"$W/user-data.pre" && render "$W/user-data.pre" >"$W/user-data") || fail "cannot render user-data.tmpl"
  # The instance-id follows the user-data (fix 1b item 17): a new seed (after the way back below) is a new
  # first boot for cloud-init, not one it thinks it already ran.
  iid="$(sha256sum <"$W/user-data" | cut -c1-16)"
  printf 'instance-id: %s-%s\nlocal-hostname: %s\n' "$VM_NAME" "$iid" "$VM_NAME" >"$W/meta-data"
  change cloud-localds "$VD/seed.iso" "$W/user-data" "$W/meta-data"
  change chmod 600 "$VD/seed.iso"
  osv=ubuntu24.04
  if command -v virt-install >/dev/null && ! virt-install --osinfo list 2>/dev/null | grep -qE '(^|[ ,])ubuntu24\.04(,|$)'; then
    osv=linux2022
    echo "$NAME: virt-install does not know ubuntu24.04: using linux2022"
  fi
  [ ! -x "$WALL" ] && [ "$DRY" = 0 ] || change "$WALL" unload
  # A new VM has no guard stream until its guest setup: the guard waits for its first line again (G52).
  [ ! -e "$STATE/claude-vm-guard.armed" ] || change rm -f "$STATE/claude-vm-guard.armed"
  [ ! -e "$STATE/claude-vm-guard.expect" ] || change rm -f "$STATE/claude-vm-guard.expect"
  # The disk's I/O capped by libvirt's iotune (fix 1b item 21: the slice's io.weight does nothing under the
  # none or mq-deadline schedulers). A failed start is most often the hook refused (fix 1b item 18).
  if ! change virt-install --connect qemu:///system --import --name "$VM_NAME" --memory "$VM_RAM_MB" --vcpus "$VM_VCPUS" --cpu host-passthrough \
    --disk "path=$VD/disk.qcow2,bus=virtio,cache=none,io=native,iotune.total_bytes_sec=$VM_IO_BYTES_SEC,iotune.total_iops_sec=$VM_IO_IOPS" \
    --disk "path=$VD/seed.iso,device=cdrom" \
    --network "network=$VM_NET,model=virtio,mac=$VM_MAC" --channel "unix,target.type=virtio,target.name=$GUARDPORT" \
    --os-variant "$osv" --graphics none --noautoconsole; then
    "${V[@]}" destroy "$VM_NAME" >/dev/null 2>&1 || true
    fail "virt-install did not start $VM_NAME (above): if it names the hook script, the libvirt hook did not load the wall (AppArmor: ${AAL#"$R"} needs the line $AALINE; journalctl -u libvirtd)"
  fi
  if [ "$DRY" = 0 ] && ! "$WALL" verify; then
    "${V[@]}" destroy "$VM_NAME" || true
    fail "the libvirt hook did not load the wall when $VM_NAME started: the VM is stopped (is $HOOK run by libvirtd?)"
  fi
fi
x="$(has_virsh && "${V[@]}" dominfo "$VM_NAME" 2>/dev/null)" || x=""
grep -qE '^Autostart: +enable' <<<"$x" || change "${V[@]}" autostart "$VM_NAME"
# The disk caps changed in the conf (fix 2 item 11): in the saved config, and in the running VM too.
if [ "$IOT_SET" = 1 ]; then
  live=() && [ "$(domstate)" != running ] || live=(--live)
  change "${V[@]}" blkdeviotune "$VM_NAME" "$IODEV" --total-bytes-sec "$VM_IO_BYTES_SEC" --total-iops-sec "$VM_IO_IOPS" --config "${live[@]}"
  if [ "$DRY" = 0 ]; then
    iot="$(iot_got)" && [ "$iot" = "total_bytes_sec $VM_IO_BYTES_SEC total_iops_sec $VM_IO_IOPS" ] ||
      fail "the disk caps of $VM_NAME did not take (virsh blkdeviotune: '${iot:-unread}')"
  fi
fi

# cloud-init: done, or stop with its own account. While the seed exists, the first boot is unconfirmed.
if [ -e "$VD/seed.iso" ] || [ "$HAVE_DOM" = 0 ]; then
  if [ "$DRY" = 1 ]; then
    echo "would run: ${SSHVM[*]} cloud-init status --wait (until status: done)"
  else
    for ((i = 1; ; i++)); do
      e="$("${SSHVM[@]}" true 2>&1)" && break
      [ "$i" -lt 60 ] || fail "the VM did not take ssh at $VM_IP for 10 minutes (last: ${e##*$'\n'})"
      sleep 10
    done
    out="$("${SSHVM[@]}" timeout 3600 cloud-init status --wait 2>&1)" && rc=0 || rc=$?
    # --wait prints a dot per check with no newline, so the status line comes after them: drop the dots.
    out="$(sed 's/^\.*//' <<<"$out")"
    if [ "$rc" != 0 ] || ! grep -qx 'status: done' <<<"$out"; then
      "${SSHVM[@]}" cloud-init status --long 2>&1 || true
      # The way back (fix 1b item 17), unless cloud-init still runs (the next run waits again): the domain
      # and the disk go, so the next install makes a fresh disk and a new seed. The disk holds no work yet.
      if ! grep -qx 'status: running' <<<"$out"; then
        echo "$NAME: to start the VM over (its disk is erased: nothing has run in it yet), run these one at a time:"
        # undefine, not --uninstall (fix 2 item 4): that removes claude-vm-install itself, so the last line failed.
        printf '  %s\n' "sudo virsh destroy $VM_NAME" "sudo virsh undefine $VM_NAME" "sudo rm -f ${VD#"$R"}/disk.qcow2" "sudo claude-vm-install"
      fi
      fail "cloud-init in the VM ended '${out##*$'\n'}' (exit $rc): the seed stays for a re-run"
    fi
  fi
  t=""
  [ "$DRY" = 1 ] || t="$("${V[@]}" domblklist "$VM_NAME" --details | awk -v s="$VD/seed.iso" '$2 == "cdrom" && $4 == s { print $3 }')"
  live=() && [ "$(domstate)" != running ] || live=(--live)
  [ "$DRY" = 0 ] && [ -z "$t" ] || change "${V[@]}" change-media "$VM_NAME" "${t:-<cdrom>}" --eject --config "${live[@]}"
  change rm -f "$VD/seed.iso"
fi

# The daily bundles' folder (owner-only); then the timers enabled (the units went in with the hook).
if [ ! -d "$BD" ]; then
  change mkdir -p "$BD"
  change chmod 700 "$BD"
  change chown "$OWNER_USER:" "$BD"
elif [ "$(stat -c %a "$BD")" != 700 ]; then
  change chmod 700 "$BD"
fi
for u in "${TIMERS[@]}"; do
  [ "$(systemctl is-enabled "$u" 2>/dev/null)" = enabled ] || change systemctl enable --now "$u"
done
# The sync's folders, the owner's and owner-only (each missing level of the mirrors' path made as the owner's;
# the two sync folders set 700 below, new or not, before anything is written in them).
for d in "$SYST" "$R$OHOME/.local" "$R$OHOME/.local/share" "$R$OHOME/.local/share/claude-vm" "$R$OHOME/.local/share/claude-vm/sync"; do
  if [ ! -d "$d" ]; then
    change mkdir -p "$d"
    change chown "$OWNER_USER:" "$d"
  fi
done
for d in "$SYST" "$R$OHOME/.local/share/claude-vm/sync"; do [ ! -d "$d" ] || [ "$(stat -c %a "$d")" = 700 ] || change chmod 700 "$d"; done

# The guest side (C3): guest/ and setup.env (from this conf: the mode, the repos, RC_CAPACITY, QRUN_SLOTS, SANDBOX_ALLOW_GITHUB;
# and the fetch key's public half) go whole to /usr/local/lib/claude-vm in the VM,
# and guest-setup.sh runs there, when their sha differs from the stamp its last good run left. A failed
# run leaves the old stamp, so the next install runs it again.
GDIR=/usr/local/lib/claude-vm
mkdir "$W/g"
cp -R "$SRC/guest/." "$W/g/"
# W107 chunk C: the guest wall as the VM loads it (guest-setup.sh puts it in /etc/claude-vm and loads it when it
# changed), so switching the proxy on or off reaches a VM that exists; user-data renders the same file at first boot.
render "$SRC/guest/guest-wall.nft" >"$W/g/guest-wall.nft" || fail "cannot render guest/guest-wall.nft"
fpub="$(cut -d' ' -f1,2 "$FKEY.pub" 2>/dev/null)" || fpub=""
[ -n "$fpub" ] || fpub="ssh-ed25519 (made at install)"
# W107: with SIGNIN_PROXY=on the VM's Claude goes through the box's proxy and trusts its kit CA (public half only).
spx=off
if [ "$SIGNIN_PROXY" = on ]; then
  spx="$HOST_IP:$SIGNIN_PROXY_PORT"
  if [ -f "$SPD/ca/ca.pem" ]; then
    # W107 S1: read as claude-signin (the folder is its own: a link it put there reaches only what that user may
    # read), at most 64 KiB, and checked on the box to be exactly one PEM certificate before it goes to the VM
    runuser -u "$SPU" -- /usr/bin/head -c 65537 -- "${SPD#"$R"}/ca/ca.pem" >"$W/g/signin-ca.pem" 2>/dev/null ||
      fail "cannot read ${SPD#"$R"}/ca/ca.pem as $SPU"
    { [ "$(wc -c <"$W/g/signin-ca.pem")" -le 65536 ] && [ "$(grep -c '^-----BEGIN ' "$W/g/signin-ca.pem")" = 1 ] &&
      [ "$(grep -c '^-----END ' "$W/g/signin-ca.pem")" = 1 ] && grep -qx -- '-----BEGIN CERTIFICATE-----' "$W/g/signin-ca.pem" &&
      openssl x509 -noout -in "$W/g/signin-ca.pem" >/dev/null 2>&1; } ||
      fail "${SPD#"$R"}/ca/ca.pem is not exactly one PEM certificate (nothing went to the VM): remove it and run sudo claude-vm-install again, which makes a new CA"
  elif [ "$DRY" = 1 ]; then echo "(dry run: the kit CA is made at install, so the guest's signin-ca.pem is shown missing)"
  else fail "SIGNIN_PROXY=on but ${SPD#"$R"}/ca/ca.pem is missing"; fi
  # Fix 2 R1: a VM's first guest setup fetches nvm, pnpm, Claude Code and auditd; through the proxy only while it
  # runs with a sign-in (it starts only with one). Without it that setup runs with the proxy off (the web way is
  # open for a new VM, above) and leaves no GUESTPROXY; the next install, with or after `sudo claude-vm signin`,
  # runs it again with the proxy and completes the switch.
  if { [ -e "$FIRSTSETUP" ] || { [ "$DRY" = 1 ] && [ "$NEWVM" = 1 ]; }; } &&
    ! { systemctl is-active --quiet claude-signin-proxy.service && [ -s "$SPD/state/state.json" ]; }; then
    spx=off
    rm -f "$W/g/signin-ca.pem"
    echo "$NAME: SIGNIN_PROXY=on, but the box's proxy holds no sign-in yet: the new VM's first guest setup runs without it; next, sudo claude-vm signin, then sudo claude-vm-install again completes the switch"
  fi
fi
printf 'SIGNIN_MODE=%s\nRC_REPOS="%s"\nRC_CAPACITY=%s\nQRUN_SLOTS=%s\nFETCH_PUBKEY="%s"\nSANDBOX_ALLOW_GITHUB=%s\nSIGNIN_PROXY=%s\n' "$SIGNIN_MODE" "${RC_REPOS:-}" "$RC_CAPACITY" "$QRUN_SLOTS" "$fpub" "$SANDBOX_ALLOW_GITHUB" "$spx" >"$W/g/setup.env"
# W99: the pusher's key, its line in the VM's vmfetch file (vm-git-serve pusher); off: no line
[ "$PUSHGATE" != on ] || { pg_pubkey; printf 'PUSHER_PUBKEY="%s"\n' "$PGPUB" >>"$W/g/setup.env"; }
# a123: the hop's key, vmterm's one key in the VM (login mode with the route; none: the VM's half is off)
[ -z "$PHPUB" ] || printf 'PHONE_PUBKEY="%s"\n' "$PHPUB" >>"$W/g/setup.env"
gtar() { tar --sort=name --mtime=@0 --owner=0 --group=0 --numeric-owner --mode=go-w --exclude=__pycache__ -C "$W/g" -cf - .; }
gsha="$(gtar | sha256sum)" gsha="${gsha%% *}"
GRUN="sudo $GDIR/guest-setup.sh --stamp $gsha"
if [ "$DRY" = 1 ] && [ "$(domstate)" != running ]; then
  echo "would run: ${SSHVM[*]} $GRUN (after copying $SRC/guest and setup.env to $GDIR; it diverts /usr/bin/git to /usr/bin/git.distrib with dpkg-divert --local and puts the git wrapper at /usr/bin/git and /usr/local/bin/git)"
else
  [ "$(domstate)" = running ] || fail "$VM_NAME is not running (sudo virsh start $VM_NAME), so its guest side cannot be checked"
  # W149: audit rules changed while the loaded ones were locked load only at a boot; until then guest-setup.sh (or
  # verify, for a watch not loaded) leaves the VM's reboot-pending mark of that boot (guest-common.sh RBMARK: its
  # rule). The install reboots under the guard's mark when its guest setup says so, or while the mark is pending,
  # also with the stamp current (an install stopped before its reboot), until the reboot came back.
  RBW="" MNT=0 RBMARK=/var/lib/claude-vm/reboot-pending
  UUIDRE='^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
  # G52: the guard's maintenance mark while the guest setup restarts its stream and changes its baseline, or the VM
  # reboots (30 min at most from its last write; removed at the end, or by the exit trap on a failure before a reboot).
  maint_on() {
    mkdir -p "$RUN" && : >"$RUN/claude-vm-guard.maint" || fail "cannot write the guard's maintenance mark in $RUN"
    RMMNT=1 MNT=1
  }
  # mark_read: MB the boot id now, MS none, stale (a boot id of another boot) or pending (any other mark), in one ssh.
  # A read that fails is the install's FAIL: never taken as none, and no reboot on it (it would end the sessions).
  mark_read() {
    local o mk
    o="$("${SSHVM[@]}" "cat /proc/sys/kernel/random/boot_id && { { test ! -e $RBMARK && test ! -L $RBMARK; } || { echo pending; head -c 100 $RBMARK 2>/dev/null; true; }; }" </dev/null 2>/dev/null)" || o=""
    MB="$(sed -n 1p <<<"$o")" MS=none mk="$(sed -n 3p <<<"$o")"
    # W149 triage 1 item 3: a dry run prints its plan (spec criterion 2); only a real install fails on it
    [[ "$MB" =~ $UUIDRE ]] || { [ "$DRY" != 1 ] || { echo "would read $VM_NAME's reboot-pending mark $RBMARK (unreadable now)"; MS=none; return 0; }
      fail "cannot read $VM_NAME's boot id and reboot-pending mark ($RBMARK): check ssh vmadmin@$VM_IP and run install again"; }
    [ "$(sed -n 2p <<<"$o")" = pending ] || return 0
    MS=pending
    if [[ "$mk" =~ $UUIDRE ]] && [ "$mk" != "$MB" ]; then MS=stale; fi
  }
  cur="$("${SSHVM[@]}" cat /var/lib/claude-vm/setup.sha </dev/null 2>/dev/null)" || cur=""
  if [ "$cur" = "$gsha" ]; then :
  elif [ "$DRY" = 1 ]; then
    echo "would run: ${SSHVM[*]} $GRUN (after copying $SRC/guest and setup.env to $GDIR; it diverts /usr/bin/git to /usr/bin/git.distrib with dpkg-divert --local and puts the git wrapper at /usr/bin/git and /usr/local/bin/git)"
  else
    # vm-bundle fix round 1 item 3: no sync run while the guest folder changes. The sync's timer is stopped first and a
    # run under way is waited for; the timer starts again below, once guest setup wrote its stamp again (vm-sync-ops
    # refuses every op while the stamp is missing). Fix round 2 item 1: stopped, never disabled (it keeps its enabled
    # and selfhost-apps.target links, so box-stop's target check holds and a reboot starts it); the exit trap starts
    # it again on any exit before that, and claude-vm-check holds its alerts while the install lock is held (approach
    # 2). Item 2: the wait is 11 min, the service's TimeoutStartSec (10 min) and a margin.
    # Approach 2 fix round 1 item 2: the install lock's time stamped again here when no other install holds it, so
    # claude-vm-check's 2 h age counts from this install, never an earlier one that has since ended.
    [ -z "$LK" ] || another_install || touch -c "$INSTLOCK" 2>/dev/null || true
    ! systemctl is-active --quiet claude-vm-sync.timer 2>/dev/null || change systemctl stop claude-vm-sync.timer
    for ((i = 0; i < 330; i++)); do going claude-vm-sync.service || break; sleep 2; done
    ! going claude-vm-sync.service ||
      fail "claude-vm-sync.service still runs after 11 minutes: nothing changed in $VM_NAME (the sync's timer is started again); run install again"
    CHANGED=1
    # A changed guest setup needs a new verify and enable (fix 1b item 11); guest-setup.sh stops its units.
    rm -f "$VMENABLED" "$STATE/claude-vm-verify.pass"
    maint_on
    # G52 fix 2 (triage 2 item 4): one root shell for the whole chain, living 2 s past it: the live parent, in
    # vmadmin's session, of its own rm and tar when the stream walks them. Only the direct parent counts: the two
    # scripts below outlive their own children's writes themselves (linger; box trip 2026-12-20).
    # vm-bundle criterion 4 (plan F7): the new tree goes to $GDIR.new; from it, before any file of $GDIR changes,
    # guest-setup.sh --stop-sessions stops and disables the session units and removes their links into $GDIR (a
    # failed stop ends here, $GDIR untouched); then guest-update.sh updates $GDIR in place (a plain mv when it is
    # missing), so the G52 watch on $GDIR (a tree rule on its inode) stays loaded. ($GDIR.old: an older install's.)
    gtar | "${SSHVM[@]}" "sudo /bin/sh -c 'rm -rf $GDIR.new $GDIR.old && install -d -m 755 $GDIR.new && tar -xf - -C $GDIR.new && chmod 755 $GDIR.new && \
$GDIR.new/guest-setup.sh --stop-sessions && $GDIR.new/guest-update.sh $GDIR; s=\$?; sleep 2; exit \$s'" >"$W/gcopy" 2>&1 || {
      head -c 4000 "$W/gcopy" | tr -c '\11\12\40-\176' '?'
      if grep -q '^guest-setup: FAIL: ' "$W/gcopy"; then fail "the session units in $VM_NAME could not be stopped (above), so its guest files in $GDIR were not changed: fix it and run install again"
      elif grep -q '^guest-update: FAIL: ' "$W/gcopy"; then fail "the guest files in $GDIR in $VM_NAME could not be updated (above); its sessions stay stopped: fix it and run install again"
      else fail "cannot copy the guest files to $GDIR in $VM_NAME"; fi
    }
    grep -qx 'guest-setup: OK: session units stopped and disabled, their links removed (qrun, push-request, todo-file)' "$W/gcopy" ||
      fail "the guest copy in $VM_NAME did not say its session units were stopped: run install again"
    echo "$NAME: session units stopped and their links removed for the guest update"
    if grep -qx "guest-update: OK: $GDIR updated in place (its audit watch kept)" "$W/gcopy"; then
      echo "$NAME: guest files updated in place in $GDIR (its audit watch kept)"
    elif grep -qx "guest-update: OK: $GDIR put in place (it did not exist)" "$W/gcopy"; then
      echo "$NAME: guest files put in $GDIR (a first setup)"
    else fail "the guest copy in $VM_NAME did not say $GDIR was updated: run install again"; fi
    "${SSHVM[@]}" "$GRUN" </dev/null | tee "$W/gout" || fail "the guest setup in $VM_NAME failed (above): fix it and run install again"
    ! grep -qF "take effect at the VM's next boot" "$W/gout" || RBW="its guest setup changed the locked audit rules"
  fi
  if [ -z "$RBW" ]; then
    mark_read
    # W149 triage 1 item 1: neither writer leaves a pending mark on an enabled VM (a changed guest setup removes
    # $VMENABLED above; verify removes it, and enable needs a verify pass, which the mark blocks). So such a mark is
    # no install's or verify's: no reboot with its sessions enabled (they would start under the guard's mark).
    # verify stops them, then fails on the mark and removes the stamp; the next install's guest setup then reboots.
    rbe="$VM_NAME is enabled but holds a reboot-pending mark that no install or verify leaves on an enabled VM: run sudo claude-vm verify until it prints 'session units stopped and disabled' (it stops the sessions), then this install again"
    # A dry run whose guest setup would run says nothing of it: that run removes $VMENABLED first.
    if [ "$MS" = pending ] && [ -e "$VMENABLED" ] && [ "$DRY" != 1 ]; then fail "$rbe"
    elif [ "$MS" = pending ] && [ -e "$VMENABLED" ] && [ "$cur" = "$gsha" ]; then echo "would fail: $rbe"
    elif [ "$MS" = pending ]; then RBW="it holds a reboot-pending mark of this boot or an unknown one (an install stopped before its reboot, or verify found a watch not loaded)"
    elif [ "$MS" = stale ] && [ "$DRY" = 1 ]; then echo "would remove $VM_NAME's stale reboot-pending mark $RBMARK (of an earlier boot, which loaded the rules)"
    elif [ "$MS" = stale ]; then
      "${SSHVM[@]}" "sudo rm -f $RBMARK" </dev/null >/dev/null 2>&1 || echo "$NAME: warning: cannot remove $VM_NAME's stale reboot-pending mark $RBMARK (harmless; the next install tries again)"
    fi
  fi
  # G52: the VM reboots under the mark, so the guard takes the new rule count as the one every later restart must
  # keep (else the next reboot, the daily one included, would trip it).
  if [ -n "$RBW" ] && [ "$DRY" = 1 ]; then echo "would reboot $VM_NAME under the guard's maintenance mark to load its audit rules: $RBW"
  elif [ -n "$RBW" ]; then
    CHANGED=1
    bid() { "${SSHVM[@]}" cat /proc/sys/kernel/random/boot_id </dev/null 2>/dev/null; }
    b0="$(bid)" || b0=""
    [ -n "$b0" ] || fail "cannot read $VM_NAME's boot id before its reboot"
    maint_on # renewed: its 30 min start now
    # From the reboot on the mark stays until the VM is back: a kill leaves it to expire, and so does a failed wait
    # while the VM does not answer (it may still be rebooting).
    RMMNT=0
    "${SSHVM[@]}" "sudo systemctl reboot" </dev/null >/dev/null 2>&1 || true
    ok=0
    for _ in {1..60}; do
      sleep 5
      b1="$(bid)" || b1=""
      if [ -n "$b1" ] && [ "$b1" != "$b0" ] && "${SSHVM[@]}" "systemctl is-active --quiet claude-guard-stream.service" </dev/null 2>/dev/null; then ok=1; break; fi
    done
    # W149 triage 1 item 2: a failed wait keeps the guard's mark only while the VM does not answer. Its old boot id:
    # no reboot happened; a new one without its stream: the guard's silence trip is the right outcome. Either way the
    # VM's values must not become the guard's baseline under the mark for the rest of its 30 min.
    if [ "$ok" != 1 ]; then
      b1="$(bid)" || b1=""
      [ -z "$b1" ] || rm -f "$RUN/claude-vm-guard.maint"
      why=""
      if [ "$b1" = "$b0" ]; then why=": it did not reboot"
      elif [ -n "$b1" ]; then why=": it rebooted but its guard stream is not active"; fi
      fail "$VM_NAME did not come back with its guard stream within 5 min of the reboot for its new audit rules$why"
    fi
    sleep 10 # some beats of the new boot reach the guard while the mark stands
    rm -f "$RUN/claude-vm-guard.maint"
    MNT=0
    "${SSHVM[@]}" "sudo rm -f $RBMARK" </dev/null >/dev/null 2>&1 || true
    mark_read
    [ "$MS" != pending ] || fail "$VM_NAME still holds its reboot-pending mark after the reboot: in the VM run sudo rm -f $RBMARK"
    [ "$MS" != stale ] || echo "$NAME: warning: cannot remove $VM_NAME's stale reboot-pending mark $RBMARK (harmless; the next install tries again)"
    echo "$NAME: $VM_NAME rebooted under the guard's maintenance mark to load its audit rules"
  fi
  [ "$MNT" = 0 ] || { rm -f "$RUN/claude-vm-guard.maint"; MNT=0 RMMNT=0; }
  # a123 R1-5: while the phone-off mark stands, every install turns the VM's half off too
  if [ -e "$PH_OFF" ] && [ "$DRY" = 1 ]; then echo "would run: ${SSHVM[*]} sudo $GDIR/guest-setup.sh --phone-off (the phone-off mark stands)"
  elif [ -e "$PH_OFF" ]; then
    "${SSHVM[@]}" "sudo $GDIR/guest-setup.sh --phone-off" </dev/null >"$W/poff" 2>&1 && grep -qxF "$PH_VMOFF" "$W/poff" ||
      { tail -n 3 "$W/poff" | tr -c '\11\12\40-\176' '?'; fail "the phone terminal in $VM_NAME was not turned off (above), though the phone-off mark stands: run install again"; }
  fi
  # Fix 2 R1: the VM's guest setup is current (just run, or already): its first one is done.
  [ "$DRY" = 1 ] || [ ! -e "$FIRSTSETUP" ] || change rm -f "$FIRSTSETUP"
  # vm-bundle criterion 5: the box's record of the VM's last good guest setup (the box's own, like GUESTPROXY):
  # part of the sync's to-do key (claude-vm-sync.sh dir_todo), so a new guest setup gets its copies and id indexes
  # made again at once, not at the next hour.
  # Not a change that needs a verify (CHANGED kept): it records what is already in the VM.
  if [ "$DRY" = 0 ]; then printf '%s\n' "$gsha" >"$W/gsha"; c0=$CHANGED; put "$W/gsha" "$STATE/claude-vm-guest-sha" 644; CHANGED=$c0; fi
fi
# G52 hole 9 fix C1: the VM's last good guest setup ran with this proxy (current, or just run; a failed one stopped
# above): the box records it (GUESTPROXY, the box's own record, never the VM's word). With the proxy running and
# holding a sign-in, the switch is complete: the stamp closes the VM's direct web way, and the wall reloads.
# Without a sign-in yet, `sudo claude-vm signin` writes the stamp at its end.
# Fix 2 R1: a first guest setup run with the proxy off (spx off) records nothing.
if [ "$DRY" = 0 ] && [ "$SIGNIN_PROXY" = on ] && [ "$spx" != off ]; then
  printf '%s\n' "$spx" >"$W/gproxy"
  put "$W/gproxy" "$GUESTPROXY" 644
  if [ ! -e "$WEBCLOSED" ] && systemctl is-active --quiet claude-signin-proxy.service && [ -s "$SPD/state/state.json" ]; then
    change touch "$WEBCLOSED"
    "$WALL" verify >/dev/null 2>&1 || change "$WALL" load
    echo "$NAME: the VM's direct web way is closed: the box's proxy (running, signed in) is its only way out"
  fi
fi
# The sync's timer once the VM has its side (vm-sync-ops.sh, above): enabled and started, or started again when it is
# enabled but stopped (the guest update above, or an install killed past its trap; what claude-vm-check's
# sync-timer-off alert sends here). Not while box-stop runs (plan-2 review finding 1: SYNCOWN=0, the trap leaves it
# too), nor while another install holds the install lock (finding 6; approach 2 fix round 1 item 1: this install keeps
# its ownership, so the trap decides again at its exit and whichever install ends last starts it; SYNCSAID=1, said
# once). Under either, TDHOLD says why the to-do loop below runs no sync. A start is no change to verify (CHANGED kept).
# Approach 2 fix round 2 item 1: a timer not enabled (a first install, a rerun after an uninstall, disabled by hand) is
# not enabled under either hold (it would start the sync under box-stop or during another install's guest update, or
# undo an uninstall's disable): a FAIL, to be run again once the other ends (the trap has no enabled timer to start).
if [ "$(systemctl is-enabled claude-vm-sync.timer 2>/dev/null)" != enabled ]; then
  if [ "$DRY" = 0 ] && lock_held "$RUN/box-stop.lock" -s; then fail "the sync's timer is not enabled and box-stop runs: run install again once it ends"
  elif [ "$DRY" = 0 ] && another_install; then fail "the sync's timer is not enabled and another install (or an uninstall) is under way: run install again once it ends"; fi
  change systemctl enable --now claude-vm-sync.timer
elif systemctl is-active --quiet claude-vm-sync.timer 2>/dev/null; then :
elif [ "$DRY" = 0 ] && lock_held "$RUN/box-stop.lock" -s; then echo "$NAME: the sync's timer is left stopped while box-stop runs"; SYNCOWN=0 TDHOLD="box-stop runs"
elif [ "$DRY" = 0 ] && another_install; then echo "$NAME: the sync's timer is left stopped for the other install under way; whichever install ends last starts it"; SYNCSAID=1 TDHOLD="another install is under way"
else
  act systemctl start claude-vm-sync.timer
  [ "$DRY" = 1 ] || echo "$NAME: the sync's timer started again"
fi
# W118.1-2: libguestfs's fixed appliance (claude-vm-common.sh gf_appliance), built outside reset's cage when a part
# is missing or a package changed, then one launch in the cage on a blank disk proves reset's copy of the VM's
# logs can work on this box (claude-vm-guard.py gf-selftest). Last, after the hook, units, guard and guest setup,
# so a failure here leaves the rest in place; the install fails, with why. Uninstall removes it with $VMLIB.
gf_appliance "$APPL" "$VMLIB/claude-vm-guard.py" "$R/var/log/claude-vm-guard" install || fail "$GFWHY"
# vm-bundle criterion 5 (F2): the to-do copies and their id indexes exist before verify (after the appliance: vm-bundle
# fix round 1 item 4, so a to-do failure never leaves the appliance unbuilt). todo_check reads two
# things, never the sync's word (a start that joins a run begun before this install, or a run that answered "busy"
# with exit 0, would say ok): on the box, each todo.conf list's sync key (claude-vm-sync.sh dir_todo) names this
# guest setup's sha; in the VM, in one ssh (vm-sync-ops todo-state), its copy is at that key's main and its id
# index, root's, names the same commit with no error. A list whose repo is not cloned in the VM, or has no main on
# the box yet, is named, not failed (verify's own rule for its to-do copies). Sets TDOK, TDLINE, TDBAD, TDNAMED.
TDSYNC="$R${OHOME:-/nonexistent}/.local/share/claude-vm/sync"
# Run when the VM is not enabled (a changed guest setup, or a rerun after a failed verify) or its read fails: up to
# 3 sync starts, each capped at 5 min (the sync's own TimeoutStartSec is 10 min; a start cut off leaves its run going,
# and the next start joins it), 10 s apart.
# vm-bundle approach 2 fix round 1 item 1: no sync start while the end above left the timer stopped (TDHOLD: box-stop
# stops the apps; another install may be swapping the guest folder): an enabled VM with nothing changed by this run
# keeps its copies (a warning), anything else needs them, so a FAIL, to be run again once the other ends (td_held).
# Approach 2 fix round 2 item 2: the holds are decided again before each sync start (box-stop or another install may
# have begun since the end above, during the appliance or between starts); one found there sets TDHOLD and ends the
# loop the same way, saying whether a sync had started before it (TDNONE, W174 point 2).
TDNONE="no sync started for it"
td_held() {
  if [ -e "$VMENABLED" ] && [ "$CHANGED" = 0 ]; then echo "$NAME: warning: to-do copies not brought up to date: $TDHOLD ($TDNONE); run install again once it ends"
  else fail "the VM's to-do copies are not built: $TDHOLD ($TDNONE); run install again once it ends"; fi
}
if [ "$DRY" = 0 ] && [ -n "$TDHOLD" ] && { [ ! -e "$VMENABLED" ] || ! todo_check; }; then
  td_held
elif [ "$DRY" = 0 ] && { [ ! -e "$VMENABLED" ] || ! todo_check; }; then
  TDOK=0
  for t in 1 2 3; do
    [ "$t" = 1 ] || sleep 10
    # approach 2 fix round 2 (N1): the holds decided again before each start; box-stop or another install may have begun since the end above
    if lock_held "$RUN/box-stop.lock" -s; then TDHOLD="box-stop runs"; break
    elif another_install; then TDHOLD="another install is under way"; break; fi
    TDNONE="no sync started once it began"
    timeout 300 systemctl start claude-vm-sync.service >/dev/null 2>&1 || true
    todo_check && break
  done
  # vm-bundle fix round 1 item 4: on a VM still enabled with nothing changed by this run, its sessions already run on
  # the copies they have (a late GitHub or a busy sync is no reason to fail an install that changed nothing): a
  # warning; a VM to be verified (not enabled, or changed) needs them, so the install fails, after the appliance.
  if [ "$TDOK" != 1 ] && [ -n "$TDHOLD" ]; then td_held
  elif [ "$TDOK" != 1 ] && [ -e "$VMENABLED" ] && [ "$CHANGED" = 0 ]; then
    echo "$NAME: warning: to-do copies not current: $(printf '%s; ' "${TDBAD[@]}" | sed 's/; $//') (sudo claude-vm sync-status)"
  elif [ "$TDOK" != 1 ]; then
    fail "to-do copies not ready after 3 sync runs: $(printf '%s; ' "${TDBAD[@]}" | sed 's/; $//') (sudo claude-vm sync-status)"
  fi
  [ "${#TDLINE[@]}" = 0 ] || echo "$NAME: to-do copies: $(printf '%s, ' "${TDLINE[@]}" | sed 's/, $//'): copies and id indexes ok"
  [ "${#TDNAMED[@]}" = 0 ] || echo "$NAME: to-do copies not made yet: $(printf '%s, ' "${TDNAMED[@]}" | sed 's/, $//')"
fi

# W118 triage 1 item 1: a new appliance alone needs no new verify; a VM not enabled (a changed guest setup took
# the mark, even on a run that failed after it) always does
if [ "$DRY" = 1 ]; then echo "$NAME: dry run, nothing changed"
elif [ ! -e "$VMENABLED" ] || [ "$CHANGED" = 1 ]; then echo "$NAME: stage 1 done, run verify"
elif [ "$GF_BUILT" = 1 ]; then echo "$NAME: appliance rebuilt and self-tested; nothing else to change"
else echo "$NAME: nothing to change"; fi
