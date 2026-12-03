#!/bin/bash
# The managed hooks' dispatcher in Claude's VM (A75 plan section 4), at /etc/claude-code/hooks/dispatch:
#   dispatch <repo> <script>    (the hook's JSON on stdin, as Claude Code sends it)
# Only managed hooks run (allowManagedHooksOnly), so each repo's guard hooks are declared in the managed
# settings and run from root-owned copies in /etc/claude-code/hooks/<repo>/, never from the repo. A repo's
# hook runs only in that repo's sessions: CLAUDE_PROJECT_DIR is its main checkout or a folder under it (its
# worktrees). A missing copy or an unknown kind blocks (exit 2): a guard fails closed.
# Copies: tora-v2/no-turso.py from tora-v2 .claude/hooks at GitHub main cc15d6f (2026-12-03).
set -u
R="${GUEST_ROOT:-}"
[ -z "$R" ] || [ -e "$R/.guest-test-root" ] || { echo "dispatch: GUEST_ROOT is set without .guest-test-root" >&2; exit 2; }
name='^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$'
[ $# = 2 ] && [[ "$1" =~ $name ]] && [[ "$2" =~ $name ]] && [[ "$1$2" != *..* ]] || { echo "dispatch: bad arguments: blocked" >&2; exit 2; }
top="/home/claude/code/$1"
case "${CLAUDE_PROJECT_DIR:-}" in "$top" | "$top"/*) ;; *) exit 0 ;; esac
f="$R/etc/claude-code/hooks/$1/$2"
[ -f "$f" ] || { echo "dispatch: the guard $1/$2 is missing: blocked" >&2; exit 2; }
case "$2" in
  *.py) exec /usr/bin/python3 -I "$f" ;;
  *.js | *.mjs) exec /opt/claude-vm/node "$f" ;;
  *) echo "dispatch: no interpreter for $2: blocked" >&2; exit 2 ;;
esac
