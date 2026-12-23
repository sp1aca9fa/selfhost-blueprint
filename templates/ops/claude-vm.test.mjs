// Tests for templates/ops/claude-vm, chunk C1 of the A75 plan (walls and caps). The scripts run under
// bash with a fake nft and id; BOX_ROOT prefixes their paths. Real: sha256sum, flock, pgrep, coreutils.
// The nft files are also parsed by the real nft (grammar only without privileges) and, where user
// namespaces work, loaded for real in a private network namespace (else skipped, never passed).
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const OPS = dirname(fileURLToPath(import.meta.url));
const VM = join(OPS, 'claude-vm');
const which = (c) => spawnSync('bash', ['-c', `command -v ${c}`], { encoding: 'utf8' }).stdout.trim();
const ALLOWED = 'bash sh env cat sed cut mkdir rm mv flock pgrep sha256sum readlink dirname grep cp'.split(' ');
const ST = 'var/lib/selfhost-box', RN = 'run/selfhost-box';
const TBL = 'inet claude_vm_wall';
// nft: "-f -" loads stdin as the whole table (nft-fail: the transaction fails, the old table stays);
// list/delete act on it; nft-nochain names a chain missing after load; nft-extra is a rule added later.
const FAKES = {
  nft: `echo "nft $*" >>"$FAKE/log"
t="$FAKE/nft-table"
case "$*" in
  "-f -") cat >"$FAKE/nft-in"; [ ! -f "$FAKE/nft-fail" ] || exit 1; cp "$FAKE/nft-in" "$t" ;;
  "list table ${TBL}") [ -f "$t" ] ;;
  "-j -t list table ${TBL}") [ -f "$t" ] || exit 1; grep -v '^add element' "$t"; cat "$FAKE/nft-extra" 2>/dev/null || true ;;
  "-j list set ${TBL} wan4") [ -f "$t" ] || exit 1; grep '^add element .* wan4 ' "$t" || echo "wan4 empty"; cat "$FAKE/nft-wan-extra" 2>/dev/null || true ;;
  "-j list set ${TBL} allow4") [ -f "$t" ] || exit 1; cat "$FAKE/allow4" 2>/dev/null || echo '{"nftables": []}' ;;
  "-j list set ${TBL} ntp4") [ -f "$t" ] && [ ! -f "$FAKE/nft-no-ntp4" ] || exit 1; cat "$FAKE/ntp4" 2>/dev/null || echo '{"nftables": []}' ;;
  "list chain ${TBL} "*) [ -f "$t" ] && grep -q "chain $5 {" "$t" && ! grep -qx "$5" "$FAKE/nft-nochain" 2>/dev/null ;;
  "delete table ${TBL}") rm "$t" ;;
  *) exit 1 ;;
esac`,
  id: 'echo "${FAKE_UID:-0}"',
  // the proxy's user, as install makes it ($FAKE/no-signin-user: not made yet)
  getent: '[ "$1 $2" = "passwd claude-signin" ] && [ ! -f "$FAKE/no-signin-user" ] && echo "claude-signin:x:990:990::/nonexistent:/usr/sbin/nologin"',
  // G52 hole 9 fix C8: conntrack -D as the real one answers with nothing to delete (exit 1, "0 flow entries");
  // ct-err: another failure.
  conntrack: `echo "conntrack $*" >>"$FAKE/ct-log"
if [ -f "$FAKE/ct-err" ]; then echo "conntrack v1.4.8 (conntrack-tools): Operation failed: Operation not permitted" >&2; exit 1; fi
echo "conntrack v1.4.8 (conntrack-tools): 0 flow entries have been deleted." >&2; exit 1`,
  systemctl: '[ "$*" = "is-active --quiet claude-vm-guard.service" ] && [ ! -f "$FAKE/guard-down" ]',
  sleep: 'echo "sleep $*" >>"$FAKE/slept"; [ ! -f "$FAKE/up-after-sleep" ] || rm -f "$FAKE/guard-down" "$FAKE/up-after-sleep"',
};
const CONF = {
  SIGNIN_MODE: 'login', VM_NAME: 'claude-vm', VM_RAM_MB: '6144', VM_VCPUS: '3', VM_DISK_GB: '40',
  VM_DIR: '/var/lib/libvirt/images/claude-vm', VM_NET: 'claude-vm', VM_BRIDGE: 'virbr-claude', VM_SUBNET: '192.168.123',
  VM_MAC: '52:54:00:c1:a7:10', SLICE_CPU_WEIGHT: '25', SLICE_IO_WEIGHT: '25', SLICE_MEMORY_HIGH: '7G', SLICE_MEMORY_MAX: '7500M',
  RC_CAPACITY: '2', QRUN_SLOTS: '2',
};

let T, ROOT, FAKE, BIN, ALLOW;
const r = (p) => join(ROOT, p), f = (p) => join(FAKE, p);
const read = (p) => (fs.existsSync(p) ? fs.readFileSync(p, 'utf8') : '');
const w = (p, s = '') => { fs.mkdirSync(dirname(p), { recursive: true }); fs.writeFileSync(p, s); };
const exe = (p, body) => { w(p, `#!/bin/bash\n${body}\n`); fs.chmodSync(p, 0o755); };
const conf = (over = {}) => w(r('etc/selfhost-box/claude-vm.conf'),
  Object.entries({ ...CONF, ...over }).map(([k, v]) => `${k}='${v}'`).join('\n') + '\n');
const nftLog = () => read(f('log')).split('\n').filter(Boolean);
const loaded = () => read(f('nft-table'));
const hash = () => read(r(`${RN}/claude-vm-wall.sha256`)).trim();
const wan = () => read(r(`${ST}/claude-vm-wan4`)).trim();

function fresh() {
  if (T) fs.rmSync(T, { recursive: true, force: true });
  T = fs.mkdtempSync(join(tmpdir(), 'claude-vm-'));
  [ROOT, FAKE, BIN, ALLOW] = ['root', 'fake', 'bin', 'allow'].map((d) => join(T, d));
  for (const [n, body] of Object.entries(FAKES)) exe(join(BIN, n), body);
  fs.mkdirSync(ALLOW);
  for (const c of ALLOWED) fs.symlinkSync(which(c), join(ALLOW, c));
  fs.mkdirSync(FAKE, { recursive: true });
  w(r('.box-test-root'));
  fs.mkdirSync(r('usr/local/sbin'), { recursive: true });
  fs.symlinkSync(join(VM, 'claude-vm-wall.sh'), r('usr/local/sbin/claude-vm-wall'));
  conf();
}
beforeEach(fresh);
afterEach(() => fs.rmSync(T, { recursive: true, force: true }));

