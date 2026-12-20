// a123 (Claude's terminal from the phone), the VM side: the tmux conf's allow-list, one window argv, the unit, the
// attach script, the shell gate and no-editor, sshd_apply (D8), the route's setup and phone-off, the guard's chain,
// the term settings file, the term-window op's usage. No tmux server runs here (the sandbox blocks unix sockets):
// term-rehearse/rehearse-tmux.sh runs the conf on a real tmux, vm-verify-ops term-window in the VM.
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const OPS = dirname(fileURLToPath(import.meta.url));
const VM = join(OPS, 'claude-vm');
const GUEST = join(VM, 'guest');
const read = (p) => (fs.existsSync(p) ? fs.readFileSync(p, 'utf8') : '');
const w = (p, s = '') => { fs.mkdirSync(dirname(p), { recursive: true }); fs.writeFileSync(p, s); };
const exe = (p, body) => { w(p, `#!/bin/bash\n${body}\n`); fs.chmodSync(p, 0o755); };
const CONF = read(join(GUEST, 'claude-term.tmux.conf'));
const ATTACH = read(join(GUEST, 'claude-term-attach.sh'));
const UNIT = read(join(GUEST, 'claude-term@.service'));
const UPATH = UNIT.match(/^Environment=HOME=\S+ COREPACK_HOME=\S+ PATH=(\S+)$/m)?.[1];
const GATE = '/usr/local/lib/claude-vm/term-bash/bash', NOED = '/usr/local/lib/claude-vm/no-editor';
const PINNED = [`SHELL=${GATE}`, `CLAUDE_CODE_SHELL=${GATE}`, `EDITOR=${NOED}`, `VISUAL=${NOED}`, `BROWSER=${NOED}`];
const KEY = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIPhoneKeyOfTheOwnerForTheTermRouteOnly0123456789ab';
const BOX = '192.168.123.1';

let T;
beforeEach(() => { T = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), 'claude-vm-phone-'))); });
afterEach(() => fs.rmSync(T, { recursive: true, force: true }));

