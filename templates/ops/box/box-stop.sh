#!/usr/bin/env bash
# Stops every app on the box safely, then reboots, powers off or only stops (docs/home-server.md
# section 8). Apps: the units joined to selfhost-apps.target; jobs: what their timers start and joined oneshots.
# Exit 75: gave up because something still runs (try later); every abort restarts what it stopped.
set -euo pipefail
NAME=box-stop
. "$(dirname "$(readlink -f "$0")")/box-common.sh"

usage() { echo "usage: sudo box-stop (--reboot | --poweroff | --stop-only) [--wait <min>] [--before-reboot <cmd>] [--dry-run] | --check" >&2; exit 2; }
die() { local c="$1"; shift; echo "box-stop: FAIL: $*"; exit "$c"; }
ACTION="" WAIT_MIN=15 CHECK=0 HOOK=()
while [ $# -gt 0 ]; do
  case "$1" in
    --reboot | --poweroff | --stop-only) [ -z "$ACTION" ] || usage; ACTION="${1#--}"; shift ;;
    --wait) [[ "${2:-}" =~ ^[0-9]+$ ]] || usage; WAIT_MIN="$2"; shift 2 ;;
    --before-reboot) [ -n "${2:-}" ] || usage; read -ra HOOK <<<"$2"; shift 2 ;; # split on spaces, no shell
    --dry-run) DRY=1; shift ;;
    --check) CHECK=1; shift ;;
    *) usage ;;
  esac
done
if [ "$CHECK" = 1 ]; then [ -z "$ACTION" ] || usage; else [ -n "$ACTION" ] || usage; fi
[ ${#HOOK[@]} = 0 ] || [ "$ACTION" = reboot ] || usage
[ "$CHECK" = 1 ] || need_root

members || die 1 "$WHY"
# A unit file an admin added that is neither an app nor a job could be a forgotten app whose job a
# reboot would cut: refuse until it joins the target or is listed as not an app (Q4, fail closed).
# Timers first, and a job's timer is named: the timer joins, not the service it starts.
for f in "$R"/etc/systemd/system/*.timer "$R"/etc/systemd/system/*.service; do
  [ -f "$f" ] && [ ! -L "$f" ] || continue
  u="${f##*/}"
  case "$u" in *@.* | snap.* | reboot-window.* | boot-check.* | trial-deadline.* | selfhost-watchdog.service) continue ;; esac
  in_list "$u" "${MEMBERS[@]}" "${JOBS[@]}" || grep -qxF "$u" "$R/etc/selfhost-box/not-apps" 2>/dev/null && continue
  t="$(systemctl show -p TriggeredBy --value "$u" | grep -oE '[^ ]+\.timer' | head -1)" || true
  die 1 "$u is not in selfhost-apps.target: sudo systemctl enable ${t:-$u} && sudo systemctl add-wants selfhost-apps.target ${t:-$u} (or list it in /etc/selfhost-box/not-apps)"
done
[ "$CHECK" = 0 ] || { echo "box-stop: OK (${#APPS[@]} apps, ${#TIMERS[@]} timers, ${#JOBS[@]} jobs)"; exit 0; }

