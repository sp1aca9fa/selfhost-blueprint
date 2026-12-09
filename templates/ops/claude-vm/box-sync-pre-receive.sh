#!/usr/bin/env bash
# box-sync-pre-receive: the pre-receive hook of the box's pub mirrors, run by box-sync-serve's receive-pack
# (core.hooksPath = the root-owned sync-hooks/ beside it; W111 plan piece 4). The PC may create, update, force
# or delete only its own branches, refs/heads/pc/<name> (a name vm-sync-ops and claude-vm-sync accept); any
# other ref in a push (main, vm/*, tags, notes) refuses the whole push.
set -euo pipefail
export LC_ALL=C
n=0
while IFS= read -r l; do
  n=$((n + 1))
  b=""
  [[ "$l" =~ ^[0-9a-f]{40}\ [0-9a-f]{40}\ refs/heads/pc/([A-Za-z0-9_][A-Za-z0-9._/-]{0,195})$ ]] && b="${BASH_REMATCH[1]}"
  if [ -z "$b" ] || [[ "$b/" == *..* || "$b/" == *//* || "$b/" == */.* || "$b/" == *./ || "$b/" == *.lock/* ]] || [ "$n" -gt 1000 ]; then
    echo "box-sync-pre-receive: refused: the box takes only refs/heads/pc/<name> from the PC (not $(printf %s "${l:82}" | tr -c '\40-\176' '?' | head -c 200))" >&2
    exit 1
  fi
done