// --- the conf: every default key removed, the 42 bindings only, nothing that runs a command or reads a prompt ---
const binds = () => CONF.split('\n').filter((l) => l.startsWith('bind '));
test('a123 conf: unbinds every table, then the 42 allowed bindings and no other command', () => {
  const lines = CONF.split('\n').filter((l) => l.trim() && !l.startsWith('#'));
  assert.deepEqual(lines.slice(0, 4), ['unbind -a -T root', 'unbind -a -T prefix', 'unbind -a -T copy-mode', 'unbind -a -T copy-mode-vi']);
  for (const l of lines) assert.match(l, /^(unbind -a -T \S+|set -g [a-z-]+ .+|server-access -[aw] vmterm|bind -T (prefix|copy-mode|copy-mode-vi) \S+ .+)$/, l);
  assert.equal(binds().length, 42);
  const want = [
    ...['d detach-client', 'n next-window', 'p previous-window', '[ copy-mode', 'PageUp copy-mode -u'].map((x) => `prefix ${x}`),
    ...[...'0123456789'].map((n) => `prefix ${n} select-window -t :=${n}`),
  ];
  for (const x of want) assert.ok(binds().includes(`bind -T ${x}`), x);
  for (const l of binds().filter((x) => /^bind -T copy-mode(-vi)? /.test(x))) assert.match(l, /^bind -T copy-mode(-vi)? \S+ send -X (cursor-(up|down|left|right)|page-(up|down)|halfpage-(up|down)|start-of-line|end-of-line|history-(top|bottom)|cancel)$/, l);
  assert.equal(binds().filter((l) => l.startsWith('bind -T prefix c ')).length, 1);
  assert.equal(new Set(binds().map((l) => l.split(' ').slice(2, 4).join(' '))).size, 42, 'no key bound twice');
  // nothing that runs a command, a hook or a prompt; no #() format anywhere (it runs a shell)
  assert.doesNotMatch(CONF, /#\(/);
  for (const bad of ['set-hook', 'source-file', 'command-prompt', 'choose-', 'customize-mode', 'display-menu', 'display-popup', 'run-shell', 'if-shell', 'pipe-pane', 'copy-pipe', 'confirm-before', 'respawn']) {
    assert.ok(!lines.some((l) => l.includes(bad)), bad);
  }
  const opt = (k) => lines.find((l) => l.startsWith(`set -g ${k} `))?.slice(`set -g ${k} `.length);
  assert.deepEqual([opt('exit-empty'), opt('default-shell'), opt('mouse'), opt('set-clipboard'), opt('allow-passthrough'), opt('update-environment'), opt('allow-rename')],
    ['off', '/usr/sbin/nologin', 'off', 'off', 'off', '""', 'off']);
});

test('a123 term-keys.py: the reader verify and the rehearsal share reads tmux list-keys back against the conf', () => {
  const conf = join(T, 'c.conf');
  w(conf, CONF);
  const listed = binds().map((l) => {
    const [, , t, k, ...c] = l.split(' ');
    const key = k === 'PageUp' ? 'PPage' : k === 'PageDown' ? 'NPage' : k === '[' ? '\\[' : k;
    return `bind-key    -T ${t.padEnd(12)} ${key.padEnd(8)} ${c.join(' ').replace(/^send -X/, 'send-keys -X')}`;
  });
  const keys = (lines) => { w(join(T, 'k'), lines.join('\n') + '\n'); return spawnSync('python3', ['-I', join(GUEST, 'term-keys.py'), 'keys', conf, join(T, 'k')], { encoding: 'utf8' }); };
  let k = keys(listed);
  assert.equal(k.status, 0, k.stdout);
  assert.equal(k.stdout.trim(), '42');
  k = keys([...listed, 'bind-key    -T prefix       :        command-prompt']);
  assert.equal(k.status, 1);
  assert.match(k.stdout, /43 bindings, want 42; extra \[\('prefix', ':', 'command-prompt'\)\]/);
  k = keys(listed.slice(1));
  assert.equal(k.status, 1);
  assert.match(k.stdout, /missing/);
  k = keys([...listed, 'something else']);
  assert.equal(k.status, 1);
  const hooks = (s) => { w(join(T, 'h'), s); return spawnSync('python3', ['-I', join(GUEST, 'term-keys.py'), 'hooks', join(T, 'h')], { encoding: 'utf8' }).status; };
  assert.equal(hooks(''), 0);
  assert.equal(hooks('after-new-window\nclient-attached\n'), 0, 'listed with no command: none set');
  assert.equal(hooks('after-new-window[0] run-shell x\n'), 1);
  const o = spawnSync('python3', ['-I', join(GUEST, 'term-keys.py'), 'opts'], { encoding: 'utf8' }).stdout.trim().split('\n');
  assert.ok(o.includes('default-shell=/usr/sbin/nologin') && o.includes('exit-empty=off') && o.includes('update-environment='), o.join(' '));
});

// --- one window argv (R1-1): the conf's `c` binding and the attach script's, word for word ---
test('a123 argv: the conf and the attach script start the same window, with the five pinned variables and the unit PATH', () => {
  assert.ok(UPATH, 'the unit has its PATH line');
  const c = binds().find((l) => l.startsWith('bind -T prefix c '));
  const m = c.match(/^bind -T prefix c new-window -c \/home\/claude\/code\/@REPO@ (.+)$/);
  assert.ok(m, c);
  const confArgv = m[1].replace('@PATH@', UPATH).replace('term-@REPO@.json', 'term-R.json');
  const a = ATTACH.split('\n');
  const i = a.findIndex((l) => l.startsWith('exec "$ENV_BIN" -i "PATH=$UPATH"'));
  assert.ok(i > 0);
  assert.match(a[i], /"\$TMUX_BIN" -N -u -S "\$SOCKD\/\$r\.sock" new-session -A -s claude -c "\/home\/claude\/code\/\$r" \\$/);
  const attArgv = a[i + 1].trim().replaceAll('"', '').replace('PATH=$UPATH', `PATH=${UPATH}`).replace('term-$r.json', 'term-R.json');
  assert.equal(attArgv, confArgv);
  assert.equal(ATTACH.match(/^UPATH=(\S+)$/m)?.[1], UPATH);
  assert.deepEqual(confArgv.split(' ').slice(0, 7), ['/usr/bin/env', ...PINNED, `PATH=${UPATH}`]);
  assert.deepEqual(confArgv.split(' ').slice(7), ['/home/claude/.local/bin/claude', '--setting-sources', 'user', '--settings', '/etc/claude-code/term-R.json', '--worktree']);
});

test('a123 unit: the rc unit\'s hardening, its own conf and socket, no session of its own, started only by enable', () => {
  const rc = read(join(GUEST, 'claude-rc@.service'));
  for (const l of ['User=claude', 'WorkingDirectory=/home/claude/code/%i', 'BindPaths=-/home/claude/code/%i/.git', 'LimitCORE=0',
    'UnsetEnvironment=CLAUDE_CODE_OAUTH_TOKEN ANTHROPIC_API_KEY ANTHROPIC_AUTH_TOKEN', 'Environment=DISABLE_ERROR_REPORTING=1 DISABLE_TELEMETRY=1']) {
    assert.ok(UNIT.split('\n').includes(l), l);
    assert.ok(rc.split('\n').includes(l), `rc too: ${l}`);
  }
  assert.ok(rc.split('\n').some((l) => l.startsWith('Environment=HOME=') && l.endsWith(`PATH=${UPATH}`)), 'the same PATH as the rc unit');
  for (const l of ['Type=forking', 'AssertPathExists=/etc/claude-code/term-%i.json', 'AssertPathExists=/etc/claude-vm/term/%i.conf',
    'ExecStart=/usr/bin/tmux -f /etc/claude-vm/term/%i.conf -S /run/claude-term/%i.sock start-server',
    'ExecStartPost=/usr/bin/chmod 0660 /run/claude-term/%i.sock', // tmux's own socket is 0600: vmterm could not connect
    'ExecStop=/usr/bin/tmux -S /run/claude-term/%i.sock kill-server', 'Restart=on-failure', 'StartLimitBurst=5']) assert.ok(UNIT.split('\n').includes(l), l);
  assert.doesNotMatch(UNIT, /EnvironmentFile|new-session/);
  assert.deepEqual(read(join(GUEST, 'claude-term.tmpfiles')).split('\n').filter((l) => l && !l.startsWith('#')), ['d /run/claude-term 2750 claude claude-term -']);
  assert.ok(JSON.parse(read(join(GUEST, 'managed-settings.json'))).sandbox.filesystem.denyRead.includes('/run/claude-term'), 'sessions cannot read the socket folder');
  assert.match(read(join(GUEST, 'vm-loadtest.sh')), /-p InaccessiblePaths=-\/run\/claude-term /);
});

// --- the attach script, with its paths moved under the test folder and tmux an echo ---
let AN = 0;
function attach(args, { repos = ['saku'], proxy = 'SIGNIN_PROXY=192.168.123.1:3128', socks = ['saku'], input = '', env = {} } = {}) {
  const d = join(T, `a${AN++}`);
  fs.mkdirSync(join(d, 'run'), { recursive: true });
  w(join(d, 'term/repos'), repos.map((r) => `${r}\n`).join(''));
  if (proxy !== null) w(join(d, 'proxy.conf'), `${proxy}\n`);
  for (const s of socks) {
    const p = spawnSync('python3', ['-I', '-c', 'import socket,sys; socket.socket(socket.AF_UNIX).bind(sys.argv[1])', join(d, 'run', `${s}.sock`)]);
    if (p.status !== 0) w(join(d, 'run', `${s}.sock.nosock`)); // a sandbox with no unix sockets: -S is faked below
  }
  exe(join(d, 'tmux'), `printf "%s\\n" "$@" >${d}/argv; /usr/bin/env >${d}/env`);
  let s = ATTACH.replace(/^TERMD=\S+ SOCKD=\S+ TMUX_BIN=\S+ ENV_BIN=\S+ PROXYC=\S+$/m, `TERMD=${d}/term SOCKD=${d}/run TMUX_BIN=${d}/tmux ENV_BIN=/usr/bin/env PROXYC=${d}/proxy.conf`);
  assert.notEqual(s, ATTACH);
  if (fs.readdirSync(join(d, 'run')).some((n) => n.endsWith('.nosock'))) s = s.replace('[ -S "$SOCKD/$r.sock" ]', '[ -e "$SOCKD/$r.sock.nosock" ]');
  w(join(d, 'attach.sh'), s);
  const p = spawnSync('/bin/bash', ['-p', join(d, 'attach.sh'), ...args], { encoding: 'utf8', input, env: { PATH: '/usr/bin:/bin', ...env }, timeout: 10000 });
  // the stub tmux is a bash script: PWD, SHLVL and _ are its own
  const envl = read(join(d, 'env')).split('\n').filter((l) => l && !/^(PWD|SHLVL|_)=/.test(l)).join('\n');
  return { code: p.status, err: p.stderr, out: p.stdout, argv: read(join(d, 'argv')).split('\n').filter(Boolean), env: envl, sock: (r) => join(d, 'run', `${r}.sock`) };
}

test('a123 attach: joins or makes the repo\'s one session through the server\'s socket, a clean environment, no server of its own', () => {
  const a = attach(['saku'], { env: { TERM: 'xterm-kitty', SSH_ORIGINAL_COMMAND: 'tora-v2', LD_PRELOAD: '/x.so' } });
  assert.equal(a.code, 0, a.err);
  assert.deepEqual(a.argv.slice(0, 11), ['-N', '-u', '-S', a.sock('saku'), 'new-session', '-A', '-s', 'claude', '-c', '/home/claude/code/saku', '/usr/bin/env']);
  assert.deepEqual(a.argv.slice(-6), ['/home/claude/.local/bin/claude', '--setting-sources', 'user', '--settings', '/etc/claude-code/term-saku.json', '--worktree']);
  assert.deepEqual(a.env.split('\n').filter(Boolean).sort(), [`LANG=C.UTF-8`, `PATH=${UPATH}`, 'TERM=xterm-kitty'].sort(), 'env -i: nothing of the ssh session passes on');
  let b = attach([], { env: { SSH_ORIGINAL_COMMAND: 'saku' }, repos: ['saku', 'kanri'] });
  assert.equal(b.argv[3], b.sock('saku'), 'the hop passes the repo');
  b = attach([]);
  assert.equal(b.argv[3], b.sock('saku'), 'the only repo');
  const m = attach([], { repos: ['kanri', 'saku'], input: '2\n' });
  assert.equal(m.code, 0, m.err);
  assert.match(m.out, /^1\. kanri\n2\. saku\nrepo number: $/);
  assert.equal(m.argv[3], m.sock('saku'));
  assert.equal(attach(['saku'], { env: { TERM: 'x;rm -rf /' } }).env.split('\n').find((l) => l.startsWith('TERM=')), 'TERM=xterm-256color');
});

test('A137 attach: the menu with no answer: the refusal on a line of its own, as a person and verify read it', () => {
  const m = attach([], { repos: ['kanri', 'saku'] });
  assert.equal(m.code, 1);
  assert.equal(m.out + m.err, '1. kanri\n2. saku\nrepo number: \nclaude-term: no repo chosen\n');
});

test('a123 attach: refuses, with one line and exit 1, a name that is not a repo, a repo with no terminal, no sign-in proxy, no server, no answer', () => {
  const cases = [
    [['a;sh'], {}, /^claude-term: 'a;sh' is not a repo name$/],
    [['../x'], {}, /is not a repo name/],
    [['.hidden'], {}, /is not a repo name/],
    [['a..b'], {}, /is not a repo name/],
    [['x\u001b]0;t\u0007'], {}, /^claude-term: 'x\?\]0;t\?' is not a repo name$/],
    [['kanri'], {}, /^claude-term: 'kanri' has no phone terminal \(repos: saku\)$/],
    [['saku'], { proxy: null }, /sign-in proxy is off/],
    [['saku'], { proxy: 'SIGNIN_PROXY=off' }, /sign-in proxy is off/],
    [['saku'], { socks: [] }, /^claude-term: claude-term@saku is not running/],
    [[], { repos: ['kanri', 'saku'] }, /^claude-term: no repo chosen$/],
    [[], { repos: ['kanri', 'saku'], input: '3\n' }, /no repo chosen/],
    [[], { repos: ['kanri', 'saku'], input: '0\n' }, /no repo chosen/],
    [[], { repos: ['kanri', 'saku'], input: '1;sh\n' }, /no repo chosen/],
    [['saku'], { repos: [] }, /no repo has a phone terminal/],
  ];
  for (const [args, o, re] of cases) {
    const a = attach(args, o);
    assert.equal(a.code, 1, `${args}: ${a.err}`);
    assert.match(a.err.trim(), re, String(args));
    assert.deepEqual(a.argv, [], `${args}: tmux not run`);
  }
});

// --- the gate (D7) and no-editor, as copies reading a test net/dev and logging to a file ---
let GN = 0;
function gate(netdev, args) {
  const d = join(T, `g${GN++}`);
  if (netdev !== null) w(join(d, 'net-dev'), netdev);
  exe(join(d, 'logger'), `echo "$*" >>${d}/logged`);
  const src = read(join(GUEST, 'term-bash/bash'));
  const s = src.replace(/^NETDEV=\S+ LOGGER=\S+ BASH_BIN=\S+$/m, `NETDEV=${d}/net-dev LOGGER=${d}/logger BASH_BIN=/bin/bash`);
  assert.notEqual(s, src);
  w(join(d, 'bash'), s);
  fs.chmodSync(join(d, 'bash'), 0o755);
  const p = spawnSync(join(d, 'bash'), args, { encoding: 'utf8', env: { PATH: '/nonexistent', BASH_ENV: join(d, 'planted') }, timeout: 10000 });
  return { code: p.status, out: p.stdout, err: p.stderr, logged: read(join(d, 'logged')) };
}
const HEAD = 'Inter-|   Receive                                                |  Transmit\n face |bytes    packets errs drop fifo frame compressed multicast|bytes    packets errs drop fifo colls carrier compressed\n';
const IF = (n) => `${n.padStart(6)}: 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0\n`;
test('a123 gate: runs bash in a namespace with only lo (the sandbox), refuses with 126 outside it, answers --version', () => {
  const inside = gate(HEAD + IF('lo'), ['-c', 'echo in']);
  assert.deepEqual([inside.code, inside.out, inside.logged], [0, 'in\n', '']);
  for (const [what, nd] of [['eth', HEAD + IF('lo') + IF('enp1s0')], ['no lo', HEAD + IF('enp1s0')], ['empty', HEAD], ['unreadable', null], ['two lo', HEAD + IF('lo') + IF('lo')]]) {
    const g = gate(nd, ['-c', 'echo ran']);
    assert.equal(g.code, 126, what);
    assert.equal(g.out, '', what);
    assert.match(g.err, /^claude-vm: no shell outside the sandbox on Claude's terminal from the phone/, what);
    assert.equal(g.logged, '-t claude-term-shell refused kind=other\n', what);
  }
  // (triage 2 fix 1) the refusal's kind: step 8's `!` probe, a managed hook, anything else
  for (const [args, k] of [[['-c', 'touch /home/claude/.term-bang-0a1b2c3d'], 'bang'], [['-c', '/usr/bin/env -i PATH=/usr/bin:/bin /etc/claude-code/hooks/dispatch base stop-gate.mjs || true'], 'hook'],
    [['-c', 'echo /home/claude/.term-bang-x /etc/claude-code/hooks/dispatch'], 'bang'], [['-l', '-c', 'cat /etc/claude-code/hooks/x'], 'other']]) {
    const g = gate(HEAD + IF('lo') + IF('enp1s0'), args);
    assert.equal(g.code, 126, k);
    assert.equal(g.logged, `-t claude-term-shell refused kind=${k}\n`, args.join(' '));
  }
  const v = gate(HEAD + IF('enp1s0'), ['--version']);
  assert.equal(v.code, 0);
  assert.match(v.out, /GNU bash/);
  assert.equal(gate(HEAD + IF('enp1s0'), ['--version', '-c', 'echo x']).code, 126, 'only --version alone');
  assert.match(read(join(GUEST, 'term-bash/bash')), /^#!\/bin\/bash -p\n/);
  assert.equal(fs.statSync(join(GUEST, 'term-bash/bash')).mode & 0o111, 0o111);
});

test('a123 no-editor: logs one refusal and fails; nothing runs', () => {
  const d = join(T, 'e');
  exe(join(d, 'logger'), `echo "$*" >>${d}/logged`);
  const src = read(join(GUEST, 'no-editor'));
  assert.match(src, /^#!\/bin\/bash -p\n/);
  w(join(d, 'ed'), src.replace('/usr/bin/logger ', `${d}/logger `));
  fs.chmodSync(join(d, 'ed'), 0o755);
  const p = spawnSync(join(d, 'ed'), ['/home/claude/x.md'], { encoding: 'utf8' });
  assert.equal(p.status, 1);
  assert.equal(read(join(d, 'logged')), '-t claude-term-editor refused\n');
  assert.equal(fs.statSync(join(GUEST, 'no-editor')).mode & 0o111, 0o111);
});

// --- sshd_apply (D8): a stub sshd reads the config and its includes; systemctl logs ---
const SSHD = `#!/usr/bin/env python3
import glob, os, sys
a = sys.argv[1:]; root = os.environ.get("SSHD_ROOT") or os.environ["GUEST_ROOT"]; fake = os.environ["FAKE"]
open(fake + "/log", "a").write("sshd " + " ".join(a) + "\\n")
cfg = a[a.index("-f") + 1] if "-f" in a else root + "/etc/ssh/sshd_config"
real = "-f" not in a
def lines(p):
    for l in open(p):
        w = l.split(None, 1)
        if not w or w[0].startswith("#"):
            continue
        if w[0] == "Include":
            pat = w[1].strip()
            for f in sorted(glob.glob(root + pat if pat.startswith("/etc/") else pat)):
                yield from lines(f)
        else:
            yield w[0].lower(), (w[1].strip() if len(w) > 1 else "")
L = list(lines(cfg))
if real and os.path.exists(fake + "/real-fails") and any("vmterm" in v for k, v in L):
    print("real config refused"); sys.exit(255)
if any(k == "bad" for k, _ in L):
    print("line 1: Bad configuration option: bad"); sys.exit(255)
if a[0] == "-t":
    sys.exit(0)
seen = set()
for k, v in L:
    if k == "allowusers":
        for x in v.split():
            print("allowusers " + x)
    elif k not in seen:
        seen.add(k); print(k + " " + v)
`;
function sshdTree() {
  const R = join(T, 'r'), F = join(T, 'f'), B = join(T, 'b');
  w(join(R, 'etc/ssh/sshd_config'), 'PasswordAuthentication no\nInclude /etc/ssh/sshd_config.d/*.conf\n');
  w(join(R, 'etc/ssh/sshd_config.d/10-claude-vm.conf'), `PermitRootLogin no\nAllowUsers vmadmin@${BOX} vmfetch@${BOX}\n`);
  fs.mkdirSync(F, { recursive: true });
  w(join(B, 'sshd'), SSHD); fs.chmodSync(join(B, 'sshd'), 0o755);
  exe(join(B, 'systemctl'), 'echo "systemctl $*" >>"$FAKE/log"; if [ -f "$FAKE/kill-at-reload" ] && [ "$1" = try-reload-or-restart ]; then rm -f "$FAKE/kill-at-reload"; kill -TERM "$PPID"; fi; [ ! -f "$FAKE/reload-fails" ]');
  return { R, F, B, D: join(R, 'etc/ssh/sshd_config.d/10-claude-vm.conf') };
}
function apply(t, body) {
  const s = `set -uo pipefail\n. ${JSON.stringify(join(GUEST, 'sshd-apply.sh'))}\ntrap 'sshd_recover' EXIT\ntrap 'exit 143' TERM\n` +
    `SAME=("user=vmadmin,host=x,addr=${BOX}") IGN=(allowusers) MUST=("user=vmterm,host=x,addr=${BOX}|allowusers vmterm@${BOX}")\n${body}\n`;
  const p = spawnSync('/bin/bash', ['-c', s], { encoding: 'utf8', env: { PATH: `${t.B}:/usr/bin:/bin`, SSHD_ROOT: t.R, FAKE: t.F, TMPDIR: T }, timeout: 20000 });
  return { code: p.status, out: p.stdout + p.stderr, log: read(join(t.F, 'log')).split('\n').filter(Boolean) };
}
const reloads = (log) => log.filter((l) => l === 'systemctl try-reload-or-restart ssh.service').length;
const WANT = `PermitRootLogin no\nAllowUsers vmadmin@${BOX} vmfetch@${BOX} vmterm@${BOX}\n`;

test('a123 sshd_apply: a proven change placed with one reload; the same file leaves sshd alone; no temp or marker left', () => {
  const t = sshdTree(), old = read(t.D);
  w(join(T, 'cand'), WANT);
  let a = apply(t, `sshd_apply ${t.D} ${join(T, 'cand')} && echo "did=$SA_DID"`);
  assert.equal(a.code, 0, a.out);
  assert.match(a.out, /did=applied/);
  assert.equal(read(t.D), WANT);
  assert.equal(fs.statSync(t.D).mode & 0o777, 0o644);
  assert.equal(reloads(a.log), 1);
  assert.ok(a.log.some((l) => /^sshd -T -f \S+\/\.sshd-apply\.\w+\/sshd_config -C user=vmterm/.test(l)), 'the candidate proven in a copy first');
  assert.ok(a.log.some((l) => l === `sshd -T -C user=vmterm,host=x,addr=${BOX}`), 'then on the real config');
  assert.deepEqual(fs.readdirSync(join(t.R, 'etc/ssh')).sort(), ['sshd_config', 'sshd_config.d']);
  assert.ok(!fs.existsSync(join(t.R, 'var/lib/claude-vm/sshd-apply.pending')));
  fs.rmSync(join(t.F, 'log'));
  a = apply(t, `sshd_apply ${t.D} ${join(T, 'cand')} && echo "did=$SA_DID"`);
  assert.match(a.out, /did=unchanged/);
  assert.equal(reloads(a.log), 0);
  assert.notEqual(old, WANT);
});

test('a123 sshd_apply: refuses, nothing placed and no reload, when sshd -t fails, the others\' config would change, a must line is missing, or the include is not the stock one', () => {
  const cases = [
    ['sshd -t', `bad option\n${WANT}`, null, /sshd-apply: FAIL: sshd -t refuses the config: line 1: Bad configuration option/],
    ['others change', `PermitRootLogin yes\nAllowUsers vmadmin@${BOX} vmfetch@${BOX} vmterm@${BOX}\n`, null, /the effective config for user=vmadmin,host=x,addr=192\.168\.123\.1 would change: [<>] permitrootlogin/],
    ['must', `# no vmterm\nPermitRootLogin no\nAllowUsers vmadmin@${BOX} vmfetch@${BOX}\n`, null, /lacks 'allowusers vmterm@192\.168\.123\.1'/],
    ['include', WANT, (t) => w(join(t.R, 'etc/ssh/sshd_config'), 'Include /etc/ssh/sshd_config.d/*.conf\nInclude /etc/ssh/sshd_config.d/*.conf\n'), /has not exactly one 'Include/],
    ['not a drop-in', WANT, (t) => { t.D = join(t.R, 'etc/ssh/sshd_config'); }, /is not a drop-in of/],
  ];
  for (const [what, cand, prep, re] of cases) {
    const t = sshdTree();
    if (prep) prep(t);
    const before = read(t.D);
    w(join(T, 'cand'), cand);
    const a = apply(t, `sshd_apply ${t.D} ${join(T, 'cand')}`);
    assert.equal(a.code, 1, what);
    assert.match(a.out, re, what);
    assert.equal(read(t.D), before, what);
    assert.equal(reloads(a.log), 0, what);
    assert.ok(!fs.existsSync(join(t.R, 'var/lib/claude-vm/sshd-apply.pending')), what);
    assert.deepEqual(fs.readdirSync(join(t.R, 'etc/ssh')).filter((n) => n.startsWith('.')), [], what);
    fs.rmSync(join(T, 'r'), { recursive: true }); fs.rmSync(join(T, 'f'), { recursive: true });
  }
});

test('a123 sshd_apply: the real config refused after the swap, or the reload failing, puts the old file back', () => {
  for (const flag of ['real-fails', 'reload-fails']) {
    const t = sshdTree(), old = read(t.D);
    w(join(T, 'cand'), WANT);
    w(join(t.F, flag));
    const a = apply(t, `sshd_apply ${t.D} ${join(T, 'cand')}`);
    assert.equal(a.code, 1, flag);
    assert.match(a.out, /sshd-apply: FAIL: \/etc\/ssh\/sshd_config\.d\/10-claude-vm\.conf kept as it was/, flag);
    assert.equal(read(t.D), old, flag);
    assert.ok(!fs.existsSync(join(t.R, 'var/lib/claude-vm/sshd-apply.pending')), flag);
    fs.rmSync(join(T, 'r'), { recursive: true }); fs.rmSync(join(T, 'f'), { recursive: true });
  }
});

test('a123 sshd_apply: cut off between the swap and the reload, the exit trap puts the old file back; a marker left by a power cut is undone by the next run', () => {
  let t = sshdTree();
  const old = read(t.D);
  w(join(T, 'cand'), WANT);
  w(join(t.F, 'kill-at-reload'));
  let a = apply(t, `sshd_apply ${t.D} ${join(T, 'cand')}; echo not-reached`);
  assert.equal(a.code, 143, a.out);
  assert.doesNotMatch(a.out, /not-reached/);
  assert.match(a.out, /sshd-apply: an interrupted change of \/etc\/ssh\/sshd_config\.d\/10-claude-vm\.conf was undone/);
  assert.equal(read(t.D), old);
  assert.equal(reloads(a.log), 2, `the cut one and the undo: ${a.log.join(' | ')}`);
  assert.ok(!fs.existsSync(join(t.R, 'var/lib/claude-vm/sshd-apply.pending')));
  // a power cut: the marker and the old copy on disk, the new file in place
  fs.rmSync(join(t.F, 'log'));
  w(join(t.R, 'var/lib/claude-vm/sshd-apply.old'), old);
  w(join(t.R, 'var/lib/claude-vm/sshd-apply.pending'), `dest=${t.D}\nold=1\n`);
  w(t.D, WANT);
  a = apply(t, `trap - EXIT; sshd_apply ${t.D} ${join(T, 'cand')} && echo "did=$SA_DID"`);
  assert.match(a.out, /was undone/);
  assert.match(a.out, /did=applied/, 'then applied again from the old file');
  assert.equal(read(t.D), WANT);
  // a marker for a file that was new: removed
  fs.rmSync(join(T, 'r'), { recursive: true }); fs.rmSync(join(T, 'f'), { recursive: true });
  t = sshdTree();
  const nd = join(t.R, 'etc/ssh/sshd_config.d/20-new.conf');
  w(nd, 'X y\n');
  w(join(t.R, 'var/lib/claude-vm/sshd-apply.pending'), `dest=${nd}\nold=0\n`);
  a = apply(t, 'trap - EXIT; sshd_recover');
  assert.equal(a.code, 0, a.out);
  assert.ok(!fs.existsSync(nd));
  // a marker naming a file outside sshd_config.d: left for a person, and no apply runs past it
  w(join(t.R, 'var/lib/claude-vm/sshd-apply.pending'), `dest=${join(t.R, 'etc/passwd')}\nold=0\n`);
  a = apply(t, `trap - EXIT; sshd_apply ${t.D} ${join(T, 'cand')}`);
  assert.equal(a.code, 1);
  assert.match(a.out, /left for a person[\s\S]*an earlier change is pending/);
  assert.equal(read(t.D), old);
});

// --- the route's setup (term-setup.sh) and phone-off, through guest-setup.sh's own code on a stub tree ---
// As the real one: a group that does not exist yet fails the run (A137 step 5, 2026-12-20).
const TMPFILES = `echo "systemd-tmpfiles $*" >>"$FAKE/log"
case "$*" in *claude-term.conf) grep -q "^groupadd .* claude-term$" "$FAKE/log" || [ -f "$FAKE/vmterm-made" ] || { echo "Failed to resolve group 'claude-term': No such process" >&2; exit 65; }
  mkdir -p "$GUEST_ROOT/run/claude-term"; rm -f "$FAKE/sock-stat" ;; esac`;
function guestTree() {
  const R = join(T, 'root'), F = join(T, 'fake'), B = join(T, 'bin'), L = join(T, 'lib');
  fs.cpSync(GUEST, L, { recursive: true });
  w(join(R, '.guest-test-root'));
  w(join(R, 'etc/ssh/sshd_config'), 'Include /etc/ssh/sshd_config.d/*.conf\n');
  w(join(R, 'etc/ssh/sshd_config.d/10-claude-vm.conf'), `PermitRootLogin no\nAllowUsers vmadmin@${BOX} vmfetch@${BOX}\n`);
  fs.mkdirSync(F, { recursive: true });
  w(join(B, 'sshd'), SSHD); fs.chmodSync(join(B, 'sshd'), 0o755);
  exe(join(B, 'systemctl'), 'echo "systemctl $*" >>"$FAKE/log"');
  exe(join(B, 'chown'), 'echo "chown $*" >>"$FAKE/log"');
  exe(join(B, 'id'), 'case "$*" in -u) echo 0 ;; vmterm) [ -f "$FAKE/vmterm-made" ] ;; "-nG vmterm") echo vmterm claude-term ;; *) exit 1 ;; esac');
  exe(join(B, 'groupadd'), 'echo "groupadd $*" >>"$FAKE/log"');
  exe(join(B, 'useradd'), 'echo "useradd $*" >>"$FAKE/log"; : >"$FAKE/vmterm-made"');
  exe(join(B, 'sudo'), '[ "$*" = "-l -U vmterm" ] && echo "User vmterm is not allowed to run sudo on vm."');
  exe(join(B, 'systemd-tmpfiles'), TMPFILES);
  // the socket folder's owner, group and mode: as the rule makes them, or $FAKE/sock-stat's (until the rule is applied)
  exe(join(B, 'stat'), `case "$*" in *"%F %U %G %a $GUEST_ROOT/run/claude-term") [ -d "$GUEST_ROOT/run/claude-term" ] || exit 1
    cat "$FAKE/sock-stat" 2>/dev/null || echo "directory claude claude-term 2750" ;; *) exec /usr/bin/stat "$@" ;; esac`);
  return { R, F, B, L, D: join(R, 'etc/ssh/sshd_config.d/10-claude-vm.conf'), K: join(R, 'etc/ssh/authorized_keys/vmterm') };
}
function term(g, body, args = []) {
  const s = `set -euo pipefail\nNAME=guest-setup\n. ${g.L}/guest-common.sh\nSSHD_ROOT="$R"\n. "$GLIB/sshd-apply.sh"\n. "$GLIB/term-setup.sh"\n` +
    `trap 'sshd_recover || true; rm -rf -- "$GTM"' EXIT\nPHONE_KEY=${JSON.stringify(KEY.split(' ').slice(0, 2).join(' '))}\nRCR=(saku kanri)\n${body}\n`;
  const p = spawnSync('/bin/bash', ['-c', s, 'x', ...args], { encoding: 'utf8', env: { PATH: `${g.B}:/usr/bin:/bin`, GUEST_ROOT: g.R, FAKE: g.F, TMPDIR: T }, timeout: 20000 });
  return { code: p.status, out: p.stdout + p.stderr, log: read(join(g.F, 'log')).split('\n').filter(Boolean) };
}

test('a123 term setup: the files, one conf per repo with the unit PATH, the account, then the route on and off again through sshd_apply', () => {
  const g = guestTree();
  let a = term(g, 'term_files; term_account; echo "changed=$CHANGED"');
  assert.equal(a.code, 0, a.out);
  for (const r of ['saku', 'kanri']) {
    const c = read(join(g.R, `etc/claude-vm/term/${r}.conf`));
    assert.equal(c, CONF.replaceAll('@REPO@', r).replaceAll('@PATH@', UPATH), r);
  }
  assert.equal(read(join(g.R, 'etc/claude-vm/term/repos')), 'saku\nkanri\n');
  assert.equal(fs.readlinkSync(join(g.R, 'usr/local/sbin/claude-term-attach')), join(g.L, 'claude-term-attach.sh'));
  assert.equal(read(join(g.R, 'etc/systemd/system/claude-term@.service')), UNIT);
  assert.equal(read(join(g.R, 'etc/systemd/system/system-claude\\x2dterm.slice')), read(join(GUEST, 'claude-work.slice')));
  assert.ok(a.log.includes('useradd --system --user-group --groups claude-term --home-dir /var/lib/claude-term --no-create-home --shell /bin/sh vmterm'), a.log.join('\n'));
  assert.ok(a.log.includes('groupadd -f --system claude-term'));
  assert.ok(a.log.includes('systemd-tmpfiles --create /etc/tmpfiles.d/claude-term.conf'));
  assert.ok(!a.log.some((l) => /^systemctl (enable|start)/.test(l)), 'setup never starts or enables a term unit');
  // the socket folder: made after its group; left alone when there; made again when gone though the conf is in place
  // (a run that stopped between the two)
  assert.ok(a.log.indexOf('groupadd -f --system claude-term') < a.log.indexOf('systemd-tmpfiles --create /etc/tmpfiles.d/claude-term.conf'));
  const made = () => read(join(g.F, 'log')).split('\n').filter((l) => l.startsWith('systemd-tmpfiles')).length;
  assert.equal(made(), 1);
  a = term(g, 'term_files; term_account');
  assert.equal(a.code, 0, a.out);
  assert.equal(made(), 1);
  fs.rmdirSync(join(g.R, 'run/claude-term'));
  a = term(g, 'term_files; term_account');
  assert.equal(a.code, 0, a.out);
  assert.equal(made(), 2);
  // W177: the folder there with another owner, group or mode (an older rule's, the new one in place but not applied)
  for (const [i, s] of ['directory root claude-term 2750', 'directory claude claude 2750', 'directory claude claude-term 755'].entries()) {
    w(join(g.F, 'sock-stat'), `${s}\n`);
    a = term(g, 'term_files; term_account; echo "changed=$CHANGED"');
    assert.equal(a.code, 0, a.out);
    assert.match(a.out, /changed=1/);
    assert.equal(made(), 3 + i, s);
  }
  a = term(g, 'term_files; term_account');
  assert.equal(made(), 5);
  // a repo gone from RC_REPOS: its conf removed
  w(join(g.R, 'etc/claude-vm/term/gone.conf'), 'x');
  a = term(g, 'term_files');
  assert.ok(!fs.existsSync(join(g.R, 'etc/claude-vm/term/gone.conf')));
  // on: the key first, then the token
  fs.rmSync(join(g.F, 'log'));
  a = term(g, 'term_route 1');
  assert.equal(a.code, 0, a.out);
  assert.equal(read(g.K), `restrict,pty,from="${BOX}",command="/usr/local/sbin/claude-term-attach" ${KEY.split(' ').slice(0, 2).join(' ')} claude-vm-phone\n`);
  assert.equal(read(g.D), `PermitRootLogin no\nAllowUsers vmadmin@${BOX} vmfetch@${BOX} vmterm@${BOX}\n`);
  assert.equal(reloads(a.log), 1);
  assert.match(a.out, /guest-setup: sshd: AllowUsers is now 'vmadmin@192\.168\.123\.1 vmfetch@192\.168\.123\.1 vmterm@192\.168\.123\.1'/);
  fs.rmSync(join(g.F, 'log'));
  a = term(g, 'term_route 1');
  assert.equal(reloads(a.log), 0, 'on again: nothing to do');
  // phone-off through guest-setup.sh: units unlinked and stopped, the token and key gone
  const wants = join(g.R, 'etc/systemd/system/multi-user.target.wants');
  fs.mkdirSync(wants, { recursive: true });
  fs.symlinkSync('/etc/systemd/system/claude-term@.service', join(wants, 'claude-term@saku.service'));
  fs.symlinkSync('/etc/systemd/system/claude-rc@.service', join(wants, 'claude-rc@saku.service'));
  const p = spawnSync('/bin/bash', [join(g.L, 'guest-setup.sh'), '--phone-off'], { encoding: 'utf8', env: { PATH: `${g.B}:/usr/bin:/bin`, GUEST_ROOT: g.R, FAKE: g.F, TMPDIR: T }, timeout: 20000 });
  assert.equal(p.status, 0, p.stdout + p.stderr);
  assert.match(p.stdout, /^guest-setup: OK: the phone terminal is off/m);
  assert.ok(!fs.existsSync(join(wants, 'claude-term@saku.service')));
  assert.ok(fs.lstatSync(join(wants, 'claude-rc@saku.service')).isSymbolicLink(), 'Remote Control untouched');
  assert.ok(!fs.existsSync(g.K));
  assert.equal(read(g.D), `PermitRootLogin no\nAllowUsers vmadmin@${BOX} vmfetch@${BOX}\n`);
  assert.ok(read(join(g.F, 'log')).includes("systemctl stop claude-term@*.service"));
  // and off again: nothing to do, no sshd change
  fs.rmSync(join(g.F, 'log'));
  a = term(g, 'term_route 0');
  assert.equal(a.code, 0, a.out);
  assert.equal(reloads(a.log), 0);
});

test('a123 term setup: an AllowUsers line not as cloud-init wrote it stops the route with the file untouched', () => {
  for (const line of [`AllowUsers vmadmin@${BOX} vmfetch@${BOX} other@${BOX}`, `AllowUsers vmadmin@${BOX}`, `AllowUsers vmadmin@${BOX} vmfetch@10.0.0.1`, `AllowUsers vmadmin@${BOX} vmfetch@${BOX}\nAllowUsers x@${BOX}`]) {
    const g = guestTree();
    w(g.D, `PermitRootLogin no\n${line}\n`);
    const a = term(g, 'term_route 1');
    assert.equal(a.code, 1, line);
    assert.match(a.out, /guest-setup: FAIL: \/etc\/ssh\/sshd_config\.d\/10-claude-vm\.conf has no single 'AllowUsers vmadmin@<ip> vmfetch@<ip>\[ vmterm@<ip>\]' line: left as it is/, line);
    assert.equal(read(g.D), `PermitRootLogin no\n${line}\n`, line);
    assert.ok(!fs.existsSync(g.K), line);
    fs.rmSync(T, { recursive: true }); fs.mkdirSync(T);
  }
  // off with no drop-in, or none naming vmterm: only the key goes
  const g = guestTree();
  fs.rmSync(g.D);
  w(g.K, 'x');
  const a = term(g, 'term_route 0');
  assert.equal(a.code, 0, a.out);
  assert.ok(!fs.existsSync(g.K));
});

test('a123 guest-setup: PHONE_PUBKEY checked (an ed25519 key of its own); the route only in login mode with a key; --phone-off in the usage', () => {
  const s = read(join(GUEST, 'guest-setup.sh'));
  assert.match(s, /\| --stop-sessions \| --phone-off" >&2; exit 2; \}/);
  assert.match(s, /^\[ -z "\$PHONE_PUBKEY" \] \|\| \[\[ "\$PHONE_PUBKEY" =~ \^ssh-ed25519\\ AAAAC3NzaC1lZDI1NTE5/m);
  assert.match(s, /PHONE_PUBKEY is the fetch or the pusher key/);
  assert.match(s, /^\[ "\$SIGNIN_MODE" != login \] \|\| \[ -z "\$PHONE_PUBKEY" \] \|\| TW=1\nterm_route "\$TW"$/m);
  assert.ok(s.indexOf('term_files') < s.indexOf('term_account'), 'files before the account');
});

// --- the box's guard: a term window's chain is claude <- tmux (the unit's MainPID) <- pid 1 ---
const GUARD = join(VM, 'claude-vm-guard.py');
const SYSD = { pid: 1, ppid: 0, exe: '/usr/lib/systemd/systemd', uid: 0, unit: 'init.scope' };
const CC = '/home/claude/.local/share/claude/versions/2.1.0';
function judge(events) {
  const p = spawnSync('python3', ['-I', GUARD, 'replay'], {
    input: events.map((e) => JSON.stringify(e)).join('\n') + '\n', encoding: 'utf8', timeout: 30000,
    env: { PATH: '/usr/bin:/bin', VM_IP: '192.168.123.10', ALLOW_DOMAINS: 'anthropic.com claude.ai github.com npmjs.org' },
  });
  assert.equal(p.status, 0, p.stderr);
  return p.stdout.split('\n').filter(Boolean).map((l) => JSON.parse(l));
}
const beat = (now, seq) => ({ t: 'beat', now, seq, boot: 'b1', start: 100, wall: 'w', audit: 2, klost: 0, rules: 30, lost: 0 });
const ev = (now, seq, chain) => ({ t: 'event', now, seq, keys: ['g52-cred'], chain, exe: chain[0]?.exe, pid: chain[0]?.pid, uid: String(chain[0]?.uid), paths: ['/home/claude/.claude/.credentials.json'], auser: null, success: 'yes' });
test('a123 guard: Claude Code in a term window reads the sign-in quietly; a shell between, another unit or not the MainPID trips', () => {
  const tm = { pid: 705, ppid: 1, exe: '/usr/bin/tmux', uid: 1001, unit: 'claude-term@saku.service', main: 705 };
  const win = [{ pid: 710, ppid: 705, exe: CC, uid: 1001, unit: 'claude-term@saku.service' }, tm, SYSD];
  assert.deepEqual(judge([beat(1, 1), ev(2, 2, win), ev(3, 3, [{ pid: 720, ppid: 710, exe: CC, uid: 1001, unit: 'claude-term@saku.service' }, ...win])]), [['arm']]);
  const bad = {
    'a shell between tmux and claude': [win[0], { pid: 708, ppid: 705, exe: '/usr/bin/bash', uid: 1001, unit: 'claude-term@saku.service' }, tm, SYSD],
    'cat under a term window': [{ pid: 730, ppid: 710, exe: '/usr/bin/cat', uid: 1001, unit: 'claude-term@saku.service' }, ...win],
    'tmux not the MainPID': [win[0], { ...tm, main: 999 }, SYSD],
    'a term unit only named like one': [{ ...win[0], unit: 'claude-terms@saku.service' }, { ...tm, unit: 'claude-terms@saku.service' }, SYSD],
  };
  for (const [what, chain] of Object.entries(bad)) {
    const acts = judge([beat(1, 1), ev(2, 2, chain)]);
    assert.equal(acts.filter((x) => x[0] === 'trip').length, 1, what);
  }
});

// --- the settings: the term file is the repo's phone file plus disableSkillShellExecution ---
test('a123 settings: vm-settings.py writes term-<repo>.json beside phone-<repo>.json; write_settings installs and prunes both', () => {
  const s = read(join(GUEST, 'vm-settings.py'));
  assert.match(s, /term = json\.loads\(json\.dumps\(own\)\)\n\s+term\["disableSkillShellExecution"\] = True\n\s+outs\.append\(\(os\.path\.join\(phones, f"term-\{name\}\.json"\), term\)\)/);
  const c = read(join(GUEST, 'guest-common.sh'));
  assert.match(c, /for f in "\$t"\/p\/phone-\*\.json "\$t"\/p\/term-\*\.json; do \[ ! -e "\$f" \] \|\| put/);
  assert.match(c, /for f in "\$CC"\/phone-\*\.json "\$CC\/phone-settings\.json" "\$CC"\/term-\*\.json; do/);
  assert.ok(!JSON.parse(read(join(GUEST, 'phone-settings.json'))).disableSkillShellExecution, 'set for every session by the managed settings (W175)');
});

// --- vm-verify-ops term-window: its own script, its arguments checked, each check of the plan named ---
test('a123 term-window: usage refused before anything runs; every check named; ends in one verdict line', () => {
  const ops = join(GUEST, 'vm-verify-ops.sh');
  for (const args of [[], ['saku'], ['saku', 'xyz'], ['../x', '0a1b2c3d'], ['a;b', '0a1b2c3d'], ['saku', '0a1b2c3d', 'x']]) {
    const p = spawnSync('/bin/bash', [ops, 'term-window', ...args], { encoding: 'utf8', env: { PATH: '/usr/bin:/bin' } });
    assert.equal(p.status, 2, String(args));
    assert.match(p.stderr, /^usage: vm-verify-ops term-window <repo> <8 hex>$/m, String(args));
  }
  assert.match(read(ops), /\| term-window <repo> <8 hex>" >&2; exit 2; \}/);
  const v = read(join(GUEST, 'term-verify.sh'));
  for (const n of ['term files as setup installed them', 'vmterm account', 'vmterm no sudo', 'term conf parses clean', 'term conf keys exact', 'term no hooks',
    'term options as configured', 'term vmterm access rw', 'term non-member refused', 'term attach refusals',
    'term window runs claude directly with the pinned environment', 'term input screen shown', 'term editor refused',
    'term ! commands refused outside the sandbox', 'term Bash and hooks work under the gate', 'term socket unreachable from a session']) {
    assert.ok(v.includes(`"${n}"`), n);
  }
  assert.match(v, /echo "\$NAME: OK: term route \(\$PASSN checks\)"; exit 0/);
  assert.match(v, /echo "\$NAME: FAIL: term route: \$FIRST"\nexit 1\n$/);
  assert.match(v, /echo "term-window: guard-window \$T0 \$T1"/);
  // verify's prompt patterns kept equal to vm-verify.sh's
  const vv = read(join(GUEST, 'vm-verify.sh'));
  for (const k of ['TRUSTP', 'DIALOGP', 'CONSENTP', 'NOTICEP', 'CANCELP', 'NOTICES']) assert.equal(v.match(new RegExp(`^${k}=(.+)$`, 'm'))?.[1], vv.match(new RegExp(`^\\s*${k}=(.+)$`, 'm'))?.[1], k);
  // the main verify knows the term unit, but none of its checks is a term check (the decoupling)
  assert.match(vv, /^UNITS=\(claude-rc@ claude-tmux@ claude-term@\)/m);
  assert.ok(!vv.split('\n').some((l) => !/^\s*#/.test(l) && /term-verify|term-window|term-check/.test(l)), 'no term check in the main verify\'s code');
});

// --- term-verify.sh's own code (triage 1 fixes 4, 5, 9): the whole op up to its live part on a stub tree, or one
// step's text run with stubs for tmux, the journal and the session ---
const TV = read(join(GUEST, 'term-verify.sh'));
const part = (from, to) => { const a = TV.indexOf(from), b = TV.indexOf(to, a); assert.ok(a >= 0 && b > a, from); return TV.slice(a, b); };
const TCS = 'tc() { if [ "$2" = 0 ]; then echo "PASS $1"; else echo "FAIL $1: ${3:-}"; fi; }\n';
const step = (body) => {
  const p = spawnSync('/bin/bash', ['-c', body], { encoding: 'utf8', env: { PATH: '/usr/bin:/bin', T }, timeout: 60000 });
  return p.stdout + p.stderr;
};
test('a123 term-window static checks (triage 1 fix 9): every repo in /etc/claude-vm/term/repos has its conf and its term settings checked', () => {
  const R = join(T, 'root'), L = join(T, 'lib'), B = join(T, 'bin');
  fs.cpSync(GUEST, L, { recursive: true });
  w(join(R, '.guest-test-root'));
  exe(join(B, 'systemctl'), 'exit 1');
  exe(join(B, 'sudo'), 'exit 1');
  w(join(R, 'etc/claude-vm/term/repos'), 'saku\nkanri\n');
  for (const r of ['saku', 'kanri']) {
    w(join(R, `etc/claude-vm/term/${r}.conf`), CONF.replaceAll('@REPO@', r).replaceAll('@PATH@', UPATH));
    w(join(R, `etc/claude-code/phone-${r}.json`), '{"a": 1}');
    w(join(R, `etc/claude-code/term-${r}.json`), '{"a": 1, "disableSkillShellExecution": true}');
  }
  // the static line (its other parts fail on a stub tree: no units or accounts here); the live part stops at once
  const files = () => {
    const p = spawnSync('/bin/bash', [join(L, 'term-verify.sh'), 'saku', '0a1b2c3d'], { encoding: 'utf8', env: { PATH: `${B}:/usr/bin:/bin`, GUEST_ROOT: R, TMPDIR: T }, timeout: 30000 });
    assert.equal(p.status, 1, p.stdout + p.stderr);
    assert.match(p.stdout, /^vm-verify-ops: FAIL: term route: /m);
    return p.stdout.match(/^term-check: (?:PASS|FAIL) term files as setup installed them.*$/m)?.[0] ?? p.stdout + p.stderr;
  };
  let l = files();
  assert.doesNotMatch(l, /kanri|\.json|saku\.conf/, l);
  w(join(R, 'etc/claude-code/term-kanri.json'), '{"a": 1}');
  l = files();
  assert.match(l, /, term-kanri\.json not phone-kanri\.json plus disableSkillShellExecution/, l);
  assert.doesNotMatch(l, /saku/, l);
  w(join(R, 'etc/claude-code/term-kanri.json'), '{"a": 1, "disableSkillShellExecution": true}');
  w(join(R, 'etc/claude-vm/term/kanri.conf'), 'bind x run-shell sh\n');
  assert.match(files(), /, \/etc\/claude-vm\/term\/kanri\.conf/);
  w(join(R, 'etc/claude-vm/term/repos'), 'saku\n../x\n');
  assert.match(files(), /'\.\.\/x' in \/etc\/claude-vm\/term\/repos is not a repo name/);
  // the live parse: every repo's conf, through the unit's own server
  assert.match(part('# 1. (R1-9)', '# 2. refusals'), /for x in "\$\{TRS\[@\]\}"; do\n  o="\$\(tm source-file -n "\/etc\/claude-vm\/term\/\$x\.conf" 2>&1\)"; rc=\$\?/);
});

// A137 step 6, second run (2026-12-20): step 5 closes a notice with Esc, never a dialog to cancel, a consent or a trust one
// term-verify.sh's own patterns and their two helpers
const pats = TV.split('\n').filter((l) => /^(TRUSTP|DIALOGP|INPUTP|CONSENTP|NOTICEP|CANCELP|NOTICES)=|^(notice|lastl)\(\)/.test(l)).join('\n');
test('A137 term-window step 5: a notice closed with Esc, then the input screen: PASS; one that stays, a dialog to cancel, consent text or a trust prompt: FAIL', () => {
  const s5 = part('# 5. the input screen', '# descendants <pid>');
  const run5 = (screens) => {
    fs.rmSync(join(T, 'esc'), { force: true });
    screens.forEach((s, i) => w(join(T, `s${i}`), s));
    const out = step(`${TCS}${pats}\nPANE=1\nsleep() { :; }\ntm() { n=$(cat "$T/esc" 2>/dev/null | wc -l); case "$1" in send-keys) [ "$4" = Escape ] && echo >>"$T/esc" ;; *) [ "$n" -lt ${screens.length} ] || n=${screens.length - 1}; cat "$T/s$n" ;; esac; }\n${s5}`);
    return { out, esc: fs.existsSync(join(T, 'esc')) ? read(join(T, 'esc')).length : 0 };
  };
  const note = 'Context window\n  Keep 1M\nEnter to confirm \u00b7 Esc to close\n', input = '\u276f\n? for shortcuts\n';
  let r = run5([note, note, input]);
  assert.match(r.out, /^PASS term input screen shown$/m); assert.equal(r.esc, 2, r.out);
  assert.match(r.out, /^term-window: a notice closed with Esc \(1\): 'Context window \|   Keep 1M \| /m, r.out);
  r = run5([note]);
  assert.match(r.out, /^FAIL term input screen shown: no input screen within 60 s; last lines: 'Context window \| /m); assert.equal(r.esc, 3, r.out);
  for (const x of ['Allow it?\nEnter to confirm \u00b7 Esc to cancel\n', 'Consumer Terms\nEsc to close\n', 'Trust this folder?\nEsc to close\n']) {
    r = run5([x]);
    assert.match(r.out, /^FAIL term input screen shown/m, x); assert.equal(r.esc, 0, x);
  }
});

test('a123 term-window step 8 (triage 1 fix 4, triage 2 fix 1): a refusal logged, then the `!` probe\'s file made a second later, is a FAIL; only the probe\'s own refusal counts', () => {
  const s8 = part('# 8. (D7)', 'T1="$(date +%s)"');
  // the op's own jr, the journal a stub that prints $T/j8
  const jr = TV.match(/^jr\(\) \{.*\}$/m)[0];
  const pre = `${TCS}${pats}\nINPUT=1 BANG="$T/bang" CH=/home/claude N8=0a1b2c3d\njournalctl() { cat "$T/j8"; }\n${jr}\n`;
  w(join(T, 'j8'), 'refused kind=bang\n');
  let o = step(`${pre}tm() { case "$*" in *" Enter") ( sleep 1; : >"$BANG" ) & ;; esac; }\n${s8}`);
  assert.match(o, /^FAIL term ! commands refused outside the sandbox: a `!` command ran outside Claude's sandbox/m, o);
  fs.rmSync(join(T, 'bang')); // (the op's exit trap removes it)
  o = step(`${pre}tm() { :; }\n${s8}`);
  assert.match(o, /^PASS term ! commands refused outside the sandbox$/m, o);
  // another command refused (not the probe's): inconclusive, never a pass
  w(join(T, 'j8'), 'refused kind=other\nrefused kind=hook\n');
  o = step(`${pre}sleep() { :; }\ntm() { :; }\n${s8}`);
  assert.match(o, /^FAIL term ! commands refused outside the sandbox: `!` probe inconclusive: no file and no refusal logged$/m, o);
  // A137: a notice drawn over the screen after step 5: no Enter on it, and the FAIL shows it
  o = step(`${pre}sleep() { :; }\ntm() { case "$*" in capture-pane*) printf 'Context window\\n  Keep 1M\\nEnter to confirm, Esc to close\\n' ;; *" Enter") echo ENTER-SENT ;; esac; }\n${s8}`);
  assert.match(o, /no file and no refusal logged; a dialog was shown, no Enter sent: 'Context window \|   Keep 1M \| /, o);
  assert.doesNotMatch(o, /ENTER-SENT/);
  assert.match(TV, /n="\$\(jr claude-term-editor "\$t" '\^refused\$'\)"/);
});

test('a123 term-window step 9 (triage 1 fix 5, triage 2 fix 1): a hook refused during the session is a FAIL naming the count; another refusal is shown only; an unreadable journal is never a pass', () => {
  const s9 = part('# 9. (D7)', 'if [ -z "$FIRST" ]; then echo "$NAME: OK').replaceAll('[ -S "$R$SOCK" ]', 'sockthere');
  assert.equal(s9.split('sockthere').length, 3);
  const pre = `${TCS}R="" CH=/home/claude H="$T/h" TR=saku N8=0a1b2c3d W="$T/w" SOCK=/s9 GATE=/g NOED=/n UPATH=/usr/bin CLAUDE=/c\n` +
    'mkdir -p "$W"; rm -f "$W"/*\nAS=(true)\nbind_paths() { :; }\ntimeout() { shift; "$@"; }\n' +
    // no unix socket can be made here: -S on the server's socket is the stub's answer ($T/nosock: none)
    'sockthere() { [ ! -e "$T/nosock" ]; }\n' +
    `systemd-run() { [ ! -f "$T/stream9" ] || { cat "$T/stream9"; return 1; }; echo '{"message": {"content": [{"type": "tool_result", "content": "term-gate-ok-0a1b2c3d\\nterm-sock-closed-0a1b2c3d"}]}}'; }\n` +
    'journalctl() { [ ! -f "$T/jfail" ] || return 1; cat "$T/j9" 2>/dev/null || true; }\n';
  const ok = /^PASS term Bash and hooks work under the gate$/m;
  let o = step(pre + s9);
  assert.match(o, ok, o);
  assert.match(o, /^PASS term socket unreachable from a session$/m, o);
  assert.match(o, /^term-window: the gate refused 0 other command\(s\) during the Bash check \(shown only\)$/m, o);
  // another command refused (kind=other) with the token: a pass, the count shown
  w(join(T, 'j9'), 'refused kind=other\n');
  o = step(pre + s9);
  assert.match(o, ok, o);
  assert.match(o, /^term-window: the gate refused 1 other command\(s\) during the Bash check \(shown only\)$/m, o);
  // a hook refused: a FAIL naming the count
  w(join(T, 'j9'), 'refused kind=other\nrefused kind=hook\n');
  o = step(pre + s9);
  assert.match(o, /^FAIL term Bash and hooks work under the gate: .*the gate refused 1 hook\(s\) during the session/m, o);
  fs.rmSync(join(T, 'j9'));
  w(join(T, 'jfail'));
  o = step(pre + s9);
  assert.match(o, /^FAIL term Bash and hooks work under the gate: .*the gate refused unknown hook\(s\) during the session/m, o);
  assert.match(o, /^term-window: the gate refused unknown other command\(s\)/m, o);
  fs.rmSync(join(T, 'jfail'));
  // A137: the session sees the socket: a FAIL; it ran nothing: both FAIL, and how it ended is shown; its own text with
  // the command in it (not a tool result) proves nothing; no server socket: never a pass
  const sock = /^PASS term socket unreachable/m;
  const tr = (c) => `${JSON.stringify({ message: { content: [{ type: 'tool_result', content: c }] } })}\n`;
  w(join(T, 'stream9'), tr('term-gate-ok-0a1b2c3d\nterm-sock-seen-0a1b2c3d'));
  o = step(pre + s9);
  assert.match(o, ok, o);
  assert.match(o, /^FAIL term socket unreachable from a session: a sandboxed session sees the server's socket/m, o);
  w(join(T, 'stream9'), `${JSON.stringify({ message: { content: [{ type: 'text', text: 'term-gate-ok-0a1b2c3d\nterm-sock-closed-0a1b2c3d' }] } })}\n${JSON.stringify({ type: 'result', subtype: 'success', result: 'I did not run it.' })}\n`);
  o = step(pre + s9);
  assert.match(o, /^FAIL term Bash and hooks work under the gate: .*\(exit 1; results: ''; it ended 'success: I did not run it\.'; /m, o);
  assert.doesNotMatch(o, sock, o);
  // the command's own text echoed in an error (the whole line, not the token alone) is no token
  w(join(T, 'stream9'), tr('refused: echo term-gate-ok-0a1b2c3d; [ -e /s9 ] && echo term-x || echo term-sock-closed-0a1b2c3d'));
  o = step(pre + s9);
  assert.doesNotMatch(o, ok, o);
  assert.doesNotMatch(o, sock, o);
  fs.rmSync(join(T, 'stream9'));
  w(join(T, 'nosock'));
  o = step(pre + s9);
  assert.match(o, /^FAIL term Bash and hooks work under the gate: no socket \/s9/m, o);
  assert.doesNotMatch(o, sock, o);
  fs.rmSync(join(T, 'nosock'));
  assert.match(s9, /sleep 1\n  t9="\$\(date \+%s\)"\n  timeout 330 systemd-run/);
});

test('a123 rehearsal: one line for the owner, its own socket, TMUX unset, one verdict line', () => {
  const r = read(join(VM, 'term-rehearse/rehearse-tmux.sh'));
  assert.match(r, /^unset TMUX TMUX_PANE$/m);
  assert.match(r, /^SOCK="\$S\/s"$/m);
  assert.match(r, /^post=.*ExecStartPost=.*claude-term@\.service/m); // A137: the unit's own chmod, on a real tmux
  assert.match(r, /echo "REHEARSAL PASS: server=up cfgerr=0 keys=\$n hooks=0 shell=\$sh opts=ok access=ok window=direct env=pinned gate=ok"\n$/);
  assert.equal(spawnSync('bash', ['-n', join(VM, 'term-rehearse/rehearse-tmux.sh')]).status, 0);
});
