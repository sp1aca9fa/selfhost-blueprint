#!/bin/bash -p
# phone-hop (a123 plan D1, chunk 2): the forced command of the box user claude-phone (its sshd drop-in and every
# key line's command=). It only hops on to vmterm@<VM> with the box's own hop key, whose one forced command in the VM
# is claude-term-attach; the phone key never reaches the VM. Fixed paths, no environment read but the repo asked
# for: SSH_ORIGINAL_COMMAND, empty (the repo menu) or one repo name. Both refusals come before any ssh and never echo
# what was sent. The VM's address is the one pinned with its host key in the hop's known_hosts (install.sh writes it).
set -u
D=/var/lib/claude-vm-phone
r="${SSH_ORIGINAL_COMMAND:-}"
if [ -n "$r" ] && { ! [[ "$r" =~ ^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$ ]] || [[ "$r" == *..* ]]; }; then
  echo "phone-hop: refused: not a repo name (send nothing for the menu)" >&2; exit 2
fi
[ -t 0 ] && [ -t 1 ] || { echo "phone-hop: refused: Claude's terminal needs a terminal (ssh -t)" >&2; exit 2; }
ip="$(head -n 1 "$D/known_hosts" 2>/dev/null | cut -d' ' -f1)"
[[ "$ip" =~ ^[0-9]{1,3}(\.[0-9]{1,3}){3}$ ]] || { echo "phone-hop: the VM's pinned address is missing (sudo claude-vm-install)" >&2; exit 1; }
exec /usr/bin/ssh -F /dev/null -e none -tt -i "$D/id_ed25519" -o IdentitiesOnly=yes -o StrictHostKeyChecking=yes \
  -o "UserKnownHostsFile=$D/known_hosts" -o GlobalKnownHostsFile=/dev/null -o ClearAllForwardings=yes -o ForwardAgent=no \
  -o ForwardX11=no -o PermitLocalCommand=no -o ConnectTimeout=10 "vmterm@$ip" -- ${r:+"$r"}
