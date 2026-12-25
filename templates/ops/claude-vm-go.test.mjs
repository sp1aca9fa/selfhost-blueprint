// Go in Claude's VM: claude-vm/go-files.txt, go-step.sh (box) and guest/go-setup.sh (VM), run whole on two throwaway
// roots (BOX_ROOT, GUEST_ROOT). A fake ssh runs the real go-setup.sh; a fake systemd-run records every property and runs
// the command, with the unit's private /tmp/go-test in a folder of its own; the Go archive is a small fake whose `go`
// records what it was started with. Not covered here: systemd's own effect, the real VM.
// CLAUDE_VM_GO_DL=<folder with Go's archive and mod/ as the module proxy lays it out>: also the real Go and the shipped
// list, end to end, with empty caches (run it without a network). CLAUDE_VM_GO_SRC: another copy of claude-vm/ to test.
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const OPS = dirname(fileURLToPath(import.meta.url));
const VM = process.env.CLAUDE_VM_GO_SRC || join(OPS, 'claude-vm');
const DL = process.env.CLAUDE_VM_GO_DL;
const WANT_ENV = { GOPROXY: 'file:///opt/claude-vm/go/current/proxy', GOSUMDB: 'off', GOTOOLCHAIN: 'local' };
const ZIP = 'www/proxy.golang.org/modernc.org/sqlite/@v/v1.2.3.zip';
let T, BOX, GUEST, FAKE, BIN, LIB, G;
const sha = (b) => createHash('sha256').update(b).digest('hex');
const read = (p) => (fs.existsSync(p) ? fs.readFileSync(p, 'utf8') : '');
const w = (p, s = '') => { fs.mkdirSync(dirname(p), { recursive: true }); fs.writeFileSync(p, s); };
const exe = (p, body) => { w(p, `#!/bin/bash\n${body}\n`); fs.chmodSync(p, 0o755); };
const f = (p) => join(FAKE, p);
const link = (p) => { try { return fs.readlinkSync(p); } catch { return null; } };
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const settings = (env) => w(join(GUEST, 'etc/claude-code/managed-settings.json'), JSON.stringify({ env }));

function setup() {
  T = fs.mkdtempSync(join(tmpdir(), 'vm-go-'));
  [BOX, GUEST, FAKE, BIN, LIB] = ['box', 'guest', 'fake', 'bin', 'lib/claude-vm'].map((d) => join(T, d));
  G = join(GUEST, 'opt/claude-vm/go');
  for (const d of [FAKE, BIN, join(BOX, 'run'), join(GUEST, 'run'), join(GUEST, 'usr/local/bin'), join(T, 'www')]) fs.mkdirSync(d, { recursive: true });
  w(join(BOX, '.box-test-root'));
  w(join(GUEST, '.guest-test-root'));
  fs.cpSync(VM, LIB, { recursive: true });
  fs.copyFileSync(join(OPS, 'box/box-common.sh'), join(T, 'lib/box-common.sh'));
  w(join(BOX, 'etc/selfhost-box/claude-vm.conf'), read(join(VM, 'claude-vm.conf.example')).replace(/^OWNER_USER=.*$/m, 'OWNER_USER=owner'));
  w(join(GUEST, 'proc/self/cgroup'), '0::/system.slice/unit.service\n');
  settings(WANT_ENV);
  exe(join(BIN, 'id'), 'echo "${FAKE_UID:-0}"');
  exe(join(BIN, 'getent'), 'echo "$2:x:1000:1000::/home/$2:/bin/bash"');
  exe(join(BIN, 'sleep'), ':');
  exe(join(BIN, 'df'), `echo Avail; cat ${f('free')} 2>/dev/null || echo 9000M`);
  exe(join(BIN, 'systemctl'), `echo "$*" >>${f('systemctl')}`);
  exe(join(BIN, 'runuser'), '[ "$1 $2 $3" = "-u nobody --" ] || exit 9\nshift 3\nFAKE_AS=nobody exec "$@"');
  exe(join(BIN, 'curl'), `echo "$FAKE_AS $*" >>${f('curl')}
if [ -e ${f('hang')} ]; then touch ${f('hanging')}; exec /usr/bin/sleep 30; fi
u="\${@: -1}"; x="${T}/www/\${u#https://}"
if [ -s ${f('flaky')} ]; then : >${f('flaky')}; head -c 5 "$x"; echo "curl: (56) cut" >&2; exit 56; fi
[ -f "$x" ] || { echo "curl: (22) error: 404" >&2; exit 22; }
exec cat "$x"`);
  exe(join(BIN, 'ssh'), `echo "$*" >>${f('ssh')}
[ ! -e ${f('ssh-down')} ] || { echo "ssh: no route" >&2; exit 255; }
while [ "$1" != sudo ]; do shift; done
[ "$2" = /usr/local/lib/claude-vm/go-setup.sh ] || exit 9
shift 2
run() { env -i "PATH=$PATH" TMPDIR=${T} GUEST_ROOT=${GUEST} ${LIB}/guest/go-setup.sh "$@"; }
if [ $# = 0 ] && [ -x ${f('tamper')} ]; then ${f('tamper')} | run; else run "$@"; fi`);
  // The unit: its arguments one a line under "== <unit>", io.max as the kernel shows a set limit, then the command.
  exe(join(BIN, 'systemd-run'), `n=; lim=
args=("$@")
while [ $# -gt 0 ]; do case "$1" in
  --unit=*) n="\${1#*=}"; shift ;;
  -p) [[ "$2" != IOWriteBandwidthMax=* ]] || lim=1; shift 2 ;;
  --*) shift ;;
  *) break ;;
esac; done
{ echo "== $n"; printf '%s\\0' "\${args[@]}" | tr '\\n\\0' ' \\n'; } >>${f('units')}
c=${GUEST}/sys/fs/cgroup/system.slice/unit.service
mkdir -p ${f('tmp')} "$c"; P=$(mktemp -d ${f('tmp')}/XXXX); mkdir "$P/go-test"
l="wbps=max riops=max wiops=max"
[ -z "$lim" ] || [ -e ${f('no-limit')} ] || l="wbps=20000000 riops=max wiops=1000"
echo "8:0 rbps=max $l" >"$c/io.max"
readlink ${G}/current >${f('current-in-')}"$n"; cat ${GUEST}/var/lib/claude-vm/go.sha >${f('marker-in-')}"$n" 2>/dev/null
if [ -e ${f('hang-')}"$n" ]; then touch ${f('hanging')}; exec /usr/bin/sleep 30; fi
exec "\${@//\\/tmp\\/go-test/$P/go-test}"`);
}
function teardown() {
  spawnSync('chmod', ['-R', 'u+w', T]); // a real module cache is read-only
  fs.rmSync(T, { recursive: true, force: true });
}
beforeEach(setup);
afterEach(teardown);

