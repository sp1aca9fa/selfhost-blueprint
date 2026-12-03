#!/usr/bin/env bash
# Claude's VM: clone the private repos with their read-only deploy keys (A75 plan section 7). Root, in the
# VM, as /usr/local/sbin/vm-setup-repos; the host runs it as `claude-vm setup-repos` once the owner has
# added each key guest-setup.sh printed. Safe to run again: a cloned repo is only checked.
# For each private repo in /etc/claude-vm/repos.conf: clone it (top-level or nested over its ssh name,
# a submodule through its parent), make every protected path, and prove a push is refused (a refusal
# GitHub states; any other failure is not proof). Then every submodule is checked out, git as claude has
# no credential store, and the settings are written again with the new repos' paths.
# Ends "repos: N public, N private cloned; push denied on all private (good)", or prints each failure
# (a repo whose key is not added yet gets its key and URL again) and "vm-setup-repos: FAIL: ...".
set -euo pipefail
NAME=vm-setup-repos
. "$(dirname "$(readlink -f "$0")")/guest-common.sh"
[ $# = 0 ] || { echo "usage: vm-setup-repos" >&2; exit 2; }
[ "$(id -u)" = 0 ] || fail "run as root"
read_repos
for x in .git-credentials .netrc .config/git/credentials; do [ ! -e "$H/$x" ] || fail "$CH/$x exists: no git credential may be in the VM"; done
[ -z "$(gitc config --get-all credential.helper 2>/dev/null)" ] || fail "git as claude has a credential.helper"

NPUB=0 NPRIV=0 BAD=()
for i in "${!REPO[@]}"; do
  if [ "${KIND[$i]}" = public ]; then
    [ -d "$CODE/${REPO[$i]}/.git" ] || fail "${REPO[$i]} is not cloned: run guest-setup.sh (claude-vm install) first"
    NPUB=$((NPUB + 1))
    continue
  fi
  [ -f "$H/.ssh/deploy-${REPO[$i]}" ] || fail "no deploy key for ${REPO[$i]}: run guest-setup.sh (claude-vm install) first"
  d="$(repo_dir "$i")" m=""
  [ -z "${PARENT[$i]}" ] || m="$(submodule_name "$CODE/${PARENT[$i]}" "${SUB[$i]}")"
  if [ -n "$m" ]; then
    p="$CODE/${PARENT[$i]}"
    [ "$(gitc -C "$p" config --get "submodule.$m.url" 2>/dev/null)" = "$(alias_url "$i")" ] ||
      fail "${PARENT[$i]}'s submodule $m does not point at $(alias_url "$i"): run guest-setup.sh (claude-vm install) first"
    g="$p/.git/modules/$m"
    if [ ! -d "$g" ] || [ ! -f "$d/.git" ]; then
      out="$(gitc -C "$p" submodule update --init --quiet -- "${SUB[$i]}" 2>&1)" || { BAD+=("$i:${out##*$'\n'}"); continue; }
      CHANGED=1
    fi
    [ -f "$d/.git" ] || fail "$d/.git is not git's pointer file"
    ensure_gitdir "$g" 0
  else
    g="$d/.git"
    if [ ! -d "$g" ]; then
      [ ! -e "$d" ] || [ -z "$(ls -A "$d")" ] || fail "$d exists and is not a clone: move it away and run again"
      out="$(gitc clone --quiet "$(alias_url "$i")" "$d" 2>&1)" || { BAD+=("$i:${out##*$'\n'}"); continue; }
      CHANGED=1
    fi
    ensure_gitdir "$g" 1
    if [ -z "${PARENT[$i]}" ]; then
      for x in hooks agents commands skills; do [ -e "$d/.claude/$x" ] || { CHANGED=1; asc /bin/mkdir -p "$d/.claude/$x"; }; done
    fi
  fi
  # A read-only key: GitHub refuses the push when it opens. --dry-run sends nothing.
  out="$(gitc -C "$d" push --dry-run --porcelain origin HEAD:refs/heads/claude-vm-push-probe 2>&1)" &&
    fail "a push from ${REPO[$i]} was accepted: its deploy key has write access (untick 'Allow write access' on GitHub)"
  grep -qiE 'read[ -]only|denied|not allowed|forbidden' <<<"$out" ||
    fail "the push check of ${REPO[$i]} failed without a refusal, so nothing is proven: $(tail -1 <<<"$out")"
  NPRIV=$((NPRIV + 1))
done
for i in "${!BAD[@]}"; do
  j="${BAD[$i]%%:*}"
  echo "${REPO[$j]}: not cloned (${BAD[$i]#*:})"
  echo "  deploy key for ${REPO[$j]}: $(cut -d' ' -f1,2 "$H/.ssh/deploy-${REPO[$j]}.pub")  add at $(keys_url "$j")"
done
[ "${#BAD[@]}" = 0 ] || fail "${#BAD[@]} private repos not cloned (add each key above, read-only, then run again)"
for i in "${!REPO[@]}"; do
  [ "${KIND[$i]}" = public ] && [ -f "$CODE/${REPO[$i]}/.gitmodules" ] || continue
  s="$(gitc -C "$CODE/${REPO[$i]}" submodule status)" || fail "git submodule status failed in ${REPO[$i]}"
  ! grep -q '^-' <<<"$s" || fail "${REPO[$i]} has a submodule not checked out: $(grep '^-' <<<"$s" | head -1)"
done
write_settings
echo "repos: $NPUB public, $NPRIV private cloned; push denied on all private (good)"
