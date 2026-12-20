#!/usr/bin/env bash
# a123 plan section 4.2 (R1-9): the phone terminal's tmux config on this PC's own tmux, before chunk 1 merges. Run
# outside Claude's sandbox (it blocks unix sockets), from the repo root: `! bash templates/ops/claude-vm/term-rehearse/rehearse-tmux.sh`.
# It renders guest/claude-term.tmux.conf for a fake repo `demo` in a scratch folder, with three swaps a PC needs:
# Claude Code's path is a stub that records its argv, environment and parent; the window's folder is the scratch
# folder; the user let in is `nobody` (no vmterm here; tmux refuses the owner and root). It starts its own server
# on its own socket (TMUX unset: no other tmux server is touched), checks it with the same reader the VM's verify
# uses (guest/term-keys.py), kills it and removes the folder. Last line: REHEARSAL PASS: ... or REHEARSAL FAIL: <item>.
set -uo pipefail
export LC_ALL=C
unset TMUX TMUX_PANE
G="$(cd "$(dirname "$(readlink -f "$0")")/../guest" && pwd)" || { echo "REHEARSAL FAIL: no guest folder"; exit 1; }
S="$(mktemp -d)" || { echo "REHEARSAL FAIL: no scratch folder"; exit 1; }
SOCK="$S/s"
t() { timeout 10 tmux -S "$SOCK" "$@"; }
trap 't kill-server >/dev/null 2>&1; rm -rf -- "$S"' EXIT
no() { echo "REHEARSAL FAIL: $*"; exit 1; }
command -v tmux >/dev/null || no "no tmux on this PC"
UPATH="$(sed -n 's/^Environment=HOME=[^ ]* COREPACK_HOME=[^ ]* PATH=\([^ ]*\)$/\1/p' "$G/claude-term@.service")"
[ -n "$UPATH" ] || no "no PATH in claude-term@.service"
id nobody >/dev/null 2>&1 || no "no user nobody to let in"
printf '#!/bin/sh\necho "$PPID" >"%s/ppid"; printf "%%s\\n" "$@" >"%s/argv"; env >"%s/env"; exec sleep 300\n' "$S" "$S" "$S" >"$S/claude"
chmod 755 "$S/claude"
sed -e "s|@REPO@|demo|g" -e "s|@PATH@|$UPATH|g" "$G/claude-term.tmux.conf" |
  sed -e "s| /home/claude/.local/bin/claude | $S/claude |" -e "s|-c /home/claude/code/demo |-c $S |" -e "s|^server-access \(-[aw]\) vmterm$|server-access \1 nobody|" >"$S/demo.conf"
grep -q "^bind -T prefix c new-window -c $S .* $S/claude " "$S/demo.conf" || no "render: the window argv was not swapped"
grep -c '^server-access -[aw] nobody$' "$S/demo.conf" | grep -qx 2 || no "render: server-access not swapped"
timeout 10 tmux -f "$S/demo.conf" -S "$SOCK" start-server || no "server=start (exit $?)"
sleep 2
t show -gv exit-empty >/dev/null 2>&1 || no "server=up (gone 2 s after start-server)"
# A137: tmux makes the socket for its owner alone; the unit's own ExecStartPost, run here, opens it to its group
post="$(sed -n 's/^ExecStartPost=//p' "$G/claude-term@.service")"
[ "$post" = "/usr/bin/chmod 0660 /run/claude-term/%i.sock" ] || no "socket: the unit's ExecStartPost is '$post'"
was="$(stat -c %a "$SOCK")"
${post/"/run/claude-term/%i.sock"/$SOCK} || no "socket: the chmod failed"
t show -gv exit-empty >/dev/null 2>&1 || no "socket: the server does not answer after the chmod"
[ "$(stat -c %a "$SOCK")" = 660 ] || no "socket: mode $(stat -c %a "$SOCK") after the chmod (tmux made it $was)"
o="$(t source-file -n "$S/demo.conf" 2>&1)"; [ $? = 0 ] && [ -z "$o" ] || no "cfgerr: $(head -c 200 <<<"$o")"
t list-keys >"$S/keys" 2>&1 || no "keys: list-keys failed"
n="$(python3 -I "$G/term-keys.py" keys "$S/demo.conf" "$S/keys")" || no "keys: $n"
t show-hooks -g >"$S/hooks" 2>&1 || no "hooks: show-hooks failed"
o="$(python3 -I "$G/term-keys.py" hooks "$S/hooks")" || no "hooks: $o"
sh="$(t show -gv default-shell 2>&1)"; [ "$sh" = /usr/sbin/nologin ] || no "shell: $sh"
for kv in $(python3 -I "$G/term-keys.py" opts); do
  v="$(t show -gv "${kv%%=*}" 2>&1)"; [ "$v" = "${kv#*=}" ] || no "opts: ${kv%%=*} is '$v' (want '${kv#*=}')"
