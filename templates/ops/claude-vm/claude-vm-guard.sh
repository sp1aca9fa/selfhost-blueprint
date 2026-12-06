#!/usr/bin/env bash
# claude-vm-guard (G52 parts 3 and 4; docs/home-server.md section 10): the box's guard over Claude's VM.
#   run               the daemon (claude-vm-guard.service): claude-vm-guard.py with the checked conf
#   alert <key|-|+> <text>  one alert: '-' at once (a trip), a key at most once a day (box-common's queue),
#                     '+' a log line only (verify's test trip: proves the URL, changes no check state);
#                     the trips go to GUARD_HC_URL when set (a check of their own, so a weak alert that left
#                     the VM's check down does not swallow the trip's notice), else VM_HC_URL, else the box's
#   reset             after a trip, once the owner signed out of all devices at claude.ai: clears the trip,
#                     marks the trips' check up again (else the next trip would not notify), restarts the
#                     guard; the VM starts again with `sudo virsh start <vm>`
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
usage() { echo "usage: sudo claude-vm-guard run | alert <key|-|+> <text> | reset | status | maint on|off | drill | test" >&2; exit 2; }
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

[ $# -ge 1 ] || usage
need_root
case "$1" in
  run)
    [ $# = 1 ] || usage
    load_vm_conf || fail "$VMWHY"
    export VM_NAME VM_IP ALLOW_DOMAINS GUARD_ACT GUARD_RUN="$RUN" GUARD_STATE="$STATE" GUARD_LOG="${RECORD%/*}" GUARD_ALERT="$(readlink -f "$0")"
    exec /usr/bin/python3 -I "$SRC/claude-vm-guard.py" run ;;
  alert)
    [ $# = 3 ] || usage
    load_conf || exit 1
    trip_url
    [ "$2" = - ] || [ "$2" = + ] || { BOX_HC_UPDATES_URL="$BOXURL" OUTBOX="$BOXOUT"; [ -z "$VMURL" ] || BOX_HC_UPDATES_URL="$VMURL" OUTBOX="$STATE/claude-vm-alerts-pending"; }
    case "$2" in -) alert "$3" ;; +) echo "$NAME: $3"; [ "$DRY" = 1 ] || hc_log "$NAME: $3" ;; *) alert_once "guard-$2" "$3" ;; esac ;;
  reset)
    [ $# = 1 ] || usage
    load_vm_conf || fail "$VMWHY"
    [ -e "$TRIPPED" ] || echo "$NAME: no trip recorded"
    [ ! -e "$TRIPPED" ] || { echo "$NAME: clearing the trip: $(clean <"$TRIPPED")"; rm -f "$TRIPPED"; }
    # the owner's reset takes the VM as it is: its next boot sets the wall and rules later restarts must keep
    rm -f "$STATE/claude-vm-guard.expect"
    # healthchecks notifies only on a change: the trips' check marked up again (an alert still queued waits)
    load_conf && trip_url && [ -n "$GUARD_HC_URL" ] && ping_ok "$NAME: reset" || true
    systemctl restart claude-vm-guard.service || fail "the guard did not restart (systemctl status claude-vm-guard)"
    echo "$NAME: OK: the guard runs again; start the VM with: sudo virsh start $VM_NAME" ;;
  status)
    [ $# = 1 ] || usage
    if [ -e "$TRIPPED" ]; then echo "tripped: $(clean <"$TRIPPED")"; else echo "tripped: no"; fi
    echo "guard: $(systemctl is-active claude-vm-guard.service 2>/dev/null || true)"
    # the older file too: just after a rotation the current one holds only a few lines
    if [ -e "$RECORD" ] || [ -e "$RECORD.1" ]; then cat "$RECORD.1" "$RECORD" 2>/dev/null | tail -n 20 | clean || true
    else echo "no record yet ($RECORD)"; fi ;;
  maint)
    [ $# = 2 ] || usage
    case "$2" in on) mark "$MAINT" ;; off) rm -f "$MAINT" ;; *) usage ;; esac ;;
  drill) [ $# = 1 ] || usage; mark "$DRILL" ;;
  test) [ $# = 1 ] || usage; mark "$TEST" ;;
  *) usage ;;
esac
