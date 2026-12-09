#!/usr/bin/env bash
# box-sync-serve: the forced command of the PC's sync key in OWNER_USER's authorized_keys (W111 plan piece 4:
# restrict,from="100.64.0.0/10",command="/usr/local/sbin/box-sync-serve"). It runs only:
#   git-upload-pack '<repo>'       fetch from the box's pub mirror (main, pc/*, passed vm/*)
#   git-receive-pack '<repo>'      push to it; the pre-receive hook (box-sync-pre-receive.sh, root-owned
#                                  sync-hooks/ beside this file) refuses any ref but refs/heads/pc/<name>
#   git-upload-pack 'held/<repo>'  fetch the held vm/ branches (in's refs/held/*; refs/vm/* hidden)
# for a repo of the host's repos.conf the sync has mirrored. Git runs with no system or global config, under
# a timeout and ulimit -f, the transfer capped at PUSH_MAX_MB with every object checked, and the repo's lock
# (claude-vm-sync takes it too). The PC's last contact goes to $STATE/claude-vm-sync/.pc-<repo>. It does not
# wall off a compromised PC (its owner keys reach the box anyway): it makes this passphrase-less key good for
# nothing but the mirrors.
set -euo pipefail
export LC_ALL=C
NAME=box-sync-serve
SRC="$(dirname "$(readlink -f "$0")")"
if [ -f "$SRC/../box/box-common.sh" ]; then . "$SRC/../box/box-common.sh"; else . "$SRC/../box-common.sh"; fi
. "$SRC/claude-vm-common.sh"
. "$SRC/claude-vm-git.sh"
fail() { echo "$NAME: refused: $*" >&2; exit 1; }
load_vm_conf || fail "$VMWHY"
owner_ctx
read_host_repos
LW=30 HGT=300
if [ -n "$R" ] && [ -n "${CLAUDE_VM_SYNC_TEST:-}" ]; then read -r LW HGT _ <<<"$CLAUDE_VM_SYNC_TEST"; fi
c="${SSH_ORIGINAL_COMMAND:-}"
[[ "$c" =~ ^git-(upload|receive)-pack\ \'(held/)?([A-Za-z0-9][A-Za-z0-9._-]{0,99})\'$ ]] ||
  fail "only git-upload-pack '<repo>', git-receive-pack '<repo>' and git-upload-pack 'held/<repo>' (got $(printf %s "$c" | tr -c '\40-\176' '?' | head -c 120))"
op="${BASH_REMATCH[1]}" held="${BASH_REMATCH[2]}" r="${BASH_REMATCH[3]}"
k=""
for x in "${ALLREPOS[@]}"; do [ "$x" != "$r" ] || k=1; done
[ -n "$k" ] || fail "no repo '$r' in $HREPOS"
[ -z "$held" ] || [ "$op" = upload ] || fail "held/$r is read-only"
SD="$H/.local/share/claude-vm/sync"
d="$SD/pub/$r.git"
[ -z "$held" ] || d="$SD/in/$r.git"
[ ! -L "$SD" ] && [ -d "$d" ] && [ ! -L "$d" ] && [ -f "$d/config" ] || fail "$r is not mirrored yet (claude-vm-sync makes it)"
HK="$SRC/sync-hooks"
# Root-owned on the box (a test root may own it).
[ "$op" = upload ] || { [ -x "$HK/pre-receive" ] && { [ -n "$R" ] || [ ! -w "$HK" ]; }; } ||
  fail "the pre-receive hook $HK/pre-receive is missing or writable (run sudo claude-vm-install)"
exec 9>"$SD/$r.lock"
flock -w "$LW" 9 || fail "$r is busy (the sync holds it over $LW s); try again"
NOWANT=(-c uploadpack.allowAnySHA1InWant=false -c uploadpack.allowTipSHA1InWant=false -c uploadpack.allowReachableSHA1InWant=false
  -c uploadpack.allowFilter=false -c uploadpack.allowRefInWant=false)
ulimit -f $((2 * MAXB / 1024))
rc=0
if [ "$op" = receive ]; then
  hgit "" -c "core.hooksPath=$HK" -c receive.fsckObjects=true -c "receive.maxInputSize=$MAXB" -c receive.autogc=false \
    -c receive.denyDeletes=false -c receive.denyNonFastForwards=false -c receive.advertisePushOptions=false \
    receive-pack "$d" || rc=$?
elif [ -n "$held" ]; then
  hgit "" "${NOWANT[@]}" -c uploadpack.hideRefs=refs/vm -c uploadpack.hideRefs=refs/heads upload-pack --strict --timeout=600 "$d" || rc=$?
else
  hgit "" "${NOWANT[@]}" upload-pack --strict --timeout=600 "$d" || rc=$?
fi
case "$rc" in 124 | 137) echo "$NAME: git stopped after $HGT s" >&2 ;; esac
# The PC's contact (claude-vm-check's dead-unit alert), stamped only when git ended well (fix 7c).
STD="$STATE/claude-vm-sync"
if [ "$rc" = 0 ] && [ -d "$STD" ] && [ -w "$STD" ]; then date +%s >"$STD/.pc-$r.new" && mv -f "$STD/.pc-$r.new" "$STD/.pc-$r" || true; fi
exit "$rc"
