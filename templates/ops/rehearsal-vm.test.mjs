// Tests for templates/ops/box/rehearsal-vm.sh (A49's rehearsal VM). It runs under bash with fakes for every
// command that acts on the box (virsh, virt-install, apt-get, curl, xorriso, ssh, systemctl, pgrep...);
// BOX_ROOT prefixes its paths. Real: coreutils, sha256sum, grep, sed, mawk as awk (as on Ubuntu).
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPT = join(dirname(fileURLToPath(import.meta.url)), 'box', 'rehearsal-vm.sh');
const ISO = 'ubuntu-24.04.3-live-server-amd64.iso';
const KEY = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOwnerKey owner@wsl';
const VD = 'var/lib/libvirt/images/boxvm', CACHE = 'var/cache/selfhost-box/rehearsal-vm';
const DROPIN = 'etc/systemd/system/machine.slice.d/50-rehearsal-vm.conf';
const GRUB = 'set timeout=30\n\nloadfont unicode\n\nmenuentry "Try or Install Ubuntu Server" {\n\tset gfxpayload=keep\n\tlinux\t/casper/vmlinuz  ---\n'
  + '\tinitrd\t/casper/initrd\n}\nmenuentry "Ubuntu Server with the HWE kernel" {\n\tset gfxpayload=keep\n\tlinux\t/casper/hwe-vmlinuz  ---\n\tinitrd\t/casper/hwe-initrd\n}\n';
const GOOD = 'kernel=6.8.0-71-generic\nkernels=1\nids=1\nfs=ext2 abs=[]\nwd=i6300ESB timer inactive\nsb=1\n'
  + 'nr=/usr/sbin/needrestart ts=/usr/bin/tailscale lock=/var/lib/dpkg/lock-frontend\nkx=0\nupd=1\nhwe=1\n';
