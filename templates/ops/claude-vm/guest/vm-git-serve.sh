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
# Git runs with no hook, no fsmonitor, no system or global config, and under a timeout (W98 item 8: a FIFO
# a session plants where git reads makes it exit 124, never hang): upload-pack 3600 s (and its own
# --timeout=600), bundles 1500 s, the rest 300 s. VM_GIT_SERVE_TEST=<s> sets all three, with GUEST_ROOT only.
# Errors go to stderr: stdout is the git protocol or the bundle.
set -euo pipefail
NAME=vm-git-serve
. "$(dirname "$(readlink -f "$0")")/guest-common.sh"
fail() { echo "$NAME: FAIL: $*" >&2; exit 1; }
G=(env -i "PATH=$PATH" HOME=/nonexistent LANG=C GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null GIT_TERMINAL_PROMPT=0
  "$GITREAL" -c 'safe.directory=*' -c core.hooksPath=/dev/null -c core.fsmonitor=false)
TU=3600 TB=1500 TG=300
[ -z "$R" ] || [ -z "${VM_GIT_SERVE_TEST:-}" ] || { [[ "$VM_GIT_SERVE_TEST" =~ ^[1-9][0-9]{0,3}$ ]] || fail "VM_GIT_SERVE_TEST is not 1-9999"; TU=$VM_GIT_SERVE_TEST TB=$TU TG=$TU; }
# gt <seconds> <git args>: git as above, killed (exit 124) past <seconds>, then KILLed 5 s on.
gt() { local s="$1"; shift; timeout -k 5 "$s" "${G[@]}" "$@"; }
c="${SSH_ORIGINAL_COMMAND-}"
name='([A-Za-z0-9][A-Za-z0-9._-]{0,99})' bname='([A-Za-z0-9_][A-Za-z0-9._/-]{0,199})' shas='((\ [0-9a-f]{40}){0,64})'
if [[ "$c" =~ ^git-upload-pack\ \'$name\'$ ]]; then op=upload-pack
elif [[ "$c" =~ ^size\ $name\ $bname$shas$ ]]; then op=size
elif [[ "$c" =~ ^bundle\ $name$ ]]; then op=bundle
elif [[ "$c" =~ ^bundle\ $name\ $bname$shas$ ]]; then op=bundle1
elif [[ "$c" =~ ^heads\ $name$ ]]; then op=heads
else fail "refused: '${c//[^[:print:]]/?}' (only git-upload-pack, size, bundle and heads, on a listed repo)"; fi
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

case "$op" in
  upload-pack) exec timeout -k 5 "$TU" "${G[@]}" upload-pack --timeout=600 "$d" ;;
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
