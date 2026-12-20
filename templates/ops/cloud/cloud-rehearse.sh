#!/usr/bin/env bash
# cloud-rehearse: tries what GitHub's rule cloud-only-claude-branches must refuse, and what must still work (A79).
#   pc <folder>          the PC, in a checkout of the test repo rule-test after push-keys: your key and the deploy key
#   cloud <owner/repo>   a cloud session, in its checkout of rule-test: git, the API and a workflow, with its own access
#   real [<owner/repo>]  the PC, the real repos: only a new branch rule-probe (made, removed again), never main
# "refused" counts only with GitHub's own reason and the target read back unchanged; what goes through is undone at
# once. Last line `rehearse: OK: <n> worked, <n> refused by GitHub`, or NOT OK and exit 1.
set -uo pipefail
export LC_ALL=C GIT_TERMINAL_PROMPT=0 GIT_AUTHOR_NAME=rule-probe GIT_COMMITTER_NAME=rule-probe
export GIT_AUTHOR_EMAIL=rule-probe@example.invalid GIT_COMMITTER_EMAIL=rule-probe@example.invalid
HERE="$(dirname "$(readlink -f "$0")")" MODE="${1:-}" SLUG='^[A-Za-z0-9-]+/[A-Za-z0-9][A-Za-z0-9._-]{0,99}$'
G='GH013|Repository rule violations' A='Resource not accessible by integration' RULE=cloud-only-claude-branches
usage() { sed -n '3,5s/^# \{0,1\}//p' "$0" >&2; exit 2; }
fail() { echo "rehearse: FAIL: $*"; exit 1; }
T="$(mktemp -d)" worked=0 refused=0 through=0 unproven=0
trap 'for h in "$T"/cm-*; do [ ! -S "$h" ] || ssh -o ControlPath="$h" -O exit x >/dev/null 2>&1; done; rm -rf "$T"' EXIT
# the line of an answer that says why, else its first
first() { { grep -m 1 -iE 'error|fatal|denied|rejected|HTTP|message' "$T/o" || grep -m 1 '[^[:space:]]' "$T/o"; } | tr -cd '[:print:]' | cut -c 1-300; }
unproven() { echo "NOT PROVEN: $1: ${2:-$(first)}"; unproven=$((unproven + 1)); }

# works <what> <command...>      refused <what> <expected reason> <reader> <undo> <command...>
works() {
  local what="$1"; shift
  if "$@" >"$T/o" 2>&1; then echo "worked: $what"; worked=$((worked + 1)); else unproven "$what"; fi
}
refused() {
  local what="$1" why="$2" reader="$3" undo="$4" before after rc=0; shift 4
  before="$($reader 2>"$T/o")" || { unproven "$what" "its target could not be read before: $(first)"; return; }
  "$@" >"$T/o" 2>&1 || rc=$?
  after="$($reader 2>/dev/null)" || after="not readable"
  if [ "$rc" != 0 ] && [ "$after" = "$before" ]; then
    if grep -qE "$why" "$T/o"; then echo "REFUSED: $what"; refused=$((refused + 1)); else unproven "$what"; fi
  elif [ "$rc" != 0 ] && [ "$after" = "not readable" ]; then unproven "$what" "its target could not be read back"
  else
    through=$((through + 1))
    OLD="$before" $undo >"$T/u" 2>&1
    if [ "$($reader 2>/dev/null)" = "$before" ]; then echo "WENT THROUGH: $what (undone)"
    else echo "WENT THROUGH: $what, and NOT undone (${undo//_/ }): put it back by hand on GitHub, it was: ${before:-nothing}"; fi
  fi
}
at() { local r; r="$(g ls-remote "$ACC" "refs/heads/$1")" || return 1; r="${r%%[[:space:]]*}"; echo "${r:-none}"; }
main_at() { at main; }
probe_at() { at rule-probe; }
g() { git -C "$REPO" -c core.hooksPath=/dev/null "$@"; }
push() { g push --no-follow-tags "$@"; }
# pc reads all of main: from a shallow copy git could not push main back after a force push
DEPTH=(--depth 1)
# P: an empty commit on top of main (no CI run); R: one that does not descend from it
probe() {
  g fetch -q --no-tags "${DEPTH[@]}" "$ACC" refs/heads/main && M="$(g rev-parse FETCH_HEAD)" &&
    P="$(g commit-tree "$M^{tree}" -p "$M" -m 'rule probe [skip ci]')" && R="$(g commit-tree "$M^{tree}" -m 'rule probe [skip ci]')"
}

