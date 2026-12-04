#!/usr/bin/env bash
# box-push: push a branch Claude made in its VM to GitHub with the owner's key (A75 plan section 8, triage 3).
# Runs as OWNER_USER, never root. The VM is reached only as vmfetch through vm-git-serve; GitHub's address
# comes from the host's repos.conf. In order, each step refusing with nothing pushed:
#   names checked; GitHub's <target> (or main for a new branch) fetched into the host's mirror;
#   the VM's size of the branch over it (refused above PUSH_MAX_MB); free space (PUSH_FREE_FLOOR_GB plus
#   twice the size); the branch fetched under ulimit -f with every object checked, its size checked again;
#   a fast-forward of GitHub's <target>; no commit touches a trust path (no override: merge those at the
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
GHURL="git@github.com:$SLUG.git" GHX=() MD="$H/.local/share/claude-vm/mirrors"
TR="${BOX_PUSH_TEST_REMOTE:-}"
if [ -n "$TR" ]; then
  t="${TR#"$H/.local/share/claude-vm/verify-push-"}"
  [[ "${t%/remote.git}" =~ ^[0-9a-f]{8}$ ]] && [ "$TR" = "$H/.local/share/claude-vm/verify-push-${t%/remote.git}/remote.git" ] &&
    [ -d "$TR" ] && [ ! -L "$TR" ] && [ -O "$TR" ] || fail "BOX_PUSH_TEST_REMOTE is not a test remote verify made"
  GHURL="$TR" GHX=(-c protocol.file.allow=always) MD="${TR%/remote.git}/mirrors"
  echo "$NAME: TEST: $TR stands in for GitHub; nothing goes to GitHub"
else
  [ -r "$KEY" ] || fail "no push key at $KEY (see box-push --help)"
fi
M="$MD/$REPO.git"
mkdir -p "$MD"
chmod 700 "$MD"
exec 9>"$MD/$REPO.lock"
flock -n 9 || fail "another box-push for $REPO is running"
T="$(mktemp -d)"
printf 'github.com %s\n' "$GH_HOSTKEY" >"$T/github_known_hosts"
# One GitHub connection for the whole run (ControlMaster), so ssh asks the passphrase once.
GHSSH="ssh -F /dev/null -i $KEY -o IdentitiesOnly=yes -o StrictHostKeyChecking=yes -o UserKnownHostsFile=$T/github_known_hosts"
GHSSH+=" -o GlobalKnownHostsFile=/dev/null -o HostKeyAlgorithms=ssh-ed25519 -o ForwardAgent=no -o ClearAllForwardings=yes"
GHSSH+=" -o ConnectTimeout=15 -o ControlMaster=auto -o ControlPath=$T/cm -o ControlPersist=300"
cleanup() {
  [ ! -S "$T/cm" ] || $GHSSH -O exit git@github.com >/dev/null 2>&1 || true
  rm -rf "$T"
}
trap cleanup EXIT
gh() { hgit "$GHSSH" "${GHX[@]}" "$@"; }
mg() { hgit "$VMSSH" -C "$M" "$@"; }

# The mirror: the host writes its whole config each run; nothing a fetch brings in is read as config.
[ -d "$M" ] || hgit "" init -q --bare --template= "$M"
cat >"$T/config" <<'EOF'
[core]
	repositoryformatversion = 0
	bare = true
	hooksPath = /dev/null
	fsmonitor = false
	logAllRefUpdates = false
	attributesFile = /dev/null
[fetch]
	fsckObjects = true
	unpackLimit = 1
	writeCommitGraph = false
[transfer]
	fsckObjects = true
[gc]
	auto = 0
[maintenance]
	auto = false
EOF
mv -f "$T/config" "$M/config"
rm -rf "$M/hooks" "$M/info/attributes" "$M/info/grafts" "$M/objects/info/alternates" "$M/FETCH_HEAD"
mkdir -p "$M/hooks"
mg for-each-ref --format='delete %(refname)' refs/gh refs/vm | mg update-ref --stdin

# 1. GitHub: <target> if it exists, else main, is the base.
echo "$NAME: reading $SLUG on GitHub (ssh may ask your key's passphrase)"
ls="$(gh ls-remote "$GHURL" refs/heads/main "refs/heads/$TG")" || fail "cannot read $SLUG on GitHub (key, passphrase or network)"
specs=()
grep -qP "\trefs/heads/main$" <<<"$ls" && specs+=("+refs/heads/main:refs/gh/main")
HAS_TG=0
if grep -qP "\trefs/heads/\Q$TG\E$" <<<"$ls"; then HAS_TG=1; [ "$TG" = main ] || specs+=("+refs/heads/$TG:refs/gh/target"); fi
[ "${#specs[@]}" -gt 0 ] || fail "$SLUG on GitHub has neither $TG nor main"
gh -C "$M" fetch -q --no-tags --no-recurse-submodules --no-write-fetch-head --no-auto-gc "$GHURL" "${specs[@]}" ||
  fail "cannot fetch $SLUG from GitHub"