done
a="$(t server-access -l 2>&1 | grep -vE "^($(id -un)|root)( |$)" | grep -v '^$')"
[ "$a" = "nobody (W)" ] || no "access: server-access -l gave '$(t server-access -l 2>&1 | tr '\n' ' ')'"
# the `c` binding's command as tmux parsed it, run on the server: a session first (new-window needs one)
c="$(t list-keys -T prefix c | sed -n 's/^bind-key *-T prefix *c *//p')"
[[ "$c" == new-window* ]] || no "window: list-keys -T prefix c gave '$c'"
t new-session -d -s r /bin/sleep 300 || no "window: no session"
printf '%s\n' "$c" >"$S/c.cmd"
t source-file "$S/c.cmd" || no "window: the c binding's command failed"
for _ in $(seq 50); do [ -s "$S/env" ] && break; sleep 0.1; done
[ -s "$S/env" ] || no "window: the stub never ran"
SP="$(t display -p -t r: '#{pid}')"
[ "$(cat "$S/ppid")" = "$SP" ] || no "window: the stub's parent is $(cat "$S/ppid"), not the server $SP (a shell between)"
for kv in SHELL=/usr/local/lib/claude-vm/term-bash/bash CLAUDE_CODE_SHELL=/usr/local/lib/claude-vm/term-bash/bash \
  EDITOR=/usr/local/lib/claude-vm/no-editor VISUAL=/usr/local/lib/claude-vm/no-editor BROWSER=/usr/local/lib/claude-vm/no-editor "PATH=$UPATH"; do
  [ "$(grep -c "^${kv%%=*}=" "$S/env")" = 1 ] && grep -qxF -- "$kv" "$S/env" || no "env: ${kv%%=*} not pinned"
done
printf -- '--setting-sources\nuser\n--settings\n/etc/claude-code/term-demo.json\n--worktree\n' | cmp -s - "$S/argv" || no "window: claude's argv '$(tr '\n' ' ' <"$S/argv")'"
# the gate: a copy logging nowhere (this PC's log is not the VM's), inside a net namespace with only lo, and outside
sed 's|^NETDEV=/proc/self/net/dev LOGGER=/usr/bin/logger |NETDEV=/proc/self/net/dev LOGGER=/bin/true |' "$G/term-bash/bash" >"$S/gate"
chmod 755 "$S/gate"
grep -q '^NETDEV=/proc/self/net/dev LOGGER=/bin/true ' "$S/gate" || no "gate: copy not made"
o="$(timeout 10 unshare -rn "$S/gate" -c 'echo gate-in' 2>&1)"; [ "$o" = gate-in ] || no "gate: inside (unshare -rn) gave '$(head -c 120 <<<"$o")'"
timeout 10 "$S/gate" -c 'echo gate-out' >"$S/out" 2>&1; rc=$?
[ "$rc" = 126 ] && ! grep -q gate-out "$S/out" || no "gate: outside ran (exit $rc)"
echo "REHEARSAL PASS: server=up cfgerr=0 keys=$n hooks=0 shell=$sh opts=ok access=ok window=direct env=pinned gate=ok"
