#!/bin/bash -p
# claude-term-attach (a123 plan section 1): vmterm's forced command (/etc/ssh/authorized_keys/vmterm), installed
# /usr/local/sbin/claude-term-attach root 0755. Joins the one tmux session of a repo's claude-term@ server, or makes
# it with one window running Claude Code directly (ARGV, as the conf's `c` binding: claude-vm-phone.test.mjs keeps
# them equal). The repo: $1, else SSH_ORIGINAL_COMMAND (the box's hop passes it), else the only repo, else a
# numbered menu. Refuses with one line and exit 1: a repo not in /etc/claude-vm/term/repos, the box's sign-in
# proxy off, no socket. -N: the client never starts a server (one started as vmterm would run claude as vmterm).
TERMD=/etc/claude-vm/term SOCKD=/run/claude-term TMUX_BIN=/usr/bin/tmux ENV_BIN=/usr/bin/env PROXYC=/etc/claude-vm/signin-proxy.conf
UPATH=/opt/claude-vm/bin:/home/claude/.local/bin:/home/claude/.nvm/versions/node/v24.22.1/bin:/usr/local/bin:/usr/bin:/bin
refuse() { echo "claude-term: $*" >&2; exit 1; }
repos=()
if [ -f "$TERMD/repos" ]; then
  while IFS= read -r x; do [ -z "$x" ] || repos+=("$x"); done <"$TERMD/repos"
fi
[ "${#repos[@]}" -gt 0 ] || refuse "no repo has a phone terminal (claude-vm install on the box)"
if [ "$#" -gt 0 ]; then r="$1"; else r="${SSH_ORIGINAL_COMMAND:-}"; fi
if [ -z "$r" ]; then
  if [ "${#repos[@]}" = 1 ]; then r="${repos[0]}"
  else
    i=0
    for x in "${repos[@]}"; do i=$((i + 1)); echo "$i. $x"; done
    printf 'repo number: '
    n=""
    read -r -t 60 n || { n=""; echo; } # the refusal on a line of its own
    [[ "$n" =~ ^[0-9]{1,2}$ ]] && [ "$((10#$n))" -ge 1 ] && [ "$((10#$n))" -le "${#repos[@]}" ] || refuse "no repo chosen"
    r="${repos[$((10#$n - 1))]}"
  fi
fi
s="${r:0:64}"
[[ "$r" =~ ^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$ ]] && [[ "$r" != *..* ]] || refuse "'${s//[^[:print:]]/?}' is not a repo name"
ok=0
for x in "${repos[@]}"; do [ "$x" != "$r" ] || ok=1; done
[ "$ok" = 1 ] || refuse "'$r' has no phone terminal (repos: ${repos[*]})"
p=""
[ ! -f "$PROXYC" ] || p="$(<"$PROXYC")"
[[ "$p" =~ ^SIGNIN_PROXY=([0-9]{1,3}\.){3}[0-9]{1,3}:[1-9][0-9]{3,4}$ ]] || refuse "the box's sign-in proxy is off: no phone terminal without it"
[ -S "$SOCKD/$r.sock" ] || refuse "claude-term@$r is not running: claude-vm enable on the box"
t="${TERM:-}"
[[ "$t" =~ ^[A-Za-z0-9._+-]{1,64}$ ]] || t=xterm-256color
exec "$ENV_BIN" -i "PATH=$UPATH" "TERM=$t" LANG=C.UTF-8 "$TMUX_BIN" -N -u -S "$SOCKD/$r.sock" new-session -A -s claude -c "/home/claude/code/$r" \
  /usr/bin/env SHELL=/usr/local/lib/claude-vm/term-bash/bash CLAUDE_CODE_SHELL=/usr/local/lib/claude-vm/term-bash/bash EDITOR=/usr/local/lib/claude-vm/no-editor VISUAL=/usr/local/lib/claude-vm/no-editor BROWSER=/usr/local/lib/claude-vm/no-editor "PATH=$UPATH" /home/claude/.local/bin/claude --setting-sources user --settings "/etc/claude-code/term-$r.json" --worktree
