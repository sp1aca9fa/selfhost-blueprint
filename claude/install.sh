#!/bin/bash
export PATH=/usr/local/bin:/usr/bin:/bin
# The two lines above come first: bash by its own path and a fixed PATH, so no command (bash, env, git)
# is found in the caller's folder (./bin, often the main checkout) or another session-writable one.
# Links this blueprint's shared agents and commands into the user's Claude Code folder
# (${CLAUDE_CONFIG_DIR:-~/.claude}/agents and /commands), so every project on this machine sees them.
# The links point into the base: its own clone at <main checkout>-base, with its own .git, detached
# at the main commit the owner names, and read-only, so a branch, a local commit or an uncommitted
# edit in the main checkout is never live (W53, G33).
#
# A session can write the main checkout, its .git and its claude/install.sh, so this script never runs
# git there and runs only from a clone the owner made, in the owner's own shell (claude/README.md):
#   first install, from a fresh clone at <sha>, main's current head on GitHub; the owner's line checks
#   that itself (K1), since the copy it runs is <sha>'s own and a branch's copy would skip its checks:
#     cd ~ && T=$(mktemp -d /tmp/bp.XXXXXX) && git clone --no-checkout <GitHub URL> "$T/bp" &&
#       git -C "$T/bp" checkout -q --detach <sha> &&
#       { [ "$(git -C "$T/bp" rev-parse refs/remotes/origin/main)" = <sha> ] || { echo 'that sha is not main on GitHub now'; false; }; } &&
#       { grep -qF -- --main= "$T/bp/claude/install.sh" || { echo 'that sha predates G33'; false; }; } &&
#       "$T/bp/claude/install.sh" --main=<main checkout> <sha>
#   every other mode, as cd ~ && "<main checkout>-base/claude/install.sh":
#     (nothing)                 re-run: show the links, keep the base, link (also the way back to the
#                               base after the undo's relink)
#     --check                   show the links and the base against origin's main now; change nothing
#     --advance <sha>           move the base forward to <sha> (a descendant of it)
#     --reseat <sha>            move the base to <sha> after an amend or rebase
#     --reseat --repair <sha>   the same for an edited or writable base; saves its changed files in
#                               <main checkout>-base-repair-<stamp>/
#     a move plus --installer-read=<id>, after reading the install.sh change printed with <id>
#
# <sha> is main's full 40-hex commit id, from the owner's own `git -c core.abbrev=no push` output or
# the merge commit's GitHub page, never from a ref or FETCH_HEAD in the main checkout: a session can
# grind a planted commit to match any short prefix. The base fetches origin's main from origin's URL
# (the fresh clone's, on GitHub, kept in the base's own config) with every object re-hashed, and takes
# <sha> only when it is that commit or on its first-parent chain. Every run that can relink or move
# ends with the links and the base against origin's main now: exit 0 only at `base: <main
# checkout>-base: current`.
# Only the owner moves the base. Sessions run sandboxed and cannot write the base; never add it to any
# allowWrite. A real folder, or a link outside this blueprint, at either place is refused and nothing
# changes. Undo: claude/README.md.
set -euo pipefail
main() {
  export GIT_NO_REPLACE_OBJECTS=1 LC_ALL=C GIT_PAGER=cat
  g() { git -c core.hooksPath=/dev/null -c core.fsmonitor=false "$@"; }
  die() { echo "install.sh: $*" >&2; exit 1; }
  vis() { printf '%s' "$1" | cat -v; } # a name as text: control bytes shown, never sent to the terminal
  # Origin is GitHub's (C3): never a local path, whose clone copies objects unhashed and whose spelling
  # (./, x/../, a link) no text compare can pin, nor another host.
  ghurl() { [[ $1 =~ ^(https://github\.com/|git@github\.com:|ssh://git@github\.com/)[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$ ]]; }
  # The repo's own .git (W69's fix): no commondir, or the one that fix writes, "." and one newline,
  # read by the shell, no git (read -d '' fails at the end, so a NUL byte is refused too). Any other
  # content points git at another repository's config and hooks.
  owngit() { local f=$1/.git/commondir c=''; if [ ! -e "$f" ] && [ ! -L "$f" ]; then return 0; fi
    [ -f "$f" ] && [ ! -L "$f" ] && ! IFS= read -r -d '' c <"$f" && [ "$c" = $'.\n' ]; }
  local mode here top n d t old blob self bad=0 pin='' seen='' marg='' route
  case "${1-}" in --main=?*) marg=${1#*=}; shift ;; esac
  case "${*: -1}" in --installer-read=*) seen=${*: -1}; seen=${seen#*=}; set -- "${@:1:$#-1}" ;; esac
  # The full id only: a 7-hex (or any short) prefix can be matched by a commit a session grinds.
  if [[ "${*: -1}" =~ ^[0-9a-f]{40}$ ]]; then pin=${*: -1}; set -- "${@:1:$#-1}"
  elif [[ "${*: -1}" =~ ^[0-9a-fA-F]{4,}$ ]]; then
    die "<sha> is main's full 40-hex commit id, as \`git -c core.abbrev=no push\` prints it or the merge commit's GitHub page shows it (nothing changed)"; fi
  case "$*:${pin:+sha}:${seen:+read}" in
    :: | :sha:) mode=install ;; --check::) mode=check ;; --advance:sha:*) mode=advance ;; --reseat:sha:*) mode=reseat ;;
    '--reseat --repair:sha:'*) mode=repair ;;
    *) mode=usage ;;
  esac
  # --main= goes with a first install (a pin, no mode), and a first install needs it.
  [ $mode != usage ] && [ "${marg:+1}" = "$([ $mode = install ] && [ -n "$pin" ] && echo 1)" ] ||
    die 'usage: install.sh --main=<main checkout> <sha> (first install, from a fresh clone at <sha>) | install.sh [--check | --advance <sha> | --reseat [--repair] <sha> [--installer-read=<blob id>]] (as <main checkout>-base/claude/install.sh); <sha> is 40 hex'
  CFG=${CLAUDE_CONFIG_DIR:-$HOME/.claude}; [[ $CFG = /* ]] || CFG=$PWD/$CFG
  here=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P) self="$here/${BASH_SOURCE[0]##*/}" top=${here%/*}
  cd / # no git call finds a repository in the caller's folder (often the main checkout)
  # The routes (A1, A2): the main checkout's copy, or any other, is refused before git runs anywhere.
  route="install.sh runs only as \"<main checkout>-base/claude/install.sh\", or for a first install from a fresh clone at <sha> with --main= (claude/README.md); not $(vis "$self") (nothing changed)"
  [ "${here##*/}" = claude ] && [ -d "$top/.git" ] && [ ! -L "$top/.git" ] && owngit "$top" || die "$route"
  if [ -n "$marg" ]; then
    # The main checkout (A3): the folder whose .git is a real folder, not a link or a gitfile, so not a
    # subfolder or a linked worktree. A relative path resolves from / (the cd above).
    MAIN=$(cd "$marg" 2>/dev/null && pwd -P) && [ -d "$MAIN/.git" ] && [ ! -L "$MAIN/.git" ] ||
      die "--main=$(vis "$marg") is not the main checkout: give the absolute path of the folder holding its .git folder (nothing changed)"
    # Not inside another checkout (C4): its base, a sibling, would sit in a folder a session may write.
    d=$MAIN; while [ -n "$d" ]; do d=${d%/*}
      if [ -e "$d/.git" ] || [ -L "$d/.git" ]; then
        die "--main=$(vis "$MAIN") is inside another git checkout ($(vis "${d:-/}")): give the outermost one (nothing changed)"; fi; done
    case "$top/" in "$MAIN/"*) die "$route" ;; esac
    # The fresh clone: HEAD at the pin, this script the pin's own copy, origin on GitHub.
    [ "$(g -C "$top" rev-parse HEAD)" = "$pin" ] &&
      [ "$(g -C "$top" hash-object --no-filters -- "$self")" = "$(g -C "$top" rev-parse "$pin:claude/install.sh")" ] ||
      die "$(vis "$top") is not a fresh clone at $pin with its install.sh unchanged: clone again with the first-install line in claude/README.md (nothing changed)"
    URL=$(g -C "$top" config --get remote.origin.url) || URL=''
    ghurl "$URL" || die "the fresh clone's origin is not on GitHub ($(vis "${URL:-none}")): clone from https://github.com/<owner>/<repo>, git@github.com:<owner>/<repo> or ssh://git@github.com/<owner>/<repo> (nothing changed)"
  else
    # The base's copy: <main checkout>-base, whose own config names that main checkout. A URL that is
    # not GitHub's is never used (state() reads that base as foreign).
    MAIN=${top%-base}
    [ "$MAIN" != "$top" ] && [ "$(g config --file "$top/.git/config" --get claudebase.main)" = "$MAIN" ] || die "$route"
    URL=$(g config --file "$top/.git/config" --get claudebase.url) || URL=''
    ghurl "$URL" || URL=''
  fi
  BASE="$MAIN-base" TIP=$pin
  # Origin's main now (C2): the one ref named exactly refs/heads/main (ls-remote's pattern also lists a
  # decoy such as refs/heads/a/refs/heads/main); empty when unreachable, read as unknown, never a guess.
  origin_main() { local l h r; ghurl "$URL" && l=$(g ls-remote -q -- "$URL" refs/heads/main 2>/dev/null) || return 0
    while IFS=$'\t' read -r h r; do
      if [ "$r" = refs/heads/main ] && [[ $h =~ ^[0-9a-f]{40}$ ]]; then echo "$h"; return 0; fi; done <<<"$l"; }
  nofilter() { local f; if f=$(g -C "$1" config --name-only --get-regexp '^filter\.'); then
    die "a filter driver is configured (${f%%$'\n'*}): it could rewrite the live texts (nothing changed)"
    elif [ $? -ne 1 ]; then die "git config failed in $1"; fi; }
  perms() { find "$BASE" \( -path "$BASE/private" -o -path "$BASE/.git" \) -prune -o ! -type l -exec chmod "$1" {} +; }
  rw() { find "$BASE" \( -path "$BASE/private" -o -path "$BASE/.git" \) -prune -o ! -type l -perm /222 -print -quit; }
  # Every failure exits 1; once guard has run, every exit (Ctrl-C included) leaves the base read-only.
  RO='' NEW='' && trap 'r=$?; [ -z "$NEW" ] || rm -rf "$NEW"; [ -z "$RO" ] || [ ! -d "$BASE" ] || { perms a-w 2>/dev/null; p=$(rw) && [ -z "$p" ]; } ||
    { echo "install.sh: the base is not read-only: run --check" >&2; r=1; }; exit $((r ? 1 : 0))' EXIT && trap 'exit 1' INT TERM
  guard() { RO=1; }
  # Origin's main, and only it (exact refspec), into the repo $1 as refs/claudebase/main, from origin's
  # URL (GitHub's only, K3) as a plain argument: index-pack re-hashes every object it receives. The pin
  # must be that commit or one on its first-parent chain (C2, K2): one only on a branch, a pull request
  # or a fork is never fetched, and an inner commit of a merged branch (one reverted inside the branch
  # included) is no state main ever had; both are refused. The list is read whole first: grep -q
  # closing the pipe early would fail rev-list under pipefail.
  fetch() { local l; ghurl "$URL" || die "origin is not on GitHub ($(vis "${URL:-none}")): nothing moved"
    g -C "$1" -c transfer.fsckObjects=true -c protocol.version=2 fetch -q --no-tags --no-auto-gc --no-write-fetch-head -- "$URL" +refs/heads/main:refs/claudebase/main ||
      die "cannot fetch origin's main into the base: origin not reachable, a damaged object, or the base is not writable here (nothing moved)"
    l=$(g -C "$1" rev-list --first-parent refs/claudebase/main) && grep -qxF -- "$TIP" <<<"$l" ||
      die "${TIP:0:7} is not on origin's main: not pushed yet, only on another branch or inside a merged one, or not a commit (nothing moved)"; }
  # TIP's own checks, in the repo $1 that fetched it, before any checkout: agents and commands present;
  # every entry under them a file (100644 or 100755: never a link, which would serve whatever it points
  # at, nor a submodule), its name free of control bytes (C0, DEL, C1 as UTF-8), since names reach the
  # terminal; no git attribute on them or install.sh (eol, encoding, ident, -diff); install.sh an
  # executable file of plain text.
  tipok() { local l a e r
    l=$(g -C "$1" ls-tree --name-only "$TIP" -- claude/agents/ claude/commands/) &&
      grep -q '^claude/agents/[^/]*\.md$' <<<"$l" && grep -q '^claude/commands/[^/]*\.md$' <<<"$l" ||
      die "main (${TIP:0:7}) has no agents or commands: nothing changed"
    # The default format: with -z its names are raw (git 2.43 quotes %(path) in --format even with -z).
    mapfile -d '' -t e < <(g -C "$1" ls-tree -r -z "$TIP" -- claude/agents claude/commands; printf 'end %s' $?)
    [ "${e[-1]}" = 'end 0' ] || die 'git ls-tree failed (nothing changed)'
    for r in "${e[@]:0:${#e[@]}-1}"; do
      [[ ${r#*$'\t'} != *[$'\001'-$'\037'$'\177']* && $r != *$'\302'[$'\200'-$'\237']* ]] ||
        die "a name at ${TIP:0:7} holds control bytes: $(vis "${r#*$'\t'}") (nothing changed)"
      case ${r%% *} in 100644 | 100755) ;; *) die "$(vis "${r#*$'\t'}") at ${TIP:0:7} is not a plain file (mode ${r%% *}): nothing changed" ;; esac
    done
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
  # Sets ST (and STX) to the first state that applies; changes nothing. Ancestry is read in the base:
  # a TIP it does not hold yet is "stale", and no TIP (origin unreachable) is "unknown", never a guess.
  state() { local b p
    ST='' STX=''
    if [ ! -e "$BASE" ] && [ ! -L "$BASE" ]; then ST=missing; return 0; fi
    if [ -L "$BASE" ] || [ ! -d "$BASE/.git" ] || [ -L "$BASE/.git" ] || ! b=$(g -C "$BASE" rev-parse --show-toplevel 2>/dev/null) ||
      [ "$(cd "$b" && pwd -P)" != "$BASE" ] || [ "$(g -C "$BASE" rev-parse --path-format=absolute --git-common-dir)" != "$BASE/.git" ] ||
      [ "$(g -C "$BASE" config --local --get claudebase.main)" != "$MAIN" ] || [ -n "$(g -C "$BASE" remote)" ]; then
      ST=foreign; return 0; fi
    if ! ghurl "$(g -C "$BASE" config --local --get claudebase.url || true)"; then
      ST=foreign STX='made by an older install.sh or not from GitHub: remove it and install again'; return 0; fi
    nofilter "$BASE"
    if b=$(g -C "$BASE" symbolic-ref -q --short HEAD); then ST=branch STX=$b; return 0; fi
    if p=$(changed); then ST=changed STX=$p; return 0; fi
    p=$(rw) || p='(find failed)'
    if [ -n "$p" ]; then ST=writable STX=${p#"$BASE"}; STX=${STX#/}; STX=${STX:-.}; return 0; fi
    p=$(g -C "$BASE" rev-parse HEAD)
    if [ -z "$TIP" ]; then ST=unknown STX=${p:0:7}
    elif [ "$p" = "$TIP" ]; then ST=current STX=${p:0:7}
    elif ! g -C "$BASE" cat-file -e "$TIP^{commit}" 2>/dev/null; then ST=stale STX=${p:0:7}
    elif g -C "$BASE" merge-base --is-ancestor "$p" "$TIP"; then ST=behind STX=$(g -C "$BASE" rev-list --count "$p..$TIP")
    else ST=offmain STX=${p:0:7}; fi; }
  # A clean base: one a re-run links to as it is.
  clean() { case $ST in current | behind | stale | unknown | offmain) ;; *) return 1 ;; esac; }
  baseline() { local s; case $ST in
    missing) s=missing ;; foreign) s="not the base clone of this checkout${STX:+ ($STX)}" ;;
    branch) s="on branch $STX" ;; changed) s="changed: $STX" ;; writable) s="writable: $STX" ;;
    offmain) s="not on main ($STX)" ;; behind) s="behind main by $STX" ;; current) s="current at $STX" ;;
    stale) s="at $STX, not at origin's main (${TIP:0:7})" ;; unknown) s="at $STX, origin's main unknown (not reachable)" ;; esac
    echo "base: $BASE: $s"; }
  # $1 agents or commands, $2 a prefix: prints the link; 0 when it resolves to the base's folder.
  link() { local d="$CFG/$1"
    if [ -L "$d" ] && [ -e "$d" ]; then echo "$1: $2-> $(readlink "$d")"; [ "$(readlink -f "$d")" = "$BASE/claude/$1" ]
    elif [ -L "$d" ]; then echo "$1: ${2}dangling (-> $(readlink "$d"))"; return 1
    elif [ -e "$d" ]; then echo "$1: ${2}real folder"; return 1
    else echo "$1: ${2}none"; return 1; fi; }
  # Every run that can relink or move the base ends here (C2): the links, origin's main now and the base
  # against it, the base line last; exit 0 only when both links lead into the base and it is current. A
  # pin behind origin's main ends behind or stale, exit 1. Links that miss a clean base (after the undo's
  # first step, say) print the line that links them to it again (K5).
  checked() { local l=0; link agents '' || l=1; link commands '' || l=1; TIP=$(origin_main); t=${TIP:0:7}
    echo "main: ${t:-unknown}, origin's main now (a status line: move only to the sha your push printed)"
    state; [ $l = 0 ] || { bad=1; ! clean || echo "relink: cd ~ && \"$BASE/claude/install.sh\""; }
    baseline; [ "$ST" = current ] || bad=1; exit $bad; }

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
      missing:?*) NEW=$(mktemp -d "$BASE-new-XXXX") && g init -q --template= "$NEW" && g -C "$NEW" config claudebase.main "$MAIN" &&
          g -C "$NEW" config claudebase.url "$URL" || die 'cannot make the base (nothing changed)'
        fetch "$NEW"; tipok "$NEW"; nofilter "$NEW"
        g -C "$NEW" checkout -q --detach "$TIP" && mv -T "$NEW" "$BASE" || die 'cannot make the base (nothing linked)'
        NEW=''; guard ;;
      *:) clean || { baseline; die 'links untouched'; }; guard ;;
      *) baseline; die "links untouched: a base exists; relink with its own copy and no arguments, cd ~ && \"$BASE/claude/install.sh\", or move it with that copy's --advance <sha>" ;;
    esac
    privlink; perms a-w
    compgen -G "$BASE/claude/agents/*.md" >/dev/null && compgen -G "$BASE/claude/commands/*.md" >/dev/null ||
      die 'the base holds no agents or commands: links untouched'
    state; clean || { baseline; die 'links untouched'; }
    for n in agents commands; do
      d="$CFG/$n" t="$BASE/claude/$n"
      if [ -L "$d" ] && [ "$(readlink "$d")" = "$t" ]; then echo "$n: unchanged"
      else old=$(readlink "$d" || echo none); mkdir -p "$CFG"; ln -sfn "$t" "$d"; echo "$n: -> $t (was $old)"; fi
    done
    checked
  fi

  state
  case $ST in missing | foreign | branch) baseline; die 'nothing moved' ;; esac
  fetch "$BASE"; state
  case $mode:$ST in
    advance:current) echo "already at ${TIP:0:7}"; checked ;;
    advance:offmain) baseline; die 'main was amended or rebased: run --reseat <sha> (nothing moved)' ;;
    advance:behind | reseat:current | reseat:behind | reseat:offmain | repair:current | repair:behind) ;;
    repair:offmain | repair:changed | repair:writable) ;;
    advance:changed | advance:writable | reseat:changed | reseat:writable) baseline; die 'nothing moved: an edited or writable base needs --reseat --repair' ;;
    *) baseline; die 'nothing moved' ;;
  esac
  tipok "$BASE"; old=$(g -C "$BASE" rev-parse HEAD) blob=$(g -C "$BASE" rev-parse "$TIP:claude/install.sh")
  # The owner runs the base's copy at the next move, outside the sandbox: a change to it is read first,
  # every byte shown (cat -v), and the rerun names the very file read by its full blob id.
  if ! g -C "$BASE" diff --quiet --no-ext-diff --no-textconv "$old" "$TIP" -- claude/install.sh && [ "$seen" != "$blob" ]; then
    g -C "$BASE" diff --text --no-color --no-ext-diff --no-textconv "$old" "$TIP" -- claude/install.sh | cat -v
    die "claude/install.sh changes (above): read it, then rerun with --installer-read=$blob added (nothing moved)"; fi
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
