#!/usr/bin/env bash
# wifi-watchdog: brings the box back when its router stops answering (A75 plan section 10; docs/home-server.md
# section 10). Root; wifi-watchdog.timer runs it every 30 s.
#   (none)   one probe: the default gateway answers ping, or the time it has not is counted on the uptime
#            clock (a clock jump cannot shorten it). Down WIFI_RESTART_MIN: the Wi-Fi restarted, at most once
#            per 10 min. Down WIFI_REBOOT_MIN: a reboot through box-stop, only when nothing is busy, and with
#            a backoff kept on disk: the first at once, the second 1 h after it, then one per 24 h at most,
#            until the router answers again (a dead router must not reboot the box all trip).
#   --check [<conf>]  install: the thresholds in <conf> (default claude-vm.conf; a first install passes the
#            conf it is about to write), one Wi-Fi interface, managed by exactly one of NetworkManager and
#            networkd, and the router answering now (exit 0, else 1 with the reason)
#   --test   claude-vm wifi-test: one restart now, then the seconds until the router answers (journal)
#   --hook   box-stop's last step before the reboot: reboot-window's own check (busy, GRUB's one-shot
#            entry), then the count written and the alert queued; a count that cannot be written stops it
# Never during the router's nightly 03:30-03:32 power cycle by construction: both thresholds are 7 min or
# more (claude-vm.conf; checked here). Exits 0, or 1 on a FAIL (the unit takes 1 as success: boot-check
# reads a unit failing after a reboot as the kernel's fault).
set -Eeuo pipefail
NAME=wifi-watchdog
trap 'echo "$NAME: FAIL: unexpected error (line $LINENO)"; exit 1' ERR
SRC="$(dirname "$(readlink -f "$0")")"
if [ -f "$SRC/../box/box-common.sh" ]; then . "$SRC/../box/box-common.sh"; else . "$SRC/../box-common.sh"; fi
. "$SRC/claude-vm-common.sh"
DOWN="$RUN/wifi-watchdog.down" RESTARTED="$RUN/wifi-watchdog.restart" HOLD="$RUN/wifi-watchdog.hold"
LASTRUN="$RUN/wifi-watchdog.last" HOURLY="$RUN/wifi-watchdog.hourly" COUNT="$STATE/wifi-watchdog.state"

usage() { echo "usage: sudo wifi-watchdog [--check [<conf>] | --test | --hook]" >&2; exit 2; }
fail() { echo "$NAME: FAIL: $*"; exit 1; }
say() { logger -t wifi-watchdog -- "$*" 2>/dev/null || true; echo "$NAME: $*"; }
uptime_s() { local u; read -r u _ <"$R/proc/uptime" && [[ "${u%%.*}" =~ ^[0-9]+$ ]] && echo "${u%%.*}"; }
num() { [[ "${1:-}" =~ ^[0-9]{1,12}$ ]]; }
mins() { echo "$((($1 + 30) / 60)) min"; }

