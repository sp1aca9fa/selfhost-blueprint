#!/usr/bin/env bash
# vm-git-serve: the only thing the host's vmfetch key can run in Claude's VM (A75 plan section 8). sshd runs
# it as vmfetch (no sudo, group claude-ro: reads ~claude/code, writes nothing of claude's) from
# /etc/ssh/authorized_keys/vmfetch: restrict,command="/usr/local/sbin/vm-git-serve" <the host's key>.
# It reads SSH_ORIGINAL_COMMAND and allows only, for a repo named in /etc/claude-vm/repos.conf:
#   git-upload-pack '<repo>'        a fetch or ls-remote (box-push)
#   size <repo> <branch> <sha>...   bytes on disk of <branch>'s objects not in the given commits (0-64; those
#                                   the VM lacks are skipped; exit 3: bases given and it has none of them)
#   bundle <repo>                   a git bundle of every branch, on stdout (claude-vm-bundle)
#   bundle <repo> <branch> <sha>... one branch's bundle, without what the given commits (0-64, those the VM
#                                   has) reach, their trees included: the host already holds them (W98)
#   heads <repo>                    '<sha> <branch>' a line, newest commit first: claude-vm-bundle's way past
#                                   a repo over its size limit (fix 1b item 19, W98)
# size and bundle of a branch that does not exist (any more): exit 4. Anything else is refused (exit 1).
# W99 (plan 1.5, 1.9.8): `vm-git-serve pusher` is the forced command of the box's push gate's own key (a
# second line in vmfetch's authorized_keys). It allows only git-upload-pack and size, as above, and:
#   requests <repo>                 '<vmkey> <branch> <target>' a line, newest first, at most 20: the push
#                                   requests sessions filed with push-request (a branch refs/heads/box-push/
#                                   <vmkey> at a commit, the snapshot, and a symbolic ref refs/box-push/<vmkey>/
#                                   <target> naming refs/heads/<branch>). Read-only. A pair missing a half, a
#                                   plain ref where the symref goes, two symrefs for one vmkey, a name outside
#                                   the branch pattern or check-ref-format, a branch named box-push/..., or a
#                                   vmkey dated over 7 days before or 1 day after the VM's clock: skipped.
#   result <repo> <vmkey> <line>    writes <line> (the grammar below, nothing else) to
#                                   /var/lib/claude-vm-push/results/<repo>/<vmkey> (vmfetch's, 0644, replaced
#                                   by rename; at most 4000 a repo, the oldest by time removed), which sessions
#                                   read with push-request status. <line>: queued | open <16 hex> |
#                                   refused <code> | denied | expired | pushed <40 hex> | failed <code> |
#                                   unknown; <code> is [a-z][a-z0-9-]{0,39}.
#                                   A142, a to-do's: filed <id> | refused <code> | waiting <code>.
#   todos <repo>                    A142: '<key> <base64>' a line, oldest first, at most 20: the to-do entries
#                                   sessions left for the global list with todo-file (a ref refs/vm-todo/<key> naming
#                                   a blob; no commit, so it travels with no branch). '-' for the text when it is not
#                                   a blob of 1 to 8192 bytes: the box refuses it. A key whose result is final (filed,
#                                   refused) is left out, so old ones never hide a new one. Read-only.
#   todo-ok                         A142: the box says that filing works: results/.todo-direct written anew; todo-file
#                                   takes the route without a tap only while that file is under 10 minutes old.
# Without the argument (the owner's key, box-push and bundles) nothing changes: these ops are refused.
# Git runs with no hook, no fsmonitor, no system or global config, and under a timeout (W98 item 8: a FIFO
# a session plants where git reads makes it exit 124, never hang): upload-pack 3600 s (and its own
# --timeout=600), bundles 1500 s, the rest 300 s. VM_GIT_SERVE_TEST=<s> sets all three, with GUEST_ROOT only.
# Errors go to stderr: stdout is the git protocol or the bundle.
set -euo pipefail
NAME=vm-git-serve
. "$(dirname "$(readlink -f "$0")")/guest-common.sh"
fail() { echo "$NAME: FAIL: $*" >&2; exit 1; }
# No transport and no fetch of a missing object: a "promisor" remote in the repo's own config would run its command here.
# (GIT_ALLOW_PROTOCOL, not protocol.allow: the repo's config can widen that one. It is what stops it on the VM's git 2.43;
# GIT_NO_LAZY_FETCH, from git 2.44, also stops the fetch itself.)
G=(env -i "PATH=$PATH" HOME=/nonexistent LANG=C GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null GIT_TERMINAL_PROMPT=0
  GIT_NO_LAZY_FETCH=1 GIT_ALLOW_PROTOCOL=none
  "$GITREAL" -c 'safe.directory=*' -c core.hooksPath=/dev/null -c core.fsmonitor=false)
