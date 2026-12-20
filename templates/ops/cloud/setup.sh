#!/usr/bin/env bash
# setup.sh [<home>]: gives a Claude cloud session (A79) the blueprint's agents, commands and rules. Run by stub.sh, the
# cloud environment's setup script, from a fresh copy of the blueprint's main. Default home /root. Always exit 0: what
# failed is in <home>/.claude/cloud-setup-status, which cloud-claude.md makes every session read first.
set -uo pipefail
export LC_ALL=C
HERE="$(dirname "$(readlink -f "$0")")"
B="$(readlink -f "$HERE/../../..")" C="${1:-/root}/.claude" MARK='<!-- selfhost-blueprint cloud setup -->'
S="$C/cloud-setup-status" bad=""
no() { [ -n "$bad" ] || bad="$1"; }
mkdir -p "$C"
echo "cloud setup: NOT FINISHED" >"$S"

commit="$(git -C "$B" log -1 --format='%H of %cs' 2>/dev/null)"
[[ "$commit" =~ ^[0-9a-f]{40}\ of\  ]] || { commit="unknown"; no "blueprint: its commit cannot be read"; }

link() {
  local n
  n="$(find "$B/claude/$1" -maxdepth 1 -name '*.md' ! -name README.md 2>/dev/null | wc -l)"
  if [ -e "$C/$1" ] && [ ! -L "$C/$1" ]; then no "$1: a folder of that name is already there"; n=0
  elif [ "$n" = 0 ]; then no "$1: none in the blueprint"
  else ln -sfn "$B/claude/$1" "$C/$1" || { no "$1: the link could not be made"; n=0; }; fi
  COUNT="$n"
}
link agents; agents="$COUNT"
link commands; commands="$COUNT"

rules=", CLAUDE.md"
if [ -e "$C/CLAUDE.md" ] && [ "$(head -n 1 "$C/CLAUDE.md")" != "$MARK" ]; then
  no "CLAUDE.md: another one is already there"; rules=""
elif ! { [ "$(head -n 1 "$HERE/cloud-claude.md")" = "$MARK" ] && cp "$HERE/cloud-claude.md" "$C/CLAUDE.md.new" && mv -f "$C/CLAUDE.md.new" "$C/CLAUDE.md"; }; then
  no "CLAUDE.md: it could not be written"; rules=""
fi

{
  if [ -n "$bad" ]; then echo "cloud setup: FAILED: $bad"; else echo "cloud setup: OK"; fi
  echo "blueprint: $commit"
  echo "installed: agents $agents, commands $commands$rules"
  echo "installed at: $(date -u +%Y-%m-%dT%H:%M:%SZ)"
} >"$S.new" && mv -f "$S.new" "$S"
exit 0