# The thresholds: 7 to 60 min for the restart, a reboot at least 5 min after it and within 4 h.
wifi_conf() {
  [ -r "$VMCONF" ] || { WHY="cannot read $VMCONF"; return 1; }
  . "$VMCONF"
  num "${WIFI_RESTART_MIN:-}" && num "${WIFI_REBOOT_MIN:-}" || { WHY="WIFI_RESTART_MIN and WIFI_REBOOT_MIN in $VMCONF must be numbers"; return 1; }
  RMIN=$((10#$WIFI_RESTART_MIN)) BMIN=$((10#$WIFI_REBOOT_MIN))
  [ "$RMIN" -ge 7 ] && [ "$RMIN" -le 60 ] || { WHY="WIFI_RESTART_MIN=$RMIN: 7 to 60 (the router's nightly power cycle takes up to 6 min)"; return 1; }
  [ "$BMIN" -ge $((RMIN + 5)) ] && [ "$BMIN" -le 240 ] || { WHY="WIFI_REBOOT_MIN=$BMIN: from WIFI_RESTART_MIN plus 5 to 240"; return 1; }
}

# The Wi-Fi interface (one only) and who manages it, found on every use (plan section 10: netplan's networkd
# or NetworkManager, unverified on the box): IF and HOW, else WHY. Both or neither is refused, never guessed.
method() {
  local d n=0 nm=0 nd=0 st
  IF="" HOW=""
  for d in "$R"/sys/class/net/*; do
    [ -e "$d/phy80211" ] || [ -d "$d/wireless" ] || continue
    n=$((n + 1)) IF="${d##*/}"
  done
  [ "$n" = 1 ] || { WHY="$n Wi-Fi interfaces found (one expected)"; return 1; }
  [[ "$IF" =~ ^[A-Za-z0-9_.-]{1,15}$ ]] || { WHY="the Wi-Fi interface name '$IF' is not usable"; return 1; }
  if [ "$(systemctl is-active NetworkManager 2>/dev/null)" = active ]; then
    st="$(nmcli -t -f DEVICE,STATE device 2>/dev/null | awk -F: -v i="$IF" '$1 == i { print $2 }')" || st=""
    [ -z "$st" ] || [ "$st" = unmanaged ] || nm=1
  fi
  if [ "$(systemctl is-active systemd-networkd 2>/dev/null)" = active ] &&
    [ "$(systemctl show -p LoadState --value "netplan-wpa-$IF.service" 2>/dev/null)" = loaded ]; then
    st="$(networkctl list --no-pager --no-legend "$IF" 2>/dev/null | awk '{ print $NF }')" || st=""
    [ -z "$st" ] || [ "$st" = unmanaged ] || nd=1
  fi
  case "$nm$nd" in
    10) HOW=NetworkManager ;;
    01) HOW=networkd ;;
    11) WHY="both NetworkManager and networkd manage $IF: no single way to restart the Wi-Fi"; return 1 ;;
    *) WHY="neither NetworkManager nor networkd (netplan-wpa-$IF.service) manages $IF: no way to restart the Wi-Fi"; return 1 ;;
  esac
}
restart_wifi() {
  case "$HOW" in
    NetworkManager) timeout 60 nmcli radio wifi off && sleep 2 && timeout 60 nmcli radio wifi on ;;
    networkd) timeout 60 systemctl restart "netplan-wpa-$IF.service" && timeout 60 networkctl reconfigure "$IF" ;;
  esac
}

# The router: the default route's gateway answering ping (3 tries, 2 s each); no default route is down.
GW=""
router_up() {
  GW="$(ip -4 route show default 2>/dev/null | sed -nE 's/^default via ([0-9.]+) .*/\1/p' | head -1)" || GW=""
  valid_ip4 "$GW" || { GW=""; return 1; }
  ping -n -q -c 3 -W 2 "$GW" >/dev/null 2>&1
}