const ALLOWED = 'bash env cat ls sort tail head grep sed cut tr mkdir rm rmdir cp mv stat chmod wc paste mktemp readlink dirname touch sha256sum'.split(' ');
const which = (c) => spawnSync('bash', ['-c', `command -v ${c}`], { encoding: 'utf8' }).stdout.trim();
const REAL = Object.fromEntries([...ALLOWED, 'mawk'].map((c) => [c, which(c)]));
const TOOLS = ['virsh', 'virt-install', 'xorriso', 'cloud-localds', 'qemu-img'];
const FAKES = {
  id: 'echo "${FAKE_UID:-0}"',
  sleep: '',
  pgrep: '[ -f "$FAKE/pgrep" ]',
  df: 'printf "Filesystem 1024-blocks Used Available Capacity Mounted on\\n/dev/x 1 1 %s 1%% /\\n" "$(cat "$FAKE/df" 2>/dev/null || echo 104857600)"',
  timedatectl: 'cat "$FAKE/tz" 2>/dev/null || echo Europe/Berlin',
  systemctl: `case "$1 $*" in
  "show "*MemoryHigh*) printf 'MemoryHigh=2831155200\\nMemoryMax=3221225472\\n' ;;
  "show "*) cat "$FAKE/memmax" 2>/dev/null || echo 3221225472 ;;
  "is-active "*) [ -f "$FAKE/active-$2" ] && { echo active; exit 0; }; echo inactive; exit 3 ;;
esac`,
  'apt-get': 'echo "apt-get env NEEDRESTART_SUSPEND=${NEEDRESTART_SUSPEND:-} DEBIAN_FRONTEND=${DEBIAN_FRONTEND:-}" >>"$FAKE/log"\n'
    + '[ ! -d "$FAKE/stash" ] || cp "$FAKE/stash"/* "$(dirname "$0")"/',
  dpkg: '[ "$1" = --audit ] && cat "$FAKE/dpkg-audit" 2>/dev/null; exit 0',
  curl: `o="" prev=""; for a; do [ "$prev" != -o ] || o="$a"; prev="$a"; done
u="\${@: -1}"; f="$FAKE/web/\${u##*/}"; [ -f "$f" ] || exit 22; cp "$f" "$o"`,
  gpgv: '[ ! -f "$FAKE/gpgv-fail" ]',
  xorriso: `a=("$@") out="" map=""
for ((i = 0; i < \${#a[@]}; i++)); do case "\${a[i]}" in -find) [ -f "$FAKE/no-pool" ] || echo "'/pool/main/l/linux-meta/linux-generic_6.8.0-71.71_amd64.deb'" ;; -extract) cp "$FAKE/grub.cfg" "\${a[i+2]}" ;; -outdev) out="\${a[i+1]}" ;; -map) map="\${a[i+1]}" ;; esac; done
[ -z "$out" ] || { cp "$map" "$out"; cp "$map" "$FAKE/grub.out"; }`,
  'cloud-localds': 'cp "$2" "$1"; cp "$2" "$FAKE/user-data"',
  'qemu-img': 'touch "${@: -2:1}"',
  'ssh-keygen': 'f="${@: -1}"; echo key >"$f"; echo "ssh-ed25519 AAAAhelperKey rehearsal-vm" >"$f.pub"',
  openssl: 'case "$1" in rand) echo 0123abcd ;; passwd) cat >/dev/null; echo \'$6$salt$hash\' ;; esac',
  'virt-install': 'case "$1" in --osinfo) echo "ubuntu24.04, ubuntu24.04" ;; *) touch "$FAKE/dom"; echo boxvm >"$FAKE/doms"; echo "selfhost A49 rehearsal VM" >"$FAKE/desc" ;; esac',
  virsh: `shift 2
case "$1" in
  list) cat "$FAKE/doms" 2>/dev/null; echo ;;
  dominfo) [ -f "$FAKE/dom" ] ;;
  domstate) f="$FAKE/state"; s="$(head -1 "$f")"; [ "$(wc -l <"$f")" -le 1 ] || sed -i 1d "$f"; echo "$s" ;;
  desc) cat "$FAKE/desc" 2>/dev/null || echo "No description for domain: boxvm" ;;
  net-start) echo yes >"$FAKE/net-active" ;;
  net-destroy) echo no >"$FAKE/net-active" ;;
  net-info) printf 'Name:           default\\nActive:         %s\\n' "$(cat "$FAKE/net-active" 2>/dev/null || echo yes)" ;;
  net-dumpxml) echo "<network>"; cat "$FAKE/pin" 2>/dev/null; echo "</network>" ;;
  net-update) case "$3" in add) echo "  <host mac='52:54:00:a4:90:01' ip='192.168.122.57'/>" >"$FAKE/pin" ;; delete) rm -f "$FAKE/pin" ;; esac ;;
  domifaddr) printf ' Name   MAC address          Protocol     Address\\n---\\n vnet0  52:54:00:a4:90:01    ipv4         192.168.122.57/24\\n' ;;
  domblklist) printf ' Type   Device   Target   Source\\n---\\n file   disk     vda      /x/disk.qcow2\\n file   cdrom    sda      /x/install.iso\\n file   cdrom    sdb      /x/seed.iso\\n' ;;
  start) echo 4242 >"$BOX_ROOT/run/libvirt/qemu/boxvm.pid" ;;
  undefine) rm -f "$FAKE/dom" "$FAKE/doms" ;;
esac`,
  ssh: `kh=""; for a; do case "$a" in UserKnownHostsFile=*) kh="\${a#*=}" ;; esac; done
[ -z "$kh" ] || echo "192.168.122.57 ssh-ed25519 AAAAvmHostKey" >"$kh"
if [ "\${@: -1}" = true ]; then
  n="$(cat "$FAKE/ssh-fails" 2>/dev/null || echo 0)"; [ "$n" -le 0 ] || { echo $((n - 1)) >"$FAKE/ssh-fails"; echo "Connection refused" >&2; exit 255; }
  exit 0
fi
cat >"$FAKE/guest-script"; echo "\${@: -1}" >"$FAKE/guest-cmd"; cat "$FAKE/guest-out"; exit "$(cat "$FAKE/guest-rc" 2>/dev/null || echo 0)"`,
};

let T, ROOT, FAKE, BIN, ALLOW;
const r = (p) => join(ROOT, p), f = (p) => join(FAKE, p);
const read = (p) => (fs.existsSync(p) ? fs.readFileSync(p, 'utf8') : '');
const w = (p, s = '') => { fs.mkdirSync(dirname(p), { recursive: true }); fs.writeFileSync(p, s); };
const exe = (p, body) => { w(p, `#!/bin/bash\n${body}\n`); fs.chmodSync(p, 0o755); };
const log = () => read(f('log'));
const sha = (s) => createHash('sha256').update(s).digest('hex');
const sums = (lines) => w(f('web/SHA256SUMS'), `${lines.join('\n')}\n`);

