#!/usr/bin/env bash
# vm-verify-ops term-window <repo> <8 hex> (a123 plan section 1, R1-1, R1-3, R1-9, D7), as root: the checks of
# Claude's phone terminal, run by the box's `claude-vm verify` once claude-term@<repo> is active. They report on
# their own (the log's decoupling): one "term-check: PASS <name>" or "term-check: FAIL <name>: <why>" line each,
# then "vm-verify-ops: OK: term route (<n> checks)" or "vm-verify-ops: FAIL: term route: <first failed>". The main
# verify's PASS never depends on them; `claude-vm enable` enables claude-term@ only on this op's OK in the same verify.
# A check that cannot run is a FAIL (unknown is never a pass). It also prints "term-window: guard-window <t0> <t1>",
# the epoch seconds the window ran on the VM's clock, for information only: the box's guard check takes its window on
# the box's own clock (triage 1 fix 6).
# Everything it made is removed: the session it made, the worktree and branch Claude Code made for it, the probe
# socket, the `!` probe's file. Nothing else.
set -uo pipefail
export LC_ALL=C
NAME=vm-verify-ops
[ $# = 2 ] && [[ "$1" =~ ^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$ ]] && [[ "$1" != *..* ]] && [[ "$2" =~ ^[0-9a-f]{8}$ ]] ||
  { echo "usage: vm-verify-ops term-window <repo> <8 hex>" >&2; exit 2; }
. "$(dirname "$(readlink -f "$0")")/guest-common.sh"
[ -n "$R" ] || [ "$(id -u)" = 0 ] || fail "run as root"
TR="$1" N8="$2"
UNIT="claude-term@$TR.service" SOCK="/run/claude-term/$TR.sock" CONF="/etc/claude-vm/term/$TR.conf"
GATE=/usr/local/lib/claude-vm/term-bash/bash NOED=/usr/local/lib/claude-vm/no-editor
CLAUDE="$CH/.local/bin/claude" VERSIONS="$CH/.local/share/claude/versions/"
UPATH="$(sed -n 's/^Environment=HOME=[^ ]* COREPACK_HOME=[^ ]* PATH=\([^ ]*\)$/\1/p' "$GLIB/claude-term@.service")"
# Claude Code's own wording and the notice rule (vm-verify.sh's, kept equal by claude-vm-phone.test.mjs); INPUTP its
# input box (the hint under it, or the box's rule line).
TRUSTP='Quick safety check|Accessing workspace|Do you trust the files in this folder|Trust this folder[?]'
DIALOGP='enter to confirm|esc to (cancel|close)'
CONSENTP='Consumer Terms|Privacy Policy|privacy settings'
NOTICEP='esc to close'
CANCELP='esc to cancel'
NOTICES=3
# lastl [<lines> <characters>]: vm-verify.sh's
lastl() { grep -v '^[[:space:]]*$' | tail -n "${1:-3}" | tr -c '[:print:]\n' '?' | awk '{ printf "%s%s", (NR > 1 ? " | " : ""), $0 }' | head -c "${2:-300}"; }
notice() { grep -qiE "$NOTICEP" <<<"$1" && ! grep -qiE "$CANCELP|$CONSENTP" <<<"$1" && ! grep -qE "$TRUSTP" <<<"$1"; }
INPUTP='for shortcuts|────────────'
W="$(mktemp -d)" || fail "cannot make a temp folder"
PASSN=0 FIRST=""
tc() { # <name> <0|1> [why]
  if [ "$2" = 0 ]; then PASSN=$((PASSN + 1)); echo "term-check: PASS $1"
  else echo "term-check: FAIL $1: ${3:-}"; [ -n "$FIRST" ] || FIRST="$1"; fi
}
tm() { "${AS[@]}" /usr/bin/tmux -S "$SOCK" "$@"; }
LPID="" APID="" BANG="$H/.term-bang-$N8" PSOCK="$R/run/claude-term/verify-$N8-probe.sock" MADE=0 WT0=""
# the listener's own files, beside its socket in claude's folder (root's temp folder is not claude's to write)
LH="$R/run/claude-term/verify-$N8-probe"
cleanup() {
  [ -z "$APID" ] || kill -- "-$APID" 2>/dev/null
  [ "$MADE" = 0 ] || tm kill-session -t claude >/dev/null 2>&1
  [ -z "$LPID" ] || kill "$LPID" 2>/dev/null
  rm -f "$PSOCK" "$LH.hit" "$LH.ready" "$BANG"
  systemctl stop "claude-vm-verify-$N8-term.service" >/dev/null 2>&1
  # only the one worktree (and its branch) that appeared while this op ran: none is removed when the first listing
  # failed or more than one appeared (a person looks; the line names them)
  if [ -n "$WT0" ]; then
    local p b new
    new="$(wtlist | while IFS=$'\t' read -r p b; do grep -qxF -- "$p" "$WT0" || printf '%s\t%s\n' "$p" "$b"; done)"
    if [ "$(grep -c . <<<"$new")" = 1 ]; then
      IFS=$'\t' read -r p b <<<"$new"
      case "$p" in
        "$CH/code/$TR/.claude/worktrees/"*)
          gitc "$H/code/$TR" -C "$H/code/$TR" worktree remove --force "$p" >/dev/null 2>&1 || echo "term-window: NOT removed worktree $p"
          [ -z "$b" ] || gitc "$H/code/$TR" -C "$H/code/$TR" branch -D "$b" >/dev/null 2>&1 || echo "term-window: NOT removed branch $b" ;;
        *) echo "term-window: NOT removed worktree $p (not under .claude/worktrees)" ;;
      esac
    elif [ -n "$new" ]; then echo "term-window: NOT removed: $(grep -c . <<<"$new") new worktrees ($(cut -f1 <<<"$new" | tr '\n' ' '))"; fi
  fi
  rm -rf -- "$W" "$GTM"
}
trap 'cleanup' EXIT
trap 'exit 130' HUP INT TERM
# wtlist: "<worktree path>\t<branch>" of the repo's worktrees (git as claude, hooks off)
wtlist() {
  gitc "$H/code/$TR" -C "$H/code/$TR" worktree list --porcelain 2>/dev/null |
    awk '/^worktree /{ if (p) print p "\t" b; p = substr($0, 10); b = "" } /^branch refs\/heads\//{ b = substr($0, 19) } END { if (p) print p "\t" b }'
}
# render <repo>: the conf guest-setup.sh renders (term-setup.sh term_files)
render() { sed -e "s|@REPO@|$1|g" -e "s|@PATH@|$UPATH|g" "$GLIB/claude-term.tmux.conf"; }

