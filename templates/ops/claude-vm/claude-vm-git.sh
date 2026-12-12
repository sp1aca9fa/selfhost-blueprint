# Sourced by box-push.sh and claude-vm-bundle.sh (W111: and the sync) after box-common.sh and
# claude-vm-common.sh (A75 plan section 8). Everything that comes from the VM is data: git on the host runs with no system or global
# config, no hook, no fsmonitor, no attributes file and ssh as its only transport; a fetched repo's config
# never reaches the host (only objects and the one ref asked for), and the host writes its mirrors' config.
# The repos and their GitHub names come from the host's own copy of guest/repos.conf, never from the VM.

# GitHub's ssh host key (https://api.github.com/meta, checked 2026-12-03; the same as guest-setup.sh's).
GH_HOSTKEY="ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl"
HREPOS="$SRC/guest/repos.conf"

# The owner's context: run as OWNER_USER, never root. Sets H (home), the push limits and the VM's ssh.
owner_ctx() {
  [[ "${OWNER_USER:-}" =~ ^[a-z_][a-z0-9_-]{0,31}$ ]] && [ "$OWNER_USER" != root ] || fail "OWNER_USER in $VMCONF is not set (run the claude-vm install)"
  [ "$(id -u)" != 0 ] || fail "run as $OWNER_USER, not root or sudo: the keys are $OWNER_USER's"
  [ "$(id -un)" = "$OWNER_USER" ] || fail "run as $OWNER_USER (OWNER_USER in $VMCONF)"
  H="$R$(getent passwd "$OWNER_USER" | cut -d: -f6)"
  [ "$H" != "$R" ] && [[ "$H" =~ ^/[A-Za-z0-9._/-]+$ ]] || fail "no plain home folder for $OWNER_USER"
  [[ "${PUSH_MAX_MB:-}" =~ ^[1-9][0-9]{0,4}$ ]] || fail "PUSH_MAX_MB='${PUSH_MAX_MB:-}' in $VMCONF is not 1-99999"
  [[ "${PUSH_FREE_FLOOR_GB:-}" =~ ^[0-9]{1,7}$ ]] || fail "PUSH_FREE_FLOOR_GB='${PUSH_FREE_FLOOR_GB:-}' in $VMCONF is not a number"
  MAXB=$((PUSH_MAX_MB << 20)) FLOORB=$((PUSH_FREE_FLOOR_GB << 30))
  # The VM over the restricted key: never the owner's agent (it may hold the GitHub key), host key pinned.
  VMSSH="ssh -F /dev/null -i $H/.ssh/claude-vm-fetch -o IdentitiesOnly=yes -o IdentityAgent=none -o BatchMode=yes"
  VMSSH+=" -o StrictHostKeyChecking=yes -o UserKnownHostsFile=$H/.ssh/claude-vm.known_hosts -o GlobalKnownHostsFile=/dev/null"
  VMSSH+=" -o ForwardAgent=no -o ClearAllForwardings=yes -o ConnectTimeout=10"
  VMURL="vmfetch@$VM_IP"
}
vm_cmd() { $VMSSH "$VMURL" "$@"; }

# Every repo in repos.conf (name, owner/repo, kind, submodule name or empty), in its order; the same pattern
# as guest-common.sh.
ALLREPOS=() ALLSLUGS=() ALLKINDS=() ALLMODS=()
read_host_repos() {
  local slug kind par sub mod rest n=0
  [ -r "$HREPOS" ] || fail "cannot read $HREPOS (run the claude-vm install)"
  while read -r slug kind par sub mod rest; do
    n=$((n + 1))
    [ -n "$slug" ] && [ "${slug:0:1}" != "#" ] || continue
    [[ "$slug" =~ ^[A-Za-z0-9-]+/[A-Za-z0-9][A-Za-z0-9._-]{0,99}$ ]] && [[ "$slug" != *..* ]] && { [ "$kind" = public ] || [ "$kind" = private ]; } ||
      fail "$HREPOS line $n is not '<owner/repo> public|private [<parent> <path>]'"
    ALLREPOS+=("${slug#*/}") ALLSLUGS+=("$slug") ALLKINDS+=("$kind") ALLMODS+=("$mod")
  done <"$HREPOS"
  [ "${#ALLREPOS[@]}" -gt 0 ] || fail "$HREPOS lists no repo"
}
slug_of() { local i; for i in "${!ALLREPOS[@]}"; do [ "${ALLREPOS[$i]}" != "$1" ] || { echo "${ALLSLUGS[$i]}"; return 0; }; done; return 1; }