# apt's timers are stopped and its services waited for like the jobs (Q5), never stopped.
ALL_TIMERS=("${TIMERS[@]}" apt-daily.timer apt-daily-upgrade.timer)
WAIT_FOR=("${JOBS[@]}" apt-daily.service apt-daily-upgrade.service)
list() { if [ $# -gt 0 ]; then echo "$*"; else echo none; fi; }
check_running() {
  local s
  running=()
  for s in "${WAIT_FOR[@]}"; do if is_running "$s"; then running+=("$s"); fi; done
}
check_running
if [ "$DRY" = 1 ]; then
  printf '%s\n' "Dry run: nothing is changed. 1. Would stop the timers: $(list "${ALL_TIMERS[@]}")." \
    "2. Would wait up to $WAIT_MIN min for: $(list "${WAIT_FOR[@]}") (running now: $(list "${running[@]}"))." \
    "3. Would ask before stopping a job still running (never apt). 4. Would stop: $(list "${APPS[@]}")." \
    "5. Would run: $(list "${HOOK[@]}"). 6. Would sync, then: $ACTION."
  exit 0
fi

mkdir -p "$RUN"
exec 9>"$RUN/box-stop.lock"
flock -w 2 9 || die 75 "another box-stop is running" # one run at a time (review finding 11); waits 2 s past a probe's shared hold
STOPPED=()
restore() {
  set +e; trap '' INT TERM HUP
  [ ${#STOPPED[@]} -gt 0 ] || return 0
  if systemctl start "${STOPPED[@]}"; then m="Started again: ${STOPPED[*]}"; else m="box-stop: could not start them: sudo systemctl start ${STOPPED[*]}"; fi
  echo "$m" 2>/dev/null
}
trap '' PIPE # stdout gone (an ssh drop, | head): the next write fails and aborts into restore, which starts the units before it prints
trap '{ echo; echo "Interrupted: nothing was shut down."; } 2>/dev/null || true; exit 130' INT TERM HUP
trap restore EXIT
# Each unit joins STOPPED before its stop: a HUP or TERM during the stop still starts it again.
for t in "${ALL_TIMERS[@]}"; do
  if is_running "$t"; then STOPPED+=("$t"); systemctl stop "$t" || die 1 "cannot stop $t"; fi
done
echo "Stopped the timers (they return at the next boot): $(list "${STOPPED[@]}")"

start="$(date +%s)" last=0
check_running
if [ ${#running[@]} -gt 0 ]; then
  if [ -t 0 ]; then then_what="then asks whether to stop what still runs"; else then_what="then gives up (no terminal to ask on)"; fi
  echo "Jobs are running: waits for them until $(date -d "+$WAIT_MIN min" +%H:%M) at most ($WAIT_MIN min), $then_what"
fi
while [ ${#running[@]} -gt 0 ] && [ $(($(date +%s) - start)) -lt $((WAIT_MIN * 60)) ]; do
  now="$(date +%s)"
  if [ $((now - last)) -ge 60 ]; then echo "Waiting ($((now - start)) s): ${running[*]}" && last="$now"; fi
  sleep 15 &
  wait $! # in the background, so a TERM is handled at once
  check_running
done

# Stopping a job needs a yes (no terminal = no) for exactly the jobs running now; apt never.
ASKED=""
ask_stop() {
  local answer=""
  [ ${#running[@]} -gt 0 ] && [ "${running[*]}" != "$ASKED" ] || return 0
  echo "Still running: ${running[*]}."
  [[ " ${running[*]} " != *" apt-daily"* ]] || die 75 "apt is running: nothing was shut down"
  echo "Stop them now? Their work is redone after the restart. [y/N]"
  if [ -t 0 ]; then read -r answer || answer=""; fi
  [[ "$answer" =~ ^(y|Y|yes|YES)$ ]] || die 75 "jobs still run: nothing was shut down"
  ASKED="${running[*]}"
}
ask_stop
check_running # a job may have started since
ask_stop

for s in "${APPS[@]}"; do
  if is_running "$s"; then echo "Stopping $s"; STOPPED+=("$s"); systemctl stop "$s" || die 1 "cannot stop $s"; fi
done
for s in $ASKED; do echo "Stopping $s" && systemctl stop "$s" || die 1 "cannot stop $s"; done
# The hook runs last (review finding 5): reboot-window checks again and arms a trial kernel there.
if [ ${#HOOK[@]} -gt 0 ]; then
  rc=0
  "${HOOK[@]}" || rc=$?
  [ "$rc" = 0 ] || die "$([ "$rc" = 75 ] && echo 75 || echo 1)" "the check before the reboot said no (exit $rc): nothing was shut down"
fi
sync
if [ "$ACTION" = stop-only ]; then
  echo "box-stop: OK: apps stopped, no reboot. To start them again: sudo systemctl start $(list "${STOPPED[@]}")" 2>/dev/null || true
  STOPPED=()
  exit 0
fi
# The shutdown's TERM (and logind's HUP over ssh) ends it with nothing restored; a TERM or HUP while
# the system is not stopping (an ssh drop, a cancelled shutdown) is ignored: the wait ends in a restore.
trap '[ "$(systemctl is-system-running)" != stopping ] || { trap - EXIT; exit 0; }' TERM HUP
systemctl "$ACTION" || die 1 "systemctl $ACTION failed"
echo "box-stop: $ACTION under way." 2>/dev/null || true # no restore now: the shutdown is under way
end=$(($(date +%s) + 600))
while [ "$(date +%s)" -lt "$end" ]; do sleep 15 & wait $! || true; done
die 1 "the $ACTION did not happen within 10 minutes"
