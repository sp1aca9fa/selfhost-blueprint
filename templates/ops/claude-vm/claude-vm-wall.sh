#!/usr/bin/env bash
# The host wall for the Claude VM (A75 plan section 2; docs/claude-vm.md section 4). Root only.
#   load            renders claude-vm-wall.nft, adds the router's last known public address to wan4 in
#                   the same nft transaction, checks both chains, saves the hash of `nft -j list table`
#   verify          0 when the table, both chains and the saved hash match the live table and the template
#                   renders as it did at the load (the conf unchanged); else 1, why
#   set-wan <ipv4>  a new valid address replaces the kept one and reloads; anything else keeps the old
#   hook <domain> <op> <sub> ...  libvirt's qemu hook (qemu.d/50-claude-vm-wall): loads for the VM on
#                   "prepare begin" and "reconnect begin"; non-zero stops or kills the guest (fails closed)
#   unload          deletes the table and the hash (uninstall), refused while the VM's qemu runs
set -euo pipefail
NAME=claude-vm-wall
SRC="$(dirname "$(readlink -f "$0")")"
# box-common sits beside this folder once installed (/usr/local/lib/selfhost-box), in box/ in the blueprint.
if [ -f "$SRC/../box/box-common.sh" ]; then . "$SRC/../box/box-common.sh"; else . "$SRC/../box-common.sh"; fi
. "$SRC/claude-vm-common.sh"
TABLE=(inet claude_vm_wall)
# W107 review X8: the hash of the rendered template at the last load, so a conf change that changes the wall
# (SIGNIN_PROXY switched) fails verify: the install and claude-vm-check then load it again.
WALLRENDER="$RUN/claude-vm-wall.render.sha256"
render_hash() { local t; t="$(render "$SRC/claude-vm-wall.nft")" || return 1; sha256sum <<<"$t" | cut -d' ' -f1; }

usage() { echo "usage: sudo claude-vm-wall load | verify | set-wan <ipv4> | unload | hook <domain> <op> <sub> [extra]" >&2; exit 2; }
fail() { echo "$NAME: FAIL: $*"; exit 1; }
conf() { load_vm_conf || fail "$VMWHY"; }
lock() { mkdir -p "$RUN" && exec 9>"$WALLLOCK" && flock -w 30 9 || fail "another claude-vm-wall held $WALLLOCK for 30 s"; }
# G52: the table without set contents (-t: allow4 changes with every lookup the VM makes, the counter with
# every drop), then wan4's contents, which only a load sets. The counter's value is left out (-t keeps the
# counter's definition); the hash still covers every rule, both sets' definitions and the router address.
table_hash() {
  local j k
  j="$(nft -j -t list table "${TABLE[@]}")" && [ -n "$j" ] && k="$(nft -j list set "${TABLE[@]}" wan4)" && [ -n "$k" ] || return 1
  sed -E 's/"packets": *[0-9]+, *"bytes": *[0-9]+/"packets": 0, "bytes": 0/g' <<<"$j$k" | sha256sum | cut -d' ' -f1
}
chains_ok() {
  local c
  for c in input forward; do nft list chain "${TABLE[@]}" "$c" >/dev/null 2>&1 || { echo "$NAME: FAIL: chain $c of ${TABLE[*]} is missing"; return 1; }; done
}

# The hash goes first, so a failed load never leaves a stale one for verify to match (nft keeps the old
# table when a transaction fails). wan4: a missing state file is unknown (empty set, said aloud); a state
# file that holds no address stops the load, since loading without it would open the router's pages.
# G52 hole 7: a reload keeps the fence's set. allow4's addresses go back in the load's own transaction (a VM's
# cached answer is not dropped); an address the set held with a time left (a set made before G52 fix 1 item 11)
# goes back without one. A set that was not there (the first load
# after a boot) starts empty instead, and the network's dnsmasq is told to forget its cache (HUP), since a
# cached answer never passes through nftset again: the VM's next lookups fill the set. libvirt's pid file
# names that dnsmasq; with none, no dnsmasq runs and nothing is cached.
keep_allow4() {
  local j a
  j="$(nft -j list set "${TABLE[@]}" allow4 2>/dev/null)" || return 1
  [[ "$j" == *'"elem"'* ]] || return 0
  j="${j#*\"elem\"}"  # the elements only: each a plain "a.b.c.d", or an object whose "val" is one
  while read -r a; do
    a="${a//\"/}"
    valid_ip4 "$a" && [[ ", $KEEP, " != *", $a, "* ]] && KEEP+="${KEEP:+, }$a"
  done < <(grep -oE '"[0-9]{1,3}(\.[0-9]{1,3}){3}"' <<<"$j")
  return 0
}
dns_forget() {
  local pf="$R/run/libvirt/network/$VM_NET.pid" pid
  [ -e "$pf" ] || return 0
  pid="$(<"$pf")" || pid=""
  if [[ "$pid" =~ ^[1-9][0-9]*$ ]] && [ "$(cat "$R/proc/$pid/comm" 2>/dev/null)" = dnsmasq ] && kill -HUP "$pid" 2>/dev/null; then return 0; fi
  echo "$NAME: WARN: could not tell the network's dnsmasq ($pf) to forget its cache: the VM's cached names are dropped until they expire (at most an hour)"
}

