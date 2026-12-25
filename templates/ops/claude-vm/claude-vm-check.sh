#!/usr/bin/env bash
# claude-vm-check: the host's watch over Claude's VM (A75 plan sections 1, 2, 6, 8, 10-12). Root;
# claude-vm-check.timer runs it every minute. Alerts go through box-common (healthchecks /fail; most at most
# once a day per kind). It pings success only to VM_HC_URL, a check of its own (fix 2 item 5): after an
# hourly run (step 4) in which nothing alerted, not even an alert already sent today, and with no alert
# queued, so a VM problem fixed lets that check go up and its next alert is seen; that check's period is 1 h.
# The box's check never gets a success ping from here (it would hide a dead reboot window). Each run:
#  1. The host wall: `claude-vm-wall verify`; a miss reloads it and alerts, and keeps the reload time for
#     verify's 90 s drill; a reload that fails stops the VM (virsh destroy: fail closed). Skipped while the
#     VM is not running (the libvirt hook loads the wall as it starts) and while verify tests the guest wall
#     alone (its pause file, 5 min at most). An unknown VM state counts as running.
#  2. The router's public address, every 10 min: a valid new one goes to `claude-vm-wall set-wan`; unknown
#     keeps the last (never emptied) and alerts after an hour.
#  3. The VM: qemu OOM-killed (machine.slice's memory.events oom_kill rose) with the VM down: one virsh start
#     per 24 h and an alert; a second within 24 h only alerts. An unreadable counter alerts and never starts
#     anything. Down 3 min otherwise (after the first 5 min of a boot): an alert. A last `claude-vm signin` left
#     unfinished over 10 min (section 7): an alert.
#  4. Hourly, from 10 min after a boot (so the first is the quick check after a boot, plan section 12):
#     with the VM running, its own wall listed (`claude-vm guest-wall`), held while claude-vm verify runs
#     (its mark under 30 min old) and in the VM's first 5 min, then checked by the first run after;
#     once `claude-vm enable` ran, `claude-vm status` (sign-in or token, each unit active) and each unit's
#     NRestarts (up 3 or more since the last hourly sample alerts); a restart of the VM its updates wait for (an
#     alert, again after 7 days); the bundles (newest over 36 h old, or
#     the last run's FAIL, a branch it skipped); the other timers' last runs (wifi-watchdog 5 min,
#     backups-check and cloud-rules-check 26 h); the phone sessions off for 2 h, no install or verify at work.
#  5. Once per boot, 10 min after it, with the VM running: `claude-vm wall-check` (the walls from inside).
#  6. The branch sync (W111): its status files, the timer and the PC's contact (section 6 below).
#  0. With PUSHGATE=on (W99), first, every minute: the push gate's Serve state and its check-state file
#     (claude-push-box.sh pg_watch), whatever the VM does.
# Exits 0, or 1 when it cannot run at all (the unit takes 1 as success: boot-check reads a unit failing
# after a reboot as the kernel's fault). A finished run writes its time to claude-vm-check.last in /run/selfhost-box,
# which wifi-watchdog watches.
set -Eeuo pipefail
NAME=claude-vm-check
trap 'echo "$NAME: FAIL: unexpected error (line $LINENO)"; exit 1' ERR
SRC="$(dirname "$(readlink -f "$0")")"
[ $# = 0 ] || { echo "usage: sudo claude-vm-check (no arguments; the timer runs it every minute)" >&2; exit 2; }
if [ -f "$SRC/../box/box-common.sh" ]; then . "$SRC/../box/box-common.sh"; else . "$SRC/../box-common.sh"; fi
. "$SRC/claude-vm-common.sh"
. "$SRC/claude-push-box.sh"
P="$RUN/claude-vm-check" V=(virsh -c qemu:///system)
EVENTS="$R/sys/fs/cgroup/machine.slice/memory.events" BUNDLES="$STATE/claude-vm-bundles"
FIRST="$STATE/claude-vm-check.first" OOMSTART="$STATE/claude-vm-check.oom-start" NRS="$STATE/claude-vm-check.nrestarts"
num() { [[ "${1:-}" =~ ^[0-9]{1,12}$ ]]; }
val() { local v; v="$(head -c 40 "$1" 2>/dev/null)" && num "$v" && echo "$v"; } # a number file, else fails
put() { printf '%s\n' "$2" >"$1.new" && mv -f "$1.new" "$1"; }
ago() { echo "$((($1 + 30) / 60)) min"; }
last_line() { grep -v '^[[:space:]]*$' <<<"$1" | tail -1 | head -c 300; }

need_root
load_conf || exit 1
mkdir -p "$RUN" "$STATE"
exec 9>"$P.lock"
flock -n 9 || exit 0
load_vm_conf || { alert_once vm-conf "$VMWHY: the VM is unchecked"; exit 1; }
# VM_HC_URL (optional, fix 1b item 19): the VM's alerts go to a check of their own, so one stuck VM alert
# does not hold the box's check down; their queue apart from the box's, so each goes where it was meant.
[ -z "$VM_HC_URL" ] || BOX_HC_UPDATES_URL="$VM_HC_URL" OUTBOX="$STATE/claude-vm-alerts-pending"
# Fix 2 item 5: RAISED=1 once anything alerts in this run, sent or already sent today; it holds the ping.
RAISED=0 HOURLY=0
eval "box_$(declare -f alert)"
eval "box_$(declare -f alert_once)"
alert() { RAISED=1; box_alert "$@"; }
alert_once() { RAISED=1; box_alert_once "$@"; }
# W195: healthchecks tells the owner only when a check goes from up to down, so on a check an earlier alert holds down
# a /fail says nothing. fresh, called just before an alert that will be sent, pings success first. Only VM_HC_URL:
# with it empty the alerts go to the box's check, where a ping would hide the box's own alerts. ping_ok sends nothing
# while an alert is queued. alert_fresh: alert_once with fresh before it, unless the day's alert of that key is used up.
fresh() { [ -z "$VM_HC_URL" ] || ping_ok "$NAME: a new alert follows"; }
alert_fresh() { grep -qxF "$(date +%F) $1" "$STATE/alerted" 2>/dev/null || fresh; alert_once "$@"; }
# Alerts queued by an earlier run go first (else they wait for the next alert); a run that sends or still
# holds one does not ping, so the check is not marked up over the alert it just got.
if [ -n "$(ls -A "$OUTBOX" 2>/dev/null)" ]; then
  RAISED=1
  flush || echo "$NAME: queued alerts not sent yet (healthchecks did not answer)"
fi
# G52: the guard's trips queued for GUARD_HC_URL (healthchecks down at the trip) are retried here, every minute.
GQ="$STATE/claude-vm-guard-alerts-pending"
[ -z "$GUARD_HC_URL" ] || [ -z "$(ls -A "$GQ" 2>/dev/null)" ] ||
  ( BOX_HC_UPDATES_URL="$GUARD_HC_URL" OUTBOX="$GQ"; flush ) || echo "$NAME: the guard's queued trip alert not sent yet (healthchecks did not answer)"
NOW="$(date +%s)"
read -r UP _ 2>/dev/null <"$R/proc/uptime" || UP=0
UP="${UP%%.*}"
num "$UP" || UP=0
[ -s "$FIRST" ] || put "$FIRST" "$NOW"
ST="$(timeout 30 "${V[@]}" domstate "$VM_NAME" 2>/dev/null | head -1)" || ST=""

# 0. the push gate (W99): the verifier refuses every approval unless this run's state is ok and fresh
[ "$PUSHGATE" != on ] || pg_watch

# 1. the host wall
if [ "$ST" != "shut off" ] && [ "$ST" != crashed ] && ! out="$(timeout 60 claude-vm-wall verify 2>&1)"; then
  m="$(stat -c %Y "$CHECKPAUSE" 2>/dev/null)" || m=""
  if num "$m" && [ $((NOW - m)) -le 300 ] && [ "$NOW" -ge "$m" ]; then
    echo "$NAME: the host wall differs while verify tests the guest wall alone: left to verify"
  elif o2="$(timeout 60 claude-vm-wall load 2>&1)" && timeout 60 claude-vm-wall verify >/dev/null 2>&1; then
    put "$CHECKRELOADED" "$(date +%s)"
    # During verify's drill (its mark under 120 s old) the reload is expected: a log line only (W113: no check
    # down, no day's alert used up; fix 1b item 15). A mark from the future counts as no drill.
    t="the host wall was not as loaded ($(last_line "$out" | sed 's/^claude-vm-wall: FAIL: //')): reloaded"
    d="$(stat -c %Y "$CHECKDRILL" 2>/dev/null)" || d=""
    if num "$d" && [ "$NOW" -ge "$d" ] && [ $((NOW - d)) -le 120 ]; then
      echo "$NAME: verify's drill: $t"
      [ "$DRY" = 1 ] || hc_log "$NAME: verify's drill: $t" || true
    else
      alert_once wall-reloaded "$t"
    fi
  else
    timeout 60 "${V[@]}" destroy "$VM_NAME" >/dev/null 2>&1 || true
    alert_once wall-down "the host wall did not load again ($(last_line "${o2:-$out}")): $VM_NAME stopped (virsh destroy)"
    ST="shut off"
  fi
fi

# 2. the router's public address
x="$(val "$P.wan-at")" || x=""
if ! num "$x" || [ $((NOW - x)) -ge 600 ] || [ "$NOW" -lt "$x" ]; then
  put "$P.wan-at" "$NOW"
  ip="$(timeout 30 dig +short +time=5 +tries=2 myip.opendns.com @resolver1.opendns.com 2>/dev/null | tail -1)" || ip=""
  if valid_ip4 "$ip"; then
    rm -f "$P.wan-unknown"
    if [ "$(cat "$WAN4" 2>/dev/null)" != "$ip" ]; then
      o="$(timeout 60 claude-vm-wall set-wan "$ip" 2>&1)" && echo "$o" || alert_once wan-set "the router's public address is now $ip, but the wall did not take it: $(last_line "$o")"
    fi
  else
    s="$(val "$P.wan-unknown")" || { s="$NOW"; put "$P.wan-unknown" "$NOW"; }
    [ $((NOW - s)) -lt 3600 ] || alert_once wan-unknown "the router's public address has been unknown for $(ago $((NOW - s))) (dig gave '${ip:0:60}'): the wall keeps $(cat "$WAN4" 2>/dev/null || echo none)"
  fi
fi

# 3. the VM: OOM kills of qemu, then up or down
STARTED=0
k="$(awk '$1 == "oom_kill" { print $2 }' "$EVENTS" 2>/dev/null)" || k=""
if ! num "$k"; then
  # The slice exists once a VM ran since boot; before that, a stopped VM is reported below.
  [ ! -e "$EVENTS" ] && [ "$ST" != running ] ||
    alert_once oom-unknown "cannot read oom_kill in $EVENTS: an OOM kill of the VM would go unseen (no restart)"
else
  base="$(val "$P.oom")" || base=0 # the slice starts at 0 each boot, and so does this file
  put "$P.oom" "$k"
  if [ "$k" -gt "$base" ]; then
    put "$P.oom-pending" "$NOW $base $k"
    [ "$ST" = "shut off" ] || [ "$ST" = crashed ] || alert "an OOM kill in machine.slice (oom_kill $base -> $k) while $VM_NAME is ${ST:-unknown}"
  fi
fi
# libvirt may see qemu gone a little after the kill: a rise is acted on while it is under 10 min old.
if read -r t b2 k2 2>/dev/null <"$P.oom-pending" && num "$t" && [ $((NOW - t)) -le 600 ]; then
  if [ "$ST" = "shut off" ] || [ "$ST" = crashed ]; then
    rm -f "$P.oom-pending"
    l="$(val "$OOMSTART")" || l=""
    if num "$l" && [ $((NOW - l)) -lt 86400 ] && [ "$NOW" -ge "$l" ]; then
      alert "qemu was OOM-killed again within 24 h (oom_kill $b2 -> $k2): $VM_NAME stays stopped (sudo claude-vm start once its load is understood)"
    else
      put "$OOMSTART" "$NOW"
      if o="$(timeout 120 "${V[@]}" start "$VM_NAME" 2>&1)"; then
        STARTED=1
        alert "qemu was OOM-killed (oom_kill $b2 -> $k2): $VM_NAME started again (once per 24 h; a second kill leaves it stopped)"
      else
        alert "qemu was OOM-killed (oom_kill $b2 -> $k2) and $VM_NAME did not start again: $(last_line "$o")"
      fi
    fi
  fi
else
  rm -f "$P.oom-pending"
fi
# G52: the guard runs whenever the VM may (the hook refuses a start without it, but a running VM outlives a
# guard that stopped); a trip stands until the owner's reset, so the VM is down on purpose, said once a day.
# Three looks 2 s apart: a guard caught between a crash or a watchdog kill and its restart (RestartSec=2) is
# not down; one restarting for good still fails all three.
guard_up() {
  local i
  for i in 1 2 3; do
    systemctl is-active claude-vm-guard.service >/dev/null 2>&1 && return 0
    [ "$i" = 3 ] || sleep 2
  done
  return 1
}
# Down at all three while the VM runs, no install or verify under way (the guard's maint mark under 30 min
# old): the VM stops (G52 hole 8), never left running unwatched; the hook refuses its start until the guard runs.
if ! guard_up; then
  gm="$(stat -c %Y "$RUN/claude-vm-guard.maint" 2>/dev/null)" || gm=""
  GFIX="journalctl -u claude-vm-guard; sudo systemctl start claude-vm-guard"
  if [ "$ST" != running ] || { num "$gm" && [ "$NOW" -ge "$gm" ] && [ $((NOW - gm)) -lt 1800 ]; }; then
    alert_once guard-down "claude-vm-guard.service is not running: $VM_NAME is unwatched ($GFIX)"
  elif timeout 60 "${V[@]}" destroy "$VM_NAME" >/dev/null 2>&1; then
    ST="shut off"
    alert "claude-vm-guard.service is not running: $VM_NAME was stopped (virsh destroy) rather than left unwatched ($GFIX, then sudo claude-vm start)"
  else
    alert_once guard-down "claude-vm-guard.service is not running and $VM_NAME could not be stopped (virsh destroy failed): it runs unwatched ($GFIX)"
  fi
fi
if [ "$ST" = running ] || [ "$STARTED" = 1 ]; then
  rm -f "$P.down"
elif [ -e "$STATE/claude-vm-guard.tripped" ]; then
  rm -f "$P.down"
  # verify's own test trip, while verify runs (its mark under 30 min old): verify resets it, says nothing here
  vm_m="$(stat -c %Y "$CHECKVERIFY" 2>/dev/null)" || vm_m=""
  if grep -q "verify's test trip" "$STATE/claude-vm-guard.tripped" 2>/dev/null && num "$vm_m" && [ "$NOW" -ge "$vm_m" ] && [ $((NOW - vm_m)) -lt 1800 ]; then
    echo "$NAME: $VM_NAME is stopped by verify's test trip (verify resets it)"
  else
    # a key per kind: a trip for more than silence after one for silence is said again the same day
    T="$STATE/claude-vm-guard.tripped" off=""
    ! grep -q '"rebuild": *true' "$T" 2>/dev/null || grep -q '"kind": *"test"' "$T" 2>/dev/null || off="leave it off, "
    why="$(/usr/bin/python3 -I "$SRC/claude-vm-guard.py" trip-why "$T" 2>/dev/null)" || true
    alert_fresh "guard-tripped-$(trip_kind "$T")" "$VM_NAME stays stopped after the guard tripped (${why:-its reason cannot be read}): $off$(trip_steps "$T") (on the box; Termius: the box's own window)"
  fi
elif [ "$UP" -ge 300 ]; then
  s="$(val "$P.down")" || { s="$NOW"; put "$P.down" "$NOW"; }
  fix="sudo claude-vm start"
  [ "$ST" != paused ] || fix="free disk space on the box (df -h), then sudo virsh resume $VM_NAME"
  # the outage's start is in the key: a second outage the same day is said too
  [ $((NOW - s)) -lt 180 ] || alert_fresh "vm-down-$s" "$VM_NAME is ${ST:-unknown (virsh)} for $(ago $((NOW - s))): $fix"
fi

# W114 gap 3: the guard's byte counts of the VM's connections need conntrack's accounting (its modules-load line
# keeps it on across reboots)
a="$(cat "$R/proc/sys/net/netfilter/nf_conntrack_acct" 2>/dev/null)" || a=""
[ "$a" = 1 ] || alert_once conntrack-acct "conntrack's byte counts are off (nf_conntrack_acct is ${a:-unreadable}): the guard's record has none for the VM's connections (sudo sysctl -p /etc/sysctl.d/60-claude-vm-acct.conf)"

# 4. hourly
x="$(val "$P.hourly")" || x=""
if [ "$UP" -ge 600 ] && { ! num "$x" || [ $((NOW - x)) -ge 3600 ] || [ "$NOW" -lt "$x" ]; }; then
  put "$P.hourly" "$NOW"
  HOURLY=1
  # The VM's own wall: due now, checked below.
  [ "$ST" != running ] || : >"$P.guest-wall-due"
  if [ -e "$VMENABLED" ] && [ "$ST" = running ]; then
    o="$(timeout 300 claude-vm status 2>&1)" && rc=0 || rc=$?
    [ "$rc" = 0 ] || alert_once vm-status "claude-vm status (exit $rc): $(grep -v '^vm: running$' <<<"$o" | head -c 600 | paste -sd ';' | sed 's/;/; /g')"
    # vm-parity fix round 2 item 5 (code review 2 finding 1): stops the VM's stop gate allowed after an error.
    # Part 2a F-1: alerted when the newest error is later than the one the last hourly run saw ($HKE: its epoch),
    # so an old error aging out of the 24 h cannot hide a new one, and the same errors do not alert every hour nor
    # hold the ping for a day. $HKE still holding a count (under 10^9, from before F-1): this run compares counts
    # as before, then stores the epoch. None or unknown: nothing alerted, $HKE kept (a count is reset to 0).
    # Part 2a review item 2: errors with no time (a guest older than the box) or dated over 15 min ahead of the box
    # (a VM clock ahead would store a future epoch and hide every real error until then) are compared by count
    # under their own state ($HKC), never stored in $HKE: a rise alerts once, the same count pings. Re-review B: a
    # rising count alerts in the epoch path too (a VM clock stepped back dates a new error before $HKE), and an error
    # dated ahead alerts when its time is later than the last one dated ahead ($HKF), so one aging out cannot hide it.
    HKE="$STATE/claude-vm-hook-errors.last" HKC="$STATE/claude-vm-hook-errors.count" HKF="$STATE/claude-vm-hook-errors.future"
    if [[ "$(grep -m1 -E '^hooks: stop gate errors in 24 h: [0-9]+' <<<"$o")" =~ ^hooks:\ stop\ gate\ errors\ in\ 24\ h:\ ([0-9]{1,9})($|[^0-9]) ]]; then
      hn="${BASH_REMATCH[1]}" hl=""
      [[ "$o" =~ hooks:\ stop\ gate\ errors\ in\ 24\ h:\ [0-9]+\ \(last\ at\ ([0-9]{9,12})\; ]] && hl="${BASH_REMATCH[1]}"
      hr="$hl" fut=""; if [ -n "$hl" ] && [ "$hl" -gt $((NOW + 900)) ]; then fut=1; hl=""; fi
      hp="$(val "$HKE")" || hp=0
      num "$hp" && [ "${#hp}" -le 12 ] || hp=0
      hw="$(date -u -d "@$hl" '+%F %H:%M UTC' 2>/dev/null)" || hw="$hl"
      hc="$(val "$HKC")" || hc=0
      num "$hc" && [ "${#hc}" -le 9 ] || hc=0
      hf="$(val "$HKF")" || hf=0
      num "$hf" && [ "${#hf}" -le 12 ] || hf=0
      if [ "$hn" = 0 ]; then [ "$hp" -ge 1000000000 ] || put "$HKE" 0; put "$HKC" 0; put "$HKF" 0
      elif [ -z "$hl" ]; then
        { [ "$hn" -le "$hc" ] && { [ -z "$fut" ] || [ "$hr" -le "$hf" ]; }; } || alert "claude-vm: stop gate errors in 24 h: $hn, time unknown${fut:+ (dated ahead of the box: VM clock ahead?)} (each allowed a stop): a session may have ended without its hand-off check (journalctl -t claude-vm-hook in the VM; tell Claude)"
        [ -z "$fut" ] || put "$HKF" "$hr"
        put "$HKC" "$hn"
      else
        if [ "$hp" -ge 1000000000 ]; then { [ "$hl" -le "$hp" ] && [ "$hn" -le "$hc" ]; } || alert "claude-vm: stop gate error at $hw, new since the last hourly check ($hn in 24 h; each allowed a stop): a session may have ended without its hand-off check (journalctl -t claude-vm-hook in the VM; tell Claude)"
        else [ "$hn" -le "$hp" ] || alert "claude-vm: stop gate errors in 24 h: $hn (was $hp at the last hourly check; the last at $hw; each allowed a stop): a session may have ended without its hand-off check (journalctl -t claude-vm-hook in the VM; tell Claude)"; fi
        [ "$hl" -le "$hp" ] || put "$HKE" "$hl"
        put "$HKC" "$hn"
      fi
    fi
    # vm-parity fix round 2 item 6 (code review 2 finding 2, adversarial 2 finding 4): a STALE pin is information
    # in the status (it never makes the status red), alerted here under its own state ($BST: "<kind> <pin7>
    # <epoch>" a line): once per kind and pin, again after 24 h while it stays; other runs alert nothing for it,
    # so they ping. A kind no longer STALE leaves the file.
    BST="$STATE/claude-vm-base-stale" bs=""
    while IFS= read -r l; do
      [[ "$l" =~ ^(base|rules):\ STALE:\ pin\ ([0-9a-f]{7})\  ]] || continue
      k="${BASH_REMATCH[1]} ${BASH_REMATCH[2]}"
      t="$(awk -v k="$k" '$1 " " $2 == k && $3 ~ /^[0-9]+$/ && length($3) <= 12 { print $3 }' "$BST" 2>/dev/null | head -1)" || t=""
      if [ -z "$t" ] || [ $((NOW - t)) -ge 86400 ] || [ "$t" -gt "$NOW" ]; then
        alert "claude-vm: ${l:0:300}"
        t="$NOW"
      fi
      bs+="$k $t"$'\n'
    done < <(grep -E '^(base|rules): STALE: ' <<<"$o")
    if [ -n "$bs" ]; then put "$BST" "${bs%$'\n'}"; elif grep -q '^links: ' <<<"$o"; then rm -f "$BST"; fi
    # W195: the VM's updates wait for a restart, which nothing does by itself: an alert at the first look that says so
    # and again after 7 days ($RBD: when it last alerted). "no" ends it; unknown or no line keeps $RBD, says nothing.
    RBD="$STATE/claude-vm-reboot-due"
    if grep -q '^VM reboot due: yes' <<<"$o"; then
      t="$(val "$RBD")" || t=""
      if [ -z "$t" ] || [ "$t" -gt "$NOW" ] || [ $((NOW - t)) -ge $((7 * 86400)) ]; then
        fresh
        alert "updates in $VM_NAME wait for a restart of it; nothing restarts it by itself. Not urgent: when no build runs in it, on the box: sudo virsh shutdown $VM_NAME, wait until sudo virsh domstate $VM_NAME says shut off, then sudo claude-vm start"
        put "$RBD" "$NOW"
      fi
    elif grep -qx 'VM reboot due: no' <<<"$o"; then rm -f "$RBD"; fi
    # NRestarts: against the last sample when it is 30 to 120 min old; a lower count (a VM reboot) is a new base.
    cur="$(sed -nE 's/^(claude-(rc|tmux|term)@[A-Za-z0-9._-]+): .*, restarts ([0-9]+)$/\1 \3/p' <<<"$o")"
    pt="$(head -1 "$NRS" 2>/dev/null)" || pt=""
    if [[ "$pt" =~ ^time=([0-9]{1,12})$ ]] && [ $((NOW - BASH_REMATCH[1])) -ge 1800 ] && [ $((NOW - BASH_REMATCH[1])) -le 7200 ]; then
      rise=()
      while read -r u n; do
        [ -n "$u" ] || continue
        p="$(awk -v u="$u" '$1 == u { print $2 }' "$NRS")"
        num "$p" && [ "$n" -ge $((p + 3)) ] && rise+=("$u $p -> $n")
      done <<<"$cur"
      [ ${#rise[@]} = 0 ] || alert_once vm-restarts "session units restarting (NRestarts up 3 or more in an hour): ${rise[*]}"
    fi
    { echo "time=$NOW"; [ -z "$cur" ] || echo "$cur"; } >"$NRS.new" && mv -f "$NRS.new" "$NRS"
  fi
  # The bundles: the newest file's age; none yet counts from this check's first run.
  newest=0
  for f in "$BUNDLES"/????-??-??/*.bundle; do
    [ -f "$f" ] || continue
    m="$(stat -c %Y "$f")"
    [ "$m" -le "$newest" ] || newest="$m"
  done
  f0="$(val "$FIRST")" || f0="$NOW"
  if [ "$newest" -gt 0 ]; then
    [ $((NOW - newest)) -le $((36 * 3600)) ] || alert_once bundles-old "the newest bundle in $BUNDLES is $(((NOW - newest) / 3600)) h old (over 36 h): see its last-run file"
  elif [ $((NOW - f0)) -gt $((36 * 3600)) ]; then
    alert_once bundles-none "no bundle in $BUNDLES after 36 h: see its last-run file and claude-vm-bundle.timer"
  fi
  l="$(tail -1 "$BUNDLES/last-run" 2>/dev/null | head -c 600)" || l=""
  [[ "$l" != *" claude-vm-bundle: FAIL: "* ]] || alert_once bundles-fail "the last bundle run failed: ${l#* claude-vm-bundle: FAIL: }"
  # Fix 2 item 6: a skipped branch is in none of that day's bundles (an OK run all the same).
  if [[ "$l" == *" branch(es) skipped (over twice PUSH_MAX_MB): "* ]]; then
    s="${l#* branch(es) skipped (over twice PUSH_MAX_MB): }"
    alert_once bundles-skipped "the last bundle run skipped branches over twice PUSH_MAX_MB, in none of its bundles (split or delete them in the VM; box-push refuses them over PUSH_MAX_MB): ${s%%;*}"
  fi
  # The other timers: each one's last finished run, once enabled. wifi-watchdog's time is lost at each boot.
  stale() { # <timer> <stamp> <max s> <grace start>
    local t
    [ "$(systemctl is-enabled "$1" 2>/dev/null)" = enabled ] || return 0
    if t="$(val "$2")"; then
      [ $((NOW - t)) -le "$3" ] || alert_once "$1" "${1%.timer} last finished a run $(ago $((NOW - t))) ago (over $(ago "$3"))"
    elif [ "$4" -gt "$3" ]; then
      alert_once "$1" "${1%.timer} has not finished a run (over $(ago "$3") waited)"
    fi
  }
  stale wifi-watchdog.timer "$RUN/wifi-watchdog.last" 300 "$UP"
  stale backups-check.timer "$STATE/backups-check.last" $((26 * 3600)) $((NOW - f0))
  # A79: this timer came later than this check, so its wait counts from its own unit file's date
  m="$(stat -c %Y "$R/etc/systemd/system/cloud-rules-check.timer" 2>/dev/null)" || m=0
  stale cloud-rules-check.timer "$STATE/cloud-rules-check.last" $((26 * 3600)) $((NOW - m))
  # W114 gap 5: the box journal is kept for outages up to 8 GB; full with under 30 days kept, the owner hears it
  # (its real rate: the 30 days rest on an estimate). Unreadable: nothing said (no guess).
  jmb="$(journalctl --disk-usage 2>/dev/null | awk '{ for (i = 1; i <= NF; i++) if ($i ~ /^[0-9.]+[BKMGT]$/) {
    u = substr($i, length($i)); print int(substr($i, 1, length($i) - 1) * (u == "T" ? 1048576 : u == "G" ? 1024 : u == "M" ? 1 : 0)); exit } }')" || jmb=""
  jold="$({ journalctl -q -o short-unix --no-pager 2>/dev/null || true; } | head -1 | cut -d. -f1)"
  if num "$jmb" && num "$jold" && [ "$jmb" -ge $((8192 * 9 / 10)) ] && [ $((NOW - jold)) -lt $((30 * 86400)) ]; then
    alert_once journal-short "the box journal is full ($jmb MB of 8 GB) and keeps only $(((NOW - jold) / 86400)) days (under 30): an outage's logs roll out sooner; raise SystemMaxUse in /etc/systemd/journald.conf.d/60-claude-vm.conf"
  fi
fi

# The VM's own wall, whenever it runs (fix 1b item 9): an interrupted verify, or anything else, may leave
# it unloaded, and then the host wall alone stands between the VM and the LAN. Fix 2 item 7: while verify
# runs (its mark under 30 min old: it removes this wall for a step) or in the VM's first 5 min (its wall
# loads as it boots), the check waits, due, for the first run after. A mark or a start from the future
# counts as none; no start time (a VM started before the hook wrote one) holds nothing.
if [ -e "$P.guest-wall-due" ]; then
  vm_m="$(stat -c %Y "$CHECKVERIFY" 2>/dev/null)" || vm_m=""
  vs="$(val "$VMSTARTED")" || vs=""
  if [ "$ST" != running ]; then
    rm -f "$P.guest-wall-due"
  elif num "$vm_m" && [ "$NOW" -ge "$vm_m" ] && [ $((NOW - vm_m)) -lt 1800 ]; then
    echo "$NAME: the VM's own wall is checked once claude-vm verify ends"
  elif num "$vs" && [ "$NOW" -ge "$vs" ] && [ $((NOW - vs)) -lt 300 ]; then
    echo "$NAME: the VM's own wall is checked once the VM is up 5 min"
  else
    rm -f "$P.guest-wall-due"
    o="$(timeout 120 claude-vm guest-wall 2>&1)" ||
      alert_once guest-wall "the VM's own wall is not loaded ($(last_line "$o")): claude-vm wall-check shows what the VM reaches; a guest reboot loads it"
  fi
fi

# 5. the quick check after a boot (the walls from inside the VM; status ran above)
b="$(boot_id 2>/dev/null)" || b=""
if [ -n "$b" ] && [ "$UP" -ge 600 ] && [ "$ST" = running ] && [ "$(cat "$P.boot" 2>/dev/null)" != "$b" ]; then
  put "$P.boot" "$b"
  if o="$(timeout 300 claude-vm wall-check 2>&1)"; then
    echo "$NAME: after the boot: $(last_line "$o")"
  else
    alert_once boot-wall-check "after the boot, claude-vm wall-check failed: $(last_line "$o")"
  fi
fi

# vm-bundle approach 2 (rereview 2 findings 1 and 3; plan-2 review findings 2, 5, 7, 8): hourly, read once before
# section 6 for the sync's stale call there and its timer alert below. The install lock first (review finding 2): INST
# is held (an install holds claude-vm-install.lock, started under 2 h ago by its mtime, read against a time taken after
# the probe), long (2 h or more: stuck?), odd (held, its time unreadable or ahead of the clock) or free; a probe that
# fails is taken as free with a line (finding 5: an alert, never a silent hold). Then the timer, SYT: on (enabled and
# active), none (no unit file: the sync not installed), unset (not enabled and no guest setup recorded in
# claude-vm-guest-sha: a first install that has not reached the sync, or failed before it; its own FAIL tells the
# owner; finding 7: tested before any install's age), off.
INST="" SYT="" IAGE=0
if [ "$HOURLY" = 1 ]; then
  rc=0
  lock_held "$INSTLOCK" -x || rc=$?
  case "$rc" in
    0)
      lm="$(stat -c %Y "$INSTLOCK" 2>/dev/null)" || lm=""
      tn="$(date +%s)"
      if ! num "$lm" || ! num "$tn" || [ "$lm" -gt "$tn" ]; then INST=odd
      elif [ $((tn - lm)) -lt 7200 ]; then INST=held IAGE=$((tn - lm))
      else INST=long; fi ;;
    1) INST=free ;;
    *) INST=free; echo "$NAME: cannot read whether an install runs (${INSTLOCK#"$R"}): taken as none" ;;
  esac
  se=0
  [ "$(systemctl is-enabled claude-vm-sync.timer 2>/dev/null)" != enabled ] || se=1
  if [ "$se" = 1 ] && systemctl is-active --quiet claude-vm-sync.timer 2>/dev/null; then SYT=on
  elif [ ! -f "$R/etc/systemd/system/claude-vm-sync.timer" ]; then SYT=none
  elif [ "$se" = 0 ] && [ ! -e "$STATE/claude-vm-guest-sha" ]; then SYT=unset
  else SYT=off; fi
fi

# kumo-vm F3: the phone sessions down (an update that stopped after verify took the mark away). $PHD: when a run first
# saw $VMENABLED missing, kept over a reboot, removed by any run that finds it. $NRS: the sessions were enabled once.
# Hourly, missing for 2 h with the VM up: an alert, held under an install (INST held or odd) and verify's mark.
PHD="$STATE/claude-vm-phone-down"
if [ -e "$VMENABLED" ] || [ -z "${RC_REPOS:-}" ]; then rm -f "$PHD"
elif [ -e "$NRS" ]; then
  x="$(val "$PHD")" && [ "$x" -le "$NOW" ] || { x="$NOW"; put "$PHD" "$x"; } # none, odd or ahead of the clock: from now
  v="$(stat -c %Y "$CHECKVERIFY" 2>/dev/null)" || v=""
  if [ "$HOURLY" = 1 ] && [ "$ST" = running ] && [ $((NOW - x)) -ge 7200 ] && { [ "$INST" = free ] || [ "$INST" = long ]; } &&
    ! { num "$v" && [ "$NOW" -ge "$v" ] && [ $((NOW - v)) -lt 1800 ]; }; then
    how="" NEWR="$STATE/claude-vm-new-repos" # the repos an update added and has not finished, one a line
    if [ -f "$NEWR" ] && [ ! -L "$NEWR" ]; then
      while read -r r || [ -n "$r" ]; do
        [[ "$r" =~ ^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$ ]] && [[ "$r" != *..* ]] || continue
        how+="${how:+, then }sudo /usr/local/lib/selfhost-box/claude-vm/repo-keys.sh back $r"
      done < <(head -c 2000 "$NEWR" 2>/dev/null)
    fi
    alert_fresh phone-down "phone sessions are down since $(date -d "@$x" '+%F %H:%M'). On the box: ${how:-sudo /usr/local/lib/selfhost-box/claude-vm/repo-keys.sh up} (about 1 hour; it goes on when the connection drops)"
  fi
fi

# 6. The branch sync (W111 piece 6), its status files ($STD/<repo>) read as data. Each minute: a direction failing
# over an hour, one alert a day naming the repos; a branch held for a trust path, one a day per branch, 3 a repo
# a day, then one naming how many more; held for its tip, one per repo and pub main (unknown: one a day); verify's
# vm/verify-<8 hex>-* skipped under its mark. A hold told today does not hold the hourly ping (it stands until the
# owner acts). Hourly: the last run over 10 min old; PC_TS_NAME online an hour with no contact for a day (its
# Tailscale runs in Windows: online is not WSL up; a day keeps a Windows-only hour from alerting, fix 7e).
STD="$STATE/claude-vm-sync"
if [ -d "$STD" ] && [ ! -L "$STD" ]; then
  today="$(date +%F)" vfy=0
  told() { grep -qxF "$today $1" "$STATE/alerted" 2>/dev/null; }
  vm_m="$(stat -c %Y "$CHECKVERIFY" 2>/dev/null)" || vm_m=""
  if num "$vm_m" && [ "$NOW" -ge "$vm_m" ] && [ $((NOW - vm_m)) -lt 1800 ]; then vfy=1; fi
  OH="$(getent passwd "${OWNER_USER:-}" 2>/dev/null | cut -d: -f6)" || OH=""
  TIPS="$STATE/claude-vm-check.sync-tip"
  declare -A SF=() SW=()
  for f in "$STD"/*; do
    r="${f##*/}"
    [ -f "$f" ] && [ ! -L "$f" ] && [[ "$r" =~ ^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$ ]] && [[ "$r" != *.new ]] || continue
    more=0 nt=0
    while read -r k a b c d rest; do
      if [ "$k" = dir ] && [[ "$a" =~ ^(gh|vm-main|vm-in|vm-out)$ ]] && [ "$b" = fail ] && num "$c" && [ "$NOW" -ge "$c" ] && [ $((NOW - c)) -ge 3600 ]; then
        SF[$a]+=" $r" && [ -n "${SW[$a]:-}" ] || SW[$a]="$(printf %s "$rest" | clean | head -c 200)"
      elif [ "$k" = held ] && [[ "$a" =~ ^vm/[A-Za-z0-9_][A-Za-z0-9._/-]{0,195}$ ]] && [[ "$b" =~ ^[0-9a-f]{40}$ ]]; then
        if [ "$vfy" = 1 ] && [[ "$a" =~ ^vm/verify-[0-9a-f]{8}- ]]; then continue; fi
        if [ "$c" = tip ]; then nt=$((nt + 1)); continue; fi
        [ "$c" = each ] && ! told "sync-each-$r:$a" || continue
        n="$(grep -cF "$today sync-each-$r:" "$STATE/alerted" 2>/dev/null)" || n=0
        if [ "$n" -ge 3 ]; then more=$((more + 1)); continue; fi
        alert_once "sync-each-$r:$a" "the sync holds $a in $r (it changes a trust path: $(printf '%s %s' "$d" "$rest" | clean | head -c 200)): review it at the PC (claude-vm sync-status)"
      fi
    done < <(head -c 65536 "$f")
    if [ "$more" -gt 0 ] && ! told "sync-each-more-$r"; then
      alert_once "sync-each-more-$r" "the sync holds $more more branch(es) in $r for a trust path (3 alerted today): claude-vm sync-status"
    fi
    if [ "$nt" = 0 ]; then
      if grep -q "^$r " "$TIPS" 2>/dev/null; then grep -v "^$r " "$TIPS" >"$TIPS.new" || true; mv -f "$TIPS.new" "$TIPS"; fi
      continue
    fi
    # pub's main as the sync left it (loose refs, gc off), as data; unknown: a daily key
    m="$(head -c 41 "$R$OH/.local/share/claude-vm/sync/pub/$r.git/refs/heads/main" 2>/dev/null)" || m=""
    [[ "$m" =~ ^[0-9a-f]{40}$ ]] || m="$(awk '$2 == "refs/heads/main" { print $1 }' "$R$OH/.local/share/claude-vm/sync/pub/$r.git/packed-refs" 2>/dev/null | head -1)" || m=""
    if [[ ! "$m" =~ ^[0-9a-f]{40}$ ]]; then
      told "sync-tip-$r" || alert_once "sync-tip-$r" "$nt branch(es) in $r wait for a rebase on main (main unknown): claude-vm sync-status"
    elif ! grep -qxF "$r $m" "$TIPS" 2>/dev/null; then
      alert "$nt branch(es) in $r wait for a rebase on main (${m:0:12}): claude-vm sync-status"
      { grep -v "^$r " "$TIPS" 2>/dev/null || true; echo "$r $m"; } >"$TIPS.new" && mv -f "$TIPS.new" "$TIPS"
    fi
  done
  # vm-bundle fix round 2 item 6: vm-sync-ops refuses every op while the VM's guest setup stamp is missing (a guest
  # update under way, a setup not finished, or removed by a verify FAIL): what fixes that is an install, not the sync.
  for d in "${!SF[@]}"; do
    if [[ "${SW[$d]}" == *"no guest setup stamp"* ]]; then
      alert_once "sync-$d" "the sync's $d direction has failed for over an hour in${SF[$d]}: the guest setup is not finished or a verify failed: sudo claude-vm-install"
    else
      alert_once "sync-$d" "the sync's $d direction has failed for over an hour in${SF[$d]} (${SW[$d]}): claude-vm sync-status"
    fi
  done
  if [ "$HOURLY" = 1 ]; then
    l="$(head -c 100 "$STD/.last-run" 2>/dev/null)" || l=""
    if [[ "$l" =~ ^last-run\ ([0-9]{1,12})\ [0-9]{1,12}$ ]]; then put "$P.sync-last" "${BASH_REMATCH[1]}"; else rm -f "$P.sync-last"; fi
    sf="$(val "$STATE/claude-vm-check.sync-first")" || { sf="$NOW"; put "$STATE/claude-vm-check.sync-first" "$NOW"; }
    # approach 2: judged only while the timer runs (a timer off has its own alert below), and never while an install
    # under 2 h holds the lock (its guest update stops the timer; its sync runs after can take minutes)
    if [ "$SYT" = on ] && [ "$INST" = held ]; then echo "$NAME: the sync's last run is not judged while an install runs ($(ago "$IAGE"))"
    elif [ "$SYT" = on ]; then stale claude-vm-sync.timer "$P.sync-last" 600 $((NOW - sf)); fi
    if [ -n "${PC_TS_NAME:-}" ] && [[ ! "$PC_TS_NAME" =~ ^[a-z0-9][a-z0-9-]{0,62}$ ]]; then
      alert_once sync-pc-name "PC_TS_NAME in $VMCONF is not a Tailscale machine name (a-z, 0-9, -): the PC's sync is unchecked"
    elif [ -n "${PC_TS_NAME:-}" ]; then
      # online | offline | absent from the tailnet | unknown (Tailscale down or unreadable: boot-check's to report)
      s="$(timeout 30 tailscale status --json 2>/dev/null | python3 -I -c 'import json, sys
d = json.load(sys.stdin); s = "absent" if d.get("BackendState") == "Running" else "unknown"
for p in (d.get("Peer") or {}).values() if s == "absent" else []:
    if str(p.get("DNSName", "")).split(".")[0].lower() == sys.argv[1]: s = "online" if p.get("Online") is True else "offline"
print(s)' "$PC_TS_NAME" 2>/dev/null)" || s=unknown
      case "$s" in
        online)
          t="$(val "$P.pc-online")" || { t="$NOW"; put "$P.pc-online" "$NOW"; }
          c=0; for x in "$STD"/.pc-*; do v="$(val "$x")" || continue; [ "$v" -le "$c" ] || c="$v"; done
          if [ $((NOW - t)) -ge 3600 ] && [ $((NOW - c)) -ge 86400 ]; then
            alert_once sync-pc "$PC_TS_NAME has been online for over an hour with no sync contact for a day (last $([ "$c" = 0 ] && echo never || echo "$(ago $((NOW - c))) ago")): pc-box-sync has not run (WSL not started on the PC, or its timer is off: systemctl --user status pc-box-sync.timer)"
          fi ;;
        offline) rm -f "$P.pc-online" ;;
        absent) rm -f "$P.pc-online"; alert_once sync-pc-name "PC_TS_NAME=$PC_TS_NAME is not a machine of the tailnet (tailscale status): the PC's sync is unchecked" ;;
        *) ;;
      esac
    fi
  fi
