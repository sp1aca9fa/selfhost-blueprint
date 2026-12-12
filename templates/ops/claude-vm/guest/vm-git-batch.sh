#!/usr/bin/env bash
# vm-git-batch.sh <git folder>: one `git cat-file --batch` on that git folder, as claude through gitc (timeout,
# GIT_COMMON_DIR pinned, no hooks, no fsmonitor, no replace objects: R-3), object names on stdin, answers on
# stdout. Started by vm-base.py, which rehashes every answer: git never runs as root, one gitc per copy.
set -euo pipefail
NAME=vm-git-batch
. "$(dirname "$(readlink -f "$0")")/guest-common.sh"
g="${1:-}"
[ $# = 1 ] && [ -d "$g" ] && [ ! -L "$g" ] || fail "usage: vm-git-batch.sh <git folder> (a folder, not a link)"
AS=("${AS[@]}" GIT_NO_REPLACE_OBJECTS=1)
gitc "$g" --no-replace-objects --git-dir="$g" cat-file --batch
