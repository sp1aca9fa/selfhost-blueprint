#!/usr/bin/env bash
# vm-sync-ops: the VM's side of the box sync (W111 plan piece 2), as root, run from the host over the vmadmin key
# as `sudo /usr/local/lib/claude-vm/vm-sync-ops.sh ...` (claude-vm sync; the box's sync timer). Git runs as
# claude through gitc (timeout, the repo's own git folder as GIT_COMMON_DIR, hooks, fsmonitor, gc off), never as
# root, on the git folder repos.conf names (a submodule's under its parent's .git/modules), never through a
# .git pointer file a session can rewrite.
#   recv <repo> <MB> [none]  a bundle of the box's pc/* branches on stdin (at most <MB> MB, heads only
#                            refs/heads/pc/<name>) into refs/remotes/box/pc/*, fsck on, pruned to the bundle's
#                            heads; none: no stdin, every refs/remotes/box/pc/* removed. Exit 5: the bundle
#                            needs a commit the VM lacks (the box sends the whole branches next).
#   main <repo> [<sha>]      GitHub's main into main (what claude-vm sync did on its own before W111): origin
#                            fetched, unless origin/main is <sha> already; main moves only as a fast-forward:
#                            checked out and clean (tracked files), merge --ff-only; checked out nowhere,
#                            update-ref with the old value. A submodule (repos.conf's 5th field) is fetched only.
#   todo <repo> <sha>        root's read-only copy of the repo's to-do lists (part 2a, W135 gap 6): the paths
#                            todo.conf names, at <sha> (the box's GitHub main, never a ref of the VM's clone),
#                            into /opt/claude-vm/todo/<repo>/current (vm-base.py todo). Ends "todo <repo> <sha>
#                            installed|current", with " (without <path>, ...)" when an optional ?path was left out
#                            (W171: missing, or over 1 MiB; VM-COPY.txt in the copy says which), "todo <repo> none"
#                            (no todo.conf line) or "vm-sync-ops: FAIL: ...".
#                            Stdin (vm-usage-todos part 2): the to-do entries the owner approved on GitHub, as
#                            "approved 1 <total>", "<key> <sha>" lines newest first (at most 2000), "end"; the ones
#                            not filed yet go into root's /opt/claude-vm/todo/<repo>/NOT-FILED-YET.txt (vm-base.py
#                            unfiled). One more line then, before the last: "unfiled <repo> ok <shown> <unreadable>
#                            <not shown>" or "unfiled <repo> FAIL input|timeout|error: <why>" (the file stays as it
#                            was); the copy and the exit are as without it. Empty stdin: not told, no such line.
#   todo-state               (vm-bundle criterion 5, the install's read) one line per todo.conf list: "todo-state
#                            <list> notcloned", or "todo-state <list> <copy sha|none> <index sha|none> <index
#                            error|-> <index date>" (<state>/todo-<list>.sha and /opt/claude-vm/todo-ids/<list>/index.json,
#                            root's; a link at the list's folder or the file is not read); then "vm-sync-ops: OK: todo-state".
# Every op is refused (one FAIL line, exit 1, nothing written) while /var/lib/claude-vm/setup.sha is missing (vm-bundle
# fix round 1 item 3).
# Exits: 3 main adds a settings file the VM holds as an untracked {} stand-in ("standin <path> <full path>"
# lines; fix 1b item 28); 4 vm-settings-gate refuses main's project settings ("unsafe ..." lines; A84); 5 above;
# 6 "main waits: <why>" (main ahead of or apart from origin/main, local changes, checked out in a linked
# worktree): nothing moved, not a failure. Ends "main <repo> <sha> moved|current|fetched", "vm-sync-ops: OK:
# recv ..." or "vm-sync-ops: FAIL: ...".
#   base install|status       root's base and rules copies (vm-parity, R-3; guest-common.sh base_do): install
#   base pin [<bsha> <psha>]  the pinned ones; pin (claude-vm base-advance) fetches both repos and pins the given
#                             commits or GitHub's main (asked of GitHub: base_fetch), each pin written only once
#                             its copy installed; status: the
#                             lines claude-vm status shows. Its own op, apart from main: a failed copy never holds
#                             main back. Ends "vm-sync-ops: OK: base <op>" or "vm-sync-ops: FAIL: base <op>: ...".
set -euo pipefail
export LC_ALL=C
NAME=vm-sync-ops
. "$(dirname "$(readlink -f "$0")")/guest-common.sh"
usage() { echo "usage: vm-sync-ops recv <repo> <MB> [none] | main <repo> [<sha>] | todo <repo> <sha> [<approved entries] | todo-state | base install|status|pin [<bsha> <psha>]" >&2; exit 2; }
H40='^[0-9a-f]{40}$'
# vm-bundle fix round 1 item 3: no op while the guest setup stamp is missing. guest-setup --stop-sessions removes it
# before an install updates the guest folder (and writes it again at its end), as do a changed setup and verify's
# fail_install, so a sync started meanwhile writes nothing with half-updated code; install then runs the sync itself.
[ -f "$STAMP" ] && [ ! -L "$STAMP" ] ||
  fail "no guest setup stamp (${STAMP#"$R"}): the guest is being updated or its setup did not finish; nothing done (sudo claude-vm-install on the box ends it)"