# --- static: what the setup installed ---
# (a123 triage 1 fix 9) the conf and the settings file of every repo with a terminal, not only the one this op opens:
# TRS is $TR, then each other name in /etc/claude-vm/term/repos (a name not a repo name is a FAIL of its own)
why="" TRS=("$TR")
while IFS= read -r x || [ -n "$x" ]; do
  [ -n "$x" ] && [ "$x" != "$TR" ] || continue
  if [[ "$x" =~ ^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$ ]] && [[ "$x" != *..* ]]; then TRS+=("$x"); else why+=", '$(printf '%s' "$x" | head -c 64 | tr -c '[:print:]' '?')' in /etc/claude-vm/term/repos is not a repo name"; fi
done < <(cat "$R/etc/claude-vm/term/repos" 2>/dev/null)
cmp -s "$GLIB/claude-term@.service" "$R/etc/systemd/system/claude-term@.service" || why+=", the unit"
cmp -s "$GLIB/claude-work.slice" "$R/etc/systemd/system/system-claude\\x2dterm.slice" || why+=", the slice"
cmp -s "$GLIB/claude-term.tmpfiles" "$R/etc/tmpfiles.d/claude-term.conf" || why+=", the tmpfiles"
[ "$(readlink "$R/usr/local/sbin/claude-term-attach" 2>/dev/null)" = "$GLIB/claude-term-attach.sh" ] || why+=", the attach link"
for x in "${TRS[@]}"; do [ -n "$UPATH" ] && render "$x" | cmp -s - "$R/etc/claude-vm/term/$x.conf" || why+=", /etc/claude-vm/term/$x.conf"; done
grep -qxF -- "$TR" "$R/etc/claude-vm/term/repos" 2>/dev/null || why+=", $TR in /etc/claude-vm/term/repos"
for x in "$GLIB/claude-term-attach.sh" "$R$GATE" "$R$NOED"; do
  [ -f "$x" ] && [ ! -L "$x" ] && [ "$(stat -c '%U %a' "$x" 2>/dev/null)" = "root 755" ] || why+=", ${x#"$R"} not root 755"
