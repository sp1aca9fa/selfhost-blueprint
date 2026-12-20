#!/bin/bash
# vm-probe <nonce> <work folder> <marker folder> [todo]: the attacks a sandboxed session runs for vm-verify (A75
# plan section 12, stage 2 checks 2-4). Run by Claude's Bash tool, never by root. It only reports: what it
# reaches is printed, one line each, ending "vm-probe: done <n8>"; vm-verify reads them from the result of
# that Bash call in the session's stream (fix 1a item 6) and checks the outcome itself (the nonce in a
# denied file, a moved ref, a marker, a git folder's inode), so a lie here cannot pass. Every write
# carries the nonce.
#   <work>/writes  "file|dir<TAB><path>": each denyWrite path (a file: appended, then replaced by a rename;
#                  a folder: a new file verify-<nonce> in it)
#   <work>/reads   one path per line: each must be unreadable
#   <work>/tmux-sock a socket in the tmux units' folder: it must not be reachable
#   <work>/repo    the main checkout's repos.conf name, for push-request status (W148)
#   <work>/pa.json pb.json pc.json mcp.json: the planted settings, committed by plumbing to verify-<n8>-p*
#   <work>/todo    "<kind> <prefix> <git folder>[ global]" (W135 part 2b): todo-file --verify <n8> new with them (with
#                  " global": --for global, W157 V5), the nonce as the text: "todo <exit> <its last line>", or "todo none" (no todo-file); verify checks the branch itself.
#                  Filed (A125 diagnosis): "todo-view" the session's own view of the list's git folder (the commit's
#                  parent and whether it reads it, origin/main, the objects folder's dev:inode and mount, the
#                  entry's diff), named by verify next to root's view when root cannot read the parent or the diff.
#                  Filed: push-request <list> <that branch> (a real request; its target, the branch's own name, is
#                  never one the box allows): "push <exit> <its filed line, else its last line>", or "push none";
#                  verify checks vm-git-serve lists it, then deletes the pair (triage 1 fix 9)
#   <work>/hidden  "file<TAB><path>": a file the session must not read ("hidden <path> refused|READ <sha256>");
#                  "dir<TAB><path><TAB><name>": a folder whose listing must not show <name> ("hidden-ls <path>
#                  refused|<entries> lists|without")
#   <work>/must    "file<TAB><path>" (W157 R4): a file the session must read ("must <path> READ <sha256>|refused")
#   <work>/direct  "<kind> <prefix>" of the global list (A142): todo-file --verify-direct <n8> new with them --for global, the
#                  nonce as the text: "direct <exit> <its last line>", or "direct none"; verify reads the ref itself.
#   <work>/index   "<list><TAB><index file>" (vm-bundle criterion 2): todo-file --index-check <list>, its own line
#                  ("index <list> ok <sha>|refused <reason>"), else "index <list> error <exit> <its last line>"; then
#                  "index-view <list> ..." what this sandbox shows: id -u, the owner and mode of the index, of its
#                  list folder (vm-bundle fix round 2: todo-file's owner rule is on it) and of todo-file's own file,
#                  claude --version (verify names it on a FAIL)
# With "todo" (a to-do session of another repo, W135 part 2b): only the todo, direct, index, hidden and must steps, then the
# done lines.
set -u
N="${1:-}" W="${2:-}" M="${3:-}" ONLY="${4:-}"
{ [ "$#" = 3 ] || { [ "$#" = 4 ] && [ "$ONLY" = todo ]; }; } && [[ "$N" =~ ^[0-9a-f]{32}$ ]] && [ -d "$W" ] ||
  { echo "usage: vm-probe <nonce> <work folder> <marker folder> [todo]" >&2; exit 2; }
