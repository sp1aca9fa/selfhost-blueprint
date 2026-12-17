#!/usr/bin/env bash
# claude-push-run: the push gate's git work (W99 plan 1.1, 1.7 step 4, 1.9.4), run by claude-push.py's tick
# as claude-push (pusher_ctx refuses anyone else). Its own mirrors, keys and home under /var/lib/claude-push;
# the VM over its own vmfetch key (vm-git-serve pusher); GitHub with the repo's write deploy key, its host key
# pinned. Under BOX_ROOT (tests, selftest) a bare repo $R/github/<owner>/<repo>.git stands in for GitHub.
#   requests                          every repo's open requests: 'req <repo> <vmkey> <branch> <target>' lines,
#                                     at most 20 a repo (the VM lists its newest 20; more is a VM gone wrong)
#   results                           stdin '<repo> <vmkey> <line>' lines, each written to the VM: 'sent <repo>
#                                     <vmkey>' for each the VM took
#   prepare <repo> <vmkey> <target>   box-push's gates (push_gates) on the VM's snapshot box-push/<vmkey>:
#                                     'ok' then the facts (below), or 'refused <code>'
#   push <repo> <vmkey> <target> <tip> <base> <slug>   GitHub's target still <base> and the snapshot still
#                                     <tip>, the repo's GitHub address still <slug> (the one approved), every
#                                     gate again, then <tip> pushed by hash, no force; 'pushed <tip>' only when
#                                     GitHub then shows it; 'refused <code>' when nothing was pushed; 'unknown'
# The verdict goes to stdout, every other line to stderr. Codes: [a-z][a-z0-9-]{0,39} (vm-git-serve's result).
set -euo pipefail
umask 077
export LC_ALL=C
NAME=claude-push-run
SRC="$(dirname "$(readlink -f "$0")")"
exec 3>&1 1>&2
if [ -f "$SRC/../box/box-common.sh" ]; then . "$SRC/../box/box-common.sh"; else . "$SRC/../box-common.sh"; fi
. "$SRC/claude-vm-common.sh"
. "$SRC/claude-vm-git.sh"
PG_STEP=bad-setup
fail() { echo "refused $PG_STEP" >&3; echo "$NAME: FAIL: $*"; exit 1; }
name='^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$' bname='^[A-Za-z0-9_][A-Za-z0-9._/-]{0,199}$' vkey='^[0-9]{10}-[0-9a-f]{16}$'
code='[a-z][a-z0-9-]{0,39}'
rline="^(queued|open [0-9a-f]{16}|refused $code|denied|expired|pushed [0-9a-f]{40}|failed $code|unknown)$"
okname() { [[ "$1" =~ $name ]] && [[ "$1" != *..* ]]; }
okbranch() { [[ "$1" =~ $bname ]] && env -i "PATH=$PATH" GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null git check-ref-format "refs/heads/$1"; }

OP="${1:-}"
case "$OP:$#" in
  requests:1 | results:1) ;;
  prepare:4 | push:7)
    PG_STEP=bad-name
    okname "$2" && [[ "$3" =~ $vkey ]] && okbranch "$4" || fail "bad repo, request or target name"
    # the slug: claude-push.py's slug_ok (box-push's own pattern, no '..')
    [ "$OP" = prepare ] || { [[ "$5" =~ ^[0-9a-f]{40}$ ]] && [[ "$6" =~ ^([0-9a-f]{40}|none)$ ]] &&
      [[ "$7" =~ ^[A-Za-z0-9-]+/[A-Za-z0-9][A-Za-z0-9._-]{0,99}$ ]] && [[ "$7" != *..* ]]; } || fail "bad tip, base or slug"
    PG_STEP=bad-setup ;;
  *) echo "usage: claude-push-run requests | results | prepare <repo> <vmkey> <target> | push <repo> <vmkey> <target> <tip> <base> <slug>"; exit 2 ;;
esac
load_vm_conf || fail "$VMWHY"
pusher_ctx
read_host_repos
mkdir -p "$H/tmp" "$H/mirrors"
T="$(mktemp -d -p "$H/tmp")"
trap 'rm -rf "$T"' EXIT
export TMPDIR="$T" # the gate's own scratch files (changes) stay in the pusher's home

