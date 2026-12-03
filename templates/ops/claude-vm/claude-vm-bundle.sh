#!/usr/bin/env bash
# claude-vm-bundle: a daily git bundle of every branch of each repo in Claude's VM, so work not pushed yet
# survives a lost VM (A75 plan section 8). Run by claude-vm-bundle.timer (02:30) as OWNER_USER, or by hand.
# Per repo in repos.conf: free space checked (PUSH_FREE_FLOOR_GB plus twice PUSH_MAX_MB), the bundle taken
# over the restricted vmfetch key (no file over twice PUSH_MAX_MB), unpacked and checked in a scratch repo
# on the host, then kept as /var/lib/selfhost-box/claude-vm-bundles/<date>/<repo>.bundle. Data only: never
# fetched anywhere by itself. When every repo succeeded, dated folders older than 30 days go (never the
# newest). Ends with one line, "claude-vm-bundle: OK: ..." or "claude-vm-bundle: FAIL: ...", also kept in
# the folder's last-run file; it exits 1 on FAIL.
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
OK=() BAD=()
for r in "${ALLREPOS[@]}"; do
  f="$OUT/$r.bundle"
  free="$(free_bytes "$D")" || { BAD+=("$r: free space unknown (df)"); continue; }
  [ "$free" -ge $((FLOORB + 2 * MAXB)) ] || { BAD+=("$r: $(mb "$free") free, under PUSH_FREE_FLOOR_GB plus twice PUSH_MAX_MB"); continue; }
  if ! (ulimit -f $((2 * MAXB / 1024)) && vm_cmd "bundle $r" </dev/null >"$f.part" 2>"$T/err"); then
    rm -f "$f.part"
    BAD+=("$r: $(tail -1 "$T/err" | head -c 200 | clean)")
    continue
  fi
  # Checked in a scratch repo: the header (verify), then every object unpacked and hashed (unbundle).
  rm -rf "$T/s"
  if hgit "" init -q --bare --template= "$T/s" && hgit "" --git-dir="$T/s" bundle verify -q "$f.part" 2>"$T/err" &&
    hgit "" --git-dir="$T/s" bundle unbundle "$f.part" >/dev/null 2>>"$T/err"; then
    mv -f "$f.part" "$f"
    OK+=("$r")
  else
    rm -f "$f.part"
    BAD+=("$r: the bundle did not check ($(tail -1 "$T/err" | head -c 200 | clean))")
  fi
done
rm -rf "$T/s"
[ "${#BAD[@]}" = 0 ] || fail "${#OK[@]} of ${#ALLREPOS[@]} bundled in $OUT; $(printf '%s; ' "${BAD[@]}" | sed 's/; $//')"

# Prune: only date-named folders, older than KEEP_DAYS by name, never today's (the newest complete set).
cut="$(date -d "-$KEEP_DAYS days" +%F)" n=0
for d in "$D"/????-??-??; do
  [ -d "$d" ] && [ ! -L "$d" ] || continue
  x="${d##*/}"
  [[ "$x" =~ ^[0-9]{4}-[0-9]{2}-[0-9]{2}$ ]] && [[ "$x" < "$cut" ]] && [ "$x" != "$DAY" ] || continue
  rm -rf "${d:?}"
  n=$((n + 1))
done
verdict "OK: ${#OK[@]} repos bundled in $OUT ($(du -sh "$OUT" | cut -f1)); $n old day(s) removed, $KEEP_DAYS days kept"