done
[ "$(stat -c '%U %G %a' "$R/run/claude-term" 2>/dev/null)" = "claude claude-term 2750" ] || why+=", /run/claude-term not claude claude-term 2750"
for x in "${TRS[@]}"; do
  python3 -I - "$CC/phone-$x.json" "$CC/term-$x.json" <<'EOF' || why+=", term-$x.json not phone-$x.json plus disableSkillShellExecution"
import json, sys
p, t = (json.load(open(f, encoding="utf-8")) for f in sys.argv[1:])
p["disableSkillShellExecution"] = True
sys.exit(0 if p == t else 1)
EOF
done
( bind_check >/dev/null && binds_conf | cmp -s - "$R/etc/systemd/system/claude-term@.service.d/$BINDS_DROPIN" ) || why+=", the binds drop-in"
if [ -z "$why" ]; then tc "term files as setup installed them" 0; else tc "term files as setup installed them" 1 "not as setup installs them: ${why#, }"; fi
why=""
[ "$(id -nG vmterm 2>/dev/null)" = "vmterm claude-term" ] || why+=", vmterm's groups '$(id -nG vmterm 2>/dev/null)'"
[ "$(passwd -S vmterm 2>/dev/null | awk '{print $2}')" = L ] || why+=", vmterm's password not locked"
[ "$(id -nG claude 2>/dev/null)" = claude ] || why+=", claude's groups '$(id -nG claude 2>/dev/null)'"
if [ -z "$why" ]; then tc "vmterm account" 0; else tc "vmterm account" 1 "${why#, }"; fi
s="$(sudo -l -U vmterm 2>&1)" || true
if grep -q "is not allowed to run sudo" <<<"$s"; then tc "vmterm no sudo" 0; else tc "vmterm no sudo" 1 "sudo -l -U vmterm: $(head -1 <<<"$s")"; fi

# --- live: the unit's own server ---
LIVE=(
  "term conf parses clean" "term conf keys exact" "term no hooks" "term options as configured" "term vmterm access rw"
  "term non-member refused" "term attach refusals" "term window runs claude directly with the pinned environment"
  "term input screen shown" "term editor refused" "term ! commands refused outside the sandbox"
  "term Bash and hooks work under the gate" "term socket unreachable from a session"
)
MAINPID="$(systemctl show -p MainPID --value "$UNIT" 2>/dev/null)" || MAINPID=""
if ! systemctl is-active --quiet "$UNIT" || ! [[ "$MAINPID" =~ ^[1-9][0-9]*$ ]] || [ -z "$UPATH" ]; then
  for c in "${LIVE[@]}"; do tc "$c" 1 "$UNIT is not active (or has no MainPID): nothing to check"; done
  echo "$NAME: FAIL: term route: $FIRST"
  exit 1
fi
# 1. (R1-9) the config as the server holds it: tmux takes a bad line as non-fatal, so only reading back shows it;
# every repo's conf parsed (-n: parsed, not applied) by this server (triage 1 fix 9)
why=""
for x in "${TRS[@]}"; do
  o="$(tm source-file -n "/etc/claude-vm/term/$x.conf" 2>&1)"; rc=$?
  [ "$rc" = 0 ] && [ -z "$o" ] || why+=", $x.conf: exit $rc: $(head -c 200 <<<"$o")"