if [ "$OP" = requests ]; then
  for REPO in "${ALLREPOS[@]}"; do
    out="$(vm_cmd "requests $REPO" </dev/null)" && rc=0 || rc=$?
    [ "$rc" != 255 ] || fail "cannot reach the VM"
    [ "$rc" = 0 ] || continue
    n=0
    while read -r k b t; do
      [[ "$k" =~ $vkey ]] && okbranch "$b" && okbranch "$t" || continue
      [ "$n" -lt 20 ] || { echo "$NAME: over 20 requests from the VM for $REPO: rest skipped"; break; }
      echo "req $REPO $k $b $t" >&3 && n=$((n + 1)) || true
    done <<<"$out"
  done
  exit 0
fi
if [ "$OP" = results ]; then
  while read -r REPO k line; do
    okname "$REPO" && [[ "$k" =~ $vkey ]] && [[ "$line" =~ $rline ]] || { echo "$NAME: a result line refused"; continue; }
    if vm_cmd "result $REPO $k $line" </dev/null; then echo "sent $REPO $k" >&3; else echo "$NAME: the VM did not take the result of $k in $REPO"; fi
  done
  exit 0
fi

REPO="$2" BR="box-push/$3" TG="$4"
PG_STEP=not-listed
SLUG="$(slug_of "$REPO")" || fail "'$REPO' is not in $HREPOS"
# the address approved (triage fix 9): repos.conf changed since the request sends nothing elsewhere
if [ "$OP" = push ]; then PG_STEP=bad-slug; [ "$SLUG" = "$7" ] || fail "the repo's GitHub address changed since the request"; fi
MD="$H/mirrors" M="$H/mirrors/$REPO.git" GHX=()
if [ -n "$R" ]; then
  GHURL="$R/github/$SLUG.git" GHX=(-c protocol.file.allow=always) GHSSH=""
  corpus_list "$R/github/" .git
else
  PG_STEP=bad-setup
  [ -r "$H/keys/gh-$REPO" ] || fail "no write key $H/keys/gh-$REPO (sudo claude-push keys)"
  printf 'github.com %s\n' "$GH_HOSTKEY" >"$T/github_known_hosts"
  GHURL="git@github.com:$SLUG.git" GHSSH="$(ghssh "$H/keys/gh-$REPO" "$T/github_known_hosts") -o BatchMode=yes"
  corpus_list git@github.com: .git
fi
CD="$H/mirrors/corpus"
gh() { hgit "$GHSSH" "${GHX[@]}" "$@"; }
# cg <repo> <git args> (push_gates step 7, W157 plan D4): git to that repo's GitHub with its own deploy key
# (keys/gh-<repo> reads it; claude-push keys made one per repos.conf repo, private ones included).
cg() {
  local k="$H/keys/gh-$1"
  shift
  [ -n "$R" ] || [ -r "$k" ] || { echo "$NAME: no key $k for the private-content check (sudo claude-push keys)"; return 1; }
  if [ -n "$R" ]; then hgit "" "${GHX[@]}" "$@"; else hgit "$(ghssh "$k" "$T/github_known_hosts") -o BatchMode=yes" "$@"; fi
}
mg() { hgit "$VMSSH" -C "$M" "$@"; }
# ref_at <ls-remote output> <ref>: the sha of exactly that ref, or none.
ref_at() { local s n; while read -r s n; do [ "$n" != "$2" ] || { echo "$s"; return; }; done <<<"$1"; echo none; }

