#!/usr/bin/env bash
# The keys of the repos this folder lists, looked at BEFORE an install takes the list (vm-update steps 3 and 5; root on
# the box, from ~/claude-vm-src; docs/claude-vm.md section 8). Changes nothing the VM or its sessions use:
#   check           makes the missing keys (as the guest setup, claude-vm sync-keys and claude-push keys make them),
#                   asks GitHub about each, prints those not right yet with the page that adds them. Exit 0: all good, or
#                   nothing new (then GitHub is not asked); 10: keys to add; 1: cannot tell
#   cloned          exit 10 when a private repo of the list is not cloned in the VM yet, 1 when the VM does not say
#   new             names the private repos of their own (or whose nested repo) this box lacks, and those an unfinished run
#                   brought ($NEWREC, where it writes them: gone after a good enable)
#   copies          up to 3 sync runs, until each cloned to-do list has its copy in the VM (install.sh's own reading)
#   without <repo>  takes a top-level private repo, the repos nested in it and their to-do lists out of this folder's lists
#   back <repo>     the way back from a repo that does not come in, the only one: without, install, verify, enable; needs
#                   neither GitHub's new keys nor the PC, goes on when the ssh connection drops, may be run again
#   up              the same without taking a repo out: the sessions back up from a phone whose connection may drop
#   way <repo>...   prints the line that runs back, as the owner copies it
# "Cannot tell" is never "good". GitHub is only asked, never sent anything: a push is offered and dropped.
set -euo pipefail
umask 022
NAME=repo-keys
SRC="$(dirname "$(readlink -f "$0")")"
. "${BOX_ROOT:-}/usr/local/lib/selfhost-box/box-common.sh"
. "$SRC/claude-vm-common.sh"
. "$SRC/claude-vm-git.sh" # GH_HOSTKEY, ghssh, read_host_repos
fail() { echo "$NAME: FAIL: $*"; exit 1; }
usage() { echo "usage: repo-keys.sh check | cloned | new | copies | without <repo> | back <repo> | up | way <repo>..." >&2; exit 2; }
need_root
cd /
MODE="${1:-}" WHAT="${2:-}"
case "$MODE:$#" in check:1 | cloned:1 | new:1 | copies:1 | without:2 | back:2 | up:1 | way:[2-9]) ;; *) usage ;; esac
OLDL="$R/usr/local/lib/selfhost-box/claude-vm/guest/repos.conf" NEWREC="$STATE/claude-vm-new-repos" BACKLOG="$STATE/claude-vm-back.log"
RO='ERROR: The key you are authenticating with has been marked as read only.' # vm-setup-repos.sh's line: GitHub's own words
REFUSED='Permission denied \(publickey\)|ERROR: Repository not found|ERROR: Permission to .* denied|marked as read only' # GitHub knows no such key there
rows() { awk '/^[ \t]*#/ || !NF { next } { $1 = $1; print }' "$1"; }
tops() { rows "$SRC/guest/repos.conf" | awk '$2 == "private" && NF == 2 || $2 == "public" { sub(/^.*\//, "", $1); print $1 }'; } # the repos of their own
way() { # lines of at most 65 characters, with nothing before them; the copy on the box, or before the first install the one sent
  local r b="${OLDL#"$R"}"; b="${b%/guest/*}/repo-keys.sh"
  grep -qs '^#   back <repo>' "$R$b" || b='~/claude-vm-src/repo-keys.sh'
  echo "$NAME: if $* does not come in, this takes it out again and brings the others back (on the box, about 1 hour, also with the PC off):"
  for r; do printf 'sudo %s \\\n  back %s\n' "$b" "$r"; done
  echo "$NAME: after it, every vm-update needs the ending$(printf ' --without=%s' "$@") until the repo works"
}
if [ "$MODE" = way ]; then shift; way "$@"; exit 0; fi

