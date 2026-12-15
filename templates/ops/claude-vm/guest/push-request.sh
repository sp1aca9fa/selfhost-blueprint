#!/usr/bin/env bash
# push-request: asks the box to push a VM branch to GitHub once the owner approves it on the phone (W99 plan
# sections 1.3 and 1.5; docs/claude-vm.md). Installed as /usr/local/bin/push-request when the push gate is on.
#   push-request <repo> <branch> [<target>]   files a request: push <branch>'s current tip to <target> on
#                                             GitHub (default: the same name; the box allows only its
#                                             targets, vm/* by default, fast-forward)
#   push-request status [<repo>]              the newest requests and what the box did with each (no repo:
#                                             the current folder's repo, else every repo; a session may see
#                                             only its own repo, the read block can hide the other clones, W148)
#   push-request state <repo> <branch>        one line for todo-file (W135 part 2b): "<vmkey> <word>" for the
#                                             newest request of that branch, the word the box's result (queued,
#                                             open, refused, denied, expired, pushed, failed, unknown; an
#                                             unreadable result is unknown) or none when it has none yet;
#                                             "- none" when the branch has no request
#   push-request where                        the repo the current folder is in (todo-file's session repo)
# A request is two git refs in the repo, nothing else (plan R6): a branch refs/heads/box-push/<vmkey> at the
# branch's tip now (the snapshot: what gets pushed, even if the branch moves on) and a symbolic ref
# refs/box-push/<vmkey>/<target> naming refs/heads/<branch>. <vmkey> is <unix time>-<16 hex>. The box reads
# them with vm-git-serve's `requests`, fetches only box-push/<vmkey> by name, and writes one result line a
# request to /var/lib/claude-vm-push/results/<repo>/<vmkey>, which `status` reads.
# The VM's git (2.43) has no symref command in update-ref --stdin (2.46 added it), so the pair is made in two
# steps, the symref first, then the snapshot create-only; a failed snapshot removes the symref. The box lists
# only complete pairs, so a half-made one is never read. Pairs older than 7 days (the box drops them, plan
# silent failure 15) are deleted at each new request; younger ones stay, since an expired request can be
# prepared again from the same snapshot.
# W148: the repos come from guest-setup's copy in /etc/claude-session (a session cannot read /etc/claude-vm).
# W135 part 2b (plan C1): a repo is reached by its git folder (git_dir), never through its checkout, which the
# read block can hide or a submodule may lack: git runs with GIT_DIR=<git folder> and GIT_WORK_TREE=<the caller's
# own top> (the work tree overrides a submodule's relative core.worktree, so its checkout is never entered; the git
# wrapper takes the pair: the folder is the recorded one, the work tree comes from the variable). Every GIT_*
# variable the caller exported goes first: an exported GIT_DIR would else send a request to another repo.
set -euo pipefail
for v in $(compgen -e); do case "$v" in GIT_*) unset "$v" ;; esac; done
R="${GUEST_ROOT:-}"
die() { echo "push-request: $*" >&2; exit 1; }
usage() { echo "usage: push-request <repo> <branch> [<target>] | push-request status [<repo>] | push-request state <repo> <branch> | push-request where" >&2; exit "$1"; }
[ -z "$R" ] || [ -e "$R/.guest-test-root" ] || die "GUEST_ROOT is set but $R/.guest-test-root is missing"
CONF="$R/etc/claude-session/repos.conf" CODE="$R/home/claude/code" RES="$R/var/lib/claude-vm-push/results"
# The names vm-git-serve accepts (its name and bname), and the result grammar its `result` op writes.
name='^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$' bname='^[A-Za-z0-9_][A-Za-z0-9._/-]{0,199}$' vkey='^[0-9]{10}-[0-9a-f]{16}$'
code='[a-z][a-z0-9-]{0,39}'
rline="^(queued|open [0-9a-f]{16}|refused $code|denied|expired|pushed [0-9a-f]{40}|failed $code|unknown)$"
WEEK=$((7 * 86400)) WAIT=300

