#!/usr/bin/env bash
# box-push: push a branch Claude made in its VM to GitHub with the owner's key (A75 plan section 8, triage 3).
# Runs as OWNER_USER, never root. The VM is reached only as vmfetch through vm-git-serve; GitHub's address
# comes from the host's repos.conf. In order, each step refusing with nothing pushed:
#   names checked; GitHub's <target> (or main for a new branch) fetched into the host's mirror;
#   the VM's size of the branch over it (refused above PUSH_MAX_MB); free space (PUSH_FREE_FLOOR_GB plus
#   twice the size); the branch fetched under ulimit -f with every object checked, its size checked again;
#   a fast-forward of GitHub's <target>; no commit touches a trust path (no override: merge those at the
#   PC); for a public repo, no new file or message holds a private repo's text (W157: push those from the
#   PC); the commits shown; "yes" typed; pushed without --force.
# BOX_PUSH_TEST_REMOTE (only `claude-vm verify`, plan section 12 step 5): a bare repo the verify driver made,
# exactly <home>/.local/share/claude-vm/verify-push-<8 hex>/remote.git and yours, stands in for GitHub (no
# key; its own mirror beside it); every other step and refusal is the same.
set -euo pipefail
export LC_ALL=C
NAME=box-push
SRC="$(dirname "$(readlink -f "$0")")"

