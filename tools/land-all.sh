#!/bin/bash
# Lands every waiting blueprint branch in one run (I36; claude/README.md "How a change lands").
#
#   tools/land-all.sh --dry-run   prints what it would merge; changes nothing
#   tools/land-all.sh             merges each queued branch main does not have yet, in queue order
#
# The owner runs it in a terminal outside the sandbox. Sessions cannot merge into the main checkout
# (the wall that keeps a session from rewriting its own guards); they only write the queue,
# private/land-queue.txt: one branch name per line, in landing order, written when the branch's
# reviews are done. Lines starting with `#` and blank lines are skipped; any other line must be
# exactly one name of the form wt/<a-z 0-9 . _ -> or worktree-agent-<hex>, nothing else on it.
#
# It acts on the checkout it lives in (it cd's there first) and refuses (exit 2, nothing changed)
# unless that is the top of a main checkout (.git a real directory, .git/commondir absent or
# exactly "."), on branch main, with no staged or unstaged change to a tracked file and no merge,
# cherry-pick, revert or rebase in progress, and the queue is readable, has no duplicate, and every
# name in it is a local branch. Untracked files are allowed: the checkout always has some (.claude/,
# the sandbox's stand-ins), and git itself stops a merge that would overwrite one.
#
# A real run merges with `git merge --no-edit` (the branch's full ref, so a tag or remote ref of
# the same name is never picked; the message stays "Merge branch '<name>'"). At the first merge
# that fails it runs `git merge --abort` when a merge was left open, checks that main is back
# where it was before that branch, and stops (exit 1): nothing after it is tried. It ends with one
# line per queued branch and one verdict line. It never pushes and never edits the queue: the next
# session drops landed lines after checking `git branch --merged main`.
#
# Fixed PATH and /bin/bash: a session can write some directories on the owner's PATH (pnpm's global
# bin, for one), so neither git nor bash is looked up there. Variables that point git at another
# repository or inject config are dropped.
set -uo pipefail
export PATH=/usr/local/bin:/usr/bin:/bin
export LC_ALL=C # [a-z] in the name pattern means a to z only
unset GIT_DIR GIT_WORK_TREE GIT_COMMON_DIR GIT_INDEX_FILE GIT_OBJECT_DIRECTORY \
  GIT_ALTERNATE_OBJECT_DIRECTORIES GIT_NAMESPACE GIT_CEILING_DIRECTORIES GIT_DISCOVERY_ACROSS_FILESYSTEM \
  GIT_CONFIG GIT_CONFIG_PARAMETERS GIT_CONFIG_COUNT

QUEUE=private/land-queue.txt
NAME_RE='^(wt/[a-z0-9._-]+|worktree-agent-[0-9a-f]+)$'
BLANK_RE='^[[:space:]]*$'
COMMENT_RE='^[[:space:]]*#'

lines=() # one per queued branch, printed at the end

refuse() { # before anything changed
  echo "land-all: refused: $1" >&2
  exit 2
}

print_lines() {
  local l
  for l in ${lines[@]+"${lines[@]}"}; do echo "$l"; done
}

halt() { # during a real run: what is done so far, then why it stopped
  print_lines
  echo "land-all: $1" >&2
  exit 1
}

usage() {
  echo "usage: tools/land-all.sh [--dry-run]" >&2
  exit "$1"
}

dry=0
case "$#:${1:-}" in
0:) ;;
1:--dry-run) dry=1 ;;
1:-h | 1:--help) usage 0 ;;
*) usage 2 ;;
esac

cd -P -- "$(dirname -- "${BASH_SOURCE[0]}")/.." 2>/dev/null || refuse "cannot cd to the checkout"
here="$(pwd -P)"

# The main checkout, checked before git reads anything from .git.
[ -d .git ] && [ ! -L .git ] ||
  refuse "$here is not the top of a main checkout (.git is not a directory: a linked worktree, a submodule or no repository)"
if [ -e .git/commondir ] || [ -L .git/commondir ]; then
  [ -f .git/commondir ] && [ ! -L .git/commondir ] && [ "$(cat .git/commondir)" = . ] ||
    refuse ".git/commondir exists and is not exactly \".\""
fi
[ "$(git rev-parse --is-bare-repository 2>/dev/null)" = false ] || refuse "git sees no working checkout at $here"
[ "$(git rev-parse --show-toplevel 2>/dev/null)" = "$here" ] || refuse "$here is not the top of its checkout"
[ "$(git rev-parse --absolute-git-dir 2>/dev/null)" = "$here/.git" ] || refuse "git's directory is not $here/.git"
common="$(git rev-parse --git-common-dir 2>/dev/null)" || refuse "git cannot read its common directory"
[ "$common" = .git ] || [ "$common" = "$here/.git" ] || refuse "git's common directory is $common, not $here/.git"

[ "$(git symbolic-ref --quiet HEAD 2>/dev/null)" = refs/heads/main ] || refuse "not on branch main"
for state in MERGE_HEAD CHERRY_PICK_HEAD REVERT_HEAD rebase-merge rebase-apply; do
  [ ! -e ".git/$state" ] || refuse "a merge, cherry-pick, revert or rebase is in progress (.git/$state)"
