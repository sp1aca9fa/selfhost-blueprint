#!/usr/bin/env bash
# Claude's VM, the guest side of stage 1 (A75 plan sections 3, 4, 6, 7). Root, in the VM. install.sh copies
# this folder to /usr/local/lib/claude-vm with setup.env (SIGNIN_MODE, RC_REPOS, RC_CAPACITY from the
# host's conf; QRUN_SLOTS, qrun's slots; FETCH_PUBKEY, the host's restricted key for vm-git-serve;
# PUSHER_PUBKEY, optional, the box's push gate's key, W99) and runs:   guest-setup.sh --stamp <sha256 of what it copied>
# `guest-setup.sh --remove-git-wrapper` (install.sh --uninstall) stops and disables the session units, takes
# the git wrapper (and its exec path) out of /usr/bin, /usr/local/bin and /opt/claude-vm and then the diversion, so the
# package's git is /usr/bin/git again (fix 1b item 25, fix 3 item 6).
# Steps, each looking first: checks on claude; tools as claude (nvm Node, Claude Code), root copies of node
# and pnpm; bwrap probe; root files (hooks, CLAUDE.md, units never enabled here, repos.conf, commands);
# claude's home files root-owned; public clones; deploy keys and submodule addresses; trust; the settings.
# Prints "deploy key for <repo>: <key>  add at <URL>" per private repo, then "guest-setup: OK" and writes
# the stamp, or stops at the first failure with "guest-setup: FAIL: <why>" and no stamp.
set -euo pipefail
NAME=guest-setup
. "$(dirname "$(readlink -f "$0")")/guest-common.sh"
# a123 (plan D8): sshd drop-ins change only through sshd_apply; a change cut off by an exit or a signal is undone
# (sshd_recover) before this script ends, and again at the start of the next apply.
SSHD_ROOT="$R"
. "$GLIB/sshd-apply.sh"
. "$GLIB/term-setup.sh"
trap 'sshd_recover || true; rm -rf -- "$GTM"; linger' EXIT
trap 'exit 129' HUP
trap 'exit 130' INT
trap 'exit 143' TERM
# nvm v0.41.0 (2026-12-03): the tag's commit, checked after the clone.
NVM_TAG=v0.41.0 NVM_COMMIT=4e8758a801eea9479b32a904f31093e410ddaba4
# GitHub's ssh host key (https://api.github.com/meta, checked 2026-12-03): no first-use trust.
GH_HOSTKEY="ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl"
SHA=""
# G52 fix 1 item 8: a unit is disabled by removing its links here, never by `systemctl disable` (pid 1 would write
# in /etc/systemd/system, which the guard takes as the VM's own act; this script's rm is vmadmin's).
unlink_units() {
  local u x
  for u in "$@"; do for x in "$R"/etc/systemd/system/*.wants/"$u"; do [ ! -e "$x" ] && [ ! -L "$x" ] || rm -f "$x" || return 1; done; done
  systemctl daemon-reload
}
if [ $# = 1 ] && [ "$1" = --remove-git-wrapper ]; then
  [ "$(id -u)" = 0 ] || fail "run as root"
  # The session units first (fix 3 item 6): a session running on would find the package's git with no wrapper.
  # Every enabled one is disabled, every loaded one stopped; the next setup's stamp differs, so they stay off
  # until claude-vm verify and enable.
  units=()
  for x in "$R"/etc/systemd/system/*.wants/claude-rc@*.service "$R"/etc/systemd/system/*.wants/claude-tmux@*.service "$R"/etc/systemd/system/*.wants/claude-term@*.service; do
    [ -e "$x" ] || [ -L "$x" ] || continue
    printf '%s\n' "${units[@]}" | grep -qxF -- "${x##*/}" || units+=("${x##*/}")
  done
  [ "${#units[@]}" = 0 ] || unlink_units "${units[@]}" || fail "could not disable ${units[*]}: the git wrapper stays"
  systemctl stop 'claude-rc@*.service' 'claude-tmux@*.service' 'claude-term@*.service' || fail "could not stop the session units: the git wrapper stays"
  rm -f "$STAMP"
  for p in "$R/usr/bin/git" "$R/usr/local/bin/git" "$OPT/bin/git"; do ! cmp -s "$GLIB/git-wrapper.sh" "$p" || rm -f "$p"; done
  [ ! -e "$OPT/bin/git" ] && [ ! -L "$OPT/bin/git" ] || fail "$OPT/bin/git is not the git wrapper: left in place"
  rm -rf "$OPT/git-exec"
  if [ "$(dpkg-divert --truename /usr/bin/git)" = /usr/bin/git.distrib ]; then
    [ ! -e "$R/usr/bin/git" ] && [ ! -L "$R/usr/bin/git" ] || fail "/usr/bin/git is not the git wrapper: the diversion stays (dpkg-divert --list /usr/bin/git)"
    dpkg-divert --quiet --local --rename --remove /usr/bin/git || fail "dpkg-divert did not remove the diversion of /usr/bin/git"
  fi
  rm -f "$STAMP"
  echo "$NAME: OK: the git wrapper and its diversion removed; /usr/bin/git is the package's"
  exit 0
fi
# vm-bundle criterion 4 (plan F7): `guest-setup.sh --stop-sessions`, run by install.sh from the new tree
# (/usr/local/lib/claude-vm.new) before guest-update.sh changes any file of /usr/local/lib/claude-vm: every session
# unit disabled (its links removed, as above) and stopped, then the session-facing links into that folder (qrun,
# push-request, todo-file) removed, and the stamp, so no session runs on a tree being updated and a cut-off update
# is set up again by the next install. The links and units come back from this script's --stamp run, then verify
# and enable. A stop that fails leaves the links and the folder as they were (the install stops before its update).
if [ $# = 1 ] && [ "$1" = --stop-sessions ]; then
  [ "$(id -u)" = 0 ] || fail "run as root"
  units=()
  for x in "$R"/etc/systemd/system/*.wants/claude-rc@*.service "$R"/etc/systemd/system/*.wants/claude-tmux@*.service "$R"/etc/systemd/system/*.wants/claude-term@*.service; do
    [ -e "$x" ] || [ -L "$x" ] || continue
    printf '%s\n' "${units[@]}" | grep -qxF -- "${x##*/}" || units+=("${x##*/}")
  done
  [ "${#units[@]}" = 0 ] || unlink_units "${units[@]}" || fail "could not disable ${units[*]}: the guest files stay as they are"
  systemctl stop 'claude-rc@*.service' 'claude-tmux@*.service' 'claude-term@*.service' || fail "could not stop the session units: the guest files stay as they are"
  rm -f "$STAMP"
  # the links point at the installed folder, never at this script's .new copy
  for l in qrun.sh:qrun push-request.sh:push-request todo-file.py:todo-file; do
    [ "$(readlink "$R/usr/local/bin/${l#*:}" 2>/dev/null)" != "${GLIB%.new}/${l%%:*}" ] || rm -f "$R/usr/local/bin/${l#*:}" || fail "could not remove /usr/local/bin/${l#*:}"
  done
  echo "$NAME: OK: session units stopped and disabled, their links removed (qrun, push-request, todo-file)"
  exit 0
fi
# a123 (R1-5): `guest-setup.sh --phone-off`, run by the box's `claude-vm phone-off` and by install.sh while the box's
# phone-off mark stands: the phone terminal's units stopped and disabled, vmterm's key and AllowUsers token removed.
if [ $# = 1 ] && [ "$1" = --phone-off ]; then
  [ "$(id -u)" = 0 ] || fail "run as root"
  term_off
  exit 0
fi
[ $# = 2 ] && [ "$1" = --stamp ] && [[ "$2" =~ ^[0-9a-f]{64}$ ]] && SHA="$2" || { echo "usage: guest-setup.sh --stamp <sha256> | --remove-git-wrapper | --stop-sessions | --phone-off" >&2; exit 2; }
[ "$(id -u)" = 0 ] || fail "run as root"

# setup.env: read, never sourced; each value checked.
SIGNIN_MODE="" RC_REPOS="" RC_CAPACITY="" QRUN_SLOTS="" FETCH_PUBKEY="" PUSHER_PUBKEY="" PHONE_PUBKEY="" SANDBOX_ALLOW_GITHUB=no SIGNIN_PROXY=off
while IFS='=' read -r k v; do
  v="${v%\"}" v="${v#\"}"
  case "$k" in SIGNIN_MODE) SIGNIN_MODE="$v" ;; RC_REPOS) RC_REPOS="$v" ;; RC_CAPACITY) RC_CAPACITY="$v" ;; QRUN_SLOTS) QRUN_SLOTS="$v" ;; FETCH_PUBKEY) FETCH_PUBKEY="$v" ;; PUSHER_PUBKEY) PUSHER_PUBKEY="$v" ;; PHONE_PUBKEY) PHONE_PUBKEY="$v" ;; SANDBOX_ALLOW_GITHUB) SANDBOX_ALLOW_GITHUB="$v" ;; SIGNIN_PROXY) SIGNIN_PROXY="$v" ;; "" | \#*) ;; *) fail "setup.env: unknown key '$k'" ;; esac
