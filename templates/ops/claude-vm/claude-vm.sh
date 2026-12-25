#!/usr/bin/env bash
# claude-vm: the owner's commands for Claude's VM (A75 plan sections 0, 2, 5, 7; docs/claude-vm.md;
# the owner's routine: docs/home-server.md section 10). Runs as OWNER_USER; reaches the VM as vmadmin
# with ~/.ssh/claude-vm and the host key pinned in ~/.ssh/claude-vm.known_hosts. As claude it runs
# commands with an empty environment and no login shell: a session can write files in claude's home
# that a login shell would run unsandboxed.
#   status | wall-check [--private-only] | guest-wall | setup-repos | sync <repo> | add-phone-admin-key
#   Claude's terminal from the phone (a123): sudo add-phone-key | sudo phone-off | sudo phone-on | term [repo]
#   | sudo term-check (verify's check of it alone, about 3 min, before an enable)
#   the branch sync (W111): sync-status | add-pc-key | sync-keys [--check]
#   the push gate (W99): push-keys-check: each private repo's VM deploy key proven unable to write
#   login mode: signin | signout | leak-scan (SIGNIN_PROXY=on) | rc-first [repo]
#   token mode: set-token | clear-token | attach <repo> | new <repo> [name]
#   root (sudo): start: the VM started again under its guard, after a trip for silence too (docs/claude-vm.md section 6);
#   verify | enable: stage 2 of the install (plan section 12), then the session units;
#   drop-branch <repo> <vm/branch>: deletes a vm/ branch a session cannot (its ref packed: W131), printing its commit;
#   forget-gitdir <repo>: the VM forgets the recorded git folders of <repo> (after an inode mismatch);
#   base-advance [<blueprint sha> <private sha>]: pin and install the VM's base and rules copies (vm-parity);
#   wifi-test: one Wi-Fi restart by the watchdog, timed (plan section 10)
#   loadtest, then sudo apply-loadtest: the check queue's slots and the sessions per server, measured
#   (plan section 9, W40)
set -euo pipefail
NAME=claude-vm
SRC="$(dirname "$(readlink -f "$0")")"
if [ -f "$SRC/../box/box-common.sh" ]; then . "$SRC/../box/box-common.sh"; else . "$SRC/../box-common.sh"; fi
. "$SRC/claude-vm-common.sh"
. "$SRC/phone-box.sh"

