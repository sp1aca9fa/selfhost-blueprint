#!/bin/bash
# ssh-unlock [-t 2h] [command...]: type the ssh key's passphrase once, for this terminal only.
#   ssh-unlock                 opens a shell where ssh, scp and git push do not ask; `exit` locks again
#   ssh-unlock -t 30m          the same for 30 minutes (default 2h, at most 8h)
#   ssh-unlock <command...>    unlocked while that one command runs (how the owner's step scripts use it)
# Locked again by itself at the first of: the shell or command ends, its window closes (within about 10 s), the time
# is up. Nothing is saved: the key sits in the memory of an ssh-agent started for this shell alone, whose socket is a
# private folder in ~/.ssh. Claude's sessions cannot use it: their commands see no ~/.ssh and may open no such socket
# (docs/main-pc.md). A program you start yourself in the unlocked terminal can, so start Claude Code in another one.
# The box's own sudo password is another password, asked by the step scripts themselves (box-sudo.sh). Linked as ~/.local/bin/ssh-unlock, to the base copy.
set -u
say() { echo "ssh-unlock: $*" >&2; }

if [ "${1:-}" = --inner ]; then   # runs inside the agent: load the key, then the shell or the command
  shift; life="$1" key="$2"; shift 2
  ssh-add -t "$life" "$key" || { say "the key was not unlocked: nothing run"; exit 1; }
  export SSH_UNLOCK_UNTIL="$(date -d "+$life seconds" +%H:%M)"
  [ $# -eq 0 ] || { "$@"; exit $?; }
  say "unlocked in this terminal until $SSH_UNLOCK_UNTIL, or until you type exit or close it"
  say "start Claude Code in another terminal, not in this one"
  "${SHELL:-/bin/bash}"; s=$?
  exit "$s"
fi

main() {
  local life=7200 key="${SSH_UNLOCK_KEY:-$HOME/.ssh/id_ed25519}" n u s
  if [ "${1:-}" = -t ]; then
    [[ "${2:-}" =~ ^([1-9][0-9]{0,3})([mh])$ ]] || { say "usage: ssh-unlock [-t 30m|2h] [command...]"; return 2; }
    n="${BASH_REMATCH[1]}" u="${BASH_REMATCH[2]}"; shift 2
    [ "$u" = h ] && life=$((n * 3600)) || life=$((n * 60))
    [ "$life" -le 28800 ] || { say "at most 8h"; return 2; }
  fi
  case "${1:-}" in -*) say "usage: ssh-unlock [-t 30m|2h] [command...]"; return 2 ;; esac
  # Already unlocked here (a step script started in an unlocked terminal): no second passphrase.
  if [ -n "${SSH_UNLOCK_UNTIL:-}" ] && ssh-add -l >/dev/null 2>&1; then
    [ $# -gt 0 ] || { say "already unlocked until $SSH_UNLOCK_UNTIL"; return 0; }
    "$@"; return $?
  fi
  [ -f "$key" ] || { say "no key at $key"; return 1; }
  dir="$(mktemp -d "$HOME/.ssh/unlock-XXXXXXXX")" || { say "cannot make a folder in ~/.ssh"; return 1; }
  trap 'rm -rf -- "$dir"' EXIT
  ssh-agent -a "$dir/agent" -t "$life" "$BASH" "$(readlink -f "$0")" --inner "$life" "$key" "$@"; s=$?
  [ $# -gt 0 ] || say "locked again"
  return "$s"
}
main "$@"; exit $?