if [ "$MODE" = up ] && [ -e "$VMENABLED" ]; then echo "$NAME: the sessions are up: nothing to do"; exit 0; fi
if [ "$MODE" = back ] || [ "$MODE" = up ]; then
  [ "$MODE" = up ] || [[ "$WHAT" =~ ^[A-Za-z0-9][A-Za-z0-9._-]*$ ]] || usage
  listed() { rows "$SRC/guest/repos.conf" | cut -d' ' -f1 | sed 's#.*/##' | grep -xF -- "$WHAT" >/dev/null; }
  if [ "$MODE" = back ] && ! listed && [ -e "$VMENABLED" ] && ! grep -qsxF -- "$WHAT" "$NEWREC"; then echo "$NAME: $WHAT is not in the lists and the sessions are up: nothing to do"; exit 0; fi
  back() {
    local v s=0
    echo "$NAME: $MODE${WHAT:+ without $WHAT}, $(date '+%F %H:%M'); it goes on if the connection drops, its log: ${BACKLOG#"$R"}"
    if [ "$MODE" = up ]; then :; elif listed; then "$SRC/repo-keys.sh" without "$WHAT" || return 1; else echo "$NAME: $WHAT is out of this folder's lists already"; fi
    v="$(mktemp)"
    inst() { s=0; { "$SRC/install.sh" --new-repos || s=$?; echo "$s" >"$v.s"; } 2>&1 | tee "$v"; s="$(cat "$v.s")"; }
    inst
    if [ "$s" = 75 ] || { [ "$s" != 0 ] && grep -q 'run install again once it ends' "$v"; }; then # nobody is there to try again
      echo "$NAME: another job holds the box: waiting 10 minutes, then install once more ($(date +%H:%M))"; sleep "${VM_UPDATE_WAIT:-600}"; inst
    fi
    [ "$s" = 0 ] || fail "install, exit $s: nothing enabled; the same line again goes on (if another job holds the box: in 10 minutes)"
    { claude-vm verify || s=$?; echo "$s" >"$v.s"; } 2>&1 | tee "$v"
    s="$(cat "$v.s")"; grep -qE '^verify: PASS \([0-9]+ of [0-9]+\)' "$v" || s="$s, no PASS line"; rm -f -- "$v" "$v.s"
    [ "$s" = 0 ] || fail "verify, exit $s: not enabled; the same line again tries once more"
    claude-vm enable || fail "enable, though verify passed: within 1 hour run: sudo claude-vm enable"
    rm -f -- "$NEWREC"
    echo "$NAME: ${WHAT:+$WHAT left out; }up: $(tops | paste -sd, - | sed 's/,/, /g')"
  }
  trap '' HUP # a dropped ssh: every step goes on (install.sh cannot trap it again), tee -p writes on to the log
  (umask 077; : >>"$BACKLOG") || fail "cannot write $BACKLOG"
  set +e; (set -e; back) </dev/null 2>&1 | tee -p -a "$BACKLOG"; exit "${PIPESTATUS[0]}"
fi

if [ "$MODE" = without ]; then
  L="$SRC/guest/repos.conf" D="$SRC/guest/todo.conf"
  # <r>'s own row (top level: two fields) and the rows whose parent it is
  gone="$(awk -v r="$WHAT" '/^[ \t]*#/ || !NF { next } { n = $1; sub(/^.*\//, "", n) } n == r && NF == 2 && $2 == "private" { print n; own = 1 } $3 == r { print n } END { exit !own }' "$L")" ||
    fail "$WHAT is not a private repo of its own in this commit's list: nothing changed"
  drop() { awk -v g="$(paste -sd' ' - <<<"$gone")" 'BEGIN { split(g, a, " "); for (i in a) x[a[i]] = 1 } /^[ \t]*#/ || !NF { print; next } { n = $1; sub(/^.*\//, "", n) } !(n in x)' "$1"; }
  for f in "$L" "$D"; do
    new="$(drop "$f"; echo .)" # written in place: the copy stays its owner's, whose next scp replaces it
    printf %s "${new%.}" >"$f" && [ "$(cat "$f"; echo .)" = "$new" ] || fail "cannot write $f"
  done
  echo "$NAME: this run leaves out: $(paste -sd' ' - <<<"$gone")"
  exit 0