# Reboots since the router last answered: COUNT holds "count=<n> last=<epoch>". Prints why the next one
# must wait, or nothing. An unreadable file counts as the longest wait from its file time; a clock before
# the last reboot waits too (never a reboot on a guess).
backoff() {
  local c l gap now
  [ -e "$COUNT" ] || return 0
  if [[ "$(head -c 100 "$COUNT" 2>/dev/null)" =~ ^count=([0-9]{1,6})\ last=([0-9]{1,12})$ ]]; then
    c=$((10#${BASH_REMATCH[1]})) l=$((10#${BASH_REMATCH[2]}))
  else
    c=2 l="$(stat -c %Y "$COUNT" 2>/dev/null)" || l=""
    num "$l" || { echo "$COUNT is unreadable and has no file time"; return 0; }
  fi
  [ "$c" -gt 0 ] || return 0
  now="$(date +%s)"
  [ "$now" -ge "$l" ] || { echo "the clock is before the last watchdog reboot ($(date -d "@$l" '+%F %T'))"; return 0; }
  gap=3600 && [ "$c" -lt 2 ] || gap=86400
  [ $((now - l)) -ge "$gap" ] || echo "reboot $((c + 1)) in a row waits until $(date -d "@$((l + gap))" '+%F %T')"
}
# What holds a reboot now (box-stop refuses on its own too, exit 75): a trial kernel, apt or a backup pull,
# an app job running (never cut: a half-written trade or backup costs more than minutes offline), the box's
# own reboot window or boot check.
holder() {
  local j w
  [ ! -e "$TRIAL" ] || { echo "a trial kernel waits for boot-check"; return 0; }
  w="$(busy)"
  [ -z "$w" ] || { echo "$w"; return 0; }
  members || { echo "the apps are unknown: $WHY"; return 0; }
  for j in "${JOBS[@]}" reboot-window.service boot-check.service; do is_running "$j" && { echo "$j is running"; return 0; }; done
  return 0
}
hold() {
  [ "$(cat "$HOLD" 2>/dev/null)" = "$1" ] || say "no reboot yet: $1"
  printf '%s\n' "$1" >"$HOLD"
}

reboot_now() { # <down s>
  local w out rc=0
  w="$(backoff)"
  [ -z "$w" ] || { [[ "$w" != "the clock"* && "$w" != *unreadable* ]] || alert_once wifi-backoff "the router has not answered for $(mins "$1"); no reboot: $w"; hold "$w"; return 0; }
  w="$(holder)"
  [ -z "$w" ] || { hold "$w"; return 0; }
  say "the router has not answered for $(mins "$1"): rebooting through box-stop"
  out="$(box-stop --reboot --wait 0 --before-reboot "wifi-watchdog --hook" 2>&1)" || rc=$?
  # Back here only when no reboot is under way (box-stop waits for the shutdown's TERM).
  if [ "$rc" = 75 ]; then hold "box-stop: $(grep -F 'FAIL:' <<<"$out" | tail -1 | sed 's/.*FAIL: //')"
  else alert_once wifi-reboot "the router has not answered for $(mins "$1"); box-stop did not reboot (exit $rc): $(tail -1 <<<"$out")"; fi
}

# --- box-stop's hook ---
hook() {
  local c=0 since up d=""
  reboot-window --hook default || exit $?
  if [ -e "$COUNT" ]; then
    if [[ "$(head -c 100 "$COUNT" 2>/dev/null)" =~ ^count=([0-9]{1,6})\  ]]; then c=$((10#${BASH_REMATCH[1]})); else c=2; fi
  fi
  mkdir -p "$STATE" && printf 'count=%s last=%s\n' $((c + 1)) "$(date +%s)" >"$COUNT.new" && mv -f "$COUNT.new" "$COUNT" ||
    fail "cannot write $COUNT: no reboot (the backoff needs it)"
  since="$(cat "$DOWN" 2>/dev/null)" || since=""
  up="$(uptime_s)" || up=""
  ! num "$since" || ! num "$up" || d=" for $(mins $((up - since)))"
  alert "the router has not answered$d: watchdog reboot $((c + 1)) in a row (the next waits $([ "$c" = 0 ] && echo 1 h || echo 24 h))"
  exit 0
}

# --- one probe (the timer) ---
run() {
  local up since d n=0 c=0 x st w
  up="$(uptime_s)" || fail "cannot read $R/proc/uptime"
  if router_up; then
    since="$(cat "$DOWN" 2>/dev/null)" || since=""
    read -r x n 2>/dev/null <"$RESTARTED" || n=0
    num "$n" || n=0
    if [ -e "$COUNT" ]; then
      [[ "$(head -c 100 "$COUNT" 2>/dev/null)" =~ ^count=([0-9]{1,6})\  ]] && c=$((10#${BASH_REMATCH[1]})) || c=1
    fi
    if num "$since" || [ "$c" -gt 0 ]; then
      d="" && ! num "$since" || d=" after $(mins $((up - since)))"
      if [ "$n" -gt 0 ] || [ "$c" -gt 0 ]; then
        alert "the router $GW answers again$d (Wi-Fi restarts: $n; watchdog reboots in a row: $c, count reset)"
      else
        say "the router $GW answers again$d"
      fi
    fi
    rm -f "$DOWN" "$RESTARTED" "$HOLD" "$COUNT"
    [ -z "$(ls -A "$OUTBOX" 2>/dev/null)" ] || flush || true
    # Hourly while up: the restart method still found (said aloud now, not first in an outage), and the
    # check's own timer alive (each watches the other).
    x="$(cat "$HOURLY" 2>/dev/null)" || x=""
    if ! num "$x" || [ $((up - x)) -ge 3600 ]; then
      echo "$up" >"$HOURLY"
      method || alert_once wifi-method "$WHY"
      if [ "$up" -ge 600 ] && [ "$(systemctl is-enabled claude-vm-check.timer 2>/dev/null)" = enabled ]; then
        st="$(head -c 20 "$RUN/claude-vm-check.last" 2>/dev/null)" || st=""
        if ! num "$st" || [ $(($(date +%s) - st)) -gt 300 ]; then
          w="never since boot" && ! num "$st" || w="$(date -d "@$st" '+%F %T')"
          alert_once claude-vm-check-stale "claude-vm-check has not finished a run in 5 min (last: $w)"
        fi
      fi
    fi
    return 0
  fi
  if ! num "$(cat "$DOWN" 2>/dev/null)"; then
    echo "$up" >"$DOWN"
    say "the router (${GW:-no default route}) does not answer"
  fi
  since="$(<"$DOWN")"
  d=$((up - since))
  [ "$d" -ge $((RMIN * 60)) ] || return 0
  if [ "$d" -ge $((BMIN * 60)) ]; then reboot_now "$d"; fi
  # Held or not due yet: the Wi-Fi restarted, once per 10 min. The first restart of an outage is alerted
  # (queued until the router answers), later ones logged; the recovery alert counts them.
  read -r x n 2>/dev/null <"$RESTARTED" || { x="" n=0; }
  num "$n" || n=0
  ! num "$x" || [ $((up - x)) -ge 600 ] || return 0
  if ! method; then alert_once wifi-method "the router has not answered for $(mins "$d"), no Wi-Fi restart: $WHY"; return 0; fi
  n=$((n + 1))
  echo "$up $n" >"$RESTARTED"
  if restart_wifi; then
    w="the router has not answered for $(mins "$d"): Wi-Fi restarted ($HOW, $IF; restart $n of this outage)"
    if [ "$n" = 1 ]; then say "$w"; alert "$w"; else say "$w"; fi
  else
    alert_once wifi-restart "the router has not answered for $(mins "$d"): the Wi-Fi restart failed ($HOW, $IF)"
  fi
}

case "$#:${1:-}" in
  0: | 1:--check | 1:--test | 1:--hook) ;;
  2:--check) [ -f "$2" ] || usage; VMCONF="$2" ;;
  *) usage ;;
esac
need_root
load_conf || exit 1
wifi_conf || { [ "${1:-}" = --check ] || alert_once wifi-conf "$WHY"; fail "$WHY"; }
[ "${1:-}" = --check ] || mkdir -p "$RUN" # --check writes nothing (install runs it before any change)
case "${1:-}" in
  --hook) hook ;;
  --check)
    method || fail "$WHY"
    router_up || fail "the router (${GW:-no default route}) does not answer ping now"
    echo "$NAME: OK: $IF by $HOW; the router $GW answers" ;;
  --test)
    exec 9>"$RUN/wifi-watchdog.lock"
    flock -w 60 9 || fail "another wifi-watchdog run held its lock for 60 s"
    method || fail "$WHY"
    t0="$(date +%s)"
    say "wifi restart: testing ($HOW, $IF)"
    restart_wifi || { say "wifi restart: FAIL: the restart command failed ($HOW, $IF)"; exit 1; }
    while [ $(($(date +%s) - t0)) -le 120 ]; do
      if router_up; then say "wifi restart: back after $(($(date +%s) - t0)) s"; exit 0; fi
      sleep 1
    done
    say "wifi restart: FAIL: the router did not answer within 120 s"
    exit 1 ;;
  "")
    exec 9>"$RUN/wifi-watchdog.lock"
    flock -n 9 || exit 0
    run
    date +%s >"$LASTRUN" ;;
esac