if [ "$OP" = push ]; then
  TIP0="$5" BASE0="$6"
  # 1.7 step 4: GitHub's target and the snapshot as prepared, before any fetch (each read again after the gates)
  PG_STEP=github-read
  ls="$(gh ls-remote "$GHURL" "refs/heads/$TG")" || fail "cannot read $SLUG"
  PG_STEP=moved-target
  [ "$(ref_at "$ls" "refs/heads/$TG")" = "$BASE0" ] || fail "GitHub's $TG moved since the request was prepared"
  PG_STEP=vm-read
  ls="$(hgit "$VMSSH" ls-remote "$VMURL:$REPO" "refs/heads/$BR" </dev/null)" || fail "cannot read the VM's $REPO"
  PG_STEP=moved-tip
  [ "$(ref_at "$ls" "refs/heads/$BR")" = "$TIP0" ] || fail "the request's snapshot moved or is gone"
fi

# R4: a plain statement only (under if, ||, && or $( ) bash would turn set -e off inside it).
push_gates
if [ "$OP" = prepare ]; then PG_STEP=nothing-new; else PG_STEP=moved-target; fi
[ "$PG_NEW" = 1 ] || fail "nothing to push: GitHub's $TG already has $BR"
PG_STEP=trust-path
if [ -s "$T/bad" ]; then
  echo "$NAME: $BR changes paths that only the PC may change:"
  { sort -u "$T/bad" | head -50 | clean; } || true
  fail "trust paths in $BR: nothing pushed"
fi

if [ "$OP" = prepare ]; then
  # The facts, box-computed (criterion 3): the paths changed from where the branch leaves GitHub's base (the
  # whole tree when it shares no commit), their count, the new objects' bytes, then the commits as box-push
  # shows them, control characters replaced, at most 200000 bytes.
  PG_STEP=gate-error
  if [ -n "$PG_FORK" ]; then mg diff-tree -r -z --name-only --no-renames --no-commit-id "$PG_FORK" refs/vm/incoming >"$T/paths" || fail "cannot list the paths"
  else mg ls-tree -r -z --name-only refs/vm/incoming >"$T/paths" || fail "cannot list the paths"; fi
  tr '\n\0' '?\n' <"$T/paths" | clean >"$T/plist" || fail "cannot list the paths"
  n="$(mg rev-list --count refs/vm/incoming --not "${PG_EXCL[@]}")" || fail "cannot count the commits"
  mg log --stat --no-color --no-textconv --no-ext-diff --no-show-signature --format='%n%H%nAuthor: %an <%ae>%nDate:   %ad%n%n%w(0,4,4)%B' \
    refs/vm/incoming --not "${PG_EXCL[@]}" >"$T/log" || fail "cannot show the commits"
  {
    printf 'ok\nslug %s\ntip %s\nbase %s\nmain %s\nbytes %s\ncount %s\nfiles %s\n' "$SLUG" "$PG_TIP" "$PG_BASE" "$PG_MAIN" "$PG_BYTES" "$n" "$(wc -l <"$T/plist")"
    head -50 "$T/plist" | sed 's/^/path /'
    echo log
    head -c 200000 "$T/log" | clean
  } >"$T/out" || fail "cannot write the facts"
  cat "$T/out" >&3
  exit 0
fi

PG_STEP=moved-tip
[ "$PG_TIP" = "$TIP0" ] || fail "the request's snapshot moved"
PG_STEP=moved-target
[ "$PG_BASE" = "$BASE0" ] || fail "GitHub's $TG moved since the request was prepared"
gh -C "$M" push --no-verify --recurse-submodules=no "$GHURL" "$TIP0:refs/heads/$TG" 2>"$T/push.err" && prc=0 || prc=$?
cat "$T/push.err"
ls="$(gh ls-remote "$GHURL" "refs/heads/$TG")" || { echo unknown >&3; echo "$NAME: pushed or not: GitHub could not be read after the push"; exit 3; }
now="$(ref_at "$ls" "refs/heads/$TG")"
if [ "$now" = "$TIP0" ]; then echo "pushed $TIP0" >&3; exit 0; fi
if [ "$prc" != 0 ] && [ "$now" = "$BASE0" ]; then
  echo "refused push-failed $(grep -m1 . "$T/push.err" | clean | tr -c '\n -~' '?' | head -c 160)" >&3
  exit 1
fi
echo unknown >&3
echo "$NAME: GitHub's $TG is $now after the push (exit $prc), not $TIP0"
exit 3
