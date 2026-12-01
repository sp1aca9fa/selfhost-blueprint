#!/usr/bin/env bash
# The morning reboot window (docs/home-server.md section 7; reboot-window.timer, 04:30 to 06:00):
# reboots only when needed and nothing is busy; a new kernel boots once on trial, judged by boot-check.
# --now: no time gate, no missed-day count; --hook <kernel|default|kept:<pid>>: box-stop runs it right
# before the reboot. Exit 0: done or nothing to do; 75: busy; 1: alerted.
set -euo pipefail
NAME=reboot-window
. "$(dirname "$(readlink -f "$0")")/box-common.sh"

usage() { echo "usage: sudo reboot-window [--now] [--wait <min>] [--dry-run] | --check | --snapshot" >&2; exit 2; }
NOW=0 WAIT_MIN=10 MODE=run need="" MID="" OBS_BAD="" NR_SVC="" NR_UNKNOWN="" late="" kb="" kmsg="" obs=""
while [ $# -gt 0 ]; do
  case "$1" in
    --now) NOW=1; shift ;;
    --wait) [[ "${2:-}" =~ ^[0-9]+$ ]] || usage; WAIT_MIN="$2"; shift 2 ;;
    --dry-run) DRY=1; shift ;;
    --check | --snapshot) MODE="${1#--}"; shift ;;
    --hook) [ -n "${2:-}" ] || usage; MODE=hook HOOK_K="$2"; shift 2 ;;
    *) usage ;;
  esac
done
need_root
disarm() { act grub-editenv "$GRUBDIR/grubenv" unset next_entry; act rm -f "$TRIAL"; }

# The hook, after box-stop's last job check (review finding 5): busy again means no reboot; a trial
# is armed only here, with this boot's id (finding 3).
if [ "$MODE" = hook ]; then
  why="$(busy)"
  [ -z "$why" ] || { echo "reboot-window: busy: $why"; exit 75; }
  if [ "$HOOK_K" = default ]; then # a plain reboot boots saved_entry only with no one-shot entry left (G36)
    ne="$(next_entry)" && [ -z "$ne" ] || { echo "reboot-window: FAIL: GRUB's one-shot next_entry is set (${ne:-grubenv unreadable}): no reboot"; exit 1; }
    echo "reboot-window: rebooting (default kernel)"; exit 0
  fi
  if [[ "$HOOK_K" =~ ^kept(:([0-9]+))?$ ]]; then # G36: checked again last; the mark makes it the one of the day
    kp="${BASH_REMATCH[2]}" # the window run whose staged alert this is (re-review 3)
    kernels || { echo "reboot-window: FAIL: $WHY"; exit 1; }
    why="$(kept_blocker)"
    [ -z "$why" ] || { echo "reboot-window: FAIL: no reboot into the kept kernel: $why"; exit 1; }
    mkdir -p "$STATE" && echo "$(date +%F) $(boot_id)" >"$KEPT.new" && mv "$KEPT.new" "$KEPT" ||
      { echo "reboot-window: FAIL: cannot write $KEPT: no reboot"; exit 1; }
    # The window run's own staged alert is queued only now, named with this boot's id and that run's pid
    # (a failed reboot drops it, no other run's), and sent at once, before the reboot; it stays queued if
    # healthchecks does not answer (triage-1 fix 2, re-review 1-3). Never a reboot unsaid.
    [ -n "$kp" ] && mkdir -p "$OUTBOX" && mv "$KEPTMSG/$kp" "$OUTBOX/$(date +%s).$(boot_id).$kp.kept" ||
      { echo "reboot-window: FAIL: cannot queue its alert ($KEPTMSG/${kp:-none}): no reboot"; exit 1; }
    { load_conf >/dev/null && flush; } || echo "reboot-window: its alert stays queued (healthchecks did not answer)"
    echo "reboot-window: rebooting (kept kernel $RUNNING)"; exit 0
  fi
  id="$(entry_id "$HOOK_K")" || { echo "reboot-window: FAIL: no single GRUB entry for kernel $HOOK_K"; exit 1; }
  mkdir -p "$STATE"
  echo "$HOOK_K $id $(boot_id) $(date +%s)" >"$TRIAL"
  grub-reboot "$id"
  [ "$(next_entry)" = "$id" ] || { echo "reboot-window: FAIL: grub-reboot did not set next_entry"; disarm; exit 1; }
  echo "reboot-window: rebooting (trial kernel $HOOK_K)"
  exit 0
fi