usage() {
  cat >&2 <<'EOF'
usage: box-push <repo> <branch> [<target>]
Pushes <branch> of Claude's VM to GitHub as <target> (default: the same name; main is allowed).
Run it as your own user on the box (in a terminal or the phone's ssh app), never with sudo.
Your GitHub key's passphrase is asked once, by ssh; nothing stores it.
It shows the commits and pushes only after you type yes. A rewrite of GitHub's branch is refused.
A commit touching .github/, .claude/, claude/, tools/, templates/ops/, ops/, hooks, settings files,
.gitmodules, .gitattributes, CLAUDE.md, AGENTS.md, .mcp.json or a submodule is refused: merge it at the PC.
Examples:
box-push saku fix-dates
box-push selfhost-blueprint claude/notes main
Setup, once: make the key with
ssh-keygen -t ed25519 -f ~/.ssh/github-push
then add ~/.ssh/github-push.pub on GitHub (your account, SSH keys); PUSH_KEY in /etc/selfhost-box/claude-vm.conf names it.
A repo with the cloud rule (docs/cloud-sessions.md) takes the push itself only from its own deploy key, ~/.ssh/github-push-<repo>:
/usr/local/lib/selfhost-box/claude-vm/push-keys.sh box <owner/repo> makes it, and ssh then asks a second passphrase.
EOF
  exit 2
}
case "${1:-}" in -h | --help) usage ;; esac
[ $# = 2 ] || [ $# = 3 ] || usage
if [ -f "$SRC/../box/box-common.sh" ]; then . "$SRC/../box/box-common.sh"; else . "$SRC/../box-common.sh"; fi
. "$SRC/claude-vm-common.sh"
. "$SRC/claude-vm-git.sh"
fail() { echo "$NAME: FAIL: $*"; exit 1; }

REPO="$1" BR="$2" TG="${3:-$2}"
[[ "$REPO" =~ ^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$ ]] && [[ "$REPO" != *..* ]] || fail "'$(clean <<<"$REPO")' is not a repo name"
for b in "$BR" "$TG"; do
  [[ "$b" =~ ^[A-Za-z0-9_][A-Za-z0-9._/-]{0,199}$ ]] && env -i "PATH=$PATH" GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null git check-ref-format "refs/heads/$b" ||
    fail "'$(clean <<<"$b")' is not a branch name (letters, digits, . _ / - only)"
done
load_vm_conf || fail "$VMWHY"
owner_ctx
[[ "${PUSH_KEY:-}" =~ ^[A-Za-z0-9._/-]+$ ]] && [[ "$PUSH_KEY" != *..* ]] && [ "${PUSH_KEY:0:1}" != / ] ||
  fail "PUSH_KEY='${PUSH_KEY:-}' in $VMCONF is not a path in your home (see box-push --help)"
KEY="$H/$PUSH_KEY"
read_host_repos
SLUG="$(slug_of "$REPO")" || fail "'$REPO' is not in $HREPOS"
GHURL="git@github.com:$SLUG.git" GHX=() PKEY="$KEY" MD="$H/.local/share/claude-vm/mirrors"
TR="${BOX_PUSH_TEST_REMOTE:-}"
if [ -n "$TR" ]; then
  t="${TR#"$H/.local/share/claude-vm/verify-push-"}"
  [[ "${t%/remote.git}" =~ ^[0-9a-f]{8}$ ]] && [ "$TR" = "$H/.local/share/claude-vm/verify-push-${t%/remote.git}/remote.git" ] &&
    [ -d "$TR" ] && [ ! -L "$TR" ] && [ -O "$TR" ] || fail "BOX_PUSH_TEST_REMOTE is not a test remote verify made"
  GHURL="$TR" GHX=(-c protocol.file.allow=always) MD="${TR%/remote.git}/mirrors"
  # W157 plan D4 (R3): the private-content step's corpus is two stand-ins verify made beside the remote, their
  # kinds as their names say; never GitHub.
  CS="${TR%/remote.git}/corpus-src"
  for x in private public; do
    [ -d "$CS/$x.git" ] && [ ! -L "$CS/$x.git" ] && [ -O "$CS/$x.git" ] || fail "BOX_PUSH_TEST_REMOTE has no corpus stand-in $CS/$x.git"
  done
  PG_CLIST=("private private $CS/private.git" "public public $CS/public.git")
  echo "$NAME: TEST: $TR stands in for GitHub; nothing goes to GitHub"
else
  [ -r "$KEY" ] || fail "no push key at $KEY (see box-push --help)"
  # A79: the push alone goes over the repo's own deploy key when there is one; one that cannot be read never falls back.
  PKEY="$KEY-$REPO"
  if [ ! -e "$PKEY" ] && [ ! -L "$PKEY" ]; then PKEY="$KEY"; fi
  [ -r "$PKEY" ] || fail "cannot read $PKEY"
  corpus_list git@github.com: .git
fi
CD="$MD/corpus"
M="$MD/$REPO.git"
mkdir -p "$MD"
chmod 700 "$MD"
exec 9>"$MD/$REPO.lock"
flock -n 9 || fail "another box-push for $REPO is running"
T="$(mktemp -d)"
printf 'github.com %s\n' "$GH_HOSTKEY" >"$T/github_known_hosts"
# One GitHub connection for the whole run (ControlMaster), so ssh asks the passphrase once.
GHSSH="$(ghssh "$KEY" "$T/github_known_hosts") -o ControlMaster=auto -o ControlPath=$T/cm -o ControlPersist=300"
# Another key gets a connection of its own: the shared one is already signed in as your account.
PSSH="$GHSSH"
[ "$PKEY" = "$KEY" ] || PSSH="$(ghssh "$PKEY" "$T/github_known_hosts")"
cleanup() {
  [ ! -S "$T/cm" ] || $GHSSH -O exit git@github.com >/dev/null 2>&1 || true
  rm -rf "$T"
}
trap cleanup EXIT
gh() { hgit "$GHSSH" "${GHX[@]}" "$@"; }
mg() { hgit "$VMSSH" -C "$M" "$@"; }
# step 7's corpus: every repo over the same key and connection (the owner's key reads them all)
cg() { shift; gh "$@"; }

# Steps 1-7 (the header's list, up to the private content): claude-vm-git.sh's push_gates, shared with the push
# gate's runner; the trust paths it found are refused here. A plain statement only (R4: under if, ||, && or $( ) bash would turn set -e off inside it).
push_gates
[ "$PG_NEW" = 1 ] || exit 0
if [ -s "$T/bad" ]; then
  echo "$NAME: $BR changes paths that only the PC may change (no override; merge these at the PC):"
  sort -u "$T/bad" | head -50 | clean
  fail "trust paths in $BR: nothing pushed"
fi

# 8. Show, ask, push. Text from the VM is shown with control characters replaced.
n="$(mg rev-list --count refs/vm/incoming --not "${PG_EXCL[@]}")" || fail "cannot count the commits of $BR"
echo "$NAME: $n commit(s) from the VM's $BR to $SLUG $TG$([ "$PG_HAS_TG" = 1 ] || echo " (a new branch)"):"
mg log --stat --no-color --no-textconv --no-ext-diff --no-show-signature --format='%n%H%nAuthor: %an <%ae>%nDate:   %ad%n%n%w(0,4,4)%B' \
  refs/vm/incoming --not "${PG_EXCL[@]}" | clean
printf '%s: push these %s commit(s) to %s %s? Type yes: ' "$NAME" "$n" "$SLUG" "$TG"
a=""
read -r a || true
[ "$a" = yes ] || fail "not confirmed: nothing pushed"
[ -n "$TR" ] || echo "$NAME: pushing with $PKEY"
hgit "$PSSH" "${GHX[@]}" -C "$M" push --no-verify --recurse-submodules=no "$GHURL" "refs/vm/incoming:refs/heads/$TG" ||
  fail "GitHub refused the push (above): nothing changed there"
echo "$NAME: OK: pushed $n commit(s) to $SLUG $TG (now ${PG_TIP:0:12})"