function list(lines) {
  const s = lines.map((l) => `${l}\n`).join('');
  w(join(LIB, 'go-files.txt'), s);
  return { lines, sha: sha(s) };
}
// release <version> [<shell lines run by "go run">]: a Go archive, two module files and their list, put on the fake web.
function release(ver, run = 'echo "go-test ok 42"', more = () => {}) {
  const d = join(T, `rel-${ver}`);
  exe(join(d, 'go/bin/go'), `case "$1" in
version) echo "go version go${ver} linux/amd64" ;;
env) [ ! -e ${f('look-bad')} ] || { echo odd; exit 0; }; shift; for k; do echo "\${!k}"; done ;;
run) echo "$*" >${f('run.args')}; env >${f('run.env')}; cat go.mod main.go >${f('run.src')}; ls -R "\${GOPROXY#file://}" >${f('run.proxy')}
${run} ;;
esac`);
  exe(join(d, 'go/bin/gofmt'), ':');
  more(join(d, 'go'));
  const tgz = join(d, 'x.tgz');
  assert.equal(spawnSync('tar', ['-C', d, '-czf', tgz, 'go']).status, 0);
  const files = { [`go.dev/dl/go${ver}.linux-amd64.tar.gz`]: fs.readFileSync(tgz) };
  for (const x of ['mod', 'zip']) files[`proxy.golang.org/modernc.org/sqlite/@v/v1.2.3.${x}`] = Buffer.from(`${ver} ${x}`);
  return list(Object.entries(files).map(([u, b]) => { w(join(T, 'www', u), b); return `${sha(b)} ${b.length} https://${u}`; }));
}

