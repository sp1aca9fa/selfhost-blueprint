#!/usr/bin/env bash
# claude-vm: the owner's commands for Claude's VM (A75 plan sections 0, 2, 5, 7; docs/home-server.md
# section 10). Runs as OWNER_USER; reaches the VM as vmadmin with ~/.ssh/claude-vm and the host key
# pinned in ~/.ssh/claude-vm.known_hosts. As claude it runs commands with an empty environment and no
# login shell: a session can write files in claude's home that a login shell would run unsandboxed.
#   status | wall-check [--private-only] | setup-repos | sync <repo> | add-phone-key
#   login mode: signin | signout | rc-first [repo]
#   token mode: set-token | clear-token | attach <repo> | new <repo> [name]
set -euo pipefail
NAME=claude-vm
SRC="$(dirname "$(readlink -f "$0")")"
if [ -f "$SRC/../box/box-common.sh" ]; then . "$SRC/../box/box-common.sh"; else . "$SRC/../box-common.sh"; fi
. "$SRC/claude-vm-common.sh"

usage() {
  echo "usage: claude-vm status | wall-check [--private-only] | setup-repos | sync <repo> | add-phone-key" >&2
  echo "       login mode: signin | signout | rc-first [repo]; token mode: set-token | clear-token | attach <repo> | new <repo> [name]" >&2
  exit 2
}
fail() { echo "$NAME: FAIL: $*"; exit 1; }
[ $# -ge 1 ] || usage
load_vm_conf || fail "$VMWHY"
[[ "${OWNER_USER:-}" =~ ^[a-z_][a-z0-9_-]{0,31}$ ]] && [ "$OWNER_USER" != root ] || fail "OWNER_USER in $VMCONF is not set (run the claude-vm install)"
me="$(id -un)"
[ "$me" = "$OWNER_USER" ] || [ "$me" = root ] || fail "run as $OWNER_USER (OWNER_USER in $VMCONF)"
H="$R$(getent passwd "$OWNER_USER" | cut -d: -f6)"
[ "$H" != "$R" ] || fail "no home for $OWNER_USER"
REPOS=()
for x in ${RC_REPOS:-}; do [[ "$x" =~ ^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$ ]] || fail "RC_REPOS holds '$x', not a repo name"; REPOS+=("$x"); done

SSHO=(-F /dev/null -i "$H/.ssh/claude-vm" -o IdentitiesOnly=yes -o StrictHostKeyChecking=yes -o "UserKnownHostsFile=$H/.ssh/claude-vm.known_hosts" -o ConnectTimeout=10)
vm() { ssh "${SSHO[@]}" -o BatchMode=yes "vmadmin@$VM_IP" "$@"; }
vmt() { ssh "${SSHO[@]}" -t "vmadmin@$VM_IP" "$@"; }
CENV="/usr/bin/env -i HOME=/home/claude PATH=/home/claude/.local/bin:/usr/bin:/bin LANG=C.UTF-8"
AS="sudo -u claude -H $CENV"
AST="sudo -u claude -H $CENV TERM=xterm-256color"
GIT="/usr/bin/git -c core.hooksPath=/dev/null -c core.fsmonitor=false"
PHONE=/etc/claude-code/phone-settings.json
repo_arg() { [[ "${1:-}" =~ ^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$ ]] && [[ "$1" != *..* ]] || fail "'${1:-}' is not a repo name"; }
mode() { [ "$SIGNIN_MODE" = "$1" ] || fail "this command is for SIGNIN_MODE=$1; $VMCONF has $SIGNIN_MODE"; }
args() { [ "$1" -ge "$2" ] && [ "$1" -le "$3" ] || usage; }

cmd="$1"
shift
case "$cmd" in
  status)
    args $# 0 0
    st="$(virsh -r -c qemu:///system domstate "$VM_NAME" 2>/dev/null | head -1)" || st=""
    echo "vm: ${st:-unknown (virsh)}"
    [ "$st" = running ] || exit 1
    ok=0
    if [ "$SIGNIN_MODE" = login ]; then
      a="$(vm "$AS claude auth status" 2>&1)" || true
      if grep -qE '"loggedIn": *true' <<<"$a"; then echo "sign-in: logged in"; else echo "sign-in: not logged in (claude-vm signin)"; ok=1; fi
      unit=claude-rc
    else
      a="$(vm "sudo stat -c %a:%U /etc/claude-vm/token.env" 2>/dev/null)" || a=""
      case "$a" in "600:root") echo "token: present (root 0600)" ;; "") echo "token: missing (claude-vm set-token)"; ok=1 ;; *) echo "token: $a, not root 0600"; ok=1 ;; esac
      unit=claude-tmux
    fi
    for x in "${REPOS[@]}"; do
      s="$(vm "systemctl is-active $unit@$x" 2>/dev/null)" || true
      [ "$SIGNIN_MODE" = login ] || ! vm "sudo -u claude /usr/bin/tmux -S /run/claude-tmux/$x.sock has-session -t $x" 2>/dev/null || s+=", tmux session"
      echo "$unit@$x: ${s:-unknown}"
      [[ "$s" == active* ]] || ok=1
    done
    exit "$ok" ;;
  wall-check)
    # The probes run in the VM as claude (guest/vm-wall-check.sh); the host gives what only it knows.
    args $# 0 1
    [ $# = 0 ] || [ "$1" = --private-only ] || usage
    rt="$(ip -4 route get 1.1.1.1)" || fail "cannot read the host's route out (ip)"
    lan="$(sed -nE 's/.* src ([0-9.]+).*/\1/p' <<<"$rt")" gw="$(sed -nE 's/.* via ([0-9.]+).*/\1/p' <<<"$rt")"
    wan="$(cat "$WAN4" 2>/dev/null)" || wan=""
    ts="$(tailscale ip -4 2>/dev/null | head -1)" || ts=""
    tsj="$(tailscale status --json 2>/dev/null)" || tsj=""
    tn="$(sed -nE '/"Self"/,/}/{s/.*"DNSName": *"([^"]+)\.?".*/\1/p}' <<<"$tsj" | head -1)"
    tn="${tn%.}"
    ports="$(proxies "$(tailscale serve status --json 2>/dev/null || true)" | sed -nE 's#^https?://(127\.0\.0\.1|localhost):([0-9]+).*#\2#p' | sort -un | paste -sd, -)"
    for v in "lan:$lan" "gateway:$gw" "wan:$wan" "tailnet:$ts"; do valid_ip4 "${v#*:}" || fail "the host's ${v%%:*} address is unknown ('${v#*:}'): no wall-check"; done
    [[ "$tn" =~ ^[A-Za-z0-9.-]+$ ]] || fail "the box's tailnet name is unknown (tailscale status)"
    [[ "$ports" =~ ^[0-9]{1,5}(,[0-9]{1,5})*$ ]] || fail "the apps' ports are unknown (tailscale serve status)"
    vm "sudo -u claude /usr/local/sbin/vm-wall-check $HOST_IP $lan $gw $wan $ts $tn $ports ${1:-}" ;;
  setup-repos)
    args $# 0 0
    vmt "sudo /usr/local/sbin/vm-setup-repos" ;;
  sync)
    # GitHub main into the main checkout, outside the sandbox with the deploy keys (plan section 7).
    args $# 1 1
    repo_arg "$1"
    d="/home/claude/code/$1"
    vm "$AS $GIT -C $d fetch --quiet origin && $AS $GIT -C $d merge --ff-only --quiet origin/main && $AS $GIT -C $d rev-parse --short HEAD" |
      sed "s/^/synced $1 to /" ;;
  add-phone-key)
    args $# 0 0
    [ "$me" = "$OWNER_USER" ] || fail "run as $OWNER_USER without sudo: the key goes in $OWNER_USER's authorized_keys"
    printf 'paste the key line: '
    IFS= read -r line || line=""
    re='^ssh-ed25519 (AAAAC3NzaC1lZDI1NTE5[A-Za-z0-9+/]+={0,2})( [^[:cntrl:]]*)?$'
    [[ "$line" =~ $re ]] || fail "not an ssh-ed25519 public key line (Termius: Keys, the key, Export or Copy public key)"
    b="${BASH_REMATCH[1]}"
    fp="$(ssh-keygen -lf - <<<"ssh-ed25519 $b" 2>/dev/null | cut -d' ' -f2)" && [ -n "$fp" ] || fail "ssh-keygen does not read that key"
    ak="$H/.ssh/authorized_keys"
    if grep -qF " $b " "$ak" 2>/dev/null; then echo "phone key $fp is already there"; exit 0; fi
    (umask 077 && mkdir -p "$H/.ssh" && printf '%s\n' "from=\"100.64.0.0/10\",no-port-forwarding,no-agent-forwarding,no-X11-forwarding ssh-ed25519 $b phone" >>"$ak") ||
      fail "cannot write $ak"
    echo "added phone key $fp (Tailscale only, no tunnels)" ;;
  signin) args $# 0 0; mode login; vmt "$AST claude auth login" ;;
  signout) args $# 0 0; mode login; vm "$AS claude auth logout" ;;
  rc-first)
    # The one-time "Enable Remote Control? (y/n)" needs a terminal: answer y, wait for the URL, Ctrl-C.
    args $# 0 1
    mode login
    r="${1:-${REPOS[0]:-}}"
    repo_arg "$r"
    vmt "sudo -u claude -H /usr/bin/env -i -C /home/claude/code/$r HOME=/home/claude PATH=/home/claude/.local/bin:/usr/bin:/bin LANG=C.UTF-8 TERM=xterm-256color claude remote-control --name $r --settings $PHONE" ;;
  set-token)
    # From a hidden prompt (or stdin), never argv: it reaches the VM on ssh's stdin into a root 0600 file.
    args $# 0 0
    mode token
    if [ -t 0 ]; then read -rsp 'token: ' tok; echo; else IFS= read -r tok || tok=""; fi
    [[ "$tok" =~ ^sk-ant-[a-z0-9]+-[A-Za-z0-9_-]{20,}$ ]] || fail "that is not a claude setup-token token (sk-ant-...): nothing stored"
    printf 'CLAUDE_CODE_OAUTH_TOKEN=%s\n' "$tok" | vm "sudo install -D -m 600 -o root -g root /dev/stdin /etc/claude-vm/token.env" || fail "the VM did not store the token"
    echo "token stored (root 0600)" ;;
  clear-token)
    args $# 0 0
    mode token
    vm "sudo systemctl stop 'claude-tmux@*' && sudo rm -f /etc/claude-vm/token.env" || fail "the VM did not remove the token"
    echo "token removed from the VM; revoke it on claude.ai too" ;;
  attach)
    args $# 1 1
    mode token
    repo_arg "$1"
    vmt "sudo -u claude /usr/bin/tmux -S /run/claude-tmux/$1.sock attach -t $1" ;;
  new)
    # A worktree off main (what sync last fetched) and a window running claude in it, then attach.
    args $# 1 2
    mode token
    repo_arg "$1"
    n="${2:-p$(date +%m%d-%H%M)}"
    [[ "$n" =~ ^[a-z0-9][a-z0-9-]{0,30}$ ]] || fail "'$n' is not a worktree name (a-z, 0-9, -)"
    d="/home/claude/code/$1/.claude/worktrees/$n" s="/run/claude-tmux/$1.sock"
    vm "$AS $GIT -C /home/claude/code/$1 worktree add --quiet -b wt/$n $d main && sudo -u claude /usr/bin/tmux -S $s new-window -t $1 -n $n -c $d claude --settings $PHONE" ||
      fail "no worktree or window for $n"
    vmt "sudo -u claude /usr/bin/tmux -S $s attach -t $1" ;;
  *) usage ;;
esac
