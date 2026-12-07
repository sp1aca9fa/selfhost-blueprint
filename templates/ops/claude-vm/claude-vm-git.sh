# Sourced by box-push.sh and claude-vm-bundle.sh after box-common.sh and claude-vm-common.sh (A75 plan
# section 8). Everything that comes from the VM is data: git on the host runs with no system or global
# config, no hook, no fsmonitor, no attributes file and ssh as its only transport; a fetched repo's config
# never reaches the host (only objects and the one ref asked for), and the host writes its mirrors' config.
# The repos and their GitHub names come from the host's own copy of guest/repos.conf, never from the VM.

# GitHub's ssh host key (https://api.github.com/meta, checked 2026-12-03; the same as guest-setup.sh's).
GH_HOSTKEY="ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl"
HREPOS="$SRC/guest/repos.conf"

# The owner's context: run as OWNER_USER, never root. Sets H (home), the push limits and the VM's ssh.
owner_ctx() {
  [[ "${OWNER_USER:-}" =~ ^[a-z_][a-z0-9_-]{0,31}$ ]] && [ "$OWNER_USER" != root ] || fail "OWNER_USER in $VMCONF is not set (run the claude-vm install)"
  [ "$(id -u)" != 0 ] || fail "run as $OWNER_USER, not root or sudo: the keys are $OWNER_USER's"
  [ "$(id -un)" = "$OWNER_USER" ] || fail "run as $OWNER_USER (OWNER_USER in $VMCONF)"
  H="$R$(getent passwd "$OWNER_USER" | cut -d: -f6)"
  [ "$H" != "$R" ] && [[ "$H" =~ ^/[A-Za-z0-9._/-]+$ ]] || fail "no plain home folder for $OWNER_USER"
  [[ "${PUSH_MAX_MB:-}" =~ ^[1-9][0-9]{0,4}$ ]] || fail "PUSH_MAX_MB='${PUSH_MAX_MB:-}' in $VMCONF is not 1-99999"
  [[ "${PUSH_FREE_FLOOR_GB:-}" =~ ^[0-9]{1,7}$ ]] || fail "PUSH_FREE_FLOOR_GB='${PUSH_FREE_FLOOR_GB:-}' in $VMCONF is not a number"
  MAXB=$((PUSH_MAX_MB << 20)) FLOORB=$((PUSH_FREE_FLOOR_GB << 30))
  # The VM over the restricted key: never the owner's agent (it may hold the GitHub key), host key pinned.
  VMSSH="ssh -F /dev/null -i $H/.ssh/claude-vm-fetch -o IdentitiesOnly=yes -o IdentityAgent=none -o BatchMode=yes"
  VMSSH+=" -o StrictHostKeyChecking=yes -o UserKnownHostsFile=$H/.ssh/claude-vm.known_hosts -o GlobalKnownHostsFile=/dev/null"
  VMSSH+=" -o ForwardAgent=no -o ClearAllForwardings=yes -o ConnectTimeout=10"
  VMURL="vmfetch@$VM_IP"
}
vm_cmd() { $VMSSH "$VMURL" "$@"; }

# Every repo in repos.conf (name and owner/repo), in its order; the same pattern as guest-common.sh.
ALLREPOS=() ALLSLUGS=()
read_host_repos() {
  local slug kind rest n=0
  [ -r "$HREPOS" ] || fail "cannot read $HREPOS (run the claude-vm install)"
  while read -r slug kind rest; do
    n=$((n + 1))
    [ -n "$slug" ] && [ "${slug:0:1}" != "#" ] || continue
    [[ "$slug" =~ ^[A-Za-z0-9-]+/[A-Za-z0-9][A-Za-z0-9._-]{0,99}$ ]] && [[ "$slug" != *..* ]] && { [ "$kind" = public ] || [ "$kind" = private ]; } ||
      fail "$HREPOS line $n is not '<owner/repo> public|private [<parent> <path>]'"
    ALLREPOS+=("${slug#*/}") ALLSLUGS+=("$slug")
  done <"$HREPOS"
  [ "${#ALLREPOS[@]}" -gt 0 ] || fail "$HREPOS lists no repo"
}
slug_of() { local i; for i in "${!ALLREPOS[@]}"; do [ "${ALLREPOS[$i]}" != "$1" ] || { echo "${ALLSLUGS[$i]}"; return 0; }; done; return 1; }

# hgit <ssh command> <git args>: git as described at the top, with the given ssh for its one transport.
# HGT (W98 fix 1 item 8, set only by claude-vm-bundle's hgd): seconds before git is killed (exit 124).
hgit() {
  local s="$1"
  shift
  ${HGT:+timeout -k 10 "$HGT"} env -i "PATH=$PATH" "HOME=$H" LANG=C LC_ALL=C ${SSH_AUTH_SOCK:+"SSH_AUTH_SOCK=$SSH_AUTH_SOCK"} "GIT_SSH_COMMAND=$s" GIT_SSH_VARIANT=ssh \
    GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null GIT_ATTR_NOSYSTEM=1 GIT_TERMINAL_PROMPT=0 GIT_NO_REPLACE_OBJECTS=1 GIT_PROTOCOL_FROM_USER=0 \
    git -c core.hooksPath=/dev/null -c core.fsmonitor=false -c core.attributesFile=/dev/null -c protocol.allow=never -c protocol.ssh.allow=always "$@"
}

# free_bytes <dir>: bytes free on its filesystem, or nothing (unknown).
free_bytes() { local b; b="$(df -B1 --output=avail "$1" 2>/dev/null | tail -1 | tr -d ' ')" || b=""; [[ "$b" =~ ^[0-9]+$ ]] && echo "$b"; }
mb() { echo "$((($1 + (1 << 20) - 1) >> 20)) MB"; }
# clean (text from the VM for the owner's terminal) is in claude-vm-common.sh (fix 1b item 13).