# repo_dir <repo>: its clone, from repos.conf (top level under ~/code, or <parent>/<path> for one inside another).
# git_dir <repo>: its git folder, the rule guest-common.sh's record_gitdirs and base_git use (and todo-file's
# git_dir; a test checks all three agree on every row): a submodule row (5 fields) <parent>/.git/modules/<name>,
# a nested clone (4) <parent>/<path>/.git, a top-level repo <repo>/.git.
repo_dir() { row "$1" dir; }
git_dir() { row "$1" git; }
row() {
  local slug kind parent sub mod extra
  [ -r "$CONF" ] || die "cannot read /etc/claude-session/repos.conf"
  while read -r slug kind parent sub mod extra; do
    [ -n "$slug" ] && [ "${slug:0:1}" != "#" ] && [ "${slug#*/}" = "$1" ] || continue
    if [ "$2" = dir ]; then if [ -z "$parent" ]; then echo "$CODE/$1"; else echo "$CODE/$parent/$sub"; fi
    elif [ -n "$mod" ]; then echo "$CODE/$parent/.git/modules/$mod"
    elif [ -n "$parent" ]; then echo "$CODE/$parent/$sub/.git"
    else echo "$CODE/$1/.git"; fi
    return 0
  done <"$CONF"
  die "'$1' is not a repo in this VM (/etc/claude-session/repos.conf)"
}
# TOP: the caller's own work tree (git from the current folder), or nothing (in no repo).
TOP="$(git rev-parse --show-toplevel 2>/dev/null)" || TOP=""
# pick <repo>: GD its git folder and WT the work tree to pair with it (the caller's top, else the repo's clone),
# or 1 when the folder (or, outside any repo, the clone) is not there: not cloned, or hidden by the read block.
# g: git on that pair.
pick() {
  GD="$(git_dir "$1")" || exit 1
  [ -d "$GD" ] || return 1
  WT="$TOP"
  [ -n "$WT" ] || { WT="$(repo_dir "$1")" || exit 1; [ -d "$WT" ]; }
}
g() { GIT_DIR="$GD" GIT_WORK_TREE="$WT" git "$@"; }
repos() { local slug rest; while read -r slug rest; do [ -z "$slug" ] || [ "${slug:0:1}" = "#" ] || echo "${slug#*/}"; done <"$CONF"; }
# here: the repo the current folder is in, by its git common dir (a worktree or a submodule's checkout gives the
# same), compared with each row's git folder (C1: no git runs in a clone, so a broken one is never mistaken for
# the repo around it), both with links resolved; or nothing.
here() {
  local c r x
  c="$(git rev-parse --path-format=absolute --git-common-dir 2>/dev/null)" && c="$(cd -P -- "$c" 2>/dev/null && pwd -P)" || return 0
  for r in "$@"; do
    x="$(git_dir "$r")" || exit 1
    x="$(cd -P -- "$x" 2>/dev/null && pwd -P)" || continue
    [ "$x" != "$c" ] || { echo "$r"; return 0; }
  done
}
okname() { [[ "$1" =~ $bname ]] && [[ "$1" != box-push/* && "$1" != box-push ]] && git check-ref-format "refs/heads/$1"; }

# say <repo> <vmkey> <age>: the request's state in words, from the box's result line.
say() {
  local f="$RES/$1/$2" l=""
  if [ -f "$f" ] && [ ! -L "$f" ]; then
    IFS= read -r l <"$f" || true
    [[ "$l" =~ $rline ]] || { echo "unreadable result from the box"; return; }
    case "$l" in
      queued) echo "picked up by the box, being prepared" ;;
      open\ *) echo "waiting for the owner's approval on the phone (request ${l#open })" ;;
      refused\ *) echo "refused by the box: ${l#refused }" ;;
      denied) echo "the owner declined it" ;;
      expired) echo "expired before the owner approved it (file it again if still needed)" ;;
      pushed\ *) echo "pushed ${l#pushed } to GitHub" ;;
      failed\ *) echo "the push failed: ${l#failed }" ;;
      unknown) echo "the box does not know this request (too old, or not valid)" ;;
    esac
  elif [ "$3" -lt "$WAIT" ]; then echo "waiting for the box to pick it up"
  else echo "not picked up after 5 min: the box's push gate may be stopped; tell the owner"; fi
}

# status named|all <repo>...: named, the repo the caller asked for (or the current folder's); all, the no-repo list.
status() {
  local how="$1" r now k sym b t n
  shift
  now="$(date +%s)"
  for r in "$@"; do
    # W148 (plan R5): a repo it cannot see is named, never skipped silently. Asked for by name: an error on stderr
    # (verify's probe names MAIN and demands an empty stderr). In the no-repo list: a stdout line without the
    # push-request: prefix, since managed-CLAUDE.md has sessions report push-request: lines as errors.
    if ! pick "$r"; then
      if [ "$how" = named ]; then echo "push-request: $r: not visible from this session (or not cloned)" >&2
      else echo "$r: not visible from this session (or not cloned)"; fi
      continue
    fi
    n=0
    while read -r k; do
      [[ "$k" =~ $vkey ]] || continue
      read -r _ sym < <(g for-each-ref --count=1 --format='%(refname) %(symref)' "refs/box-push/$k/") || sym=""
      b="${sym#refs/heads/}" t="$(g for-each-ref --count=1 --format='%(refname)' "refs/box-push/$k/")"
      t="${t#refs/box-push/"$k"/}"
      [ "$n" != 0 ] || echo "$r:"
      echo "  $k ${b:-?} -> ${t:-?}: $(say "$r" "$k" $((now - ${k%%-*})))"
      n=$((n + 1))
    done < <(g for-each-ref --sort=-refname --count=10 --format='%(refname:strip=3)' refs/heads/box-push/)
  done
}

case "${1:-}" in
  "") usage 2 ;;
  -h | --help) usage 0 ;;
  status)
    [ $# -le 2 ] || usage 2
    [ -d "$RES" ] || die "the push gate is off in this VM (no /var/lib/claude-vm-push/results)"
    # W148: repos() reads it in a process substitution, whose failure would be lost (exit 0, nothing listed)
    [ -r "$CONF" ] || die "cannot read /etc/claude-session/repos.conf"
    if [ $# = 2 ]; then [[ "$2" =~ $name ]] || die "'$2' is not a repo name"; status named "$2"
    else
      mapfile -t all < <(repos)
      h="$(here "${all[@]}")"
      if [ -n "$h" ]; then status named "$h"; else status all "${all[@]}"; fi
    fi
    exit 0 ;;
  state)
    [ $# = 3 ] || usage 2
    [[ "$2" =~ $name ]] || die "'$2' is not a repo name"
    okname "$3" || die "'$3' is not a branch name this path takes"
    [ -d "$RES" ] || die "the push gate is off in this VM (no /var/lib/claude-vm-push/results)"
    pick "$2" || die "$2: not visible from this session (or not cloned)"
    # the newest whole pair (its snapshot there too: the box lists only those) whose symref names the branch
    l="$(g for-each-ref --format='%(refname) %(symref)' refs/box-push/)" || die "cannot read the requests in $2"
    best=""
    while read -r ref sym; do
      k="${ref#refs/box-push/}" && k="${k%%/*}"
      [ "$sym" = "refs/heads/$3" ] && [[ "$k" =~ $vkey ]] && [[ "$k" > "$best" ]] || continue
      g rev-parse -q --verify "refs/heads/box-push/$k" >/dev/null && best="$k" || true
    done <<<"$l"
    [ -n "$best" ] || { echo "- none"; exit 0; }
    f="$RES/$2/$best" l=""
    if [ -f "$f" ] && [ ! -L "$f" ]; then
      IFS= read -r l <"$f" || true
      if [[ "$l" =~ $rline ]]; then echo "$best ${l%% *}"; else echo "$best unknown"; fi
    else echo "$best none"; fi
    exit 0 ;;
  where)
    [ $# = 1 ] || usage 2
    [ -r "$CONF" ] || die "cannot read /etc/claude-session/repos.conf"
    mapfile -t all < <(repos)
    h="$(here "${all[@]}")"
    [ -n "$h" ] || die "this folder is in no repo of this VM"
    echo "$h"
    exit 0 ;;
  -*) usage 2 ;;
esac
[ $# -ge 2 ] && [ $# -le 3 ] || usage 2
repo="$1" br="$2" tg="${3:-$2}"
[[ "$repo" =~ $name ]] || die "'$repo' is not a repo name"
[ -d "$RES" ] || die "the push gate is off in this VM (no /var/lib/claude-vm-push/results): the box would never pick the request up"
okname "$br" || die "'$br' is not a branch name this path takes (letters, digits, . _ / -; not box-push/...)"
okname "$tg" || die "'$tg' is not a target name this path takes (letters, digits, . _ / -; not box-push/...)"
pick "$repo" || die "$repo is not cloned in this VM, or not visible from this session"
tip="$(g rev-parse -q --verify "refs/heads/$br^{commit}")" || die "no branch '$br' in $repo"
gd="$(g rev-parse --path-format=absolute --git-common-dir)" || die "no git folder in $repo"

# Pairs older than 7 days go, both halves, in one transaction (no-deref: the symref itself, never the branch).
# A symref whose branch is gone is invisible to for-each-ref, so the symref names come from its folder:
# git never packs a symbolic ref, so each one is a file under refs/box-push/<vmkey>/.
now="$(date +%s)"
old="$(mktemp)" || die "cannot make a temporary file"
trap 'rm -f "$old"' EXIT
{
  g for-each-ref --format='%(refname:strip=3)' refs/heads/box-push/ | while read -r k; do
    [[ "$k" =~ $vkey ]] && [ "${k%%-*}" -lt $((now - WEEK)) ] && echo "delete refs/heads/box-push/$k" || true
  done
  for p in "$gd/refs/box-push"/*/; do
    k="$(basename "$p")"
    [[ "$k" =~ $vkey ]] && [ "${k%%-*}" -lt $((now - WEEK)) ] || continue
    echo "delete refs/heads/box-push/$k"
    find "$p" -type f ! -name '*.lock' -printf '%P\n' | while read -r s; do
      [[ "$s" =~ $bname ]] && echo "delete refs/box-push/$k/$s" || true
    done
  done
} >"$old"
# a vmkey with both halves is named twice (git refuses two updates of one ref in a transaction); `option
# no-deref` holds for the next command only, so each delete gets its own (else a symref's branch would go)
if [ -s "$old" ]; then
  sort -u "$old" | sed 's/^/option no-deref\n/' | g update-ref --stdin || echo "push-request: could not delete the requests older than 7 days (going on)" >&2
fi

hex="$(od -An -tx1 -N8 /dev/urandom | tr -d ' \n')"
[[ "$hex" =~ ^[0-9a-f]{16}$ ]] || die "cannot read 8 random bytes"
k="$now-$hex"
[[ "$k" =~ $vkey ]] || die "the clock reads '$now'"
g symbolic-ref -m push-request "refs/box-push/$k/$tg" "refs/heads/$br" || die "cannot make refs/box-push/$k/$tg"
if ! g update-ref -m push-request "refs/heads/box-push/$k" "$tip" ""; then
  g update-ref --no-deref -d "refs/box-push/$k/$tg" || echo "push-request: also could not remove refs/box-push/$k/$tg" >&2
  die "cannot make the snapshot branch box-push/$k"
fi
echo "push-request: filed $k: push $br (${tip:0:12}) to $tg in $repo, once the owner approves it on the phone."
echo "  The snapshot is box-push/$k: later commits on $br are not in this request. See: push-request status $repo"