fi

load_vm_conf || fail "$VMWHY"
[[ "${OWNER_USER:-}" =~ ^[a-z_][a-z0-9_-]{0,31}$ ]] && [ "$OWNER_USER" != root ] || fail "OWNER_USER in $VMCONF is not set (run the claude-vm install)"
OH="$R$(getent passwd "$OWNER_USER" | cut -d: -f6)"
[ "$OH" != "$R" ] || fail "no home for $OWNER_USER"
SSHVM=(ssh -F /dev/null -i "$OH/.ssh/claude-vm" -o IdentitiesOnly=yes -o BatchMode=yes -o ConnectTimeout=10 -o ServerAliveInterval=15 -o ServerAliveCountMax=4
  -o StrictHostKeyChecking=yes -o "UserKnownHostsFile=$OH/.ssh/claude-vm.known_hosts" "vmadmin@$VM_IP")
read_host_repos
PRIV=() # <repo>:<owner/repo>
for i in "${!ALLREPOS[@]}"; do [ "${ALLKINDS[$i]}" != private ] || PRIV+=("${ALLREPOS[$i]}:${ALLSLUGS[$i]}"); done
[ "${#PRIV[@]}" -gt 0 ] || { [ "$MODE" = new ] || echo "$NAME: the list has no private repo"; exit 0; }

# The VM's half: root there, with the VM's own guest-common.sh (asc: as claude, no login shell, the sign-in proxy's way out).
# stamps: "clone <repo> yes|no". keys: "pub <repo> <key>", then "state <repo> good|writes|none|unsure <why>": none only on
# GitHub's own refusal, good only on its read-only line, anything else unsure. Each ends "end".
VMHALF="RO='$RO' REFUSED='$REFUSED'"$'\n''main() {
  set -euo pipefail
  umask 022
  NAME=repo-keys
  . "${GUEST_ROOT:-}/usr/local/lib/claude-vm/guest-common.sh"
  local mode="$1" x r s k c; shift
  if [ "$mode" = stamps ]; then
    for x; do r="${x%%:*}"; if [ -f "$R/var/lib/claude-vm/clones/$r" ]; then echo "clone $r yes"; else echo "clone $r no"; fi; done
    echo end; return
  fi
  T="$(mktemp -d "$R/run/repo-keys.XXXXXX")"; trap '\''rm -rf -- "$T" "$GTM"'\'' EXIT
  chmod 755 "$T"
  say() { echo "state $1 $2 $(tr -d "\0" <"$T/e" | grep -v "^$" | tail -1 | tr -cd "[:print:]" | head -c 160) (exit $s)"; }
  ask() { s=0; asc /usr/bin/timeout -k 5 60 /usr/bin/ssh -F "$T/ssh-$r" "gh-$r" "$1 '\''${x#*:}.git'\''" </dev/null >"$T/o" 2>"$T/e" || s=$?
    [[ "$(head -c 200 "$T/o" | head -n 1 | tr -d "\0")" =~ ^[0-9a-f]{44}\ (HEAD|refs/|capabilities\^\{\}) ]]; }
  for x; do
    r="${x%%:*}" k="$H/.ssh/deploy-${x%%:*}"
    # the guest setup'\''s own line (guest-setup.sh, private repos), which then finds the key and keeps it
    if [ ! -s "$k" ] || [ ! -s "$k.pub" ]; then rm -f "$k" "$k.pub"; ssh-keygen -q -t ed25519 -N "" -C "claude-vm $r" -f "$k" </dev/null >/dev/null; fi
    fix claude 600 "$k"; fix claude 644 "$k.pub"
    echo "pub $r $(head -n 1 "$k.pub")"
    # the way a clone goes (port 443, the pinned host key, the proxy), from an installed block, with this key alone
    c="$T/ssh-$r"
    awk -v r="$r" -v k="$CH/.ssh/deploy-$r" "/^Host gh-/ { if (b++) exit; print \"Host gh-\" r; next } b && /^ *IdentityFile / { print \"  IdentityFile \" k; next } { print }" "$H/.ssh/config" >"$c"
    chmod 644 "$c"
    [ "$(grep -c "^Host gh-" "$c")" = 1 ] && [ "$(grep -c IdentityFile "$c")" = 1 ] || fail "no Host gh- block in ~claude/.ssh/config to copy"
    if ! ask git-upload-pack; then if grep -qaE "$REFUSED" "$T/e"; then say "$r" none; else say "$r" unsure; fi
    elif ask git-receive-pack; then echo "state $r writes"
    elif grep -qxF "$RO" "$T/e"; then echo "state $r good"
    else say "$r" unsure; fi
  done
  echo end
}
main "$@"'
# vmask <stamps|keys>: the VM's half run, its lines in $VMSAYS; fails without its last line
vmask() { VMSAYS="$("${SSHVM[@]}" "sudo /bin/bash -s -- $1 ${PRIV[*]}" <<<"$VMHALF" 2>&1 | clean)" && [ "$(tail -n 1 <<<"$VMSAYS")" = end ]; }
missing() { local x; for x in "${PRIV[@]}"; do grep -qx "clone ${x%%:*} yes" <<<"$VMSAYS" || echo "${x%%:*}"; done | paste -sd' ' -; }

