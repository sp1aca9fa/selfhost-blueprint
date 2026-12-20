#!/usr/bin/env bash
# claude-todo.sh (A142): the box's hands for phone sessions' to-do entries, run as claude-push by claude-todo.py tick
# (the last step of claude-push.py's tick; claude-push-run.sh, the code pushes' runner, is not used and not changed).
# An entry goes into the global list on GitHub with no tap: the owner's call (2026-12-21, "no tap for to-dos, keep it
# for code"). So this can write to ONE branch of ONE repo: main of the repo whose row in the host's own guest/todo.conf
# starts with global-actions.md; nothing from the VM names a repo, branch or path. Never forced. What a commit may hold
# is claude-todo.py's gate, on the commit itself. Ops (answers on fd 1, messages on stderr):
#   todos <repo>     asks the VM (vm-git-serve pusher `todos <repo>`): 'entry <key> <base64|->' lines, 20 at most.
#                    Exit 3: the VM cannot be reached; 1: it did not answer for this repo.
#   file <seconds>   stdin '<repo> <key> <base64|->' lines: GitHub's main fetched, the list checked by the filer ('ok',
#                    or 'not <code>'), then each entry, oldest first: one commit, one push, main read back, 5 at most.
#                    Prints 'result <repo> <key> filed <id> | refused <code> | waiting <code>'. No entry: the check
#                    alone. No new entry is started in the last 15 of its seconds (no result: the next minute's).
#   todo-ok          tells the VM that filing works (the stamp that keeps its todo-file off the tap route).
#   verify           claude-vm verify's try of the whole way but the last step: GitHub's main fetched, the list
#                    checked, a test entry made into a commit by the real filer and passed by the gate, the write key
#                    tried on main with a push that sends nothing (--dry-run), the VM asked for each repo's entries and
#                    sent the stamp. Prints 'ok' or 'not <code>'; GitHub's main is never changed.
#   results          stdin '<repo> <key> <line>' lines to the VM: 'sent <repo> <key>' for each it took.
# A stop anywhere loses nothing and files nothing twice: the entry's ledger line (actions/vm-direct.txt) is in its own
# commit and is read from GitHub's main before anything is made; the VM lists the entry until it has a final result.
set -euo pipefail
umask 077
LC_ALL=C
NAME=claude-todo
SRC="$(dirname "$(readlink -f "$0")")"
exec 3>&1 1>&2
fail() { echo "$NAME: FAIL: $*"; exit 1; }
BC="$SRC/../box/box-common.sh"
[ -e "$BC" ] || BC="$SRC/../box-common.sh"
. "$BC"
. "$SRC/claude-vm-common.sh"
. "$SRC/claude-vm-git.sh"
name='^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$' vkey='^[0-9]{10}-[0-9a-f]{16}$'
code='[a-z][a-z0-9-]{0,39}' id='[A-Za-z0-9][A-Za-z0-9-]{0,39}'
tline="^(filed $id|refused $code|waiting $code)$"
# isb64: 8192 bytes at most in base64, or '-'. The length on its own: {1,10924} in the pattern takes bash over a second.
isb64() { [ "${#1}" -le 10924 ] && [[ "$1" =~ ^(-|[A-Za-z0-9+/]+={0,2})$ ]]; }
okname() { [[ "$1" =~ $name ]] && [[ "$1" != *..* ]]; }

OP="${1:-}"
case "$OP:$#" in
  todos:2) okname "$2" || fail "bad repo name" ;;
  file:2) [[ "$2" =~ ^[1-9][0-9]{0,2}$ ]] || fail "bad seconds" ;;
  todo-ok:1 | results:1 | verify:1) ;;
  *) echo "usage: claude-todo todos <repo> | file <seconds> | todo-ok | verify | results"; exit 2 ;;
esac
load_vm_conf || fail "$VMWHY"
pusher_ctx