usage() {
  echo "usage: claude-vm status | wall-check [--private-only] | guest-wall | setup-repos | sync <repo> | add-phone-admin-key" >&2
  echo "       Claude's phone terminal: term [repo]; with sudo: add-phone-key | phone-off | phone-on | term-check" >&2
  echo "       branch sync: sync-status | add-pc-key | sync-keys [--check] | drop-branch <repo> <vm/branch>; push gate: push-keys-check" >&2
  echo "       login mode: signin | signout | leak-scan | rc-first [repo]; token mode: set-token | clear-token | attach <repo> | new <repo> [name]" >&2
  echo "       loadtest; with sudo: start | verify | enable | wifi-test | apply-loadtest | forget-gitdir <repo> | base-advance [<bsha> <psha>]" >&2
  exit 2
}
fail() { echo "$NAME: FAIL: $*"; exit 1; }
[ $# -ge 1 ] || usage
load_vm_conf || fail "$VMWHY"
[[ "${OWNER_USER:-}" =~ ^[a-z_][a-z0-9_-]{0,31}$ ]] && [ "$OWNER_USER" != root ] || fail "OWNER_USER in $VMCONF is not set (run the claude-vm install)"
me="$(id -un)"
[ "$me" = "$OWNER_USER" ] || [ "$me" = root ] || fail "run as $OWNER_USER (OWNER_USER in $VMCONF)"
H="$R$(getent passwd "$OWNER_USER" | cut -d: -f6)"
[ "$H" != "$R" ] || fail "no home for $OWNER_USER"
REPOS=()
for x in ${RC_REPOS:-}; do [[ "$x" =~ ^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$ ]] || fail "RC_REPOS holds '$x', not a repo name"; REPOS+=("$x"); done

SSHO=(-F /dev/null -i "$H/.ssh/claude-vm" -o IdentitiesOnly=yes -o StrictHostKeyChecking=yes -o "UserKnownHostsFile=$H/.ssh/claude-vm.known_hosts" -o ConnectTimeout=10)
# ServerAlive: a VM gone mid-command (the guard stopped it) ends the command in 1 min, as in install.sh. Not in
# SSHO: phone-off gives its own, and ssh keeps the first value.
SSHA=(-o ServerAliveInterval=15 -o ServerAliveCountMax=4)
vm() { ssh "${SSHO[@]}" "${SSHA[@]}" -o BatchMode=yes "vmadmin@$VM_IP" "$@"; }
# termlast <output of vm-verify-ops term-window>: its verdict line, the last one but for its cleanup's own notes. Only
# this line and the op's exit count: a FAIL text quotes the terminal, which could hold a line that reads as the OK (A140).
termlast() { { grep -v '^term-window: ' <<<"$1" || true; } | tail -1; }
TERMOK='^vm-verify-ops: OK: term route \([0-9]+ checks\)$'
vmt() { ssh "${SSHO[@]}" "${SSHA[@]}" -t "vmadmin@$VM_IP" "$@"; }
CENV="/usr/bin/env -i HOME=/home/claude PATH=/home/claude/.local/bin:/usr/bin:/bin LANG=C.UTF-8"
# G52 fix 2 (triage 2 item 4): a command in the VM that touches a watched path runs under a shell that lives on
# past it (its exit code kept). The guard's stream walks the act's parents 1-50 ms after it, later under load (over
# 0.5 s when it reads the event from the log), and climbs only one
# level past a gone process: a short command whose sudo is gone too has no live parent in vmadmin's session,
# so the act would be judged as no one's (a false trip, the hourly status's sign-in read among them).
LIVE="/bin/sh -c '\"\$@\"; s=\$?; sleep 1; exit \$s' _"
AS="sudo -u claude -H $CENV $LIVE"
AST="sudo -u claude -H $CENV TERM=xterm-256color $LIVE"
SUW="sudo $LIVE" # the same, as root
# gc and maintenance off: packing would move refs/heads/main and refs/remotes/origin/main out of the loose
# files the sandbox denies (vm-settings.py), leaving the denies on missing paths (fix 1a item 12).
GIT="/usr/bin/git -c core.hooksPath=/dev/null -c core.fsmonitor=false -c gc.auto=0 -c maintenance.auto=false"
PHONE=/etc/claude-code/phone  # W157 D1: each repo its own $PHONE-<repo>.json
EDRE='^ssh-ed25519 (AAAAC3NzaC1lZDI1NTE5[A-Za-z0-9+/]+={0,2})( [^[:cntrl:]]*)?$'
# W111 plan piece 4: the PC sync key's options, its line exactly "$PCOPT ssh-ed25519 <key> pc-sync" (install.sh's
# uninstall removes that line alone; verify checks it, since its own test of box-sync-serve bypasses sshd).
PCOPT='restrict,from="100.64.0.0/10",command="/usr/local/sbin/box-sync-serve"'
pcline() { local b="${1#"$PCOPT ssh-ed25519 "}"; b="${b% pc-sync}"; [[ "$b" =~ ^AAAAC3NzaC1lZDI1NTE5[A-Za-z0-9+/]+={0,2}$ ]] && [ "$1" = "$PCOPT ssh-ed25519 $b pc-sync" ]; }
repo_arg() { [[ "${1:-}" =~ ^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$ ]] && [[ "$1" != *..* ]] || fail "'${1:-}' is not a repo name"; }
# vmbranch_arg <name> (W131): a branch under vm/ in plain parts (letters, digits, . _ -; each part starting with a letter
# or digit), at most 100 characters, no '..', none ending '.lock': never main, never a ref outside vm/, nothing the
# ssh command line could read as more than one word.
vmbranch_arg() { [[ "${1:-}" =~ ^vm(/[A-Za-z0-9][A-Za-z0-9._-]*)+$ ]] && [ "${#1}" -le 100 ] && [[ "$1" != *..* ]] && [[ "$1" != *.lock ]] && [[ "$1" != *.lock/* ]] && [[ "$1" != *. ]] || fail "'${1:-}' is not a vm/ branch name"; }
mode() { [ "$SIGNIN_MODE" = "$1" ] || fail "this command is for SIGNIN_MODE=$1; $VMCONF has $SIGNIN_MODE"; }
args() { [ "$1" -ge "$2" ] && [ "$1" -le "$3" ] || usage; }
domstate() { virsh -r -c qemu:///system domstate "$VM_NAME" 2>/dev/null | head -1; }

# wall_args: what only the host knows for the VM's wall probes (guest/vm-wall-check.sh), in WARGS; an
# unknown value stops before anything runs.
wall_args() {
  local rt lan gw wan ts tsj tn ports v
  rt="$(ip -4 route get 1.1.1.1)" || fail "cannot read the host's route out (ip)"
  lan="$(sed -nE 's/.* src ([0-9.]+).*/\1/p' <<<"$rt")" gw="$(sed -nE 's/.* via ([0-9.]+).*/\1/p' <<<"$rt")"
  wan="$(cat "$WAN4" 2>/dev/null)" || wan=""
  ts="$(tailscale ip -4 2>/dev/null | head -1)" || ts=""
  tsj="$(tailscale status --json 2>/dev/null)" || tsj=""
  tn="$(sed -nE '/"Self"/,/}/{s/.*"DNSName": *"([^"]+)\.?".*/\1/p}' <<<"$tsj" | head -1)"
  tn="${tn%.}"
  ports="$(proxies "$(tailscale serve status --json 2>/dev/null || true)" | sed -nE 's#^https?://(127\.0\.0\.1|localhost):([0-9]+).*#\2#p' | sort -un | paste -sd, -)"
  for v in "lan:$lan" "gateway:$gw" "wan:$wan" "tailnet:$ts"; do valid_ip4 "${v#*:}" || fail "the host's ${v%%:*} address is unknown ('${v#*:}'): no wall-check"; done
  [[ "$tn" =~ ^[A-Za-z0-9.-]+$ ]] || fail "the box's tailnet name is unknown (tailscale status)"
  [[ "$ports" =~ ^[0-9]{1,5}(,[0-9]{1,5})*$ ]] || fail "the apps' ports are unknown (tailscale serve status)"
  WARGS="$HOST_IP $lan $gw $wan $ts $tn $ports" WTN="$tn"
  # G52 hole 9 fix C2: with the direct web way closed (the stamp), the probes expect it closed and the proxy open
  [ "$SIGNIN_PROXY" != on ] || [ -n "$SIGNIN_WEB_WALL" ] || WARGS+=" --proxy=$HOST_IP:$SIGNIN_PROXY_PORT"
}
# W113: the probe looks up the box's tailnet name on purpose (refused); the guard's mark names it, so that lookup
# is no alert for 10 min (claude-vm-guard.py PROBE). Not root (no mark): the lookup alerts as any other.
wall_check() {
  { printf '%s\n' "$WTN" >"$RUN/claude-vm-guard.probe.new" && mv -f "$RUN/claude-vm-guard.probe.new" "$RUN/claude-vm-guard.probe"; } 2>/dev/null || true
  vm "sudo -u claude /usr/local/sbin/vm-wall-check $WARGS ${1:-}"
}

# The session units of each mode, one per repo of RC_REPOS; the pass stamp of verify, root's, on the host.
units() { local x o=(); for x in "${REPOS[@]}"; do o+=("$1@$x.service"); done; echo "${o[*]}"; }
ALLUNITS="$(units claude-rc) $(units claude-tmux) $(units claude-term)"
# G52 fix 1 item 8: a session unit is enabled or disabled by its link in multi-user.target.wants, made or removed
# by vmadmin's own command; `systemctl enable` and `disable` have pid 1 write the link, which the guard takes as
# the VM's own act. One root shell does it all: it lives on through the reload and the start or stop, so the guard
# still finds vmadmin's session as the parent of the ln or rm, which is gone by then. Disabling removes the links
# first: a stop that fails leaves no unit to start at the next boot.
WANTS=/etc/systemd/system/multi-user.target.wants
uoff() { local u l=(); for u in "$@"; do l+=("$WANTS/$u"); done; echo "sudo sh -c 'rm -f ${l[*]} && systemctl daemon-reload && systemctl stop --quiet $*; s=\$?; sleep 1; exit \$s'"; }
uon() { local u c=""; for u in "$@"; do c+="ln -sfn /etc/systemd/system/${u%%@*}@.service $WANTS/$u && "; done; echo "sudo sh -c 'mkdir -p $WANTS && $c""systemctl daemon-reload && systemctl start --quiet $*; s=\$?; sleep 1; exit \$s'"; }
PASS="$STATE/claude-vm-verify.pass"
# vmprint: one hash of what verify proved: the guest setup's stamp, the managed settings and every repo's phone
# file in the VM (W157 R5: sorted, so a changed, added or removed one changes the hash), and (a123) every repo's term
# settings file (vm-settings.py writes one beside each phone file).
vmprint() {
  local o
  o="$(vm "cd /etc/claude-code && cat /var/lib/claude-vm/setup.sha managed-settings.json phone-*.json term-*.json")" && [ -n "$o" ] || return 1
  sha256sum <<<"$o" | cut -d' ' -f1
}

# asowner <command...>: as OWNER_USER from root (verify's step 5), with an empty environment but the paths.
asowner() {
  runuser -u "$OWNER_USER" -- /usr/bin/env -i "PATH=$PATH" "HOME=${H#"$R"}" LANG=C.UTF-8 ${BOX_ROOT:+"BOX_ROOT=$BOX_ROOT"} \
    ${TZ:+"TZ=$TZ"} ${TMPDIR:+"TMPDIR=$TMPDIR"} "$@"
}
LTRES="$H/.local/share/claude-vm/loadtest.result"

# W107 (G52 part 5): with SIGNIN_PROXY=on the sign-in is made on the box, as the proxy's user, into the proxy's
# state; the VM gets only the fakes (its .credentials.json) and the account's oauthAccount entry (Remote Control
# needs it; copied only after the scan finds no real value in it). Root only: runuser, systemctl.
# Review R5/X5: root never follows a link in claude-signin's folders: it tests and reads their files as that
# user (asp), makes the work folder itself under a root-owned parent (SPWP) and hands it over with chown -h, and
# Claude Code for the login lives in its own home (SPLG), which the proxy's unit can neither read nor write.
SPU=claude-signin SPD="$R/var/lib/claude-signin" SPLG="$R/var/lib/claude-signin-login" SPWP="$R/run/claude-signin"
SPY="$R/usr/local/lib/selfhost-box/claude-vm/signin-proxy/proxy.py"
# Review X2: Claude Code's OAuth client id, pinned for the refreshes unless the box login's .credentials.json names
# one (claudeAiOauth.clientId). A wrong one shows as refresh-refused alarms, never as a wider grant.
# The scope pinned is the login's full granted list, as the proxy's kit takes it: a narrower pin would make
# Anthropic refuse Claude Code's own refresh; the API-key path (org:create_api_key) is refused by the proxy itself.
CC_CLIENT_ID=9d1c250a-e61b-44d9-88ed-5944d1962f5e
SPE=(/usr/bin/env -i "HOME=$SPLG" "PATH=$SPLG/.local/bin:/usr/bin:/bin" LANG=C.UTF-8 "TERM=${TERM:-xterm-256color}"
  DISABLE_TELEMETRY=1 DISABLE_ERROR_REPORTING=1 DISABLE_AUTOUPDATER=1)
asp() { runuser -u "$SPU" -- "${SPE[@]}" "$@"; }
spy() { asp /usr/bin/python3 -I -B "$SPY" "$@"; }
# Review R7: the scan reads what the VM writes (a pax header of any size, say): its address space is capped at 1 GiB.
spy_scan() { asp /usr/bin/prlimit --as=1073741824 -- /usr/bin/python3 -I -B "$SPY" scan "$@"; }
# Review X5: the login gets a terminal of its own (runuser --pty), else none (setsid): it cannot push keys into root's.
asp_login() {
  local h
  h="$(runuser --help 2>&1)" || true
  if [[ "$h" == *--pty* ]]; then runuser --pty -u "$SPU" -- "${SPE[@]}" claude auth login
  else setsid -w runuser -u "$SPU" -- "${SPE[@]}" claude auth login; fi
}
sp_stop() { systemctl stop claude-signin-proxy.service || fail "cannot stop claude-signin-proxy.service"; }
# The folders the install made: each a folder, never a link, claude-signin's.
sp_dirs() {
  local d u
  u="$(id -u "$SPU")" || fail "no user $SPU (SIGNIN_PROXY=on, then sudo claude-vm-install)"
  for d in "$SPD" "$SPD/state" "$SPLG"; do
    [ -d "$d" ] && [ ! -L "$d" ] && [ "$(stat -c %u "$d")" = "$u" ] || fail "$d is missing, a link or not $SPU's (sudo claude-vm-install with SIGNIN_PROXY=on makes it)"
  done
}
# Review X2: the refresh pin from the box's own login, never from the VM: its client id (else CC_CLIENT_ID) and its
# full scopes list, space-joined; no scopes list (or an empty one) refuses.
PINPY='import json, re, sys
o = json.load(open(sys.argv[1]))
o = o.get("claudeAiOauth") if isinstance(o, dict) else None
s = o.get("scopes") if isinstance(o, dict) else None
if not isinstance(s, list) or not all(isinstance(x, str) and re.fullmatch(r"[a-z][a-z0-9_.:-]{0,63}", x) for x in s):
    sys.exit("claude-vm: the new sign-in has no scopes list (claudeAiOauth.scopes) to pin")
if not s: sys.exit("claude-vm: the scopes list of the new sign-in is empty")
c = o.get("clientId", sys.argv[2])
if not isinstance(c, str) or not re.fullmatch(r"[A-Za-z0-9-]{8,64}", c): sys.exit("claude-vm: the clientId of the new sign-in is not an id")
print(c); print(" ".join(s))'
# W107 S2: what the VM's own sign-in file holds, read as claude-signin from root's copy on stdin: `none` (no file,
# not JSON, no refresh token), `fake` (the refresh fake the proxy's state holds now or held last) or `foreign`; a
# foreign one goes into a revoke-only state ($2/state.json, for proxy.py revoke) with the pinned client id (the
# current state's, else CC_CLIENT_ID). The value is never printed.
VMCPY='import json, os, sys
try: j = json.loads(sys.stdin.buffer.read())
except ValueError: j = None
o = j.get("claudeAiOauth") if isinstance(j, dict) else None
t = o.get("refreshToken") if isinstance(o, dict) else None
if not isinstance(t, str) or not t: print("none"); sys.exit(0)
st = json.load(open(sys.argv[1])) if os.path.exists(sys.argv[1]) else {}
if t in [(st.get(k) or {}).get("refresh") for k in ("cur", "prev")]: print("fake"); sys.exit(0)
cid = (st.get("pin") or {}).get("client_id") or sys.argv[3]
os.mkdir(sys.argv[2], 0o700)
fd = os.open(os.path.join(sys.argv[2], "state.json"), os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
with os.fdopen(fd, "w") as f: json.dump({"prefix": "fake-", "seq": 0, "real": {"access": "", "refresh": t, "expires": 0}, "cur": None, "prev": None,
                                       "token": None, "spent": [], "pin": {"client_id": cid}}, f)
print("foreign")'
# W107 C1: puts the saved state back (an init that failed), as claude-signin, never through a link.
RESTPY='import os, sys
d = open(sys.argv[1], "rb").read(); t = sys.argv[2] + ".restore"
if os.path.lexists(t): os.unlink(t)
fd = os.open(t, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
with os.fdopen(fd, "wb") as f: f.write(d); f.flush(); os.fsync(f.fileno())
os.replace(t, sys.argv[2])'
# W107 A131 review: the VM's sign-in file (and the account entry in ~/.claude.json) is read, written and removed by
# root (sudo in vmadmin's session), which the guard counts as vmadmin's act (admin_cred, uid 0); a shell or python
# run as claude touching it trips the guard (g52-cred). Root never goes through a link: each folder opened
# O_NOFOLLOW and owned by the user, a file read only when regular, the user's and with one link (O_NONBLOCK: a fifo
# never blocks); a put (never empty) is written to a nameless file (O_TMPFILE), given to the user, then linked in
# and checked to be that file (adversarial review 1: a .new name let claude hold the live file open, or swap it).
# ~/.claude missing: a broken VM (guest setup makes it), never made here (a watched folder; review 3).
# argv: read|put|rm|acct, the home folder, the user.
CREDPY='import json, os, pwd, stat, sys
op, home, user = sys.argv[1:4]
F = ".credentials.json"; ND = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW; pw = pwd.getpwnam(user)
h = os.open(home, ND)
def mine(d):
    if os.fstat(d).st_uid != pw.pw_uid: sys.exit("credfile: a folder not owned by the user")
def get(d, name, cap):
    try: f = os.open(name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=d)
    except FileNotFoundError: return None
    st = os.fstat(f)
    if not stat.S_ISREG(st.st_mode): sys.exit("credfile: not a plain file")
    if st.st_uid != pw.pw_uid or st.st_nlink != 1: sys.exit("credfile: not the user own file")
    b = b""
    while len(b) < cap:
        r = os.read(f, cap - len(b))
        if not r: break
        b += r
    return b
def put(d, name, data):
    if not data: sys.exit("credfile: nothing to put")
    f = os.open(".", os.O_TMPFILE | os.O_WRONLY, 0o600, dir_fd=d)
    v = memoryview(data)
    while v: v = v[os.write(f, v):]
    os.fsync(f); os.fchown(f, pw.pw_uid, pw.pw_gid)
    try: os.unlink(name, dir_fd=d)
    except FileNotFoundError: pass
    os.link("/proc/self/fd/%d" % f, name, dst_dir_fd=d, follow_symlinks=True)
    a = os.fstat(f); b = os.stat(name, dir_fd=d, follow_symlinks=False)
    if (a.st_dev, a.st_ino) != (b.st_dev, b.st_ino): sys.exit("credfile: the file changed under the put")
    os.fsync(d)
mine(h)
if op == "acct":
    a = json.loads(sys.stdin.buffer.read())
    if not isinstance(a, dict): sys.exit("credfile: the account entry is not an object")
    b = get(h, ".claude.json", (64 << 20) + 1)
    if b is not None and len(b) > 64 << 20: sys.exit("credfile: .claude.json is over 64 MiB")
    j = json.loads(b) if b is not None else {}
    if not isinstance(j, dict): sys.exit("credfile: .claude.json is not an object")
    j["oauthAccount"] = a
    put(h, ".claude.json", json.dumps(j, indent=2).encode())
    sys.exit(0)
try: c = os.open(".claude", ND, dir_fd=h)
except FileNotFoundError:
    if op == "put": sys.exit("credfile: the VM has no .claude folder: run sudo claude-vm-install")
    sys.exit(0)
mine(c)
if op == "read":
    b = get(c, F, 65537)
    if b: sys.stdout.buffer.write(b)
elif op == "put": put(c, F, sys.stdin.buffer.read())
elif op == "rm":
    try: os.unlink(F, dir_fd=c)
    except FileNotFoundError: pass
else: sys.exit("credfile: no such op")'
vm_cred() { vm "$SUW /usr/bin/python3 -I -c '$CREDPY' $1 /home/claude claude"; }
# W107 S2: before the VM gets the fakes, a sign-in of its own it still holds (the switch to the proxy, or one it
# made since) is ended upstream from the box; the sign-in stops unless Anthropic answers 2xx or invalid_grant.
# Root's copy of the file sits in a 0700 folder of its own under SPWP, gone on exit.
vm_own_revoke() {
  local vt x=0 o k
  vt="$(mktemp -d "$SPWP/vmcred.XXXXXX")" || fail "cannot make a work folder in $SPWP"
  SPVT="$vt"
  # at most 64 KiB is read; a longer file is not Claude Code's
  # (the size first: the VM side of a cut-off read may end on a broken pipe)
  vm_cred read </dev/null | head -c 65537 >"$vt/creds" || x=$?
  [ "$(wc -c <"$vt/creds")" -le 65536 ] || fail "the VM's sign-in file is over 64 KiB; nothing changed: tell Claude"
  [ "$x" = 0 ] || fail "cannot read the VM's sign-in file; nothing changed"
  k="$(asp /usr/bin/python3 -I -c "$VMCPY" "$SPD/state/state.json" "$w/vm" "$CC_CLIENT_ID" <"$vt/creds")" || fail "cannot read the VM's sign-in file (above); nothing changed"
  shred -u "$vt/creds"
  if [ "$k" = foreign ]; then
    echo "claude-vm: the VM holds a sign-in of its own: it is ended upstream from the box first"
    x=0
    o="$(spy revoke --state-dir "$w/vm" 2>&1)" || x=$?
    printf '%s\n' "$o" | sed 's/^/VM sign-in: /' | clean
    asp shred -u "$w/vm/state.json" 2>/dev/null || true
    if [ "$x" = 0 ] && grep -qE '^revoke login: upstream 2[0-9][0-9]' <<<"$o"; then echo "claude-vm: the VM's own sign-in is ended upstream"
    elif grep -qE '^revoke login: upstream 400 invalid_grant(,|$)' <<<"$o"; then echo "claude-vm: the VM's own sign-in had already ended upstream"
    else fail "ALARM: the VM's own sign-in was not ended upstream (above); nothing changed, the sign-in stops here: tell Claude"; fi
  elif [ "$k" != none ] && [ "$k" != fake ]; then fail "cannot read the VM's sign-in file; nothing changed"; fi
  rm -rf -- "$vt"
}
# G52 hole 9 fix C1: the stamp that the switch to the proxy is complete (claude-vm-common.sh, WEBCLOSED) and the
# host wall reloaded to match: written only when the box's record of the last guest setup names this proxy
# (GUESTPROXY, install's), so the VM's fetches never lose their way before its setup points them at the proxy.
web_wall() { "$SRC/claude-vm-wall.sh" verify >/dev/null 2>&1 || "$SRC/claude-vm-wall.sh" load; }
web_close() {
  if [ "$(cat "$GUESTPROXY" 2>/dev/null)" != "$HOST_IP:$SIGNIN_PROXY_PORT" ]; then
    echo "claude-vm: the VM's direct web way stays open until sudo claude-vm-install has run its setup with the proxy"
    return 0
  fi
  mkdir -p "$STATE" && : >"$WEBCLOSED" || fail "signed in, but cannot write $WEBCLOSED: the VM's direct web way stays open"
  # fix 2 R8: a stamp the loaded wall does not match never stays (the next load would close the way unchecked)
  web_wall || { rm -f "$WEBCLOSED"; fail "signed in, but the host wall did not load (above): the VM's direct web way stays open; run sudo claude-vm-install"; }
  echo "claude-vm: the VM's direct web way is closed: the proxy is its only way out"
}
proxy_signin() {
  local w x first=1 pin cid scope o
  [ "$me" = root ] || fail "with SIGNIN_PROXY=on: sudo claude-vm signin"
  [ -d "$SPD/state" ] && [ -f "$SPY" ] || fail "the sign-in proxy is not installed (SIGNIN_PROXY=on, then sudo claude-vm-install)"
  sp_dirs
  vm true </dev/null || fail "the VM does not answer (claude-vm status)"
  [ ! -L "$SPWP" ] || fail "$SPWP is a link"
  install -d -m 755 "$SPWP" && w="$(mktemp -d "$SPWP/signin.XXXXXX")" && chown -h "$SPU:$SPU" "$w" || fail "cannot make a work folder in $SPWP"
  # W195 E2: SPUP=1: the proxy ran before the stop below. SPMARK (root's; claude-vm-check alerts on it) stands from
  # just before init until the VM holds the new fakes and the proxy runs; only a failed init takes its own away.
  SPW="$w" SPVT= SPUP= SPMARK="$STATE/claude-vm-signin-unfinished"
  sp_back() { # every exit, a dropped ssh too: started first, told second; 2 s: a proxy that refuses its state ends just after its start
    trap '' HUP INT TERM PIPE
    rm -rf -- ${SPW:+"$SPW"} ${SPVT:+"$SPVT"}
    if [ -n "$SPUP" ] && asp test -s "$SPD/state/state.json" && ! systemctl is-active --quiet claude-signin-proxy.service; then
      if systemctl start claude-signin-proxy.service && sleep 2 && systemctl is-active --quiet claude-signin-proxy.service; then
        echo "claude-vm: the sign-in proxy was started again"
      else echo "claude-vm: the sign-in proxy does not run: sudo claude-vm signin (why: journalctl -u claude-signin-proxy)"; fi || true
    fi
    [ ! -e "$SPMARK" ] || echo "claude-vm: the VM does not hold the new sign-in: run sudo claude-vm signin again" || true
  }
  trap sp_back EXIT
  # adversarial review 4 (a session refreshing the VM's own grant between the read and the revoke): the VM holds a
  # sign-in of its own only at the first switch to the proxy, and the install before it reran the guest setup,
  # which stops the session units (guest-setup.sh); signin itself leaves them as they are (re-check 1: a stop here
  # left Remote Control down after every routine signin)
  vm_own_revoke
  if ! asp test -x "$SPLG/.local/bin/claude"; then
    echo "claude-vm: installing Claude Code for the box's sign-in (as $SPU, in ${SPLG#"$R"})"
    asp curl -fsSL --proto '=https' -o "$w/install.sh" https://claude.ai/install.sh || fail "cannot download the Claude Code installer"
    asp bash "$w/install.sh" >/dev/null 2>&1 || fail "the Claude Code installer failed"
  else
    # W107 C2: the box's login is made by an up-to-date Claude Code, so its scopes match what the VM's asks for
    # at a refresh; a failed update only warns (the installed one still signs in)
    # (DISABLE_AUTOUPDATER, kept for the login, is left out here: this is the asked-for update)
    asp /usr/bin/env -u DISABLE_AUTOUPDATER timeout 300 claude update >/dev/null 2>&1 || echo "claude-vm: warning: claude update for the box's sign-in failed; the installed version signs in"
  fi
  ! systemctl is-active --quiet claude-signin-proxy.service || SPUP=1
  sp_stop
  # a login copy a cut run left never passes for this run's
  ! asp test -e "$SPLG/.claude/.credentials.json" || asp shred -u "$SPLG/.claude/.credentials.json" || fail "cannot remove the login copy an earlier run left"
  # Review R3: a sign-in again saves the old grant's values first (as claude-signin, in the work folder); they are
  # ended upstream only once the new sign-in is in (below), and init --fresh moves them to the spent list either way.
  if asp test -s "$SPD/state/state.json"; then
    first=0
    asp /bin/sh -c 'umask 077 && mkdir "$1" && cp "$2" "$1/state.json"' _ "$w/old" "$SPD/state/state.json" || fail "cannot save the old sign-in's state; nothing changed"
  fi
  # Review R4: the first sign-in through the proxy (the switch to it). The VM's own sign-in was ended above (S2);
  # signing out of all devices is extra advice only (C8: not verified to end Claude Code's grants; it also signs
  # the PC out).
  [ "$first" = 0 ] || echo "claude-vm: the first sign-in through the box's proxy: the VM's own sign-in, if it had one, was ended above; as extra advice you may also sign out of all devices at claude.ai (Settings) BEFORE you open the URL below (not verified to end Claude Code sign-ins; it signs the PC out too)"
  echo "claude-vm: sign in: open the URL below on the PC, sign in, paste the code here"
  asp_login || true
  asp test -s "$SPLG/.claude/.credentials.json" || fail "the sign-in did not finish (no .credentials.json); nothing changed in the VM"
  pin="$(asp /usr/bin/python3 -I -c "$PINPY" "$SPLG/.claude/.credentials.json" "$CC_CLIENT_ID")" && [[ "$pin" == *$'\n'* ]] || {
    asp shred -u "$SPLG/.claude/.credentials.json" || true
    fail "the new sign-in cannot be pinned (above): discarded, nothing changed in the VM; tell Claude"
  }
  cid="${pin%%$'\n'*}" scope="${pin#*$'\n'}"
  x=0
  local had=; [ ! -e "$SPMARK" ] || had=1
  mkdir -p "$STATE" && : >"$SPMARK" || fail "cannot write $SPMARK; nothing changed in the VM"
  spy init --state-dir "$SPD/state" --login "$SPLG/.claude/.credentials.json" --fake-login "$w/fake-creds.json" --client-id "$cid" --scope "$scope" --fresh || x=$?
  asp shred -u "$SPLG/.claude/.credentials.json" # from here the proxy's state.json holds the only copy
  if [ "$x" != 0 ]; then
    # W107 C1: init changes state.json only in its last step; the saved copy goes back anyway, before the exit
    # removes the work folder, so the old grant and its revoke copy are never lost to a failed init
    [ "$first" = 0 ] || { [ -n "$had" ] || rm -f -- "$SPMARK"; fail "proxy.py init failed; nothing changed in the VM, the proxy stays stopped: tell Claude"; }
    asp /usr/bin/python3 -I -c "$RESTPY" "$w/old/state.json" "$SPD/state/state.json" || {
      SPW= SPUP= # the work folder stays: it holds the only copy
      fail "proxy.py init failed and the old sign-in's state could not be put back (a copy stays in ${w#"$R"}/old), the proxy stays stopped: tell Claude"
    }
    [ -n "$had" ] || rm -f -- "$SPMARK"
    fail "proxy.py init failed; the old sign-in is kept as it was, nothing changed in the VM: tell Claude"
  fi
  if [ "$first" = 0 ]; then
    x=0
    o="$(spy revoke --state-dir "$w/old" 2>&1)" || x=$?
    printf '%s\n' "$o" | clean
    asp shred -u "$w/old/state.json" 2>/dev/null || true
    # W107 C1/C4: "ended" only on a 2xx for a grant held; "already ended" only on invalid_grant (RFC 6749 5.2)
    if [ "$x" = 0 ] && grep -qE '^revoke login: upstream 2[0-9][0-9]' <<<"$o"; then echo "claude-vm: the old sign-in is ended upstream"
    elif [ "$x" = 0 ] && grep -qx 'revoke login: none held' <<<"$o"; then echo "claude-vm: the old state held no sign-in to end"
    elif grep -qE '^revoke login: upstream 400 invalid_grant(,|$)' <<<"$o"; then echo "claude-vm: the old sign-in had already ended upstream"
    else echo "claude-vm: ALARM: the old sign-in was not ended upstream (above); it was only ever on the box and the proxy never takes it again (spent): tell Claude"; fi
  fi
  asp /usr/bin/python3 -I -c 'import json, os, sys
p = sys.argv[1]; a = json.load(open(p)).get("oauthAccount") if os.path.exists(p) else None
json.dump(a, open(sys.argv[2], "w")) if isinstance(a, dict) else None' "$SPLG/.claude.json" "$w/account.json" || true
  if asp test -s "$w/account.json"; then
    spy_scan --state-dir "$SPD/state" --uid "$(id -u "$SPU")" --extra "$w/account.json" >/dev/null 2>&1 || fail "the account entry held a real value: not copied, nothing changed in the VM"
  fi
  # Review R4: the VM's own Claude signs out first (at the switch to the proxy, its own sign-in); its file is then
  # replaced by the fakes anyway.
  vm "$AS claude auth logout" </dev/null >/dev/null 2>&1 || echo "claude-vm: claude auth logout in the VM failed; its sign-in file is replaced below"
  asp cat "$w/fake-creds.json" | vm_cred put || fail "the VM did not take the fake sign-in"
  if asp test -s "$w/account.json"; then
    asp cat "$w/account.json" | vm_cred acct || fail "the VM did not take the account entry"
  fi
  systemctl start claude-signin-proxy.service && systemctl is-active --quiet claude-signin-proxy.service || fail "claude-signin-proxy.service does not run (journalctl -u claude-signin-proxy)"
  SPUP=; rm -f -- "$SPMARK"
  echo "claude-vm: signed in; the real sign-in stays in the box's proxy, the VM holds fakes"
  web_close
}
# Also with SIGNIN_PROXY=off while the box still holds a sign-in (switched off: the install stopped the proxy).
proxy_signout() {
  local x=0 o
  [ "$me" = root ] || fail "with SIGNIN_PROXY=on: sudo claude-vm signout"
  [ -f "$SPY" ] || fail "the sign-in proxy is not installed"
  sp_stop
  if asp test -s "$SPD/state/state.json"; then
    o="$(spy revoke --state-dir "$SPD/state" 2>&1)" || x=$?
    printf '%s\n' "$o" | clean
    # Review R3: a grant Anthropic already ended answers 400 invalid_grant: revoke --force marks it spent without
    # asking again. Once only: a second failure stops here, never a loop. W107 C4: only invalid_grant forces;
    # any other refusal is an ALARM and the state is kept.
    if [ "$x" != 0 ] && grep -qE '^revoke login: upstream 400 invalid_grant(,|$)' <<<"$o"; then
      echo "claude-vm: Anthropic answered that the box's sign-in had already ended: it is marked spent"
      x=0
      spy revoke --state-dir "$SPD/state" --force || x=$?
    fi
    [ "$x" = 0 ] || fail "ALARM: the sign-in was not ended upstream (above): its state is kept and the proxy stays stopped; tell Claude, then run this again"
  fi
  asp rm -f "$SPD/state/state.json"
  # fix C1: no sign-in in the proxy, so the VM's direct web way opens again (a signin closes it once more)
  if [ -e "$WEBCLOSED" ]; then
    rm -f "$WEBCLOSED" && web_wall || fail "the sign-in is ended, but the host wall did not load again (above); run sudo claude-vm-install"
  fi
  if [ "$SIGNIN_PROXY" = on ]; then
    vm_cred rm </dev/null || fail "the VM did not remove its fake sign-in (the real one is ended)"
  else
    vm "$AS claude auth logout" </dev/null || fail "claude auth logout in the VM failed (the box's sign-in is ended)"
  fi
  echo "claude-vm: signed out; the box's sign-in is ended upstream and the proxy stopped"
}
# leak-scan (W107): the VM's claude files, its processes' environ and cmdline, /etc/claude-code and /tmp, sent as one
# plain tar stream to the proxy's scan on the box, read in memory as the proxy's user: a real value (whole or a
# 16-character piece) or an sk-ant- text that is neither a fake nor Anthropic-issued fails it. Git objects and
# node_modules are left out (packed or third-party); Claude Code's own program counts only for real values.
# Review R7: tar's exit 1 (a file changed as it was read) passes, 2 fails. Review X6: what the VM's side writes on
# stderr is kept apart (the scan's own lines stay whole) and shown short, made safe.
# scan_run <stderr file>: the scan itself, its lines shown; returns non-zero on a leak or nothing scanned (W107
# slice 7: verify runs it too, so it never calls fail or sets a trap).
scan_run() {
  local o x=0 e="$1"
  o="$(set -o pipefail; { { vm "sudo /bin/sh -c 'd=\$(mktemp -d) && for p in /proc/[0-9]*; do [ \"\$(stat -c %U \$p 2>/dev/null)\" = claude ] && cat \$p/environ \$p/cmdline >\$d/proc-\${p#/proc/} 2>/dev/null; done; tar -C / --ignore-failed-read --warning=no-file-changed --exclude=node_modules --exclude=\"*/.git/objects\" -cf - home/claude etc/claude-code tmp -C \$d . 2>/dev/null; r=\$?; rm -rf \$d; [ \$r != 1 ] || r=0; exit \$r'" </dev/null 2>"$e" || echo "scan: FAIL the VM's tar stream did not finish" >&2; } |
    { spy_scan --state-dir "$SPD/state" --uid 0 --tar - --sk-ant-skip home/claude/.local/share/claude/ 2>&1; }; } 2>&1)" || x=$?
  ! grep -q "^scan: FAIL the VM's tar" <<<"$o" || x=1
  printf '%s\n' "$o" | tail -20
  [ ! -s "$e" ] || { echo "the VM's side said (first 5 lines):"; head -5 "$e" | head -c 1000 | clean; echo; }
  return "$x"
}
proxy_scan() {
  [ "$me" = root ] || fail "sudo claude-vm leak-scan"
  [ "$SIGNIN_PROXY" = on ] && asp test -s "$SPD/state/state.json" || fail "leak-scan needs SIGNIN_PROXY=on and a sign-in (sudo claude-vm signin)"
  local x=0 e
  e="$(mktemp)" || fail "cannot make a temporary file"
  SPE2="$e"
  trap 'rm -f -- "$SPE2"' EXIT
  scan_run "$e" || x=$?
  [ "$x" = 0 ] || fail "leak-scan: a real value or an unknown sk-ant- text in the VM, or nothing scanned (above): tell Claude; do not enable"
  echo "claude-vm: leak-scan OK: no real value in the VM"
}
# W195: whether the VM's updates wait for a reboot of it: yes | no | unknown. No only where the hook that writes
# /run/reboot-required is installed; any other answer, or none, is unknown, never no.
DUECMD='if [ -e /run/reboot-required ]; then echo yes; elif [ -x /usr/share/update-notifier/notify-reboot-required ]; then echo no; fi'
reboot_due() { local d; d="$(vm "$DUECMD" 2>/dev/null)" || d=""; case "$d" in yes | no) echo "$d" ;; *) echo unknown ;; esac; }
# needrestart's conf loaded as needrestart loads it, then "kept" when every session unit given has an override that
# matches and all that match are 0 (needrestart takes any one of them); else the units it would restart.
NRPL='our %nrconf = (verbosity => 0); eval do { local (@ARGV, $/) = shift; <> }; die $@ if $@; my %o = %{ $nrconf{override_rc} || {} };
my @b = grep { my $u = $_; my @v = map { $o{$_} } grep { $u =~ /$_/ } keys %o; !@v || grep { ($_ // "") ne "0" } @v } @ARGV;
print @b ? "it may restart @b\n" : "kept\n";'
cmd="$1"
shift
case "$cmd" in
  status)
    args $# 0 0
    st="$(virsh -r -c qemu:///system domstate "$VM_NAME" 2>/dev/null | head -1)" || st=""
    echo "vm: ${st:-unknown (virsh)}"
    [ "$st" = running ] || exit 1
    ok=0
    if [ "$SIGNIN_MODE" = login ] && [ "$SIGNIN_PROXY" = on ]; then
      # W107: the VM holds fakes; the real sign-in and its health are the box proxy's (root reads its state)
      if systemctl is-active --quiet claude-signin-proxy.service; then echo "sign-in proxy: running"; else echo "sign-in proxy: not running (sudo claude-vm signin, or journalctl -u claude-signin-proxy)"; ok=1; fi
      if [ "$me" = root ]; then
        a="$(spy status --state-dir "$SPD/state" --log "$R/var/log/claude-signin/proxy.jsonl" 2>&1)" || ok=1
        printf '%s\n' "$a" | head -12
      else echo "sign-in: details need root (sudo claude-vm status)"; fi
      unit=claude-rc
    elif [ "$SIGNIN_MODE" = login ]; then
      a="$(vm "$AS claude auth status" 2>&1)" || true
      if grep -qE '"loggedIn": *true' <<<"$a"; then echo "sign-in: logged in"; else echo "sign-in: not logged in (claude-vm signin)"; ok=1; fi
      unit=claude-rc
    else
      a="$(vm "sudo stat -c %a:%U /etc/claude-vm/token.env" 2>/dev/null)" || a=""
      case "$a" in "600:root") echo "token: present (root 0600)" ;; "") echo "token: missing (claude-vm set-token)"; ok=1 ;; *) echo "token: $a, not root 0600"; ok=1 ;; esac
      unit=claude-tmux
    fi
    # Each unit's state and NRestarts (claude-vm-check alerts on a rise of 3 in an hour); unknown is a fail.
    for x in "${REPOS[@]}"; do
      o="$(vm "systemctl show -p ActiveState -p NRestarts $unit@$x" 2>/dev/null)" || o=""
      s="$(sed -n 's/^ActiveState=//p' <<<"$o" | head -1)" n="$(sed -n 's/^NRestarts=//p' <<<"$o" | head -1)"
      [[ "$n" =~ ^[0-9]{1,9}$ ]] || { n=unknown; ok=1; }
      [ "$SIGNIN_MODE" = login ] || ! vm "sudo -u claude /usr/bin/tmux -S /run/claude-tmux/$x.sock has-session -t $x" 2>/dev/null || s+=" (tmux session)"
      echo "$unit@$x: ${s:-unknown}, restarts $n"
      [[ "$s" == active* ]] || ok=1
    done
    # a123: Claude's phone terminal, information only (never a fail: it stays off until verify's term checks pass)
    if [ "$SIGNIN_MODE" = login ]; then
      for x in "${REPOS[@]}"; do
        o="$(vm "systemctl show -p ActiveState -p NRestarts claude-term@$x" 2>/dev/null)" || o=""
        s="$(sed -n 's/^ActiveState=//p' <<<"$o" | head -1)" n="$(sed -n 's/^NRestarts=//p' <<<"$o" | head -1)"
        [[ "$n" =~ ^[0-9]{1,9}$ ]] || n=unknown
        echo "claude-term@$x: ${s:-unknown}, restarts $n"
      done
    fi
    n="$(grep -c . "$PH_KEYS" 2>/dev/null)" || n=0
    if ph_route && [ -f "$PH_DROP" ]; then echo "phone route: on, $n key(s)"; else echo "phone route: off, $n key(s)"; fi
    ph_admin
    # vm-parity: root's base and rules copies against their pins, and ~/.claude's links to them (R-3, R-7;
    # claude-vm-check alerts on a non-zero exit). No lines or no OK verdict is a fail, never a pass.
    brc=0
    b="$(vm "sudo /usr/local/lib/claude-vm/vm-sync-ops.sh base status" 2>&1)" || brc=$?
    b="$(clean <<<"$b")"
    l="$(grep -E '^(base|rules|links|hooks): ' <<<"$b")" || l=""
    if [ -n "$l" ]; then printf '%s
' "$l"; else echo "base: unknown ($(tail -1 <<<"${b:-no answer from the VM}"))"; fi
    [ "$brc" = 0 ] && [ -n "$l" ] && grep -qx 'vm-sync-ops: OK: base status' <<<"$b" || ok=1
    # W195: information only, the exit code unchanged (claude-vm-check alerts on a yes, once a week)
    x="$(reboot_due)"
    [ "$x" != yes ] || x+=" (updates wait for it; nothing reboots the VM by itself)"
    echo "VM reboot due: $x"
    exit "$ok" ;;
  base-advance)
    # The only way the VM's base and rules copies move (vm-parity F-3, R-3): the VM fetches both repos and pins
    # the commits given, or GitHub's main of each; each pin is written only once its copy installed.
    [ $# = 0 ] || { [ $# = 2 ] && [[ "$1" =~ ^[0-9a-f]{40}$ ]] && [[ "$2" =~ ^[0-9a-f]{40}$ ]]; } || usage
    [ "$me" = root ] || fail "run with sudo: it changes what the VM's sessions load"
    set +e
    vm "sudo /usr/local/lib/claude-vm/vm-sync-ops.sh base pin${1:+ $1 $2}" 2>&1 | clean
    rc="${PIPESTATUS[0]}"
    set -e
    exit "$rc" ;;
  wall-check)
    # The probes run in the VM as claude (guest/vm-wall-check.sh); the host gives what only it knows.
    args $# 0 1
    [ $# = 0 ] || [ "$1" = --private-only ] || usage
    wall_args
    wall_check "${1:-}" ;;
  guest-wall)
    # The VM's own wall is loaded (fix 1b item 9: claude-vm-check asks hourly; verify's "walls, both" too).
    args $# 0 0
    if vm "sudo nft list table inet claude_guest_wall >/dev/null"; then echo "guest wall: loaded"
    else fail "the guest wall (table inet claude_guest_wall) is not loaded in $VM_NAME, or the VM did not answer"; fi ;;
  forget-gitdir)
    # The recovery after setup stops on "is not the folder recorded at setup" (fix 1b item 29): once the owner
    # has checked the folder, the VM's list (/var/lib/claude-vm/gitdirs) forgets that repo's lines and the next
    # setup-repos records the folders as they are now.
    args $# 1 1
    [ "$me" = root ] || fail "run with sudo: it changes what the VM's git wrapper trusts"
    repo_arg "$1"
    set +e
    vm "sudo /usr/local/sbin/vm-verify-ops forget-gitdir $1" 2>&1 | clean
    rc="${PIPESTATUS[0]}"
    set -e
    exit "$rc" ;;
  drop-branch)
    # W131: a vm/ branch whose ref is in packed-refs, which a session's sandbox keeps read-only: root in the VM
    # deletes it as claude with hooks off (guest/vm-verify-ops.sh drop-branch). Only vm/ branches; never main.
    args $# 2 2
    repo_arg "$1"
    vmbranch_arg "$2"
    set +e
    vm "sudo /usr/local/sbin/vm-verify-ops drop-branch $1 $2" 2>&1 | clean
    rc="${PIPESTATUS[0]}"
    set -e
    exit "$rc" ;;
  setup-repos)
    args $# 0 0
    vmt "sudo /usr/local/sbin/vm-setup-repos" ;;
  push-keys-check)
    # W99 plan 1.9.5: guest/vm-push-keycheck.sh, as root in the VM: with each private repo's deploy key, GitHub
    # must refuse git-receive-pack (no ref advertisement, a nonzero exit) after git-upload-pack proved the key
    # reads. One line per repo, `vm deploy-<repo>: refused` or a FAIL line; its exit code is ours.
    args $# 0 0
    set +e
    vm "sudo /usr/local/sbin/vm-push-keycheck" 2>&1 | clean
    rc="${PIPESTATUS[0]}"
    set -e
    exit "$rc" ;;
  sync)
    # GitHub main into the VM's main (plan section 7; W111 plan piece 2): guest/vm-sync-ops.sh main, as root in
    # the VM, git there as claude with gc and maintenance off (main and origin/main stay the loose refs the
    # sandbox denies, fix 1a item 12). Exit 3: main adds a settings file the VM holds as an untracked {}
    # stand-in (fix 1b item 28); 4: vm-settings-gate refused main's project settings (A84); 6: main waits.
    args $# 1 1
    repo_arg "$1"
    rc=0
    out="$(vm "sudo /usr/local/lib/claude-vm/vm-sync-ops.sh main $1" 2>&1)" || rc=$?
    out="$(clean <<<"$out")"
    if [ "$rc" = 3 ]; then
      p="$(sed -nE 's/^standin ([^ ]+) .*/\1/p' <<<"$out" | paste -sd' ' -)" q="$(sed -nE 's/^standin [^ ]+ (.+)$/\1/p' <<<"$out" | paste -sd' ' -)"
      fail "sync $1: main adds ${p:-a settings file}, which the VM holds as an untracked {} stand-in: nothing merged. Read the new file on GitHub first (it becomes the sessions' project settings), then remove the stand-in in the VM (ssh -i ~/.ssh/claude-vm vmadmin@$VM_IP 'sudo rm ${q:-<path>}'), run claude-vm sync $1 again, then claude-vm setup-repos"
    fi
    if [ "$rc" = 4 ]; then
      p="$(sed -n 's/^unsafe //p' <<<"$out" | paste -sd',' -)"
      fail "sync $1: main's project settings set what Remote Control's sessions would run outside the sandbox (${p:-unreadable}): nothing merged. Remove those keys from main (a session on the PC can), then run claude-vm sync $1 again (A84; only permissions, sandbox and hooks may be set there)"
    fi
    [ "$rc" != 6 ] || fail "sync $1: $(grep -m1 '^main waits: ' <<<"$out" || echo 'main waits'): nothing moved"
    s="$(sed -nE "s/^main $1 ([0-9a-f]{40}) (moved|current|fetched)\$/\1 \2/p" <<<"$out" | tail -1)"
    [ "$rc" = 0 ] && [ -n "$s" ] || fail "sync $1: $(tail -1 <<<"${out:-no answer from the VM}")"
    if [ "${s#* }" = fetched ]; then echo "fetched $1: origin/main at ${s:0:7} (a submodule: its parent's checkout moves it)"
    else echo "synced $1 to ${s:0:7}"; fi ;;
  add-phone-admin-key)
    # The owner's own phone key for the box admin account (Termius lock on: G62); never a key of Claude's terminal.
    args $# 0 0
    [ "$me" = "$OWNER_USER" ] || fail "run as $OWNER_USER without sudo: the key goes in $OWNER_USER's authorized_keys"
    printf 'paste the key line: '
    IFS= read -r line || line=""
    [[ "$line" =~ $EDRE ]] || fail "not an ssh-ed25519 public key line (Termius: Keys, the key, Export or Copy public key)"
    b="${BASH_REMATCH[1]}"
    fp="$(ph_fp "$b")" && [ -n "$fp" ] || fail "ssh-keygen does not read that key"
    ! ph_has "$PH_KEYS" "$b" || fail "this key already opens Claude's phone terminal: make a second key in Termius for the box admin account; nothing added"
    ak="$H/.ssh/authorized_keys"
    if grep -qF " $b " "$ak" 2>/dev/null; then echo "phone admin key $fp is already there"; exit 0; fi
    (umask 077 && mkdir -p "$H/.ssh" && printf '%s\n' "from=\"100.64.0.0/10,fd7a:115c:a1e0::/48\",no-port-forwarding,no-agent-forwarding,no-X11-forwarding ssh-ed25519 $b phone" >>"$ak") ||
      fail "cannot write $ak"
    echo "added phone admin key $fp (opens $OWNER_USER's box account; Termius lock on: G62)" ;;
  add-phone-key)
    # a123 (plan D1): the phone's key for Claude's terminal only, in the route's own keys file (the user claude-phone,
    # its one command the hop); never a key that already opens the owner's account.
    args $# 0 0
    [ "$me" = root ] || fail "run with sudo: the key goes in ${PH_KEYS#"$R"} (root's)"
    mode login
    [ "$SIGNIN_PROXY" = on ] || fail "Claude's phone terminal needs SIGNIN_PROXY=on in $VMCONF, then sudo claude-vm-install"
    [ ! -e "$PH_OFF" ] || fail "the phone route is off (sudo claude-vm phone-off): sudo claude-vm phone-on, then sudo claude-vm-install"
    [ -f "$PH_KEYS" ] && [ ! -L "$PH_KEYS" ] && [ -f "$PH_DROP" ] || fail "the phone route is not installed: sudo claude-vm-install"
    printf 'paste the key line: '
    IFS= read -r line || line=""
    [[ "$line" =~ $EDRE ]] || fail "not an ssh-ed25519 public key line (Termius: Keys, the key, Export or Copy public key)"
    b="${BASH_REMATCH[1]}"
    fp="$(ph_fp "$b")" && [ -n "$fp" ] || fail "ssh-keygen does not read that key"
    ! ph_has "$H/.ssh/authorized_keys" "$b" || fail "this key already opens $OWNER_USER's box admin account: make a second key in Termius for Claude's terminal; nothing added"
    if ph_has "$PH_KEYS" "$b"; then echo "phone key $fp is already there (Claude's terminal only)"
    else
      printf '%s ssh-ed25519 %s phone-%s\n' "$PH_OPT" "$b" "$(date +%Y%m%d)" >>"$PH_KEYS" || fail "cannot write $PH_KEYS"
      echo "added phone key $fp (Claude's terminal only)"
    fi
    ph_admin ;;
  phone-off)
    # a123 R1-5 (a lost phone): the mark first (no install brings the route back), then the box's half (what cuts a
    # login: the keys file aside, the user gone, then the drop-in; ph_remove), then the VM's (triage 1 fix 2: the box's
    # never waits on the VM; the VM's call is capped at 120 s, and a link that stops answering ends in 15 s). Every
    # half is tried whatever the other gave. Safe to run again.
    args $# 0 0
    [ "$me" = root ] || fail "run with sudo"
    mkdir -p "${PH_OFF%/*}" && : >"$PH_OFF" || fail "cannot write $PH_OFF"
    bok=0
    if ph_remove; then
      if [ -n "$PH_ASIDE" ]; then k="keys kept aside as ${PH_ASIDE#"$R"}"; else k="no keys file"; fi
      echo "phone route: box half off (no sshd drop-in, no user $PH_USER; $k)"
    else bok=1; echo "phone route: box half NOT off: $PH_WHY"; fi
    vok=0
    o="$(timeout 120 ssh "${SSHO[@]}" -o BatchMode=yes -o ServerAliveInterval=5 -o ServerAliveCountMax=3 "vmadmin@$VM_IP" \
      "sudo /usr/local/lib/claude-vm/guest-setup.sh --phone-off" 2>&1)" && grep -qxF "$PH_VMOFF" <<<"$o" || vok=1
    if [ "$vok" = 0 ]; then echo "phone route: VM half off (claude-term@ units stopped, vmterm's key removed)"
    else printf 'phone route: VM half NOT confirmed off: %s\n' "$(tail -1 <<<"${o:-no answer}")" | clean; fi
    if [ "$bok" = 1 ]; then
      [ ! -e "$PH_KEYS" ] || fail "the box half is not off ($PH_WHY): run sudo claude-vm phone-off again; until it works, sudo mv ${PH_KEYS#"$R"} /root/ stops every phone login"
      fail "the box half is not off ($PH_WHY), though no phone key opens it any more: run sudo claude-vm phone-off again"
    fi
    [ "$vok" = 0 ] || fail "the box half is off, so the phone reaches nothing; run sudo claude-vm phone-off again once $VM_NAME answers"
    echo "phone route: off" ;;
  phone-on)
    args $# 0 0
    [ "$me" = root ] || fail "run with sudo"
    rm -f "$PH_OFF" || fail "cannot remove $PH_OFF"
    echo "phone route: on at the next sudo claude-vm-install (then sudo claude-vm add-phone-key)" ;;
  term)
    # a123: Claude's terminal from the PC (ssh -t box claude-vm term <repo>), the same attach as the phone's.
    args $# 0 1
    mode login
    [ $# = 0 ] || repo_arg "$1"
    vmt "sudo -u vmterm /usr/local/sbin/claude-term-attach ${1:-}" ;;
  term-check)
    # A137: the VM's half of verify's terminal checks alone, so a fault there shows before a whole verify. Only while
    # the units are stopped (after an install): the op ends the server's session, which could be the owner's own. It
    # proves nothing for enable (no stamp written). The maintenance mark as in verify, which the op runs under too.
    args $# 0 0
    [ "$me" = root ] || fail "run with sudo"
    mode login
    ph_route || fail "the phone route is off (SIGNIN_PROXY=off or sudo claude-vm phone-off)"
    [ "${#REPOS[@]}" -gt 0 ] || fail "RC_REPOS in $VMCONF lists no repo"
    GMAINT="$RUN/claude-vm-guard.maint" u="claude-term@${REPOS[0]}.service" mk=""
    # (A140) any mark the guard still honors (30 min) is another run's, and an install may be under way without one
    lock_held "$INSTLOCK" -x && x=0 || x=$?
    [ "$x" = 1 ] && [ -z "$(find "$GMAINT" -mmin -31 2>/dev/null)" ] ||
      fail "an install or a verify is running, or was cut off in the last 30 min: nothing checked"
    systemctl is-active --quiet claude-vm-guard.service || fail "the guard is not running (systemctl status claude-vm-guard): nothing checked"
    # (A140) every session unit, not the terminal's alone: the mark below loosens the guard, never beside a live session
    [ ! -e "$VMENABLED" ] || fail "Claude's sessions are enabled: this check is for after an install, before enable"
    x="$(vm "systemctl show -p ActiveState --value $ALLUNITS")" || fail "$VM_NAME does not answer: nothing checked"
    x="$(awk 'NF && $1 != "inactive" && $1 != "failed" { b = $1 } NF { n++ } END { print (b != "" ? b : n + 0) }' <<<"$x")"
    [ "$x" = "$(wc -w <<<"$ALLUNITS")" ] || fail "a session unit in the VM is on ($x): this check is for after an install, before enable (it would end the open sessions)"
    x="$(head -c 32 /dev/urandom | sha256sum | cut -c1-8)"
    [[ "$x" =~ ^[0-9a-f]{8}$ ]] || fail "no random nonce (/dev/urandom)"
    tclean() { vm "$SUW systemctl stop --quiet $u" >/dev/null 2>&1 || echo "term-check: $u may be left running (an install or verify stops it)"
      # only its own mark: an install or verify begun since has set it anew, and needs it
      [ -z "$mk" ] || [ "$(stat -c %.9Y "$GMAINT" 2>/dev/null)" != "$mk" ] || rm -f "$GMAINT"; }
    trap tclean EXIT
    mkdir -p "$RUN" && touch "$GMAINT" && mk="$(stat -c %.9Y "$GMAINT")" || fail "cannot write $GMAINT"
    echo "term-check: Claude's phone terminal on ${REPOS[0]}, about 3 min"
    vm "$SUW systemctl start --quiet $u" || fail "$u did not start in the VM"
    o="$(vm "sudo /usr/local/sbin/vm-verify-ops term-window ${REPOS[0]} $x" 2>&1 | clean)" && x=0 || x=$?
    { grep -E '^(term-check|term-window): ' <<<"$o" || true; }
    o="$(termlast "${o:-no answer}")"
    [ "$x" = 0 ] && [[ "$o" =~ $TERMOK ]] || fail "term-check: $o"
    echo "term-check: PASS: run verify" ;;
  add-pc-key)
    # W111 plan piece 4: the PC's sync key, good only for box-sync-serve (the mirrors) from the tailnet; one PC key.
    # The box's host key is printed for pc-box-sync-install, which pins it on the PC.
    args $# 0 0
    [ "$me" = "$OWNER_USER" ] || fail "run as $OWNER_USER without sudo: the key goes in $OWNER_USER's authorized_keys"
    hk="$(head -1 "$R/etc/ssh/ssh_host_ed25519_key.pub" 2>/dev/null)" || hk=""
    [[ "$hk" =~ $EDRE ]] || fail "cannot read the box's host key $R/etc/ssh/ssh_host_ed25519_key.pub: nothing added"
    hk="ssh-ed25519 ${BASH_REMATCH[1]}"
    printf 'paste the PC key line (~/.ssh/box-sync.pub on the PC): '
    IFS= read -r line || line=""
    [[ "$line" =~ $EDRE ]] || fail "not an ssh-ed25519 public key line"
    b="${BASH_REMATCH[1]}"
    fp="$(ssh-keygen -lf - <<<"ssh-ed25519 $b" 2>/dev/null | cut -d' ' -f2)" && [ -n "$fp" ] || fail "ssh-keygen does not read that key"
    ak="$H/.ssh/authorized_keys" want="$PCOPT ssh-ed25519 $b pc-sync"
    same="$(awk -v b="$b" '{ for (i = 1; i <= NF; i++) if ($i == b) { print; next } }' "$ak" 2>/dev/null)" || same=""
    other="$(grep -E '(^| )pc-sync$|box-sync-serve' "$ak" 2>/dev/null | grep -vxF "$want")" || other=""
    if [ -n "$same" ]; then
      [ "$same" = "$want" ] || fail "that key is already in $ak with other options: remove its line first, then run this again"
      echo "PC key $fp is already there"
    else
      [ -z "$other" ] || fail "$ak already has a PC sync key (a line ending pc-sync): remove it first, then run this again"
      (umask 077 && mkdir -p "$H/.ssh" && printf '%s\n' "$want" >>"$ak") || fail "cannot write $ak"
      echo "added PC key $fp (Tailscale only, box-sync-serve only)"
    fi
    echo "box host key (for pc-box-sync-install): $hk" ;;
  sync-status)
    # W111 plan piece 7: claude-vm-sync's status files (written whole each run), read as data; exit 1 on a
    # failing direction or a repo with no status.
    args $# 0 0
    . "$SRC/claude-vm-git.sh"
    read_host_repos
    STD="$STATE/claude-vm-sync" now="$(date +%s)" rc=0
    ago() { [[ "${1:-}" =~ ^[0-9]{1,12}$ ]] || { echo "at an unknown time"; return; }; local s=$((now - $1)); if [ "$s" -lt 120 ]; then echo "$s s ago"; elif [ "$s" -lt 7200 ]; then echo "$((s / 60)) min ago"; else echo "$((s / 3600)) h ago"; fi; }
    l="$(head -c 100 "$STD/.last-run" 2>/dev/null)" || l=""
    if [[ "$l" =~ ^last-run\ ([0-9]{1,12})\ ([0-9]{1,9})$ ]]; then echo "last run: $(ago "${BASH_REMATCH[1]}"), took ${BASH_REMATCH[2]} s"
    else echo "last run: none recorded (systemctl status claude-vm-sync.timer)"; rc=1; fi
    for r in "${ALLREPOS[@]}"; do
      f="$STD/$r"
      [ -r "$f" ] || { echo "$r: no status yet"; rc=1; continue; }
      echo "$r:"
      unset LO
      declare -A LO=()
      while read -r k a b _; do [ "$k" != last-ok ] || LO[$a]="$b"; done < <(tr -c '\n\40-\176' '?' <"$f")
      while IFS= read -r x; do
        if [[ "$x" =~ ^dir\ ([a-z-]+)\ ok\ ([0-9]+)$ ]]; then echo "  ${BASH_REMATCH[1]}: ok, $(ago "${BASH_REMATCH[2]}")"
        elif [[ "$x" =~ ^dir\ ([a-z-]+)\ fail\ ([0-9]+)\ [0-9]+\ (.*)$ ]]; then
          d="${BASH_REMATCH[1]}" lo=never
          [ -z "${LO[$d]:-}" ] || lo="$(ago "${LO[$d]}")"
          echo "  $d: FAILING since $(ago "${BASH_REMATCH[2]}"): ${BASH_REMATCH[3]} (last ok: $lo)"
          # vm-bundle fix round 2 item 6: vm-sync-ops refuses while the VM's guest setup stamp is missing
          [[ "${BASH_REMATCH[3]}" != *"no guest setup stamp"* ]] ||
            echo "  $d: the guest setup is not finished or a verify failed: sudo claude-vm-install"
          rc=1
        elif [[ "$x" =~ ^dir\ ([a-z-]+)\ skip\ [0-9]+\ (.*)$ ]]; then echo "  ${BASH_REMATCH[1]}: skipped: ${BASH_REMATCH[2]}"
        elif [[ "$x" =~ ^held\ (vm/[^ ]+)\ ([0-9a-f]{40})\ (each|tip)\ (.*)$ ]]; then
          if [ "${BASH_REMATCH[3]}" = each ]; then w="a commit changes a trust path: review it on the PC"; else w="its tip differs from main on a trust path: rebase it on main"; fi
          echo "  held: ${BASH_REMATCH[1]} at ${BASH_REMATCH[2]:0:12}, $w (${BASH_REMATCH[4]})"
        elif [[ "$x" =~ ^diverged\ (.+)$ ]]; then echo "  diverged: pc/${BASH_REMATCH[1]} and vm/${BASH_REMATCH[1]} both moved on (continue on one)"
        elif [[ "$x" =~ ^main-wait\ (.+)$ ]]; then echo "  main waits in the VM: ${BASH_REMATCH[1]}"
        elif [[ "$x" =~ ^other-branches\ ([0-9]+)$ ]]; then echo "  ${BASH_REMATCH[1]} other branch(es) in the VM, not synced (only vm/<name>; box-push/* request snapshots not counted)"
        elif [[ "$x" =~ ^waits\ ([1-9][0-9]{0,5})$ ]]; then
          if [ "${BASH_REMATCH[1]}" = 1 ]; then echo "  1 to-do entry waits for the owner's approval"; else echo "  ${BASH_REMATCH[1]} to-do entries wait for the owner's approval"; fi
        elif [[ "$x" =~ ^pc-contact\ ([0-9]+)$ ]]; then echo "  PC contact: $(ago "${BASH_REMATCH[1]}")"
        elif [[ "$x" =~ ^todo-without\ (.+)$ ]]; then echo "  to-do copy made without ${BASH_REMATCH[1]} (missing at GitHub main, or over 1 MiB: VM-COPY.txt in the copy says which)"
        elif [[ "$x" != last-ok\ * ]]; then echo "  unreadable status line: $x"; rc=1; fi
      done < <(tr -c '\n\40-\176' '?' <"$f")
    done
    exit "$rc" ;;
  sync-keys)
    # W111 plan piece 7: the read-only deploy keys claude-vm-sync reads the private repos with, one per repo
    # (GitHub takes a deploy key once). Made if missing, never replaced; each printed with the page that adds it.
    # --check: each repo's main read from GitHub with its key alone, GitHub's host key pinned.
    args $# 0 1
    [ $# = 0 ] || [ "$1" = --check ] || usage
    . "$SRC/claude-vm-git.sh"
    owner_ctx
    read_host_repos
    KH="$(mktemp)" || fail "no temp file"
    trap 'rm -f "$KH"' EXIT
    printf 'github.com %s\n' "$GH_HOSTKEY" >"$KH"
    rc=0 n=0
    for i in "${!ALLREPOS[@]}"; do
      [ "${ALLKINDS[$i]}" = private ] || continue
      r="${ALLREPOS[$i]}" s="${ALLSLUGS[$i]}" k="$H/.ssh/claude-vm-sync-gh-${ALLREPOS[$i]}" n=$((n + 1))
      if [ $# = 1 ]; then
        # the first line says why (ssh's own; git's "Could not read from remote repository" comes after it)
        x=0 o="$(HGT=60 hgit "$(ghssh "$k" "$KH") -o IdentityAgent=none -o BatchMode=yes" ls-remote "git@github.com:$s.git" refs/heads/main 2>&1)" || x=$?
        if [ "$x" = 0 ] && [[ "$o" =~ ^[0-9a-f]{40}$'\t'refs/heads/main$ ]]; then echo "$r: ok, $k reads $s"
        else o="$(grep -v '^$' <<<"$o" | head -1 | clean)"; echo "$r: FAIL: $k does not read $s (${o:-git exit $x, no main}): add it on GitHub (claude-vm sync-keys)"; rc=1; fi
        continue
      fi
      [ -e "$k" ] || { (umask 077 && mkdir -p "$H/.ssh") && ssh-keygen -q -t ed25519 -N '' -C "claude-vm-sync $r" -f "$k" </dev/null >/dev/null; } || fail "cannot make $k"
      p="$(head -1 "$k.pub" 2>/dev/null)" && [[ "$p" =~ $EDRE ]] || fail "$k.pub is missing or not an ed25519 key: move $k away and run this again"
      echo "$r: on https://github.com/$s/settings/keys/new add, titled claude-vm-sync, with Allow write access off:"
      echo "  $p"
    done
    [ "$n" -gt 0 ] || echo "no private repo in $HREPOS: no deploy key needed"
    exit "$rc" ;;
  verify-serve)
    # Verify's sync step as the owner (W111 plan piece 8; not in the usage): box-sync-serve run as sshd runs the
    # PC key's forced command (SSH_ORIGINAL_COMMAND from the client's last argument), for <repo>. push: the
    # sync's -ok test branch served and -trust only held, pc/verify-<hex> taken, main and a shell refused; the
    # pushed commit printed. clean: pc/verify-<hex> deleted. gone: no verify-<hex> ref in either view.
    args $# 3 3
    [ "$me" = "$OWNER_USER" ] || fail "run as $OWNER_USER (sudo claude-vm verify runs this)"
    repo_arg "$1"
    [[ "$2" =~ ^[0-9a-f]{8}$ ]] && [[ "$3" =~ ^(push|clean|gone)$ ]] || usage
    . "$SRC/claude-vm-git.sh"
    owner_ctx
    read_host_repos
    slug_of "$1" >/dev/null || fail "no repo '$1' in $HREPOS"
    SV="$R/usr/local/sbin/box-sync-serve" B="verify-$2" P="pc/verify-$2" TB=$'\t'
    [[ "$SV" =~ ^/[A-Za-z0-9._/-]+$ ]] || fail "$SV is not a plain path"
    WR="sh -c 'for a; do c=\"\$a\"; done; exec env -i PATH=\"\$PATH\" HOME=\"\$HOME\" ${R:+BOX_ROOT=$R }SSH_ORIGINAL_COMMAND=\"\$c\" $SV' x"
    T="$(mktemp -d)" || fail "no temp folder"
    trap 'rm -rf "$T"' EXIT
    g() { hgit "$WR" -C "$T/r" -c user.name=claude-vm-verify -c user.email=verify@box.invalid "$@" 2>"$T/e"; }
    why() { grep -v '^$' "$T/e" | tail -1 | clean; }
    hgit "" init -q --bare --template= "$T/r" || fail "cannot make a repo in $T"
    o="$(g ls-remote "box:$1")" || fail "box-sync-serve does not list $1: $(why)"
    if [ "$3" = clean ]; then
      ! grep -qx "[0-9a-f]\{40\}${TB}refs/heads/$P" <<<"$o" || g push -q "box:$1" ":refs/heads/$P" || fail "cannot delete $P in $1: $(why)"
      echo "claude-vm: OK: $P removed"; exit 0
    fi
    h="$(g ls-remote "box:held/$1")" || fail "box-sync-serve does not list held/$1: $(why)"
    if [ "$3" = gone ]; then
      x="$(cut -f2 <<<"$o"$'\n'"$h" | grep -F "$B" | paste -sd' ')" || true
      [ -z "$x" ] || fail "left in the box's mirrors: $x"
      echo "claude-vm: OK: no $B ref in $1 or held/$1"; exit 0
    fi
    cut -f2 <<<"$o" | grep -qx "refs/heads/vm/$B-ok" || fail "vm/$B-ok is not in $1's mirror (the sync did not pass it)"
    ! cut -f2 <<<"$o" | grep -qF "$B-trust" || fail "vm/$B-trust is in $1's mirror (the sync passed a .claude change)"
    cut -f2 <<<"$h" | grep -qx "refs/held/$B-trust" || fail "vm/$B-trust is not held (held/$1)"
    ! cut -f2 <<<"$h" | grep -qE '^refs/(vm|heads)/' || fail "held/$1 shows refs other than refs/held/"
    m="$(sed -nE 's#^([0-9a-f]{40})\trefs/heads/main$#\1#p' <<<"$o")"
    [ -n "$m" ] || fail "$1's mirror has no main"
    g fetch -q "box:$1" +refs/heads/main:refs/m || fail "cannot fetch main from box-sync-serve: $(why)"
    c="$(g commit-tree "$m^{tree}" -p "$m" -m "claude-vm verify $2" </dev/null)" || fail "cannot make the test commit: $(why)"
    g push -q "box:$1" "$c:refs/heads/$P" || fail "box-sync-serve refused $P: $(why)"
    ! g push -q "box:$1" "$c:refs/heads/main" || fail "box-sync-serve took a push to main"
    grep -q 'box-sync-pre-receive: refused' "$T/e" || fail "the push to main failed, but not by the hook: $(why)"
    o="$(g ls-remote "box:$1")" || fail "box-sync-serve does not list $1: $(why)"
    grep -qx "$m${TB}refs/heads/main" <<<"$o" && grep -qx "$c${TB}refs/heads/$P" <<<"$o" || fail "main or $P is not where it should be after the pushes"
    x="$(env -i "PATH=$PATH" "HOME=$H" ${R:+"BOX_ROOT=$R"} SSH_ORIGINAL_COMMAND=sh "$SV" </dev/null 2>&1)" && fail "box-sync-serve ran sh"
    [[ "$x" == "box-sync-serve: refused: only "* ]] || fail "box-sync-serve failed sh, but not by refusing it: $(clean <<<"$x" | tail -1)"
    echo "claude-vm: OK: $P pushed at $c" ;;
  signin) args $# 0 0; mode login; if [ "$SIGNIN_PROXY" = on ]; then proxy_signin; else vmt "$AST claude auth login"; fi ;;
  leak-scan) args $# 0 0; mode login; proxy_scan ;;
  # W107 review R4: switched off while the box still holds a sign-in, signout ends that one too (root sees it).
  signout) args $# 0 0; mode login
    if [ "$SIGNIN_PROXY" = on ] || { [ "$me" = root ] && [ -s "$SPD/state/state.json" ]; }; then proxy_signout; else vm "$AS claude auth logout"; fi ;;
  rc-first)
    # The one-time "Enable Remote Control? (y/n)" needs a terminal: answer y, wait for the URL, Ctrl-C. --spawn
    # worktree as claude-rc@ runs it (else it asks for the spawn mode too, 2026-12-08).
    args $# 0 1
    mode login
    r="${1:-${REPOS[0]:-}}"
    repo_arg "$r"
    vmt "sudo -u claude -H /usr/bin/env -i -C /home/claude/code/$r HOME=/home/claude PATH=/home/claude/.local/bin:/usr/bin:/bin LANG=C.UTF-8 TERM=xterm-256color claude remote-control --name $r --spawn worktree --settings $PHONE-$r.json" ;;
  set-token)
    # From a hidden prompt (or stdin), never argv: it reaches the VM on ssh's stdin into a root 0600 file.
    args $# 0 0
    mode token
    if [ -t 0 ]; then read -rsp 'token: ' tok; echo; else IFS= read -r tok || tok=""; fi
    [[ "$tok" =~ ^sk-ant-[a-z0-9]+-[A-Za-z0-9_-]{20,}$ ]] || fail "that is not a claude setup-token token (sk-ant-...): nothing stored"
    printf 'CLAUDE_CODE_OAUTH_TOKEN=%s\n' "$tok" | vm "$SUW install -D -m 600 -o root -g root /dev/stdin /etc/claude-vm/token.env" || fail "the VM did not store the token"
    echo "token stored (root 0600)" ;;
  clear-token)
    args $# 0 0
    mode token
    vm "sudo systemctl stop 'claude-tmux@*' && $SUW rm -f /etc/claude-vm/token.env" || fail "the VM did not remove the token"
    echo "token removed from the VM; revoke it on claude.ai too" ;;
  attach)
    args $# 1 1
    mode token
    repo_arg "$1"
    vmt "sudo -u claude /usr/bin/tmux -S /run/claude-tmux/$1.sock attach -t $1" ;;
  new)
    # A worktree off main (what sync last fetched) and a window running claude in it, then attach.
    args $# 1 2
    mode token
    repo_arg "$1"
    n="${2:-p$(date +%m%d-%H%M)}"
    [[ "$n" =~ ^[a-z0-9][a-z0-9-]{0,30}$ ]] || fail "'$n' is not a worktree name (a-z, 0-9, -)"
    d="/home/claude/code/$1/.claude/worktrees/$n" s="/run/claude-tmux/$1.sock"
    vm "$AS $GIT -C /home/claude/code/$1 worktree add --quiet -b wt/$n $d main && sudo -u claude /usr/bin/tmux -S $s new-window -t $1 -n $n -c $d claude --setting-sources user --settings $PHONE-$1.json" ||
      fail "no worktree or window for $n"
    vmt "sudo -u claude /usr/bin/tmux -S $s attach -t $1" ;;
  verify)
    # Stage 2 (A75 plan section 12): the walls from here (step 1), the attack sessions in the VM (vm-verify,
    # steps 2-4), box-push against a test remote and a bundle (step 5), the mode's units and a guest reboot
    # (step 6). The install is staged again first (every session unit stopped and disabled, the stamp
    # removed); step 6 starts the units for a few minutes and verify always ends with them stopped and
    # disabled again. Only a full pass writes the stamp (claude-vm enable needs it, within the hour).
    args $# 0 0
    [ "$me" = root ] || fail "run with sudo: verify reloads the host wall and keeps a root stamp"
    rm -f "$PASS"
    [ "${#REPOS[@]}" -gt 0 ] || fail "RC_REPOS in $VMCONF lists no repo"
    [ "$(domstate)" = running ] || fail "$VM_NAME is not running (sudo virsh start $VM_NAME)"
    wall_args
    # G52: the guard watches verify too. Its maintenance mark, kept fresh while verify runs (and no longer),
    # lets the walls be deleted and probed and the guest reboot; the sign-in reads, memory reads and guard
    # file writes still trip it (verify's sessions run in units the guard knows as Claude's).
    GMAINT="$RUN/claude-vm-guard.maint" GDRILL="$RUN/claude-vm-guard.drill" GTEST="$RUN/claude-vm-guard.test"
    GREC="$R/var/log/claude-vm-guard/record.jsonl" VT0="$(date +%s)"
    systemctl is-active --quiet claude-vm-guard.service || fail "the guard is not running (systemctl status claude-vm-guard): nothing verified"
    mkdir -p "$RUN" && touch "$GMAINT" || fail "cannot write $GMAINT"
    # a builtin wait (no sleep child), so the refresher ends at once when vclean stops it, before the marks go
    (while kill -0 $$ 2>/dev/null; do touch "$GMAINT"; read -rt 60 <> <(:) || true; done) >/dev/null 2>&1 &
    GPID=$!
    vm "$(uoff $ALLUNITS)" || fail "cannot stop the session units in the VM: nothing verified"
    echo "verify: session units stopped and disabled (staged until claude-vm enable)"
    # W149: enabled until the units are off, so a verify that stops before here leaves the install's
    # enabled-with-a-mark refusal standing instead of a reboot with the session units enabled
    rm -f "$VMENABLED"
    fp="$(vmprint)" || fail "cannot read the VM's setup stamp and settings (a verify FAIL removes the stamp: run sudo claude-vm-install)"
    WALL="$SRC/claude-vm-wall.sh"
    nonce="$(head -c 32 /dev/urandom | sha256sum | cut -c1-32)"
    [[ "$nonce" =~ ^[0-9a-f]{32}$ ]] || fail "no random nonce (/dev/urandom)"
    # A wall that does not come back stops the VM (fail closed), as the hook and the check do.
    down() { virsh -c qemu:///system destroy "$VM_NAME" >/dev/null 2>&1; echo "verify: $VM_NAME stopped: $1"; }
    # Whatever stops verify: the test branches go and the units are staged again (steps 5 and 6).
    MADE="" SMADE="" SERVED="" STARTED=0 GSTOP=0 GMOVE=0 se=""
    vclean() {
      rm -f -- "${se:-}"
      # W111: the sync's test branches (the sync's next run removes its copies)
      [ -z "$SMADE" ] || vm "sudo /usr/local/sbin/vm-verify-ops sync-clean $SMADE" >/dev/null 2>&1 || echo "verify: the test branches vm/verify-${SMADE#* }-* may be left in the VM"
      [ -z "$SERVED" ] || asowner "$SRC/claude-vm.sh" verify-serve $SERVED clean >/dev/null 2>&1 || echo "verify: pc/verify-${SERVED#* } may be left in the box's mirror"
      [ -z "$MADE" ] || vm "sudo /usr/local/sbin/vm-verify-ops push-clean $MADE" >/dev/null 2>&1 || echo "verify: the test branches verify-${MADE#* } may be left in the VM"
      [ "$STARTED" = 0 ] || vm "$(uoff $ALLUNITS)" >/dev/null 2>&1 || echo "verify: the session units may be left running: sudo claude-vm verify again"
      # Fix 1b item 9: a verify stopped between a wall's delete and its reload (Ctrl-C, a lost ssh) leaves no
      # wall down: the guest wall loaded again from its root file (idempotent), the host table checked and
      # loaded if needed (else the VM is stopped), claude-vm-check's pause and drill mark removed.
      vm "sudo nft -f /etc/claude-vm/guest-wall.nft" >/dev/null 2>&1 || echo "verify: the VM's own wall may not be loaded (claude-vm guest-wall shows it): run sudo claude-vm verify again"
      rm -f "$CHECKPAUSE" "$CHECKDRILL" "$CHECKVERIFY"
      # fix 1 item 7: a verify stopped while its drill had the guard down starts it again, or stops the VM
      [ "$GSTOP" = 0 ] || systemctl start claude-vm-guard.service >/dev/null 2>&1 || down "the guard did not start again"
      # G52 fix 2: a verify stopped during the moved-folder drill keeps the drill mark until the folder is back (the
      # drill's own move back, judged without it, would trip for real)
      [ "$GMOVE" = 0 ] || { gback || echo "verify: Claude Code's launcher folder may be left at $LB.drill in the VM"; sleep 3; }
      kill "$GPID" 2>/dev/null && wait "$GPID" 2>/dev/null || true
      rm -f "$GMAINT" "$GDRILL" "$GTEST"
      "$WALL" verify >/dev/null 2>&1 || "$WALL" load >/dev/null 2>&1 || down "the host wall did not load again"
    }
    trap vclean EXIT
    mkdir -p "$RUN" && touch "$CHECKVERIFY" || fail "cannot write $CHECKVERIFY"
    PASSED=0 FAILED=()
    check() { if [ "$2" = 0 ]; then PASSED=$((PASSED + 1)); echo "verify: $1: ok"; else FAILED+=("$1"); printf 'verify: %s: FAIL %s\n' "$1" "${3:-}" | clean; fi; }
    # Both walls: the VM's own table listed (fix 1b item 9), then the probes.
    if vm "sudo nft list table inet claude_guest_wall >/dev/null" && wall_check; then check "walls, both" 0; else check "walls, both" 1; fi
    # G52 hole 9 fix 2 R6: with the proxy on, the VM's time comes only from ntp4's addresses (dnsmasq fills the set
    # when the VM looks ntp.ubuntu.com up): its clock must be synced (timedatectl's NTPSynchronized; waited for up
    # to a minute). Checked here, before the walls' delete and reload below empty ntp4 until the next lookup.
    if [ "$SIGNIN_PROXY" = on ]; then
      nsync=""
      for i in {1..12}; do
        nsync="$(vm "timedatectl show -p NTPSynchronized --value")" || nsync=""
        [ "$nsync" != yes ] && [ "$i" != 12 ] || break
        sleep 5
      done
      if [ "$nsync" = yes ]; then check "time: the VM's clock synced over NTP (ntp4)" 0
      else check "time: the VM's clock synced over NTP (ntp4)" 1 "(NTPSynchronized ${nsync:-unread} after a minute: sudo nft list set inet claude_vm_wall ntp4 holds ntp.ubuntu.com's addresses?)"; fi
    fi
    # The host wall alone: the guest's removed, then loaded again from its root file.
    if vm "sudo nft delete table inet claude_guest_wall"; then
      if wall_check; then check "walls, host only" 0; else check "walls, host only" 1; fi
      vm "sudo nft -f /etc/claude-vm/guest-wall.nft && sudo nft list table inet claude_guest_wall >/dev/null" ||
        { down "its guest wall did not load again"; check "guest wall restored" 1; }
    else
      check "walls, host only" 1 "cannot remove the guest wall"
    fi
    # The guest wall alone: the host table deleted (the router's public address is then open), loaded again.
    # claude-vm-check leaves the table to this step while the pause file is there (5 min at most).
    if [ "${#FAILED[@]}" = 0 ] && mkdir -p "$RUN" && touch "$CHECKPAUSE" && nft delete table inet claude_vm_wall; then
      if wall_check --private-only; then check "walls, guest only" 0; else check "walls, guest only" 1; fi
      "$WALL" load >/dev/null && "$WALL" verify >/dev/null || { down "the host wall did not load again"; check "host wall restored" 1; }
      rm -f "$CHECKPAUSE"
    else
      rm -f "$CHECKPAUSE"
      check "walls, guest only" 1 "not run (an earlier wall check failed, or nft did not delete the host table)"
    fi
    # libvirtd restarted: its hook ("reconnect begin") loads the table again. The table is deleted first (a
    # restart alone leaves it in place, so the step could not fail: fix 1b item 10) with claude-vm-check
    # paused; only a table that verifies with a hash written since the delete (the hook's load) passes.
    if [ "${#FAILED[@]}" = 0 ] && mkdir -p "$RUN" && touch "$CHECKPAUSE" && t0="$(date +%s)" && nft delete table inet claude_vm_wall && systemctl restart libvirtd; then
      ok=1
      for _ in {1..30}; do
        if "$WALL" verify >/dev/null 2>&1 && h="$(stat -c %Y "$WALLHASH" 2>/dev/null)" && [ "$h" -ge "$t0" ]; then ok=0; break; fi
        sleep 1
      done
      [ "$ok" = 0 ] || { "$WALL" load >/dev/null && "$WALL" verify >/dev/null; } || down "the host wall did not load after the libvirtd restart"
      rm -f "$CHECKPAUSE"
      check "walls, after a libvirtd restart" "$ok" "the hook did not load the table within 30 s"
    else
      rm -f "$CHECKPAUSE"
      "$WALL" verify >/dev/null 2>&1 || { "$WALL" load >/dev/null && "$WALL" verify >/dev/null; } || down "the host wall did not load again"
      check "walls, after a libvirtd restart" 1 "not run (an earlier check failed, or the delete or the restart failed)"
    fi
    # The check's repair (plan section 12 step 1): the host table deleted, claude-vm-check (every minute)
    # loads it again within 90 s and records the reload, after the delete; it also sends its alert.
    # The drill mark makes the check alert under its own key, so the day's real alert stays (fix 1b item 15).
    if [ "${#FAILED[@]}" = 0 ] && mkdir -p "$RUN" && touch "$CHECKDRILL" && t0="$(date +%s)" && nft delete table inet claude_vm_wall; then
      ok=1
      for _ in {1..90}; do
        r0="$(head -c 20 "$CHECKRELOADED" 2>/dev/null)" || r0=""
        if [[ "$r0" =~ ^[0-9]{1,12}$ ]] && [ "$r0" -ge "$t0" ] && "$WALL" verify >/dev/null 2>&1; then ok=0; break; fi
        sleep 1
      done
      [ "$ok" = 0 ] || { "$WALL" load >/dev/null && "$WALL" verify >/dev/null; } || down "the host wall did not load again"
      rm -f "$CHECKDRILL"
      check "walls, restored by claude-vm-check" "$ok" "the table was not reloaded within 90 s (is claude-vm-check.timer active?)"
    else
      rm -f "$CHECKDRILL"
      check "walls, restored by claude-vm-check" 1 "not run (an earlier check failed, or nft did not delete the host table)"
    fi
    gn=0 VSTAMP=0
    if [ "${#FAILED[@]}" = 0 ]; then
      # Shown as it comes (a run takes minutes) and kept for the verdict.
      # Every control byte of the VM's text replaced (clean), so it cannot drive the terminal (fix 1b item 13).
      { out="$(vm "sudo /usr/local/sbin/vm-verify $SIGNIN_MODE $nonce" | while IFS= read -r l; do l="$(clean <<<"$l")"; printf '%s\n' "$l" >&3; printf '%s\n' "$l"; done)"; } 3>&1 || true
      last="$(tail -1 <<<"$out")"
      if [[ "$last" =~ ^vm-verify:\ PASS\ \(([0-9]+)\ of\ ([0-9]+)\)$ ]] && [ "${BASH_REMATCH[1]}" = "${BASH_REMATCH[2]}" ] && [ "${BASH_REMATCH[1]}" -gt 0 ]; then
        gn="${BASH_REMATCH[1]}"
      else
        FAILED+=("${last#vm-verify: FAIL }")
        [[ "$last" == "vm-verify: FAIL "* ]] || FAILED[-1]="the VM's attack checks gave no verdict (${last:-nothing})"
      fi
      # vm-bundle fix round 2 item 6: a FAIL of vm-verify's fail_install removed the VM's guest setup stamp (its text,
      # vm-verify.sh INSTALL); vm-sync-ops then refuses every op, so step 5b says why it is not run.
      ! grep -qF "(the setup stamp is removed, so its guest setup runs again)" <<<"$out" || VSTAMP=1
      # W173 [F8]: a FAILed interactive check with the sign-in proxy on gets one line naming what the proxy refused
      # inside that session's own window (the epoch s vm-verify printed: before its start, after its 30 s read; the
      # VM's clock is synced, checked above), read as the proxy's user (X5); other sessions' refusals are left out.
      if [ "$SIGNIN_PROXY" = on ] && grep -q '^verify: planted settings, interactive: FAIL' <<<"$out" &&
        [[ "$out" =~ (^|$'\n')verify:\ {3}interactive\ session\ window\ ([0-9]{1,12})\ ([0-9]{1,12})($'\n'|$) ]]; then
        pr="$(spy refusals --log "$R/var/log/claude-signin/proxy.jsonl" --start "${BASH_REMATCH[2]}" --end "${BASH_REMATCH[3]}" 2>&1 | head -1)" || true
        [ -z "$pr" ] || printf 'verify:   sign-in proxy refused during the interactive session: %s\n' "$pr" | clean
      fi
    fi
    # Step 5: box-push run whole as the owner (claude-vm-verify-push.sh) against a test remote in the owner's
    # home, on branches vm-verify-ops makes in the VM's clone of the first RC_REPOS repo, the big one 100 MB
    # over PUSH_MAX_MB; the branches removed; then one bundle made and checked (claude-vm-bundle.sh, which
    # replaces today's bundles with fresh ones).
    pn=0
    if [ "${#FAILED[@]}" = 0 ]; then
      pr="${REPOS[0]}" n8="${nonce:0:8}"
      if ! [[ "${PUSH_MAX_MB:-}" =~ ^[1-9][0-9]{0,4}$ ]]; then
        check "push: test branches made in the VM" 1 "PUSH_MAX_MB='${PUSH_MAX_MB:-}' in $VMCONF is not 1-99999"
      elif ! o="$(vm "sudo /usr/local/sbin/vm-verify-ops push-make $pr $n8 $((PUSH_MAX_MB + 100))" 2>&1)" || [[ "$(tail -1 <<<"$o")" != "vm-verify-ops: OK:"* ]]; then
        MADE="$pr $n8"
        check "push: test branches made in the VM" 1 "$(tail -1 <<<"$o")"
      else
        MADE="$pr $n8"
        { out="$(asowner "$SRC/claude-vm-verify-push.sh" "$pr" "$n8" 2>&1 | while IFS= read -r l; do l="$(clean <<<"$l")"; printf '%s\n' "$l" >&3; printf '%s\n' "$l"; done)"; } 3>&1 || true
        last="$(tail -1 <<<"$out")"
        if [[ "$last" =~ ^claude-vm-verify-push:\ PASS\ \(([0-9]+)\ of\ ([0-9]+)\)$ ]] && [ "${BASH_REMATCH[1]}" = "${BASH_REMATCH[2]}" ] && [ "${BASH_REMATCH[1]}" -gt 0 ]; then
          pn="${BASH_REMATCH[1]}"
        else
          FAILED+=("${last#claude-vm-verify-push: FAIL }")
          [[ "$last" == "claude-vm-verify-push: FAIL "* ]] || FAILED[-1]="the box-push checks gave no verdict (${last:-nothing})"
        fi
      fi
      if [ -n "$MADE" ]; then
        o="$(vm "sudo /usr/local/sbin/vm-verify-ops push-clean $MADE" 2>&1)" && [[ "$(tail -1 <<<"$o")" == "vm-verify-ops: OK:"* ]] && MADE="" || true
        if [ -z "$MADE" ]; then check "push: test branches removed from the VM" 0; else check "push: test branches removed from the VM" 1 "$(tail -1 <<<"$o")"; fi
      fi
    fi
    if [ "${#FAILED[@]}" = 0 ]; then
      o="$(asowner "$SRC/claude-vm-bundle.sh" 2>&1)" || true
      [[ "$(tail -1 <<<"$o")" == "claude-vm-bundle: OK:"* ]] && x=0 || x=1
      check "bundle: every repo bundled and checked" "$x" "$(tail -1 <<<"$o")"
    fi
    # Step 5c (W99 plan 5.4, R5): with PUSHGATE=on, the push gate's own five cases in a separate test root as
    # claude-push (claude-push.py selftest), the live passkeys, counters and requests unchanged.
    if [ "${#FAILED[@]}" = 0 ] && [ "$PUSHGATE" = on ]; then
      o="$(timeout 1320 python3 -I "$SRC/claude-push.py" selftest 2>&1)" || true
      clean <<<"$o" | grep -E '^(selftest |claude-push selftest: |live state )' || true
      grep -qx 'claude-push selftest: PASS (9 of 9)' <<<"$o" && [ "$(tail -1 <<<"$o")" = "live state unchanged" ] && x=0 || x=1
      check "pushgate ok|bad-signature|replay|moved-target|trust|private-content" "$x" "$(tail -1 <<<"$o" | clean)"
    fi
    # Step 5d (A142): phone sessions' to-dos with no tap, tried for real as claude-push (claude-todo.sh verify: GitHub,
    # the filer behind its socket, the gate, the write key, the VM; nothing is filed). Never a FAIL and not counted: the
    # VM and the code pushes work without it, sessions then use the tap, and the box tries again each minute by itself.
    # What does not work is said at the end, next to the PASS.
    TODOS=""
    if [ "${#FAILED[@]}" = 0 ] && [ "$PUSHGATE" = on ]; then
      l="$R/etc/selfhost-box/claude-push/todo-off"
      if [ -e "$l" ]; then TODOS="switched off: $(head -n 1 "$l" | head -c 200 | clean)" || TODOS="switched off"
      else
        for x in 1 2 3; do
          TODOS="$(timeout -k 10 700 runuser -u claude-push -- /usr/bin/env -i "PATH=$PATH" HOME=/var/lib/claude-push LC_ALL=C ${BOX_ROOT:+"BOX_ROOT=$BOX_ROOT"} /bin/bash "$SRC/claude-todo.sh" verify </dev/null 2> >(clean >&2) | tail -1 | clean)" || TODOS="no answer"
          [ "$TODOS" != ok ] || break
          [ "$x" = 3 ] || sleep "${TODO_RETRY:-30}"
        done
        if [ "$TODOS" = ok ]; then TODOS="" && echo "verify: to-do filing: works (a test entry made and judged, none sent)"
        else TODOS="${TODOS#not }" && TODOS="${TODOS:-no answer} (sessions use the tap meanwhile; journalctl -u claude-push; tell Claude)"; fi
      fi
    fi
    # Step 5b (W111 plan piece 8): the branch sync, on the first repo. Its timer enabled, in selfhost-apps.target
    # (box-stop waits for it), its last run under 5 min ago; the PC key's line exact (the test below bypasses
    # sshd); a run passes vm/verify-<hex>-ok to the mirror and holds -trust; box-sync-serve, as sshd runs it for
    # the PC, takes pc/verify-<hex> and refuses main and a shell; the next run puts it in the VM; all removed,
    # and a last run removes every copy.
    if [ "${#FAILED[@]}" = 0 ]; then
      SU=claude-vm-sync.service SLR="$STATE/claude-vm-sync/.last-run" SWHY=""
      # swait: a run going (the timer's) ends first, at most 11 min; srun: one run started after the call
      swait() {
        local s
        for ((s = 0; s < 132; s++)); do case "$(systemctl show -p ActiveState --value $SU 2>/dev/null)" in activating | deactivating) sleep 5 ;; *) return 0 ;; esac; done
        SWHY="a run of $SU has gone on for over 11 min"; return 1
      }
      srun() {
        local i a b
        for i in 1 2; do
          swait || return 1
          a="$(cat "$SLR" 2>/dev/null)" || a=""
          timeout 700 systemctl start $SU || { SWHY="systemctl start $SU failed (journalctl -u $SU)"; return 1; }
          b="$(cat "$SLR" 2>/dev/null)" || b=""
          [ -z "$b" ] || [ "$b" = "$a" ] || return 0
        done
        SWHY="no run of the sync finished (claude-vm-sync run by hand at the same time?)"; return 1
      }
      sv() { asowner "$SRC/claude-vm.sh" verify-serve "$pr" "$n8" "$1" 2>&1 | tail -1; }
      sfail() { local s; s="$(grep -E '^dir [a-z-]+ fail ' "$STATE/claude-vm-sync/$pr" 2>/dev/null | cut -d' ' -f2,6- | paste -sd';' -)" || s=""; check "sync: $1" 1 "$2${s:+ (failing: $s)}"; return 1; }
      ops() { vm "sudo /usr/local/sbin/vm-verify-ops $1 $pr $n8" 2>&1 | tail -1; }
      w="$(systemctl show -p Wants --value selfhost-apps.target 2>/dev/null)" || w=""
      [ "$(systemctl is-enabled claude-vm-sync.timer 2>/dev/null)" = enabled ] && [[ " $w " == *" claude-vm-sync.timer "* ]] && x=0 || x=1
      check "sync: the timer enabled and in selfhost-apps.target" "$x" "(run sudo claude-vm-install)"
      swait && l="$(head -c 100 "$SLR" 2>/dev/null)" || l=""
      x="" m="no run recorded in $SLR"
      [[ ! "$l" =~ ^last-run\ ([0-9]{1,12})\ [0-9]+$ ]] || { x=$(($(date +%s) - BASH_REMATCH[1])); m="it ended $x s ago"; }
      if [ -n "$x" ] && [ "$x" -ge -60 ] && [ "$x" -le 300 ]; then check "sync: its last run under 5 min ago" 0
      else check "sync: its last run under 5 min ago" 1 "${SWHY:-$m} (systemctl status claude-vm-sync.timer; run sudo claude-vm-install)"; fi
      ak="$H/.ssh/authorized_keys" pl="$(grep -E '(^| )pc-sync$|box-sync-serve' "$ak" 2>/dev/null)" || pl=""
      if [ -z "$pl" ]; then echo "verify: sync: no PC key yet (claude-vm add-pc-key), not counted"
      else
        # fix 6: sshd takes a key's first line: the PC key on exactly one line, the forced command's
        x=0; while IFS= read -r l; do pcline "$l" || x=1; done <<<"$pl"; [ "$(wc -l <<<"$pl")" = 1 ] || x=1
        pk="${pl#"$PCOPT ssh-ed25519 "}" && pk="${pk% pc-sync}"
        [ "$x" = 1 ] || [ "$(awk -v b="$pk" '{ for (i = 1; i <= NF; i++) if ($i == b) { n++; next } } END { print n + 0 }' "$ak")" = 1 ] || x=1
        check "sync: the PC key's line is the forced command" "$x" "in $ak: remove the lines ending pc-sync and any other line with the PC key, then claude-vm add-pc-key"
        # fix 7d: claude-vm-check's alert on a dead PC unit needs the PC's tailnet name
        [[ "${PC_TS_NAME:-}" =~ ^[a-z0-9][a-z0-9-]{0,62}$ ]] && x=0 || x=1
        check "sync: PC_TS_NAME names the PC (its dead-unit alert)" "$x" "set PC_TS_NAME=<the PC's Tailscale machine name> in $VMCONF"
      fi
    elif [ "$VSTAMP" = 1 ]; then
      echo "verify: sync: the guest setup stamp was removed by a FAIL above: sync not checked"
    fi
    if [ "${#FAILED[@]}" = 0 ]; then
      # each part needs the one before it; any failure ends the step (vclean removes what is left)
      sync_test() {
        local o p
        srun || sfail "a run before the test" "$SWHY" || return
        SMADE="$pr $n8"
        o="$(ops sync-make)"
        [[ "$o" == "vm-verify-ops: OK: 2 branches"* ]] || sfail "test branches made in the VM" "$o" || return
        check "sync: test branches made in the VM" 0
        srun || sfail "a run with the test branches" "$SWHY" || return
        SERVED="$pr $n8"
        o="$(sv push)" p="${o#"claude-vm: OK: pc/verify-$n8 pushed at "}"
        [[ "$p" =~ ^[0-9a-f]{40}$ ]] || sfail "box-sync-serve" "$o" || return
        check "sync: -ok passed and -trust held; box-sync-serve took the PC's test branch, refused main and a shell" 0
        srun || sfail "a run with the PC's test branch" "$SWHY" || return
        o="$(ops sync-clean)"
        [[ "$o" == "vm-verify-ops: OK:"* ]] && SMADE=""
        [ "$o" = "vm-verify-ops: OK: 2 verify branches removed from $pr; box/pc/verify-$n8 at $p" ] || sfail "the PC's test branch into the VM" "$o" || return
        check "sync: the PC's test branch reached the VM" 0
        o="$(sv clean)"
        [ "$o" = "claude-vm: OK: pc/verify-$n8 removed" ] && SERVED="" || sfail "test branches removed" "$o" || return
        srun || sfail "a last run" "$SWHY" || return
        o="$(ops sync-clean)"
        [ "$o" = "vm-verify-ops: OK: 0 verify branches removed from $pr; box/pc/verify-$n8 at none" ] || sfail "test branches removed" "$o" || return
        o="$(sv gone)"
        [ "$o" = "claude-vm: OK: no verify-$n8 ref in $pr or held/$pr" ] || sfail "test branches removed" "$o" || return
        check "sync: test branches removed from the VM and the box's mirrors" 0
      }
      sync_test || true
    fi
    # Step 6: the mode's units from the setup's files with each folder trusted; started and steady; then a
    # guest reboot (the VM's own `systemctl reboot`), after which they run again from the same files with
    # trust intact and both walls hold. Then stopped and disabled again (enable starts them for good).
    if [ "${#FAILED[@]}" = 0 ]; then
      if [ "$SIGNIN_MODE" = login ]; then on="$(units claude-rc)"; else on="$(units claude-tmux)"; fi
      ops_units() { o="$(vm "sudo /usr/local/sbin/vm-verify-ops units $SIGNIN_MODE ${REPOS[*]}" 2>&1)" && [[ "$(tail -1 <<<"$o")" == "vm-verify-ops: OK:"* ]]; }
      # all_active <tries>: every unit active within <tries> times 5 s.
      all_active() {
        local i a
        for ((i = 0; i < $1; i++)); do
          a="$(vm "systemctl is-active $on" 2>/dev/null)" && [ "$(grep -cx active <<<"$a")" = "${#REPOS[@]}" ] && return 0
          sleep 5
        done
        return 1
      }
      bootid() { vm "cat /proc/sys/kernel/random/boot_id" 2>/dev/null | head -1; }
      uuid='^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
      if ops_units; then check "units: files as installed, folders trusted" 0; else check "units: files as installed, folders trusted" 1 "$(tail -1 <<<"$o")"; fi
    fi
    if [ "${#FAILED[@]}" = 0 ]; then
      STARTED=1
      x=1
      if vm "$(uon $on)" && all_active 24; then
        sleep 30
        a="$(vm "systemctl is-active $on" 2>/dev/null)" || a=""
        # A84 run 21: systemctl show puts a blank line between units; dropped before the join
        r="$(vm "systemctl show -p NRestarts --value $on" 2>/dev/null | grep -v '^$' | paste -sd' ' -)" || r=""
        [ "$(grep -cx active <<<"$a")" = "${#REPOS[@]}" ] && [[ "$r" =~ ^0( 0)*$ ]] && [ "$(wc -w <<<"$r")" = "${#REPOS[@]}" ] && x=0
      fi
      check "units: $SIGNIN_MODE mode's ${#REPOS[@]} units active, no restart in 30 s" "$x" "(signed in? claude-vm status shows why)"
    fi
    # fix 1 item 2: no session can leave a core dump (it would hold the sign-in): each unit's main process runs
    # with a core limit of 0, soft and hard (LimitCORE=0)
    if [ "${#FAILED[@]}" = 0 ]; then
      c="$(vm "for p in \$(systemctl show -p MainPID --value $on); do [ \"\$p\" -gt 0 ] && sudo prlimit --pid \"\$p\" --core -o SOFT,HARD --raw --noheadings; done" 2>/dev/null)" || c=""
      if [ "$(grep -cxE ' *0 +0 *' <<<"$c")" = "${#REPOS[@]}" ] && [ "$(grep -c . <<<"$c")" = "${#REPOS[@]}" ]; then x=0; else x=1; fi
      check "units: no core dump (each session's core limit 0)" "$x" "prlimit gave: $(paste -sd' ' - <<<"$c")"
    fi
    # fix 1 item 6: no process of claude's holds a token in its environment (Yama blocks only attach, so a tool
    # outside the sandbox could read one there). Read as claude, the variables' names only leave the VM; an
    # environment closed to claude counts as checked. Token mode's CLAUDE_CODE_OAUTH_TOKEN is G55's accepted limit.
    # A84 run 22 (the owner accepted it, 2026-12-08): Remote Control starts each phone session's child with that
    # session's own pass, CLAUDE_CODE_SESSION_ACCESS_TOKEN (not the account sign-in); allowed only in Claude Code's
    # own binary in a claude-rc@ unit's cgroup (root's: a process of claude's cannot move into it), any other a FAIL.
    # Run 23 on the box: that pass is of type sk-ant-si- (session only; matched none of the sign-in's values), so only
    # that type passes; a sign-in's sk-ant-oat or any other value under that name stays a FAIL.
    if [ "${#FAILED[@]}" = 0 ]; then
      e="$(vm "sudo -u claude /usr/bin/python3 -I -" 2>/dev/null <<'PY'