[ "$HAS_TG" = 0 ] || [ "$TG" != main ] || mg update-ref refs/gh/target refs/gh/main
if [ "$HAS_TG" = 1 ]; then BASE=refs/gh/target BNAME="$TG"; else BASE=refs/gh/main BNAME=main; fi
EXCL=()
for x in refs/gh/target refs/gh/main; do ! mg rev-parse -q --verify "$x" >/dev/null || EXCL+=("$x"); done

# 2. The VM's size of the branch over GitHub's (the base and its recent history, as far as the VM has it).
mapfile -t bases < <(mg rev-list --first-parent -n 64 "$BASE")
sz="$(vm_cmd "size $REPO $BR ${bases[*]}" </dev/null)" && rc=0 || rc=$?
[ "$rc" != 3 ] || fail "the VM's $REPO has none of GitHub's recent $BNAME commits: in the VM, update it first (claude-vm sync $REPO)"
[ "$rc" = 0 ] || fail "the VM did not give the size of $BR in $REPO (above)"
[[ "$sz" =~ ^[0-9]{1,15}$ ]] || fail "the VM gave '$(head -c 80 <<<"$sz" | clean)' as the size of $BR"
[ "$sz" -le "$MAXB" ] || fail "$BR adds $(mb "$sz") over GitHub's $BNAME: above PUSH_MAX_MB=$PUSH_MAX_MB, nothing fetched"

# 3. Free space where the mirror is (unknown is a refusal).
free="$(free_bytes "$MD")" || fail "cannot read the free space of $MD (df)"
need=$((FLOORB + 2 * sz))
[ "$free" -ge "$need" ] || fail "$MD has $(mb "$free") free; this push needs $(mb "$need") (PUSH_FREE_FLOOR_GB=$PUSH_FREE_FLOOR_GB plus twice $(mb "$sz")): nothing fetched"

# 4. The branch from the VM: no file over twice the limit, every object checked, its size checked again
# on the host (the VM's own count is only a first guard). Over the limit, the new packs go.
ls -1 "$M/objects/pack" >"$T/packs.before" 2>/dev/null || : >"$T/packs.before"
drop_new() {
  local p
  mg update-ref -d refs/vm/incoming 2>/dev/null || true
  for p in "$M"/objects/pack/*; do [ ! -e "$p" ] || grep -qxF "${p##*/}" "$T/packs.before" || rm -f "$p"; done
}
if ! (ulimit -f $((2 * MAXB / 1024)) && mg -c fetch.fsckObjects=true fetch -q --no-tags --no-recurse-submodules --no-write-fetch-head \
  --no-auto-gc "$VMURL:$REPO" "+refs/heads/$BR:refs/vm/incoming"); then
  drop_new
  fail "cannot fetch $BR of $REPO from the VM (above; a file over $((2 * PUSH_MAX_MB)) MB or a bad object stops it)"
fi
TIP="$(mg rev-parse --verify refs/vm/incoming^{commit})" || { drop_new; fail "the VM's $BR is not a commit"; }
got="$(mg rev-list --objects --disk-usage refs/vm/incoming --not "${EXCL[@]}")" || { drop_new; fail "cannot size $BR in the mirror"; }
[ "$got" -le "$MAXB" ] || { drop_new; fail "$BR adds $(mb "$got") over GitHub's $BNAME: above PUSH_MAX_MB=$PUSH_MAX_MB (the VM said $(mb "$sz")); fetched objects removed"; }

# 5. Nothing new, or not a fast-forward of GitHub's <target>.
if [ "$HAS_TG" = 1 ]; then
  ! mg merge-base --is-ancestor refs/vm/incoming refs/gh/target || { echo "$NAME: nothing to push ($SLUG $TG already has $BR)"; exit 0; }
  mg merge-base --is-ancestor refs/gh/target refs/vm/incoming ||
    fail "$BR is not a fast-forward of GitHub's $TG (history rewritten, or GitHub moved on): rebase in the VM, or merge at the PC"
fi

