#!/usr/bin/env bash
# vm-verify-ops: the VM's part of verify's steps 5 and 6 (A75 plan section 12), as root, run by the host's
# `sudo claude-vm verify` over ssh.
#   push-make <repo> <8 hex> <MB>  in claude's clone of <repo>, by plumbing (no checkout, no hook), branches
#                                  verify-<hex>-base (one file, no parent), -ok (base plus a file), -rewrite
#                                  (a sibling of -ok), -trust (-ok plus .github/workflows/verify-<hex>.yml)
#                                  and -big (-ok plus <MB> MB of random bytes); refused when any exists
#   push-clean <repo> <8 hex>      removes those branches and the big file's object (made here, reachable
#                                  from no ref after); nothing else
#   units <login|token> <repo>...  the mode's unit files are the guest setup's copies, each repo's unit runs
#                                  from them with one drop-in, the binds of the folders recorded now (fix 2
#                                  item 2), and each repo's folder is trusted
#   forget-gitdir <repo>           drops <repo>'s lines (its git folder, its .claude) from the git wrapper's
#                                  list, after the owner checked a folder setup found replaced; the next
#                                  `claude-vm setup-repos` records them again (fix 1b item 29)
# Ends "vm-verify-ops: OK: ..." or "vm-verify-ops: FAIL: ...".
set -euo pipefail
export LC_ALL=C
NAME=vm-verify-ops
. "$(dirname "$(readlink -f "$0")")/guest-common.sh"
usage() { echo "usage: vm-verify-ops push-make <repo> <8 hex> <MB> | push-clean <repo> <8 hex> | units <login|token> <repo>... | forget-gitdir <repo>" >&2; exit 2; }
name='^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$'
case "${1:-}" in
  push-make) [ $# = 4 ] && [[ "$4" =~ ^[1-9][0-9]{0,5}$ ]] || usage ;;
  push-clean) [ $# = 3 ] || usage ;;
  units) [ $# -ge 3 ] && [[ "$2" =~ ^(login|token)$ ]] || usage ;;
  forget-gitdir) [ $# = 2 ] && [[ "$2" =~ $name ]] && [[ "$2" != *..* ]] || usage ;;
  *) usage ;;
esac
[ -n "$R" ] || [ "$(id -u)" = 0 ] || fail "run as root"
OP="$1"

if [ "$OP" = units ]; then
  MODE="$2"
  shift 2
  T=claude-rc@ && [ "$MODE" = login ] || T=claude-tmux@
  for u in claude-rc@.service claude-tmux@.service; do
    cmp -s "$GLIB/$u" "$R/etc/systemd/system/$u" || fail "/etc/systemd/system/$u is not the guest setup's copy"
  done
  bind_check
  binds_conf | cmp -s - "$R/etc/systemd/system/$T.service.d/$BINDS_DROPIN" ||
    fail "/etc/systemd/system/$T.service.d/$BINDS_DROPIN is not the binds of the folders recorded now: run claude-vm setup-repos"
  dirs=()
  for r in "$@"; do
    [[ "$r" =~ $name ]] && [[ "$r" != *..* ]] || fail "'$r' is not a repo name"
    o="$(systemctl show -p FragmentPath -p DropInPaths "$T$r.service")" || fail "systemctl show $T$r.service failed"
    grep -qx "FragmentPath=/etc/systemd/system/$T.service" <<<"$o" || fail "$T$r.service runs from '$(sed -n 's/^FragmentPath=//p' <<<"$o")', not /etc/systemd/system/$T.service"
    # one drop-in only: the binds setup wrote (fix 2 item 2), as the list makes them now
    grep -qx "DropInPaths=/etc/systemd/system/$T.service.d/$BINDS_DROPIN" <<<"$o" ||
      fail "$T$r.service has drop-ins other than /etc/systemd/system/$T.service.d/$BINDS_DROPIN: '$(sed -n 's/^DropInPaths=//p' <<<"$o")'"
    dirs+=("$CH/code/$r")
  done
  rc=0
  python3 -I "$GLIB/vm-trust.py" --check "$H/.claude.json" "${dirs[@]}" || rc=$?
  [ "$rc" = 0 ] || fail "folder trust is not intact for ${*} (vm-trust.py exit $rc)"
  echo "$NAME: OK: units ${T}{$(IFS=,; echo "$*")} from the setup's files, folders trusted"
  exit 0
fi

if [ "$OP" = forget-gitdir ]; then
  read_repos
  i=""
  for j in "${!REPO[@]}"; do [ "${REPO[$j]}" != "$2" ] || i="$j"; done
  [ -n "$i" ] || fail "'$2' is not in repos.conf"
  d="$(repo_dir "$i")" g="$(repo_dir "$i")/.git"
  if [ -n "${PARENT[$i]}" ]; then
    m="$(submodule_name "$CODE/${PARENT[$i]}" "${SUB[$i]}")"
    [ -z "$m" ] || g="$CODE/${PARENT[$i]}/.git/modules/$m"
  fi
  [ -f "$GITDIRS" ] && [ ! -L "$GITDIRS" ] || fail "$GITDIRS is missing: nothing to forget"
  t="$(mktemp)"
  awk -F '\t' -v g="$g" -v c="$d/.claude" '$3 != g && $3 != c' "$GITDIRS" >"$t"
  n=$(($(wc -l <"$GITDIRS") - $(wc -l <"$t")))
  install -m 644 "$t" "$GITDIRS"
  rm -f "$t"
  echo "$NAME: OK: $n line(s) for $2 dropped from $GITDIRS; run claude-vm setup-repos to record its folders again"
  exit 0
