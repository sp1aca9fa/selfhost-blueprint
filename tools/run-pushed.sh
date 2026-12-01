#!/bin/bash -p
# run-pushed: runs a command a Claude session may start outside the sandbox, from the project's
# GitHub main only (docs/sandbox.md, "Commands that must run outside the sandbox").
#   run-pushed.sh <project> <entry> [--main]   run main's copy of the entry (ops/run-pushed.conf)
#   run-pushed.sh <project> status             what main holds and how the checkout compares
# Installed by tools/run-pushed-install.sh as ~/.local/share/run-pushed/run-pushed.sh (mode 555),
# in a folder no session can read or write. Each run fetches main from GitHub into its own clone in
# that folder and runs the copy there: the checkout is only compared, never run, so a session's edit
# can make a run refuse but never run. --main skips the compare (only the Windows tasks use it).
# Exit codes: the entry's own, or 2 usage, 3 differs or cannot compare, 4 no main fetched yet,
# 5 area not owner-only or not writable, 6 bad URL, table or entry, 8 the lock stayed busy 15 minutes.
# This file stays ASCII-only: the inherited locale is read before the first line runs.
PATH=/usr/local/bin:/usr/bin:/bin
export PATH
cd / || exit 5
set -euo pipefail
umask 077
IFS=$' \t\n'

# Scrub: every exported variable goes, except the fixed PATH. Names bash cannot hold (exported
# functions, invalid names) survive this, so the entry itself runs under env -i with a fixed list.
for v in $(compgen -e); do
  [ "$v" = PATH ] || unset -v "$v" 2>/dev/null || true
done
pw=$(/usr/bin/getent passwd "$EUID") || { echo "run-pushed: no passwd entry for uid $EUID" >&2; exit 5; }
rest=${pw#*:*:*:*:*:}
HOME=${rest%%:*}
USER=$(/usr/bin/id -un)
LOGNAME=$USER
LANG=C.UTF-8
GIT_CONFIG_NOSYSTEM=1
GIT_CONFIG_GLOBAL=/dev/null
GIT_TERMINAL_PROMPT=0
export HOME USER LOGNAME LANG GIT_CONFIG_NOSYSTEM GIT_CONFIG_GLOBAL GIT_TERMINAL_PROMPT
case $HOME in /*) ;; *) echo "run-pushed: home folder '$HOME' is not absolute" >&2; exit 5 ;; esac

URL_RE='^https://github\.com/[A-Za-z0-9-]+/[A-Za-z0-9._-]+$'
PROTOCOLS=(-c protocol.allow=never -c protocol.https.allow=always)
NAME_RE='^[a-z0-9][a-z0-9-]{0,31}$'
PATH_RE='^[A-Za-z0-9._/-]+$'
ARG_RE='^[A-Za-z0-9._,:=@+/-]+$'
CO_RE='^/[A-Za-z0-9._/-]+$'

usage() {
  echo "run-pushed: usage: run-pushed.sh <project> <entry> [--main] | run-pushed.sh <project> status" >&2
  exit 2
}
[ $# -ge 2 ] && [ $# -le 3 ] || usage
P=$1
E=$2
MAIN=
[[ $P =~ $NAME_RE ]] && [[ $E =~ $NAME_RE ]] || usage
if [ $# -eq 3 ]; then
  [ "$3" = --main ] && [ "$E" != status ] || usage
  MAIN=1
fi
case $0 in /*/run-pushed.sh) ;; *) echo "run-pushed: call it by its absolute path" >&2; exit 2 ;; esac