const ENV = () => ({ PATH: `${BIN}:/usr/bin:/bin`, BOX_ROOT: BOX, TMPDIR: tmpdir(), HOME: T });
function done(p) { return { rc: p.status, out: p.stdout + p.stderr, last: p.stdout.trimEnd().split('\n').at(-1) }; }
const step = (args = [], env = {}) => done(spawnSync(join(LIB, 'go-step.sh'), args, { encoding: 'utf8', env: { ...ENV(), ...env }, timeout: 280000 }));
const guest = (args) => done(spawnSync(join(LIB, 'guest/go-setup.sh'), args, { encoding: 'utf8', input: '', env: { PATH: ENV().PATH, GUEST_ROOT: GUEST, TMPDIR: T } }));
function pass(r, re = /^Go: PASS: go/) { assert.equal(r.rc, 0, r.out); assert.match(r.last, re); }
function fails(r, re) { assert.ok(r.rc > 0, `${r.rc} ${r.out}`); assert.match(r.last, /^Go: FAIL/, r.out); assert.match(r.out, re); }
const state = () => [link(join(G, 'current')), read(join(GUEST, 'var/lib/claude-vm/go.sha')), link(join(GUEST, 'usr/local/bin/go')), link(join(GUEST, 'usr/local/bin/gofmt'))];
const NONE = [null, '', null, null];
const versions = () => (fs.existsSync(G) ? fs.readdirSync(G).filter((x) => x !== 'current') : []);
const boxTemp = () => fs.existsSync(join(BOX, 'var/lib/selfhost-box/claude-vm-go.new'));
// unchanged <before>: what was in use still is, whole, and nothing of the failed run is left on either side.
function unchanged(before) {
  assert.deepEqual(state(), before);
  assert.deepEqual(versions(), before[0] ? [before[0]] : []);
  if (before[0]) assert.ok(fs.existsSync(join(G, 'current/go/bin/go')));
  assert.ok(!boxTemp());
}
// The recorded units: { name: [{ props: { key: [values] }, cmd: [...] }] }.
function units() {
  const o = {};
  for (const b of read(f('units')).split(/^== /m).slice(1)) {
    const [n, ...a] = b.trimEnd().split('\n'), u = { props: {}, cmd: [] };
    for (let i = 0; i < a.length; i++) {
      if (a[i] === '-p') { const [k, ...v] = a[++i].split('='); (u.props[k] ||= []).push(v.join('=')); }
      else if (!a[i].startsWith('--')) { u.cmd = a.slice(i); break; }
    }
    (o[n] ||= []).push(u);
  }
  return o;
}

test('the shipped list: 1 toolchain and 39 module files pass the parser', () => {
  assert.equal(read(join(VM, 'go-files.txt')).split('\n').filter(Boolean).length, 40);
  const r = step(); // an empty fake web: it stops at the first file, so every line was taken
  fails(r, /go1\.27\.5\.linux-amd64\.tar\.gz did not download: curl: \(22\)/);
  assert.match(r.out, /downloading go1\.27\.5 and 39 module files/);
});