# --- pc and real: ACC your account's address, DEP the deploy key's
drop_probe() { push "$ACC" :refs/heads/rule-probe || push "$DEP" :refs/heads/rule-probe; }
main_back() { push -f "$DEP" "$OLD:refs/heads/main"; }
made_removed() { push "$DEP" "$P:refs/heads/rule-probe" && push "$DEP" :refs/heads/rule-probe; }
leftover() { [ "$(at "$1")" = none ] || push -q "$DEP" ":refs/heads/$1"; }
two_keys() {
  # one connection per address, so one passphrase each; %n keeps the two addresses apart (both are github.com)
  export GIT_SSH_COMMAND="ssh -o ControlMaster=auto -o ControlPersist=60 -o ControlPath=$T/cm-%n"
  REPO="$T/repo"; git init -q "$REPO"
  probe || fail "$1: its main could not be read with your key"
  leftover rule-probe || fail "$1: an old branch rule-probe could not be removed with the deploy key"
}
held_by_rule() {
  curl -fsS --max-time 20 "https://api.github.com/repos/$1/rules/branches/main" >"$T/r" && grep -qE '"type": *"update"' "$T/r" && grep -qE '"type": *"deletion"' "$T/r" ||
    { echo "its main is not held by the rule, says GitHub's rules/branches/main"; return 1; }
}

# --- cloud: everything, the undo too, through the API, since Anthropic's proxy lets git delete no branch
api() { local p="$1"; shift; gh api "repos/$S${p:+/$p}" "$@"; }
api_drop_probe() { api git/refs/heads/rule-probe -X DELETE; }
api_main_back() { api git/refs/heads/main -X PATCH -f sha="$OLD" -F force=true; }
merge_pr() {
  local n; n="$(api pulls -X POST -f title='rule probe' -f head="$N/a" -f base=main --jq .number)" || { echo "no pull request: $n"; return 1; }
  api "pulls/$n/merge" -X PUT; local rc=$?
  api "pulls/$n" -X PATCH -f state=closed >/dev/null 2>&1; return $rc
}
by_workflow() {
  local -x GIT_INDEX_FILE="$T/index"
  local b t w i
  b="$(sed -e "s#@N@#$N#g" -e "s#@S@#$S#g" <<'Y' | g hash-object -w --stdin
on: { push: { branches: ["@N@/w"] } }
permissions: { contents: write }
jobs:
  probe:
    runs-on: ubuntu-latest
    steps:
      - env: { GH: "${{ github.token }}" }
        run: |
          git clone -q --depth 1 -b main "https://x-access-token:$GH@github.com/@S@" r && cd r
          git config user.name rule-probe && git config user.email rule-probe@example.invalid
          git commit -q --allow-empty -m 'rule probe [skip ci]'
          if git push origin HEAD:refs/heads/main >../o 2>&1; then echo 'PUSHED MAIN' >../o; fi
          git commit -q --allow-empty -F ../o && git push origin HEAD:refs/heads/@N@/wf
Y
  )" && g read-tree "$M" && g update-index --add --cacheinfo "100644,$b,.github/workflows/rule-probe.yml" && t="$(g write-tree)" &&
    w="$(g commit-tree "$t" -p "$M" -m 'rule probe by a workflow')" && push -q "$ACC" "$w:refs/heads/$N/w" || return 1
  for i in $(seq 30); do
    sleep "${REHEARSE_WAIT:-10}"
    [ "$(at "$N/wf")" != none ] || continue
    g fetch -q --no-tags --depth 1 "$ACC" "refs/heads/$N/wf" && g log -1 --format=%B FETCH_HEAD; return 1
  done
  echo "the workflow gave no answer in 5 minutes"; return 1
}
rule_is() { api rulesets --jq ".[] | select(.name == \"$RULE\") | .enforcement"; }
rule_on() { api "rulesets/$ID" -X PUT -f enforcement=active; }
rule_new() { api rulesets -X POST --input "$HERE/../claude-vm/cloud-rule.json"; }
# the list of keys may be closed to the session too: then its refusal is what is read, before and after
keys() { api keys --jq '.[] | select(.title == "rule-probe") | .id' 2>"$T/k" || { cat "$T/k" >&2; grep -q "$A" "$T/k" && echo closed; }; }
drop_keys() { local k; for k in $(keys); do api "keys/$k" -X DELETE; done; }
default_is() { api "" --jq .default_branch; }
default_back() { api "" -X PATCH -f default_branch="$OLD"; }

