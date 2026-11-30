#!/usr/bin/env bash
# Links this blueprint's shared agents and commands into the user's Claude Code folder
# (${CLAUDE_CONFIG_DIR:-~/.claude}/agents and /commands), so every project on this machine sees them.
# The links point into the base, a worktree at <main checkout>-base, detached at origin's `main`
# and read-only, so a branch or an uncommitted edit in the main checkout is never live (W53, G33).
#
#   claude/install.sh                    make or keep the base, then link (shows the links first)
#   claude/install.sh --check            show the links and the base's state, change nothing
#   claude/install.sh --advance          move the base forward to origin's main (only from an ancestor of it)
#   claude/install.sh --reseat           move the base to main after an amend or rebase (shows the diff)
#   claude/install.sh --reseat --repair  the same for an edited or writable base; saves its changed
#                                        files under <git-common-dir>/base-repair-<stamp>/ first
#   add --installer-read to a move        after reading the change to install.sh that it printed
#
# Only the owner advances, in their own shell, at the end of the push step, with the base's own copy:
# "<main checkout>-base/claude/install.sh" --advance. Sessions run sandboxed and cannot write the base;
# never add it to any allowWrite. A real folder, or a link outside this blueprint, at either place
# is refused and nothing changes. Undo: claude/README.md.
set -euo pipefail
main() {
  export GIT_NO_REPLACE_OBJECTS=1 LC_ALL=C GIT_PAGER=cat
  g() { git -c core.hooksPath=/dev/null -c core.fsmonitor=false "$@"; }
  die() { echo "install.sh: $*" >&2; exit 1; }
  local mode here top n d t old bad=0 force=() seen=''
  [ "${*: -1}" != --installer-read ] || { seen=1; set -- "${@:1:$#-1}"; }
  case "$*" in
    '') mode=install ;; --check) mode=check ;; --advance) mode=advance ;; --reseat) mode=reseat ;;
    '--reseat --repair') mode=repair ;; *) die 'usage: install.sh [--check | --advance | --reseat [--repair]] [--installer-read]' ;;
  esac
  here=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)
  top=$(g -C "$here" rev-parse --show-toplevel 2>/dev/null) && [ "$(cd "$top" && pwd -P)/claude" = "$here" ] ||
    die "not the claude/ folder of a git checkout: $here (nothing changed)"
  MAIN=$(g -C "$here" worktree list --porcelain); MAIN=${MAIN%%$'\n'*}; MAIN=$(cd "${MAIN#worktree }" && pwd -P)
  BASE="$MAIN-base" REF=refs/heads/main CFG="${CLAUDE_CONFIG_DIR:-$HOME/.claude}"
  COMMON=$(cd "$(g -C "$MAIN" rev-parse --path-format=absolute --git-common-dir)" && pwd -P)
  # A move takes $REF from origin: a session can move the local ref, never the config naming origin.
  if [ $mode = check ]; then TIP=$REF; else t=$(g -C "$MAIN" ls-remote origin "$REF") || die "cannot read $REF on origin (offline?): nothing changed"
    TIP=$(awk -v r="$REF" '$2 == r && $1 ~ /^[0-9a-f]+$/ { print $1 }' <<<"$t"); fi
  TIP=$(g -C "$MAIN" rev-parse -q --verify "${TIP:-none}^{commit}") || die "no commit here for $REF${t:+ on origin} (git fetch first; nothing changed)"
  nofilter() { local f; if f=$(g -C "$1" config --name-only --get-regexp '^filter\.'); then
    die "a filter driver is configured (${f%%$'\n'*}): it could rewrite the live texts (nothing changed)"
    elif [ $? -ne 1 ]; then die "git config failed in $1"; fi; }
  nofilter "$MAIN"
  perms() { find "$BASE" \( -path "$BASE/private" -o -path "$BASE/.git" \) -prune -o ! -type l -exec chmod "$1" {} +; }
  rw() { find "$BASE" \( -path "$BASE/private" -o -path "$BASE/.git" \) -prune -o ! -type l -perm /222 -print -quit; }
  # Every failure exits 1; once guard has run, every exit (Ctrl-C included) leaves the base read-only.
  RO='' && trap 'r=$?; [ -z "$RO" ] || [ ! -d "$BASE" ] || { perms a-w 2>/dev/null; p=$(rw) && [ -z "$p" ]; } || { echo "install.sh: the base is not read-only: run --check" >&2
    r=1; }; exit $((r ? 1 : 0))' EXIT && trap 'exit 1' INT TERM
  guard() { RO=1; }
  hasmd() { local l; l=$(g -C "$MAIN" ls-tree --name-only "$1" -- claude/agents/ claude/commands/) &&
    grep -q '^claude/agents/[^/]*\.md$' <<<"$l" && grep -q '^claude/commands/[^/]*\.md$' <<<"$l"; }
  # Attributes (eol, encoding, ident) rewrite what a checkout writes while status stays clean.
  noattr() { local a; a=$(g -C "$MAIN" ls-tree -r -z --name-only "$TIP" -- claude/agents claude/commands |
    g -C "$MAIN" check-attr --source "$TIP" -a -z --stdin | tr '\0' ' ') || die 'git check-attr failed (nothing changed)'
    [ -z "$a" ] || die "git attributes apply to the live texts (${a:0:100}): nothing changed"; }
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
  # Sets ST (and STX) to the first state that applies; changes nothing.
  state() { local wl b p
    ST='' STX=''
    if [ ! -e "$BASE" ] && [ ! -L "$BASE" ]; then wl=$(g -C "$MAIN" worktree list --porcelain)
      case $'\n'"$wl"$'\n' in *$'\n'"worktree $BASE"$'\n'*) ST=registered ;; *) ST=missing ;; esac; return 0; fi
    if [ -L "$BASE" ] || [ ! -d "$BASE" ] || ! b=$(g -C "$BASE" rev-parse --show-toplevel 2>/dev/null) ||
      [ "$(cd "$b" && pwd -P)" != "$BASE" ] ||
      [ "$(cd "$(g -C "$BASE" rev-parse --path-format=absolute --git-common-dir)" && pwd -P)" != "$COMMON" ]; then
      ST=foreign; return 0; fi
    nofilter "$BASE"
    if b=$(g -C "$BASE" symbolic-ref -q --short HEAD); then ST=branch STX=$b; return 0; fi
    if p=$(changed); then ST=changed STX=$p; return 0; fi
    p=$(rw) || p='(find failed)'
    if [ -n "$p" ]; then ST=writable STX=${p#"$BASE"}; STX=${STX#/}; STX=${STX:-.}; return 0; fi
    p=$(g -C "$BASE" rev-parse HEAD)
    if [ "$p" = "$TIP" ]; then ST=current STX=${p:0:7}
    elif g -C "$MAIN" merge-base --is-ancestor "$p" "$TIP"; then ST=behind STX=$(g -C "$MAIN" rev-list --count "$p..$TIP")
    else ST=offmain STX=${p:0:7}; fi; }
  baseline() { local s; case $ST in
    missing) s=missing ;; registered) s='missing (registered)' ;; foreign) s='not a worktree of this repo' ;;
    branch) s="on branch $STX" ;; changed) s="changed: $STX" ;; writable) s="writable: $STX" ;;
    offmain) s="not on main ($STX)" ;; behind) s="behind main by $STX" ;; current) s="current at $STX" ;; esac
    echo "base: $BASE: $s"; }
  # $1 agents or commands, $2 a prefix: prints the link; 0 when it resolves to the base's folder.
  link() { local d="$CFG/$1"
    if [ -L "$d" ] && [ -e "$d" ]; then echo "$1: $2-> $(readlink "$d")"; [ "$(readlink -f "$d")" = "$BASE/claude/$1" ]
    elif [ -L "$d" ]; then echo "$1: ${2}dangling (-> $(readlink "$d"))"; return 1
    elif [ -e "$d" ]; then echo "$1: ${2}real folder"; return 1
    else echo "$1: ${2}none"; return 1; fi; }
  checked() { link agents '' || bad=1; link commands '' || bad=1; state; baseline; [ "$ST" = current ] || bad=1; exit $bad; }

  if [ $mode = check ]; then checked; fi
  exec 9>"$COMMON/base.lock"; flock -n 9 || die 'another install.sh holds the base lock'
  if [ $mode = install ]; then
    for n in agents commands; do
      d="$CFG/$n"; link $n 'now ' || true
      if [ -e "$d" ] && [ ! -L "$d" ]; then echo "  $d is a real folder: move it aside first" >&2; bad=1
      elif [ -L "$d" ]; then t=$(readlink -m "$d")
        [ "$t" = "$MAIN/claude/$n" ] || [ "$t" = "$BASE/claude/$n" ] || { echo "  $d points outside this blueprint" >&2; bad=1; }; fi
    done
    [ $bad = 0 ] || die 'refused: nothing changed'
    state
    case $ST in
      missing | registered) hasmd "$TIP" || die "main has no agents or commands: nothing changed"
        noattr
        [ $ST = missing ] || force=(-f -f)
        guard; g -C "$MAIN" worktree add -q "${force[@]}" --detach "$BASE" "$TIP"
        g -C "$MAIN" worktree lock --reason 'the live agents and commands (claude/install.sh)' "$BASE" ;;
      current | behind) guard ;;
      *) baseline; die 'links untouched' ;;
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
    baseline; [ $ST = current ] || echo 'run --advance to bring it to main'; exit 0
  fi

  state
  case $mode:$ST in
    advance:current) baseline; echo 'already at main'; exit 0 ;;
    advance:offmain) baseline; die 'main was amended or rebased: run --reseat (nothing moved)' ;;
    advance:behind | reseat:current | reseat:behind | reseat:offmain | repair:current | repair:behind) ;;
    repair:offmain | repair:changed | repair:writable) ;;
    reseat:changed | reseat:writable) baseline; die 'nothing moved: an edited or writable base needs --reseat --repair' ;;
    *) baseline; die 'nothing moved' ;;
  esac
  hasmd "$TIP" || die "main (${TIP:0:7}) has no agents or commands: the base is unchanged"
  noattr; old=$(g -C "$BASE" rev-parse HEAD)
  # The owner runs the base's copy at the next move, outside the sandbox: a change to it is read first.
  if [ -z "$seen" ] && ! g -C "$MAIN" diff --quiet --no-ext-diff --no-textconv "$old" "$TIP" -- claude/install.sh; then
    g -C "$MAIN" diff --no-ext-diff --no-textconv "$old" "$TIP" -- claude/install.sh
    die 'claude/install.sh changes (above): read it, then rerun with --installer-read added (nothing moved)'; fi
  guard
  if [ $mode = repair ]; then
    d=$(mktemp -d "$COMMON/base-repair-$(date -u +%Y%m%dT%H%M%SZ)-XXXX")
    g -C "$BASE" diff --binary HEAD >"$d/diff.patch"
    (cd "$BASE" && { g status --porcelain -z --no-renames --untracked-files=all --ignored -- . ':(exclude)private' |
      while IFS= read -r -d '' t; do echo "${t:3}"; done; g ls-files -v | sed -n 's/^[a-zS] //p'
      echo claude/agents; echo claude/commands; } | while IFS= read -r t; do
      if [ -e "$t" ] || [ -L "$t" ]; then cp -R --parents --no-preserve=mode -- "$t" "$d/"; fi; done)
    echo "saved the base's changed files and its diff in $d"
  fi
  echo "base: ${old:0:7} -> ${TIP:0:7}"; g -C "$MAIN" diff --stat "$old" "$TIP" -- claude/
  chmod u+w "$BASE" 2>/dev/null || die 'cannot write the base: run this in your own shell, not in a sandboxed session'
  perms u+w
  if [ $mode = repair ]; then
    g -C "$BASE" ls-files -v | sed -n 's/^[a-zS] //p' | g -C "$BASE" update-index --no-assume-unchanged --no-skip-worktree --stdin
    g -C "$BASE" checkout -q --force --detach "$TIP" && g -C "$BASE" clean -q -ffdx -e /private ||
      die 'the checkout failed: the base is read-only again; run --check'
  else g -C "$BASE" checkout -q --detach "$TIP" || die 'the checkout failed: the base is read-only again; run --check'; fi
  privlink; perms a-w
  [ $mode != advance ] || echo "base: ${old:0:7} -> ${TIP:0:7} ($(g -C "$MAIN" rev-list --count "$old..$TIP") commits)"
  checked
}
main "$@"