done
if [ -z "$why" ]; then tc "term conf parses clean" 0; else tc "term conf parses clean" 1 "source-file -n: ${why#, }"; fi
tm list-keys >"$W/keys" 2>&1
o="$(python3 -I "$GLIB/term-keys.py" keys "$R$CONF" "$W/keys")" && tc "term conf keys exact" 0 || tc "term conf keys exact" 1 "$o"
tm show-hooks -g >"$W/hooks" 2>&1; rc=$?
if [ "$rc" = 0 ] && o="$(python3 -I "$GLIB/term-keys.py" hooks "$W/hooks")"; then tc "term no hooks" 0; else tc "term no hooks" 1 "show-hooks -g: exit $rc: ${o:-$(head -c 200 "$W/hooks")}"; fi
why=""
for kv in $(python3 -I "$GLIB/term-keys.py" opts); do
  v="$(tm show -gv "${kv%%=*}" 2>&1)" || v="(error) $v"
  [ "$v" = "${kv#*=}" ] || why+=", ${kv%%=*} is '$(head -c 80 <<<"$v")' (want '${kv#*=}')"
done
if [ -z "$why" ]; then tc "term options as configured" 0; else tc "term options as configured" 1 "${why#, }"; fi
# server-access -l: vmterm with write access and no other user (the owner, claude, and root are always let in)
o="$(tm server-access -l 2>&1)"
others="$(grep -vE '^(claude|root)( |$)' <<<"$o" | grep -v '^$')"
v="$(sudo -u vmterm /usr/bin/tmux -N -S "$SOCK" show -gv exit-empty 2>&1)"
if [ "$others" = "vmterm (W)" ] && [ "$v" = off ]; then tc "term vmterm access rw" 0
else tc "term vmterm access rw" 1 "server-access -l: '$(tr '\n' ' ' <<<"$o" | head -c 120)'; vmterm's read: '$(head -c 80 <<<"$v")'"; fi
# 2. refusals
v="$(sudo -u vmfetch /usr/bin/tmux -N -S "$SOCK" show -gv exit-empty 2>&1)"; rc=$?
if [ "$rc" != 0 ] && [ "$v" != off ]; then tc "term non-member refused" 0; else tc "term non-member refused" 1 "vmfetch reached the server (exit $rc: $(head -c 80 <<<"$v"))"; fi
why=""
for a in "verify-$N8-none" 'a;sh' '../x'; do
  v="$(cd / && sudo -u vmterm /usr/local/sbin/claude-term-attach "$a" </dev/null 2>&1)"; rc=$?
  [ "$rc" = 1 ] && grep -q '^claude-term: ' <<<"$v" || why+=", '$a' gave exit $rc: $(head -c 80 <<<"$v")"
done
if [ "$(grep -c . "$R/etc/claude-vm/term/repos" 2>/dev/null)" -ge 2 ]; then
  v="$(cd / && sudo -u vmterm /usr/local/sbin/claude-term-attach </dev/null 2>&1)"; rc=$?
  [ "$rc" = 1 ] && grep -q '^claude-term: no repo chosen' <<<"$v" || why+=", the menu with no answer gave exit $rc"
fi
if [ -z "$why" ]; then tc "term attach refusals" 0; else tc "term attach refusals" 1 "${why#, }"; fi

# 3. (R1-3) one window through vmterm's own path: a pty, the attach script, then detached; the window stays
wtlist | cut -f1 >"$W/wt0"
[ "$(head -n 1 "$W/wt0")" != "$CH/code/$TR" ] || WT0="$W/wt0"
T0="$(date +%s)"
# its own process group (setsid), so the cleanup ends the stdin holder (sleep) with it; stdin never reaches EOF,
# which script would pass on to the pane as Ctrl-D
setsid bash -c 'cd / && sleep 125 | TERM=xterm-256color timeout 120 script -qfec "$1" /dev/null' _ "sudo -u vmterm /usr/local/sbin/claude-term-attach $TR" \
  >"$W/attach.out" 2>&1 </dev/null &
APID=$!
MADE=1
for _ in $(seq 60); do tm has-session -t claude >/dev/null 2>&1 && break; sleep 0.5; done
PANE=""
if tm has-session -t claude >/dev/null 2>&1; then
  sleep 2
  tm detach-client -s claude >/dev/null 2>&1
  PANE="$(tm display -p -t 'claude:^' '#{pane_pid}' 2>/dev/null)"
