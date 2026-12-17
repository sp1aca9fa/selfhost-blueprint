#!/usr/bin/env bash
# pc-box-sync-install (W111 plan piece 5; docs/claude-vm.md section 9): the owner runs it in a WSL terminal
# from the blueprint's base clone (read-only; the install refuses a writable tree), outside any Claude session.
#   pc-box-sync-install.sh --key     makes ~/.ssh/box-sync if missing, prints its .pub line (for claude-vm add-pc-key)
#   pc-box-sync-install.sh <box> <box user> ssh-ed25519 <b64> <ping url>     the box's tailnet name, its owner
#       user, the host key add-pc-key printed, the PC's healthchecks.io check: writes /etc/pc-box-sync.conf
#       (repos.conf's repos found under ~/code) and the pinned host key, puts the script and units in place
#       (root-owned), adds the settings entries, checks each repo on the box and the ping URL, starts the timer
#   pc-box-sync-install.sh --uninstall   timer off (a run waited for), root files removed, the settings entries
#       it added removed except the key's (the key stays); repos, key and status kept, printed
# A settings change keeps a dated backup; the manifest is in ~/.local/share/pc-box-sync. Exit 0 done, 1 a failed
# check or step, 2 usage. A rerun replaces the files and adds only the missing entries.
set -euo pipefail
umask 077; NAME=pc-box-sync-install
HERE="$(dirname "$(readlink -f "$0")")"
R="${PC_BOX_SYNC_ROOT:-}" SUDO=sudo # tests only: a root prefix, no sudo
if [ -n "$R" ]; then [ -f "$R/.pc-test-root" ] || { echo "$NAME: no $R/.pc-test-root" >&2; exit 2; }; SUDO=""; fi
die() { echo "$NAME: $*" >&2; exit 1; }
usage() { sed -n '4,10p' "$0" >&2; exit 2; }
LIB="$R/usr/local/lib/pc-box-sync" UNITS="$R/etc/systemd/user" CONF="$R/etc/pc-box-sync.conf" KH="$R/etc/pc-box-sync.known_hosts"
KEY="$HOME/.ssh/box-sync" DATA="$HOME/.local/share/pc-box-sync" ST="$HOME/.local/state/pc-box-sync"
SETTINGS="$HOME/.claude/settings.json" MANIFEST="$DATA/settings-manifest.json"
[ "$(id -u)" != 0 ] || die "run it as yourself, not root (it asks sudo for the root-owned files)"
[[ "$HOME" =~ ^/[A-Za-z0-9._/-]+$ ]] || die "HOME is not a plain path"

