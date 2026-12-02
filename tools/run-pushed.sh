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
# A table argument never starts with '-': a script that hands it on (ssh, curl) cannot take it as an option.
ARG_RE='^[A-Za-z0-9._,:=@+/][A-Za-z0-9._,:=@+/-]*$'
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

# The project's line in projects.conf (written only by the install): name url checkout [envfile].
# The env file is the one O1's --env write-protected; only it is ever linked into a run.
URL=
CO=
ENVF=
while IFS= read -r line || [ -n "$line" ]; do
  case $line in '' | '#'*) continue ;; esac
  set -f
  f=($line)
  set +f
  [ ${#f[@]} -gt 0 ] && [ "${f[0]}" = "$P" ] || continue
  if [ ${#f[@]} -lt 3 ] || [ ${#f[@]} -gt 4 ] || [ -n "$URL" ]; then
    echo "run-pushed: projects.conf has a bad or second line for $P; nothing ran" >&2
    exit 6
  fi
  URL=${f[1]}
  CO=${f[2]}
  ENVF=${f[3]:-}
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
if [ -n "$ENVF" ] && { ! [[ $ENVF =~ $CO_RE ]] || [[ $ENVF == *..* ]] || [[ $ENVF != "$CO"/* ]]; }; then
  echo "run-pushed: $P's env file is not a plain path in its checkout: $ENVF; nothing ran" >&2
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
# compare <path>: the checkout's copy against main's. The file is read only when its real path is
# exactly the checkout's real path plus <path>, so a link anywhere on the way (the file, or a folder
# such as a linked ops/) is not followed, and only a plain file is read; cmp gets 10 seconds. Prints
# same, differs or cannot read.
compare() {
  local f=$CO/$1 rc=0 real top
  real=$(realpath -e -- "$f" 2>/dev/null) || real=
  top=$(cd -P -- "$CO" 2>/dev/null && pwd) || top=
  if [ -z "$real" ] || [ -z "$top" ] || [ "$real" != "$top/$1" ] || [ -L "$real" ] || [ ! -f "$real" ]; then
    echo "cannot read"
    return 0
  fi
  timeout 10 cmp -s -- "$CLONE/$1" "$real" </dev/null || rc=$?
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
  [ -z "$ENVF" ] || echo "run-pushed: env file: $ENVF"
  # tail_of <name> <file> <lines>: the wrapper's own log shows 3 lines, an entry's logs 20 (sessions
  # read an entry's log only here: the area is closed to them).
  tail_of() {
    [ -f "$2" ] && [ ! -L "$2" ] || return 0
    local l
    while IFS= read -r l; do
      echo "run-pushed: log $1 | ${l//[$'\001'-$'\037'$'\177']/?}"
    done < <(tail -n "$3" -- "$2")
  }
  tail_of "$P.log" "$LOG" 3
  if [ -d "$AREA/state/$P" ] && [ ! -L "$AREA/state/$P" ]; then
    while IFS= read -r -d '' f; do
      tail_of "${f#"$AREA/state/$P/"}" "$f" 20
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

# The table's and each entry file's blob on main, against the record: lines <path> <blob> <when
# first seen, epoch seconds>. A changed blob or a path new to a non-empty record is printed and logged
# once here, and every status lists it for 7 days (a session that saw the one-time line cannot hide
# it). The first record ever holds 0 as the time: it is the baseline, never shown as a change.
BLOBS=$AREA/log/$P.blobs
NOW=$(date +%s)
declare -A OLD=() SEEN=() NEW=()
if [ -f "$BLOBS" ] && [ ! -L "$BLOBS" ]; then
  while read -r p b t; do
    [ -n "$p" ] || continue
    OLD[$p]=$b
    if [[ ${t:-} =~ ^[0-9]{1,12}$ ]]; then SEEN[$p]=$t; else SEEN[$p]=0; fi
  done <"$BLOBS"
fi
HAD=${#OLD[@]}
NEW[ops/run-pushed.conf]=$("${G[@]}" rev-parse -q --verify "$SHA:ops/run-pushed.conf")
for x in "${NAMES[@]}"; do
  while IFS= read -r p; do
    b=$("${G[@]}" rev-parse -q --verify "$SHA:$p" 2>/dev/null) || continue
    NEW[$p]=$b
  done < <(files_of "$x")
done
for p in "${!NEW[@]}"; do
  if [ -z "${OLD[$p]:-}" ]; then
    if [ "$HAD" -gt 0 ]; then
      say "new on main $p ${NEW[$p]:0:7}"
      SEEN[$p]=$NOW
    else
      SEEN[$p]=0
    fi
  elif [ "${OLD[$p]}" != "${NEW[$p]}" ]; then
    say "changed since last run $p ${OLD[$p]:0:7} -> ${NEW[$p]:0:7}"
    SEEN[$p]=$NOW
  fi
  OLD[$p]=${NEW[$p]}
done
for p in "${!OLD[@]}"; do printf '%s %s %s\n' "$p" "${OLD[$p]}" "${SEEN[$p]:-0}"; done >"$BLOBS.tmp"
mv -f -- "$BLOBS.tmp" "$BLOBS"

if [ "$E" = status ]; then
  while IFS= read -r p; do
    [ -n "$p" ] || continue
    t=${SEEN[$p]:-0}
    if [ "$t" -gt 0 ] && [ $((NOW - t)) -lt $((7 * 86400)) ]; then
      echo "run-pushed: changed on main $(date -d "@$t" '+%F %R'): $p ${OLD[$p]:0:7}"
    fi
  done < <(printf '%s\n' "${!OLD[@]}" | sort)
  case $AREA in
    */.local/share/run-pushed) SETTINGS=${AREA%/.local/share/run-pushed}/.claude/settings.json ;;
    *) SETTINGS= ;;
  esac
  for x in "${NAMES[@]}"; do
    state=same
    if [ -n "${ENVS[$x]:-}" ] && [ -z "$ENVF" ]; then
      state="refused (env: no --env file recorded; rerun O1 with --env)"
    else
      # As a run: every file is checked on main first (refused wins), then compared.
      while IFS= read -r p; do
        if ! blob_ok "$p"; then
          state="refused ($p is a link, a folder or missing on main)"
          break
        fi
      done < <(files_of "$x")
      while [ "$state" = same ] && IFS= read -r p; do
        r=$(compare "$p")
        [ "$r" = same ] || state="$r ($p)"
      done < <(files_of "$x")
    fi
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

# env entries: exactly the env file O1 recorded (and write-protected) with --env, linked (never
# copied) as the run's .env when it is a plain file, so the real file stays under the sandbox's read
# mask and the install's write protection. None recorded: the entry refuses.
if [ -n "${ENVS[$E]:-}" ]; then
  [ -n "$ENVF" ] || die 6 "entry $E reads an env file but the install recorded none (rerun O1 with --env); nothing ran"
  if [ -e "$CLONE/.env" ] || [ -L "$CLONE/.env" ]; then die 6 "main holds a .env; nothing ran"; fi
  if [ -f "$ENVF" ] && [ ! -L "$ENVF" ]; then
    ln -s -- "$ENVF" "$CLONE/.env"
  else
    say "warning: no env file at $ENVF (missing, a link or not a file); alerts that need it are off"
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
