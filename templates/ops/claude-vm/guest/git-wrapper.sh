#!/bin/bash -p
# /opt/claude-vm/bin/git (root-owned, 755), first in PATH of the session units and of vm-verify's sessions
# (fix 1a item 1), and /usr/bin/git and /usr/local/bin/git (fix 1b item 25): the package's git is diverted
# (dpkg-divert) to /usr/bin/git.distrib, so a call by absolute path meets this check too. Claude Code runs git outside the sandbox, in the folder of the session. A session can
# point that git at a folder it controls: in a worktree it rewrites the `.git` pointer file
# ("gitdir: ./evil"), in the main checkout it renames `.git` and makes another; that folder's config
# (a filter, a pager, fsmonitor) then runs as claude outside the sandbox.
# Under /home/claude/code this runs git only when the git folder found is one recorded at setup in
# /var/lib/claude-vm/gitdirs ("<inode> TAB git TAB <path>", written by guest-setup and vm-setup-repos) or a
# worktree of one (<path>/worktrees/<n> whose common folder is <path>), and every recorded folder holding
# it still has its recorded inode (not moved, not replaced, not a link). Git then runs on that folder by
# --git-dir and --work-tree, so a pointer file rewritten after the check is never read. Elsewhere (a
# scratch repo under /tmp, pnpm's git) git runs as it is. Under /home/claude/code a folder git cannot
# resolve is refused: what git finds a moment later is not known.
# -p: bash reads no BASH_ENV and takes no functions from the environment. ROOT is "" in the VM (tests
# install a copy with their own root); it is never read from the environment.
# Strict (CLAUDE_VM_HOOK_GIT=strict, set by the hook dispatcher for the base and all hooks, vm-parity F-1):
# those hooks run outside the sandbox on paths a session wrote (the stop gate's `git -C <top>/private`), so
# git runs only in a recorded git folder or a worktree of one, wherever the start is (no passthrough outside
# /home/claude/code, none when no work tree is found), never through a link on the start path, never with
# --git-dir, --work-tree or --bare. A session setting it on its own only refuses more of its own git.
ROOT=""
REAL="$ROOT/usr/bin/git.distrib" LIST="$ROOT/var/lib/claude-vm/gitdirs" CODE="$ROOT/home/claude/code"
STRICT="" && [ "${CLAUDE_VM_HOOK_GIT-}" != strict ] || STRICT=1
no() { echo "git (claude-vm): refused: $*" >&2; exit 128; }
under() { case "$1/" in "$CODE"/*) return 0 ;; esac; return 1; }

# git's own options before the command: the ones that choose the folder go to the check; -C moves the start.
chk=() d="$PWD" i=1 sub=""
while [ "$i" -le $# ]; do
  a="${!i}" j=$((i + 1))
  case "$STRICT$a" in 1--git-dir* | 1--work-tree* | 1--bare) no "$a in a hook's git (strict)" ;; esac
  case "$a" in
    -C)
      v="${!j-}"
      if [ -n "$v" ]; then case "$v" in /*) d="$v" ;; *) d="$d/$v" ;; esac; fi
      chk+=(-C "$v") i=$((i + 2)) ;;
    --git-dir | --work-tree) chk+=("$a" "${!j-}") i=$((i + 2)) ;;
    -c | --namespace | --config-env | --super-prefix | --attr-source | --list-cmds) i=$((i + 2)) ;;
    --git-dir=* | --work-tree=* | --bare) chk+=("$a") i=$((i + 1)) ;;
    --exec-path=*) no "--exec-path=<folder> would run git's helpers from elsewhere" ;;
    -*) i=$((i + 1)) ;;
    *) sub="$a"; break ;;
  esac
done
# `git --version` alone reads no repository.
[ $# != 1 ] || [ "$1" != --version ] || exec "$REAL" "$@"
# Every git a git run here starts (a submodule's `git status`, fetch's index-pack, worktree add's checkout)
# is looked up first in git's exec path (fix 3 item 1). GIT_EXEC_PATH names root's copy of the package's
# (guest-setup), whose `git` is this wrapper: each child meets this check too, so a <path>/.git a session made
# under a gitlink of its own, with a filter in its config, is refused like any other unrecorded folder.
EXEC="$ROOT/opt/claude-vm/git-exec"
[ -d "$EXEC" ] && [ ! -L "$EXEC" ] && [ -x "$EXEC/git" ] || no "$EXEC is missing: run guest-setup.sh (claude-vm install)"
export GIT_EXEC_PATH="$EXEC"

sd="$(cd -- "$d" 2>/dev/null && pwd -P)" || sd=""
if [ -n "$STRICT" ]; then
  # the start as written, with . and .. taken by name (cd -L), must be the folder reached: no link on the way
  sl="$(cd -L -- "$d" 2>/dev/null && pwd -L)" || sl=""
  [ -n "$sd" ] && [ "$sl" = "$sd" ] || no "the start folder $d is missing or reached through a link: ${sub:-git} not run (strict)"
fi
out="$("$REAL" "${chk[@]}" rev-parse --absolute-git-dir --path-format=absolute --git-common-dir --show-toplevel 2>/dev/null)" || out=""
gd="" cm="" top=""
{ read -r gd; read -r cm; read -r top; } <<<"$out"
if [ -z "$top" ]; then
  if [ -n "$STRICT" ] || under "$sd" || under "$gd"; then no "no git work tree found from $d (a moved or rewritten .git?): ${sub:-git} not run"; fi
  exec "$REAL" "$@"
fi
[ -n "$STRICT" ] || under "$sd" || under "$gd" || under "$cm" || under "$top" || exec "$REAL" "$@"

[ -f "$LIST" ] && [ ! -L "$LIST" ] || no "$LIST is missing: run claude-vm setup-repos"
ok=""
while IFS=$'\t' read -r ino kind p; do
  [ "$kind" = git ] && [ -n "$p" ] && [ "$cm" = "$p" ] || continue
  w="${gd#"$p"/worktrees/}"
  if [ "$gd" = "$p" ] || { [ "$w" != "$gd" ] && [ -n "$w" ] && [[ "$w" != */* ]]; }; then ok="$p"; fi