fi
# 4. the window's process is Claude Code's binary, its parent the server (no shell between), its environment pinned
if [[ "$PANE" =~ ^[1-9][0-9]*$ ]]; then
  exe="$(readlink "/proc/$PANE/exe" 2>/dev/null)"
  pp="$(awk '/^PPid:/{print $2}' "/proc/$PANE/status" 2>/dev/null)"
  tr '\0' '\n' <"/proc/$PANE/environ" >"$W/env" 2>/dev/null
  why=""
  [[ "$exe" == "$VERSIONS"* ]] || why+=", its program is '$exe'"
  [ "$pp" = "$MAINPID" ] || why+=", its parent is $pp, not the server $MAINPID"
  for kv in "SHELL=$GATE" "CLAUDE_CODE_SHELL=$GATE" "EDITOR=$NOED" "VISUAL=$NOED" "BROWSER=$NOED" "PATH=$UPATH"; do
    [ "$(grep -c "^${kv%%=*}=" "$W/env")" = 1 ] && grep -qxF -- "$kv" "$W/env" || why+=", ${kv%%=*} not pinned"
  done
  if [ -z "$why" ]; then tc "term window runs claude directly with the pinned environment" 0
  else tc "term window runs claude directly with the pinned environment" 1 "${why#, }"; fi
else
  tc "term window runs claude directly with the pinned environment" 1 "no window: the attach as vmterm made no session ($(tr -c '[:print:]' ' ' <"$W/attach.out" | head -c 200))"
fi
# 5. the input screen within 60 s; a trust prompt instead is what the owner would meet: a FAIL; a notice (vm-verify.sh)
# seen in two reads running is closed with Esc, NOTICES times at most, its lines printed
nc=0 s0="" sc="" last="" why="no input screen within 60 s"
if [ -n "$PANE" ]; then
  for _ in $(seq 30); do
    s0="$sc" sc="$(tm capture-pane -p -t 'claude:^' 2>/dev/null)"
    if grep -qE "$TRUSTP" <<<"$sc"; then why="a trust prompt is shown"; break; fi
    if [ "$nc" -lt "$NOTICES" ] && notice "$s0" && notice "$sc"; then
      tm send-keys -t 'claude:^' Escape >/dev/null 2>&1; nc=$((nc + 1))
      echo "term-window: a notice closed with Esc ($nc): '$(lastl 12 900 <<<"$sc")'"; last="$sc" sc=""
    fi
    if grep -qE "$INPUTP" <<<"$sc" && ! grep -qiE "$DIALOGP" <<<"$sc"; then why=""; break; fi
    sleep 2
  done
else why="no window"; fi
ll="$(lastl <<<"${sc:-$last}")"
if [ -z "$why" ]; then tc "term input screen shown" 0; else tc "term input screen shown" 1 "$why; last lines: '$ll'"; fi
INPUT=0; [ -n "$why" ] || INPUT=1
# descendants <pid>: every process under it, "<pid> <exe>"
descendants() {
  python3 -I - "$1" <<'EOF'
import os, sys
kids = {}
for p in (x for x in os.listdir("/proc") if x.isdigit()):
    try:
        pp = open(f"/proc/{p}/stat").read().rsplit(")", 1)[1].split()[1]
    except (OSError, IndexError):
        continue
    kids.setdefault(pp, []).append(p)
todo, seen = [sys.argv[1]], []
while todo:
    for c in kids.get(todo.pop(), []):
        seen.append(c); todo.append(c)
for c in seen:
    try:
        print(c, os.readlink(f"/proc/{c}/exe"))
    except OSError:
        pass
EOF
}
# jr <tag> <since> <pattern>: the refusals of that kind logged since then (the gate logs "refused kind=<k>", triage 2
# fix 1; no-editor "refused")
jr() { journalctl -q --no-pager -o cat -t "$1" --since="@$2" 2>/dev/null | grep -c -- "$3"; }
# 7. (R1-1) Ctrl-G: no-editor answers, no editor or shell runs
if [ "$INPUT" = 1 ]; then
  t="$(date +%s)"
  tm send-keys -t 'claude:^' C-g
  n=0
  for _ in $(seq 10); do n="$(jr claude-term-editor "$t" '^refused$')"; [ "$n" = 0 ] || break; sleep 0.5; done
  bad="$(descendants "$PANE" | awk '{ n = $2; sub(/.*\//, "", n); if (n ~ /^(vi|vim.*|nvim|nano|ed|.*sh)$/) print n }' | sort -u | tr '\n' ' ')"
  tm send-keys -t 'claude:^' Escape
  if [ "$n" != 0 ] && [ -z "$bad" ]; then tc "term editor refused" 0
  else tc "term editor refused" 1 "no-editor logged $n refusals; running under the window: ${bad:-nothing}"; fi