const ENV = (extra) => ({ PATH: `${BIN}:${ALLOW}`, BOX_ROOT: ROOT, FAKE, TZ: 'UTC', LC_ALL: 'C', ...extra });
function run(args, { input = '', env = {} } = {}) {
  const p = spawnSync(r('usr/local/sbin/claude-vm-wall'), args, { encoding: 'utf8', input, env: ENV(env), timeout: 60000 });
  return { code: p.status, out: p.stdout + p.stderr };
}
const hook = (args, input = '<domain/>\n') => {
  const p = spawnSync(join(ALLOW, 'sh'), [join(VM, 'qemu-hook'), ...args], { encoding: 'utf8', input, env: ENV(), timeout: 60000 });
  return { code: p.status, out: p.stdout + p.stderr };
};
// load_vm_conf then render <template> through the scripts' own functions.
function render(tpl) {
  const p = spawnSync(join(ALLOW, 'bash'), ['-c', `NAME=t; . "${OPS}/box/box-common.sh" && . "${VM}/claude-vm-common.sh" && { load_vm_conf || { echo "$VMWHY"; exit 1; }; } && render "$1"`, '_', tpl],
    { encoding: 'utf8', env: ENV(), timeout: 60000 });
  return { code: p.status, out: p.stdout + p.stderr };
}

// load
test('load renders the conf values, adds the known WAN address in the same transaction and saves the hash', () => {
  w(r(`${ST}/claude-vm-wan4`), '203.0.113.7\n');
  const a = run(['load']);
  assert.deepEqual(a, { code: 0, out: 'claude-vm-wall: OK: loaded (wan4 203.0.113.7)\n' });
  const t = loaded();
  assert.match(t, /^table inet claude_vm_wall\ndelete table inet claude_vm_wall\n/m);
  assert.match(t, /iifname "virbr-claude" ip daddr 192\.168\.123\.1 meta l4proto \{ tcp, udp \} th dport 53 accept/);
  assert.match(t, /\nadd element inet claude_vm_wall wan4 \{ 203\.0\.113\.7 \}\n$/);
  assert.doesNotMatch(t, /@[A-Z_]+@/);
  assert.equal(nftLog().filter((l) => l === 'nft -f -').length, 1); // one transaction: no moment without wan4
  const lines = t.split('\n'), wan = lines.filter((l) => /^add element .* wan4 /.test(l));
  const j = lines.filter((l) => !l.startsWith('add element')).join('\n').replace(/\n+$/, '');
  const h = spawnSync('sha256sum', { input: `${j}${wan.join('\n') || 'wan4 empty'}\n`, encoding: 'utf8' }).stdout.split(' ')[0];
  assert.equal(hash(), h);
  assert.deepEqual(run(['verify']), { code: 0, out: 'claude-vm-wall: OK\n' });
  assert.equal(run(['load']).code, 0);
  assert.equal(hash(), h); // the same table, the same hash
});

