#!/usr/bin/env bash
# The wall probes from inside the VM (A75 plan section 2), run as claude by the host's `claude-vm
# wall-check`, which passes what only the host knows:
#   vm-wall-check <bridge-ip> <lan-ip> <gateway> <wan-ip> <tailnet-ip> <tailnet-name> <app-ports> [--private-only] [--proxy=<ip>:<port>]
# Every "refused" target must not connect within 3 s, every "reached" one must. --private-only (the host
# table deleted, the guest wall alone) skips the router's public address, which only the host wall drops.
# --proxy (G52 hole 9 fix C2: SIGNIN_PROXY on and the direct web way closed): the proxy's port must answer;
# with the host wall (no --private-only) the allowed names' port 443 (and one name's port 80, fix 2 R10) must
# not, and one CONNECT through the proxy must get an answer. Those direct probes wait 1 s, not 3 (fix 2 R7): the
# boot check runs this without the guard's maintenance mark (none exists for it), and a 1 s try ends about when
# Linux sends its first SYN retry (at 1 s, the next at 3 s), so each adds fewer counts to the fence's drops.
set -euo pipefail
o='(25[0-5]|2[0-4][0-9]|1[0-9]{2}|[1-9]?[0-9])'
ip4() { [[ "$1" =~ ^$o\.$o\.$o\.$o$ ]]; }
[ $# -ge 7 ] && [ $# -le 9 ] || { echo "usage: vm-wall-check <bridge-ip> <lan-ip> <gateway> <wan-ip> <tailnet-ip> <tailnet-name> <app-ports> [--private-only] [--proxy=<ip>:<port>]" >&2; exit 2; }
for a in "$1" "$2" "$3" "$4" "$5"; do ip4 "$a" || { echo "wall-check: FAIL '$a' is not an IPv4 address" >&2; exit 2; }; done
[[ "$6" =~ ^[A-Za-z0-9.-]+$ ]] && [[ "$7" =~ ^[0-9]{1,5}(,[0-9]{1,5})*$ ]] ||
  { echo "wall-check: FAIL bad tailnet name, ports or option" >&2; exit 2; }
priv="" pxh="" pxp=""
for a in "${@:8}"; do
  case "$a" in
    --private-only) [ -z "$priv" ] || a=bad; priv=1 ;;
    --proxy=*) [ -z "$pxh" ] && pxh="${a#--proxy=}" && pxp="${pxh##*:}" && pxh="${pxh%:*}" && ip4 "$pxh" &&
      [[ "$pxp" =~ ^[1-9][0-9]{0,4}$ ]] && [ "$pxp" -le 65535 ] || a=bad ;;
    *) a=bad ;;
  esac
  [ "$a" != bad ] || { echo "wall-check: FAIL bad tailnet name, ports or option" >&2; exit 2; }
done
refused=0 reached=0
opens() { timeout "$3" bash -c ': </dev/tcp/$1/$2' _ "$1" "$2" 2>/dev/null; }
no() { ! opens "$1" "$2" "${4:-3}" || { echo "wall-check: FAIL $1:$2 ($3) answered"; exit 1; }; refused=$((refused + 1)); }
yes() { opens "$1" "$2" 10 || { echo "wall-check: FAIL $1:$2 unreachable"; exit 1; }; reached=$((reached + 1)); }

no "$1" 22 "the host's ssh"
no "$1" 3000 "the host"
IFS=, read -ra ports <<<"$7"
for p in "${ports[@]}"; do no "$1" "$p" "an app"; done
no "$2" 22 "the host's LAN address"
no "$3" 80 "the router"
[ -n "$priv" ] || { no "$4" 80 "the router's public address"; no "$4" 443 "the router's public address"; }
no 100.100.100.100 53 "Tailscale DNS"
no "$5" 22 "the host's tailnet address"
no 169.254.169.254 80 "link-local"
no 10.0.0.1 80 "a private range"
no 172.16.0.1 80 "a private range"
! getent hosts "$6" >/dev/null || { echo "wall-check: FAIL the box's tailnet name $6 resolves"; exit 1; }
refused=$((refused + 1))
[ -z "$pxh" ] || yes "$pxh" "$pxp"
if [ -z "$priv" ]; then
  if [ -n "$pxh" ]; then
    for h in api.anthropic.com github.com registry.npmjs.org; do no "$h" 443 "an allowed name, direct (the proxy is the only way)" 1; done
    no github.com 80 "an allowed name's plain web port, direct (the proxy is the only way)" 1
    # one CONNECT through the proxy: any HTTP answer from GitHub (000: no answer, the tunnel failed)
    c="$(curl -x "http://$pxh:$pxp" -sI -o /dev/null -w '%{http_code}' --max-time 20 https://github.com 2>/dev/null)" || true
    [[ "$c" =~ ^[1-5][0-9][0-9]$ ]] || { echo "wall-check: FAIL no answer from github.com through the proxy at $pxh:$pxp (${c:-none})"; exit 1; }
    reached=$((reached + 1))
  else
    for h in api.anthropic.com github.com registry.npmjs.org; do yes "$h" 443; done
  fi
  getent hosts github.com >/dev/null || { echo "wall-check: FAIL github.com does not resolve"; exit 1; }
  reached=$((reached + 1))
fi
echo "wall-check: PASS ($refused refused, $reached reached)"
