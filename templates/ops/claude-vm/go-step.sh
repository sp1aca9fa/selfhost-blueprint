#!/usr/bin/env bash
# go-step.sh: Go and Kumo's modules for Claude's VM (docs/claude-vm.md), on the box as root, run by vm-update after
# enable (the installed copy, no arguments). go-files.txt beside it pins every file: one "<sha256> <size> <address>" a
# line, no header; its own sha256 is its version. The box downloads (the VM's wall opens no Go host) as nobody; root
# checks size and hash of its own copy and sends one tar to guest/go-setup.sh in the VM, which checks again, test-builds
# and switches. A list the VM already uses: no download. Last line "Go: PASS ..." or "Go: FAIL: ..."; exit 0 only for
# PASS. A FAIL changes nothing: the VM, its sessions and the Go it had before go on; run it again after the cause is gone.
set -euo pipefail
export LC_ALL=C
umask 077
NAME=Go SAID=0 W=""
say() { SAID=1; echo "Go: $*"; }
fail() { say "FAIL: $*"; exit 1; }
# vmfail <text>: the VM's own lines first, marked as its (never the last line: that one is ours).
vmfail() { sed 's/^/  VM: /' <<<"$OUT"; fail "$*"; }
on_exit() {
  local rc=$?
  trap '' TERM INT HUP
  [ -z "$W" ] || rm -rf -- "$W"
  [ "$SAID" = 1 ] || { [ "$rc" != 0 ] || rc=1; echo "Go: FAIL: stopped before its end (exit $rc)"; }
  exit "$rc"
}
trap on_exit EXIT
trap 'exit 1' TERM INT HUP
SRC="$(dirname "$(readlink -f "$0")")"
[ $# = 0 ] || fail "usage: sudo $SRC/go-step.sh (no arguments)"
if [ -f "$SRC/../box/box-common.sh" ]; then . "$SRC/../box/box-common.sh"; else . "$SRC/../box-common.sh"; fi
. "$SRC/claude-vm-common.sh"
need_root
load_vm_conf || fail "$VMWHY"
[[ "${OWNER_USER:-}" =~ ^[a-z_][a-z0-9_-]{0,31}$ ]] && [ "$OWNER_USER" != root ] && OH="$(getent passwd "$OWNER_USER" | cut -d: -f6)" && [ -n "$OH" ] ||
  fail "OWNER_USER in $VMCONF is not set (run the claude-vm install)"
K="$R$OH/.ssh/claude-vm" # the install's own way in
SSHVM=(ssh -F /dev/null -i "$K" -o IdentitiesOnly=yes -o BatchMode=yes -o ConnectTimeout=10 -o ServerAliveInterval=15 -o ServerAliveCountMax=4
  -o StrictHostKeyChecking=yes -o "UserKnownHostsFile=$K.known_hosts" "vmadmin@$VM_IP" sudo /usr/local/lib/claude-vm/go-setup.sh)

# parse_list <file>: one "<sha256> <size> <address>" a line, nothing else: Go's archive once, the rest module files. Fills SUM,
# SIZE, URL (without https://), GOV (Go's version), and WHY when it refuses. The VM's test build uses modernc.org/sqlite.
parse_list() {
  local l u n=0 re='^([0-9a-f]{64}) ([1-9][0-9]{0,8}) https://(go\.dev/dl/go(1\.[0-9]+(\.[0-9]+)?)\.linux-amd64\.tar\.gz|proxy\.golang\.org/[a-z0-9._/!~-]+/@v/v[A-Za-z0-9._!+-]+\.(mod|zip))$'
  SUM=() SIZE=() URL=() GOV=""
  while IFS= read -r l || [ -n "$l" ]; do
    n=$((n + 1)) WHY="line $n of the list is not a pinned Go or module file, or is there twice"
    [[ "$l" =~ $re ]] || return 1
    u="${BASH_REMATCH[3]}"
    [[ "$u" != *..* && "$u" != *//* && "$u" != */.* && " ${URL[*]} " != *" $u "* ]] || return 1
    SUM+=("${BASH_REMATCH[1]}") SIZE+=("${BASH_REMATCH[2]}") URL+=("$u")
    if [ -n "${BASH_REMATCH[4]}" ]; then [ -z "$GOV" ] || return 1; GOV="${BASH_REMATCH[4]}"; fi
  done <"$1"
  WHY="the list lacks Go's archive or modernc.org/sqlite's zip"
  [ -n "$GOV" ] && [[ " ${URL[*]} " == *" proxy.golang.org/modernc.org/sqlite/@v/"+([^/ ]).zip" "* ]]
}

# fetch <address> <size> <file>: nobody's curl writes into a pipe, root's file is never open to it. https only, every
# redirect too (the module proxy sends big zips to another host); the hash decides what is taken.
fetch() {
  runuser -u nobody -- curl -q -fsSL --proto =https --proto-redir =https --connect-timeout 20 --max-time 600 "$1" </dev/null 9>&- |
    head -c "$(($2 + 1))" 9>&- >"$3"
}
# vm <seconds> [<argument>...]: go-setup.sh in the VM; its text (cut, printable only) in $W/out, its exit code returned.
# In a subshell without the lock (as 9>&- above): what outlives a killed run must not hold up the next one.
vm() (
  exec 9>&-
  s="$1" rc=0
  shift
  timeout -k 10 "$s" "${SSHVM[@]}" "$@" 2>&1 | head -c 20000 | clean >"$W/out" || rc="${PIPESTATUS[0]}"
  exit "$rc"
)

mkdir -p "$RUN" "$STATE"
exec 9>"$RUN/claude-vm-go.lock"
flock -n 9 || fail "another run of this step is still at work"
W="$STATE/claude-vm-go.new" # one fixed place, so what a killed run left goes here
rm -rf -- "$W"
mkdir "$W"
cp "$SRC/go-files.txt" "$W/go-files.txt" || fail "go-files.txt is missing (run the claude-vm install)"
parse_list "$W/go-files.txt" || fail "go-files.txt: $WHY"
SHA="$(sha256sum <"$W/go-files.txt")" SHA="${SHA%% *}"

rc=0
vm 300 --check "$SHA" </dev/null || rc=$?
OUT="$(cat "$W/out")"
case "$rc" in
  0) [ "${OUT##*$'\n'}" = "go-setup: there go$GOV" ] || vmfail "the VM's answer is odd (above)"; say "PASS (already there): go$GOV"; exit 0 ;;
  10) ;;
  124 | 137 | 255) vmfail "the VM does not answer over ssh (exit $rc)" ;;
  *) vmfail "the VM refused (exit $rc; above: why)" ;;
