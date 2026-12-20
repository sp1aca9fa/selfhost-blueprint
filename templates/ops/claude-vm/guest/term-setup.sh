# Claude's terminal from the phone, the VM's setup (a123 plan section 1). Sourced by guest-setup.sh after
# guest-common.sh and sshd-apply.sh; root only. The route: the phone's ssh to the box's claude-phone, its forced hop
# to vmterm here, whose forced command claude-term-attach joins claude-term@<repo>'s tmux server (claude's).
TERMD="$ETC/term" TERMKEY="$R/etc/ssh/authorized_keys/vmterm" VMSSHD="$R/etc/ssh/sshd_config.d/10-claude-vm.conf"
# term_files: the unit, its slice and tmpfiles, the attach link, one tmux conf per repo of RC_REPOS (RCR) with the
# unit's own PATH, and the repo list the attach script reads; a conf of a repo gone from RC_REPOS removed (as the
# phone files). The gate and no-editor are files of this folder (install.sh copies it whole).
term_files() {
  local c0 U=0 r t x p
  for x in "$GLIB/no-editor" "$GLIB/term-bash/bash" "$GLIB/claude-term-attach.sh"; do
    [ -f "$x" ] && [ ! -L "$x" ] && [ -x "$x" ] || fail "$x is missing or not executable (install.sh copies the guest folder)"
  done
  c0="$CHANGED"; CHANGED=0
  put "$GLIB/claude-term@.service" "$R/etc/systemd/system/claude-term@.service" 644
  put "$GLIB/claude-work.slice" "$R/etc/systemd/system/system-claude\\x2dterm.slice" 644
  [ "$CHANGED" = 0 ] || U=1
  CHANGED=$((c0 | CHANGED))
  c0="$CHANGED"; CHANGED=0
  put "$GLIB/claude-term.tmpfiles" "$R/etc/tmpfiles.d/claude-term.conf" 644
  TERM_TMPF="$CHANGED" # the folder itself: term_account, once its group exists
  CHANGED=$((c0 | CHANGED))
  [ "$(readlink "$R/usr/local/sbin/claude-term-attach" 2>/dev/null)" = "$GLIB/claude-term-attach.sh" ] ||
    { CHANGED=1; [ -d "$R/usr/local/sbin" ] || mkdir -p "$R/usr/local/sbin"; ln -sfn "$GLIB/claude-term-attach.sh" "$R/usr/local/sbin/claude-term-attach"; }
  # the window's PATH is the unit's (a new session from an unattached client would get the client's)
  p="$(sed -n 's/^Environment=HOME=[^ ]* COREPACK_HOME=[^ ]* PATH=\([^ ]*\)$/\1/p' "$GLIB/claude-term@.service")"
  [[ "$p" =~ ^/[A-Za-z0-9/._:-]+$ ]] || fail "claude-term@.service has no PATH line as expected"
  [ ! -L "$TERMD" ] || fail "${TERMD#"$R"} is a link"
  install -d -m 755 "$TERMD"
  t="$(mktemp)"
  for r in "${RCR[@]}"; do
    [[ "$r" =~ ^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$ ]] && [[ "$r" != *..* ]] || { rm -f "$t"; fail "RC_REPOS: '$r' is not a repo name"; }
    sed -e "s|@REPO@|$r|g" -e "s|@PATH@|$p|g" "$GLIB/claude-term.tmux.conf" >"$t"
    put "$t" "$TERMD/$r.conf" 644
  done
  printf '%s\n' "${RCR[@]}" >"$t"
  put "$t" "$TERMD/repos" 644
  rm -f "$t"
  for x in "$TERMD"/*.conf; do
    [ -e "$x" ] || [ -L "$x" ] || continue
    r="${x##*/}" r="${r%.conf}"
    printf '%s\n' "${RCR[@]}" | grep -qxF -- "$r" || { rm -f -- "$x" && CHANGED=1; } || fail "cannot remove ${x#"$R"}"
  done
  [ "$U" = 0 ] || systemctl daemon-reload
}
# term_account: group claude-term (the socket folder's) and the system user vmterm (shell /bin/sh so sshd runs its
# forced command, home root's and empty, password locked), groups exactly "vmterm claude-term", no sudo. Both modes.
# Then the socket folder /run/claude-term, which needs that group: made when its conf changed (TERM_TMPF, from
# term_files, which runs first) or when it is missing (a run that stopped in between).
term_account() {
  local s
  if ! id vmterm >/dev/null 2>&1; then
    groupadd -f --system claude-term || fail "groupadd claude-term failed"
    useradd --system --user-group --groups claude-term --home-dir /var/lib/claude-term --no-create-home --shell /bin/sh vmterm ||
      fail "useradd vmterm failed"
    CHANGED=1
  fi
  [ ! -L "$R/var/lib/claude-term" ] || fail "/var/lib/claude-term is a link"
  [ -d "$R/var/lib/claude-term" ] || { CHANGED=1; mkdir -p -m 755 "$R/var/lib/claude-term"; }
  fix root 755 "$R/var/lib/claude-term"
  [ "$(id -nG vmterm)" = "vmterm claude-term" ] || fail "vmterm is in groups '$(id -nG vmterm)', not exactly vmterm claude-term"
  s="$(sudo -l -U vmterm 2>&1)" || true
  grep -q "is not allowed to run sudo" <<<"$s" || fail "sudo -l -U vmterm does not say 'not allowed': $(head -1 <<<"$s")"
  # W177: also when the folder is not as the rule makes it: a run stopped after term_files left the rule in place
  if [ "${TERM_TMPF:-0}" = 1 ] || [ "$(stat -c '%F %U %G %a' "$R/run/claude-term" 2>/dev/null)" != "directory claude claude-term 2750" ]; then
    CHANGED=1
    systemd-tmpfiles --create /etc/tmpfiles.d/claude-term.conf || fail "systemd-tmpfiles could not make /run/claude-term"
  fi
}
# term_host: the box's address, from 10-claude-vm.conf's one AllowUsers line (cloud-init's, user-data.tmpl), which
# must be exactly "AllowUsers vmadmin@<ip> vmfetch@<ip>" with or without " vmterm@<ip>"; anything else stops the
# setup with the file untouched. Sets TERM_HOST and TERM_LINE.
term_host() {
  local n h
  [ -f "$VMSSHD" ] && [ ! -L "$VMSSHD" ] || fail "${VMSSHD#"$R"} is missing (cloud-init's sshd drop-in)"
  n="$(grep -c '^AllowUsers ' "$VMSSHD")" || n=0
  TERM_LINE="$(grep '^AllowUsers ' "$VMSSHD")" || TERM_LINE=""
  h="${TERM_LINE#AllowUsers vmadmin@}" h="${h%% *}"
  { [ "$n" = 1 ] && [[ "$h" =~ ^([0-9]{1,3}\.){3}[0-9]{1,3}$ ]] &&
    { [ "$TERM_LINE" = "AllowUsers vmadmin@$h vmfetch@$h" ] || [ "$TERM_LINE" = "AllowUsers vmadmin@$h vmfetch@$h vmterm@$h" ]; }; } ||
    fail "${VMSSHD#"$R"} has no single 'AllowUsers vmadmin@<ip> vmfetch@<ip>[ vmterm@<ip>]' line: left as it is"
  TERM_HOST="$h"
}
# term_key <0|1>: vmterm's one key line (the phone's key, the box's address only, a pty, the attach script only), or
# the file removed. Written before the AllowUsers token and removed with it.
term_key() {
  local t
  if [ "$1" = 1 ]; then
    t="$(mktemp)"
    printf 'restrict,pty,from="%s",command="/usr/local/sbin/claude-term-attach" %s claude-vm-phone\n' "$TERM_HOST" "$PHONE_KEY" >"$t"
    put "$t" "$TERMKEY" 644
    rm -f "$t"
  elif [ -e "$TERMKEY" ] || [ -L "$TERMKEY" ]; then
    rm -f "$TERMKEY" || fail "cannot remove ${TERMKEY#"$R"}"
    CHANGED=1
  fi
}
# term_allow <0|1>: the vmterm@<box> token in the AllowUsers line, added or removed only through sshd_apply (D8):
# vmadmin's and vmfetch's effective config must stay the same but for AllowUsers, and each named user must be in it.
term_allow() {
  local w t
  w="AllowUsers vmadmin@$TERM_HOST vmfetch@$TERM_HOST"
  [ "$1" = 0 ] || w+=" vmterm@$TERM_HOST"
  [ "$TERM_LINE" != "$w" ] || return 0
  t="$(mktemp)"
  sed "s|^AllowUsers .*\$|$w|" "$VMSSHD" >"$t"
  SAME=("user=vmadmin,host=x,addr=$TERM_HOST" "user=vmfetch,host=x,addr=$TERM_HOST") IGN=(allowusers)
  MUST=("user=vmadmin,host=x,addr=$TERM_HOST|allowusers vmadmin@$TERM_HOST" "user=vmfetch,host=x,addr=$TERM_HOST|allowusers vmfetch@$TERM_HOST")
  [ "$1" = 0 ] || MUST+=("user=vmterm,host=x,addr=$TERM_HOST|allowusers vmterm@$TERM_HOST")
  sshd_apply "$VMSSHD" "$t" || { rm -f "$t"; fail "the AllowUsers change was not applied (above): ${VMSSHD#"$R"} kept as it was"; }
  rm -f "$t"
  [ "$SA_DID" = unchanged ] || { CHANGED=1; TERM_LINE="$w"; echo "$NAME: sshd: AllowUsers is now '${w#AllowUsers }'"; }
}
# term_route <0|1>: the route on (login mode with PHONE_PUBKEY) or off; off with no drop-in has nothing to do.
term_route() {
  if [ "$1" = 0 ] && { [ ! -e "$VMSSHD" ] || ! grep -q 'vmterm@' "$VMSSHD"; }; then term_key 0; return 0; fi
  term_host
  if [ "$1" = 1 ]; then term_key 1; term_allow 1
  else term_allow 0; term_key 0; fi
}
# term_off (`guest-setup.sh --phone-off`, R1-5): every claude-term@ unit disabled (its links) and stopped, the key
# and the token removed. The next install keeps it off while the box's phone-off mark stands (empty PHONE_PUBKEY).
term_off() {
  local x units=()
  for x in "$R"/etc/systemd/system/*.wants/claude-term@*.service; do
    [ -e "$x" ] || [ -L "$x" ] || continue
    printf '%s\n' "${units[@]}" | grep -qxF -- "${x##*/}" || units+=("${x##*/}")
  done
  [ "${#units[@]}" = 0 ] || unlink_units "${units[@]}" || fail "could not disable ${units[*]}"
  systemctl stop 'claude-term@*.service' || fail "could not stop the claude-term@ units"
  term_route 0
  echo "$NAME: OK: the phone terminal is off: claude-term@ units stopped and disabled, vmterm's key and AllowUsers token removed"
}
