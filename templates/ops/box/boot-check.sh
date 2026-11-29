#!/usr/bin/env bash
# After every boot (boot-check.timer; docs/home-server.md section 7), the only judge of a trial
# kernel: the checks in problems() pass within 8 min -> committed (GRUB's default, read back); else
# marked bad and back to the committed kernel at once (review finding 4). --fallback (emergency, rescue,
# trial-deadline.timer): a trial kernel with no verdict reboots; the committed one boots and marks it bad.
set -euo pipefail
NAME=boot-check
. "$(dirname "$(readlink -f "$0")")/box-common.sh"

MODE=run
case "${1:-}" in "") ;; --dry-run) DRY=1 ;; --check | --commit-running | --fallback) MODE="${1#--}" ;;
  *) echo "usage: sudo boot-check [--dry-run] | --check | --commit-running | --fallback" >&2; exit 2 ;; esac
need_root
[ "$MODE" != fallback ] || { read -r tk _ tb _ 2>/dev/null <"$TRIAL" && [ "$tk" = "$(uname -r)" ] && [ "$tb" != "$(boot_id)" ] || exit 0
  echo "boot-check: the trial kernel $tk has no verdict: rebooting to the committed kernel"; systemctl reboot --force; exit 0; } # no config read
load_conf || exit 1
# The snapshot is copied first thing in a run, before any check can stop this script: the window
# takes no snapshot on a boot until this copy exists (reboot-window.sh; review round 3, re-review 1).
SNAPS="$RUN/judge"
if [ "$DRY" = 1 ]; then SNAPS="$STATE"; elif [ "$MODE" = run ]; then # a dry run writes nothing
  mkdir -p "$SNAPS" && rm -f "$SNAPS"/*.snap || { alert "cannot write $SNAPS: nothing judged"; exit 1; }
  for f in failed apps serve targets; do [ ! -e "$STATE/$f.snap" ] || cp "$STATE/$f.snap" "$SNAPS/" || rm -f "$SNAPS/$f.snap"; done
fi
kernels || { alert "$WHY"; exit 1; }
commit() {
  local id
  id="$(entry_id "$1")" || { alert "no single GRUB entry for kernel $1: not committed"; return 1; }
  act grub-set-default "$id"
  [ "$DRY" = 1 ] || [ "$(grub-editenv "$GRUBDIR/grubenv" list | sed -n 's/^saved_entry=//p')" = "$id" ] ||
    { alert "kernel $1 passed but grub-set-default did not save it"; return 1; }
  echo "boot-check: OK: kernel $1 committed"
}
[ "$MODE" != commit-running ] || { ! is_bad "$RUNNING" && [ ! -e "$TRIAL" ]; } || { echo "boot-check: FAIL: not committed: kernel $RUNNING is in $BAD, or the trial in $TRIAL waits for its verdict"; exit 1; }
if [ "$MODE" = commit-running ]; then commit "$RUNNING" || exit 1; exit 0; fi
if [ "$MODE" = check ]; then
  members || { echo "boot-check: FAIL: $WHY"; exit 1; }
  for f in failed apps serve targets; do [ -r "$STATE/$f.snap" ] || { echo "boot-check: FAIL: no $STATE/$f.snap (sudo reboot-window --snapshot)"; exit 1; }; done
  echo "boot-check: OK" && exit 0
fi
[ "$DRY" = 1 ] || flush || echo "boot-check: queued alerts not sent yet"

tk="" tb="" ok=1 # ok=0: something was alerted
if [ -f "$TRIAL" ]; then
  read -r tk _ tb _ <"$TRIAL" || true
  if [ -z "$tb" ]; then
    alert "the trial file is unreadable: removed, no kernel judged" && act rm -f "$TRIAL"; tk="" ok=0
  elif [ "$tb" = "$(boot_id)" ]; then
    echo "boot-check: the trial of kernel $tk was armed in this boot: nothing to judge"
    exit 0
  fi
fi
ne="$(next_entry)" || ne="(grubenv unreadable)"
[ -z "$ne" ] || { alert "next_entry was still set after boot ($ne): GRUB did not write grubenv; unset it"
  act grub-editenv "$GRUBDIR/grubenv" unset next_entry || true; ok=0; }
if [ -n "$tk" ] && [ "$tk" != "$RUNNING" ]; then
  mark_bad "$tk" && act rm -f "$TRIAL"
  alert "kernel $tk did not pass its boot (panic, hang, emergency or rescue mode, or no verdict in 25 min; GRUB fell back to $RUNNING): marked bad"
  tk="" ok=0
fi

# One line per problem: "kernel: ..." counts against a trial kernel, "app: ..." alerts only (new
# failures of jobs and member timers, finding 10). Serve config: equal to the snapshot byte for byte;
# targets and apps: those that answered or were active at the snapshot, as copied once at the start
# (a window run during the polls may retake the snapshot; review round 3). A copy that fails is missing.
# (The copy is made right after the config is read, above.)
problems() {
  local j t u
  members || echo "kernel: cannot read the apps: $WHY"
  j="$(tailscale status --json)" || j=""
  grep -qE '"BackendState": *"Running"' <<<"$j" || echo "kernel: Tailscale is not running"
  [ -r "$SNAPS/failed.snap" ] && [ -r "$SNAPS/apps.snap" ] && [ -r "$SNAPS/targets.snap" ] || echo "kernel: no snapshot from before the reboot"
  if ! j="$(tailscale serve status --json)"; then
    echo "kernel: cannot read the Tailscale Serve config" && j=""
  elif [ ! -r "$SNAPS/serve.snap" ] || [ "$j" != "$(cat "$SNAPS/serve.snap")" ]; then
    echo "kernel: the Serve config is not the one from before the reboot"
  fi
  for t in $(cat "$SNAPS/targets.snap" 2>/dev/null); do answers "$t" || echo "kernel: $t does not answer (HTTP ${HTTP:-none})"; done
  for u in $(cat "$SNAPS/apps.snap" 2>/dev/null); do
    [ "$(systemctl is-active "$u")" = active ] || echo "kernel: $u is not active"
  done
  u="$(failed_units)" || { echo "kernel: cannot list the failed units"; return 0; }
  for u in $u; do
    ! grep -qxF "$u" "$SNAPS/failed.snap" "$STATE/failed.boot" 2>/dev/null || continue
    if in_list "$u" "${MEMBERS[@]}" "${JOBS[@]}"; then echo "app: $u failed"; else echo "kernel: $u failed"; fi
  done
}
for i in $(seq 16); do
  p="$(problems)"
  grep -q '^kernel:' <<<"$p" || break
  [ "$i" = 16 ] || sleep 30
done
lines() { sed -n "s/^$1: //p" <<<"$p" | paste -sd';' | sed 's/;/; /g'; }
kp="$(lines kernel)" ap="$(lines app)"
[ "$DRY" = 1 ] || failed_units >"$STATE/failed.boot" || true
if [ -n "$tk" ]; then
  act rm -f "$TRIAL"
  if [ -n "$kp" ]; then
    mark_bad "$tk"
    alert "kernel $tk failed the check after boot, marked bad; back to the committed kernel now: $kp"
    [ -z "$ap" ] || alert "after boot: $ap"
    act reboot-window --now || alert "the reboot back to the committed kernel did not happen (exit $?); the window tries each morning"
    exit 1
  fi
  commit "$tk" || ok=0
else
  if [ -z "$COMMITTED" ] && { is_bad "$RUNNING" || [ -n "$kp" ]; }; then # never a kernel that failed
    alert "GRUB's default is unknown and kernel $RUNNING is marked bad or failed the check: nothing committed (on a good kernel: sudo boot-check --commit-running)"; ok=0
  elif [ -z "$COMMITTED" ]; then
    commit "$RUNNING" || ok=0
  elif [ "$RUNNING" != "$COMMITTED" ]; then
    alert "kernel $RUNNING runs but GRUB's default is $COMMITTED"
    ok=0
  fi
  [ -z "$kp" ] || { alert "after boot: $kp"; ok=0; }
fi
[ -z "$ap" ] || { alert "after boot: $ap"; ok=0; }
[ "$ok" = 1 ] || exit 1
echo "boot-check: OK"
