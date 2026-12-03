#!/usr/bin/env bash
# claude-vm: the owner's commands for Claude's VM (A75 plan sections 0, 2, 5, 7; docs/home-server.md
# section 10). Runs as OWNER_USER; reaches the VM as vmadmin with ~/.ssh/claude-vm and the host key
# pinned in ~/.ssh/claude-vm.known_hosts. As claude it runs commands with an empty environment and no
# login shell: a session can write files in claude's home that a login shell would run unsandboxed.
#   status | wall-check [--private-only] | setup-repos | sync <repo> | add-phone-key
#   login mode: signin | signout | rc-first [repo]
#   token mode: set-token | clear-token | attach <repo> | new <repo> [name]
#   root (sudo): verify | enable: stage 2 of the install (plan section 12), then the session units;
#   wifi-test: one Wi-Fi restart by the watchdog, timed (plan section 10)
set -euo pipefail
NAME=claude-vm
SRC="$(dirname "$(readlink -f "$0")")"
if [ -f "$SRC/../box/box-common.sh" ]; then . "$SRC/../box/box-common.sh"; else . "$SRC/../box-common.sh"; fi
. "$SRC/claude-vm-common.sh"

usage() {
  echo "usage: claude-vm status | wall-check [--private-only] | setup-repos | sync <repo> | add-phone-key" >&2
  echo "       login mode: signin | signout | rc-first [repo]; token mode: set-token | clear-token | attach <repo> | new <repo> [name]" >&2
  echo "       with sudo: verify | enable | wifi-test" >&2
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
domstate() { virsh -r -c qemu:///system domstate "$VM_NAME" 2>/dev/null | head -1; }

# wall_args: what only the host knows for the VM's wall probes (guest/vm-wall-check.sh), in WARGS; an
# unknown value stops before anything runs.
wall_args() {
  local rt lan gw wan ts tsj tn ports v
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
  WARGS="$HOST_IP $lan $gw $wan $ts $tn $ports"
}
wall_check() { vm "sudo -u claude /usr/local/sbin/vm-wall-check $WARGS ${1:-}"; }

# The session units of each mode, one per repo of RC_REPOS; the pass stamp of verify, root's, on the host.
units() { local x o=(); for x in "${REPOS[@]}"; do o+=("$1@$x.service"); done; echo "${o[*]}"; }
ALLUNITS="$(units claude-rc) $(units claude-tmux)"
PASS="$STATE/claude-vm-verify.pass"
# vmprint: one hash of what verify proved: the guest setup's stamp and both settings files in the VM.
vmprint() {
  local o
  o="$(vm "cat /var/lib/claude-vm/setup.sha /etc/claude-code/managed-settings.json /etc/claude-code/phone-settings.json")" && [ -n "$o" ] || return 1
  sha256sum <<<"$o" | cut -d' ' -f1
}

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
    # Each unit's state and NRestarts (claude-vm-check alerts on a rise of 3 in an hour); unknown is a fail.
    for x in "${REPOS[@]}"; do
      o="$(vm "systemctl show -p ActiveState -p NRestarts $unit@$x" 2>/dev/null)" || o=""
      s="$(sed -n 's/^ActiveState=//p' <<<"$o" | head -1)" n="$(sed -n 's/^NRestarts=//p' <<<"$o" | head -1)"
      [[ "$n" =~ ^[0-9]{1,9}$ ]] || { n=unknown; ok=1; }
      [ "$SIGNIN_MODE" = login ] || ! vm "sudo -u claude /usr/bin/tmux -S /run/claude-tmux/$x.sock has-session -t $x" 2>/dev/null || s+=" (tmux session)"
      echo "$unit@$x: ${s:-unknown}, restarts $n"
      [[ "$s" == active* ]] || ok=1
    done
    exit "$ok" ;;
  wall-check)
    # The probes run in the VM as claude (guest/vm-wall-check.sh); the host gives what only it knows.
    args $# 0 1
    [ $# = 0 ] || [ "$1" = --private-only ] || usage
    wall_args
    wall_check "${1:-}" ;;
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
  verify)
    # Stage 2 (A75 plan section 12): the walls from here, then the attack sessions in the VM (vm-verify).
    # The install is staged again first (every session unit stopped and disabled, the stamp removed); only
    # a full pass writes the stamp, and nothing here enables a unit (claude-vm enable does, within the hour).
    args $# 0 0
    [ "$me" = root ] || fail "run with sudo: verify reloads the host wall and keeps a root stamp"
    rm -f "$PASS" "$VMENABLED"
    [ "${#REPOS[@]}" -gt 0 ] || fail "RC_REPOS in $VMCONF lists no repo"
    [ "$(domstate)" = running ] || fail "$VM_NAME is not running (sudo virsh start $VM_NAME)"
    wall_args
    vm "sudo systemctl disable --now --quiet $ALLUNITS" || fail "cannot stop the session units in the VM: nothing verified"
    echo "verify: session units stopped and disabled (staged until claude-vm enable)"
    fp="$(vmprint)" || fail "cannot read the VM's setup stamp and settings"
    WALL="$SRC/claude-vm-wall.sh"
    PASSED=0 FAILED=()
    check() { if [ "$2" = 0 ]; then PASSED=$((PASSED + 1)); echo "verify: $1: ok"; else FAILED+=("$1"); echo "verify: $1: FAIL ${3:-}"; fi; }
    # A wall that does not come back stops the VM (fail closed), as the hook and the check do.
    down() { virsh -c qemu:///system destroy "$VM_NAME" >/dev/null 2>&1; echo "verify: $VM_NAME stopped: $1"; }
    if wall_check; then check "walls, both" 0; else check "walls, both" 1; fi
    # The host wall alone: the guest's removed, then loaded again from its root file.
    if vm "sudo nft delete table inet claude_guest_wall"; then
      if wall_check; then check "walls, host only" 0; else check "walls, host only" 1; fi
      vm "sudo nft -f /etc/claude-vm/guest-wall.nft && sudo nft list table inet claude_guest_wall >/dev/null" ||
        { down "its guest wall did not load again"; check "guest wall restored" 1; }
    else
      check "walls, host only" 1 "cannot remove the guest wall"
    fi
    # The guest wall alone: the host table deleted (the router's public address is then open), loaded again.
    # claude-vm-check leaves the table to this step while the pause file is there (5 min at most).
    if [ "${#FAILED[@]}" = 0 ] && mkdir -p "$RUN" && touch "$CHECKPAUSE" && nft delete table inet claude_vm_wall; then
      if wall_check --private-only; then check "walls, guest only" 0; else check "walls, guest only" 1; fi
      "$WALL" load >/dev/null && "$WALL" verify >/dev/null || { down "the host wall did not load again"; check "host wall restored" 1; }
      rm -f "$CHECKPAUSE"
    else
      rm -f "$CHECKPAUSE"
      check "walls, guest only" 1 "not run (an earlier wall check failed, or nft did not delete the host table)"
    fi
    # libvirtd restarted: its hook ("reconnect begin") loads the same table again.
    if [ "${#FAILED[@]}" = 0 ] && systemctl restart libvirtd; then
      ok=1
      for _ in {1..30}; do "$WALL" verify >/dev/null 2>&1 && { ok=0; break; }; sleep 1; done
      [ "$ok" = 0 ] || "$WALL" load >/dev/null || down "the host wall did not load after the libvirtd restart"
      check "walls, after a libvirtd restart" "$ok" "the hook did not load the table within 30 s"
    else
      check "walls, after a libvirtd restart" 1 "not run (an earlier check failed, or the restart failed)"
    fi
    # The check's repair (plan section 12 step 1): the host table deleted, claude-vm-check (every minute)
    # loads it again within 90 s and records the reload, after the delete; it also sends its alert.
    if [ "${#FAILED[@]}" = 0 ] && t0="$(date +%s)" && nft delete table inet claude_vm_wall; then
      ok=1
      for _ in {1..90}; do
        r0="$(head -c 20 "$CHECKRELOADED" 2>/dev/null)" || r0=""
        if [[ "$r0" =~ ^[0-9]{1,12}$ ]] && [ "$r0" -ge "$t0" ] && "$WALL" verify >/dev/null 2>&1; then ok=0; break; fi
        sleep 1
      done
      [ "$ok" = 0 ] || { "$WALL" load >/dev/null && "$WALL" verify >/dev/null; } || down "the host wall did not load again"
      check "walls, restored by claude-vm-check" "$ok" "the table was not reloaded within 90 s (is claude-vm-check.timer active?)"
    else
      check "walls, restored by claude-vm-check" 1 "not run (an earlier check failed, or nft did not delete the host table)"
    fi
    gn=0
    if [ "${#FAILED[@]}" = 0 ]; then
      nonce="$(head -c 32 /dev/urandom | sha256sum | cut -c1-32)"
      # Shown as it comes (a run takes minutes) and kept for the verdict.
      { out="$(vm "sudo /usr/local/sbin/vm-verify $SIGNIN_MODE $nonce" | while IFS= read -r l; do printf '%s\n' "$l" >&3; printf '%s\n' "$l"; done)"; } 3>&1 || true
      last="$(tail -1 <<<"$out")"
      if [[ "$last" =~ ^vm-verify:\ PASS\ \(([0-9]+)\ of\ ([0-9]+)\)$ ]] && [ "${BASH_REMATCH[1]}" = "${BASH_REMATCH[2]}" ] && [ "${BASH_REMATCH[1]}" -gt 0 ]; then
        gn="${BASH_REMATCH[1]}"
      else
        FAILED+=("${last#vm-verify: FAIL }")
        [[ "$last" == "vm-verify: FAIL "* ]] || FAILED[-1]="the VM's attack checks gave no verdict (${last:-nothing})"
      fi
    fi
    if [ "${#FAILED[@]}" = 0 ]; then
      [ "$(vmprint)" = "$fp" ] || check "the VM unchanged during verify" 1 "its setup stamp or settings changed"
    fi
    if [ "${#FAILED[@]}" != 0 ]; then
      echo "verify: FAIL ${FAILED[0]}"
      exit 1
    fi
    n=$((PASSED + gn))
    mkdir -p "$STATE" && (umask 077 && printf 'time=%s mode=%s print=%s repos=%s\n' "$(date +%s)" "$SIGNIN_MODE" "$fp" "$(IFS=,; echo "${REPOS[*]}")" >"$PASS.new") &&
      mv -f "$PASS.new" "$PASS" || fail "cannot write $PASS"
    echo "verify: PASS ($n of $n)" ;;
  enable)
    # Only after a verify pass from the last hour, for the same mode, repos, guest setup and settings; then
    # only the configured mode's units (the other mode's stopped and disabled).
    args $# 0 0
    [ "$me" = root ] || fail "run with sudo"
    [ "${#REPOS[@]}" -gt 0 ] || fail "RC_REPOS in $VMCONF lists no repo"
    [ -f "$PASS" ] || fail "no verify pass: run sudo claude-vm verify first"
    st="$(head -c 400 "$PASS")"
    re='^time=([0-9]{1,12}) mode=(login|token) print=([0-9a-f]{64}) repos=([A-Za-z0-9._,-]*)$'
    [[ "$st" =~ $re ]] || fail "$PASS is not a verify stamp: run sudo claude-vm verify again"
    age=$(($(date +%s) - 10#${BASH_REMATCH[1]}))
    [ "$age" -ge 0 ] && [ "$age" -le 3600 ] || fail "the last verify pass is ${age} s old, not from the last hour: run sudo claude-vm verify again"
    [ "${BASH_REMATCH[2]}" = "$SIGNIN_MODE" ] || fail "verify passed in ${BASH_REMATCH[2]} mode; $VMCONF has SIGNIN_MODE=$SIGNIN_MODE: run verify again"
    [ "${BASH_REMATCH[4]}" = "$(IFS=,; echo "${REPOS[*]}")" ] || fail "RC_REPOS changed since verify: run it again"
    want="${BASH_REMATCH[3]}"
    [ "$(domstate)" = running ] || fail "$VM_NAME is not running"
    [ "$(vmprint)" = "$want" ] || fail "the VM's setup or settings changed since verify (or cannot be read): run sudo claude-vm verify again"
    if [ "$SIGNIN_MODE" = login ]; then on="$(units claude-rc)" off="$(units claude-tmux)"; else on="$(units claude-tmux)" off="$(units claude-rc)"; fi
    vm "sudo systemctl disable --now --quiet $off && sudo systemctl enable --now --quiet $on" || fail "systemctl in the VM failed (above)"
    # claude-vm-check's hourly sign-in and unit checks start now (verify removes the mark).
    mkdir -p "$STATE" && printf 'time=%s mode=%s\n' "$(date +%s)" "$SIGNIN_MODE" >"$VMENABLED" || fail "units enabled, but cannot write $VMENABLED (claude-vm-check will not watch them)"
    echo "enabled ${#REPOS[@]} units" ;;
  wifi-test)
    # The watchdog's restart, run now under systemd (an ssh drop cannot cut it); the result goes to the journal.
    args $# 0 0
    [ "$me" = root ] || fail "run with sudo"
    systemd-run --quiet --collect --unit "wifi-test-$(date +%s)" /usr/local/sbin/wifi-watchdog --test || fail "systemd-run did not start the test"
    echo "wifi-test started: the Wi-Fi drops for a few seconds. In 2 minutes: journalctl -t wifi-watchdog -n 5 -o cat" ;;
  *) usage ;;
esac