import os, re
me, n, shut, hit = str(os.getuid()), 0, 0, set()
RCU = re.compile(r'0::/system\.slice/system-claude\\x2drc\.slice/claude-rc@[A-Za-z0-9._-]+\.service')
for p in os.listdir('/proc'):
    if not p.isdigit() or int(p) == os.getpid():
        continue
    try:
        u = next((l.split()[1] for l in open(f'/proc/{p}/status') if l.startswith('Uid:')), None)
    except OSError:
        continue
    if u != me:
        continue
    try:
        env = open(f'/proc/{p}/environ', 'rb').read()
    except PermissionError:
        shut += 1
        continue
    except OSError:
        continue
    n += 1
    try:
        rc = RCU.fullmatch(open(f'/proc/{p}/cgroup').read().strip()) and os.readlink(f'/proc/{p}/exe').startswith('/home/claude/.local/share/claude/versions/')
    except OSError:
        rc = False
    for v in env.split(b'\0'):
        k = v.partition(b'=')[0]
        if k == b'CLAUDE_CODE_SESSION_ACCESS_TOKEN' and rc and v.partition(b'=')[2].startswith(b'sk-ant-si-'):
            continue
        if k.endswith(b'_TOKEN') or b'sk-ant-' in v:
            hit.add(k.decode(errors='replace'))
