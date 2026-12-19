# phone-box (a123 plan D1, R1-4, R1-5; docs/claude-vm.md): the box half of Claude's terminal from the phone. Sourced by
# install.sh and claude-vm.sh after box-common.sh and claude-vm-common.sh (R, DRY, act); it sources sshd-apply.sh (D8).
# The route: the phone's key in PH_KEYS only (never the owner's authorized_keys) opens the system user claude-phone,
# whose one command is phone-hop.sh; the hop's own key opens vmterm in the VM. The route stands only in login mode
# with SIGNIN_PROXY=on and no phone-off mark (PH_OFF, written by sudo claude-vm phone-off, removed by phone-on).
PH_USER=claude-phone
PH_HOME="$R/var/lib/claude-vm-phone" PH_KEYS="$R/etc/ssh/claude-vm-phone.keys"
PH_DROP="$R/etc/ssh/sshd_config.d/99-claude-vm-phone.conf" PH_OFF="$R/var/lib/claude-vm/phone-off"
PH_HOP=/usr/local/lib/selfhost-box/claude-vm/phone-hop.sh
# Each key line exactly "$PH_OPT ssh-ed25519 <b64> <comment>": the tailnet only (IPv4 and IPv6), a pty, the hop.
PH_OPT="restrict,pty,from=\"100.64.0.0/10,fd7a:115c:a1e0::/48\",command=\"$PH_HOP\""
# guest-setup.sh --phone-off's last line (term-setup.sh term_off): the VM's half is off.
PH_VMOFF="guest-setup: OK: the phone terminal is off: claude-term@ units stopped and disabled, vmterm's key and AllowUsers token removed"
PH_SPEC="user=$PH_USER,host=x,addr=100.100.100.100"
PH_MUST=("disableforwarding yes" "permittunnel no" "permituserrc no" "forcecommand $PH_HOP" "authorizedkeysfile ${PH_KEYS#"$R"}")
SSHD_ROOT="$R"
. "$(dirname "${BASH_SOURCE[0]}")/guest/sshd-apply.sh"

