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
  push_limits
  vm_ssh "$H/.ssh/claude-vm-fetch" "$H/.ssh/claude-vm.known_hosts"
}
# W99 (plan 1.3, 3.6): the push gate's context, run as claude-push only: H its own 0700 home (never the owner's
# home, mirror or keys), its own VM fetch key and the root-owned pin of the VM's host key.
pusher_ctx() {
  [ "$(id -u)" != 0 ] && [ "$(id -un)" = claude-push ] || fail "run as claude-push (the push gate's user), never root or the owner"
  H="$R/var/lib/claude-push"
  [ -d "$H" ] && [ ! -L "$H" ] && [ -O "$H" ] && [ "$(stat -c %a "$H")" = 700 ] || fail "$H is not a 0700 folder of claude-push"
  push_limits
  vm_ssh "$H/keys/vmfetch" "$R/etc/selfhost-box/claude-push/vm.known_hosts"
}
push_limits() {
  [[ "${PUSH_MAX_MB:-}" =~ ^[1-9][0-9]{0,4}$ ]] || fail "PUSH_MAX_MB='${PUSH_MAX_MB:-}' in $VMCONF is not 1-99999"
  [[ "${PUSH_FREE_FLOOR_GB:-}" =~ ^[0-9]{1,7}$ ]] || fail "PUSH_FREE_FLOOR_GB='${PUSH_FREE_FLOOR_GB:-}' in $VMCONF is not a number"
  MAXB=$((PUSH_MAX_MB << 20)) FLOORB=$((PUSH_FREE_FLOOR_GB << 30))
}
# vm_ssh <key> <known_hosts>: the VM over a restricted key: never the caller's agent (it may hold the GitHub
# key), host key pinned.
vm_ssh() {
  VMSSH="ssh -F /dev/null -i $1 -o IdentitiesOnly=yes -o IdentityAgent=none -o BatchMode=yes"
  VMSSH+=" -o StrictHostKeyChecking=yes -o UserKnownHostsFile=$2 -o GlobalKnownHostsFile=/dev/null"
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
kind_of() { local i; for i in "${!ALLREPOS[@]}"; do [ "${ALLREPOS[$i]}" != "$1" ] || { echo "${ALLKINDS[$i]}"; return 0; }; done; return 1; }
# corpus_list <url head> <url tail>: PG_CLIST (push_gates step 7) from the box's repos.conf: '<repo> <kind> <url>'
# for every repo, public and private (W157 plan D4: never the VM's word).
corpus_list() { local i; PG_CLIST=(); for i in "${!ALLREPOS[@]}"; do PG_CLIST+=("${ALLREPOS[$i]} ${ALLKINDS[$i]} $1${ALLSLUGS[$i]}$2"); done; }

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
# W158: run-log (every owner step runs through it) and claude-vm/pc (its installer runs in place with sudo).
outside_run() {
  case "$1" in
    selfhost-blueprint) echo "tools claude ops/copy-backups.sh templates/ops/run-log.sh templates/ops/claude-vm/pc" ;;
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
  # Go builds from a vendor folder instead of the modules go.sum names
  if seg_in "$p" vendor >/dev/null; then echo "a dependency folder (vendor)"; return; fi
  case "${p##*/}" in
    .gitmodules | .gitattributes | .lfsconfig | .mcp.json | claude.md | claude.local.md | agents.md | codeowners | .npmrc | .pnpmfile.cjs | \
      .yarnrc | .yarnrc.yml | .envrc | mise.toml | .mise.toml | .pre-commit-config.yaml | lefthook.yml | lefthook.yaml | .lefthook.yml | \
      .lefthook.yaml | lefthook-local.yml | *settings*.json | *.code-workspace) echo "a trust file"; return ;;
    # A dependency change runs install scripts as the owner at the box's next self-update (main session's
    # call after C4): it lands from the PC.
    package.json | pnpm-lock.yaml | package-lock.json | npm-shrinkwrap.json | yarn.lock | pnpm-workspace.yaml | .nvmrc | .node-version | \
      go.mod | go.sum | go.work | go.work.sum) echo "a dependency file"; return ;;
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
# per-commit rule). Prints the flags; 0 passed, 1 held, 2 a git error. GATE_TODO=<key> (the sync, for a private
# repo's vm/todo-<key> only): a tip that is a to-do entry (todo_only) skips the tip list; the other two still run.
gate_vm() {
  local r="$1" t="$2" m="$3" a b="" c="" bs x
  shift 3
  a="$(gate_commits each "$r" "$t" "$m" "$@")" || return 2
  if ! todo_only "$t" "$m"; then
    b="$(changes tip "$r" "$m" "$t")" || return 2
    b="$(printf '%s\n' "$b" | flagged "differs from main")"
  fi
  bs="$(mg merge-base --all "$m" "$t")" || [ $? = 1 ] || return 2 # 1: no common commit
  for x in $bs; do
    x="$(changes each "$r" "$x" "$t")" || return 2
    c+="$(printf '%s\n' "$x" | flagged "changes main's version")"$'\n'
  done
  [ -n "$a$b${c//$'\n'/}" ] || return 0
  printf '%s\n' "$a" "$b" "$c" | grep -v '^$' | awk '!s[$0]++'
  return 1
}
# todo_only <tip> <main>: the tip is the to-do entry GATE_TODO names (W135 2b, plan C3; reviewer 6): one commit,
# its one parent an ancestor of main, adding exactly vm-todo/<GATE_TODO>.md as a plain file (mode 100644) and
# nothing else. The PC files only that file's text and never checks the branch out, so the tip list (a rollback
# of main's settings) does not apply; without this, main adding a tip path after the entry held it forever. Any
# other shape, or a git error, is "no": the tip list runs as for every branch.
todo_only() {
  local o k="${GATE_TODO:-}"
  local -a p
  [[ "$k" =~ ^[0-9]{10}-[0-9a-f]{16}$ ]] || return 1
  o="$(mg rev-list --parents -n 1 "$1")" || return 1
  read -ra p <<<"$o"
  [ "${#p[@]}" = 2 ] && mg merge-base --is-ancestor "${p[1]}" "$2" || return 1
  o="$(mg diff-tree -r --raw --no-renames --no-commit-id "${p[1]}" "$1")" || return 1
  [[ "$o" =~ ^:000000\ 100644\ 0+\ [0-9a-f]+\ A$'\t'vm-todo/$k\.md$ ]]
}
# gate_id: a hash of the gate's lists and rules; when it changes, the sync gates every tip again.
gate_id() { declare -f outside_run path_in seg_in trust_why each_why tip_why gate_why changes gate_commits todo_only gate_vm | sha256sum | cut -c1-16; }

