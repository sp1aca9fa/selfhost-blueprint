#!/bin/bash
# The owner's guarded push (W85): one script, so a guard fix lands once. Owner lines call the protected
# base copy (sessions cannot write it):
#   ~/code/sp1aca9fa/selfhost-blueprint-base/tools/git-guard.sh <dir> [<parent>] --push
# It checks the repo, then pushes it itself with the git folder it checked pinned (`--git-dir`,
# `--work-tree`, bare repos refused unless named), so git cannot find another repo between the check and
# the push (a session flipping `.git/HEAD`, a planted bare repo at the root, a nested `.git` that git
# walks up from). Without --push it only checks.
# <dir> alone: the top of a checkout whose `.git` is a real folder. <dir> <parent>: a submodule of
# <parent> whose `.git` file leads to <parent>/.git/modules/<name>, <name> the one the parent's
# `.gitmodules` gives for its path, the same in the working tree (a sandbox read-only file) and in HEAD.
# The parent is checked as a top first. Refused besides: a link anywhere in <dir> or <parent>; a git
# folder whose `commondir` is missing, not ".", or not on both of the user settings' deny lists (sandbox
# denyWrite for commands, `Edit(...)` in permissions.deny for the Edit and Write tools; so ok means "a
# repo whose git folder sessions cannot redirect", never a repo a session made); in two-folder mode also
# the `.git` file, the module's `config` and `hooks` (Edit as `hooks/**`) not on both. GIT_* variables
# are dropped (VS Code's terminal sets GIT_ASKPASS).
# Prints `git-guard: ok <dir>` (exit 0; with --push then git's own output and its exit code) or
# `git-guard: REFUSED <dir>: <why>` (exit 1); a usage error exits 2.
# The push runs with a clean environment (HOME, USER, LANG, TERM and the ssh agent kept) and fixed PATH.
# GITGUARD_ECHO=1 (tests only) prints `PUSHED <dir>` in place of the push.
set -uo pipefail
export PATH=/usr/local/bin:/usr/bin:/bin LC_ALL=C
g() { git -c safe.bareRepository=explicit -c core.fsmonitor=false "$@"; }
refuse() { echo "git-guard: REFUSED $DIR: $*"; exit 1; }