if [ "$MODE" = cloned ]; then
  vmask stamps || fail "the VM does not say what it has cloned ($(tail -n 1 <<<"$VMSAYS"))"
  m="$(missing)"
  [ -n "$m" ] || exit 0
  echo "$NAME: not cloned in the VM yet: $m"; exit 10
fi

# recorded: what an unfinished run brought, by this list. The sessions up: it ended well after all (enable by hand), so none
recorded() { [ -e "$VMENABLED" ] || [ ! -e "$NEWREC" ] || while read -r r; do [ "$(kind_of "$r")" != private ] || ! tops | grep -xF -- "$r" >/dev/null || echo "$r"; done <"$NEWREC"; }
if [ "$MODE" = new ]; then # never by what the VM has cloned: a rebuilt VM has nothing yet, and no old repo is new. No list yet: a first install, nothing to go back to
  [ -f "$OLDL" ] || exit 0
  n="$(recorded; while read -r slug kind par _; do
    [ "$kind" = private ] || continue
    t="${par:-${slug#*/}}"
    if ! rows "$OLDL" | cut -d' ' -f1 | grep -xF "$slug" >/dev/null; then [ "$(kind_of "$t")" != private ] || echo "$t"; fi
  done < <(rows "$HREPOS"))"; n="$(sort -u <<<"$n" | sed '/^$/d')"
  # before the install: a run cut off later still names them. The names of a list this run leaves out stay in it
  if [ -n "$n" ]; then { if [ -e "$VMENABLED" ] || [ ! -e "$NEWREC" ]; then echo "$n"; else sort -u - "$NEWREC" <<<"$n"; fi >"$NEWREC.new" && mv -f -- "$NEWREC.new" "$NEWREC"; } || fail "cannot write $NEWREC"; echo "$n"; fi
  exit 0
fi

if [ "$MODE" = copies ]; then
  TDSYNC="$OH/.local/share/claude-vm/sync"
  gsha="$("${SSHVM[@]}" cat /var/lib/claude-vm/setup.sha </dev/null 2>/dev/null)" || gsha=""
  [[ "$gsha" =~ ^[0-9a-f]{64}$ ]] || fail "the VM does not say which guest setup it has"
  for t in 1 2 3; do
    [ "$t" = 1 ] || sleep "${REPO_KEYS_WAIT:-10}"
    ! lock_held "$RUN/box-stop.lock" -s || fail "box-stop runs: no sync started"
    # one start can join a run begun before the clone, which copies nothing of it: so up to 3, each followed by a look
    timeout 300 systemctl start claude-vm-sync.service </dev/null >/dev/null 2>&1 || true
    todo_check && [ "${#TDNAMED[@]}" = 0 ] && { echo "$NAME: to-do copies: $(printf '%s, ' "${TDLINE[@]}" | sed 's/, $//')"; exit 0; }
  done
  fail "to-do copies not ready after 3 sync runs: $(printf '%s; ' ${TDBAD[@]+"${TDBAD[@]}"} ${TDNAMED[@]+"${TDNAMED[@]}"} | sed 's/; $//')"