case "${1:-}" in
  todo-state)
    [ $# = 1 ] || usage
    [ -n "$R" ] || [ "$(id -u)" = 0 ] || fail "run as root"
    read_repos
    read_todo
    for l in ${TODOR[@]+"${TODOR[@]}"}; do
      k=""; for i in "${!REPO[@]}"; do [ "${REPO[$i]}" != "$l" ] || { k="$i"; break; }; done
      [ -n "$k" ] || { echo "todo-state $l notcloned"; continue; } # not in repos.conf: no clone
      i="$k" g="$(repo_dir "$k")/.git"
      [ -z "${MOD[$i]}" ] || g="$CODE/${PARENT[$i]}/.git/modules/${MOD[$i]}"
      if [ ! -d "$g" ] || [ -L "$g" ]; then echo "todo-state $l notcloned"; continue; fi
      c="$(head -c 100 "$VMSTATE/todo-$l.sha" 2>/dev/null | head -1)" || c=""
      [[ "$c" =~ $H40 ]] && [ ! -L "$VMSTATE/todo-$l.sha" ] || c=none
      x="$(python3 -I - "$OPT/todo-ids/$l" 2>/dev/null <<'EOF'
import json, os, re, sys
try:
    d = os.open(sys.argv[1], os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    fd = os.open("index.json", os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=d)
    os.close(d)
    with os.fdopen(fd, "rb") as f:
        x = json.loads(f.read(4 << 20).decode("utf-8"))
    s = x["sha"] if re.fullmatch(r"[0-9a-f]{40}", str(x.get("sha"))) else "none"
    e = re.sub(r"[^A-Za-z0-9_.-]", "?", str(x["error"]))[:80] if "error" in x else "-"
    print(s, e or "?", re.sub(r"[^ -~]", "?", str(x.get("date", "unknown")))[:40])
except (OSError, ValueError, AttributeError, TypeError, KeyError):
    print("none unreadable unknown")
EOF
)" || x="none unreadable unknown"
      echo "todo-state $l $c $x"
    done
    echo "$NAME: OK: todo-state"; exit 0 ;;
  base)
    case "${2:-}" in
      install | status) [ $# = 2 ] ;;
      pin) [ $# = 2 ] || { [ $# = 4 ] && [[ "$3" =~ $H40 ]] && [[ "$4" =~ $H40 ]]; } ;;
      *) false ;;
    esac || usage
    [ -n "$R" ] || [ "$(id -u)" = 0 ] || fail "run as root"
    read_repos
    check_gitdirs
    if [ "$2" = status ]; then
      s=0; base_status || s=$?
      gt_ok
      [ "$s" = 0 ] || fail "base status: not all as it should be (above)"
      echo "$NAME: OK: base status"; exit 0
    fi
    s=0
    for k in base rules; do
      if [ "$2" = pin ]; then
        # base_do fetches, with the checks around it, and pins against GitHub's own answer (base_fetch)
        a="${3:-}"; [ "$k" = base ] || a="${4:-}"
        base_do "$k" pin $a || s=1
      else
        base_do "$k" install || s=1
      fi
    done
    gt_ok
    [ "$s" = 0 ] || fail "base $2: a copy was not installed (above)"
    echo "$NAME: OK: base $2"; exit 0 ;;
  recv) { [ $# = 3 ] || { [ $# = 4 ] && [ "$4" = none ]; }; } && [[ "$3" =~ ^[1-9][0-9]{0,4}$ ]] || usage ;;
  main) [ $# = 2 ] || { [ $# = 3 ] && [[ "$3" =~ ^[0-9a-f]{40}$ ]]; } || usage ;;
  todo) [ $# = 3 ] && [[ "$3" =~ $H40 ]] || usage ;;
  *) usage ;;
esac
[[ "$2" =~ ^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$ ]] && [[ "$2" != *..* ]] || usage
[ -n "$R" ] || [ "$(id -u)" = 0 ] || fail "run as root"
OP="$1" RP="$2"
# The approved entries (todo): stdin read before any child could take it. More than the cap, or not ended in 20 s: bad.
in="" bad=""
if [ "$OP" = todo ] && [ ! -t 0 ]; then
  in="$(timeout 20 head -c 262145 2>/dev/null)" || bad=1
  [ "${#in}" -le 262144 ] || bad=1
fi
# Text a session may have written (ref names, folder names), printable on one line.
cl() { printf %s "$1" | tr -c '\40-\176' '?'; }
read_repos
i=""
for j in "${!REPO[@]}"; do [ "${REPO[$j]}" != "$RP" ] || i="$j"; done
[ -n "$i" ] || fail "'$RP' is not in repos.conf"
d="$(repo_dir "$i")" g="$(repo_dir "$i")/.git"
[ -z "${MOD[$i]}" ] || g="$CODE/${PARENT[$i]}/.git/modules/${MOD[$i]}"
# Every recorded git folder still the one setup recorded (inode), before any git runs (fix 2 item 3).
check_gitdirs
[ -d "$g" ] && [ ! -L "$g" ] || fail "$RP is not cloned in the VM (no git folder ${g#"$R"})"
if [ "$OP" = todo ]; then
  read_todo
  p="$(todo_line "$RP")"
  [ -n "$p" ] || { echo "todo $RP none"; exit 0; }
  # P-9: the git folder is the one setup recorded (check_gitdirs just compared its inode), never one found anew.
  [ -f "$GITDIRS" ] && awk -F '\t' -v p="$g" '$2 == "git" && $3 == p { f = 1 } END { exit !f }' "$GITDIRS" ||
    fail "todo $RP: ${g#"$R"} is not a git folder recorded at setup (claude-vm setup-repos)"
  todo_dirs
  install -d -m 755 "$VMSTATE" || fail "cannot make ${VMSTATE#"$R"}"
  read -ra pa <<<"$p" # W171: no glob (a ?path)
  # A142 (security review finding 3): the +folders (reports, builds) go to a copy of their own, $OPT/todo-more, which
  # only the list's own repo's phone file may read (vm-settings.py); the list's copy, which TODO_SHARE also gives to
  # another repo's sessions, holds none of them. That copy is made first, from the whole row (its checks as before:
  # a row it refuses stops here, the list's copy untouched); what it went without names the list's too.
  li=("${pa[@]:0:2}") w=""
  for x in "${pa[@]:2}"; do [ "${x:0:1}" = + ] || li+=("$x"); done
  if [ "${#li[@]}" != "${#pa[@]}" ]; then
    install -d -m 755 "$VMSTATE/more" || fail "cannot make ${VMSTATE#"$R"}/more"
    s=0 && o="$(python3 -I "$GLIB/vm-base.py" todo "$g" "$3" "$RP" "$OPT/todo-more" "$VMSTATE/more" "${pa[@]}" 2>&1)" || s=$?
    o="$(tail -1 <<<"$o" | tr -c '\40-\176\n' '?')"
    [ "$s" = 0 ] && [[ "$o" =~ ^todo\ $RP\ $3\ (installed|current)(\ \(without\ [^()]+\))?$ ]] || fail "todo $RP: ${o#vm-base: FAIL: }"
    w="${BASH_REMATCH[2]}"
  fi
  s=0 && o="$(python3 -I "$GLIB/vm-base.py" todo "$g" "$3" "$RP" "$OPT/todo" "$VMSTATE" "${li[@]}" 2>&1)" || s=$?
  o="$(tail -1 <<<"$o" | tr -c '\40-\176\n' '?')"
  [ "$s" = 0 ] && [[ "$o" =~ ^todo\ $RP\ $3\ (installed|current)(\ \(without\ [^()]+\))?$ ]] || fail "todo $RP: ${o#vm-base: FAIL: }"
  c="${BASH_REMATCH[1]}${w:-${BASH_REMATCH[2]}}"
  if [ -n "$in$bad" ]; then
    # Its own time limits (a session can put a FIFO where an object was): GT ends that git, 60 s the whole step.
    s=3 o=""
    [ -n "$bad" ] || { s=0 && o="$(GT=20 timeout -k 5 60 python3 -I "$GLIB/vm-base.py" unfiled "$g" "$3" "$RP" "$OPT/todo" "${pa[1]:-}" <<<"$in" 2>&1)" || s=$?; }
    o="$(tail -1 <<<"$o" | tr -c '\40-\176\n' '?')"
    case "$s" in
      0) [[ "$o" =~ ^unfiled\ $RP\ ok\ [0-9]+\ [0-9]+\ [0-9]+$ ]] || o="unfiled $RP FAIL error: no answer" ;;
      3) o="unfiled $RP FAIL input" ;;
      124 | 137) o="unfiled $RP FAIL timeout" ;;
      *) o="${o#vm-base: FAIL: }" o="unfiled $RP FAIL error: ${o:0:200}" ;;
    esac
    echo "$o"
  fi
  echo "todo $RP $3 $c"
  exit 0
