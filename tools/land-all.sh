#!/bin/bash
# Lands every waiting blueprint branch in one run (I36; claude/README.md "How a change lands").
#
#   tools/land-all.sh --dry-run   prints what it would merge; changes nothing
#   tools/land-all.sh             merges each queued tip main does not have yet, in queue order
#
# The owner runs it in a terminal outside the sandbox, and only once sessions cannot write this
# folder (the user settings deny tools/, docs/sandbox.md; from a session `test -w tools/land-all.sh`
# fails): a session that could rewrite this file would run its own code here.
#
# Sessions only write the queue, private/land-queue.txt: one line per reviewed branch, in landing
# order, `<branch> <base>..<tip>` (full 40-hex shas; the branch wt/<a-z 0-9 . _ -> or
# worktree-agent-<hex>). <base> is where the branch started at its first review: main's tip then,
# or the tip of the branch it was built on (that branch needs its own earlier line). <tip> is its
# last reviewed tip. Lines starting with `#` and blank lines are skipped. The tip pins what lands: a
# branch that moved since review is refused, the sha itself is merged, and main..<tip> must stay
# inside <base>..<tip>. The queue and private/ must not be symlinks, and a refusal never prints a
# line's text (only its number), so a queue pointed at a secret cannot show it.
#
# It refuses (exit 2, nothing changed), before any merge:
# - unless this is the top of a main checkout (.git a real directory, .git/commondir absent or
#   exactly "."), on branch main, with no merge, cherry-pick, revert or rebase in progress;
# - on anything that makes git show other content than the shas name or hides a change, all of it
#   writable by a session: .git/shallow, grafts, replace refs, a non-empty .git/info/attributes or
#   an untracked .gitattributes (merge=union resolves a conflict silently), a tracked file hidden
#   from git status (assume-unchanged, skip-worktree: `git ls-files -v` tag other than H), a change
#   to a tracked file, or any problem `git fsck` finds (a forged object);
# - on a queue line not of that form, a branch named twice, a branch that is not local or no longer
#   at its <tip>, a <base> not in <tip>'s history, or a <base> neither in main nor in an earlier
#   line's <tip> (main..<tip> would then hold commits the review did not see).
# Untracked files are allowed: the checkout always has some (.claude/, the sandbox's stand-ins), and
# git itself stops a merge that would overwrite one.
#
# A real run merges each tip with `git merge --no-edit` ("Merge branch '<branch>'"); a tip main
# already has is "already in main". After each merge main must still be checked out, hold the tip
# on top of where it was, and have a clean tree. At the first merge that fails it runs
# `git merge --abort` when a merge was left open, checks main is back where it was before that
# branch, and stops (exit 1): nothing after it is tried. It ends with one line per queued branch
# and one verdict line. It never pushes and never edits the queue: the next session clears a line
# once its <tip> is in main (`git merge-base --is-ancestor <tip> main`).
#
# Fixed PATH and /bin/bash: a session can write some directories on the owner's PATH (pnpm's global
# bin, for one), so neither git nor bash is looked up there. Replace refs and grafts are off for
# every git call. Variables from the caller's shell that point git at another repository, index,
# object store or history, or inject config, are dropped (the other GIT_* variables change nothing
# a run at the top of a real .git directory does).
set -uo pipefail
export PATH=/usr/local/bin:/usr/bin:/bin
export LC_ALL=C # [a-z] in the line pattern means a to z only
# A graft file that can never exist (/dev/null is not a folder): git reads no grafts, and, unlike
# GIT_GRAFT_FILE=/dev/null, prints no "grafts are deprecated" hint into the output checked below.
export GIT_NO_REPLACE_OBJECTS=1 GIT_GRAFT_FILE=/dev/null/none
unset GIT_DIR GIT_WORK_TREE GIT_COMMON_DIR GIT_INDEX_FILE GIT_OBJECT_DIRECTORY \
  GIT_ALTERNATE_OBJECT_DIRECTORIES GIT_SHALLOW_FILE GIT_CONFIG_PARAMETERS GIT_CONFIG_COUNT

QUEUE=private/land-queue.txt
LINE_RE='^(wt/[a-z0-9._-]+|worktree-agent-[0-9a-f]+) ([0-9a-f]{40})\.\.([0-9a-f]{40})$'
BLANK_RE='^[[:space:]]*$'
COMMENT_RE='^[[:space:]]*#'

lines=()  # one per queued branch, printed at the end
started=0 # 1 once the first git merge has run: from then on a failure stops with exit 1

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

fail() {
  [ "$started" = 1 ] && halt "STOPPED: $1"
  refuse "$1"
}

show() { printf '%s\n' "$1" | sed 's/^/  git: /' >&2; } # git's own lines, indented

