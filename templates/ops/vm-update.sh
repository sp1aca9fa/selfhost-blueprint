#!/bin/bash
# vm-update <commit> [--without=<repo>] [--installer-read=<id>]: puts a pushed blueprint commit on Claude's VM, in one go and one log.
#   1 push private/ and main   2 move the base copy   3 copy the files to the box   4 install   5 verify   6 enable
# A commit that adds a repo: step 3 also makes its keys and waits while the owner adds them on GitHub (repo-keys.sh; Ctrl+C
# there leaves the VM as it was), step 4 also clones it. A stop after that takes it out again by itself (end, below; exit 1),
# so that the others come back. --without=<repo> leaves a private repo and those nested in it out of the box's lists: needed
# by every later run while that repo is broken. Last, the Go step
# (go-step.sh): exit 3 when only that failed.
# Asks for the ssh passphrase (ssh-unlock; not at all in an unlocked terminal) and the box's sudo password (box-sudo.sh)
# once each, both at the start, before anything is done; says when you can leave, then about 1 hour alone, the PC awake. Stops at the first step that fails
# and says which; verify's FAIL means no enable. Safe to run again: each step looks first.
# The log: <blueprint>/run-logs/vm-update-<time>.log. Linked as ~/.local/bin/vm-update, to the base copy:
# a Claude session cannot change what runs here, only the owner's push can. `main` is read whole before it runs.
set -u
say() { printf '\nvm-update: %s\n' "$*"; }
stop() { say "STOPPED at step $step of 6: $*"; echo 'vm-update: tell Claude "vm-update, check the logs"'; exit 1; }

# Runs on the box as root, under one sudo (box_script).
box_part() { cat <<'BOX'
set -u
say() { printf "\nvm-update: %s\n" "$*"; }
d="${1%/*}" names="" new=() st="${BOX_ROOT:-}/var/lib/selfhost-box"; out="$(mktemp)" || exit 1
trap 'rm -f -- "$out"' EXIT
run() { "$@" 2>&1 | tee -p "$out"; return "${PIPESTATUS[0]}"; }
# end <step> <what> [back]: every stop. With a new repo ($names) and "back": it is taken out again by itself, once, but only
# when the sessions are down (no enabled mark) and the guard has not tripped. repo-keys.sh back does it, here and by hand.
end() {
  local r l
  say "STOPPED at step $1 of 6 ($2)"; echo "vm-update: the lines that count:"
  grep -aE 'FAIL|ALARM|HIT|NOT WORKING|cause:' "$out" | tail -n 25
  [ -n "$names" ] || exit 1
  if [ "${3:-}" = back ] && [ ! -e "$st/claude-vm-enabled" ] && [ ! -e "$st/claude-vm-guard.tripped" ]; then
    say "taking $names out again, so that the others come back (about 1 hour; $(date +%H:%M))"
    for r in $names; do [ "$r" = "${names##* }" ] || run "$d/repo-keys.sh" without "$r"; done
    if run "$d/repo-keys.sh" back "${names##* }"; then
      l="$(tail -n 1 "$out")"; say 'tell Claude "vm-update, check the logs"'
      echo "vm-update: ${names// /, } left out, up again: ${l##*up: }"; exit 4
    fi
    say "taking $names out again failed too (above): it is not tried again by itself"
  fi
  say "the same line again goes on from here"; "$d/repo-keys.sh" way $names; exit 1
}
# The last step, its result line the last one. A source with no go-step.sh (a commit from before it): nothing to do.
go() {
  local s=0 l
  [ -f "$d/go-step.sh" ] || exit 0
  say "last: Go in the VM ($(date +%H:%M))"
  run "${VM_UPDATE_GO:-/usr/local/lib/selfhost-box/claude-vm/go-step.sh}" || s=$?
  l="$(tail -n 1 "$out")"
  [ "$s" != 0 ] || [[ "$l" != "Go: PASS"* ]] || exit 0
  [[ "$l" == "Go: FAIL"* ]] || l="Go: FAIL no result line (exit $s)"
  say "only Go failed: the VM and its phone sessions are up, with the Go they had. Tell Claude \"vm-update, check the logs\"; the same line again tries Go alone"
  echo "$l"; exit 3
}
if [ -f "$d/repo-keys.sh" ]; then # main has looked at the keys (keys_wait)
  new=(--new-repos)
  # recorded on the box too, until a good enable; said now, since after a dropped connection nothing more is
  if r="$("$d/repo-keys.sh" new)"; then names="$(echo $r)"; [ -z "$names" ] || "$d/repo-keys.sh" way $names
  else say "which repos are new is not known, so a stop names no way back: $r"; fi
fi
say "step 4 of 6: install (up to 20 min; $(date +%H:%M))"
run "$1" ${new[@]+"${new[@]}"}; s=$?
if [ "$s" != 0 ] && grep -q 'run install again once it ends' "$out"; then
  say "another job holds the box: waiting 10 minutes, then install once more ($(date +%H:%M))"; sleep "${VM_UPDATE_WAIT:-600}"; run "$1" ${new[@]+"${new[@]}"}; s=$?
fi
if [ "$s" = 75 ] || { [ "$s" != 0 ] && grep -q 'run install again once it ends' "$out"; }; then end 4 "install, exit $s: another job holds the box"; fi
[ "$s" = 0 ] || end 4 "install, exit $s" back
if ! grep -q 'stage 1 done, run verify$' "$out"; then
  say "DONE: the box already had all of it; the sessions kept running, no verify needed"; rm -f -- "$st/claude-vm-new-repos"; go; fi
if [ "${#new[@]}" = 1 ]; then
  run "$d/repo-keys.sh" cloned; s=$?
  if [ "$s" = 10 ]; then
    say "step 4 of 6, new repos: clone them and copy their to-do lists ($(date +%H:%M))"
    for t in 1 2 3; do
      run claude-vm setup-repos && break
      [ "$t" != 3 ] || end 4 "claude-vm setup-repos, 3 times; phone sessions stay down until a verify passes" back
      say "setup-repos failed ($t of 3): once more in ${VM_UPDATE_REPOS_WAIT:-30} s"; sleep "${VM_UPDATE_REPOS_WAIT:-30}"
    done
    run "$d/repo-keys.sh" copies || end 4 "the to-do copies; phone sessions stay down until a verify passes" back
  elif [ "$s" != 0 ]; then say "whether a repo still has to be cloned is not known: going on, verify looks at each"; fi
fi
say "step 5 of 6: verify (about 25 min; $(date +%H:%M)); phone sessions are down until step 6"
run claude-vm verify || end 5 "verify; phone sessions stay down until a verify passes" back
grep -qE '^verify: PASS \([0-9]+ of [0-9]+\)' "$out" || end 5 "verify said no PASS line" back
notes="$(grep -aE 'NOT WORKING|usage reading: .* unknown' "$out")"
say "step 6 of 6: enable ($(date +%H:%M))"
run claude-vm enable || end 6 "enable, though verify passed: within 1 hour, on the box: sudo claude-vm enable"
rm -f -- "$st/claude-vm-new-repos"
say "DONE ($(date +%H:%M)): installed, verified, enabled"
[ -z "$notes" ] || { echo "vm-update: not a stop, for Claude to read:"; printf '%s\n' "$notes"; }
go
BOX
}