beforeEach(() => {
  T = fs.mkdtempSync(join(tmpdir(), 'rvm-'));
  [ROOT, FAKE, BIN, ALLOW] = ['root', 'fake', 'bin', 'allow'].map((d) => join(T, d));
  for (const [n, body] of Object.entries(FAKES)) exe(join(BIN, n), `echo "${n} $*" >>"$FAKE/log"\n${body}`);
  fs.mkdirSync(ALLOW);
  for (const c of ALLOWED) fs.symlinkSync(REAL[c], join(ALLOW, c));
  fs.symlinkSync(REAL.mawk, join(ALLOW, 'awk'));
  w(r('.box-test-root'));
  w(r('proc/meminfo'), 'MemTotal:       16000000 kB\nMemAvailable:    8000000 kB\n');
  fs.mkdirSync(r('dev'));
  fs.symlinkSync('/dev/null', r('dev/kvm')); // a character device
  for (const p of ['usr/share/OVMF/OVMF_CODE_4M.ms.fd', 'usr/share/OVMF/OVMF_VARS_4M.ms.fd', 'etc/apt/trusted.gpg.d/ubuntu-keyring-2012-cdimage.gpg']) w(r(p));
  fs.mkdirSync(r('run/libvirt/qemu'), { recursive: true });
  w(r('proc/4242/cgroup'), '0::/machine.slice/machine-qemu\\x2d1\\x2dboxvm.scope/libvirt/emulator\n');
  w(f('web/SHA256SUMS.gpg'));
  w(f(`web/${ISO}`), 'the iso\n');
  sums([`${sha('desktop\n')} *ubuntu-24.04.3-desktop-amd64.iso`, `${sha('the iso\n')} *${ISO}`]);
  w(f('grub.cfg'), GRUB);
  w(f('state'), 'running\nrunning\nshut off\n');
  w(f('guest-out'), GOOD);
});
afterEach(() => fs.rmSync(T, { recursive: true, force: true }));

function run(args, extra = {}) {
  const p = spawnSync('bash', [SCRIPT, ...args], {
    encoding: 'utf8', timeout: 60000, env: { PATH: `${BIN}:${ALLOW}`, BOX_ROOT: ROOT, FAKE, LC_ALL: 'C', TMPDIR: process.env.TMPDIR || tmpdir(), ...extra },
  });
  return { code: p.status, out: p.stdout + p.stderr, stdout: p.stdout };
}