load() {
  local ip="" rules h rh new=0
  rm -f "$WALLHASH" "$WALLRENDER"
  if [ -e "$WAN4" ]; then
    ip="$(<"$WAN4")" || fail "cannot read $WAN4"
    valid_ip4 "$ip" || fail "$WAN4 holds no valid IPv4 address: wall not loaded"
  else
    echo "$NAME: the router's public address is unknown: wan4 stays empty until the check learns it"
  fi
  KEEP=""
  keep_allow4 || new=1
  rules="$(render "$SRC/claude-vm-wall.nft")" || fail "cannot render $SRC/claude-vm-wall.nft"
  rh="$(sha256sum <<<"$rules" | cut -d' ' -f1)"
  [ -z "$ip" ] || rules+=$'\n'"add element ${TABLE[*]} wan4 { $ip }"
  [ -z "$KEEP" ] || rules+=$'\n'"add element ${TABLE[*]} allow4 { $KEEP }"
  nft -f - <<<"$rules" || fail "nft did not load the wall"
  [ "$new" = 0 ] || dns_forget
  chains_ok || exit 1
  h="$(table_hash)" || fail "cannot list ${TABLE[*]} after loading it"
  printf '%s\n' "$rh" >"$WALLRENDER.new" && mv "$WALLRENDER.new" "$WALLRENDER" || fail "cannot write $WALLRENDER"
  printf '%s\n' "$h" >"$WALLHASH.new" && mv "$WALLHASH.new" "$WALLHASH" || fail "cannot write $WALLHASH"
  echo "$NAME: OK: loaded (wan4 ${ip:-unknown})"
}

verify() {
  local h
  nft list table "${TABLE[@]}" >/dev/null 2>&1 || fail "table ${TABLE[*]} is missing"
  chains_ok || exit 1
  [ -s "$WALLHASH" ] || fail "no saved hash in $WALLHASH (not loaded since boot, or the last load failed)"
  h="$(table_hash)" || fail "cannot list ${TABLE[*]}"
  [ "$h" = "$(<"$WALLHASH")" ] || fail "table ${TABLE[*]} differs from the one loaded"
  h="$(render_hash)" || fail "cannot render $SRC/claude-vm-wall.nft"
  [ -s "$WALLRENDER" ] && [ "$h" = "$(<"$WALLRENDER")" ] || fail "the conf or the template changed since the wall was loaded (claude-vm-wall load)"
  echo "$NAME: OK"
}

[ $# -ge 1 ] || usage
case "$1" in
  hook) # libvirt writes the domain XML on stdin; every other operation and domain passes untouched.
    [ $# -ge 4 ] || usage
    [ -t 0 ] || cat >/dev/null
    case "$3 $4" in "prepare begin" | "reconnect begin") ;; *) exit 0 ;; esac
    need_root; conf
    [ "$2" = "$VM_NAME" ] || exit 0
    # G52 part 4: a start (never a reconnect of a running VM) waits for the guard: refused while a trip
    # stands (the owner signs out of all devices first, then `claude-vm-guard reset`) or the guard is down.
    if [ "$3" = prepare ]; then
      [ ! -e "$STATE/claude-vm-guard.tripped" ] || { why="$(<"$STATE/claude-vm-guard.tripped")" || true; fail "the guard tripped (${why:0:300}): $(trip_steps "$STATE/claude-vm-guard.tripped")"; }
      # three looks 2 s apart: a guard between a crash and its restart (RestartSec=2) is not down
      for i in 1 2 3; do
        ! systemctl is-active --quiet claude-vm-guard.service || break
        [ "$i" != 3 ] || fail "claude-vm-guard.service is not running: the VM starts only under its guard"
        sleep 2
      done
    fi
    lock; load
    # Fix 2 item 7: the start's time for claude-vm-check (never a reason to stop the VM).
    [ "$3" != prepare ] || { mkdir -p "$RUN" && printf '%(%s)T\n' -1 >"$VMSTARTED.new" && mv -f "$VMSTARTED.new" "$VMSTARTED"; } 2>/dev/null || true ;;
  load | verify) [ $# = 1 ] || usage; need_root; conf; lock; "$1" ;;
  set-wan)
    [ $# = 2 ] || usage
    need_root; conf; lock
    old="$(cat "$WAN4" 2>/dev/null || true)"
    valid_ip4 "$2" || fail "'$2' is not an IPv4 address: wan4 keeps ${old:-unknown}"
    [ "$old" != "$2" ] || { echo "$NAME: OK: wan4 unchanged ($2)"; exit 0; }
    mkdir -p "$STATE" && printf '%s\n' "$2" >"$WAN4.new" && mv "$WAN4.new" "$WAN4" || fail "cannot write $WAN4"
    echo "$NAME: wan4 ${old:-unknown} -> $2"
    load ;;
  unload)
    [ $# = 1 ] || usage
    need_root; conf; lock
    ! pgrep -f -- "qemu.*-name guest=$VM_NAME(,| |$)" >/dev/null || fail "the VM $VM_NAME still runs: shut it down first"
    if nft list table "${TABLE[@]}" >/dev/null 2>&1; then nft delete table "${TABLE[@]}" || fail "nft did not delete ${TABLE[*]}"; fi
    rm -f "$WALLHASH" "$WALLRENDER"
    echo "$NAME: OK: unloaded" ;;
  *) usage ;;
esac
