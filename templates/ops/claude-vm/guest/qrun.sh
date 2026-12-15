#!/usr/bin/env bash
# qrun: runs a heavy check (a test suite, a typecheck, a build) once one of the VM's check slots is free,
# so the box's apps and the other sessions keep their share (A75 plan section 9; docs/claude-vm.md
# section 5). Installed as /usr/local/bin/qrun.
#   qrun <command> [args...]   waits for a free slot, then runs the command holding it; exits with its code
#   qrun --status              how many slots are busy
# The slots: QRUN_SLOTS in /etc/claude-session/qrun.conf (root's, from the host's claude-vm.conf; not in
# /etc/claude-vm, which the managed Read deny closes to a session, W148) and one lock
# file each, /run/qrun/slot.<n> (root 0644, made by the guest setup and at each boot by tmpfiles.d), opened
# read-only (flock needs no write). The command keeps its slot until it ends, and so does anything it leaves
# running in the background. A missing conf or slot file is an error (exit 125), never a free slot; so is a
# lock that fails for any reason but another holder (W148 plan 7d: flock -E 75, only 75 is busy).
set -euo pipefail
R="${GUEST_ROOT:-}"
die() { echo "qrun: $*" >&2; exit 125; }
usage() { echo "usage: qrun <command> [args...] | qrun --status" >&2; exit "$1"; }
[ -z "$R" ] || [ -e "$R/.guest-test-root" ] || die "GUEST_ROOT is set but $R/.guest-test-root is missing"
CONF="$R/etc/claude-session/qrun.conf" DIR="$R/run/qrun"

case "${1:-}" in
  "") usage 2 ;;
  -h | --help) usage 0 ;;
  --status) [ $# = 1 ] || usage 2 ;;
  --) shift; [ $# -ge 1 ] || usage 2 ;;
  -*) usage 2 ;;
esac

n=""
{ while IFS='=' read -r k v; do [ "$k" != QRUN_SLOTS ] || n="$v"; done <"$CONF"; } 2>/dev/null || die "cannot read /etc/claude-session/qrun.conf"
[[ "$n" =~ ^[1-9]$ ]] || die "QRUN_SLOTS='$n' in /etc/claude-session/qrun.conf is not 1-9"
for ((i = 1; i <= n; i++)); do
  [ -f "$DIR/slot.$i" ] && [ -r "$DIR/slot.$i" ] || die "no slot file /run/qrun/slot.$i (the guest setup and boot make them)"
done

if [ "$1" = --status ]; then
  b=0
  for ((i = 1; i <= n; i++)); do
    exec 8<"$DIR/slot.$i" || die "cannot open /run/qrun/slot.$i"
    rc=0; flock -n -E 75 8 || rc=$?
    exec 8<&-
    case "$rc" in 0) ;; 75) b=$((b + 1)) ;; *) die "cannot lock /run/qrun/slot.$i (flock exit $rc)" ;; esac
  done
  echo "qrun: $b of $n slots busy"
  exit 0
fi

said=0
while :; do
  for ((i = 1; i <= n; i++)); do
    exec 9<"$DIR/slot.$i" || die "cannot open /run/qrun/slot.$i"
    # The command inherits fd 9 and with it the lock: it frees the slot when it (and what it left) ends.
    rc=0; flock -n -E 75 9 || rc=$?
    [ "$rc" != 0 ] || exec "$@"
    [ "$rc" = 75 ] || die "cannot lock /run/qrun/slot.$i (flock exit $rc)"
    exec 9<&-
  done
  [ "$said" = 1 ] || { echo "qrun: waiting ($n of $n busy)" >&2; said=1; }
  sleep 2
done
