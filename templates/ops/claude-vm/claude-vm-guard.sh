#!/usr/bin/env bash
# claude-vm-guard (G52 parts 3 and 4; docs/claude-vm.md section 6): the box's guard over Claude's VM.
#   run               the daemon (claude-vm-guard.service): claude-vm-guard.py with the checked conf
#   alert <key|-|+> <text>  one alert: '-' at once (a trip), a key at most once a day (box-common's queue),
#                     '+' a log line only (verify's test trip: proves the URL, changes no check state);
#                     the trips go to GUARD_HC_URL when set (a check of their own, so a weak alert that left
#                     the VM's check down does not swallow the trip's notice), else VM_HC_URL, else the box's
#   reset [--rebuild|--keep-disk] [--no-copy]  after a trip, once the owner signed out of all devices at claude.ai:
#                     clears the trip, marks the trips' check up again (else the next trip would not notify),
#                     restarts the guard; the VM starts again with `sudo claude-vm start`. After a trip for
#                     the VM's own act ("rebuild": true in the state file, G52 hole 10) only with --rebuild:
#                     the VM undefined, its disk moved aside (kept, never deleted: work since the last bundle
#                     is only there), then the install makes a new one; --keep-disk keeps the VM as it is.
#                     W114: first the stopped VM's transcripts and logs are copied read only into the trip's
#                     incident folder (refused while it runs); --no-copy skips that on purpose
#   start-vm          `sudo claude-vm start`'s work, run by it in its own unit (W195): starts the VM under its guard
#                     when nothing tripped or the trip was for silence (its file kept as claude-vm-guard.started-*,
#                     `expect` left as it is); any other trip, or any doubt, leaves the VM off and the trip in place
#   incident [--since <days>] [--full]  an outage in one read: trips, alerts, resets, guard and box restarts,
#                     the VM's starts and stops, the incident folders (reads only; default 7 days)
#   status            the trip (if any) and the record's last lines
#   maint on|off      install's mark around the guest setup (a stream restart and new baseline allowed,
#                     at most 30 min); drill: verify's mark (trips only recorded, 2 min); test: verify's
#                     real trip (the VM stopped, a log line, no alert; 2 min)
set -euo pipefail
NAME=claude-vm-guard
SRC="$(dirname "$(readlink -f "$0")")"
if [ -f "$SRC/../box/box-common.sh" ]; then . "$SRC/../box/box-common.sh"; else . "$SRC/../box-common.sh"; fi
. "$SRC/claude-vm-common.sh"
TRIPPED="$STATE/claude-vm-guard.tripped" MAINT="$RUN/claude-vm-guard.maint" DRILL="$RUN/claude-vm-guard.drill" TEST="$RUN/claude-vm-guard.test"
RECORD="$R/var/log/claude-vm-guard/record.jsonl"
usage() { echo "usage: sudo claude-vm-guard run | alert <key|-|+> <text> | reset [--rebuild|--keep-disk] [--no-copy] | start-vm | incident [--since <days>] [--full] | status | maint on|off | drill | test" >&2; exit 2; }
fail() { echo "$NAME: FAIL: $*"; exit 1; }
mark() { mkdir -p "$RUN" && : >"$1.new" && mv -f "$1.new" "$1"; }
# The trips' healthchecks URL and queue: GUARD_HC_URL, else VM_HC_URL, else the box's (the conf unread or bad:
# the box's own check still gets the alert). VMURL: the VM's check, for the weak alerts (else BOXURL).
trip_url() {
  VMURL="" BOXURL="$BOX_HC_UPDATES_URL" BOXOUT="$OUTBOX"
  load_vm_conf 2>/dev/null || return 0
  VMURL="$VM_HC_URL"
  if [ -n "$GUARD_HC_URL" ]; then BOX_HC_UPDATES_URL="$GUARD_HC_URL" OUTBOX="$STATE/claude-vm-guard-alerts-pending"
  elif [ -n "$VM_HC_URL" ]; then BOX_HC_UPDATES_URL="$VM_HC_URL" OUTBOX="$STATE/claude-vm-alerts-pending"; fi
}
# start-vm's looks. vm_state: domstate's word, empty when unknown. guard_on: the guard started if it is not
# running, then seen active twice, 2 s apart. no_start [<lead>]: the trip that forbids a start, with its steps; one
# not written whole (a full disk, a guard killed on it) has no known kind, so it takes a reset. With a lead (a trip
# during this start), one more for silence says to look and wait first: the box or the VM may still be stalled.
vm_state() { timeout 10 virsh -c qemu:///system domstate "$VM_NAME" 2>/dev/null | head -1 || true; }
guard_on() {
  local i
  systemctl is-active --quiet claude-vm-guard.service || systemctl start claude-vm-guard.service || return 1
  for i in 1 2; do sleep 2; systemctl is-active --quiet claude-vm-guard.service || return 1; done
}
no_start() {
  local why lead="${1:-the guard stopped $VM_NAME, and not for silence}"
  [ -n "${1:-}" ] || grep -qE '"rebuild": *false|"kind": *"test"' "$TRIPPED" 2>/dev/null || lead="leave $VM_NAME off: $lead"
  [ ! -e "$TRIPPED.new" ] || fail "leave $VM_NAME off: a trip was not written whole ($TRIPPED.new), so its reason is unknown. Steps: $(trip_steps /dev/null)"
  why="$(/usr/bin/python3 -I "$SRC/claude-vm-guard.py" trip-why "$TRIPPED")" || true
  [ -z "${1:-}" ] || [ "$(trip_kind "$TRIPPED")" != silence ] ||
    fail "the guard tripped again: $why. Look first: sudo claude-vm-guard incident --since 1, uptime, free -m. Wait 10 minutes, then once more: $(trip_steps "$TRIPPED")"
  fail "$lead: $why. Steps: $(trip_steps "$TRIPPED")"
}

[ $# -ge 1 ] || usage
need_root
case "$1" in
  run)
    [ $# = 1 ] || usage
    load_vm_conf || fail "$VMWHY"
    export VM_NAME VM_IP HOST_IP ALLOW_DOMAINS SIGNIN_PROXY GUARD_ACT INCIDENTS_MAX_GB GUARD_RUN="$RUN" GUARD_STATE="$STATE" GUARD_LOG="${RECORD%/*}" GUARD_ALERT="$(readlink -f "$0")"
    exec /usr/bin/python3 -I "$SRC/claude-vm-guard.py" run ;;
  alert)
    [ $# = 3 ] || usage
    load_conf || exit 1
    trip_url
    [ "$2" = - ] || [ "$2" = + ] || { BOX_HC_UPDATES_URL="$BOXURL" OUTBOX="$BOXOUT"; [ -z "$VMURL" ] || BOX_HC_UPDATES_URL="$VMURL" OUTBOX="$STATE/claude-vm-alerts-pending"; }
    # W195: healthchecks tells the owner only when a check goes from up to down, so an alert on a check already down
    # (a worse trip after one, a weak alert of another key) needs a success before it. Never on the box's own check,
    # where it would hide the box's alerts; not for a weak alert sent today already. ping_ok sends none over a queued one.
    p=1
    case "$2" in +) p="" ;; -) ;; *) ! grep -qxF "$(date +%F) guard-$2" "$STATE/alerted" 2>/dev/null || p="" ;; esac
    [ -z "$p" ] || [ "$BOX_HC_UPDATES_URL" = "$BOXURL" ] || ping_ok "$NAME: a new alert follows"
    case "$2" in -) alert "$3" ;; +) echo "$NAME: $3"; [ "$DRY" = 1 ] || hc_log "$NAME: $3" ;; *) alert_once "guard-$2" "$3" ;; esac ;;
  reset)
    how="" nocopy=""
    for a in "${@:2}"; do
      case "$a" in --rebuild|--keep-disk) [ -z "$how" ] || usage; how="$a" ;; --no-copy) [ -z "$nocopy" ] || usage; nocopy=1 ;; *) usage ;; esac
    done
    load_vm_conf || fail "$VMWHY"
    V=(virsh -c qemu:///system) VD="$R$VM_DIR"
    if [ -z "$how" ] && grep -q '"rebuild": *true' "$TRIPPED" 2>/dev/null; then
      why="$(/usr/bin/python3 -I "$SRC/claude-vm-guard.py" trip-why "$TRIPPED" 2>/dev/null)" || true
      fail "the trip was for the VM's own act (${why:-its reason cannot be read}), so its disk is not trusted. sudo claude-vm-guard reset --rebuild makes a new VM through the install (then deploy keys, sign-in, verify and enable as at the first install, about an hour; the old disk is kept aside for any work since the last bundle); --keep-disk keeps this VM as it is. Nothing changed"
    fi
    # W114 gap 2: the VM's own logs and transcripts into the trip's incident folder, before its disk is moved or
    # the trip cleared (the hook refuses a start meanwhile); read only, from a stopped VM, inside libguestfs
    copied=none
    if [ -e "$TRIPPED" ]; then
      cap="$FORENSIC_COPY_MAX_MB"  # verify's env lowers it, never raises it
      [[ "${GUARD_COPY_MAX_MB:-}" =~ ^[1-9][0-9]{0,5}$ ]] && [ "$GUARD_COPY_MAX_MB" -lt "$cap" ] && cap="$GUARD_COPY_MAX_MB"
      PY=(env GUARD_LOG="${RECORD%/*}" GUARD_STATE="$STATE" GUARD_APPLIANCE="$R/usr/local/lib/selfhost-box/claude-vm/appliance" VM_NAME="$VM_NAME" INCIDENTS_MAX_GB="$INCIDENTS_MAX_GB" GUARD_COPY_MAX_MB="$cap" /usr/bin/python3 -I "$SRC/claude-vm-guard.py")
      F="$("${PY[@]}" incident-folder)" && [[ "$F" =~ ^[0-9]{8}T[0-9]{6}Z(-test|-reset)?(-[0-9]+)?$ ]] ||
        fail "cannot make the trip's incident folder in ${RECORD%/*}/incidents: nothing changed"
      if ! "${V[@]}" dominfo "$VM_NAME" >/dev/null 2>&1; then
        "${V[@]}" list --all --name >/dev/null 2>&1 || fail "cannot reach libvirt (virsh list): nothing changed"
        "${PY[@]}" vm-copy "$F" --skip "no domain" >/dev/null || true
      elif [ -n "$nocopy" ]; then
        "${PY[@]}" vm-copy "$F" --skip no-copy >/dev/null || true; copied=no-copy
      else
        st="$("${V[@]}" domstate "$VM_NAME" 2>/dev/null | head -1)" || st=""
        [ "$st" = "shut off" ] || fail "$VM_NAME is ${st:-in an unknown state}: stop it first (sudo virsh destroy $VM_NAME; its logs are copied only from a stopped VM) or add --no-copy. Nothing changed"
        # W118.1: libguestfs's appliance brought up to date first (a build takes minutes, only after a package
        # change); when it cannot be, the copy still runs with the one in place, and with none its failure asks below.
        # Triage 1 item 7: the copy holds the appliance's lock shared, so no build swaps it meanwhile; let go before
        # the question, so a build is never held off by an answer that waits
        appl="$R/usr/local/lib/selfhost-box/claude-vm/appliance"
        gf_appliance "$appl" "$SRC/claude-vm-guard.py" "${RECORD%/*}" reset ||
          echo "$NAME: warning: the appliance could not be brought up to date ($GFWHY); the copy goes on with the one in place"
        gf_read_lock "$appl"
        echo "$NAME: copying the VM's logs into ${RECORD%/*}/incidents/$F (read only, a few minutes)"
        rc=0; "${PY[@]}" vm-copy "$F" || rc=$?
        [ -z "$GFLK" ] || exec {GFLK}>&-
        if [ "$rc" = 0 ]; then copied="$F"
        else
          printf '%s' "$NAME: the VM's logs were not all copied (above). go on without the VM's logs? [y/N] "
          ans=""; read -r -t 900 ans || true; echo
          case "$ans" in y|Y|yes|Yes|YES) copied=failed ;; *) fail "nothing changed; sudo claude-vm-guard reset ${how:+$how }--no-copy goes on without them" ;; esac
        fi
      fi
    fi
    if [ "$how" = --rebuild ]; then
      dom=0
      if "${V[@]}" dominfo "$VM_NAME" >/dev/null 2>&1; then
        dom=1 st="$("${V[@]}" domstate "$VM_NAME" 2>/dev/null | head -1)" || st=""
        [ "$st" = "shut off" ] || fail "$VM_NAME is ${st:-in an unknown state}: stop it first (sudo virsh destroy $VM_NAME). Nothing changed"
      else
        "${V[@]}" list --all --name >/dev/null 2>&1 || fail "cannot reach libvirt (virsh list): nothing changed"
      fi
      [ -x "$SRC/install.sh" ] || fail "$SRC/install.sh is missing: nothing changed"
      if [ -e "$VD/disk.qcow2" ]; then
        old="$VD/disk.tripped-$(date -u +%Y%m%dT%H%M%SZ).qcow2"
        mv -n "$VD/disk.qcow2" "$old" && [ ! -e "$VD/disk.qcow2" ] || fail "cannot move $VD/disk.qcow2 aside: nothing else changed"
        echo "$NAME: the old disk is kept as $old (work since the last bundle is only there; delete it once you no longer need it)"
      fi
      [ "$dom" = 0 ] || "${V[@]}" undefine "$VM_NAME" >/dev/null || fail "virsh undefine $VM_NAME failed (its disk is kept aside): run this again"
      # the old VM's armed mark: a guard restarted with no VM reads its state as unknown (counted as running)
      # and, still armed, tripped on the silence before the install began (2026-12-08); the new VM arms it again
      rm -f "$STATE/claude-vm-guard.armed"
    fi
    # the guard stops before the trip is cleared: the old one, its trip held in memory and the file gone, read a
    # VM it could not see (none yet in a rebuild: an unknown state counts as running) as one started past the
    # trip and tripped again (2026-12-08); stopped, the hook refuses any start until it runs again
    systemctl stop claude-vm-guard.service || fail "the guard did not stop (systemctl status claude-vm-guard): the trip stands"
    # the guard stopped: no record write races this one (fixed words and a checked folder name only)
    form="${how#--}"; echo "{\"time\":$(date +%s),\"reset\":\"${form:-plain}\",\"copy\":\"$copied\"}" >>"$RECORD" || true
    logger -t claude-vm-guard "reset ${form:-plain}: the VM logs copy: $copied" || true
    # W195: verify's test trip is nobody's theft: no new sign-in (as trip_steps says); a file that cannot be read keeps it
    test_trip=""; ! grep -q '"kind": *"test"' "$TRIPPED" 2>/dev/null || test_trip=1
    [ -e "$TRIPPED" ] || echo "$NAME: no trip recorded"
    [ ! -e "$TRIPPED" ] || { echo "$NAME: clearing the trip: $(clean <"$TRIPPED")"; rm -f "$TRIPPED"; }
    # the owner's reset takes the VM as it is: its next boot sets the wall and rules later restarts must keep
    rm -f "$STATE/claude-vm-guard.expect" "$TRIPPED.new"
    # healthchecks notifies only on a change: the trips' check marked up again (an alert still queued waits)
    load_conf && trip_url && [ -n "$GUARD_HC_URL" ] && ping_ok "$NAME: reset" || true
    systemctl start claude-vm-guard.service || fail "the guard did not start (systemctl status claude-vm-guard): VM starts are refused until it runs"
    si="$(signin_step)"
    if [ "$how" = --rebuild ]; then
      echo "$NAME: the guard runs again; a new VM through the install now"
      "$SRC/install.sh" || fail "the install stopped (above): run sudo $SRC/install.sh again once fixed"
      echo "$NAME: OK: a new VM; then, as at the first install: the deploy keys it printed on GitHub, claude-vm setup-repos, $si, sudo claude-vm verify, sudo claude-vm enable"
    else
      echo "$NAME: OK: the guard runs again; start the VM with: sudo claude-vm start$([ -n "$test_trip" ] || echo "; then sign in again: $si")"
    fi ;;
  start-vm)
    [ $# = 1 ] || usage
    load_vm_conf || fail "$VMWHY"
    # Checks first: nothing is changed until they pass. The trip before all (a VM that runs does not excuse one)
    how="no trip"
    [ ! -e "$TRIPPED.new" ] || no_start
    [ ! -e "$TRIPPED" ] || { [ "$(trip_kind "$TRIPPED")" = silence ] || no_start; how=silence; }
    st="$(vm_state)"
    if [ "$st" = running ]; then
      [ "$how" = "no trip" ] || fail "$VM_NAME still runs though the guard stopped it: run sudo virsh destroy $VM_NAME, then sudo claude-vm start"
      ! systemctl is-active --quiet claude-vm-guard.service || { echo "$NAME: OK: $VM_NAME already runs under its guard"; exit 0; }
    fi
    for x in "an install:$INSTLOCK" "box-stop:$RUN/box-stop.lock" "a reset's copy of the VM's logs:${RECORD%/*}/incidents/.copy.lock"; do
      rc=0; lock_held "${x#*:}" -x || rc=$?
      [ "$rc" = 1 ] || fail "${x%%:*} runs, or its lock cannot be read: nothing changed. Try again once it ends"
    done
    for x in "$MAINT" "$CHECKVERIFY"; do # as claude-vm-check: 30 min old, or dated ahead, counts as none
      m="$(stat -c %Y "$x" 2>/dev/null)" || continue
      m=$(($(date +%s) - m)); [ "$m" -lt 0 ] || [ "$m" -ge 1800 ] || fail "an install or verify runs ($((m / 60)) min): nothing changed. Try again once it ends, or in 30 minutes"
    done
    case "$st" in
      running) guard_on || fail "$VM_NAME runs but its guard does not start: stop it with sudo virsh destroy $VM_NAME"
        echo "$NAME: OK: $VM_NAME already runs; its guard was down and runs again"; exit 0 ;;
      "shut off" | crashed) ;;
      paused) fail "$VM_NAME is paused: nothing changed. Free disk space on the box (df -h), then sudo virsh resume $VM_NAME" ;;
      *) fail "$VM_NAME is ${st:-in an unknown state}: nothing changed (look: sudo claude-vm status)" ;;
    esac
    if [ "$how" = silence ]; then
      # the guard holds the trip in memory, so it stops first; from here the unit's ExecStopPost starts it again
      # however this ends, and the qemu hook refuses every start without it
      systemctl stop claude-vm-guard.service || { guard_on || true; fail "the guard did not stop: the trip stands, $VM_NAME stays off (systemctl status claude-vm-guard)"; }
      # a worse trip may have come until the stop: read again, now that nobody writes it
      [ ! -e "$TRIPPED.new" ] && [ "$(trip_kind "$TRIPPED")" = silence ] || { guard_on || true; no_start; }
    fi
    echo "{\"time\":$(date +%s),\"start\":\"$how\"}" >>"$RECORD" || true
    logger -t claude-vm-guard "start: $how" || true
    if [ "$how" = silence ]; then
      kept="$STATE/claude-vm-guard.started-$(date -u +%Y%m%dT%H%M%SZ)"
      back() { mv -n "$kept" "$TRIPPED" && [ ! -e "$kept" ] || echo "$NAME: warning: the trip file stays at $kept"; }
      [ ! -e "$kept" ] && mv -n "$TRIPPED" "$kept" && [ ! -e "$TRIPPED" ] || { guard_on || true; fail "the trip file could not be moved: the trip stands, $VM_NAME stays off"; }
      sync "$STATE" || { back; guard_on || true; fail "the disk did not take the change: $VM_NAME stays off"; }
      # before the VM's start: healthchecks tells only a change, so a new trip must find the trips' check up
      load_conf && trip_url && [ -n "$GUARD_HC_URL" ] && ping_ok "$NAME: start after a trip for silence" || true
    fi
    guard_on || { [ "$how" = "no trip" ] || back; fail "the guard does not run: $VM_NAME stays off (systemctl status claude-vm-guard)"; }
    [ ! -e "$TRIPPED" ] && [ ! -e "$TRIPPED.new" ] || no_start "leave $VM_NAME off: the guard tripped again just now"
    echo "$NAME: starting $VM_NAME; waiting for its first report (up to 4 minutes)"
    out="$(timeout 120 virsh -c qemu:///system start "$VM_NAME" 2>&1)" || true
    t0="$(date +%s)" st="$(vm_state)"
    [ "$st" = running ] || [ -e "$TRIPPED" ] || fail "$VM_NAME did not start (it is ${st:-in an unknown state}): $(tail -1 <<<"$out" | clean)"
    for ((i = 0; i < 48; i++)); do
      st="$(vm_state)" # before the trip file, which the guard writes before it stops the VM
      [ ! -e "$TRIPPED" ] && [ ! -e "$TRIPPED.new" ] || no_start "the guard stopped $VM_NAME again, leave it off"
      [ "$st" != "shut off" ] || fail "$VM_NAME went off again without a trip (look: sudo claude-vm-guard incident --since 1)"
      if ! guard_on; then
        timeout 60 virsh -c qemu:///system destroy "$VM_NAME" >/dev/null 2>&1 || fail "the guard stopped working and $VM_NAME runs UNWATCHED: stop it with sudo virsh destroy $VM_NAME"
        fail "the guard stopped working, so $VM_NAME was stopped again (systemctl status claude-vm-guard)"
      fi
      if [ "$st" = running ] && GUARD_LOG="${RECORD%/*}" /usr/bin/python3 -I "$SRC/claude-vm-guard.py" beat-after "$t0"; then
        # once more: a trip during the looks above (guard_on alone sleeps 4 s) is never followed by an OK
        st="$(vm_state)"
        [ ! -e "$TRIPPED" ] && [ ! -e "$TRIPPED.new" ] || no_start "the guard stopped $VM_NAME again, leave it off"
        [ "$st" != running ] || { echo "$NAME: OK: $VM_NAME runs again under its guard (its logs were not copied: they stay on its disk, about 30 days)"; exit 0; }
      fi
      sleep 1
    done
    fail "$VM_NAME is ${st:-in an unknown state} under its guard, but has not reported yet: look in a few minutes with sudo claude-vm status" ;;
  status)
    [ $# = 1 ] || usage
    if [ -e "$TRIPPED" ]; then echo "tripped: $(clean <"$TRIPPED")"; else echo "tripped: no"; fi
    echo "guard: $(systemctl is-active claude-vm-guard.service 2>/dev/null || true)"
    # the older file too: just after a rotation the current one holds only a few lines
    if [ -e "$RECORD" ] || [ -e "$RECORD.1" ]; then cat "$RECORD.1" "$RECORD" 2>/dev/null | tail -n 20 | clean || true
    else echo "no record yet ($RECORD)"; fi
    I="${RECORD%/*}/incidents"
    [ ! -d "$I" ] || echo "incidents: $(find "$I" -mindepth 1 -maxdepth 1 -type d | wc -l) folders, $(du -sm "$I" | cut -f1) MiB ($I)" ;;
  incident)
    load_vm_conf || fail "$VMWHY"
    GUARD_LOG="${RECORD%/*}" GUARD_QEMU_LOG="${GUARD_QEMU_LOG:-$R/var/log/libvirt/qemu/$VM_NAME.log}" VM_NAME="$VM_NAME" \
      exec /usr/bin/python3 -I "$SRC/claude-vm-guard.py" incident "${@:2}" ;;
  maint)
    [ $# = 2 ] || usage
    case "$2" in on) mark "$MAINT" ;; off) rm -f "$MAINT" ;; *) usage ;; esac ;;
  drill) [ $# = 1 ] || usage; mark "$DRILL" ;;
  test) [ $# = 1 ] || usage; mark "$TEST" ;;
  *) usage ;;
esac