fi

# --- check ---
same=0 # 1: every row is one the box has already (a list with fewer, vm-update --without, brings nothing new)
[ -f "$OLDL" ] || { echo "$NAME: no list on this box yet: a first install makes the keys itself"; exit 0; }
r="$(recorded | paste -sd' ' -)"
# shellcheck disable=SC2086 # names: words
[ -z "$r" ] || way $r # an earlier run stopped with it: also when this one stops at its keys
c=0; rows "$HREPOS" | grep -vxFf <(rows "$OLDL") >/dev/null || c=$?
[ "$c" != 1 ] || same=1
if ! vmask stamps; then
  [ "$same" = 0 ] || { echo "$NAME: the list brings no repo the box lacks; the VM does not answer, so its clones were not looked at"; exit 0; }
  fail "the VM does not answer, so a new repo's keys cannot be made: nothing changed; start it (sudo claude-vm start) and run the same line again ($(tail -n 1 <<<"$VMSAYS"))"
fi
if [ "$same" = 1 ] && [ -z "$(missing)" ]; then echo "$NAME: no new repo"; exit 0; fi

echo "$NAME: looking at each private repo's keys on GitHub (about 1 minute)"
# The tools read the list beside themselves, and claude-push.py takes only a list that is root's: a root-owned copy of
# this folder, which OWNER_USER must be able to enter.
T="$(mktemp -d "$R/run/repo-keys.XXXXXX")"
trap 'rm -rf -- "$T"' EXIT
cp -r --no-preserve=all -- "$SRC" "$T/claude-vm"
cp --no-preserve=all -- "$R/usr/local/lib/selfhost-box/box-common.sh" "$T/box-common.sh"
printf 'github.com %s\n' "$GH_HOSTKEY" >"$T/known"
chmod -R u=rwX,go=rX "$T"
own() { runuser -u "$OWNER_USER" -- /usr/bin/env -i "PATH=$PATH" "HOME=${OH#"$R"}" LANG=C.UTF-8 ${R:+"BOX_ROOT=$R"} "$@"; }

KEYRE='ssh-ed25519 AAAAC3NzaC1lZDI1NTE5[A-Za-z0-9+/]+={0,2}'
n=0 WANT="" u=0 UNSURE=""
# want <slug> <what it is for> <title> <on|off> <key> <why>: one key that is not right, for the owner
want() {
  n=$((n + 1))
  [[ "$5" =~ ^$KEYRE$ ]] || fail "$1: no public key to show for: $2"
  WANT+=$'\n'"$n. $1: $2"$'\n'"   page: https://github.com/$1/settings/keys/new"$'\n'"   title: $3"$'\n'"   Allow write access: $4"$'\n'"   key:"$'\n'"$5"$'\n'"   GitHub now: $6"$'\n'
}
# unsure <slug> <what it is for> <why>: GitHub did not answer, or not clearly: neither good nor a key to add
unsure() { u=$((u + 1)); UNSURE+="   $1: $2 ($(sed -E 's/[;:] add (it on GitHub|the key) .*//' <<<"$3"))"$'\n'; }
WRITES="this key can write and must not: delete it on that repo's Deploy keys page, add it again with Allow write access off"
pick() { grep -oE -m1 "$KEYRE" || true; }