usage() {
  echo "usage: tools/land-all.sh [--dry-run]
The queue, private/land-queue.txt: one line per branch, in landing order: <branch> <base>..<tip>
(full shas). <base>: where the branch started at its first review, main's tip then or the tip of
the branch it was built on (that branch needs its own earlier line). <tip>: its last reviewed tip." >&2
  exit "$1"
}

# Exit 0: commit $1 is in the history of $2; 1: it is not. A git error (a sha with no commit
# behind it) stops the run instead of counting as either.
ancestor() {
  git merge-base --is-ancestor "$1" "$2" 2>/dev/null
  case $? in
  0) return 0 ;;
  1) return 1 ;;
  *) fail "git cannot tell whether ${1:0:7} is in the history of ${2:0:7} (no such commit, or it cannot be read)" ;;
  esac
}

# Changes to tracked files: git status, with --no-optional-locks so a dry run does not even
# refresh the index file. Any output counts, git's own errors included.
changes() { git --no-optional-locks status --porcelain --untracked-files=no 2>&1; }
# Tracked files git status would not report (assume-unchanged `h`, skip-worktree `S`, and so on).
hidden() { git ls-files -v 2>&1 | grep -v '^H '; }
clean() { [ -z "$(changes)" ] && [ -z "$(hidden)" ]; }

dry=0
case "$#:${1:-}" in
0:) ;;
1:--dry-run) dry=1 ;;
1:-h | 1:--help) usage 0 ;;
*) usage 2 ;;
esac

cd -P -- "$(dirname -- "${BASH_SOURCE[0]}")/.." 2>/dev/null || refuse "cannot cd to the checkout"
here="$(pwd -P)"

# The main checkout, checked before git reads anything from .git: a .git that is a file or a
# symlink, or a commondir naming another place, borrows its repository; git must then see this
# folder as the top of a checkout (not a bare repository, not core.worktree elsewhere, not a
# checkout above an empty .git). A commondir must be a regular file (a FIFO would hang the read).
[ -d .git ] && [ ! -L .git ] ||
  refuse "$here is not the top of a main checkout (.git is not a directory: a linked worktree, a submodule or no repository)"
if [ -e .git/commondir ] || [ -L .git/commondir ]; then
  [ -f .git/commondir ] && [ "$(cat .git/commondir)" = . ] ||
    refuse ".git/commondir exists and is not exactly \".\""
fi
[ "$(git rev-parse --show-toplevel 2>/dev/null)" = "$here" ] ||
  refuse "$here is not the top of its checkout (git sees another top, or a bare repository)"
[ "$(git symbolic-ref --quiet HEAD 2>/dev/null)" = refs/heads/main ] || refuse "not on branch main"
head="$(git rev-parse --verify --quiet 'HEAD^{commit}')" || refuse "main has no commit"
for state in MERGE_HEAD CHERRY_PICK_HEAD REVERT_HEAD rebase-merge rebase-apply; do
  [ ! -e ".git/$state" ] || refuse "a merge, cherry-pick, revert or rebase is in progress (.git/$state)"
done

# What would make git show other content than the queued shas name, or hide a change.
[ ! -e .git/shallow ] && [ ! -L .git/shallow ] || refuse ".git/shallow exists: git would see a cut history"
[ ! -s .git/info/grafts ] || refuse ".git/info/grafts is not empty: grafts rewrite history"
x="$(git for-each-ref --format='%(refname)' refs/replace/ 2>&1)"
[ -z "$x" ] || refuse "replace refs exist (${x%%$'\n'*}): they make one commit stand for another"
[ ! -s .git/info/attributes ] ||
  refuse ".git/info/attributes is not empty: an attribute such as merge=union resolves conflicts silently"
x="$(git ls-files -o -- ':(glob)**/.gitattributes' 2>&1)"
[ -z "$x" ] || refuse "an untracked .gitattributes (${x%%$'\n'*}): an attribute such as merge=union resolves conflicts silently"
x="$(changes)"
[ -z "$x" ] || refuse "the tree has changes to tracked files, or git status failed (see git status)"
x="$(hidden)"
[ -z "$x" ] || refuse "tracked files hidden from git status (git ls-files -v: ${x%%$'\n'*})"
x="$(git fsck --no-dangling --no-progress 2>&1)" || {
  show "$x"
  refuse "git fsck found a problem (its lines above): an object may be damaged or forged"
}