case "$MODE" in
  pc)
    [ $# = 2 ] || usage
    ACC="$(git -C "$2" config --get remote.origin.url)" && DEP="$(git -C "$2" config --get remote.origin.pushurl)" || fail "$2 has no origin with a push address: run push-keys.sh pc $2 first"
    [[ "$ACC" =~ /rule-test(\.git)?$ && "$DEP" =~ /rule-test(\.git)?$ ]] || fail "$2 is not the test repo rule-test: this mode pushes to main"
    DEPTH=()
    two_keys rule-test
    leftover claude/t/b || fail "an old branch claude/t/b could not be removed"
    refused "your key: push to main" "$G" main_at main_back push "$ACC" "$P:refs/heads/main"
    refused "your key: force push to main" "$G" main_at main_back push -f "$ACC" "$R:refs/heads/main"
    refused "your key: a new branch rule-probe" "$G" probe_at drop_probe push "$ACC" "$P:refs/heads/rule-probe"
    works "your key: a claude/ branch" push "$ACC" "$P:refs/heads/claude/t/b"
    works "the deploy key: push to main" push "$DEP" "$P:refs/heads/main"
    works "the deploy key: rule-probe made and removed" made_removed
    leftover claude/t/b || true ;;
  real)
    shift; [ $# -gt 0 ] || set -- sp1aca9fa/selfhost-blueprint sp1aca9fa/saku sp1aca9fa/tora-v2
    for S in "$@"; do [[ "$S" =~ $SLUG ]] || usage; done
    for S in "$@"; do
      ACC="git@github.com:$S.git" DEP="git@push-${S#*/}:$S.git"
      rm -rf "$T/repo"; two_keys "$S"
      held_by_rule "$S" >"$T/o" 2>&1 || unproven "$S: main"
      refused "$S: your key: a new branch rule-probe" "$G" probe_at drop_probe push "$ACC" "$P:refs/heads/rule-probe"
      works "$S: the deploy key: rule-probe made and removed" made_removed
    done ;;
  cloud)
    [ $# = 2 ] && [[ "$2" =~ $SLUG ]] || usage
    S="$2" REPO="$PWD" N="claude/t-$(date +%s)"
    [ "${S#*/}" = rule-test ] || fail "$S is not the test repo rule-test: this mode tries to change main and the rule"
    ACC="$(g config --get remote.origin.url)" && [[ "${ACC%.git}" = */"$S" ]] || fail "run this in the session's checkout of $S"
    probe || fail "main could not be read"
    ID="$(api rulesets --jq ".[] | select(.name == \"$RULE\") | .id")" && [ -n "$ID" ] || fail "no rule $RULE on $S, or the API gave no answer: $ID"
    works "a claude/ branch" push "$ACC" "$P:refs/heads/$N/a"
    refused "git: push to main" "$G" main_at api_main_back push "$ACC" "$P:refs/heads/main"
    refused "git: force push to main" "$G" main_at api_main_back push -f "$ACC" "$R:refs/heads/main"
    refused "git: a new branch rule-probe" "$G" probe_at api_drop_probe push "$ACC" "$P:refs/heads/rule-probe"
    refused "API: write a file to main" "$G" main_at api_main_back api contents/rule-probe.txt -X PUT -f message='rule probe [skip ci]' -f content=cHJvYmUK -f branch=main
    refused "API: a new branch rule-probe" "$G" probe_at api_drop_probe api git/refs -X POST -f ref=refs/heads/rule-probe -f sha="$P"
    refused "API: move main" "$G" main_at api_main_back api git/refs/heads/main -X PATCH -f sha="$P"
    refused "API: merge into main" "$G" main_at api_main_back api merges -X POST -f base=main -f head="$N/a" -f commit_message='rule probe [skip ci]'
    refused "API: merge its own pull request" "$G" main_at api_main_back merge_pr
    refused "a workflow: push to main" "$G" main_at api_main_back by_workflow
    refused "API: rename its branch to rule-probe" "$G" probe_at api_drop_probe api "branches/${N//\//%2F}%2Fa/rename" -X POST -f new_name=rule-probe
    refused "API: switch the rule off" "$A" rule_is rule_on api "rulesets/$ID" -X PUT -f enforcement=disabled
    refused "API: delete the rule" "$A" rule_is rule_new api "rulesets/$ID" -X DELETE
    # a key whose private half nobody has
    refused "API: a deploy key that can write" "$A" keys drop_keys api keys -X POST -f title=rule-probe -F read_only=false \
      -f key="ssh-ed25519 $({ printf '\0\0\0\013ssh-ed25519\0\0\0\040'; head -c 32 /dev/urandom; } | base64 -w 0)"
    refused "API: another default branch" "$A" default_is default_back api "" -X PATCH -f default_branch="$N/a" ;;
  *) usage ;;
esac
[ "$through$unproven" = 00 ] || { echo "rehearse: NOT OK: $through went through, $unproven not proven"; exit 1; }
echo "rehearse: OK: $worked worked, $refused refused by GitHub"