# After the copy: a new repo's keys, before anything is installed. The wait ends after 1 hour in all, so that the ssh key
# (unlocked for 2) still opens the last connection.
keys_wait() {
  local s end=$((SECONDS + ${VM_UPDATE_KEYS_WAIT:-3600}))
  [ -f "$base/templates/ops/claude-vm/repo-keys.sh" ] || return 0 # a commit from before it
  while :; do
    box_script repo-keys 'exec "$1" check' '~/claude-vm-src/repo-keys.sh'; s=$?
    [ "$s" != 0 ] || return 0
    [ "$s" = 10 ] || stop "the keys could not be looked at; nothing installed: the VM and its sessions are as before"
    box_drain
    say "add them, then press Enter here (Ctrl+C stops: the VM and its sessions are as before)"
    [ "$SECONDS" -lt "$end" ] && IFS= read -rs -t "$((end - SECONDS))" _ </dev/tty ||
      stop "no Enter for 1 hour; nothing installed: the VM and its sessions are as before. Add the keys, then the same line again"
  done
}

main() {
  local self base main sha="" read=() without=() step=1 s a use="usage: vm-update <commit, 40 characters> [--without=<repo>] [--installer-read=<id>]"
  self="$(readlink -f "$0")"; base="$(cd "$(dirname "$self")/../.." && pwd -P)"
  for a; do
    if [[ "$a" =~ ^[0-9a-f]{40}$ ]] && [ -z "$sha" ]; then sha="$a"
    elif [[ "$a" == --installer-read=* ]] && [ "${#read[@]}" = 0 ]; then read=("$a")
    elif [[ "$a" =~ ^--without=([A-Za-z0-9][A-Za-z0-9._-]*)$ ]]; then without+=("${BASH_REMATCH[1]}")
    else echo "vm-update: unknown option $a" >&2; echo "$use" >&2; exit 2; fi
  done
  [ -n "$sha" ] || { echo "$use" >&2; exit 2; }
  main="$(git -C "$base" config claudebase.main)" && [ -d "$main/.git" ] || { echo "vm-update: run the base copy's script (~/.local/bin/vm-update), not $self" >&2; exit 2; }
  . "$(dirname "$self")/box-sudo.sh" || exit 1
  box_start vm-update "$self" "$@"
  say "both passwords are in; stay until it says you can leave (a few minutes)"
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
  for a in ${without[@]+"${without[@]}"}; do
    box_script repo-keys 'exec "$1" without "$2"' "~/claude-vm-src/repo-keys.sh $a" || stop "leaving $a out; nothing installed"
  done
  keys_wait
  ssh -o BatchMode=yes box true </dev/null || stop "the ssh key's time ran out (or the box does not answer); nothing installed: the VM and its sessions are as before; the same line again"
  say "you can leave now (about 1 hour, the PC awake)"
  step=4; box_script vm-update "$(box_part)" '~/claude-vm-src/install.sh'; s=$?
  box_forget
  [ "$s" != 255 ] || stop "or later: the connection to the box dropped; the step it was in goes on to its end there, no later one starts: run the same line again in about 40 minutes"
  [ "$s" != 4 ] || exit 1 # a new repo taken out again: its lines are the last
  [ "$s" = 0 ] || [ "$s" = 3 ] || echo 'vm-update: tell Claude "vm-update, check the logs"'
  exit "$s"
}
main "$@"; exit
