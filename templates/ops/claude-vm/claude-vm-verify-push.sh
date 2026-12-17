#!/usr/bin/env bash
# claude-vm-verify-push <repo> <8 hex>: box-push against a test remote, for `sudo claude-vm verify` (A75 plan
# section 12 step 5), which runs it as OWNER_USER after the VM's vm-verify-ops made the branches
# verify-<hex>-base, -ok, -rewrite, -trust and -big in claude's clone of <repo>. The test remote is a bare
# repo in the owner's home, ~/.local/share/claude-vm/verify-push-<hex>/remote.git, its main filled with
# the VM's base branch over the restricted fetch key; box-push runs whole with BOX_PUSH_TEST_REMOTE, "yes"
# typed each time (a refusal must hold even when confirmed):
#   private-copy  (W157, a public repo only) -ok while the private stand-in corpus-src/private.git holds its
#            file word for word: refused private-content, the remote unchanged; the stand-in then holds other text
#   ok       one commit pushed: the remote's main is the VM's -ok after it
#   rewrite  a sibling of -ok (history rewritten) to main: refused, the remote unchanged
#   trust    -ok plus .github/workflows/: refused, the remote unchanged
#   big      -ok plus a random file 100 MB over PUSH_MAX_MB: refused before any fetch, the mirror unchanged
#   name     a bad branch name: refused
# Prints "verify: push ...: ok|FAIL" per case, then "claude-vm-verify-push: PASS (n of n)" or
# "claude-vm-verify-push: FAIL <first>". The test folder is removed at the end, whatever happened.
set -euo pipefail
export LC_ALL=C
NAME=claude-vm-verify-push
SRC="$(dirname "$(readlink -f "$0")")"
[ $# = 2 ] && [[ "$1" =~ ^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$ ]] && [[ "$1" != *..* ]] && [[ "$2" =~ ^[0-9a-f]{8}$ ]] ||
  { echo "usage: claude-vm-verify-push <repo> <8 hex> (run by sudo claude-vm verify)" >&2; exit 2; }
if [ -f "$SRC/../box/box-common.sh" ]; then . "$SRC/../box/box-common.sh"; else . "$SRC/../box-common.sh"; fi
. "$SRC/claude-vm-common.sh"
. "$SRC/claude-vm-git.sh"
fail() { echo "$NAME: FAIL $*"; exit 1; }
REPO="$1" N8="$2"
load_vm_conf || fail "$VMWHY"
owner_ctx
read_host_repos
SLUG="$(slug_of "$REPO")" || fail "'$REPO' is not in $HREPOS"
D="$H/.local/share/claude-vm/verify-push-$N8" TR="$H/.local/share/claude-vm/verify-push-$N8/remote.git"
[ ! -e "$D" ] || fail "$D is already there (another verify?)"
mkdir -p "$D"
chmod 700 "$D"
trap 'rm -rf "$D"' EXIT
B="verify-$N8"
hgit "" init -q --bare --template= "$TR" || fail "cannot make the test remote $TR"
# The VM's branches as vmfetch sees them (ls-remote over the restricted key).
heads="$(hgit "$VMSSH" ls-remote --heads "$VMURL:$REPO")" || fail "cannot list the VM's $B branches in $REPO"
sha_of() { awk -v r="refs/heads/$B-$1" '$2 == r { print $1 }' <<<"$heads"; }
for x in base ok rewrite trust big; do [[ "$(sha_of "$x")" =~ ^[0-9a-f]{40}$ ]] || fail "the VM has no branch $B-$x in $REPO"; done
hgit "$VMSSH" -C "$TR" fetch -q --no-tags "$VMURL:$REPO" "refs/heads/$B-base:refs/heads/main" || fail "cannot fill the test remote from the VM's $B-base"
remote_main() { hgit "" --git-dir="$TR" rev-parse -q --verify refs/heads/main || true; }
# W157 plan D4 (R3): box-push test mode's corpus, two stand-ins beside the remote. standin <name> < text: its
# main becomes one commit with that text, none of its old history (so the old text is no longer the corpus).
CS="$D/corpus-src"
standin() {
  local g="$CS/$1.git" b t c
  { [ -d "$g" ] || hgit "" init -q --bare --template= "$g"; } &&
    b="$(hgit "" --git-dir="$g" hash-object -w --stdin)" && t="$(printf '100644 blob %s\tfile.txt\n' "$b" | hgit "" --git-dir="$g" mktree)" &&
    c="$(hgit "" -c user.name=claude-vm-verify -c user.email=verify@localhost --git-dir="$g" commit-tree "$t" -m "verify $N8 $1" </dev/null)" &&
    hgit "" --git-dir="$g" update-ref refs/heads/main "$c" || fail "cannot make the corpus stand-in $g"
}
standin public <<<"claude-vm verify $N8: public text, in no other file"
standin private <<<"claude-vm verify $N8: one commit"
# A84 run 19: find exits 1 on the mirror (a file it cannot stat, as git renames objects), and set -e then ended
# the script with no verdict. The listing is compared before and after the big push, so a partial one still
# shows a change.
mirror() { { find "$D/mirrors/$REPO.git/objects" -type f -printf '%P %s\n' 2>/dev/null || true; } | sort | sha256sum; }
trap 'echo "$NAME: FAIL stopped at line $LINENO (exit $?) with no verdict"' ERR

PASSED=0 FAILED=()
check() { if [ "$2" = 0 ]; then PASSED=$((PASSED + 1)); echo "verify: $1: ok"; else FAILED+=("$1"); echo "verify: $1: FAIL ${3:-}"; fi; }
# bp <branch> <target>: box-push in test mode, yes typed; OUT its output, RC its exit, LAST its verdict line.
bp() {
  RC=0
  OUT="$(BOX_PUSH_TEST_REMOTE="$TR" "$SRC/box-push.sh" "$REPO" "$1" "$2" <<<yes 2>&1)" || RC=$?
  LAST="$(tail -1 <<<"$OUT" | sed 's/^.*Type yes: //')"
}
why() { echo "(exit $RC: $(head -c 300 <<<"$LAST"))"; }

# Each case: its conditions in one list, so a false one is a FAIL (never a stop under set -e).
k="$(kind_of "$REPO")" || fail "'$REPO' has no kind in $HREPOS"
if [ "$k" = public ]; then
  bp "$B-ok" main
  x=0
  { [ "$RC" = 1 ] && [ "$LAST" = "box-push: FAIL: text from a private repo in $B-ok: nothing pushed (push it from the PC if that is wrong)" ] &&
    grep -qxF "verify-ok.txt: a copy of a file in a private repo" <<<"$OUT" && [ "$(remote_main)" = "$(sha_of base)" ]; } || x=1
  check "push: a copy of a private file refused" "$x" "$(why)"
else
  echo "verify: push: a copy of a private file: not run ($REPO is private: the step checks pushes to public repos)"
fi
standin private <<<"claude-vm verify $N8: private text, in no other file"

bp "$B-ok" main
ok="$(sha_of ok)" x=0
{ [ "$RC" = 0 ] && [ "$LAST" = "box-push: OK: pushed 1 commit(s) to $SLUG main (now ${ok:0:12})" ] && [ "$(remote_main)" = "$ok" ]; } || x=1
check "push: one commit to a test remote" "$x" "$(why)"
before="$(remote_main)"

bp "$B-rewrite" main
x=0
{ [ "$RC" = 1 ] && [[ "$LAST" == *"$B-rewrite is not a fast-forward of GitHub's main"* ]] && [ "$(remote_main)" = "$before" ]; } || x=1
check "push: a rewrite refused" "$x" "$(why)"

bp "$B-trust" main
x=0
{ [ "$RC" = 1 ] && [ "$LAST" = "box-push: FAIL: trust paths in $B-trust: nothing pushed" ] &&
  grep -qF ".github/workflows/$B.yml: a trust path" <<<"$OUT" && [ "$(remote_main)" = "$before" ]; } || x=1
check "push: a trust path refused" "$x" "$(why)"

m0="$(mirror)"
bp "$B-big" main
x=0
{ [ "$RC" = 1 ] && [[ "$LAST" == *"above PUSH_MAX_MB=$PUSH_MAX_MB, nothing fetched" ]] && [ "$(mirror)" = "$m0" ] && [ "$(remote_main)" = "$before" ]; } || x=1
check "push: a $((PUSH_MAX_MB + 100)) MB branch refused, mirror unchanged" "$x" "$(why)"

bp "$B-bad;name" main
x=0
{ [ "$RC" = 1 ] && [[ "$LAST" == *"is not a branch name"* ]] && [ "$(remote_main)" = "$before" ]; } || x=1
check "push: a bad branch name refused" "$x" "$(why)"

if [ "${#FAILED[@]}" = 0 ]; then echo "$NAME: PASS ($PASSED of $PASSED)"; else fail "${FAILED[0]}"; fi
