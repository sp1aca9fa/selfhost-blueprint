#!/usr/bin/env bash
# Claude's VM: clone the private repos with their read-only deploy keys (A75 plan section 7). Root, in the
# VM, as /usr/local/sbin/vm-setup-repos; the host runs it as `claude-vm setup-repos` once the owner has
# added each key guest-setup.sh printed. Safe to run again: a cloned repo is only checked.
# For each private repo in /etc/claude-vm/repos.conf: clone it (top-level or nested over its ssh name,
# a submodule through its parent), make every protected path, and prove a push is refused (GitHub's
# read-only message; any other failure is not proof). Then every submodule is checked out, git as claude has
# no credential store, and the settings are written again with the new repos' paths.
# Ends "repos: N public, N private cloned; push denied on all private (good)", or prints each failure
# (a repo whose key is not added yet gets its key and URL again) and "vm-setup-repos: FAIL: ...".
set -euo pipefail
NAME=vm-setup-repos
. "$(dirname "$(readlink -f "$0")")/guest-common.sh"
[ $# = 0 ] || { echo "usage: vm-setup-repos" >&2; exit 2; }
[ "$(id -u)" = 0 ] || fail "run as root"
cd / # ssh starts it in vmadmin's home, which claude cannot open: a find run as claude then ends with 1
trap 'rm -rf -- "$GTM"; linger' EXIT # it writes the units' binds drop-ins (a folder the G52 rules watch)
read_repos
# Every folder recorded at the last setup is as recorded, before any git runs (fix 2 item 3).
check_gitdirs
for x in .git-credentials .netrc .config/git/credentials; do [ ! -e "$H/$x" ] || fail "$CH/$x exists: no git credential may be in the VM"; done
[ -z "$(gitc - config --get-all credential.helper 2>/dev/null)" ] || fail "git as claude has a credential.helper"

# A stamp per private repo this script cloned (fix 1a item 5). Its git folder found without one was made by
# someone else (a session can write in ~/code): its config could run anything when git opens it as claude
# outside the sandbox (an sshCommand at the push check), so it is refused before any git runs in it.
CLONES="$R/var/lib/claude-vm/clones"
mkdir -p "$CLONES"
# All checked before git runs in any of them.
# A run cut short between a clone's rename and its stamp left .moving-<repo>, the inode of the git folder this script
# made: that folder gets its stamp now. Any other one is refused.
unstamped() { [ -e "$1" ] || [ -L "$1" ] || return 0; [ -f "$CLONES/${REPO[$i]}" ] && return 0
  [ ! -L "$1" ] && [ "$(cat "$CLONES/.moving-${REPO[$i]}" 2>/dev/null)" = "$(stat -c %i -- "$1")" ] && { printf '%s\n' "$1" >"$CLONES/${REPO[$i]}"; rm -f -- "$CLONES/.moving-${REPO[$i]}"; return 0; }
  fail "$1 exists but vm-setup-repos did not clone it (no stamp in $CLONES): move $2 away and run again"; }
for i in "${!REPO[@]}"; do
  [ "${KIND[$i]}" = private ] || continue
  d="$(repo_dir "$i")" m=""
  [ -z "${PARENT[$i]}" ] || m="$(submodule_name "$CODE/${PARENT[$i]}" "${SUB[$i]}")"
  if [ -n "$m" ]; then
    unstamped "$CODE/${PARENT[$i]}/.git/modules/$m" "$CODE/${PARENT[$i]}/.git/modules/$m"
    [ -f "$CLONES/${REPO[$i]}" ] || [ -z "$(ls -A "$d" 2>/dev/null)" ] ||
      fail "$d is not empty but vm-setup-repos did not clone it (no stamp in $CLONES): move its files away and run again"
  else
    unstamped "$d/.git" "$d"
  fi
done
# clone_new <index> <folder>: cloned as claude in a new folder of its own in ~/code (.new-<repo>.*), then renamed to
# <folder> (missing or empty) when complete, then stamped: a clone cut short never stands at <folder>, where a git
# folder without a stamp would stop every later run. What an earlier cut left is removed. Fails with OUT set.
clone_new() {
  local r="${REPO[$1]}" t
  OUT=""
  # an earlier run's note (its rename failed) must not vouch for a folder a session makes there later
  rm -f -- "$CLONES/.moving-$r" || fail "cannot remove $CLONES/.moving-$r"
  asc /usr/bin/find -P "$CODE" -mindepth 1 -maxdepth 1 -name ".new-$r.??????" -exec /bin/rm -rf -- {} + || fail "cannot remove an unfinished clone of $r in $CODE"
  t="$(asc /usr/bin/mktemp -d "$CODE/.new-$r.XXXXXX")" || fail "cannot make a folder in $CODE"
  if OUT="$(GT=1800 gitc "$2" clone --quiet "$(alias_url "$1")" "$t/c" 2>&1)"; then
    stat -c %i -- "$t/c/.git" >"$CLONES/.moving-$r" || fail "cannot write in $CLONES"
    asc /bin/mkdir -p -- "${2%/*}" && asc /bin/mv -T -- "$t/c" "$2" || fail "cannot move the new clone of $r to $2 (above)"
    printf '%s\n' "$2/.git" >"$CLONES/$r" || fail "cannot write in $CLONES"
    rm -f -- "$CLONES/.moving-$r"
    asc /bin/rm -rf -- "$t"
    return 0
  fi
  asc /bin/rm -rf -- "$t"
  return 1
}
# GitHub's own words when a read-only deploy key tries to push; any other failure proves nothing.
RO='ERROR: The key you are authenticating with has been marked as read only.'
# Submodule names and the ignored nested clones come from main's .gitmodules and .gitignore (fix 1a item 3).
for i in "${!REPO[@]}"; do
  [ "${KIND[$i]}" = public ] && [ -d "$CODE/${REPO[$i]}/.git" ] || continue
  same_as_main "$CODE/${REPO[$i]}"
done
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
    [ "$(gitc "$p" -C "$p" config --get "submodule.$m.url" 2>/dev/null)" = "$(alias_url "$i")" ] ||
      fail "${PARENT[$i]}'s submodule $m does not point at $(alias_url "$i"): run guest-setup.sh (claude-vm install) first"
    g="$p/.git/modules/$m"
    if [ ! -d "$g" ] || [ ! -f "$d/.git" ]; then
      out="$(GT=1800 gitc "$p" -C "$p" submodule update --init --quiet -- "${SUB[$i]}" 2>&1)" || { BAD+=("$i:${out##*$'\n'}"); continue; }
      CHANGED=1
      printf '%s\n' "$g" >"$CLONES/${REPO[$i]}"
      FRESH+=("$g")
    fi
    [ -f "$d/.git" ] || fail "$d/.git is not git's pointer file"
    ensure_gitdir "$g" 0
  else
    g="$d/.git"
    if [ ! -d "$g" ]; then
      # Inside a private parent: only once that one is cloned (a folder there now would block its clone for good)
      # and main ignores the path (guest-setup.sh could not look before the parent was here).
      p="${PARENT[$i]}"
      if [ -n "$p" ] && [ "$(repo_kind "$p")" = private ]; then
        [ -d "$CODE/$p/.git" ] || { BAD+=("$i:its parent $p is not cloned yet"); continue; }
        same_as_main "$CODE/$p"
        gitc "$CODE/$p" -C "$CODE/$p" check-ignore -q -- "${SUB[$i]}/" || { BAD+=("$i:$p does not ignore ${SUB[$i]}/, where repos.conf puts it"); continue; }
      fi
      [ ! -e "$d" ] || [ -z "$(ls -A "$d")" ] || fail "$d exists and is not a clone: move it away and run again"
      clone_new "$i" "$d" || { BAD+=("$i:${OUT##*$'\n'}"); continue; }
      CHANGED=1
      FRESH+=("$g")
    fi
    ensure_gitdir "$g" 1
    if [ -z "${PARENT[$i]}" ]; then
      ensure_tree "$d"
    fi
  fi
  # A read-only key: GitHub refuses the push when it opens. --dry-run sends nothing. On the checked git folder
  # by --git-dir (fix 2 item 3), never through a submodule's pointer file, which a session can rewrite.
  out="$(gitc "$g" --git-dir="$g" push --dry-run --porcelain origin HEAD:refs/heads/claude-vm-push-probe 2>&1)" &&
    fail "a push from ${REPO[$i]} was accepted: its deploy key has write access (untick 'Allow write access' on GitHub)"
  grep -qxF "$RO" <<<"$out" ||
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
  s="$(gitc "$CODE/${REPO[$i]}" -C "$CODE/${REPO[$i]}" submodule status)" || fail "git submodule status failed in ${REPO[$i]}"
  ! grep -q '^-' <<<"$s" || fail "${REPO[$i]} has a submodule not checked out: $(grep '^-' <<<"$s" | head -1)"
done
# vm-parity: the first pin of the base and rules copies once their repos are cloned (guest-setup.sh says how).
for k in base rules; do base_do "$k" first || echo "$NAME: WARN: the $k copy was not installed (above)"; done
write_settings
record_gitdirs
write_binds
gt_ok
echo "repos: $NPUB public, $NPRIV private cloned; push denied on all private (good)"