fi

# vm-bundle fix round 2 item 1 (hourly): the sync's timer, once set up (SYT above), enabled and active. install stops it
# for a guest update and starts it again (its exit trap too), holding the install lock all along. Off: with an install
# under 2 h, a line; over 2 h (stuck?) or with an odd lock time, an alert; while box-stop runs (its lock held: plan-2
# review finding 8), a line; else an alert naming the causes (an install cut off, a stop by hand, box-stop
# --stop-only). Once a day each (sync-timer-off); none once it runs again.
if [ "$SYT" = off ]; then
  if [ "$INST" = held ]; then echo "$NAME: the sync's timer is off while an install runs ($(ago "$IAGE"))"
  elif [ "$INST" = long ]; then
    alert_once sync-timer-off "the sync's timer is off and an install has run for over 2 h (stuck?): see its terminal; once it ends, sudo claude-vm-install"
  elif [ "$INST" = odd ]; then
    alert_once sync-timer-off "the sync's timer is off and an install holds its lock with an unreadable or future start time (the clock moved?): see its terminal; once it ends, sudo claude-vm-install"
  elif lock_held "$RUN/box-stop.lock" -s; then echo "$NAME: the sync's timer is off while box-stop runs"
  else
    alert_once sync-timer-off "the sync's timer is off with no install under way (an install cut off, a stop by hand, or box-stop --stop-only, whose apps stay off until a boot or their start): sudo claude-vm-install starts it again"
  fi