if [ "$OP" = todos ]; then
  # head: an answer without an end stops here (20 entries are under 220 KB)
  out="$(vm_cmd "todos $2" </dev/null | head -c 300000)" && rc=0 || rc=$?
  [ "$rc" != 255 ] || { echo "$NAME: cannot reach the VM"; exit 3; }
  [ "$rc" = 0 ] || fail "the VM did not answer 'todos $2' (exit $rc)"
  n=0 bad=0
  while read -r k b x; do
    [[ "$k" =~ $vkey ]] && isb64 "$b" && [ -z "$x" ] || { [ -z "$k" ] || bad=$((bad + 1)); continue; }
    [ "$n" -lt 20 ] || { echo "$NAME: over 20 to-dos for $2: the rest later"; break; }
    n=$((n + 1))
    echo "entry $k $b" >&3
  done <<<"$out"
  # one line whatever their number: a VM taken over cannot bury the journal
  [ "$bad" = 0 ] || echo "$NAME: $bad line(s) of $2's to-dos skipped"
  exit 0
fi
if [ "$OP" = todo-ok ]; then vm_cmd todo-ok </dev/null >/dev/null && echo ok >&3 || fail "the VM did not take todo-ok"; exit 0; fi
if [ "$OP" = results ]; then
  while read -r REPO k line; do
    okname "$REPO" && [[ "$k" =~ $vkey ]] && [[ "$line" =~ $tline ]] || { echo "$NAME: a result line refused"; continue; }
    if vm_cmd "result $REPO $k $line" </dev/null >/dev/null; then echo "sent $REPO $k" >&3; else echo "$NAME: the VM did not take the result of $k in $REPO"; fi
  done
  exit 0
fi

# file and verify. The entries first (a bad line is this box's own mistake: none is read then).
if [ "$OP" = verify ]; then
  # the minute's run works in the same copy: it ends first, and none starts meanwhile
  [ ! -e "$H/run.lock" ] || { exec 9<"$H/run.lock" && flock -w 300 9; } || { echo "not busy" >&3; exit 0; }
  set -- verify 240
fi
END=$((SECONDS + $2)) ENT=() WHY=no-setup B="" DONE=0 HELD=" "
left() { echo $((END - SECONDS)); }
[ "$OP" = file ] && while read -r REPO k b; do
  okname "$REPO" && [[ "$k" =~ $vkey ]] && isb64 "$b" || fail "bad entry line"
  ENT+=("$k $REPO $b")
