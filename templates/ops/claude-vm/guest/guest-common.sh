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
REPOS_CONF="$ETC/repos.conf" TODO_CONF="$ETC/todo.conf"
# W148: what a session's tools read (push-request's copy of repos.conf, qrun.conf), root 755 with root 644 files.
# Not in $ETC: the managed Read deny of /etc/claude-vm (G52 fix 2 item 8) reaches the sandbox's reads too.
SCONF="$R/etc/claude-session"
# The repos' .nvmrc and packageManager (tora-v2 and saku at GitHub main, 2026-12-03).
NODE_VERSION=24.22.1 PNPM_VERSION=12.10.1
NODEDIR="$CH/.nvm/versions/node/v$NODE_VERSION"
CHANGED=0

fail() { echo "$NAME: FAIL: $*"; exit 1; }
# As claude, outside the sandbox: no login shell and an empty environment (a session can write files a
# login shell would run); git without repo hooks or fsmonitor, and never asking for a password.
AS=(sudo -u claude -H /usr/bin/env -i "HOME=$CH" "PATH=$CH/.local/bin:$NODEDIR/bin:/usr/bin:/bin" LANG=C.UTF-8
  COREPACK_HOME=/opt/claude-vm/corepack GIT_TERMINAL_PROMPT=0)
# G52 hole 9: with SIGNIN_PROXY on the host wall drops the VM's direct web way; the box's sign-in proxy is its only
# way out. Root's web calls as claude (git over https, nvm's curl, corepack, the Claude Code installer) carry it:
# proxy_env <ip:port|off>, here from $ETC/signin-proxy.conf (anything but an address is off), in guest-setup.sh from
# setup.env before its first fetch. A session cannot change either file (root's).
AS0=("${AS[@]}")
proxy_env() {
  AS=("${AS0[@]}")
  [ "$1" = off ] || AS+=("http_proxy=http://$1" "https_proxy=http://$1" "HTTP_PROXY=http://$1" "HTTPS_PROXY=http://$1"
    "no_proxy=localhost,127.0.0.1,::1" "NO_PROXY=localhost,127.0.0.1,::1")
}
SIGNIN_HP="$(cat "$ETC/signin-proxy.conf" 2>/dev/null)" || SIGNIN_HP=""
SIGNIN_HP="${SIGNIN_HP#SIGNIN_PROXY=}"
[[ "$SIGNIN_HP" =~ ^([0-9]{1,3}\.){3}[0-9]{1,3}:[1-9][0-9]{3,4}$ ]] || SIGNIN_HP=off
proxy_env "$SIGNIN_HP"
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
# linger: last in the exit trap of a script that writes in a folder the G52 rules watch: it lives 5 s past its last
# write, so the guard's stream finds it as the live parent of a writer already gone (guest-update.sh says why).
linger() { if [ -z "$R" ]; then sleep 5; else sleep "${GUEST_LINGER:-0}"; fi; }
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
  # From / (A125 round 4): git checks a revision is not also a file in the current folder, and claude cannot stat
  # in root's (/root): "failed to stat '<sha>': Permission denied". A submodule's core.worktree also needs a cwd to return to.
  (cd / && asc /usr/bin/timeout -k 5 "${GT:-300}" "$GITREAL" -c core.hooksPath=/dev/null -c core.fsmonitor=false -c gc.auto=0 -c maintenance.auto=false "$@") || s=$?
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
import os, stat, subprocess, sys, time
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
if top == "/":
    time.sleep(1)  # the parent of the chown above, gone by now, for the guard stream (see linger)
' "${R:-/}" "$3" "$1" "$2" || fail "cannot set $1 $2 on ${3#"$R"} (above): nothing followed"
}

