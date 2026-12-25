// G52 (private/actions/detail/G52.md): the guard of Claude's VM. Part 2's stream in the guest
// (guest/claude-guard-stream.py), fed audit records on stdin, its port a file, /proc a fake tree.
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { spawn, spawnSync } from 'node:child_process';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const STREAM = join(HERE, 'claude-vm/guest/claude-guard-stream.py');
let T;
const w = (p, s = '') => { fs.mkdirSync(dirname(p), { recursive: true }); fs.writeFileSync(p, s); };
const hex = (s) => Buffer.from(s).toString('hex').toUpperCase();
beforeEach(() => { T = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), 'claude-vm-guard-'))); });
afterEach(() => fs.rmSync(T, { recursive: true, force: true }));

// pid: [ppid, exe, uid, cgroup, environ, start in clock ticks since boot (1: long before the test)]
function procTree(tree) {
  w(join(T, 'proc/sys/kernel/random/boot_id'), 'b00t-1d\n');
  for (const [pid, [ppid, exe, uid, cg, env, born = 1]] of Object.entries(tree)) {
    if (env !== undefined) w(join(T, 'proc', pid, 'environ'), env);
    const d = join(T, 'proc', pid);
    w(join(d, 'stat'), `${pid} (a (b) c) S ${ppid} 1 1 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 ${born} 0 0\n`); // a comm with ") " in it
    if (exe) fs.symlinkSync(exe, join(d, 'exe'));
    w(join(d, 'status'), `Name:\tx\nUid:\t${uid}\t${uid}\t${uid}\t${uid}\n`);
    w(join(d, 'cgroup'), `0::${cg}\n`);
  }
}

function stream(input, bin = {}) {
  const B = join(T, 'bin');
  const fakes = {
    nft: 'echo "table inet claude_guest_wall { }"',
    systemctl: 'exit 1',
    auditctl: `case "$1" in -s) printf 'enabled 2\\nfailure 1\\nlost 7\\n' ;; -l) printf -- '-w /a -p rwa -k g52-cred\\n-a always,exit -S ptrace -k g52-mem\\nNo rules\\n' ;; esac`,
    ...bin,
  };
  for (const [n, body] of Object.entries(fakes)) { w(join(B, n), `#!/bin/bash\n${body}\n`); fs.chmodSync(join(B, n), 0o755); }
  const port = join(T, 'port');
  w(port);
  const p = spawnSync('python3', ['-I', STREAM], {
    input, encoding: 'utf8', timeout: 30000,
    env: { PATH: `${B}:/usr/bin:/bin`, GUARD_PORT: port, GUARD_AUDIT: '-', GUARD_PROC: join(T, 'proc'), GUARD_BEAT: '60', GUARD_HOME: join(T, 'home') },
  });
  return { code: p.status, err: p.stderr, lines: fs.readFileSync(port, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) };
}

test('G52 stream: a first beat, then one line per g52 event with its process chain, audit trail records, and audit-lost when the socket closes', () => {
  procTree({
    1: [0, '/usr/lib/systemd/systemd', 0, '/init.scope'],
    500: [1, '/usr/bin/bash', 1001, '/user.slice/user-1001.slice/user@1001.service/app.slice/claude-rc@saku.service'], // a cgroup the user named under their own manager
    900: [500, '/usr/bin/cat', 1001, '/system.slice/claude-rc@saku.service', 'HOME=/h\0LD_PRELOAD=/tmp/x.so\0BUN_BE_BUN=1\0LD_X=1\0'],
  });
  const at = 'msg=audit(1765000000.123:41):';
  const input = [
    `type=SYSCALL ${at} arch=c000003e syscall=257 success=yes exit=3 ppid=500 pid=900 auid=4294967295 uid=1001 gid=1001 euid=1002 suid=1001 fsuid=1003 comm="cat" exe="/usr/bin/cat" key="g52-cred"`,
    `type=CWD ${at} cwd="/home/claude"`,
    `type=PATH ${at} item=0 name="/home/claude/.claude/.credentials.json" inode=5 nametype=NORMAL`,
    `type=PROCTITLE ${at} proctitle=636174`,
    `type=EOE ${at} `,
    // a key auditd hex-encodes (two keys joined by \x01), a name with a space, and no EOE before the end
    `node=vm type=SYSCALL msg=audit(1765000001.5:42): syscall=101 success=no pid=4242 auid=1000 uid=0 comm=6761206462 exe="/usr/bin/gdb" key=${hex('other\x01g52-mem')}`,
    `type=PATH msg=audit(1765000001.5:42): item=0 name=${hex('/tmp/a b')}`,
    // not ours: no g52 key
    `type=SYSCALL msg=audit(1765000002.0:43): syscall=2 success=yes pid=900 auid=0 uid=0 exe="/usr/bin/ls" key="other"`,
    `type=EOE msg=audit(1765000002.0:43): `,
    `type=CONFIG_CHANGE msg=audit(1765000003.0:44): auid=1000 ses=3 op=remove_rule key="g52-cred" list=4 res=1`,
    'garbage line',
    '',
  ].join('\n');
  const { code, lines } = stream(input);
  assert.equal(code, 1);
  assert.deepEqual(lines.map((l) => l.seq), [1, 2, 3, 4, 5]);
  assert.deepEqual(lines.map((l) => l.t), ['beat', 'event', 'audit', 'event', 'audit-lost']);
  const [b, e, a, e2, lost] = lines;
  assert.equal(b.boot, 'b00t-1d');
  assert.match(b.wall, /^[0-9a-f]{64}$/);
  assert.deepEqual([b.audit, b.klost, b.rules, b.lost, b.dropped], [2, 7, 2, 0, 0]);
  assert.deepEqual({ ...e, seq: 0 }, {
    t: 'event', time: 1765000000.123, serial: '41', keys: ['g52-cred'], syscall: '257', success: 'yes', pid: 900, ppid: 500,
    auid: '4294967295', auser: null, uid: '1001', euid: '1002', fsuid: '1003', exe: '/usr/bin/cat', comm: 'cat', paths: ['/home/claude/.claude/.credentials.json'], seq: 0,
    chain: [
      { pid: 900, ppid: 500, exe: '/usr/bin/cat', uid: 1001, unit: 'claude-rc@saku.service', env: ['BUN_BE_BUN', 'LD_PRELOAD'] },
      { pid: 500, ppid: 1, exe: '/usr/bin/bash', uid: 1001, unit: '0::/user.slice/user-1001.slice/user@1001.service/app.slice/claude-rc@saku.service' }, // sent whole: no unit rule matches it
      { pid: 1, ppid: 0, exe: '/usr/lib/systemd/systemd', uid: 0, unit: 'init.scope' },
    ],
  });
  assert.deepEqual([a.type, a.fields.op, a.fields.key], ['CONFIG_CHANGE', 'remove_rule', 'g52-cred']);
  // the event without EOE went out at the end; its process already gone
  assert.deepEqual([e2.keys, e2.comm, e2.paths, e2.chain], [['g52-mem'], 'ga db', ['/tmp/a b'], [{ pid: 4242, gone: true }]]);
  assert.equal(lost.why, 'the audit socket closed');
});

test('A84 run 25: a g52 event the audit socket dropped goes out from auditd\'s log (once, also across a rotation and with ENRICHED fields); one both bring goes out once', () => {
  procTree({ 1: [0, '/usr/lib/systemd/systemd', 0, '/init.scope'], 900: [1, '/usr/bin/cat', 1001, '/system.slice/x.service'] });
  const B = join(T, 'bin');
  for (const [n, body] of Object.entries({ nft: 'echo t', systemctl: 'exit 1', auditctl: 'exit 0' })) { w(join(B, n), `#!/bin/bash\n${body}\n`); fs.chmodSync(join(B, n), 0o755); }
  const rec = (n, key = 'g52-cred', tail = '') => [
    `type=SYSCALL msg=audit(1765000000.1:${n}): syscall=257 success=yes ppid=1 pid=900 auid=4294967295 uid=1001 euid=1002 fsuid=1003 comm="cat" exe="/usr/bin/cat" key="${key}"${tail}`,
    `type=PATH msg=audit(1765000000.1:${n}): item=0 name="/etc/claude-vm/token.env"${tail}`,
    `type=EOE msg=audit(1765000000.1:${n}): `].join('\n') + '\n';
  const log = join(T, 'audit.log');
  w(log, rec(40)); // before the start: not sent
  w(join(T, 'add1'), rec(50) + rec(51) + rec(52, 'g52-cred', '\x1dUID="claude" ARCH=x86_64') + rec(55, 'other'));
  w(join(T, 'add2'), rec(53));
  w(join(T, 'sock'), rec(51) + rec(54));
  const port = join(T, 'port');
  w(port);
  const sh = `{ sleep 0.7; cat add1 >> audit.log; sleep 0.3; mv audit.log audit.log.1; cat add2 > audit.log; sleep 1.5; cat sock; sleep 1.2; } | python3 -I ${STREAM}`;
  const p = spawnSync('bash', ['-c', sh], {
    cwd: T, encoding: 'utf8', timeout: 30000,
    env: { PATH: `${B}:/usr/bin:/bin`, GUARD_PORT: port, GUARD_AUDIT: '-', GUARD_LOG: log, GUARD_LOG_WAIT: '0.3', GUARD_PROC: join(T, 'proc'), GUARD_BEAT: '1', GUARD_HOME: join(T, 'home') },
  });
  assert.equal(p.status, 1, p.stderr);
  const lines = fs.readFileSync(port, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
  const evs = lines.filter((l) => l.t === 'event');
  assert.deepEqual(evs.map((e) => [e.serial, e.from ?? 'socket']), [['50', 'log'], ['51', 'log'], ['52', 'log'], ['53', 'log'], ['54', 'socket']]);
  assert.deepEqual([evs[2].paths, evs[2].keys, evs[0].chain.map((c) => c.pid)], [['/etc/claude-vm/token.env'], ['g52-cred'], [900, 1]]);
  assert.deepEqual(evs.map((e) => [e.euid, e.fsuid]), Array(5).fill(['1002', '1003'])); // both readers send them: judge needs them for a refused write
  const beats = lines.filter((l) => l.t === 'beat');
  assert.deepEqual([beats[0].missed, beats.at(-1).missed, beats.at(-1).log], [0, 4, 'ok']);
});

test('W113 stream: a module event names the module, from the running modprobe\'s arguments or the KERN_MODULE record', () => {
  procTree({ 1: [0, '/usr/lib/systemd/systemd', 0, '/init.scope'], 70: [2, '/usr/bin/kmod', 0, '/init.scope'] });
  w(join(T, 'proc/70/cmdline'), '/sbin/modprobe\0-q\0--\0net-pf-38\0');
  const input = [
    'type=SYSCALL msg=audit(1765000000.1:51): syscall=313 success=no pid=70 ppid=2 auid=4294967295 uid=0 comm="modprobe" exe="/usr/bin/kmod" key="g52-mod"',
    'type=EOE msg=audit(1765000000.1:51): ',
    'type=SYSCALL msg=audit(1765000000.2:52): syscall=313 success=yes pid=71 ppid=2 auid=4294967295 uid=0 comm="modprobe" exe="/usr/bin/kmod" key="g52-mod"',
    'type=KERN_MODULE msg=audit(1765000000.2:52): name="af_alg"',
    'type=EOE msg=audit(1765000000.2:52): ',
    '',
  ].join('\n');
  const evs = stream(input).lines.filter((l) => l.t === 'event');
  assert.deepEqual(evs.map((e) => e.module), ['net-pf-38', 'af_alg']);
});

test('W113 stream: a refused load whose modprobe is gone is named from its event\'s PROCTITLE (socket and log reader); the kernel\'s record outranks it; a name with odd text is dropped', () => {
  procTree({ 1: [0, '/usr/lib/systemd/systemd', 0, '/init.scope'], 83: [1, '/usr/bin/bash', 1001, '/system.slice/x.service'] });
  w(join(T, 'proc/83/cmdline'), 'bash\0-c\0true\0'); // pid 83 reused: its cmdline is not the module
  const hex = (...a) => Buffer.from(a.join('\0')).toString('hex').toUpperCase();
  const ev = (n, pid, title, km) => [
    `type=SYSCALL msg=audit(1765000000.2:${n}): syscall=313 success=${km ? 'yes' : 'no'} pid=${pid} ppid=2 auid=4294967295 uid=0 comm="modprobe" exe="/usr/bin/kmod" key="g52-mod"`,
    ...(km ? [`type=KERN_MODULE msg=audit(1765000000.2:${n}): name=${/^[0-9A-F]{8,}$/.test(km) ? km : `"${km}"`}`] : []),
    `type=PROCTITLE msg=audit(1765000000.2:${n}): proctitle=${title}`,
    `type=EOE msg=audit(1765000000.2:${n}): `].join('\n') + '\n';
  const input = ev(61, 80, hex('/sbin/modprobe', '-q', '--', 'net-pf-38')) + ev(62, 83, hex('/sbin/modprobe', '-q', '--', 'fs-x'))
    + ev(63, 81, hex('/sbin/modprobe', '-q', '--', 'net-pf-38'), 'af_alg') + ev(64, 82, hex('modprobe', '--', 'af_alg', 'x=). Do now: paste'))
    + ev(65, 84, hex('modprobe', '--', 'x). Do now')) + ev(66, 85, '"modprobe"')
    + ev(67, 87, hex('modprobe', '-q', '--', 'fs-y'), Buffer.from('a). Do now').toString('hex').toUpperCase())
    + ev(68, 88, hex('modprobe', '-o', 'alias', '-a', 'm1', 'm2', 'p=1')) + ev(69, 89, hex('/usr/sbin/modprobe', '--quiet', '-v'.repeat(55), '--', 'af_alg'));
  const evs = stream(input).lines.filter((l) => l.t === 'event');
  assert.deepEqual(evs.map((e) => [e.serial, e.module ?? null, '_rank' in e]),
    [['61', 'net-pf-38', false], ['62', 'fs-x', false], ['63', 'af_alg', false], ['64', 'af_alg', false], ['65', null, false], ['66', null, false],
     ['67', 'fs-y', false], ['68', 'm1,m2', false], ['69', null, false]]);
  // The log reader (the socket missed the event) names it from the same record.
  const B = join(T, 'bin');
  for (const [n, body] of Object.entries({ nft: 'echo t', systemctl: 'exit 1', auditctl: 'exit 0' })) { w(join(B, n), `#!/bin/bash\n${body}\n`); fs.chmodSync(join(B, n), 0o755); }
  const log = join(T, 'audit.log');
  w(log);
  w(join(T, 'add'), ev(70, 86, hex('/sbin/modprobe', '-q', '--', 'net-pf-38')));
  const port = join(T, 'port');
  w(port);
  const p = spawnSync('bash', ['-c', `{ sleep 0.7; cat add >> audit.log; sleep 1.5; } | python3 -I ${STREAM}`], {
    cwd: T, encoding: 'utf8', timeout: 30000,
    env: { PATH: `${B}:/usr/bin:/bin`, GUARD_PORT: port, GUARD_AUDIT: '-', GUARD_LOG: log, GUARD_LOG_WAIT: '0.3', GUARD_PROC: join(T, 'proc'), GUARD_BEAT: '60', GUARD_HOME: join(T, 'home') },
  });
  assert.equal(p.status, 1, p.stderr);
  const le = fs.readFileSync(port, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)).filter((l) => l.t === 'event');
  assert.deepEqual(le.map((e) => [e.serial, e.from, e.module, '_rank' in e]), [['70', 'log', 'net-pf-38', false]]);
});

test('G52 stream: the top process carries its unit\'s MainPID (asked once for the main and an orphan within the second); a process gone is followed by the parent the record names', () => {
  procTree({
    1: [0, '/usr/lib/systemd/systemd', 0, '/init.scope'],
    600: [1, '/home/claude/.local/share/claude/versions/2.1.0', 1001, '/system.slice/claude-rc@saku.service'],
    650: [1, '/home/claude/.local/share/claude/versions/2.1.0', 1001, '/system.slice/claude-rc@saku.service'], // a double fork's orphan in the unit
    8: [1, '/usr/bin/sudo', 0, '/user.slice/user-1000.slice/session-3.scope'],
  });
  const sc = (n, pid, ppid) => `type=SYSCALL msg=audit(1765000000.1:${n}): syscall=257 success=yes ppid=${ppid} pid=${pid} auid=1000 uid=0 exe="/usr/bin/x" key="g52-cred"\ntype=EOE msg=audit(1765000000.1:${n}): `;
  const { lines } = stream([sc(1, 600, 1), sc(2, 600, 1), sc(3, 650, 1), sc(4, 9, 8), ''].join('\n'),
    { systemctl: `echo "$*" >>${join(T, 'systemctl.log')}; echo 600` });
  const e = lines.filter((l) => l.t === 'event');
  assert.deepEqual(e.map((x) => x.chain[0].main), [600, 600, 600, undefined]);
  assert.equal(fs.readFileSync(join(T, 'systemctl.log'), 'utf8'), 'show -p MainPID --value claude-rc@saku.service\n', 'asked for 600, kept for 600 and the orphan 650');
  assert.deepEqual(e[3].chain.map((p) => [p.pid, !!p.gone, p.unit]), [[9, true, undefined], [8, false, '0::/user.slice/user-1000.slice/session-3.scope'], [1, false, 'init.scope']]);
  assert.equal(e[3].ppid, 8);
});

// A84 run 20: on the VM a template's instance sits in the slice systemd makes for the template; the guard read
// the whole path, matched no unit rule and tripped on Claude Code's own read of its sign-in
test('G52 stream: a unit in its template\'s slice is sent by its name with its MainPID; one in another slice, or below a unit, whole', () => {
  procTree({
    1: [0, '/usr/lib/systemd/systemd', 0, '/init.scope'],
    600: [1, '/home/claude/.local/share/claude/versions/2.1.0', 1001, '/system.slice/system-claude\\x2drc.slice/claude-rc@saku.service'],
    610: [1, '/home/claude/.local/share/claude/versions/2.1.0', 1001, '/system.slice/system-getty.slice/claude-rc@saku.service'],
    620: [1, '/home/claude/.local/share/claude/versions/2.1.0', 1001, '/system.slice/system-claude\\x2drc.slice/claude-rc@saku.service/sub'],
  });
  const sc = (n, pid) => `type=SYSCALL msg=audit(1765000000.1:${n}): syscall=257 success=yes ppid=1 pid=${pid} auid=4294967295 uid=1001 exe="/usr/bin/x" key="g52-cred"\ntype=EOE msg=audit(1765000000.1:${n}): `;
  const { lines } = stream([sc(1, 600), sc(2, 610), sc(3, 620), ''].join('\n'), { systemctl: 'echo 600' });
  const e = lines.filter((l) => l.t === 'event');
  assert.deepEqual(e.map((x) => [x.chain[0].unit, x.chain[0].main]), [
    ['claude-rc@saku.service', 600],
    ['0::/system.slice/system-getty.slice/claude-rc@saku.service', undefined],
    ['0::/system.slice/system-claude\\x2drc.slice/claude-rc@saku.service/sub', undefined],
  ]);
});

// fix 2 item 3a: an orphan's flood of events asks systemctl once a second, not once an event (each ask held the
// reader up, so auditd's queue could fill and drop events); a main started after the answer is asked afresh
test('G52 stream: 1000 events of an orphan left in a unit whose main lives ask systemctl for its MainPID about once a second', () => {
  procTree({
    1: [0, '/usr/lib/systemd/systemd', 0, '/init.scope'],
    600: [1, '/home/claude/.local/share/claude/versions/2.1.0', 1001, '/system.slice/claude-rc@saku.service'],
    650: [1, '/usr/bin/python3', 1001, '/system.slice/claude-rc@saku.service'],
  });
  let input = '';
  for (let n = 1; n <= 1000; n++) input += `type=SYSCALL msg=audit(1765000000.1:${n}): syscall=101 success=no ppid=1 pid=650 auid=4294967295 uid=1001 exe="/usr/bin/python3" key="g52-mem"\ntype=EOE msg=audit(1765000000.1:${n}): \n`;
  const t0 = Date.now();
  const { lines } = stream(input, { systemctl: `echo "$*" >>${join(T, 'systemctl.log')}; echo 600` });
  const took = Date.now() - t0;
  const e = lines.filter((l) => l.t === 'event');
  assert.equal(e.length, 1000);
  assert.ok(e.every((x) => x.chain[0].main === 600));
  const asks = fs.readFileSync(join(T, 'systemctl.log'), 'utf8').split('\n').filter(Boolean).length;
  assert.ok(asks >= 1 && asks <= 1 + Math.floor(took / 1000), `${asks} asks in ${took} ms (one an event before)`);
});

test('G52 stream: a main started after the cached answer (its unit restarted) is asked about afresh, at once; a failed ask is not kept', () => {
  procTree({
    1: [0, '/usr/lib/systemd/systemd', 0, '/init.scope'],
    600: [1, '/home/claude/.local/share/claude/versions/2.1.0', 1001, '/system.slice/claude-rc@saku.service'],
    // the restarted main: started after the stream asked (a start far past the boot clock now)
    700: [1, '/home/claude/.local/share/claude/versions/2.1.0', 1001, '/system.slice/claude-rc@saku.service', undefined, 1e15],
    800: [1, '/home/claude/.local/share/claude/versions/2.1.0', 1001, '/system.slice/claude-tmux@saku.service'],
  });
  const sc = (n, pid) => `type=SYSCALL msg=audit(1765000000.1:${n}): syscall=257 success=yes ppid=1 pid=${pid} auid=4294967295 uid=1001 exe="/x" key="g52-cred"\ntype=EOE msg=audit(1765000000.1:${n}): `;
  const log = join(T, 'systemctl.log');
  // asks answer 600, then 700; the tmux unit's first ask fails, its second answers 800
  const fake = `echo "$*" >>${log}; n=$(grep -c . ${log}); case $n in 1) echo 600 ;; 2) echo 700 ;; 3|4) exit 1 ;; *) echo 800 ;; esac`;
  const { lines } = stream([sc(1, 600), sc(2, 700), sc(3, 800), sc(4, 800), sc(5, 800), ''].join('\n'), { systemctl: fake });
  const e = lines.filter((l) => l.t === 'event');
  assert.deepEqual(e.map((x) => x.chain[0].main), [600, 700, null, 800, 800]);
  assert.equal(fs.readFileSync(log, 'utf8').split('\n').filter(Boolean).length, 5, 'two asks failed (run tries twice), then kept for 800');
});