done <"$GLIB/setup.env"
[ "$SIGNIN_MODE" = login ] || [ "$SIGNIN_MODE" = token ] || fail "setup.env: SIGNIN_MODE '$SIGNIN_MODE' is not login or token"
# G51: the sessions reach github.com only when the owner's conf says yes (no when the key is absent).
[ "$SANDBOX_ALLOW_GITHUB" = no ] || [ "$SANDBOX_ALLOW_GITHUB" = yes ] || fail "setup.env: SANDBOX_ALLOW_GITHUB '$SANDBOX_ALLOW_GITHUB' is not no or yes"
# W107: off, or the box's bridge address and the proxy's port; on, signin-ca.pem beside this script is one certificate
[ "$SIGNIN_PROXY" = off ] || [[ "$SIGNIN_PROXY" =~ ^([0-9]{1,3}\.){3}[0-9]{1,3}:[1-9][0-9]{3,4}$ ]] || fail "setup.env: SIGNIN_PROXY '$SIGNIN_PROXY' is not off or <ipv4>:<port>"
[ "$SIGNIN_PROXY" = off ] || { [ -f "$GLIB/signin-ca.pem" ] && [ ! -L "$GLIB/signin-ca.pem" ] && [ "$(grep -c -- '-----BEGIN CERTIFICATE-----' "$GLIB/signin-ca.pem")" = 1 ] && ! grep -q -- 'PRIVATE KEY' "$GLIB/signin-ca.pem"; } ||
  fail "SIGNIN_PROXY is on but signin-ca.pem is not one certificate"
# G52 hole 9: with it on, the host wall drops the VM's direct web way: root's fetches as claude go through the proxy.
proxy_env "$SIGNIN_PROXY"
[[ "$RC_CAPACITY" =~ ^[1-9]$ ]] || fail "setup.env: RC_CAPACITY '$RC_CAPACITY' is not 1-9"
[[ "$QRUN_SLOTS" =~ ^[1-9]$ ]] || fail "setup.env: QRUN_SLOTS '$QRUN_SLOTS' is not 1-9"
read -ra RCR <<<"$RC_REPOS"
[ "${#RCR[@]}" -gt 0 ] || fail "setup.env: RC_REPOS is empty"
[[ "$FETCH_PUBKEY" =~ ^ssh-ed25519\ AAAAC3NzaC1lZDI1NTE5[A-Za-z0-9+/]{48,80}=*$ ]] || fail "setup.env: FETCH_PUBKEY is not an ssh-ed25519 key"
# W99 (plan 1.9.8): the push gate's own key, absent or empty while the gate is off; never the fetch key, whose
# line allows bundles and heads.
[ -z "$PUSHER_PUBKEY" ] || [[ "$PUSHER_PUBKEY" =~ ^ssh-ed25519\ AAAAC3NzaC1lZDI1NTE5[A-Za-z0-9+/]{48,80}=*$ ]] || fail "setup.env: PUSHER_PUBKEY is not an ssh-ed25519 key"
[ -z "$PUSHER_PUBKEY" ] || [ "${PUSHER_PUBKEY#* }" != "${FETCH_PUBKEY#* }" ] || fail "setup.env: PUSHER_PUBKEY is FETCH_PUBKEY (the push gate needs a key of its own)"
# a123: the phone's key for Claude's terminal (the box's contract: "ssh-ed25519 <b64> claude-vm-phone"), absent or
# empty while the route is off; only its first two words are used. Never the fetch or the pusher key.
[ -z "$PHONE_PUBKEY" ] || [[ "$PHONE_PUBKEY" =~ ^ssh-ed25519\ AAAAC3NzaC1lZDI1NTE5[A-Za-z0-9+/]{48,80}=*(\ [^[:space:]]+)?$ ]] || fail "setup.env: PHONE_PUBKEY is not an ssh-ed25519 key"
read -r a b _ <<<"$PHONE_PUBKEY" || true
PHONE_KEY="${a:-} ${b:-}"
for k in "$FETCH_PUBKEY" "$PUSHER_PUBKEY"; do k="${k#* }"; [ -z "$PHONE_PUBKEY" ] || [ -z "$k" ] || [ "${k%% *}" != "${b:-}" ] || fail "setup.env: PHONE_PUBKEY is the fetch or the pusher key (the phone needs a key of its own)"; done

