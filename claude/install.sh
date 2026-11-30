#!/usr/bin/env bash
# Links this blueprint's shared agents and commands into the user's Claude Code folder
# (${CLAUDE_CONFIG_DIR:-~/.claude}/agents and /commands), so every project on this machine sees them.
# The links point into the base: its own clone at <main checkout>-base, with its own .git, detached
# at the main commit the owner names, and read-only, so a branch, a local commit or an uncommitted
# edit in the main checkout is never live (W53, G33).
#
#   claude/install.sh <sha>                   first install: make the base at <sha>, then link
#   claude/install.sh                         re-run: show the links, keep the base, link
#   claude/install.sh --check                 show the links and the base's state, change nothing
#   claude/install.sh --advance <sha>         move the base forward to <sha> (a descendant of it)
#   claude/install.sh --reseat <sha>          move the base to <sha> after an amend or rebase
#   claude/install.sh --reseat --repair <sha> the same for an edited or writable base; saves its
#                                             changed files in <main checkout>-base-repair-<stamp>/
#   add --installer-read=<id> to a move       after reading the change to install.sh printed with <id>
#
# <sha> is main's commit as the owner's own push printed it (7 to 40 hex). A move fetches it from the
# main checkout's .git with every object re-hashed, so an object planted there fails the move;
# nothing goes to the network. --check compares with refs/remotes/origin/main as last fetched, which a
# session can move: it is a status line, never a reason to move (known limit).
# Only the owner moves the base, in their own shell, at the end of the push step, with the base's own
# copy: "<main checkout>-base/claude/install.sh" --advance <sha>. Sessions run sandboxed and cannot
# write the base; never add it to any allowWrite. A real folder, or a link outside this blueprint, at
# either place is refused and nothing changes. Undo: claude/README.md.
set -euo pipefail
main() {
  export GIT_NO_REPLACE_OBJECTS=1 LC_ALL=C GIT_PAGER=cat
  g() { git -c core.hooksPath=/dev/null -c core.fsmonitor=false "$@"; }
  die() { echo "install.sh: $*" >&2; exit 1; }
  local mode here top n d t old blob bad=0 pin='' seen=''
  case "${*: -1}" in --installer-read=*) seen=${*: -1}; seen=${seen#*=}; set -- "${@:1:$#-1}" ;; esac
  [[ ! "${*: -1}" =~ ^[0-9a-f]{7,40}$ ]] || { pin=${*: -1}; set -- "${@:1:$#-1}"; }
  case "$*:${pin:+sha}:${seen:+read}" in
    :: | :sha:) mode=install ;; --check::) mode=check ;; --advance:sha:*) mode=advance ;; --reseat:sha:*) mode=reseat ;;
    '--reseat --repair:sha:'*) mode=repair ;;
    *) die 'usage: install.sh [<sha> | --check | --advance <sha> | --reseat [--repair] <sha>] [--installer-read=<id>]' ;;
  esac
  here=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)
  top=$(g -C "$here" rev-parse --show-toplevel 2>/dev/null) && [ "$(cd "$top" && pwd -P)/claude" = "$here" ] ||
    die "not the claude/ folder of a git checkout: $here (nothing changed)"
  # Run from the base, its own config names the main checkout; else the first worktree of this repo.
  if ! MAIN=$(g -C "$here" config --local --get claudebase.main); then
    MAIN=$(g -C "$here" worktree list --porcelain); MAIN=${MAIN%%$'\n'*}; MAIN=${MAIN#worktree }; fi
  MAIN=$(cd "$MAIN" && pwd -P) && BASE="$MAIN-base" CFG="${CLAUDE_CONFIG_DIR:-$HOME/.claude}" AT=$MAIN
  URL="file://$(g -C "$MAIN" rev-parse --absolute-git-dir)"
  if [ -n "$pin" ]; then # an object id only, never a ref of that name (refs are session-writable)
    t=$(g -C "$MAIN" rev-parse --disambiguate="$pin" | while read -r d; do
      [ "$(g -C "$MAIN" cat-file -t "$d")" != commit ] || echo "$d"; done) || t=''
    [[ "$t" =~ ^[0-9a-f]{40}$ ]] || die "no single commit $pin in $MAIN (nothing changed)"; TIP=$t
  elif [ $mode = install ] && [ ! -e "$BASE" ] && [ ! -L "$BASE" ]; then
    die "no base yet: run install.sh <sha>, with main's commit from your push output (nothing changed)"
  else TIP=$(g -C "$MAIN" rev-parse -q --verify 'refs/remotes/origin/main^{commit}') ||
    die 'no refs/remotes/origin/main here (git fetch first; nothing changed)'; fi
  nofilter() { local f; if f=$(g -C "$1" config --name-only --get-regexp '^filter\.'); then
    die "a filter driver is configured (${f%%$'\n'*}): it could rewrite the live texts (nothing changed)"
    elif [ $? -ne 1 ]; then die "git config failed in $1"; fi; }
  perms() { find "$BASE" \( -path "$BASE/private" -o -path "$BASE/.git" \) -prune -o ! -type l -exec chmod "$1" {} +; }
  rw() { find "$BASE" \( -path "$BASE/private" -o -path "$BASE/.git" \) -prune -o ! -type l -perm /222 -print -quit; }
  # Every failure exits 1; once guard has run, every exit (Ctrl-C included) leaves the base read-only.
  RO='' NEW='' && trap 'r=$?; [ -z "$NEW" ] || rm -rf "$NEW"; [ -z "$RO" ] || [ ! -d "$BASE" ] || { perms a-w 2>/dev/null; p=$(rw) && [ -z "$p" ]; } ||
    { echo "install.sh: the base is not read-only: run --check" >&2; r=1; }; exit $((r ? 1 : 0))' EXIT && trap 'exit 1' INT TERM
  guard() { RO=1; }
  # Into the repo $1, from the main checkout's .git: index-pack re-hashes every object it receives.
  fetch() { g -C "$1" -c transfer.fsckObjects=true -c protocol.version=2 fetch -q --no-tags --no-auto-gc --no-write-fetch-head "$URL" "$TIP" ||
    die "cannot fetch ${TIP:0:7} into the base: a damaged or planted object in $MAIN's .git, or the base is not writable here (nothing moved)"; }
  # TIP's own checks, in the repo $1 that fetched it: agents and commands present; no git attribute on
  # them or install.sh (eol, encoding, ident, -diff); install.sh an executable file of plain text.
  tipok() { local l a
    l=$(g -C "$1" ls-tree --name-only "$TIP" -- claude/agents/ claude/commands/) &&
      grep -q '^claude/agents/[^/]*\.md$' <<<"$l" && grep -q '^claude/commands/[^/]*\.md$' <<<"$l" ||
      die "main (${TIP:0:7}) has no agents or commands: nothing changed"
    a=$(g -C "$1" ls-tree -r -z --name-only "$TIP" -- claude/agents claude/commands claude/install.sh |
      g -C "$1" check-attr --source "$TIP" -a -z --stdin | tr '\0' ' ') || die 'git check-attr failed (nothing changed)'
    [ -z "$a" ] || die "git attributes apply to the live texts or install.sh (${a:0:100}): nothing changed"
    [ "$(g -C "$1" ls-tree --format='%(objectmode)' "$TIP" -- claude/install.sh)" = 100755 ] ||
      die "claude/install.sh at ${TIP:0:7} is not an executable file (a link?): nothing changed"
    [ "$(g -C "$1" cat-file blob "$TIP:claude/install.sh" | tr -d '\11\12\40-\176\200-\377' | wc -c)" = 0 ] ||
      die "claude/install.sh at ${TIP:0:7} holds control bytes (only text, tab and newline): nothing changed"; }
  privlink() { if [ -L "$BASE/private" ] && [ "$(readlink "$BASE/private")" = "$MAIN/private" ]; then return 0
    elif [ -e "$BASE/private" ] || [ -L "$BASE/private" ]; then die "$BASE/private is not the link to $MAIN/private"; fi
    chmod u+w "$BASE"; ln -s "$MAIN/private" "$BASE/private"; }
  # The first live file whose bytes differ from HEAD's tree, by hash, so fsmonitor, a filter or an
  # index flag cannot hide it from status; nothing when all match.
  content() { local want have='' f files=()
    want=$(g -c core.quotePath=false -C "$BASE" ls-tree -r --format='%(objectname) %(path)' HEAD -- claude/agents claude/commands)
    mapfile -t files < <(cd "$BASE" && find claude/agents claude/commands ! -type d 2>/dev/null)
    for f in "${files[@]}"; do [ ! -L "$BASE/$f" ] && [ -f "$BASE/$f" ] || { echo "$f (not a regular file)"; return 0; }; done
    [ ${#files[@]} -eq 0 ] || have=$(printf '%s\n' "${files[@]}" | g -C "$BASE" hash-object --no-filters --stdin-paths |
      paste -d' ' - <(printf '%s\n' "${files[@]}"))
    f=$(comm -3 <(printf '%s' "$want" | sort) <(printf '%s' "$have" | sort)); f=${f%%$'\n'*}; f=${f#$'\t'}; echo "${f#* }"; }
  # Prints what changed in the base and returns 0; returns 1 when clean. A failed check counts as changed.
  changed() { local s
    s=$(g -C "$BASE" status --porcelain --no-renames --untracked-files=all --ignored -- . ':(exclude)private') ||
      { echo '(git status failed)'; return 0; }
    [ -z "$s" ] || { s=${s%%$'\n'*}; echo "${s:3}"; return 0; }
    s=$(g -C "$BASE" ls-files -v | sed -n 's/^[a-zS] //p') || { echo '(git ls-files failed)'; return 0; }
    [ -z "$s" ] || { echo "${s%%$'\n'*} (index flag)"; return 0; }
    if [ -e "$BASE/private" ] || [ -L "$BASE/private" ]; then
      [ "$(readlink "$BASE/private")" = "$MAIN/private" ] || { echo 'private (not the link to the main checkout)'; return 0; }; fi
    s=$(content) || s='(content check failed)'; [ -z "$s" ] || { echo "$s"; return 0; }
    return 1; }
  # Sets ST (and STX) to the first state that applies; changes nothing. Ancestry is read in $AT: the
  # main checkout for a status line, the base itself once it holds TIP.
  state() { local b p
    ST='' STX=''
    if [ ! -e "$BASE" ] && [ ! -L "$BASE" ]; then ST=missing; return 0; fi
    if [ -L "$BASE" ] || [ ! -d "$BASE/.git" ] || [ -L "$BASE/.git" ] || ! b=$(g -C "$BASE" rev-parse --show-toplevel 2>/dev/null) ||
      [ "$(cd "$b" && pwd -P)" != "$BASE" ] || [ "$(g -C "$BASE" rev-parse --path-format=absolute --git-common-dir)" != "$BASE/.git" ] ||
      [ "$(g -C "$BASE" config --local --get claudebase.main)" != "$MAIN" ] || [ -n "$(g -C "$BASE" remote)" ]; then
      ST=foreign; return 0; fi
    nofilter "$BASE"
    if b=$(g -C "$BASE" symbolic-ref -q --short HEAD); then ST=branch STX=$b; return 0; fi
    if p=$(changed); then ST=changed STX=$p; return 0; fi
    p=$(rw) || p='(find failed)'
    if [ -n "$p" ]; then ST=writable STX=${p#"$BASE"}; STX=${STX#/}; STX=${STX:-.}; return 0; fi
    p=$(g -C "$BASE" rev-parse HEAD)
    if [ "$p" = "$TIP" ]; then ST=current STX=${p:0:7}
    elif g -C "$AT" merge-base --is-ancestor "$p" "$TIP" 2>/dev/null; then ST=behind STX=$(g -C "$AT" rev-list --count "$p..$TIP")
    else ST=offmain STX=${p:0:7}; fi; }
  baseline() { local s; case $ST in
    missing) s=missing ;; foreign) s='not the base clone of this checkout' ;;
    branch) s="on branch $STX" ;; changed) s="changed: $STX" ;; writable) s="writable: $STX" ;;
    offmain) s="not on main ($STX)" ;; behind) s="behind main by $STX" ;; current) s="current at $STX" ;; esac
    echo "base: $BASE: $s"; }
  # $1 agents or commands, $2 a prefix: prints the link; 0 when it resolves to the base's folder.
  link() { local d="$CFG/$1"
    if [ -L "$d" ] && [ -e "$d" ]; then echo "$1: $2-> $(readlink "$d")"; [ "$(readlink -f "$d")" = "$BASE/claude/$1" ]
    elif [ -L "$d" ]; then echo "$1: ${2}dangling (-> $(readlink "$d"))"; return 1
    elif [ -e "$d" ]; then echo "$1: ${2}real folder"; return 1
    else echo "$1: ${2}none"; return 1; fi; }
  checked() { link agents '' || bad=1; link commands '' || bad=1; state; baseline; [ "$ST" = current ] || bad=1
    [ -n "$pin" ] || echo "main: ${TIP:0:7}, refs/remotes/origin/main as last fetched"; exit $bad; }

  if [ $mode = check ]; then checked; fi
  # The lock is the main checkout folder itself, opened read-only: no file is made or followed.
  exec 9<"$MAIN"; flock -n 9 || die 'another install.sh holds the base lock'
  if [ $mode = install ]; then
    for n in agents commands; do
      d="$CFG/$n"; link $n 'now ' || true
      if [ -e "$d" ] && [ ! -L "$d" ]; then echo "  $d is a real folder: move it aside first" >&2; bad=1
      elif [ -L "$d" ]; then t=$(readlink -m "$d")
        [ "$t" = "$MAIN/claude/$n" ] || [ "$t" = "$BASE/claude/$n" ] || { echo "  $d points outside this blueprint" >&2; bad=1; }; fi
    done
    [ $bad = 0 ] || die 'refused: nothing changed'
    state
    case $ST:$pin in
      missing:?*) NEW=$(mktemp -d "$BASE-new-XXXX") && g init -q --template= "$NEW" && g -C "$NEW" config claudebase.main "$MAIN" ||
          die 'cannot make the base (nothing changed)'
        fetch "$NEW"; tipok "$NEW"; nofilter "$NEW"
        g -C "$NEW" checkout -q --detach "$TIP" && mv -T "$NEW" "$BASE" || die 'cannot make the base (nothing linked)'
        NEW=''; guard ;;
      current:* | behind:) guard ;;
      *) baseline; die "links untouched${pin:+ (a base exists: move it with --advance <sha>)}" ;;
    esac
    privlink; perms a-w
    compgen -G "$BASE/claude/agents/*.md" >/dev/null && compgen -G "$BASE/claude/commands/*.md" >/dev/null ||
      die 'the base holds no agents or commands: links untouched'
    state; [ $ST = current ] || [ $ST = behind ] || { baseline; die 'links untouched'; }
    for n in agents commands; do
      d="$CFG/$n" t="$BASE/claude/$n"
      if [ -L "$d" ] && [ "$(readlink "$d")" = "$t" ]; then echo "$n: unchanged"
      else old=$(readlink "$d" || echo none); mkdir -p "$CFG"; ln -sfn "$t" "$d"; echo "$n: -> $t (was $old)"; fi
    done
    baseline; [ $ST = current ] || echo 'run --advance <sha> to bring it to main'; exit 0
  fi

  state
  case $ST in missing | foreign | branch) baseline; die 'nothing moved' ;; esac
  fetch "$BASE"; AT=$BASE; state
  case $mode:$ST in
    advance:current) baseline; echo 'already at main'; exit 0 ;;
    advance:offmain) baseline; die 'main was amended or rebased: run --reseat <sha> (nothing moved)' ;;
    advance:behind | reseat:current | reseat:behind | reseat:offmain | repair:current | repair:behind) ;;
    repair:offmain | repair:changed | repair:writable) ;;
    reseat:changed | reseat:writable) baseline; die 'nothing moved: an edited or writable base needs --reseat --repair' ;;
    *) baseline; die 'nothing moved' ;;
  esac
  tipok "$BASE"; old=$(g -C "$BASE" rev-parse HEAD) blob=$(g -C "$BASE" rev-parse "$TIP:claude/install.sh")
  # The owner runs the base's copy at the next move, outside the sandbox: a change to it is read first,
  # every byte shown (cat -v), and the rerun names the very file read.
  if ! g -C "$BASE" diff --quiet --no-ext-diff --no-textconv "$old" "$TIP" -- claude/install.sh &&
    { [ ${#seen} -lt 7 ] || [ "${blob#"$seen"}" = "$blob" ]; }; then
    g -C "$BASE" diff --text --no-color --no-ext-diff --no-textconv "$old" "$TIP" -- claude/install.sh | cat -v
    die "claude/install.sh changes (above): read it, then rerun with --installer-read=${blob:0:7} added (nothing moved)"; fi
  guard
  if [ $mode = repair ]; then
    d=$(mktemp -d "$BASE-repair-$(date -u +%Y%m%dT%H%M%SZ)-XXXX")
    g -C "$BASE" diff --binary HEAD >"$d/diff.patch"
    (cd "$BASE" && { g status --porcelain -z --no-renames --untracked-files=all --ignored -- . ':(exclude)private' |
      while IFS= read -r -d '' t; do echo "${t:3}"; done; g ls-files -v | sed -n 's/^[a-zS] //p'
      echo claude/agents; echo claude/commands; } | while IFS= read -r t; do
      if [ -e "$t" ] || [ -L "$t" ]; then cp -R --parents --no-preserve=mode -- "$t" "$d/"; fi; done)
    echo "saved the base's changed files and its diff in $d"
  fi
  echo "base: ${old:0:7} -> ${TIP:0:7} ($(g -C "$BASE" rev-list --count "$old..$TIP") commits)"; g -C "$BASE" diff --stat "$old" "$TIP" -- claude/
  chmod u+w "$BASE" 2>/dev/null || die 'cannot write the base: run this in your own shell, not in a sandboxed session'
  perms u+w
  if [ $mode = repair ]; then
    g -C "$BASE" ls-files -v | sed -n 's/^[a-zS] //p' | g -C "$BASE" update-index --no-assume-unchanged --no-skip-worktree --stdin
    g -C "$BASE" checkout -q --force --detach "$TIP" && g -C "$BASE" clean -q -ffdx -e /private ||
      die 'the checkout failed: the base is read-only again; run --check'
  else g -C "$BASE" checkout -q --detach "$TIP" || die 'the checkout failed: the base is read-only again; run --check'; fi
  privlink; perms a-w
  checked
}
main "$@"
