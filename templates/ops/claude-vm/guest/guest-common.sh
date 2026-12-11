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
GITDIRS="$R/var/lib/claude-vm/gitdirs" FRESH=()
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
# G52 fix 2 (triage 2 item 4): each command under a shell that lives 1 s past it. The guard's stream walks a
# watched act's parents 1-5 ms after it and climbs only one level past a gone process: a short command whose
# sudo is gone too leaves no live parent, so root's act as claude would be judged as no one's (a false trip).
# Its exit code is kept. A long-lived one killed by its pid (a listener) runs as "${AS[@]}" instead.
asc() { "${AS[@]}" /bin/sh -c '"$@"; s=$?; sleep 1; exit $s' _ "$@"; }
# gc and maintenance off: packing would empty the loose refs the sandbox denies (fix 1a item 12).
# Root's scripts run the package's git: /usr/bin/git.distrib once guest-setup diverted it for the wrapper (fix
# 1b item 25), /usr/bin/git before. A path only root can write: no session can plant it.
realgit() { GITREAL=/usr/bin/git; [ ! -x /usr/bin/git.distrib ] || GITREAL=/usr/bin/git.distrib; }
realgit
# gitc <repo folder|-> <git args...> (W98, plan section 4): a FIFO (or a lock) a session plants in a repo would
# block root's git for good, so git runs under `timeout -k 5 ${GT:-300}` (clones and submodule update pass
# GT=1800). On a timeout one line names the repo and the repo is marked for this run (a file in GTM, shared
# with subshells): every later gitc there returns 124 at once, so a planted file costs one timeout per repo per
# run (R8). "-": no repo to mark. GIT_COMMON_DIR names the repo's own git folder (<folder>/.git, or the
# folder itself when it is one), so a commondir a session planted there is never read (A84). 137: killed after the grace -k gives, a timeout too.
GTM="$(mktemp -d)" || fail "cannot make a temp folder"
trap 'rm -rf -- "$GTM"' EXIT
exec {GTERR}>&2
gitc() {
  local k="${1%/}" s=0 cd=(); k="${k%/.git}"; shift
  [ "$k" = - ] || ! grep -qxF -- "$k" "$GTM/timed-out" 2>/dev/null || return 124
  # Not for a clone: its new repo is elsewhere (vm-loadtest marks the source), and would write into this one.
  if [[ " $* " == *" clone "* ]]; then :
  elif [ "$k" != - ] && [ -d "$k/.git" ] && [ ! -L "$k/.git" ]; then cd=("GIT_COMMON_DIR=$k/.git")
  elif [ "$k" != - ] && [ -f "$k/HEAD" ] && [ -d "$k/objects" ] && [ ! -L "$k" ]; then cd=("GIT_COMMON_DIR=$k"); fi
  local AS=("${AS[@]}" ${cd[@]+"${cd[@]}"})  # asc runs it with this AS (bash's dynamic scope)
  asc /usr/bin/timeout -k 5 "${GT:-300}" "$GITREAL" -c core.hooksPath=/dev/null -c core.fsmonitor=false -c gc.auto=0 -c maintenance.auto=false "$@" || s=$?
  [ "$s" = 124 ] || [ "$s" = 137 ] || return "$s"
  [ "$k" = - ] || printf '%s\n' "$k" >>"$GTM/timed-out"
  echo "$NAME: git timed out after ${GT:-300} s in ${k#"$R"} (a FIFO or lock planted?)" >&"$GTERR"
  return 124
}
# rdf <path> [max bytes] (W98): root's read of a file a session can write. The last part is opened
# O_NOFOLLOW|O_NONBLOCK|O_NOCTTY and checked on the open file (a swap after a check cannot win): a link or a
# missing file exits 1, anything but a plain file (a FIFO, a socket) 3, a file over the cap (16 MiB by
# default) 4, each with its line on stderr; nothing is cut short or waited on.
rdf() {
  python3 -I -c '
import os, stat, sys
p, cap = sys.argv[1], int(sys.argv[2])
try:
    f = os.open(p, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK | os.O_NOCTTY | os.O_CLOEXEC)
except OSError as e:
    sys.exit(f"{p}: {e.strerror}")
if not stat.S_ISREG(os.fstat(f).st_mode):
    print(f"{p} is not a plain file (a FIFO or socket planted?)", file=sys.stderr)
    sys.exit(3)
d = b""
while len(d) <= cap:
    b = os.read(f, 1 << 20)
    if not b:
        break
    d += b
if len(d) > cap:
    print(f"{p} is over {cap // 1048576} MiB", file=sys.stderr)
    sys.exit(4)
sys.stdout.buffer.write(d)
' "$1" "${2:-16777216}"
}
# plain <path>: a plain file, not a link (what root may read with rdf or write in); else the reason.
plain() { [ -f "$1" ] && [ ! -L "$1" ] || { echo "$1 is not a plain file (a FIFO or socket planted?)"; return 1; }; }
# put <file> <dest> <mode>: root's copy, installed when missing, different or of another mode.
put() {
  cmp -s "$1" "$2" && [ "$(stat -c %a "$2")" = "$3" ] && return 0
  CHANGED=1
  install -D -m "$3" "$1" "$2"
}
# fix <root|claude> <mode> <path>: owner and mode, changed only where they differ. Many paths are in folders
# claude owns, so a session could swap one for a link between the check and the change, and root's chown or
# chmod would follow it (the phone fix race, closed in fix 1b): the path is opened component by component
# from $R with O_NOFOLLOW (a link anywhere below $R is refused), only a plain file or a folder is taken, and
# chown and chmod act on that open file through /proc/self/fd, never on the name again.
fix() {
  [ ! -L "$3" ] && [ "$(stat -c '%U %a' "$3")" = "$1 $2" ] && return 0
  CHANGED=1
  python3 -I -c '
import os, stat, subprocess, sys
top, path, who, mode = sys.argv[1:]
rel = os.path.relpath(path, top)
if rel.startswith("..") or os.path.isabs(rel) or rel == ".":
    sys.exit(f"{path} is not under {top}")
flags = os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK | os.O_NOCTTY | os.O_CLOEXEC
fd = os.open(top, os.O_RDONLY | os.O_DIRECTORY | os.O_CLOEXEC)
parts = rel.split("/")
try:
    for c in parts[:-1]:
        n = os.open(c, flags | os.O_DIRECTORY, dir_fd=fd)
        os.close(fd)
        fd = n
    f = os.open(parts[-1], flags, dir_fd=fd)
except OSError as e:
    sys.exit(f"{path}: {e.strerror} (a link on the way?)")
m = os.fstat(f).st_mode
if not (stat.S_ISREG(m) or stat.S_ISDIR(m)):
    sys.exit(f"{path} is not a plain file or a folder")
if subprocess.run(["chown", f"{who}:{who}", f"/proc/self/fd/{f}"], pass_fds=[f]).returncode != 0:
    sys.exit(f"chown {who} {path} failed")
os.fchmod(f, int(mode, 8))
' "${R:-/}" "$3" "$1" "$2" || fail "cannot set $1 $2 on ${3#"$R"} (above): nothing followed"
}