fi

# W107 (G52 part 5): with the box's sign-in proxy on, its sign-in refused upstream, an alarm in its log, or the
# proxy down while a sign-in is held, alerts once a day each (the proxy's own status, never a value).
# Review fixes: every alarm proxy.py's status counts (refresh-lost, outcome-unknown, refresh-refused, real-in-stream,
# real-in-reply, client-tls, oauth-path-refused, credential-key-unknown, upgrade-refused, conn-cap, client-refused and
# the older ones) comes as a problem line and alerts as signin-alarm, named; status also fails when its CA ends within
# 30 days (ca-days-left), which alerts on its own as signin-ca, in plain words. W107 S3: status runs as the proxy's
# own user (claude-signin), never as root: it parses files that user can write. Fix 2 R4: a sign-in held while the
# VM's direct web way is still open alerts as signin-web-open.
# W195, signin-lost: a refresh the proxy began and never saw the end of (status: "inflight: yes") may have used up the
# sign-in: at once when its log says so (refresh-lost, outcome-unknown), else at the second hourly look in a row, also
# when status exits 0. $INF: when it was first seen; gone at "no" or with no sign-in held, kept when status says neither.
# signin-unfinished, every minute: claude-vm signin's mark ($STATE/claude-vm-signin-unfinished, there from the new
# sign-in until the VM took it) over 10 min old, dated ahead or with no readable time, while a sign-in is held.
SPS="$R/var/lib/claude-signin/state" SUF="$STATE/claude-vm-signin-unfinished" INF="$STATE/claude-vm-signin-inflight"
if [ "${SIGNIN_PROXY:-off}" = on ] && [ -s "$SPS/state.json" ] && [ -e "$SUF" ]; then
  m="$(stat -c %Y "$SUF" 2>/dev/null)" || m=""
  { num "$m" && [ "$NOW" -ge "$m" ] && [ $((NOW - m)) -le 600 ]; } ||
    alert_fresh signin-unfinished "the last claude-vm signin did not finish: sudo claude-vm signin"