# repos.conf: "<owner/repo> public|private [<parent> <path> [<submodule name>]]". Fills SLUG REPO KIND PARENT
# SUB MOD (one index per line). A public repo is top-level; a parent is a top-level repo listed above it: a public
# one, or a private one for a clone it ignores (no submodule name: a private parent is not cloned before its key works).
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
      for i in "${!REPO[@]}"; do [ "${REPO[$i]}" = "$parent" ] && [ -z "${PARENT[$i]}" ] && { [ "${KIND[$i]}" = public ] || [ -z "$mod" ]; } && ok=1; done
      [ "$ok" = 1 ] || fail "$REPOS_CONF line $n: parent '$parent' is not a top-level repo listed above (a submodule's: a public one)"
    fi
    for i in "${!REPO[@]}"; do [ "${REPO[$i]}" != "${slug#*/}" ] || fail "$REPOS_CONF line $n: ${slug#*/} is listed twice"; done
    # the hook dispatcher's two reserved first arguments (vm-parity): a repo by that name would be ambiguous there
    case "${slug#*/}" in base | all) fail "$REPOS_CONF line $n: a repo may not be named base or all (the hook dispatcher's modes)" ;; esac
    SLUG+=("$slug") REPO+=("${slug#*/}") KIND+=("$kind") PARENT+=("$parent") SUB+=("$sub") MOD+=("$mod")
  done <"$REPOS_CONF"
  [ "${#REPO[@]}" -gt 0 ] || fail "$REPOS_CONF lists no repo"
}
# read_todo (part 2a, W135 gap 6): todo.conf's lines into TODOR (repo) and TODOP (its paths, space-separated).
# Each repo a private repo of repos.conf (P-7), listed once; each path plain and relative (vm-base.py todo
# checks again). Needs read_repos. A missing todo.conf: no lines. W171 (F9): a path may be optional, ?<path> (kept
# so in TODOP for vm-base.py; every other reader strips it), or an optional folder, +<path> (A142), but never one of the first two (the list and its
# actions folder). Paths are split with no glob (a ? would be one).
read_todo() {
  local r paths n=0 i ok p pa
  TODOR=() TODOP=()
  [ -e "$TODO_CONF" ] || return 0
  [ -f "$TODO_CONF" ] && [ ! -L "$TODO_CONF" ] || fail "$TODO_CONF is not a plain file"
  while read -r r paths; do
    n=$((n + 1))
    [ -n "$r" ] && [ "${r:0:1}" != "#" ] || continue
    # a repo this VM does not clone is skipped; one it clones as public is refused (its lists are private)
    ok=0
    for i in "${!REPO[@]}"; do [ "${REPO[$i]}" != "$r" ] || { [ "${KIND[$i]}" = private ] && ok=1 || ok=2; }; done
    [ "$ok" != 2 ] || fail "$TODO_CONF line $n: '$r' is not a private repo in repos.conf"
    [ "$ok" = 1 ] || continue
    for i in "${!TODOR[@]}"; do [ "${TODOR[$i]}" != "$r" ] || fail "$TODO_CONF line $n: $r is listed twice"; done
    [ -n "$paths" ] || fail "$TODO_CONF line $n: no path for $r"
    read -ra pa <<<"$paths"
    for i in "${!pa[@]}"; do
      p="${pa[$i]}"
      [[ "$p" != [?+]* ]] || [ "$i" -ge 2 ] || fail "$TODO_CONF line $n: '$p': the list and its actions folder are required (no ?) (no +)"
      [[ "$p" =~ ^[?+]?[A-Za-z0-9_][A-Za-z0-9._-]{0,99}(/[A-Za-z0-9_][A-Za-z0-9._-]{0,99}){0,5}$ ]] && [[ "/$p/" != */../* ]] ||
        fail "$TODO_CONF line $n: '$p' is not a plain relative path"
    done
    TODOR+=("$r") TODOP+=("$paths")
  done <"$TODO_CONF"
}
# todo_line <repo>: its paths from todo.conf, or nothing. Needs read_todo.
todo_line() { local i; for i in "${!TODOR[@]}"; do [ "${TODOR[$i]}" != "$1" ] || { echo "${TODOP[$i]}"; return 0; }; done; }
# todo_dirs: root's /opt/claude-vm/todo, 755, no link (vm-settings.py --todo-dir checks it before the settings name
# the folder). Part 2b (plan C5): the name pending is no longer reserved (to-do entries are branches, todo-file),
# so 2a's empty todo/pending folder goes; one holding anything is left as it is (stored data is never removed).
# vm-bundle fix round 2: also root's /opt/claude-vm/todo-ids, 755, no link (vm-settings.py names it in the managed
# denyRead, so it exists first), each list's id index in its own folder <list>/index.json (vm-base.py put_index).
# The flat index files of before, <list>.json and their .<list>.json.new temporaries, are removed: root's derived
# files, rebuilt by the next todo run from the copy (no stored data); a link is removed, never followed (find -P).
todo_dirs() {
  local x="$OPT/todo" y="$OPT/todo-ids" z
  install -d -m 755 "$OPT" || fail "cannot make ${OPT#"$R"}"
  for z in "$x" "$OPT/todo-more"; do
    [ ! -L "$z" ] || fail "${z#"$R"} is a link"
    install -d -m 755 "$z" && chmod 755 "$z" || fail "cannot make ${z#"$R"}"
  done
  [ -L "$x/pending" ] || [ ! -d "$x/pending" ] || rmdir "$x/pending" 2>/dev/null || true
  [ ! -L "$y" ] || fail "${y#"$R"} is a link"
  install -d -m 755 "$y" && chmod 755 "$y" || fail "cannot make ${y#"$R"}"
  find -P "$y" -mindepth 1 -maxdepth 1 ! -type d \( -name '*.json' -o -name '.*.json.new' \) -delete || fail "cannot remove the old flat id indexes in ${y#"$R"}"
}
# repo_kind <repo>: public or private, from repos.conf. Needs read_repos.
repo_kind() { local i; for i in "${!REPO[@]}"; do [ "${REPO[$i]}" != "$1" ] || { echo "${KIND[$i]}"; return 0; }; done; }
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
# The reflogs vm-settings.py denies in a main checkout's git folder (its REFLOGS; part 2a F-2), and the remote
# reflog folder it denies in every git folder (REMOTE_LOGS; part 2a review item 1, the folder above origin and
# box since re-review N1: git removes those as empty parents; refs/remotes too since re-review A).
REFLOGS="logs/HEAD logs/ORIG_HEAD logs/refs/heads/main"
REMOTE_LOGS="refs/remotes logs/refs/remotes"
ensure_gitdir() {
  local g="$1" h l
  [ -d "$g" ] && [ ! -L "$g" ] || fail "$g is not a git folder"
  # No link anywhere near the paths written here (fix 1a item 4): root would write through one, and a
  # session can plant one (a dangling refs/heads/main pointing at /etc/nologin). The writes run as claude too.
  l="$(find "$g" -maxdepth 5 -type l -print -quit)"
  [ -z "$l" ] || fail "$g holds a link ($l): someone planted it (remove that clone and run setup again)"
  # W98: "missing" is neither there nor a link; a FIFO or socket there FAILs before any write or read (both block).
  for h in commondir packed-refs refs/heads/main refs/remotes/origin/main refs/remotes/origin/HEAD; do
    [ ! -e "$g/$h" ] || [ -d "$g/$h" ] || plain "$g/$h" >/dev/null || fail "$(plain "$g/$h"): remove that clone and run setup again"
  done
  # part 2a review item 1 (normal 8): a reflog path holds a plain file or nothing (a folder there would stop root's
  # move of main for good); a remote reflog path holds a real folder or nothing.
  for h in $REFLOGS; do
    [ ! -e "$g/$h" ] || plain "$g/$h" >/dev/null || fail "$(plain "$g/$h"): remove that clone and run setup again"
  done
  for h in $REMOTE_LOGS; do
    [ ! -e "$g/$h" ] || [ -d "$g/$h" ] || fail "$g/$h is not a folder: remove that clone and run setup again"
  done
  if [ -e "$g/commondir" ]; then
    h="$(rdf "$g/commondir" 2>&1)" || fail "$h"
    [ "$h" = "." ] || fail "$g/commondir names '${h:0:200}', not the folder itself: someone planted it (remove that clone and run setup again)"
    CHANGED=1; asc /bin/rm -f -- "$g/commondir"
  fi
  [ -e "$g/packed-refs" ] || { CHANGED=1; nf_make "$g" packed-refs f; }
  [ -d "$g/hooks" ] || { CHANGED=1; nf_make "$g" hooks d; }
  if [ "$2" = 1 ] && [ ! -e "$g/refs/heads/main" ]; then
    h="$(gitc "$g" --git-dir="$g" rev-parse --verify --quiet refs/heads/main)" || fail "$g has no main branch"
    CHANGED=1
    nf_make "$g" refs/heads/main f "$h"$'\n'
  fi
  if [ "$2" = 1 ]; then
    [ -d "$g/refs/remotes/origin" ] || { CHANGED=1; nf_make "$g" refs/remotes/origin d; }
    if [ ! -e "$g/refs/remotes/origin/main" ]; then
      h="$(gitc "$g" --git-dir="$g" rev-parse --verify --quiet refs/remotes/origin/main)" || fail "$g has no origin/main (run claude-vm sync)"
      CHANGED=1
      nf_make "$g" refs/remotes/origin/main f "$h"$'\n'
    fi
    [ -e "$g/refs/remotes/origin/HEAD" ] || { CHANGED=1; nf_make "$g" refs/remotes/origin/HEAD f $'ref: refs/remotes/origin/main\n'; }
    h="$(rdf "$g/refs/remotes/origin/HEAD" 2>&1)" || fail "$h"
    [ "$h" = "ref: refs/remotes/origin/main" ] ||
      fail "$g/refs/remotes/origin/HEAD names '${h:0:200}', not origin/main: someone planted it (remove that clone and run setup again)"
    # part 2a F-2: the reflogs vm-settings.py denies (REFLOGS) exist, empty when new (git appends to them)
    [ -d "$g/logs/refs/heads" ] || { CHANGED=1; nf_make "$g" logs/refs/heads d; }
    for h in $REFLOGS; do [ -e "$g/$h" ] || { CHANGED=1; nf_make "$g" "$h" t; }; done
  fi
  # part 2a review item 1, re-review A: the remote ref and reflog folders vm-settings.py denies in every git folder
  # (REMOTE_LOGS; refs/ always exists, so this works where the refs are packed)
  for h in $REMOTE_LOGS; do [ -d "$g/$h" ] || { CHANGED=1; nf_make "$g" "$h" d; }; done
  for h in packed-refs hooks refs/heads/main refs/remotes/origin/main refs/remotes/origin/HEAD $REFLOGS $REMOTE_LOGS; do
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
    [ -e "$1/.claude/$x" ] || [ -L "$1/.claude/$x" ] || { CHANGED=1; nf_make "$1" ".claude/$x" d; }
  done
  # W98: a FIFO or socket at info/exclude FAILs before the read or the append (both would block)
  [ ! -e "$1/.git/info/exclude" ] || plain "$1/.git/info/exclude" >/dev/null || fail "$(plain "$1/.git/info/exclude")"
  for x in .claude/settings.json .claude/settings.local.json .mcp.json; do
    [ -e "$1/$x" ] || [ -L "$1/$x" ] || { CHANGED=1; nf_make "$1" "$x" f $'{}\n'; }
    # kept out of git status, so `git status` in the checkout stays clean (info/exclude hides no tracked file)
    grep -qxF "/$x" <(rdf "$1/.git/info/exclude" 2>/dev/null) ||
      { CHANGED=1; exclude_add "$1" "/$x"; }
  done
}
# W135 C review: the helpers below write as claude from a folder opened with O_NOFOLLOW, one component at a
# time (dir fds), so a link a session planted on the way, or swapped in after a check, FAILs instead of taking
# the write elsewhere. NF_PY is shared: nf_err names a link only for ELOOP/ENOTDIR, wall loops on short writes.
NF_PY='
import errno, os, stat, sys
D = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC
def nf_err(path, e):
    if e.errno in (errno.ELOOP, errno.ENOTDIR):
        sys.exit(f"{path}: a link on the way (nothing was written through it)")
    sys.exit(f"{path}: {e.strerror}")
def nf_dir(top, parts, make):
    fd = os.open(top, D)
    for c in parts:
        if c in ("", ".", ".."):
            sys.exit(f"{top}: bad path part {c!r}")
        if make:
            try:
                os.mkdir(c, 0o755, dir_fd=fd)
            except FileExistsError:
                pass
        n = os.open(c, D, dir_fd=fd); os.close(fd); fd = n
    return fd
def wall(f, b):
    while b:
        b = b[os.write(f, b):]
'
# nf_make <top> <path below top> d|f|t [content]: d makes the folders, f makes a new file holding content (one
# there already FAILs: setup checked it was missing), t makes an empty file when missing (a reflog: git appends).
nf_make() {
  asc python3 -I -c "$NF_PY"'
top, rel, kind = sys.argv[1], sys.argv[2], sys.argv[3]
body = sys.argv[4].encode() if len(sys.argv) > 4 else b""
parts = rel.split("/")
path = top + "/" + rel
try:
    fd = nf_dir(top, parts if kind == "d" else parts[:-1], True)
    if kind == "f":
        f = os.open(parts[-1], os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW | os.O_NOCTTY | os.O_CLOEXEC, 0o644, dir_fd=fd)
        wall(f, body)
    elif kind == "t":
        f = os.open(parts[-1], os.O_WRONLY | os.O_APPEND | os.O_CREAT | os.O_NOFOLLOW | os.O_NONBLOCK | os.O_NOCTTY | os.O_CLOEXEC, 0o644, dir_fd=fd)
        if not stat.S_ISREG(os.fstat(f).st_mode):
            sys.exit(f"{path} is not a plain file (a FIFO or socket planted?)")
except FileExistsError:
    sys.exit(f"{path}: appeared while setup ran (someone planted it)")
except OSError as e:
    nf_err(path, e)
' "$@" || fail "cannot make ${1#"$R"}/$2 (above): remove that clone and run setup again"
}
# exclude_add <main checkout> <line> (W135 follow-up C): appends one line to .git/info/exclude as claude
# (info made when missing), after a newline when the file does not end in one.
exclude_add() {
  asc python3 -I -c "$NF_PY"'
top, line = sys.argv[1], sys.argv[2]
path = top + "/.git/info/exclude"
try:
    fd = nf_dir(top, [".git"], False)
    try:
        os.mkdir("info", 0o755, dir_fd=fd)
    except FileExistsError:
        pass
    i = os.open("info", D, dir_fd=fd)
    f = os.open("exclude", os.O_RDWR | os.O_APPEND | os.O_CREAT | os.O_NOFOLLOW | os.O_NONBLOCK | os.O_NOCTTY | os.O_CLOEXEC, 0o644, dir_fd=i)
except OSError as e:
    nf_err(path, e)
if not stat.S_ISREG(os.fstat(f).st_mode):
    sys.exit(f"{path} is not a plain file (a FIFO or socket planted?)")
n = os.fstat(f).st_size
pre = b"\n" if n and os.pread(f, 1, n - 1) != b"\n" else b""
wall(f, pre + (line + "\n").encode())
' "$1" "$2" || fail "cannot add $2 to ${1#"$R"}/.git/info/exclude (above)"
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
# Fix round 1 item 2 (adversarial review 1 finding 2): in a main checkout's git folder (not a submodule's under
# .git/modules) also refs, refs/heads, refs/remotes and refs/remotes/origin, the folders above the ref files the
# sandbox denies (vm-settings.py GIT_DENY): renamed, a new folder with a planted origin/main or main would stand
# where the deny was. These binds are read-write (BindPaths): only the folder itself can no longer be renamed, so
# sessions still make, move and delete refs/heads/vm/* and commit on their branches. Part 2a F-2: also logs,
# logs/refs, logs/refs/heads and logs/refs/remotes, above the denied reflogs (logs/refs/remotes itself denied since
# re-review N1); part 2a review item 1: a submodule's git folder gets its logs chain.
bind_paths() {
  local ino kind p rest q c parts
  [ -f "$GITDIRS" ] || return 0
  while IFS=$'\t' read -r ino kind p; do
    case "$p" in "$CODE"/*/*) ;; *) continue ;; esac
    rest="${p#"$CODE"/}"
    q="$CODE/${rest%%/*}"
    IFS=/ read -ra parts <<<"${rest#*/}"
    for c in "${parts[@]}"; do q="$q/$c"; echo "${q#"$R"}"; done
    [ "$kind" = git ] || continue
    # A submodule's git folder: the folders down to its denied remote ref and reflog folders (part 2a review item 1,
    # re-review A: lock and rename replace a link at a ref file but follow one at a folder).
    case "$p" in */.git/modules/*) for c in logs logs/refs logs/refs/remotes refs refs/remotes; do echo "${p#"$R"}/$c"; done; continue ;; esac
    for c in refs refs/heads refs/remotes refs/remotes/origin logs logs/refs logs/refs/heads logs/refs/remotes; do echo "${p#"$R"}/$c"; done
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
  for u in claude-rc@ claude-tmux@ claude-term@; do
    c0="$CHANGED"; CHANGED=0
    put "$t" "$R/etc/systemd/system/$u.service.d/$BINDS_DROPIN" 644
    [ "$CHANGED" = 0 ] || ch=1
    CHANGED=$((c0 | CHANGED))
  done
  rm -f "$t"
  [ "$ch" = 1 ] || [ "${GD_CHANGED:-0}" = 1 ] || return 0
  systemctl daemon-reload
  systemctl try-restart 'claude-rc@*.service' 'claude-tmux@*.service' 'claude-term@*.service'
  echo "the session units' bound folders changed: systemd reloaded, running claude-rc@, claude-tmux@ and claude-term@ units restarted"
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
  # W107 (G52 part 5): the box's sign-in proxy, from setup.env's SIGNIN_PROXY; no file is off (set up before it).
  local p
  p="$(cat "$ETC/signin-proxy.conf" 2>/dev/null)" || p="SIGNIN_PROXY=off"
  case "$p" in
    SIGNIN_PROXY=off) ;;
    SIGNIN_PROXY=*)
      cmp -s "$GLIB/signin-ca.pem" "$CC/signin-ca.pem" || fail "$CC/signin-ca.pem is not the box's kit CA: run guest-setup.sh (claude-vm install)"
      SARGS+=(--signin-proxy "${p#SIGNIN_PROXY=}") ;;
  esac
}

# TODO_SHARE (W157 "Keep", the owner's triage 2026-12-17): the one list another repo's sessions also read. Kanri
# files the global list's items, so its sessions read selfhost-blueprint-private's copy beside their own. Each
# other list is read only by its own repo's sessions (vm-settings.py todo_lists).
TODO_SHARE="selfhost-blueprint-private:kanri"
# The managed settings and one phone file per top-level repo, $CC/phone-<repo>.json (W157 D1), with the exact
# paths that exist now (vm-settings.py says why). A phone-*.json this run did not make (a repo gone from repos.conf,
# the generic phone-settings.json of before W157) is removed, so no unit can start on a wider file.
write_settings() {
  local t SARGS f
  settings_args
  t="$(mktemp -d)"
  todo_dirs
  mkdir "$t/p" && python3 -I "$GLIB/vm-settings.py" "$GLIB/managed-settings.json" "$GLIB/phone-settings.json" "$H" "$REPOS_CONF" "$t/m.json" "$t/p.json" "${SARGS[@]}" --todo-dir "$OPT/todo" --repo-phones "$t/p" --todo-share "$TODO_SHARE" ||
    { rm -rf "$t"; fail "the settings were not generated (vm-settings.py): no session unit may start"; }
  put "$t/m.json" "$CC/managed-settings.json" 644
  for f in "$t"/p/phone-*.json "$t"/p/term-*.json; do [ ! -e "$f" ] || put "$f" "$CC/${f##*/}" 644; done
  # a123: term-<repo>.json, the phone terminal's file (its repo's phone file plus disableSkillShellExecution)
  for f in "$CC"/phone-*.json "$CC/phone-settings.json" "$CC"/term-*.json; do
    [ -e "$f" ] || [ -L "$f" ] || continue
    [ -f "$t/p/${f##*/}" ] || { rm -f -- "$f" && CHANGED=1; } || { rm -rf "$t"; fail "cannot remove ${f#"$R"}"; }
  done
  rm -rf "$t"
}
# own_lists <repo>: the to-do lists its sessions read (vm-settings.py todo_lists, the same rule): each todo.conf
# row that is the repo or has it as parent, then TODO_SHARE's. Needs read_repos and read_todo.
own_lists() {
  local i j
  for i in "${!TODOR[@]}"; do
    for j in "${!REPO[@]}"; do
      [ "${REPO[$j]}" = "${TODOR[$i]}" ] && { [ "${TODOR[$i]}" = "$1" ] || [ "${PARENT[$j]}" = "$1" ]; } && echo "${TODOR[$i]}"
    done
  done
  [ "${TODO_SHARE#*:}" != "$1" ] || echo "${TODO_SHARE%%:*}"
}