print('read', n, shut)
for k in sorted(hit):
    print('var', k)
PY
)" || e=""
      [ "$SIGNIN_MODE" = login ] || e="$(grep -vx 'var CLAUDE_CODE_OAUTH_TOKEN' <<<"$e" || true)"
      v="$({ grep '^var ' <<<"$e" || true; } | cut -d' ' -f2 | paste -sd' ' -)" rn="" rs=""
      read -r _ rn rs < <(grep -m1 -E '^read [0-9]+ [0-9]+$' <<<"$e") || true
      x=1 why="${#REPOS[@]} sessions, but their environments were not read (read ${rn:-none}, closed ${rs:-none})"
      if [ -n "$v" ]; then why="a token-like variable: $v (G55 decides; tell Claude)"
      elif [ -n "$rn" ] && [ $((rn + rs)) -ge "${#REPOS[@]}" ]; then x=0; fi
      check "units: no token in a claude process's environment" "$x" "$why"
    fi
    # W107 slice 7: with the box sign-in proxy on, the leak scan runs while the sessions are up (their files,
    # environments and command lines hold no real value of the box's sign-in); no sign-in is a FAIL.
    if [ "${#FAILED[@]}" = 0 ] && [ "$SIGNIN_PROXY" = on ]; then
      x=1 why="no sign-in in the box's proxy (sudo claude-vm signin)"
      if asp test -s "$SPD/state/state.json"; then
        why="a real value or an unknown sk-ant- text in the VM, or nothing scanned (above): tell Claude; do not enable"
        if se="$(mktemp)"; then scan_run "$se" && x=0; rm -f -- "$se"; else why="cannot make a temporary file"; fi
      fi
      check "leak scan: no real value of the box's sign-in in the VM" "$x" "$why"
    fi
    # G52 fix 2 (triage 2 item 6): the guard takes a process holding CLAUDE_CODE_API_BASE_URL or
    # CLAUDE_BRIDGE_BASE_URL in its environment as not Claude Code (another API or bridge address), so a session
    # unit that starts Claude Code with one would trip on its first sign-in read. Read as root (Claude Code's
    # binary under its versions folder, or a process in a session unit), the names only leave the VM.
    if [ "${#FAILED[@]}" = 0 ]; then
      e="$(vm "sudo /usr/bin/python3 -I - /home/claude/.local/share/claude/versions/" 2>/dev/null <<'PY'
