// vm-usage-todos part 1: the plan's usage from end to end, offline: a stub Anthropic whose replies carry the limit
// headers, the real sign-in proxy (claude-vm/signin-proxy/proxy.py) relaying them, the real claude-vm/guest/vm-usage.py
// asking it, and the real tools/usage.mjs --json reading its file. The proxy's side alone: claude-vm-signin-proxy.test.mjs
// R51-R54; the setup and verify: claude-vm-guest.cases.mjs. Each N check runs one test on a changed copy and must fail.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import tls from 'node:tls';
import { spawn, spawnSync } from 'node:child_process';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { startStub } from './claude-vm/signin-proxy/stub-anthropic.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const PROXY = join(HERE, 'claude-vm/signin-proxy/proxy.py');
const GUEST = join(HERE, 'claude-vm/guest');
const FEED = join(GUEST, 'vm-usage.py');
const USAGE = join(HERE, '../../tools/usage.mjs');
const API = 'api.anthropic.com';
const ENV = { PATH: '/usr/bin:/bin', LANG: 'C.UTF-8' };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (f, ms = 8000) => {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(30)) if (f()) return true;
  return Boolean(f());
};
const inS = (s) => Math.floor(Date.now() / 1000) + s;
const limits = () => ({ 'anthropic-ratelimit-unified-5h-utilization': '0.05', 'anthropic-ratelimit-unified-5h-reset': String(inS(3600)),
  'anthropic-ratelimit-unified-7d-utilization': '0.41', 'anthropic-ratelimit-unified-7d-reset': String(inS(86400)) });

let T, KIT, STUBCA;
const py = (...args) => {
  const p = spawnSync('python3', ['-I', '-B', PROXY, ...args], { env: ENV, encoding: 'utf8', timeout: 20000 });
  assert.equal(p.status, 0, p.stderr);
};
before(() => {
  T = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), 'claude-vm-usage-')));
  KIT = join(T, 'kit-ca');
  STUBCA = join(T, 'stub-ca');
  py('ca', KIT);
  py('ca', STUBCA);
  py('leaf', STUBCA, API);
});
after(() => fs.rmSync(T, { recursive: true, force: true }));

// The box: the stub and the proxy (file: the real one or a changed copy) with a made-up sign-in.
async function box(file = PROXY) {
  const d = fs.mkdtempSync(join(T, 'box-')), state = join(d, 'state');
  const real = { access: `sk-ant-oat01-${'a'.repeat(48)}`, refresh: `sk-ant-ort01-${'b'.repeat(48)}` };
  fs.writeFileSync(join(d, 'creds'), JSON.stringify({ claudeAiOauth: { accessToken: real.access, refreshToken: real.refresh, expiresAt: Date.now() + 3600e3, scopes: ['user:inference'] } }));
  py('init', '--state-dir', state, '--login', join(d, 'creds'), '--fake-login', join(d, 'fake'), '--client-id', 'cid-1', '--scope', 'user:inference');
  const fake = JSON.parse(fs.readFileSync(join(d, 'fake'), 'utf8')).claudeAiOauth.accessToken;
  const b = { stub: await startStub({ caDir: STUBCA, real }) };
  b.start = (port = 0) => new Promise((res, rej) => {
    let out = '';
    b.proc = spawn('python3', ['-I', '-B', file, 'serve', '--state-dir', state, '--ca-dir', KIT, '--log', join(d, 'log'), '--port', String(port), '--rehearsal', '--offline',
      '--expect-uid', String(process.getuid()), '--upstream-ca', join(STUBCA, 'ca.pem'), '--upstream-map', `${API}=127.0.0.1:${b.stub.port}`], { env: ENV, stdio: ['ignore', 'pipe', 'pipe'] });
    b.gone = new Promise((r) => b.proc.on('exit', r));
    b.proc.stderr.on('data', (x) => { out += x; });
    b.proc.stdout.on('data', (x) => { out += x; const m = /listening 127\.0\.0\.1:(\d+)/.exec(out); if (m) { b.port = Number(m[1]); res(); } });
    b.gone.then(() => rej(new Error(out)));
  });
  b.stop = async () => { b.proc.kill('SIGTERM'); await b.gone; };
  b.close = async () => { if (b.proc.exitCode === null && b.proc.signalCode === null) await b.stop(); await b.stub.close(); };
  // one model call as a session makes it, through CONNECT and the kit CA
  b.reply = () => new Promise((res, rej) => {
    const s = net.connect(b.port, '127.0.0.1');
    s.on('error', rej);
    s.write(`CONNECT ${API}:443 HTTP/1.1\r\n\r\n`);
    s.once('data', () => {
      const t = tls.connect({ socket: s, servername: API, ca: fs.readFileSync(join(KIT, 'ca.pem')) });
      let got = '';
      t.on('error', rej);
      t.on('data', (x) => { got += x; });
      t.on('end', () => (/^HTTP\/1\.1 200 /.test(got) ? res() : rej(new Error(got))));
      t.write(`POST /v1/messages HTTP/1.1\r\nHost: ${API}\r\nAuthorization: Bearer ${fake}\r\nContent-Type: application/json\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{}`);
    });
  });
  await b.start();
  return b;
}