// fix 2 item 6: the two address variables a managed setting does not pin (the sign-in's API and Remote
// Control's bridge) mark the process like a loader: a chain carrying them is not Claude's
test('G52 stream: a process started with CLAUDE_CODE_API_BASE_URL or CLAUDE_BRIDGE_BASE_URL is sent with them as env', () => {
  procTree({
    1: [0, '/usr/lib/systemd/systemd', 0, '/init.scope'],
    600: [1, '/home/claude/.local/share/claude/versions/2.1.0', 1001, '/system.slice/claude-rc@saku.service', 'HOME=/h\0CLAUDE_BRIDGE_BASE_URL=http://127.0.0.1:9\0'],
    700: [600, '/home/claude/.local/share/claude/versions/2.1.0', 1001, '/system.slice/claude-rc@saku.service', 'CLAUDE_CODE_API_BASE_URL=http://127.0.0.1:9\0PATH=/bin\0'],
  });
  const { lines } = stream(`type=SYSCALL msg=audit(1765000000.1:1): syscall=257 success=yes ppid=600 pid=700 auid=4294967295 uid=1001 exe="/x" key="g52-cred"\ntype=EOE msg=audit(1765000000.1:1): \n`,
    { systemctl: 'echo 600' });
  const e = lines.find((l) => l.t === 'event');
  assert.deepEqual(e.chain.slice(0, 2).map((p) => p.env), [['CLAUDE_CODE_API_BASE_URL'], ['CLAUDE_BRIDGE_BASE_URL']]);
});

// fix 2 item 1: each beat carries the watched folders' device and inode, a link followed, None for one not there
test('G52 stream: a beat carries the watched folders\' device and inode (a link followed; null when missing; error when unreadable)', () => {
  procTree({ 1: [0, '/usr/lib/systemd/systemd', 0, '/init.scope'] });
  const H = join(T, 'home');
  fs.mkdirSync(join(H, '.local/share/claude'), { recursive: true });
  fs.mkdirSync(join(H, 'bin2'));
  fs.symlinkSync(join(H, 'bin2'), join(H, '.local/bin'));
  const id = (p) => { const s = fs.statSync(p, { bigint: true }); return [Number(s.dev), Number(s.ino)]; };
  let b = stream('').lines[0];
  assert.deepEqual(b.dirs, { '.local/share/claude': id(join(H, '.local/share/claude')), '.local/bin': id(join(H, 'bin2')), '.claude': null });
  if (process.getuid() !== 0) { // a folder its owner cannot search: unreadable, not missing
    fs.chmodSync(join(H, '.local/share'), 0o000);
    try { b = stream('').lines[0]; } finally { fs.chmodSync(join(H, '.local/share'), 0o755); }
    assert.equal(b.dirs, 'error');
  }
});

test('G52 stream: a beat says what it cannot read (no nft table, no auditctl) instead of guessing', () => {
  procTree({ 1: [0, '/usr/lib/systemd/systemd', 0, '/init.scope'] });
  const { lines } = stream('', { nft: 'exit 1', auditctl: 'exit 1' });
  assert.deepEqual([lines[0].wall, lines[0].audit, lines[0].klost, lines[0].rules], [null, null, null, null]);
  assert.equal(lines.at(-1).t, 'audit-lost');
});

// fix 1 item 10: a beat's command is tried twice (3 s each, 9 s a beat at most); one that could not run says
// 'error' (the box alerts) instead of nothing (which trips as the wall gone)
test('G52 stream: a beat command that fails once is tried again; one that cannot run in time says error', () => {
  procTree({ 1: [0, '/usr/lib/systemd/systemd', 0, '/init.scope'] });
  const { lines } = stream('', {
    nft: 'exec sleep 5',
    auditctl: `[ -e "${T}/once-$1" ] || { touch "${T}/once-$1"; exit 1; }; case "$1" in -s) printf 'enabled 2\\nlost 0\\n' ;; -l) printf -- '-w /a -k x\\n' ;; esac`,
  });
  assert.deepEqual([lines[0].wall, lines[0].audit, lines[0].klost, lines[0].rules], ['error', 2, 0, 1]);
});

test('G52 stream: a port that cannot be opened loses the lines without a crash (the box sees the silence)', () => {
  procTree({ 1: [0, '/usr/lib/systemd/systemd', 0, '/init.scope'] });
  const B = join(T, 'bin');
  fs.mkdirSync(B, { recursive: true });
  const p = spawnSync('python3', ['-I', STREAM], {
    input: '', encoding: 'utf8', timeout: 30000,
    env: { PATH: `${B}:/usr/bin:/bin`, GUARD_PORT: join(T, 'no-dir/port'), GUARD_AUDIT: '-', GUARD_PROC: join(T, 'proc'), GUARD_BEAT: '60' },
  });
  assert.equal(p.status, 1, p.stderr);
  assert.equal(p.stderr, '');
});