# The settings (run-pushed-install's pattern, own copy): apply adds "<key>\t<value>" lines unless an equal one is
# there (~/x equals $HOME/x), recorded in the manifest; unadd removes the manifest's entries but the key's.
JS=$(
  cat <<'EOF'
const fs = require('fs');
const [op, f, mf, home] = process.argv.slice(1);
const die = (m) => { console.error('pc-box-sync-install: ' + m); process.exit(1); };
const PLACES = { denyRead: ['sandbox', 'filesystem', 'denyRead'], denyWrite: ['sandbox', 'filesystem', 'denyWrite'], deny: ['permissions', 'deny'] };
let s, m = { added: [] };
try { s = JSON.parse(fs.readFileSync(f, 'utf8')); } catch (e) { die(f + ' cannot be read as JSON (' + e.message + '); nothing changed'); }
if (!s || typeof s !== 'object' || Array.isArray(s)) die(f + ' is not a JSON object; nothing changed');
for (const p of Object.values(PLACES)) {
  let o = s;
  for (let i = 0; i < p.length && o[p[i]] !== undefined; o = o[p[i++]]) {
    const v = o[p[i]], last = i === p.length - 1;
    if (last ? !(Array.isArray(v) && v.every((x) => typeof x === 'string')) : !(v && typeof v === 'object' && !Array.isArray(v)))
      die(f + ': ' + p.slice(0, i + 1).join('.') + ' has an unexpected shape; nothing changed');
  }
}
const list = (k) => { let o = s; const p = PLACES[k]; for (const x of p.slice(0, -1)) o = o[x] ??= {}; return (o[p[p.length - 1]] ??= []); };
const norm = (v) => v.replace(/^(\w+\()?~\//, (m, t) => (t || '') + home + '/');
if (fs.existsSync(mf)) { try { m = JSON.parse(fs.readFileSync(mf, 'utf8')); } catch (e) { die(mf + ' cannot be read as JSON'); } }
if (!Array.isArray(m.added) || !m.added.every((e) => Array.isArray(e) && PLACES[e[0]] && typeof e[1] === 'string')) die(mf + ' has an unexpected shape');
const writeAtomic = (p, text, mode) => { fs.writeFileSync(p + '.pc-box-sync-tmp', text, { mode }); fs.chmodSync(p + '.pc-box-sync-tmp', mode); fs.renameSync(p + '.pc-box-sync-tmp', p); };
function save() {
  const real = fs.realpathSync(f), d = new Date().toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15);
  let b = `${f}.before-pc-box-sync-${d}`;
  for (let i = 1; fs.existsSync(b); i++) b = `${f}.before-pc-box-sync-${d}-${i}`;
  fs.copyFileSync(real, b); fs.chmodSync(b, 0o600);
  writeAtomic(real, JSON.stringify(s, null, 2) + '\n', fs.statSync(real).mode & 0o777);
  writeAtomic(mf, JSON.stringify(m, null, 2) + '\n', 0o600);
  return b;
}
let n = 0;
if (op === 'apply') {
  for (const [k, v] of fs.readFileSync(0, 'utf8').split('\n').filter(Boolean).map((l) => l.split('\t'))) {
    if (!PLACES[k] || !v) die('internal: bad line');
    const l = list(k);
    if (l.some((x) => norm(x) === norm(v))) continue;
    l.push(v); n++; console.log(`  added ${k}: ${v}`);
    if (!m.added.some((e) => e[0] === k && e[1] === v)) m.added.push([k, v]);
  }
} else if (op === 'unadd') {
  const keep = [];
  for (const [k, v] of m.added) {
    if (v.includes('/.ssh/box-sync')) { keep.push([k, v]); console.log(`  kept ${k}: ${v} (the key stays)`); continue; }
    const l = list(k), i = l.indexOf(v);
    if (i >= 0) { l.splice(i, 1); n++; console.log(`  removed ${k}: ${v}`); }
  }
  m.added = keep;
} else die('internal: unknown op');
console.log(n ? `settings: ${n} entries ${op === 'apply' ? 'added' : 'removed'}; backup ${save()}` : 'settings: nothing to change');
EOF
)
js() { node -e "$JS" "$@" "$SETTINGS" "$MANIFEST" "$HOME"; }

case "${1:-}" in
  --key)
    [ $# = 1 ] || usage; [ -e "$KEY" ] || { mkdir -p -m 700 "$HOME/.ssh" && ssh-keygen -q -t ed25519 -N '' -C pc-sync -f "$KEY" >/dev/null; } || die "ssh-keygen failed"
    echo "PC key (paste it into the box's: claude-vm add-pc-key, without sudo):"; cat "$KEY.pub"; exit 0 ;;
  --uninstall)
    [ $# = 1 ] || usage; systemctl --user disable --now pc-box-sync.timer 2>/dev/null || true
    [ ! -d "$DATA" ] || flock -w 300 "$DATA/.lock" true || die "a run still holds $DATA/.lock after 300 s; nothing removed"
    $SUDO rm -f "$UNITS/pc-box-sync.service" "$UNITS/pc-box-sync.timer" "$LIB/pc-box-sync.sh" "$LIB/claude-vm-git.sh" "$CONF" "$KH"
    [ ! -d "$LIB" ] || $SUDO rmdir "$LIB"
    systemctl --user daemon-reload || true
    if [ -f "$MANIFEST" ]; then js unadd; else echo "settings: no manifest, nothing to remove"; fi
    echo "kept: $DATA (the sync's repos, the manifest), $ST (status, review texts), $KEY; on the box, the key's line stays"
    echo "in authorized_keys (remove the line ending pc-sync there to end its access)"; echo "$NAME: OK: uninstalled"; exit 0 ;;
  -*) usage ;;
