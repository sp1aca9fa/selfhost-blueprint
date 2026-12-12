#!/bin/bash
# The managed hooks' dispatcher in Claude's VM (A75 plan section 4), at /etc/claude-code/hooks/dispatch:
#   dispatch <repo> <script>    (the hook's JSON on stdin, as Claude Code sends it)
#   dispatch base <script>      the blueprint's tools/<script> from root's base copy (vm-parity gap 3)
#   dispatch all <script>       a VM script from /etc/claude-code/hooks/all/, in every repo's sessions
# Only managed hooks run (allowManagedHooksOnly), so each repo's guard hooks are declared in the managed
# settings and run from root-owned copies in /etc/claude-code/hooks/<repo>/, never from the repo. A repo's
# hook runs only in that repo's sessions: CLAUDE_PROJECT_DIR is its main checkout or a folder under it (its
# worktrees); base and all run in any session under /home/claude/code, and the slug gate (base
# agent-slug-gate.mjs, it needs no repo) in every session, wherever it was started (fix round 1 item 7: a
# session started in ~ or /tmp met no slug gate). A missing copy or an unknown kind
# blocks (exit 2): a guard fails closed. base and all run with CLAUDE_VM_HOOK_GIT=strict (the git wrapper then
# runs git only in recorded git folders and their worktrees, F-1) and without CLAUDE_PROJECT_DIR: the stop
# gate and its tracker then take the root from the hook's cwd, the session's worktree (with it, Claude Code
# may name the main checkout, and the gate would compare the wrong tree: silently inert).
# base and all scripts' stderr reaches Claude Code as before and, each line cleaned (at most 20 lines of 500
# characters a run), the journal too (tag claude-vm-hook, fix round 1 item 5): the stop gate allows a stop after
# an error ("stop-gate: allowed after an error: ...") and Claude Code shows that only in verbose mode; claude-vm
# status counts those lines over 24 h. The script's exit code is kept (pipefail; the logging side always 0).
# Copies: tora-v2/no-turso.py from tora-v2 .claude/hooks at GitHub main cc15d6f (2026-12-03).
set -u
R="${GUEST_ROOT:-}"
[ -z "$R" ] || [ -e "$R/.guest-test-root" ] || { echo "dispatch: GUEST_ROOT is set without .guest-test-root" >&2; exit 2; }
name='^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$'
[ $# = 2 ] && [[ "$1" =~ $name ]] && [[ "$2" =~ $name ]] && [[ "$1$2" != *..* ]] || { echo "dispatch: bad arguments: blocked" >&2; exit 2; }
run=(/usr/bin/env -u CLAUDE_PROJECT_DIR CLAUDE_VM_HOOK_GIT=strict)
case "$1" in
  base | all)
    [ "$1 $2" = "base agent-slug-gate.mjs" ] || case "${CLAUDE_PROJECT_DIR:-$PWD}/" in "$R"/home/claude/code/?*/*) ;; *) exit 0 ;; esac
    if [ "$1" = all ]; then f="$R/etc/claude-code/hooks/all/$2"; else
      # One resolved copy, so a script's imports come from the same commit even across a swap of current.
      f="$(readlink -f "$R/opt/claude-vm/base/current/tools/$2")" || f=""
      [[ "$f" =~ ^"$R"/opt/claude-vm/base/[0-9a-f]{40}/tools/[^/]+$ ]] && [ -f "$f" ] && [ ! -L "$f" ] &&
        [ "$(stat -c %u "$f")" = "$([ -z "$R" ] && echo 0 || id -u)" ] ||
        { echo "dispatch: the base copy of $2 is missing (claude-vm status): blocked" >&2; exit 2; }
    fi ;;
  *)
    top="/home/claude/code/$1"
    case "${CLAUDE_PROJECT_DIR:-}" in "$top" | "$top"/*) ;; *) exit 0 ;; esac
    f="$R/etc/claude-code/hooks/$1/$2" run=() ;;
esac
[ -f "$f" ] || { echo "dispatch: the guard $1/$2 is missing: blocked" >&2; exit 2; }
case "$2" in
  *.py) cmd=(/usr/bin/python3 -I "$f") ;;
  *.js | *.mjs) cmd=("$R/opt/claude-vm/node" "$f") ;;
  *) echo "dispatch: no interpreter for $2: blocked" >&2; exit 2 ;;
esac
[ "${#run[@]}" != 0 ] || exec "${cmd[@]}"
errlog() { # each stderr line to stderr, and the first 20 cleaned to the journal
  local l n=0
  while IFS= read -r l || [ -n "$l" ]; do
    printf '%s\n' "$l" >&2
    [ "$n" -lt 20 ] || continue
    n=$((n + 1))
    l="$(printf %s "$l" | tr -c '\40-\176' '?' | head -c 500)"
    "$R/usr/bin/logger" -t claude-vm-hook -- "$1: $l" 2>/dev/null || true
  done
  return 0
}
set -o pipefail
{ "${run[@]}" "${cmd[@]}" 2>&1 1>&3 3>&- | errlog "$1/$2"; } 3>&1
