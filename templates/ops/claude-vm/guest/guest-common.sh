# Sourced by guest-setup.sh and vm-setup-repos.sh in Claude's VM (A75 plan sections 3, 4, 6, 7). Root only.
# GUEST_ROOT (tests only) prefixes every path; refused without $GUEST_ROOT/.guest-test-root. Paths the
# guest's programs see (settings, units, trust) stay unprefixed: CH, not H.
R="${GUEST_ROOT:-}"
if [ -n "$R" ] && [ ! -e "$R/.guest-test-root" ]; then
  echo "$NAME: FAIL: GUEST_ROOT is set but $R/.guest-test-root is missing (never set it in the VM)"
  exit 1
fi
GLIB="$(dirname "$(readlink -f "${BASH_SOURCE[0]}")")"
CH=/home/claude H="$R/home/claude"
CODE="$H/code" ETC="$R/etc/claude-vm" CC="$R/etc/claude-code" OPT="$R/opt/claude-vm" STAMP="$R/var/lib/claude-vm/setup.sha"
REPOS_CONF="$ETC/repos.conf"
# The repos' .nvmrc and packageManager (tora-v2 and saku at GitHub main, 2026-12-03).
NODE_VERSION=24.22.1 PNPM_VERSION=12.10.1
NODEDIR="$CH/.nvm/versions/node/v$NODE_VERSION"
CHANGED=0

fail() { echo "$NAME: FAIL: $*"; exit 1; }
# As claude, outside the sandbox: no login shell and an empty environment (a session can write files a
# login shell would run); git without repo hooks or fsmonitor, and never asking for a password.
AS=(sudo -u claude -H /usr/bin/env -i "HOME=$CH" "PATH=$CH/.local/bin:$NODEDIR/bin:/usr/bin:/bin" LANG=C.UTF-8
  COREPACK_HOME=/opt/claude-vm/corepack GIT_TERMINAL_PROMPT=0)
asc() { "${AS[@]}" "$@"; }
gitc() { asc /usr/bin/git -c core.hooksPath=/dev/null -c core.fsmonitor=false "$@"; }
# put <file> <dest> <mode>: root's copy, installed when missing, different or of another mode.
put() {
  cmp -s "$1" "$2" && [ "$(stat -c %a "$2")" = "$3" ] && return 0
  CHANGED=1
  install -D -m "$3" "$1" "$2"
}
# fix <root|claude> <mode> <path>: owner and mode, changed only where they differ.
fix() {
  [ "$(stat -c '%U %a' "$3")" = "$1 $2" ] && return 0
  CHANGED=1
  chown "$1:$1" "$3"
  chmod "$2" "$3"
}