TU=3600 TB=1500 TG=300
[ -z "$R" ] || [ -z "${VM_GIT_SERVE_TEST:-}" ] || { [[ "$VM_GIT_SERVE_TEST" =~ ^[1-9][0-9]{0,3}$ ]] || fail "VM_GIT_SERVE_TEST is not 1-9999"; TU=$VM_GIT_SERVE_TEST TB=$TU TG=$TU; }
# gt <seconds> <git args>: git as above, killed (exit 124) past <seconds>, then KILLed 5 s on.
gt() { local s="$1"; shift; timeout -k 5 "$s" "${G[@]}" "$@"; }
c="${SSH_ORIGINAL_COMMAND-}"
# The key's mode is the forced command's own argument (sshd's, never the client's): none, or exactly `pusher`.
case "$#:${1-}" in 0:) MODE=owner ;; 1:pusher) MODE=pusher ;; *) fail "refused: mode '${*//[^[:print:]]/?}' (none, or pusher)" ;; esac
name='([A-Za-z0-9][A-Za-z0-9._-]{0,99})' bname='([A-Za-z0-9_][A-Za-z0-9._/-]{0,199})' shas='((\ [0-9a-f]{40}){0,64})'
vkey='([0-9]{10}-[0-9a-f]{16})' code='[a-z][a-z0-9-]{0,39}'
rline="(queued|open [0-9a-f]{16}|refused $code|denied|expired|pushed [0-9a-f]{40}|failed $code|unknown|filed [A-Za-z0-9][A-Za-z0-9-]{0,39}|waiting $code)"
op=""
if [[ "$c" =~ ^git-upload-pack\ \'$name\'$ ]]; then op=upload-pack
elif [[ "$c" =~ ^size\ $name\ $bname$shas$ ]]; then op=size
elif [ "$MODE" = owner ] && [[ "$c" =~ ^bundle\ $name$ ]]; then op=bundle
elif [ "$MODE" = owner ] && [[ "$c" =~ ^bundle\ $name\ $bname$shas$ ]]; then op=bundle1
elif [ "$MODE" = owner ] && [[ "$c" =~ ^heads\ $name$ ]]; then op=heads
elif [ "$MODE" = pusher ] && [[ "$c" =~ ^requests\ $name$ ]]; then op=requests
elif [ "$MODE" = pusher ] && [[ "$c" =~ ^result\ $name\ $vkey\ $rline$ ]]; then op=result
elif [ "$MODE" = pusher ] && [[ "$c" =~ ^todos\ $name$ ]]; then op=todos
elif [ "$MODE" = pusher ] && [ "$c" = todo-ok ]; then op=todo-ok; fi
if [ -z "$op" ]; then
  [ "$MODE" = owner ] || fail "refused: '${c//[^[:print:]]/?}' (the push gate's key: only git-upload-pack, size, requests, result and todos, on a listed repo, and todo-ok)"
  fail "refused: '${c//[^[:print:]]/?}' (only git-upload-pack, size, bundle and heads, on a listed repo)"
fi
RES="$R/var/lib/claude-vm-push/results"
if [ "$op" = todo-ok ]; then
  [ -d "$RES" ] && [ ! -L "$RES" ] || fail "no results folder ${RES#"$R"} (the push gate is off in this VM's setup)"
  t="$RES/.todo-direct.$$"
  date +%s >"$t" && chmod 644 "$t" && mv -fT "$t" "$RES/.todo-direct" || { rm -f "$t"; fail "cannot write the stamp"; }
  exit 0
fi
repo="${BASH_REMATCH[1]}" br="${BASH_REMATCH[2]:-}" bases="${BASH_REMATCH[3]:-}"

read_repos
d=""
for i in "${!REPO[@]}"; do [ "${REPO[$i]}" != "$repo" ] || d="$(repo_dir "$i")"; done
[ -n "$d" ] || fail "refused: '$repo' is not in repos.conf"
[ -e "$d/.git" ] || fail "$repo is not cloned in the VM"
# A84: the repo's own git folder as GIT_COMMON_DIR, so a commondir planted there is never read (the .git
# entry itself is denied to sessions; --absolute-git-dir does not read commondir).
gd="$(gt "$TG" -C "$d" rev-parse --absolute-git-dir)" || fail "no git folder in $repo"
G=("${G[@]:0:2}" "GIT_COMMON_DIR=$gd" "${G[@]:2}")

# okref <name>: check-ref-format's rules for the names bname lets through (no .., no part starting with . or
# ending in .lock, no //, no / or . at the end); git's own check follows for the names printed.
okref() { [[ "$1" != *..* && "$1" != */.* && "$1" != *.lock && "$1" != *.lock/* && "$1" != *//* && "$1" != */ && "$1" != *. ]]; }
# requests: the pairs push-request made (header). The names and the snapshot's type come from git, as data;
# for-each-ref leaves out a symref whose branch is gone (that request is skipped until the branch is back).
requests() {
  local now snaps syms ref sym typ k t b n=0 out=()
  local -A SNAP=() BR=() TGT=() DUP=()
  now="$(date +%s)"
  # a git that fails or times out (124: a FIFO planted where it reads) ends the op with its code, nothing printed
  snaps="$(gt "$TG" -C "$d" for-each-ref --format='%(refname) %(objecttype)' refs/heads/box-push/)" || { k=$?; echo "$NAME: cannot list refs/heads/box-push in $repo" >&2; exit "$k"; }
  syms="$(gt "$TG" -C "$d" for-each-ref --format='%(refname) %(symref)' refs/box-push/)" || { k=$?; echo "$NAME: cannot list refs/box-push in $repo" >&2; exit "$k"; }
  while read -r ref typ; do
    if [[ "$ref" =~ ^refs/heads/box-push/$vkey$ ]] && [ "$typ" = commit ]; then SNAP[${BASH_REMATCH[1]}]=1; fi
  done <<<"$snaps"
  while read -r ref sym; do
    [[ "$ref" =~ ^refs/box-push/$vkey/$bname$ ]] || continue
    k="${BASH_REMATCH[1]}" t="${BASH_REMATCH[2]}"
    if [ -n "${TGT[$k]+x}" ]; then DUP[$k]=1; fi
    TGT[$k]="$t" BR[$k]=""
    if [[ "$sym" =~ ^refs/heads/$bname$ ]]; then BR[$k]="${BASH_REMATCH[1]}"; fi
  done <<<"$syms"
  while read -r k; do
    [ -n "$k" ] && [ -n "${SNAP[$k]-}" ] && [ -z "${DUP[$k]-}" ] && [ -n "${BR[$k]-}" ] || continue
    b="${BR[$k]}" t="${TGT[$k]}"
    [ "${k%%-*}" -ge $((now - 7 * 86400)) ] && [ "${k%%-*}" -le $((now + 86400)) ] || continue
    [[ "$b" != box-push/* ]] && okref "$b" && okref "$t" || continue
    gt "$TG" check-ref-format "refs/heads/$b" && gt "$TG" check-ref-format "refs/heads/$t" || continue
    out+=("$k $b $t") n=$((n + 1))
    [ "$n" -lt 20 ] || break
  done < <(printf '%s\n' "${!SNAP[@]}" | sort -r)
  [ "${#out[@]}" = 0 ] || printf '%s\n' "${out[@]}"
}
# result <vmkey> <line>: the line in the results folder (header). The folder is guest-setup's (vmfetch's, no
# link); the repo's folder is made here. Only this op writes there, and every name in it is a checked vmkey.
result() {
  local top="$RES" dir tmp
  [ -d "$top" ] && [ ! -L "$top" ] || fail "no results folder ${top#"$R"} (the push gate is off in this VM's setup)"
  dir="$top/$repo"
  [ ! -L "$dir" ] || fail "${dir#"$R"} is a link"
  [ -d "$dir" ] || mkdir -m 755 "$dir" || fail "cannot make ${dir#"$R"}"
  tmp="$dir/.tmp-$1-$$"
  printf '%s\n' "$2" >"$tmp" && chmod 644 "$tmp" && mv -f "$tmp" "$dir/$1" || { rm -f "$tmp"; fail "cannot write the result of $1"; }
  # at most 4000 a repo (A142: over a week of to-dos at the box's 500 a day, so a filed one's result outlives its ref): the oldest (by time written) go, never the one just written; tmp files a cut run left
  find "$dir" -maxdepth 1 -type f -name '.tmp-*' -mmin +1 -delete 2>/dev/null || true
  find "$dir" -maxdepth 1 -type f -regextype posix-extended -regex '.*/[0-9]{10}-[0-9a-f]{16}' ! -name "$1" -printf '%T@ %f\n' |
    sort -rn | tail -n +4000 | while read -r _ x; do rm -f -- "$dir/$x"; done
}
# item: the item an entry names (its fifth line `note: <id>`), or nothing.
# item: the item an entry names (line 5 `note: <id>`); with a fourth argument, only when it is an answer (line 3)
item() {
  local only=""
  [ -z "${4:-}" ] || only='3{/^kind: answer$/!q};'
  [ "$1" = blob ] && [ "$2" -ge 1 ] && [ "$2" -le 8192 ] && { gt "$TG" -C "$d" cat-file blob "$3" 2>/dev/null || true; } | sed -nE "${only}5s/^note: +([A-Za-z][A-Za-z0-9-]{0,39}) *\$/\\1/p"
}
# todos: the entries with no final result yet (header). A git that fails or times out ends the op with its code.
todos() {
  local refs ref typ size sha k l b it n=0 first=() last=() held=" "
  refs="$(gt "$TG" -C "$d" for-each-ref --sort=refname --format='%(refname) %(objecttype) %(objectsize) %(objectname)' refs/vm-todo/)" || { k=$?; echo "$NAME: cannot list refs/vm-todo in $repo" >&2; exit "$k"; }
  while read -r ref typ size sha; do
    [[ "$ref" =~ ^refs/vm-todo/$vkey$ ]] || continue
    k="${BASH_REMATCH[1]}" l=""
    if [ -f "$RES/$repo/$k" ] && [ ! -L "$RES/$repo/$k" ]; then IFS= read -r l <"$RES/$repo/$k" || true; fi
    case "$l" in
      "filed "* | "refused "*) ;;
      # one that waits for a reason of its own comes after the others: 20 of them never hide the done that makes room
      "waiting list-full") last+=("$k $typ $size $sha") ;;
      # a failing answer holds its item too: a newer entry for it, so a done never goes out before the answer that
      # waits; nothing else holds an item, as on the box (adversarial re-review 2 and 4)
      "waiting filer-failed" | "waiting gate-refused")
        last+=("$k $typ $size $sha")
        it="$(item "$typ" "$size" "$sha" answer)" || it=""
        [ -z "$it" ] || held="$held$it " ;;
      *)
        it=""
        [ "$held" = " " ] || { it="$(item "$typ" "$size" "$sha")" || it=""; }
        if [ -n "$it" ] && [[ "$held" == *" $it "* ]]; then last+=("$k $typ $size $sha"); else first+=("$k $typ $size $sha"); fi ;;
    esac
  done <<<"$refs"
  for l in ${first[@]+"${first[@]}"} ${last[@]+"${last[@]}"}; do
    read -r k typ size sha <<<"$l"
    b=""
    if [ "$typ" = blob ] && [ "$size" -ge 1 ] && [ "$size" -le 8192 ]; then
      b="$(gt "$TG" -C "$d" cat-file blob "$sha" | base64 -w0)" || { echo "$NAME: cannot read a to-do entry in $repo" >&2; exit 1; }
    fi
    printf '%s %s\n' "$k" "${b:--}"
    n=$((n + 1))
    [ "$n" -lt 20 ] || break
  done
}