# A setup that changes (another stamp) is one verify never saw (fix 1b item 11): its session units stop and
# are disabled first; `claude-vm verify`, then `claude-vm enable`, start them again. The old stamp goes too,
# so a run cut short here does the same next time.
old="$(cat "$STAMP" 2>/dev/null)" || old=""
if [ -n "$old" ] && [ "$old" != "$SHA" ]; then
  units=()
  for r in "${RCR[@]}"; do
    for t in claude-rc@ claude-tmux@ claude-term@; do [ ! -e "$R/etc/systemd/system/$t.service" ] || units+=("$t$r.service"); done
  done
  for x in "$R"/etc/systemd/system/*.wants/claude-rc@*.service "$R"/etc/systemd/system/*.wants/claude-tmux@*.service "$R"/etc/systemd/system/*.wants/claude-term@*.service; do
    [ -e "$x" ] || [ -L "$x" ] || continue
    printf '%s\n' "${units[@]}" | grep -qxF -- "${x##*/}" || units+=("${x##*/}")
  done
  if [ "${#units[@]}" -gt 0 ]; then
    { unlink_units "${units[@]}" && systemctl stop --quiet "${units[@]}"; } || fail "could not stop and disable ${units[*]}: the old setup stays"
  fi
  rm -f "$STAMP"
  CHANGED=1
  echo "$NAME: the setup changed: its session units are stopped and disabled until claude-vm verify, then claude-vm enable"
fi

# --- claude: a plain user. No sudo, no other group, no credential store for git. ---
id claude >/dev/null 2>&1 || fail "no user claude (cloud-init did not finish?)"
[ "$(id -nG claude)" = claude ] || fail "claude is in groups '$(id -nG claude)', not only claude"
s="$(sudo -l -U claude 2>&1)" || true
grep -q "is not allowed to run sudo" <<<"$s" || fail "sudo -l -U claude does not say 'not allowed': $(head -1 <<<"$s")"
for x in .git-credentials .netrc .config/git/credentials; do [ ! -e "$H/$x" ] || fail "$CH/$x exists: no git credential may be in the VM"; done
[ -z "$(gitc - config --get-all credential.helper 2>/dev/null)" ] || fail "git as claude has a credential.helper"

install -d -m 755 "$ETC" "$CC" "$CC/hooks" "$R/usr/local/sbin" "$R/usr/local/bin" "$(dirname "$STAMP")"
# G52 hole 9 fix C4: everything that points the VM's web calls at the proxy (or back off it) is in place before the
# first fetch below (nvm, corepack, the installer, apt-get), so a setup that fails at a fetch still leaves apt,
# the sessions' ssh and the next run on the right way: the kit CA, signin-proxy.conf, apt's proxy file, the
# VM's own wall, and the ProxyCommand lines of an existing ~/.ssh/config (the whole file is written again below).
t="$(mktemp)"
if [ "$SIGNIN_PROXY" = off ]; then rm -f "$CC/signin-ca.pem"; else put "$GLIB/signin-ca.pem" "$CC/signin-ca.pem" 644; fi
printf 'SIGNIN_PROXY=%s\n' "$SIGNIN_PROXY" >"$t"
put "$t" "$ETC/signin-proxy.conf" 644
# G52 hole 9: apt (unattended-upgrades too) through the proxy when it is on: plain http by its relay, https by
# CONNECT; one request per connection, so no pipelining. Off: the file is gone and apt goes direct as before.
if [ "$SIGNIN_PROXY" = off ]; then
  [ ! -e "$R/etc/apt/apt.conf.d/51claude-vm-proxy" ] || { CHANGED=1; rm -f "$R/etc/apt/apt.conf.d/51claude-vm-proxy"; }
else
  cat >"$t" <<EOF
// written by guest-setup.sh (G52 hole 9): the box's sign-in proxy is the VM's only web way out
Acquire::http::Proxy "http://$SIGNIN_PROXY";
Acquire::https::Proxy "http://$SIGNIN_PROXY";
Acquire::http::Pipeline-Depth "0";
EOF
  put "$t" "$R/etc/apt/apt.conf.d/51claude-vm-proxy" 644
fi
# W107 chunk C: the VM's own wall as install.sh rendered it (the sign-in proxy's port open only with the proxy on).
# A changed wall is loaded before it is put, so a file that does not load never replaces the one that does.
! grep -q '@[A-Z0-9_]*@' "$GLIB/guest-wall.nft" || fail "guest-wall.nft in the setup bundle is not rendered: run sudo claude-vm-install again"
if ! cmp -s "$GLIB/guest-wall.nft" "$ETC/guest-wall.nft"; then
  nft -f "$GLIB/guest-wall.nft" || fail "the VM's own wall did not load (nft -f above): /etc/claude-vm/guest-wall.nft keeps the last one"
fi
put "$GLIB/guest-wall.nft" "$ETC/guest-wall.nft" 644
PXC=""
[ "$SIGNIN_PROXY" = off ] || PXC="  ProxyCommand /usr/bin/socat - PROXY:${SIGNIN_PROXY%:*}:%h:%p,proxyport=${SIGNIN_PROXY##*:}
"
c="$H/.ssh/config"
if [ -d "$H/.ssh" ] && [ ! -L "$H/.ssh" ] && [ "$(stat -c '%U %a' "$H/.ssh")" = "root 755" ] && [ -f "$c" ] && [ ! -L "$c" ]; then
  PXC="$PXC" awk '/^  ProxyCommand /{ next } { print } /^  HostKeyAlgorithms ssh-ed25519$/{ printf "%s", ENVIRON["PXC"] }' "$c" >"$t"
  put "$t" "$c" 644
fi
rm -f "$t"
# W148: the sessions' folder (guest-common's SCONF) and its copy of repos.conf, from the same source as root's.
# W135 part 2b (plan C2): also todo.conf, which todo-file reads to find a session's list.
[ ! -L "$SCONF" ] || fail "${SCONF#"$R"} is a link"
[ -d "$SCONF" ] || [ ! -e "$SCONF" ] || fail "${SCONF#"$R"} is not a folder"
[ -d "$SCONF" ] || { CHANGED=1; mkdir -m 755 "$SCONF"; }
fix root 755 "$SCONF"
# Nothing else in it (spec criterion 2; vm-verify fails on any other entry): rm takes a link itself, never its target.
while IFS= read -r -d '' x; do CHANGED=1; rm -rf -- "$x"; done < <(find "$SCONF" -mindepth 1 -maxdepth 1 ! -name qrun.conf ! -name repos.conf ! -name todo.conf -print0)
put "$GLIB/repos.conf" "$REPOS_CONF" 644
put "$GLIB/repos.conf" "$SCONF/repos.conf" 644
fix root 644 "$SCONF/repos.conf"
put "$GLIB/todo.conf" "$TODO_CONF" 644
put "$GLIB/todo.conf" "$SCONF/todo.conf" 644
fix root 644 "$SCONF/todo.conf"
read_repos
read_todo
# Every folder recorded at the last setup is as recorded, before any git runs in a repo (fix 2 item 3).
check_gitdirs
for r in "${RCR[@]}"; do
  ok=0
  for i in "${!REPO[@]}"; do [ "${REPO[$i]}" != "$r" ] || [ -n "${PARENT[$i]}" ] || ok=1; done
  [ "$ok" = 1 ] || fail "RC_REPOS names '$r', which repos.conf does not list as a top-level repo"
done

# --- tools as claude (before claude's shell files turn root-owned). ---
if [ ! -d "$H/.nvm" ]; then
  CHANGED=1
  GT=1800 gitc "$H/.nvm" clone --quiet --depth 1 --branch "$NVM_TAG" https://github.com/nvm-sh/nvm.git "$H/.nvm" || fail "cannot clone nvm $NVM_TAG"
fi
c="$(gitc "$H/.nvm" -C "$H/.nvm" rev-parse HEAD 2>/dev/null)" || c=""
[ "$c" = "$NVM_COMMIT" ] || fail "$CH/.nvm is at '$c', not nvm $NVM_TAG ($NVM_COMMIT): remove it and run setup again"
NODE="$R$NODEDIR/bin/node"
if [ ! -x "$NODE" ]; then
  CHANGED=1
  # PROFILE=/dev/null: nvm edits no shell file.
  asc /bin/bash -c 'export NVM_DIR="$1" PROFILE=/dev/null; . "$1/nvm.sh" --no-use && nvm install "$2" >/dev/null' _ "$H/.nvm" "$NODE_VERSION" ||
    fail "nvm install $NODE_VERSION failed"
fi
v="$(asc "$NODE" --version 2>/dev/null)" || v=""
[ "$v" = "v$NODE_VERSION" ] || fail "node in $NODEDIR says '$v', not v$NODE_VERSION"
# Root's copy of node runs the managed hooks: no session can swap it.
put "$NODE" "$OPT/node" 755
# pnpm through corepack, fetched as claude into a new folder, then made root's (no root ever runs code
# from claude's files): sessions use it read-only through COREPACK_HOME.
# pnpm 12 fetches its native part on the first run, so it runs once here (A84: sessions saw EROFS fetching it).
if [ ! -d "$OPT/corepack/v1/pnpm/$PNPM_VERSION" ] || [ ! -e "$OPT/corepack/.ran-$PNPM_VERSION" ]; then
  CHANGED=1
  rm -rf "$OPT/corepack.new"
  install -d -m 755 "$OPT"
  install -d -m 700 "$OPT/corepack.new"
  chown claude:claude "$OPT/corepack.new"
  asc /usr/bin/env COREPACK_HOME="$OPT/corepack.new" COREPACK_ENABLE_DOWNLOAD_PROMPT=0 "$R$NODEDIR/bin/corepack" install -g "pnpm@$PNPM_VERSION" ||
    fail "corepack could not fetch pnpm@$PNPM_VERSION"
  [ -d "$OPT/corepack.new/v1/pnpm/$PNPM_VERSION" ] || fail "corepack left no pnpm $PNPM_VERSION in $OPT/corepack.new"
  # From /: corepack reads .corepack.env in the current folder (root's, which claude cannot open).
  asc /usr/bin/env -C / COREPACK_HOME="$OPT/corepack.new" COREPACK_ENABLE_DOWNLOAD_PROMPT=0 PATH="$R$NODEDIR/bin:/usr/bin:/bin" "$R$NODEDIR/bin/corepack" pnpm --version >/dev/null ||
    fail "pnpm $PNPM_VERSION does not run from $OPT/corepack.new"
  : >"$OPT/corepack.new/.ran-$PNPM_VERSION"
  chown -R root:root "$OPT/corepack.new"
  chmod -R go-w,a+rX "$OPT/corepack.new"
  chmod 755 "$OPT/corepack.new"
  rm -rf "$OPT/corepack"
  mv "$OPT/corepack.new" "$OPT/corepack"
fi
[ -e "$R$NODEDIR/bin/pnpm" ] || { CHANGED=1; asc "$R$NODEDIR/bin/corepack" enable pnpm || fail "corepack enable pnpm failed"; }
# Claude Code by the native installer (it updates itself), downloaded whole before it runs.
if [ ! -x "$H/.local/bin/claude" ]; then
  CHANGED=1
  # G52 hole 9: through the proxy, claude.ai's names come under leaves of the box's kit CA (name-constrained to the
  # Anthropic names); the installer fetches only from them (claude.ai, downloads.claude.ai), so it trusts that CA alone.
  KCA=(); [ "$SIGNIN_PROXY" = off ] || KCA=(--cacert "$GLIB/signin-ca.pem")
  asc /usr/bin/curl -fsSL --proto '=https' "${KCA[@]}" -o "$H/.claude-install.sh" https://claude.ai/install.sh || fail "cannot download the Claude Code installer"
  ( [ "$SIGNIN_PROXY" = off ] || AS+=("CURL_CA_BUNDLE=$GLIB/signin-ca.pem" "NODE_EXTRA_CA_CERTS=$GLIB/signin-ca.pem")
    asc /bin/bash "$H/.claude-install.sh" ) || { rm -f "$H/.claude-install.sh"; fail "the Claude Code installer failed"; }
  rm -f "$H/.claude-install.sh"
fi
v="$(asc "$H/.local/bin/claude" --version 2>/dev/null)" || v=""
[ -n "$v" ] || fail "claude --version gives nothing"
echo "$NAME: Claude Code $v, node v$NODE_VERSION, pnpm $PNPM_VERSION"

# --- the sandbox needs bwrap to make a user namespace as claude (Ubuntu 24.04 restricts them). ---
probe() { asc /usr/bin/bwrap --unshare-user --unshare-net --dev-bind / / /bin/true >/dev/null 2>&1; }
if ! probe; then
  CHANGED=1
  put "$GLIB/apparmor-bwrap" "$R/etc/apparmor.d/bwrap" 644
  apparmor_parser -r "$R/etc/apparmor.d/bwrap" || fail "apparmor_parser did not load /etc/apparmor.d/bwrap"
  probe || fail "bwrap still cannot make a user namespace as claude: the sandbox would not start"
  echo "$NAME: added the AppArmor profile for bwrap"
fi

# --- root's files ---
put "$GLIB/hook-dispatch.sh" "$CC/hooks/dispatch" 755
# Claude Code's git, first in the units' PATH (fix 1a item 1); its list is written below, after the clones.
# Also at /usr/bin/git and /usr/local/bin/git (fix 1b item 25): the package's git diverted to
# /usr/bin/git.distrib (an upgrade of git writes there, never over the wrapper), which the wrapper and
# root's scripts run.
put "$GLIB/git-wrapper.sh" "$OPT/bin/git" 755
if [ "$(dpkg-divert --truename /usr/bin/git)" != /usr/bin/git.distrib ]; then
  CHANGED=1
  dpkg-divert --quiet --local --rename --divert /usr/bin/git.distrib --add /usr/bin/git || fail "dpkg-divert could not divert /usr/bin/git"
fi
put "$GLIB/git-wrapper.sh" "$R/usr/bin/git" 755
put "$GLIB/git-wrapper.sh" "$R/usr/local/bin/git" 755
realgit
# The wrapper's exec path (fix 3 item 1): every entry of the package's (git --exec-path) linked by its name,
# but `git`, which is the wrapper, so the gits a git starts meet the wrapper too. Root's, rebuilt when the
# package's entries change (a git upgrade); root's scripts run the package's git with its own exec path.
src="$("$GITREAL" --exec-path)" && [ -d "$src" ] || fail "$GITREAL --exec-path names no folder"
want="$(for x in "$src"/*; do [ "${x##*/}" = git ] || printf '%s\t%s\n' "${x##*/}" "$x"; done; printf 'git\t%s\n' "$OPT/bin/git")"
have="$([ ! -d "$OPT/git-exec" ] || for x in "$OPT/git-exec"/*; do printf '%s\t%s\n' "${x##*/}" "$(readlink "$x")"; done)"
if [ "$(sort <<<"$want")" != "$(sort <<<"$have")" ] || [ -L "$OPT/git-exec" ] || [ "$(stat -c '%U %a' "$OPT/git-exec")" != "root 755" ]; then
  CHANGED=1
  rm -rf "$OPT/git-exec.new"
  install -d -m 755 "$OPT/git-exec.new"
  while IFS=$'\t' read -r n x; do ln -s "$x" "$OPT/git-exec.new/$n"; done <<<"$want"
  rm -rf "$OPT/git-exec"
  mv -T "$OPT/git-exec.new" "$OPT/git-exec"
fi
for d in "$GLIB"/hooks/*/; do
  for s in "$d"*; do [ ! -f "$s" ] || put "$s" "$CC/hooks/$(basename "$d")/$(basename "$s")" 644; done
done
put "$GLIB/managed-CLAUDE.md" "$CC/CLAUDE.md" 644
t="$(mktemp)"
printf 'RC_CAPACITY=%s\n' "$RC_CAPACITY" >"$t"
put "$t" "$ETC/rc.conf" 644
printf 'SANDBOX_ALLOW_GITHUB=%s\n' "$SANDBOX_ALLOW_GITHUB" >"$t"
put "$t" "$ETC/sandbox.conf" 644
rm -f "$t"
U=0
for u in claude-rc@.service claude-tmux@.service; do c0="$CHANGED"; CHANGED=0; put "$GLIB/$u" "$R/etc/systemd/system/$u" 644; [ "$CHANGED" = 0 ] || U=1; CHANGED=$((c0 | CHANGED)); done
# A84: the slices Claude's work runs in, each capped below the VM's memory (claude-work.slice).
for u in 'system-claude\x2drc.slice' 'system-claude\x2dtmux.slice' 'system-claude\x2dvm\x2dloadtest.slice'; do
  c0="$CHANGED"; CHANGED=0; put "$GLIB/claude-work.slice" "$R/etc/systemd/system/$u" 644; [ "$CHANGED" = 0 ] || U=1; CHANGED=$((c0 | CHANGED))
done
c0="$CHANGED"; CHANGED=0; put "$GLIB/claude-tmux.tmpfiles" "$R/etc/tmpfiles.d/claude-tmux.conf" 644
[ "$CHANGED" = 0 ] || systemd-tmpfiles --create /etc/tmpfiles.d/claude-tmux.conf
CHANGED=$((c0 | CHANGED))
[ "$U" = 0 ] || systemctl daemon-reload
# a123: Claude's terminal from the phone: its unit, slice, tmpfiles, attach link and per-repo confs (term-setup.sh).
term_files
# qrun (plan section 9): the slot count, and one lock file per slot, made now and at each boot (tmpfiles.d).
t="$(mktemp)"
printf 'QRUN_SLOTS=%s\n' "$QRUN_SLOTS" >"$t"
put "$t" "$SCONF/qrun.conf" 644
fix root 644 "$SCONF/qrun.conf"
# W148: the old copy, which sessions cannot read; qrun was its only reader. The new one first, so a setup that
# stops between the two leaves both.
if [ -e "$ETC/qrun.conf" ] || [ -L "$ETC/qrun.conf" ]; then CHANGED=1; rm -f "$ETC/qrun.conf"; fi
{ echo "d /run/qrun 0755 root root -"; for ((i = 1; i <= QRUN_SLOTS; i++)); do echo "f /run/qrun/slot.$i 0644 root root -"; done; } >"$t"
c0="$CHANGED"; CHANGED=0; put "$t" "$R/etc/tmpfiles.d/claude-qrun.conf" 644
[ "$CHANGED" = 0 ] || systemd-tmpfiles --create /etc/tmpfiles.d/claude-qrun.conf
CHANGED=$((c0 | CHANGED))
rm -f "$t"
[ "$(readlink "$R/usr/local/bin/qrun" 2>/dev/null)" = "$GLIB/qrun.sh" ] || { CHANGED=1; ln -sfn "$GLIB/qrun.sh" "$R/usr/local/bin/qrun"; }
# --- G52 part 2: the watch. auditd with the tripwire rules (locked until a boot), no ptrace, and the stream
# to the box. A rule change while the loaded rules are locked takes effect at the VM's next boot. ---
if ! command -v auditctl >/dev/null; then
  CHANGED=1
  DEBIAN_FRONTEND=noninteractive apt-get -o DPkg::Lock::Timeout=600 install -y -q auditd >/dev/null || fail "apt-get could not install auditd"
fi
# snapd's own updates replace mounts and binaries on its schedule, reading on the box as tampering (G52 plan
# review 7): a VM has no snaps. With the guard's rules loaded or locked (a VM past its first setup), dpkg's purge
# scripts write in the watched /etc/systemd/system after their parent is gone, a false trip mid-dpkg (W109 review):
# refused there (audit_guarded, unreadable counts), before any apt-get; snapd back in such a VM needs a new one.
if command -v snap >/dev/null; then
  ! audit_guarded || fail "snapd is back in a VM whose audit rules are loaded, locked or unreadable: its purge would write in the guarded /etc/systemd/system (a guard trip); make a new VM (docs/home-server.md section 10)"
  CHANGED=1
  DEBIAN_FRONTEND=noninteractive apt-get -o DPkg::Lock::Timeout=600 purge -y -q snapd >/dev/null || fail "apt-get could not purge snapd"
fi
# W109: snapd's and fwupd's units call hosts outside ALLOW_DOMAINS (the fence refuses, the box alerts): masked,
# as user-data's bootcmd masks them from the first boot (a VM made before it gets them here). fwupd is not
# purged (its dpkg scripts write in the watched /etc/systemd/system: a false trip with the rules locked); masked,
# it cannot start, D-Bus activation included. Links made here, only where missing (pid 1's would trip).
# W113: Ubuntu Pro's units (apt-news, esm-cache, ua-timer, ubuntu-advantage) and motd-news's too (contracts.canonical.com).
# Then pid 1's own view, on every run (W109 review): a reload that failed or never ran (a run cut short) is made
# now, and a unit masked while it ran (a VM made before W109: fwupd-refresh.timer, fwupd.service) is stopped; a
# stop writes nothing under /etc/systemd/system. An unreadable state counts as unmasked and running.
NOSNAP=(snapd.socket snapd.service snapd.seeded.service snapd.snap-repair.timer fwupd.service fwupd-refresh.timer fwupd-refresh.service apt-news.service esm-cache.service ua-timer.timer ua-timer.service motd-news.timer motd-news.service ubuntu-advantage.service)
for u in "${NOSNAP[@]}"; do
  [ "$(readlink "$R/etc/systemd/system/$u")" = /dev/null ] && continue
  CHANGED=1
  ln -sfn /dev/null "$R/etc/systemd/system/$u" || fail "could not mask $u"
done
unit_state() { # <unit>: "<LoadState> <ActiveState>" as pid 1 has them, "- -" when unreadable
  local k v lo=- ac=-
  while IFS='=' read -r k v; do case "$k" in LoadState) lo="${v:--}" ;; ActiveState) ac="${v:--}" ;; esac; done < <(systemctl show -p LoadState -p ActiveState "$1" 2>/dev/null)
  echo "$lo $ac"
}
for u in "${NOSNAP[@]}"; do
  case "$(unit_state "$u")" in masked\ *) ;; *)
    CHANGED=1
    systemctl daemon-reload || fail "systemd did not reload: the masks of snapd, fwupd and Ubuntu Pro are not in force"
    break ;;
  esac
done
for u in "${NOSNAP[@]}"; do
  st="$(unit_state "$u")"
  lo="${st%% *}"; [ "$lo" != - ] || lo=unreadable
  [ "$lo" = masked ] || fail "systemd reloaded but $u is $lo, not masked"
  case "${st#* }" in inactive | failed) ;; *)
    CHANGED=1
    systemctl stop "$u" || fail "could not stop $u (${st#* }), masked but still running" ;;
  esac
done
put "$GLIB/claude-guard.sysctl" "$R/etc/sysctl.d/60-claude-guard.conf" 644
# G52 hole 2: cron for no user (root's own cron.d is root's); an escaped process may not leave a job behind.
t="$(mktemp)"
put "$t" "$R/etc/cron.allow" 644
rm -f "$t"
# Unattended upgrades restart neither auditd (its package also rewrites a watched unit) nor the stream: either
# reads on the box as tampering and stops the VM. auditd then updates only with a new VM; the stream at a reboot.
put "$GLIB/claude-guard-apt.conf" "$R/etc/apt/apt.conf.d/52claude-guard" 644
put "$GLIB/claude-guard-needrestart.conf" "$R/etc/needrestart/conf.d/claude-guard.conf" 644
# W195: the upgrades never reboot the VM by themselves; over the file a VM made before then has from its user-data
put "$GLIB/claude-vm-reboot.conf" "$R/etc/apt/apt.conf.d/52claude-vm-reboot" 644
# W114 gap 5: the VM journal kept on disk about 30 days (reset copies it); journald restarted only when it changed
c1="$CHANGED"; CHANGED=0
put "$GLIB/claude-guard-journald.conf" "$R/etc/systemd/journald.conf.d/60-claude-guard.conf" 644
[ "$CHANGED" = 0 ] || systemctl restart systemd-journald || fail "systemd-journald did not restart with 60-claude-guard.conf"
CHANGED=$((c1 | CHANGED))
# The file's values live now too (fix 1 items 1 and 2: io_uring off, core files nowhere); ptrace_scope 3 cannot be
# lowered, and setting it again to 3 is allowed.
if [ "$(cat "$R/proc/sys/kernel/yama/ptrace_scope" 2>/dev/null)" != 3 ] || [ "$(cat "$R/proc/sys/kernel/io_uring_disabled" 2>/dev/null)" != 2 ] ||
  [ "$(cat "$R/proc/sys/kernel/core_pattern" 2>/dev/null)" != "|/bin/false" ]; then
  CHANGED=1
  sysctl -q -p "$R/etc/sysctl.d/60-claude-guard.conf" || fail "could not set the values of /etc/sysctl.d/60-claude-guard.conf"
fi
c0="$CHANGED"; CHANGED=0
# auditd's own keys (G52 fix 2 item 3b; auditd-claude-guard.conf: q_depth, its queue for the stream's socket).
# auditd.conf has no drop-in folder: each key line there replaces the first line of that key in it (a later
# line of the same key is dropped, as it would win) or is added at its end; every other line stays as it was.
# A key is a line's first word, as auditd reads it (leading blanks skipped, up to a blank or '=').
# A change is applied as a rule change is: with the rules locked, by the boot the install makes now; else (a
# new VM's first setup) the HUP below may raise the queue (not every auditd version does on a reload), and
# verify's guest reboot, which comes before the VM is enabled, applies it in any case.
f="$R/etc/audit/auditd.conf"
[ -f "$f" ] && [ ! -L "$f" ] || fail "no $f (auditd's package)"
t="$(mktemp)"
awk 'function key(s) { sub(/^[[:space:]]+/, "", s); sub(/[[:space:]=].*/, "", s); return s }
  NR == FNR { x = key($0); if (x != "" && x !~ /^#/) { k[x] = $0; o[++n] = x } next }
  { x = key($0) }
  x != "" && (x in k) { if (!(x in d)) print k[x]; d[x] = 1; next }
  { print }
  END { for (i = 1; i <= n; i++) if (!(o[i] in d)) print k[o[i]] }' "$GLIB/auditd-claude-guard.conf" "$f" >"$t" ||
  { rm -f "$t"; fail "cannot put $GLIB/auditd-claude-guard.conf's keys in $f"; }
# W149 (spec criterion 1): a change to any of the three, with the loaded rules locked or the lock unreadable (fail
# closed: anything but exactly `enabled 0` or `1`), leaves the reboot-pending mark of this boot before the first
# write, so an install stopped anywhere from here to its reboot still reboots the VM at its next run.
if ! cmp -s "$GLIB/claude-guard.rules" "$R/etc/audit/rules.d/99-claude-guard.rules" || ! cmp -s "$GLIB/audit-af_unix.conf" "$R/etc/audit/plugins.d/af_unix.conf" ||
  ! cmp -s "$t" "$f"; then
  lk="$(auditctl -s 2>/dev/null)" || lk=""
  grep -qx 'enabled [01]' <<<"$lk" || mark_reboot ||
    { rm -f "$t"; fail "cannot write ${RBMARK#"$R"} (the install would not reboot for the new audit rules)"; }
fi
put "$GLIB/claude-guard.rules" "$R/etc/audit/rules.d/99-claude-guard.rules" 640
put "$GLIB/audit-af_unix.conf" "$R/etc/audit/plugins.d/af_unix.conf" 640
put "$t" "$f" 640
rm -f "$t"
if [ "$CHANGED" = 1 ]; then
  if auditctl -s | grep -qx 'enabled 2'; then
    echo "$NAME: the audit rules or auditd's settings changed; the loaded rules are locked, so the new ones take effect at the VM's next boot (the install reboots it now)"
  else
    augenrules --load >/dev/null || fail "augenrules could not load the audit rules"
    # auditd's unit refuses a manual stop or restart; a HUP re-reads its config and starts the socket plugin
    systemctl kill -s HUP auditd.service || fail "auditd did not re-read its config (the stream's socket)"
  fi
fi
CHANGED=$((c0 | CHANGED))
c0="$CHANGED"; CHANGED=0
put "$GLIB/claude-guard-stream.py" "$R/usr/local/sbin/claude-guard-stream" 755
put "$GLIB/claude-guard-stream.service" "$R/etc/systemd/system/claude-guard-stream.service" 644
w="$R/etc/systemd/system/multi-user.target.wants/claude-guard-stream.service"  # its enable by link (G52 fix 1 item 8)
[ "$(readlink "$w" 2>/dev/null)" = /etc/systemd/system/claude-guard-stream.service ] || { CHANGED=1; mkdir -p "${w%/*}"; ln -sfn /etc/systemd/system/claude-guard-stream.service "$w"; }
# auditd kept from the OOM killer, and the lockdown oneshot (holes 5 and 6): both from the next boot. The
# lockdown's link is made here, not through pid 1 (whose write in the unit folder would trip the guard).
put "$GLIB/claude-guard-auditd.conf" "$R/etc/systemd/system/auditd.service.d/claude-guard.conf" 644
put "$GLIB/claude-guard-lockdown.service" "$R/etc/systemd/system/claude-guard-lockdown.service" 644
w="$R/etc/systemd/system/multi-user.target.wants/claude-guard-lockdown.service"
[ "$(readlink "$w" 2>/dev/null)" = /etc/systemd/system/claude-guard-lockdown.service ] || { CHANGED=1; mkdir -p "${w%/*}"; ln -sfn /etc/systemd/system/claude-guard-lockdown.service "$w"; }
if [ "$CHANGED" = 1 ]; then
  systemctl daemon-reload
  systemctl restart claude-guard-stream.service || fail "claude-guard-stream did not start"
fi
CHANGED=$((c0 | CHANGED))
systemctl is-active --quiet claude-guard-stream.service || fail "claude-guard-stream is not running (journalctl -u claude-guard-stream)"
# vm-usage-todos part 1: the plan's usage for the sessions, asked of the sign-in proxy once a minute, so only with it on.
# Always restarted: a run stopped halfway may have left it with an older address, and the proxy holds the reading.
# No wall: a failure here is a WARN (the sessions then read the usage as unknown) and setup goes on.
x="$R/etc/systemd/system/claude-usage.service" w="$R/etc/systemd/system/multi-user.target.wants/claude-usage.service"
if [ "$SIGNIN_PROXY" != off ]; then
  put "$GLIB/vm-usage.py" "$R/usr/local/sbin/vm-usage" 755
  put "$GLIB/claude-usage.service" "$x" 644
  [ "$(readlink "$w" 2>/dev/null)" = /etc/systemd/system/claude-usage.service ] || { CHANGED=1; mkdir -p "${w%/*}"; ln -sfn /etc/systemd/system/claude-usage.service "$w"; }
  { systemctl daemon-reload && systemctl restart claude-usage.service; } || echo "$NAME: WARN: claude-usage did not start: the sessions read the plan's usage as unknown"
elif [ -e "$x" ] || [ -L "$w" ]; then
  CHANGED=1
  systemctl stop claude-usage.service || echo "$NAME: WARN: claude-usage did not stop (gone at the next boot)"
  rm -f "$w" "$x"
  systemctl daemon-reload || echo "$NAME: WARN: systemd did not reload after claude-usage went"
fi
# The host's fetch key (box-push, bundles): as vmfetch it runs vm-git-serve and nothing else (plan section 8).
# W99 (plan 1.9.8): with the push gate on, its key's line too, in pusher mode (upload-pack, size, requests,
# result only). The gate off writes the file without that line; the results stay (sessions' history).
t="$(mktemp)"
printf 'restrict,command="/usr/local/sbin/vm-git-serve" %s\n' "$FETCH_PUBKEY" >"$t"
[ -z "$PUSHER_PUBKEY" ] || printf 'restrict,command="/usr/local/sbin/vm-git-serve pusher" %s\n' "$PUSHER_PUBKEY" >>"$t"
put "$t" "$R/etc/ssh/authorized_keys/vmfetch" 644
rm -f "$t"
# --- W99 push gate (VM side): the results folder (vmfetch writes, sessions read), push-request and (W135 part 2b)
# todo-file, which files only through push-request: both links come and go with the gate. ---
if [ -n "$PUSHER_PUBKEY" ]; then
  for x in "$R/var/lib/claude-vm-push" "$R/var/lib/claude-vm-push/results"; do
    [ ! -L "$x" ] || fail "${x#"$R"} is a link"
    [ -d "$x" ] || { CHANGED=1; mkdir -m 755 "$x"; }
  done
  fix root 755 "$R/var/lib/claude-vm-push"
  fix vmfetch 755 "$R/var/lib/claude-vm-push/results"
  for l in push-request.sh:push-request todo-file.py:todo-file; do
    [ "$(readlink "$R/usr/local/bin/${l#*:}" 2>/dev/null)" = "$GLIB/${l%%:*}" ] || { CHANGED=1; ln -sfn "$GLIB/${l%%:*}" "$R/usr/local/bin/${l#*:}"; }
  done
else
  for l in push-request.sh:push-request todo-file.py:todo-file; do
    [ "$(readlink "$R/usr/local/bin/${l#*:}" 2>/dev/null)" != "$GLIB/${l%%:*}" ] || { CHANGED=1; rm -f "$R/usr/local/bin/${l#*:}"; }
  done
fi
for l in vm-setup-repos.sh:vm-setup-repos vm-wall-check.sh:vm-wall-check vm-git-serve.sh:vm-git-serve vm-verify.sh:vm-verify \
  vm-verify-ops.sh:vm-verify-ops vm-loadtest.sh:vm-loadtest vm-settings-gate.py:vm-settings-gate vm-push-keycheck.sh:vm-push-keycheck; do
  [ "$(readlink "$R/usr/local/sbin/${l#*:}" 2>/dev/null)" = "$GLIB/${l%%:*}" ] || { CHANGED=1; ln -sfn "$GLIB/${l%%:*}" "$R/usr/local/sbin/${l#*:}"; }
done
# a123: vmterm in both modes; its key and its AllowUsers token only in login mode with the phone's key (term-setup.sh).
term_account
TW=0
[ "$SIGNIN_MODE" != login ] || [ -z "$PHONE_PUBKEY" ] || TW=1
term_route "$TW"

# --- claude's home: what code outside the sandbox reads (git in `claude-vm sync`, ssh, a shell) is root's;
# what claude's own process writes stays claude's but is denied to sessions. All exist before a session. ---
for x in .bash_profile .bash_login .bash_logout .profile .bashrc .gitconfig; do
  [ ! -L "$H/$x" ] || fail "$CH/$x is a link"
  [ -e "$H/$x" ] || { CHANGED=1; : >"$H/$x"; }
  [ -f "$H/$x" ] || fail "$CH/$x is not a plain file"
  fix root 644 "$H/$x"
done
# Git's identity for the sessions' commits: neutral (it reaches GitHub through box-push), root's file.
# W135 gap 9: safe.bareRepository=explicit, as on the PC: a bare repo planted inside a checkout (its config
# and hooks) is never found by walking up; only a --git-dir or GIT_DIR names one.
t="$(mktemp)"
printf '%s\n' '# ~claude/.gitconfig, written by guest-setup.sh (root-owned).' '[user]' '	name = Claude (VM)' '	email = claude-vm@example.invalid' '[safe]' '	bareRepository = explicit' >"$t"
put "$t" "$H/.gitconfig" 644
rm -f "$t"
# claude's own folders, made by claude (its programs write there; sessions only the allowWrite ones).
for x in .config .claude .cache .npm .local/share/pnpm .local/bin .local/share/claude code; do
  [ ! -L "$H/$x" ] || fail "$CH/$x is a link"
  [ -d "$H/$x" ] || { CHANGED=1; asc /bin/mkdir -p "$H/$x"; }
done
for x in .config .cache .npm .local .local/share .local/share/pnpm .local/bin .local/share/claude; do fix claude 755 "$H/$x"; done
fix claude 700 "$H/.claude"
# kumo-vm F4: a folder per top-level repo for its Go caches (vm-settings.py lets only that repo's sessions write it).
go=(.local/share/claude-go)
for i in "${!REPO[@]}"; do [ -n "${PARENT[$i]}" ] || go+=(".local/share/claude-go/${REPO[$i]}"); done
for x in "${go[@]}"; do
  [ ! -L "$H/$x" ] || fail "$CH/$x is a link"
  if [ -e "$H/$x" ]; then
    [ -d "$H/$x" ] && [[ "$(stat -c '%U %a' "$H/$x")" == "claude "* ]] || fail "$CH/$x is not a folder of claude's own: remove it and run setup again"
  else CHANGED=1; asc /bin/mkdir "$H/$x"; fi
  fix claude 755 "$H/$x"
done
for x in .config/git .ssh; do
  [ -d "$H/$x" ] && [ ! -L "$H/$x" ] || { CHANGED=1; rm -f "$H/$x"; mkdir "$H/$x"; }
  fix root 755 "$H/$x"
done
# git reads ~/.config/git/config: nothing there may be claude's.
o="$(find "$H/.config/git" -mindepth 1 ! -user root -print -quit)"
[ -z "$o" ] || fail "${o#"$R"} is not root's: remove it and run setup again"
printf 'github.com %s\n' "$GH_HOSTKEY" >"$H/.ssh/known_hosts.new"
put "$H/.ssh/known_hosts.new" "$H/.ssh/known_hosts" 644
rm -f "$H/.ssh/known_hosts.new"
# vm-parity gap 1 and 2: ~/.claude/{agents,commands,CLAUDE.md}, root's links to root's copies (an entry a
# session left there is renamed aside, never deleted). The copies come below; a link waits dangling till then.
claude_links

# --- public clones over https; every protected path made ---
for i in "${!REPO[@]}"; do
  [ "${KIND[$i]}" = public ] || continue
  d="$(repo_dir "$i")"
  if [ ! -d "$d/.git" ]; then
    CHANGED=1
    GT=1800 gitc "$d" clone --quiet "https://github.com/${SLUG[$i]}.git" "$d" || fail "cannot clone ${SLUG[$i]}"
    FRESH+=("$d/.git")
  fi
  ensure_gitdir "$d/.git" 1
  same_as_main "$d"
  ensure_tree "$d"
  # W98: read through rdf (a FIFO there FAILs by name, never blocks)
  n=""
  if [ -e "$d/.nvmrc" ] || [ -L "$d/.nvmrc" ]; then n="$(rdf "$d/.nvmrc" 65536 2>&1)" || fail "$n"; fi
  [ -z "$n" ] || [ "${n#v}" = "$NODE_VERSION" ] || echo "$NAME: WARN: ${REPO[$i]} wants node $n (.nvmrc); the VM has $NODE_VERSION"
done

# --- private repos: a deploy key each, an ssh name, and in a parent the submodule's address ---
# GitHub's ssh on port 443 (ssh.github.com, github.com's own host key): the host wall opens only 80 and 443
# (port 22 timed out at the first install, 2026-12-08); with SIGNIN_PROXY on (G52 hole 9) through the proxy's CONNECT
# (PXC, set above with the other proxy files)
cfg="# ~claude/.ssh/config, written by guest-setup.sh (root-owned): one read-only deploy key per repo.
Host *
  StrictHostKeyChecking yes
  UserKnownHostsFile $CH/.ssh/known_hosts
  GlobalKnownHostsFile /dev/null
  UpdateHostKeys no
  ForwardAgent no
  PasswordAuthentication no
  KbdInteractiveAuthentication no
  BatchMode yes
"
NPRIV=0
for i in "${!REPO[@]}"; do
  [ "${KIND[$i]}" = private ] || continue
  NPRIV=$((NPRIV + 1))
  k="$H/.ssh/deploy-${REPO[$i]}"
  # an empty key (a VM stopped hard just after ssh-keygen, before the disk had it: 2026-12-08) is made again
  if [ ! -s "$k" ] || [ ! -s "$k.pub" ]; then
    CHANGED=1
    rm -f "$k" "$k.pub"
    ssh-keygen -q -t ed25519 -N '' -C "claude-vm ${REPO[$i]}" -f "$k"
  fi
  fix claude 600 "$k"
  fix claude 644 "$k.pub"
  cfg+="
Host gh-${REPO[$i]}
  HostName ssh.github.com
  Port 443
  User git
  IdentityFile $CH/.ssh/deploy-${REPO[$i]}
  IdentitiesOnly yes
  HostKeyAlias github.com
  HostKeyAlgorithms ssh-ed25519
$PXC"
  [ -n "${PARENT[$i]}" ] || continue
  p="$CODE/${PARENT[$i]}"
  m="${MOD[$i]}"
  if [ -n "$m" ]; then
    # The name is repos.conf's (fix 3 item 3); main's .gitmodules must agree on its path and url.
    [ "$(main_modules "$p" --get "submodule.$m.path" 2>/dev/null)" = "${SUB[$i]}" ] ||
      fail "${PARENT[$i]} has no submodule '$m' at ${SUB[$i]} (repos.conf): fix repos.conf's name or path"
    u="$(main_modules "$p" --get "submodule.$m.url")" || u=""
    [[ "$u" =~ ^(git@github\.com:|ssh://git@github\.com/|https://github\.com/)${SLUG[$i]}(\.git)?/?$ ]] ||
      fail "${PARENT[$i]}'s submodule at ${SUB[$i]} is '$u', not ${SLUG[$i]} (repos.conf)"
    want="$(alias_url "$i")"
    if [ "$(gitc "$p" -C "$p" config --get "submodule.$m.url" 2>/dev/null)" != "$want" ]; then
      CHANGED=1
      gitc "$p" -C "$p" submodule init --quiet -- "${SUB[$i]}" || fail "git submodule init failed in ${PARENT[$i]}"
      gitc "$p" -C "$p" config "submodule.$m.url" "$want" || fail "cannot set the submodule's address in ${PARENT[$i]}"
    fi
  # A private parent vm-setup-repos has not cloned yet (no stamp: no git runs there): it checks this before its nested clone.
  elif [ "$(repo_kind "${PARENT[$i]}")" = public ] || { [ -f "$R/var/lib/claude-vm/clones/${PARENT[$i]}" ] && [ -d "$p/.git" ]; }; then
    gitc "$p" -C "$p" check-ignore -q -- "${SUB[$i]}/" || fail "${PARENT[$i]} ignores nothing at ${SUB[$i]} and repos.conf names no submodule there: a clone there would show as new files"
  fi
done
# Every submodule of a parent must be in repos.conf with its name (an empty one would fail setup-repos' check).
for i in "${!REPO[@]}"; do
  [ "${KIND[$i]}" = public ] && main_has "$CODE/${REPO[$i]}" .gitmodules || continue
  # exit 1: no path in it (no submodule); any other failure (a git timeout) is no answer (W98 fix 1 item 3)
  m="$(main_modules "$CODE/${REPO[$i]}" --get-regexp '^submodule\..*\.path$')" || [ $? = 1 ] || fail "cannot read main's .gitmodules in ${REPO[$i]}"
  while read -r key path; do
    [ -n "$key" ] || continue
    ok=0 key="${key#submodule.}"
    for j in "${!REPO[@]}"; do [ "${PARENT[$j]}" != "${REPO[$i]}" ] || [ "${SUB[$j]}" != "$path" ] || [ "${MOD[$j]}" != "${key%.path}" ] || ok=1; done
    [ "$ok" = 1 ] || fail "${REPO[$i]} has a submodule '${key%.path}' at '$path' that repos.conf does not list with that name"
  done <<<"$m"
done
t="$(mktemp)"
printf '%s' "$cfg" >"$t"
put "$t" "$H/.ssh/config" 644
rm -f "$t"

# --- trust: each Remote Control repo, and the first-run mark (vm-trust.py), while its units are stopped ---
dirs=()
for r in "${RCR[@]}"; do dirs+=("$CH/code/$r"); done
TR="$H/.claude.json"
rc=0
python3 -I "$GLIB/vm-trust.py" --check "$TR" "${dirs[@]}" || rc=$?
if [ "$rc" = 3 ]; then
  CHANGED=1
  up=()
  for r in "${RCR[@]}"; do for u in "claude-rc@$r" "claude-tmux@$r" "claude-term@$r"; do ! systemctl is-active --quiet "$u" || up+=("$u"); done; done
  [ "${#up[@]}" = 0 ] || systemctl stop "${up[@]}"
  new=0 && [ -e "$TR" ] || new=1
  python3 -I "$GLIB/vm-trust.py" "$TR" "${dirs[@]}" || fail "the trust edit failed: $CH/.claude.json unchanged"
  [ "$new" = 0 ] || chown claude:claude "$TR"
  [ "${#up[@]}" = 0 ] || systemctl start "${up[@]}"
elif [ "$rc" != 0 ]; then
  fail "$CH/.claude.json cannot be read for trust (vm-trust.py)"
fi
fix claude 600 "$TR"

# vm-parity: the base and rules copies at their pins; the first pin (none yet) is GitHub's main, fetched and
# asked of GitHub (base_fetch: never the clone's own origin/main, fix round 1 item 1). A failure is
# shown here and in claude-vm status, and never holds the setup back (the last good copy stays).
for k in base rules; do base_do "$k" first || echo "$NAME: WARN: the $k copy was not installed (above)"; done
# part 2a re-review N2: the private clones already there get the protected paths this version adds (vm-settings.py
# requires them in every cloned git folder), as vm-setup-repos does; one not cloned yet is left to it.
for i in "${!REPO[@]}"; do
  [ "${KIND[$i]}" = private ] || continue
  d="$(repo_dir "$i")" m=""
  [ -z "${PARENT[$i]}" ] || m="$(submodule_name "$CODE/${PARENT[$i]}" "${SUB[$i]}")"
  if [ -n "$m" ]; then
    g="$CODE/${PARENT[$i]}/.git/modules/$m"
    [ -d "$g" ] && [ ! -L "$g" ] && ensure_gitdir "$g" 0
  else
    g="$d/.git"
    if [ -d "$g" ] && [ ! -L "$g" ]; then
      ensure_gitdir "$g" 1
      [ -n "${PARENT[$i]}" ] || ensure_tree "$d"
    fi
  fi
done
write_settings
record_gitdirs
write_binds
# a git timeout anywhere this run (a check read as "absent") leaves no stamp and no OK (W98 fix 1 item 3)
gt_ok

# vm-bundle criterion 4 (plan F10): every G52 watch loaded, checked as verify checks it (guest-common.sh
# watches_missing), so a path swapped under a watch (its rule dropped with the inode) is found by the install, not
# by the verify after it. Audit not locked (exactly `enabled 0` or `1`): the rules are loaded again and checked
# again; still missing fails. Locked, or the lock unreadable (fail closed, as above): the reboot-pending mark of this
# boot and the line install.sh turns into its reboot under the guard's mark. No listing, or no rules file: FAIL.
wrc=0; watches_missing "$R/etc/audit/rules.d/99-claude-guard.rules" || wrc=$?
if [ "$wrc" = 1 ]; then
  wl="$(watches_named)"
  lk="$(auditctl -s 2>/dev/null)" || lk=""
  if grep -qx 'enabled [01]' <<<"$lk"; then
    CHANGED=1
    augenrules --load >/dev/null || fail "augenrules could not load the audit rules ($wl not loaded)"
    wrc=0; watches_missing "$R/etc/audit/rules.d/99-claude-guard.rules" || wrc=$?
    [ "$wrc" != 1 ] || fail "G52 audit watches not loaded after augenrules --load: $(watches_named) (journalctl -u auditd)"
  elif reboot_pending; then
    # a mark of this boot (or an unknown one) already there: the install reboots for it (install.sh mark_read)
    echo "$NAME: $(grep -c . <<<"$WM_MISS") G52 audit watches not loaded ($wl); the reboot already pending loads them"
  else
    mark_reboot || fail "cannot write ${RBMARK#"$R"} (the install would not reboot to load the watches: $wl)"
    echo "$NAME: $(grep -c . <<<"$WM_MISS") G52 audit watches not loaded ($wl); the loaded rules are locked, so they take effect at the VM's next boot (the install reboots it now)"
  fi
fi
case "$wrc" in
  0) echo "$NAME: G52 audit watches loaded: all $WM_N (the -w lines of claude-guard.rules)" ;;
  2) fail "/etc/audit/rules.d/99-claude-guard.rules is unreadable or has no -w line" ;;
  3) fail "auditctl -l gave no listing ($WM_WHY), so the G52 audit watches cannot be checked: journalctl -u auditd" ;;
esac

for i in "${!REPO[@]}"; do
  [ "${KIND[$i]}" = private ] || continue
  echo "deploy key for ${REPO[$i]}: $(cut -d' ' -f1,2 "$H/.ssh/deploy-${REPO[$i]}.pub")  add at $(keys_url "$i")"
done
printf '%s\n' "$SHA" >"$STAMP.new" && mv -f "$STAMP.new" "$STAMP"
if [ "$CHANGED" = 0 ]; then echo "$NAME: nothing to change"; else echo "$NAME: OK"; fi