# What boot-check compares with: failed units, active apps, the Serve config as JSON bytes (finding 8)
# and the Serve targets that answer now (only those count against a trial kernel); none while an app restarts.
snapshot() {
  local a
  members || return 1
  for a in "${APPS[@]}"; do case "$(systemctl is-active "$a" || true)" in active | inactive | failed | unknown) ;; *) MID="$a" WHY="$a is restarting"; return 1 ;; esac; done
  mkdir -p "$STATE"
  failed_units >"$STATE/failed.new" && tailscale serve status --json >"$STATE/serve.new" ||
    { WHY="cannot take the snapshot (systemctl or tailscale failed)"; return 1; }
  for a in "${APPS[@]}"; do [ "$(systemctl is-active "$a")" != active ] || echo "$a"; done >"$STATE/apps.new"
  for a in $(proxies "$(cat "$STATE/serve.new")"); do ! answers "$a" || echo "$a"; done >"$STATE/targets.new"
  for a in failed apps serve targets; do mv "$STATE/$a.new" "$STATE/$a.snap"; done
}
# A run at or after 06:00 without the needed reboot counts the days since it became due; from the
# third it alerts once a day (W37: alert after 3 missed days). A reboot into the kept kernel leaves
# the new kernel's need due, so the text says the need waited, not that no reboot came (triage-1 fix 4).
missed() {
  local since today days="an unknown number of"
  [ "$NOW" = 0 ] && [ "$(date +%H%M)" -ge 0600 ] || return 0
  today="$(date +%F)"
  since="$(cat "$STATE/due-since" 2>/dev/null || echo "$today")"
  [[ ! "$since" =~ ^[0-9]{4}-[0-9]{2}-[0-9]{2}$ ]] ||
    days=$((($(date -u -d "$today 12:00" +%s) - $(date -u -d "$since 12:00" +%s)) / 86400 + 1)) # UTC: a DST day is 24 h too
  [[ "$days" =~ ^[0-9]+$ ]] && [ "$days" -lt 3 ] || alert_once missed "a needed reboot has waited $days days${need:+ ($need)}: $1"
}
# needrestart (Q1, owner G31): when dpkg changed something since this boot, a service still on old
# libraries (needrestart -b lists it; nothing is restarted one by one) makes a reboot needed (NR_SVC).
# Unknown (boot time or dpkg's status unreadable, needrestart missing, failing or over 5 min, as on a
# hung network mount): NR_UNKNOWN says why.
needrestart_check() {
  local btime m out
  btime="$(awk '/^btime / { print $2 }' "$R/proc/stat" 2>/dev/null || true)" m="$(stat -c %Y "$R/var/lib/dpkg/status" 2>/dev/null || true)"
  [[ "$btime" =~ ^[0-9]+$ && "$m" =~ ^[0-9]+$ ]] || { NR_UNKNOWN="cannot read the boot time or dpkg's status"; return 0; }
  [ "$m" -gt "$btime" ] || return 0
  command -v needrestart >/dev/null || { NR_UNKNOWN="needrestart is not installed"; return 0; }
  out="$(timeout -k 30 300 needrestart -b -r l)" || { NR_UNKNOWN="needrestart -b failed or ran over 5 min"; return 0; }
  NR_SVC="$(sed -n 's/^NEEDRESTART-SVC: //p' <<<"$out" | paste -sd' ')"
}

load_conf || exit 1
OBS="${BOX_WINDOW_DRY_RUN-0}" # 1: only report (the first week, G31); 0 or no line: reboot; empty fails closed. Only the owner changes it.
[[ "$OBS" =~ ^[01]$ ]] || OBS_BAD="BOX_WINDOW_DRY_RUN=$OBS in $CONF is neither 0 (reboots) nor 1 (only reports): no reboot"
if [ "$MODE" = check ]; then
  [ -z "$OBS_BAD" ] || { echo "reboot-window: FAIL: $OBS_BAD"; exit 1; }
  command -v needrestart >/dev/null || { echo "reboot-window: FAIL: needrestart is not installed (sudo apt install needrestart)"; exit 1; }
  out="$(box-stop --check)" || { echo "reboot-window: FAIL: $out"; exit 1; }
  kernels || { echo "reboot-window: FAIL: $WHY"; exit 1; }
  why="$(trial_blocker "$RUNNING")"
  [ -z "$why" ] || { echo "reboot-window: FAIL: no trial kernel possible: $why"; exit 1; }
  hc_log "check" || exit 1
  echo "reboot-window: OK" && exit 0