area_bad() {
  echo "run-pushed: the area is not owner-only ($1); nothing ran. Rerun the install (docs/sandbox.md)" >&2
  exit 5
}
# owned <path> <dir|file> [mode]: owned by this user, of that kind, not a link, no group or other
# write, and the exact mode when given.
owned() {
  local s u a t
  s=$(stat -c '%u|%a|%F' -- "$1" 2>/dev/null) || area_bad "$1 is missing"
  u=${s%%|*}
  s=${s#*|}
  a=${s%%|*}
  t=${s#*|}
  [ "$u" = "$EUID" ] || area_bad "$1 belongs to uid $u"
  case $2 in
    dir) [ "$t" = directory ] || area_bad "$1 is a $t, not a folder" ;;
    file) [ "$t" = "regular file" ] || [ "$t" = "regular empty file" ] || area_bad "$1 is a $t, not a file" ;;
  esac
  (((8#$a & 8#022) == 0)) || area_bad "$1 has mode $a: group or others may write"
  [ -z "${3:-}" ] || [ "$a" = "$3" ] || area_bad "$1 has mode $a, not $3"
}
[ ! -L "$0" ] || area_bad "$0 is a link"
AREA=$(cd -P -- "${0%/*}" && pwd -P) || area_bad "cannot enter the folder of $0"
SELF=$AREA/run-pushed.sh
owned "$AREA" dir 700
owned "$SELF" file
owned "$AREA/projects.conf" file
for d in clones locks log state; do owned "$AREA/$d" dir; done
if [ ! -w "$AREA" ] || [ ! -w "$AREA/locks" ] || [ ! -w "$AREA/log" ] || [ ! -w "$AREA/clones" ]; then
  echo "run-pushed: the area cannot be written, so this call ran inside the sandbox. Run exactly this, alone in its command: $SELF $P $E" >&2
  exit 5
fi

# The project's line in projects.conf (written only by the install): name url checkout.
URL=
CO=
while IFS= read -r line || [ -n "$line" ]; do
  case $line in '' | '#'*) continue ;; esac
  set -f
  f=($line)
  set +f
  [ ${#f[@]} -gt 0 ] && [ "${f[0]}" = "$P" ] || continue
  if [ ${#f[@]} -ne 3 ] || [ -n "$URL" ]; then
    echo "run-pushed: projects.conf has a bad or second line for $P; nothing ran" >&2
    exit 6
  fi
  URL=${f[1]}
  CO=${f[2]}
done <"$AREA/projects.conf"
[ -n "$URL" ] || { echo "run-pushed: no project $P in projects.conf; nothing ran" >&2; exit 6; }
if ! [[ $URL =~ $URL_RE ]] || [[ $URL == *..* ]]; then
  echo "run-pushed: $P's URL is not a GitHub https URL: $URL; nothing ran" >&2
  exit 6
fi
if ! [[ $CO =~ $CO_RE ]] || [[ $CO == *..* ]]; then
  echo "run-pushed: $P's checkout path is not a plain absolute path: $CO; nothing ran" >&2
  exit 6
fi

LOG=$AREA/log/$P.log
log() { printf '%s %s\n' "$(date -Iseconds)" "$*" >>"$LOG"; }
say() {
  printf 'run-pushed: %s\n' "$*"
  log "run-pushed: $*"
}
die() {
  local c=$1
  shift
  printf 'run-pushed: %s\n' "$*" >&2
  log "run-pushed: $*"
  exit "$c"
}

# One run per project at a time, through the whole run: a second checkout would rewrite the file
# bash is reading. The entry gets fd 9 closed, so its background children cannot hold the lock.
LOCK=$AREA/locks/$P
[ ! -L "$LOCK" ] || area_bad "$LOCK is a link"
exec 9>>"$LOCK"
if ! flock -n 9; then
  echo "run-pushed: waiting for another run of $P (at most 15 minutes)"
  flock -w 900 9 || die 8 "another run of $P held the lock for 15 minutes; nothing ran"
fi

# The clone: git only through G, which names the git folder and work tree, turns hooks, symlinks,
# fsmonitor and submodules off, checks every fetched object and allows https only.
CLONE=$AREA/clones/$P
GD=$CLONE/.git
[ -e "$CLONE" ] || mkdir -m 700 -- "$CLONE"
owned "$CLONE" dir
if [ ! -e "$GD" ] && [ ! -L "$GD" ]; then git init -q --template= -- "$CLONE" >/dev/null; fi
[ ! -L "$GD" ] && [ -d "$GD" ] || area_bad "$GD is not a folder"
G=(git -c core.hooksPath=/dev/null -c core.symlinks=false -c core.fsmonitor=false
  -c transfer.fsckObjects=true -c submodule.recurse=false "${PROTOCOLS[@]}"
  --literal-pathspecs --git-dir="$GD" --work-tree="$CLONE")
cd -- "$CLONE"

FETCHED=$AREA/log/$P.fetched
STALE=
if timeout 120 "${G[@]}" fetch -q --depth 1 --no-tags --no-recurse-submodules "$URL" \
  +refs/heads/main:refs/pushed/main </dev/null; then
  date -Iseconds >"$FETCHED.tmp"
  mv -f -- "$FETCHED.tmp" "$FETCHED"
else
  STALE=1
fi
SHA=$("${G[@]}" rev-parse -q --verify 'refs/pushed/main^{commit}' 2>/dev/null) ||
  die 4 "GitHub unreachable and no main fetched yet; nothing ran"
[[ $SHA =~ ^[0-9a-f]{40}$ ]] || die 6 "main's id is not a full sha: $SHA; nothing ran"
SHA7=${SHA:0:7}
WHEN=$(cat -- "$FETCHED" 2>/dev/null || echo "at an unknown time")
[ -z "$STALE" ] || say "GitHub unreachable: using main $SHA7 fetched $WHEN"
"${G[@]}" checkout -q -f --detach "$SHA"
"${G[@]}" clean -ffdxq

# blob_ok <path>: the path is a plain file on main (mode 100644 or 100755): not a link, which
# would make bash run the link's target, not a submodule or a folder.
blob_ok() {
  local out
  out=$("${G[@]}" ls-tree "$SHA" -- "$1" 2>/dev/null) || return 1
  case $out in *$'\n'*) return 1 ;; esac
  case $out in
    "100644 blob "*$'\t'"$1" | "100755 blob "*$'\t'"$1") return 0 ;;
  esac
  return 1
}
# compare <path>: the checkout's copy against main's. A link or anything but a plain file is not
# read; cmp gets 10 seconds. Prints same, differs or cannot read.
compare() {
  local f=$CO/$1 rc=0
  if [ -L "$f" ] || [ ! -f "$f" ]; then
    echo "cannot read"
    return 0
  fi
  timeout 10 cmp -s -- "$CLONE/$1" "$f" </dev/null || rc=$?
  case $rc in 0) echo same ;; 1) echo differs ;; *) echo "cannot read" ;; esac
}

if [ "$E" = status ]; then
  echo "run-pushed: $P main $SHA7 (fetched $WHEN)"
  shopt -s dotglob nullglob
  odd=()
  for x in "$AREA"/*; do
    case ${x##*/} in
      run-pushed.sh | projects.conf | settings-manifest.json | clones | locks | log | state) ;;
      *) odd+=("${x##*/}") ;;
    esac
  done
  shopt -u dotglob nullglob
  if [ ${#odd[@]} -eq 0 ]; then echo "run-pushed: area: ok"; else echo "run-pushed: area: unexpected ${odd[*]}"; fi
  tail_of() {
    [ -f "$2" ] && [ ! -L "$2" ] || return 0
    local l
    while IFS= read -r l; do
      echo "run-pushed: log $1 | ${l//[$'\001'-$'\037'$'\177']/?}"
    done < <(tail -n 3 -- "$2")
  }
  tail_of "$P.log" "$LOG"
  if [ -d "$AREA/state/$P" ] && [ ! -L "$AREA/state/$P" ]; then
    while IFS= read -r -d '' f; do
      tail_of "${f#"$AREA/state/$P/"}" "$f"
    done < <(find "$AREA/state/$P" -type f -name '*.log' -print0 2>/dev/null | sort -z)
  fi
  log "status"
fi

# The entry table, read from main's blob, never from a worktree file: kinds run, uses and env;
# fields are split on blanks with globbing off and checked against fixed patterns; never eval.
blob_ok ops/run-pushed.conf || die 6 "no ops/run-pushed.conf on main $SHA7 (or not a plain file); nothing ran"
mapfile -t L < <("${G[@]}" show "$SHA:ops/run-pushed.conf")
declare -A SCRIPT=() ARGS=() USES=() ENVS=()
NAMES=()
bad_line() { die 6 "ops/run-pushed.conf line $1 on main $SHA7: $2; nothing ran"; }
n=0
for line in "${L[@]}"; do
  n=$((n + 1))
  case $line in '' | '#'*) continue ;; esac
  set -f
  f=($line)
  set +f
  [ ${#f[@]} -gt 0 ] || continue
  [ ${#f[@]} -ge 2 ] || bad_line $n "too few fields"
  k=${f[0]}
  x=${f[1]}
  [[ $x =~ $NAME_RE ]] && [ "$x" != status ] || bad_line $n "bad entry name"
  case $k in
    run)
      [ ${#f[@]} -ge 3 ] || bad_line $n "run needs a script"
      [ -z "${SCRIPT[$x]+set}" ] || bad_line $n "a second run line for $x"
      for p in "${f[2]}"; do
        [[ $p =~ $PATH_RE ]] && [[ $p != /* ]] && [[ $p != *..* ]] || bad_line $n "bad path"
      done
      for a in "${f[@]:3}"; do [[ $a =~ $ARG_RE ]] || bad_line $n "bad argument"; done
      SCRIPT[$x]=${f[2]}
      ARGS[$x]="${f[*]:3}"
      NAMES+=("$x")
      ;;
    uses)
      [ ${#f[@]} -ge 3 ] || bad_line $n "uses needs a file"
      for p in "${f[@]:2}"; do
        [[ $p =~ $PATH_RE ]] && [[ $p != /* ]] && [[ $p != *..* ]] || bad_line $n "bad path"
      done
      USES[$x]="${USES[$x]:-} ${f[*]:2}"
      ;;
    env)
      [ ${#f[@]} -eq 2 ] || bad_line $n "env takes only a name"
      ENVS[$x]=1
      ;;
    *) bad_line $n "unknown kind" ;;
  esac
done
for x in "${!USES[@]}" "${!ENVS[@]}"; do
  [ -n "${SCRIPT[$x]+set}" ] || die 6 "ops/run-pushed.conf on main $SHA7: $x has no run line; nothing ran"
done
files_of() {
  set -f
  printf '%s\n' "${SCRIPT[$1]}" ${USES[$1]:-}
  set +f
}

# Each file's blob on main, against the last call's record: a change is printed and logged once.
BLOBS=$AREA/log/$P.blobs
declare -A OLD=() NEW=()
if [ -f "$BLOBS" ] && [ ! -L "$BLOBS" ]; then
  while read -r p b; do [ -z "$p" ] || OLD[$p]=$b; done <"$BLOBS"
fi
for x in "${NAMES[@]}"; do
  while IFS= read -r p; do
    b=$("${G[@]}" rev-parse -q --verify "$SHA:$p" 2>/dev/null) || continue
    NEW[$p]=$b
  done < <(files_of "$x")
done
for p in "${!NEW[@]}"; do
  if [ -n "${OLD[$p]:-}" ] && [ "${OLD[$p]}" != "${NEW[$p]}" ]; then
    say "changed since last run $p ${OLD[$p]:0:7} -> ${NEW[$p]:0:7}"
  fi
  OLD[$p]=${NEW[$p]}
done
for p in "${!OLD[@]}"; do printf '%s %s\n' "$p" "${OLD[$p]}"; done >"$BLOBS.tmp"
mv -f -- "$BLOBS.tmp" "$BLOBS"

if [ "$E" = status ]; then
  case $AREA in
    */.local/share/run-pushed) SETTINGS=${AREA%/.local/share/run-pushed}/.claude/settings.json ;;
    *) SETTINGS= ;;
  esac
  for x in "${NAMES[@]}"; do
    state=same
    while IFS= read -r p; do
      if ! blob_ok "$p"; then
        state="refused ($p is a link, a folder or missing on main)"
        break
      fi
      r=$(compare "$p")
      [ "$r" = same ] || { state="$r ($p)"; break; }
    done < <(files_of "$x")
    echo "run-pushed: entry $x: $state"
    echo "run-pushed: files $x: $(files_of "$x" | tr '\n' ' ' | sed 's/ $//')"
    c="$SELF $P $x"
    if [ -z "$SETTINGS" ]; then
      echo "run-pushed: entry $x: settings not checked (the area is not under ~/.local/share)"
    elif ! grep -qF -- "\"$c\"" "$SETTINGS" 2>/dev/null || ! grep -qF -- "\"Bash($c)\"" "$SETTINGS" 2>/dev/null; then
      echo "run-pushed: entry $x: not in settings: rerun O1"
    fi
  done
  exit 0
fi

[ -n "${SCRIPT[$E]+set}" ] || die 6 "no entry $E on main $SHA7; nothing ran"
while IFS= read -r p; do
  blob_ok "$p" || die 6 "$p on main $SHA7 is a link, a folder or missing; nothing ran"
done < <(files_of "$E")
if [ -z "$MAIN" ]; then
  while IFS= read -r p; do
    case $(compare "$p") in
      same) ;;
      differs) die 3 "$p differs from main $SHA7 (commit and let the owner push, or test it sandboxed); nothing ran" ;;
      *) die 3 "$p in the checkout cannot be compared (missing, a link or not a plain file); nothing ran" ;;
    esac
  done < <(files_of "$E")
fi

# env entries: the checkout's .env, linked (never copied) when it is a plain file, so the real file
# stays under the sandbox's read mask and the install's write protection.
if [ -n "${ENVS[$E]:-}" ]; then
  if [ -e "$CLONE/.env" ] || [ -L "$CLONE/.env" ]; then die 6 "main holds a .env; nothing ran"; fi
  if [ -f "$CO/.env" ] && [ ! -L "$CO/.env" ]; then
    ln -s -- "$CO/.env" "$CLONE/.env"
  else
    say "warning: no .env in the checkout; alerts that need it are off"
  fi
fi

STATE=$AREA/state/$P
[ -e "$STATE" ] || mkdir -m 700 -- "$STATE"
owned "$STATE" dir
say "$P $E${MAIN:+ --main} from main $SHA7 (fetched $WHEN)"
set -f
args=(${ARGS[$E]})
set +f
rc=0
env -i PATH="$PATH" HOME="$HOME" USER="$USER" LOGNAME="$LOGNAME" LANG=C.UTF-8 \
  GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null GIT_TERMINAL_PROMPT=0 \
  XDG_STATE_HOME="$STATE" RUN_PUSHED_PROJECT="$P" RUN_PUSHED_ENTRY="$E" RUN_PUSHED_SHA="$SHA" \
  /bin/bash "$CLONE/${SCRIPT[$E]}" "${args[@]}" </dev/null 9>&- || rc=$?
log "$E${MAIN:+ --main} $SHA7 entry exit $rc"
exit "$rc"