test('a bad list line: FAIL before the VM is asked or anything is downloaded', () => {
  const { lines } = release('1.99.1');
  const h = 'a'.repeat(64), p = 'https://proxy.golang.org';
  const bad = ['# <sha256> <size> <address>', '', `${'a'.repeat(63)} 5 ${p}/a/@v/v1.mod`, `${'A'.repeat(64)} 5 ${p}/a/@v/v1.mod`, `${h} 0 ${p}/a/@v/v1.mod`,
    `${h} ${p}/a/@v/v1.mod`, `${h} 5 http://proxy.golang.org/a/@v/v1.mod`, `${h} 5 https://proxy.golang.org.evil.example/a/@v/v1.mod`,
    `${h} 5 https://example.com/a/@v/v1.mod`, `${h} 5 ${p}/a/../../b/@v/v1.mod`, `${h} 5 ${p}/a/@v/v1..2.mod`, `${h} 5 ${p}/a//b/@v/v1.mod`,
    `${h} 5 ${p}/a/.b/@v/v1.mod`, `${h} 5 ${p}/a/@v/v1.info`, `${h} 5 ${p}/a/@v/v1.mod?x`, `${h} 5 -K${p}/a/@v/v1.mod`, `${h} 5 ${p}/a/@v/v1.mod `,
    `${h} 5 ${p}/a$(id)/@v/v1.mod`, `${h} 5 https://go.dev/dl/go1.99.2.darwin-arm64.tar.gz`, `${h} 5 ${p}/a/@v/v1.mod\r`, `${h} 5 https://go.dev/dl/go1.99.2.linux-amd64.tar.gz`];
  for (const l of bad) { list([lines[0], l, ...lines.slice(1)]); fails(step(), /line 2 of the list/); }
  list([...lines, lines[1]]); fails(step(), /line 4 of the list .*twice/);
  list(lines.slice(1)); fails(step(), /lacks Go's archive/);
  list(lines.slice(0, 2)); fails(step(), /or modernc\.org\/sqlite's zip/);
  list([]); fails(step(), /lacks Go's archive/);
  assert.equal(read(f('curl')) + read(f('ssh')), '');
});

test('first run: in use, marked, linked; owner and modes; downloaded by nobody; nothing left on the box', () => {
  const l = release('1.99.1');
  pass(step(), /^Go: PASS: go1\.99\.1 and 2 module files/);
  const [cur, mark, go, gofmt] = state();
  assert.equal(mark, `${l.sha}\n`);
  assert.deepEqual([go, gofmt], [join(G, 'current/go/bin/go'), join(G, 'current/go/bin/gofmt')]);
  assert.deepEqual(versions(), [cur]);
  assert.deepEqual(fs.readdirSync(join(G, cur)).sort(), ['go', 'go-files.txt', 'proxy']);
  assert.equal(read(join(G, 'current/proxy/modernc.org/sqlite/@v/v1.2.3.zip')), '1.99.1 zip');
  const odd = spawnSync('find', [G, '!', '-type', 'l', '(', '-perm', '/7022', '-o', '!', '-perm', '-444', '-o', '!', '-uid', `${process.getuid()}`, ')'], { encoding: 'utf8' });
  assert.equal(odd.stdout, '');
  const c = read(f('curl')).trim().split('\n');
  assert.equal(c.length, 3);
  for (const x of c) assert.match(x, /^nobody -q .*--proto =https --proto-redir =https .*https:\/\/(go\.dev|proxy\.golang\.org)\//);
  assert.match(read(f('ssh')), /StrictHostKeyChecking=yes -o UserKnownHostsFile=\S*\/home\/owner\/\.ssh\/claude-vm\.known_hosts vmadmin@/);
  assert.ok(!boxTemp());
});

test('run again: already there, no download, no build; a marker without its Go is no "already there"', () => {
  release('1.99.1');
  pass(step());
  const before = state();
  for (const x of ['curl', 'units']) fs.rmSync(f(x));
  pass(step(), /^Go: PASS \(already there\): go1\.99\.1$/);
  assert.equal(read(f('curl')), '');
  assert.deepEqual(Object.keys(units()), ['claude-vm-go-look']);
  assert.deepEqual(state(), before);
  fs.rmSync(join(G, 'current/go/bin/go'));
  pass(step());
  assert.notEqual(state()[0], before[0]);
  assert.match(read(f('curl')), /go1\.99\.1/);
});

test('a new list replaces the old; the old one is in use until the test build passed', () => {
  const a = release('1.99.1');
  pass(step());
  const old = state()[0];
  const b = release('1.99.2');
  pass(step(), /^Go: PASS: go1\.99\.2/);
  assert.equal(read(f('current-in-claude-vm-go-test')).trim(), old);
  assert.equal(read(f('marker-in-claude-vm-go-look')).trim(), a.sha, 'the marker is the last thing written');
  assert.equal(state()[1].trim(), b.sha);
  assert.notEqual(state()[0], old);
  assert.deepEqual(versions(), [state()[0]]);
});

test('any failure on the way: FAIL, and the Go in use, its marker and links stay (or stay absent)', () => {
  const zip = () => join(T, ZIP);
  const cases = [
    [() => fs.appendFileSync(zip(), 'x'), /v1\.2\.3\.zip is larger than the list says/],
    [() => w(zip(), 'x'), /v1\.2\.3\.zip has 1 bytes, the list says/],
    [() => w(zip(), 'X'.repeat(10)), /v1\.2\.3\.zip is not the file the list pins/],
    [() => fs.rmSync(zip()), /did not download: curl: \(22\)/],
    [() => w(f('ssh-down')), /the VM does not answer over ssh \(exit 255\)/],
    [() => w(f('free'), '2047M\n'), /under 2 GB free/],
    [() => w(f('no-limit')), /no write limit \(io\.max\): nothing unpacked/],
    [() => w(f('look-bad')), /go does not answer as Claude's settings say/],
    [() => release('1.99.2', 'echo "go-test ok 41"'), /the test build did not pass/],
    [() => release('1.99.2', 'echo "no such module" >&2; exit 1'), /no such module[^]*the test build did not pass/],
    [() => release('1.99.2', 'echo "go-test ok 42"; exit 3'), /the test build did not pass/],
  ];
  for (const old of [false, true]) {
    for (const [plant, re] of cases) {
      teardown();
      setup();
      if (old) { release('1.99.1'); pass(step()); }
      const before = state();
      release('1.99.2');
      plant();
      fails(step(), re);
      unchanged(before);
    }
  }
});

test('the VM checks again: an extra, missing, changed or linked file, a cut stream or a bad archive is refused', () => {
  const tamper = (cmds) => exe(f('tamper'), `d=$(mktemp -d ${T}/tXXXX); tar -xf - -C "$d"; cd "$d"\nm=files/proxy.golang.org/modernc.org/sqlite/@v\n${cmds}\ntar -cf - *`);
  release('1.99.1');
  for (const [cmds, re] of [
    ['echo x >$m/v9.zip', /not exactly the list's/],
    ['echo x >more', /not exactly the list's/],
    ['rm $m/v1.2.3.mod', /not exactly the list's/],
    ['rm $m/v1.2.3.mod; ln -s /etc/passwd $m/v1.2.3.mod', /not exactly the list's/],
    ['echo 1.99.1 zix | head -c 10 >$m/v1.2.3.zip', /not the one the list pins/],
    ['mv go-files.txt files/l; ln -s files/l go-files.txt', /no list came/],
    ['sed -i 1d go-files.txt', /the list is odd/],
  ]) { tamper(cmds); fails(step(), re); unchanged(NONE); }
  exe(f('tamper'), 'head -c 700');
  fails(step(), /did not arrive whole/);
  unchanged(NONE);
  fs.rmSync(f('tamper'));
  release('1.99.3', undefined, (d) => fs.symlinkSync('/home/claude/x', join(d, 'bin/x')));
  fails(step(), /bin\/x is a link/);
  unchanged(NONE);
  assert.ok(!units()['claude-vm-go-test'], 'nothing refused was ever run');
  release('1.99.4', undefined, (d) => { w(join(d, 'bin/x')); fs.chmodSync(join(d, 'bin/x'), 0o6777); });
  pass(step());
  assert.equal(fs.statSync(join(G, 'current/go/bin/x')).mode & 0o7777, 0o755, 'no setuid, no write for others');
});

test('the box believes the VM only with exit 0 and its PASS line for this very list', () => {
  const l = release('1.99.1');
  const say = (first, second, rc = 0) => exe(join(BIN, 'ssh'), `case "$*" in *--check*) ${first} ;; esac; cat >/dev/null; ${second}; exit ${rc}`);
  const good = `echo "go-setup: PASS go1.99.1 ${l.sha}"`;
  say('exit 10', good); pass(step());
  say('exit 10', good, 1); fails(step(), /did not take it \(exit 1; above/);
  say('exit 10', `echo "go-setup: PASS go1.99.1 ${'b'.repeat(64)}"`); fails(step(), /did not take it/);
  say('exit 10', `${good}; echo more`); fails(step(), /did not take it/);
  say('exit 10', 'yes | head -c 9000000'); fails(step(), /did not take it/);
  say('exit 0', good); fails(step(), /answer is odd/);
  say('printf "\\033]52;c;x\\007"; exit 1', good);
  const r = step();
  fails(r, /refused \(exit 1; above: why\)/);
  assert.ok(!r.out.includes('\x1b'));
});

test('the Go values come from the installed settings; missing or for another folder: FAIL that says so, no download', () => {
  release('1.99.1');
  settings({ ...WANT_ENV, GOSUMDB: 'sum.example', GOTOOLCHAIN: 'go1.99.1' });
  pass(step());
  assert.match(read(f('run.env')), /^GOSUMDB=sum\.example$/m);
  assert.match(read(f('run.env')), /^GOTOOLCHAIN=go1\.99\.1$/m);
  // kumo-vm F4: the caches are per repo, in the phone files: not read here, the look has its own under its /tmp
  for (const x of ['GOMODCACHE=/tmp/go-test/mod', 'GOCACHE=/tmp/go-test/cache']) assert.ok(units()['claude-vm-go-look'][0].cmd.includes(x), x);
  fs.rmSync(f('curl'));
  const before = state();
  for (const k of Object.keys(WANT_ENV)) {
    for (const v of [undefined, '', 'a b', 'a\nb']) { settings({ ...WANT_ENV, [k]: v }); fails(step(), new RegExp(`have no Go part yet.*${k} is missing or odd`)); }
  }
  settings({ ...WANT_ENV, GOPROXY: 'https://proxy.golang.org' });
  fails(step(), /GOPROXY in Claude's settings is https:/);
  w(join(GUEST, 'etc/claude-code/managed-settings.json'), '{');
  fails(step(), /no Go part yet.*cannot read it/);
  fs.rmSync(join(GUEST, 'etc/claude-code/managed-settings.json'));
  fails(step(), /no Go part yet.*cannot read it/);
  assert.equal(read(f('curl')), '');
  assert.deepEqual(state(), before);
});

test('nothing the units use can be written by a session: no path under allowWrite, /home or a shared /tmp; no network, limits set', () => {
  release('1.99.1');
  pass(step());
  const u = units();
  assert.deepEqual(Object.keys(u), ['claude-vm-go-unpack', 'claude-vm-go-test', 'claude-vm-go-look']);
  const allow = JSON.parse(read(join(VM, 'guest/managed-settings.json'))).sandbox.filesystem.allowWrite.map((x) => x.replace(/^~/, '/home/claude'));
  assert.ok(allow.length >= 3);
  const cut = (s) => s.replaceAll(GUEST, '').replaceAll(LIB, '/usr/local/lib/claude-vm');
  for (const [n, [{ props, cmd }]] of Object.entries(u)) {
    for (const k of ['PrivateNetwork', 'PrivateTmp', 'ProtectHome', 'NoNewPrivileges']) assert.deepEqual(props[k], ['yes'], `${n} ${k}`);
    assert.deepEqual(props.ProtectSystem, ['strict']);
    for (const x of cmd) assert.doesNotMatch(x, /\$\{|\$\$|^\$/, 'systemd-run would fill it in itself');
    assert.deepEqual(props.IOWriteBandwidthMax?.map(cut), ['/opt/claude-vm 20M']);
    assert.deepEqual(props.IOWriteIOPSMax?.map(cut), ['/opt/claude-vm 1000']);
    for (const k of ['CPUQuota', 'MemoryMax', 'RuntimeMaxSec', 'CPUWeight']) assert.match(props[k]?.[0] ?? '', /^[1-9]/, `${n} ${k}`);
    const used = [...cmd, ...(props.ReadWritePaths ?? [])].flatMap((x) => [...cut(x).matchAll(/(?<![\w"$.}])\/[\w./-]+/g)].map((m) => m[0].replace(/^\/+/, '/')));
    assert.ok(used.length >= 3, used.join());
    for (const p of used) {
      for (const a of [...allow, '/home', '/run/user', '/var/tmp', '/dev/shm']) assert.ok(p !== a && !p.startsWith(`${a}/`), `${n} uses ${p}`);
    }
  }
  const t = u['claude-vm-go-test'][0], env = Object.fromEntries(t.cmd.filter((x) => /^[A-Z]+=/.test(x)).map((x) => [x.split('=')[0], x.slice(x.indexOf('=') + 1)]));
  assert.deepEqual([t.props.User, t.props.Group, t.cmd.slice(0, 2)], [['claude'], ['claude'], ['/usr/bin/env', '-i']]);
  for (const k of ['HOME', 'TMPDIR', 'GOPATH', 'GOMODCACHE', 'GOCACHE']) assert.match(env[k], /^\/tmp\/go-test(\/|$)/, k);
  // the slice guest-setup.sh caps (claude-work.slice): sessions and build share one memory limit
  assert.deepEqual(t.props.Slice, ['system-claude\\x2drc.slice']);
  assert.ok(read(join(VM, 'guest/guest-setup.sh')).includes(`'${t.props.Slice[0]}'`));
  assert.match(cut(env.GOPROXY), /^file:\/\/\/opt\/claude-vm\/go\/[0-9]+\.[0-9]+\/proxy$/);
  assert.match(read(f('run.args')), /^run -mod=mod \.$/m);
  assert.match(read(f('run.src')), /^go 1\.99\.1\n\nrequire modernc\.org\/sqlite v1\.2\.3$/m);
  assert.match(read(f('run.proxy')), /v1\.2\.3\.zip/);
  const l = u['claude-vm-go-look'][0];
  assert.deepEqual(l.props.User, ['claude']);
  assert.deepEqual(l.cmd.slice(-3), ['/bin/sh', '-c', 'go version && go env GOPROXY GOSUMDB GOTOOLCHAIN && command -v gofmt']);
});

// Every path with its kind, mode, size, link target and times (nanoseconds).
function tree(root) {
  const p = spawnSync('find', [root, '-printf', '%P|%y|%m|%s|%l|%T@|%C@\n'], { encoding: 'utf8' });
  return new Map(p.stdout.trim().split('\n').map((l) => [l.split('|')[0], l]));
}
test("writes: only its own folder, the two links, the marker and the lock; nothing the guard's -w rules watch, folder times included", () => {
  const watched = read(join(VM, 'guest/claude-guard.rules')).split('\n').map((l) => l.match(/^-w (\S+)/)?.[1]).filter(Boolean);
  assert.ok(watched.length > 10);
  for (const p of watched) {
    if (fs.existsSync(join(GUEST, p))) continue;
    if (/\.(json|env|service|preload)$|stream$/.test(p)) w(join(GUEST, p)); else fs.mkdirSync(join(GUEST, p), { recursive: true });
  }
  const a = tree(GUEST);
  release('1.99.1'); pass(step());
  release('1.99.2'); pass(step());
  assert.equal(guest(['--remove']).rc, 0);
  release('1.99.3'); pass(step());
  const own = /^(opt(\/claude-vm(\/go(\/.*)?)?)?|usr\/local\/bin(\/(go|gofmt))?|var(\/lib(\/claude-vm(\/go\.sha)?)?)?|run(\/claude-vm-go\.lock)?|sys(\/.*)?)$/;
  const b = tree(GUEST), changed = [...new Set([...a.keys(), ...b.keys()])].filter((k) => k && a.get(k) !== b.get(k));
  assert.ok(changed.includes('usr/local/bin/go'));
  for (const k of changed) {
    assert.match(k, own);
    for (const p of watched) assert.ok(`/${k}` !== p && !`/${k}`.startsWith(`${p}/`), `/${k} is watched (${p})`);
  }
});

const hanging = async (h) => { for (let i = 0; i < 600 && !fs.existsSync(f('hanging')); i++) await wait(25); assert.ok(fs.existsSync(f('hanging')), h); };
// started: the step in a process group of its own, killed after the test whatever its outcome.
const groups = [];
const started = (stdio) => { const p = spawn(join(LIB, 'go-step.sh'), [], { env: ENV(), stdio, detached: true }); groups.push(p.pid); return p; };
afterEach(() => { for (const g of groups.splice(0)) try { process.kill(-g, 'SIGKILL'); } catch { /* all gone */ } });
// The scripts themselves (not their own subshells, which outlive a kill): bash on the script, no such parent.
function scripts() {
  const ps = spawnSync('ps', ['-eo', 'pid=,ppid=,args='], { encoding: 'utf8' }).stdout.split('\n').map((l) => l.trim().match(/^(\d+) +(\d+) (.*)$/)).filter(Boolean);
  const ours = ps.filter(([, , , a]) => /^(\/usr\/bin\/env )?(\/bin\/|\/usr\/bin\/)?bash /.test(a) && a.includes(`${LIB}/`) && /go-(step|setup)\.sh/.test(a));
  const of = (a) => a.match(/go-(step|setup)\.sh/)[1];
  return ours.filter(([, , pp, a]) => !ours.some(([, q, , b]) => q === pp && of(a) === of(b))).map((x) => Number(x[1]));
}
test('what a killed run left (folders, half links, a child that lives on) blocks nothing and goes', async () => {
  release('1.99.1');
  pass(step());
  w(join(G, '123.4/go/x')); w(join(G, 'current.new')); w(join(GUEST, 'usr/local/bin/go.new')); w(join(GUEST, 'var/lib/claude-vm/go.sha.new'));
  w(join(BOX, 'var/lib/selfhost-box/claude-vm-go.new/files/x'));
  // Killed (so no trap runs) in a download, then in the VM's unpack and test units; what each waited for lives on.
  let v = 2;
  for (const h of ['hang', 'hang-claude-vm-go-unpack', 'hang-claude-vm-go-test']) {
    const before = state();
    release(`1.99.${v++}`);
    w(f(h));
    const p = started('ignore');
    await hanging(h);
    const pids = scripts();
    assert.ok(pids.includes(p.pid) && pids.length === (h === 'hang' ? 1 : 2), `${h}: ${pids}`);
    for (const x of pids) process.kill(x, 'SIGKILL');
    await wait(100);
    assert.deepEqual(state(), before, h);
    fs.rmSync(f(h));
    fs.rmSync(f('hanging'));
    pass(step());
    try { process.kill(-p.pid, 'SIGKILL'); } catch { /* all gone */ }
  }
  assert.deepEqual(versions(), [state()[0]]);
  assert.match(read(f('systemctl')), /^stop claude-vm-go-unpack\.service claude-vm-go-test\.service claude-vm-go-look\.service$/m);
  assert.deepEqual(fs.readdirSync(join(GUEST, 'usr/local/bin')).sort(), ['go', 'gofmt']);
  assert.deepEqual(fs.readdirSync(join(GUEST, 'var/lib/claude-vm')), ['go.sha']);
  assert.ok(!boxTemp());
});

test('one run at a time, on the box and in the VM; stopped by a signal: FAIL last, the Go in use stays', async () => {
  release('1.99.1');
  pass(step());
  const before = state();
  for (const [l, re] of [[join(BOX, 'run/selfhost-box/claude-vm-go.lock'), /another run of this step is still at work/], [join(GUEST, 'run/claude-vm-go.lock'), /still at work in the VM/]]) {
    const p = spawn('flock', [l, '-c', 'echo held; read x'], { stdio: ['pipe', 'pipe', 'ignore'] });
    const end = new Promise((r) => p.once('close', r));
    try {
      await new Promise((r) => p.stdout.once('data', r));
      fails(step(), re);
    } finally { // a failed assertion must not leave the holder: node would wait for it
      p.stdin.end('\n');
      await end;
    }
  }
  release('1.99.2');
  w(f('hang'));
  const p = started(['ignore', 'pipe', 'ignore']);
  let out = '';
  p.stdout.on('data', (d) => { out += d; });
  const end = new Promise((r) => p.once('close', r));
  await hanging('hang');
  process.kill(-p.pid, 'SIGTERM');
  assert.equal(await end, 1);
  assert.match(out.trimEnd().split('\n').at(-1), /^Go: FAIL: /);
  unchanged(before);
});

test('the last line is Go: PASS or Go: FAIL whatever stops it; a cut download is tried again', () => {
  release('1.99.1');
  fails(step(['--force']), /usage/);
  fails(step([], { FAKE_UID: '1000' }), /run as root/);
  fails(step([], { BOX_ROOT: join(T, 'www') }), /BOX_ROOT is set/);
  w(f('flaky'), 'x');
  pass(step());
  assert.equal(read(f('curl')).trim().split('\n').length, 4);
  fs.rmSync(join(LIB, 'go-files.txt'));
  fails(step(), /go-files\.txt is missing/);
  fs.rmSync(join(LIB, 'claude-vm-common.sh'));
  fails(step(), /stopped before its end/);
});

test("--remove takes exactly the step's own things; a go of someone else's is neither replaced nor removed", () => {
  release('1.99.1');
  pass(step());
  w(join(GUEST, 'usr/local/bin/other'));
  assert.equal(guest(['--remove']).last, 'go-setup: removed');
  assert.deepEqual(state(), NONE);
  assert.ok(!fs.existsSync(G) && fs.existsSync(join(GUEST, 'usr/local/bin/other')));
  assert.equal(guest(['--remove']).rc, 0, 'again: nothing to do');
  w(join(GUEST, 'usr/local/bin/gofmt'), 'theirs');
  fs.rmSync(f('curl'));
  fails(step(), /gofmt is there and not from this step/);
  assert.equal(read(f('curl')), '');
  assert.equal(guest(['--remove']).rc, 0);
  assert.equal(read(join(GUEST, 'usr/local/bin/gofmt')), 'theirs');
  for (const a of [['--check'], ['--check', 'x'], ['--x'], ['--remove', 'y']]) assert.equal(guest(a).rc, 1);
});

test('real curl: an https redirect to another host is followed, one to http refused even with the right file behind it', async () => {
  const l = release('1.99.1');
  const c = join(T, 'cert');
  const o = spawnSync('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes', '-days', '2', '-subj', '/CN=t', '-addext',
    'subjectAltName=DNS:go.dev,DNS:proxy.golang.org,DNS:storage.googleapis.com', '-keyout', `${c}.key`, '-out', `${c}.pem`], { encoding: 'utf8' });
  assert.equal(o.status, 0, o.stderr);
  // go.dev and the proxy only redirect; the bytes are at the storage host, over https and http.
  w(join(T, 'srv.mjs'), `import https from 'node:https'; import http from 'node:http'; import fs from 'node:fs';
const [, , dir, cert, mode] = process.argv, st = 'storage.googleapis.com';
const h = (q, a) => {
  const host = q.headers.host.split(':')[0];
  if (host !== st) { a.writeHead(302, { location: (fs.existsSync(mode) ? 'http://' : 'https://') + st + '/' + host + q.url }); a.end(); return; }
  fs.appendFileSync(dir + '/../served', (q.socket.encrypted ? 'https ' : 'http ') + q.url + '\\n');
  a.end(fs.readFileSync(dir + q.url));
};
const s = https.createServer({ key: fs.readFileSync(cert + '.key'), cert: fs.readFileSync(cert + '.pem') }, h).listen(0, '127.0.0.1', () => {
  const p = http.createServer(h).listen(0, '127.0.0.1', () => console.log(s.address().port, p.address().port));
});`);
  const srv = spawn(process.execPath, [join(T, 'srv.mjs'), join(T, 'www'), c, f('to-http')], { stdio: ['ignore', 'pipe', 'inherit'] });
  try {
    const [s, p] = String(await new Promise((r) => srv.stdout.once('data', r))).trim().split(' ');
    exe(join(BIN, 'curl'), `exec /usr/bin/curl "$@" --cacert ${c}.pem --connect-to :443:127.0.0.1:${s} --connect-to :80:127.0.0.1:${p}`);
    pass(step());
    assert.equal(read(join(T, 'served')).trim().split('\n').filter((x) => x.startsWith('https ')).length, l.lines.length);
    const before = state();
    release('1.99.2');
    w(f('to-http'));
    fs.rmSync(join(T, 'served'));
    fails(step(), /did not download: curl: \(1\)/);
    assert.equal(read(join(T, 'served')), '');
    unchanged(before);
  } finally { srv.kill(); }
});

test('the real Go and only the listed files, empty caches: "go-test ok 42", switched, then already there', { skip: !DL && 'set CLAUDE_VM_GO_DL' }, () => {
  fs.symlinkSync(join(DL, 'mod'), join(T, 'www/proxy.golang.org'));
  fs.mkdirSync(join(T, 'www/go.dev'));
  fs.symlinkSync(DL, join(T, 'www/go.dev/dl'));
  pass(step(), /^Go: PASS: go1\.27\.5 and 39 module files are in the VM$/);
  pass(step(), /^Go: PASS \(already there\): go1\.27\.5$/);
});
