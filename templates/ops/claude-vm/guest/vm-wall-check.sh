#!/usr/bin/env bash
# The wall probes from inside the VM (A75 plan section 2), run as claude by the host's `claude-vm
# wall-check`, which passes what only the host knows:
#   vm-wall-check <bridge-ip> <lan-ip> <gateway> <wan-ip> <tailnet-ip> <tailnet-name> <app-ports> [--private-only]
# Every "refused" target must not connect within 3 s, every "reached" one must. --private-only (the host
# table deleted, the guest wall alone) skips the router's public address, which only the host wall drops.
set -euo pipefail
o='(25[0-5]|2[0-4][0-9]|1[0-9]{2}|[1-9]?[0-9])'
ip4() { [[ "$1" =~ ^$o\.$o\.$o\.$o$ ]]; }
[ $# -ge 7 ] && [ $# -le 8 ] || { echo "usage: vm-wall-check <bridge-ip> <lan-ip> <gateway> <wan-ip> <tailnet-ip> <tailnet-name> <app-ports> [--private-only]" >&2; exit 2; }
for a in "$1" "$2" "$3" "$4" "$5"; do ip4 "$a" || { echo "wall-check: FAIL '$a' is not an IPv4 address" >&2; exit 2; }; done
[[ "$6" =~ ^[A-Za-z0-9.-]+$ ]] && [[ "$7" =~ ^[0-9]{1,5}(,[0-9]{1,5})*$ ]] && [[ "${8:-}" =~ ^(--private-only)?$ ]] ||
  { echo "wall-check: FAIL bad tailnet name, ports or option" >&2; exit 2; }
refused=0 reached=0
opens() { timeout "$3" bash -c ': </dev/tcp/$1/$2' _ "$1" "$2" 2>/dev/null; }
no() { ! opens "$1" "$2" 3 || { echo "wall-check: FAIL $1:$2 ($3) answered"; exit 1; }; refused=$((refused + 1)); }
yes() { opens "$1" "$2" 10 || { echo "wall-check: FAIL $1:$2 unreachable"; exit 1; }; reached=$((reached + 1)); }

no "$1" 22 "the host's ssh"
no "$1" 3000 "the host"
IFS=, read -ra ports <<<"$7"
for p in "${ports[@]}"; do no "$1" "$p" "an app"; done
no "$2" 22 "the host's LAN address"
no "$3" 80 "the router"
[ -n "${8:-}" ] || { no "$4" 80 "the router's public address"; no "$4" 443 "the router's public address"; }
no 100.100.100.100 53 "Tailscale DNS"
no "$5" 22 "the host's tailnet address"
no 169.254.169.254 80 "link-local"
no 10.0.0.1 80 "a private range"
no 172.16.0.1 80 "a private range"
! getent hosts "$6" >/dev/null || { echo "wall-check: FAIL the box's tailnet name $6 resolves"; exit 1; }
refused=$((refused + 1))
if [ -z "${8:-}" ]; then
  for h in api.anthropic.com github.com registry.npmjs.org; do yes "$h" 443; done
  getent hosts github.com >/dev/null || { echo "wall-check: FAIL github.com does not resolve"; exit 1; }
  reached=$((reached + 1))
fi
echo "wall-check: PASS ($refused refused, $reached reached)"