# hgit <ssh command> <git args>: git as described at the top, with the given ssh for its one transport.
# HGT (W98 fix 1 item 8, set only by claude-vm-bundle's hgd): seconds before git is killed (exit 124).
hgit() {
  local s="$1"
  shift
  ${HGT:+timeout -k 10 "$HGT"} env -i "PATH=$PATH" "HOME=$H" LANG=C LC_ALL=C ${SSH_AUTH_SOCK:+"SSH_AUTH_SOCK=$SSH_AUTH_SOCK"} "GIT_SSH_COMMAND=$s" GIT_SSH_VARIANT=ssh \
    GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null GIT_ATTR_NOSYSTEM=1 GIT_TERMINAL_PROMPT=0 GIT_NO_REPLACE_OBJECTS=1 GIT_PROTOCOL_FROM_USER=0 \
    git -c core.hooksPath=/dev/null -c core.fsmonitor=false -c core.attributesFile=/dev/null -c protocol.allow=never -c protocol.ssh.allow=always "$@"
}

# ghssh <key> <known_hosts>: ssh to GitHub with that key alone, its host key pinned (box-push adds its
# ControlMaster; the sync's deploy keys run unattended).
ghssh() {
  echo "ssh -F /dev/null -i $1 -o IdentitiesOnly=yes -o StrictHostKeyChecking=yes -o UserKnownHostsFile=$2 -o GlobalKnownHostsFile=/dev/null" \
    "-o HostKeyAlgorithms=ssh-ed25519 -o ForwardAgent=no -o ClearAllForwardings=yes -o ConnectTimeout=15"
}

# mirror_reset <bare repo>: made if missing; the host writes its whole config each run (nothing a fetch or a
# push brings in is read as config), and its hooks, attributes, grafts, alternates and FETCH_HEAD go.
mirror_reset() {
  [ -d "$1" ] || hgit "" init -q --bare --template= "$1" || return 1
  cat >"$1/config.new" <<'EOF' || return 1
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
[receive]
	fsckObjects = true
[uploadpack]
	allowAnySHA1InWant = false
	allowTipSHA1InWant = false
	allowReachableSHA1InWant = false
[gc]
	auto = 0
	writeCommitGraph = false
[maintenance]
	auto = false
EOF
  mv -f "$1/config.new" "$1/config" && rm -rf "$1/hooks" "$1/info/attributes" "$1/info/grafts" "$1/objects/info/alternates" "$1/FETCH_HEAD" &&
    mkdir -p "$1/hooks"
}

# The VM's branch into a mirror (box-push step 4; the sync's vm-in, W111 chunk 3): no file over twice
# PUSH_MAX_MB (ulimit -f), every object checked, no tags, no submodules, no FETCH_HEAD, no gc. The caller's mg
# is git in the mirror M. vm_fetch <tmp dir> <repo> <branch> <ref> fails with the ref and every pack it made
# removed; vm_drop <tmp dir> <ref> does the same later (a size over the limit found after the fetch).
vm_drop() {
  local p
  mg update-ref -d "$2" 2>/dev/null || true
  for p in "$M"/objects/pack/*; do [ ! -e "$p" ] || grep -qxF "${p##*/}" "$1/packs.before" || rm -f "$p"; done
}
vm_fetch() {
  ls -1 "$M/objects/pack" >"$1/packs.before" 2>/dev/null || : >"$1/packs.before"
  (ulimit -f $((2 * MAXB / 1024)) && mg -c fetch.fsckObjects=true fetch -q --no-tags --no-recurse-submodules --no-write-fetch-head \
    --no-auto-gc "$VMURL:$2" "+refs/heads/$3:$4") && return 0
  vm_drop "$1" "$4"
  return 1
}

# free_bytes <dir>: bytes free on its filesystem, or nothing (unknown).
free_bytes() { local b; b="$(df -B1 --output=avail "$1" 2>/dev/null | tail -1 | tr -d ' ')" || b=""; [[ "$b" =~ ^[0-9]+$ ]] && echo "$b"; }
mb() { echo "$((($1 + (1 << 20) - 1) >> 20)) MB"; }
# clean (text from the VM for the owner's terminal) is in claude-vm-common.sh (fix 1b item 13).

# The trust gate (W111 plan, "The gate"; spec 2 as narrowed by the main session and the reviews). Used by
# box-push (list push: what may reach GitHub's main) and the box sync (lists each and tip: what may reach the
# PC). The caller defines mg (git in its mirror, through hgit) and has sourced claude-vm-common.sh (clean).
# Paths compare lower-cased; a folder matches as p and as p/...; "any depth" is any path segment.