fi
if [ "${SIGNIN_PROXY:-off}" = on ] && [ "$HOURLY" = 1 ]; then
  SPY="$R/usr/local/lib/selfhost-box/claude-vm/signin-proxy/proxy.py"
  [ -s "$SPS/state.json" ] || rm -f "$INF"
  if [ -s "$SPS/state.json" ]; then
    # W195: with a half-written state (state.json.tmp) the proxy refuses to start: only a new sign-in clears it
    x="sudo systemctl start claude-signin-proxy"
    [ ! -e "$SPS/state.json.tmp" ] || x="sudo claude-vm signin: a write of its state was cut off, so it cannot start again as it is"
    systemctl is-active claude-signin-proxy.service >/dev/null 2>&1 ||
      alert_once signin-proxy-down "claude-signin-proxy.service is not running while a sign-in is held: Claude in the VM cannot reach Anthropic (journalctl -u claude-signin-proxy; $x)"
    # G52 hole 9 fix 2 R4: a sign-in held but no stamp (claude-vm-common.sh WEBCLOSED): the switch to the proxy is
    # not complete, so the VM still has its direct web way (an install after the sign-in completes it; so does a
    # signin whose wall load worked)
    [ -e "$WEBCLOSED" ] || alert_once signin-web-open "the VM's direct web way is still open: sudo claude-vm-install"
    sx=0
    o="$(timeout 60 runuser -u claude-signin -- /usr/bin/python3 -I -B "$SPY" status --state-dir "$SPS" --log "$R/var/log/claude-signin/proxy.jsonl" 2>&1)" || sx=$?
    cad="$(sed -n 's/^ca-days-left: \(-\{0,1\}[0-9]\{1,6\}\)$/\1/p' <<<"$o" | head -1)"
    if [ "$sx" != 0 ] && [ -n "$cad" ] && [ "$cad" -le 30 ]; then
      alert_once signin-ca "the sign-in proxy's certificate authority ends in $cad days; after that Claude in the VM cannot reach Anthropic: sudo claude-vm-install makes a new one and gives it to the VM"
    fi
    lost=""
    if grep -qx 'inflight: yes' <<<"$o"; then
      if [ -e "$INF" ]; then lost="a refresh has not finished for over an hour"; else put "$INF" "$NOW"; fi
      ! grep -qE '^problem: .*(refresh-lost|outcome-unknown)' <<<"$o" || lost="a refresh was cut off"
    elif grep -qx 'inflight: no' <<<"$o"; then rm -f "$INF"; fi
    { [ "$sx" = 0 ] && [ -z "$lost" ]; } || {
      # the CA's own problem line is the signin-ca alert above, not an alarm
      p="$({ grep '^problem: ' <<<"$o" || true; } | sed 's/^problem: //' | { if [ -n "$cad" ] && [ "$cad" -le 30 ]; then grep -viE '(^|[^a-z])CA([^a-z]|$)' || true; else cat; fi; } | head -3 | tr '\n' ';')"
      [ -n "$p$lost" ] || [ -z "$cad" ] || [ "$cad" -gt 30 ] || p=ca
      case "${lost:+lost}:$p" in
        *REJECTED*) alert_once signin-rejected "the box's Claude sign-in was refused by Anthropic: sudo claude-vm signin (${p:0:200})" ;;
        lost:*) alert_fresh signin-lost "Claude in the VM is signed out or will be soon ($lost): sudo claude-vm signin${p:+ (the proxy: ${p:0:200})}" ;;
        :ca) ;;
        :) alert_once signin-status "the sign-in proxy's status failed: $(tail -1 <<<"$o" | head -c 200)" ;;
        *) alert_once signin-alarm "the sign-in proxy logged: ${p:0:250} (sudo claude-vm status; tell Claude)" ;;
      esac
    }
  fi
fi

# Fix 2 item 5: the hourly success ping, VM_HC_URL only (ping_ok also waits while an alert is queued).
[ -z "$VM_HC_URL" ] || [ "$HOURLY" = 0 ] || [ "$RAISED" = 1 ] || ping_ok "$NAME: OK: nothing to alert in the hourly run"
# G52: the trips' check gets the hourly success ping too, while the guard runs and nothing tripped (its queue
# empty): its period stays an hour, so a guard dead for good shows there, and a reset is not its only ping.
[ -z "$GUARD_HC_URL" ] || [ "$HOURLY" = 0 ] || [ -e "$STATE/claude-vm-guard.tripped" ] ||
  ! guard_up ||
  ( BOX_HC_UPDATES_URL="$GUARD_HC_URL" OUTBOX="$GQ"; ping_ok "$NAME: OK: the guard runs, no trip" )
put "$P.last" "$(date +%s)"
