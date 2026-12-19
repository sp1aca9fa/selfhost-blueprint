#!/usr/bin/env bash
# guest-update.sh <dir>: root, in Claude's VM. install.sh runs it from <dir>.new (the new guest tree it just unpacked)
# with <dir> = /usr/local/lib/claude-vm, after `guest-setup.sh --stop-sessions` (vm-bundle criterion 4, plan F7).
# Why in place: the G52 rule `-w /usr/local/lib/claude-vm` is an audit tree rule on that folder's inode; the old
# swap (mv <dir> <dir>.old, mv <dir>.new <dir>, rm -rf <dir>.old) freed that inode, the kernel dropped the rule, and
# with the rules locked (-e 2) only a boot loaded it again. Here <dir> itself is never moved or removed:
#   - <dir> missing (a VM's first setup): a plain `mv <dir>.new <dir>`;
#   - else each top-level entry of <dir> that .new lacks, or has as another type (file, folder, link), is removed
#     (a leftover .old-<name> of a cut-off run included); then each top-level entry of .new is renamed into <dir>
#     (same file system: each rename is atomic), a folder over a folder as <dir>/<name> -> <dir>/.old-<name>, new
#     in, .old-<name> removed; <dir> gets .new's mode; .new, then empty, is removed.
# A run cut off leaves a mixed tree that no session runs on (its units stopped, their links removed, the stamp gone,
# the box's enabled mark gone): the next install runs it again from a fresh .new. Prints one OK line or
# "guest-update: FAIL: <why>" (exit 1).
set -euo pipefail
NAME=guest-update
fail() { echo "$NAME: FAIL: $*"; exit 1; }
# GUEST_ROOT (tests only, as guest-common.sh): runs as the test's user; refused without $GUEST_ROOT/.guest-test-root
if [ -n "${GUEST_ROOT:-}" ]; then [ -e "$GUEST_ROOT/.guest-test-root" ] || fail "GUEST_ROOT is set but $GUEST_ROOT/.guest-test-root is missing (never set it in the VM)"
else [ "$(id -u)" = 0 ] || fail "run as root"; fi
# The guard's stream reads each rename's process and parent up to LOG_WAIT (0.5 s) and its queue later, and climbs
# one level past a gone process: each mv here is gone by then, so this script, its parent, must live on (the caller's
# shell is one level too far). Without it the install's own renames tripped the guard (box, 2026-12-20 03:13).
LINGER=5; [ -z "${GUEST_ROOT:-}" ] || LINGER="${GUEST_LINGER:-0}"
trap 'sleep "$LINGER"' EXIT
[ $# = 1 ] || { echo "usage: guest-update.sh <dir>  (the new tree is <dir>.new)" >&2; exit 2; }
T="$1" N="$1.new"
# only a folder named claude-vm, by an absolute path with no . or .. part: never /, never a folder of anything else
[[ "$T" =~ ^(/[A-Za-z0-9_][A-Za-z0-9._-]*)*/claude-vm$ ]] && [[ "$T" != */./* ]] && [[ "$T" != */../* ]] || fail "'$T' is not an absolute path to a folder named claude-vm"
[ -d "$N" ] && [ ! -L "$N" ] || fail "$N is not a folder (nothing changed)"
if [ ! -e "$T" ] && [ ! -L "$T" ]; then
  mv -T -- "$N" "$T" || fail "could not move $N to $T"
  echo "$NAME: OK: $T put in place (it did not exist)"
  exit 0
fi
[ -d "$T" ] && [ ! -L "$T" ] || fail "$T is not a folder (nothing changed)"
names() { find "$1" -mindepth 1 -maxdepth 1 -printf '%f\0' | sort -z; }
want="$(names "$N" | sha256sum)" || fail "cannot list $N (nothing changed)"
kind() { if [ -L "$1" ]; then echo link; elif [ -d "$1" ]; then echo dir; elif [ -e "$1" ]; then echo file; else echo none; fi; }
while IFS= read -r -d '' x; do
  n="${x##*/}"
  [ "$(kind "$x")" = "$(kind "$N/$n")" ] || rm -rf -- "$x" || fail "could not remove $x"
done < <(find "$T" -mindepth 1 -maxdepth 1 -print0)
while IFS= read -r -d '' x; do
  n="${x##*/}"
  if [ "$(kind "$x")" = dir ] && [ "$(kind "$T/$n")" = dir ]; then
    rm -rf -- "$T/.old-$n" || fail "could not remove $T/.old-$n"
    mv -T -- "$T/$n" "$T/.old-$n" || fail "could not move $T/$n aside"
    mv -T -- "$x" "$T/$n" || fail "could not move $x to $T/$n"
    rm -rf -- "$T/.old-$n" || fail "could not remove $T/.old-$n"
  else
    mv -T -f -- "$x" "$T/$n" || fail "could not move $x to $T/$n"
  fi
done < <(find "$N" -mindepth 1 -maxdepth 1 -print0)
# the result checked: exactly .new's names, nothing left over or lost (a find that failed above included)
[ "$(names "$T" | sha256sum)" = "$want" ] || fail "$T does not hold exactly the new tree's entries after the update"
chmod --reference="$N" -- "$T" || fail "could not set $T's mode"
rmdir -- "$N" || fail "$N is not empty after the update"
echo "$NAME: OK: $T updated in place (its audit watch kept)"
