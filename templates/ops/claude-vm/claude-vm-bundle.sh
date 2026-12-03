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
# bundle holds it" when none does); claude-vm-check alerts on a skipped branch (bundles-skipped).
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

DAY="$(date +%F)" T="$(mktemp -d)"
trap 'rm -rf "$T"' EXIT
OUT="$D/$DAY"
mkdir -p "$OUT"
chmod 700 "$OUT"
rm -f "$OUT"/*.part
LIMB=$((2 * MAXB / 1024 * 1024))
# take <ssh command> <file>: the VM's answer into <file>, at most LIMB bytes. 0 ok, 2 over the limit, 1 else
# (the error in $T/err).
take() {
  if (ulimit -f $((LIMB / 1024)) && vm_cmd "$1" </dev/null >"$2" 2>"$T/err"); then return 0; fi
  [ "$(stat -c %s "$2" 2>/dev/null || echo 0)" -ge "$LIMB" ] && return 2
  return 1
}
# check <bundle>: into the scratch repo $T/s, the header (verify), then every object unpacked and hashed (unbundle).
check() { hgit "" --git-dir="$T/s" bundle verify -q "$1" 2>"$T/err" && hgit "" --git-dir="$T/s" bundle unbundle "$1" >/dev/null 2>>"$T/err"; }
newscratch() { rm -rf "$T/s" && hgit "" init -q --bare --template= "$T/s"; }
OK=() BAD=() SKIP=()
for r in "${ALLREPOS[@]}"; do
  f="$OUT/$r.bundle"
  free="$(free_bytes "$D")" || { BAD+=("$r: free space unknown (df)"); continue; }
  [ "$free" -ge $((FLOORB + 2 * MAXB)) ] || { BAD+=("$r: $(mb "$free") free, under PUSH_FREE_FLOOR_GB plus twice PUSH_MAX_MB"); continue; }
  newscratch || { BAD+=("$r: no scratch repo in $T"); continue; }
  rc=0 && take "bundle $r" "$f.part" || rc=$?
  if [ "$rc" = 1 ]; then
    rm -f "$f.part"
    BAD+=("$r: $(tail -1 "$T/err" | head -c 200 | clean)")
    continue
  elif [ "$rc" = 0 ]; then
    if check "$f.part"; then mv -f "$f.part" "$f"; OK+=("$r"); else rm -f "$f.part"; BAD+=("$r: the bundle did not check ($(tail -1 "$T/err" | head -c 200 | clean))"); fi
    continue
  fi
  # Over the limit: branch by branch into the scratch repo, then one bundle of those that fit.
  rm -f "$f.part"
  why="" n=0
  bl="$(vm_cmd "branches $r" </dev/null 2>"$T/err" | head -c 1048576)" || why="its branches not listed ($(tail -1 "$T/err" | head -c 200 | clean))"
  while [ -z "$why" ] && IFS= read -r b; do
    [ -n "$b" ] || continue
    [[ "$b" =~ ^[A-Za-z0-9_][A-Za-z0-9._/-]{0,199}$ ]] || { why="a branch name from the VM is not plain ('$(head -c 80 <<<"$b" | clean)')"; break; }
    rc=0 && take "bundle $r $b" "$T/b.part" || rc=$?
    if [ "$rc" = 2 ]; then
      SKIP+=("$r $b")
      echo "$NAME: WARN: $r: branch $b skipped: over twice PUSH_MAX_MB ($(mb "$LIMB")); push it or delete it in the VM"
    elif [ "$rc" = 1 ]; then why="branch $b: $(tail -1 "$T/err" | head -c 200 | clean)"
    elif ! check "$T/b.part"; then why="branch $b: the bundle did not check ($(tail -1 "$T/err" | head -c 200 | clean))"
    else
      h="$(hgit "" --git-dir="$T/s" bundle list-heads "$T/b.part" 2>/dev/null)" || h=""
      [[ "$h" =~ ^([0-9a-f]{40})\ refs/heads/(.+)$ ]] && [ "${BASH_REMATCH[2]}" = "$b" ] &&
        hgit "" --git-dir="$T/s" update-ref "refs/heads/$b" "${BASH_REMATCH[1]}" 2>"$T/err" || { why="branch $b: its bundle does not hold that one branch"; break; }
      n=$((n + 1))
    fi
    rm -f "$T/b.part"
  done <<<"$bl"
  rm -f "$T/b.part"
  [ -n "$why" ] || [ "$n" -gt 0 ] || why="every branch is over twice PUSH_MAX_MB"
  if [ -z "$why" ] && ! (ulimit -f $((LIMB / 1024)) && hgit "" --git-dir="$T/s" bundle create -q "$f.part" --branches 2>"$T/err"); then
    why="its branches together are over twice PUSH_MAX_MB or did not bundle ($(tail -1 "$T/err" | head -c 200 | clean))"
  fi
  if [ -n "$why" ]; then rm -f "$f.part"; BAD+=("$r: $why"); continue; fi
  mv -f "$f.part" "$f"
  OK+=("$r")
done
declare -A KEEPF=()
SK=()
if [ "${#SKIP[@]}" -gt 0 ]; then
  DS=("$D"/????-??-??)
  newscratch || true
  for s in "${SKIP[@]}"; do
    r="${s%% *}" b="${s#* }" k=""
    for ((i = ${#DS[@]} - 1; i >= 0; i--)); do
      x="${DS[i]}"
      [ "${x##*/}" != "$DAY" ] && [ -d "$x" ] && [ ! -L "$x" ] && [ -f "$x/$r.bundle" ] && [ ! -L "$x/$r.bundle" ] || continue
      if hgit "" --git-dir="$T/s" bundle list-heads "$x/$r.bundle" 2>/dev/null | awk -v h="refs/heads/$b" '$2 == h { f = 1 } END { exit !f }'; then
        KEEPF["$x/$r.bundle"]=1 k="${x##*/}/$r.bundle"
        break
      fi
    done
    if [ -n "$k" ]; then SK+=("$s (kept: $k)"); else SK+=("$s (no older bundle holds it)"); fi
  done
fi
rm -rf "$T/s"
skipped=""
[ "${#SK[@]}" = 0 ] || skipped="; ${#SK[@]} branch(es) skipped (over twice PUSH_MAX_MB): $(printf '%s, ' "${SK[@]}" | sed 's/, $//')"

# Prune: only date-named folders, older than KEEP_DAYS by name, never today's. Every repo bundled: whole
# folders. Else only each bundled repo's own old file (today's is its newer copy), a folder left empty then.
# A file kept for a skipped branch (KEEPF) stays, with its folder; that folder is not counted as removed.
cut="$(date -d "-$KEEP_DAYS days" +%F)" n=0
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
      [ -f "$d/$r.bundle" ] && [ ! -L "$d/$r.bundle" ] && [ -z "${KEEPF[$d/$r.bundle]:-}" ] || continue
      rm -f "$d/$r.bundle"
      n=$((n + 1))
    done
    rmdir "$d" 2>/dev/null || true
  fi
done
[ "${#BAD[@]}" = 0 ] ||
  fail "${#OK[@]} of ${#ALLREPOS[@]} bundled in $OUT$skipped; $(printf '%s; ' "${BAD[@]}" | sed 's/; $//'); old bundles of the repos that bundled removed: $n"
verdict "OK: ${#OK[@]} repos bundled in $OUT ($(du -sh "$OUT" | cut -f1))$skipped; $n old day(s) removed, $KEEP_DAYS days kept"