# 6. Trust paths, with no override: every new commit (a merge counts a path only where it differs from all
# its parents), and the whole change from where the branch leaves GitHub's base.
trust_why() {
  local p="${1,,}" seg s base
  case "$p" in .github | .github/* | claude/* | tools/* | templates/ops/* | ops/* | docs/agents.md) echo "a trust path"; return ;; esac
  IFS=/ read -ra seg <<<"$p"
  for s in "${seg[@]}"; do
    case "$s" in .claude | .github | hooks | .husky | .githooks | .vscode | .idea | .devcontainer | .git) echo "a trust folder ($s)"; return ;; esac
  done
  base="${p##*/}"
  case "$base" in
    .gitmodules | .gitattributes | .lfsconfig | .mcp.json | claude.md | claude.local.md | agents.md | codeowners | .npmrc | .pnpmfile.cjs | \
      .yarnrc | .yarnrc.yml | .envrc | mise.toml | .mise.toml | .pre-commit-config.yaml | lefthook.yml | lefthook.yaml | .lefthook.yml | \
      .lefthook.yaml | lefthook-local.yml | *settings*.json | *.code-workspace) echo "a trust file"; return ;;
    # A dependency change runs install scripts as the owner at the box's next self-update (main session's
    # call after C4): it lands from the PC.
    package.json | pnpm-lock.yaml | package-lock.json | npm-shrinkwrap.json | yarn.lock | pnpm-workspace.yaml | .nvmrc | .node-version)
      echo "a dependency file"; return ;;
  esac
}
# changes <diff-tree args>: each changed path as "<path><TAB><why, or ->": a trust path, a submodule
# (gitlink), a symbolic link, or a name with a control character (shown with ? in its place).
changes() {
  local meta path om nm why
  while IFS= read -r -d '' meta && IFS= read -r -d '' path; do
    om="${meta:1:6}" nm="${meta:8:6}" why=""
    case "$om$nm" in *160000*) why="a submodule (gitlink)" ;; *120000*) why="a symbolic link" ;; esac
    if [[ "$path" == *[[:cntrl:]]* ]]; then why="a name with a control character" path="$(printf '%s' "$path" | clean | tr '\n\t' '??')"; fi
    [ -n "$why" ] || why="$(trust_why "$path")"
    printf '%s\t%s\n' "$path" "${why:--}"
  done < <(mg diff-tree -r --raw -z --no-renames --no-commit-id --root "$@")
}
flagged() { awk -F '\t' -v c="$1" '$2 != "-" { print c ": " $1 ": " $2 }'; }
: >"$T/bad"
mapfile -t NEW < <(mg rev-list --topo-order --reverse refs/vm/incoming --not "${EXCL[@]}")
for c in "${NEW[@]}"; do
  read -ra par <<<"$(mg rev-list --parents -n 1 "$c")"
  par=("${par[@]:1}")
  if [ "${#par[@]}" -le 1 ]; then
    changes "$c" | flagged "${c:0:12}" >>"$T/bad"
  else
    # A path the merge takes unchanged from one parent was checked in that parent's own commits.
    for p in "${par[@]}"; do changes "$p" "$c" | sort -u; done |
      awk -F '\t' -v n="${#par[@]}" -v c="${c:0:12}" '{ if (!($1 in k)) o[++m] = $1; k[$1]++; if ($2 != "-") w[$1] = $2 }
        END { for (i = 1; i <= m; i++) { p = o[i]; if (k[p] >= n && (p in w)) print c ": " p ": " w[p] } }' >>"$T/bad"
  fi
done
FORK="$BASE"
[ "$HAS_TG" = 1 ] || FORK="$(mg merge-base "$BASE" refs/vm/incoming)" || FORK=""
[ -z "$FORK" ] || changes "$FORK" refs/vm/incoming | flagged "whole branch" >>"$T/bad"
if [ -s "$T/bad" ]; then
  echo "$NAME: $BR changes paths that only the PC may change (no override; merge these at the PC):"
  sort -u "$T/bad" | head -50 | clean
  fail "trust paths in $BR: nothing pushed"
fi

# 7. Show, ask, push. Text from the VM is shown with control characters replaced.
n="${#NEW[@]}"
echo "$NAME: $n commit(s) from the VM's $BR to $SLUG $TG$([ "$HAS_TG" = 1 ] || echo " (a new branch)"):"
mg log --stat --no-color --no-textconv --no-ext-diff --no-show-signature --format='%n%H%nAuthor: %an <%ae>%nDate:   %ad%n%n%w(0,4,4)%B' \
  refs/vm/incoming --not "${EXCL[@]}" | clean
printf '%s: push these %s commit(s) to %s %s? Type yes: ' "$NAME" "$n" "$SLUG" "$TG"
a=""
read -r a || true
[ "$a" = yes ] || fail "not confirmed: nothing pushed"
gh -C "$M" push --no-verify --recurse-submodules=no "$GHURL" "refs/vm/incoming:refs/heads/$TG" ||
  fail "GitHub refused the push (above): nothing changed there"
echo "$NAME: OK: pushed $n commit(s) to $SLUG $TG (now ${TIP:0:12})"