fi
if [ "$MODE" = snapshot ]; then snapshot || { echo "reboot-window: FAIL: $WHY"; exit 1; }; echo "reboot-window: OK: snapshot taken"; exit 0; fi
hm="$(date +%H%M)"
[ "$NOW" = 1 ] || { [ "$hm" -ge 0430 ] && [ "$hm" -le 0614 ]; } || { echo "reboot-window: nothing to do (outside the window)"; exit 0; }
[ "$DRY" = 1 ] || flush || echo "reboot-window: queued alerts not sent yet"
[ -z "$OBS_BAD" ] || { alert_once conf "$OBS_BAD"; exit 1; }
out="$(box-stop --check)" || { alert_once selfcheck "cannot stop the apps safely, no reboot: ${out#box-stop: FAIL: }"; exit 1; }
kernels || { alert_once kernels "$WHY"; exit 1; }

# A trial file is judged only by boot-check; one armed in this boot never rebooted: disarm it.
if [ -f "$TRIAL" ]; then
  read -r tk _ tb _ <"$TRIAL" || true
  if [ "${tb:-}" = "$(boot_id)" ]; then echo "reboot-window: the trial of kernel $tk never rebooted: disarmed"; disarm; else
    echo "reboot-window: busy: boot-check has not judged the trial of kernel ${tk:-unknown} yet"
    missed "boot-check has not judged the trial"
    exit 75
  fi
fi
# boot-check copies the snapshot first thing on each boot; until it has (/run is cleared at boot),
# a new snapshot here would hide an app that did not come back (review round 3, re-review 1).
# Up over 30 min and still no copy: boot-check never ran on this boot (re-review 2): alert, no reboot.
if [ "$DRY" != 1 ] && [ ! -d "$RUN/judge" ]; then
  bt="$(awk '/^btime / { print $2 }' "$R/proc/stat" 2>/dev/null || true)"
  if [[ "$bt" =~ ^[0-9]+$ ]] && [ $(($(date +%s) - bt)) -gt 1800 ]; then
    alert_once judge "boot-check has not copied its snapshot on this boot (not run, or failed: journalctl -u boot-check): no snapshot, no reboot"; exit 1
  fi
  echo "reboot-window: busy: boot-check has not started on this boot"; missed "boot-check has not run since the boot"; exit 75
fi
# Not on a kernel marked bad: boot-check then compares with the state from before its trial.
[ "$DRY" = 1 ] || is_bad "$RUNNING" || snapshot || [ -n "$MID" ] || { alert_once snapshot "$WHY"; exit 1; }

# Reboot needed (minipc plan, policy items 2 and 5, G31): a service runs old libraries, a package
# asks, a newer kernel is installed (seen also after a power cut cleared /run), or the running kernel
# is marked bad; the last found names the need. An unknown needrestart alerts, no reboot for it.
needrestart_check
[ -z "$NR_UNKNOWN" ] || alert_once needrestart "cannot tell whether services run old libraries ($NR_UNKNOWN): no reboot for them"
[ -z "$NR_SVC" ] || need="services run old libraries: $NR_SVC"
[ ! -e "$R/run/reboot-required" ] || need="a package asked for a reboot"
[ "$NEWEST" = "$RUNNING" ] || need="kernel $NEWEST is installed, $RUNNING runs"
! is_bad "$RUNNING" || need="the running kernel $RUNNING is marked bad"
if [ -z "$need" ]; then
  [ -z "$NR_UNKNOWN" ] || exit 1 # unknown is not "nothing to do": no ping, the missed days kept
  [ "$DRY" = 1 ] || rm -f "$STATE/due-since"
  ping_ok "nothing to do (kernel $RUNNING)"
  echo "reboot-window: nothing to do"
  exit 0
fi
[ "$DRY" = 1 ] || [ -f "$STATE/due-since" ] || date +%F >"$STATE/due-since"
[ -z "$MID" ] || { echo "reboot-window: busy: $MID is restarting, no snapshot to judge by"; missed "$MID was restarting"; exit 75; }