# path_in <path> <prefix>...: the path is a prefix or under it.
path_in() { local p="$1" x; shift; for x in "$@"; do { [ "$p" = "$x" ] || [[ "$p" == "$x"/* ]]; } && return 0; done; return 1; }
# seg_in <path> <name>...: one of the path's segments (the last too) is a name.
seg_in() {
  local s n seg
  IFS=/ read -ra seg <<<"$1"
  shift
  for s in "${seg[@]}"; do for n in "$@"; do [ "$s" != "$n" ] || { echo "$s"; return 0; }; done; done
  return 1
}
# Paths the owner runs outside the PC's sandbox (compare 1): a session's edit there would run with the owner's
# rights. The test reads the blueprint's denyWrite wiring (docs/sandbox.md) and fails on one missing here.
outside_run() {
  case "$1" in
    selfhost-blueprint) echo "tools claude ops/copy-backups.sh" ;;
    tora-v2) echo "ops/copy-backups.sh ops/scrub-analysis.sql" ;;
    *) echo "ops/copy-backups.sh" ;;
  esac
}
# trust_why <path>: box-push's list (A75 plan section 8; the bare folder names since W111).
trust_why() {
  local p="${1,,}" s
  # claude-global: the private repo's global rules, every machine's ~/.claude/CLAUDE.md (vm-parity F-10, R-2)
  if path_in "$p" .github claude claude-global tools templates/ops ops || [ "$p" = docs/agents.md ]; then echo "a trust path"; return; fi
  if s="$(seg_in "$p" .claude .github hooks .husky .githooks .vscode .idea .devcontainer .git)"; then echo "a trust folder ($s)"; return; fi
  case "${p##*/}" in
    .gitmodules | .gitattributes | .lfsconfig | .mcp.json | claude.md | claude.local.md | agents.md | codeowners | .npmrc | .pnpmfile.cjs | \
      .yarnrc | .yarnrc.yml | .envrc | mise.toml | .mise.toml | .pre-commit-config.yaml | lefthook.yml | lefthook.yaml | .lefthook.yml | \
      .lefthook.yaml | lefthook-local.yml | *settings*.json | *.code-workspace) echo "a trust file"; return ;;
    # A dependency change runs install scripts as the owner at the box's next self-update (main session's
    # call after C4): it lands from the PC.
    package.json | pnpm-lock.yaml | package-lock.json | npm-shrinkwrap.json | yarn.lock | pnpm-workspace.yaml | .nvmrc | .node-version)
      echo "a dependency file"; return ;;
  esac
}
# each_why <repo> <path>: what each commit of a vm/ branch may not change: what loads or runs at checkout, at a
# session's or an editor's start, or outside the PC's sandbox (.github/ is not in it: workflows run only from
# GitHub, after the owner's merge).
each_why() {
  local p="${2,,}" s
  if s="$(seg_in "$p" .claude .vscode .idea .devcontainer .git)"; then echo "a trust folder ($s)"; return; fi
  case "${p##*/}" in .mcp.json | claude.md | claude.local.md | .gitattributes | .gitmodules | .envrc) echo "a trust file"; return ;; esac
  # the global rules every session loads (vm-parity F-10, R-2): changed only on the PC
  [ "$1" != selfhost-blueprint-private ] || ! path_in "$p" claude-global || { echo "the global rules"; return; }
  # shellcheck disable=SC2046 # the list is fixed words
  path_in "$p" $(outside_run "$1") && echo "run outside the sandbox"
}
# tip_why <repo> <path>: what a vm/ branch's tip must hold as GitHub's main does (a branch on an older main
# whose settings were weaker): every path that executes (all of .claude: agent, skill and command files can
# carry hooks).
tip_why() {
  local p="${2,,}" s
  if s="$(seg_in "$p" .claude .vscode .devcontainer .git)"; then echo "a trust folder ($s)"; return; fi
  case "${p##*/}" in .mcp.json | .envrc | .gitattributes | .gitmodules) echo "a trust file"; return ;; esac
  # shellcheck disable=SC2046
  path_in "$p" $(outside_run "$1") && echo "run outside the sandbox"
}
gate_why() {
  case "$1" in
    push) trust_why "$3" ;;
    each) each_why "$2" "$3" ;;
    tip) tip_why "$2" "$3" ;;
    *) echo "an unknown list ($1)" ;;
  esac
}
# changes <list> <repo> <diff-tree args>: each changed path as "<path><TAB><why, or ->": a path on the list, a
# submodule (gitlink) or a symbolic link on either side, or a name with a control character (shown with ? in
# its place). A git error returns 2, never "nothing changed".
changes() {
  local l="$1" r="$2" f meta path om nm why
  shift 2
  f="$(mktemp)" || return 2
  if ! mg diff-tree -r --raw -z --no-renames --no-commit-id --root "$@" >"$f"; then rm -f "$f"; return 2; fi
  while IFS= read -r -d '' meta && IFS= read -r -d '' path; do
    om="${meta:1:6}" nm="${meta:8:6}" why=""
    case "$om$nm" in *160000*) why="a submodule (gitlink)" ;; *120000*) why="a symbolic link" ;; esac
    if [[ "$path" == *[[:cntrl:]]* ]]; then why="a name with a control character" path="$(printf '%s' "$path" | clean | tr '\n\t' '??')"; fi
    [ -n "$why" ] || why="$(gate_why "$l" "$r" "$path")"
    printf '%s\t%s\n' "$path" "${why:--}"
  done <"$f"
  rm -f "$f"
}
# flagged <label>: "<label>: <path>: <why>" for each flagged line of changes.
flagged() { awk -F '\t' -v c="$1" 'NF > 1 && $2 != "-" { print c ": " $1 ": " $2 }'; }
# gate_commits <list> <repo> <tip> [<exclude>...]: every commit in <tip> --not <exclude...>, each flagged change
# as "<commit, 12 hex>: <path>: <why>". A merge counts a path only where it differs from all its parents (a
# path taken unchanged from one parent was checked in that parent's own commits). Over GATE_MAX commits (0 or
# unset: no limit) one line says so, as a flag. A git error returns 2.
gate_commits() {
  local l="$1" r="$2" t="$3" list c p o out n
  local -a par
  shift 3
  list="$(mg rev-list --topo-order --reverse "$t" --not "$@")" || return 2
  [ -n "$list" ] || return 0
  n="$(wc -l <<<"$list")"
  if [ "${GATE_MAX:-0}" -gt 0 ] && [ "$n" -gt "$GATE_MAX" ]; then echo "range: $n commits: more than $GATE_MAX to check"; return 0; fi
  while read -r c; do
    o="$(mg rev-list --parents -n 1 "$c")" || return 2
    read -ra par <<<"$o"
    par=("${par[@]:1}")
    if [ "${#par[@]}" -le 1 ]; then
      out="$(changes "$l" "$r" "$c")" || return 2
      printf '%s\n' "$out" | flagged "${c:0:12}"
    else
      out=""
      for p in "${par[@]}"; do o="$(changes "$l" "$r" "$p" "$c")" || return 2; out+="$(sort -u <<<"$o")"$'\n'; done
      awk -F '\t' -v n="${#par[@]}" -v c="${c:0:12}" 'NF < 2 { next } { if (!($1 in k)) o[++m] = $1; k[$1]++; if ($2 != "-") w[$1] = $2 }
        END { for (i = 1; i <= m; i++) { p = o[i]; if (k[p] >= n && (p in w)) print c ": " p ": " w[p] } }' <<<"$out"
    fi
  done <<<"$list"
}
# gate_vm <repo> <tip> <main> [<passed vm tip>...]: the box sync's gate on a vm/ branch. List each on every
# commit not in main or a passed vm/ tip (never pc/*: a held tip relabelled pc/ and extended in the VM would
# skip its check), then list tip on the tip's tree against main's, then list each on the whole change from each
# fork point with main (box-push's own step: a merge that keeps an older CLAUDE.md, merge -s ours, passes the
# per-commit rule). Prints the flags; 0 passed, 1 held, 2 a git error.
gate_vm() {
  local r="$1" t="$2" m="$3" a b c="" bs x
  shift 3
  a="$(gate_commits each "$r" "$t" "$m" "$@")" || return 2
  b="$(changes tip "$r" "$m" "$t")" || return 2
  b="$(printf '%s\n' "$b" | flagged "differs from main")"
  bs="$(mg merge-base --all "$m" "$t")" || [ $? = 1 ] || return 2 # 1: no common commit
  for x in $bs; do
    x="$(changes each "$r" "$x" "$t")" || return 2
    c+="$(printf '%s\n' "$x" | flagged "changes main's version")"$'\n'
  done
  [ -n "$a$b${c//$'\n'/}" ] || return 0
  printf '%s\n' "$a" "$b" "$c" | grep -v '^$' | awk '!s[$0]++'
  return 1
}
# gate_id: a hash of the gate's lists and rules; when it changes, the sync gates every tip again.
gate_id() { declare -f outside_run path_in seg_in trust_why each_why tip_why gate_why changes gate_commits gate_vm | sha256sum | cut -c1-16; }
