#!/bin/bash
# The owner's guard before a git command they paste (W85): one script, so a guard fix lands once.
# Owner lines call the protected base copy (sessions cannot write it):
#   "$HOME/code/sp1aca9fa/selfhost-blueprint-base/tools/git-guard.sh" <dir> [<parent>] && <git command in <dir>>
# <dir> alone: <dir> must be the top of a main checkout, its git folder the real folder <dir>/.git.
# <dir> <parent>: <dir> is a submodule of <parent> with a `.git` file; its git folder must be
# <parent>/.git/modules/<name>, <name> the one <parent>'s committed .gitmodules (HEAD) gives for its path.
# Either way the git folder's `commondir`, if any, must hold exactly "." (a session could plant one,
# or a `.git` file or folder link, so git uses another repo: W69). Prints `git-guard: ok <dir>` (exit 0)
# or `git-guard: REFUSED <dir>: <why>` (exit 1); a usage error exits 2.
# Every git call here reads no repo as bare unless named (safe.bareRepository=explicit: a planted HEAD,
# objects/ and refs/ at a folder's root are not read as a repo) and runs no fsmonitor; PATH is fixed
# and the caller's GIT_* variables that point git elsewhere are dropped, as in land-all.sh.
set -uo pipefail
export PATH=/usr/local/bin:/usr/bin:/bin LC_ALL=C
unset GIT_DIR GIT_WORK_TREE GIT_COMMON_DIR GIT_INDEX_FILE GIT_OBJECT_DIRECTORY \
  GIT_ALTERNATE_OBJECT_DIRECTORIES GIT_CONFIG_PARAMETERS GIT_CONFIG_COUNT
g() { git -c safe.bareRepository=explicit -c core.fsmonitor=false "$@"; }
refuse() { echo "git-guard: REFUSED $DIR: $*"; exit 1; }

[ $# -ge 1 ] && [ $# -le 2 ] || { echo "usage: git-guard.sh <dir> [<parent>]" >&2; exit 2; }
DIR="$1"
top=$(cd "$DIR" 2>/dev/null && pwd -P) || refuse "no such folder"
[ "$(g -C "$top" rev-parse --show-toplevel 2>/dev/null)" = "$top" ] || refuse "not the top of a git checkout"
gd=$(g -C "$top" rev-parse --absolute-git-dir 2>/dev/null) || refuse "git cannot read it"
if [ $# -eq 1 ]; then
  [ -d "$top/.git" ] && [ ! -L "$top/.git" ] || refuse ".git is not a real folder"
  [ "$gd" = "$top/.git" ] || refuse "git uses $gd, not $top/.git"
else
  ptop=$(cd "$2" 2>/dev/null && pwd -P) || refuse "no such parent folder"
  [ -d "$ptop/.git" ] && [ ! -L "$ptop/.git" ] || refuse "the parent's .git is not a real folder"
  [ -f "$top/.git" ] && [ ! -L "$top/.git" ] || refuse ".git is not a plain file"
  case "$top/" in "$ptop/"*) ;; *) refuse "not inside $ptop" ;; esac
  rel=${top#"$ptop/"}
  name=$(g -C "$ptop" config --blob HEAD:.gitmodules --get-regexp '^submodule\..*\.path$' 2>/dev/null |
    while read -r key path; do [ "$path" = "$rel" ] && { k=${key#submodule.}; echo "${k%.path}"; }; done)
  [ -n "$name" ] && [ "$(printf '%s\n' "$name" | wc -l)" -eq 1 ] || refuse "no single submodule at $rel in the parent's committed .gitmodules"
  [ "$gd" = "$ptop/.git/modules/$name" ] || refuse "git uses $gd, not $ptop/.git/modules/$name"
fi
if [ -e "$gd/commondir" ] || [ -L "$gd/commondir" ]; then
  [ -f "$gd/commondir" ] && [ ! -L "$gd/commondir" ] && [ "$(cat "$gd/commondir")" = "." ] || refuse "$gd/commondir is not \".\""
fi
echo "git-guard: ok $DIR"