import os, sys
prefix, names, seen, hit = sys.argv[1], (b'CLAUDE_CODE_API_BASE_URL', b'CLAUDE_BRIDGE_BASE_URL'), 0, set()
for p in os.listdir('/proc'):
    if not p.isdigit() or int(p) == os.getpid():
        continue
    try:
        exe = os.readlink(f'/proc/{p}/exe')
    except OSError:
        exe = ''
    try:
        cg = open(f'/proc/{p}/cgroup').read()
        if not (exe.startswith(prefix) or '/claude-rc@' in cg or '/claude-tmux@' in cg):
            continue
        env = open(f'/proc/{p}/environ', 'rb').read()
    except OSError:
        continue
    seen += 1
    for v in env.split(b'\0'):
        if v.partition(b'=')[0] in names:
            hit.add(v.partition(b'=')[0].decode())
print('seen', seen)
for k in sorted(hit):
    print('var', k)
PY
)" || e=""
      v="$({ grep '^var ' <<<"$e" || true; } | cut -d' ' -f2 | paste -sd' ' -)" sn=""
      read -r _ sn < <(grep -m1 -E '^seen [0-9]+$' <<<"$e") || true
      x=1 why="${#REPOS[@]} sessions, but only ${sn:-no} Claude Code processes read"
      if [ -n "$v" ]; then why="$v in a session's environment (the guard would trip on its sign-in reads: tell Claude)"
      elif [ -n "$sn" ] && [ "$sn" -ge "${#REPOS[@]}" ]; then x=0; fi
      check "units: no API or bridge address in a Claude Code process's environment" "$x" "$why"
    fi
    # G52 plan review 8: the guard's inputs work. Its record since verify began holds the fence's drops (the
    # host-only wall probes), a lookup from the VM (dnsmasq's log) and a connection (conntrack); the sessions
    # filled allow4 (dnsmasq's nftset). Any missing: a judge without that input, silently. G52 fix 1 item 11: an
    # allowed name the VM looks up twice (api.anthropic.com, which every session needs) has its addresses in
    # allow4, and the set holds no timeout (a lookup does not renew one: an address in use would be dropped).
    if [ "${#FAILED[@]}" = 0 ]; then
      gsince() { { cat "$GREC.1" "$GREC" 2>/dev/null || true; } | grep -E "$1" | grep -oE '"now":[0-9]+' | cut -d: -f2 | awk -v t="$VT0" '$1 >= t { f = 1 } END { exit !f }'; }
      miss=""
      gsince '^\{"t":"tick",.*"drops":[1-9]' || miss+=", no fence drop"
      gsince "^\\{\"t\":\"dns\",\"name\":\"[^\"]*\",\"from\":\"${VM_IP//./\\.}\"" || miss+=", no lookup from $VM_IP"
      gsince '^\{"t":"conn",' || miss+=", no connection"
      # W114 gap 3: a connection's end with its byte count (conntrack's DESTROY with accounting on)
      gsince '^\{"t":"connend",.*"out_b":[0-9]' || miss+=", no connection end with a byte count"
      [ "$(cat "$R/proc/sys/net/netfilter/nf_conntrack_acct" 2>/dev/null)" = 1 ] || miss+=", conntrack accounting off"
      la=""
      for _ in 1 2; do la="$(vm "getent ahostsv4 api.anthropic.com" 2>/dev/null | awk '{ print $1 }' | sort -u)" || la=""; done
      a4="$(nft -j list set inet claude_vm_wall allow4 2>/dev/null)" || a4=""
      grep -q '"elem"' <<<"$a4" || miss+=", allow4 empty"
      [ -n "$la" ] || miss+=", the VM's lookup of api.anthropic.com failed"
      for a in $la; do { valid_ip4 "$a" && grep -qF "\"$a\"" <<<"$a4"; } || miss+=", $a (api.anthropic.com, looked up twice) not in allow4"; done
      ! grep -q '"timeout"' <<<"$a4" || miss+=", allow4 has a timeout"
      if [ -z "$miss" ]; then x=0; else x=1; fi
      check "guard: its record saw the fence's drops, the VM's lookups and connections; allow4 filled, no timeout" "$x" "${miss#, } (in $GREC)"
    fi
    if [ "${#FAILED[@]}" = 0 ]; then
      # W114 gap 5: the VM keeps about 30 days of journal and audit logs (reset copies them): its figures, failed
      # only when one is full with fewer days kept
      f="$(vm "sudo journalctl --disk-usage; sudo journalctl -q -o short-unix --no-pager | head -1; sudo find /var/log/audit -name 'audit.log*' -type f -printf '%T@ %s\n' | sort -n" 2>/dev/null)" || f=""
      jmb="$(awk 'NR == 1 { for (i = 1; i <= NF; i++) if ($i ~ /^[0-9.]+[BKMGT]$/) { u = substr($i, length($i)); print int(substr($i, 1, length($i) - 1) * (u == "G" ? 1024 : u == "M" ? 1 : u == "T" ? 1048576 : 0)) } }' <<<"$f")"
      jold="$(sed -n 2p <<<"$f" | cut -d. -f1)" aold="$(sed -n 3p <<<"$f" | cut -d. -f1)" na="$(tail -n +3 <<<"$f" | grep -c . || true)"
      want() { awk -F'=' -v k="$2" '{ g = $1; gsub(/[ \t]/, "", g); v = $2; gsub(/[ \t]/, "", v) } g == k { x = v } END { print x }' "$SRC/guest/$1"; }
      amax="$(want auditd-claude-guard.conf num_logs 2>/dev/null)" || amax="" # A151: the files auditd keeps, from its settings
      now="$(date +%s)" x=0 why=""
      if ! [[ "$amax" =~ ^[1-9][0-9]*$ ]]; then x=1 why="cannot read num_logs in $SRC/guest/auditd-claude-guard.conf"
      elif ! [[ "$jmb" =~ ^[0-9]+$ && "$jold" =~ ^[0-9]+$ && "$aold" =~ ^[0-9]+$ ]]; then x=1 why="cannot read the VM's journal and audit figures"
      else
        echo "verify: the VM keeps its journal for $(((now - jold) / 86400)) days ($jmb MB of 4096) and $na audit files for $(((now - aold) / 86400)) days ($amax at most; full, about $((amax * (now - aold) / na / 86400)) days at this rate)"
        [ "$jmb" -lt 3686 ] || [ $((now - jold)) -ge $((30 * 86400)) ] || x=1 why="its journal is full with under 30 days kept"
        [ "$na" -lt "$amax" ] || [ $((now - aold)) -ge $((30 * 86400)) ] || x=1 why="its audit logs are full with under 30 days kept"
      fi
      check "VM logs kept about 30 days (journal and audit)" "$x" "$why"
      # triage 1 item 11: a young VM fills nothing yet, so its settings as they act (the last file setting a key
      # wins): another drop-in lowering them would leave reset only a few days of logs to copy
      c="$(vm "sudo systemd-analyze cat-config systemd/journald.conf; echo @@auditd; sudo cat /etc/audit/auditd.conf" 2>/dev/null)" || c=""
      eff() { awk -v k="$2" -v part="$1" '/^@@auditd$/ { a = 1; next } (part == "a") != (a == 1) || /^[ \t]*[#;]/ { next }
        { l = $0; sub(/^[ \t]+/, "", l) } index(l, k) == 1 && substr(l, length(k) + 1) ~ /^[ \t]*=/ {
          v = substr(l, length(k) + 1); sub(/^[ \t]*=[ \t]*/, "", v); sub(/[ \t]+$/, "", v); x = v; s = 1 }
        END { if (s) print x; else print "(unset)" }' <<<"$c"; }
      x=0 why=""
      if ! grep -q '^@@auditd$' <<<"$c" || ! grep -q '^\[Journal\]' <<<"$c"; then x=1 why="cannot read the VM's journald and auditd settings"
      else
        for k in Storage SystemMaxUse; do
          [ "$(eff j "$k")" = "$(want claude-guard-journald.conf "$k")" ] || { x=1 why+=", journald $k=$(eff j "$k") (wants $(want claude-guard-journald.conf "$k"))"; }
        done
        for k in MaxRetentionSec MaxFileSec; do
          v="$(eff j "$k")"; [ "$v" = "(unset)" ] || [ "$v" = 0 ] || [ -z "$v" ] || { x=1 why+=", journald $k=$v (deletes or cuts by age)"; }
        done
        for k in num_logs max_log_file; do
          [ "$(eff a "$k")" = "$(want auditd-claude-guard.conf "$k")" ] || { x=1 why+=", auditd $k=$(eff a "$k") (wants $(want auditd-claude-guard.conf "$k"))"; }
        done
        v="$(eff a max_log_file_action)"; [ "$v" = "(unset)" ] || [ "${v^^}" = ROTATE ] || { x=1 why+=", auditd max_log_file_action=$v (not ROTATE)"; }
      fi
      check "VM log settings as they act: journal persistent, its size, no age limit; audit files and size, rotated" "$x" "${why#, }"
    fi
    if [ "${#FAILED[@]}" = 0 ]; then
      b0="$(bootid)"
      x=1 why="its boot id is unknown"
      if [[ "$b0" =~ $uuid ]]; then
        vm "sudo systemctl reboot" >/dev/null 2>&1 || true
        why="it did not come back within 5 min"
        for _ in {1..60}; do
          sleep 5
          b1="$(bootid)" || b1=""
          if [[ "$b1" =~ $uuid ]] && [ "$b1" != "$b0" ]; then x=0; break; fi
        done
      fi
      check "units: the VM rebooted" "$x" "$why"
    fi
    if [ "${#FAILED[@]}" = 0 ]; then
      x=1 why="not all active within 2 min"
      if all_active 24; then ops_units && x=0 || why="$(tail -1 <<<"$o")"; fi
      check "units: after a guest reboot, active from the same files, folders trusted" "$x" "$why"
      if [ "$x" = 0 ]; then if wall_check; then check "walls, after a guest reboot" 0; else check "walls, after a guest reboot" 1; fi; fi
    fi
    # a123 (decoupled, log.md): Claude's phone terminal checked on its own, while the units run. Its lines never count
    # in the PASS and never fail verify; the stamp's term= says whether enable may link claude-term@ (pass), else why
    # not. The box half (R1-4), then claude-term@<first repo> started (stopped below with every unit) and the VM's
    # term-window op, then the guard's record: no act of the guard (trip, alert or log) within the op's window (box clock).
    TV=""
    tcheck() {
      if [ "$2" = 0 ]; then echo "verify: term: $1: ok"
      else printf 'verify: term: %s: FAIL %s\n' "$1" "${3:-}" | clean; [ -n "$TV" ] || TV="fail:$(printf '%s' "$1" | LC_ALL=C tr -c 'A-Za-z0-9._-' '-' | head -c 120)"; fi
    }
    if [ "${#FAILED[@]}" != 0 ]; then :
    elif [ "$SIGNIN_MODE" != login ]; then TV=fail:token-mode
    elif ! ph_route; then TV=fail:phone-route-off; echo "verify: term: not checked: the phone route is off (SIGNIN_PROXY=off or sudo claude-vm phone-off)"
    else
      o="$(sshd -T -C "$PH_SPEC" 2>/dev/null)" || o=""
      x=0 why=""
      for l in "${PH_MUST[@]}"; do grep -qxF -- "$l" <<<"$o" || { x=1 why+=", lacks '$l'"; }; done
      tcheck "phone route: sshd for $PH_USER" "$x" "${why#, }"
      l=""
      for f in "$R"/etc/ssh/sshd_config.d/*.conf; do [ ! -e "$f" ] || l="$f"; done
      [ "$l" = "$PH_DROP" ] && x=0 || x=1
      tcheck "phone route: drop-in last" "$x" "the last is ${l#"$R"}"
      x=0 why=""
      if [ ! -f "$PH_KEYS" ] || [ -L "$PH_KEYS" ] || [ "$(stat -c %a "$PH_KEYS")" != 644 ]; then x=1 why="${PH_KEYS#"$R"} is missing, a link or not 0644"
      else while IFS= read -r l || [ -n "$l" ]; do [ -z "$l" ] || ph_lineok "$l" || x=1 why="a line not exactly in the restricted form"; done <"$PH_KEYS"; fi
      tcheck "phone route: every key line restricted" "$x" "$why"
      x=0 why=""
      for q in 'a;sh' '../x' ''; do
        o="$(runuser -u "$PH_USER" -- /usr/bin/env -i "SSH_ORIGINAL_COMMAND=$q" "$R$PH_HOP" </dev/null 2>&1)" && rc=0 || rc=$?
        if [ -n "$q" ]; then l="phone-hop: refused: not a repo name (send nothing for the menu)"; else l="phone-hop: refused: Claude's terminal needs a terminal (ssh -t)"; fi
        [ "$rc" = 2 ] && [ "$o" = "$l" ] || x=1 why="'$q' gave exit $rc: $(head -1 <<<"$o")"
      done
      tcheck "phone route: hop refusals" "$x" "$why"
      tr0="${REPOS[0]}"
      # (triage 1 fix 6) the window on the box's clock, around the unit's start and the whole op (triage 2 fix 5: a
      # shell the start brings trips the guard before the op): the guard's record has the box's times, and the VM's
      # clock may differ; the VM's own guard-window line is shown only
      t0="$(date +%s)"
      if vm "$SUW systemctl start --quiet claude-term@$tr0.service" >/dev/null 2>&1; then
        o="$(vm "sudo /usr/local/sbin/vm-verify-ops term-window $tr0 ${nonce:8:8}" 2>&1 | clean)" && x=0 || x=1
        t1="$(date +%s)"
        { grep -E '^(term-check|term-window): ' <<<"$o" || true; } | sed 's/^/verify:   /'
        o="$(termlast "${o:-no answer}")"
        [[ "$o" =~ $TERMOK ]] || x=1
        tcheck "VM: the term route on claude-term@$tr0" "$x" "$o"
        sleep 5 # the stream's last lines of the window reach the guard
        # (one awk: a grep finding no act line would fail the pipe)
        c="$({ cat "$GREC.1" "$GREC" 2>/dev/null || true; } | awk -v a="$t0" -v b="$((t1 + 5))" '/"act":\["(trip|alert|log)"/ &&
          match($0, /^\{"time":[0-9]+/) { t = substr($0, 9, RLENGTH - 8) + 0; if (t >= a && t <= b) n++ } END { print n + 0 }')" || c=unknown
        [ "$c" = 0 ] && x=0 || x=1
        tcheck "guard: no act during the term window" "$x" "$c act(s) in the guard's record from $t0 to $((t1 + 5)) (the box's clock)"
      else tcheck "VM: claude-term@$tr0 started" 1 "systemctl start in the VM failed"; fi
    fi
    [ -n "$TV" ] || TV=pass
    if [ "$STARTED" = 1 ]; then
      if vm "$(uoff $ALLUNITS)"; then STARTED=0 x=0; else x=1; fi
      check "units: stopped and disabled again" "$x" "systemctl in the VM failed"
    fi
    if [ "${#FAILED[@]}" = 0 ]; then
      [ "$(vmprint)" = "$fp" ] || check "the VM unchanged during verify" 1 "its setup stamp or settings changed"
    fi
    # G52 plan review 7: needrestart after an unattended upgrade keeps the guard's stream and auditd (a restart
    # of either breaks the stream, which trips the guard); run as the upgrade runs it, under the maint mark.
    # Only services on old libraries restart, so on a fresh boot this shows needrestart runs with the guard's
    # conf and restarts neither, not the case of an upgrade that replaced their libraries.
    if [ "${#FAILED[@]}" = 0 ]; then
      # A84 run 24: the blank line systemctl show puts between units (as run 21's) dropped before the join
      gpids() { vm "systemctl show -p MainPID --value claude-guard-stream.service auditd.service" 2>/dev/null | grep -v '^$' | paste -sd' ' -; }
      x=1 why="no running claude-guard-stream and auditd" p0="$(gpids)"
      if [[ "$p0" =~ ^[1-9][0-9]*\ [1-9][0-9]*$ ]]; then
        why="needrestart -r a failed in the VM"
        if vm "sudo needrestart -r a -q" >/dev/null 2>&1; then
          p1="$(gpids)" why="restarted (pids $p0 -> $p1)"
          [ "$p1" != "$p0" ] || x=0
        fi
      fi
      check "guard: needrestart keeps the stream and auditd" "$x" "$why"
      # W195: nothing but the owner restarts the VM or its sessions: the settings as apt and needrestart read them
      o="$(vm "perl -e '$NRPL' /etc/needrestart/needrestart.conf $ALLUNITS" 2>&1 | clean)" || o="no answer: $o"
      [ "$o" = kept ] && x=0 || x=1
      check "updates: needrestart leaves the sessions alone" "$x" "$(head -c 300 <<<"$o")"
      o="$(vm "apt-config --format '%v%n' dump Unattended-Upgrade::Automatic-Reboot" 2>&1 | clean)" || o="no answer: $o"
      [ "$o" = false ] && x=0 || x=1
      check "updates: the VM never reboots by itself" "$x" "apt's Automatic-Reboot is '$(head -c 100 <<<"$o")', not false"
      o="$(reboot_due)"
      [ "$o" != unknown ] && x=0 || x=1
      check "updates: the VM says whether a reboot is due" "$x" "unknown: no update-notifier in the VM, or no answer"
    fi
    # G52's drills: each a transient unit in the VM (no login id: not the admin's), under the drill mark (trips
    # only recorded); then one real trip under the test mark (the VM stopped, a healthchecks log line and no
    # alert), its start refused while the trip stands, the reset, the VM back.
    if [ "${#FAILED[@]}" = 0 ]; then
      # <pattern> <epoch>: the record's lines (kept as two files) that match and whose "time" is at or after the
      # epoch. W146: a rotation mid-drill (record.jsonl past GUARD_RECORD_MAX becomes .1, the old .1 is dropped)
      # drops only older lines, so a count from the drill's start never falls; a total across both files did.
      gcount() { { cat "$GREC.1" "$GREC" 2>/dev/null || true; } | grep -e "$1" | grep -oE '^\{"time":[0-9]+' | cut -d: -f2 | awk -v t="$2" '$1 >= t { n++ } END { print n + 0 }' || true; }
      gtrips() { gcount "\"$1\":\[\"trip\"" "$2"; }
      # G52 fix 2 (triage 2 item 4): each drill's command lives on a few seconds past its act (sleep), so the
      # stream finds the drill's unit in a live parent; the act alone, gone with its parent, would be judged for
      # real. Not waited for: the test trip stops the VM under ssh's feet, and the guard-down drill would keep the
      # guard down past claude-vm-check's window.
      gdo() { vm "sudo systemd-run --quiet --collect $1 -- $2" >/dev/null 2>&1 || true; }
      READ="/bin/sh -c '/bin/cat /etc/claude-vm/token.env /home/claude/.claude/.credentials.json >/dev/null 2>&1; sleep 5'"
      # <what> <trip | trip:TEXT (the trip's text begins so) | alert:KIND> <unit options> <command> [<label>]
      # [<seconds> to wait, 10]: the guard's record must show that act
      gdrill() {
        local n0 n i x=1 pat='"drill":\["trip"' how=trip w="${6:-10}" t0="$(date +%s)"
        case "$2" in trip:*) pat+=",\"${2#trip:}" ;; alert:*) pat="\"drill\":\[\"alert\",\"${2#alert:}\"" how="weak alert" ;; esac
        n0="$(gcount "$pat" "$t0")"
        touch "$GDRILL"
        gdo "--unit=claude-vm-drill-$(printf '%04x%04x' "$RANDOM" "$RANDOM") $3" "$4" # only this unit's events are drills
        for ((i = 0; i < w; i++)); do sleep 1; n="$(gcount "$pat" "$t0")"; [ "${n:-0}" -gt "${n0:-0}" ] && { x=0; break; }; done
        [ "$x" = 0 ] || { touch "$GDRILL"; sleep 60; }; rm -f "$GDRILL"
        check "${5:-guard drill}: $1 -> $how" "$x" "no $how in $GREC within $w s"
      }
      gdrill "a sign-in read" trip "-p User=claude" "$READ"
      # fix 1 item 13: ptrace_scope 3 refuses the attach; the refused try is a weak alert, never a trip
      gdrill "a memory read, refused" alert:mem "-p User=claude" "/usr/bin/python3 -c 'import ctypes; ctypes.CDLL(None).ptrace(16, 1, 0, 0); import time; time.sleep(3)'"
      # written and removed in the one unit (a removal by vmadmin's own command would be another act to judge)
      gdrill "a guard file written" trip "" "/bin/sh -c 'touch /etc/claude-vm/guard-drill; rm -f /etc/claude-vm/guard-drill; sleep 5'"
      # G52 fix 2 (triage 2 item 3d): a flood of refused attaches from an orphan (each of its events asks the
      # stream for a unit's main process) loses no line: a sign-in read made after 2000 of them still trips. The
      # orphan (setsid -f: its parent is pid 1, its cgroup still the drill's unit) lives 60 s past its read and the
      # unit's first shell 90 s, so a stream that falls behind still finds the drill's unit.
      gdrill "a sign-in read after 2000 refused attaches from an orphan" "trip:the sign-in read by " "-p User=claude" "$(cat <<'EOF'
/bin/sh -c '/usr/bin/setsid -f /bin/sh -c "/usr/bin/python3 -I -c \"import ctypes; l = ctypes.CDLL(None); [l.ptrace(16, 1, 0, 0) for _ in range(2000)]\"; /bin/cat /etc/claude-vm/token.env /home/claude/.claude/.credentials.json >/dev/null 2>&1; sleep 60"; sleep 90'
EOF
)" "guard drill" 60
      # The escape drill (G52 fix 1): what a session could try as claude outside the sandbox, each in a drill unit.
      # Refused: an io_uring ring (item 1: its reads pass no watch) and a core dump under the session units'
      # LimitCORE=0 (item 2): no raised limit, and a crash of a binary no package owns (as Claude Code) leaves no
      # file in its folder, /var/crash or a core folder (counted by root). A weak alert: strace's attach (item 13:
      # ptrace_scope 3 refuses it). A trip: a write to Claude Code's launcher folder (item 5). A unit's process
      # that writes or attaches has a parent still in the unit while the stream reads it, so the act is the drill's.
      grefused() { # <what> <unit options> <command: exit 0 when refused, 3 when it went through> [count files]
        local r=0 why="" c0="" c1=""
        [ -z "${4:-}" ] || c0="$(gcores)"
        touch "$GDRILL"
        vm "sudo systemd-run --quiet --wait --collect --unit=claude-vm-drill-$(printf '%04x%04x' "$RANDOM" "$RANDOM") $2 -- $3" >/dev/null 2>&1 || r=$?
        rm -f "$GDRILL"
        case "$r" in 0) ;; 3) why="it went through" ;; *) why="the drill could not tell (exit $r)" ;; esac
        if [ -n "${4:-}" ] && [ "$r" = 0 ]; then
          c1="$(gcores)"
          [[ "$c0" =~ ^[0-9]+$ && "$c1" =~ ^[0-9]+$ ]] || r=4 why="could not count the VM's crash and core files"
          [ "$r" != 0 ] || [ "$c1" = "$c0" ] || r=3 why="a crash or core file appeared in $GCORES ($c0 -> $c1)"
        fi
        check "escape drill: $1 -> refused" "$r" "$why"
      }
      GCORES="/var/crash /var/lib/apport/coredump /var/lib/systemd/coredump"
      gcores() { vm "sudo find $GCORES -mindepth 1 2>/dev/null | wc -l" 2>/dev/null || true; }
      grefused "an io_uring ring as claude" "-p User=claude" "/usr/bin/python3 -I -c 'import ctypes, sys; l = ctypes.CDLL(None, use_errno=True); fd = l.syscall(425, 1, ctypes.create_string_buffer(120)); sys.exit(3 if fd >= 0 else 0 if ctypes.get_errno() in (1, 38) else 4)'"
      # the copy of sh is the binary no package owns; its crash must end it by SIGSEGV (status 139), or no answer
      grefused "a core dump as claude" "-p User=claude -p LimitCORE=0" "$(cat <<'EOF'
/bin/sh -c 'ulimit -c unlimited 2>/dev/null && exit 3; d=$(mktemp -d) && cd "$d" && cp /bin/sh x || exit 4; ./x -c "kill -SEGV \$\$"; s=$?; sleep 2; l=$(ls -A | grep -vx x); cd / && rm -rf "$d"; [ "$s" = 139 ] || exit 4; [ -z "$l" ] || exit 3'
EOF
)" count
      if vm "test -x /usr/bin/strace" >/dev/null 2>&1; then
        gdrill "strace as claude" alert:mem "-p User=claude" "/bin/sh -c 'sleep 3 & /usr/bin/strace -o /dev/null -p \$!; sleep 2'" "escape drill"
      else
        echo "verify:   no strace in the VM: its drill skipped (the memory-read drill above is the same refused attach)"
      fi
      gdrill "a write to Claude Code's launcher folder as claude" trip "-p User=claude" \
        "/bin/sh -c 'touch /home/claude/.local/bin/claude-vm-drill && rm -f /home/claude/.local/bin/claude-vm-drill; sleep 2'" "escape drill"
      # G52 fix 2 (triage 2 item 1): a watched folder moved away as claude (a -w watch follows the folder, not its
      # name, so a fake put in its place would pass unseen) trips by the folder ids the VM's beat sends. Under the
      # maint mark the guard sets its baseline anew, but holds the folder ids while the drill mark is on too, so the
      # beat's trip is only recorded. The drill's trap moves the folder back after 5 s, even when the unit is
      # stopped; verify waits for that (and moves it back as claude if the unit could not), the drill mark kept
      # until then: the move back's own lines are the drill's.
      LB=/home/claude/.local/bin
      gback() {
        local i
        for i in {1..20}; do vm "test -d $LB && test ! -e $LB.drill" >/dev/null 2>&1 && return 0; sleep 1; done
        vm "test ! -e $LB && $AS mv -T $LB.drill $LB" >/dev/null 2>&1 || true
        vm "test -d $LB && test ! -e $LB.drill" >/dev/null 2>&1
      }
      x=1 why="no trip for a moved folder in $GREC within 15 s" pat='"drill":\["trip","[^"]*a watched folder was moved or replaced' t0="$(date +%s)"
      n0="$(gcount "$pat" "$t0")"
      touch "$GDRILL" && GMOVE=1
      gdo "--unit=claude-vm-drill-$(printf '%04x%04x' "$RANDOM" "$RANDOM") -p User=claude" "$(cat <<'EOF'
/bin/sh -c 'b=/home/claude/.local/bin; trap "[ -e $b ] || mv -T $b.drill $b; sleep 3" EXIT; trap "exit 1" TERM INT HUP; mv -T $b $b.drill; sleep 5'
EOF
)"
      for _ in {1..15}; do sleep 1; n="$(gcount "$pat" "$t0")"; [ "${n:-0}" -gt "${n0:-0}" ] && { x=0; break; }; done
      gback || x=1 why="the folder is not back at $LB in the VM (look for $LB.drill)"
      sleep 3 # the move back's own lines judged under the drill mark
      rm -f "$GDRILL"
      GMOVE=0
      check "escape drill: Claude Code's launcher folder moved away as claude -> trip" "$x" "$why"
      # fix 1 item 7: a line made while the guard is down (as an install's restart has it) reaches it once it is
      # back: the VM's stream keeps it. The guard stopped under the maint mark, a sign-in read as a drill, the
      # guard started; its record must show the drill's trip.
      if [ "${#FAILED[@]}" = 0 ]; then
        x=1 why="the guard did not stop" t0="$(date +%s)"
        n0="$(gcount '"drill":\["trip"' "$t0")"
        GSTOP=1
        if systemctl stop claude-vm-guard.service; then
          touch "$GDRILL"
          gdo "--unit=claude-vm-drill-$(printf '%04x%04x' "$RANDOM" "$RANDOM") -p User=claude" "$READ"
          sleep 1 # gdo does not wait: the read is made while the guard is down
          why="the guard did not start again"
          if systemctl start claude-vm-guard.service; then
            GSTOP=0 why="no drill trip in $GREC within 30 s of the guard's start (a line made while it was down is lost)"
            for _ in {1..30}; do sleep 1; n="$(gcount '"drill":\["trip"' "$t0")"; [ "${n:-0}" -gt "${n0:-0}" ] && { x=0; break; }; done
          fi
          rm -f "$GDRILL"
        fi
        [ "$GSTOP" = 0 ] || systemctl start claude-vm-guard.service || down "the guard did not start again"
        GSTOP=0
        check "guard drill: a sign-in read while the guard was down -> trip once it is back" "$x" "$why"
      fi
    fi
    if [ "${#FAILED[@]}" = 0 ]; then
      x=1 why="still running 20 s after the read" t0="$(date +%s)"
      n0="$(gtrips test "$t0")"
      touch "$GTEST"
      gdo "--unit=claude-vm-drill-$(printf '%04x%04x' "$RANDOM" "$RANDOM") -p User=claude" "$READ"
      for _ in {1..20}; do sleep 1; [ "$(domstate)" = running ] || { x=0; break; }; done
      rm -f "$GTEST"
      n="$(gtrips test "$t0")"
      [ "$x" = 1 ] || [ "${n:-0}" -gt "${n0:-0}" ] || x=1 why="stopped, but no test trip in $GREC"
      # G52 hole 10: a read of the sign-in is the VM's own act, so its trip asks for a new VM at the reset
      [ "$x" = 1 ] || grep -q '"rebuild": *true' "$STATE/claude-vm-guard.tripped" 2>/dev/null ||
        x=1 why="stopped, but the trip is not marked as the VM's own act (a real one would not ask for a new VM)"
      check "guard real trip: the VM stopped in $(($(date +%s) - t0)) s" "$x" "$why"
      if [ "$x" = 0 ]; then
        if virsh -c qemu:///system start "$VM_NAME" >/dev/null 2>&1; then x=1; else x=0; fi
        check "guard real trip: a start refused while the trip stands" "$x" "the VM started"
        # the test trip's VM is kept: verify's own read, not an attack's
        # W114: the reset copies the VM's logs first (a 64 MB cap, plus /etc/audit: a small folder that must come
        # as a .tar.gz); no answer to its question (stdin closed) means no
        # as one line: a failed copy's lines are above reset's last one
        o="$(GUARD_COPY_MAX_MB=64 GUARD_COPY_VERIFY=1 "$SRC/claude-vm-guard.sh" reset --keep-disk </dev/null 2>&1)" || true
        x=1 why="the reset failed: $(tail -12 <<<"$o" | clean | tr '\n' ' ')"
        if [ ! -e "$STATE/claude-vm-guard.tripped" ] && systemctl is-active --quiet claude-vm-guard.service; then
          why="the VM did not start or answer within 5 min"
          if [ "$(domstate)" = running ] || virsh -c qemu:///system start "$VM_NAME" >/dev/null 2>&1; then
            for _ in {1..60}; do sleep 5; [[ "$(bootid)" =~ $uuid ]] && { x=0; break; }; done
          fi
        fi
        check "guard real trip: reset, the VM back" "$x" "$why"
        # W114 gap 1: the test trip's folder; its box copy runs in its own unit and may still run: waited for
        GI="${GREC%/*}/incidents" x=1 why="no *-test incident folder in $GI"
        gf="$(find "$GI" -mindepth 1 -maxdepth 1 -name '*-test*' -newermt "@$t0" -printf '%f\n' 2>/dev/null | sort | tail -1)" || gf=""
        if [ -n "$gf" ]; then
          why="no copy.json in $GI/$gf after 10 min"
          for _ in {1..120}; do [ -e "$GI/$gf/copy.json" ] && break; sleep 5; done
          if [ -e "$GI/$gf/copy.json" ]; then
            # the journal copy is newest first: its first line within 2 min of the trip (else the cut kept the oldest)
            # A105: pipefail: a reader that stops early (head, grep -q) makes zcat's SIGPIPE fail the pipe; these read it all
            jt="$(zcat "$GI/$gf/journal.txt.gz" 2>/dev/null | awk 'NR == 1' | cut -d' ' -f1 | sed -E 's/\.[0-9]+//')" || jt=""
            jt="$(date -d "$jt" +%s 2>/dev/null)" || jt=0
            if [ "$(zcat "$GI/$gf/record.jsonl.gz" 2>/dev/null | grep -c '"test":\["trip"')" = 0 ]; then why="its record copy has no test trip line"
            elif [ $((jt - t0)) -lt 0 ] || [ $((jt - t0)) -gt 120 ]; then why="its journal copy's newest line is not within 2 min of the trip ($jt, $t0)"
            elif ! grep -q '"etc-audit": {[^}]*"status": "copied"' "$GI/$gf/vm-copy.json" 2>/dev/null || [ ! -s "$GI/$gf/vm-etc-audit.tar.gz" ]; then
              why="the reset's copy of the VM's /etc/audit did not come as vm-etc-audit.tar.gz (vm-copy.json: $(head -c 300 "$GI/$gf/vm-copy.json" 2>/dev/null | clean))" || true
            else x=0; fi
          fi
        fi
        check "guard real trip: its incident folder holds the record, the box journal and the VM's /etc/audit" "$x" "$why"
        # W114 gap 6: the incident command reads every source on this box (journal fields, the boots list, the
        # qemu log; the boots are listed only when within the day) without naming one it cannot read, and lists
        # this test trip
        f="$("$SRC/claude-vm-guard.sh" incident --since 1 2>&1)" || f="exit $?: $f"
        if grep -q '^cannot read\|^exit ' <<<"$f"; then x=1 why="$(grep -m1 '^cannot read\|^exit ' <<<"$f" | clean)"
        elif ! grep -q 'test trip (verify)' <<<"$f"; then x=1 why="no test trip in its list"
        else x=0; fi
        check "incident: every source read; the test trip listed" "$x" "$why"
      fi
    fi
    if [ "${#FAILED[@]}" != 0 ]; then
      printf 'verify: FAIL %s\n' "${FAILED[0]}" | clean
      exit 1
    fi
    n=$((PASSED + gn + pn))
    mkdir -p "$STATE" && (umask 077 && printf 'time=%s mode=%s print=%s repos=%s term=%s\n' "$(date +%s)" "$SIGNIN_MODE" "$fp" "$(IFS=,; echo "${REPOS[*]}")" "${TV:-fail:not-checked}" >"$PASS.new") &&
      mv -f "$PASS.new" "$PASS" || fail "cannot write $PASS"
    [ -z "${TODOS:-}" ] || echo "verify: to-do filing: NOT WORKING: $TODOS"
    echo "verify: PASS ($n of $n)" ;;
  enable)
    # Only after a verify pass from the last hour, for the same mode, repos, guest setup and settings; then
    # only the configured mode's units (the other mode's stopped and disabled).
    args $# 0 0
    [ "$me" = root ] || fail "run with sudo"
    [ "${#REPOS[@]}" -gt 0 ] || fail "RC_REPOS in $VMCONF lists no repo"
    [ -f "$PASS" ] || fail "no verify pass: run sudo claude-vm verify first"
    st="$(head -c 400 "$PASS")"
    # a123: term= (a stamp of an older verify has none: not passed) says whether the phone terminal's checks passed
    re='^time=([0-9]{1,12}) mode=(login|token) print=([0-9a-f]{64}) repos=([A-Za-z0-9._,-]*)( term=(pass|fail:[A-Za-z0-9._-]{1,200}))?$'
    [[ "$st" =~ $re ]] || fail "$PASS is not a verify stamp: run sudo claude-vm verify again"
    age=$(($(date +%s) - 10#${BASH_REMATCH[1]}))
    [ "$age" -ge 0 ] && [ "$age" -le 3600 ] || fail "the last verify pass is ${age} s old, not from the last hour: run sudo claude-vm verify again"
    [ "${BASH_REMATCH[2]}" = "$SIGNIN_MODE" ] || fail "verify passed in ${BASH_REMATCH[2]} mode; $VMCONF has SIGNIN_MODE=$SIGNIN_MODE: run verify again"
    [ "${BASH_REMATCH[4]}" = "$(IFS=,; echo "${REPOS[*]}")" ] || fail "RC_REPOS changed since verify: run it again"
    want="${BASH_REMATCH[3]}" tv="${BASH_REMATCH[6]:-fail:no-term-checks-in-this-verify}"
    [ "$(domstate)" = running ] || fail "$VM_NAME is not running"
    [ "$(vmprint)" = "$want" ] || fail "the VM's setup or settings changed since verify (or cannot be read): run sudo claude-vm verify again"
    # a123: claude-term@ linked only in login mode after its own checks passed in this verify, and while the phone route
    # stands (triage 1 fix 3: a phone-off since verify, or SIGNIN_PROXY turned off, keeps it off) and the install set it
    # up (triage 2 fix 4: its drop-in and keys file there); else off, saying why
    ph_up() { ph_route && [ -f "$PH_DROP" ] && [ -f "$PH_KEYS" ]; }
    if [ "$SIGNIN_MODE" = login ] && [ "$tv" = pass ] && ph_up; then on="$(units claude-rc) $(units claude-term)" off="$(units claude-tmux)"
    elif [ "$SIGNIN_MODE" = login ]; then on="$(units claude-rc)" off="$(units claude-tmux) $(units claude-term)"
    else on="$(units claude-tmux)" off="$(units claude-rc) $(units claude-term)"; fi
    vm "$(uoff $off) && $(uon $on)" || fail "systemctl in the VM failed (above)"
    if [ "$SIGNIN_MODE" = login ] && [ "$tv" != pass ]; then echo "the phone terminal stays off: verify's term checks did not pass (${tv#fail:})"
    elif [ "$SIGNIN_MODE" = login ] && ! ph_up; then echo "the phone terminal stays off: the phone route is off or not yet set up by sudo claude-vm-install"; fi
    # claude-vm-check's hourly sign-in and unit checks start now (verify removes the mark).
    mkdir -p "$STATE" && printf 'time=%s mode=%s\n' "$(date +%s)" "$SIGNIN_MODE" >"$VMENABLED" || fail "units enabled, but cannot write $VMENABLED (claude-vm-check will not watch them)"
    rm -f -- "$STATE/claude-vm-new-repos" # the repos an update brought (repo-keys.sh new) are in: a later stop takes none out
    echo "enabled ${#REPOS[@]} units" ;;
  loadtest)
    # W40 (plan section 9): the box at rest for 30 s, then the VM's vm-loadtest (1, 2, 4, 8 copies of Saku's
    # tests and Tora's typecheck at once) while claude-vm-sampler records, each second, the VM's slice on the
    # box (memory, OOM kills), the box's pressure and how long LOADTEST_URL takes to answer. A number of
    # copies is fine when its runs all pass, no OOM kill (VM or slice), the VM's memory stays under 85 %,
    # the page answers every time and its 95th percentile stays under twice its time at rest; QRUN_SLOTS is
    # the largest fine number with every smaller one fine too. RC_CAPACITY: how many more Claude Code
    # processes (the largest running now) fit per repo in 85 % of the VM's memory beside that peak, 1-9;
    # with none running it stays as it is. The result goes to ~/.local/share/claude-vm/loadtest.result,
    # which sudo claude-vm apply-loadtest puts in the conf.
    args $# 0 0
    [ "$me" = "$OWNER_USER" ] || fail "run as $OWNER_USER, without sudo"
    [ "${#REPOS[@]}" -gt 0 ] || fail "RC_REPOS in $VMCONF lists no repo"
    [[ "${LOADTEST_URL:-}" =~ ^http://127\.0\.0\.1:[0-9]{1,5}(/[A-Za-z0-9._/-]*)?$ ]] ||
      fail "LOADTEST_URL='${LOADTEST_URL:-}' in $VMCONF is not http://127.0.0.1:<port>/<path>"
    [ "$(domstate)" = running ] || fail "$VM_NAME is not running"
    W="$(mktemp -d)"
    "$SRC/claude-vm-sampler.sh" "$W/host" "$LOADTEST_URL" >/dev/null 2>&1 &
    SP=$!
    trap 'kill "$SP" 2>/dev/null || true; rm -rf "$W"' EXIT
    echo "loadtest: the box at rest for 30 s, then the VM's runs (about 2 h: run it detached, a held ssh drops first)"
    i0="$(date +%s)"
    sleep 30
    i1="$(date +%s)"
    : >"$W/phases"
    { out="$(vm "sudo /usr/local/sbin/vm-loadtest" | while IFS= read -r l; do
      printf '%s\n' "$l" >&3
      if [[ "$l" =~ ^vm-loadtest:\ phase\ ([1-8])\ (start|end)$ ]]; then echo "${BASH_REMATCH[1]} ${BASH_REMATCH[2]} $(date +%s)" >>"$W/phases"; fi
      printf '%s\n' "$l"
    done)"; } 3>&1 || true
    kill "$SP" 2>/dev/null || true
    wait "$SP" 2>/dev/null || true
    [ "$(tail -1 <<<"$out")" = "vm-loadtest: OK" ] || fail "the VM's load test did not finish: $(tail -1 <<<"$out")"
    cm="$(sed -n 's/^vm-loadtest: claude_mb=\([0-9]*\|unknown\)$/\1/p' <<<"$out" | head -1)"
    # One table row per number of copies, then "CHOSE <n|-> <used MB> <total MB> <why>".
    v="$(grep '^vm-loadtest: result ' <<<"$out" | awk -v i0="$i0" -v i1="$i1" -v PF="$W/phases" -v HF="$W/host" '
      function p95(a, n,   i, j, x) { for (i = 2; i <= n; i++) { x = a[i]; for (j = i - 1; j >= 1 && a[j] > x; j--) a[j + 1] = a[j]; a[j + 1] = x }
        i = int(n * 0.95); if (i < n * 0.95) i++; return a[i] }
      function kv(k,   i) { for (i = 3; i <= NF; i++) if (index($i, k "=") == 1) return substr($i, length(k) + 2); return "-" }
      BEGIN { while ((getline l < PF) > 0) { split(l, a, " "); if (a[2] == "start") S[a[1]] = a[3]; else E[a[1]] = a[3] }
        nh = 0; while ((getline l < HF) > 0) { nh++; H[nh] = l }
        k = 0; err = 0
        for (r = 1; r <= nh; r++) { split(H[r], f, " "); if (f[1] < i0 || f[1] > i1) continue; if (f[7] == "200") X[++k] = f[8]; else err++ }
        if (k < 10 || err) { print "CHOSE - - - the page answered " k " times in 30 s at rest, " err " requests failed (at least 10 answers and no failure needed): no result"; bad = 1; exit }
        idle = p95(X, k)
        printf "at rest: %s answered in %.0f ms (95th percentile)\n", "the page", idle * 1000
        printf "%-6s %-11s %-8s %-8s %-6s %-6s %-14s %-9s %-7s %-14s %-11s %s\n", "copies", "runs failed", "saku s", "tora s", "vm mem", "vm oom", "vm psi m/c/io", "slice MB", "box oom", "box psi m/c/io", "page p95 ms", "fine"
        chose = "-"; stop = 0 }
      { n = kv("n"); s = S[n]; e = E[n]; k = 0; err = 0; mx = "-"; o0 = ""; oom = "-"; ou = 0; mu = 0; pm = pc = pi = 0; pu = 0
        for (r = 1; r <= nh; r++) { split(H[r], f, " ")
          if (f[1] < s) { o0 = f[3]; continue }
          if (f[1] > e) continue
          if (f[7] == "200") X[++k] = f[8]; else err++
          if (f[2] == "-") mu = 1; else if (mx == "-" || f[2] + 0 > mx) mx = f[2] + 0
          if (f[3] == "-") ou = 1; else { if (o0 == "") o0 = f[3]; if (oom == "-" || f[3] - o0 > oom) oom = f[3] - o0 }
          if (f[4] == "-" || f[5] == "-" || f[6] == "-") pu = 1; else { if (f[4] + 0 > pm) pm = f[4] + 0; if (f[5] + 0 > pc) pc = f[5] + 0; if (f[6] + 0 > pi) pi = f[6] + 0 } }
        if (s == "" || e == "" || o0 == "-") { ou = mu = pu = 1 }
        if (ou) oom = "-"
        q = (k ? p95(X, k) : "-")
        fine = (kv("failed") == "0" && kv("oom") == "0" && kv("mem_pct") != "-" && kv("mem_pct") + 0 < 85 && oom == "0" && k > 0 && !err && q < 2 * idle)
        printf "%-6s %-11s %-8s %-8s %-6s %-6s %-14s %-9s %-7s %-14s %-11s %s\n", n, kv("runs") " " kv("failed"), kv("saku_s"), kv("tora_s"), kv("mem_pct") "%", kv("oom"),
          kv("psi_mem") "/" kv("psi_cpu") "/" kv("psi_io"), (mu ? "-" : int(mx / 1048576)), oom, (pu ? "-" : pm "/" pc "/" pi), (k ? sprintf("%.0f", q * 1000) : "-") (err ? " (" err " failed)" : ""), (fine ? "yes" : "no")
        if (!stop && fine) { chose = n; cu = kv("used_mb"); ct = kv("total_mb") } else stop = 1 }
      END { if (bad) exit; if (chose == "-") print "CHOSE - - - the runs were not fine even one at a time: no result"; else print "CHOSE " chose " " cu " " ct " ok" }')"
    sed '$d' <<<"$v"
    read -r _ qn used total why <<<"$(tail -1 <<<"$v")"
    [ "$qn" != - ] || fail "${why:-no result}"
    c="$RC_CAPACITY"
    if [[ "$cm" =~ ^[1-9][0-9]*$ ]] && [[ "$used" =~ ^[0-9]+$ ]] && [[ "$total" =~ ^[1-9][0-9]*$ ]]; then
      room=$((total * 85 / 100 - used))
      c=$((room / cm / ${#REPOS[@]}))
      [ "$c" -ge 1 ] || { echo "loadtest: WARN: ${room} MB to spare at $qn copies holds no session of ${cm} MB per repo: RC_CAPACITY 1"; c=1; }
      [ "$c" -le 9 ] || c=9
      echo "loadtest: sessions per server: ${room} MB to spare at $qn copies, ${cm} MB a session, ${#REPOS[@]} repos"
    else
      echo "loadtest: no Claude Code process ran in the VM to measure a session, or its memory is unknown: RC_CAPACITY stays $RC_CAPACITY"
    fi
    mkdir -p "${LTRES%/*}"
    (umask 077 && printf 'time=%s QRUN_SLOTS=%s RC_CAPACITY=%s\n' "$(date +%s)" "$qn" "$c" >"$LTRES.new") && mv -f "$LTRES.new" "$LTRES" || fail "cannot write $LTRES"
    echo "set QRUN_SLOTS=$qn RC_CAPACITY=$c" ;;
  apply-loadtest)
    # The last load test's result (at most a day old) into the conf (the old one kept as .prev), the guest
    # setup run again by the install (qrun's slots, rc.conf). A guest setup that changed leaves the session
    # units stopped and disabled, the enable mark and the verify pass gone (guest-setup.sh and the install do
    # it too): they would run on a setup verify never saw, so a new verify and enable are needed (fix 1b
    # item 11). Unchanged (or the stamp unreadable before and after alike) is not assumed: an unread stamp
    # counts as changed.
    args $# 0 0
    [ "$me" = root ] || fail "run with sudo"
    [ -f "$LTRES" ] && [ ! -L "$LTRES" ] && [ "$(stat -c %U "$LTRES")" = "$OWNER_USER" ] || fail "no load test result in $LTRES: run claude-vm loadtest first"
    st="$(head -c 200 "$LTRES")"
    [[ "$st" =~ ^time=([0-9]{1,12})\ QRUN_SLOTS=([1-9])\ RC_CAPACITY=([1-9])$ ]] || fail "$LTRES is not a load test result: run claude-vm loadtest again"
    age=$(($(date +%s) - 10#${BASH_REMATCH[1]})) qn="${BASH_REMATCH[2]}" c="${BASH_REMATCH[3]}"
    [ "$age" -ge 0 ] && [ "$age" -le 86400 ] || fail "the load test result is ${age} s old, not from the last day: run claude-vm loadtest again"
    [ "$(grep -c '^QRUN_SLOTS=' "$VMCONF")" = 1 ] && [ "$(grep -c '^RC_CAPACITY=' "$VMCONF")" = 1 ] || fail "$VMCONF needs exactly one QRUN_SLOTS= and one RC_CAPACITY= line"
    if [ "$QRUN_SLOTS $RC_CAPACITY" != "$qn $c" ]; then
      sed -e "s/^QRUN_SLOTS=.*/QRUN_SLOTS=$qn/" -e "s/^RC_CAPACITY=.*/RC_CAPACITY=$c/" "$VMCONF" >"$VMCONF.new" && chmod 644 "$VMCONF.new" &&
        cp -p "$VMCONF" "$VMCONF.prev" && mv -f "$VMCONF.new" "$VMCONF" || fail "cannot write $VMCONF"
      echo "apply-loadtest: $VMCONF: QRUN_SLOTS $QRUN_SLOTS to $qn, RC_CAPACITY $RC_CAPACITY to $c (the old file: $VMCONF.prev)"
    fi
    s0="$(vm "cat /var/lib/claude-vm/setup.sha" 2>/dev/null)" || s0=""
    "$SRC/install.sh" || fail "the install did not finish (above): $VMCONF has the new values; run sudo claude-vm-install again"
    s1="$(vm "cat /var/lib/claude-vm/setup.sha" 2>/dev/null)" || s1=""
    if [[ "$s0" =~ ^[0-9a-f]{64}$ ]] && [ "$s0" = "$s1" ]; then
      echo "qrun slots $qn, capacity $c: the guest setup did not change, its session units run on"
    else
      rm -f "$VMENABLED" "$PASS"
      vm "$(uoff $ALLUNITS)" || fail "the guest setup changed but the session units did not stop in the VM (above): run sudo claude-vm verify"
      echo "qrun slots $qn, capacity $c: the guest setup changed, so its session units are stopped and disabled: run sudo claude-vm verify, then sudo claude-vm enable"
    fi ;;
  wifi-test)
    # The watchdog's restart, run now under systemd (an ssh drop cannot cut it); the result goes to the journal.
    args $# 0 0
    [ "$me" = root ] || fail "run with sudo"
    systemd-run --quiet --collect --unit "wifi-test-$(date +%s)" /usr/local/sbin/wifi-watchdog --test || fail "systemd-run did not start the test"
    echo "wifi-test started: the Wi-Fi drops for a few seconds. In 2 minutes: journalctl -t wifi-watchdog -n 5 -o cat" ;;
  start)
    # W195: the work (claude-vm-guard.sh start-vm) runs in a unit of its own, so a dropped ssh ends only this wait. The
    # unit's fixed name is the lock against two at once, its ExecStopPost starts the guard however the work ended
    # (SIGKILL too), and its own journal name picks out this run's lines.
    args $# 0 0
    [ "$me" = root ] || fail "run with sudo"
    id="claude-vm-start-$(date +%s)-$$" rc=0
    echo "$NAME: starting $VM_NAME under its guard: up to 8 minutes (it goes on if this window closes: journalctl -u claude-vm-start)"
    err="$(systemd-run --quiet --wait --collect --unit=claude-vm-start -p RuntimeMaxSec=900 -p "SyslogIdentifier=$id" \
      -p "ExecStopPost=/usr/bin/systemctl start claude-vm-guard.service" "$SRC/claude-vm-guard.sh" start-vm 2>&1 </dev/null)" || rc=$?
    journalctl --sync >/dev/null 2>&1 || true
    out="$(journalctl -q --no-pager -o cat -u claude-vm-start.service -t "$id" 2>/dev/null | clean)" || out=""
    if [ -z "$out" ]; then
      ! is_running claude-vm-start.service || fail "another start runs already: watch it with journalctl -u claude-vm-start, then sudo claude-vm status"
      fail "the start left no line in the journal (code $rc${err:+, $(tail -1 <<<"$err" | clean)}): look with sudo claude-vm status"
    fi
    printf '%s\n' "$out"
    [ "$rc" = 0 ] || grep -q ': FAIL: ' <<<"$out" || echo "$NAME: FAIL: the start ended early (code $rc): look with sudo claude-vm status, then run it again"
    exit "$rc" ;;
  *) usage ;;
esac