# W157 plan D5 1 (R9): the most new file text, uncompressed, the private-content step reads; over it the push is
# refused too-much-text before any matching. W162 item 2: a commit counts twice (its message is read twice), and the
# cap keeps the slowest text measured inside the 180 s timeout: 20 MB of camelCase with entities (three readings) took
# at most 55 s on the PC (numeric entities without ';', also three readings, 71% of that); twice that on the box plus
# one index rebuild (16 s on the PC, 32 s there) is 143 s, a 20.6% margin (W162 rehearsal, fix round 1). Text already
# on refs/gh/target and refs/gh/main is read too but not counted: a check past the timeout is gate-error, never a pass.
PUSH_TEXT_MB=20
# W162 item 5: and the most new objects (files, folders and commits, each line of rev-list --objects): many tiny
# files cost the matcher memory per object (200,000 objects and their path bytes stay under the unit's MemoryMax=1G,
# 2,000,000 objects did not). This bounds memory only: path bytes are not counted: very long paths slow the sizing
# read (no time limit of its own, only the runner's) and, when a finding must be named, the check, which then ends at
# its 180 s as gate-error (W162 fix rounds 2 and 3; a follow-up in W172).
PUSH_OBJECTS=200000
# W157 fix 1 item 6, fix 2 item 1: and the largest single file or commit it reads; memory follows that one object
# (8 MB of one-letter words: see r3/results-fix2.md for the peak with the index loaded, under the unit's MemoryMax=1G;
# an OOM kill would show only as exit 137). Commits count toward both caps: the matcher reads them too.
PUSH_FILE_MB=8
# pg_corpus (W157 plan D4, R2): GitHub's main of every PG_CLIST repo into CD/<repo>.git as refs/gh/main, full
# history; '<repo> <kind> <sha> <git dir>' lines in $T/corpus. Each copy's old refs go first, and the main
# fetched must be the sha ls-remote gave in this run, so a failed fetch never leaves last run's text as the
# corpus. A missing key, a repo with no main or any git error fails (gate-error); each repo is checked in the loop.
# W157 fix 1 item 5: refs/have/main keeps last run's main as a negotiation hint only (the corpus is the sha in
# $T/corpus), so a moved main fetches only what it added; past 8 packs the copy is packed into one.
pg_corpus() {
  local e n k u s p
  : >"$T/corpus" || fail "cannot write in $T"
  for e in "${PG_CLIST[@]}"; do
    read -r n k u <<<"$e"
    mirror_reset "$CD/$n.git" || fail "cannot reset the corpus copy of $n"
    ! hgit "" -C "$CD/$n.git" rev-parse -q --verify 'refs/gh/main^{commit}' >/dev/null ||
      hgit "" -C "$CD/$n.git" update-ref refs/have/main refs/gh/main || fail "cannot keep the corpus copy's last main of $n"
    hgit "" -C "$CD/$n.git" for-each-ref --format='delete %(refname)' refs/gh | hgit "" -C "$CD/$n.git" update-ref --stdin ||
      fail "cannot clear the corpus refs of $n"
    s="$(cg "$n" ls-remote "$u" refs/heads/main | awk '$2 == "refs/heads/main" { print $1 }')" ||
      fail "cannot read $n on GitHub for the private-content check (its key or the network): nothing pushed"
    [[ "$s" =~ ^[0-9a-f]{40}$ ]] || fail "$n on GitHub has no main for the private-content check: nothing pushed"
    cg "$n" -C "$CD/$n.git" fetch -q --no-tags --no-recurse-submodules --no-write-fetch-head --no-auto-gc "$u" "+refs/heads/main:refs/gh/main" ||
      fail "cannot fetch $n's main for the private-content check: nothing pushed"
    [ "$(hgit "" -C "$CD/$n.git" rev-parse -q --verify 'refs/gh/main^{commit}')" = "$s" ] ||
      fail "$n's main in the corpus is not the $s GitHub gave (it moved): nothing pushed"
    p="$(hgit "" -C "$CD/$n.git" count-objects -v | awk '$1 == "packs:" { print $2 }')" && [[ "$p" =~ ^[0-9]+$ ]] ||
      fail "cannot count the packs of the corpus copy of $n"
    [ "$p" -le 8 ] || hgit "" -C "$CD/$n.git" repack -adq || fail "cannot repack the corpus copy of $n"
    printf '%s %s %s %s\n' "$n" "$k" "$s" "$CD/$n.git" >>"$T/corpus" || fail "cannot write in $T"
  done
}
# pg_content: step 7 (W157 plan D5, D6), for a public target only. Every blob and commit message the push adds
# (every new commit, so a file added then removed counts) against the private repos' text: claude-push.py
# content does the matching (its rule is there) under a timeout, as this user. Only its exit 0 with no output
# is clean; exit 1 with lines refuses private-content; anything else (a crash, a timeout, no private text) is
# gate-error. A box whose repos.conf lists no private repo has nothing private to compare: the step says so.
pg_content() {
  local e sz mx no rc=0 priv=0
  for e in "${PG_CLIST[@]}"; do [[ "$e" != *" private "* ]] || priv=1; done
  [ "$priv" = 1 ] || { echo "$NAME: no private repo in the corpus list: no private-content check"; return 0; }
  sz="$(mg rev-list --objects refs/vm/incoming --not "${PG_EXCL[@]}" | cut -d' ' -f1 |
    mg cat-file --batch-check='%(objecttype) %(objectsize)' |
    awk '$1 == "blob" || $1 == "commit" { s += ($1 == "commit" ? 2 : 1) * $2; if ($2 > m) m = $2 } { n++ }
      END { print s + 0, m + 0, n + 0 }')" &&
    [[ "$sz" =~ ^[0-9]{1,15}\ [0-9]{1,15}\ [0-9]{1,15}$ ]] || fail "cannot size the new files of $BR (git failed above): nothing pushed"
  read -r sz mx no <<<"$sz"
  PG_STEP=too-much-text
  [ "$no" -le "$PUSH_OBJECTS" ] || fail "$BR adds $no new files, folders and commits, over the $PUSH_OBJECTS the content check reads: push it from the PC"
  [ "$mx" -le $((PUSH_FILE_MB << 20)) ] || fail "$BR holds a file or commit of $(mb "$mx"), over the $PUSH_FILE_MB MB per file or commit the content check reads: push it from the PC"
  [ "$sz" -le $((PUSH_TEXT_MB << 20)) ] || fail "$BR holds $(mb "$sz") of new files and commits (each commit counted twice), over the $PUSH_TEXT_MB MB the content check reads: push it from the PC"
  PG_STEP=gate-error
  mkdir -p "$CD" && chmod 700 "$CD" && exec 8>"$CD/.lock" || fail "cannot make the corpus folder $CD"
  flock -w 60 8 || fail "another push held the private-content corpus for 60 s: nothing pushed, try again"
  pg_corpus
  echo "$NAME: checking $BR against the private repos' text"
  timeout -k 10 180 python3 -I -B "$SRC/claude-push.py" content "$T/corpus" "$M" "$CD" "${PG_EXCL[@]}" >"$T/found" 2>"$T/content.err" || rc=$?
  exec 8>&-
  if [ "$rc" = 1 ] && [ -s "$T/found" ]; then
    PG_STEP=private-content
    echo "$NAME: $BR holds text from a private repo (no override on the box):"
    head -50 "$T/found" | clean
    fail "text from a private repo in $BR: nothing pushed (push it from the PC if that is wrong)"
  fi
  [ "$rc" = 0 ] && [ ! -s "$T/found" ] || { tail -5 "$T/content.err" | clean; fail "the private-content check failed (exit $rc, above): nothing pushed"; }
}