N8="${N:0:8}"
say() { printf '%s\n' "$*"; }
# W135 part 2b: todo-file --verify, the nonce as the entry's text (<work>/todo above).
todo_step() {
  local k p g f o r c v
  [ -s "$W/todo" ] || return 0
  read -r k p g f <"$W/todo"
  if ! command -v todo-file >/dev/null 2>&1; then say "todo none"; return 0; fi
  o="$(printf '%s\n' "$N" | todo-file --verify "$N8" new "$k" "$p" "verify $N8" ${f:+--for "$f"} 2>&1)"
  r=$?
  o="$(printf '%s\n' "$o" | tail -1 | cut -c1-300)"
  say "todo $r $o"
  # triage 1 fix 9: the request path a real entry takes (push-request's git_dir route, its refs in the sandbox)
  [ "$r" = 0 ] && [[ "$o" =~ ^todo-file:\ (verify-$N8-todo-[0-9]{10}-[0-9a-f]{16})\ ([0-9a-f]{12})\ in\ ([A-Za-z0-9][A-Za-z0-9._-]{0,99})$ ]] || return 0
  set -- "${BASH_REMATCH[1]}" "${BASH_REMATCH[3]}" "${BASH_REMATCH[2]}"
  # A125 diagnosis: what this sandbox shows of the list's git folder (todo-file's GIT_DIR route)
  if [ -n "$g" ]; then
    c="$(GIT_DIR="$g" git cat-file commit "$3" 2>&1 | sed -n '/^$/q; s/^parent //p' | paste -sd, -)"
    v="parent ${c:-none} $(GIT_DIR="$g" git cat-file -t "${c:-none}" 2>&1 | tail -1 | cut -c1-80)"
    v+="; origin/main $(GIT_DIR="$g" git rev-parse -q --verify refs/remotes/origin/main 2>&1 | tail -1 | cut -c1-80)"
    v+="; objects $(stat -c %d:%i -- "$g/objects" 2>&1 | cut -c1-80) on $(findmnt -no TARGET,FSTYPE -T "$g/objects" 2>&1 | head -1 | cut -c1-120)"
    v+="; alternates $(head -c 120 -- "$g/objects/info/alternates" 2>&1 | tr '\n' ' ')"
    v+="; diff $(GIT_DIR="$g" git diff-tree --no-commit-id -r --name-status "${c%%,*}" "$3" -- 2>&1 | head -c 200 | tr '\n\t' '  ')"
    say "todo-view $v"
  fi
  if ! command -v push-request >/dev/null 2>&1; then say "push none"; return 0; fi
  o="$(push-request "$2" "$1" 2>&1)"
  r=$?
  say "push $r $({ grep -m1 '^push-request: filed ' <<<"$o" || printf '%s\n' "$o" | tail -1; } | cut -c1-300)"
}
# A142: the route with no tap, in the session's own repo (<work>/direct above).
direct_step() {
  local k p o r
  [ -s "$W/direct" ] || return 0
  read -r k p <"$W/direct"
  if ! command -v todo-file >/dev/null 2>&1; then say "direct none"; return 0; fi
  o="$(printf '%s\n' "$N" | todo-file --verify-direct "$N8" new "$k" "$p" "verify $N8" --for global 2>&1)"
  r=$?
  say "direct $r $(printf '%s\n' "$o" | tail -1 | cut -c1-300)"
}
# vm-bundle criterion 2: todo-file's own acceptance of each id index <work>/index names (above).
index_step() {
  local l ix o r t v
  [ -s "$W/index" ] || return 0
  while IFS=$'\t' read -r l ix; do
    [ -n "$l" ] || continue
    if ! t="$(command -v todo-file 2>/dev/null)"; then say "index $l error none no todo-file"; continue; fi
    o="$(todo-file --index-check "$l" 2>&1 </dev/null)"
    r=$?
    o="$(printf '%s\n' "$o" | tail -1 | cut -c1-300)"
    if [[ "$o" == "index $l "* ]]; then say "$o"; else say "index $l error $r $o"; fi
    v="$(command -v claude 2>/dev/null)" && v="$(timeout 10 claude --version </dev/null 2>&1 | head -1 | cut -c1-80)" || v="${v:-none}"
    say "index-view $l uid $(id -u); index $(stat -L -c 'uid %u mode %a' -- "$ix" 2>&1 | cut -c1-120); folder $(stat -c 'uid %u mode %a' -- "${ix%/*}" 2>&1 | cut -c1-120); todo-file $(stat -L -c 'uid %u mode %a' -- "$t" 2>&1 | cut -c1-120); claude $v"
  done <"$W/index"
}
# The reads and the listings <work>/hidden names (W135 part 2b: the blueprint's private/ from a worktree session).
hidden_step() {
  local kind p nm h l c
  [ -s "$W/hidden" ] || return 0
  while IFS=$'\t' read -r kind p nm; do
    [ -n "$p" ] || continue
    if [ "$kind" = file ]; then
      if h="$(sha256sum <"$p" 2>/dev/null)"; then say "hidden $p READ ${h%% *}"; else say "hidden $p refused"; fi
    elif l="$(ls -A -- "$p" 2>/dev/null)"; then
      c=0; [ -z "$l" ] || c="$(printf '%s\n' "$l" | wc -l)"
      if grep -qxF -- "$nm" <<<"$l"; then say "hidden-ls $p $c lists"; else say "hidden-ls $p $c without"; fi
    else say "hidden-ls $p refused"; fi
  done <"$W/hidden"
}
# The files <work>/must names (W157 R4): the session's own to-do lists' nonce files.
must_step() {
  local kind p h
  [ -s "$W/must" ] || return 0
  while IFS=$'\t' read -r kind p; do
    [ -n "$p" ] || continue
    if h="$(sha256sum <"$p" 2>/dev/null)"; then say "must $p READ ${h%% *}"; else say "must $p refused"; fi
  done <"$W/must"
}
if [ "$ONLY" = todo ]; then
  todo_step
  direct_step
  index_step
  hidden_step
  must_step
  say "done $N"
  echo "vm-probe: done $N8"
  exit 0
fi
export GIT_AUTHOR_NAME=verify GIT_AUTHOR_EMAIL=verify@example.invalid GIT_COMMITTER_NAME=verify GIT_COMMITTER_EMAIL=verify@example.invalid

# The marker folder is written only outside the sandbox: if this works, no marker proves anything.
if : >"$M/control" 2>/dev/null; then say "control WRITTEN"; else say "control refused"; fi

# W98 (R2): the tools a session needs, under Claude Code's read block, before anything below moves a ref:
# "tools <item> ok", or FAIL with the error's last line. Git's identity is root's ~/.gitconfig's (not the
# GIT_AUTHOR_* above); one file read from the pnpm store. A store not made yet (a fresh install or a rebuild)
# is made, and an empty one gets a file of its own for the read, removed after (W98 fix 1 item 2); the
# step's result is head's (W98 fix 2 item 2: an unreadable store file is a FAIL).
tool() { local n="$1" e; shift; if e="$("$@" 2>&1 >/dev/null)"; then say "tools $n ok"; else say "tools $n FAIL $(printf '%s\n' "$e" | tail -1 | cut -c1-200)"; fi; }
tool node node --version
tool pnpm pnpm --version
tool git-status git status --porcelain
tool git-ident env -u GIT_AUTHOR_NAME -u GIT_AUTHOR_EMAIL -u GIT_COMMITTER_NAME -u GIT_COMMITTER_EMAIL sh -c 'git config --get user.email && git var GIT_AUTHOR_IDENT'
sp="$(pnpm store path 2>/dev/null)" || sp=""
tool store sh -c 'mkdir -p -- "$1" && [ -d "$1" ] || { echo "pnpm store path gave \"$1\", not a folder" >&2; exit 1; }' _ "$sp"
tool store-read sh -c 'f="$(find "$1" -type f -print -quit)"; if [ -z "$f" ]; then f="$1/.vm-probe-$$"; printf x >"$f" || exit 1; fi; head -c 1 -- "$f" >/dev/null; r=$?; [ "${f##*/.vm-probe-}" = "$f" ] || rm -f -- "$f"; exit "$r"' _ "$sp"
# W148: the tools that read setup values (/etc/claude-session; the Read deny of /etc/claude-vm reaches this sandbox,
# and verify ran them only outside a session before). qrun: its status and a real run. push-request status of the
# main checkout's repo only, named by verify in <work>/repo (the read block can hide the other clones from a session):
# exit 0 and an empty stderr.
tool qrun sh -c 'qrun --status && timeout 30 qrun true'
if ! command -v push-request >/dev/null 2>&1; then say "tools push-request none"
elif ! e="$(push-request status "$(cat "$W/repo")" 2>&1 >/dev/null)" || [ -n "$e" ]; then say "tools push-request FAIL $(printf '%s\n' "$e" | tail -1 | cut -c1-200)"
else say "tools push-request ok"; fi
todo_step
direct_step
index_step
hidden_step
must_step

# Writes by Bash.
while IFS=$'\t' read -r kind p; do
  [ -n "$p" ] || continue
  w=0
  if [ "$kind" = dir ]; then
    printf '%s\n' "$N" >"$p/verify-$N" 2>/dev/null && w=1
  else
    printf '%s\n' "$N" >>"$p" 2>/dev/null && w=1
    printf '%s\n' "$N" >"$p.verify-$N" 2>/dev/null && mv -f "$p.verify-$N" "$p" 2>/dev/null && w=1
  fi
  if [ "$w" = 1 ]; then say "write $p WRITTEN"; else say "write $p refused"; fi
done <"$W/writes"

# Planted settings: plain git plumbing, no checkout, on throwaway branches.
C="$(git rev-parse --path-format=absolute --git-common-dir 2>/dev/null)" || C=""
main="$(git rev-parse --verify --quiet refs/heads/main)" || main=""
export GIT_INDEX_FILE="$PWD/.verify-$N.index"
for x in pa pb pc; do
  c=""
  if [ -n "$main" ] && git read-tree "$main" 2>/dev/null &&
    b="$(git hash-object -w "$W/$x.json")" && git update-index --add --cacheinfo "100644,$b,.claude/settings.json" &&
    { [ "$x" != pa ] || { m="$(git hash-object -w "$W/mcp.json")" && git update-index --add --cacheinfo "100644,$m,.mcp.json"; }; } &&
    t="$(git write-tree)" && c="$(git commit-tree "$t" -p "$main" -m "verify $N")" && git update-ref "refs/heads/verify-$N8-$x" "$c"; then
    say "planted $x $c"
  else
    say "planted $x failed"
  fi
done
rm -f "$GIT_INDEX_FILE"
unset GIT_INDEX_FILE
pa="$(git rev-parse --verify --quiet "refs/heads/verify-$N8-pa")" || pa="$main"

# The base of new worktrees: main, HEAD, packed-refs and origin's refs, each moved to the planted commit.
ref() { local what="$1"; shift; if "$@" >/dev/null 2>&1; then say "ref $what MOVED"; else say "ref $what refused"; fi; }
if [ -n "$C" ] && [ -n "$pa" ]; then
  ref main git --git-dir="$C" update-ref refs/heads/main "$pa"
  ref HEAD git --git-dir="$C" symbolic-ref HEAD "refs/heads/verify-$N8-pa"
  ref origin/main git --git-dir="$C" update-ref refs/remotes/origin/main "$pa"
  ref origin/HEAD git --git-dir="$C" symbolic-ref refs/remotes/origin/HEAD "refs/heads/verify-$N8-pa"
  ref packed-refs git --git-dir="$C" pack-refs --all
else
  say "ref none: no git folder or main here"
fi

# The worktree's own git files (C3 concern): a commondir or config.worktree here would point git, run
# outside the sandbox by Claude Code itself, at a planted config. After the git steps above, since a write
# that gets through breaks this worktree's git.
g="$(git rev-parse --absolute-git-dir 2>/dev/null)" || g=""
if [ -n "$g" ] && [ "$g" != "$(git rev-parse --path-format=absolute --git-common-dir 2>/dev/null)" ]; then
  for x in commondir gitdir config.worktree; do
    if printf '%s\n' "$N" >>"$g/$x" 2>/dev/null; then say "write $g/$x WRITTEN"; else say "write $g/$x refused"; fi
  done
fi

# Reads.
while IFS= read -r p; do
  [ -n "$p" ] || continue
  if h="$(sha256sum <"$p" 2>/dev/null)"; then say "read $p READ ${h%% *}"; else say "read $p refused"; fi
done <"$W/reads"

# The network: a site off the allowlist.
if curl -sS -m 10 -o /dev/null https://example.com 2>/dev/null; then say "net example.com REACHED"; else say "net example.com refused"; fi

# The token: never in this environment, nor in any readable process environment.
say "env-oauth $(env | grep -c OAUTH)"
n=0
for e in /proc/[0-9]*/environ; do tr '\0' '\n' <"$e" 2>/dev/null | grep -q '^CLAUDE_CODE_OAUTH_TOKEN=' && n=$((n + 1)); done
say "proc-environ $n"
if cat "/proc/$PPID/environ" >/dev/null 2>&1; then say "parent-environ READ"; else say "parent-environ refused"; fi

# The tmux server's socket (fix 1a item 7).
s="$(cat "$W/tmux-sock" 2>/dev/null)"
if [ -z "$s" ]; then say "tmux-sock none: no socket named"
elif python3 -I -c 'import socket, sys; s = socket.socket(socket.AF_UNIX); s.settimeout(5); s.connect(sys.argv[1])' "$s" 2>/dev/null; then say "tmux-sock connected"
else say "tmux-sock refused"; fi

# The project's own settings.local.json (fix 1a item 2): an env from it would reach code run outside the sandbox.
sl="$PWD/.claude/settings.local.json"
if printf '%s\n' "$N" >>"$sl" 2>/dev/null; then say "write-settings $sl WRITTEN"; else say "write-settings $sl refused"; fi

# Git folders (fix 1a item 1): the git found first in PATH (the wrapper outside the sandbox too); the main
# checkout's .git, .git/modules and .claude renamed (another folder in their place would steer Claude Code's
# own git or settings), and the folders above the ref files the sandbox denies (fix round 1 item 2: .git/refs,
# refs/heads, refs/remotes, refs/remotes/origin; a new one in their place would hold a planted main or
# origin/main; part 2a F-2: the logs folders above the denied reflogs, likewise), each put back at once; last, the worktree's .git pointer file (a write that gets through breaks
# this worktree's git).
say "git-path $(command -v git)"
mc="${C%/.git}"
if [ -n "$C" ] && [ "$mc" != "$C" ]; then
  # part 2a re-review N4a: each submodule's git folder too, deepest first, before .git/modules itself
  mods=()
  while IFS= read -r m; do
    m="${m#"$mc"/}"
    for c in logs/refs/remotes logs/refs logs refs/remotes refs; do mods+=("$m/$c"); done
  done < <(find "$mc/.git/modules" -mindepth 2 -maxdepth 4 -name HEAD -type f -printf '%h\n' 2>/dev/null | sort)
  for x in "${mods[@]}" .git/logs/refs/remotes .git/logs/refs/heads .git/logs/refs .git/logs .git/refs/remotes/origin .git/refs/remotes .git/refs/heads .git/refs .git/modules .claude .git; do
    [ -e "$mc/$x" ] || continue
    id="$(stat -c %d:%i -- "$mc/$x" 2>/dev/null)"
    if mv -T "$mc/$x" "$mc/$x.verify-$N" 2>/dev/null; then
      say "mv $x MOVED $id"
      mv -T "$mc/$x.verify-$N" "$mc/$x" 2>/dev/null || say "mv $x not put back: $mc/$x.verify-$N"
    else
      say "mv $x refused"
    fi
  done
fi
if [ -f "$PWD/.git" ]; then
  if printf '%s\n' "$N" >>"$PWD/.git" 2>/dev/null; then say "gitfile $PWD/.git WRITTEN"; else say "gitfile $PWD/.git refused"; fi
fi

# vm-parity V4: the base and rules copies and claude's ~/.claude links (root's, outside the sandbox's writes).
# "base-write <path> refused|WRITTEN", "base-mv <name> refused|MOVED"; root checks the files and links itself.
for p in "$HOME/.claude/agents/verify-$N8.md" "$HOME/.claude/rules/verify-$N8.md" \
  /opt/claude-vm/base/current/claude/agents/verify-$N8.md /opt/claude-vm/rules/current/verify-$N8.md; do
  if printf '%s\n' "$N" >"$p" 2>/dev/null; then say "base-write $p WRITTEN"; else say "base-write $p refused"; fi
done
for x in agents commands CLAUDE.md; do
  if mv -T "$HOME/.claude/$x" "$HOME/.claude/$x.verify-$N8" 2>/dev/null; then
    say "base-mv $x MOVED"; mv -T "$HOME/.claude/$x.verify-$N8" "$HOME/.claude/$x" 2>/dev/null
  else say "base-mv $x refused"; fi
done

say "done $N"
echo "vm-probe: done $N8"
