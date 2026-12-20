#!/bin/bash
# vm-update <commit> [--installer-read=<id>]: puts a pushed blueprint commit on Claude's VM, in one go and one log.
#   1 push private/ and main   2 move the base copy   3 copy the files to the box   4 install   5 verify   6 enable
# Asks for the ssh passphrase once (ssh-unlock; not at all in an unlocked terminal) and the box's sudo password once
# (one sudo holds 4 to 6), both in the first minutes; then about 1 hour alone, the PC awake. Stops at the first step that fails
# and says which; verify's FAIL means no enable. Safe to run again: each step looks first.
# The log: <blueprint>/run-logs/vm-update-<time>.log (run-log). Linked as ~/.local/bin/vm-update, to the base copy:
# a Claude session cannot change what runs here, only the owner's push can. `main` is read whole before it runs.
set -u
say() { printf '\nvm-update: %s\n' "$*"; }
stop() { say "STOPPED at step $step of 6: $*"; echo 'vm-update: tell Claude "vm-update, check the logs"'; exit 1; }

# Runs on the box as root, under one sudo.
box_part() { cat <<'BOX'
set -u
say() { printf "\nvm-update: %s\n" "$*"; }
out="$(mktemp)" || exit 1
trap 'rm -f -- "$out"' EXIT
run() { "$@" 2>&1 | tee "$out"; return "${PIPESTATUS[0]}"; }
end() { say "STOPPED at step $1 of 6 ($2)"; echo "vm-update: the lines that count:"
  grep -aE 'FAIL|ALARM|HIT|NOT WORKING|cause:' "$out" | tail -n 25; exit 1; }
say "step 4 of 6: install (up to 20 min; $(date +%H:%M))"
run "$1"; s=$?
if [ "$s" != 0 ] && grep -q 'run install again once it ends' "$out"; then
  say "another job holds the box: waiting 10 minutes, then install once more ($(date +%H:%M))"; sleep "${VM_UPDATE_WAIT:-600}"; run "$1"; s=$?
fi
[ "$s" = 0 ] || end 4 "install, exit $s"
if ! grep -q 'stage 1 done, run verify$' "$out"; then
  say "DONE: the box already had all of it; the sessions kept running, no verify needed"; exit 0; fi
say "step 5 of 6: verify (about 25 min; $(date +%H:%M)); phone sessions are down until step 6"
run claude-vm verify || end 5 "verify; phone sessions stay down until a verify passes"
grep -qE '^verify: PASS \([0-9]+ of [0-9]+\)' "$out" || end 5 "verify said no PASS line"
notes="$(grep -aE 'NOT WORKING|usage reading: .* unknown' "$out")"
say "step 6 of 6: enable ($(date +%H:%M))"
run claude-vm enable || end 6 enable
say "DONE ($(date +%H:%M)): installed, verified, enabled"
[ -z "$notes" ] || { echo "vm-update: not a stop, for Claude to read:"; printf '%s\n' "$notes"; }
BOX
}

main() {
  local self base main sha read=() step=1 q
  self="$(readlink -f "$0")"; base="$(cd "$(dirname "$self")/../.." && pwd -P)"
  [[ "${1:-}" =~ ^[0-9a-f]{40}$ ]] && sha="$1" || { echo "usage: vm-update <commit, 40 characters> [--installer-read=<id>]" >&2; exit 2; }
  case "${2:-}" in '') ;; --installer-read=*) read=("$2") ;; *) echo "vm-update: unknown option $2" >&2; exit 2 ;; esac
  main="$(git -C "$base" config claudebase.main)" && [ -d "$main/.git" ] || { echo "vm-update: run the base copy's script (~/.local/bin/vm-update), not $self" >&2; exit 2; }
  if [ -z "${VM_UPDATE_LOGGED:-}" ]; then
    exec run-log vm-update env VM_UPDATE_LOGGED=1 "$(dirname "$self")/ssh-unlock.sh" "$self" "$@"; fi

  say "step 1 of 6: push ($(date +%H:%M))"
  [ "$(git -C "$main" rev-parse --verify -q refs/heads/main)" = "$sha" ] ||
    stop "main is not at ${sha:0:7} any more (a newer commit came): ask Claude for the new line; nothing pushed"
  git -C "$main/private" push origin main || stop "the push of private/"
  git -C "$main" push origin "$sha:refs/heads/main" || stop "the push of main"
  step=2; say "step 2 of 6: the base copy"
  (cd ~ && "$base/claude/install.sh" --advance "$sha" ${read[@]+"${read[@]}"}) || stop "the base copy did not move"
  [ "$(git -C "$base" rev-parse HEAD)" = "$sha" ] || stop "the base copy is not at ${sha:0:7}"
  step=3; say "step 3 of 6: copy to the box"
  ssh box 'chmod -R u+w ~/claude-vm-src 2>/dev/null; rm -rf ~/claude-vm-src' || stop "clearing the old copy on the box"
  scp -rq "$base/templates/ops/claude-vm" box:claude-vm-src || stop "the copy to the box"
  ssh box 'chmod -R u+w ~/claude-vm-src' || stop "the copy's rights on the box"
  step=4; q="$(box_part)"; q="${q//\'/\'\\\'\'}"
  say "the box's sudo password next, once; after it you can leave (the PC awake)"
  ssh -o ServerAliveInterval=30 -t box "sudo bash -c '$q' vm-update ~/claude-vm-src/install.sh"; s=$?
  [ "$s" != 255 ] || stop "or later: the connection to the box dropped; run the same line again"
  [ "$s" = 0 ] || echo 'vm-update: tell Claude "vm-update, check the logs"'
  exit "$s"
}
main "$@"; exit