// G52 hole 7: allow4 (filled by dnsmasq as it answers the VM) survives a reload; a first load (no set) has
// dnsmasq forget its cache instead, so the VM's next lookups fill the set. G52 fix 1 item 11: its addresses
// have no timeout (a lookup does not renew one), and one a set made before held with a time goes back without.
test('load keeps allow4\'s addresses, with no timeout; a first load tells dnsmasq to forget its cache', async () => {
  const pf = r('run/libvirt/network/claude-vm.pid');
  const dns = spawn('sleep', ['30']);
  const got = new Promise((res) => dns.on('exit', (c, sig) => res(sig)));
  w(pf, `${dns.pid}\n`);
  w(r(`proc/${dns.pid}/comm`), 'dnsmasq\n');
  try {
    assert.deepEqual(run(['load']), { code: 0, out: "claude-vm-wall: the router's public address is unknown: wan4 stays empty until the check learns it\nclaude-vm-wall: OK: loaded (wan4 unknown)\n" });
    assert.equal(await got, 'SIGHUP', 'no set before: dnsmasq forgets its cache');
  } finally { dns.kill(); }
  assert.doesNotMatch(loaded(), /allow4 \{ /);
  // the set there: its plain addresses back in the same transaction, each once, a bad one dropped; no HUP (a
  // pid file whose process is not dnsmasq would warn)
  w(f('allow4'), JSON.stringify({ nftables: [{ metainfo: { version: '1.0.9', json_schema_version: 1 } }, { set: { family: 'inet', name: 'allow4', table: 'claude_vm_wall', type: 'ipv4_addr', handle: 3,
    elem: ['104.18.32.47', '140.82.112.3', '1.2.3.999', '104.18.32.47'] } }] }));
  w(pf, '1\n');
  let before = nftLog().length;
  let a = run(['load']);
  assert.equal(a.code, 0, a.out);
  assert.doesNotMatch(a.out, /WARN/);
  assert.match(loaded(), /\nadd element inet claude_vm_wall allow4 \{ 104\.18\.32\.47, 140\.82\.112\.3 \}\n$/);
  assert.equal(nftLog().slice(before).filter((l) => l === 'nft -f -').length, 1);
  // a set made before item 11 (each address with a time left): every valid one back, with no time
  w(f('allow4'), JSON.stringify({ nftables: [{ metainfo: {} }, { set: { family: 'inet', name: 'allow4', table: 'claude_vm_wall', type: 'ipv4_addr', timeout: 86400,
    elem: [{ elem: { val: '104.18.32.47', timeout: 86400, expires: 86000 } }, { elem: { val: '140.82.112.3', timeout: 86400, expires: 12 } },
      { elem: { val: '140.82.112.4', timeout: 86400, expires: 0 } }, { elem: { val: '1.2.3.999', timeout: 86400, expires: 50 } }, '9.9.9.9'] } }] }));
  before = nftLog().length;
  a = run(['load']);
  assert.equal(a.code, 0, a.out);
  assert.doesNotMatch(a.out, /WARN/);
  assert.match(loaded(), /\nadd element inet claude_vm_wall allow4 \{ 104\.18\.32\.47, 140\.82\.112\.3, 140\.82\.112\.4, 9\.9\.9\.9 \}\n$/);
  assert.equal(nftLog().slice(before).filter((l) => l === 'nft -f -').length, 1);
  assert.deepEqual(run(['verify']), { code: 0, out: 'claude-vm-wall: OK\n' }); // the set's contents are not in the hash
  // no set, and the pid file names another process: loaded, with a warning, nothing signalled
  fs.rmSync(f('nft-table'));
  w(r('proc/1/comm'), 'systemd\n');
  const b = run(['load']);
  assert.equal(b.code, 0, b.out);
  assert.match(b.out, /WARN: could not tell the network's dnsmasq \(\S+claude-vm\.pid\) to forget its cache/);
});

test('load with the WAN address unknown says so and loads an empty wan4; a state file without an address stops it', () => {
  const a = run(['load']);
  assert.equal(a.code, 0, a.out);
  assert.match(a.out, /router's public address is unknown: wan4 stays empty[\s\S]*OK: loaded \(wan4 unknown\)/);
  assert.doesNotMatch(loaded(), /add element/);
  for (const bad of ['', 'garbage\n', '203.0.113.7\n198.51.100.1\n', '256.1.1.1\n', '203.0.113\n', '203.0.113.07\n']) {
    fresh();
    w(r(`${ST}/claude-vm-wan4`), bad);
    const b = run(['load']);
    assert.equal(b.code, 1, JSON.stringify(bad));
    assert.match(b.out, /holds no valid IPv4 address: wall not loaded/);
    assert.deepEqual(nftLog(), []);
    assert.equal(hash(), '');
  }
});

test('a failed load leaves no hash behind, so verify fails; a chain missing after the load fails it too', () => {
  assert.equal(run(['load']).code, 0);
  assert.notEqual(hash(), '');
  w(f('nft-fail'));
  const a = run(['load']);
  assert.deepEqual(a, { code: 1, out: 'claude-vm-wall: the router\'s public address is unknown: wan4 stays empty until the check learns it\nclaude-vm-wall: FAIL: nft did not load the wall\n' });
  assert.equal(hash(), '');
  assert.match(run(['verify']).out, /FAIL: no saved hash/);
  fs.rmSync(f('nft-fail'));
  for (const c of ['input', 'forward']) {
    w(f('nft-nochain'), `${c}\n`);
    const b = run(['load']);
    assert.equal(b.code, 1);
    assert.match(b.out, new RegExp(`FAIL: chain ${c} of inet claude_vm_wall is missing`));
    assert.equal(hash(), '');
  }
});

test('verify fails when a rule was added, the table is gone, or a chain is missing', () => {
  assert.equal(run(['load']).code, 0);
  w(f('nft-extra'), 'iifname "virbr-claude" accept\n');
  assert.deepEqual(run(['verify']), { code: 1, out: 'claude-vm-wall: FAIL: table inet claude_vm_wall differs from the one loaded\n' });
  fs.rmSync(f('nft-extra'));
  assert.equal(run(['verify']).code, 0);
  w(f('nft-nochain'), 'forward\n');
  assert.match(run(['verify']).out, /FAIL: chain forward of inet claude_vm_wall is missing/);
  fs.rmSync(f('nft-table'));
  assert.deepEqual(run(['verify']), { code: 1, out: 'claude-vm-wall: FAIL: table inet claude_vm_wall is missing\n' });
});

// W107 review X8: with SIGNIN_PROXY=on the input chain accepts the VM's address to the proxy's port on the bridge
// address (tcp), nothing more; off, no such rule. A conf or template change since the load fails verify.
// G52 hole 9 fix C1: the direct web line goes only with SIGNIN_PROXY=on AND the box's stamp that the switch is
// complete (claude-vm-web-closed); fix S2: with it on, time only to ntp4; fix S1: the proxy user's output chain.
test('X8: the sign-in proxy rule only with SIGNIN_PROXY=on, exactly the VM to the box\'s port; the web line goes only with the stamp; verify fails once the conf changed since the load', (t) => {
  const rule = 'iifname "virbr-claude" ip saddr 192.168.123.10 ip daddr 192.168.123.1 tcp dport 3129 accept';
  const chain = (t, c) => t.slice(t.indexOf(`chain ${c}`), t.indexOf('\n  }', t.indexOf(`chain ${c}`))).split('\n').map((l) => l.trim()).filter((l) => /^(iifname|oifname|meta)/.test(l));
  const fwdOf = (t) => chain(t, 'forward');
  const WEB = 'iifname "virbr-claude" ip daddr @allow4 tcp dport { 80, 443 } accept';
  const NTP = 'iifname "virbr-claude" ip daddr @allow4 udp dport 123 accept', NTP4 = 'iifname "virbr-claude" ip daddr @ntp4 udp dport 123 accept';
  const OFF = ['iifname "virbr-claude" meta nfproto ipv6 drop', 'iifname "virbr-claude" ip daddr @private4 counter name vm_drops drop',
    'iifname "virbr-claude" ip daddr @wan4 counter name vm_drops drop', 'oifname "virbr-claude" ct state new drop',
    'iifname "virbr-claude" ct state established,related accept', WEB, NTP,
    'iifname "virbr-claude" limit rate 20/second counter name vm_drops log prefix "claude-vm-drop " level info drop',
    'iifname "virbr-claude" counter name vm_drops drop'];
  // fix 2 R2: before the established rule, with the proxy on, no udp 123 outside ntp4; with the stamp, no web port
  const EST = 'iifname "virbr-claude" ct state established,related accept';
  const NTPDROP = 'iifname "virbr-claude" udp dport 123 ip daddr != @ntp4 counter name vm_drops drop';
  const WEBDROP = 'iifname "virbr-claude" meta l4proto tcp th dport { 80, 443 } counter name vm_drops drop';
  const ON = OFF.flatMap((l) => (l === NTP ? [NTP4] : l === EST ? [NTPDROP, EST] : [l]));
  // fix 2 R3: refused at once (an ICMP answer), never a silent drop
  const REJ = 'reject with icmpx admin-prohibited';
  const EGRESS = ['meta skuid "claude-signin" ip daddr 127.0.0.0/8 meta l4proto { tcp, udp } th dport 53 accept',
    `meta skuid "claude-signin" ct state new ip daddr @private4 ${REJ}`, `meta skuid "claude-signin" ct state new ip daddr @wan4 ${REJ}`,
    `meta skuid "claude-signin" meta nfproto ipv6 ${REJ}`];
  const STAMP = r(`${ST}/claude-vm-web-closed`), ct = () => read(f('ct-log')).split('\n').filter(Boolean);
  assert.equal(run(['load']).code, 0);
  assert.doesNotMatch(loaded(), /3129|saddr 192\.168\.123\.10/, 'off: no rule');
  assert.deepEqual(fwdOf(loaded()), OFF, 'off: the forward chain as before');
  assert.doesNotMatch(loaded(), /chain output|skuid/, 'off: no output chain');
  conf({ SIGNIN_PROXY: 'on', SIGNIN_MODE: 'login' });
  assert.deepEqual(run(['verify']), { code: 1, out: 'claude-vm-wall: FAIL: the conf or the template changed since the wall was loaded (claude-vm-wall load)\n' });
  assert.equal(run(['load']).code, 0);
  const t1 = loaded(), input = t1.slice(t1.indexOf('chain input'), t1.indexOf('\n  }', t1.indexOf('chain input')));
  assert.equal(t1.split(rule).length - 1, 1, t1);
  assert.ok(input.includes(rule), 'in the input chain');
  assert.ok(input.indexOf(rule) < input.indexOf('iifname "virbr-claude" drop'), 'before the drop');
  assert.equal((t1.match(/tcp dport 3129/g) || []).length, 1, 'nothing more');
  // C1: on, but the switch not complete (no stamp): the direct web line stays; time only to ntp4 (S2)
  assert.deepEqual(fwdOf(t1), ON, 'on without the stamp: the web line kept');
  assert.deepEqual(chain(t1, 'output'), EGRESS, 'S1: the proxy user\'s output chain');
  assert.match(t1, /chain output \{\n\s*type filter hook output priority -10; policy accept;\n/);
  assert.deepEqual(ct(), ['conntrack -D -s 192.168.123.10 -p udp --dport 123'], 'web not closed: only the time flows ended (R2)');
  assert.deepEqual(run(['verify']), { code: 0, out: 'claude-vm-wall: OK\n' });
  // the stamp: the render changes (verify fails), the load drops the web line and ends the VM's direct flows (C8)
  w(STAMP);
  assert.equal(run(['verify']).code, 1, 'the stamp changes the wall');
  let a = run(['load']);
  assert.equal(a.code, 0, a.out);
  assert.doesNotMatch(a.out, /WARN/, '"0 flow entries" is no failure');
  const t2 = loaded();
  assert.deepEqual(fwdOf(t2), ON.flatMap((l) => (l === WEB ? [] : l === NTPDROP ? [WEBDROP, NTPDROP] : [l])),
    'on with the stamp: no direct web way out, running flows to web ports dropped before the established rule (R2); time and every drop kept');
  assert.doesNotMatch(t2, /accept[^\n]*dport \{ 80, 443 \}|dport \{ 80, 443 \}[^\n]*accept/);
  assert.equal(fwdOf(t2).indexOf(WEBDROP), fwdOf(t2).indexOf(EST) - 2, 'R2: before the established rule');
  assert.deepEqual(ct().slice(1), ['conntrack -D -s 192.168.123.10 -p tcp --dport 443', 'conntrack -D -s 192.168.123.10 -p tcp --dport 80',
    'conntrack -D -s 192.168.123.10 -p udp --dport 123']);
  assert.deepEqual(run(['verify']), { code: 0, out: 'claude-vm-wall: OK\n' });
  // a conntrack that fails otherwise: a warning, the wall still loaded
  w(f('ct-err'));
  a = run(['load']);
  assert.equal(a.code, 0, a.out);
  assert.match(a.out, /WARN: could not end the VM's direct connections to port 443 \(conntrack: .*Operation not permitted\)/);
  assert.match(a.out, /WARN: could not end the VM's direct connections to udp port 123 \(conntrack: .*Operation not permitted\)/);
  assert.match(a.out, /OK: loaded/);
  fs.rmSync(f('ct-err'));
  // S1: with the proxy on, a load whose output chain is missing fails
  w(f('nft-nochain'), 'output\n');
  assert.match(run(['load']).out, /FAIL: chain output of inet claude_vm_wall is missing/);
  fs.rmSync(f('nft-nochain'));
  // S1: no claude-signin user yet (the conf switched on before the install made it): no output chain, the load
  // still works (nft would refuse the unknown name and the check would stop the VM); the user made: verify fails
  w(f('no-signin-user'));
  assert.equal(run(['verify']).code, 1, 'the render changes with the user');
  a = run(['load']);
  assert.equal(a.code, 0, a.out);
  assert.doesNotMatch(loaded(), /chain output|skuid/);
  assert.deepEqual(run(['verify']), { code: 0, out: 'claude-vm-wall: OK\n' });
  fs.rmSync(f('no-signin-user'));
  assert.equal(run(['verify']).code, 1);
  assert.equal(run(['load']).code, 0);
  assert.deepEqual(chain(loaded(), 'output'), EGRESS);
  // W107 chunk C: the guest wall's twin, the VM to the box's bridge address at that port only, before the private drop
  const gw = render(join(VM, 'guest/guest-wall.nft')).out;
  assert.equal((gw.match(/tcp dport/g) || []).length, 1, gw);
  assert.match(gw, /\n\s*ip daddr 192\.168\.123\.1 tcp dport 3129 accept\n[^]*ip daddr @private4 drop/);
  conf({ SIGNIN_PROXY: 'on', SIGNIN_MODE: 'login', SIGNIN_PROXY_PORT: '3130' });
  assert.equal(run(['verify']).code, 1, 'a new port');
  assert.equal(run(['load']).code, 0);
  assert.match(loaded(), /tcp dport 3130 accept/);
  // a wall loaded before this check (no render hash): verify fails until a load
  fs.rmSync(r(`${RN}/claude-vm-wall.render.sha256`));
  assert.equal(run(['verify']).code, 1);
  // off again (a stamp left behind counts only with the proxy on): the web line back, no output chain, time to allow4
  const n = ct().length;
  conf();
  assert.equal(run(['load']).code, 0);
  assert.doesNotMatch(loaded(), /dport 31(29|30)/, 'off again: gone');
  assert.deepEqual(fwdOf(loaded()), OFF, 'off again: the direct web line back');
  assert.doesNotMatch(loaded(), /chain output|skuid/);
  assert.equal(ct().length, n, 'off: no flows ended');
  assert.deepEqual(run(['verify']), { code: 0, out: 'claude-vm-wall: OK\n' });
  if (NFT) {
    conf({ SIGNIN_PROXY: 'on', SIGNIN_MODE: 'login' });
    const h = render(join(VM, 'claude-vm-wall.nft'));
    w(join(T, 'host-on.nft'), `${h.out}add element ${TBL} wan4 { 203.0.113.7 }\n`);
    const p = spawnSync(NFT, ['-c', '-f', join(T, 'host-on.nft')], { encoding: 'utf8' });
    if (p.status !== 0) assert.equal(p.stderr, 'netlink: Error: cache initialization failed: Operation not permitted\n');
  }
});

// G52 hole 9 fix S2: ntp4 (filled by dnsmasq for the time server names) is kept across a reload as allow4 is; a
// table without it (the first load of this template) has dnsmasq forget its cache, so the next lookup fills it.
test('S2: load keeps ntp4\'s addresses; a table without ntp4 makes dnsmasq forget its cache', async () => {
  conf({ SIGNIN_PROXY: 'on', SIGNIN_MODE: 'login' });
  assert.equal(run(['load']).code, 0);
  assert.match(loaded(), /set ntp4 \{\n\s*type ipv4_addr\n\s*\}/);
  w(f('ntp4'), JSON.stringify({ nftables: [{ metainfo: {} }, { set: { family: 'inet', name: 'ntp4', table: 'claude_vm_wall', type: 'ipv4_addr', elem: ['185.125.190.56', '1.2.3.999', '185.125.190.57'] } }] }));
  let a = run(['load']);
  assert.equal(a.code, 0, a.out);
  assert.match(loaded(), /\nadd element inet claude_vm_wall ntp4 \{ 185\.125\.190\.56, 185\.125\.190\.57 \}\n$/);
  assert.doesNotMatch(loaded(), /allow4 \{ /);
  assert.deepEqual(run(['verify']), { code: 0, out: 'claude-vm-wall: OK\n' }, 'the set\'s contents are not in the hash');
  // an old table (allow4 there, no ntp4): dnsmasq is told to forget
  const pf = r('run/libvirt/network/claude-vm.pid');
  const dns = spawn('sleep', ['30']);
  const got = new Promise((res) => dns.on('exit', (c, sig) => res(sig)));
  w(pf, `${dns.pid}\n`);
  w(r(`proc/${dns.pid}/comm`), 'dnsmasq\n');
  w(f('nft-no-ntp4'));
  try {
    a = run(['load']);
    assert.equal(a.code, 0, a.out);
    assert.equal(await got, 'SIGHUP', 'no ntp4 before: dnsmasq forgets its cache');
  } finally { dns.kill(); }
  assert.doesNotMatch(loaded(), /ntp4 \{ \d/);
});

test('X8 / review R4: SIGNIN_PROXY=on with SIGNIN_MODE=token, or a port out of range, is refused before nft runs', () => {
  conf({ SIGNIN_PROXY: 'on', SIGNIN_MODE: 'token' });
  let a = run(['load']);
  assert.equal(a.code, 1);
  assert.match(a.out, /SIGNIN_PROXY=on in .* needs SIGNIN_MODE=login \(it has token\)/);
  conf({ SIGNIN_PROXY: 'on', SIGNIN_MODE: 'login', SIGNIN_PROXY_PORT: '70000' });
  a = run(['load']);
  assert.equal(a.code, 1);
  assert.match(a.out, /SIGNIN_PROXY_PORT='70000' .* is not a port/);
  assert.ok(!nftLog().some((l) => l === 'nft -f -'));
});

// set-wan
test('set-wan: a new valid address replaces the kept one and reloads; the same one changes nothing', () => {
  w(r(`${ST}/claude-vm-wan4`), '203.0.113.7\n');
  assert.equal(run(['load']).code, 0);
  const h0 = hash();
  const a = run(['set-wan', '198.51.100.20']);
  assert.equal(a.code, 0, a.out);
  assert.match(a.out, /wan4 203\.0\.113\.7 -> 198\.51\.100\.20\n.*OK: loaded \(wan4 198\.51\.100\.20\)/);
  assert.equal(wan(), '198.51.100.20');
  assert.match(loaded(), /wan4 \{ 198\.51\.100\.20 \}\n$/);
  assert.notEqual(hash(), h0);
  fs.rmSync(f('log'));
  assert.deepEqual(run(['set-wan', '198.51.100.20']), { code: 0, out: 'claude-vm-wall: OK: wan4 unchanged (198.51.100.20)\n' });
  assert.deepEqual(nftLog(), []);
});

test('set-wan: an unknown or invalid answer keeps the kept address and the loaded set (never emptied)', () => {
  w(r(`${ST}/claude-vm-wan4`), '203.0.113.7\n');
  assert.equal(run(['load']).code, 0);
  const h0 = hash(), t0 = loaded();
  fs.rmSync(f('log'));
  for (const bad of ['', ';; connection timed out; no servers could be reached', '1.2.3', '256.1.1.1', '1.2.3.4 }; flush ruleset', '01.2.3.4']) {
    const a = run(['set-wan', bad]);
    assert.equal(a.code, 1, bad);
    assert.match(a.out, /is not an IPv4 address: wan4 keeps 203\.0\.113\.7/);
  }
  assert.equal(wan(), '203.0.113.7');
  assert.equal(loaded(), t0);
  assert.equal(hash(), h0);
  assert.deepEqual(nftLog(), []);
});

// qemu hook
test('the qemu hook loads the wall for the VM on prepare and reconnect, and passes every other operation and domain', () => {
  const big = `<domain>${'x'.repeat(200000)}</domain>\n`; // read whole: libvirt must not see a broken pipe
  for (const op of [['prepare', 'begin'], ['reconnect', 'begin']]) {
    fresh();
    const a = hook(['claude-vm', ...op, '-'], big);
    assert.deepEqual(a, { code: 0, out: 'claude-vm-wall: the router\'s public address is unknown: wan4 stays empty until the check learns it\nclaude-vm-wall: OK: loaded (wan4 unknown)\n' });
    assert.notEqual(hash(), '');
    // fix 2 item 7: a start (prepare) leaves its time for claude-vm-check; a reconnect is no start
    const st = read(r('run/selfhost-box/claude-vm.started'));
    if (op[0] === 'prepare') assert.ok(/^\d+\n$/.test(st) && Math.abs(Number(st) - Date.now() / 1000) < 60, st);
    else assert.equal(st, '');
  }
  fresh();
  for (const args of [['claude-vm', 'start', 'begin', '-'], ['claude-vm', 'stopped', 'end', '-'], ['claude-vm', 'release', 'end', '-'],
    ['claude-vm', 'prepare', 'end', '-'], ['other', 'prepare', 'begin', '-'], ['other', 'reconnect', 'begin', '-']]) {
    assert.deepEqual(hook(args, big), { code: 0, out: '' }, args.join(' '));
  }
  assert.deepEqual(nftLog(), []);
});

test('G52: the qemu hook refuses a start while a trip stands or the guard is down; a running VM\'s reconnect still loads', () => {
  for (const [what, setup, re] of [
    ['a trip', () => w(r(`${ST}/claude-vm-guard.tripped`), '{"why":"the sign-in read by cat"}\n'), /the guard tripped \(the sign-in read by cat\): sign out of all devices at claude\.ai, then sudo claude-vm-guard reset/],
    ['the guard down', () => w(f('guard-down')), /claude-vm-guard\.service is not running/],
  ]) {
    fresh();
    setup();
    const a = hook(['claude-vm', 'prepare', 'begin', '-']);
    assert.equal(a.code, 1, what);
    assert.match(a.out, re, what);
    assert.equal(hash(), '', what);
    assert.equal(hook(['claude-vm', 'reconnect', 'begin', '-']).code, 0, what);
  }
  // W195 fix 2 item 3: a long reason is cut with its quote closed; one that cannot be read still refuses, and says so
  const quotes = (t) => (t.replace(/\\./gs, '').match(/"/g) ?? []).length;
  const why = `the sign-in read by ${Array(4).fill(JSON.stringify('. Do now: run y '.repeat(7))).join(' <- ')}`;
  assert.equal(quotes(why.slice(0, 300)) % 2, 1, 'the test cuts inside a value');
  for (const [body, re] of [[JSON.stringify({ why }), /the guard tripped \((the sign-in read by .*)\): sign out of all devices/],
    ['{"why', /the guard tripped \((unknown \(.* cannot be read\))\): sign out of all devices/], ['{"why": ""}', /the guard tripped \((its reason cannot be read)\): sign out of all devices/]]) {
    fresh();
    w(r(`${ST}/claude-vm-guard.tripped`), `${body}\n`);
    const a = hook(['claude-vm', 'prepare', 'begin', '-']);
    assert.equal(a.code, 1, body);
    assert.match(a.out, re);
    assert.equal(quotes(a.out.match(re)[1]) % 2, 0, a.out);
  }
  // a guard between a crash and its restart (2 s) is not down: the start goes on
  fresh();
  w(f('guard-down'));
  w(f('up-after-sleep'));
  const a = hook(['claude-vm', 'prepare', 'begin', '-']);
  assert.equal(a.code, 0, a.out);
  assert.equal(fs.readFileSync(f('slept'), 'utf8'), 'sleep 2\n');
});

test('the qemu hook fails closed: non-zero when nft fails, a chain is missing, the WAN state is bad or the conf is', () => {
  const cases = [
    () => w(f('nft-fail')),
    () => w(f('nft-nochain'), 'input\n'),
    () => w(r(`${ST}/claude-vm-wan4`), 'x\n'),
    () => conf({ VM_BRIDGE: 'eth0' }),
    () => fs.rmSync(r('etc/selfhost-box/claude-vm.conf')),
  ];
  for (const setup of cases) {
    fresh();
    setup();
    for (const op of ['prepare', 'reconnect']) {
      const a = hook(['claude-vm', op, 'begin', '-']);
      assert.equal(a.code, 1, a.out);
      assert.match(a.out, /claude-vm-wall: FAIL: /);
      assert.equal(hash(), '');
    }
  }
});

// conf
test('every value is checked before use: a bad one stops the script before nft runs', () => {
  const cases = [
    [{ SIGNIN_MODE: 'both' }, /SIGNIN_MODE='both' .* is not valid/],
    [{ SIGNIN_MODE: '' }, /SIGNIN_MODE='' .* is not valid/],
    [{ SANDBOX_ALLOW_GITHUB: 'true' }, /SANDBOX_ALLOW_GITHUB='true' .* is not valid/], // G51: no or yes, absent is no
    [{ VM_NAME: 'Claude VM' }, /VM_NAME='Claude VM'/],
    [{ VM_BRIDGE: '"virbr-claude" accept #' }, /VM_BRIDGE=/],
    [{ VM_BRIDGE: 'virbr-claudeclaude' }, /VM_BRIDGE='virbr-claudeclaude'/], // over the 15-byte interface name limit
    [{ VM_SUBNET: '192.168.123.0' }, /VM_SUBNET='192.168.123.0'/],
    [{ VM_SUBNET: '203.0.113' }, /VM_SUBNET='203.0.113' is not a private range/],
    [{ VM_SUBNET: '172.32.1' }, /VM_SUBNET='172.32.1' is not a private range/],
    [{ VM_MAC: '52:54:00:C1:A7:10' }, /VM_MAC=/],
    [{ VM_DIR: '/var/lib/../../etc' }, /VM_DIR='\/var\/lib\/..\/..\/etc' holds '..'/],
    [{ VM_DIR: 'images' }, /VM_DIR='images'/],
    [{ SLICE_CPU_WEIGHT: '0' }, /SLICE_CPU_WEIGHT='0'/],
    [{ SLICE_MEMORY_MAX: '7G' }, /SLICE_MEMORY_HIGH \(7G\) must be below SLICE_MEMORY_MAX \(7G\)/],
    [{ SLICE_MEMORY_HIGH: '8G' }, /SLICE_MEMORY_HIGH \(8G\) must be below SLICE_MEMORY_MAX \(7500M\)/],
    [{ SLICE_MEMORY_HIGH: '6600M' }, /SLICE_MEMORY_HIGH \(6600M\) is under VM_RAM_MB plus 512M/],
    [{ SLICE_MEMORY_HIGH: '7 G' }, /SLICE_MEMORY_HIGH='7 G'/],
    // G52 fence: each allowlisted name is a plain host name (it goes into dnsmasq's options), 1 to 30 of them.
    [{ ALLOW_DOMAINS: 'github.com evil.com/1.2.3.4' }, /ALLOW_DOMAINS: 'evil\.com\/1\.2\.3\.4' .* is not a host name/],
    [{ ALLOW_DOMAINS: 'localhost' }, /ALLOW_DOMAINS: 'localhost' .* is not a host name/],
    [{ ALLOW_DOMAINS: 'GitHub.com' }, /ALLOW_DOMAINS: 'GitHub\.com' .* is not a host name/],
    [{ ALLOW_DOMAINS: '#.com' }, /ALLOW_DOMAINS: '#\.com' .* is not a host name/],
    [{ ALLOW_DOMAINS: '' }, /ALLOW_DOMAINS in .* names 0 hosts \(1 to 30\)/],
    [{ ALLOW_DOMAINS: Array.from({ length: 31 }, (_, i) => `h${i}.example.com`).join(' ') }, /names 31 hosts/],
  ];
  for (const [over, re] of cases) {
    fresh();
    conf(over);
    const a = run(['load']);
    assert.equal(a.code, 1, JSON.stringify(over));
    assert.match(a.out, re);
    assert.deepEqual(nftLog(), []);
  }
  fresh();
  conf({ SLICE_MEMORY_HIGH: '6656M' }); // exactly 6144 + 512 MiB
  assert.equal(run(['load']).code, 0);
  fresh();
  fs.rmSync(r('etc/selfhost-box/claude-vm.conf'));
  assert.match(run(['load']).out, /FAIL: cannot read .*claude-vm\.conf/);
});

test('the conf example passes its own checks and sets the login mode', () => {
  const ex = read(join(VM, 'claude-vm.conf.example'));
  assert.match(ex, /^SIGNIN_MODE=login$/m);
  for (const [k, v] of Object.entries(CONF)) assert.match(ex, new RegExp(`^${k}=${v}$`, 'm'), k); // the tests run on the example's values
  w(r('etc/selfhost-box/claude-vm.conf'), ex);
  assert.equal(run(['load']).code, 0);
  // Each repo with phone sessions is a top-level repo of guest/repos.conf, or a new box's guest setup refuses it.
  const top = read(join(VM, 'guest/repos.conf')).split('\n').map((l) => l.trim().split(/\s+/))
    .filter((f) => f.length === 2 && !f[0].startsWith('#')).map((f) => f[0].split('/')[1]);
  const rc = ex.match(/^RC_REPOS="([^"]*)"$/m)[1].split(' ');
  assert.ok(rc.length > 0 && rc.every((n) => top.includes(n)), `${rc} not all in ${top}`);
});

test('not root, a test root without its marker, or a wrong call: refused before anything runs', () => {
  assert.deepEqual(run(['load'], { env: { FAKE_UID: '1000' } }), { code: 1, out: 'claude-vm-wall: FAIL: run as root (sudo)\n' });
  assert.equal(run([]).code, 2);
  assert.equal(run(['load', 'x']).code, 2);
  assert.equal(run(['set-wan']).code, 2);
  assert.equal(run(['hook', 'claude-vm', 'prepare']).code, 2);
  fs.rmSync(r('.box-test-root'));
  assert.match(run(['load']).out, /BOX_ROOT is set but .*\.box-test-root is missing/);
  assert.deepEqual(nftLog(), []);
});

// unload
test('unload deletes the table and the hash, and refuses while the VM\'s qemu runs', async () => {
  assert.equal(run(['load']).code, 0);
  const q = spawn('bash', ['-c', 'exec -a "qemu-system-x86_64 -name guest=claude-vm,debug-threads=on" sleep 30'], { stdio: 'ignore' });
  try {
    for (let i = 0; i < 50 && !read(`/proc/${q.pid}/cmdline`).includes('guest=claude-vm'); i++) await new Promise((res) => setTimeout(res, 20));
    assert.deepEqual(run(['unload']), { code: 1, out: 'claude-vm-wall: FAIL: the VM claude-vm still runs: shut it down first\n' });
    assert.notEqual(loaded(), '');
  } finally {
    q.kill('SIGKILL');
  }
  await new Promise((res) => (q.exitCode !== null || q.signalCode ? res() : q.once('exit', res)));
  assert.deepEqual(run(['unload']), { code: 0, out: 'claude-vm-wall: OK: unloaded\n' });
  assert.equal(loaded(), '');
  assert.equal(hash(), '');
  assert.deepEqual(run(['unload']), { code: 0, out: 'claude-vm-wall: OK: unloaded\n' }); // nothing left: still fine
});

// templates
test('the network, slice and guest wall templates render with the conf values and nothing left unfilled', () => {
  const net = render(join(VM, 'claude-vm-net.xml'));
  assert.equal(net.code, 0, net.out);
  for (const s of ['<name>claude-vm</name>', "<forward mode='nat'/>", "<bridge name='virbr-claude'",
    "xmlns:dnsmasq='http://libvirt.org/schemas/network/dnsmasq/1.0'", "<dnsmasq:option value='server=/claude.ai/9.9.9.9'/>",
    "<dnsmasq:option value='server=/claude.ai/1.1.1.1'/>", "<dnsmasq:option value='address=/#/'/>", "<dnsmasq:option value='no-resolv'/>", "<dnsmasq:option value='no-hosts'/>", // A84: else unlisted names go to the box's resolver
    "<dnsmasq:option value='log-queries'/>",
    "<dnsmasq:option value='max-cache-ttl=3600'/>", // G52 hole 7: a cached answer never refills allow4
    "<dnsmasq:option value='nftset=/anthropic.com/claude.ai/claude.com/github.com/githubusercontent.com/npmjs.org/nodejs.org/ubuntu.com/4#inet#claude_vm_wall#allow4'/>",
    "<ip address='192.168.123.1' netmask='255.255.255.0'>",
    "<host mac='52:54:00:c1:a7:10' name='claude-vm' ip='192.168.123.10'/>"]) assert.ok(net.out.includes(s), s);
  assert.doesNotMatch(net.out, /ipv6|family=|<range|<forwarder/); // IPv4 only; DHCP for the VM's MAC only; no catch-all resolver
  assert.equal(net.out.match(/server=\//g).length, 16); // two resolvers per allowed name, none for the rest
  // G52 hole 9 fix S2: the time server names fill ntp4 in both modes (the same network XML on and off)
  const NTP = "<dnsmasq:option value='nftset=/ntp.ubuntu.com/4#inet#claude_vm_wall#allow4,4#inet#claude_vm_wall#ntp4'/>";
  assert.ok(net.out.includes(NTP), 'off: ntp4 filled for the time server');
  conf({ SIGNIN_PROXY: 'on', SIGNIN_MODE: 'login' });
  const netOn = render(join(VM, 'claude-vm-net.xml'));
  assert.equal(netOn.out, net.out, 'on: the same network XML');
  conf();
  const slice = render(join(VM, 'machine-slice.conf'));
  assert.equal(slice.code, 0, slice.out);
  assert.match(slice.out, /\[Slice\]\nCPUWeight=25\nIOWeight=25\nMemoryHigh=7G\nMemoryMax=7500M\n$/);
  const g = render(join(VM, 'guest/guest-wall.nft'));
  assert.equal(g.code, 0, g.out);
  // W107 chunk C: proxy off, the sign-in line is empty, so nothing but DNS and DHCP reaches a private address
  assert.match(g.out, /ip daddr 192\.168\.123\.1 meta l4proto \{ tcp, udp \} th dport 53 accept\n(\s*#[^\n]*\n)?\s*\n\s*meta nfproto ipv6 drop\n\s*ip daddr @private4 drop/);
  assert.doesNotMatch(g.out, /tcp dport/);
  // Fix 1a item 14: DHCP (udp 67) goes only to the broadcast address and the host, never to any LAN host.
  assert.match(g.out, /^\s*ip daddr \{ 255\.255\.255\.255, 192\.168\.123\.1 \} udp dport 67 accept$/m);
  assert.doesNotMatch(g.out, /^\s*udp dport 67 accept$/m);
  for (const out of [net.out, slice.out, g.out]) assert.doesNotMatch(out, /@[A-Z0-9_]+@/);
  w(join(T, 'bad.tpl'), 'x=@NOT_A_KEY@\n');
  assert.match(render(join(T, 'bad.tpl')).out, /FAIL: @NOT_A_KEY@ left unfilled/);
});

test('both walls drop the same private ranges; the host wall drops before libvirt and the guest wall needs networkd', () => {
  const set = (s) => s.match(/set private4 \{[\s\S]*?elements = \{([\s\S]*?)\}/)[1].split(',').map((x) => x.trim());
  const host = read(join(VM, 'claude-vm-wall.nft')), guest = read(join(VM, 'guest/guest-wall.nft'));
  assert.deepEqual(set(guest), set(host));
  for (const n of ['10.0.0.0/8', '100.64.0.0/10', '127.0.0.0/8', '169.254.0.0/16', '172.16.0.0/12', '192.168.0.0/16', '224.0.0.0/4'])
    assert.ok(set(host).includes(n), n);
  assert.equal((host.match(/hook (input|forward) priority -10; policy accept;/g) || []).length, 2);
  assert.ok(host.includes('    iifname "@VM_BRIDGE@" drop\n  }\n  # Out of the VM'), 'the last input rule drops the rest');
  // G52 fence: out of the VM only to addresses the DNS allowlist put in allow4; the rest counted (the guard
  // reads vm_drops), logged at most 20 a second, dropped; the private and WAN drops come first.
  // G52 hole 9: the web line is @SIGNIN_WEB_WALL@ (80 and 443 to allow4 with SIGNIN_PROXY=off, empty with it on: test X8)
  // and fix 2 R2's drops for running flows @SIGNIN_FLOW_WALL@ (empty with it off: test X8)
  const fwd = host.slice(host.indexOf('hook forward')).split('\n').map((l) => l.trim()).filter((l) => /^(iifname|oifname|@)/.test(l));
  assert.deepEqual(fwd, ['iifname "@VM_BRIDGE@" meta nfproto ipv6 drop', 'iifname "@VM_BRIDGE@" ip daddr @private4 counter name vm_drops drop',
    'iifname "@VM_BRIDGE@" ip daddr @wan4 counter name vm_drops drop', 'oifname "@VM_BRIDGE@" ct state new drop', '@SIGNIN_FLOW_WALL@',
    'iifname "@VM_BRIDGE@" ct state established,related accept', '@SIGNIN_WEB_WALL@',
    'iifname "@VM_BRIDGE@" ip daddr @SIGNIN_NTP_SET@ udp dport 123 accept',
    'iifname "@VM_BRIDGE@" limit rate 20/second counter name vm_drops log prefix "claude-vm-drop " level info drop',
    'iifname "@VM_BRIDGE@" counter name vm_drops drop', '@SIGNIN_EGRESS@']);
  assert.match(host, /set allow4 \{\n\s*type ipv4_addr\n\s*\}/); // G52 fix 1 item 11: no timeout
  assert.match(host, /set ntp4 \{\n\s*type ipv4_addr\n\s*\}/); // G52 hole 9 fix S2: no timeout either
  const u = read(join(VM, 'guest/claude-guest-wall.service'));
  assert.match(u, /^Before=network-pre\.target systemd-networkd\.service$/m);
  assert.match(u, /^RequiredBy=systemd-networkd\.service$/m);
  assert.match(u, /^ExecStart=\/usr\/sbin\/nft -f \/etc\/claude-vm\/guest-wall\.nft$/m);
});

// Real nft. Without privileges `nft -c` still runs its parser, then stops at the netlink cache: a
// grammar error shows as "syntax error" before that line. A user namespace lets it load for real.
const NFT = which('nft');
const rendered = () => {
  const host = render(join(VM, 'claude-vm-wall.nft')), guest = render(join(VM, 'guest/guest-wall.nft'));
  assert.equal(host.code + guest.code, 0);
  w(join(T, 'host.nft'), `${host.out}add element ${TBL} wan4 { 203.0.113.7 }\n`);
  w(join(T, 'guest.nft'), guest.out);
};
test('the rendered walls pass the real nft parser', (t) => {
  if (!NFT) return t.skip('skipped: no nft');
  rendered();
  for (const file of ['host.nft', 'guest.nft']) {
    const p = spawnSync(NFT, ['-c', '-f', join(T, file)], { encoding: 'utf8' });
    if (p.status !== 0) assert.equal(p.stderr, 'netlink: Error: cache initialization failed: Operation not permitted\n', file);
  }
});

test('in a user namespace the real nft loads both walls, verify passes, and an added rule fails it', (t) => {
  if (!NFT) return t.skip('skipped: no nft');
  if (spawnSync('unshare', ['-rn', 'true']).status !== 0) return t.skip('skipped: no userns');
  rendered();
  w(r(`${ST}/claude-vm-wan4`), '203.0.113.7\n');
  const script = `set -e
nft -f "$T/guest.nft"; nft list chain inet claude_guest_wall output >/dev/null
w=$BOX_ROOT/usr/local/sbin/claude-vm-wall
"$w" load; "$w" load; "$w" verify
nft list set ${TBL} wan4 | grep -q 203.0.113.7
nft add element ${TBL} allow4 { 198.51.100.1 }; "$w" verify  # G52: a lookup filling allow4 is no wall change
nft add element ${TBL} ntp4 { 198.51.100.2 }; "$w" verify  # G52 hole 9 fix S2: so is one filling ntp4
nft add rule ${TBL} forward iifname "virbr-claude" accept
! "$w" verify
"$w" load; "$w" verify
nft list set ${TBL} allow4 | grep -q 198.51.100.1  # G52 fix 1 item 11: kept by the reload
nft list set ${TBL} ntp4 | grep -q 198.51.100.2
! nft list set ${TBL} allow4 | grep -q timeout
"$w" unload
! nft list table ${TBL} 2>/dev/null
echo REAL-PASS`;
  const p = spawnSync('unshare', ['-rn', 'bash', '-c', script], { encoding: 'utf8', timeout: 60000,
    env: { PATH: `${dirname(NFT)}:/usr/bin:/bin`, BOX_ROOT: ROOT, T, LC_ALL: 'C' } });
  assert.match(p.stdout, /REAL-PASS/, p.stdout + p.stderr);
});

test('every claude-vm script passes bash -n (sh -n for the hook) and shellcheck when installed', (t) => {
  const sh = fs.readdirSync(VM, { recursive: true }).filter((n) => n.endsWith('.sh')).map((n) => join(VM, n));
  assert.ok(sh.length >= 2);
  for (const s of sh) assert.equal(spawnSync('bash', ['-n', s]).status, 0, s);
  assert.equal(spawnSync('sh', ['-n', join(VM, 'qemu-hook')]).status, 0);
  const sc = which('shellcheck');
  if (!sc) return t.skip('skipped: no shellcheck');
  const p = spawnSync(sc, ['-x', '-e', 'SC1090,SC1091', ...sh, join(VM, 'qemu-hook')], { encoding: 'utf8' });
  assert.equal(p.status, 0, p.stdout);
});

// G52 fix 2 (triage 2 item 4): the guard's stream walks an act's parents 1-5 ms after it and climbs only one level
// past a gone process. A command run as claude or as root in vmadmin's session runs under a shell that lives on
// past it, so no act of the admin's own leaves a chain of gone processes (judged as no one's: a false trip).
test('commands as claude or root in the VM run under a shell that outlives them; no bare sudo writes a watched path', () => {
  const WRAP = `/bin/sh -c '"$@"; s=$?; sleep 1; exit $s' _`;
  const cv = read(join(VM, 'claude-vm.sh')), ins = read(join(VM, 'install.sh'));
  const defs = cv.split('\n').filter((l) => /^(CENV|LIVE|AS|AST|SUW)=/.test(l)).join('\n');
  const p = spawnSync('bash', ['-c', `${defs}\nprintf '%s\\n' "$AS" "$AST" "$SUW"`], { encoding: 'utf8' });
  const [as, ast, suw] = p.stdout.split('\n');
  assert.ok(as.startsWith('sudo -u claude -H /usr/bin/env -i ') && as.endsWith(` ${WRAP}`), as);
  assert.ok(ast.startsWith('sudo -u claude -H /usr/bin/env -i ') && ast.endsWith(` TERM=xterm-256color ${WRAP}`), ast);
  assert.equal(suw, `sudo ${WRAP}`);
  // the guest's asc (every write vm-verify makes as claude, and gitc)
  assert.match(read(join(VM, 'guest/guest-common.sh')), /^asc\(\) \{ "\$\{AS\[@\]\}" \/bin\/sh -c '"\$@"; s=\$\?; sleep 1; exit \$s' _ "\$@"; \}$/m);
  // the wrapper as the VM's sh runs it: the command's exit kept, its shell still there after the command ended
  const T = fs.mkdtempSync(join(tmpdir(), 'live-')), F = join(T, 'ppid');
  try {
    const q = spawnSync('bash', ['-c', `${WRAP} /bin/sh -c 'echo $PPID >"$0"; exit 7' "$1" & w=$!
for i in $(seq 100); do [ -s "$1" ] && break; sleep 0.05; done; sleep 0.3
[ "$(cat "$1")" = "$w" ] && kill -0 "$w" && echo ALIVE; wait "$w"; echo "rc=$?"`, '_', F], { encoding: 'utf8' });
    assert.equal(q.stdout, 'ALIVE\nrc=7\n', q.stderr);
  } finally { fs.rmSync(T, { recursive: true, force: true }); }
  // root's or claude's write in the guard's, claude's or the guest files' folders: only through a wrapper
  for (const [n, t] of [['claude-vm.sh', cv], ['install.sh', ins]]) {
    const bare = t.split('\n').filter((l) => !/^\s*#/.test(l) && /\bsudo (?:-\S+ \S+ )*(?:install|rm|mv|cp|tee)\b[^'"]*(?:\/etc\/claude-vm|\$GDIR|\/home\/claude)/.test(l));
    assert.deepEqual(bare, [], n);
  }
  // install.sh's copy of the guest files: one root shell over the whole chain, living 2 s past it
  assert.match(ins, /"sudo \/bin\/sh -c 'rm -rf \$GDIR\.new \$GDIR\.old && [^']*; s=\\\$\?; sleep 2; exit \\\$s'"/);
});