done
# in the order given: tick puts them in time order, with those that failed the filer or the gate (and newer ones for the
# same item) last, so a few that hang the filer each minute starve no new one
I=0
# of: the item an entry names (its fifth line), or nothing. tapped: an approval came in since this run began.
of() { [ "$1" = - ] || base64 -d <<<"$1" 2>/dev/null | tr -d '\0' | sed -nE '5s/^note: +([A-Za-z][A-Za-z0-9-]{0,39}) *$/\1/p'; }
# ans: the same, only for an answer (line 3): only a failing answer holds its item (adversarial re-review 4)
ans() { [ "$1" = - ] || base64 -d <<<"$1" 2>/dev/null | tr -d '\0' | sed -nE '3{/^kind: answer$/!q};5s/^note: +([A-Za-z][A-Za-z0-9-]{0,39}) *$/\1/p'; }
tapped() { [ -n "$(find "$R/var/lib/claude-push-inbox" -mindepth 1 -maxdepth 1 -newer "$T/start" -print -quit 2>/dev/null)" ]; }
# stop: the entry being worked on and every later one waits, for the reason in WHY (the list's or GitHub's state).
stop() {
  local k r b
  echo "$NAME: to-do filing waits: $WHY"
  for ((; I < ${#ENT[@]}; I++)); do
    read -r k r b <<<"${ENT[$I]}"
    echo "result $r $k waiting $WHY" >&3
  done
  exit 0
}
halt() { echo "not $WHY" >&3; stop; }

# Gate 1: the repo is the host's own constant (todo.conf's global row, repos.conf's address), the branch main.
read_host_repos
LIST="$(awk '$2 == "global-actions.md" && $3 == "actions" { print $1 }' "$SRC/guest/todo.conf")" || LIST=""
okname "$LIST" && SLUG="$(slug_of "$LIST")" || { echo "$NAME: $SRC/guest/todo.conf names no one global list"; halt; }
mkdir -p "$H/tmp" "$H/todo"
T="$(mktemp -d -p "$H/tmp")"
trap 'rm -rf "$T"' EXIT
: >"$T/start"
# an approval since the pusher's run began counts, not only one since this script began (adversarial re-review 3)
if [[ "${TODO_T0:-}" =~ ^[0-9]{9,11}$ ]]; then touch -d "@$((TODO_T0 - 1))" "$T/start" 2>/dev/null || true; fi
export TMPDIR="$T"
M="$H/todo/list.git" GHX=()
if [ -n "$R" ]; then
  GHURL="$R/github/$SLUG.git" GHX=(-c protocol.file.allow=always) GHSSH=""
else
  [ -r "$H/keys/gh-$LIST" ] || { echo "$NAME: no write key $H/keys/gh-$LIST (sudo claude-push keys)"; halt; }
  printf 'github.com %s\n' "$GH_HOSTKEY" >"$T/github_known_hosts"
  GHURL="git@github.com:$SLUG.git" GHSSH="$(ghssh "$H/keys/gh-$LIST" "$T/github_known_hosts") -o BatchMode=yes"
fi
# git to GitHub, killed when this run's time is nearly over (at least 10 s each)
gh() { local HGT=$(($(left) - 5)); [ "$HGT" -ge 10 ] || HGT=10; hgit "$GHSSH" "${GHX[@]}" "$@"; }
main_at() { local s n; while read -r s n; do [ "$n" != refs/heads/main ] || { echo "$s"; return; }; done <<<"$1"; echo none; }
todo() { python3 -I -B "$SRC/claude-todo.py" "$@" "$M" || echo broken; }
# The copy ($M) holds nothing that GitHub does not: one that a stop left with a lock or half made, that git cannot read,
# or that has grown (a pack a fetch, never packed) is made again, once a run; a copy that looks whole only once an hour,
# so a fault that is not the copy's never fetches the whole repo each minute (code re-review N1). Only this run uses it.
MADE=0
remake() {
  [ "$MADE" = 0 ] || return 1
  ! whole || [ -z "$(find "$H/todo/remade" -mmin -60 2>/dev/null)" ] || return 1
  MADE=1
  : >"$H/todo/remade"
  echo "$NAME: the box's copy of the list is made again from GitHub"
  rm -rf "$M" && mirror_reset "$M"
}
whole() {
  hgit "" --git-dir="$M" rev-parse --git-dir >/dev/null 2>&1 && [ -z "$(find "$M" -name '*.lock' -print -quit)" ] &&
    [ "$(find "$M/objects/pack" -type f | wc -l)" -lt 600 ]
}

# send <commit>: gate 2, a fast-forward push to main, then main read back. B=<commit>; or WHY. A push whose end is not
# known is never called filed: the next read of GitHub's main tells (its ledger).
send() {
  local ls now no=0
  gh -C "$M" push -q --no-verify --recurse-submodules=no "$GHURL" "$1:refs/heads/main" 2>"$T/push.err" || { no=1; clean <"$T/push.err" | head -5; }
  WHY=github-away
  ls="$(gh ls-remote "$GHURL" refs/heads/main)" || return 1
  now="$(main_at "$ls")"
  [ "$now" != "$1" ] || { B="$1"; return 0; }
  # GitHub answers and main did not move: it is the push that it did not take
  if [ "$now" != "$B" ]; then WHY=main-moved; elif [ "$no" = 1 ]; then WHY=push-refused; fi
  return 1
}
fetched() {
  gh -C "$M" fetch -q --no-tags --no-recurse-submodules --no-write-fetch-head --no-auto-gc "$GHURL" "+refs/heads/main:refs/todo/main" &&
    B="$(hgit "" -C "$M" rev-parse --verify 'refs/todo/main^{commit}')"
}
# base: GitHub's main fetched into B and the list on it clean; an owner's edit made on github.com is built in first, as
# a commit of its own (only when entries wait: a check alone writes nothing). Fails with WHY.
base() {
  local t o
  for t in 1 2 3; do
    WHY=github-away
    # a fetch that fails while GitHub answers is this copy's own fault
    fetched || { gh ls-remote "$GHURL" refs/heads/main >/dev/null && remake && fetched; } || return 1
    o="$(todo check "$B")"
    case "$o" in
      clean) return 0 ;;
      "built "*)
        [ "${#ENT[@]}" -gt 0 ] || return 0
        ! send "${o#built }" || return 0
        [ "$WHY" = main-moved ] || return 1 ;;
      "waiting "*) WHY="${o#waiting }"; return 1 ;;
      *) WHY=filer-failed
        ! remake || continue
        return 1 ;;
    esac
  done
  return 1
}
[ ! -e "$M" ] || whole || remake || halt
mirror_reset "$M" || halt
base || halt
if [ "$OP" = verify ]; then
  read -r -a TOP < <(awk 'NF == 2 && $1 !~ /^#/ { sub(/.*\//, "", $1); printf "%s ", $1 }' "$SRC/guest/repos.conf") || true
  k="$(date +%s)-$(od -An -N8 -tx1 /dev/urandom | tr -d ' \n')"
  o="$(todo check "$B")" && [[ "$o" != "built "* ]] || B="${o#built }"
  b="$(printf 'vm-todo 1\nkey: %s\nkind: step\nprefix: A\ntitle: A test entry of verify\nfrom: %s\nfor: global\n---\nNever pushed.\n' "$k" "${TOP[0]}" | base64 -w0)"
  o="$(todo file "$B" "${TOP[0]}" "$k" <<<"$b")"
  [[ "$o" =~ ^commit\ [0-9a-f]{40}\ V[1-9][0-9]*$ ]] || { [ "$o" != broken ] || o=filer-failed; o="${o#waiting }"; WHY="${o// /-}"; halt; }
  hgit "" -C "$M" update-ref -d refs/todo/new
  # main onto itself: the write key is asked, and there is nothing to send
  WHY=no-write-key
  gh -C "$M" push -q --dry-run --no-verify --recurse-submodules=no "$GHURL" refs/todo/main:refs/heads/main 2>"$T/push.err" || { clean <"$T/push.err" | head -5; halt; }
  WHY=vm-read
  for REPO in "${TOP[@]}"; do vm_cmd "todos $REPO" </dev/null >/dev/null || halt; done
  WHY=vm-stamp
  vm_cmd todo-ok </dev/null >/dev/null || halt
