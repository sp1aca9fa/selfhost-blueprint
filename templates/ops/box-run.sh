#!/bin/bash
# box-run <name> '<commands>': runs commands on the box as root in one log, run-logs/<name>-<time>.log. Asks for the ssh
# passphrase and the box's sudo password at the start, then nothing more; the commands get no input. For an owner's step
# that has no script of its own, e.g. box-run verify 'claude-vm verify'. The exit code is the commands'. `~` is root's
# home there: write paths in full. When the connection drops, the commands go on to their end on the box.
# Not for a command that asks something itself (a sign-in, a yes): that one keeps ssh -t box.
# Linked as ~/.local/bin/box-run, to the base copy. `main` is read whole before it runs.
set -u
main() {
  local self s
  [ $# = 2 ] && [[ "$1" =~ ^[A-Za-z0-9][A-Za-z0-9._-]{0,60}$ ]] && [ -n "$2" ] || { echo "usage: box-run <name> '<commands>'" >&2; exit 2; }
  self="$(readlink -f "$0")"
  . "$(dirname "$self")/box-sudo.sh" || exit 1
  box_start "$1" "$self" "$@"
  box_script "$1" "("$'\n'"$2"$'\n'') 2>&1 | tee -p /dev/null; exit "${PIPESTATUS[0]}"'; s=$?
  [ "$s" != 255 ] || echo "box-run: the connection to the box dropped; the commands may still be running there"
  echo "box-run: ended (exit $s); tell Claude \"$1, check the logs\""
  exit "$s"
}
main "$@"; exit