# The queue: every line checked, and every tip pinned, before anything is merged. A symlinked
# private/ or queue could point at any file the owner can read: refused.
[ ! -L private ] || refuse "$here/private is a symlink: the queue must be a file in this checkout"
[ ! -L "$QUEUE" ] || refuse "$here/$QUEUE is a symlink: the queue must be a file in this checkout"
[ -f "$QUEUE" ] && [ -r "$QUEUE" ] || refuse "no readable queue file $here/$QUEUE"
names=()
tips=()
plan=() # the dry run's lines
want=0
# Exit 0 when commit $1 is in main or in an earlier line's tip (in main once that line lands).
landed() {
  local t
  ancestor "$1" "$head" && return 0
  for t in ${tips[@]+"${tips[@]}"}; do ancestor "$1" "$t" && return 0; done
  return 1
}
n=0
while IFS= read -r line || [ -n "$line" ]; do
  n=$((n + 1))
  [[ "$line" =~ $BLANK_RE || "$line" =~ $COMMENT_RE ]] && continue
  [[ "$line" =~ $LINE_RE ]] ||
    refuse "$QUEUE line $n is not \"<branch> <base>..<tip>\" (wt/<a-z0-9._-> or worktree-agent-<hex>, two full shas)"
  b="${BASH_REMATCH[1]}"
  base="${BASH_REMATCH[2]}"
  tip="${BASH_REMATCH[3]}"
  for seen in ${names[@]+"${names[@]}"}; do
    [ "$seen" = "$b" ] && refuse "$QUEUE line $n repeats $b"
  done
  now="$(git rev-parse --verify --quiet "refs/heads/$b^{commit}")" || refuse "$QUEUE line $n: no local branch $b"
  [ "$now" = "$tip" ] || refuse "$b moved since review: queued ${tip:0:7}, now ${now:0:7}"
  ancestor "$base" "$tip" || refuse "$QUEUE line $n: ${base:0:7} is not in the history of ${tip:0:7}"
  landed "$base" || refuse "$b needs ${base:0:7} in main first (it is not in main or in an earlier line's tip)"
  if landed "$tip"; then
    plan+=("already in main $b")
  else
    plan+=("would merge ${tip:0:7} $b")
    want=$((want + 1))
  fi
  names+=("$b")
  tips+=("$tip")
done <"$QUEUE"
if [ "${#names[@]}" = 0 ]; then
  echo "land-all: the queue is empty: nothing to land"
  exit 0
fi

if [ "$dry" = 1 ]; then
  for x in "${plan[@]}"; do echo "$x"; done
  echo "land-all: dry run: $want would merge, nothing changed"
  exit 0
fi

# After a failed merge of line $1 (main was at $2 before it; git's output $3): close the merge,
# check main is back at $2 with a clean tree, then stop.
stop() {
  local i="$1" before="$2" b="${names[$1]}" kind=failure j
  show "$3"
  if [ -e .git/MERGE_HEAD ]; then
    [ -n "$(git ls-files --unmerged 2>/dev/null)" ] && kind=conflict
    git merge --abort >/dev/null 2>&1 ||
      halt "STOPPED at $b and git merge --abort failed: the checkout is mid-merge; run git status"
  fi
  [ "$(git rev-parse --verify --quiet HEAD)" = "$before" ] && [ ! -e .git/MERGE_HEAD ] && clean ||
    halt "STOPPED at $b and main is not back at ${before:0:7} with a clean tree: run git status"
  for ((j = i + 1; j < ${#names[@]}; j++)); do lines+=("not tried ${names[$j]}"); done
  print_lines
  if [ "$kind" = conflict ]; then
    echo "land-all: conflict at $b: stopped, nothing after it merged"
  else
    echo "land-all: merge of $b failed (not a conflict; git's lines above): stopped, nothing after it merged"
  fi
  exit 1
}

cur="$head" # main's tip, as last checked
merged=0
for i in "${!names[@]}"; do
  b="${names[$i]}"
  t="${tips[$i]}"
  if ancestor "$t" "$cur"; then
    lines+=("already in main $b")
    continue
  fi
  started=1
  # </dev/null: nothing git starts (a hook) waits on the owner's terminal.
  x="$(git merge --no-edit -m "Merge branch '$b'" "$t" 2>&1 </dev/null)" || stop "$i" "$cur" "$x"
  # Main must still be checked out and hold this tip on top of where it was, with a clean tree.
  # (An unreadable HEAD leaves now empty, and ancestor then stops the run.)
  now="$(git rev-parse --verify --quiet HEAD)"
  [ "$(git symbolic-ref --quiet HEAD 2>/dev/null)" = refs/heads/main ] && ancestor "$t" "$now" &&
    ancestor "$cur" "$now" && clean ||
    halt "STOPPED after merging $b: main does not hold ${t:0:7} on top of ${cur:0:7} with a clean tree; run git status and git log"
  lines+=("merged ${t:0:7} $b")
  merged=$((merged + 1))
  cur="$now"
done

print_lines
echo "land-all: $merged merged, main at ${cur:0:7}; push as usual"