fi
echo ok >&3

for ((; I < ${#ENT[@]}; I++)); do
  [ "$DONE" -lt 5 ] && [ "$(left)" -ge 15 ] || { echo "$NAME: $((${#ENT[@]} - I)) to-dos left for the next minute"; break; }
  ! tapped || { echo "$NAME: an approval came in: $((${#ENT[@]} - I)) to-dos left for the next run"; break; }
  read -r k REPO b <<<"${ENT[$I]}"
  # an answer that waits is not overtaken by the done of the same item: the item would be closed without it
  it="$(of "$b")" || it=""
  if [ -n "$it" ] && [[ "$HELD" == *" $it="* ]]; then h="${HELD#*" $it="}"; echo "result $REPO $k waiting ${h%% *}" >&3; continue; fi
  for t in 1 2 3 none; do
    [ "$t" != none ] || { WHY=main-moved; stop; }
    o="$(todo file "$B" "$REPO" "$k" <<<"$b")"
    case "$o" in
      "commit "*)
        read -r _ c x <<<"$o"
        if send "$c"; then echo "result $REPO $k filed $x" >&3; DONE=$((DONE + 1)); break; fi
        [ "$WHY" = main-moved ] || stop
        base || stop ;;
      # the entry's own end, or a wait of its own: a list at its limit still takes a `done`, which makes room
      "filed "* | "refused "* | "waiting list-full" | "waiting filer-failed" | "waiting gate-refused")
        echo "result $REPO $k $o" >&3
        case "$o" in "waiting f"* | "waiting g"*) a="$(ans "$b")" || a=""; [ -z "$a" ] || HELD="$HELD$a=${o#waiting } " ;; esac
        break ;;
      "waiting "*) WHY="${o#waiting }"; stop ;;
      *) echo "result $REPO $k waiting filer-failed" >&3; a="$(ans "$b")" || a=""; [ -z "$a" ] || HELD="$HELD$a=filer-failed "; break ;;
    esac
  done
done