# --- The base and rules copies (vm-parity part 1, W135 gaps 1 and 2; plan-fixes F-3, F-8, R-3, R-7) ---
# Root's copies under /opt/claude-vm/{base,rules}/<sha>, from the VM's clones of these two repos at a pinned
# commit (vm-base.py says how); <kind>.pin moves only by `claude-vm base-advance` (the owner, on the box) or, when
# none is there yet, at the owner's install or setup-repos (the first pin: origin/main then). Each kind on its
# own: a rules failure never touches the base copy (F-8). ~/.claude's three links point at the current copies.
BASE_REPO=selfhost-blueprint RULES_REPO=selfhost-blueprint-private VMSTATE="$R/var/lib/claude-vm"
# W149 (spec criteria 1-3): the reboot-pending mark. Audit rules changed while the loaded ones are locked load
# only at a boot; until then this file names the boot it was written in (the kernel's boot_id, or `unknown`).
# Stale (the rules loaded since): its first line a boot_id, the boot_id now readable, and the two differ. Any
# other mark that exists is pending (unknown stays unknown: never read as loaded). install.sh reboots the VM
# under the guard's mark while it is pending, and verify fails. No unit or pid 1 writes it (not a G52 path).
RBMARK="$VMSTATE/reboot-pending"
UUIDRE='^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
boot_now() { local b; b="$(head -c 100 "$R/proc/sys/kernel/random/boot_id" 2>/dev/null | head -1)" && [[ "$b" =~ $UUIDRE ]] && echo "$b"; }
mark_reboot() {
  local b
  b="$(boot_now)" || b=unknown
  install -d -m 755 "$VMSTATE" && printf '%s\n' "$b" >"$RBMARK.new" && chmod 644 "$RBMARK.new" && mv -f "$RBMARK.new" "$RBMARK"
}
reboot_pending() {
  local m n
  [ -e "$RBMARK" ] || [ -L "$RBMARK" ] || return 1
  m="$(head -c 100 "$RBMARK" 2>/dev/null | head -1)" || return 0
  [[ "$m" =~ $UUIDRE ]] && n="$(boot_now)" && [ "$m" != "$n" ] && return 1
  return 0
}
# W149 (spec criterion 3), moved here from vm-verify.sh (vm-bundle criterion 4, so guest-setup checks the same way):
# watches_missing <rules file>: every (path, key) pair of the file's -w lines must be in `auditctl -l`, read as
# audit_guarded reads it. auditctl prints each watch as `-w <path> -p <perms> -k <key>` (audit-userspace
# auditctl-listing.c), its fields in the kernel's order: tokens are taken by name, one pair per -k, paths verbatim;
# -a lines never count (an `-a ... dir=` rule is narrower than the watch). Returns 0 all loaded, 1 some missing
# (WM_MISS: "<path>\t<key>" lines), 2 the rules file unreadable or without a -w line, 3 no listing (WM_WHY: its exit
# and first line); WM_N the number of pairs. Unknown stays unknown: an unreadable listing is never "all loaded".
watch_pairs() { awk '$1 == "-w" { n = 0; for (i = 3; i < NF; i++) if ($i == "-k") { print $2 "\t" $(i + 1); n++ } if (!n) print $2 "\t" }' "$@"; }
watches_missing() {
  local aw al lrc=0 l1
  WM_MISS="" WM_WHY="" WM_N=0
  aw="$(watch_pairs "$1" 2>/dev/null | sort -u)" && [ -n "$aw" ] || return 2
  WM_N="$(grep -c . <<<"$aw")"
  al="$(auditctl -l 2>/dev/null)" || { lrc=$?; al="$(auditctl -l 2>&1)" || true; }
  if [ "$al" = "No rules" ]; then WM_MISS="$aw"; return 1; fi # none loaded, whatever the exit code
  if [ "$lrc" != 0 ] || [ -z "$al" ]; then
    l1="$(head -1 <<<"$al" | tr -c '\40-\176\n' '?')"
    WM_WHY="exit $lrc: ${l1:-no output}"
    return 3
  fi
  WM_MISS="$(grep -vxF -f <(watch_pairs <<<"$al") <<<"$aw")" || true
  [ -z "$WM_MISS" ] || return 1
  return 0
}
# watches_named: WM_MISS as one line, "-w <path> -k <key>, ..."
watches_named() { awk -F'\t' '{ printf "%s-w %s -k %s", (NR > 1 ? ", " : ""), $1, $2 }' <<<"$WM_MISS"; }
LINKS=("agents /opt/claude-vm/base/current/claude/agents" "commands /opt/claude-vm/base/current/claude/commands"
  "CLAUDE.md /opt/claude-vm/rules/current/claude-global/global-rules.md")