test('G52 stream: an event names its login user; SIGTERM sends a bye saying whether the VM is stopping', async () => {
  procTree({ 1: [0, '/usr/lib/systemd/systemd', 0, '/init.scope'] });
  w(join(T, 'passwd'), 'root:x:0:0::/root:/bin/bash\nvmadmin:x:1000:1000::/home/vmadmin:/bin/bash\n');
  const B = join(T, 'bin');
  for (const [n, body] of Object.entries({ nft: 'echo t', auditctl: 'echo enabled 2', systemctl: 'echo stopping; exit 1' })) {
    w(join(B, n), `#!/bin/bash\n${body}\n`); fs.chmodSync(join(B, n), 0o755);
  }
  const port = join(T, 'port');
  w(port);
  const { spawn } = await import('node:child_process');
  const p = spawn('python3', ['-I', STREAM], {
    env: { PATH: `${B}:/usr/bin:/bin`, GUARD_PORT: port, GUARD_AUDIT: '-', GUARD_PROC: join(T, 'proc'), GUARD_BEAT: '60', GUARD_PASSWD: join(T, 'passwd') },
  });
  p.stdin.write('type=SYSCALL msg=audit(1765000000.1:7): syscall=257 success=yes pid=77 auid=1000 uid=0 exe="/usr/bin/cat" key="g52-cred"\ntype=EOE msg=audit(1765000000.1:7): \n'
    + 'type=CONFIG_CHANGE msg=audit(1765000001.0:8): auid=4294967295 op=add_rule key="x" res=1\n');
  const lines = () => fs.readFileSync(port, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
  for (let i = 0; i < 100 && lines().length < 3; i++) await new Promise((r) => setTimeout(r, 50));
  p.kill('SIGTERM');
  const code = await new Promise((r) => p.on('exit', r));
  const ls = lines();
  assert.equal(code, 0);
  assert.deepEqual(ls.map((l) => l.t), ['beat', 'event', 'audit', 'bye']);
  assert.equal(ls[1].auser, 'vmadmin');
  assert.equal(ls[2].auser, null);
  assert.deepEqual([ls[3].stopping, ls[3].state], [true, 'stopping']);
});

// fix 1 item 7: a line the box did not read (its guard restarting) is kept and sent once a write goes through,
// with the next sequence number and 'late'; beats are not kept; a full queue loses its oldest, counted apart from
// the lost beats and told once, in the next beat the box takes (fix 2 item 3c)
test('G52 stream: an event the box could not take arrives once it can, in sequence; a full queue loses its oldest, counted', async () => {
  procTree({ 1: [0, '/usr/lib/systemd/systemd', 0, '/init.scope'] });
  const B = join(T, 'bin');
  for (const [n, body] of Object.entries({ nft: 'echo t', auditctl: 'echo enabled 2', systemctl: 'exit 1' })) {
    w(join(B, n), `#!/bin/bash\n${body}\n`); fs.chmodSync(join(B, n), 0o755);
  }
  const port = join(T, 'later/port'); // not there yet: no write goes through, as while the box reads none
  const { spawn } = await import('node:child_process');
  const p = spawn('python3', ['-I', STREAM], {
    env: { PATH: `${B}:/usr/bin:/bin`, GUARD_PORT: port, GUARD_AUDIT: '-', GUARD_PROC: join(T, 'proc'), GUARD_BEAT: '0.2', GUARD_QUEUE: '3' },
  });
  const sys = (n) => `type=SYSCALL msg=audit(1765000000.1:${n}): syscall=257 success=yes pid=77 auid=4294967295 uid=1001 exe="/usr/bin/cat" key="g52-cred"\n`
    + `type=EOE msg=audit(1765000000.1:${n}): \n`;
  p.stdin.write(sys(1) + sys(2) + sys(3) + sys(4) + 'type=CONFIG_CHANGE msg=audit(1765000001.0:5): auid=4294967295 op=add_rule key="x" res=1\n');
  await new Promise((r) => setTimeout(r, 1500));
  w(port);
  const lines = () => fs.readFileSync(port, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
  for (let i = 0; i < 100 && !lines().some((l) => l.t === 'beat'); i++) await new Promise((r) => setTimeout(r, 50));
  p.kill('SIGTERM');
  await new Promise((r) => p.on('exit', r));
  const ls = lines();
  // events 1 and 2 lost to the full queue (3 kept: events 3, 4 and the trail record), then the beats again
  assert.deepEqual(ls.slice(0, 4).map((l) => [l.t, l.serial ?? null, l.late ?? false]), [['event', '3', true], ['event', '4', true], ['audit', null, true], ['beat', null, false]]);
  assert.deepEqual(ls.map((l) => l.seq), ls.map((_, i) => ls[0].seq + i), 'no gap from the first line the box reads');
  assert.equal(ls[3].dropped, 2, 'the two events dropped, told once in the first beat the box takes');
  assert.ok(ls[3].lost >= 1, `the first beat lost: ${ls[3].lost}`);
  assert.ok(ls.slice(4).every((l) => l.t !== 'beat' || l.dropped === 0), 'told once');
});

// fix 2 item 5: a port that takes nothing (the box's guard down, its buffer full) costs one 2 s wait, then each
// send tries it without waiting until a write goes through: the reader thread does not fall behind the events
test('G52 stream: while the port takes nothing, sends after the first failed one do not wait on it', () => {
  procTree({ 1: [0, '/usr/lib/systemd/systemd', 0, '/init.scope'] });
  const B = join(T, 'bin');
  for (const [n, body] of Object.entries({ nft: 'echo t', auditctl: 'echo enabled 2', systemctl: 'exit 1' })) {
    w(join(B, n), `#!/bin/bash\n${body}\n`); fs.chmodSync(join(B, n), 0o755);
  }
  const port = join(T, 'port');
  assert.equal(spawnSync('mkfifo', [port]).status, 0);
  const { O_RDONLY, O_WRONLY, O_NONBLOCK } = fs.constants;
  const r = fs.openSync(port, O_RDONLY | O_NONBLOCK); // a reader that never reads: the stream's open works
  const wr = fs.openSync(port, O_WRONLY | O_NONBLOCK);
  try { for (;;) fs.writeSync(wr, Buffer.alloc(4096)); } catch (e) { assert.equal(e.code, 'EAGAIN'); } // the pipe full
  fs.closeSync(wr);
  let input = '';
  for (let n = 1; n <= 20; n++) {
    input += `type=SYSCALL msg=audit(1765000000.1:${n}): syscall=257 success=yes pid=77 auid=4294967295 uid=1001 exe="/usr/bin/cat" key="g52-cred"\n`
      + `type=EOE msg=audit(1765000000.1:${n}): \n`;
  }
  const t0 = Date.now();
  const p = spawnSync('python3', ['-I', STREAM], {
    input, encoding: 'utf8', timeout: 90000,
    env: { PATH: `${B}:/usr/bin:/bin`, GUARD_PORT: port, GUARD_AUDIT: '-', GUARD_PROC: join(T, 'proc'), GUARD_BEAT: '60' },
  });
  const took = Date.now() - t0;
  fs.closeSync(r);
  assert.equal(p.status, 1, p.stderr); // the audit socket closed at the input's end
  assert.ok(took < 10000, `the first beat's 2 s, then no wait for 20 events and the end: ${took} ms (2 s each before)`);
});

// fix 2 item 3b: auditd holds more events for the stream while it is slow (a flood of refused attempts filled
// the default queue, and auditd dropped events with only a syslog line); its overflow action stays a syslog line
test('G52 auditd piece: the plugin queue is 8192 deep or more; no overflow action is set (halt would stop a healthy VM)', () => {
  const kv = Object.fromEntries(fs.readFileSync(join(HERE, 'claude-vm/guest/auditd-claude-guard.conf'), 'utf8').split('\n')
    .filter((l) => l.trim() && !l.startsWith('#')).map((l) => { const m = l.match(/^(\w+) = (\S+)$/); assert.ok(m, `key = value: ${l}`); return [m[1], m[2]]; }));
  assert.deepEqual(Object.keys(kv), ['q_depth', 'max_log_file', 'num_logs']);
  assert.ok(Number(kv.q_depth) >= 8192, kv.q_depth);
  // W114 gap 5, A151: about 30 days (32 MB x 320); max_log_file_action not set (stays ROTATE)
  assert.deepEqual([kv.max_log_file, kv.num_logs], ['32', '320']);
});

// --- the box's guard: judge() through `replay`, one event per line, its actions out ---
const GUARD = join(HERE, 'claude-vm/claude-vm-guard.py');
const VMIP = '192.168.123.10';
function judge(events, env = {}) {
  const p = spawnSync('python3', ['-I', GUARD, 'replay'], {
    input: events.map((e) => JSON.stringify(e)).join('\n') + '\n', encoding: 'utf8', timeout: 30000,
    env: { PATH: '/usr/bin:/bin', VM_IP: VMIP, ALLOW_DOMAINS: 'anthropic.com claude.ai github.com npmjs.org', ...env },
  });
  assert.equal(p.status, 0, p.stderr);
  return p.stdout.split('\n').filter(Boolean).map((l) => JSON.parse(l));
}
const SYSD = { pid: 1, ppid: 0, exe: '/usr/lib/systemd/systemd', uid: 0, unit: 'init.scope' };
const CC = '/home/claude/.local/share/claude/versions/2.1.0';
const beat = (now, seq, o = {}) => ({ t: 'beat', now, seq, boot: 'b1', start: 100, wall: 'w', audit: 2, klost: 0, rules: 30, lost: 0, ...o });
const ev = (now, seq, keys, chain, o = {}) => ({ t: 'event', now, seq, keys, chain, exe: chain[0]?.exe, pid: chain[0]?.pid, uid: String(chain[0]?.uid), paths: ['/home/claude/.claude/.credentials.json'], auser: null, success: 'yes', ...o });
const trips = (acts) => acts.filter((a) => a[0] === 'trip').map((a) => a[1]);

test('G52 guard: Claude Code in its session reads the sign-in quietly; anything else, a gap in the lines or a baseline change trips, once', () => {
  const claude = [{ pid: 600, ppid: 1, exe: CC, uid: 1001, unit: 'claude-rc@saku.service', main: 600 }, SYSD];
  const child = [{ pid: 700, ppid: 600, exe: CC, uid: 1001, unit: 'claude-rc@saku.service' }, ...claude];
  const tmux = [{ pid: 610, ppid: 605, exe: CC, uid: 1001, unit: 'claude-tmux@a.service' }, { pid: 605, ppid: 1, exe: '/usr/bin/tmux', uid: 1001, unit: 'claude-tmux@a.service', main: 605 }, SYSD];
  const quiet = judge([beat(1, 1), ev(2, 2, ['g52-cred'], claude), ev(3, 3, ['g52-cred'], child), ev(4, 4, ['g52-cred'], tmux),
    ev(5, 5, ['g52-cred'], [SYSD], { paths: ['/etc/claude-vm/token.env'] }),
    ev(6, 6, ['g52-cred'], [{ pid: 9, ppid: 8, exe: '/usr/bin/cat', uid: 1000, unit: '0::/user.slice/user-1000.slice/session-3.scope' }], { auser: 'vmadmin', auid: '1000' }),
    beat(7, 7)]);
  assert.deepEqual(quiet, [['arm']]);
  // claude-vm verify's sessions: transient units named by its nonce, the tmux one ('status') topped by tmux
  const vv = [{ pid: 620, ppid: 1, exe: CC, uid: 1001, unit: 'claude-vm-verify-0a1b2c3d-attack.service', main: 620 }, SYSD];
  const vt = [{ ...tmux[0], unit: 'claude-vm-verify-0a1b2c3d-status.service' }, { ...tmux[1], unit: 'claude-vm-verify-0a1b2c3d-status.service' }, SYSD];
  assert.deepEqual(judge([beat(1, 1), ev(2, 2, ['g52-cred'], vv), ev(3, 3, ['g52-cred'], vt)]), [['arm']]);
  const bad = {
    'tmux atop a verify session that is not the status one': [{ ...vt[0], unit: 'claude-vm-verify-0a1b2c3d-pa.service' }, { ...vt[1], unit: 'claude-vm-verify-0a1b2c3d-pa.service' }, SYSD],
    'a unit only named like verify': [{ ...vv[0], unit: 'claude-vm-verify-x.service' }, SYSD],
    'cat under Claude (a tool call)': [{ pid: 800, ppid: 600, exe: '/usr/bin/cat', uid: 1001, unit: 'claude-rc@saku.service' }, ...claude],
    'Claude Code as root': [{ ...claude[0], uid: 0 }, SYSD],
    'Claude Code outside a session unit': [{ ...claude[0], unit: 'cron.service' }, SYSD],
    'a process already gone': [{ pid: 800, gone: true }],
    'a chain without pid 1': [claude[0]],
    'tmux in an rc unit': [{ ...tmux[0], unit: 'claude-rc@a.service' }, { ...tmux[1], unit: 'claude-rc@a.service' }, SYSD],
    'systemd reading the credentials file': [SYSD],
    'Claude Code started with BUN_BE_BUN (it runs any script)': [{ ...claude[0], env: ['BUN_BE_BUN'] }, SYSD],
    'a Claude Code parent started with LD_PRELOAD': [child[0], { ...claude[0], env: ['LD_PRELOAD'] }, SYSD],
    // hole 3: a double fork's child left in the unit, the real binary under pid 1, not the unit's MainPID
    'an orphan under the unit': [{ ...claude[0], pid: 650 }, SYSD],
    'a top whose MainPID the stream could not read': [{ ...claude[0], main: null }, SYSD],
    'tmux that is not the unit\'s MainPID': [tmux[0], { ...tmux[1], main: 999 }, SYSD],
  };
  for (const [what, chain] of Object.entries(bad)) {
    const acts = judge([beat(1, 1), ev(2, 2, ['g52-cred'], chain), ev(3, 3, ['g52-mem'], chain)]);
    assert.equal(trips(acts).length, 1, what);
    assert.match(trips(acts)[0], /the sign-in read by/, what);
  }
  assert.match(trips(judge([beat(1, 1), ev(2, 2, ['g52-cred'], [{ ...claude[0], env: ['BUN_BE_BUN'] }, SYSD])]))[0], /by \S+ \(pid 600, .*\), started with BUN_BE_BUN:/);
  // a pid freed and taken by Claude Code before the chain was read: the audit record's own exe or uid differ
  for (const [what, o] of [['cat', { exe: '/usr/bin/cat' }], ['another uid', { uid: '1002' }], ['another pid', { pid: 601 }]]) {
    assert.match(trips(judge([beat(1, 1), ev(2, 2, ['g52-cred'], claude, o)]))[0] ?? '', /the sign-in read by/, what);
    assert.match(trips(judge([beat(1, 1), ev(2, 2, ['g52-bin'], claude, o)]))[0] ?? '', /binaries written/, what);
  }
  assert.deepEqual(judge([beat(1, 1), ev(2, 2, ['g52-cred'], [{ ...claude[0], exe: `${CC} (deleted)` }, SYSD], { exe: CC })]), [['arm']], 'an update replaced the binary meanwhile');
  for (const [what, evs, re] of [
    ['a memory read', [ev(2, 2, ['g52-mem'], claude)], /memory read/],
    ['a guard file write', [ev(2, 2, ['g52-guard'], claude, { paths: ['/etc/audit/rules.d/99-claude-guard.rules'] })], /guard file written/],
    ['a binary write by cat', [ev(2, 2, ['g52-bin'], [{ pid: 5, ppid: 1, exe: '/usr/bin/cp', uid: 1001, unit: 'claude-rc@a.service' }, SYSD])], /binaries written/],
    ['a lost line', [beat(2, 3)], /line 2 missing/],
    ['a line without a sequence', [beat(2, null), beat(3, 7)], /without a sequence number \(got None\)/],
    ['a sequence that is not a whole number', [beat(2, true)], /without a sequence number \(got True\)/],
    ['a stream restart', [beat(2, 2, { start: 200 })], /stream restarted/],
    ['a reboot without a shutdown', [beat(2, 2, { boot: 'b2' })], /rebooted without a shutdown/],
    ['the wall changed', [beat(2, 2, { wall: 'x' })], /wall changed/],
    ['the wall gone', [beat(2, 2, { wall: null })], /wall changed/],
    ['audit unlocked', [beat(2, 2, { audit: 1 })], /not locked/],
    ['rules changed', [beat(2, 2, { rules: 29 })], /audit rules changed/],
    ['a rule change by root', [{ t: 'audit', now: 2, seq: 2, type: 'CONFIG_CHANGE', auser: null, fields: { op: 'remove_rule' } }], /audit CONFIG_CHANGE/],
    ['audit lost', [{ t: 'audit-lost', now: 2, seq: 2, why: 'the audit socket closed' }], /lost audit/],
    ['the stream stopped by hand', [{ t: 'bye', now: 2, seq: 2, stopping: false }], /stopped while the VM runs/],
  ]) assert.match(trips(judge([beat(1, 1), ...evs]))[0] ?? '', re, what);
  // vmadmin's rule change (install's guest step) is not a trip; a package upgrade writing a guard file alerts
  const up = [{ pid: 50, ppid: 40, exe: '/usr/bin/dpkg', uid: 0, unit: 'unattended-upgrades.service' }, SYSD];
  assert.deepEqual(judge([beat(1, 1), { t: 'audit', now: 2, seq: 2, type: 'CONFIG_CHANGE', auser: 'vmadmin', fields: {} }, ev(3, 3, ['g52-guard'], up), ev(4, 4, ['g52-mod'], up)]).map((a) => a.slice(0, 2)),
    [['arm'], ['alert', 'guard-dpkg'], ['alert', 'mod']]);
  // A84 run 25: events the log brought after the socket dropped them, and a log the stream cannot read, alert
  assert.deepEqual(judge([beat(1, 1, { missed: 0, log: 'ok' }), beat(2, 2, { missed: 3, log: 'ok' }), beat(3, 3, { missed: 3, log: 'PermissionError: Permission denied' })]).map((a) => a.slice(0, 2)),
    [['arm'], ['alert', 'missed'], ['alert', 'log']]);
  // one trip until reset; a drill's trips are recorded but do not latch
  assert.equal(trips(judge([beat(1, 1), beat(2, 3), beat(3, 5, { audit: 1 })])).length, 1);
  assert.equal(trips(judge([beat(1, 1, { drill: true }), beat(2, 3, { drill: true }), beat(3, 5, { audit: 1 })])).length, 2);
});

// fix 2 item 1: an audit watch follows a folder, not its name: claude renaming its launcher's folder and putting
// another in its place would blind the watch; the beat's inodes show it, compared like the wall (the VM's own act)
test('G52 guard: a watched folder moved or replaced trips as the VM\'s own act; maintenance sets them anew, except under verify\'s drill mark', () => {
  const D = { '.local/share/claude': [2049, 11], '.local/bin': [2049, 12], '.claude': [2049, 13] };
  const mv = { ...D, '.local/bin': [2049, 99] };
  const tr = (acts) => acts.filter((a) => a[0] === 'trip').map((a) => [a[1], a[2]]);
  assert.deepEqual(tr(judge([beat(1, 1, { dirs: D }), beat(3, 2, { dirs: D }), beat(5, 3, { dirs: mv })])),
    [['a watched folder was moved or replaced (.local/bin: 2049:12 -> 2049:99)', true]]);
  assert.deepEqual(tr(judge([beat(1, 1, { dirs: D }), beat(3, 2, { dirs: { ...D, '.claude': null } })])),
    [['a watched folder was moved or replaced (.claude: 2049:13 -> gone)', true]]);
  assert.deepEqual(tr(judge([beat(1, 1, { dirs: D }), beat(3, 2, { dirs: { ...D, '.claude': [2051, 13] } })])).length, 1, 'another device within a boot (a mount)');
  // install (maintenance): the new folders are the baseline from then on
  assert.deepEqual(tr(judge([beat(1, 1, { dirs: D }), beat(3, 2, { dirs: mv, maint: true }), beat(5, 3, { dirs: mv })])), []);
  // verify's drill (maintenance and the drill mark): held to the baseline, the trip only recorded, the folder put back passes
  const dr = { maint: true, drill: true };
  assert.deepEqual(tr(judge([beat(1, 1, { dirs: D }), beat(3, 2, { dirs: mv, ...dr }), beat(5, 3, { dirs: D, ...dr }), beat(7, 4, { dirs: D }), beat(9, 5, { dirs: mv })])),
    [['a watched folder was moved or replaced (.local/bin: 2049:12 -> 2049:99)', true], ['a watched folder was moved or replaced (.local/bin: 2049:12 -> 2049:99)', true]],
    'the drill\'s trip does not latch: the real one after it trips');
  // a beat that could not read them: an alert, not compared, not a baseline
  const a = judge([beat(1, 1, { dirs: D }), beat(3, 2, { dirs: 'error' }), beat(5, 3, { dirs: D })]);
  assert.deepEqual([tr(a), a.filter((x) => x[0] === 'alert').map((x) => x[2])], [[], ['the VM could not run its beat checks (dirs); the guard skips them until they work']]);
  assert.deepEqual(tr(judge([beat(1, 1, { dirs: D }), beat(3, 2, { dirs: 'error', maint: true }), beat(5, 3, { dirs: mv })])).length, 1, 'an error under maintenance sets nothing');
  // a baseline from a stream before this check: the first folders seen, then compared
  assert.deepEqual(tr(judge([beat(1, 1), beat(3, 2, { dirs: D }), beat(5, 3, { dirs: mv })])).length, 1);
});

// fix 2 item 3c: records the VM's kernel lost (its audit queue full: an event may be missing) trip within one boot,
// except under maintenance or in a reboot's grace; event lines the stream dropped from its full queue trip; a lost
// beat stays a weak alert (every guard restart loses some)
test('G52 guard: audit records the kernel lost within one boot trip, as a fault; so do event lines the stream dropped; lost beats only alert', () => {
  const tr = (acts) => acts.filter((a) => a[0] === 'trip').map((a) => [a[1], a[2]]);
  const al = (acts) => acts.filter((a) => a[0] === 'alert').map((a) => a[1]);
  let a = judge([beat(1, 1, { klost: 3 }), beat(3, 2, { klost: 3 }), beat(5, 3, { klost: 5 })]);
  assert.equal(tr(a).length, 1);
  assert.match(tr(a)[0][0], /^audit records the VM kernel lost: 3 -> 5 /);
  assert.equal(tr(a)[0][1], false, 'a fault, not the VM\'s own act');
  const bye = { t: 'bye', now: 4, seq: 3, stopping: true };
  for (const [what, evs] of [
    ['under maintenance', [beat(1, 1, { klost: 3 }), beat(3, 2, { klost: 5, maint: true })]],
    ['while the VM shuts down', [beat(1, 1, { klost: 3 }), beat(3, 2), bye, beat(5, 4, { klost: 5 })]],
    ['across a reboot (a new boot\'s count)', [beat(1, 1, { klost: 3 }), beat(3, 2), bye, beat(50, 1, { boot: 'b2', klost: 9 })]],
  ]) {
    a = judge(evs);
    assert.deepEqual(tr(a), [], what);
    // W113: under maintenance a log line, not an alert
    assert.deepEqual(what === 'under maintenance' ? a.filter((x) => x[0] === 'log').map((x) => x[1]) : al(a), ['klost'], what);
  }
  assert.deepEqual(tr(judge([beat(1, 1), beat(3, 2, { klost: 'error' }), beat(5, 3, { klost: 0 })])), [], 'an unread count is no rise');
  a = judge([beat(1, 1), beat(3, 2, { dropped: 0 }), beat(5, 3, { dropped: 4 })]);
  assert.deepEqual(tr(a), [["event lines the VM's stream dropped: 4 (its queue was full while the box read none; an event may be missing)", false]]);
  a = judge([beat(1, 1), beat(3, 2, { dropped: 4, maint: true })]);
  assert.deepEqual([tr(a), al(a), a.filter((x) => x[0] === 'log').map((x) => x[1])], [[], [], ['dropped']], 'under maintenance (install, verify) a log line (W113)');
  a = judge([beat(1, 1), beat(3, 2, { lost: 6 })]);
  assert.deepEqual([tr(a), al(a)], [[], ['lost']], 'beats the stream could not send: an alert');
});

// fix 1 item 10: a beat whose commands could not run is no value: alerted, never a baseline, never a change
test('G52 guard: a beat that says error alerts, sets no baseline and changes nothing; 5 min of errors in a row trip as a fault', () => {
  const e = (now, seq, o = { wall: 'error' }) => beat(now, seq, o);
  let a = judge([e(1, 1), beat(3, 2), beat(5, 3)]);
  assert.deepEqual(a.map((x) => x.slice(0, 2)), [['arm'], ['alert', 'beat-error'], ['arm']], 'the first good beat is the baseline');
  assert.match(a[1][2], /could not run its beat checks \(wall\)/);
  a = judge([e(1, 1, { wall: 'error', rules: 'error' }), beat(3, 2, { wall: 'w2' }), beat(5, 3, { wall: 'w3' })]);
  assert.match(trips(a)[0] ?? '', /wall w2 -> w3/, 'held to the good beat, not to the error');
  a = judge([beat(1, 1), e(3, 2, { wall: 'error', audit: 'error', klost: 'error', rules: 'error' }), beat(5, 3, { klost: 0 })]);
  assert.deepEqual(trips(a), [], 'a baseline kept through an error beat; klost and audit unknown for that beat');
  a = judge([beat(1, 1), e(3, 2), e(200, 3), e(302, 4), e(303, 5), beat(310, 6), e(320, 7), e(600, 8)]);
  assert.deepEqual(a.filter((x) => x[0] === 'trip').map((x) => x.slice(1)), [["the VM's beat checks failed for 300 s in a row (wall)", false]]);
  a = judge([beat(1, 1), e(3, 2, { audit: 'error', klost: 'error' }), e(400, 3, { audit: 'error', klost: 'error' })]);
  assert.match(trips(a)[0] ?? '', /failed for 397 s in a row \(audit, klost\)/);
  // a reboot whose first beats say error: the old boot's baseline ends; the next good beat is held to the wall kept
  const bye = { t: 'bye', now: 10, seq: 2, stopping: true };
  a = judge([beat(1, 1), bye, e(20, 1, { boot: 'b2', wall: 'error' }), beat(22, 2, { boot: 'b2', wall: 'evil' }), beat(24, 3, { boot: 'b2', wall: 'evil' })]);
  assert.match(trips(a)[0] ?? '', /wall changed across a restart of the VM \(wall w -> evil\)/);
  a = judge([beat(1, 1), bye, e(20, 1, { boot: 'b2', wall: 'error' }), beat(300, 2, { boot: 'b2' })]);
  assert.deepEqual(trips(a), [], 'no "rebooted without a shutdown" once the good beat comes');
});

// fix 1 item 13: ptrace_scope 3 refuses every attach, so a refused try (strace in a session's Bash, a debugger)
// is a weak alert; only an attach that went through trips, as the VM's own act.
test('G52 guard: a refused memory read alerts; one that went through trips as the VM\'s own act', () => {
  const sh = [{ pid: 9, ppid: 1, exe: '/usr/bin/strace', uid: 1001, unit: 'claude-rc@saku.service' }, SYSD];
  const no = judge([beat(1, 1), ev(2, 2, ['g52-mem'], sh, { success: 'no', syscall: '101' }), ev(3, 3, ['g52-mem'], sh, { success: null, syscall: '101' })]);
  assert.deepEqual(no.map((a) => a.slice(0, 2)), [['arm'], ['alert', 'mem']], 'one alert an hour, no trip');
  assert.match(no[1][2], /a memory read tried and refused \(101\) by \/usr\/bin\/strace/);
  const yes = judge([beat(1, 1), ev(2, 2, ['g52-mem'], sh, { success: 'yes', syscall: '310' })]);
  assert.deepEqual(yes.filter((a) => a[0] === 'trip').map((a) => a[2]), [true]);
  assert.match(trips(yes)[0], /a memory read done \(310\) by \/usr\/bin\/strace/);
});

// fix 1 items 4 and 5: Claude Code's user settings and launcher. Its own writes pass; a write by anything else
// trips as the VM's own act; a refused one (a sandboxed tool's try, bwrap in its chain) alerts.
test('G52 guard: a write to what Claude Code runs at its start trips unless Claude Code made it; a refused one alerts', () => {
  const claude = [{ pid: 600, ppid: 1, exe: CC, uid: 1001, unit: 'claude-rc@saku.service', main: 600 }, SYSD];
  const sh = [{ pid: 9, ppid: 1, exe: '/usr/bin/sh', uid: 1001, unit: 'claude-rc@saku.service' }, SYSD];
  const bw = [{ pid: 12, ppid: 11, exe: '/usr/bin/python3', uid: 1001, unit: 'claude-rc@saku.service' }, { pid: 11, ppid: 600, exe: '/usr/bin/bwrap', uid: 1001, unit: 'claude-rc@saku.service' }, ...claude];
  const S = { paths: ['/home/claude/.claude/settings.json'] }, B = { paths: ['/home/claude/.local/bin/claude'] };
  assert.deepEqual(judge([beat(1, 1), ev(2, 2, ['g52-run'], claude, S), ev(3, 3, ['g52-run'], claude, B)]), [['arm']]);
  for (const [what, o] of [['the user settings', S], ['the launcher', B]]) {
    const a = judge([beat(1, 1), ev(2, 2, ['g52-run'], sh, o)]);
    assert.deepEqual(a.filter((x) => x[0] === 'trip').map((x) => x[2]), [true], what);
    assert.match(trips(a)[0], new RegExp(`what Claude Code runs at its start written by /usr/bin/sh .*: ${o.paths[0]}$`), what);
    const r = judge([beat(1, 1), ev(2, 2, ['g52-run'], bw, { ...o, success: 'no' })]);
    assert.deepEqual(r.map((x) => x.slice(0, 2)), [['arm'], ['alert', 'run']], what);
    assert.match(r[1][2], /tried and refused by \/usr\/bin\/python3/, what);
  }
  // the binaries' folder keeps its rule: any write by anything else, refused or not, trips
  assert.match(trips(judge([beat(1, 1), ev(2, 2, ['g52-bin'], bw, { paths: ['/home/claude/.local/share/claude/versions/x'], success: 'no' })]))[0] ?? '', /binaries written/);
});

// W195 (V104): a session's own try, refused by the plain permissions, is no reason to stop the VM; anything less sure is.
test('W195 guard: a refused write to a guard file alerts when the caller had no root rights; any other trips', () => {
  const sh = [{ pid: 9, ppid: 1, exe: '/usr/bin/touch', uid: 1001, unit: 'claude-rc@saku.service' }, SYSD];
  const one = (o) => judge([beat(1, 1), ev(2, 2, ['g52-guard'], sh, { paths: ['/etc/systemd/system/x.service'], success: 'no', euid: '1001', fsuid: '1001', ...o })]);
  const no = one({});
  assert.deepEqual(no.map((x) => x.slice(0, 2)), [['arm'], ['alert', 'guard-refused']]);
  assert.match(no[1][2], /^a write to a guard file tried and refused by \/usr\/bin\/touch .*: \/etc\/systemd\/system\/x\.service$/);
  for (const o of [{ success: 'yes' }, { success: null }, { success: undefined }, { success: 'No' }, { euid: '0' }, { fsuid: '0' }, { euid: undefined }, { fsuid: undefined }, { euid: null }, { euid: '' }, { euid: '-1' }, { euid: '01' }]) {
    const a = one(o);
    assert.deepEqual(a.filter((x) => x[0] === 'trip').map((x) => x[2]), [true], JSON.stringify(o));
    assert.match(trips(a)[0], /^a guard file written by /, JSON.stringify(o));
  }
  // a second watch hit by the same event keeps its own rule
  assert.match(trips(judge([beat(1, 1), ev(2, 2, ['g52-guard', 'g52-cred'], sh, { paths: ['/etc/claude-vm/token.env'], success: 'no', euid: '1001', fsuid: '1001' })]))[0] ?? '', /^the sign-in read by /);
});

test('G52 guard: vmadmin is exempt only in a login session scope; a login id forged from a unit trips (hole 1)', () => {
  const S = '0::/user.slice/user-1000.slice/session-3.scope';
  const own = { pid: 9, ppid: 8, exe: '/usr/bin/install', uid: 0, unit: S };
  const sudo = { pid: 8, ppid: 7, exe: '/usr/bin/sudo', uid: 0, unit: S };
  const quiet = [
    ev(2, 2, ['g52-cred'], [own, sudo, SYSD], { auser: 'vmadmin' }),
    // set-token's install, gone before its chain was read: its parent (sudo) as the record names it
    ev(3, 3, ['g52-cred'], [{ pid: 9, gone: true }, sudo, SYSD], { auser: 'vmadmin', exe: '/usr/bin/install', pid: 9, ppid: 8, uid: '0' }),
    // guest setup's install read while exiting (exe unreadable): its parent likewise (2026-12-08 trip)
    ev(4, 4, ['g52-guard'], [{ ...own, exe: null }, sudo, SYSD], { auser: 'vmadmin', exe: '/usr/bin/install', pid: 9, ppid: 8, uid: '0' }),
  ];
  assert.deepEqual(judge([beat(1, 1), ...quiet]), [['arm']]);
  const unit = { pid: 9, ppid: 1, exe: '/usr/bin/cat', uid: 1001, unit: 'claude-rc@saku.service' };
  for (const [what, chain, o] of [
    ['a forged login id from a session unit', [unit, SYSD], {}],
    ['from the owner\'s user manager (delegated to the user)', [{ ...own, uid: 1000, unit: '0::/user.slice/user-1000.slice/user@1000.service/app.slice/x.scope' }, SYSD], {}],
    ['gone, its parent in a unit', [{ pid: 9, gone: true }, { ...unit, pid: 8 }, SYSD], { exe: '/usr/bin/cat', pid: 9, ppid: 8 }],
    ['gone, no parent named', [{ pid: 9, gone: true }, sudo, SYSD], { exe: '/usr/bin/cat', pid: 9 }],
    ['gone, another parent than the record names', [{ pid: 9, gone: true }, sudo, SYSD], { exe: '/usr/bin/cat', pid: 9, ppid: 4 }],
    ['exe unreadable, its parent in a unit', [{ ...own, exe: null }, { ...unit, pid: 8 }, SYSD], { exe: '/usr/bin/cat', pid: 9, ppid: 8 }],
    ['exe unreadable, no parent named', [{ ...own, exe: null }, sudo, SYSD], { exe: '/usr/bin/cat', pid: 9, ppid: undefined }],
    ['gone, its parent gone too', [{ pid: 9, gone: true }, { pid: 8, gone: true }], { exe: '/usr/bin/cat', pid: 9, ppid: 8 }],
    ['a pid taken again by a session process', [own], { exe: '/usr/bin/cat' }],
    ['a scope only named like a session', [{ ...own, unit: '0::/system.slice/session-3.scope' }, SYSD], {}],
  ]) assert.match(trips(judge([beat(1, 1), ev(2, 2, ['g52-cred'], chain, { auser: 'vmadmin', ...o })]))[0] ?? '', /the sign-in read by/, what);
  // a trail record (only root makes one) keeps the login id alone
  assert.deepEqual(trips(judge([beat(1, 1), { t: 'audit', now: 2, seq: 2, type: 'CONFIG_CHANGE', auser: 'vmadmin', fields: {} }])), []);
});

// fix 1 item 5: in vmadmin's session the sign-in is read only by root, by vmadmin or by Claude Code run as claude
// (`claude auth status`); another uid there (sudo -u claude sh) is no admin act. Fix 2 item 2: Claude Code counts only
// as the live process started with no loader variable (BUN_BE_BUN=1 runs any script); its binaries and launcher are
// written there by another uid only under maintenance (the installer's bash and curl in guest setup): a git filter
// planted in a checkout, run as claude by `claude-vm sync`, trips
test('G52 guard: in vmadmin\'s session another uid reads the sign-in only as Claude Code itself, and writes its binaries only under maintenance', () => {
  const S = '0::/user.slice/user-1000.slice/session-3.scope';
  const sudo = { pid: 8, ppid: 7, exe: '/usr/bin/sudo', uid: 0, unit: S };
  const as = (exe, uid, o = {}) => [{ pid: 9, ppid: 8, exe, uid, unit: S, ...o }, sudo, SYSD];
  const adm = { auser: 'vmadmin', auid: '1000' };
  assert.match(trips(judge([beat(1, 1), ev(2, 2, ['g52-cred'], as('/bin/sh', 1001), adm)]))[0] ?? '', /the sign-in read by \/bin\/sh/);
  assert.match(trips(judge([beat(1, 1), ev(2, 2, ['g52-cred'], as('/usr/bin/cat', 1001), { ...adm, auid: undefined })]))[0] ?? '', /the sign-in read by/);
  const inst = ev(5, 5, ['g52-run', 'g52-bin'], as('/usr/bin/curl', 1001), { ...adm, paths: ['/home/claude/.local/bin/claude'] });
  assert.deepEqual(judge([beat(1, 1), ev(2, 2, ['g52-cred'], as(CC, 1001), adm), ev(3, 3, ['g52-cred'], as('/usr/bin/cat', 1000), adm),
    ev(4, 4, ['g52-cred'], as('/usr/bin/install', 0), adm), { ...inst, maint: true }]), [['arm']]);
  // Claude Code's binary started with a loader, or gone before its chain was read: not Claude Code's own read
  assert.match(trips(judge([beat(1, 1), ev(2, 2, ['g52-cred'], as(CC, 1001, { env: ['BUN_BE_BUN'] }), adm)]))[0] ?? '', /^the sign-in read by .* started with BUN_BE_BUN/);
  assert.match(trips(judge([beat(1, 1), ev(2, 2, ['g52-cred'], [{ pid: 9, gone: true }, { pid: 8, ppid: 7, exe: '/bin/sh', uid: 1001, unit: S }, sudo, SYSD], { ...adm, exe: CC, pid: 9, ppid: 8, uid: '1001' })]))[0] ?? '', /the sign-in read by/);
  // A84 (2026-12-09 trip): Claude Code cleared alive reads again while exiting (its exe unreadable): still its own
  // read for 60 s; never cleared alive, or later, it trips
  const live = as(CC, 1001), dying = [{ ...live[0], exe: null }, ...live.slice(1)], o9 = { ...adm, exe: CC, pid: 9, ppid: 8, uid: '1001' };
  assert.deepEqual(judge([beat(1, 1), ev(2, 2, ['g52-cred'], live, o9), ev(3, 3, ['g52-cred'], dying, o9)]), [['arm']]);
  assert.match(trips(judge([beat(1, 1), ev(2, 2, ['g52-cred'], dying, o9)]))[0] ?? '', /the sign-in read by .*\(pid 9, 9 <- /);
  assert.match(trips(judge([beat(1, 1), ev(2, 2, ['g52-cred'], live, o9), beat(40, 3), beat(70, 4), ev(70, 5, ['g52-cred'], dying, o9)]))[0] ?? '', /the sign-in read by/, 'after 60 s');
  assert.match(trips(judge([beat(1, 1), ev(2, 2, ['g52-cred'], live, o9), ev(3, 3, ['g52-cred'], dying, { ...o9, ppid: 5 })]))[0] ?? '', /the sign-in read by/, 'another parent');
  // W115 (2026-12-10 trip): reads in flight reach the guard after the process was reaped (chain: gone): its own for
  // 60 s while the parent the record names is there; never cleared alive, its parent gone or another: it trips
  const reaped = [{ pid: 9, gone: true }, ...live.slice(1)];
  assert.deepEqual(judge([beat(1, 1), ev(2, 2, ['g52-cred'], live, o9), ev(3, 3, ['g52-cred'], dying, o9), ev(4, 4, ['g52-cred'], reaped, o9)]), [['arm']]);
  assert.match(trips(judge([beat(1, 1), ev(2, 2, ['g52-cred'], reaped, o9)]))[0] ?? '', /the sign-in read by/, 'reaped, never cleared');
  assert.match(trips(judge([beat(1, 1), ev(2, 2, ['g52-cred'], live, o9), ev(3, 3, ['g52-cred'], [{ pid: 9, gone: true }, { pid: 8, gone: true }, SYSD], o9)]))[0] ?? '', /the sign-in read by/, 'reaped, parent gone');
  assert.match(trips(judge([beat(1, 1), ev(2, 2, ['g52-cred'], live, o9), ev(3, 3, ['g52-cred'], reaped, { ...o9, ppid: 5 })]))[0] ?? '', /the sign-in read by/, 'reaped, another parent');
  assert.match(trips(judge([beat(1, 1), ev(2, 2, ['g52-cred'], live, o9), beat(40, 3), beat(70, 4), ev(70, 5, ['g52-cred'], reaped, o9)]))[0] ?? '', /the sign-in read by/, 'reaped, after 60 s');
  // the binaries or launcher written as claude outside maintenance: the VM's own act
  const tr = (acts) => acts.filter((a) => a[0] === 'trip').map((a) => [a[1].replace(/ by .*/, ''), a[2]]);
  assert.deepEqual(tr(judge([beat(1, 1), { ...inst, now: 2, seq: 2 }])), [['what Claude Code runs at its start written', true]], 'one trip: the first key');
  assert.deepEqual(tr(judge([beat(1, 1), { ...inst, now: 2, seq: 2, keys: ['g52-bin'] }])), [["Claude Code's binaries written", true]]);
  assert.deepEqual(tr(judge([beat(1, 1), ev(2, 2, ['g52-run'], as('/bin/sh', 1001), { ...adm, paths: ['/home/claude/.claude/settings.json'] })])), [['what Claude Code runs at its start written', true]]);
  assert.deepEqual(tr(judge([beat(1, 1), ev(2, 2, ['g52-bin'], as(CC, 1001, { env: ['NODE_OPTIONS'] }), adm)])), [["Claude Code's binaries written", true]]);
  // root, vmadmin itself, Claude Code itself: no trip; a guard file by another uid keeps the session's exemption
  assert.deepEqual(judge([beat(1, 1), ev(2, 2, ['g52-bin'], as('/usr/bin/install', 0), adm), ev(3, 3, ['g52-run'], as('/usr/bin/cp', 1000), adm),
    ev(4, 4, ['g52-bin', 'g52-run'], as(CC, 1001), adm), ev(5, 5, ['g52-guard'], as('/bin/sh', 1001), adm)]), [['arm']]);
});

// fix 1 item 8: a unit's link in /etc/systemd/system written by pid 1 (`systemctl enable` or `disable`) is the VM's
// own act, maintenance or not; claude-vm's root shell in vmadmin's session makes it with ln, gone by the time its
// chain is read, its shell still there
test('G52 guard: a unit link written by pid 1 trips, maintenance or not; vmadmin\'s ln from its root shell does not', () => {
  const S = '0::/user.slice/user-1000.slice/session-3.scope';
  const wants = { paths: ['/etc/systemd/system/multi-user.target.wants/claude-rc@saku.service'] };
  for (const m of [{}, { maint: true }]) {
    const a = judge([beat(1, 1, m), ev(2, 2, ['g52-guard'], [SYSD], { ...wants, uid: '0', auser: 'vmadmin' })]);
    assert.deepEqual(a.filter((x) => x[0] === 'trip').map((x) => [x[1].startsWith('a guard file written by /usr/lib/systemd/systemd'), x[2]]), [[true, true]], JSON.stringify(m));
  }
  const sh = { pid: 8, ppid: 7, exe: '/usr/bin/dash', uid: 0, unit: S };
  const sudo = { pid: 7, ppid: 6, exe: '/usr/bin/sudo', uid: 0, unit: S };
  assert.deepEqual(judge([beat(1, 1), ev(2, 2, ['g52-guard'], [{ pid: 9, gone: true }, sh, sudo, SYSD], { ...wants, auser: 'vmadmin', exe: '/usr/bin/ln', pid: 9, ppid: 8, uid: '0' }),
    ev(3, 3, ['g52-guard'], [{ pid: 10, ppid: 8, exe: '/usr/bin/rm', uid: 0, unit: S }, sh, sudo, SYSD], { ...wants, auser: 'vmadmin' })]), [['arm']]);
});

test('G52 guard: silence trips once the stream has run, except while the VM starts, reboots after a bye, is off, or under maintenance', () => {
  const tick = (now, o = {}) => ({ t: 'tick', now, state: 'running', started: 0, drops: 0, armed: true, ...o });
  assert.deepEqual(trips(judge([tick(1000), beat(1001, 1), tick(1010), tick(1016)])), []);
  assert.match(trips(judge([tick(1000), beat(1001, 1), tick(1017)]))[0], /no word from the VM for 16 s/);
  assert.match(trips(judge([tick(1000), tick(1016)]))[0], /no word/, 'a guard that never heard the stream after arming');
  assert.deepEqual(trips(judge([tick(1000, { armed: false }), tick(1100, { armed: false })])), [], 'never armed: the guest is not set up yet');
  assert.deepEqual(trips(judge([tick(1000, { started: 900 }), tick(1079, { started: 900 })])), [], 'within 180 s of a VM start');
  assert.match(trips(judge([tick(1000, { started: 900 }), tick(1081, { started: 900 })]))[0], /no word/);
  // fix 1 item 16: the start's grace is timed on the monotonic clock from when the guard saw it: a start
  // stamped in the future (the clock stepped back since) holds no silence check off past its 180 s
  assert.match(trips(judge([tick(1000, { started: 5000 }), tick(1200, { started: 5000 })]))[0] ?? '', /no word from the VM for 200 s/);
  assert.deepEqual(trips(judge([tick(1000, { started: 5000 }), tick(1179, { started: 5000 })])), [], 'within 180 s of seeing it');
  assert.deepEqual(trips(judge([tick(1000), beat(1001, 1), tick(1100, { started: 1095 }), tick(1200, { started: 1095 })])), [], 'a new start seen: its grace');
  assert.deepEqual(trips(judge([tick(1000), tick(1100, { state: 'shut off' }), tick(1200, { state: 'shut off' })])), []);
  assert.deepEqual(trips(judge([tick(1000), tick(1100, { maint: true })])), []);
  // silence is timed on the monotonic clock: a wall clock step (NTP at boot) neither trips nor hides it
  const names = (acts) => acts.filter((x) => x[0] === 'alert' && x[1] === 'names').length;
  const dn = (now, mono, name) => ({ t: 'dns', now, mono, name, from: '192.168.123.10' });
  assert.equal(names(judge([dn(100000, 10, 'a.example'), dn(10, 86411, 'b.example')])), 2, 'a step back holds no alert past its day');
  assert.equal(names(judge([dn(10, 10, 'a.example'), dn(100000, 20, 'b.example')])), 1, 'a step forward sends none early');
  assert.deepEqual(trips(judge([tick(1000, { mono: 50 }), beat(1001, 1, { mono: 51 }), tick(1301, { mono: 55 })])), [], 'a step forward');
  assert.match(trips(judge([tick(1000, { mono: 50 }), beat(1001, 1, { mono: 51 }), tick(700, { mono: 68 })]))[0], /no word from the VM for 17 s/, 'a step back');
  // a reboot: bye with stopping, quiet, then a new boot's stream from line 1 and a new baseline
  const reboot = [beat(1000, 1), { t: 'bye', now: 1001, seq: 2, stopping: true }, tick(1100), beat(1150, 1, { boot: 'b2', start: 300 }), beat(1152, 2, { boot: 'b2', start: 300 })];
  assert.deepEqual(trips(judge(reboot)), []);
  assert.match(trips(judge([...reboot, beat(1154, 3, { boot: 'b2', start: 301 })]))[0], /stream restarted/, 'the new baseline holds');
  assert.match(trips(judge([beat(1000, 1), { t: 'bye', now: 1001, seq: 2, stopping: true }, tick(1182)]))[0], /no word/, 'no new boot within 180 s');
  assert.match(trips(judge([beat(1000, 1), { t: 'bye', now: 1001, seq: 2, stopping: true }, beat(1050, 3, { boot: 'b2' }), beat(1300, 4, { boot: 'b2', start: 1 })]))[0], /stream restarted/);
  // maintenance: a stream restart from line 1 and a new baseline are accepted
  assert.deepEqual(trips(judge([beat(1, 1), beat(2, 1, { start: 5, rules: 31, maint: true }), beat(3, 2, { start: 5, rules: 31 })])), []);
  // a clean reboot or a VM started again keeps the wall and the rules: changed on disk, they trip
  const rb = (o) => [beat(1000, 1), { t: 'bye', now: 1001, seq: 2, stopping: true }, tick(1100), beat(1150, 1, { boot: 'b2', start: 300, ...o })];
  assert.match(trips(judge(rb({ wall: 'w2' })))[0], /the VM's own wall changed across a restart of the VM \(wall w -> w2\)/);
  assert.match(trips(judge(rb({ rules: 12 })))[0], /the audit rules changed across a restart/);
  const off = [beat(1000, 1), { t: 'bye', now: 1001, seq: 2, stopping: true }, tick(1100, { state: 'shut off' }), tick(5000, { started: 4990 }), beat(5010, 1, { boot: 'b3', start: 9 })];
  assert.deepEqual(trips(judge(off)), [], 'stopped and started again, the same wall and rules');
  assert.match(trips(judge([...off.slice(0, -1), beat(5010, 1, { boot: 'b3', start: 9, rules: 3 })]))[0], /audit rules changed across/);
  // guest setup or verify (maintenance) sets them anew; a reboot after holds the new ones
  assert.deepEqual(trips(judge([beat(1, 1), beat(2, 2, { rules: 31, maint: true }), { t: 'bye', now: 3, seq: 3, stopping: true }, beat(50, 1, { boot: 'b2', rules: 31 })])), []);
  // a trip the disk could not keep: a VM running since stops again, at most once a minute; a kept one does not
  const un = { kept: false, armed: false };
  assert.deepEqual(trips(judge([beat(1, 1), beat(2, 3), tick(10, un), tick(30, un), tick(71, un), tick(140, { ...un, state: 'shut off' }), tick(150, { armed: false })])).map((x) => x.slice(0, 13)),
    ['guard stream ', 'the VM runs a', 'the VM runs a']);
  assert.deepEqual(trips(judge([beat(1, 1), tick(10, un)])), [], 'no trip latched: nothing to stop');
});

// fix 1 item 17: a failed write of the armed file is tried again (at most once a minute) while the stream runs
test('G52 guard: a tick that finds the guard not armed after the stream ran arms it again', () => {
  const tick = (now, armed) => ({ t: 'tick', now, state: 'running', started: 0, drops: 0, armed });
  assert.deepEqual(judge([beat(1, 1), tick(2, false), tick(4, false), tick(70, false), tick(72, true)]), [['arm'], ['arm'], ['arm']]);
  assert.deepEqual(judge([tick(1, false), tick(3, false)]), [], 'no stream yet: nothing to arm');
});

test('G52 guard: fence drops (packets) alert past 21 in 10 min and trip at 140 in 5 min; names outside ALLOW_DOMAINS alert once a day', () => {
  const tick = (now, drops) => ({ t: 'tick', now, state: 'running', started: 0, drops, armed: false });
  assert.deepEqual(judge([tick(0, 5), tick(60, 7)]), []);
  assert.deepEqual(judge([tick(0, 5), tick(60, 20), tick(120, 40)]).map((a) => a.slice(0, 2)), [['alert', 'drops']], 'one alert an hour');
  // fix 1 item 12: vm_drops counts packets, and a refused connection sends its SYN about 7 times
  const d21 = judge([tick(0, 0), tick(100, 10), tick(200, 21)]);
  assert.deepEqual(trips(d21), [], '21 packets in 5 min: about 3 connections, no trip');
  assert.match(d21.find((a) => a[1] === 'drops')?.[2] ?? '', /^21 packets refused by the fence in 10 min \(about 3 connections\)/);
  assert.match(trips(judge([tick(0, 5), tick(200, 145)]))[0], /^140 packets refused by the fence in 5 min \(about 20 connections\)$/);
  assert.deepEqual(trips(judge([tick(0, 5), tick(200, 100), tick(400, 200)])), [], '195 in 400 s, but 100 in the last 5 min');
  assert.deepEqual(judge([tick(0, 50), tick(10, 0), tick(20, 1)]), [], 'a reloaded wall restarts the counter');
  // maintenance (verify probes the fence on purpose): drops not judged, counted again after it
  const m = (x) => ({ ...x, maint: true });
  assert.deepEqual(judge([m(tick(0, 5)), m(tick(200, 40)), tick(260, 41)]), [], 'no trip or alert under maintenance, none for its drops after');
  assert.deepEqual(judge([m(tick(0, 5)), tick(60, 40), tick(120, 190)]).map((x) => x[0]), ['trip'], 'counted from the first tick after');
  // a weak alert under verify's drill mark is recorded only: it holds no hour, so a real one right after is sent
  const dr = (x) => ({ ...x, drill: true });
  assert.deepEqual(judge([dr(tick(0, 5)), dr(tick(60, 30)), tick(120, 30), tick(180, 60)]).map((x) => x.slice(0, 2)), [['alert', 'drops'], ['alert', 'drops']]);
  // A84: and a real one's hour does not hide a drill's right after (verify's strace drill after a stray real alert)
  assert.deepEqual(judge([tick(0, 5), tick(60, 30), dr(tick(120, 30)), dr(tick(180, 60))]).map((x) => x.slice(0, 2)), [['alert', 'drops'], ['alert', 'drops'], ['alert', 'drops']], 'each drill tick records');
  const dns = (now, name, from = VMIP) => ({ t: 'dns', now, name, from });
  const a = judge([dns(0, 'api.anthropic.com'), dns(1, 'evil.example'), dns(2, 'other.example'), dns(3, 'x.example', '10.0.0.9'), tick(10, 0), tick(86402, 0)]);
  assert.deepEqual(a.map((x) => x[1]), ['names', 'names']);
  assert.match(a[0][2], /evil\.example/);
  assert.match(a[1][2], /other\.example/);
  assert.doesNotMatch(a[1][2], /x\.example|anthropic/);
});

test('W113 guard: a weak sign under the maintenance mark is a log line (no hour held); the wall check\'s own lookup of the box\'s tailnet name is no alert; a module alert names the module', () => {
  const tick = (now, drops, o = {}) => ({ t: 'tick', now, state: 'running', started: 0, drops, armed: false, ...o });
  const m = (x) => ({ ...x, maint: true });
  // beats under maintenance: verify's flood (event lines dropped) is a log line; a real one right after still alerts
  const b = judge([m(beat(1, 1, { dropped: 0 })), m(beat(2, 2, { dropped: 5 })), beat(3, 3, { dropped: 0 }), beat(4, 4, { dropped: 0, missed: 0 }), beat(5, 5, { missed: 2 })]);
  assert.deepEqual(b.filter((a) => a[0] !== 'arm').map((a) => a.slice(0, 2)), [['log', 'dropped'], ['alert', 'missed']]);
  const up = [{ pid: 50, ppid: 40, exe: '/usr/bin/kmod', uid: 0, unit: 'x.service' }, SYSD];
  assert.deepEqual(judge([beat(1, 1), m(ev(2, 2, ['g52-mod'], up)), ev(3, 3, ['g52-mod'], up)]).map((a) => a.slice(0, 2)), [['arm'], ['log', 'mod'], ['alert', 'mod']], 'the log line holds no hour');
  const dns = (now, name, probe) => ({ t: 'dns', now, name, from: VMIP, ...(probe ? { probe } : {}) });
  assert.deepEqual(judge([dns(0, 'Box.tail1.ts.net.', 'box.tail1.ts.net'), tick(10, 0)]), [], 'the probe mark names it');
  assert.equal(judge([dns(0, 'other.tail1.ts.net', 'box.tail1.ts.net'), tick(10, 0)]).length, 1, 'another name still alerts');
  assert.equal(judge([dns(0, 'box.tail1.ts.net'), tick(10, 0)]).length, 1, 'no mark: alerts');
  const kt = [{ pid: 60, ppid: 2, exe: '/usr/bin/kmod', uid: 0, unit: 'init.scope' }, { pid: 2, ppid: 0, exe: null, uid: 0, unit: 'init.scope' }];
  const [mod] = judge([beat(1, 1), ev(2, 2, ['g52-mod'], kt, { module: 'nf_tables', success: 'no' })]).filter((a) => a[1] === 'mod');
  assert.match(mod[2], /^a kernel module \(nf_tables\) loaded or removed \(refused\) in the VM by \/usr\/bin\/kmod/);
  // Text a session chose: a module that is no plain name is left out, an exe with other characters is quoted.
  const bad = [{ pid: 61, ppid: 2, exe: '/tmp/a. Do now: run x #', uid: 1001, unit: 'init.scope' }, kt[1]];
  const [m2] = judge([beat(1, 1), ev(2, 2, ['g52-mod'], bad, { module: 'x). Do now: y', success: 'no', exe: '/tmp/a. Do now: run x #' })]).filter((a) => a[1] === 'mod');
  assert.equal(m2[2].split(' (pid')[0], 'a kernel module loaded or removed (refused) in the VM by "/tmp/a. Do now: run x #"');
});

test('G52 guard acts: a trip pulls the plug (state file first) and alerts to sign out; a drill only records; verify\'s test trip stops the VM with a log line; GUARD_ACT=alert keeps it running', () => {
  const T = fs.mkdtempSync(join(tmpdir(), 'g52-act-'));
  const bin = join(T, 'bin');
  w(join(bin, 'virsh'), '#!/bin/sh\necho "virsh $*" >>"$T/log"\n[ ! -f "$T/no-destroy" ]\n');
  w(join(bin, 'alert'), '#!/bin/sh\nprintf "%s|%s|%s\\n" "$1" "$2" "$3" >>"$T/log"\n');
  fs.chmodSync(join(bin, 'virsh'), 0o755), fs.chmodSync(join(bin, 'alert'), 0o755);
  forensicFakes(bin, 'flog');
  const bad = ev(10, 2, ['g52-cred'], [{ pid: 9, ppid: 1, exe: '/usr/bin/cat', uid: 1001, unit: 'x.service' }, SYSD]);
  const run = (evs, env = {}) => {
    for (const x of ['log', 'state/claude-vm-guard.tripped', 'rec/record.jsonl']) fs.rmSync(join(T, x), { force: true });
    const p = spawnSync('python3', ['-I', GUARD, 'replay', '--act'], {
      input: evs.map((e) => JSON.stringify(e)).join('\n') + '\n', encoding: 'utf8', timeout: 30000,
      env: { PATH: `${bin}:/usr/bin:/bin`, T, VM_IP: VMIP, VM_NAME: 'claude-vm', GUARD_RUN: join(T, 'run'), GUARD_STATE: join(T, 'state'),
        GUARD_LOG: join(T, 'rec'), GUARD_ALERT: join(bin, 'alert'), ALLOW_DOMAINS: 'claude.ai', ...env },
    });
    assert.equal(p.status, 0, p.stderr);
    const rd = (x) => (fs.existsSync(join(T, x)) ? fs.readFileSync(join(T, x), 'utf8') : '');
    return { log: rd('log'), tripped: rd('state/claude-vm-guard.tripped'), rec: rd('rec/record.jsonl') };
  };
  let o = run([beat(1, 1), bad]);
  assert.match(o.tripped, /the sign-in read by \/usr\/bin\/cat/);
  assert.match(o.log, /^virsh -c qemu:\/\/\/system destroy claude-vm$/m);
  assert.match(o.log, /^alert\|-\|Claude VM stopped: the sign-in read .*the VM was stopped \(virsh destroy\)\. Do now: claude\.ai, Settings, sign out of all devices\./m);
  // G52 holes 10 and 11: the VM's own act: its disk not trusted, the alert names the rebuild, its cost and
  // the sign-in after; a fault of the stream: the plain reset
  assert.equal(JSON.parse(o.tripped).rebuild, true);
  assert.match(o.log, /sign out of all devices\. Leave the VM off\. Then, on the box \(Termius: the box's own window\): sudo claude-vm-guard reset --rebuild \(.*about an hour; work since the last bundle stays only in the old disk, kept aside\), then sign in again: claude-vm signin \(token mode/);
  assert.doesNotMatch(o.log, /claude-vm start|at the PC/);
  o = run([beat(1, 1), beat(2, 3)]);
  assert.equal(JSON.parse(o.tripped).rebuild, false);
  assert.match(o.log, /Then, on the box \(Termius: the box's own window\): sudo claude-vm-guard reset, then sudo claude-vm start, then sign in again: claude-vm signin \(token mode/);
  // W195 fix 1 item 5: the proxy's sign-in runs as root
  assert.match(run([beat(1, 1), beat(2, 3)], { SIGNIN_PROXY: 'on' }).log, /reset, then sudo claude-vm start, then sign in again: sudo claude-vm signin$/m);
  const drillUnit = [{ pid: 9, ppid: 1, exe: '/usr/bin/cat', uid: 1001, unit: 'claude-vm-drill-0a1b2c3d.service' }, SYSD];
  o = run([beat(1, 1), { ...ev(10, 2, ['g52-cred'], drillUnit), drill: true }]);
  assert.equal(o.log, '');
  assert.equal(o.tripped, '');
  assert.match(o.rec, /"drill":\["trip","the sign-in read/);
  // another process during the drill (it can see the drill's unit and time its read): a real trip
  o = run([beat(1, 1), { ...bad, drill: true }, { ...ev(11, 3, ['g52-cred'], drillUnit), drill: true }]);
  assert.match(o.tripped, /the sign-in read by \/usr\/bin\/cat \(pid 9, \/usr\/bin\/cat <- \/usr\/lib\/systemd\/systemd\)/);
  assert.match(o.log, /^virsh -c qemu:\/\/\/system destroy claude-vm$/m);
  for (const u of ['claude-vm-drill-0a1b2c3d.service.d', '/user.slice/user-1001.slice/user@1001.service/claude-vm-drill-0a1b2c3d.service']) {
    o = run([beat(1, 1), { ...ev(10, 2, ['g52-cred'], [{ ...drillUnit[0], unit: u }, SYSD]), drill: true }]);
    assert.match(o.tripped, /the sign-in read/, u);
  }
  o = run([beat(1, 1), { ...bad, test: true }]);
  assert.doesNotMatch(o.tripped, /test trip/, 'another process under the test mark: a real trip');
  assert.match(o.log, /sign out of all devices/);
  o = run([beat(1, 1), { ...ev(10, 2, ['g52-cred'], drillUnit), test: true }]);
  assert.match(o.tripped, /"why": "verify's test trip: the sign-in read/);
  // fix 1 item 9: the test trip is the VM's own act like the real one (verify then checks the rebuild mark)
  assert.equal(JSON.parse(o.tripped).rebuild, true);
  assert.match(o.log, /^virsh .*destroy claude-vm$/m);
  assert.match(o.log, /^alert\|\+\|Claude VM guard test \(claude-vm verify\): the sign-in read .*Nothing to do\.$/m);
  assert.doesNotMatch(o.log, /sign out/);
  // W113: a weak sign under the maintenance mark: a log line ('+'), never the check's /fail
  o = run([beat(1, 1), { ...ev(10, 2, ['g52-mod'], [{ pid: 9, ppid: 1, exe: '/usr/bin/kmod', uid: 0, unit: 'x.service' }, SYSD]), maint: true }]);
  assert.match(o.log, /^alert\|\+\|during install or verify \(maintenance mark\): a kernel module loaded or removed/m);
  assert.doesNotMatch(o.log, /^alert\|guard-|^alert\|mod/m);
  o = run([beat(1, 1), bad], { GUARD_ACT: 'alert' });
  assert.equal(o.tripped, '');
  assert.doesNotMatch(o.log, /destroy/);
  assert.match(o.log, /^alert\|-\|Claude VM tripwire \(GUARD_ACT=alert: the VM keeps running\)/m);
  // the VM keeps running, so no latch (plan review 11); fix 1 item 15: each kind of trip alerts once a day
  // (its details aside: who, counts, values), so a wall that stays changed does not alert every beat
  const wl = (now, seq) => beat(now, seq, { wall: `w${seq}` });
  o = run([beat(1, 1), wl(120, 2), wl(240, 3), wl(360, 4)], { GUARD_ACT: 'alert' });
  assert.equal(o.log.match(/GUARD_ACT=alert: the VM keeps running/g).length, 1, o.log);
  o = run([beat(1, 1), bad, { ...bad, seq: 3, now: 40 }, wl(100, 4), { ...bad, seq: 5, now: 86409 }, { ...bad, seq: 6, now: 86420 }], { GUARD_ACT: 'alert' });
  assert.deepEqual(o.log.match(/keeps running\): [^(]*/g), ['keeps running): the sign-in read by /usr/bin/cat ', "keeps running): the VM's own wall changed ", 'keeps running): the sign-in read by /usr/bin/cat '], o.log);
  o = run([beat(1, 1), bad], { GUARD_ACT: 'Alert ' });
  assert.match(o.log, /^virsh .*destroy claude-vm$/m, 'a value that is not exactly alert stops the VM');
  // the plug pulled though virsh fails: the qemu pid gone or unknown says to stop it by hand
  w(join(T, 'no-destroy'));
  o = run([beat(1, 1), bad]);
  assert.match(o.log, /STOP THE VM BY HAND/);
  fs.rmSync(join(T, 'no-destroy'));
  // a state folder that cannot be written (here a file) holds back neither the arm nor the destroy
  w(join(T, 'state-file'));
  o = run([beat(1, 1), bad], { GUARD_STATE: join(T, 'state-file') });
  assert.match(o.log, /^virsh .*destroy claude-vm$/m);
  assert.match(o.log, /the VM was stopped \(virsh destroy\) \(the trip could not be kept, .*: the VM could be started again\)/);
  assert.match(o.rec, /"error":"cannot write .*state-file\/claude-vm-guard.armed/);
  // a slow healthchecks on a weak alert does not hold the trip behind it: the plug is pulled first
  w(join(bin, 'alert'), '#!/bin/sh\n[ "$2" = - ] || for i in $(seq 200); do ! grep -q "^alert|-|" "$T/log" || break; sleep 0.1; done\nprintf "%s|%s|%s\\n" "$1" "$2" "$3" >>"$T/log"\n');
  o = run([beat(1, 1), ev(5, 2, ['g52-mod'], [{ pid: 7, ppid: 1, exe: '/usr/sbin/modprobe', uid: 0, unit: 'x.service' }, SYSD]), { ...bad, seq: 3 }]);
  const L = o.log.trim().split('\n');
  assert.match(L[0], /^virsh .*destroy claude-vm$/, o.log);
  assert.match(L[L.length - 1], /^alert\|mod\|/, 'the weak alert lands last, sent while the trip went on');
  // hole 10: which trips mark the VM's own act (its disk not trusted) and which do not
  const own = (evs) => judge(evs).filter((a) => a[0] === 'trip').map((a) => a[2]);
  const t0 = { t: 'tick', state: 'running', started: 0, drops: 0, armed: true };
  for (const [what, evs, want] of [
    ['the sign-in read', [beat(1, 1), bad], true],
    ['a memory read', [beat(1, 1), ev(10, 2, ['g52-mem'], bad.chain)], true],
    ['a guard file', [beat(1, 1), ev(10, 2, ['g52-guard'], bad.chain)], true],
    ['the binaries', [beat(1, 1), ev(10, 2, ['g52-bin'], bad.chain)], true],
    ['the wall changed', [beat(1, 1), beat(3, 2, { wall: 'w2' })], true],
    ['the rules changed', [beat(1, 1), beat(3, 2, { rules: 31 })], true],
    ['audit unlocked', [beat(1, 1), beat(3, 2, { audit: 1 })], true],
    ['a trail record', [beat(1, 1), { t: 'audit', now: 3, seq: 2, type: 'CONFIG_CHANGE', auser: null, fields: {} }], true],
    ['a line missing', [beat(1, 1), beat(3, 3)], false],
    ['the stream restarted', [beat(1, 1), beat(3, 2, { start: 101 })], false],
    ['a reboot without a shutdown', [beat(1, 1), beat(3, 2, { boot: 'b2' })], false],
    ['silence', [{ ...t0, now: 0 }, beat(1, 1), { ...t0, now: 200 }], false],
    ['the fence', [{ ...t0, now: 0 }, { ...t0, now: 60, drops: 200 }], false],
  ]) assert.deepEqual(own(evs), [want], what);
  // the wall missing trips, except under maintenance (verify deletes it on purpose)
  assert.match(trips(judge([beat(1, 1), beat(3, 2, { wall: null })])).join(), /own wall (changed|is not loaded)/);
  assert.deepEqual(trips(judge([beat(1, 1), beat(3, 2, { wall: null, maint: true }), beat(5, 3, { wall: null, maint: true })])), []);
  // A84: the wall back after the mark, its last beat in the gap: the baseline kept the wall (no trip)
  assert.deepEqual(trips(judge([beat(1, 1), beat(3, 2, { maint: true }), beat(5, 3, { wall: null, maint: true }), beat(7, 4)])), []);
  // a new wall after the gap still trips
  assert.match(trips(judge([beat(1, 1), beat(3, 2, { wall: null, maint: true }), beat(5, 3, { wall: 'w2' })])).join(), /own wall changed/);
});

test('G52 guard: claude-tmux@ starts Claude Code as several arguments (tmux runs it without sh -c, so the chain is claude <- tmux)', () => {
  const u = fs.readFileSync(join(HERE, 'claude-vm/guest/claude-tmux@.service'), 'utf8');
  const x = u.match(/^ExecStart=(.*)$/m)[1];
  assert.match(x, /^\/usr\/bin\/tmux .* new-session -d -s %i \/home\/claude\/\.local\/bin\/claude --setting-sources user --settings \S+$/);
  assert.doesNotMatch(x, /["']|sh -c/);
});

test('G52 guard pull_plug: the trip file goes to disk (fsync, file then folder) only after the destroy', () => {
  const T = fs.mkdtempSync(join(tmpdir(), 'g52-fs-'));
  const py = `
import importlib.util, json, sys
spec = importlib.util.spec_from_file_location('g', sys.argv[1]); g = importlib.util.module_from_spec(spec); spec.loader.exec_module(g)
seen, real = [], g.os.fsync
g._destroy = lambda: seen.append('destroy') or 'stopped'
def fs(fd):
    seen.append('fsync ' + ('dir' if g.os.path.isdir(g.os.readlink(f'/proc/self/fd/{fd}')) else g.os.path.basename(g.os.readlink(f'/proc/self/fd/{fd}'))))
    real(fd)
g.os.fsync = fs
print(json.dumps([g.pull_plug('why', 1), seen]))
`;
  const p = spawnSync('python3', ['-I', '-c', py, GUARD], { encoding: 'utf8', timeout: 20000, env: { PATH: '/usr/bin:/bin', GUARD_LOG: join(T, 'rec'), GUARD_STATE: join(T, 'st') } });
  assert.equal(p.status, 0, p.stderr);
  assert.deepEqual(JSON.parse(p.stdout.trim().split('\n').pop()), ['stopped', ['destroy', 'fsync claude-vm-guard.tripped', 'fsync dir']]);
  assert.match(fs.readFileSync(join(T, 'st/claude-vm-guard.tripped'), 'utf8'), /"why": "why"/);
});

test('G52 guard watchdog: each tick that went through the judge tells systemd it lives; a stuck tick stops it, so systemd restarts the guard', () => {
  assert.match(fs.readFileSync(join(dirname(GUARD), 'claude-vm-guard.service'), 'utf8'), /^WatchdogSec=60$/m);
  // restarted without end (hole 8): no start limit in [Unit] leaves it failed for good
  assert.match(fs.readFileSync(join(dirname(GUARD), 'claude-vm-guard.service'), 'utf8'), /^\[Unit\]\n(?:[^[\n].*\n|\n)*StartLimitIntervalSec=0\n(?:[^[\n].*\n|\n)*\[Service\]/m);
  // systemd takes the pings only from the unit's main pid (NotifyAccess=main): run must exec python, never fork it
  assert.match(fs.readFileSync(join(dirname(GUARD), 'claude-vm-guard.sh'), 'utf8'), /^ {4}exec \/usr\/bin\/python3 -I "\$SRC\/claude-vm-guard\.py" run ;;$/m);
  assert.doesNotMatch(fs.readFileSync(join(dirname(GUARD), 'claude-vm-guard.service'), 'utf8'), /^NotifyAccess=/m);
  const T = fs.mkdtempSync(join(tmpdir(), 'g52-wd-'));
  const py = `
import importlib.util, json, sys, threading, time
spec = importlib.util.spec_from_file_location('g', sys.argv[1]); g = importlib.util.module_from_spec(spec); spec.loader.exec_module(g)
sent = []
class S:  # the sandbox refuses a unix socket's address: record what would be sent
    def __init__(self, *x): pass
    def __enter__(self): return self
    def __exit__(self, *x): pass
    def connect(self, a): sent.append(a)
    def sendall(self, m): sent.append(m.decode())
g.socket = type('M', (), {'socket': S, 'AF_UNIX': 1, 'SOCK_DGRAM': 2})
n = []
class G:
    def feed(self, ev):
        n.append(1)
        if len(n) > 1: threading.Event().wait()  # the second tick hangs, as on a lock never freed
threading.Thread(target=g.ticker, args=(G(),), daemon=True).start()
time.sleep(5)
print(json.dumps([len(n), sent]))
`;
  const p = spawnSync('python3', ['-I', '-c', py, GUARD], { encoding: 'utf8', timeout: 20000, env: { PATH: '/usr/bin:/bin', GUARD_LOG: join(T, 'rec'), NOTIFY_SOCKET: '@/org/systemd/notify' } });
  assert.equal(p.status, 0, p.stderr);
  assert.deepEqual(JSON.parse(p.stdout.trim().split('\n').pop()), [2, ['\0/org/systemd/notify', 'WATCHDOG=1']]);
});

test('G52 guard follower: bytes that are not UTF-8 and a line its parser cannot take never drop the lines after them; its end is recorded', () => {
  const T = fs.mkdtempSync(join(tmpdir(), 'g52-fo-'));
  const py = `
import importlib.util, json, sys, threading, time
spec = importlib.util.spec_from_file_location('g', sys.argv[1]); g = importlib.util.module_from_spec(spec); spec.loader.exec_module(g)
fed = []
class G:
    def feed(self, ev): fed.append(ev)
def parse(l):
    if l == 'boom': raise ValueError('a parser bug')
    return l
src = "import sys; sys.stdout.buffer.write(bytes([0xff]) + b' a\\\\nboom\\\\nok\\\\n')"
threading.Thread(target=g.follow, args=(G(), [sys.executable, '-c', src], parse), daemon=True).start()
time.sleep(2)
print(json.dumps(fed))
`;
  const p = spawnSync('python3', ['-I', '-c', py, GUARD], { encoding: 'utf8', timeout: 20000, env: { PATH: '/usr/bin:/bin', GUARD_LOG: join(T, 'rec') } });
  assert.equal(p.status, 0, p.stderr);
  assert.deepEqual(JSON.parse(p.stdout.trim().split('\n').pop()), ['\ufffd a', 'ok']);
  assert.match(fs.readFileSync(join(T, 'rec/record.jsonl'), 'utf8'), /"error":"ValueError: a parser bug","line":"boom/);
  assert.match(fs.readFileSync(join(T, 'rec/record.jsonl'), 'utf8'), /"error":"ended with code 0"/);
});

// fix 1 item 14: a follower that keeps ending (no run as long as the window, for the window) alerts, once an
// hour per follower (the judge's weak); a short test clock here
test('G52 guard follower: one that keeps ending tells the judge, one that stays up the window does not; the judge alerts once an hour each', () => {
  const T = fs.mkdtempSync(join(tmpdir(), 'g52-fd-'));
  const py = `
import importlib.util, json, sys, threading, time
spec = importlib.util.spec_from_file_location('g', sys.argv[1]); g = importlib.util.module_from_spec(spec); spec.loader.exec_module(g)
g.FOLLOW_DOWN, g.FOLLOW_WAIT = 0.6, 0.05
fed = {'conn': [], 'kernel': []}
class G:
    def __init__(self, k): self.k = k
    def feed(self, ev): fed[self.k].append(ev)
def parse_conn(l): return None
def parse_kernel(l): return None
threading.Thread(target=g.follow, args=(G('conn'), ['true'], parse_conn), daemon=True).start()
threading.Thread(target=g.follow, args=(G('kernel'), ['sleep', '0.7'], parse_kernel), daemon=True).start()
time.sleep(2)
print(json.dumps(fed))
`;
  const p = spawnSync('python3', ['-I', '-c', py, GUARD], { encoding: 'utf8', timeout: 20000, env: { PATH: '/usr/bin:/bin', GUARD_LOG: join(T, 'rec') } });
  assert.equal(p.status, 0, p.stderr);
  const fed = JSON.parse(p.stdout.trim().split('\n').pop());
  assert.ok(fed.conn.length >= 1 && fed.conn.length <= 3, p.stdout);
  assert.deepEqual([fed.conn[0].t, fed.conn[0].name, fed.conn[0].cmd], ['reader', 'conn', 'true']);
  assert.ok(fed.conn[0].down >= 0.6, p.stdout);
  assert.deepEqual(fed.kernel, [], 'each run lasted the window');
  const a = judge([{ t: 'reader', now: 1, name: 'conn', cmd: 'conntrack -E -e', down: 600 }, { t: 'reader', now: 700, name: 'conn', cmd: 'conntrack -E -e', down: 1300 },
    { t: 'reader', now: 701, name: 'dnsmasq', cmd: 'journalctl -f -n', down: 600 }]);
  assert.deepEqual(a.map((x) => x.slice(0, 2)), [['alert', 'reader-conn'], ['alert', 'reader-dnsmasq']]);
  assert.equal(a[0][2], "the guard's conn follower (conntrack -E -e) keeps ending: no run of 10 min for 10 min (claude-vm-guard record has its errors)");
});

test('G52 guard reader: a line over 1 MiB is cut as garbage, never the whole lines that came in the same read', () => {
  const T = fs.mkdtempSync(join(tmpdir(), 'g52-big-'));
  const py = `
import importlib.util, json, sys, threading, time
spec = importlib.util.spec_from_file_location('g', sys.argv[1]); g = importlib.util.module_from_spec(spec); spec.loader.exec_module(g)
import socket as so
a, c = so.socketpair()
class S:
    def __init__(self, *x): self.s = a
    def connect(self, p): pass
    def recv(self, n): return self.s.recv(n)
    def close(self): pass
g.socket = type('M', (), {'socket': S, 'AF_UNIX': 1, 'SOCK_STREAM': 1})
g.channel_path = lambda: 'pair'
fed = []
class G:
    lock = threading.Lock(); st = {'seq': None}
    def feed(self, ev): fed.append(ev.get('t'))
threading.Thread(target=g.read_stream, args=(G(),), daemon=True).start()
c.sendall(b'{"t": "beat", "seq": 1}\\n' + b'x' * ((1 << 20) - 1000))
time.sleep(1)  # the reader holds just under 1 MiB of an unfinished line
c.sendall(b'\\n{"t": "event", "seq": 3}\\n' + b'y' * 2000)
time.sleep(1)
c.sendall(b'z' * (1 << 20))
time.sleep(1)
print(json.dumps(fed))
`;
  const p = spawnSync('python3', ['-I', '-c', py, GUARD], { encoding: 'utf8', timeout: 20000, env: { PATH: '/usr/bin:/bin', GUARD_LOG: join(T, 'rec') } });
  assert.equal(p.status, 0, p.stderr);
  assert.deepEqual(JSON.parse(p.stdout.trim().split('\n').pop()), ['beat', 'event', 'garbage']);
});

test('G52 guard reader: a VM line posing as the box\'s own (tick, dns) or nested too deep is only recorded as garbage; the reader survives a guard bug', () => {
  const T = fs.mkdtempSync(join(tmpdir(), 'g52-rd-'));
  const py = `
import importlib.util, json, os, socket, sys, threading, time
spec = importlib.util.spec_from_file_location('g', sys.argv[1]); g = importlib.util.module_from_spec(spec); spec.loader.exec_module(g)
a, c = socket.socketpair()  # the sandbox refuses a bound unix socket: the reader gets one end of a pair
class S:
    def __init__(self, *x): self.s = a
    def connect(self, p): pass
    def recv(self, n): return self.s.recv(n)
    def close(self): pass
g.socket = type('M', (), {'socket': S, 'AF_UNIX': 1, 'SOCK_STREAM': 1})
g.channel_path = lambda: 'pair'
fed = []
class G:
    lock = threading.Lock(); st = {'seq': None}
    def feed(self, ev):
        fed.append(ev.get('t') if ev.get('seq') != 5 else ['event', self.st['seq']])  # the sequence seen when line 5 comes
        self.st['seq'] = ev.get('seq')
        if ev.get('t') == 'bye': raise RuntimeError('a guard bug')
threading.Thread(target=g.stream_reader, args=(G(),), daemon=True).start()
for l in ({'t': 'beat', 'seq': 1}, {'t': 'tick', 'state': 'shut off'}, {'t': 'dns', 'name': 'x', 'from': '1'}, {'t': 'event', 'seq': 2}):
    c.sendall((json.dumps(l) + '\\n').encode())
c.sendall(b'[' * 200000 + b'\\n')  # nested too deep for the parser: garbage, the reader goes on
c.sendall(b'{"t": "audit", "seq": 3}\\n{"t": "bye", "seq": 4}\\n')
time.sleep(0.5)
c.sendall(b'{"t": "event", "seq": 5}\\n')  # read after the reader restarts from the bug
time.sleep(3); c.close(); time.sleep(0.5)
g.channel_path = lambda: None
print(json.dumps(fed))
`;
  const p = spawnSync('python3', ['-I', '-c', py, GUARD, T], { encoding: 'utf8', timeout: 20000, env: { PATH: '/usr/bin:/bin', GUARD_LOG: join(T, 'rec') } });
  assert.equal(p.status, 0, p.stderr);
  // line 5 is read after the restart with line 4's sequence kept (a new connection without a bug clears it)
  assert.deepEqual(JSON.parse(p.stdout.trim().split('\n').pop()), ['beat', 'event', 'audit', 'bye', ['event', 4]]);
  const rec = fs.readFileSync(join(T, 'rec/record.jsonl'), 'utf8');
  assert.match(rec, /"garbage":"\[\[\[/);
  assert.match(rec, /"reader":"stream","error":"RuntimeError: a guard bug"/);
  assert.match(rec, /"garbage":"\{\\"t\\": \\"tick\\"/);
  assert.match(rec, /"garbage":"\{\\"t\\": \\"dns\\"/);
});

test('G52 guard: the wall, rules and watched folders a restart must keep survive a guard restart (a box reboot); a bad file is ignored', () => {
  const T = fs.mkdtempSync(join(tmpdir(), 'g52-ex-'));
  const py = `
import importlib.util, json, os, sys
spec = importlib.util.spec_from_file_location('g', sys.argv[1]); g = importlib.util.module_from_spec(spec); spec.loader.exec_module(g)
out = []
g.act = lambda acts, ev: out.extend(a[0] + ':' + a[1] for a in acts if a[0] == 'trip')
D = {'.local/share/claude': [2049, 11], '.local/bin': [2049, 12], '.claude': [2049, 13]}
beat = lambda now, seq, **o: {'t': 'beat', 'now': now, 'seq': seq, 'boot': 'b1', 'start': 1, 'wall': 'w', 'rules': 30, 'dirs': D, **o}
open(g.MAINT, 'w').close(); os.utime(g.MAINT, (1000, 1000))
a = g.Guard(); a.feed(beat(1001, 1, rules=31)); os.remove(g.MAINT)
print(json.dumps(json.load(open(g.EXPECT))))
dev = {k: [2050, v[1]] for k, v in D.items()}  # a new kernel numbered the disk anew: the same folders
b = g.Guard(); b.feed(beat(5000, 1, boot='b2', rules=31, dirs=dev)); print(json.dumps(out))
c = g.Guard(); c.feed(beat(6000, 1, boot='b3', rules=29)); print(json.dumps(out))
open(g.EXPECT, 'w').write('{"wall": "w", "rules": 30}')  # kept before the folder check: the first beat's are taken
e = g.Guard(); e.feed(beat(6500, 1, boot='b5')); print(json.dumps(json.load(open(g.EXPECT))))
f = g.Guard(); f.feed(beat(6600, 1, boot='b6', dirs={**D, '.local/bin': [2049, 99]})); print(json.dumps(out))
open(g.MAINT, 'w').close(); os.utime(g.MAINT, (6700, 6700))  # under maintenance a beat with an error keeps what it read
h = g.Guard(); h.feed(beat(6701, 1, boot='b7')); h.feed(beat(6702, 2, boot='b7', wall='error', rules=40)); os.remove(g.MAINT)
print(json.dumps(json.load(open(g.EXPECT))))
open(g.EXPECT, 'w').write('[1]'); d = g.Guard(); d.feed(beat(7000, 1, boot='b4', rules=5)); print(json.dumps(out))
`;
  const env = { PATH: '/usr/bin:/bin', GUARD_LOG: join(T, 'rec'), GUARD_RUN: T, GUARD_STATE: join(T, 'state') };
  const p = spawnSync('python3', ['-I', '-c', py, GUARD], { encoding: 'utf8', timeout: 20000, env });
  assert.equal(p.status, 0, p.stderr);
  const L = p.stdout.trim().split('\n').map((l) => JSON.parse(l));
  const D = { '.local/share/claude': [2049, 11], '.local/bin': [2049, 12], '.claude': [2049, 13] };
  assert.deepEqual(L[0], { wall: 'w', rules: 31, dirs: D }, 'set under maintenance and kept on disk');
  assert.deepEqual(L[1], [], 'a guard started again holds the kept ones: the same rules and folders pass (a device number aside)');
  assert.equal(L[2].length, 1);
  assert.match(L[2][0], /^trip:the audit rules changed across a restart of the VM \(rules 31 -> 29\)/);
  assert.deepEqual(L[3], { wall: 'w', rules: 30, dirs: D }, 'a file from before the folder check: no trip, the first beat\'s folders kept');
  assert.equal(L[4].length, 2);
  assert.equal(L[4][1], 'trip:a watched folder was moved or replaced across a restart of the VM (.local/bin: 2049:12 -> 2049:99)');
  assert.deepEqual(L[5], { wall: 'w', rules: 40, dirs: D }, 'what a maintenance beat with an error could read is kept on disk');
  assert.equal(L[6].length, 2, 'a file not holding wall and rules is ignored: the first beat sets them');
});

test('G52 guard: lookups of new names without end keep 100 for the day\'s alert, the rest counted; the record stays within two files', () => {
  const dns = (now, name) => ({ t: 'dns', now, name, from: '192.168.123.10' });
  const evs = [dns(1, 'a0.example')]; // the first alerts at once, then the list fills until the next day
  for (let i = 1; i <= 150; i++) evs.push(dns(2 + i, `a${i}.example`));
  evs.push({ t: 'tick', now: 90000, state: 'running', started: 0, drops: 0, armed: true });
  const a = judge(evs).filter((x) => x[0] === 'alert' && x[1] === 'names').map((x) => x.slice(1));
  assert.equal(a.length, 2);
  assert.match(a[1][1], /^names the VM asked for and was refused: a1\.example, .*a20\.example and 130 more$/);
  const T = fs.mkdtempSync(join(tmpdir(), 'g52-rec-'));
  const py = `
import importlib.util, sys
spec = importlib.util.spec_from_file_location('g', sys.argv[1]); g = importlib.util.module_from_spec(spec); spec.loader.exec_module(g)
for i in range(400): g.record({'i': i, 'pad': 'x' * 40})
`;
  const p = spawnSync('python3', ['-I', '-c', py, GUARD], { encoding: 'utf8', timeout: 20000, env: { PATH: '/usr/bin:/bin', GUARD_LOG: T, GUARD_RECORD_MAX: '4000' } });
  assert.equal(p.status, 0, p.stderr);
  const cur = fs.readFileSync(join(T, 'record.jsonl'), 'utf8'), old = fs.readFileSync(join(T, 'record.jsonl.1'), 'utf8');
  assert.ok(cur.length <= 4100 && old.length <= 4100, `${cur.length} ${old.length}`);
  assert.match(cur.trim().split('\n').pop(), /"i":399/, 'the newest line is kept');
  assert.deepEqual(fs.readdirSync(T).sort(), ['record.jsonl', 'record.jsonl.1']);
});

test('G52 guard: a line it cannot judge trips (once) instead of ending the stream reader', () => {
  const T = fs.mkdtempSync(join(tmpdir(), 'g52-bad-'));
  const py = `
import importlib.util, json, sys
spec = importlib.util.spec_from_file_location('g', sys.argv[1]); g = importlib.util.module_from_spec(spec); spec.loader.exec_module(g)
out = []
g.act = lambda acts, ev: out.extend(a[0] + ':' + a[1] for a in acts if a[0] == 'trip')
a = g.Guard()
a.feed({'t': 'event', 'now': 10, 'seq': 1, 'key': 'g52-cred', 'chain': 'x'})
a.feed({'t': 'event', 'now': 11, 'mono': 11, 'seq': 2, 'key': 'g52-cred', 'chain': 1e308})
print(json.dumps(out))
`;
  const p = spawnSync('python3', ['-I', '-c', py, GUARD], { encoding: 'utf8', timeout: 20000, env: { PATH: '/usr/bin:/bin', GUARD_LOG: join(T, 'rec'), GUARD_RUN: T, GUARD_STATE: join(T, 'state') } });
  assert.equal(p.status, 0, p.stderr);
  const out = JSON.parse(p.stdout.trim());
  assert.equal(out.length, 1, out.join('\n'));
  assert.match(out[0], /^trip:the guard could not judge a line \(AttributeError: .*"chain": "x"/);
  // fix 1 item 15: in alert mode the VM runs on, so a line it cannot judge alerts once a day, not on every line
  const q = spawnSync('python3', ['-I', '-c', py.replace("a.feed({'t': 'event', 'now': 10, 'seq': 1, 'key': 'g52-cred', 'chain': 'x'})",
    "[a.feed({'t': 'event', 'now': n, 'mono': n, 'seq': n, 'key': 'g52-cred', 'chain': 'x'}) for n in (10, 20, 200)]"), GUARD],
  { encoding: 'utf8', timeout: 20000, env: { PATH: '/usr/bin:/bin', GUARD_ACT: 'alert', GUARD_LOG: join(T, 'rec'), GUARD_RUN: T, GUARD_STATE: join(T, 'state') } });
  assert.equal(q.status, 0, q.stderr);
  assert.equal(JSON.parse(q.stdout.trim()).length, 1, q.stdout);
});

// --- W114: the trip's evidence (an incident folder), byte counts, `incident` ---

// systemd-run runs its command (RuntimeMaxSec as timeout); journalctl and conntrack answer from $T; all log to $T/<log>
function forensicFakes(bin, log = 'log') {
  const fk = {
    // W118 triage 1 item 2: an export's unit starts with its lock held (exportlock 1: an exclusive try fails)
    'systemd-run': `echo "systemd-run $*" >>"$T/${log}"; m=600
case "$1" in --unit=claude-vm-incident-*) flock -n "$GUARD_LOG/incidents/.export.lock" true; echo "exportlock $?" >>"$T/${log}" ;; esac
while [ $# -gt 0 ]; do case "$1" in -p) [[ "$2" != RuntimeMaxSec=* ]] || m="\${2#*=}"; shift 2 ;; -*) shift ;; *) break ;; esac; done
timeout "$m" "$@"; r=$?; [ $r != 124 ] || exit 1; exit $r`,  // systemd-run --wait: a unit stopped at RuntimeMaxSec gives 1
    // W118 triage 1 item 3: only the exact query of the running export units is answered ($T/incident-units)
    systemctl: `echo "systemctl $*" >>"$T/sysctl"; [ ! -f "$T/list-units-fail" ] || exit 1
[ "$*" = 'list-units --state=active,activating --plain --no-legend claude-vm-incident-*' ] && { cat "$T/incident-units" 2>/dev/null; exit 0; }
exit 0`,
    journalctl: `echo "journalctl $*" >>"$T/${log}"; [ ! -f "$T/jhang" ] || exec sleep 30; [ ! -f "$T/jslow" ] || sleep 2; [ ! -f "$T/jfail" ] || { rm -f "$T/jfail"; exit 1; }; cat "$T/journal" 2>/dev/null || echo "2026-12-10T10:00:00.000000+0000 box kernel: newest line"`,
    conntrack: `echo "conntrack $*" >>"$T/${log}"; [ "$1" != -L ] || cat "$T/flows" 2>/dev/null`,
  };
  for (const [n, b] of Object.entries(fk)) { w(join(bin, n), `#!/bin/bash\n${b}\n`); fs.chmodSync(join(bin, n), 0o755); }
}
const gz = (p) => (fs.existsSync(p) ? zlib.gunzipSync(fs.readFileSync(p)).toString() : '');
// a python harness over the guard module: the fakes in PATH, the folders in T
function harness(T, body, env = {}) {
  const bin = join(T, 'bin');
  w(join(bin, 'virsh'), '#!/bin/sh\necho "virsh $*" >>"$T/log"\n');
  w(join(bin, 'alert'), '#!/bin/sh\nprintf "alert %s|%s\\n" "$2" "$3" >>"$T/log"\n');
  fs.chmodSync(join(bin, 'virsh'), 0o755), fs.chmodSync(join(bin, 'alert'), 0o755);
  forensicFakes(bin);
  const py = `import importlib.util, json, sys, time, threading, copy
spec = importlib.util.spec_from_file_location('g', sys.argv[1]); g = importlib.util.module_from_spec(spec); spec.loader.exec_module(g)
def done():
    for t in list(g.COPYING): t.join(30)
    for t in list(g.SENDING): t.join(30)
${body}`;
  const p = spawnSync('python3', ['-I', '-c', py, GUARD], { encoding: 'utf8', timeout: 60000, env: { PATH: `${bin}:/usr/bin:/bin`, T, VM_IP: VMIP, HOST_IP: '192.168.123.1',
    VM_NAME: 'claude-vm', GUARD_RUN: join(T, 'run'), GUARD_STATE: join(T, 'state'), GUARD_LOG: join(T, 'rec'), GUARD_ALERT: join(bin, 'alert'),
    GUARD_INCIDENT_FLOOR: '0', ...env } });
  assert.equal(p.status, 0, p.stderr);
  const rd = (x) => (fs.existsSync(join(T, x)) ? fs.readFileSync(join(T, x), 'utf8') : '');
  return { out: p.stdout, log: rd('log'), rec: rd('rec/record.jsonl'), inc: (x = '') => join(T, 'rec/incidents', x) };
}
const BAD = ev(10, 2, ['g52-cred'], [{ pid: 9, ppid: 1, exe: '/usr/bin/cat', uid: 1001, unit: 'x.service' }, SYSD]);

test('W114 gap 1: a trip copies both record files and 24 h of the box journal into its own folder after the destroy; the test trip\'s is marked; a drill copies nothing', () => {
  const T = fs.mkdtempSync(join(tmpdir(), 'w114-g1-'));
  w(join(T, 'rec/record.jsonl.1'), '{"older":1}\n');
  w(join(T, 'flows'), 'tcp 6 10 ESTABLISHED src=192.168.123.10 dst=203.0.113.9 sport=1 dport=443 packets=3 bytes=300 src=203.0.113.9 dst=192.168.123.10 sport=443 dport=1 packets=2 bytes=900\n');
  // plan-fix 2: through Guard.feed: the trip's own event line (recorded after act) is in the copy
  const evs = JSON.stringify([{ ...beat(1, 1), mono: 1 }, { ...BAD, mono: 10 }]);
  const o = harness(T, `a = g.Guard()
for e in json.loads(${JSON.stringify(evs)}): a.feed(e)
done(); g.incident_start('again', False, 'x', False, 10.0); done()`);
  const L = o.log.split('\n');
  const [dI, sI, lI, kI] = ['virsh -c qemu:///system destroy', 'systemd-run --unit=claude-vm-incident-', 'conntrack -L -s 192.168.123.10', 'conntrack -D -s 192.168.123.10']
    .map((x) => L.findIndex((l) => l.startsWith(x)));
  assert.ok(dI >= 0 && dI < lI && lI < kI && kI < sI, o.log); // destroy, the flows saved, their ends forced, then the copy
  // triage 1 item 10: the notice-or-worse lines and the guard's and libvirtd's first, then all within what is left
  assert.match(o.log, /^journalctl --since -24h -n 2000000 --reverse -o short-iso-precise --no-pager PRIORITY=0 PRIORITY=1 PRIORITY=2 PRIORITY=3 PRIORITY=4 PRIORITY=5 \+ _SYSTEMD_UNIT=claude-vm-guard.service _SYSTEMD_UNIT=libvirtd.service\n(.|\n)*^journalctl --since -24h -n 2000000 --reverse -o short-iso-precise --no-pager$/m);
  const names = fs.readdirSync(o.inc()).filter((x) => !x.startsWith('.')).sort();
  assert.deepEqual(names, ['19700101T000010Z', '19700101T000010Z-2']); // the second at the same second: -2, never reused
  const d = o.inc(names[0]);
  assert.deepEqual(fs.readdirSync(d).sort(), ['copy.json', 'flows.txt.gz', 'journal-notice.txt.gz', 'journal.txt.gz', 'record.jsonl.1.gz', 'record.jsonl.gz', 'trip.json']);
  const trip = JSON.parse(fs.readFileSync(join(d, 'trip.json'), 'utf8'));
  assert.deepEqual([trip.why.slice(0, 18), trip.rebuild, trip.result, trip.test, trip.mode], ['the sign-in read b', true, 'the VM was stopped (virsh destroy)', false, 'stop']);
  const r = gz(join(d, 'record.jsonl.gz'));
  assert.match(r, /"act":\["trip","the sign-in read/);
  assert.match(r, /^\{"t":"event","now":10,"seq":2,/m, 'the trip\'s own event line, recorded after the act');
  assert.match(r, /"trip_result":"the VM was stopped \(virsh destroy\)","rebuild":true,"test":false,"incident":"19700101T000010Z"/);
  assert.equal(gz(join(d, 'record.jsonl.1.gz')), '{"older":1}\n');
  assert.match(gz(join(d, 'journal.txt.gz')), /newest line/);
  assert.match(gz(join(d, 'flows.txt.gz')), /bytes=900/);
  const c = JSON.parse(fs.readFileSync(join(d, 'copy.json'), 'utf8'));
  assert.deepEqual([Object.keys(c.files).sort(), c.cut, c.errors], [['journal-notice.txt.gz', 'journal.txt.gz', 'record.jsonl.1.gz', 'record.jsonl.gz'], false, []]);
  // verify's test trip: its folder marked -test, its alert a log line; a drill: no folder
  const T2 = fs.mkdtempSync(join(tmpdir(), 'w114-g1t-'));
  const t = harness(T2, `g.act([('trip', 'x', True)], {'now': 20.0, 'test': True}); g.act([('trip', 'y', True)], {'now': 30.0, 'drill': True}); done()`);
  assert.deepEqual(fs.readdirSync(t.inc()).filter((x) => !x.startsWith('.')), ['19700101T000020Z-test']);
  assert.equal(JSON.parse(fs.readFileSync(t.inc('19700101T000020Z-test/trip.json'), 'utf8')).test, true);
  // GUARD_ACT=alert: the VM runs on: a folder, no flow deletion
  const T3 = fs.mkdtempSync(join(tmpdir(), 'w114-g1a-'));
  const a = harness(T3, `g.act([('trip', 'x', False)], {'now': 20.0}); done()`, { GUARD_ACT: 'alert' });
  assert.doesNotMatch(a.log, /conntrack|virsh/);
  assert.equal(JSON.parse(fs.readFileSync(a.inc('19700101T000020Z/trip.json'), 'utf8')).result, 'the VM keeps running (GUARD_ACT=alert)');
});

test('W114 gap 1: a hanging copy delays neither the destroy, the alert nor the next record line; past its limit it is killed and recorded', () => {
  const T = fs.mkdtempSync(join(tmpdir(), 'w114-hang-'));
  w(join(T, 'jhang'));
  const o = harness(T, `t0 = time.monotonic(); g.act([('trip', 'x', False)], {'now': 50.0}); dt = time.monotonic() - t0
g.record({'next': 1}); n1 = '"next":1' in open(g.LOGDIR + '/record.jsonl').read()
t1 = time.monotonic(); done(); print(json.dumps([dt, n1, time.monotonic() - t1]))`, { GUARD_COPY_MAX_S: '2' });
  const [dt, next, waited] = JSON.parse(o.out.trim().split('\n').pop());
  assert.ok(dt < 1, `act took ${dt} s`);
  assert.ok(next && waited < 5, `${next} ${waited}`);
  assert.match(o.log, /destroy claude-vm\n(.|\n)*alert -\|Claude VM stopped/);
  assert.match(o.rec, /"incident":"19700101T000050Z","error":"RuntimeError: the copy was killed past 2 s"/); // item 12: exit 1, by its time
  assert.match(o.log, /alert incident-copy\|Claude VM guard: the trip's evidence copy failed/);
  assert.ok(!fs.existsSync(o.inc('19700101T000050Z/copy.json')), 'no copy.json: the copy did not finish');
});

test('W114 gap 1: under the free floor nothing is copied (trip.json and why), with a record line and a weak alert; a failure before the copy is never silent', () => {
  const T = fs.mkdtempSync(join(tmpdir(), 'w114-floor-'));
  const o = harness(T, `g.record({'before': 1}); g.act([('trip', 'x', False)], {'now': 60.0}); done()`, { GUARD_INCIDENT_FLOOR: String(2 ** 60) });
  const d = o.inc('19700101T000100Z');
  // triage 1 item 4: no record links (a hard link pins a rotated file's blocks), no flows file, no copy unit
  assert.deepEqual(fs.readdirSync(d).sort(), ['skipped.txt', 'trip.json']);
  assert.match(fs.readFileSync(join(d, 'skipped.txt'), 'utf8'), /^nothing was copied: \d+ MiB free: under the \d+ MiB floor with the copy/);
  assert.match(o.log, /alert incident-space\|Claude VM guard: the trip's evidence: nothing was copied/);
  assert.doesNotMatch(o.log, /^journalctl|^systemd-run/m);
  assert.match(o.log, /^conntrack -D -s 192.168.123.10/m); // the flows' ends are still forced
  assert.match(o.rec, /"skipped":"nothing was copied: \d+ MiB free/);
  // past INCIDENTS_MAX_GB (1 GiB here, the export alone needs as much): the same
  const T4 = fs.mkdtempSync(join(tmpdir(), 'w114-max-'));
  const m = harness(T4, `g.act([('trip', 'x', False)], {'now': 60.0}); done()`, { INCIDENTS_MAX_GB: '1' });
  assert.deepEqual(fs.readdirSync(m.inc('19700101T000100Z')).sort(), ['skipped.txt', 'trip.json']);
  assert.match(m.rec, /"skipped":"nothing was copied: the incident folders hold over 1 GiB/);
  // plan-fix 6: the folder cannot be made (a file in its place): a record line and the weak alert
  const T2 = fs.mkdtempSync(join(tmpdir(), 'w114-fail-'));
  w(join(T2, 'rec/incidents'), 'not a folder');
  const f = harness(T2, `g.act([('trip', 'x', False)], {'now': 60.0}); done()`);
  assert.match(f.rec, /"incident":null,"error":"(FileExistsError|NotADirectoryError)/);
  assert.match(f.log, /alert incident-copy\|Claude VM guard: the trip's evidence copy failed/);
});

test('W114 triage 1 item 4: two trips at once: one exports the journal, the other copies its record only and says why', () => {
  const T = fs.mkdtempSync(join(tmpdir(), 'w114-two-'));
  w(join(T, 'jslow'));
  const o = harness(T, `g.record({'before': 1}); g.incident_start('a', False, 'x', False, 10.0); g.incident_start('b', False, 'x', False, 11.0); done()`, { GUARD_INCIDENT_WAIT: '0.3' });
  assert.equal(o.log.split('\n').filter((l) => l.startsWith('journalctl')).length, 2, o.log); // one export, its two passes
  const got = ['19700101T000010Z', '19700101T000011Z'].map((x) => fs.readdirSync(o.inc(x)).sort().join(' '));
  assert.deepEqual(got.sort(), ['copy.json flows.txt.gz journal-notice.txt.gz journal.txt.gz record.jsonl.gz trip.json',
    'copy.json flows.txt.gz record.jsonl.gz skipped.txt trip.json'], got.join('\n'));
  assert.match(o.rec, /"skipped":"the box journal was not copied: another copy runs"/);
});

test('W114 triage 1 items 4 and 14: GUARD_ACT=alert keeps one folder a day, counted from a copy that finished', () => {
  const T = fs.mkdtempSync(join(tmpdir(), 'w114-day-'));
  w(join(T, 'jfail'));  // the first export fails: its trip leaves the day open
  const o = harness(T, `n = time.time()
g.incident_start('a', False, 'x', False, n); done()
g.incident_start('b', False, 'x', False, n + 1); done()
g.incident_start('c', False, 'x', False, n + 3600); done()
g.incident_start('t', False, 'x', True, n + 3601); done()`, { GUARD_ACT: 'alert' });
  const names = fs.readdirSync(o.inc()).filter((x) => !x.startsWith('.')).sort();
  assert.equal(names.length, 3, names.join(' ')); // a (failed), b (copied), the test trip's; c: none
  assert.ok(names[2].endsWith('-test'));
  assert.match(o.rec, /"incident":"[0-9TZ]+","error":"RuntimeError: the copy ended with code 1/);
  assert.match(o.rec, /"incident":"[0-9TZ]+","copy":"done"/);
  assert.match(o.rec, /"incident":null,"skipped":"GUARD_ACT=alert: one incident folder a day \(the last copy finished under 24 h ago\)"/);
  assert.ok(fs.existsSync(o.inc('.alert-last')));
});

test('W114 gap 1: records rotating during the copy lose no line up to the trip', () => {
  const T = fs.mkdtempSync(join(tmpdir(), 'w114-rot-'));
  // the folder links both files at once; rotations after it (100 lines over a 2000-byte limit) lose none of them
  const o = harness(T, `for i in range(40): g.record({'i': i, 'pad': 'x' * 40})
g.act([('trip', 'x', False)], {'now': 70.0}); time.sleep(0.3)
before = [l for p in ('.1', '') for l in open(g.LOGDIR + '/record.jsonl' + p).read().splitlines()]
for i in range(100): g.record({'after': i, 'pad': 'y' * 40})
done(); print(json.dumps(before))`, { GUARD_RECORD_MAX: '2000', GUARD_INCIDENT_WAIT: '1' });
  const before = JSON.parse(o.out.trim().split('\n').pop());
  const d = o.inc('19700101T000110Z');
  const got = new Set((gz(join(d, 'record.jsonl.1.gz')) + gz(join(d, 'record.jsonl.gz'))).split('\n'));
  assert.ok(before.length > 10 && before.some((l) => l.includes('"act":["trip"')), before.join('\n'));
  for (const l of before) assert.ok(got.has(l), l);
});

test('W114 gap 3: connection ends carry byte and packet counts (null when unknown); a flood of 5000 trips nothing and leaves the judge\'s state unchanged; the flows snapshot keeps 500 and counts the rest', () => {
  const T = fs.mkdtempSync(join(tmpdir(), 'w114-ct-'));
  const full = '[1765360000.123456]\t[DESTROY] tcp      6 src=192.168.123.10 dst=203.0.113.9 sport=40000 dport=443 packets=12 bytes=3400 src=203.0.113.9 dst=192.168.123.10 sport=443 dport=40000 packets=10 bytes=56000 [ASSURED]';
  const off = '[1765360001.5]\t[DESTROY] udp      17 src=192.168.123.10 dst=198.51.100.7 sport=5353 dport=53 src=198.51.100.7 dst=192.168.123.10 sport=53 dport=5353';
  // triage 1 item 10: the VM's lookups to dnsmasq on the bridge (each already a dns line) are no connend
  const dns = '[1765360002.{i}]\t[DESTROY] udp      17 src=192.168.123.10 dst=192.168.123.1 sport={p} dport=53 packets=1 bytes=60 src=192.168.123.1 dst=192.168.123.10 sport=53 dport={p} packets=1 bytes=90';
  const dnsTcp = '[1765360003.1]\t[DESTROY] tcp      6 src=192.168.123.10 dst=192.168.123.1 sport=4000 dport=22 packets=1 bytes=60 src=192.168.123.1 dst=192.168.123.10 sport=22 dport=4000 packets=1 bytes=90';
  const flow = (i) => `ipv4     2 tcp      6 431999 ESTABLISHED src=192.168.123.10 dst=203.0.113.${i % 250} sport=${1000 + i} dport=443 packets=1 bytes=${i} src=203.0.113.1 dst=192.168.123.10 sport=443 dport=${1000 + i} packets=1 bytes=${2 * i} [ASSURED]`;
  const o = harness(T, `lines = json.loads(sys.argv[2]) if False else ${JSON.stringify([full, off, 'not a destroy line'])}
print(json.dumps([g.parse_connend(l) for l in lines]))
flood = [${JSON.stringify(dns)}.format(i=i, p=5000 + i) for i in range(1000)] + [${JSON.stringify(dnsTcp)}]
print(json.dumps([sum(g.parse_connend(l) is not None for l in flood[:-1]), g.parse_connend(flood[-1])['dport']]))
st = g.new_state(); acts = []
for i in range(5000):
    if i == 1: st0 = copy.deepcopy(st)  # after the first event (its time starts the state's 'since')
    e = g.parse_connend(lines[0]); e.update(now=1000.0 + i, mono=1000.0 + i, maint=False, drill=False); acts += g.judge(st, e)
print(json.dumps([acts, st == st0]))
f = g.flows_line(${JSON.stringify(Array.from({ length: 600 }, (_, i) => flow(i)).join('\n'))}, 5.0)
print(json.dumps([f['n'], len(f['flows']), f['more'], f['flows'][3]]))
# plan-fix 7: a follower's stderr is recorded; ENOBUFS tells the judge, which alerts once an hour
fed = []
class G:
    def feed(self, ev): fed.append(ev)
src = "import sys; sys.stderr.write('WARNING: We have hit ENOBUFS! We are losing events.\\\\n')"
th = threading.Thread(target=g.follow, args=(G(), [sys.executable, '-c', src], g.parse_connend), daemon=True); th.start()
time.sleep(1.5)
st = g.new_state(); out = []
for i, e in enumerate(fed * 2): e = dict(e, now=10.0 + i, mono=10.0 + i); out += g.judge(st, e)
print(json.dumps([fed, out]))`);
  const [p, flood, [acts, same], f, [fed, lost]] = o.out.trim().split('\n').slice(-5).map((l) => JSON.parse(l));
  assert.deepEqual(flood, [0, 22]);
  assert.deepEqual(p[0], { t: 'connend', ts: 1765360000.123456, proto: 'tcp', dst: '203.0.113.9', dport: 443, out_pk: 12, out_b: 3400, in_pk: 10, in_b: 56000 });
  assert.deepEqual([p[1].proto, p[1].dport, p[1].out_b, p[1].in_b, p[1].line.slice(0, 19)], ['udp', 53, null, null, '[1765360001.5]\t[DES']);
  assert.equal(p[2], null);
  assert.deepEqual([acts, same], [[], true]);
  assert.deepEqual(f, [600, 500, 100, ['tcp', '203.0.113.3', 443, 3, 6]]);
  assert.match(o.rec, /"reader":"[^"]*python[^"]*","stderr":"WARNING: We have hit ENOBUFS!/);
  assert.deepEqual(fed.map((e) => [e.t, e.name]), [['lost', 'connend']]);
  assert.deepEqual(lost.map((a) => a.slice(0, 2)), [['alert', 'connend-lost']]);
});

test('W114 gap 6: incident prints each event kind oldest first in local time, cut at 160 (--full whole), and names a source it cannot read', () => {
  const T = fs.mkdtempSync(join(tmpdir(), 'w114-inc-'));
  const now = Math.floor(Date.now() / 1000), h = (n) => now - n * 3600;
  const stamp = (t) => new Date(t * 1000).toISOString().replace(/[-:]/g, '').slice(0, 15) + 'Z', F = stamp(h(5));
  const rec = [{ time: h(30), guard: 'started', act: 'stop', tripped: false },
    { time: h(29), act: ['alert', 'drops', 'packets refused'], mode: 'stop' }, { time: h(28), act: ['log', 'names', 'during install'], mode: 'stop' },
    { time: h(27), drill: ['trip', 'drill read'] }, { time: h(26), test: ['trip', 'test read'] },
    { time: h(25), test: ['alert', 'drops', 'test drops'] }, // item 13: a test alert is no test trip
    // item 2: lines the VM could forge (fed lines carry 't', the judge's 'now'): never shown as the guard's own
    { t: 'event', now: h(24), time: h(24), act: ['trip', 'forged trip', true] }, { t: 'bye', time: h(24), reset: 'forged', copy: 'x' },
    { t: 'event', time: h(24), guard: 'started', act: 'forged' }, { t: 'x', time: h(24), test: ['trip', 'forged test'] },
    { time: h(5), act: ['trip', 'the sign-in read by caf\u00e9 ' + 'z'.repeat(200), true], mode: 'stop' },
    { time: h(5), trip_result: 'the VM was stopped (virsh destroy)', rebuild: true, test: false, incident: F },
    { time: h(4), reset: 'keep-disk', copy: F }];
  w(join(T, 'rec/record.jsonl'), rec.map((x) => JSON.stringify(x)).join('\n') + '\n');
  const inc = join(T, `rec/incidents/${F}`);
  w(join(inc, 'trip.json'), JSON.stringify({ time: h(5) }));
  w(join(inc, 'record.jsonl.gz'), zlib.gzipSync([{ time: h(60), act: ['trip', 'an older trip', false] }, rec[0]].map((x) => JSON.stringify(x)).join('\n') + '\n'));
  const iso = (t) => new Date(t * 1000).toISOString().replace('T', ' ').slice(0, 19) + '.000+0000';
  w(join(T, 'qemu.log'), `${iso(h(8))}: starting up libvirt version: 10.0.0\nqemu-system-x86_64: terminating on signal 15 from pid 77 (/usr/sbin/libvirtd)\n${iso(h(5))}: shutting down, reason=destroyed\n`);
  const bin = join(T, 'bin');
  w(join(bin, 'journalctl'), `#!/bin/bash
echo "journalctl $*" >>"$T/log"
case "$*" in
  *"--list-boots"*) echo '[{"index":-2,"boot_id":"b1","first_entry":${h(100)}000000,"last_entry":${h(90)}000000},{"index":-1,"boot_id":"b2","first_entry":${h(89)}000000,"last_entry":${h(70)}000000},{"index":0,"boot_id":"b3","first_entry":${h(69)}000000,"last_entry":${now}000000}]' ;;
  *_BOOT_ID=b1*) echo "Journal stopped" ;;
  *_BOOT_ID=b2*) echo "some last line" ;;
  *claude-vm-guard.service*) echo "${h(6)}.5 box systemd[1]: claude-vm-guard.service: Watchdog timeout (limit 1min)!" ;;
  *libvirtd.service*) echo "${h(7)}.1 box libvirtd[9]: internal error: guest crashed" ;;
  *claude-vm-hook*) echo "${h(3)}.0 box claude-vm-hook[5]: claude-vm prepare begin: exit 1" ;;
  *"_TRANSPORT=kernel --grep=Out of memory|oom-kill"*) echo "${h(9)}.0 box kernel: Out of memory: Killed process 4242 (qemu-system-x86)"; echo "${h(9)}.1 box kernel: Out of memory: Killed process 1 (other)" ;;
esac`);
  fs.chmodSync(join(bin, 'journalctl'), 0o755);
  const run = (args, q = join(T, 'qemu.log')) => spawnSync('python3', ['-I', GUARD, 'incident', ...args], { encoding: 'utf8', timeout: 30000,
    env: { PATH: `${bin}:/usr/bin:/bin`, T, TZ: 'UTC', GUARD_LOG: join(T, 'rec'), GUARD_QEMU_LOG: q, VM_NAME: 'claude-vm' } });
  let p = run(['--since', '30']);
  assert.equal(p.status, 0, p.stderr);
  const L = p.stdout.trim().split('\n');
  const want = ['box booted', 'box stopped: clean shutdown', 'box booted', 'box stopped: no clean shutdown (power cut, crash or freeze)', 'box booted', 'TRIP: an older trip',
    'guard started (GUARD_ACT=stop)', 'weak alert drops: packets refused',  'maintenance log names: during install', 'drill trip (verify): drill read',
    'test trip (verify): test read', 'test weak alert (verify) drops: test drops', 'kernel: box kernel: Out of memory: Killed process 4242 (qemu', 'VM qemu: starting up', 'libvirtd: box libvirtd', 'guard unit: box systemd[1]: claude-vm-guard.service: Watchdog',
    'TRIP: the sign-in read by caf? zz', 'trip result: the VM was stopped', `incident folder ${F} (`, 'VM qemu: shutting down, reason=destroyed (qemu-system-x86_64: terminating on signal 15 from pid 77',
    `reset keep-disk: the VM logs copy: ${F}`, 'qemu hook: box claude-vm-hook[5]: claude-vm prepare begin: exit 1'];
  assert.equal(L.length, want.length, p.stdout);
  want.forEach((x, i) => assert.ok(L[i].slice(20).startsWith(x), `${i}: ${L[i]} / ${x}\n${p.stdout}`));
  assert.match(L[5], /^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d TRIP: an older trip/);
  assert.ok(L.every((l) => l.length <= 160 && /^[ -~]*$/.test(l)));
  assert.ok(p.stdout.includes(`incident folder ${F} (`) && /\([0-9.]+ MiB\): box copy: copy not finished, VM logs: none/.test(p.stdout), p.stdout);
  assert.doesNotMatch(p.stdout, /forged/);
  assert.equal(p.stdout.split('test trip (verify)').length, 2, 'the test alert is named as one');
  assert.equal(p.stdout.split('guard started').length, 2, 'the line in both the live record and the copy: once');
  assert.ok(run(['--since', '30', '--full']).stdout.split('\n').some((l) => l.length > 200));
  assert.doesNotMatch(fs.readFileSync(join(T, 'log'), 'utf8'), / -k | -b |-k$|-b$/m); // plan-fix 10: every boot's lines
  // item 8: a folder from 20 days ago is never opened by --since 1 (unreadable here: no trip.json, its record a folder)
  const old = join(T, `rec/incidents/${stamp(h(480))}`);
  fs.mkdirSync(join(old, 'record.jsonl.gz'), { recursive: true });
  p = run(['--since', '1'], T); // the qemu log a folder: named, the rest still read
  assert.match(p.stdout, /^cannot read .*: IsADirectoryError/);
  assert.equal(p.stdout.split('cannot read').length, 2, p.stdout);
  assert.doesNotMatch(p.stdout, /an older trip|guard started/);
  assert.match(p.stdout, /reset keep-disk/);
  assert.equal(run(['--since', '0']).status, 1);
});

test('W114 triage 2 item 5: an item launch reads only its output\'s last 4 KiB, however much it wrote', () => {
  const T = fs.mkdtempSync(join(tmpdir(), 'w114-tail-'));
  for (const x of ['README.fixed', 'kernel', 'initrd', 'root']) w(join(T, 'appl', x), 'x');
  w(join(T, 'bin/guestfish'), '#!/bin/sh\necho "guestfish $*" >>"$T/log"\nhead -c 2097152 /dev/zero | tr "\\0" a; echo; echo "the last line"\n');
  fs.chmodSync(join(T, 'bin/guestfish'), 0o755);
  fs.mkdirSync(join(T, 'stage'));
  const o = harness(T, `for tail in (4096, None):
    rc, text, why = g.guestfish(${JSON.stringify(T)}, '/x/disk.qcow2', 'run\\n', 8 << 20, 3, ${JSON.stringify(join(T, 'stage'))}, 1, tail)
    print(json.dumps([rc, why, len(text), text.splitlines()[-1]]))`, { GUARD_APPLIANCE: join(T, 'appl') });
  const [a, b] = o.out.trim().split('\n').map((l) => JSON.parse(l));
  assert.deepEqual(a, [0, null, 4096, 'the last line']);
  assert.deepEqual([b[2] > 2097152, b[3]], [true, 'the last line'], 'launches 1 and 2 still read it whole (to their budget)');
  assert.match(o.log, /^systemd-run .* -p BindPaths=\S+\/stage -p PrivateNetwork=yes .*guestfish --ro --format=qcow2 -a \/x\/disk.qcow2 -i$/m);
  fs.rmSync(T, { recursive: true, force: true });
});

test('W114 triage 2 item 6: run refuses, in the record and on stderr, without a valid HOST_IP (the VM\'s lookups would each be a connend line)', () => {
  for (const ip of [undefined, '', '192.168.123', '300.1.1.1', '192.168.123.1 ']) {
    const T = fs.mkdtempSync(join(tmpdir(), 'w114-hostip-'));
    const env = { PATH: '/usr/bin:/bin', VM_IP: VMIP, GUARD_RUN: join(T, 'run'), GUARD_STATE: join(T, 'state'), GUARD_LOG: join(T, 'rec') };
    if (ip !== undefined) env.HOST_IP = ip;
    const p = spawnSync('python3', ['-I', GUARD, 'run'], { encoding: 'utf8', timeout: 20000, env });
    assert.notEqual(p.status, 0, `${ip}: ${p.stderr}`);
    assert.equal(p.signal, null, `${ip}: refused at once, not killed by the timeout`);
    assert.match(p.stderr, /HOST_IP is not an IPv4 address/);
    const rec = fs.readFileSync(join(T, 'rec/record.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    assert.deepEqual(rec.map((j) => j.guard), ['refused'], ip);
    fs.rmSync(T, { recursive: true, force: true });
  }
});

test('W118.5: a trip\'s journal export leaves room for a VM-log copy that holds its lock (its cap, or all the room when unreadable); a lock file nobody holds counts nothing', () => {
  const run = (content, hold) => {
    const T = fs.mkdtempSync(join(tmpdir(), 'w118-5-'));
    const lock = join(T, 'rec/incidents/.copy.lock');
    if (content !== undefined) w(lock, content);
    const h = hold ? spawn('flock', ['-s', lock, 'sleep', '30'], { stdio: 'ignore' }) : null;
    for (let i = 0; h && i < 100 && spawnSync('flock', ['-n', lock, 'true']).status === 0; i++) spawnSync('sleep', ['0.05']);
    try {
      const o = harness(T, `g.act([('trip', 'x', False)], {'now': 60.0}); done()`, { INCIDENTS_MAX_GB: '2' });
      return { files: fs.readdirSync(o.inc('19700101T000100Z')).sort(), rec: o.rec, export: fs.existsSync(join(T, 'rec/incidents/.export.lock')) };
    } finally {
      if (h) h.kill();
      fs.rmSync(T, { recursive: true, force: true });
    }
  };
  // 2 GiB for all folders, the export's 1 GiB fits; a copy holding a 1 GiB cap does not leave room for it
  assert.ok(!run(undefined, false).files.includes('skipped.txt'));
  const held = run(`${2 ** 30}\n`, true);
  assert.deepEqual(held.files, ['skipped.txt', 'trip.json']);
  assert.match(held.rec, /"skipped":"nothing was copied: the incident folders hold over 2 GiB/);
  assert.deepEqual(run(`${2 ** 20}\n`, true).files.includes('skipped.txt'), false, 'a 1 MiB cap still leaves room');
  assert.deepEqual(run('garbage\n', true).files, ['skipped.txt', 'trip.json'], 'an unreadable cap counts as all the room');
  assert.deepEqual(run('-5\n', true).files, ['skipped.txt', 'trip.json'], 'a negative cap counts as all the room');
  const free = run(`${2 ** 30}\n`, false);
  assert.ok(!free.files.includes('skipped.txt'), 'a lock file no copy holds counts nothing');
  assert.ok(free.export, 'the export holds its own lock for the copy to see');
});

test('W118.3: the staging check takes exactly the expected names, each a plain file with one link, never followed', () => {
  const T = fs.mkdtempSync(join(tmpdir(), 'w118-take-'));
  const S = join(T, 'stage'), out = join(T, 'outside');
  const py = `import importlib.util, sys
spec = importlib.util.spec_from_file_location('g', sys.argv[1]); g = importlib.util.module_from_spec(spec); spec.loader.exec_module(g)
try:
    g.take(sys.argv[2], sys.argv[3:]); print('ok')
except OSError as e:
    print(e)`;
  const take = (want) => spawnSync('python3', ['-I', '-c', py, GUARD, S, ...want], { encoding: 'utf8', timeout: 20000, env: { PATH: '/usr/bin:/bin', GUARD_LOG: join(T, 'rec') } }).stdout.trim();
  const reset = () => { fs.rmSync(S, { recursive: true, force: true }); fs.mkdirSync(S); };
  reset();
  w(join(S, 'sda'), 'x');
  assert.equal(take(['sda']), 'ok');
  assert.equal(take(['sda', 'x']), 'the copy left other files than expected: sda');
  assert.equal(take(['y']), 'the copy left other files than expected: sda');
  reset();
  assert.equal(take(['sda']), 'the copy left other files than expected: none');
  w(out, 'box file');
  fs.symlinkSync(out, join(S, 'sda'));
  assert.equal(take(['sda']), 'sda is not a plain file', 'a symlink to a box file');
  reset();
  fs.linkSync(out, join(S, 'sda'));
  assert.equal(take(['sda']), 'sda is not a plain file', 'a hard link to a box file');
  reset();
  fs.mkdirSync(join(S, 'sda'));
  assert.equal(take(['sda']), 'sda is not a plain file', 'a folder');
  fs.rmSync(T, { recursive: true, force: true });
});

test('W118.6: the cage write probe names every path it could write in and its staging folder, under dash and POSIX bash, and ends 0', () => {
  const T = fs.mkdtempSync(join(tmpdir(), 'w118-probe-'));
  const [W1, W2] = [join(T, 'w1'), join(T, 'w2')];
  fs.mkdirSync(W1), fs.mkdirSync(W2);
  const py = 'import importlib.util, sys\nspec = importlib.util.spec_from_file_location("g", sys.argv[1]); g = importlib.util.module_from_spec(spec); spec.loader.exec_module(g)\nprint(g.PROBE_SH)';
  const sh = spawnSync('python3', ['-I', '-c', py, GUARD], { encoding: 'utf8', timeout: 20000, env: { PATH: '/usr/bin:/bin', GUARD_LOG: join(T, 'rec') } }).stdout.replace(/\n$/, '');
  assert.match(sh, /^for p in \/ .* "\$2" "\$1"; do /);
  // the same loop over a path no one can write in (twice) and a writable one: a failed redirection skips only its path
  const t = sh.replace(/^for p in [^;]*;/, `for p in /proc/sys ${W1} /proc/sys "$1";`);
  for (const shell of [['/bin/sh', '-c'], ['bash', '--posix', '-c']]) {
    const p = spawnSync(shell[0], [...shell.slice(1), t, 'sh', W2], { encoding: 'utf8', timeout: 20000 });
    assert.deepEqual([p.status, p.stdout], [0, `${W1}\n${W2}\n`], `${shell.join(' ')}: ${p.stderr}`);
    assert.deepEqual([fs.readdirSync(W1), fs.readdirSync(W2)], [[], []], 'the probe file is removed');
  }
  fs.rmSync(T, { recursive: true, force: true });
});

test('W118 triage 1 items 2-4: an export holds its lock, naming its unit, before it reads the copy\'s and while its unit runs; it asks systemd only for the running export units and counts each one an earlier daemon left (a failed query as one)', () => {
  const T = fs.mkdtempSync(join(tmpdir(), 'w118-t1-'));
  const o = harness(T, `seen = []
orig = g.held
def held(p):
    if p == g.COPY_LOCK:
        seen.append(orig(g.EXPORT_LOCK))
    return orig(p)
g.held = held
g.act([('trip', 'x', False)], {'now': 60.0}); done(); print(json.dumps(seen))`);
  assert.equal(o.out.trim().split('\n').pop(), '[true]', 'the export lock is held when the copy lock is read');
  assert.match(o.log, /^systemd-run --unit=claude-vm-incident-19700101T000100Z --collect /m);
  assert.match(o.log, /^exportlock 1$/m);
  assert.equal(fs.readFileSync(o.inc('.export.lock'), 'utf8'), 'claude-vm-incident-19700101T000100Z\n');
  assert.deepEqual(fs.readFileSync(join(T, 'sysctl'), 'utf8').trim().split('\n'), ['systemctl list-units --state=active,activating --plain --no-legend claude-vm-incident-*']);
  fs.rmSync(T, { recursive: true, force: true });
  // 2 GiB for all folders: this export's 1 GiB fits; another unit's most (1 GiB + 2 x 50 MiB) does not
  const trip = (setup, pre = '') => {
    const U = fs.mkdtempSync(join(tmpdir(), 'w118-t1-'));
    setup(U);
    const m = harness(U, `${pre}g.act([('trip', 'x', False)], {'now': 60.0}); done()`, { INCIDENTS_MAX_GB: '2' });
    const sk = m.inc('19700101T000100Z/skipped.txt');
    const none = fs.existsSync(sk) && fs.readFileSync(sk, 'utf8').startsWith('nothing was copied'); // a busy trip skips only its journal
    fs.rmSync(U, { recursive: true, force: true });
    return none;
  };
  assert.equal(trip(() => {}), false);
  assert.equal(trip((U) => w(join(U, 'incident-units'), 'claude-vm-incident-19700101T000000Z.service loaded active running x\n')), true, 'a unit an earlier daemon left');
  assert.equal(trip((U) => w(join(U, 'list-units-fail'))), true, 'a failed query');
  assert.equal(trip((U) => w(join(U, 'incident-units'), 'other.service loaded active running x\n')), false, 'only export units count');
  // this daemon's own export still running: counted once (in BUSY), never again as its unit; a second one does not fit
  const own = (U) => w(join(U, 'incident-units'), 'claude-vm-incident-19700101T000000Z.service loaded active running x\n');
  assert.equal(trip(own, "g.BUSY.append('19700101T000000Z')\n"), false, 'its own unit counted once');
  assert.equal(trip(own, "g.BUSY.extend(['19700101T000000Z', '19700101T000001Z'])\n"), true, 'two running exports');
});

test('W118 triage 1 item 8: the probe also tries to open the scratch disk for writing, adding nothing to it', () => {
  const T = fs.mkdtempSync(join(tmpdir(), 'w118-probe3-'));
  const W = join(T, 'w'), disk = join(T, 'disk');
  fs.mkdirSync(W);
  w(disk, 'qcow');
  const py = 'import importlib.util, sys\nspec = importlib.util.spec_from_file_location("g", sys.argv[1]); g = importlib.util.module_from_spec(spec); spec.loader.exec_module(g)\nprint(g.PROBE_SH)';
  const sh = spawnSync('python3', ['-I', '-c', py, GUARD], { encoding: 'utf8', timeout: 20000, env: { PATH: '/usr/bin:/bin', GUARD_LOG: join(T, 'rec') } }).stdout.replace(/\n$/, '');
  const t = sh.replace(/^for p in [^;]*;/, 'for p in "$1";');
  for (const shell of [['/bin/sh', '-c'], ['bash', '--posix', '-c']]) {
    let p = spawnSync(shell[0], [...shell.slice(1), t, 'sh', W, '/nonexistent', disk], { encoding: 'utf8', timeout: 20000 });
    assert.deepEqual([p.status, p.stdout], [0, `${W}\n${disk}\n`], shell.join(' '));
    assert.equal(fs.readFileSync(disk, 'utf8'), 'qcow');
    p = spawnSync(shell[0], [...shell.slice(1), t, 'sh', W, '/nonexistent', join(T, 'none/disk')], { encoding: 'utf8', timeout: 20000 });
    assert.deepEqual([p.status, p.stdout], [0, `${W}\n`], shell.join(' '));
  }
  fs.rmSync(T, { recursive: true, force: true });
});

// W195: the kind of a trip, and a worse trip after one for silence (regrade). Through Guard.feed and act.
const SIL = [{ ...beat(1000, 1), mono: 1000 }, { t: 'tick', now: 1017, mono: 1017, state: 'running', started: 0, drops: 0, armed: true }];
const own = (now, seq = 2) => ({ ...BAD, now, mono: now, seq });
const kinds = (evs, { env, marks = '', mid = '' } = {}) => {
  const T = fs.mkdtempSync(join(tmpdir(), 'w195-'));
  const [a, b = []] = Array.isArray(evs[0]) ? evs : [evs];
  const o = harness(T, `import os
os.makedirs(g.RUN, exist_ok=True); os.makedirs(g.STATE, exist_ok=True)
now0 = {}
g.mark_age = lambda p, now: 0 if os.path.basename(p) in os.environ.get('MARKS', '').split() and now >= float(os.environ.get('MARKS_FROM', '0')) else None
a = g.Guard()
for e in json.loads(${JSON.stringify(JSON.stringify(a))}): a.feed(e)
${mid}
for e in json.loads(${JSON.stringify(JSON.stringify(b))}): a.feed(e)
done()`, { ...env, ...(marks ? { MARKS: marks } : {}) });
  const f = join(T, 'state/claude-vm-guard.tripped');
  return { ...o, trip: fs.existsSync(f) ? JSON.parse(fs.readFileSync(f, 'utf8')) : null, alerts: o.log.split('\n').filter((l) => l.startsWith('alert -|')), destroys: (o.log.match(/^virsh .*destroy/gm) ?? []).length };
};

test('W195 guard: only silence is written as kind silence; every other trip is other, verify\'s are test', () => {
  let o = kinds(SIL);
  assert.deepEqual([o.trip.kind, o.trip.rebuild], ['silence', false]);
  assert.match(o.trip.why, /^no word from the VM for 17 s/);
  assert.equal(JSON.parse(fs.readFileSync(join(o.inc(fs.readdirSync(o.inc()).find((x) => !x.startsWith('.'))), 'trip.json'), 'utf8')).kind, 'silence');
  const b = beat(1000, 1), t = (o2) => ({ t: 'tick', now: 1010, mono: 1010, state: 'running', started: 0, armed: true, ...o2 });
  for (const [name, evs] of Object.entries({
    'the sign-in read': [b, own(1001)], 'a missing line': [b, beat(1002, 3)], 'the wall': [b, beat(1002, 2, { wall: 'w2' })], 'audit unlocked': [b, beat(1002, 2, { audit: 1 })],
    'the stream stopped': [b, { t: 'bye', now: 1002, seq: 2 }], 'audit lost': [b, { t: 'audit-lost', now: 1002, seq: 2, why: 'EOF' }],
    'the fence': [t({ now: 1000, mono: 1000, drops: 0 }), t({ drops: 150 })], 'a line it cannot judge': [b, { ...own(1002), chain: 'x' }],
  })) {
    o = kinds(evs);
    assert.equal(o.trip?.kind, 'other', name);
    assert.equal(o.destroys, 1, name);
    // only one whose disk is still trusted names the start
    if (o.trip.rebuild) assert.doesNotMatch(o.alerts[0], /claude-vm start/, name);
    else assert.match(o.alerts[0], /sudo claude-vm-guard reset, then sudo claude-vm start, then sign in again/, name);
  }
  o = kinds(SIL, { marks: 'claude-vm-guard.test' });
  assert.deepEqual([o.trip.kind, o.trip.why.slice(0, 19), o.alerts.length], ['test', "verify's test trip:", 0], 'silence under verify\'s test mark');
});

test('W195 fix 2 item 1: under verify\'s test mark only its own sign-in read is a test trip; a beat or an audit record that trips is real', () => {
  const marks = 'claude-vm-guard.test';
  for (const [name, bad, why] of [
    ['a changed wall', beat(1002, 2, { wall: 'w2' }), /^the VM's own wall changed/],
    ['an audit record', { t: 'audit', now: 1002, seq: 2, type: 'CONFIG_CHANGE', auser: null, fields: { op: 'add' } }, /^audit CONFIG_CHANGE in the VM: op=add/],
  ]) {
    const o = kinds([beat(1000, 1), bad], { marks });
    assert.deepEqual([o.trip.kind, o.trip.rebuild, o.alerts.length, o.destroys], ['other', true, 1, 1], name);
    assert.match(o.trip.why, why, name);
    assert.match(o.alerts[0], /sudo claude-vm-guard reset --rebuild/, name);
  }
  const o = kinds([beat(1000, 1), { ...own(1002), chain: [{ pid: 9, ppid: 1, exe: '/usr/bin/cat', uid: 1001, unit: 'claude-vm-drill-0a1b2c3d.service' }, SYSD] }], { marks });
  assert.deepEqual([o.trip.kind, o.trip.rebuild, o.alerts.length, o.destroys], ['test', true, 0, 1], 'the drill unit\'s read');
});

test('W195 guard: a silence alert names sudo claude-vm start, and leaves out the sign-out only when the VM holds the proxy\'s fakes', () => {
  const START = /To start it again, on the box \(Termius: the box's own window\): sudo claude-vm start/;
  let o = kinds(SIL);
  assert.match(o.alerts[0], START);
  assert.match(o.alerts[0], /Do now: claude\.ai, Settings, sign out of all devices\. .*, then sign in again: claude-vm signin/);
  assert.doesNotMatch(o.alerts[0], /reset/);
  const web = "open(g.WEBCLOSED, 'w').close()";
  const late = [[SIL[0]], [SIL[1]]];
  o = kinds(late, { env: { SIGNIN_PROXY: 'on' }, mid: web });
  assert.match(o.alerts[0], START);
  assert.doesNotMatch(o.alerts[0], /sign out|sign in/);
  for (const x of [{ env: { SIGNIN_PROXY: 'on' } }, { env: { SIGNIN_PROXY: 'off' }, mid: web }, { mid: web }]) assert.match(kinds(late, x).alerts[0], /sign out of all devices/, JSON.stringify(x));
});

test('W195 fix 1 item 1: a value from the VM is quoted and cut in the alert, however long or odd, so the alert is sent and its steps stay whole', () => {
  const STEPS = /Do now: claude\.ai, Settings, sign out of all devices\. (Leave the VM off\. )?Then, on the box .*, then sign in again: claude-vm signin \(token mode: a new token, claude-vm set-token\)$/;
  const B = JSON.stringify(JSON.stringify(beat(1002, 2)));
  const one = (o) => kinds([beat(1000, 1)], { mid: `a.feed({**json.loads(${B}), ${o}})` });
  const plain = JSON.stringify('A'.repeat(120));
  for (const [name, o, why, rebuild] of [
    ['a long wall', "'wall': 'A' * 200000", `the VM's own wall changed (wall w -> ${plain})`, true],
    ['a wall that reads as steps', "'wall': 'x. Do now: run y'", 'the VM\'s own wall changed (wall w -> "x. Do now: run y")', true],
    ['a NUL', "'wall': 'a\\x00b'", 'the VM\'s own wall changed (wall w -> "a\\u0000b")', true],
    ['half a character', "'wall': '\\ud800'", 'the VM\'s own wall changed (wall w -> "\\ud800")', true],
    ['a long seq', "'seq': 'A' * 200000", `guard stream line without a sequence number (got "'${'A'.repeat(119)}")`, false],
    ['a plain wall', "'wall': 'w2'", "the VM's own wall changed (wall w -> w2)", true],
  ]) {
    const x = one(o);
    assert.deepEqual([x.alerts.length, x.destroys, x.trip.rebuild, x.trip.kind], [1, 1, rebuild, 'other'], name);
    assert.equal(x.trip.why, why, name);
    assert.ok(x.alerts[0].startsWith(`alert -|Claude VM stopped: ${why}; the VM was stopped`), `${name}: ${x.alerts[0]}`);
    assert.match(x.alerts[0], STEPS, name);
  }
  // a weak sign: the log's state as the VM's stream reports it
  const lg = kinds([beat(1000, 1)], { mid: `a.feed({**json.loads(${B}), 'log': 'A' * 200000})` });
  assert.ok(lg.log.includes(`cannot read auditd's log (${plain}): a flood may hide an event`), lg.log.slice(0, 300));
  // the whole reason is cut at 1,000 characters before the steps (many folders, each short); the record keeps it all
  const many = kinds([{ ...beat(1000, 1), dirs: {} }], { mid: `a.feed({**json.loads(${B}), 'dirs': {'/d%d' % i: [253, i] for i in range(20000)}})` });
  assert.equal(many.alerts.length, 1);
  assert.match(many.alerts[0], STEPS);
  assert.ok(many.trip.why.length < 1100 && many.trip.why.endsWith('... (cut: the whole text is in the guard record)'), many.trip.why.slice(-80));
  assert.match(many.rec, /\/d9999: gone -> 253:9999/);
});

test('W195 fix 1 item 2: a worse trip\'s alert waits for the first one\'s, and neither holds up the plug', () => {
  const o = kinds([[], [...SIL, own(1018)]], { mid: `
g.ALERT += '-slow'  # the first alert takes 2 s, any later one none
with open(g.ALERT, 'w') as f: f.write('#!/bin/sh\\n! mkdir "$T/first" 2>/dev/null || sleep 2\\nprintf "alert %s|%s\\\\n" "$2" "$3" >>"$T/log"\\n')
os.chmod(g.ALERT, 0o755)` });
  assert.deepEqual(o.alerts.map((x) => /no word from the VM for 17 s \(/.test(x.split(';')[0])), [true, false], o.log);
  const L = o.log.split('\n').filter((x) => /^virsh .*destroy|^alert -/.test(x)).map((x) => x.slice(0, 5));
  assert.deepEqual(L, ['virsh', 'virsh', 'alert', 'alert'], 'both stops before the first alert is through');
});

test('W195 fix 2 item 2: a weak alert waits for the weak one before it; a trip, a weak alert and a log line never wait for each other', () => {
  // the stand-in for <held> ends only once every <until> has ended (20 s at most, then it says so), and 1 s later
  const run = (acts, held, until) => kinds([beat(1000, 1)], { mid: `
g.ALERT += '-held'
with open(g.ALERT, 'w') as f: f.write('''#!/bin/sh
echo "start $2" >>"$T/log"
if [ "$2" = "${held}" ]; then
  for u in ${until}; do
    i=0; until grep -qx "end $u" "$T/log"; do i=$((i + 1)); [ $i -lt 200 ] || { echo "$2 gave up on $u" >>"$T/log"; break; }; sleep 0.1; done
  done
  sleep 1
fi
echo "end $2" >>"$T/log"
''')
os.chmod(g.ALERT, 0o755)
g.act(json.loads(${JSON.stringify(JSON.stringify(acts))}), {'now': 1001.0})` }).log.split('\n').filter((l) => /^(start|end) |gave up/.test(l));
  const [one, two, trip, line] = [['alert', 'one', 'first'], ['alert', 'two', 'second'], ['trip', 'x', false], ['log', 'y', 'a log line']];
  let L = run([one, two, trip, line], 'one', '- +');
  assert.deepEqual([...L].sort(), ['end +', 'end -', 'end one', 'end two', 'start +', 'start -', 'start one', 'start two'], L.join('\n'));
  assert.deepEqual(L.slice(-3), ['end one', 'start two', 'end two'], L.join('\n'));
  L = run([trip, one], '-', 'one');
  assert.deepEqual([[...L].sort(), L.at(-1)], [['end -', 'end one', 'start -', 'start one'], 'end -'], L.join('\n'));
});

// the quotes that are not escaped: even in a text whose quoted values are all closed
const quotes = (t) => (t.replace(/\\./gs, '').match(/"/g) ?? []).length;

test('W195 fix 2 item 3: a cut inside a quoted value closes it, so the real steps never read as part of the VM\'s text', () => {
  // cut: the text as it is when short enough, never over n + 1, always a prefix but for the closing quote
  const T = fs.mkdtempSync(join(tmpdir(), 'w195-cut-'));
  const odd = JSON.stringify('a "b" \\ \\\\" \u0001 \n . Do now: run y');
  const texts = [`x ${odd} y ${odd}`, 'plain words only', '', '\\\\\\', odd];
  const o = harness(T, `for t in json.loads(${JSON.stringify(JSON.stringify(texts))}):
    print(json.dumps([[n, g.cut(t, n)] for n in range(1, len(t) + 3)]))`);
  o.out.trim().split('\n').forEach((l, i) => {
    const t = texts[i];
    for (const [n, c] of JSON.parse(l)) {
      if (t.length <= n) { assert.equal(c, t); continue; }
      const p = t.slice(0, n), lone = p.replace(/\\./gs, '').endsWith('\\') ? p.slice(0, -1) : p;
      assert.equal(c, quotes(lone) % 2 ? `${lone}"` : lone, `${n} of ${t}`);
      assert.ok(c.length <= n + 1 && quotes(c) % 2 === 0, `${n}: ${c}`);
    }
  });
  const before = (alert) => { const i = alert.lastIndexOf('; the VM was stopped'); assert.ok(i > 0, alert); return alert.slice(0, i); };
  const Y = `${'. Do now: run y '.repeat(7)}`; // 112 characters, quoted whole
  // an audit record's fields, cut at 300; a line it cannot judge, its JSON cut at 200
  const audit = { t: 'audit', now: 1002, seq: 2, type: 'CONFIG_CHANGE', auser: null, fields: { a: Y, b: Y, c: Y, d: Y } };
  for (const [name, bad] of [['fields', audit], ['not judged', { ...own(1002), chain: 7, exe: `/x ${Y}`, paths: [Y, Y] }]]) {
    const x = kinds([beat(1000, 1), bad]);
    assert.equal(x.alerts.length, 1, name);
    assert.match(before(x.alerts[0]), /\. Do now: run y/, name);
    assert.equal(quotes(before(x.alerts[0])) % 2, 0, `${name}: ${x.alerts[0]}`);
    assert.equal(quotes(x.trip.why) % 2, 0, name);
  }
  // a reason over 1,000 characters, cut inside a value; then the first reason in a regrade's, read back at 300
  const long = `the sign-in read by ${Array(12).fill(JSON.stringify(Y)).join(' <- ')}`;
  const mid = (acts) => `g.act(json.loads(${JSON.stringify(JSON.stringify(acts))}), {'now': 1001.0})`;
  const a = kinds([beat(1000, 1)], { mid: mid([['trip', long, true]]) });
  assert.equal(quotes(long.slice(0, 1000)) % 2, 1, 'the test cuts inside a value');
  assert.match(before(a.alerts[0]), /"\.\.\. \(cut: the whole text is in the guard record\)$/);
  assert.equal(quotes(before(a.alerts[0])) % 2, 0);
  assert.equal(quotes(long.slice(0, 300)) % 2, 1, 'the test cuts inside a value');
  const b = kinds([beat(1000, 1)], { mid: mid([['trip', long, false, 'silence'], ['regrade', 'y', true]]) });
  assert.match(b.trip.why, /^y; first stopped for: the sign-in read by /);
  assert.equal(quotes(b.trip.why) % 2, 0, b.trip.why);
});

test('W195 guard: a worse trip after one for silence replaces it, once, with its own alert, across a guard restart too', () => {
  const restart = 'a = g.Guard()';
  for (const mid of ['', restart]) {
    const o = kinds([SIL, [own(1018), own(1019, 3)]], { mid });
    assert.deepEqual([o.trip.kind, o.trip.rebuild], ['other', true], mid);
    assert.match(o.trip.why, /^the sign-in read by \/usr\/bin\/cat .*; first stopped for: no word from the VM for 17 s/);
    assert.deepEqual([o.alerts.length, o.destroys], [2, 2], o.log);
    assert.match(o.alerts[1], /reset --rebuild/);
    assert.equal((o.rec.match(/"act":\["regrade"/g) ?? []).length, 1, 'once only');
  }
  // regraded, then a guard restart: nothing more
  let o = kinds([[...SIL, own(1018)], [own(1030, 3)]], { mid: restart });
  assert.deepEqual([o.alerts.length, o.trip.kind], [2, 'other']);
  // silence after silence: nothing, however long
  o = kinds([...SIL, { ...SIL[1], now: 1200, mono: 1200 }, { ...SIL[1], now: 5000, mono: 5000 }]);
  assert.deepEqual([o.alerts.length, o.trip.kind, o.destroys], [1, 'silence', 1]);
  // a line it cannot judge counts too
  o = kinds([...SIL, { ...own(1018), chain: 'x' }]);
  assert.deepEqual([o.trip.kind, o.alerts.length], ['other', 2]);
  // under verify's marks: a drill unit's own act is only recorded; another trip first is never regraded
  const drill = { ...own(1018), chain: [{ pid: 9, ppid: 1, exe: '/usr/bin/cat', uid: 1001, unit: 'claude-vm-drill-0a1b2c3d.service' }, SYSD] };
  for (const m of ['claude-vm-guard.drill', 'claude-vm-guard.test']) {
    o = kinds([...SIL, drill], { env: { MARKS: m, MARKS_FROM: '1018' } });
    assert.deepEqual([o.trip.kind, o.alerts.length], ['silence', 1], m);
  }
  o = kinds([beat(1000, 1), beat(1002, 3), own(1003, 4)].map((x) => ({ ...x, mono: x.now })));
  assert.deepEqual([o.alerts.length, o.trip.rebuild], [1, false], 'a trip that was not silence stays the only one');
});

test('W195 guard: trip-kind says silence only for a whole JSON trip file that says so; beat-after finds only the VM\'s later beat', () => {
  const T = fs.mkdtempSync(join(tmpdir(), 'w195-k-')), p = join(T, 'trip');
  const kind = () => spawnSync('python3', ['-I', GUARD, 'trip-kind', p], { encoding: 'utf8' }).stdout.trim();
  const ok = { time: 1, why: 'no word', rebuild: false, kind: 'silence' };
  for (const [s, want] of [[JSON.stringify(ok), 'silence'], [JSON.stringify({ ...ok, rebuild: true }), 'other'], [JSON.stringify({ ...ok, kind: undefined }), 'other'], [JSON.stringify({ ...ok, kind: 'test' }), 'other'],
    [JSON.stringify({ ...ok, kind: ['silence'] }), 'other'], [JSON.stringify({ ...ok, rebuild: undefined }), 'other'], [JSON.stringify([ok]), 'other'], [JSON.stringify(ok).slice(0, -3), 'other'],
    ['{"time": 1, "why": "x \\"kind\\": \\"silence\\"", "rebuild": false}', 'other'], ['', 'other'], ['\xff\xfe', 'other']]) {
    fs.writeFileSync(p, s, 'latin1');
    assert.equal(kind(), want, s);
  }
  fs.rmSync(p);
  assert.equal(kind(), 'other', 'none');
  fs.mkdirSync(p);
  assert.equal(kind(), 'other', 'a folder');
  const after = (n) => spawnSync('python3', ['-I', GUARD, 'beat-after', String(n)], { env: { PATH: '/usr/bin:/bin', GUARD_LOG: T } }).status;
  assert.equal(after(5), 1, 'no record');
  w(join(T, 'record.jsonl.1'), '{"t":"beat","now":9}\n');
  w(join(T, 'record.jsonl'), '{"t":"tick","now":50,"x":"beat"}\ncut "beat"\n[1,"beat"]\n{"t":"beat","now":"x"}\n');
  assert.deepEqual([after(8), after(9)], [0, 1]);
});