// The VM: vm-usage.py asking proxy every 0.1 s, its folder, and what a session sees of it.
const FEEDS = [];
function vm(proxy, file = FEED) {
  const dir = fs.mkdtempSync(join(T, 'run-')), v = { file: join(dir, 'usage.json'), dir, out: '' };
  // proxy variables that lead nowhere: it must go straight to the sign-in proxy
  v.proc = spawn('python3', ['-I', '-B', file, '0.1'], { env: { ...ENV, RUNTIME_DIRECTORY: dir, SIGNIN_PROXY: proxy, http_proxy: 'http://127.0.0.1:9', HTTP_PROXY: 'http://127.0.0.1:9' }, stdio: ['ignore', 'pipe', 'pipe'] });
  for (const s of [v.proc.stdout, v.proc.stderr]) s.on('data', (x) => { v.out += x; });
  v.read = () => { try { return JSON.parse(fs.readFileSync(v.file, 'utf8')); } catch { return null; } };
  v.usage = () => {
    const p = spawnSync(process.execPath, [USAGE, '--json'], { env: { ...ENV, HOME: dir, CLAUDE_USAGE_FILE: v.file }, encoding: 'utf8', timeout: 20000 });
    assert.equal(p.status, 0, p.stderr);
    return JSON.parse(p.stdout);
  };
  v.stop = () => v.proc.kill('SIGKILL');
  FEEDS.push(v);
  return v;
}
after(() => { for (const v of FEEDS) v.stop(); });
const unknown = (u, how) => {
  assert.equal(u.fiveHour, null, how);
  assert.equal(u.sevenDay, null, how);
  assert.equal(u.stale, true, how);
};
const changedCopy = (file, anchor, to) => {
  const src = fs.readFileSync(file, 'utf8');
  assert.equal(src.split(anchor).length, 2, `anchor occurs exactly once: ${anchor}`);
  const f = join(fs.mkdtempSync(join(T, 'copy-')), 'x.py');
  fs.writeFileSync(f, src.replace(anchor, to));
  return f;
};