# repos.conf: "<owner/repo> public|private [<parent> <path>]". Fills SLUG REPO KIND PARENT SUB (one index
# per line). A public repo is top-level; a parent is a public repo listed above it.
read_repos() {
  local slug kind parent sub extra n=0 i ok
  SLUG=() REPO=() KIND=() PARENT=() SUB=()
  [ -r "$REPOS_CONF" ] || fail "cannot read $REPOS_CONF"
  while read -r slug kind parent sub extra; do
    n=$((n + 1))
    [ -n "$slug" ] && [ "${slug:0:1}" != "#" ] || continue
    [[ "$slug" =~ ^[A-Za-z0-9-]+/[A-Za-z0-9][A-Za-z0-9._-]{0,99}$ ]] && [[ "$slug" != *..* ]] && [ -z "$extra" ] &&
      { [ "$kind" = public ] || [ "$kind" = private ]; } || fail "$REPOS_CONF line $n is not '<owner/repo> public|private [<parent> <path>]'"
    if [ -n "$parent" ]; then
      [ "$kind" = private ] && [[ "$sub" =~ ^[A-Za-z0-9._-]+(/[A-Za-z0-9._-]+)*$ ]] && [[ "/$sub/" != */../* && "/$sub/" != */./* ]] ||
        fail "$REPOS_CONF line $n: only a private repo sits inside another, at a plain relative path"
      ok=0
      for i in "${!REPO[@]}"; do [ "${REPO[$i]}" = "$parent" ] && [ -z "${PARENT[$i]}" ] && [ "${KIND[$i]}" = public ] && ok=1; done
      [ "$ok" = 1 ] || fail "$REPOS_CONF line $n: parent '$parent' is not a public repo listed above"
    fi
    for i in "${!REPO[@]}"; do [ "${REPO[$i]}" != "${slug#*/}" ] || fail "$REPOS_CONF line $n: ${slug#*/} is listed twice"; done
    SLUG+=("$slug") REPO+=("${slug#*/}") KIND+=("$kind") PARENT+=("$parent") SUB+=("$sub")
  done <"$REPOS_CONF"
  [ "${#REPO[@]}" -gt 0 ] || fail "$REPOS_CONF lists no repo"
}
repo_dir() { if [ -z "${PARENT[$1]}" ]; then echo "$CODE/${REPO[$1]}"; else echo "$CODE/${PARENT[$1]}/${SUB[$1]}"; fi; }
# submodule_name <parent dir> <path>: the submodule's name in the parent's .gitmodules, or nothing.
submodule_name() {
  [ -f "$1/.gitmodules" ] || return 0
  gitc config -f "$1/.gitmodules" --get-regexp '^submodule\..*\.path$' | awk -v p="$2" '$2 == p { sub(/^submodule\./, "", $1); sub(/\.path$/, "", $1); print $1 }'
}
alias_url() { echo "gh-${REPO[$1]}:${SLUG[$1]}.git"; }
keys_url() { echo "https://github.com/${SLUG[$1]}/settings/keys/new"; }

# ensure_gitdir <git dir> <main: 1|0>: every path the settings deny exists before a session starts (a
# missing one is not protected, and the sandbox may leave a read-only mask file in its place):
# commondir naming the folder itself, packed-refs, hooks; in a main checkout's: main and origin/main as
# loose refs, origin/HEAD naming origin/main (C5: Claude Code's worktrees may start from it).
ensure_gitdir() {
  local g="$1" h
  [ -d "$g" ] || fail "$g is not a git folder"
  if [ ! -f "$g/commondir" ]; then CHANGED=1; printf '.\n' >"$g/commondir"; fi
  [ "$(cat "$g/commondir")" = "." ] || fail "$g/commondir names '$(head -c 200 "$g/commondir")', not the folder itself: someone planted it (remove that clone and run setup again)"
  [ -e "$g/packed-refs" ] || { CHANGED=1; : >"$g/packed-refs"; }
  [ -d "$g/hooks" ] || { CHANGED=1; mkdir "$g/hooks"; }
  if [ "$2" = 1 ] && [ ! -f "$g/refs/heads/main" ]; then
    h="$(gitc --git-dir="$g" rev-parse --verify --quiet refs/heads/main)" || fail "$g has no main branch"
    CHANGED=1
    mkdir -p "$g/refs/heads"
    printf '%s\n' "$h" >"$g/refs/heads/main"
  fi
  if [ "$2" = 1 ]; then
    [ -d "$g/refs/remotes/origin" ] || { CHANGED=1; asc /bin/mkdir -p "$g/refs/remotes/origin"; }
    if [ ! -f "$g/refs/remotes/origin/main" ]; then
      h="$(gitc --git-dir="$g" rev-parse --verify --quiet refs/remotes/origin/main)" || fail "$g has no origin/main (run claude-vm sync)"
      CHANGED=1
      printf '%s\n' "$h" >"$g/refs/remotes/origin/main"
    fi
    [ -e "$g/refs/remotes/origin/HEAD" ] || { CHANGED=1; printf 'ref: refs/remotes/origin/main\n' >"$g/refs/remotes/origin/HEAD"; }
    [ "$(cat "$g/refs/remotes/origin/HEAD")" = "ref: refs/remotes/origin/main" ] ||
      fail "$g/refs/remotes/origin/HEAD names '$(head -c 200 "$g/refs/remotes/origin/HEAD")', not origin/main: someone planted it (remove that clone and run setup again)"
  fi
  for h in commondir packed-refs hooks refs/heads/main refs/remotes/origin/main refs/remotes/origin/HEAD; do
    [ ! -e "$g/$h" ] || fix claude "$(stat -c %a "$g/$h")" "$g/$h"
  done
}

# The managed and phone settings, with the exact paths that exist now (vm-settings.py says why).
write_settings() {
  local t
  t="$(mktemp -d)"
  python3 -I "$GLIB/vm-settings.py" "$GLIB/managed-settings.json" "$GLIB/phone-settings.json" "$H" "$REPOS_CONF" "$t/m.json" "$t/p.json" ||
    { rm -rf "$t"; fail "the settings were not generated (vm-settings.py): no session unit may start"; }
  put "$t/m.json" "$CC/managed-settings.json" 644
  put "$t/p.json" "$CC/phone-settings.json" 644
  rm -rf "$t"
}