# repos.conf: "<owner/repo> public|private [<parent> <path> [<submodule name>]]". Fills SLUG REPO KIND PARENT
# SUB MOD (one index per line). A public repo is top-level; a parent is a public repo listed above it.
read_repos() {
  local slug kind parent sub mod extra n=0 i ok
  SLUG=() REPO=() KIND=() PARENT=() SUB=() MOD=()
  [ -r "$REPOS_CONF" ] || fail "cannot read $REPOS_CONF"
  while read -r slug kind parent sub mod extra; do
    n=$((n + 1))
    [ -n "$slug" ] && [ "${slug:0:1}" != "#" ] || continue
    [[ "$slug" =~ ^[A-Za-z0-9-]+/[A-Za-z0-9][A-Za-z0-9._-]{0,99}$ ]] && [[ "$slug" != *..* ]] && [ -z "$extra" ] &&
      { [ "$kind" = public ] || [ "$kind" = private ]; } || fail "$REPOS_CONF line $n is not '<owner/repo> public|private [<parent> <path> [<submodule name>]]'"
    [ -z "$mod" ] || { [ -n "$sub" ] && [[ "$mod" =~ ^[A-Za-z0-9._-]+$ ]] && [ "$mod" != . ] && [ "$mod" != .. ]; } ||
      fail "$REPOS_CONF line $n: submodule name '$mod' is not plain"
    if [ -n "$parent" ]; then
      [ "$kind" = private ] && [[ "$sub" =~ ^[A-Za-z0-9._-]+(/[A-Za-z0-9._-]+)*$ ]] && [[ "/$sub/" != */../* && "/$sub/" != */./* ]] ||
        fail "$REPOS_CONF line $n: only a private repo sits inside another, at a plain relative path"
      ok=0
      for i in "${!REPO[@]}"; do [ "${REPO[$i]}" = "$parent" ] && [ -z "${PARENT[$i]}" ] && [ "${KIND[$i]}" = public ] && ok=1; done
      [ "$ok" = 1 ] || fail "$REPOS_CONF line $n: parent '$parent' is not a public repo listed above"
    fi
    for i in "${!REPO[@]}"; do [ "${REPO[$i]}" != "${slug#*/}" ] || fail "$REPOS_CONF line $n: ${slug#*/} is listed twice"; done
    SLUG+=("$slug") REPO+=("${slug#*/}") KIND+=("$kind") PARENT+=("$parent") SUB+=("$sub") MOD+=("$mod")
  done <"$REPOS_CONF"
  [ "${#REPO[@]}" -gt 0 ] || fail "$REPOS_CONF lists no repo"
}
repo_dir() { if [ -z "${PARENT[$1]}" ]; then echo "$CODE/${REPO[$1]}"; else echo "$CODE/${PARENT[$1]}/${SUB[$1]}"; fi; }
# Submodules come from main's .gitmodules, never the working tree's, which a session can edit (fix 1a item 3).
# main_has <repo dir> <file>: main holds that file. A git timeout is no answer: FAIL (W98 fix 1 item 3).
main_has() { local s=0; gitc "$1" --git-dir="$1/.git" --no-replace-objects cat-file -e "refs/heads/main:$2" 2>/dev/null || s=$?; [ "$s" != 124 ] || fail "git timed out reading main in $1"; return "$s"; }
# gt_ok: no git timed out this run (W98 fix 1 item 3): a timeout read as "absent" anywhere must not end in OK.
gt_ok() { [ ! -s "$GTM/timed-out" ] || fail "git timed out in: $(paste -sd, "$GTM/timed-out")"; }
# main_modules <repo dir> <git config args...>: git config on main's .gitmodules.
main_modules() { local d="$1"; shift; gitc "$d" --git-dir="$d/.git" --no-replace-objects config --blob refs/heads/main:.gitmodules "$@"; }
# same_as_main <repo dir>: its working .gitmodules and .gitignore are main's (both absent counts), or it fails.
same_as_main() {
  local x
  for x in .gitmodules .gitignore; do
    { [ ! -e "$1/$x" ] && [ ! -L "$1/$x" ]; } || [ -d "$1/$x" ] || plain "$1/$x" >/dev/null || fail "$(plain "$1/$x")"
    if main_has "$1" "$x"; then
      plain "$1/$x" >/dev/null &&
        cmp -s <(gitc "$1" --git-dir="$1/.git" --no-replace-objects cat-file blob "refs/heads/main:$x") <(rdf "$1/$x")
    else
      [ ! -e "$1/$x" ] && [ ! -L "$1/$x" ]
    fi || fail "$1/$x differs from main's: commit it or put main's back (git -C $1 checkout main -- $x)"
  done
}
# submodule_name <parent dir> <path>: the submodule's name in repos.conf (its fifth field), or nothing (a
# nested clone the parent ignores). Never read from the parent's git objects, which a session can rewrite
# (fix 3 item 3); guest-setup checks main's .gitmodules agrees. Needs read_repos.
submodule_name() {
  local i
  for i in "${!REPO[@]}"; do
    [ -n "${PARENT[$i]}" ] && [ "$CODE/${PARENT[$i]}" = "$1" ] && [ "${SUB[$i]}" = "$2" ] && { echo "${MOD[$i]}"; return 0; }
  done
}
alias_url() { echo "gh-${REPO[$1]}:${SLUG[$1]}.git"; }
keys_url() { echo "https://github.com/${SLUG[$1]}/settings/keys/new"; }

# ensure_gitdir <git dir> <main: 1|0>: every path the settings deny exists before a session starts (a
# missing one is not protected, and the sandbox may leave a read-only mask file in its place):
# packed-refs, hooks; in a main checkout's: main and origin/main as loose refs, origin/HEAD naming
# origin/main (C5: Claude Code's worktrees may start from it). No commondir (A84): Claude Code makes no
# worktree from a git folder holding one; the "." an earlier setup wrote is removed, any other refused.
ensure_gitdir() {
  local g="$1" h l
  [ -d "$g" ] && [ ! -L "$g" ] || fail "$g is not a git folder"
  # No link anywhere near the paths written here (fix 1a item 4): root would write through one, and a
  # session can plant one (a dangling refs/heads/main pointing at /etc/nologin). The writes run as claude too.
  l="$(find "$g" -maxdepth 4 -type l -print -quit)"
  [ -z "$l" ] || fail "$g holds a link ($l): someone planted it (remove that clone and run setup again)"
  # W98: "missing" is neither there nor a link; a FIFO or socket there FAILs before any write or read (both block).
  for h in commondir packed-refs refs/heads/main refs/remotes/origin/main refs/remotes/origin/HEAD; do
    [ ! -e "$g/$h" ] || [ -d "$g/$h" ] || plain "$g/$h" >/dev/null || fail "$(plain "$g/$h"): remove that clone and run setup again"
  done
  if [ -e "$g/commondir" ]; then
    h="$(rdf "$g/commondir" 2>&1)" || fail "$h"
    [ "$h" = "." ] || fail "$g/commondir names '${h:0:200}', not the folder itself: someone planted it (remove that clone and run setup again)"
    CHANGED=1; asc /bin/rm -f -- "$g/commondir"
  fi
  [ -e "$g/packed-refs" ] || { CHANGED=1; asc /bin/sh -c ': >"$1"' _ "$g/packed-refs"; }
  [ -d "$g/hooks" ] || { CHANGED=1; asc /bin/mkdir "$g/hooks"; }
  if [ "$2" = 1 ] && [ ! -e "$g/refs/heads/main" ]; then
    h="$(gitc "$g" --git-dir="$g" rev-parse --verify --quiet refs/heads/main)" || fail "$g has no main branch"
    CHANGED=1
    asc /bin/mkdir -p "$g/refs/heads"
    asc /bin/sh -c 'printf "%s\n" "$2" >"$1"' _ "$g/refs/heads/main" "$h"
  fi
  if [ "$2" = 1 ]; then
    [ -d "$g/refs/remotes/origin" ] || { CHANGED=1; asc /bin/mkdir -p "$g/refs/remotes/origin"; }
    if [ ! -e "$g/refs/remotes/origin/main" ]; then
      h="$(gitc "$g" --git-dir="$g" rev-parse --verify --quiet refs/remotes/origin/main)" || fail "$g has no origin/main (run claude-vm sync)"
      CHANGED=1
      asc /bin/sh -c 'printf "%s\n" "$2" >"$1"' _ "$g/refs/remotes/origin/main" "$h"
    fi
    [ -e "$g/refs/remotes/origin/HEAD" ] || { CHANGED=1; asc /bin/sh -c 'printf "ref: refs/remotes/origin/main\n" >"$1"' _ "$g/refs/remotes/origin/HEAD"; }
    h="$(rdf "$g/refs/remotes/origin/HEAD" 2>&1)" || fail "$h"
    [ "$h" = "ref: refs/remotes/origin/main" ] ||
      fail "$g/refs/remotes/origin/HEAD names '${h:0:200}', not origin/main: someone planted it (remove that clone and run setup again)"
  fi
  for h in packed-refs hooks refs/heads/main refs/remotes/origin/main refs/remotes/origin/HEAD; do
    [ ! -e "$g/$h" ] || fix claude "$(stat -c %a "$g/$h")" "$g/$h"
  done
}

# ensure_tree <main checkout>: every project settings path vm-settings.py denies (TREE_DENY) exists, made by
# claude (empty folders; {} in the files, which these repos do not track): one that is missing is not denied,
# and a session could create it with an env that code outside the sandbox uses (fix 1a item 2).
ensure_tree() {
  local x
  [ ! -L "$1/.claude" ] || fail "$1/.claude is a link"
  for x in hooks agents commands skills; do
    [ -e "$1/.claude/$x" ] || [ -L "$1/.claude/$x" ] || { CHANGED=1; asc /bin/mkdir -p "$1/.claude/$x"; }
  done
  # W98: a FIFO or socket at info/exclude FAILs before the read or the append (both would block)
  [ ! -e "$1/.git/info/exclude" ] || plain "$1/.git/info/exclude" >/dev/null || fail "$(plain "$1/.git/info/exclude")"
  for x in .claude/settings.json .claude/settings.local.json .mcp.json; do
    [ -e "$1/$x" ] || [ -L "$1/$x" ] || { CHANGED=1; asc /bin/sh -c 'printf "{}\n" >"$1"' _ "$1/$x"; }
    # kept out of git status, so `git status` in the checkout stays clean (info/exclude hides no tracked file)
    grep -qxF "/$x" <(rdf "$1/.git/info/exclude" 2>/dev/null) ||
      { CHANGED=1; asc /bin/mkdir -p "$1/.git/info"; asc /bin/sh -c 'printf "%s\n" "$2" >>"$1"' _ "$1/.git/info/exclude" "/$x"; }
  done
}

# record_gitdirs: the git wrapper's list (git-wrapper.sh, fix 1a item 1), "<inode> TAB git|tree TAB <path>":
# the git folder of each repo cloned (a submodule's: <parent>/.git/modules/<name>) and each main checkout's
# .claude (a top-level repo's: sessions start there). A path listed before keeps its inode: another one means the folder was moved or replaced since
# (a session's `mv .git; mkdir .git`), and setup stops rather than trust it. A clone this run made
# (FRESH, its git folder) gets its new inode.
record_gitdirs() {
  local i d g p k ino old t
  t="$(mktemp)"
  for i in "${!REPO[@]}"; do
    d="$(repo_dir "$i")"
    if [ -n "${MOD[$i]}" ]; then g="$CODE/${PARENT[$i]}/.git/modules/${MOD[$i]}"
    else g="$d/.git"; fi
    for k in git tree; do
      p="$g"
      if [ "$k" = tree ]; then [ -z "${PARENT[$i]}" ] || continue; p="$d/.claude"; fi
      [ -e "$p" ] || [ -L "$p" ] || continue
      [ -d "$p" ] && [ ! -L "$p" ] || { rm -f "$t"; fail "$p is not a folder (a link?): someone planted it"; }
      ino="$(stat -c %i -- "$p")"
      old=""
      [ ! -f "$GITDIRS" ] || old="$(awk -F '\t' -v p="$p" '$3 == p { print $1 }' "$GITDIRS" | tail -1)"
      if [ -n "$old" ] && [ "$old" != "$ino" ] && ! printf '%s\n' "${FRESH[@]}" | grep -qxF -- "$g"; then
        rm -f "$t"
        fail "$p is not the folder recorded at setup (inode $old, now $ino): a session may have moved it and made another. Check it; if you did it yourself, run sudo claude-vm forget-gitdir ${REPO[$i]}, then claude-vm setup-repos"
      fi
      printf '%s\t%s\t%s\n' "$ino" "$k" "$p" >>"$t"
    done
  done
  cmp -s "$t" "$GITDIRS" || CHANGED=1 GD_CHANGED=1
  install -D -m 644 "$t" "$GITDIRS"
  rm -f "$t"
}

# gitdir_repo <path>: the repo in repos.conf whose recorded folder <path> is (its git folder, a submodule's
# under its parent's .git/modules, or a top-level repo's .claude), or nothing. A submodule's name comes from
# repos.conf.
gitdir_repo() {
  local i d
  for i in "${!REPO[@]}"; do
    d="$(repo_dir "$i")"
    if [ "$1" = "$d/.git" ] || { [ -z "${PARENT[$i]}" ] && [ "$1" = "$d/.claude" ]; }; then echo "${REPO[$i]}"; return 0; fi
    if [ -n "${PARENT[$i]}" ] && [ "${1%/*}" = "$CODE/${PARENT[$i]}/.git/modules" ] &&
      [ "$(submodule_name "$CODE/${PARENT[$i]}" "${SUB[$i]}")" = "${1##*/}" ]; then echo "${REPO[$i]}"; return 0; fi
  done
}
# check_gitdirs (fix 2 item 3): before any git runs in a repo, every folder the list records for a repo in
# repos.conf is still there, a folder (not a link), with its recorded inode. Read-only, no git: a git folder
# moved and replaced after the last setup (a submodule's under .git/modules, a nested clone's .git) would
# otherwise have its config (core.sshCommand at the push check, fsmonitor) run as claude before
# record_gitdirs compares. A missing one is refused too: a submodule whose folder is gone is checked out again
# through its pointer file, which a session may have rewritten. Lines of a repo no longer in repos.conf are
# skipped (no setup git runs there; record_gitdirs drops them). Needs read_repos.
check_gitdirs() {
  local ino kind p bad=() why=() x j r
  [ -f "$GITDIRS" ] || return 0
  [ ! -L "$GITDIRS" ] || fail "$GITDIRS is a link"
  while IFS=$'\t' read -r ino kind p; do
    [ -n "$p" ] || continue
    case "$p" in "$CODE"/*) ;; *) continue ;; esac
    x=""
    for j in "${!REPO[@]}"; do
      case "$p" in "$CODE/${REPO[$j]}/"* | "$CODE/${PARENT[$j]:-/}/"*) x=1 ;; esac
    done
    [ -n "$x" ] || continue
    if [ ! -e "$p" ] && [ ! -L "$p" ]; then bad+=("$p") why+=("$p, recorded at setup, is missing: a session may have moved it")
    elif [ -L "$p" ] || [ ! -d "$p" ]; then bad+=("$p") why+=("$p is not a folder (a link?): someone planted it")
    elif [ "$(stat -c %i -- "$p")" != "$ino" ]; then bad+=("$p") why+=("$p is not the folder recorded at setup (inode $ino, now $(stat -c %i -- "$p")): a session may have moved it and made another")
    fi
  done <"$GITDIRS"
  [ "${#bad[@]}" -gt 0 ] || return 0
  # A folder named directly first; a submodule's only when every other recorded folder (its parent's .git
  # with them) is as recorded, so gitdir_repo's git reads a checked folder.
  j=0
  for x in "${!bad[@]}"; do case "${bad[$x]}" in */.git/modules/*) ;; *) j="$x"; break ;; esac; done
  r="$(gitdir_repo "${bad[$j]}")"
  if [ -n "$r" ]; then
    fail "${why[$j]}. Check it; if you did it yourself, run sudo claude-vm forget-gitdir $r, then claude-vm setup-repos"
  fi
  fail "${why[$j]}. Check it; if you did it yourself, remove its line from $GITDIRS and run again"
}

# bind_paths (fix 2 item 2): the folders the session units bind on themselves, from the git wrapper's list:
# each recorded folder under $CODE (a git folder, a submodule's under .git/modules, a nested clone's .git, a
# .claude) and each folder between its checkout and it. A mount point cannot be renamed (EBUSY) but its parent
# can (tora-v2/.git/modules moved takes collectors along), hence the folders between. The checkout itself is
# not bound: renaming it needs a write in $CODE, which the sandbox does not allow. Guest paths, sorted, one a
# line. Run bind_check first (bind_paths runs in a pipe: a fail there would not stop the caller).
bind_paths() {
  local ino kind p rest q c parts
  [ -f "$GITDIRS" ] || return 0
  while IFS=$'\t' read -r ino kind p; do
    case "$p" in "$CODE"/*/*) ;; *) continue ;; esac
    rest="${p#"$CODE"/}"
    q="$CODE/${rest%%/*}"
    IFS=/ read -ra parts <<<"${rest#*/}"
    for c in "${parts[@]}"; do q="$q/$c"; echo "${q#"$R"}"; done
  done <"$GITDIRS" | sort -u
}
# bind_check: every recorded path under $CODE has only A-Za-z0-9._/- (systemd would split or unquote others).
bind_check() {
  local ino kind p
  [ -f "$GITDIRS" ] || return 0
  while IFS=$'\t' read -r ino kind p; do
    case "$p" in "$CODE"/*) [[ "$p" =~ ^[A-Za-z0-9._/-]+$ ]] || fail "$p cannot be bound by systemd (a character outside A-Za-z0-9._/-)" ;; esac
  done <"$GITDIRS"
}
# binds_conf: the drop-in both session templates get (claude-rc@ and claude-tmux@, every instance: a session
# in one repo cannot rename another's folders either). "-": no error for a folder not there.
binds_conf() {
  local p l
  l="$(bind_paths)"
  echo "# Written by guest setup and claude-vm setup-repos from /var/lib/claude-vm/gitdirs (fix 2 item 2): do not edit."
  echo "[Service]"
  while read -r p; do [ -z "$p" ] || echo "BindPaths=-$p"; done <<<"$l"
}
BINDS_DROPIN=claude-vm-binds.conf
# write_binds: binds_conf installed for both templates, after record_gitdirs. A bind is made when a unit
# starts: when the drop-in or the list changed (a folder recorded anew), systemd reloads and the running
# session units restart (a phone session in progress ends).
write_binds() {
  local t u c0 ch=0
  bind_check
  t="$(mktemp)"
  binds_conf >"$t"
  for u in claude-rc@ claude-tmux@; do
    c0="$CHANGED"; CHANGED=0
    put "$t" "$R/etc/systemd/system/$u.service.d/$BINDS_DROPIN" 644
    [ "$CHANGED" = 0 ] || ch=1
    CHANGED=$((c0 | CHANGED))
  done
  rm -f "$t"
  [ "$ch" = 1 ] || [ "${GD_CHANGED:-0}" = 1 ] || return 0
  systemctl daemon-reload
  systemctl try-restart 'claude-rc@*.service' 'claude-tmux@*.service'
  echo "the session units' bound folders changed: systemd reloaded, running claude-rc@ and claude-tmux@ units restarted"
}

# audit_guarded (W109 review 2): true when a dpkg purge could trip the guard: the G52 rules loaded (a g52- key in
# auditctl -l: the watches, not the lock, make a trip), audit locked (enabled 2), or either state unreadable (fail
# closed). A VM's first setup loads its rules only after its purge, so there it is false. guest-setup and vm-verify
# both use it, so verify names the fix that will work.
# W112: -l's stdout is read; on a non-zero exit, stdout and stderr together (fix round 1: a warning on stderr
# beside an exit 0 is not part of the listing). It is named unguarded only in two known shapes: exactly
# `No rules` (auditctl's text for none loaded, whatever its exit code or stream), or exit 0 with every line a rule
# (`-a ...` or `-w ...`) and none with a g52- key. Empty output, an error text, `No rules` with more, or a line
# that is not a rule are guarded (fail closed): a purge there could trip the guard.
audit_guarded() {
  local s l rc=0
  s="$(auditctl -s 2>/dev/null)" || return 0
  grep -qx 'enabled [01]' <<<"$s" || return 0
  l="$(auditctl -l 2>/dev/null)" || { rc=$?; l="$(auditctl -l 2>&1)" || true; }
  [ "$l" != "No rules" ] || return 1
  [ "$rc" = 0 ] && [ -n "$l" ] && ! grep -qvE -- '^-[aw] ' <<<"$l" && ! grep -qE -- '(-k |key=)g52-' <<<"$l" && return 1
  return 0
}

# settings_args: vm-settings.py's options from $ETC/sandbox.conf (G51: SANDBOX_ALLOW_GITHUB, from setup.env).
settings_args() {
  case "$(cat "$ETC/sandbox.conf" 2>/dev/null)" in
    SANDBOX_ALLOW_GITHUB=no) SARGS=() ;;
    SANDBOX_ALLOW_GITHUB=yes) SARGS=(--allow-github) ;;
    *) fail "$ETC/sandbox.conf is not SANDBOX_ALLOW_GITHUB=no or yes: run guest-setup.sh (claude-vm install)" ;;
  esac
}

# The managed and phone settings, with the exact paths that exist now (vm-settings.py says why).
write_settings() {
  local t SARGS
  settings_args
  t="$(mktemp -d)"
  python3 -I "$GLIB/vm-settings.py" "$GLIB/managed-settings.json" "$GLIB/phone-settings.json" "$H" "$REPOS_CONF" "$t/m.json" "$t/p.json" "${SARGS[@]}" ||
    { rm -rf "$t"; fail "the settings were not generated (vm-settings.py): no session unit may start"; }
  put "$t/m.json" "$CC/managed-settings.json" 644
  put "$t/p.json" "$CC/phone-settings.json" 644
  rm -rf "$t"
}