vmask keys || fail "the VM's keys cannot be looked at: $(tail -n 1 <<<"$VMSAYS")"
sk="$(own bash "$T/claude-vm/claude-vm.sh" sync-keys </dev/null 2>&1)" || fail "the sync's keys: $(tail -n 1 <<<"$sk" | clean)"
sc="$(own bash "$T/claude-vm/claude-vm.sh" sync-keys --check </dev/null 2>&1)" || true
for x in "${PRIV[@]}"; do
  r="${x%%:*}" s="${x#*:}"
  st="$(sed -n "s/^state $r //p" <<<"$VMSAYS" | tail -n 1)" p="$(grep "^pub $r " <<<"$VMSAYS" | pick)"
  case "$st" in good) ;; writes) want "$s" "Claude's VM reads it" claude-vm off "$p" "$WRITES" ;;
    none*) want "$s" "Claude's VM reads it" claude-vm off "$p" "$st" ;; *) unsure "$s" "Claude's VM reads it" "${st:-no answer}" ;; esac
  p="$(grep -F -A1 "$r: on https://github.com/$s/settings/keys/new add" <<<"$sk" | pick)" l="$(grep -F -m1 "$r: " <<<"$sc" | clean)" || l=""
  if [[ "$l" != "$r: ok, "* ]]; then
    if grep -qE "$REFUSED" <<<"$l"; then want "$s" "the box's sync reads it" claude-vm-sync off "$p" "$l"; else unsure "$s" "the box's sync reads it" "${l:-no answer}"; fi
  else
    c=0
    # shellcheck disable=SC2046 # ghssh: words
    printf 0000 | own timeout -k 5 60 $(ghssh "$OH/.ssh/claude-vm-sync-gh-$r" "$T/known") -o IdentityAgent=none -o BatchMode=yes git@github.com "git-receive-pack '$s.git'" >"$T/o" 2>"$T/e" || c=$?
    if head -c 200 "$T/o" | head -n 1 | tr -d '\0' | grep -qE '^[0-9a-f]{44} (HEAD|refs/|capabilities\^\{\})'; then want "$s" "the box's sync reads it" claude-vm-sync off "$p" "$WRITES"
    elif ! grep -qxF "$RO" "$T/e"; then unsure "$s" "the box's sync reads it" "cannot tell whether it can write ($(tail -n 1 "$T/e" | clean) (exit $c))"; fi
  fi
done
if [ "$PUSHGATE" = on ]; then
  c=0
  pk="$(python3 -I "$T/claude-vm/claude-push.py" ${R:+--test-root "$R"} keys </dev/null 2>&1)" || c=$?
  [ "$c" = 0 ] || fail "the push gate's keys: $(tail -n 1 <<<"$pk" | clean)"
  pc="$(python3 -I "$T/claude-vm/claude-push.py" ${R:+--test-root "$R"} keys --check </dev/null 2>&1)" || true
  for i in "${!ALLREPOS[@]}"; do # public repos too: the gate writes to each
    r="${ALLREPOS[$i]}" s="${ALLSLUGS[$i]}"
    ! grep -qxF "gh-$r: write allowed" <<<"$pc" || continue
    b="$(grep -F -A2 "gh-$r ($s): " <<<"$pk")" || b=""
    l="$(grep -F -m1 "gh-$r: " <<<"$pc" | clean)" || l="no answer"
    if grep -qE "$REFUSED" <<<"$l"; then want "$s" "the box pushes what you approve" "$(sed -n 's/^  title:  //p' <<<"$b" | clean)" on "$(pick <<<"$b")" "$l"
    else unsure "$s" "the box pushes what you approve" "$l"; fi
  done
else echo "$NAME: the push gate is off on this box: its write keys were not looked at"; fi
[ "$((n + u))" -gt 0 ] || { echo "$NAME: every key works"; exit 0; }
[ "$n" = 0 ] || printf '%s\n%s' "$NAME: $n keys to add on GitHub (one page each: title, key, the tick as said, Add key):" "$WANT"
[ "$u" = 0 ] || printf '\n%s\n%s' "$NAME: $u keys could not be checked, nothing to add: press Enter to look again" "$UNSURE"
exit 10
