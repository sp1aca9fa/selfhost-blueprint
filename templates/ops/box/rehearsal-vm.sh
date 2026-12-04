#!/usr/bin/env bash
# A49's rehearsal VM on the box host: a throwaway copy of the box to rehearse the reboot window on. Root only.
#   rehearsal-vm.sh create '<ssh public key>'   makes, installs and checks the VM (about 30 min; run it under
#                                               systemd-run so a dropped ssh session cannot cut it, e.g. mid apt-get)
#   rehearsal-vm.sh status | ssh-config | known-hosts   (the last two need no root)
#   rehearsal-vm.sh destroy [--all]             the VM, its disk, seed, address pin and caps; --all: the ISO too
# The VM as the rehearsal's step 1 checks it: UEFI Secure Boot (OVMF, Microsoft keys), an i6300esb watchdog
# (action reset), Ubuntu Server 24.04 installed offline from Ubuntu's signed ISO with its GA 6.8 kernel the
# only one, guided LVM with /boot its own ext4 partition, user boxvm (the given key, passwordless sudo),
# needrestart, Tailscale (the owner logs it in). create checks each before it says OK.
# Offline: the VM has no network card during the install, so subiquity reaches no mirror and installs from
# the ISO's pool (apt.fallback: offline-install): no kernel or security updates come in. The card is added
# after, with a netplan file for it written in late-commands (the installer's own config has no interface). Unattended upgrades in the VM then skip linux-* until destroy: a kernel they installed before the
# rehearsal's step 10 would break its "would reboot (default kernel ...)" check.
# Refuses before any change: not root, another libvirt domain or machine.slice drop-in (the caps hold every
# guest), a trial kernel, busy (75), unfinished dpkg work, MemAvailable under 4 GiB, under 30 GiB free on
# /var (the ISO, its copy at the peak and the disk growing to 12 GiB, with room left for the apps), no /dev/kvm,
# no libvirt network 'default'. FAIL lines go to stderr, so ssh-config's output alone can go to a file.
set -euo pipefail
NAME=rehearsal-vm
SRC="$(dirname "$(readlink -f "$0")")"
. "$SRC/box-common.sh"

usage() { echo "usage: sudo rehearsal-vm.sh create '<ssh public key>' | status | ssh-config | known-hosts | destroy [--all]" >&2; exit 2; }
CMD="${1:-}" KEY="" ALL=0
case "$CMD $#" in
  "create 2") KEY="$2" ;;
  "status 1" | "ssh-config 1" | "known-hosts 1" | "destroy 1") ;;
  "destroy 2") [ "$2" = --all ] || usage; ALL=1 ;;
  *) usage ;;
esac
if [ "$CMD" = create ]; then
  re='^(ssh-ed25519|ssh-rsa|ecdsa-sha2-nistp(256|384|521)|sk-ssh-ed25519@openssh\.com|sk-ecdsa-sha2-nistp256@openssh\.com) (AAAA[A-Za-z0-9+/]+=*)( [^[:cntrl:]]*)?$'
  [[ "$KEY" =~ $re ]] || { echo "$NAME: FAIL: the argument is not one ssh public key line (cat ~/.ssh/boxvm.pub)" >&2; exit 2; }
  KEY="${BASH_REMATCH[1]} ${BASH_REMATCH[3]}" # the comment is dropped: nothing but base64 goes into the seed
fi
case "$CMD" in ssh-config | known-hosts) ;; *) need_root ;; esac # those two only read files: no sudo, so their output can go to a WSL file