fi
# No link where git writes the box's or origin's refs: git, as claude, would write through it wherever it
# points (fetch_pre, shared with the base pin's fetch).
# The sandbox also denies refs/remotes and logs/refs/remotes whole (part 2a re-review A), closing the seconds
# between this check and the fetch.
e="$(fetch_pre "$g")" || fail "$e"
G=(gitc "$g" -C "$g" --git-dir="$g")

if [ "$OP" = recv ]; then
  if [ "${4:-}" = none ]; then
    t="$(mktemp)"
    "${G[@]}" for-each-ref --format='delete %(refname)' refs/remotes/box/pc/ >"$t" || { rm -f "$t"; fail "cannot list refs/remotes/box/pc in $RP"; }
    n="$(wc -l <"$t")"
    "${G[@]}" update-ref --stdin <"$t" || { rm -f "$t"; fail "cannot remove refs/remotes/box/pc/* in $RP"; }
    rm -f "$t"
    gt_ok
    echo "$NAME: OK: recv $RP: none, $n removed"
    exit 0
  fi
  # The bundle: root's file in a folder only root writes (0711: claude reads the file by its name only).
  TD="$R/var/lib/claude-vm/sync-tmp" MAXB=$(($3 << 20))
  [ ! -L "$TD" ] || fail "${TD#"$R"} is a link"
  install -d -m 711 "$TD" && chmod 711 "$TD" || fail "cannot make ${TD#"$R"}"
  BF="$(mktemp "$TD/recv.XXXXXX")" || fail "cannot write in ${TD#"$R"}"
  trap 'rm -rf -- "$GTM" "$BF"' EXIT
  head -c $((MAXB + 1)) >"$BF" || fail "cannot write the bundle in ${TD#"$R"}"
  [ "$(stat -c %s "$BF")" -le "$MAXB" ] || fail "the bundle is over $3 MB: nothing taken"
  chmod 644 "$BF"
  heads="$("${G[@]}" bundle list-heads "$BF")" && [ -n "$heads" ] || fail "not a bundle with branches: nothing taken"
  # git check-ref-format's rules on that character set, here (a gitc call costs its 1 s live-parent wait)
  while read -r s ref; do
    [[ "$s" =~ ^[0-9a-f]{40}$ ]] && [[ "$ref" =~ ^refs/heads/pc/[A-Za-z0-9_][A-Za-z0-9._/-]{0,195}$ ]] &&
      [[ "$ref/" != *..* && "$ref/" != *//* && "$ref/" != */.* && "$ref/" != *./ && "$ref/" != *.lock/* ]] ||
      fail "the bundle holds '$(cl "$s $ref")', not only refs/heads/pc/<name>: nothing taken"
  done <<<"$heads"
  s=0 o="$("${G[@]}" bundle verify "$BF" 2>&1)" || s=$?
  if [ "$s" != 0 ]; then
    [ "$s" = 124 ] || ! grep -q 'lacks these prerequisite commits' <<<"$o" || { echo "$NAME: the bundle needs commits $RP lacks: send the whole branches"; exit 5; }
    fail "the bundle does not verify in $RP: $(cl "$(tail -1 <<<"$o")")"
  fi
  # fsck first: git before 2.46 (Ubuntu 24.04's 2.43) skips it on a fetch from a bundle, whatever the config. The
  # pack after the header's empty line, index-pack --strict as claude into a folder of its own (the repo's objects
  # an alternate): the repo gets nothing from it, only the verdict. Then the fetch: all refs or none; a bundle is
  # a local file to git (protocol file), nothing else allowed.
  Q="$(mktemp -d "$TD/q.XXXXXX")" && chown claude:claude "$Q" || fail "cannot make a folder in ${TD#"$R"}"
  trap 'rm -rf -- "$GTM" "$BF" "$Q"' EXIT
  n="$(grep -a -b -m1 -x '' "$BF" | cut -d: -f1)" && [ -n "$n" ] || fail "not a bundle (no header end): nothing taken"
  qgit() { local AS=("${AS[@]}" "GIT_OBJECT_DIRECTORY=$Q" "GIT_ALTERNATE_OBJECT_DIRECTORIES=$g/objects"); "${G[@]}" "$@"; }
  tail -c +$((n + 2)) "$BF" | qgit index-pack --strict --stdin --fix-thin >/dev/null ||
    fail "the bundle's objects fail git's checks (fsck) in $RP: nothing taken"
  "${G[@]}" -c transfer.fsckObjects=true -c fetch.fsckObjects=true -c protocol.allow=never -c protocol.file.allow=always \
    fetch --quiet --atomic --prune --no-tags --no-write-fetch-head --no-recurse-submodules "$BF" '+refs/heads/pc/*:refs/remotes/box/pc/*' ||
    fail "the fetch from the bundle into $RP failed (fsck?): no ref changed"
  gt_ok
  echo "$NAME: OK: recv $RP: $(wc -l <<<"$heads") pc branches"
  exit 0
fi

# main
om() { "${G[@]}" rev-parse -q --verify 'refs/remotes/origin/main^{commit}'; }
o="$(om)" || o=""
if [ -z "${3:-}" ] || [ "$o" != "$3" ]; then
  "${G[@]}" fetch --quiet --prune --no-tags --no-write-fetch-head --no-recurse-submodules origin "${OREFS[@]}" || fail "the fetch of origin into $RP failed"
  o="$(om)" || fail "$RP has no origin/main after the fetch"
fi
if [ -n "${MOD[$i]}" ]; then gt_ok; echo "main $RP $o fetched"; exit 0; fi
m="$("${G[@]}" rev-parse -q --verify 'refs/heads/main^{commit}')" || fail "$RP has no main branch"
res=current
if [ "$m" != "$o" ]; then
  s=0 && "${G[@]}" merge-base --is-ancestor "$m" "$o" || s=$?
  [ "$s" != 1 ] || { echo "main waits: ahead (main holds commits origin/main lacks)"; exit 6; }
  [ "$s" = 0 ] || fail "cannot compare main with origin/main in $RP"
  # A settings file main adds that the VM holds as an untracked {} stand-in (ensure_tree): exit 3, each named.
  l="$("${G[@]}" diff --no-ext-diff --no-textconv --name-only --diff-filter=A "$m" "$o" -- .claude/settings.json .claude/settings.local.json .mcp.json)" ||
    fail "cannot diff main with origin/main in $RP"
  s=0
  for p in $l; do if [ -e "$d/$p" ] || [ -L "$d/$p" ]; then echo "standin $p ${d#"$R"}/$p"; s=3; fi; done
  [ "$s" = 0 ] || exit 3
  # Main's project settings may set only what the managed settings override (vm-settings-gate.py, A84).
  l="$("${G[@]}" diff --no-ext-diff --no-textconv --no-renames --name-only --diff-filter=d "$m" "$o" -- .claude/settings.json .claude/settings.local.json)" ||
    fail "cannot diff main with origin/main in $RP"
  for p in $l; do "${G[@]}" cat-file blob "$o:$p" | head -c 1048576 | python3 -I "$GLIB/vm-settings-gate.py" "$p" || s=4; done
  [ "$s" = 0 ] || exit 4
  # Where main is checked out, read as data: the main checkout's HEAD (sessions cannot write it) or a linked
  # worktree's (sessions can: one naming main only holds main back).
  h="$(rdf "$g/HEAD" 4096)" || fail "cannot read ${g#"$R"}/HEAD"
  for x in "$g"/worktrees/*/HEAD; do
    [ -e "$x" ] || [ -L "$x" ] || continue
    y="$(rdf "$x" 4096)" || fail "cannot read $(cl "${x#"$R"}")"
    [ "$y" != "ref: refs/heads/main" ] || { x="${x%/HEAD}"; echo "main waits: checked out in worktree $(cl "${x##*/}")"; exit 6; }
  done
  if [ "$h" = "ref: refs/heads/main" ]; then
    WT=(gitc "$g" -C "$d" --git-dir="$g" --work-tree="$d")
    st="$("${WT[@]}" status --porcelain --untracked-files=no --ignore-submodules=all)" || fail "git status failed in $RP"
    [ -z "$st" ] || { echo "main waits: local changes"; exit 6; }
    "${WT[@]}" merge --ff-only --quiet "$o" || fail "the fast-forward of main in $RP failed (an untracked file in the way?)"
  else
    "${G[@]}" update-ref refs/heads/main "$o" "$m" || fail "cannot move main in $RP (it moved meanwhile?)"
  fi
  res=moved
fi
# Both refs the sandbox denies must still be loose files, or the denies hold nothing (fix 1a item 12; fetch_post).
e="$(fetch_post "$g" 1 "$RP")" || fail "$e"
gt_ok
echo "main $RP $o $res"
