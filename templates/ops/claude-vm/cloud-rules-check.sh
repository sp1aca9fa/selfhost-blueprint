#!/usr/bin/env bash
# cloud-rules-check: is GitHub's rule on the public repos still on, whole and as you confirmed it? Once a day by its
# timer, as root; check-rules.py asks GitHub as nobody, with no login. Alerts and the daily success ping go to a
# healthchecks check of their own (RULES_HC_URL). It is pinged by "OK, watching", by "off", and right before each alert
# (healthchecks tells the phone only when a check goes down, so one already down hides the next alert); by nothing else,
# so a lost state or a dead box shows too. Without that address nothing is pinged: the box's shared check is not ours.
#   --known  after `cloud-rehearse.sh real` said OK: takes the rule as it is now as yours, and watches from here on
#   --off    before taking the rule off: no alerts while it is off
# Alerts, once a day each: a FAIL; no full answer for over 47 h (the second missed day); a rule whose "last changed"
# is not the one you confirmed (who may bypass it shows only to the admin), until --known; the rule on after --off.
# Exit 0, 1 (FAIL) or 3 (no answer). State in $STATE: cloud-rules-check.known.<repo>, .off, .full (last full answer), .last,
# .alerts/ (what healthchecks has not taken yet).
set -Eeuo pipefail
export LC_ALL=C
NAME=cloud-rules-check
trap 'echo "$NAME: FAIL: unexpected error (line $LINENO)"; exit 1' ERR
SRC="$(dirname "$(readlink -f "$0")")"
case "$#:${1:-}" in 0: | 1:--off | 1:--known) ;; *) echo "usage: sudo cloud-rules-check [--known | --off]" >&2; exit 2 ;; esac
if [ -f "$SRC/../box/box-common.sh" ]; then . "$SRC/../box/box-common.sh"; else . "$SRC/../box-common.sh"; fi
. "$SRC/claude-vm-common.sh"
need_root
S="$STATE/$NAME" NOW="$(date +%s)" BAD=0 rc=0 MODE="${1:-}"
put() { mkdir -p "$STATE" && echo "$2" >"$S.$1.new" && mv -f "$S.$1.new" "$S.$1"; }
finish() { send; put last "$NOW"; echo "$NAME: $2"; exit "$1"; }
[ "$MODE" != --off ] || { put off "$NOW"; echo "$NAME: off: no alerts while the rule is off"; exit 0; }
load_conf || exit 1
load_vm_conf || { RULES_HC_URL=""; echo "$NAME: $VMWHY: alerts go to the box's own check"; }
# Set up = it has its address, or a confirmed rule from when it had one; before that nobody is alerted.
SETUP=1
if [ -n "$RULES_HC_URL" ]; then BOX_HC_UPDATES_URL="$RULES_HC_URL" OUTBOX="$S.alerts"
elif [ "$MODE" = --known ]; then echo "$NAME: FAIL: RULES_HC_URL in $VMCONF is empty or not read: nothing changed"; exit 1
elif ! compgen -G "$S.known.*" >/dev/null; then SETUP=0
else echo "$NAME: RULES_HC_URL is empty: alerts go to the box's own check"; fi
up() { [ -z "$RULES_HC_URL" ] || ping_ok "$NAME: $1"; }
eval "box_$(declare -f alert)"
ALERTS=""
alert() { ALERTS="$ALERTS${ALERTS:+; }$*"; }
send() { [ -z "$ALERTS" ] || { up "an alert follows"; box_alert "$ALERTS"; ALERTS=""; }; }
# An alert healthchecks did not take last time goes first: the success ping below waits for it.
[ "$SETUP" = 0 ] || [ "$MODE" = --known ] || flush || true
STOP="disconnect GitHub at claude.ai/customize/connectors (the phone works) and look at each repo's Deploy keys, then tell Claude"

OUT="$(timeout 300 runuser -u nobody -- /usr/bin/python3 -I -B "$SRC/check-rules.py" 2>&1 | clean)" || rc=$?
echo "$OUT"
# The last line must say the same as the exit code: a crash of python ends 1 too, and says nothing about the rule.
case "$rc:${OUT##*$'\n'}" in "0:check-rules: the rule is on in "*) V=ok ;; "1:check-rules: FAIL in "*) V=fail ;; *) V=none ;; esac
DATES="$(sed -nE 's/^([A-Za-z0-9._/-]+): rule: OK \(.*; last changed ([0-9TZ:-]+)\)$/\1 \2/p' <<<"$OUT")"

if [ "$MODE" = --known ]; then
  [ "$V" = ok ] && [ -n "$DATES" ] || { echo "$NAME: FAIL: the rule is not on in every repo, or GitHub gave no full answer (above): nothing changed"; exit 1; }
  CONF="$VMCONF" hc_log "$NAME: the rule was confirmed" || { echo "$NAME: nothing changed"; exit 1; }
  while read -r slug d; do
    old="$(cat "$S.known.${slug/\//_}" 2>/dev/null)" || old=""
    [ -z "$old" ] || [ "$old" = "$d" ] || echo "$slug: changed on $d, you had confirmed $old"
    put "known.${slug/\//_}" "$d"
  done <<<"$DATES"
  put full "$NOW"
  rm -f "$S.off"
  flush || true
  up "OK, watching"
  finish 0 "OK, watching"
fi
[ "$SETUP" = 1 ] || finish 0 "not set up yet (RULES_HC_URL is empty): nobody is alerted"
if [ -e "$S.off" ]; then
  [ "$V" != ok ] || { alert_once cloud-rules-off "the rule is on in every repo, but this check was switched off: see that each rule's page shows only Deploy keys in its bypass list, run cloud-rehearse.sh real on the PC, then sudo cloud-rules-check --known"; finish 1 FAIL; }
  up off
  finish 0 "off (sudo cloud-rules-check --known once the rule is on again)"
fi

if [ "$V" = fail ]; then
  BAD=1 f="$(grep ': FAIL: ' <<<"$OUT")"
  alert_once cloud-rules "${f//$'\n'/; }: $STOP"
fi
while read -r slug d; do
  [ -n "$slug" ] || continue
  [ "$d" != "$(cat "$S.known.${slug/\//_}" 2>/dev/null)" ] || continue
  BAD=1
  alert_once "cloud-rules-changed-$slug" "the rule in $slug was changed on $d and you have not confirmed it: if that was not you, $STOP; if it was, see that the rule's page shows only Deploy keys in its bypass list, run cloud-rehearse.sh real on the PC, then sudo cloud-rules-check --known"
done <<<"$DATES"

if [ "$V" != none ] && ! grep -q ': NO ANSWER: ' <<<"$OUT"; then put full "$NOW"
else
  t="$(cat "$S.full" 2>/dev/null)" || t=""
  if [[ "$t" =~ ^[1-9][0-9]{0,11}$ ]] && [ "$t" -le "$NOW" ]; then since="$(date -d "@$t" '+%F %H:%M')" ago=" $(((NOW - t) / 3600)) h ago"
  else t=0 since="an unknown date" ago=": unknown"; fi
  [ $((NOW - t)) -le $((47 * 3600)) ] || alert_once cloud-rules-unread "GitHub gave no full answer since $since: the rule is unchecked"
fi
[ "$BAD" = 0 ] || finish 1 FAIL
[ "$V" = ok ] || finish 3 "NO ANSWER (last full answer$ago)"
up "OK, watching"
finish 0 "OK, watching"