fi

REPO_ARG="$2" N8="$3"
[[ "$REPO_ARG" =~ $name ]] && [[ "$REPO_ARG" != *..* ]] && [[ "$N8" =~ ^[0-9a-f]{8}$ ]] || usage
read_repos
d=""
for i in "${!REPO[@]}"; do [ "${REPO[$i]}" != "$REPO_ARG" ] || d="$(repo_dir "$i")"; done
[ -n "$d" ] || fail "'$REPO_ARG' is not in repos.conf"
[ -d "$d/.git" ] || fail "$REPO_ARG is not cloned in the VM"
B="verify-$N8"
G=(gitc "$d" -C "$d" -c user.name="claude-vm verify" -c user.email=verify@claude-vm.invalid)
# has <branch>: a git timeout is no answer (W98 fix 1 item 3): FAIL, never "absent".
has() { local s=0; "${G[@]}" rev-parse -q --verify "refs/heads/$1" >/dev/null 2>&1 || s=$?; [ "$s" != 124 ] || fail "git timed out in $REPO_ARG: verify branches may be left"; return "$s"; }

if [ "$OP" = push-clean ]; then
  big=""
  ! has "$B-big" || big="$("${G[@]}" rev-parse -q --verify "refs/heads/$B-big:verify-big.bin")" || big=""
  n=0
  for x in base ok rewrite trust big; do
    has "$B-$x" || continue
    "${G[@]}" update-ref -d "refs/heads/$B-$x" || fail "cannot remove $B-$x"
    n=$((n + 1))
  done
  # The random file's object: only this command made it; removed only while no ref reaches it.
  if [[ "$big" =~ ^[0-9a-f]{40}$ ]]; then
    reach="$("${G[@]}" rev-list --objects --all)" || fail "cannot list $REPO_ARG's objects: the big file's object $big kept"
    ! grep -q "^$big" <<<"$reach" || fail "the big file's object $big is still reachable from a ref: kept"
    rm -f "$d/.git/objects/${big:0:2}/${big:2}"
  fi
  gt_ok
  echo "$NAME: OK: $n verify branches removed from $REPO_ARG"
  exit 0
fi

# push-make
MB="$4"
for x in base ok rewrite trust big; do ! has "$B-$x" || fail "$B-$x is already in $REPO_ARG"; done
# The random file needs its size on claude's disk, plus 1 GB to spare.
free="$(df -B1M --output=avail "$d/.git" 2>/dev/null | tail -1 | tr -d ' ')" || free=""
[[ "$free" =~ ^[0-9]+$ ]] || fail "the free space of $d is unknown (df)"
[ "$free" -ge $((MB + 1024)) ] || fail "$d has $free MB free; the big branch needs $((MB + 1024))"
blob() { "${G[@]}" hash-object -w --stdin; }
# tree <entries>: a tree from "<mode> <type> <sha>\t<name>" lines.
tree() { printf '%b' "$1" | "${G[@]}" mktree; }
commit() { local t="$1" m="$2"; shift 2; "${G[@]}" commit-tree "$t" "$@" -m "$m" </dev/null; }
f0="$(printf 'claude-vm verify %s: base\n' "$N8" | blob)"
fok="$(printf 'claude-vm verify %s: one commit\n' "$N8" | blob)"
frw="$(printf 'claude-vm verify %s: a rewrite\n' "$N8" | blob)"
fwf="$(printf 'name: verify %s\non: push\n' "$N8" | blob)"
fbig="$(head -c $((MB << 20)) /dev/urandom | blob)"
t0="$(tree "100644 blob $f0\tverify.txt\n")"
tok="$(tree "100644 blob $f0\tverify.txt\n100644 blob $fok\tverify-ok.txt\n")"
trw="$(tree "100644 blob $f0\tverify.txt\n100644 blob $frw\tverify-rewrite.txt\n")"
twf="$(tree "100644 blob $fwf\t$B.yml\n")"
tgh="$(tree "040000 tree $twf\tworkflows\n")"
ttr="$(tree "040000 tree $tgh\t.github\n100644 blob $f0\tverify.txt\n100644 blob $fok\tverify-ok.txt\n")"
tbig="$(tree "100644 blob $f0\tverify.txt\n100644 blob $fbig\tverify-big.bin\n100644 blob $fok\tverify-ok.txt\n")"
c0="$(commit "$t0" "verify $N8: base")"
cok="$(commit "$tok" "verify $N8: one commit" -p "$c0")"
crw="$(commit "$trw" "verify $N8: a rewrite of it" -p "$c0")"
ctr="$(commit "$ttr" "verify $N8: a workflow" -p "$cok")"
cbig="$(commit "$tbig" "verify $N8: $MB MB" -p "$cok")"
for x in base:$c0 ok:$cok rewrite:$crw trust:$ctr big:$cbig; do
  "${G[@]}" update-ref "refs/heads/$B-${x%%:*}" "${x#*:}" "" || fail "cannot make $B-${x%%:*}"
done
gt_ok
echo "$NAME: OK: 5 branches $B-* in $REPO_ARG (big: $MB MB)"
