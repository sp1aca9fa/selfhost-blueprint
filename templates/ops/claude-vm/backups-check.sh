#!/usr/bin/env bash
# backups-check: the apps' own local backups, once a day (A75 plan section 11). Root (the folders are the
# apps'); reads only, never changes a backup. backups-check.timer runs it at 12:30, after both apps' daily runs.
# The apps' rules: Tora writes tora-YYYY-MM-DD.db.gz once a day and keeps the last 30 days by date plus the
# first of each month (tora-v2 packages/db/src/backup.ts); Saku writes saku-YYYY-MM-DD.db.gz per market
# session and in its weekly Sunday run, and keeps the newest 30 plus the first of each month (saku
# docs/backups.md). Neither prunes a copy dated within 30 days. Per app:
#  - folder: TORA_BACKUP_DIR / SAKU_BACKUP_DIR in claude-vm.conf, else the app's default under OWNER_USER's
#    home (never read from the apps' .env); missing, empty or unreadable never passes
#  - fresh: Tora's newest copy at most 36 h old (plan section 11); Saku's newest dated 3 days before today
#    or later (none on US market holidays; its own rule allows 3 with the weekly run: docs/backups.md
#    "Check the age"). Dates after tomorrow are left out, as Saku's own copy rule does.
#  - whole: the newest is not empty and gzip -t passes
#  - kept: no copy dated within the last 30 days that the last run saw is gone; once this check has seen the
#    folder for 30 days, the oldest copy is dated 29 days ago or earlier
#  - private: others cannot list the folder, nor read a copy through it
# One line per app, then "backups-check: OK" or "backups-check: FAIL (<n> apps)"; each failing app alerts
# (box-common, once a day per app). Exits 0 or 1.
set -Eeuo pipefail
export LC_ALL=C
NAME=backups-check
trap 'echo "$NAME: FAIL: unexpected error (line $LINENO)"; exit 1' ERR
SRC="$(dirname "$(readlink -f "$0")")"
[ $# = 0 ] || { echo "usage: sudo backups-check (no arguments; the timer runs it daily)" >&2; exit 2; }
if [ -f "$SRC/../box/box-common.sh" ]; then . "$SRC/../box/box-common.sh"; else . "$SRC/../box-common.sh"; fi
. "$SRC/claude-vm-common.sh"
need_root
load_conf || exit 1
[ -r "$VMCONF" ] || { alert_once backups-conf "cannot read $VMCONF: the backups are unchecked"; exit 1; }
. "$VMCONF"
TODAY="$(date +%F)" NOW="$(date +%s)"
day() { date -d "$TODAY $1 days" +%F; }

# The folder of app $1 from conf value $2: an absolute path without '..', else the app's default.
folder() {
  local h
  if [ -n "$2" ]; then
    [[ "$2" =~ ^/[A-Za-z0-9._/-]+$ ]] && [[ "$2" != *..* ]] || { echo "bad"; return 0; }
    echo "$R$2"
  else
    [[ "${OWNER_USER:-}" =~ ^[a-z_][a-z0-9_-]{0,31}$ ]] && h="$(getent passwd "$OWNER_USER" | cut -d: -f6)" && [ -n "$h" ] || { echo "bad"; return 0; }
    echo "$R$h/.local/share/$1/backups"
  fi
}

check_app() { # <app> <folder>: fills MISS, prints its line
  local app="$1" d="$2" f x m dates=() seen=() gone=() newest old since age
  MISS=()
  if [ "$d" = bad ]; then MISS+=("its folder is unknown: set ${app^^}_BACKUP_DIR in $VMCONF (an absolute path), or OWNER_USER"); return; fi
  [ -d "$d" ] || { MISS+=("$d is missing"); return; }
  [ -r "$d" ] && [ -x "$d" ] || { MISS+=("$d cannot be read"); return; }
  for f in "$d/$app"-????-??-??.db.gz; do
    [ -f "$f" ] && [ ! -L "$f" ] || continue
    x="${f##*/$app-}" x="${x%.db.gz}"
    [ "$(date -d "$x" +%F 2>/dev/null)" = "$x" ] || continue
    dates+=("$x")
  done
  # Private: others may neither list the folder nor open a copy through it (names are guessable). A folder
  # above it, up to /, that others cannot pass (no o+x) makes it private whatever its own mode (fix 1b
  # item 22); else an alert names the command that closes it.
  m="$(stat -c %a "$d")" priv=0 x="$d"
  while [ "$x" != "$R" ] && [ "$x" != / ] && [ -n "$x" ]; do
    x="$(dirname "$x")"
    [ "$x" != "$R" ] || x="$R/"
    [ $((8#$(stat -c %a "$x") & 1)) != 0 ] || { priv=1; break; }
    [ "$x" != "$R/" ] || break
  done
  if [ "$priv" = 0 ]; then
    [ $((8#$m & 4)) = 0 ] || MISS+=("others can list $d (mode $m): run chmod 700 ${d#"$R"}")
    if [ $((8#$m & 1)) != 0 ]; then
      for x in "${dates[@]}"; do [ $((8#$(stat -c %a "$d/$app-$x.db.gz") & 4)) = 0 ] || { MISS+=("others can read the copies in $d (folder mode $m, $app-$x.db.gz readable): run chmod 700 ${d#"$R"}"); break; }; done
    fi
  fi
  # Kept: the names the last run saw, dated within 30 days (Tora keeps date > today-30), must still be here.
  old="$(day -29)"
  if [ -r "$STATE/backups-check.$app.seen" ]; then
    mapfile -t seen <"$STATE/backups-check.$app.seen"
    for x in "${seen[@]}"; do
      [[ "$x" =~ ^[0-9]{4}-[0-9]{2}-[0-9]{2}$ ]] && ! [[ "$x" < "$old" ]] && ! in_list "$x" "${dates[@]}" || continue
      gone+=("$x")
    done
  fi
  [ ${#gone[@]} = 0 ] || MISS+=("copies dated within 30 days are gone: ${gone[*]}")
  mkdir -p "$STATE"
  { [ ${#dates[@]} = 0 ] || printf '%s\n' "${dates[@]}"; } >"$STATE/backups-check.$app.seen.new" && mv -f "$STATE/backups-check.$app.seen.new" "$STATE/backups-check.$app.seen"
  [ ${#dates[@]} -gt 0 ] || { MISS+=("no $app-<date>.db.gz in $d"); return; }
  [ -s "$STATE/backups-check.$app.since" ] || echo "$TODAY" >"$STATE/backups-check.$app.since"
  since="$(head -1 "$STATE/backups-check.$app.since")"
  if [[ "$since" =~ ^[0-9]{4}-[0-9]{2}-[0-9]{2}$ ]] && ! [[ "$since" > "$(day -30)" ]]; then
    x="$(printf '%s\n' "${dates[@]}" | sort | head -1)"
    ! [[ "$x" > "$old" ]] || MISS+=("the oldest copy is $x: under 30 days kept")
  fi
  # Fresh and whole: the newest by its date (after tomorrow left out).
  newest="$(printf '%s\n' "${dates[@]}" | awk -v t="$(day 1)" '$0 <= t' | sort | tail -1)"
  [ -n "$newest" ] || { MISS+=("every copy is dated after tomorrow"); return; }
  f="$d/$app-$newest.db.gz"
  if [ "$app" = tora ]; then
    age=$((NOW - $(stat -c %Y "$f")))
    [ "$age" -le $((36 * 3600)) ] || MISS+=("the newest copy ($app-$newest.db.gz) is $((age / 3600)) h old (over 36 h)")
  else
    ! [[ "$newest" < "$(day -3)" ]] || MISS+=("the newest copy is dated $newest (over 3 days before today)")
  fi
  if [ ! -s "$f" ]; then MISS+=("$app-$newest.db.gz is empty")
  elif ! timeout 600 gzip -t "$f" 2>/dev/null; then MISS+=("$app-$newest.db.gz fails gzip -t"); fi
  echo "$NAME: $app: newest $newest, ${#dates[@]} copies in $d"
}

BAD=0
for app in tora saku; do
  k="${app^^}_BACKUP_DIR"
  check_app "$app" "$(folder "$app" "${!k:-}")"
  if [ ${#MISS[@]} = 0 ]; then echo "$NAME: $app: OK"
  else
    BAD=$((BAD + 1))
    alert_once "backups-$app" "$app: $(printf '%s; ' "${MISS[@]}" | sed 's/; $//')"
  fi
done
mkdir -p "$STATE" && echo "$NOW" >"$STATE/backups-check.last"
if [ "$BAD" = 0 ]; then echo "$NAME: OK"; else echo "$NAME: FAIL ($BAD apps)"; exit 1; fi