VM=boxvm MAC=52:54:00:a4:90:01 MARK="selfhost A49 rehearsal VM"
VD="$R/var/lib/libvirt/images/$VM" CACHE="$R/var/cache/selfhost-box/rehearsal-vm"
DROPIN="$R/etc/systemd/system/machine.slice.d/50-rehearsal-vm.conf"
KEYRING="$R/etc/apt/trusted.gpg.d/ubuntu-keyring-2012-cdimage.gpg" ISOURL=https://releases.ubuntu.com/24.04
CODE="$R/usr/share/OVMF/OVMF_CODE_4M.ms.fd" VARS="$R/usr/share/OVMF/OVMF_VARS_4M.ms.fd" # ovmf's secure-enrolled pair
PKGS=(qemu-kvm libvirt-daemon-system virtinst ovmf cloud-image-utils xorriso)
TOOLS=(virsh virt-install xorriso cloud-localds qemu-img gpgv ssh-keygen openssl)
V=(virsh -c qemu:///system)
SSHVM=(ssh -F /dev/null -i "$VD/key" -o IdentitiesOnly=yes -o BatchMode=yes -o ConnectTimeout=10
  -o HostKeyAlgorithms=ssh-ed25519 -o StrictHostKeyChecking=accept-new -o "UserKnownHostsFile=$VD/known_hosts")
MADE=0
W="$(mktemp -d)"
trap 'rm -rf "$W"' EXIT

fail() {
  echo "$NAME: FAIL: $*" >&2
  [ "$MADE" = 0 ] || echo "$NAME: sudo $0 destroy undoes what was made" >&2
  exit 1
}
has_virsh() { command -v virsh >/dev/null; }
has_dom() { has_virsh && "${V[@]}" dominfo "$VM" >/dev/null 2>&1; }
domstate() { "${V[@]}" domstate "$VM" 2>/dev/null || true; }
addr() { { "${V[@]}" domifaddr "$VM" --source lease 2>/dev/null || true; } | awk '$3 == "ipv4" { sub("/.*", "", $4); print $4; exit }' || true; }
unpin() { # the DHCP pin of the VM's address on the default network
  local h l=()
  h="$({ "${V[@]}" net-dumpxml default 2>/dev/null || true; } | grep -o "<host mac='$MAC'[^>]*/>" | head -1)" || return 0
  ! grep -qE '^Active: +yes' <<<"$("${V[@]}" net-info default 2>/dev/null)" || l=(--live)
  "${V[@]}" net-update default delete ip-dhcp-host "$h" --config "${l[@]}" >/dev/null
}
ssh_config() {
  printf '%s\n' "Host boxvm" "  HostName $1" "  User boxvm" "  IdentityFile ~/.ssh/boxvm" "  IdentitiesOnly yes" "  ProxyJump box" \
    "  HostKeyAlias boxvm" "  UserKnownHostsFile ~/.ssh/boxvm.known_hosts" "  StrictHostKeyChecking yes"
}
known_hosts() { awk '$2 == "ssh-ed25519" { print "boxvm", $2, $3; exit }' "$VD/known_hosts" 2>/dev/null || true; }

case "$CMD" in
  ssh-config) [ -s "$VD/address" ] || fail "no VM made by create"; ssh_config "$(cat "$VD/address")"; exit 0 ;;
  known-hosts) x="$(known_hosts)"; [ -n "$x" ] || fail "no VM made by create"; echo "$x"; exit 0 ;;
  status)
    if has_dom; then
      echo "$NAME: $VM is $(domstate), address $(cat "$VD/address" 2>/dev/null || echo unknown)"
    else
      echo "$NAME: no VM $VM"
    fi
    [ ! -e "$DROPIN" ] || echo "$NAME: caps: $(systemctl show machine.slice -p MemoryHigh -p MemoryMax | paste -sd' ')"
    for f in "$CACHE"/*; do [ ! -f "$f" ] || echo "$NAME: cache: $f"; done
    exit 0 ;;
  destroy)
    ! is_running rehearsal-vm-create.service || fail "create still runs (rehearsal-vm-create): wait for its OK or FAIL line"
    if has_dom; then
      [ "$("${V[@]}" desc "$VM" 2>/dev/null)" = "$MARK" ] || fail "the domain $VM was not made by this script (its description is not '$MARK'): nothing removed"
      [ "$(domstate)" = "shut off" ] || "${V[@]}" destroy "$VM" >/dev/null
      "${V[@]}" undefine "$VM" --nvram --managed-save >/dev/null
    fi
    ! has_virsh || unpin || fail "cannot remove the VM's address pin from libvirt's network 'default'"
    [ ! -e "$VD/net-started" ] || "${V[@]}" net-destroy default >/dev/null || fail "cannot stop libvirt's network 'default' (create started it)"
    [ ! -e "$DROPIN" ] || { rm -f "$DROPIN"; systemctl daemon-reload; }
    rm -rf "${VD:?}"
    if [ "$ALL" = 1 ]; then rm -rf "${CACHE:?}"; else rm -f "$CACHE"/*.part; echo "$NAME: kept the ISO cache $CACHE (destroy --all removes it)"; fi
    echo "$NAME: OK: $VM destroyed"
    exit 0 ;;
esac

# --- create: refusals first, nothing has changed yet ---
if has_virsh; then
  d="$("${V[@]}" list --all --name)" || fail "cannot list the libvirt domains (virsh)"
  d="$(grep . <<<"$d" | paste -sd' ')" || true
  [ "$d" != "$VM" ] || fail "$VM exists: sudo $0 destroy first"
  [ -z "$d" ] || fail "another libvirt domain is defined ($d): the caps on machine.slice would hold it too"
fi
[ ! -e "$VD" ] || fail "$VD is left from an earlier create: sudo $0 destroy first"
for f in "$R"/etc/systemd/system/machine.slice.d/*.conf; do
  [ ! -e "$f" ] || [ "$f" = "$DROPIN" ] || fail "machine.slice has another drop-in ($f): its caps and these would mix"
done
[ ! -f "$TRIAL" ] || fail "a trial kernel waits for boot-check ($TRIAL): try after its verdict"
why="$(busy)"
[ -z "$why" ] || { echo "$NAME: FAIL: busy: $why" >&2; exit 75; }
x="$(dpkg --audit 2>&1)" && [ -z "$x" ] || fail "dpkg has unfinished work (dpkg --audit): sudo dpkg --configure -a first"
m="$(sed -n 's/^MemAvailable: *\([0-9]*\) kB$/\1/p' "$R/proc/meminfo" 2>/dev/null)" || m=""
[[ "$m" =~ ^[0-9]+$ ]] || fail "cannot read MemAvailable in /proc/meminfo"
[ "$m" -ge 4194304 ] || fail "only $((m / 1024)) MiB of memory is available: the VM needs 4 GiB free (MemAvailable) so the apps keep theirs"
a="$(df -Pk "$R/var" 2>/dev/null | awk 'NR == 2 { print $4 }')" || a=""
[[ "$a" =~ ^[0-9]+$ ]] || fail "cannot read the free space on /var (df)"
[ "$a" -ge $((30 * 1024 * 1024)) ] || fail "only $((a / 1024 / 1024)) GiB free on /var: the ISO, its copy and the VM's 12 GiB disk need 30 GiB, with room left for the apps"
[ -c "$R/dev/kvm" ] || fail "no /dev/kvm: turn on virtualization (VT-x) in the firmware settings"

# Packages, only when a tool is missing (A75 installs the same ones).
missing=""
for c in "${TOOLS[@]}"; do command -v "$c" >/dev/null || missing+=" $c"; done
if [ -n "$missing" ]; then
  echo "$NAME: missing:$missing: installing ${PKGS[*]}"
  # needrestart suspended: a library upgrade pulled in here must not restart the apps' services.
  NEEDRESTART_SUSPEND=1 DEBIAN_FRONTEND=noninteractive apt-get install -y -q -o DPkg::Lock::Timeout=600 "${PKGS[@]}" >/dev/null || fail "apt-get install ${PKGS[*]} failed"
  for c in "${TOOLS[@]}"; do command -v "$c" >/dev/null || fail "$c is still missing after apt-get install"; done
fi
for f in "$CODE" "$VARS" "$KEYRING"; do [ -r "$f" ] || fail "$f is missing (packages ovmf, ubuntu-keyring)"; done
x="$("${V[@]}" net-info default 2>/dev/null)" || fail "libvirt has no network 'default'"

# The ISO: Ubuntu's signed list, then the newest 24.04 live-server ISO's sum (the list keeps several point
# releases; the box runs the newest); a cached copy is used when it matches.
mkdir -p "$CACHE"
for g in SHA256SUMS SHA256SUMS.gpg; do curl -fsSL --proto =https --retry 3 -o "$W/$g" "$ISOURL/$g" || fail "cannot download $ISOURL/$g"; done
gpgv --keyring "$KEYRING" "$W/SHA256SUMS.gpg" "$W/SHA256SUMS" >/dev/null 2>&1 || fail "the signature of $ISOURL/SHA256SUMS did not verify (gpgv): nothing made"
{ grep -E '^[0-9a-f]{64} \*?ubuntu-24\.04(\.[0-9]+)?-live-server-amd64\.iso$' "$W/SHA256SUMS" || true; } | sort -V -k2 | tail -n 1 >"$W/iso.sum"
[ -s "$W/iso.sum" ] || fail "the signed list holds no 24.04 live-server ISO: nothing made"
ISO="$(sed -E 's/^[0-9a-f]{64} \*?//' "$W/iso.sum")"
if ! (cd "$CACHE" && sha256sum -c --status "$W/iso.sum" 2>/dev/null); then
  echo "$NAME: downloading $ISO (about 3 GB)"
  curl -fsSL --proto =https --retry 3 -o "$CACHE/$ISO.part" "$ISOURL/$ISO" || fail "cannot download $ISOURL/$ISO"
  mv -f "$CACHE/$ISO.part" "$CACHE/$ISO"
  (cd "$CACHE" && sha256sum -c --status "$W/iso.sum") || { rm -f "$CACHE/$ISO"; fail "$ISO does not match its signed sha256: deleted, nothing made"; }
fi
for f in "$CACHE"/*.iso "$CACHE"/*.part; do [ ! -e "$f" ] || [ "$f" = "$CACHE/$ISO" ] || rm -f "$f"; done # older point releases
# The offline install takes the kernel from the ISO's pool: without linux-generic 6.8 there it would stop at
# subiquity's error screen.
x="$(xorriso -indev "$CACHE/$ISO" -find /pool -name 'linux-generic_6.8.*' 2>/dev/null)" || x=""
grep -q 'linux-generic_6\.8\.' <<<"$x" || fail "$ISO has no linux-generic 6.8 in its pool, so the offline install cannot take the GA kernel: nothing made"

# The install ISO: the same, with `autoinstall` on its first entry (no confirmation prompt) and a 1 s menu.
# The boot chain (shim, GRUB) stays Ubuntu's signed one: xorriso replays its boot records.
MADE=1
mkdir -p "$VD"
if ! grep -qE '^Active: +yes' <<<"$("${V[@]}" net-info default 2>/dev/null)"; then
  "${V[@]}" net-start default >/dev/null || fail "cannot start libvirt's network 'default'"
  touch "$VD/net-started" # destroy stops it again
fi
xorriso -osirrox on -indev "$CACHE/$ISO" -extract /boot/grub/grub.cfg "$W/grub.cfg.iso" >/dev/null 2>&1 || fail "cannot read /boot/grub/grub.cfg in $ISO (xorriso)"
awk '!d && /^[[:space:]]*linux[[:space:]]+\/casper\/vmlinuz[[:space:]]+---/ { sub(/[[:space:]]+---/, " autoinstall console=ttyS0,115200 ---"); d = 1 }
  /^set timeout=/ { $0 = "set timeout=1" } { print }' "$W/grub.cfg.iso" >"$W/grub.cfg"
[ "$(grep -c ' autoinstall ' "$W/grub.cfg")" = 1 ] && grep -qx 'set timeout=1' "$W/grub.cfg" ||
  fail "the ISO's grub.cfg has no 'set timeout=' and 'linux /casper/vmlinuz ... ---' lines: an unknown layout"
xorriso -indev "$CACHE/$ISO" -outdev "$VD/install.iso" -map "$W/grub.cfg" /boot/grub/grub.cfg -boot_image any replay >/dev/null 2>&1 ||
  fail "cannot write the install ISO (xorriso)"

# The seed: autoinstall for subiquity (nocloud, label cidata). The password is random and never shown:
# ssh keys only. Our own key lets this script finish the setup; it goes with the VM's folder.
ssh-keygen -q -t ed25519 -N "" -C "$NAME" -f "$VD/key"
pw="$(openssl rand -hex 24 | openssl passwd -6 -stdin)" && [ -n "$pw" ] || fail "cannot make a password hash (openssl)"
cat >"$W/user-data" <<EOF
#cloud-config
autoinstall:
  version: 1
  locale: en_US.UTF-8
  keyboard: {layout: us}
  apt: {geoip: false, fallback: offline-install}
  kernel: {package: linux-generic}
  storage: {layout: {name: lvm}}
  identity: {hostname: $VM, username: boxvm, password: '$pw'}
  ssh:
    install-server: true
    allow-pw: false
    authorized-keys: ['$KEY', '$(cut -d' ' -f1,2 "$VD/key.pub")']
  late-commands:
    - "echo 'boxvm ALL=(ALL) NOPASSWD:ALL' > /target/etc/sudoers.d/boxvm && chmod 440 /target/etc/sudoers.d/boxvm"
    - "echo 'network: {version: 2, ethernets: {en: {match: {name: \"en*\"}, dhcp4: true}}}' > /target/etc/netplan/60-boxvm.yaml && chmod 600 /target/etc/netplan/60-boxvm.yaml"
  error-commands: [poweroff]
  shutdown: poweroff
EOF
printf 'instance-id: %s-install\nlocal-hostname: %s\n' "$VM" "$VM" >"$W/meta-data"
cloud-localds "$VD/seed.iso" "$W/user-data" "$W/meta-data" || fail "cannot write the seed (cloud-localds)"
qemu-img create -q -f qcow2 "$VD/disk.qcow2" 12G || fail "cannot make the disk (qemu-img)"

# Caps: libvirt puts the VM in machine.slice, a sibling of the apps' system.slice. MemoryMax kills qemu,
# never an app; 3G holds the 2 GiB guest and qemu's own.
mkdir -p "$(dirname "$DROPIN")"
printf '%s\n' "# rehearsal-vm.sh (A49): the VM's caps; destroy removes this file." "[Slice]" CPUWeight=25 IOWeight=25 MemoryHigh=2700M MemoryMax=3G >"$DROPIN"
systemctl daemon-reload
x="$(systemctl show machine.slice -p MemoryMax --value)" || x=""
[ "$x" = 3221225472 ] || fail "machine.slice does not have MemoryMax=3G after $DROPIN (it shows '$x')"

# The install: no network card; the empty disk boots first (order 1), so the ISO (order 2) starts it.
osv=ubuntu24.04
l="$(virt-install --osinfo list 2>/dev/null)" || l=""
grep -qE '(^|[ ,])ubuntu24\.04(,|$)' <<<"$l" || osv=linux2022
virt-install --connect qemu:///system --import --name "$VM" --metadata "description=$MARK" --memory 2048 --vcpus 2 \
  --cpu host-passthrough --machine q35 --features smm.state=on \
  --boot "loader=$CODE,loader.readonly=yes,loader.type=pflash,loader.secure=yes,nvram.template=$VARS" \
  --disk "path=$VD/disk.qcow2,format=qcow2,bus=virtio,boot.order=1" --disk "path=$VD/install.iso,device=cdrom,boot.order=2" \
  --disk "path=$VD/seed.iso,device=cdrom" --network none --watchdog i6300esb,action=reset --os-variant "$osv" \
  --graphics none --noautoconsole >/dev/null || fail "virt-install failed"
echo "$NAME: installing offline (10 to 30 minutes; to watch it: sudo virsh console $VM, leave with Ctrl+])"
for ((i = 0; i < 120; i++)); do [ "$(domstate)" = "shut off" ] && break; sleep 30; done
[ "$(domstate)" = "shut off" ] || fail "the install did not end within 60 minutes: look at sudo virsh console $VM"

# First boot: the ISOs out, the card in, its address pinned so the ssh config stays right.
for t in $("${V[@]}" domblklist "$VM" --details | awk '$2 == "cdrom" { print $3 }'); do
  "${V[@]}" detach-disk "$VM" "$t" --config >/dev/null || fail "cannot detach $t"
done
rm -f "$VD/install.iso" "$VD/seed.iso"
"${V[@]}" attach-interface "$VM" network default --model virtio --mac "$MAC" --config >/dev/null || fail "cannot add the network card"
"${V[@]}" start "$VM" >/dev/null || fail "cannot start $VM"
p="$(cat "$R/run/libvirt/qemu/$VM.pid" 2>/dev/null)" || p=""
[[ "$p" =~ ^[0-9]+$ ]] && grep -q '/machine\.slice/' "$R/proc/$p/cgroup" 2>/dev/null ||
  { "${V[@]}" destroy "$VM" >/dev/null 2>&1 || true; fail "the VM's qemu is not in machine.slice, so its caps would not hold: the VM is stopped"; }
IP=""
for ((i = 0; i < 36; i++)); do IP="$(addr)"; [ -n "$IP" ] && break; sleep 5; done
[ -n "$IP" ] || fail "the VM got no address on the default network within 3 minutes"
unpin || true
"${V[@]}" net-update default add ip-dhcp-host "<host mac='$MAC' ip='$IP'/>" --live --config >/dev/null || fail "cannot pin $IP to the VM"
echo "$IP" >"$VD/address"
for ((i = 1; ; i++)); do
  e="$("${SSHVM[@]}" "boxvm@$IP" true 2>&1)" && break
  [ "$i" -lt 30 ] || fail "the VM did not take ssh at $IP for 5 minutes (last: ${e##*$'\n'})"
  sleep 10
done

# In the VM: the host's time zone, no unattended kernel updates, the archive in apt's sources (an offline
# install may leave none, or a disabled one: judged by apt-cache policy), Tailscale from its repository,
# needrestart; then the step 1 facts, and that the archive has a newer GA kernel (step 10) and the HWE one (step 13).
tz="$(timedatectl show -p Timezone --value 2>/dev/null)" || tz=""
[[ "$tz" =~ ^[A-Za-z0-9_+-]+(/[A-Za-z0-9_+-]+)*$ ]] || { echo "$NAME: the host's time zone is unknown: the VM stays on UTC"; tz=""; }
out="$("${SSHVM[@]}" "boxvm@$IP" "bash -s -- '$tz'" 2>&1 <<'GUEST'
set -euo pipefail
sudo cloud-init status --wait >/dev/null 2>&1 || true
[ -z "$1" ] || sudo timedatectl set-timezone "$1"
echo 'Unattended-Upgrade::Package-Blacklist { "linux-"; };' | sudo tee /etc/apt/apt.conf.d/51-boxvm-rehearsal >/dev/null
curl -fsSL https://pkgs.tailscale.com/stable/ubuntu/noble.noarmor.gpg | sudo tee /usr/share/keyrings/tailscale-archive-keyring.gpg >/dev/null
curl -fsSL https://pkgs.tailscale.com/stable/ubuntu/noble.tailscale-keyring.list | sudo tee /etc/apt/sources.list.d/tailscale.list >/dev/null
while systemctl is-active -q apt-daily.service apt-daily-upgrade.service; do sleep 10; done
sudo apt-get -q update >/dev/null
if ! apt-cache policy | grep -q 'archive\.ubuntu\.com/ubuntu noble-updates/'; then # none, or only disabled ones
  printf '%s\n' 'Types: deb' 'URIs: http://archive.ubuntu.com/ubuntu/' 'Suites: noble noble-updates noble-backports noble-security' \
    'Components: main restricted universe multiverse' 'Signed-By: /usr/share/keyrings/ubuntu-archive-keyring.gpg' |
    sudo tee /etc/apt/sources.list.d/ubuntu.sources >/dev/null
  sudo apt-get -q update >/dev/null
fi
A=(-q -y -o DPkg::Lock::Timeout=600)
sudo DEBIAN_FRONTEND=noninteractive apt-get "${A[@]}" install tailscale >/dev/null
command -v needrestart >/dev/null || sudo DEBIAN_FRONTEND=noninteractive apt-get "${A[@]}" install needrestart >/dev/null
sudo modprobe i6300esb
echo "kernel=$(uname -r)"; echo "kernels=$(ls /boot/vmlinuz-* | wc -l)"
echo "ids=$(sudo grep -c "gnulinux-$(uname -r)-advanced-" /boot/grub/grub.cfg)"
echo "fs=$(sudo grub-probe --target=fs /boot/grub) abs=[$(sudo grub-probe --target=abstraction /boot/grub)]"
echo "wd=$(cat /sys/class/watchdog/watchdog0/identity) $(cat /sys/class/watchdog/watchdog0/state)"
echo "sb=$(od -An -tu1 /sys/firmware/efi/efivars/SecureBoot-8be4df61-93ca-11d2-aa0d-00e098032b8c | awk '{ print $NF }')"
echo "nr=$(command -v needrestart) ts=$(command -v tailscale) lock=$(ls /var/lib/dpkg/lock-frontend)"
echo "kx=$(cat /sys/kernel/kexec_crash_loaded)"
echo "upd=$(apt-cache policy linux-generic | awk '/Installed:/ { i = $2 } /Candidate:/ { c = $2 } END { print (c != i) }')"
echo "hwe=$(apt-cache show linux-image-generic-hwe-24.04 >/dev/null 2>&1 && echo 1)"
GUEST
)" || fail "the setup in the VM failed:"$'\n'"$out"
bad=""
for p in '^kernel=6\.8\.' '^kernels=1$' '^ids=1$' '^fs=ext2 abs=\[\]$' '^wd=i6300ESB.* inactive$' '^sb=1$' '^nr=/.* ts=/.* lock=/var/lib/dpkg/lock-frontend$' '^kx=[01]$' '^upd=1$' '^hwe=1$'; do
  grep -qE -- "$p" <<<"$out" || bad+=" /$p/"
done
[ -z "$bad" ] || fail "the VM would not pass the rehearsal's step 1 (missing$bad):"$'\n'"$out"
[ -n "$(known_hosts)" ] || fail "no ed25519 host key of the VM in $VD/known_hosts"

echo "$NAME: OK: $VM runs kernel $(sed -n 's/^kernel=//p' <<<"$out") at $IP: Secure Boot on, watchdog i6300ESB, /boot ext4 outside LVM, one kernel"
echo "$NAME: WSL ssh config (ssh-config prints it again):"
ssh_config "$IP"
echo "$NAME: Tailscale, from WSL once ssh boxvm works, with an auth key you made:"
echo "printf 'Tailscale auth key: ' && read -rs K && echo && ssh boxvm \"sudo tailscale up --auth-key=\$K\"; unset K" # bash and zsh