case "$op" in
  todos) todos; exit 0 ;;
  upload-pack) exec timeout -k 5 "$TU" "${G[@]}" upload-pack --timeout=600 "$d" ;;
  requests) requests; exit 0 ;;
  result) result "$br" "$bases"; exit 0 ;;
  bundle) exec timeout -k 5 "$TB" "${G[@]}" -C "$d" bundle create -q - --branches ;;
  heads) exec timeout -k 5 "$TG" "${G[@]}" -C "$d" for-each-ref --sort=-committerdate --format='%(objectname) %(refname:strip=2)' refs/heads/ ;;
esac
# size, bundle1: a real branch (exit 4 when there is none), then the given commits the VM has.
gt "$TG" check-ref-format "refs/heads/$br" || fail "'$br' is not a branch name"
rc=0 && gt "$TG" -C "$d" rev-parse --verify --quiet "refs/heads/$br^{commit}" >/dev/null || rc=$?
[ "$rc" = 0 ] || { [ "$rc" = 1 ] && echo "$NAME: no such branch '$br' in the VM's $repo" >&2 && exit 4; exit "$rc"; }
have=()
for b in $bases; do ! gt "$TG" -C "$d" cat-file -e "$b^{commit}" 2>/dev/null || have+=("$b"); done
# W98: what the given commits' trees hold is left out, not only what the branch's own boundary holds
# (--objects-edge-aggressive; pack-objects --shallow turns it on): a blob two sibling branches share goes
# once. git bundle create has no such option, so with bases the bundle (v2: header, prerequisites, the
# branch, a thin pack) is written here; the host checks it with git bundle verify and unbundle.
if [ "$op" = bundle1 ]; then
  [ "${#have[@]}" -gt 0 ] || exec timeout -k 5 "$TB" "${G[@]}" -C "$d" bundle create -q - "refs/heads/$br"
  tip="$(gt "$TG" -C "$d" rev-parse --verify "refs/heads/$br^{commit}")"
  printf '# v2 git bundle\n'
  printf -- '-%s\n' "${have[@]}"
  printf '%s refs/heads/%s\n\n' "$tip" "$br"
  printf '%s\n' "$tip" "${have[@]/#/^}" | timeout -k 5 "$TB" "${G[@]}" -C "$d" pack-objects --stdout --thin --shallow --revs --delta-base-offset -q
  exit 0
fi
[ -z "$bases" ] || [ "${#have[@]}" -gt 0 ] || { echo "$NAME: the VM's $repo has none of GitHub's commits given" >&2; exit 3; }
gt "$TG" -C "$d" rev-list --objects-edge-aggressive --disk-usage "refs/heads/$br" ${have[@]+--not "${have[@]}"} | sed -n '/^[0-9]/p'
