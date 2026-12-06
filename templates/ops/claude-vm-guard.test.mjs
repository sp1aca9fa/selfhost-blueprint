// G52 (private/actions/detail/G52.md): the guard of Claude's VM. Part 2's stream in the guest
// (guest/claude-guard-stream.py), fed audit records on stdin, its port a file, /proc a fake tree.
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const STREAM = join(HERE, 'claude-vm/guest/claude-guard-stream.py');
let T;
const w = (p, s = '') => { fs.mkdirSync(dirname(p), { recursive: true }); fs.writeFileSync(p, s); };
const hex = (s) => Buffer.from(s).toString('hex').toUpperCase();
beforeEach(() => { T = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), 'claude-vm-guard-'))); });
afterEach(() => fs.rmSync(T, { recursive: true, force: true }));

// pid: [ppid, exe, uid, cgroup]
function procTree(tree) {
  w(join(T, 'proc/sys/kernel/random/boot_id'), 'b00t-1d\n');
  for (const [pid, [ppid, exe, uid, cg]] of Object.entries(tree)) {
    const d = join(T, 'proc', pid);
    w(join(d, 'stat'), `${pid} (a (b) c) S ${ppid} 1 1 0\n`); // a comm with ") " in it
    if (exe) fs.symlinkSync(exe, join(d, 'exe'));
    w(join(d, 'status'), `Name:\tx\nUid:\t${uid}\t${uid}\t${uid}\t${uid}\n`);
    w(join(d, 'cgroup'), `0::${cg}\n`);
  }
}

function stream(input, bin = {}) {
  const B = join(T, 'bin');
  const fakes = {
    nft: 'echo "table inet claude_guest_wall { }"',
    auditctl: `case "$1" in -s) printf 'enabled 2\\nfailure 1\\nlost 7\\n' ;; -l) printf -- '-w /a -p rwa -k g52-cred\\n-a always,exit -S ptrace -k g52-mem\\nNo rules\\n' ;; esac`,
    ...bin,
  };
  for (const [n, body] of Object.entries(fakes)) { w(join(B, n), `#!/bin/bash\n${body}\n`); fs.chmodSync(join(B, n), 0o755); }
  const port = join(T, 'port');
  w(port);
  const p = spawnSync('python3', ['-I', STREAM], {
    input, encoding: 'utf8', timeout: 30000,
    env: { PATH: `${B}:/usr/bin:/bin`, GUARD_PORT: port, GUARD_AUDIT: '-', GUARD_PROC: join(T, 'proc'), GUARD_BEAT: '60' },
  });
  return { code: p.status, err: p.stderr, lines: fs.readFileSync(port, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) };
}

test('G52 stream: a first beat, then one line per g52 event with its process chain, audit trail records, and audit-lost when the socket closes', () => {
  procTree({
    1: [0, '/usr/lib/systemd/systemd', 0, '/init.scope'],
    500: [1, '/usr/bin/bash', 1001, '/system.slice/claude-rc@saku.service'],
    900: [500, '/usr/bin/cat', 1001, '/system.slice/claude-rc@saku.service'],
  });
  const at = 'msg=audit(1765000000.123:41):';
  const input = [
    `type=SYSCALL ${at} arch=c000003e syscall=257 success=yes exit=3 ppid=500 pid=900 auid=4294967295 uid=1001 comm="cat" exe="/usr/bin/cat" key="g52-cred"`,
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
  assert.deepEqual([b.audit, b.klost, b.rules, b.lost], [2, 7, 2, 0]);
  assert.deepEqual({ ...e, seq: 0 }, {
    t: 'event', time: 1765000000.123, serial: '41', keys: ['g52-cred'], syscall: '257', success: 'yes', pid: 900,
    auid: '4294967295', uid: '1001', exe: '/usr/bin/cat', comm: 'cat', paths: ['/home/claude/.claude/.credentials.json'], seq: 0,
    chain: [
      { pid: 900, ppid: 500, exe: '/usr/bin/cat', uid: 1001, unit: 'claude-rc@saku.service' },
      { pid: 500, ppid: 1, exe: '/usr/bin/bash', uid: 1001, unit: 'claude-rc@saku.service' },
      { pid: 1, ppid: 0, exe: '/usr/lib/systemd/systemd', uid: 0, unit: 'init.scope' },
    ],
  });
  assert.deepEqual([a.type, a.fields.op, a.fields.key], ['CONFIG_CHANGE', 'remove_rule', 'g52-cred']);
  // the event without EOE went out at the end; its process already gone
  assert.deepEqual([e2.keys, e2.comm, e2.paths, e2.chain], [['g52-mem'], 'ga db', ['/tmp/a b'], [{ pid: 4242, gone: true }]]);
  assert.equal(lost.why, 'the audit socket closed');
});

test('G52 stream: a beat says what it cannot read (no nft table, no auditctl) instead of guessing', () => {
  procTree({ 1: [0, '/usr/lib/systemd/systemd', 0, '/init.scope'] });
  const { lines } = stream('', { nft: 'exit 1', auditctl: 'exit 1' });
  assert.deepEqual([lines[0].wall, lines[0].audit, lines[0].klost, lines[0].rules], [null, null, null, null]);
  assert.equal(lines.at(-1).t, 'audit-lost');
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