// From a reply's headers to usage.mjs, then the proxy restarted (forgotten: unknown) and gone (the file stays, its ages count on).
async function whole(feed = FEED) {
  const b = await box();
  try {
    const v = vm(`127.0.0.1:${b.port}`, feed);
    assert.ok(await until(() => v.read()?.headers), v.out);
    assert.deepEqual(v.read(), { version: 1, headers: { five_hour: 'none', seven_day: 'none' }, names: [] });
    unknown(v.usage(), 'no reply seen yet');
    b.stub.st.usage = limits();
    const t0 = inS(0);
    await b.reply();
    assert.ok(await until(() => v.read()?.seven_day), v.out);
    const u = v.usage();
    assert.equal(u.fiveHour.pct, 5);
    assert.equal(u.sevenDay.pct, 41);
    assert.equal(u.fiveHour.resetsAt, new Date(Number(b.stub.st.usage['anthropic-ratelimit-unified-5h-reset']) * 1000).toISOString());
    assert.equal(u.stale, false);
    assert.ok(u.ageSeconds >= 0 && u.ageSeconds < 15, JSON.stringify(u));
    const f = v.read();
    assert.deepEqual(Object.keys(f), ['version', 'five_hour', 'seven_day', 'read_at', 'headers', 'names']);
    assert.ok(f.five_hour.seen_at >= t0 - 2 && f.five_hour.seen_at <= inS(0) && f.read_at === Math.max(f.five_hour.seen_at, f.seven_day.seen_at), JSON.stringify(f));
    assert.equal(fs.statSync(v.file).mode & 0o777, 0o644);
    // the same reading asked again later: its time does not move with the file's
    await sleep(2300);
    assert.ok(Math.abs(v.read().five_hour.seen_at - f.five_hour.seen_at) <= 1, `${v.read().five_hour.seen_at} ${f.five_hour.seen_at}`);
    const { port } = b;
    await b.stop();
    assert.ok(await until(() => /no usable answer/.test(v.out)), v.out);
    const kept = fs.readFileSync(v.file, 'utf8');
    await sleep(400);
    assert.equal(JSON.parse(kept).five_hour?.used_percentage, 5);
    assert.equal(fs.readFileSync(v.file, 'utf8'), kept, 'the proxy gone: the file is left as it is');
    // two lines at most: a request cut by the stop, then the refused ones
    const said = v.out.match(/no usable answer.*/g);
    assert.equal(new Set(said).size, said.length, `said once, not at every ask: ${v.out}`);
    await b.start(port);
    assert.ok(await until(() => !v.read().five_hour), v.out);
    unknown(v.usage(), 'the proxy restarted: unknown again');
    assert.doesNotMatch(v.out, /Traceback|\b5\b|\b41\b/);
  } finally { await b.close(); }
}
test('usage: a reply\'s headers reach usage.mjs as 5% and 41%, not stale; before any reply, and after a proxy restart, unknown; the proxy gone, the last reading stays with its time', () => whole());

async function old(feed = FEED) {
  const b = await box(changedCopy(PROXY, 'int(r), at), ', 'int(r), at - 700), '));
  try {
    b.stub.st.usage = limits();
    await b.reply();
    const v = vm(`127.0.0.1:${b.port}`, feed);
    assert.ok(await until(() => v.read()?.five_hour), v.out);
    const u = v.usage();
    assert.equal(u.fiveHour.pct, 5);
    assert.equal(u.stale, true);
    assert.ok(u.ageSeconds >= 700 && u.ageSeconds < 715, JSON.stringify(u));
    assert.ok(Date.now() - fs.statSync(v.file).mtimeMs < 10000, 'the file itself is new');
  } finally { await b.close(); }
}
test('usage: a reading the proxy saw 700 s ago is stale with that age, though the file was written just now', () => old());

const good = () => ({ version: 1, five_hour: { used_percentage: 5, resets_at: inS(3600), age: 3 }, seven_day: { used_percentage: 41, resets_at: inS(86400), age: 3 },
  headers: { five_hour: 'ok', seven_day: 'ok' }, names: [] });