# Running a kernel marked bad, or newest already GRUB's default: a plain reboot (to the committed one).
# Else a trial, only when safe (Q3), armed by 05:30 for the verdict (finding 4). A trial that cannot
# run (G36): services on old libraries reboot into the kept kernel (that need clears with the reboot,
# so it cannot loop), never for a block in GRUB itself; else no reboot: a daily alert, or a later run.
if { is_bad "$RUNNING" && [ -n "$COMMITTED" ] && [ "$COMMITTED" != "$RUNNING" ]; } ||
  { [ -n "$SAVED" ] && [ "$(entry_id "$NEWEST" || true)" = "$SAVED" ]; }; then
  target=default what="default kernel ${COMMITTED:-$NEWEST}"
  grep -qF 'set default="${saved_entry}"' "$GRUBDIR/grub.cfg" || { alert_once default "a reboot is needed ($need) but grub.cfg does not boot saved_entry (GRUB_DEFAULT is not saved): no reboot"; exit 1; }
  ne="$(next_entry)" && [ -z "$ne" ] || { alert_once default "a reboot is needed ($need) but GRUB's one-shot next_entry is set (${ne:-grubenv unreadable}): no reboot"; exit 1; }
else
  target="$NEWEST" what="trial kernel $NEWEST" gb="$(grub_blocker "$NEWEST")"
  why="${gb:-$(box_blocker)}"
  [ -n "$why" ] || [ "$NOW" = 1 ] || [ "$hm" -le 0530 ] || late="too late for a trial today (after 05:30)"
  if [ -n "$why$late" ] && [ -n "$NR_SVC" ] && [ -z "$gb" ]; then kb="$(kept_blocker)"; [ -n "$kb" ] || target=kept; fi
  if [ "$target" = kept ]; then # the reboot itself is alerted by the hook, once it is sure (triage-1 fix 2)
    what="kept kernel $RUNNING"
    [ "$OBS" != 1 ] || obs="; would reboot into the kept kernel $RUNNING" # observe mode says its plan (re-review 4)
    [ -n "$late" ] || alert_once trial "a reboot is needed ($need) but kernel $NEWEST cannot be tried: $why$obs."
    need="services run old libraries: $NR_SVC; kernel $NEWEST waits: ${why:-$late}"
    kmsg="rebooting into the kept kernel $RUNNING for the services on old libraries: $NR_SVC; kernel $NEWEST waits: ${why:-$late}"
  else
    [ -z "$why" ] || { alert_once trial "a reboot is needed ($need) but kernel $NEWEST cannot be tried: $why. No reboot${kb:+ (none into the kept kernel: $kb)}${NR_SVC:+; services also run old libraries: $NR_SVC}."; exit 1; }
    [ -z "$late" ] || { echo "reboot-window: busy: $late"; missed "too late for a trial${kb:+; none into the kept kernel: $kb}"; exit 75; }
  fi
fi
why="$(busy)"
[ -z "$why" ] || { echo "reboot-window: busy: $why"; missed "$why"; exit 75; }
if [ "$DRY" = 1 ] || [ "$OBS" = 1 ]; then
  echo "reboot-window: would reboot ($what): $need"
  [ "$DRY" = 1 ] || missed "observe mode (BOX_WINDOW_DRY_RUN=1): would reboot ($what)" # no ping: a reboot is due
  exit 0
fi

hk="$target" # a kept reboot's alert is staged per run ($KEPTMSG/<pid>; re-review 3), named to its hook
[ -z "$kmsg" ] || { hk="kept:$$"; mkdir -p "$KEPTMSG" && printf '%s: %s\n' "$NAME" "$kmsg" >"$KEPTMSG/$$"; } ||
  { alert_once kept "cannot write in $KEPTMSG: no reboot into the kept kernel"; exit 1; }
echo "reboot-window: reboot needed ($need): stopping the apps"
rc=0
box-stop --reboot --wait "$WAIT_MIN" --before-reboot "reboot-window --hook $hk" 2>&1 | tee "$STATE/last-stop.log" || rc="${PIPESTATUS[0]}"
[ "$rc" != 0 ] || exit 0
rm -f "$KEPTMSG/$$" "$OUTBOX"/*."$(boot_id).$$".kept # no reboot: this run's staged or unsent kept alert would be untrue
[ ! -f "$TRIAL" ] || [ "$(cut -d' ' -f3 "$TRIAL")" != "$(boot_id)" ] || disarm
why="$(grep -F 'reboot-window: FAIL:' "$STATE/last-stop.log" | tail -1)" || # the hook's reason first, else box-stop's
  why="$(grep -F 'FAIL:' "$STATE/last-stop.log" | tail -1)" || why="box-stop exit $rc" # not the restart line after it
[ "$rc" != 75 ] || { echo "reboot-window: busy: box-stop gave up"; missed "$why"; exit 75; }
alert "the reboot ($what) failed: $why"
exit 1