ph_route() { [ "$SIGNIN_MODE" = login ] && [ "$SIGNIN_PROXY" = on ] && [ ! -e "$PH_OFF" ]; }
ph_drop() {
  printf '%s\n' "# a123: Claude's terminal from the phone (claude-vm-install; sudo claude-vm phone-off removes it). Last, so" \
    "# no later drop-in changes it. Only the keys in ${PH_KEYS#"$R"}, only the hop, nothing forwarded." \
    "Match User $PH_USER" "  AuthorizedKeysFile ${PH_KEYS#"$R"}" "  DisableForwarding yes" "  AllowTcpForwarding no" \
    "  AllowStreamLocalForwarding no" "  AllowAgentForwarding no" "  X11Forwarding no" "  PermitTunnel no" "  PermitUserRC no" \
    "  PermitTTY yes" "  ForceCommand $PH_HOP"
}
# ph_sa <candidate|"">: the drop-in placed or removed through sshd_apply; the owner's effective config never changes.
ph_sa() {
  local l
  SAME=("user=$OWNER_USER,host=x,addr=100.100.100.100") IGN=() MUST=()
  [ -z "$1" ] || for l in "${PH_MUST[@]}"; do MUST+=("$PH_SPEC|$l"); done
  sshd_apply "$PH_DROP" "$1"
}
# ph_has <file> <b64>: the key is in that file (in any line, with any options).
ph_has() { grep -oE 'ssh-ed25519 [A-Za-z0-9+/]+=*' "$1" 2>/dev/null | cut -d' ' -f2 | grep -qxF -- "$2"; }
ph_fp() { ssh-keygen -lf - <<<"ssh-ed25519 $1" 2>/dev/null | cut -d' ' -f2; }
ph_lineok() { local b="${1#"$PH_OPT ssh-ed25519 "}"; [ "$b" != "$1" ] && [[ "$b" =~ ^AAAAC3NzaC1lZDI1NTE5[A-Za-z0-9+/]+={0,2}\ [A-Za-z0-9._-]{1,64}$ ]]; }
# ph_admin: the owner's own phone keys (add-phone-admin-key's lines, comment "phone"), by fingerprint: information only.
ph_admin() {
  local b
  grep -E ' phone$' "$H/.ssh/authorized_keys" 2>/dev/null | grep -oE 'ssh-ed25519 [A-Za-z0-9+/]+=*' | cut -d' ' -f2 |
    while read -r b; do echo "phone admin key $(ph_fp "$b") (opens $OWNER_USER's box account; Termius lock on: G62)"; done || true
}
# ph_setup (install.sh only: change, put, W, fail, HOSTKEY): the user, the hop's key and pinned VM host key, the keys file
# (made empty once, never emptied), then the drop-in last. PHPUB: the hop's public key for the VM (setup.env).
ph_setup() {
  local c0
  # (a123 triage 1 fix 7) a marker left by a cut-off apply (a power cut) is undone first: the cmp below would find the
  # drop-in equal and skip sshd_apply, and the exit trap's undo would then remove a drop-in this install said was placed
  [ "$DRY" = 1 ] || sshd_recover || fail "an interrupted sshd change could not be undone (above): left for a person"
  getent passwd "$PH_USER" >/dev/null ||
    change useradd --system --user-group --home-dir "${PH_HOME#"$R"}" --no-create-home --shell /bin/sh --password '*' "$PH_USER"
  [ ! -L "$PH_HOME" ] && [ ! -L "$PH_HOME/id_ed25519" ] || fail "${PH_HOME#"$R"} or its key is a link"
  [ -d "$PH_HOME" ] || change install -d -m 755 "$PH_HOME"
  [ -e "$PH_HOME/id_ed25519" ] || { change ssh-keygen -q -t ed25519 -N "" -C claude-vm-phone -f "$PH_HOME/id_ed25519"
    change chown "$PH_USER:" "$PH_HOME/id_ed25519"; }
  [ ! -e "$HOSTKEY.pub" ] || { printf '%s %s\n' "$VM_IP" "$(cut -d' ' -f1,2 "$HOSTKEY.pub")" >"$W/phk"; put "$W/phk" "$PH_HOME/known_hosts" 644; }
  [ -e "$PH_KEYS" ] || { : >"$W/pk"; put "$W/pk" "$PH_KEYS" 644; }
  ph_drop >"$W/pdrop"
  if cmp -s "$W/pdrop" "$PH_DROP"; then :
  elif [ "$DRY" = 1 ]; then echo "would place ${PH_DROP#"$R"} (proven with sshd -T first, then ssh reloaded)"
  else
    c0="$CHANGED"
    ph_sa "$W/pdrop" || fail "the phone route's sshd drop-in was not placed (above); ssh kept as it was"
    [ "$SA_DID" = unchanged ] && CHANGED="$c0" || CHANGED=1
  fi
  PHPUB=""
  [ ! -f "$PH_HOME/id_ed25519.pub" ] || PHPUB="$(cut -d' ' -f1,2 "$PH_HOME/id_ed25519.pub") claude-vm-phone"
}
# ph_remove (a123 triage 1 fix 1): what cuts a login first, whatever sshd's state: the keys file kept aside (never
# deleted; sshd reads it at every login, so no key opens the route from then on, with no reload), the user's sessions
# ended and the user removed (waited for: a killed session not yet reaped keeps userdel from working), the hop's folder
# and key; only then the drop-in, through sshd_apply (a config sshd -t refuses for another reason stops that step
# alone). Called in a || list (set -e off): each step checks its own result. PH_CH=1 when anything was there;
# PH_ASIDE the keys file's new name; returns 1 with PH_WHY (one phrase) at the first step that did not work.
ph_remove() {
  local i
  PH_CH=0 PH_ASIDE="" PH_WHY=""
  if [ -f "$PH_KEYS" ] || [ -L "$PH_KEYS" ]; then
    PH_CH=1 PH_ASIDE="$PH_KEYS.off.$(date +%Y%m%d-%H%M%S)"
    act mv --backup=numbered -T "$PH_KEYS" "$PH_ASIDE" || { PH_WHY="the keys file ${PH_KEYS#"$R"} could not be moved aside"; return 1; }
  fi
  if getent passwd "$PH_USER" >/dev/null; then
    PH_CH=1
    act pkill -KILL -u "$PH_USER" || true
    # (triage 2 fix 2) killed again each pass: a session that forked between the kill and the check is not waited on
    if [ "$DRY" != 1 ]; then for ((i = 0; i < 10; i++)); do act pkill -KILL -u "$PH_USER" || true; pgrep -u "$PH_USER" >/dev/null 2>&1 || break; sleep 0.5; done; fi
    act userdel "$PH_USER" || { PH_WHY="the user $PH_USER could not be removed (userdel above)"; return 1; }
  fi
  if [ -d "$PH_HOME" ]; then PH_CH=1; act rm -rf "$PH_HOME" || { PH_WHY="${PH_HOME#"$R"} could not be removed"; return 1; }; fi
  # (fix 7) a marker left by a cut-off apply is undone here too, even when there is no drop-in to remove; one that
  # cannot be undone stops here (triage 2 fix 3: the drop-in it names may be back after a later reload)
  [ "$DRY" = 1 ] || sshd_recover || { PH_WHY="an interrupted sshd change could not be undone (above)"; return 1; }
  if [ -e "$PH_DROP" ]; then
    PH_CH=1
    if [ "$DRY" = 1 ]; then echo "would remove ${PH_DROP#"$R"} (proven with sshd -T first, then ssh reloaded)"
    else ph_sa "" || { PH_WHY="the sshd drop-in ${PH_DROP#"$R"} could not be removed (above)"; return 1; }; fi
  fi
}