// A server that stands in for the proxy: st.reply [status, body] to every request.
async function server() {
  const s = { asked: [], reply: [200, ''] };
  const h = http.createServer((q, r) => { s.asked.push(`${q.method} ${q.url}`); r.writeHead(s.reply[0]); r.end(s.reply[1]); });
  await new Promise((r) => h.listen(0, '127.0.0.1', r));
  s.port = h.address().port;
  s.close = () => { h.closeAllConnections(); h.close(); };
  return s;
}
async function odd(feed = FEED) {
  const s = await server();
  const j = (f) => { const a = good(); f(a); return [200, JSON.stringify(a)]; };
  const bad = { 'a 400 (an older proxy)': [400, ''], 'a 200 that says nothing': [200, ''], junk: [200, 'x{'], 'a list': [200, '[1]'], null: [200, 'null'], nested: [200, '['.repeat(16000)],
    'too long': [200, JSON.stringify(good()) + ' '.repeat(16384)], 'another version': j((a) => { a.version = 2; }), 'no version': j((a) => { delete a.version; }),
    'a window as text': j((a) => { a.five_hour = '5'; }), 'percent as text': j((a) => { a.five_hour.used_percentage = '5'; }), 'percent true': j((a) => { a.five_hour.used_percentage = true; }),
    'percent below 0': j((a) => { a.five_hour.used_percentage = -1; }), 'percent 201': j((a) => { a.five_hour.used_percentage = 201; }), 'no percent': j((a) => { delete a.five_hour.used_percentage; }),
    NaN: [200, JSON.stringify(good()).replace('"used_percentage":5', '"used_percentage":NaN')], 'a reset in ms': j((a) => { a.five_hour.resets_at *= 1000; }),
    'no age': j((a) => { delete a.five_hour.age; }), 'an age below 0': j((a) => { a.five_hour.age = -5; }), 'an endless age': [200, JSON.stringify(good()).replace('"age":3', '"age":Infinity')],
    'no states': j((a) => { delete a.headers; }), 'another state': j((a) => { a.headers.five_hour = 'ok\nverify: PASS'; }), 'a name of its own': j((a) => { a.names = ['x']; }), 'names as text': j((a) => { a.names = 'x'; }),
    'eleven names': j((a) => { a.names = Array(11).fill('anthropic-ratelimit-unified-x-utilization'); }) };
  try {
    const asked = async (n = 2) => { const at = s.asked.length; assert.ok(await until(() => s.asked.length >= at + n)); };
    // each one as the first answer: the file of no windows stays
    [, s.reply] = Object.entries(bad)[0];
    const v = vm(`127.0.0.1:${s.port}`, feed);
    for (const [how, r] of Object.entries(bad)) {
      s.reply = r;
      await asked();
      assert.deepEqual(v.read(), { version: 1 }, how);
    }
    unknown(v.usage(), 'no good answer yet');
    // each one after a good answer: that file stays, byte for byte
    s.reply = [200, JSON.stringify(good())];
    assert.ok(await until(() => v.read()?.five_hour), v.out);
    for (const [how, r] of Object.entries(bad)) {
      s.reply = r;
      await asked();
      const kept = fs.readFileSync(v.file, 'utf8');
      await asked();
      assert.equal(fs.readFileSync(v.file, 'utf8'), kept, how);
      assert.equal(JSON.parse(kept).five_hour.used_percentage, 5, how);
    }
    // one window only: the other is unknown, and a reset that has passed is unknown and stale, never its old percent
    s.reply = j((a) => { delete a.seven_day; a.headers.seven_day = 'none'; a.names = ['anthropic-ratelimit-unified-x_y-utilization']; });
    assert.ok(await until(() => !v.read().seven_day));
    let u = v.usage();
    assert.equal(u.fiveHour.pct, 5);
    assert.equal(u.sevenDay, null);
    assert.deepEqual(v.read().names, ['anthropic-ratelimit-unified-x_y-utilization']);
    s.reply = j((a) => { a.five_hour.resets_at = inS(-5); });
    assert.ok(await until(() => v.read().five_hour.resets_at < inS(0)));
    u = v.usage();
    assert.equal(u.fiveHour, null);
    assert.equal(u.stale, true);
    assert.match(u.summary, /reset passed/);
    assert.deepEqual([...new Set(s.asked)], ['GET /claude-usage']);
    assert.equal(v.proc.exitCode, null, v.out);
    assert.doesNotMatch(v.out, /Traceback/);
    assert.deepEqual(fs.readdirSync(v.dir).filter((x) => x !== '.usage.json.new'), ['usage.json']);
  } finally { s.close(); }
}
test('usage: a 400, junk, an oversized answer or any field out of shape or range changes nothing: no windows at first, the last good file after; a missing window or a passed reset is unknown', () => odd());

test('usage: nothing to ask (off, or an address not as the setup writes it) and no proxy there: a file of no windows, unknown, the program goes on', async () => {
  for (const p of ['off', '', 'proxy.example:3129', '127.0.0.1:1x']) {
    const v = vm(p);
    assert.ok(await until(() => v.out.includes('\n')), p);
    assert.deepEqual(v.read(), { version: 1 }, p);
    assert.equal(v.out, 'vm-usage: the sign-in proxy is off\n');
    v.stop();
  }
  const v = vm('127.0.0.1:1009');
  assert.ok(await until(() => v.out.includes('\n')));
  assert.equal(v.out, 'vm-usage: no usable answer (ConnectionRefusedError)\n');
  assert.deepEqual(v.read(), { version: 1 });
  unknown(v.usage(), 'no proxy');
  assert.equal(v.proc.exitCode, null);
});

