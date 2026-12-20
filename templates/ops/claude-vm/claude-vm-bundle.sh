#!/usr/bin/env bash
# claude-vm-bundle: a daily git bundle of every branch of each repo in Claude's VM, so work not pushed yet
# survives a lost VM (A75 plan section 8). Run by claude-vm-bundle.timer (02:30) as OWNER_USER, or by hand.
# Per repo in repos.conf: free space checked (PUSH_FREE_FLOOR_GB plus twice PUSH_MAX_MB), the bundle taken
# over the restricted vmfetch key (no file over twice PUSH_MAX_MB), unpacked and checked in a scratch repo
# on the host, then kept as /var/lib/selfhost-box/claude-vm-bundles/<date>/<repo>.bundle. Data only: never
# fetched anywhere by itself. When every repo succeeded, dated folders older than 30 days go (never the
# newest). Ends with one line, "claude-vm-bundle: OK: ..." or "claude-vm-bundle: FAIL: ...", also kept in
# the folder's last-run file; it exits 1 on FAIL.
# Fix 1b item 19: a repo whose whole bundle reaches the limit is taken branch by branch; a branch over the
# limit alone is skipped, named in a WARN line and in the verdict (OK still), and the others are bundled
# together again from the checked scratch repo. A FAIL still prunes, by date, the old bundles of each repo
# that bundled today (never a whole folder, never another repo's file).
# Fix 2 item 6: a skipped branch is in none of today's bundles, so the newest older bundle of its repo that
# still holds it (read from its header) is kept through the prune, and named in the verdict ("no older
# bundle holds it" when none does, "not known" when one of that repo did not read); claude-vm-check alerts
# on a skipped branch (bundles-skipped).
# W98 item 5: branch by branch, main first then newest, each branch's size is asked first (no transfer);
# one that, with what the repo already took, is over twice PUSH_MAX_MB is skipped unfetched. A branch is
# fetched without what the branches already taken reach (up to 64 of their tips). Per repo: 20 fetches
# that still came over the limit (transfer skips), or its time budget (20 min or its share of 110 min,
# the unit has 2 h), end its work with a FAIL naming why; what it took is still bundled ("partial") and
# the repo stays failed, so none of its older bundles is pruned; the next repo is still tried. W98 fix 1
# item 10: any other end (a branch that did not check, a line of the VM's list that is not '<sha> <plain
# name>', which only FAILs the repo) bundles what was taken the same way. Item 8: the host's own git on
# the VM's data runs under the repo's deadline too (hgd); bundling what was taken gets at least 120 s past
# it. One run at a time ($D/.lock): a second run exits 1 with one line on stderr, writes nothing, not even
# last-run (item 11). CLAUDE_VM_BUNDLE_TEST="<skips> <run s> <repo s>", with BOX_ROOT only, sets the caps.
# W98 same-day rerun: today's earlier bundle is kept as <repo>.bundle.<HHMMSS> (a hard link, made before
# the new file takes the name) when the new one lacks any of its '<sha> <ref>' heads; the verdict says so.
set -euo pipefail
export LC_ALL=C
NAME=claude-vm-bundle
SRC="$(dirname "$(readlink -f "$0")")"
[ $# = 0 ] || { echo "usage: claude-vm-bundle (no arguments; the timer runs it daily)" >&2; exit 2; }
if [ -f "$SRC/../box/box-common.sh" ]; then . "$SRC/../box/box-common.sh"; else . "$SRC/../box-common.sh"; fi
. "$SRC/claude-vm-common.sh"
. "$SRC/claude-vm-git.sh"
D="$STATE/claude-vm-bundles" KEEP_DAYS=30
verdict() {
  local l="$NAME: $1"
  echo "$l"
  [ ! -d "$D" ] || [ ! -O "$D" ] || printf '%s %s\n' "$(date -u +%FT%TZ)" "$l" >"$D/last-run" 2>/dev/null || true
  if [ "${1%%:*}" = OK ]; then exit 0; fi
  exit 1
}
fail() { verdict "FAIL: $*"; }
load_vm_conf || fail "$VMWHY"
owner_ctx
read_host_repos
[ -d "$D" ] && [ -O "$D" ] && [ "$(stat -c %a "$D")" = 700 ] || fail "$D is missing, not $OWNER_USER's or not mode 700 (run the claude-vm install)"

# W98 R12: one run at a time; a second one touches nothing in $OUT.
exec 9>>"$D/.lock"
flock -n 9 || { echo "$NAME: another claude-vm-bundle is running ($D/.lock held); this run did nothing" >&2; exit 1; }
SKIP_MAX=20 RUN_MAX=6600 REPO_MAX=1200
if [ -n "${CLAUDE_VM_BUNDLE_TEST:-}" ]; then
  [ -n "$R" ] || fail "CLAUDE_VM_BUNDLE_TEST is for tests only (BOX_ROOT is not set)"
  [[ "$CLAUDE_VM_BUNDLE_TEST" =~ ^([1-9][0-9]{0,2})\ ([1-9][0-9]{0,4})\ ([1-9][0-9]{0,4})$ ]] || fail "CLAUDE_VM_BUNDLE_TEST is not '<skips> <run s> <repo s>'"
  SKIP_MAX=${BASH_REMATCH[1]} RUN_MAX=${BASH_REMATCH[2]} REPO_MAX=${BASH_REMATCH[3]}
fi
DAY="$(date +%F)" T="$(mktemp -d)"
trap 'rm -rf "$T"' EXIT
OUT="$D/$DAY"
mkdir -p "$OUT"
chmod 700 "$OUT"
rm -f "$OUT"/*.part
LIMB=$((2 * MAXB / 1024 * 1024))
DL=0
# vmt <command>: the VM's answer, cut at the repo's deadline DL (exit 124 then). Neither vmt nor hgd hands
# the lock (fd 9) on: a process they leave behind never holds the next run's lock (fix 1 item 11).
vmt() { local s=$((DL - SECONDS)); [ "$s" -gt 0 ] || return 124; timeout -k 10 "$s" $VMSSH "$VMURL" "$@" 9>&-; }
# hgd <ssh command> <git args>: hgit on the VM's data, killed at the deadline DL (exit 124, also when past it).
hgd() { local HGT=$((DL - SECONDS)); [ "$HGT" -gt 0 ] || return 124; hgit "$@" 9>&-; }
# late <rc>: a host git that failed at or past the deadline (hgd's 124, or a KILL after it).
late() { [ "$1" != 0 ] && { [ "$1" = 124 ] || [ "$SECONDS" -ge "$DL" ]; }; }
tb() { if [ "$1" -ge 60 ]; then echo "time budget $(($1 / 60)) min reached"; else echo "time budget $1 s reached"; fi; }
errl() { tail -1 "$T/err" | head -c 200 | clean; }
# take <ssh command> <file>: the VM's answer into <file>, at most LIMB bytes. 0 ok, 2 over the limit, 3 past
# the deadline, 4 no such branch, 1 else (the error in $T/err).
take() {
  local rc=0
  (ulimit -f $((LIMB / 1024)) && vmt "$1" </dev/null >"$2" 2>"$T/err") || rc=$?
  [ "$rc" != 0 ] || return 0
  [ "$(stat -c %s "$2" 2>/dev/null || echo 0)" -lt "$LIMB" ] || return 2
  [ "$SECONDS" -lt "$DL" ] || return 3; [ "$rc" != 124 ] || { echo "the VM's git timed out (a FIFO or lock planted?)" >>"$T/err"; return 1; }
  [ "$rc" != 4 ] || return 4
  return 1
}
# check <bundle>: into the scratch repo $T/s, the header (verify), then every object unpacked and hashed
# (unbundle), then every object the heads reach is there: a .git/shallow or info/grafts planted in the VM
# cuts history, yet the bundle verifies and unbundles (fix 1 item 1). 124 at the deadline (item 8).
check() { local t; hgd "" --git-dir="$T/s" bundle verify -q "$1" 2>"$T/err" && hgd "" --git-dir="$T/s" bundle unbundle "$1" >/dev/null 2>>"$T/err" && t="$(hgd "" --git-dir="$T/s" bundle list-heads "$1" | cut -d' ' -f1)" && [ -n "$t" ] && hgd "" --git-dir="$T/s" rev-list --objects --quiet --stdin --not --all <<<"$t" 2>>"$T/err"; }
newscratch() { rm -rf "$T/s" && hgit "" init -q --bare --template= "$T/s"; }
# empty <file>: a plain file of 0 bytes: a bundle cut off by a power cut, which holds nothing. wempty warns of it.
empty() { [ -f "$1" ] && [ ! -L "$1" ] && [ ! -s "$1" ]; }
wempty() { local w="${1%/*}"; echo "$NAME: WARN: ${w##*/}/${1##*/} is empty (a power cut?): it holds nothing"; }
# place <part> <repo>: <part> becomes $OUT/<repo>.bundle. Today's earlier file is kept first, by a hard link
# <repo>.bundle.<HHMMSS of its mtime> (the plain name never missing), when any of its '<sha> <ref>' heads
# is not in the new one (a branch skipped, deleted, rewound or advanced since) or either list is unreadable
# (unknown: kept); an empty one (a power cut) holds nothing and is replaced, said so. 1 when that name is
# taken or the new file does not sync to the disk: PWHY says so, both files stay. Synced before the rename, so
# a power cut never leaves an empty file under the plain name (W98 f).
place() {
  local f="$OUT/$2.bundle" o nw x="?" k
  sync "$1" 2>"$T/err" || { PWHY="the new bundle did not sync to the disk ($(errl))"; return 1; }
  if empty "$f"; then wempty "$f"
  elif [ -e "$f" ] || [ -L "$f" ]; then
    if o="$(hgd "" --git-dir="$T/s" bundle list-heads "$f" 2>/dev/null)" && nw="$(hgd "" --git-dir="$T/s" bundle list-heads "$1" 2>/dev/null)"; then
      x="$(comm -23 <(sort -u <<<"$o") <(sort -u <<<"$nw") | grep -c . || true)"
    fi
    if [ "$x" != 0 ]; then
      k="$f.$(date -r "$f" +%H%M%S)"
      [ ! -e "$k" ] && [ ! -L "$k" ] && ln "$f" "$k" 2>/dev/null || { PWHY="today's earlier $2.bundle not kept: ${k##*/} is taken (both left, the new bundle dropped)"; return 1; }
      if [ "$x" = "?" ]; then KEPT+=("${k##*/} (its heads unreadable)"); else KEPT+=("${k##*/} ($x head(s) not in the new bundle)"); fi
    fi
  fi
  mv -f "$1" "$f"
}
OK=() BAD=() SKIP=() KEPT=() ir=0
for r in "${ALLREPOS[@]}"; do
  # The repo's deadline: REPO_MAX, or less when its share of what is left of RUN_MAX is smaller.
  dl=$(((RUN_MAX - SECONDS) / (${#ALLREPOS[@]} - ir))) ir=$((ir + 1))
  [ "$dl" -le "$REPO_MAX" ] || dl=$REPO_MAX
  [ "$dl" -gt 0 ] || dl=0
  DL=$((SECONDS + dl))
  f="$OUT/$r.bundle"
  free="$(free_bytes "$D")" || { BAD+=("$r: free space unknown (df)"); continue; }
  [ "$free" -ge $((FLOORB + 2 * MAXB)) ] || { BAD+=("$r: $(mb "$free") free, under PUSH_FREE_FLOOR_GB plus twice PUSH_MAX_MB"); continue; }
  newscratch || { BAD+=("$r: no scratch repo in $T"); continue; }
  rc=0 && take "bundle $r" "$f.part" || rc=$?
  if [ "$rc" = 0 ]; then
    rc=0 && check "$f.part" || rc=$?
    if late "$rc"; then rm -f "$f.part"; BAD+=("$r: $(tb "$dl")")
    elif [ "$rc" != 0 ]; then rm -f "$f.part"; BAD+=("$r: the bundle did not check ($(errl))")
    elif place "$f.part" "$r"; then OK+=("$r")
    else rm -f "$f.part"; BAD+=("$r: $PWHY"); fi
    continue
  elif [ "$rc" != 2 ]; then
    rm -f "$f.part"
    if [ "$rc" = 3 ]; then BAD+=("$r: $(tb "$dl")"); else BAD+=("$r: $(errl)"); fi
    continue
  fi
  # Over the limit: branch by branch into the scratch repo, then one bundle of those taken.
  rm -f "$f.part"
  why="" n=0 used=0 xs=0 btm="" bto=() HS=() HB=() ODD=()
  hl="$(vmt "heads $r" </dev/null 2>"$T/err" | head -c 1048577)" || { [ "${#hl}" -le 1048576 ] && why="its branches not listed ($(errl))"; }
  [ "$SECONDS" -lt "$DL" ] || why="$(tb "$dl")"
  [ -n "$why" ] || [ "${#hl}" -le 1048576 ] || why="its list of branches is over 1 MiB"
  while [ -z "$why" ] && IFS= read -r l; do
    [ -n "$l" ] || continue
    # A line that is not '<sha> <plain name>' (a name git allows, such as feat+x): that branch is not
    # bundled and the repo FAILs naming it; the others are still bundled (fix 1 item 10).
    [[ "$l" =~ ^([0-9a-f]{40})\ ([A-Za-z0-9_][A-Za-z0-9._/-]{0,199})$ ]] || { ODD+=("$r $(head -c 80 <<<"$l" | clean)"); continue; }
    if [ "${BASH_REMATCH[2]}" = main ]; then HS=("${BASH_REMATCH[1]}" "${HS[@]}") HB=(main "${HB[@]}"); else HS+=("${BASH_REMATCH[1]}") HB+=("${BASH_REMATCH[2]}"); fi
  done <<<"$hl"
  for i in "${!HB[@]}"; do
    [ -z "$why" ] || break
    b="${HB[i]}" s="${HS[i]}"
    rm -f "$T/b.part"
    [ "$SECONDS" -lt "$DL" ] || { why="$(tb "$dl")"; break; }
    if hgit "" --git-dir="$T/s" cat-file -e "$s^{commit}" 2>/dev/null; then
      hgit "" --git-dir="$T/s" update-ref "refs/heads/$b" "$s" 2>"$T/err" || { why="branch $b: $(errl)"; break; }
      n=$((n + 1))
      continue
    fi
    # Its size over the tips taken (main first, then the newest taken): a number, else unknown (never 0).
    nt=64
    [ -z "$btm" ] || nt=63
    tips=(${btm:+"$btm"} "${bto[@]:0:nt}")
    rc=0 && sz="$(vmt "size $r $b${tips[*]:+ ${tips[*]}}" </dev/null 2>"$T/err" | head -c 64)" || rc=$?
    if [ "$rc" = 4 ]; then echo "$NAME: $r: branch $b is gone from the VM since its list"; continue; fi
    [ "$SECONDS" -lt "$DL" ] || { why="$(tb "$dl")"; break; }; [ "$rc" != 124 ] || { why="size of $b: the VM's git timed out (a FIFO or lock planted?)"; break; }
    [ "$rc" = 0 ] || { why="size of $b unknown ($(errl))"; break; }
    [[ "$sz" =~ ^[0-9]{1,15}$ ]] || { why="size of $b unknown (the VM gave '$(head -c 80 <<<"$sz" | clean)')"; break; }
    if [ $((used + sz)) -gt "$LIMB" ]; then
      SKIP+=("$r $b")
      echo "$NAME: WARN: $r: branch $b skipped: over twice PUSH_MAX_MB ($(mb "$LIMB")): $(mb "$sz") asked, $(mb "$used") taken; push it or delete it in the VM"
      continue
    fi
    [ "$xs" -lt "$SKIP_MAX" ] || { why="skip cap $SKIP_MAX reached (branches sized under the limit that came over it)"; break; }
    rc=0 && take "bundle $r $b${tips[*]:+ ${tips[*]}}" "$T/b.part" || rc=$?
    if [ "$rc" = 4 ]; then echo "$NAME: $r: branch $b is gone from the VM since its list"; continue
    elif [ "$rc" = 3 ]; then why="$(tb "$dl")"; break
    elif [ "$rc" = 2 ]; then
      xs=$((xs + 1))
      SKIP+=("$r $b")
      echo "$NAME: WARN: $r: branch $b skipped: over twice PUSH_MAX_MB ($(mb "$LIMB")) once fetched, though sized $(mb "$sz"); push it or delete it in the VM"
      continue
    elif [ "$rc" = 1 ]; then why="branch $b: $(errl)"; break
    fi
    rc=0 && check "$T/b.part" || rc=$?
    if late "$rc"; then why="$(tb "$dl")"; break
    elif [ "$rc" != 0 ]; then why="branch $b: the bundle did not check ($(errl))"; break
    fi
    rc=0 && h="$(hgd "" --git-dir="$T/s" bundle list-heads "$T/b.part" 2>/dev/null)" || rc=$?
    if late "$rc"; then why="$(tb "$dl")"; break; fi
    [ "$rc" = 0 ] || h=""
    [[ "$h" =~ ^([0-9a-f]{40})\ refs/heads/(.+)$ ]] && [ "${BASH_REMATCH[2]}" = "$b" ] &&
      hgit "" --git-dir="$T/s" update-ref "refs/heads/$b" "${BASH_REMATCH[1]}" 2>"$T/err" || { why="branch $b: its bundle does not hold that one branch"; break; }
    used=$((used + $(stat -c %s "$T/b.part"))) n=$((n + 1))
    if [ "$b" = main ]; then btm="${BASH_REMATCH[1]}"; else bto=("${BASH_REMATCH[1]}" "${bto[@]}"); fi
  done
  rm -f "$T/b.part"
  [ "${#ODD[@]}" = 0 ] || why="${why:+$why; }${#ODD[@]} line(s) of its branches from the VM not '<sha> <plain name>', not bundled: '${ODD[0]#"$r "}'${ODD[1]+ and more}"
  [ -n "$why" ] || [ "$n" -gt 0 ] || why="every branch is over twice PUSH_MAX_MB or gone"
  # Whatever ended the loop, what was taken is still bundled (partial), and the repo stays failed (R11b,
  # fix 1 item 10). That step gets at least 120 s past the deadline (local data, at most twice
  # PUSH_MAX_MB): else a time budget would leave nothing bundled.
  [ "$DL" -ge $((SECONDS + 120)) ] || DL=$((SECONDS + 120))
  if [ "$n" != 0 ]; then
    rc=0; (ulimit -f $((LIMB / 1024)) && hgd "" --git-dir="$T/s" bundle create -q "$f.part" --branches 2>"$T/err") || rc=$?
    if late "$rc"; then why="${why:+$why; }time budget reached while bundling what was taken"
    elif [ "$rc" != 0 ]; then why="${why:+$why; }its branches together are over twice PUSH_MAX_MB or did not bundle ($(errl))"
    elif ! place "$f.part" "$r"; then why="${why:+$why; }$PWHY"
    elif [ -n "$why" ]; then why+="; partial: $n of ${#HB[@]} branches bundled"
    fi
  fi
  if [ -n "$why" ]; then rm -f "$f.part"; BAD+=("$r: $why"); else OK+=("$r"); fi
done
declare -A KEEPF=()
SK=()
# W98 fix 2 item 1: the look-up has a budget of its own (a quarter of REPO_MAX, ending 7 min past RUN_MAX at
# the latest, inside the unit's 2 h) and reads each file's heads once (HL, HH): a VM that makes many size
# skips cannot stretch it past the unit. Out of time, the run FAILs, the skips not looked up are named so
# and nothing is pruned (a file that may hold a skipped branch is never removed unread).
DL=$((SECONDS + REPO_MAX / 4)) cutk=0; declare -A HH=() HL=() URR=(); UNR=()
[ "$DL" -le $((RUN_MAX + 420)) ] || DL=$((RUN_MAX + 420))
if [ "${#SKIP[@]}" -gt 0 ]; then
  DS=("$D"/????-??-??)
  newscratch || true
  printf 'refs/heads/%s\n' "${SKIP[@]#* }" | sort -u >"$T/want"
  for s in "${SKIP[@]}"; do
    r="${s%% *}" b="${s#* }" k=""
    # Newest first: today's earlier files kept by place, then each older day's file and its kept ones.
    for ((i = ${#DS[@]} - 1; i >= 0 && ${#k} == 0; i--)); do
      x="${DS[i]}"
      [ "$SECONDS" -lt "$DL" ] || { cutk=1; break 2; }
      [ -d "$x" ] && [ ! -L "$x" ] || continue
      # today's own file too: a run that bundled nothing of the repo leaves the earlier one (fix 1 item 12)
      C=("$x/$r.bundle".[0-9][0-9][0-9][0-9][0-9][0-9])
      C+=("$x/$r.bundle")
      for ((j = ${#C[@]} - 1; j >= 0; j--)); do
        c="${C[j]}"
        [ -f "$c" ] && [ ! -L "$c" ] || continue
        # an empty file holds nothing, so it is no unread one (W98 f): said once, and pruned like any other
        if empty "$c"; then [ -n "${HL[$c]:-}" ] || wempty "$c"; HL[$c]=1; continue; fi
        # W98 fix 3: only the skipped names are kept from a header ($T/want, item 1), each once however often it
        # is repeated (W98 c); a file whose heads do not read before the deadline is kept, named, and FAILs the
        # run (item 2)
        if [ -z "${HL[$c]:-}" ]; then HL[$c]=1; o="$(hgd "" --git-dir="$T/s" bundle list-heads "$c" 2>/dev/null | awk 'NR == FNR { w[$0] = 1; next } ($2 in w) && !s[$2]++ { print $2 }' "$T/want" -)" || { o=""; [ "$SECONDS" -lt "$DL" ] || { cutk=1; break 3; }; KEEPF["$c"]=1; URR[$r]=1; UNR+=("${x##*/}/${c##*/}"); }; while read -r h; do [ -z "$h" ] || HH["$c $h"]=1; done <<<"$o"; fi
        if [ -n "${HH["$c refs/heads/$b"]:-}" ]; then
          KEEPF["$c"]=1 k="${x##*/}/${c##*/}"
          break
        fi
      done
    done
    if [ -n "$k" ]; then SK+=("$s (kept: $k)"); elif [ -n "${URR[$r]:-}" ]; then SK+=("$s (not known: an older bundle did not read)"); else SK+=("$s (no older bundle holds it)"); fi
  done
fi
# the skips the cut look-up did not reach stay named in the verdict (claude-vm-check's bundles-skipped reads it)
[ "$cutk" = 0 ] || for s in "${SKIP[@]:${#SK[@]}}"; do SK+=("$s (look-up not done)"); done
[ "$cutk" = 0 ] || BAD+=("skipped branches: the look-up in older bundles ran out of time; nothing pruned")
[ "${#UNR[@]}" = 0 ] || BAD+=("older bundles whose heads did not read, kept: $(printf '%s, ' "${UNR[@]}" | sed 's/, $//')")
rm -rf "$T/s"
skipped=""
[ "${#KEPT[@]}" = 0 ] || kept="; earlier today's kept: $(printf '%s, ' "${KEPT[@]}" | sed 's/, $//')"
[ "${#SK[@]}" = 0 ] || skipped="; ${#SK[@]} branch(es) skipped (over twice PUSH_MAX_MB): $(printf '%s, ' "${SK[@]}" | sed 's/, $//')"

# Prune: only date-named folders, older than KEEP_DAYS by name, never today's. Every repo bundled: whole
# folders. Else only each bundled repo's own old file (today's is its newer copy), a folder left empty then.
# A file kept for a skipped branch (KEEPF) stays, with its folder; that folder is not counted as removed.
cut="$(date -d "-$KEEP_DAYS days" +%F)" n=0
if [ "$cutk" = 0 ]; then
  for d in "$D"/????-??-??; do
    [ -d "$d" ] && [ ! -L "$d" ] || continue
    x="${d##*/}"
    [[ "$x" =~ ^[0-9]{4}-[0-9]{2}-[0-9]{2}$ ]] && [[ "$x" < "$cut" ]] && [ "$x" != "$DAY" ] || continue
    held=0
    for e in "${!KEEPF[@]}"; do [ "${e%/*}" != "$d" ] || held=1; done
    if [ "${#BAD[@]}" = 0 ] && [ "$held" = 0 ]; then
      rm -rf "${d:?}"
      n=$((n + 1))
    elif [ "${#BAD[@]}" = 0 ]; then
      for e in "$d"/*; do [ ! -e "$e" ] && [ ! -L "$e" ] || [ -n "${KEEPF[$e]:-}" ] || rm -rf "${e:?}"; done
    else
      for r in "${OK[@]}"; do
        for e in "$d/$r.bundle" "$d/$r.bundle".[0-9][0-9][0-9][0-9][0-9][0-9]; do
          [ -f "$e" ] && [ ! -L "$e" ] && [ -z "${KEEPF[$e]:-}" ] || continue
          rm -f "$e"
          n=$((n + 1))
        done
      done
      rmdir "$d" 2>/dev/null || true
    fi
  done
fi
[ "${#BAD[@]}" = 0 ] ||
  fail "${#OK[@]} of ${#ALLREPOS[@]} bundled in $OUT$skipped${kept:-}; $(printf '%s; ' "${BAD[@]}" | sed 's/; $//'); old bundles of the repos that bundled removed: $n"
verdict "OK: ${#OK[@]} repos bundled in $OUT ($(du -sh "$OUT" | cut -f1))$skipped${kept:-}; $n old day(s) removed, $KEEP_DAYS days kept"
