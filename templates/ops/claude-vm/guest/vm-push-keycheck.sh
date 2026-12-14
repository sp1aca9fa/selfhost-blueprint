#!/usr/bin/env bash
# Claude's VM: prove each private repo's deploy key cannot write (W99 plan 1.9.5). Root, in the VM, as
# /usr/local/sbin/vm-push-keycheck; the host runs it as `claude-vm push-keys-check`. As claude, through the
# root-owned ~claude/.ssh/config (Host gh-<repo>: the key, port 443, the pinned host key), the raw probe:
# git-upload-pack must send a ref advertisement (the key is on GitHub and reads), then git-receive-pack must
# send none and exit nonzero (GitHub refuses it a push). Nothing is written, no ref is named, and GitHub's
# wording does not matter. A key that cannot read proves nothing, so it is a FAIL, never "refused".
# One line per private repo: "vm deploy-<repo>: refused", or a FAIL line; exit 1 on any FAIL.
set -euo pipefail
NAME=vm-push-keycheck
. "$(dirname "$(readlink -f "$0")")/guest-common.sh"
[ $# = 0 ] || { echo "usage: vm-push-keycheck" >&2; exit 2; }
[ "$(id -u)" = 0 ] || fail "run as root"
read_repos
# A ref advertisement's first pkt-line: 4 hex of length, 40 hex, a space, then a ref (upload-pack starts at HEAD).
ADV='^[0-9a-f]{4}[0-9a-f]{40} (HEAD|refs/|capabilities\^\{\})'
# probe <repo> <git service> <slug>: its stdout in $GTM/o, its exit code returned. stdin closed: it sends nothing.
probe() {
  local s=0
  asc /usr/bin/timeout -k 5 60 /usr/bin/ssh -F "$CH/.ssh/config" "gh-$1" "$2 '$3.git'" </dev/null >"$GTM/o" 2>"$GTM/e" || s=$?
  return "$s"
}
# adv: the probe's first line is an advertisement (its NULs dropped: the capabilities follow one)
adv() { local l; l="$(head -c 200 "$GTM/o" | head -n 1 | tr -d '\0')"; [[ "$l" =~ $ADV ]]; }
why() { tr -d '\0' <"$GTM/e" | grep -v '^$' | tail -1 | tr -cd '[:print:]' | head -c 160; }
n=0 bad=0
for i in "${!REPO[@]}"; do
  [ "${KIND[$i]}" = private ] || continue
  n=$((n + 1)) r="${REPO[$i]}" s=0
  probe "$r" git-upload-pack "${SLUG[$i]}" || s=$?
  if ! adv; then
    echo "vm deploy-$r: FAIL: unknown, cannot read ${SLUG[$i]} ($(why || true); exit $s): add the key on GitHub first"
    bad=$((bad + 1)); continue
  fi
  s=0
  probe "$r" git-receive-pack "${SLUG[$i]}" || s=$?
  if adv; then
    echo "vm deploy-$r: FAIL: write allowed: untick 'Allow write access' for claude-vm $r on GitHub"
    bad=$((bad + 1))
  elif [ "$s" = 0 ]; then
    echo "vm deploy-$r: FAIL: unknown, the push probe exited 0 without an advertisement"
    bad=$((bad + 1))
  else
    echo "vm deploy-$r: refused"
  fi
done
[ "$n" -gt 0 ] || fail "repos.conf lists no private repo"
[ "$bad" = 0 ] || fail "$bad of $n deploy keys not proven read-only"
echo "push-keys-check: all $n deploy keys refused a push (good)"