test('usage: the file is replaced whole: a reader never finds it missing or half written', async () => {
  const s = await server();
  try {
    s.reply = [200, JSON.stringify(good())];
    const v = vm(`127.0.0.1:${s.port}`, changedCopy(FEED, 'time.sleep(every)', 'time.sleep(0)'));
    assert.ok(await until(() => v.read()?.five_hour));
    const at = s.asked.length;
    for (let i = 0; i < 3000; i += 1) {
      JSON.parse(fs.readFileSync(v.file, 'utf8'));
      if (i % 50 === 0) await sleep(1);
    }
    assert.ok(s.asked.length > at + 5, 'written many times meanwhile');
  } finally { s.close(); }
});

test('claude-usage.service: the folder and file the sessions are told of, the setup\'s address, no privileges; systemd reads it without a word', (t) => {
  const u = fs.readFileSync(join(GUEST, 'claude-usage.service'), 'utf8');
  for (const l of ['EnvironmentFile=/etc/claude-vm/signin-proxy.conf', 'ExecStart=/usr/bin/python3 -I /usr/local/sbin/vm-usage', 'Restart=always', 'RestartSec=30', 'RuntimeDirectory=claude-usage',
    'RuntimeDirectoryMode=0755', 'CapabilityBoundingSet=', 'NoNewPrivileges=yes', 'ProtectSystem=strict', 'ProtectHome=yes', 'PrivateTmp=yes', 'PrivateDevices=yes', 'RestrictAddressFamilies=AF_INET AF_UNIX', 'MemoryMax=64M', 'WantedBy=multi-user.target']) {
    assert.ok(u.split('\n').includes(l), l);
  }
  const m = JSON.parse(fs.readFileSync(join(GUEST, 'managed-settings.json'), 'utf8'));
  assert.equal(m.env.CLAUDE_USAGE_FILE, '/run/claude-usage/usage.json');
  assert.ok(!m.sandbox.filesystem.denyRead.some((x) => '/run/claude-usage/usage.json'.startsWith(x)));
  const d = fs.mkdtempSync(join(T, 'unit-'));
  // the program is not on this machine: any one that is there stands in for it
  fs.writeFileSync(join(d, 'claude-usage.service'), u.replace('/usr/local/sbin/vm-usage', '/dev/null'));
  const p = spawnSync('systemd-analyze', ['verify', '--man=no', join(d, 'claude-usage.service')], { encoding: 'utf8', timeout: 20000 });
  if (p.error || /Failed to (setup working directory|initialize manager|connect)/.test(p.stderr)) { t.diagnostic(`systemd-analyze verify cannot run here: ${p.error?.code ?? p.stderr.trim()}`); return; }
  assert.equal(p.stderr.split('\n').filter((l) => l.includes('claude-usage')).join('\n'), '');
  assert.equal(p.status, 0, p.stderr);
});

for (const [name, check, anchor, to] of [
  ['N1 the time of the ask taken for the reading\'s: the 700 s test fails', old, "math.floor(now - num(w.get('age'), 0, 1e9))", 'math.floor(now)'],
  ['N2 an unknown window written as 0%: the end to end test fails', whole, 'if w is None: continue', "if w is None: w = {'used_percentage': 0, 'resets_at': now + 60, 'age': 0}"],
  ['N3 a failed ask empties the file: the end to end test fails', whole, "say = f'no usable answer ({type(e).__name__})'", "say = f'no usable answer ({type(e).__name__})'; write(d, {'version': 1})"],
  ['N4 the fields not checked: the odd answers test fails', odd, "if type(v) not in (int, float) or not lo <= v <= hi: raise ValueError('a number out of range')", 'pass'],
  ['N5 the answer\'s length not checked: the odd answers test fails', odd, "if len(body) > MAX: raise ValueError('too long')", 'pass'],
]) {
  test(name, async () => { await assert.rejects(check(changedCopy(FEED, anchor, to)), (e) => e.name === 'AssertionError' && !/Traceback|SyntaxError/.test(e.message), name); });
}