esac

echo "downloading go$GOV and $((${#URL[@]} - 1)) module files"
for i in "${!URL[@]}"; do
  f="$W/files/${URL[$i]}"
  mkdir -p "${f%/*}"
  for try in 1 2 3; do
    rc=0
    fetch "https://${URL[$i]}" "${SIZE[$i]}" "$f" 2>"$W/err" || rc=$?
    n="$(stat -c %s "$f")"
    [ "$rc" != 0 ] && [ "$n" -le "${SIZE[$i]}" ] && [ "$try" -lt 3 ] || break
    sleep 5
  done
  [ "$n" -le "${SIZE[$i]}" ] || fail "${URL[$i]} is larger than the list says (${SIZE[$i]} bytes)"
  [ "$rc" = 0 ] || fail "${URL[$i]} did not download: $(tail -n 1 "$W/err" | clean)"
  [ "$n" = "${SIZE[$i]}" ] || fail "${URL[$i]} has $n bytes, the list says ${SIZE[$i]}"
  [ "$(sha256sum <"$f")" = "${SUM[$i]}  -" ] || fail "${URL[$i]} is not the file the list pins (sha256)"
done

echo "unpacking and test-building in the VM (some minutes)"
rc=0
tar -C "$W" --owner=0 --group=0 --numeric-owner -cf - go-files.txt files 9>&- | { exec 9>&-; vm 1500; } || rc=$?
OUT="$(cat "$W/out")"
[ "$rc" = 0 ] && [ "${OUT##*$'\n'}" = "go-setup: PASS go$GOV $SHA" ] || vmfail "the VM did not take it (exit $rc; above: why)"
say "PASS: go$GOV and $((${#URL[@]} - 1)) module files are in the VM"