# base_git <kind>: KG, the git folder of that kind's repo (repos.conf; a submodule's under its parent's
# .git/modules; KMOD its submodule name, empty for a clone), or 1 when the repo is not in repos.conf. Needs
# read_repos.
base_git() {
  local want=$BASE_REPO i
  [ "$1" = base ] || want=$RULES_REPO
  KG="" KMOD=""
  for i in "${!REPO[@]}"; do
    [ "${REPO[$i]}" = "$want" ] || continue
    KG="$(repo_dir "$i")/.git" KMOD="${MOD[$i]}"
    [ -z "${MOD[$i]}" ] || KG="$CODE/${PARENT[$i]}/.git/modules/${MOD[$i]}"
    return 0
  done
  return 1
}
# hex40 <file>: the file's one 40-hex line (rdf: a link or a FIFO is refused), or 1.
hex40() { local s; s="$(rdf "$1" 128 2>/dev/null)" && [[ "$s" =~ ^[0-9a-f]{40}$ ]] && echo "$s"; }
# origin_sha: origin/main's commit name in KG (loose or packed; a submodule's git folder keeps it packed), as
# claude, the ref only (no object read), or 1.
origin_sha() { local s; s="$(gitc "$KG" --git-dir="$KG" rev-parse --verify --quiet refs/remotes/origin/main 2>/dev/null)" && [[ "$s" =~ ^[0-9a-f]{40}$ ]] && echo "$s"; }
# fetch_pre <git folder> (vm-parity fix round 1 item 3): before any fetch root starts (git runs as claude and
# writes refs wherever a link points): no link at refs, refs/remotes, refs/remotes/origin or refs/remotes/box,
# nor anywhere under the last two. The same for the reflogs a fetch appends to (fix round 2 item 2, code review 2
# finding 3; third round: the reflogs moving main appends to): logs, logs/HEAD, logs/refs, logs/refs/heads,
# logs/refs/remotes, logs/refs/remotes/{origin,box}, and anywhere under logs (part 2a F-5: logs/ORIG_HEAD, which
# merge --ff-only appends to, and any reflog name not listed). A fetch
# runs with --no-write-fetch-head, so FETCH_HEAD is never written. True, or one line why and 1 (the caller fails).
fetch_pre() {
  local g="$1" x l
  for x in refs refs/remotes refs/remotes/origin refs/remotes/box logs logs/HEAD logs/refs logs/refs/heads logs/refs/remotes logs/refs/remotes/origin logs/refs/remotes/box; do
    [ ! -L "$g/$x" ] || { echo "${g#"$R"}/$x is a link: someone planted it (remove it in the VM)"; return 1; }
  done
  for x in refs/remotes/origin refs/remotes/box logs; do
    [ -d "$g/$x" ] || continue
    l="$(find "$g/$x" -type l -print -quit)" || { echo "cannot search ${g#"$R"}/$x for links"; return 1; }
    [ -z "$l" ] || { echo "$(printf %s "${l#"$R"}" | tr -c '\40-\176' '?') is a link: someone planted it (remove it in the VM)"; return 1; }
  done
}
# fetch_post <git folder> <main checkout: 1|0> <name>: after the fetch, a main checkout's two refs the sandbox
# denies are still loose files (fix 1a item 12: a packed one is not covered by the deny). True, or one line, 1.
fetch_post() {
  local x
  [ "$2" = 1 ] || return 0
  for x in refs/heads/main refs/remotes/origin/main; do
    [ -f "$1/$x" ] && [ ! -L "$1/$x" ] || { echo "$x is no longer a loose file in $3 (run claude-vm setup-repos to put it back)"; return 1; }
  done
}
# What root fetches from origin. --prune clears a deleted branch whose name became a folder; main is named by
# itself so that a GitHub without main fails the fetch and changes no ref: pruned, refs/remotes/origin/main would
# be no file any more, and the sandbox's deny on it would hold nothing.
OREFS=('+refs/heads/main:refs/remotes/origin/main' '+refs/heads/*:refs/remotes/origin/*')
# base_fetch <kind> (fix round 1 items 1 and 3): GitHub's main for a pin, on stdout. Main asked of GitHub itself
# (ls-remote), then KG fetched from origin with fetch_pre and fetch_post around it: GitHub's answer is what a pin may
# take. The clone's origin/main must equal it: a session writes the clone's objects and, were a refs folder
# renamed, its origin/main, so a differing one is a FAIL, never a pin. One FAIL line on stdout and 1 otherwise.
base_fetch() {
  local k="$1" e r o mn=1
  [ -z "$KMOD" ] || mn=0
  e="$(fetch_pre "$KG")" || { echo "$e"; return 1; }
  r="$(gitc "$KG" --git-dir="$KG" ls-remote origin refs/heads/main 2>/dev/null)" || { echo "cannot ask GitHub for main (ls-remote origin)"; return 1; }
  # only the line naming exactly refs/heads/main (ls-remote's pattern also matches refs/heads/x/refs/heads/main:
  # fix round 2 item 8); none: r empty, a FAIL below
  r="$(awk '$2 == "refs/heads/main" { print $1; exit }' <<<"$r")"
  [[ "$r" =~ ^[0-9a-f]{40}$ ]] || { echo "GitHub named no main for ${KG#"$R"} (ls-remote origin)"; return 1; }
  gitc "$KG" -C "$KG" --git-dir="$KG" fetch --quiet --prune --no-tags --no-write-fetch-head --no-recurse-submodules origin "${OREFS[@]}" >/dev/null 2>&1 ||
    { echo "the fetch of origin into ${KG#"$R"} failed"; return 1; }
  e="$(fetch_post "$KG" "$mn" "${KG#"$R"}")" || { echo "$e"; return 1; }
  o="$(origin_sha)" || o=none
  [ "$o" = "$r" ] || { echo "origin/main in ${KG#"$R"} is ${o:0:7} after the fetch, GitHub's main is ${r:0:7}: GitHub's main moved during the pin, or the VM's origin/main differs: run sudo claude-vm base-advance again; the same FAIL twice: tell Claude"; return 1; }
  echo "$r"
}
# base_do <kind> install|first|pin [<sha>]: install the pinned copy (install), or pin first when no pin is
# there (first), or pin <sha> or GitHub's main (pin). A pin (first or pin) fetches and checks GitHub's main
# first (base_fetch); install takes root's pin only, against the clone's origin/main. The pin is written only
# once its copy installed. One line "<kind> <sha> installed|current", "<kind>: not pinned ..." or
# "<kind>: FAIL: <why>" (return 1); the last result kept in <kind>.last for base_status. Run check_gitdirs first.
base_do() {
  local k="$1" m="$2" o p t s=0 out
  # Not listed or not cloned yet: nothing to install (status shows the kind as not pinned or not installed); a
  # pin asked for fails.
  base_git "$k" || { echo "$k: not installed: its repo is not in repos.conf"; [ "$m" != pin ]; return; }
  [ -d "$KG" ] && [ ! -L "$KG" ] || { echo "$k: not installed: ${KG#"$R"} is not cloned yet"; [ "$m" != pin ]; return; }
  p="$(hex40 "$VMSTATE/$k.pin")" || p=""
  if [ "$m" = install ] && [ -z "$p" ]; then echo "$k: not pinned (claude-vm base-advance pins it)"; return 0; fi
  if [ "$m" = pin ] || { [ "$m" = first ] && [ -z "$p" ]; }; then
    o="$(base_fetch "$k")" || { base_last "$k" "FAIL ${o:0:200}"; echo "$k: FAIL: $o (pin and copy unchanged)"; return 1; }
    t="${3:-$o}"
  else
    o="$(origin_sha)" || { base_last "$k" "FAIL no origin/main in ${KG#"$R"}"; echo "$k: FAIL: no origin/main in ${KG#"$R"} (claude-vm sync)"; return 1; }
    t="$p"
  fi
  install -d -m 755 "$VMSTATE" "$OPT" "$OPT/$k" && [ ! -L "$OPT/$k" ] || { echo "$k: FAIL: cannot make ${OPT#"$R"}/$k"; return 1; }
  out="$(python3 -I "$GLIB/vm-base.py" "$k" "$KG" "$t" "$o" "$OPT/$k" "$VMSTATE" 2>&1)" || s=$?
  out="$(tail -1 <<<"$out" | tr -c '\40-\176\n' '?')"
  if [ "$s" = 0 ] && [[ "$out" =~ ^$k\ $t\ (installed|current)$ ]]; then
    if [ "$t" != "$p" ]; then printf '%s\n' "$t" >"$VMSTATE/.$k.pin.new" && mv -f "$VMSTATE/.$k.pin.new" "$VMSTATE/$k.pin"; CHANGED=1; fi
    [ "${BASH_REMATCH[1]}" = current ] || CHANGED=1
    base_last "$k" "ok $t"
    echo "$out"
    return 0
  fi
  base_last "$k" "FAIL ${t:0:7}: ${out#vm-base: FAIL: }"
  echo "$k: FAIL: ${out#vm-base: FAIL: } (pin and copy unchanged)"
  return 1
}
base_last() { install -d -m 755 "$VMSTATE" && printf '%s\n' "$2" >"$VMSTATE/.$1.last.new" && mv -f "$VMSTATE/.$1.last.new" "$VMSTATE/$1.last"; }
# links_bad: one line per ~/.claude link that is not root's link with its exact target (R-7); nothing when all are.
links_bad() {
  local l n t x
  for l in "${LINKS[@]}"; do
    n="${l%% *}" t="${l#* }" x="$H/.claude/${l%% *}"
    [ -L "$x" ] && [ "$(readlink "$x")" = "$t" ] && [ "$(stat -c '%U %a' "$x" 2>/dev/null | cut -d' ' -f1)" = root ] ||
      echo "~/.claude/$n is not root's link to $t"
  done
}
# claude_links: the three links made by root in claude's ~/.claude, each opened from $R with O_NOFOLLOW (a
# session could swap a folder for a link between a check and the write). What is there and is not our link is
# renamed to <name>.pre-vm-parity (kept, printed), never deleted.
claude_links() {
  local l
  [ -n "$(links_bad)" ] || return 0
  CHANGED=1
  for l in "${LINKS[@]}"; do
    python3 -I -c '
import os, sys
top, home, name, target, root_link = sys.argv[1:]
rel = os.path.relpath(home, top)
fd = os.open(top, os.O_RDONLY | os.O_DIRECTORY | os.O_CLOEXEC)
try:
    for c in rel.split("/") + [".claude"]:
        n = os.open(c, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC, dir_fd=fd)
        os.close(fd)
        fd = n
except OSError as e:
    sys.exit(f"{home}/.claude: {e.strerror} (a link on the way?)")
try:
    st = os.lstat(name, dir_fd=fd)
except FileNotFoundError:
    st = None
if st is not None:
    if root_link == "1":
        sys.exit(0)
    aside, i = name + ".pre-vm-parity", 1
    while True:
        try:
            os.lstat(aside, dir_fd=fd)
        except FileNotFoundError:
            break
        aside, i = f"{name}.pre-vm-parity.{i}", i + 1
    os.rename(name, aside, src_dir_fd=fd, dst_dir_fd=fd)
    print(f"~/.claude/{name} was not root'"'"'s link to {target}: renamed to ~/.claude/{aside} (kept)")
os.symlink(target, name, dir_fd=fd)
' "${R:-/}" "$H" "${l%% *}" "${l#* }" "$(links_bad | grep -qF "~/.claude/${l%% *} " && echo 0 || echo 1)" ||
      fail "cannot make the link ~/.claude/${l%% *} (above): nothing followed"
  done
}
# base_stale <kind> <pin> <origin/main>: fix round 1 item 4 (code review 1 finding 1). True when the pin has
# been behind origin/main with a change in the files its copy takes (a change elsewhere in the repo never counts)
# for over STALE_S seconds. The comparison is vm-base.py changed (fix round 2 item 1, adversarial review 2
# finding 1): every object rehashed, as for a copy, since a session writes the clone's objects and a forged tree
# could make a plain git diff say equal. The clock is $VMSTATE/<kind>.behind, "<pin> <epoch>": started the first
# time this pin is seen behind with such a change, removed once it is not (the owner's base-advance moves the
# pin). A comparison that fails or is refused counts as a change (the alert errs toward showing).
STALE_S=86400
base_stale() {
  local k="$1" p="$2" o="$3" s=0 f="$VMSTATE/$1.behind" b now
  python3 -I "$GLIB/vm-base.py" changed "$k" "$KG" "$p" "$o" >/dev/null 2>&1 || s=$?
  if [ "$s" = 0 ]; then rm -f "$f"; return 1; fi
  now="$(date +%s)"
  b="$(rdf "$f" 256 2>/dev/null)" || b=""
  if ! [[ "$b" =~ ^$p\ ([0-9]{1,12})$ ]] || [ "${BASH_REMATCH[1]}" -gt "$now" ]; then
    install -d -m 755 "$VMSTATE" && printf '%s %s\n' "$p" "$now" >"$VMSTATE/.$k.behind.new" && mv -f "$VMSTATE/.$k.behind.new" "$f"
    return 1
  fi
  [ $((now - BASH_REMATCH[1])) -gt "$STALE_S" ]
}
# base_status: the lines claude-vm status shows (R-3, R-7); return 1 when any is red. A pin behind origin/main
# is information only; so is the STALE line once base_stale holds (fix round 2 item 6: claude-vm-check alerts on
# it under its own key, once per kind and pin plus a daily reminder, so it never holds the hourly ping).
base_status() {
  local k p i c o l n red=0
  for k in base rules; do
    p="$(hex40 "$VMSTATE/$k.pin")" || p=""
    i="$(hex40 "$VMSTATE/$k.sha")" || i=""
    c="$(readlink "$OPT/$k/current" 2>/dev/null)" || c=""
    l="$(rdf "$VMSTATE/$k.last" 4096 2>/dev/null | head -1 | tr -c '\40-\176\n' '?')" || l=""
    if [ -z "$p" ]; then echo "$k: not pinned (claude-vm base-advance pins it)"; red=1
    elif [ "$i" != "$p" ] || [ "$c" != "$p" ] || [ ! -d "$OPT/$k/$p" ] || [ -L "$OPT/$k/$p" ]; then
      echo "$k: pin ${p:0:7}, copy ${i:0:7}${i:+ }not installed (claude-vm base-advance retries)"; red=1
    else echo "$k: ${p:0:7} installed (the pin)"; fi
    case "$l" in FAIL*) echo "$k: last install failed: ${l#FAIL }"; red=1 ;; esac
    if [ -n "$p" ] && base_git "$k" && [ -d "$KG" ] && [ ! -L "$KG" ] && o="$(origin_sha)" && [ "$o" != "$p" ]; then
      n="$(gitc "$KG" --git-dir="$KG" rev-list --count --first-parent "$p..$o" 2>/dev/null)" || n=unknown
      echo "$k: pin behind origin/main by $n"
      if base_stale "$k" "$p" "$o"; then
        echo "$k: STALE: pin ${p:0:7} behind origin/main for over 24 h with changes in its copied files (run sudo claude-vm base-advance on the box)"
      fi
    else rm -f "$VMSTATE/$k.behind"
    fi
  done
  l="$(links_bad)"
  if [ -z "$l" ]; then echo "links: ok"; else sed 's/^/links: /' <<<"$l"; red=1; fi
  hooks_line
  return "$red"
}
# hooks_line (fix round 1 item 5): the stop gate's "allowed after an error" lines that hook-dispatch put in the
# journal (tag claude-vm-hook) over the last 24 h, counted: only lines the dispatcher wrote for the stop gate
# itself ("base/stop-gate.mjs: stop-gate: allowed after an error", fix round 2 item 7; the slug gate quotes a
# description, which could hold the phrase). Part 2a F-1: also the newest one's time ("last at <epoch>", from
# -o short-unix), since claude-vm-check alerts on a newer time, not a higher count (an old error aging out the
# same hour hid a new one). Information, never red. The journal unreadable: unknown, never 0.
hooks_line() {
  local j n t
  if j="$(journalctl -q --no-pager -o short-unix -t claude-vm-hook --since=-24h 2>/dev/null)"; then
    read -r n t < <(awk '{ e = $1; if (!sub(/^[0-9]+\.[0-9]+ [^ ]+ claude-vm-hook(\[[0-9]+\])?: /, "")) next
      if (index($0, "base/stop-gate.mjs: stop-gate: allowed after an error") == 1) { n++; split(e, p, "."); if (p[1] + 0 > t + 0) t = p[1] } }
      END { print n + 0, t }' <<<"$j")
    if [ "$n" = 0 ]; then echo "hooks: stop gate errors in 24 h: 0"
    else echo "hooks: stop gate errors in 24 h: $n (last at ${t:-unknown}; each allowed a stop; journalctl -t claude-vm-hook in the VM)"; fi
  else echo "hooks: unknown (the journal could not be read)"; fi
}