test('create makes the VM offline from the signed ISO, checks it as step 1 does and prints the WSL ssh config', () => {
  const a = run(['create', KEY]);
  assert.equal(a.code, 0, a.out);
  assert.match(a.out, /OK: boxvm runs kernel 6\.8\.0-71-generic at 192\.168\.122\.57/);
  assert.match(a.out, /Host boxvm\n {2}HostName 192\.168\.122\.57\n {2}User boxvm\n.*\n.*\n {2}ProxyJump box\n/);
  assert.match(a.out, /printf 'Tailscale auth key: ' && read -rs K && echo && ssh boxvm "sudo tailscale up --auth-key=\$K"; unset K\n$/);
  const vi = log().split('\n').find((l) => l.startsWith('virt-install --connect'));
  for (const s of ['--import', '--name boxvm', '--memory 2048', '--vcpus 2', '--machine q35', '--features smm.state=on', 'loader.secure=yes',
    `loader=${ROOT}/usr/share/OVMF/OVMF_CODE_4M.ms.fd`, `nvram.template=${ROOT}/usr/share/OVMF/OVMF_VARS_4M.ms.fd`, '--network none',
    '--watchdog i6300esb,action=reset', '--os-variant ubuntu24.04', 'boot.order=1', `${VD}/install.iso,device=cdrom,boot.order=2`]) assert.ok(vi.includes(s), s);
  // The install ISO: autoinstall on the first entry only, a 1 s menu.
  assert.ok(log().includes(`xorriso -indev ${ROOT}/${CACHE}/${ISO} -outdev ${ROOT}/${VD}/install.iso -map`) && log().includes('-boot_image any replay'));
  assert.equal(read(f('grub.out')), GRUB.replace('set timeout=30', 'set timeout=1').replace('/casper/vmlinuz  ---', '/casper/vmlinuz autoinstall console=ttyS0,115200 ---'));
  // The seed: the key without its comment, the helper key, LVM, offline, poweroff, passwordless sudo.
  const ud = read(f('user-data'));
  assert.match(ud, /^#cloud-config\nautoinstall:\n {2}version: 1\n/);
  assert.ok(ud.includes("authorized-keys: ['ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOwnerKey', 'ssh-ed25519 AAAAhelperKey']"));
  assert.doesNotMatch(ud, /owner@wsl/);
  for (const s of ['storage: {layout: {name: lvm}}', 'apt: {geoip: false, fallback: offline-install}', 'kernel: {package: linux-generic}',
    "password: '$6$salt$hash'", 'allow-pw: false', 'shutdown: poweroff', "echo 'boxvm ALL=(ALL) NOPASSWD:ALL' > /target/etc/sudoers.d/boxvm"]) assert.ok(ud.includes(s), s);
  // After the install: ISOs out and deleted, the card in, the address pinned, caps on machine.slice.
  for (const s of ['virsh -c qemu:///system detach-disk boxvm sda --config', 'virsh -c qemu:///system detach-disk boxvm sdb --config',
    'virsh -c qemu:///system attach-interface boxvm network default --model virtio --mac 52:54:00:a4:90:01 --config',
    "virsh -c qemu:///system net-update default add ip-dhcp-host <host mac='52:54:00:a4:90:01' ip='192.168.122.57'/> --live --config"]) assert.ok(log().includes(s), s);
  assert.ok(log().indexOf('detach-disk') < log().indexOf(' start boxvm'));
  assert.ok(!fs.existsSync(r(`${VD}/install.iso`)) && !fs.existsSync(r(`${VD}/seed.iso`)));
  assert.match(read(r(DROPIN)), /\[Slice\]\nCPUWeight=25\nIOWeight=25\nMemoryHigh=2700M\nMemoryMax=3G\n/);
  assert.equal(read(f('guest-cmd')), "bash -s -- 'Europe/Berlin'\n");
  assert.match(read(f('guest-script')), /Package-Blacklist \{ "linux-"; \}/);
  assert.doesNotMatch(log(), /apt-get/); // every tool was there
  // The other commands, then destroy (keeps the ISO) and destroy --all.
  assert.equal(run(['ssh-config']).out.split('\n')[1], '  HostName 192.168.122.57');
  assert.equal(run(['ssh-config'], { FAKE_UID: '1000' }).out.split('\n')[1], '  HostName 192.168.122.57'); // no sudo: its output goes to a WSL file
  assert.match(run(['status'], { FAKE_UID: '1000' }).out, /FAIL: run as root/);
  assert.match(run(['destroy'], { FAKE_UID: '1000' }).out, /FAIL: run as root/);
  assert.deepEqual(run(['known-hosts']), { code: 0, out: 'boxvm ssh-ed25519 AAAAvmHostKey\n', stdout: 'boxvm ssh-ed25519 AAAAvmHostKey\n' });
  w(f('state'), 'running\n');
  assert.match(run(['status']).out, /boxvm is running, address 192\.168\.122\.57\n.*caps: MemoryHigh=2831155200 MemoryMax=3221225472\n.*cache: .*\.iso\n/);
  const d = run(['destroy']);
  assert.equal(d.code, 0, d.out);
  assert.ok(log().includes('virsh -c qemu:///system destroy boxvm') && log().includes('undefine boxvm --nvram --managed-save'));
  assert.ok(log().includes("net-update default delete ip-dhcp-host <host mac='52:54:00:a4:90:01' ip='192.168.122.57'/> --config --live"));
  assert.ok(!fs.existsSync(r(VD)) && !fs.existsSync(r(DROPIN)) && fs.existsSync(r(`${CACHE}/${ISO}`)));
  assert.match(d.out, /kept the ISO cache/);
  assert.equal(run(['destroy', '--all']).code, 0);
  assert.ok(!fs.existsSync(r(CACHE)));
  assert.match(run(['status']).out, /no VM boxvm/);
});

test('create refuses, changing nothing, on a bad argument, another VM or drop-in, a trial, busy, low memory or disk, no kvm', () => {
  assert.equal(run([]).code, 2);
  assert.equal(run(['destroy', '--now']).code, 2);
  for (const k of ['', 'ssh-ed25519', 'ssh-ed25519 notbase64', 'ssh-dss AAAAB3x', `${KEY}\nssh-ed25519 AAAAsecond`]) {
    const a = run(['create', k]);
    assert.equal(a.code, 2, k);
    assert.match(a.out, /not one ssh public key line/);
  }
  const cases = [
    [() => w(f('doms'), 'boxvm\n'), 1, /boxvm exists: sudo .* destroy first/],
    [() => w(f('doms'), 'claude-vm\n'), 1, /another libvirt domain is defined \(claude-vm\)/],
    [() => w(r('etc/systemd/system/machine.slice.d/50-claude-vm.conf')), 1, /machine.slice has another drop-in/],
    [() => w(r(`${VD}/disk.qcow2`)), 1, /left from an earlier create/],
    [() => w(r('var/lib/selfhost-box/trial'), 'x\n'), 1, /a trial kernel waits/],
    [() => w(f('pgrep')), 75, /busy: a backup pull/],
    [() => w(r('proc/meminfo'), 'MemAvailable:    4000000 kB\n'), 1, /only 3906 MiB of memory is available/],
    [() => w(r('proc/meminfo'), 'MemTotal: 1 kB\n'), 1, /cannot read MemAvailable/],
    [() => w(f('df'), '10485760'), 1, /only 10 GiB free on \/var/],
    [() => w(f('df'), 'x'), 1, /cannot read the free space/],
    [() => fs.rmSync(r('dev/kvm')), 1, /no \/dev\/kvm/],
  ];
  for (const [setup, code, re] of cases) {
    setup();
    const a = run(['create', KEY]);
    assert.equal(a.code, code, a.out);
    assert.match(a.out, re);
    assert.doesNotMatch(a.out, /destroy undoes/);
    assert.ok(!/virt-install --connect|apt-get|curl/.test(log()) && !fs.existsSync(r(DROPIN)), a.out);
    for (const p of [f('doms'), r('etc/systemd/system/machine.slice.d'), r('var/lib/selfhost-box/trial'), f('pgrep'), f('df')]) fs.rmSync(p, { recursive: true, force: true });
    fs.rmSync(r(VD), { recursive: true, force: true });
    w(r('proc/meminfo'), 'MemAvailable:    8000000 kB\n');
    if (!fs.existsSync(r('dev/kvm'))) fs.symlinkSync('/dev/null', r('dev/kvm'));
  }
});

test('create installs the packages only when a tool is missing, and stops when one still is', () => {
  fs.mkdirSync(f('stash'));
  for (const t of TOOLS) fs.renameSync(join(BIN, t), f(`stash/${t}`));
  const a = run(['create', KEY]);
  assert.equal(a.code, 0, a.out);
  assert.match(a.out, /missing: virsh virt-install xorriso cloud-localds qemu-img: installing/);
  assert.ok(log().includes('apt-get install -y -q -o DPkg::Lock::Timeout=600 qemu-kvm libvirt-daemon-system virtinst ovmf cloud-image-utils xorriso'));
  for (const t of TOOLS) fs.rmSync(join(BIN, t));
  fs.rmSync(f('stash'), { recursive: true });
  fs.rmSync(r(VD), { recursive: true });
  fs.rmSync(f('doms'));
  const b = run(['create', KEY]);
  assert.equal(b.code, 1);
  assert.match(b.out, /virsh is still missing after apt-get install/);
});

test('create stops before making anything on a bad signature, no ISO line, or an ISO that does not match', () => {
  const cases = [
    [() => w(f('gpgv-fail')), /signature of .*SHA256SUMS did not verify/],
    [() => sums([`${sha('desktop\n')} *ubuntu-24.04.3-desktop-amd64.iso`]), /holds no 24.04 live-server ISO/],
    // several point releases: the newest (version order, .10 after .3) is taken
    [() => sums([`${sha('the iso\n')} *${ISO}`, `${sha('x')} *ubuntu-24.04.10-live-server-amd64.iso`]), /cannot download https:\/\/releases.ubuntu.com\/24.04\/ubuntu-24\.04\.10-live-server-amd64\.iso/],
    [() => w(f(`web/${ISO}`), 'tampered\n'), /does not match its signed sha256: deleted/],
    [() => fs.rmSync(f('web/SHA256SUMS.gpg')), /cannot download https:\/\/releases.ubuntu.com\/24.04\/SHA256SUMS.gpg/],
  ];
  for (const [setup, re] of cases) {
    w(f('log'));
    setup();
    const a = run(['create', KEY]);
    assert.equal(a.code, 1, a.out);
    assert.match(a.out, re);
    assert.ok(!fs.existsSync(r(VD)) && !log().includes('virt-install --connect') && !fs.existsSync(r(`${CACHE}/${ISO}`)), a.out);
    fs.rmSync(f('gpgv-fail'), { force: true });
    w(f(`web/${ISO}`), 'the iso\n');
    w(f('web/SHA256SUMS.gpg'));
    sums([`${sha('the iso\n')} *${ISO}`]);
  }
});

test('create takes the newest of several 24.04 live-server ISOs in the signed list', () => {
  sums([`${sha('x')} *ubuntu-24.04.2-live-server-amd64.iso`, `${sha('the iso\n')} *${ISO}`, `${sha('d')} *ubuntu-24.04.9-desktop-amd64.iso`]);
  const a = run(['create', KEY]);
  assert.equal(a.code, 0, a.out);
  assert.match(log(), new RegExp(`curl .*/${ISO.replace(/\./g, '\\.')}$`, 'm'));
  sums([`${sha('the iso\n')} *${ISO}`]);
});

test('create uses a cached ISO that matches its signed sum, and downloads over one that does not', () => {
  w(r(`${CACHE}/${ISO}`), 'the iso\n');
  assert.equal(run(['create', KEY]).code, 0);
  assert.doesNotMatch(log(), new RegExp(`curl .*/${ISO.replace(/\./g, '\\.')}$`, 'm'));
  run(['destroy']);
  w(r(`${CACHE}/${ISO}`), 'old\n');
  w(f('log'));
  assert.equal(run(['create', KEY]).code, 0);
  assert.match(log(), /curl .*\.iso\.part https:\/\/releases\.ubuntu\.com\/24\.04\/ubuntu-24\.04\.3-live-server-amd64\.iso/);
  assert.equal(read(r(`${CACHE}/${ISO}`)), 'the iso\n');
});

test('create stops on an unknown ISO menu, an install that never ends, a VM outside machine.slice, or no ssh', () => {
  const cases = [
    [() => w(f('grub.cfg'), 'set timeout=30\nmenuentry "x" {\n\tlinux\t/casper/vmlinuz\n}\n'), /an unknown layout/],
    [() => w(f('memmax'), 'infinity\n'), /does not have MemoryMax=3G .* shows 'infinity'/],
    [() => w(f('state'), 'running\n'), /did not end within 60 minutes: look at sudo virsh console boxvm/],
    [() => w(r('proc/4242/cgroup'), '0::/system.slice/libvirtd.service\n'), /not in machine.slice, so its caps would not hold: the VM is stopped/],
    [() => w(f('ssh-fails'), '99\n'), /did not take ssh at 192\.168\.122\.57 for 5 minutes \(last: Connection refused\)/],
  ];
  for (const [setup, re] of cases) {
    setup();
    const a = run(['create', KEY]);
    assert.equal(a.code, 1, a.out);
    assert.match(a.out, re);
    assert.match(a.out, /destroy undoes what was made\n$/);
    if (/machine.slice, so/.test(re.source)) assert.ok(log().includes('virsh -c qemu:///system destroy boxvm'));
    assert.equal(run(['destroy']).code, 0);
    w(f('log'));
    w(f('grub.cfg'), GRUB);
    w(f('state'), 'running\nshut off\n');
    w(r('proc/4242/cgroup'), '0::/machine.slice/machine-qemu\\x2d1\\x2dboxvm.scope\n');
    for (const p of ['memmax', 'ssh-fails']) fs.rmSync(f(p), { force: true });
  }
});

test('create fails when the VM would not pass the rehearsal step 1, naming each fact', () => {
  const cases = [
    [GOOD.replace('kernel=6.8.0-71', 'kernel=6.11.0-29'), /missing \/\^kernel=6\\\.8\\\.\/\)/],
    [GOOD.replace('kernels=1', 'kernels=2'), /\/\^kernels=1\$\//],
    [GOOD.replace('fs=ext2 abs=[]', 'fs=ext2 abs=[lvm]'), /\/\^fs=ext2 abs=/],
    [GOOD.replace('sb=1', 'sb=0'), /\/\^sb=1\$\//],
    [GOOD.replace('wd=i6300ESB timer inactive', 'wd= '), /\/\^wd=i6300ESB/],
    [GOOD.replace('ts=/usr/bin/tailscale', 'ts='), /\/\^nr=/],
  ];
  for (const [out, re] of cases) {
    w(f('guest-out'), out);
    const a = run(['create', KEY]);
    assert.equal(a.code, 1, a.out);
    assert.match(a.out, /would not pass the rehearsal's step 1/);
    assert.match(a.out, re);
    run(['destroy']);
    w(f('state'), 'shut off\n');
  }
  w(f('guest-rc'), '100\n');
  w(f('guest-out'), 'E: Unable to locate package tailscale\n');
  const b = run(['create', KEY]);
  assert.equal(b.code, 1);
  assert.match(b.out, /the setup in the VM failed:\nE: Unable to locate package tailscale/);
});

test('an unknown host time zone leaves the VM on UTC', () => {
  w(f('tz'), "x'; rm -rf /\n");
  const a = run(['create', KEY]);
  assert.equal(a.code, 0, a.out);
  assert.match(a.out, /time zone is unknown: the VM stays on UTC/);
  assert.equal(read(f('guest-cmd')), "bash -s -- ''\n");
});

test('destroy refuses a boxvm it did not make, and status, ssh-config and known-hosts say when there is no VM', () => {
  w(f('dom'));
  w(f('desc'), 'my own VM\n');
  w(r(`${VD}/disk.qcow2`), 'data');
  const a = run(['destroy']);
  assert.equal(a.code, 1);
  assert.match(a.out, /not made by this script .*nothing removed/);
  assert.ok(fs.existsSync(r(`${VD}/disk.qcow2`)) && !/undefine/.test(log()));
  fs.rmSync(f('dom'));
  fs.rmSync(r(VD), { recursive: true });
  assert.match(run(['ssh-config']).out, /FAIL: no VM made by create/);
  assert.equal(run(['known-hosts']).code, 1);
  assert.deepEqual(run(['status']), { code: 0, out: 'rehearsal-vm: no VM boxvm\n', stdout: 'rehearsal-vm: no VM boxvm\n' });
});

// Review round 1 (code-reviewer-1.md), one test per finding.
test('finding 1: the seed gives the NIC added after the install a netplan config (the installer leaves it none)', () => {
  assert.equal(run(['create', KEY]).code, 0);
  assert.ok(read(f('user-data')).includes(`    - "echo 'network: {version: 2, ethernets: {en: {match: {name: \\"en*\\"}, dhcp4: true}}}' > /target/etc/netplan/60-boxvm.yaml && chmod 600 /target/etc/netplan/60-boxvm.yaml"\n`));
});

test('finding 2: ssh-config and known-hosts with no VM print nothing on stdout, so a WSL file never gets a FAIL line', () => {
  for (const c of ['ssh-config', 'known-hosts']) {
    const a = run([c], { FAKE_UID: '1000' });
    assert.equal(a.code, 1);
    assert.equal(a.stdout, '');
    assert.match(a.out, /FAIL: no VM made by create/);
  }
  assert.equal(run(['create', 'x']).stdout, '');
  w(f('doms'), 'boxvm\n');
  assert.equal(run(['create', KEY]).stdout, '');
});

test('finding 3: create fails when the archive has no newer GA kernel or no HWE kernel, and judges the sources by apt', () => {
  for (const [out, re] of [[GOOD.replace('upd=1', 'upd=0'), /\/\^upd=1\$\//], [GOOD.replace('hwe=1', 'hwe='), /\/\^hwe=1\$\//]]) {
    w(f('guest-out'), out);
    const a = run(['create', KEY]);
    assert.equal(a.code, 1, a.out);
    assert.match(a.out, re);
    run(['destroy']);
    w(f('state'), 'shut off\n');
  }
  const g = read(f('guest-script'));
  assert.match(g, /if ! apt-cache policy \| grep -q 'archive\\\.ubuntu\\\.com\/ubuntu noble-updates\/'; then/);
  assert.doesNotMatch(g, /grep -rqsE/);
});

test('finding 4: an ISO without linux-generic 6.8 in its pool stops create in seconds; a failed install powers off', () => {
  w(f('no-pool'));
  const a = run(['create', KEY]);
  assert.equal(a.code, 1);
  assert.match(a.out, /has no linux-generic 6\.8 in its pool.*nothing made/);
  assert.ok(!fs.existsSync(r(VD)) && !log().includes('virt-install --connect') && !fs.existsSync(r(DROPIN)));
  assert.ok(log().includes(`xorriso -indev ${ROOT}/${CACHE}/${ISO} -find /pool -name linux-generic_6.8.*`));
  fs.rmSync(f('no-pool'));
  assert.equal(run(['create', KEY]).code, 0);
  assert.match(read(f('user-data')), /\n {2}error-commands: \[poweroff\]\n/);
});

test('finding 5: create refuses unfinished dpkg work; destroy refuses while create still runs', () => {
  w(f('dpkg-audit'), 'The following packages are only half configured:\n libvirt0\n');
  const a = run(['create', KEY]);
  assert.equal(a.code, 1);
  assert.match(a.out, /dpkg has unfinished work \(dpkg --audit\): sudo dpkg --configure -a first/);
  assert.ok(!/curl|apt-get|virt-install --connect/.test(log()));
  fs.rmSync(f('dpkg-audit'));
  w(f('active-rehearsal-vm-create.service'));
  w(r(`${VD}/disk.qcow2`));
  const d = run(['destroy']);
  assert.equal(d.code, 1);
  assert.match(d.out, /create still runs/);
  assert.ok(fs.existsSync(r(`${VD}/disk.qcow2`)));
});

test('finding 6: the host apt-get suspends needrestart and waits for apt locks', () => {
  fs.mkdirSync(f('stash'));
  fs.renameSync(join(BIN, 'virsh'), f('stash/virsh'));
  assert.equal(run(['create', KEY]).code, 0);
  assert.ok(log().includes('apt-get env NEEDRESTART_SUSPEND=1 DEBIAN_FRONTEND=noninteractive'));
  assert.ok(log().includes('apt-get install -y -q -o DPkg::Lock::Timeout=600 qemu-kvm'));
});

test('finding 7: create wants 30 GiB free on /var', () => {
  w(f('df'), String(29 * 1024 * 1024));
  const a = run(['create', KEY]);
  assert.equal(a.code, 1);
  assert.match(a.out, /only 29 GiB free on \/var: .* need 30 GiB/);
  w(f('df'), String(30 * 1024 * 1024));
  assert.equal(run(['create', KEY]).code, 0);
});

test('finding 8: destroy stops the network create started and drops a cut download; status lists the cache; older ISOs go', () => {
  w(f('net-active'), 'no\n');
  w(r(`${CACHE}/ubuntu-24.04.2-live-server-amd64.iso`), 'old');
  w(r(`${CACHE}/ubuntu-24.04.2-live-server-amd64.iso.part`), 'cut');
  assert.equal(run(['create', KEY]).code, 0);
  assert.ok(log().includes('virsh -c qemu:///system net-start default') && fs.existsSync(r(`${VD}/net-started`)));
  assert.deepEqual(fs.readdirSync(r(CACHE)), [ISO]);
  w(r(`${CACHE}/${ISO}.part`), 'cut');
  assert.match(run(['status']).out, /cache: .*\.iso\.part\n/);
  assert.equal(run(['destroy']).code, 0);
  assert.ok(log().includes('virsh -c qemu:///system net-destroy default'));
  assert.deepEqual(fs.readdirSync(r(CACHE)), [ISO]);
  assert.equal(read(f('net-active')), 'no\n');
  // A network that was already up stays up.
  w(f('net-active'), 'yes\n');
  w(f('log'));
  assert.equal(run(['create', KEY]).code, 0);
  assert.equal(run(['destroy']).code, 0);
  assert.ok(!/net-start|net-destroy/.test(log()));
});

test('finding 9: an ecdsa key goes into the seed as its type and base64 only', () => {
  const k = 'ecdsa-sha2-nistp256 AAAAE2VjZHNhLXNoYTItbmlzdHAyNTYAAAAIbmlzdHAyNTY= me@wsl';
  assert.equal(run(['create', k]).code, 0);
  assert.ok(read(f('user-data')).includes("authorized-keys: ['ecdsa-sha2-nistp256 AAAAE2VjZHNhLXNoYTItbmlzdHAyNTYAAAAIbmlzdHAyNTY=', "));
});

test('finding 10: the public script names no private path', () => {
  assert.doesNotMatch(fs.readFileSync(SCRIPT, 'utf8'), /private\//);
});