done <"$LIST"
[ -n "$ok" ] || no "$gd (common folder $cm) is not a git folder claude-vm set up, nor a worktree of one"
# A linked worktree's own folder (<common>/worktrees/<n>, fix 1b item 26) is written by git: HEAD, index,
# ORIG_HEAD, logs/, the rebase and merge state, and gitdir and commondir at `worktree add`. None of that runs
# code except config.worktree (read only when the common config sets extensions.worktreeConfig) and
# commondir (checked above: it must name the recorded folder). git never makes config.worktree by itself
# here, so one there is refused, except an empty plain file: Claude Code's sandbox leaves one when it denies
# writes to a path that is missing (A84), and an empty config sets nothing.
if [ "$gd" != "$ok" ] && { [ -L "$gd/config.worktree" ] || { [ -e "$gd/config.worktree" ] && ! { [ -f "$gd/config.worktree" ] && [ ! -s "$gd/config.worktree" ]; }; }; }; then
  no "$gd/config.worktree exists and is not empty: claude-vm never makes one (a session's plant?)"
fi
while IFS=$'\t' read -r ino kind p; do
  [ "$kind" = git ] && [ -n "$p" ] || continue
  case "$gd/" in
    "$p"/*) [ ! -L "$p" ] && [ "$(/usr/bin/stat -c %i -- "$p" 2>/dev/null)" = "$ino" ] || no "$p is not the folder recorded at setup (moved or replaced)" ;;
  esac
done <"$LIST"
# GIT_COMMON_DIR names the recorded folder (fix 2 item 1): a worktree's commondir file, rewritten by the
# session after the check above, is then never read (git takes the variable over the file).
GIT_COMMON_DIR="$ok" exec "$REAL" --git-dir="$gd" --work-tree="$top" "$@"
