#!/usr/bin/env bash
# claude-vm-sync: the box as the meeting point for branches (G58; W111 plan piece 3), run each minute by
# claude-vm-sync.timer as OWNER_USER. Per repo of guest/repos.conf, in ~/.local/share/claude-vm/sync: pub/<repo>.git
# (served to the PC by box-sync-serve: GitHub's main, the PC's pc/*, the VM's vm/* that passed the gate) and
# in/<repo>.git (the VM's tips as refs/vm/*, held ones as refs/held/*; it borrows pub's objects and never gives
# any: held content never enters pub). Under the repo's lock (box-sync-serve's too; 30 s at most, else all four
# directions fail): gh (GitHub's main into pub when it moved; private repos with the read-only deploy key
# ~/.ssh/claude-vm-sync-gh-<repo>, the host key pinned), vm-main (vm-sync-ops main; "main waits" is status),
# vm-in (each new vm/ tip checked for size, PUSH_MAX_MB, the day's SYNC_DAY_MB and free space, fetched into in,
# gated: passed -> pub, held -> in's refs/held; the record written last, so a run cut before it gates again;
# main moved or a new gate id gate every tip again, with no transfer), vm-out (pub's pc/* to the VM in one
# bundle, vm-sync-ops recv; exit 5: the whole branches once). The VM not running: vm-* skipped. Part 2a (W135
# gap 6): after vm-main, a private repo's to-do copy (vm-sync-ops todo <repo> <GitHub's main>) when that main
# moved or the hour changed ($SD/<repo>.todo holds the last good key); a failure is vm-main's ("todo: ..."),
# tried again each run. With it go the approved to-do entries GitHub holds, on stdin (vm-usage-todos part 2, dir_todo).
# Part 2b (W135, plan C3): a private repo's vm/todo-<key> (an owner to-do entry, todo-file) goes
# into pub only when GitHub's refs/heads/vm/todo-<key> is that tip (the owner approved its push); until then
# its record is "waits" (gated, kept in in's refs/vm, not gated again while GitHub lacks it), so box/vm/todo-*
# on the PC means approved. A to-do entry's pass record ends in "gh" (the approval seen on GitHub); a pass record
# without it (an older sync's) is gated again once. A to-do entry the VM moves past an approved tip pub holds (to a tip
# that waits or is held): pub keeps that tip, its approval on record (triage 2 fix 1).
# Status, read as data by claude-vm-check and sync-status, written whole: $STATE/claude-vm-sync/<repo> (dir <d>
# ok <t> | fail <first> <last> <why> | skip <t> <why>; last-ok <d> <t>; held vm/<x> <tip> each|tip <why>;
# diverged <x>; main-wait <why>; other-branches <n>; waits <n> (to-do entries waiting, part 2b); pc-contact <t>)
# and .last-run (last-run <t> <seconds>).
# Another run going: "busy", exit 0. CLAUDE_VM_SYNC_TEST="<lock wait s> <git timeout s> <folder standing in
# for GitHub's https>" (with BOX_ROOT only).
set -euo pipefail
export LC_ALL=C
NAME=claude-vm-sync
SRC="$(dirname "$(readlink -f "$0")")"
[ $# = 0 ] || { echo "usage: claude-vm-sync (no arguments; claude-vm-sync.timer runs it each minute)" >&2; exit 2; }
if [ -f "$SRC/../box/box-common.sh" ]; then . "$SRC/../box/box-common.sh"; else . "$SRC/../box-common.sh"; fi
. "$SRC/claude-vm-common.sh"
. "$SRC/claude-vm-git.sh"
fail() { echo "$NAME: FAIL: $*"; exit 1; }
trap 'echo "$NAME: FAIL: stopped at line $LINENO (exit $?; a bug: the status files are not current)"' ERR
load_vm_conf || fail "$VMWHY"
owner_ctx
read_host_repos
SYNC_DAY_MB="${SYNC_DAY_MB:-$((4 * PUSH_MAX_MB))}"
[[ "$SYNC_DAY_MB" =~ ^[1-9][0-9]{0,6}$ ]] || fail "SYNC_DAY_MB='$SYNC_DAY_MB' in $VMCONF is not 1-9999999"
DAYB=$((SYNC_DAY_MB << 20)) LW=30 HGT=300 TGH=""
if [ -n "$R" ] && [ -n "${CLAUDE_VM_SYNC_TEST:-}" ]; then read -r LW HGT TGH <<<"$CLAUDE_VM_SYNC_TEST"; fi
SD="$H/.local/share/claude-vm/sync" STD="$STATE/claude-vm-sync"
# vm-bundle criterion 5: the box's record of the VM's last good guest setup (install.sh writes it, root's 644): part
# of each to-do key. Unreadable or not one sha256: none (the hour rule still rebuilds).
GS="$(head -c 200 "$STATE/claude-vm-guest-sha" 2>/dev/null | head -1 || true)"
[[ "$GS" =~ ^[0-9a-f]{64}$ ]] || GS=none
[ -d "$STD" ] && [ ! -L "$STD" ] && [ -w "$STD" ] || fail "$STD is missing or not yours (run sudo claude-vm-install)"
[ ! -L "$SD" ] || fail "$SD is a link"
mkdir -p "$SD/pub" "$SD/in" "$SD/tmp" && chmod 700 "$SD"
exec 8>"$SD/run.lock" && flock -n 8 || { echo "$NAME: busy (another run is going)"; exit 0; }
T0="$(date +%s)" GATE_ID="$(gate_id)"
printf 'github.com %s\n' "$GH_HOSTKEY" >"$SD/github_known_hosts"
ADMSSH="ssh -F /dev/null -i $H/.ssh/claude-vm -o IdentitiesOnly=yes -o IdentityAgent=none -o BatchMode=yes -o StrictHostKeyChecking=yes"
ADMSSH+=" -o UserKnownHostsFile=$H/.ssh/claude-vm.known_hosts -o GlobalKnownHostsFile=/dev/null -o ForwardAgent=no -o ClearAllForwardings=yes -o ConnectTimeout=10"
OPS="sudo /usr/local/lib/claude-vm/vm-sync-ops.sh"
adm() { timeout -k 10 "$HGT" $ADMSSH "vmadmin@$VM_IP" "$@"; }
pg() { hgit "" -C "$P" "$@"; }
mg() { hgit "$VMSSH" -C "$M" "$@"; }
# Text for one status line: printable, no tab or newline, at most 200 bytes.
one() { printf %s "$1" | tr '\t\n' '  ' | tr -c '\40-\176' '?' | head -c 200; }
lastl() { grep -v '^[[:space:]]*$' <<<"$1" | tail -1; }
# A branch name under vm/ or pc/ (git check-ref-format's rules on this character set; vm-sync-ops' own).
okb() { [[ "$1" =~ ^[A-Za-z0-9_][A-Za-z0-9._/-]{0,195}$ ]] && [[ "$1/" != *..* && "$1/" != *//* && "$1/" != */.* && "$1/" != *./ && "$1/" != *.lock/* ]]; }
ref() { pg rev-parse -q --verify "$1^{commit}" 2>/dev/null || true; }
iref() { mg rev-parse -q --verify "$1^{commit}" 2>/dev/null || true; }
# res <direction> ok|fail|skip [<why>]: the first failure of a direction stays its reason.
res() { [[ "${RES[$1]:-}" == fail* ]] || RES[$1]="$2${3:+ $(one "$3")}"; }
DOWN="" st="$(timeout 30 virsh -r -c qemu:///system domstate "$VM_NAME" 2>/dev/null | head -1)" || st=""
[ -z "$st" ] || [ "$st" = running ] || DOWN="VM down ($(one "$st"))"

# The records of vm-in: "<x> <tip> pass|held|waits <gate id> <main> each|tip|- <why>[ <approved>]", tab-separated, one
# per branch; <why> is the held reason, "gh" for a to-do entry passed approved (part 2b), else "-". <approved> (triage 2
# fix 1), only on a to-do entry's waits or held record: the older tip pub keeps for it, approved when recorded (GitHub
# held it, or its own record said so); a record without it (an older sync's) gives no approval.
load_rec() {
  local x t s g m k w a
  RT=() RS=() RG=() RM=() RK=() RW=() RA=()
  [ -f "$SD/$r.rec" ] || return 0
  while IFS=$'\t' read -r x t s g m k w a; do
    okb "$x" && [[ "$t" =~ ^[0-9a-f]{40}$ ]] || continue
    RT[$x]=$t RS[$x]=$s RG[$x]=$g RM[$x]=$m RK[$x]=$k RW[$x]=$w
    [[ ! "$a" =~ ^[0-9a-f]{40}$ ]] || RA[$x]=$a
  done <"$SD/$r.rec"
}
save_rec() {
  local x tab=$'\t'
  for x in "${!RT[@]}"; do printf '%s\t%s\t%s\t%s\t%s\t%s\t%s%s\n' "$x" "${RT[$x]}" "${RS[$x]}" "${RG[$x]}" "${RM[$x]}" "${RK[$x]}" "${RW[$x]}" "${RA[$x]:+$tab${RA[$x]}}"; done |
    sort >"$SD/$r.rec.new" && mv -f "$SD/$r.rec.new" "$SD/$r.rec"
}
unrec() { unset "RT[$1]" "RS[$1]" "RG[$1]" "RM[$1]" "RK[$1]" "RW[$1]" "RA[$1]"; }

dir_gh() {
  local url ssh="" x=() s k pats=(refs/heads/main) n
  if [ "$KIND" = public ]; then
    url="https://github.com/$SLUG.git" x=(-c protocol.https.allow=always)
    [ -z "$TGH" ] || url="$TGH/$SLUG.git" x=(-c protocol.file.allow=always)
  else
    k="$H/.ssh/claude-vm-sync-gh-$r"
    [ -r "$k" ] || { res gh fail "no deploy key $k (claude-vm sync-keys)"; return; }
    url="git@github.com:$SLUG.git" ssh="$(ghssh "$k" "$SD/github_known_hosts") -o IdentityAgent=none -o BatchMode=yes"
    pats+=('refs/heads/vm/todo-*')
  fi
  s="$(hgit "$ssh" "${x[@]}" ls-remote "$url" "${pats[@]}")" || { res gh fail "cannot read $SLUG on GitHub"; return; }
  # Part 2b: the approved to-do entries, GHT[todo-<key>] = GitHub's tip; GHR=1: read this run. Not read (above:
  # GitHub unreachable, no key): GHT stays empty, so no entry enters pub (fail closed).
  while IFS=$'\t' read -r k n; do
    [[ "$k" =~ ^[0-9a-f]{40}$ ]] && [[ "$n" =~ ^refs/heads/vm/(todo-[0-9]{10}-[0-9a-f]{16})$ ]] || continue
    GHT[${BASH_REMATCH[1]}]=$k
  done <<<"$s"
  GHR=1
  s="$(sed -nE 's#^([0-9a-f]{40})\trefs/heads/main$#\1#p' <<<"$s")"
  [ -n "$s" ] || { res gh fail "$SLUG on GitHub has no main"; return; }
  if [ "$s" != "$(ref refs/heads/main)" ]; then
    hgit "$ssh" "${x[@]}" -C "$P" fetch -q --no-tags --no-recurse-submodules --no-write-fetch-head --no-auto-gc "$url" \
      +refs/heads/main:refs/heads/main || { res gh fail "cannot fetch main of $SLUG from GitHub"; return; }
    CHG=1
  fi
  res gh ok
}

# The VM's refs, as data (vmfetch ls-remote): main, origin/main, vm/* (valid names), refs/remotes/box/pc/*;
# other branches only counted, box-push/* (W99's request snapshots) not even that.
vm_refs() {
  local o s rf
  VMV=() VPC=() VMAIN="" VORIG="" OTHER=0 VPCBAD=0
  o="$(hgit "$VMSSH" ls-remote "$VMURL:$r")" || return 1
  while IFS=$'\t' read -r s rf; do
    [[ "$s" =~ ^[0-9a-f]{40}$ ]] || continue
    case "$rf" in
      refs/heads/main) VMAIN=$s ;;
      refs/remotes/origin/main) VORIG=$s ;;
      refs/heads/vm/*) if okb "${rf#refs/heads/vm/}"; then VMV[${rf#refs/heads/vm/}]=$s; else OTHER=$((OTHER + 1)); fi ;;
      refs/remotes/box/pc/*) if okb "${rf#refs/remotes/box/pc/}"; then VPC[${rf#refs/remotes/box/pc/}]=$s; else VPCBAD=1; fi ;;
      refs/heads/box-push/*) ;; # W99: the push gate's request snapshots (push-request), never synced nor counted
      refs/heads/*) OTHER=$((OTHER + 1)) ;;
    esac
  done <<<"$o"
}

dir_vmmain() {
  local pm out rc=0 s
  pm="$(ref refs/heads/main)"
  [ -n "$pm" ] || { res vm-main fail "no GitHub main on the box yet"; return; }
  if [ "$VORIG" = "$pm" ] && { [ -n "$MOD" ] || [ "$VMAIN" = "$pm" ]; }; then res vm-main ok; return; fi
  out="$(adm "$OPS main $r $pm" </dev/null 2>&1)" || rc=$?
  case "$rc" in
    0) s="$(sed -nE "s/^main $r [0-9a-f]{40} (moved|current|fetched)\$/\1/p" <<<"$out" | tail -1)"
      [ -n "$s" ] || { res vm-main fail "no answer from the VM: $(lastl "$out")"; return; }
      [ "$s" = current ] || CHG=1
      res vm-main ok ;;
    6) MAINWAIT="$(one "$(grep -m1 '^main waits: ' <<<"$out" || echo 'main waits')")"; res vm-main ok ;;
    3) res vm-main fail "main adds a settings file the VM holds as a stand-in: run claude-vm sync $r" ;;
    4) res vm-main fail "the VM's settings gate refuses main's project settings: run claude-vm sync $r" ;;
    *) res vm-main fail "vm-sync-ops main: $(lastl "${out:-no answer (exit $rc)}")" ;;
  esac
}

# dir_todo: the VM's read-only copy of a private repo's to-do lists at pub's main (part 2a). Skipped while the
# key (main, the UTC hour and the VM's guest setup, vm-bundle criterion 5: a new guest setup makes the copy and its
# index again at once) is the last good one; no key is kept after a failure, so the next run tries again. No main on
# the box yet: "nomain <guest sha>" (the install names the list, not a fail). W171: the VM's answer may end
# " (without <path>, ...)" (an optional done file left out): kept as the key file's second line "without ...", which
# write_status shows as a note.
# vm-usage-todos part 2: the approved entries (GHT) go on stdin, from a file (an older VM does not read it: a pipe would
# fail), and the VM lists the ones not filed yet. Their sha256 is the key's 4th field, so a new approval is due at once.
# GitHub not read this run: nothing is due for that alone; a run due anyway sends none (the VM keeps its list) and
# notes "unread", so the next run that reads GitHub sends them; so does one whose entries the VM did not take.
dir_todo() {
  local pm k out rc=0 f="$SD/$r.todo" wo was h l="" x in=/dev/null u
  [ "$KIND" = private ] || return 0
  pm="$(ref refs/heads/main)"
  [ -n "$pm" ] || { printf 'nomain %s\n' "$GS" >"$f.new" && mv -f "$f.new" "$f"; return 0; }
  [[ "${RES[vm-main]:-}" != fail* ]] || return 0
  k="$pm $(date -u +%Y%m%d%H) $GS"
  was="$(head -c 300 "$f" 2>/dev/null | head -1 || true)"
  if [ "$GHR" = 1 ]; then
    l="$(for x in "${!GHT[@]}"; do printf '%s %s\n' "${x#todo-}" "${GHT[$x]}"; done | sort -r)"
    h="$(sha256sum <<<"$l")" && h="${h%% *}"
  else read -r _ _ _ h <<<"$was" || true; fi
  [ "$was" != "$k $h" ] || return 0
  if [ "$GHR" = 1 ]; then
    in="$f.in"
    { echo "approved 1 ${#GHT[@]}"; [ -z "$l" ] || head -n 2000 <<<"$l"; echo end; } >"$in"
  else h=unread; fi
  out="$(adm "$OPS todo $r $pm" <"$in" 2>&1)" || rc=$?
  rm -f "$f.in"
  if [ "$rc" = 0 ] && grep -qxE "todo $r ($pm (installed|current)( \(without [^()]+\))?|none)" <<<"$out"; then
    wo="$(sed -nE "s/^todo $r $pm (installed|current) \(without ([^()]+)\)\$/\2/p" <<<"$out" | tail -1)"
    u="$(sed -nE "s/^unfiled $r FAIL (.+)\$/\1/p" <<<"$out" | tail -1)"
    [ -z "$u" ] || h=unread
    { printf '%s\n' "$k $h"; [ -z "$wo" ] || printf 'without %s\n' "$(one "$wo")"; } >"$f.new" && mv -f "$f.new" "$f"
    [ -z "$u" ] || res vm-main fail "to-do entries: $u"
  else
    rm -f "$f"
    res vm-main fail "todo: $(lastl "${out:-no answer (exit $rc)}")"
  fi
}

# fetch_tip <x> <tip>: the VM's vm/<x> into in refs/vm/<x> with every check before and after; sets FT (the tip
# fetched: the VM's branch may have moved since ls-remote). Exit 1: failed (res set); 2: gone in the VM.
fetch_tip() {
  local x="$1" b=() sz rc=0 got day used=0 free
  [ -z "${RT[$x]:-}" ] || [ -z "$(iref "${RT[$x]}")" ] || b+=("${RT[$x]}")
  mapfile -t -O "${#b[@]}" b < <(pg rev-list --first-parent -n 63 refs/heads/main)
  sz="$(vm_cmd "size $r vm/$x ${b[*]}" </dev/null)" || rc=$?
  if [ "$rc" = 3 ]; then rc=0 && sz="$(vm_cmd "size $r vm/$x" </dev/null)" || rc=$?; fi
  [ "$rc" != 4 ] || return 2
  [ "$rc" = 0 ] && [[ "$sz" =~ ^[0-9]{1,15}$ ]] || { res vm-in fail "vm/$x: the VM gave no size (exit $rc)"; return 1; }
  [ "$sz" -le "$MAXB" ] || { res vm-in fail "vm/$x adds $(mb "$sz"): above PUSH_MAX_MB=$PUSH_MAX_MB, nothing fetched"; return 1; }
  read -r day used <"$SD/$r.budget" 2>/dev/null || true
  [ "${day:-}" = "$(date +%F)" ] && [[ "${used:-}" =~ ^[0-9]{1,15}$ ]] || used=0
  [ $((used + sz)) -le "$DAYB" ] || { res vm-in fail "vm/$x: today's budget SYNC_DAY_MB=$SYNC_DAY_MB is spent ($(mb "$used") taken): nothing fetched"; return 1; }
  free="$(free_bytes "$SD")" && [ "$free" -ge $((FLOORB + 2 * sz)) ] ||
    { res vm-in fail "vm/$x: $SD has under PUSH_FREE_FLOOR_GB=$PUSH_FREE_FLOOR_GB plus twice $(mb "$sz") free: nothing fetched"; return 1; }
  vm_fetch "$SD/tmp" "$r" "vm/$x" "refs/vm/$x" || { res vm-in fail "vm/$x: cannot fetch it from the VM (a file over $((2 * PUSH_MAX_MB)) MB or a bad object)"; return 1; }
  FT="$(iref "refs/vm/$x")"
  [ -n "$FT" ] || { vm_drop "$SD/tmp" "refs/vm/$x"; res vm-in fail "vm/$x is not a commit"; return 1; }
  got="$( { echo "$FT"; echo --not; pg for-each-ref --format='%(objectname)'; mg for-each-ref --format='%(objectname) %(refname)' refs/vm refs/held |
    awk -v r="refs/vm/$x" '$2 != r { print $1 }'; } | mg rev-list --objects --disk-usage --stdin)" && [[ "$got" =~ ^[0-9]{1,15}$ ]] ||
    { vm_drop "$SD/tmp" "refs/vm/$x"; res vm-in fail "vm/$x: cannot size it on the box"; return 1; }
  # The day's count is what the box measured, not what the VM said.
  printf '%s %s\n' "$(date +%F)" $((used + got)) >"$SD/$r.budget"
  [ "$got" -le "$MAXB" ] || { vm_drop "$SD/tmp" "refs/vm/$x"; res vm-in fail "vm/$x adds $(mb "$got") on the box (the VM said $(mb "$sz")): above PUSH_MAX_MB, removed"; return 1; }
}

# Part 2b: todo_x <x>: vm/<x> is a to-do entry's branch (a private repo's vm/todo-<key>); TK is the key.
# approved <x> <tip>: GitHub holds vm/<x> at that tip; GitHub not read this run, a tip pub holds stays only when its
# record says it passed approved ("gh": seen on GitHub; unknown never removes it) or names it the approved tip pub keeps
# (<approved>, triage 2 fix 1), any other one waits. Pub holding a tip alone is no approval (an older sync, or a
# fault, may have put it there; triage 1 fix 2).
# keep_approved <x> <the VM's tip>: AK = the tip pub holds for to-do entry <x> when it is approved, else empty
# (pub's ref is then removed by the caller); evaluated before the record changes. Only a tip the VM has moved past
# is kept so: the VM's own tip stands or falls by the gate's answer, so a stricter gate takes an approved one out
# of pub (W153).
todo_x() { [ "$KIND" = private ] && [[ "$1" =~ ^todo-([0-9]{10}-[0-9a-f]{16})$ ]] && TK="${BASH_REMATCH[1]}"; }
approved() {
  [ "${GHT[$1]:-}" = "$2" ] || { [ "$GHR" = 0 ] && [ "${PUBV[$1]:-}" = "$2" ] &&
    { { [ "${RT[$1]:-}" = "$2" ] && [ "${RS[$1]:-}" = pass ] && [ "${RW[$1]:-}" = gh ]; } || [ "${RA[$1]:-}" = "$2" ]; }; }
}
keep_approved() { AK="" && { [ -z "${PUBV[$1]:-}" ] || [ "${PUBV[$1]}" = "$2" ] || ! approved "$1" "${PUBV[$1]}" || AK=${PUBV[$1]}; }; }
dir_vmin() {
  local pm x t o s rc have excl n TK AK
  pm="$(ref refs/heads/main)"
  [ -n "$pm" ] || { res vm-in fail "no GitHub main on the box yet"; return; }
  declare -A PUBV=() INV=() INH=() OKT=()
  o="$(pg for-each-ref --format='%(objectname) %(refname)' refs/heads/vm/)" || { res vm-in fail "cannot list pub's vm/ branches"; return; }
  while read -r s n; do [ -z "$s" ] || PUBV[${n#refs/heads/vm/}]=$s; done <<<"$o"
  o="$(mg for-each-ref --format='%(objectname) %(refname)' refs/vm/ refs/held/)" || { res vm-in fail "cannot list in's refs"; return; }
  while read -r s n; do case "$n" in refs/vm/*) INV[${n#refs/vm/}]=$s ;; refs/held/*) INH[${n#refs/held/}]=$s ;; esac; done <<<"$o"
  # Gone in the VM: out of pub, in and the records; an approved to-do entry stays (the PC files it from pub).
  for x in "${!RT[@]}" "${!PUBV[@]}" "${!INV[@]}" "${!INH[@]}"; do
    [ -z "${VMV[$x]:-}" ] || continue
    ! todo_x "$x" || [ -z "${PUBV[$x]:-}" ] || ! approved "$x" "${PUBV[$x]}" || continue
    [ -z "${PUBV[$x]:-}" ] || { pg update-ref -d "refs/heads/vm/$x" && CHG=1; } || { res vm-in fail "cannot remove vm/$x from pub"; continue; }
    [ -z "${INH[$x]:-}" ] || GC=1
    mg update-ref -d "refs/vm/$x" && mg update-ref -d "refs/held/$x" || { res vm-in fail "cannot remove vm/$x from in"; continue; }
    unrec "$x"
    unset "PUBV[$x]" "INV[$x]" "INH[$x]"
  done
  save_rec
  # Passed tips under this gate id: their commits were checked by these lists (a new gate id: none are).
  for x in "${!RT[@]}"; do [ "${RS[$x]}" != pass ] || [ "${RG[$x]}" != "$GATE_ID" ] || [ "${PUBV[$x]:-}" != "${RT[$x]}" ] || OKT[$x]=${RT[$x]}; done
  for x in $(printf '%s\n' "${!VMV[@]}" | sort); do
    t="${VMV[$x]}"
    # a to-do entry's pass stands only approved on record and, GitHub read, still GitHub's tip (else gated again)
    if [ "${RT[$x]:-}" = "$t" ] && [ "${RG[$x]}" = "$GATE_ID" ] && [ "${RM[$x]}" = "$pm" ] &&
      { { [ "${RS[$x]}" = pass ] && [ "${PUBV[$x]:-}" = "$t" ] &&
          { ! todo_x "$x" || { [ "${RW[$x]}" = gh ] && { [ "$GHR" = 0 ] || [ "${GHT[$x]:-}" = "$t" ]; }; }; }; } ||
        { [ "${RS[$x]}" = held ] && [ "${INH[$x]:-}" = "$t" ]; } ||
        { [ "${RS[$x]}" = waits ] && ! approved "$x" "$t"; }; }; then continue; fi
    have=0
    [ "${INV[$x]:-}" != "$t" ] && [ "${INH[$x]:-}" != "$t" ] && [ "${PUBV[$x]:-}" != "$t" ] || have=1
    if [ "$have" = 1 ]; then mg update-ref "refs/vm/$x" "$t" || { res vm-in fail "cannot set in's refs/vm/$x"; continue; }
    else
      rc=0 && fetch_tip "$x" || rc=$?
      [ "$rc" = 0 ] || continue
      t="$FT"
    fi
    excl=("${OKT[@]}") TK=""
    todo_x "$x" || TK=""
    rc=0 && o="$(GATE_MAX=2000 GATE_TODO="$TK" gate_vm "$r" "$t" "$pm" "${excl[@]}")" || rc=$?
    # passed, a to-do entry not approved: waits, out of pub (in keeps refs/vm/<x>: no transfer once approved). An
    # approved tip pub holds stays when the VM moves the entry past it (triage 1 fix 7: the PC files what GitHub holds),
    # its approval on record (triage 2 fix 1: a later run that cannot read GitHub keeps it, the branch gone too).
    AK=""
    [ -z "$TK" ] || keep_approved "$x" "$t"
    if [ "$rc" = 0 ] && [ -n "$TK" ] && ! approved "$x" "$t"; then
      { [ -n "$AK" ] || [ -z "${PUBV[$x]:-}" ] || pg update-ref -d "refs/heads/vm/$x"; } && { [ -z "${INH[$x]:-}" ] || { mg update-ref -d "refs/held/$x" && GC=1; }; } ||
        { res vm-in fail "vm/$x waits for the owner's approval but its refs did not move"; continue; }
      rc=waits RS[$x]=waits RK[$x]=- RW[$x]=- RA[$x]=$AK
      unset "OKT[$x]"
    fi
    case "$rc" in
      waits) ;;
      0) if [ -n "$(ref "$t")" ]; then pg update-ref "refs/heads/vm/$x" "$t"
        else hgit "" -c protocol.file.allow=always -C "$P" fetch -q --no-tags --no-recurse-submodules --no-write-fetch-head --no-auto-gc \
          "$M" "+refs/vm/$x:refs/heads/vm/$x"; fi || { res vm-in fail "vm/$x passed but cannot go into pub"; continue; }
        [ -z "${INH[$x]:-}" ] || { mg update-ref -d "refs/held/$x" && GC=1; } || { res vm-in fail "cannot drop in's refs/held/$x"; continue; }
        RS[$x]=pass RK[$x]=- RW[$x]=- RA[$x]="" OKT[$x]=$t
        [ -z "$TK" ] || RW[$x]=gh ;;
      1) s=each
        ! grep -qv '^differs from main: ' <<<"$o" && s=tip
        [ -z "${INH[$x]:-}" ] || [ "${INH[$x]}" = "$t" ] || GC=1
        # a to-do entry's approved tip pub holds stays there, on record (triage 2 fix 1, A7: a held move dropped it)
        mg update-ref "refs/held/$x" "$t" && { [ -n "$AK" ] || [ -z "${PUBV[$x]:-}" ] || pg update-ref -d "refs/heads/vm/$x"; } ||
          { res vm-in fail "vm/$x is held but its refs did not move"; continue; }
        RS[$x]=held RK[$x]=$s RW[$x]="$(one "$(head -1 <<<"$o")")" RA[$x]=$AK
        unset "OKT[$x]" ;;
      *) res vm-in fail "vm/$x: cannot check it (git failed): not passed"; continue ;;
    esac
    RT[$x]=$t RG[$x]=$GATE_ID RM[$x]=$pm CHG=1
    save_rec
  done
  if [ "$GC" = 1 ]; then mg gc --prune=now -q || res vm-in fail "gc of in failed"; fi
  res vm-in ok
}

# send <whole 0|1>: one bundle of every pc/ branch to recv. Bases: the VM's commits pub has, none reaching a head;
# for a head inside a VM tip (a pc/ branch at the VM's main), its parents reaching no head (fix 8: else the
# bundle held its whole history). Those parents are in the VM: ancestors of a VM tip.
send() {
  local f="$SD/tmp/out.bundle" negs=() s h ok rc=0 out hs=("${!PCS[@]}") dh=()
  if [ "$1" = 0 ]; then
    for s in $(printf '%s\n' "${VMV[@]}" "${VPC[@]}" "$VMAIN" "$VORIG" | grep -E '^[0-9a-f]{40}$' | sort -u | head -64); do
      [ -n "$(ref "$s")" ] || continue
      ok=1
      for h in "${PCS[@]}"; do ! pg merge-base --is-ancestor "$h" "$s" || { ok=0; dh+=("$h"); }; done
      [ "$ok" = 0 ] || negs+=("$s")
    done
    for s in $(for h in ${dh[@]+"${dh[@]}"}; do pg rev-parse "$h^@"; done | grep -E '^[0-9a-f]{40}$' | sort -u | head -64); do
      ok=1
      for h in "${PCS[@]}"; do ! pg merge-base --is-ancestor "$h" "$s" || { ok=0; break; }; done
      [ "$ok" = 0 ] || negs+=("$s")
    done
  fi
  rm -f "$f"
  pg bundle create -q "$f" "${hs[@]/#/refs/heads/pc/}" ${negs[@]+--not "${negs[@]}"} && h="$(pg bundle list-heads "$f")" ||
    { res vm-out fail "cannot make the bundle of pc/ branches"; return 1; }
  [ "$(grep -c . <<<"$h")" = "${#PCS[@]}" ] || { res vm-out fail "the bundle left a pc/ branch out"; return 1; }
  [ "$(stat -c %s "$f")" -le "$MAXB" ] || { res vm-out fail "the pc/ branches' bundle is over PUSH_MAX_MB=$PUSH_MAX_MB"; return 1; }
  out="$(adm "$OPS recv $r $PUSH_MAX_MB" <"$f" 2>&1)" || rc=$?
  rm -f "$f"
  [ "$rc" != 5 ] || return 5
  [ "$rc" = 0 ] || { res vm-out fail "vm-sync-ops recv: $(lastl "${out:-no answer (exit $rc)}")"; return 1; }
}
dir_vmout() {
  local x a="" b="" rc=0 out
  for x in $(printf '%s\n' "${!PCS[@]}" | sort); do a+="$x ${PCS[$x]};"; done
  for x in $(printf '%s\n' "${!VPC[@]}" | sort); do b+="$x ${VPC[$x]};"; done
  if [ "$a" = "$b" ] && [ "$VPCBAD" = 0 ]; then res vm-out ok; return; fi
  CHG=1
  if [ -z "$a" ]; then
    out="$(adm "$OPS recv $r $PUSH_MAX_MB none" </dev/null 2>&1)" || rc=$?
    [ "$rc" = 0 ] || { res vm-out fail "vm-sync-ops recv none: $(lastl "${out:-no answer (exit $rc)}")"; return; }
  else
    send 0 || rc=$?
    [ "$rc" != 5 ] || { rc=0 && send 1 || rc=$?; }
    [ "$rc" != 5 ] || res vm-out fail "the VM lacks a base even of the whole branches"
    [ "$rc" = 0 ] || return 0
  fi
  res vm-out ok
}
sync_repo() {
  local o s n x a b
  P="$SD/pub/$r.git" M="$SD/in/$r.git" CHG=0 GC=0 MAINWAIT="" OTHER="" DIV=() GHR=0
  RES=() PCS=() VMV=() VPC=() GHT=()
  load_rec
  exec 9>"$SD/$r.lock"
  if ! flock -w "$LW" 9; then
    for x in gh vm-main vm-in vm-out; do res "$x" fail "busy: the repo's lock was held over $LW s (a PC fetch or push?)"; done
    return
  fi
  mirror_reset "$P" && mirror_reset "$M" && echo "$P/objects" >"$M/objects/info/alternates" ||
    { for x in gh vm-main vm-in vm-out; do res "$x" fail "cannot set up the mirrors in $SD"; done; return; }
  dir_gh
  o="$(pg for-each-ref --format='%(objectname) %(refname)' refs/heads/pc/)" || o="?"
  while read -r s n; do [ -z "$s" ] || PCS[${n#refs/heads/pc/}]=$s; done <<<"${o#\?}"
  if [ -n "$DOWN" ]; then for x in vm-main vm-in vm-out; do res "$x" skip "$DOWN"; done
  elif ! vm_refs; then for x in vm-main vm-in vm-out; do res "$x" fail "cannot read the VM's $r (vmfetch ls-remote)"; done
  else
    dir_vmmain
    dir_todo
    dir_vmin
    if [ "$o" = "?" ]; then res vm-out fail "cannot list pub's pc/ branches"; else dir_vmout; fi
    # A name moving in both places: pc/<x> and vm/<x>, neither containing the other.
    for x in "${!PCS[@]}"; do
      a="${PCS[$x]}" b="${VMV[$x]:-}"
      [ -n "$b" ] && [ -n "$(iref "$b")" ] && [ "$a" != "$b" ] || continue
      mg merge-base --is-ancestor "$a" "$b" || mg merge-base --is-ancestor "$b" "$a" || DIV+=("$x")
    done
  fi
  [ "$CHG" = 0 ] || date +%s >"$SD/$r.changed"
  exec 9>&-
}
# The status file of repo r, whole; a failure keeps its first time from the last file.
write_status() {
  local now k d s a rest x n f="$STD/$r" t
  declare -A OF=() OL=()
  now="$(date +%s)"
  while read -r k d s a rest; do
    [ "$k $s" != "dir fail" ] || [[ ! "$a" =~ ^[0-9]{1,12}$ ]] || OF[$d]=$a
    [ "$k" != last-ok ] || [[ ! "$s" =~ ^[0-9]{1,12}$ ]] || OL[$d]=$s
  done < <(head -c 65536 "$f" 2>/dev/null || true)
  {
    for d in gh vm-main vm-in vm-out; do
      s="${RES[$d]:-fail no result}"
      case "$s" in
        ok) echo "dir $d ok $now"; OL[$d]=$now ;;
        fail*) echo "dir $d fail ${OF[$d]:-$now} $now ${s#fail }" ;;
        *) echo "dir $d skip $now ${s#skip }" ;;
      esac
      [ -z "${OL[$d]:-}" ] || echo "last-ok $d ${OL[$d]}"
    done
    for x in $(printf '%s\n' "${!RT[@]}" | sort); do [ "${RS[$x]}" != held ] || echo "held vm/$x ${RT[$x]} ${RK[$x]} ${RW[$x]}"; done
    # part 2b (plan C5): the to-do entries waiting for the owner's approval, counted from the records
    n=0
    for x in "${!RT[@]}"; do [ "${RS[$x]}" != waits ] || n=$((n + 1)); done
    [ "$n" = 0 ] || echo "waits $n"
    for x in ${DIV[@]+"${DIV[@]}"}; do echo "diverged $x"; done
    [ -z "$MAINWAIT" ] || echo "main-wait ${MAINWAIT#main waits: }"
    [ "${OTHER:-0}" = 0 ] || echo "other-branches $OTHER"
    t="$(head -c 600 "$SD/$r.todo" 2>/dev/null | sed -n '2s/^without //p' || true)"
    [ -z "$t" ] || echo "todo-without $t"
    t="$(head -c 20 "$STD/.pc-$r" 2>/dev/null || true)"
    [[ ! "$t" =~ ^[0-9]{1,12}$ ]] || echo "pc-contact $t"
  } >"$f.new" && mv -f "$f.new" "$f"
}
# Repos whose refs changed last go first (a long run reaches the busy ones first).
mapfile -t ORDER < <(for i in "${!ALLREPOS[@]}"; do
  t="$(head -c 20 "$SD/${ALLREPOS[$i]}.changed" 2>/dev/null || true)"
  [[ "$t" =~ ^[0-9]{1,12}$ ]] || t=0
  echo "$t $i"
done | sort -k1,1nr -k2,2n | cut -d' ' -f2)
declare -A RES=() PCS=() VMV=() VPC=() GHT=() RT=() RS=() RG=() RM=() RK=() RW=() RA=()
NF=0 FAILS=""
for i in "${ORDER[@]}"; do
  r="${ALLREPOS[$i]}" SLUG="${ALLSLUGS[$i]}" KIND="${ALLKINDS[$i]}" MOD="${ALLMODS[$i]}"
  sync_repo
  write_status
  for d in gh vm-main vm-in vm-out; do [[ "${RES[$d]:-fail}" != fail* ]] || { NF=$((NF + 1)) FAILS+=" $r:$d"; }; done
done
s=$(($(date +%s) - T0))
echo "last-run $(date +%s) $s" >"$STD/.last-run.new" && mv -f "$STD/.last-run.new" "$STD/.last-run"
# A repo gone from repos.conf: its status and contact files go (fix 11: the check alerted on them each day).
for x in "$STD"/* "$STD"/.pc-*; do
  n="${x##*/}" k="" && n="${n#.pc-}"
  [ -f "$x" ] && [[ "$n" =~ ^[A-Za-z0-9][A-Za-z0-9._-]*$ && "$n" != *.new ]] || continue
  for y in "${ALLREPOS[@]}"; do [ "$y" != "$n" ] || k=1; done
  [ -n "$k" ] || rm -f "$x"
done
[ "$NF" = 0 ] || fail "$NF direction(s) failing:$FAILS (claude-vm sync-status)"
echo "$NAME: OK: ${#ALLREPOS[@]} repo(s) in $s s${DOWN:+ ($DOWN: VM directions skipped)}"