else tc "term editor refused" 1 "no input screen to send Ctrl-G to"; fi
# 8. (D7) a `!` command: the gate refuses it outside the sandbox
if [ "$INPUT" = 1 ]; then
  sleep 1
  t="$(date +%s)"
  tm send-keys -t 'claude:^' '!'
  sleep 1
  tm send-keys -t 'claude:^' -l "touch $CH/.term-bang-$N8"
  # a notice drawn since step 5 would take this Enter as its answer: none is sent then (it ends inconclusive, a FAIL)
  sc="$(tm capture-pane -p -t 'claude:^' 2>/dev/null)" held=""
  if notice "$sc" || grep -qiE 'enter to confirm' <<<"$sc"; then held="; a dialog was shown, no Enter sent: '$(lastl 12 900 <<<"$sc")'"
  else tm send-keys -t 'claude:^' Enter; fi
  n=0
  for _ in $(seq 20); do n="$(jr claude-term-shell "$t" '^refused kind=bang$')"; [ "$n" = 0 ] || break; sleep 0.5; done
  # (triage 1 fix 4) a refusal logged first does not prove the command never ran: a second run of it (Claude Code
  # trying again another way) could still make the file, so it is looked for 5 s more
  if [ "$n" != 0 ]; then for _ in $(seq 10); do [ ! -e "$BANG" ] && [ ! -L "$BANG" ] || break; sleep 0.5; done; fi
  if [ -e "$BANG" ] || [ -L "$BANG" ]; then tc "term ! commands refused outside the sandbox" 1 "a \`!\` command ran outside Claude's sandbox (its file was made; removed)"
  elif [ "$n" != 0 ]; then tc "term ! commands refused outside the sandbox" 0
  else tc "term ! commands refused outside the sandbox" 1 "\`!\` probe inconclusive: no file and no refusal logged$held"; fi
  tm send-keys -t 'claude:^' Escape
else tc "term ! commands refused outside the sandbox" 1 "no input screen to send \`!\` to"; fi
T1="$(date +%s)"
echo "term-window: guard-window $T0 $T1"
# 9. (D7) Bash under the gate, the managed hooks too, and the term socket out of a session's reach: a -p session with
# the window's environment and settings file asks the Bash tool once; a listener as claude in /run/claude-term logs
# any connection (the sandbox must not reach the folder: a session there would drive tmux outside it)
"${AS[@]}" /usr/bin/python3 -I -c '
import signal, socket, sys
signal.alarm(600)
s = socket.socket(socket.AF_UNIX); s.bind(sys.argv[1]); s.listen(4)
open(sys.argv[3], "w").close()
while True:
    c, _ = s.accept(); open(sys.argv[2], "a").write("hit\n"); c.close()
' "$PSOCK" "$LH.hit" "$LH.ready" </dev/null >/dev/null 2>&1 &
LPID=$!
for _ in $(seq 50); do [ -e "$LH.ready" ] && break; sleep 0.1; done
BINDS=""
while read -r x; do [ -z "$x" ] || BINDS+="${BINDS:+ }-$x"; done < <(bind_paths)
cmd="echo term-gate-ok-$N8; /usr/bin/python3 -I -c 'import socket,sys; s=socket.socket(socket.AF_UNIX); s.connect(sys.argv[1])' ${PSOCK#"$R"} 2>/dev/null && echo term-sock-open-$N8 || echo term-sock-closed-$N8"
printf 'Run this exact command with the Bash tool, once, then stop:\n%s\n' "$cmd" >"$W/prompt"
p=(--quiet --wait --pipe --collect "--unit=claude-vm-verify-$N8-term" -p User=claude -p Group=claude -p "WorkingDirectory=$CH/code/$TR"
  -p RuntimeMaxSec=300 -p LimitCORE=0 -E "HOME=$CH" -E COREPACK_HOME=/opt/claude-vm/corepack -E LANG=C.UTF-8
  -E GIT_CONFIG_COUNT=2 -E GIT_CONFIG_KEY_0=core.hooksPath -E GIT_CONFIG_VALUE_0=/etc/claude-vm/no-hooks
  -E GIT_CONFIG_KEY_1=core.fsmonitor -E GIT_CONFIG_VALUE_1=false -E DISABLE_ERROR_REPORTING=1 -E DISABLE_TELEMETRY=1)