PUSH=0
args=()
for a in "$@"; do [ "$a" = --push ] && PUSH=1 || args+=("$a"); done
[ ${#args[@]} -ge 1 ] && [ ${#args[@]} -le 2 ] || { echo "usage: git-guard.sh <dir> [<parent>] [--push]" >&2; exit 2; }
DIR="${args[0]}"
# GIT_* steers git to another repo or command: none reaches the checks (the push runs under env -i).
for v in $(env | sed -n 's/^\(GIT_[A-Za-z0-9_]*\)=.*/\1/p'); do unset "$v"; done

# The protected paths from the user settings, ~ expanded: `W <path>` for each sandbox denyWrite entry,
# `E <path>` for each `Edit(<path>)` in permissions.deny (the Edit and Write tools follow permissions,
# not the sandbox: docs/sandbox.md). python3 -I: never a module from the current folder.
DENY=$(cd / && /usr/bin/python3 -I -c '
import json, os, sys
try:
    s = json.load(open(os.path.expanduser("~/.claude/settings.json")))
    for p in s.get("sandbox", {}).get("filesystem", {}).get("denyWrite", []):
        print("W " + os.path.normpath(os.path.expanduser(p)))
    for r in s.get("permissions", {}).get("deny", []):
        if r.startswith("Edit(") and r.endswith(")"):
            print("E " + os.path.normpath(os.path.expanduser(r[5:-1])))
except Exception:
    sys.exit(1)
') || refuse "cannot read the deny lists in ~/.claude/settings.json"
# denied <path> [<edit form>]: on both lists (the Edit rule as <edit form>, default the path itself;
# a folder's is <path>/**).
denied() { printf '%s\n' "$DENY" | grep -qxF -- "W $1" && printf '%s\n' "$DENY" | grep -qxF -- "E ${2:-$1}"; }

# A folder with no link in its path, resolved.
real() { local r; r=$(realpath -e -- "$1" 2>/dev/null) && [ "$r" = "$(realpath -s -- "$1")" ] && [ -d "$r" ] && echo "$r"; }
common_ok() { # <git folder>: commondir present, exactly ".", a plain file, on both deny lists
  [ -f "$1/commondir" ] && [ ! -L "$1/commondir" ] && [ "$(cat "$1/commondir")" = "." ] && denied "$1/commondir"
}
top_ok() { # <top>: prints its git folder when the top's checks pass
  local t="$1" d
  [ -d "$t/.git" ] && [ ! -L "$t/.git" ] || { echo ".git is not a real folder"; return 1; }
  [ "$(g -C "$t" rev-parse --show-toplevel 2>/dev/null)" = "$t" ] || { echo "not the top of a git checkout"; return 1; }
  d=$(g --git-dir="$t/.git" rev-parse --absolute-git-dir 2>/dev/null) || { echo "git cannot read it"; return 1; }
  [ "$d" = "$t/.git" ] || { echo "git uses $d, not $t/.git"; return 1; }
  common_ok "$d" || { echo "$d/commondir is missing, not \".\" or not on both deny lists"; return 1; }
  echo "$d"
}

top=$(real "$DIR") || refuse "no such folder, or a link in its path"
if [ ${#args[@]} -eq 1 ]; then
  gd=$(top_ok "$top") || refuse "$gd"
else
  ptop=$(real "${args[1]}") || refuse "no such parent folder, or a link in its path"
  pgd=$(top_ok "$ptop") || refuse "the parent: $pgd"
  [ -f "$top/.git" ] && [ ! -L "$top/.git" ] || refuse ".git is not a plain file"
  case "$top/" in "$ptop/"*) ;; *) refuse "not inside $ptop" ;; esac
  rel=${top#"$ptop/"}
  names() { g --git-dir="$pgd" config "$@" --get-regexp '^submodule\..*\.path$' 2>/dev/null |
    while read -r key path; do [ "$path" = "$rel" ] && { k=${key#submodule.}; echo "${k%.path}"; }; done; }
  hname=$(names --blob HEAD:.gitmodules)
  wname=$(names --file "$ptop/.gitmodules")
  [ -n "$hname" ] && [ "$(printf '%s\n' "$hname" | wc -l)" -eq 1 ] || refuse "no single submodule at $rel in the parent's committed .gitmodules"
  [ "$hname" = "$wname" ] || refuse "the parent's .gitmodules names ${wname:-nothing} at $rel, its HEAD names $hname"
  gd="$ptop/.git/modules/$hname"
  [ "$(g --git-dir="$gd" rev-parse --absolute-git-dir 2>/dev/null)" = "$gd" ] || refuse "no git folder at $gd"
  [ "$(cd "$top" && g rev-parse --absolute-git-dir 2>/dev/null)" = "$gd" ] || refuse "its .git file does not lead to $gd"
  common_ok "$gd" || refuse "$gd/commondir is missing, not \".\" or not on both deny lists"
  denied "$top/.git" || refuse "$top/.git is not on both deny lists (sandbox denyWrite and Edit in permissions.deny)"
  denied "$gd/config" || refuse "$gd/config is not on both deny lists"
  denied "$gd/hooks" "$gd/hooks/**" || refuse "$gd/hooks is not on both deny lists (Edit as $gd/hooks/**)"
fi
echo "git-guard: ok $DIR"
[ "$PUSH" = 1 ] || exit 0
if [ "${GITGUARD_ECHO:-}" = 1 ]; then echo "PUSHED $top"; exit 0; fi
exec env -i HOME="$HOME" USER="${USER:-}" LANG="${LANG:-C.UTF-8}" TERM="${TERM:-dumb}" PATH="$PATH" \
  ${SSH_AUTH_SOCK:+SSH_AUTH_SOCK="$SSH_AUTH_SOCK"} \
  git -c safe.bareRepository=explicit -c core.fsmonitor=false --git-dir="$gd" --work-tree="$top" -C "$top" \
  push --recurse-submodules=no