done
# --no-optional-locks: a dry run must not even refresh the index file.
changes="$(git --no-optional-locks status --porcelain --untracked-files=no 2>/dev/null)" ||
  refuse "git status failed"
[ -z "$changes" ] || refuse "the tree has changes to tracked files (see git status)"

# The queue: every line checked, and every name found, before anything is merged.
[ -f "$QUEUE" ] && [ -r "$QUEUE" ] || refuse "no readable queue file $here/$QUEUE"
names=()
n=0
while IFS= read -r line || [ -n "$line" ]; do
  n=$((n + 1))
  [[ "$line" =~ $BLANK_RE || "$line" =~ $COMMENT_RE ]] && continue
  [[ "$line" =~ $NAME_RE ]] ||
    refuse "$QUEUE line $n is not one branch name (wt/<a-z0-9._-> or worktree-agent-<hex>): $(printf '%q' "$line")"
  for seen in ${names[@]+"${names[@]}"}; do
    [ "$seen" = "$line" ] && refuse "$QUEUE line $n repeats $line"
  done
  git show-ref --verify --quiet "refs/heads/$line" || refuse "$QUEUE line $n: no local branch $line"
  names+=("$line")
done <"$QUEUE"
if [ "${#names[@]}" = 0 ]; then
  echo "land-all: the queue is empty: nothing to land"
  exit 0
fi

tip() { git rev-parse --verify --quiet "refs/heads/$1^{commit}"; }
# Exit 0: commit $1 is in main; 1: it is not; anything else: git failed.
in_main() { git merge-base --is-ancestor "$1" HEAD 2>/dev/null; }

if [ "$dry" = 1 ]; then
  want=0
  for b in "${names[@]}"; do
    t="$(tip "$b")" || refuse "cannot read branch $b"
    in_main "$t"
    case $? in
    0) echo "already in main $b" ;;
    1)
      ahead="$(git rev-list --count "HEAD..$t")" || refuse "cannot count the commits of $b"
      s=s
      [ "$ahead" = 1 ] && s=
      echo "would merge ${t:0:7} $b ($ahead commit$s not in main)"
      want=$((want + 1))
      ;;
    *) refuse "cannot tell whether main has $b" ;;
    esac
  done
  echo "land-all: dry run: $want would merge, nothing changed"
  exit 0
fi

out="$(mktemp)" || refuse "cannot make a temporary file"
trap 'rm -f "$out"' EXIT

# After a failed merge of branch $1 (main was at $2 before it): close the merge, check main is
# back at $2 with no tracked change, then stop.
stop() {
  local b="$1" before="$2" kind=failure after=0 x
  sed 's/^/  git: /' "$out" >&2
  if [ -e .git/MERGE_HEAD ]; then
    [ -n "$(git ls-files --unmerged 2>/dev/null)" ] && kind=conflict
    git merge --abort >/dev/null 2>&1 ||
      halt "STOPPED at $b and git merge --abort failed: the checkout is mid-merge; run git status"
  fi
  [ "$(git rev-parse --verify --quiet HEAD)" = "$before" ] && [ ! -e .git/MERGE_HEAD ] &&
    [ -z "$(git --no-optional-locks status --porcelain --untracked-files=no 2>/dev/null)" ] ||
    halt "STOPPED at $b and main is not back at ${before:0:7} with a clean tree: run git status"
  for x in "${names[@]}"; do
    [ "$after" = 1 ] && lines+=("not tried $x")
    [ "$x" = "$b" ] && after=1
  done
  print_lines
  if [ "$kind" = conflict ]; then
    echo "land-all: conflict at $b: stopped, nothing after it merged"
  else
    echo "land-all: merge of $b failed (not a conflict; git's lines above): stopped, nothing after it merged"
  fi
  exit 1
}

merged=0
for b in "${names[@]}"; do
  t="$(tip "$b")" || halt "cannot read branch $b: stopped, nothing after it merged"
  before="$(git rev-parse --verify --quiet HEAD)" || halt "cannot read main: stopped before $b"
  in_main "$t"
  case $? in
  0)
    lines+=("already in main $b")
    continue
    ;;
  1) ;;
  *) halt "cannot tell whether main has $b: stopped, nothing after it merged" ;;
  esac
  git merge --no-edit -m "Merge branch '$b'" "refs/heads/$b" >"$out" 2>&1 </dev/null || stop "$b" "$before"
  # The merge must have put this tip on top of where main was, and main must still be checked out.
  in_main "$t" && git merge-base --is-ancestor "$before" HEAD 2>/dev/null &&
    [ "$(git symbolic-ref --quiet HEAD 2>/dev/null)" = refs/heads/main ] ||
    halt "STOPPED after merging $b: main does not hold ${t:0:7} on top of ${before:0:7}; run git log"
  lines+=("merged ${t:0:7} $b")
  merged=$((merged + 1))
done

head="$(git rev-parse --verify --quiet HEAD)"
print_lines
echo "land-all: $merged merged, main at ${head:0:7}; push as usual"
