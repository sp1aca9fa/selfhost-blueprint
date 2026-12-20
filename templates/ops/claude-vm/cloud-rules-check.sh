#!/usr/bin/env bash
# cloud-rules-check: is GitHub's rule on the public repos still on and whole? Once a day by its timer, as root; check-rules.py
# asks GitHub as nobody, with no login. [--off]: stop watching (before taking the rule off). It watches from the first run
# that is all OK; before that it alerts nobody. Alerts (box-common, once a day each): a FAIL; no full answer for over 47 h
# (the second missed day); a rule whose "last changed" moved, on three days, since who may bypass it shows only to the admin.
# Exit 0, 1 (FAIL) or 3 (no answer). State in $STATE: cloud-rules-check.on, .full (last full answer), .changed.<repo>, .last.
set -Eeuo pipefail
export LC_ALL=C
NAME=cloud-rules-check
trap 'echo "$NAME: FAIL: unexpected error (line $LINENO)"; exit 1' ERR
SRC="$(dirname "$(readlink -f "$0")")"
case "$#:${1:-}" in 0: | 1:--off) ;; *) echo "usage: sudo cloud-rules-check [--off]" >&2; exit 2 ;; esac
if [ -f "$SRC/../box/box-common.sh" ]; then . "$SRC/../box/box-common.sh"; else . "$SRC/../box-common.sh"; fi
. "$SRC/claude-vm-common.sh"
need_root
S="$STATE/$NAME" NOW="$(date +%s)" TODAY="$(date +%F)" BAD=0 rc=0
[ $# = 0 ] || { rm -f "$S.on"; echo "$NAME: off: no alerts until a run is OK again"; exit 0; }
load_conf || exit 1
put() { mkdir -p "$STATE" && echo "$2" >"$S.$1.new" && mv -f "$S.$1.new" "$S.$1"; }
finish() { put last "$NOW"; echo "$NAME: $2"; exit "$1"; }
STOP="disconnect GitHub at claude.ai/customize/connectors (the phone works), then tell Claude"

OUT="$(timeout 300 runuser -u nobody -- /usr/bin/python3 -I -B "$SRC/check-rules.py" 2>&1 | clean)" || rc=$?
echo "$OUT"
# The last line must say the same as the exit code: a crash of python ends 1 too, and says nothing about the rule.
case "$rc:${OUT##*$'\n'}" in "0:check-rules: the rule is on in "*) V=ok ;; "1:check-rules: FAIL in "*) V=fail ;; *) V=none ;; esac
WATCH=1
[ -e "$S.on" ] || WATCH=0
[ "$WATCH" = 1 ] || [ "$V" = ok ] || finish 0 "not watching yet (no run has been OK)"

if [ "$V" = fail ]; then
  BAD=1 f="$(grep ': FAIL: ' <<<"$OUT")"
  alert_once cloud-rules "${f//$'\n'/; }: $STOP"
fi
# .changed.<repo>: "<known date>", or "<known date> <new date> <days told> <last day told>" while a change is being told
while read -r slug d; do
  [ -n "$slug" ] || continue
  f="changed.${slug/\//_}" old="" new="" n=0 day=""
  [ "$WATCH" = 1 ] || { put "$f" "$d"; continue; }
  [ ! -e "$S.$f" ] || read -r old new n day <"$S.$f" || true
  [ "$d" != "$old" ] || continue
  BAD=1
  alert_once "cloud-rules-changed-$slug-$d" "the rule in $slug was changed on $d: if that was not you, $STOP"
  [ "$d" = "$new" ] && [[ "$n" =~ ^[12]$ ]] || n=0 day=""
  [ "$day" = "$TODAY" ] || n=$((n + 1))
  # Told on three days before it counts as known: healthchecks is silent while a check is already down.
  if [ "$n" -ge 3 ]; then put "$f" "$d"; else put "$f" "${old:-unknown} $d $n $TODAY"; fi
done <<<"$(sed -nE 's/^([A-Za-z0-9._/-]+): rule: OK \(.*; last changed ([0-9TZ:-]+)\)$/\1 \2/p' <<<"$OUT")"

if [ "$V" != none ] && ! grep -q ': NO ANSWER: ' <<<"$OUT"; then put full "$NOW"
else
  t="$(cat "$S.full" 2>/dev/null)" || t=""
  if [[ "$t" =~ ^[1-9][0-9]{0,11}$ ]] && [ "$t" -le "$NOW" ]; then since="$(date -d "@$t" '+%F %H:%M')" ago=" $(((NOW - t) / 3600)) h ago"
  else t=0 since="an unknown date" ago=": unknown"; fi
  [ $((NOW - t)) -le $((47 * 3600)) ] || alert_once cloud-rules-unread "GitHub gave no full answer since $since: the rule is unchecked"
fi
[ "$BAD" = 0 ] || finish 1 FAIL
[ "$V" = ok ] || finish 3 "NO ANSWER (last full answer$ago)"
[ "$WATCH" = 1 ] || put on "$TODAY"
finish 0 "OK, watching"