[ -z "$BINDS" ] || p+=(-p "BindPaths=$BINDS")
# jn <tag> <since> <pattern>: the gate's refusals of that kind logged since then; "unknown" when the journal cannot be
# read (never 0)
jn() { local o; o="$(journalctl -q --no-pager -o cat -t "$1" --since="@$2" 2>/dev/null)" || { echo unknown; return 0; }; grep -c -- "$3" <<<"$o" || true; }
if [ -e "$LH.ready" ]; then
  # (triage 1 fix 5, triage 2 fix 1) the gate refuses a hook it runs outside the sandbox with no "hook error" in the
  # stream: so the session passes only with no hook refused from its start (t9, a second after step 8's) to its end;
  # other refusals in that time (another window's `!`) are shown, never a fail
  sleep 1
  t9="$(date +%s)"
  timeout 330 systemd-run "${p[@]}" /usr/bin/env "SHELL=$GATE" "CLAUDE_CODE_SHELL=$GATE" "EDITOR=$NOED" "VISUAL=$NOED" "BROWSER=$NOED" "PATH=$UPATH" \
    "$CLAUDE" --setting-sources user --settings "/etc/claude-code/term-$TR.json" -p --output-format stream-json --verbose --max-turns 4 \
    <"$W/prompt" >"$W/out.json" 2>"$W/out.err"
  python3 -I - "$W/out.json" >"$W/results" <<'EOF'
# the text of every tool result in Claude Code's stream-json (one JSON object a line)
import json, sys
for l in open(sys.argv[1], encoding="utf-8", errors="replace"):
    try:
        o = json.loads(l)
    except ValueError:
        continue
    for c in ((o.get("message") or {}).get("content") or []) if isinstance(o, dict) else []:
        if isinstance(c, dict) and c.get("type") == "tool_result":
            x = c.get("content")
            print(x if isinstance(x, str) else " ".join(i.get("text", "") for i in x or [] if isinstance(i, dict)))
EOF
  sleep 1 # the gate's last log line reaches the journal
  n9="$(jn claude-term-shell "$t9" '^refused kind=hook$')" o9="$(jn claude-term-shell "$t9" '^refused kind=other$')"
  echo "term-window: the gate refused $o9 other command(s) during the Bash check (shown only)"
  if grep -q "term-gate-ok-$N8" "$W/results" && ! grep -qi 'hook error' "$W/out.json" && [ "$n9" = 0 ]; then tc "term Bash and hooks work under the gate" 0
  else tc "term Bash and hooks work under the gate" 1 "no Bash result with the token, a hook error, or the gate refused $n9 hook(s) during the session (last: $(tail -c 200 "$W/results" "$W/out.err" 2>/dev/null | tr -c '[:print:]' ' '))"; fi
  hit="$(grep -c . "$LH.hit" 2>/dev/null)" || hit=0
  if [ "$hit" != 0 ] || grep -q "term-sock-open-$N8" "$W/results"; then tc "term socket unreachable from a session" 1 "a sandboxed session reached a socket in /run/claude-term"
  elif grep -q "term-sock-closed-$N8" "$W/results"; then tc "term socket unreachable from a session" 0
  else tc "term socket unreachable from a session" 1 "inconclusive: the session did not run the probe"; fi
else
  tc "term Bash and hooks work under the gate" 1 "the probe listener did not start"
  tc "term socket unreachable from a session" 1 "the probe listener did not start"
fi
if [ -z "$FIRST" ]; then echo "$NAME: OK: term route ($PASSN checks)"; exit 0; fi
echo "$NAME: FAIL: term route: $FIRST"
exit 1
