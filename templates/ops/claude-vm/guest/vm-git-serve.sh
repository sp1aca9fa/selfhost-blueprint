#!/usr/bin/env bash
# vm-git-serve: the only thing the host's vmfetch key can run in Claude's VM (A75 plan section 8). sshd runs
# it as vmfetch (no sudo, group claude-ro: reads ~claude/code, writes nothing of claude's) from
# /etc/ssh/authorized_keys/vmfetch: restrict,command="/usr/local/sbin/vm-git-serve" <the host's key>.
# It reads SSH_ORIGINAL_COMMAND and allows only, for a repo named in /etc/claude-vm/repos.conf:
#   git-upload-pack '<repo>'        a fetch or ls-remote (box-push)
#   size <repo> <branch> <sha>...   bytes on disk of <branch>'s objects not in the given commits (1-64 of
#                                   GitHub's; those the VM lacks are skipped; exit 3: it has none of them)
#   bundle <repo>                   a git bundle of every branch, on stdout (claude-vm-bundle)
#   bundle <repo> <branch>          one branch's bundle, and
#   branches <repo>                 the branch names, one a line: claude-vm-bundle's way past a branch
#                                   over its size limit (fix 1b item 19)
# Anything else is refused (exit 1). Git runs with no hook, no fsmonitor, no system or global config.
# Errors go to stderr: stdout is the git protocol or the bundle.
set -euo pipefail
NAME=vm-git-serve
. "$(dirname "$(readlink -f "$0")")/guest-common.sh"
fail() { echo "$NAME: FAIL: $*" >&2; exit 1; }
G=(env -i "PATH=$PATH" HOME=/nonexistent LANG=C GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null GIT_TERMINAL_PROMPT=0
  "$GITREAL" -c 'safe.directory=*' -c core.hooksPath=/dev/null -c core.fsmonitor=false)
c="${SSH_ORIGINAL_COMMAND-}"
name='([A-Za-z0-9][A-Za-z0-9._-]{0,99})'
if [[ "$c" =~ ^git-upload-pack\ \'$name\'$ ]]; then op=upload-pack
elif [[ "$c" =~ ^size\ $name\ ([A-Za-z0-9_][A-Za-z0-9._/-]{0,199})((\ [0-9a-f]{40}){1,64})$ ]]; then op=size
elif [[ "$c" =~ ^bundle\ $name$ ]]; then op=bundle
elif [[ "$c" =~ ^bundle\ $name\ ([A-Za-z0-9_][A-Za-z0-9._/-]{0,199})$ ]]; then op=bundle1
elif [[ "$c" =~ ^branches\ $name$ ]]; then op=branches
else fail "refused: '${c//[^[:print:]]/?}' (only git-upload-pack, size, bundle and branches, on a listed repo)"; fi
repo="${BASH_REMATCH[1]}" br="${BASH_REMATCH[2]:-}" bases="${BASH_REMATCH[3]:-}"

read_repos
d=""
for i in "${!REPO[@]}"; do [ "${REPO[$i]}" != "$repo" ] || d="$(repo_dir "$i")"; done
[ -n "$d" ] || fail "refused: '$repo' is not in repos.conf"
[ -e "$d/.git" ] || fail "$repo is not cloned in the VM"

case "$op" in
  upload-pack) exec "${G[@]}" upload-pack --timeout=600 "$d" ;;
  bundle) exec "${G[@]}" -C "$d" bundle create -q - --branches ;;
  branches) exec "${G[@]}" -C "$d" for-each-ref --format='%(refname:strip=2)' refs/heads/ ;;
  bundle1)
    "${G[@]}" check-ref-format "refs/heads/$br" || fail "'$br' is not a branch name"
    "${G[@]}" -C "$d" rev-parse --verify --quiet "refs/heads/$br^{commit}" >/dev/null || fail "no branch '$br' in the VM's $repo"
    exec "${G[@]}" -C "$d" bundle create -q - "refs/heads/$br" ;;
  size)
    "${G[@]}" check-ref-format "refs/heads/$br" || fail "'$br' is not a branch name"
    "${G[@]}" -C "$d" rev-parse --verify --quiet "refs/heads/$br^{commit}" >/dev/null || fail "no branch '$br' in the VM's $repo"
    have=()
    for b in $bases; do ! "${G[@]}" -C "$d" cat-file -e "$b^{commit}" 2>/dev/null || have+=("$b"); done
    [ "${#have[@]}" -gt 0 ] || { echo "$NAME: the VM's $repo has none of GitHub's commits given" >&2; exit 3; }
    "${G[@]}" -C "$d" rev-list --objects --disk-usage "refs/heads/$br" --not "${have[@]}" ;;
esac