esac
[ $# = 5 ] && [ "$3" = ssh-ed25519 ] || usage
BOX="$1" BU="$2" HK="$4" HC="$5"
# W158 fix round 2: what it installs as root comes only from a tree no one can write (the base clone's files are
# 0444 in r-x folders); a checkout sessions can write is refused, files and folders both (a writable folder lets
# a file be swapped between this check and the install).
for p in "$HERE" "$HERE/.." "$HERE/../guest" "$HERE/pc-box-sync.sh" "$HERE/pc-box-sync.service" "$HERE/pc-box-sync.timer" \
  "$HERE/../claude-vm-git.sh" "$HERE/../guest/repos.conf"; do
  [ ! -w "$p" ] || die "run it from the base clone (~/code/<group>/selfhost-blueprint-base), not a checkout sessions can write ($p is writable)"
done
[[ "$BOX" =~ ^[A-Za-z0-9][A-Za-z0-9.-]{0,252}$ ]] || die "'$BOX' is not a host name"
[[ "$BU" =~ ^[a-z_][a-z0-9_-]{0,31}$ ]] || die "'$BU' is not a user name"
[[ "$HK" =~ ^AAAAC3NzaC1lZDI1NTE5[A-Za-z0-9+/]+={0,2}$ ]] || die "the host key is not an ed25519 key (copy add-pc-key's line)"
[[ "$HC" =~ ^https://[A-Za-z0-9.-]+(/[A-Za-z0-9._~-]+)+$ ]] || die "'$HC' is not an https ping URL"
[ -f "$KEY" ] && [ -f "$KEY.pub" ] || die "no $KEY: run $0 --key first, then the box's claude-vm add-pc-key"
[ -f "$SETTINGS" ] || die "no $SETTINGS"
command -v node >/dev/null || die "node is missing"
u="$(systemctl --user is-system-running 2>&1)" || true
[ "$u" = running ] || [ "$u" = degraded ] || die "systemd user units do not run here ($u): set systemd=true in /etc/wsl.conf, restart WSL"
# The sync runs its git on the work repos in bwrap (fix 1): the same jail, tried once, with no new privileges as
# the unit has them (NoNewPrivileges=yes: a setuid bwrap that works only by its setuid bit fails here, as there).
command -v setpriv >/dev/null || die "setpriv is missing: sudo apt install util-linux, then rerun"
setpriv --no-new-privs bwrap --die-with-parent --unshare-pid --ro-bind / / --dev /dev --proc /proc --tmpfs "$HOME" -- true >/dev/null 2>&1 ||
  die "bwrap does not run here: sudo apt install bubblewrap, then rerun"
js apply </dev/null >/dev/null # the settings read before anything changes

# The conf: each repo of repos.conf with a checkout (git folder or a submodule's .git file) under ~/code.
tmp="$(mktemp -d)"; trap 'rm -rf "$tmp"' EXIT
{
  echo "# Written by pc-box-sync-install.sh; a rerun replaces it."
  echo "BOX=$BOX"; echo "BOX_USER=$BU"; echo "PC_HC_URL=$HC"
  while read -r slug _ parent path _; do
    [[ "$slug" =~ ^([A-Za-z0-9-]+)/([A-Za-z0-9][A-Za-z0-9._-]{0,99})$ ]] || continue
    w="$HOME/code/${BASH_REMATCH[1]}/${BASH_REMATCH[2]}"
    [ -z "$parent" ] || w="$HOME/code/${BASH_REMATCH[1]}/$parent/$path"
    d="$w/.git"
    [ ! -f "$d" ] || { g="$(sed -n '1s/^gitdir: //p' "$d")"; case "$g" in /*) d="$g" ;; ?*) d="$w/$g" ;; *) d="" ;; esac; }
    [ -n "$d" ] && d="$(realpath -e "$d")" && w="$(realpath -e "$w")" && [ -f "$d/HEAD" ] || { echo "skipped ${BASH_REMATCH[2]}: no checkout at $w" >&2; continue; }
    echo "${BASH_REMATCH[2]} $w $d"
  done < <(grep -v '^#' "$HERE/../guest/repos.conf")
} >"$tmp/conf"
grep -q ' /' "$tmp/conf" || die "no repo of repos.conf found under ~/code"
echo "box-sync ssh-ed25519 $HK" >"$tmp/kh"

$SUDO install -d -m 755 "$LIB" "$UNITS"
$SUDO install -m 755 "$HERE/pc-box-sync.sh" "$LIB/pc-box-sync.sh"
$SUDO install -m 644 "$HERE/../claude-vm-git.sh" "$LIB/claude-vm-git.sh"
$SUDO install -m 644 "$HERE/pc-box-sync.service" "$HERE/pc-box-sync.timer" "$UNITS/"
$SUDO install -m 644 "$tmp/conf" "$CONF"
$SUDO install -m 644 "$tmp/kh" "$KH"
mkdir -p "$DATA" "$ST" && chmod 700 "$DATA" "$ST"
echo "installed: $LIB, $CONF, $KH, $UNITS/pc-box-sync.{service,timer}"
{ for a in "~/.local/share/pc-box-sync" "~/.ssh/box-sync"; do
    printf 'denyRead\t%s\ndenyWrite\t%s\n' "$a" "$a"
    for t in Read Edit Write; do if [ "$a" = "~/.ssh/box-sync" ]; then printf 'deny\t%s(%s)\n' "$t" "$a"; else printf 'deny\t%s(%s/**)\n' "$t" "$a"; fi; done
  done
  printf 'denyWrite\t~/.local/state/pc-box-sync\n'
  printf 'deny\t%s(~/.local/state/pc-box-sync/**)\n' Edit Write
} | js apply

# W112 fix round 1: the check runs as the unit does: no new privileges, an empty environment, the unit's PATH (a
# git or bwrap first in the owner's PATH, unseen by the timer, never passes it). Under a test root the PATH stays,
# so the tests' fakes are found.
P=/usr/local/bin:/usr/bin:/bin
[ -z "$R" ] || P="$PATH"
setpriv --no-new-privs env -i HOME="$HOME" PATH="$P" PC_BOX_SYNC_ROOT="$R" "$LIB/pc-box-sync.sh" --check || die "a repo failed its check (above: the box did not answer; FAIL: a repo the timer refuses; or FAIL jail: bwrap with its git folder); fix it and rerun; a first install's timer is not started, an installed one keeps running and refuses the same repo each run"
curl -fsS -m 10 -o /dev/null --data-raw "pc-box-sync: installed" "$HC/log" || die "the ping URL did not answer 2xx; check it and rerun; the timer is not started"
systemctl --user daemon-reload && systemctl --user enable --now pc-box-sync.timer
echo "$NAME: OK: the timer runs each minute (systemctl --user status pc-box-sync.timer); undo: $0 --uninstall"