# push_gates (W99 plan 1.9.4, R4): box-push's steps 1-7, shared by box-push and the push gate's runner. The
# caller sets REPO BR TG SLUG GHURL M MD T, defines fail (prints, exits), gh (git to GitHub) and mg (git in M);
# for step 7 (W157) also CD (its corpus folder), PG_CLIST ('<repo> <kind> <url>' lines: corpus_list, or the test
# stand-ins) and cg <repo> <git args> (git to that repo's GitHub, with its key).
# CALL IT ONLY AS A PLAIN STATEMENT: under if, ||, &&, ! or $( ) bash turns set -e off inside it. No step relies
# on set -e anyway: each failure goes to fail (a test greps the callers and puts a failing awk first on PATH).
# Step 6 leaves its flags in $T/bad: THE CALLER REFUSES when it is not empty (that block stays in box-push.sh,
# where claude-vm-verify-push's test cuts it to see verify catch a box-push without it).
# PG_STEP names the running step as a code (the runner's refusal). Results: PG_NEW (0: GitHub's TG already has
# BR, nothing to push; the caller says so), PG_TIP, PG_HAS_TG, PG_BASE (GitHub's TG or none), PG_MAIN (GitHub's
# main or none), PG_EXCL (GitHub's refs in M), PG_FORK (where BR leaves the base, or empty), PG_BYTES.
push_gates() {
  local ls specs=() bases sz rc free need got w x BASE BNAME
  PG_NEW=0 PG_STEP=mirror PG_EXCL=() PG_FORK=""
  # The mirror: config, hooks and the rest written whole each run (mirror_reset above).
  mirror_reset "$M" || fail "cannot reset the mirror $M"
  mg for-each-ref --format='delete %(refname)' refs/gh refs/vm | mg update-ref --stdin || fail "cannot clear the refs of the mirror $M"

  # 1. GitHub: <target> if it exists, else main, is the base.
  PG_STEP=github-read
  echo "$NAME: reading $SLUG on GitHub (ssh may ask your key's passphrase)"
  ls="$(gh ls-remote "$GHURL" refs/heads/main "refs/heads/$TG")" || fail "cannot read $SLUG on GitHub (key, passphrase or network)"
  ! grep -qP "\trefs/heads/main$" <<<"$ls" || specs+=("+refs/heads/main:refs/gh/main")
  PG_HAS_TG=0
  if grep -qP "\trefs/heads/\Q$TG\E$" <<<"$ls"; then PG_HAS_TG=1; [ "$TG" = main ] || specs+=("+refs/heads/$TG:refs/gh/target"); fi
  [ "${#specs[@]}" -gt 0 ] || fail "$SLUG on GitHub has neither $TG nor main"
  gh -C "$M" fetch -q --no-tags --no-recurse-submodules --no-write-fetch-head --no-auto-gc "$GHURL" "${specs[@]}" ||
    fail "cannot fetch $SLUG from GitHub"
  [ "$PG_HAS_TG" = 0 ] || [ "$TG" != main ] || mg update-ref refs/gh/target refs/gh/main || fail "cannot set GitHub's main as the target in the mirror"
  if [ "$PG_HAS_TG" = 1 ]; then BASE=refs/gh/target BNAME="$TG"; else BASE=refs/gh/main BNAME=main; fi
  for x in refs/gh/target refs/gh/main; do ! mg rev-parse -q --verify "$x" >/dev/null || PG_EXCL+=("$x"); done
  PG_BASE=none PG_MAIN=none
  [ "$PG_HAS_TG" = 0 ] || PG_BASE="$(mg rev-parse --verify refs/gh/target^{commit})" || fail "cannot read GitHub's $TG in the mirror"
  ! mg rev-parse -q --verify refs/gh/main >/dev/null || PG_MAIN="$(mg rev-parse --verify refs/gh/main^{commit})" || fail "cannot read GitHub's main in the mirror"

  # 2. The VM's size of the branch over GitHub's (the base and its recent history, as far as the VM has it).
  PG_STEP=vm-size
  bases="$(mg rev-list --first-parent -n 64 "$BASE")" || fail "cannot read GitHub's $BNAME in the mirror"
  sz="$(vm_cmd "size $REPO $BR ${bases//$'\n'/ }" </dev/null)" && rc=0 || rc=$?
  [ "$rc" != 3 ] || fail "the VM's $REPO has none of GitHub's recent $BNAME commits: in the VM, update it first (claude-vm sync $REPO)"
  [ "$rc" = 0 ] || fail "the VM did not give the size of $BR in $REPO (above)"
  [[ "$sz" =~ ^[0-9]{1,15}$ ]] || fail "the VM gave '$(head -c 80 <<<"$sz" | clean)' as the size of $BR"
  PG_STEP=too-big
  [ "$sz" -le "$MAXB" ] || fail "$BR adds $(mb "$sz") over GitHub's $BNAME: above PUSH_MAX_MB=$PUSH_MAX_MB, nothing fetched"

  # 3. Free space where the mirror is (unknown is a refusal).
  PG_STEP=low-space
  free="$(free_bytes "$MD")" || fail "cannot read the free space of $MD (df)"
  need=$((FLOORB + 2 * sz))
  [ "$free" -ge "$need" ] || fail "$MD has $(mb "$free") free; this push needs $(mb "$need") (PUSH_FREE_FLOOR_GB=$PUSH_FREE_FLOOR_GB plus twice $(mb "$sz")): nothing fetched"

  # 4. The branch from the VM: no file over twice the limit, every object checked, its size checked again
  # on the host (the VM's own count is only a first guard). Over the limit, the new packs go (vm_fetch above).
  PG_STEP=vm-fetch
  vm_fetch "$T" "$REPO" "$BR" refs/vm/incoming ||
    fail "cannot fetch $BR of $REPO from the VM (above; a file over $((2 * PUSH_MAX_MB)) MB or a bad object stops it)"
  PG_TIP="$(mg rev-parse --verify refs/vm/incoming^{commit})" || { vm_drop "$T" refs/vm/incoming; fail "the VM's $BR is not a commit"; }
  got="$(mg rev-list --objects --disk-usage refs/vm/incoming --not "${PG_EXCL[@]}")" || { vm_drop "$T" refs/vm/incoming; fail "cannot size $BR in the mirror"; }
  PG_STEP=too-big PG_BYTES="$got"
  [ "$got" -le "$MAXB" ] || { vm_drop "$T" refs/vm/incoming; fail "$BR adds $(mb "$got") over GitHub's $BNAME: above PUSH_MAX_MB=$PUSH_MAX_MB (the VM said $(mb "$sz")); fetched objects removed"; }

  # 5. Nothing new, or not a fast-forward of GitHub's <target>.
  PG_STEP=not-ff
  if [ "$PG_HAS_TG" = 1 ]; then
    if mg merge-base --is-ancestor refs/vm/incoming refs/gh/target; then echo "$NAME: nothing to push ($SLUG $TG already has $BR)"; return 0; fi
    mg merge-base --is-ancestor refs/gh/target refs/vm/incoming ||
      fail "$BR is not a fast-forward of GitHub's $TG (history rewritten, or GitHub moved on): rebase in the VM, or merge at the PC"
  fi

  # 6. Trust paths, with no override: every new commit (a merge counts a path only where it differs from all
  # its parents), and the whole change from where the branch leaves GitHub's base. The list and the rules are
  # above (list push); a git or awk error stops the push, never reads as "no trust path".
  PG_STEP=gate-error
  : >"$T/bad" || fail "cannot write in $T"
  gate_commits push "$REPO" refs/vm/incoming "${PG_EXCL[@]}" >>"$T/bad" || fail "cannot check the commits of $BR (git failed above): nothing pushed"
  PG_FORK="$BASE"
  [ "$PG_HAS_TG" = 1 ] || PG_FORK="$(mg merge-base "$BASE" refs/vm/incoming)" || PG_FORK=""
  if [ -n "$PG_FORK" ]; then
    w="$(changes push "$REPO" "$PG_FORK" refs/vm/incoming)" || fail "cannot check the whole of $BR (git failed above): nothing pushed"
    printf '%s\n' "$w" | flagged "whole branch" >>"$T/bad" || fail "cannot check the whole of $BR (awk failed): nothing pushed"
  fi

  # 7. Private content (W157), with no override, for a target the box's repos.conf names public; a target it
  # names neither way is refused (gate-error), never skipped.
  x="$(kind_of "$REPO")" || fail "$REPO has no kind in $HREPOS: nothing pushed"
  if [ "$x" = public ]; then pg_content; else [ "$x" = private ] || fail "$REPO is neither public nor private in $HREPOS: nothing pushed"; fi
  PG_STEP=trust-path PG_NEW=1
}
