// G52 part 5 (plan: .agent-runs/2026-12-07-g52-part5/plan.md, section 7 A): the sign-in proxy
// (claude-vm/signin-proxy/proxy.py) against a stub Anthropic, offline, as the session user, never root.
// A small client here stands in for Claude Code: CONNECT, TLS with the kit CA, raw HTTP/1.1.
// R1-R14 and R16-R21 check behaviour; M1-M13 run one of them on a mutated copy of proxy.py and must see it fail.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import tls from 'node:tls';
import zlib from 'node:zlib';
import crypto from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { startStub } from './claude-vm/signin-proxy/stub-anthropic.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const PROXY = join(HERE, 'claude-vm/signin-proxy/proxy.py');
// Every child gets this environment and nothing else: the session's (lowercase) proxy variables never reach it.
const ENV = { PATH: '/usr/bin:/bin', LANG: 'C.UTF-8' };
const UID = process.getuid();
const API = 'api.anthropic.com';
const PLAT = 'platform.claude.com';
const STATUS = 'status.anthropic.com'; // intercepted (a suffix name), outside the swap list
const MCP = 'mcp-proxy.anthropic.com'; // claude.ai connectors: swapped, replies never recorded (W107)
const LOGS = []; // { log, out } of every run of the unmutated proxy, for R9
const REALS = new Set(); // every real value any stub knew, for R9
let T, KIT, STUBCA, KITPEM;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const rnd = (p) => p + crypto.randomBytes(24).toString('hex');
const core = (v) => v.replace(/^sk-ant-[a-z0-9]+-/, '');
const py = (args, file = PROXY) => spawnSync('python3', ['-I', '-B', file, ...args], { env: ENV, encoding: 'utf8', timeout: 20000 });
const until = async (f, ms = 5000) => {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(40)) if (f()) return true;
  return Boolean(f());
};
// Any real value, whole or any 16-character piece of its random part.
function leaked(text, values) {
  for (const v of values) {
    const c = core(v);
    if (text.includes(v)) return true;
    for (let i = 0; i + 16 <= c.length; i++) if (text.includes(c.slice(i, i + 16))) return true;
  }
  return false;
}

before(() => {
  T = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), 'signin-proxy-')));
  KIT = join(T, 'kit-ca');
  STUBCA = join(T, 'stub-ca');
  for (const args of [['ca', KIT], ['ca', STUBCA], ['leaf', STUBCA, API], ['leaf', STUBCA, PLAT], ['leaf', STUBCA, STATUS], ['leaf', STUBCA, MCP]]) {
    const p = py(args);
    assert.equal(p.status, 0, p.stderr);
  }
  KITPEM = fs.readFileSync(join(KIT, 'ca.pem'));
});
after(() => fs.rmSync(T, { recursive: true, force: true }));

// A state dir made by the unmutated `proxy.py init` from a login file shaped like .credentials.json.
function initState() {
  const d = fs.mkdtempSync(join(T, 'w-'));
  const real = { access: rnd('sk-ant-oat01-'), refresh: rnd('sk-ant-ort01-') };
  const creds = join(d, 'real-creds.json');
  fs.writeFileSync(creds, JSON.stringify({ claudeAiOauth: { accessToken: real.access, refreshToken: real.refresh, expiresAt: Date.now() + 3600e3, scopes: ['user:inference'], subscriptionType: 'max' } }));
  const state = join(d, 'state');
  const p = py(['init', '--state-dir', state, '--login', creds, '--fake-login', join(d, 'fake.json')]);
  assert.equal(p.status, 0, p.stderr);
  fs.rmSync(creds);
  const f = JSON.parse(fs.readFileSync(join(d, 'fake.json'), 'utf8')).claudeAiOauth;
  assert.ok(f.accessToken.startsWith('fake-') && f.refreshToken.startsWith('fake-'));
  assert.ok(Math.abs(f.expiresAt - (Date.now() + 120e3)) < 10e3, 'fake expiry 2 minutes ahead, in ms like the real one');
  return { d, state, real, fake: { access: f.accessToken, refresh: f.refreshToken }, log: join(d, 'log.jsonl'), out: '' };
}

// A world: state, a stub that knows the real pair, and proxy.py (file: the unmutated one or a mutated copy).
async function world(file = PROXY, extra = []) {
  const w = initState();
  w.file = file;
  w.stub = await startStub({ caDir: STUBCA, real: w.real });
  if (file === PROXY) LOGS.push(w);
  w.start = (more = extra) => new Promise((res, rej) => {
    const p = spawn('python3', ['-I', '-B', file, 'serve', '--state-dir', w.state, '--ca-dir', KIT, '--log', w.log,
      '--rehearsal', '--offline', '--expect-uid', String(UID), '--fake-lifetime', '30', '--upstream-ca', join(STUBCA, 'ca.pem'),
      '--upstream-map', `${API}=127.0.0.1:${w.stub.port}`, '--upstream-map', `${PLAT}=127.0.0.1:${w.stub.port}`, '--upstream-map', `${STATUS}=127.0.0.1:${w.stub.port}`, '--upstream-map', `${MCP}=127.0.0.1:${w.stub.port}`, ...more],
    { env: ENV, stdio: ['ignore', 'pipe', 'pipe'] });
    w.proc = p;
    w.exited = new Promise((r) => p.on('exit', (code, sig) => r({ code, sig })));
    let mine = ''; // this process's output only: a restart must not pick up the old port
    p.stderr.on('data', (d) => { w.out += d; });
    p.stdout.on('data', (d) => {
      w.out += d;
      mine += d;
      const m = /listening 127\.0\.0\.1:(\d+) REHEARSAL/.exec(mine);
      if (m) { w.port = Number(m[1]); res(); }
    });
    w.exited.then((e) => rej(new Error(`proxy exited ${e.code} ${e.sig}: ${w.out}`)));
  });
  w.stop = async () => {
    if (w.proc.exitCode === null && w.proc.signalCode === null) w.proc.kill('SIGTERM');
    await w.exited;
  };
  w.close = async () => {
    await w.stop();
    await w.stub.close();
    for (const v of w.stub.st.issued) REALS.add(v);
  };
  w.lines = () => (fs.existsSync(w.log) ? fs.readFileSync(w.log, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
  w.events = () => w.lines().flatMap((l) => l.events || []);
  w.st = () => JSON.parse(fs.readFileSync(join(w.state, 'state.json'), 'utf8'));
  await w.start();
  return w;
}

// Runs fn on a fresh world and always tears it down.
async function inWorld(file, extra, fn) {
  const w = await world(file, extra);
  try { await fn(w); } finally { await w.close(); }
}

function readAll(s, ms = 15000) {
  return new Promise((res) => {
    const parts = [];
    const done = () => { clearTimeout(tm); res(Buffer.concat(parts)); };
    const tm = setTimeout(() => { s.destroy(); done(); }, ms);
    s.on('data', (d) => parts.push(d));
    s.on('end', done);
    s.on('close', done);
    s.on('error', () => {});
  });
}

function untilHead(s) {
  return new Promise((res) => {
    let buf = Buffer.alloc(0);
    const on = (d) => {
      buf = Buffer.concat([buf, d]);
      if (buf.indexOf('\r\n\r\n') >= 0) { s.off('data', on); res(buf.toString('latin1')); }
    };
    s.on('data', on);
    s.on('close', () => res(buf.toString('latin1')));
  });
}

// CONNECT host:port through the proxy; on 200, TLS with the kit CA as the only trust anchor.
async function connect(w, host, port = 443) {
  const s = net.connect(w.port, '127.0.0.1');
  s.on('error', () => {});
  s.write(`CONNECT ${host}:${port} HTTP/1.1\r\nHost: ${host}:${port}\r\n\r\n`);
  const status = Number((await untilHead(s)).split(' ')[1]);
  if (status !== 200) { s.destroy(); return { status }; }
  const t = tls.connect({ socket: s, servername: host, ca: KITPEM, ALPNProtocols: ['http/1.1'] });
  await new Promise((res, rej) => { t.once('secureConnect', res); t.once('error', rej); });
  return { status, sock: t };
}

function parseResp(raw) {
  const i = raw.indexOf('\r\n\r\n');
  const [first, ...hl] = raw.subarray(0, Math.max(i, 0)).toString('latin1').split('\r\n');
  const headers = Object.fromEntries(hl.map((l) => [l.split(':')[0].toLowerCase(), l.slice(l.indexOf(':') + 1).trim()]));
  return { status: Number(first.split(' ')[1]), headers, body: raw.subarray(i + 4), text: raw.toString('latin1') };
}

async function http(w, host, { method = 'GET', path = '/', headers = {}, body, hostHeader = host } = {}) {
  const c = await connect(w, host);
  if (c.status !== 200) return { status: c.status, text: '' };
  const b = body === undefined ? Buffer.alloc(0) : Buffer.isBuffer(body) ? body : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body));
  const h = { Host: hostHeader, ...headers, ...(body === undefined ? {} : { 'Content-Length': b.length }), Connection: 'close' };
  c.sock.write(Buffer.concat([Buffer.from(`${method} ${path} HTTP/1.1\r\n${Object.entries(h).map(([k, v]) => `${k}: ${v}\r\n`).join('')}\r\n`), b]));
  return parseResp(await readAll(c.sock));
}

const bearer = (v) => ({ Authorization: `Bearer ${v}` });
const json = { 'Content-Type': 'application/json' };
const messages = (w, tok, body = { model: 'm', messages: [{ role: 'user', content: 'ping' }] }, more = {}) =>
  http(w, API, { method: 'POST', path: '/v1/messages?beta=true', headers: { ...bearer(tok), ...json, ...more }, body });
const refresh = (w, tok, path = '/v1/oauth/token') =>
  http(w, PLAT, { method: 'POST', path, headers: json, body: { grant_type: 'refresh_token', refresh_token: tok, client_id: 'cid-1' } });
const lastSeen = (w) => w.stub.st.seen.at(-1);

// ---- the checks; each takes the proxy file so a mutation can run it ----

async function r1(file = PROXY) {
  await inWorld(file, [], async (w) => {
    const r = await messages(w, w.fake.access);
    assert.equal(r.status, 200, r.text);
    assert.equal(JSON.parse(r.body).content[0].text, 'pong');
    assert.equal(lastSeen(w).headers.authorization, `Bearer ${w.real.access}`);
    assert.ok(await until(() => w.lines().some((l) => l.host === API && l.path === '/v1/messages?beta='
      && String(l.creds.authorization).startsWith('fake-current:') && l.swapped?.[0] === 'authorization' && l.status === 200)));
  });
}

async function r2() {
  await inWorld(PROXY, [], async (w) => {
    for (const [h, ev] of [[bearer(rnd('someone-elses-')), 'foreign authorization'], [{ 'x-api-key': rnd('sk-ant-api03-') }, 'foreign x-api-key'],
      [{ Cookie: `theme=dark; sid=${rnd('s')}` }, 'foreign cookie theme']]) {
      const r = await http(w, API, { path: '/api/hello', headers: h });
      assert.equal(r.status, 403, ev);
      assert.ok(await until(() => w.events().includes(ev)), ev);
    }
    assert.equal(w.stub.st.seen.length, 0);
  });
}

async function r3() {
  await inWorld(PROXY, [], async (w) => {
    assert.equal((await connect(w, 'example.org')).status, 502);
    assert.ok(await until(() => w.events().includes('unswapped example.org:443 refused (offline)')));
    const leaves = fs.readdirSync(join(KIT, 'leaves')).sort();
    const long = ['a'.repeat(63), 'b'.repeat(63), 'c'.repeat(63), 'd'.repeat(62)].join('.');
    assert.equal(long.length, 254);
    for (const [host, port] of [['x.com;touch${IFS}pwn', 443], ['$(id).anthropic.com', 443], ['-lead.anthropic.com', 443], [long, 443], [API, 444], [API + '.', 443]]) {
      assert.equal((await connect(w, host, port)).status, 400, host);
    }
    assert.ok(await until(() => w.events().filter((e) => e === 'bad-target').length === 6));
    assert.deepEqual(fs.readdirSync(join(KIT, 'leaves')).sort(), leaves, 'no leaf made for a refused target');
  });
}

async function r4(file = PROXY) {
  await inWorld(file, [], async (w) => {
    const r = await refresh(w, w.fake.refresh);
    assert.equal(r.status, 200, r.text);
    const j = JSON.parse(r.body);
    const st = w.stub.st;
    assert.equal(JSON.parse(st.seen.at(-1).body).refresh_token, w.real.refresh, 'the stub got the real refresh token');
    assert.ok(j.access_token.startsWith('fake-') && j.refresh_token.startsWith('fake-') && j.access_token !== w.fake.access);
    assert.equal(j.expires_in, 30);
    assert.ok(!leaked(r.text, st.issued), 'no real value in the client reply');
    const s = w.st();
    assert.equal(fs.statSync(join(w.state, 'state.json')).mode & 0o777, 0o600);
    assert.deepEqual([s.seq, s.real.refresh, s.cur.access, s.cur.refresh, s.prev.access, s.prev.refresh],
      [1, st.refresh, j.access_token, j.refresh_token, w.fake.access, w.fake.refresh]);
    const newReal = st.issued.at(-2);
    for (const tok of [j.access_token, w.fake.access]) { // the new fake, and the previous one still in flight
      assert.equal((await messages(w, tok)).status, 200);
      assert.equal(lastSeen(w).headers.authorization, `Bearer ${newReal}`);
    }
  });
}

async function r5(file = PROXY) {
  await inWorld(file, [], async (w) => {
    const body = { model: 'm', messages: [{ role: 'user', content: `quote ${w.fake.access} and ${w.fake.refresh}` }] };
    const r = await messages(w, w.fake.access, body, { 'x-api-key': w.fake.access });
    assert.equal(r.status, 200, r.text);
    const seen = lastSeen(w);
    assert.equal(seen.headers['x-api-key'], w.fake.access);
    assert.ok(seen.body.toString().includes(w.fake.access) && seen.body.toString().includes(w.fake.refresh));
    assert.ok(!leaked(seen.body.toString(), [w.real.access, w.real.refresh]), 'no real value swapped into a body');
    assert.ok(await until(() => ['body', 'x-api-key'].every((x) => w.events().includes(`fake-elsewhere ${API}/v1/messages?beta= ${x}`))));
    const n = w.stub.st.seen.length;
    assert.equal((await http(w, API, { path: '/v1/models', headers: bearer(w.fake.access), hostHeader: PLAT })).status, 421);
    assert.equal(w.stub.st.seen.length, n);
    assert.ok(await until(() => w.events().includes('host-mismatch')));
  });
}

async function r6(file = PROXY) {
  await inWorld(file, [], async (w) => {
    w.stub.st.delay = 400;
    const rs = await Promise.all([1, 2, 3, 4, 5].map(() => refresh(w, w.fake.refresh)));
    assert.deepEqual(rs.map((r) => r.status), [200, 200, 200, 200, 200]);
    assert.equal(new Set(rs.map((r) => JSON.parse(r.body).access_token)).size, 1, 'all five get the same fakes');
    assert.equal(w.stub.st.refreshes, 1);
    assert.ok(await until(() => w.events().filter((e) => e === 'refresh-replay').length === 4));
  });
}

async function r7() {
  await inWorld(PROXY, [], async (w) => {
    w.stub.st.mode = 'reject';
    const before = fs.readFileSync(join(w.state, 'state.json'), 'utf8');
    const r = await refresh(w, w.fake.refresh);
    assert.equal(r.status, 400);
    assert.equal(r.body.toString(), '{"error":"invalid_grant"}');
    assert.equal(fs.readFileSync(join(w.state, 'state.json'), 'utf8'), before);
    assert.ok(await until(() => w.events().includes('REAL REFRESH REJECTED: sign in again')));
  });
}

async function r8(file = PROXY) {
  const w = initState();
  const [r1d, r2d, r3d, clean, empty] = ['root', 'tmp', 'shm', 'clean', 'empty'].map((n) => {
    fs.mkdirSync(join(w.d, n));
    return join(w.d, n);
  });
  fs.mkdirSync(join(r1d, 'home/.cache'), { recursive: true });
  fs.writeFileSync(join(r1d, 'home/.cache/.session'), `x${w.real.access}y`);
  fs.writeFileSync(join(r2d, 'piece'), `start ${core(w.real.refresh).slice(0, 16)} end`);
  fs.writeFileSync(join(r3d, 'ok'), 'nothing here');
  fs.writeFileSync(join(clean, 'ok'), 'hello');
  const child = spawn('sleep', ['30'], { env: { ...ENV, LEAK: w.real.access } });
  try {
    await sleep(100);
    const scan = (...a) => py(['scan', '--state-dir', w.state, ...a], file);
    const p = scan('--uid', String(UID), '--root', r1d, '--root', r2d, '--root', r3d, '--pid', String(child.pid));
    assert.equal(p.status, 1, p.stderr);
    for (const want of [`HIT ${join(r1d, 'home/.cache/.session')} first16,last16,whole\n`, `HIT ${join(r2d, 'piece')} first16\n`,
      `HIT pid ${child.pid} environ first16,last16,whole\n`]) assert.ok(p.stdout.includes(want), `${want} in ${p.stdout}`);
    assert.match(p.stdout, /scan: FAIL real value found files=3 bytes=\d+ procs=1 hits=3\n$/);
    assert.ok(!leaked(p.stdout + p.stderr, [w.real.access, w.real.refresh]), 'the scan prints names, never values');
    const ok = scan('--uid', String(UID), '--root', clean);
    assert.equal(ok.stdout, 'scan: OK files=1 bytes=5 procs=0 hits=0\n');
    const other = scan('--uid', String(UID + 1), '--root', r1d);
    assert.equal(other.status, 1);
    assert.match(other.stdout, /^scan: FAIL nothing scanned files=0 /, 'a file of another uid is not counted');
    assert.match(scan('--uid', String(UID), '--root', empty).stdout, /^scan: FAIL nothing scanned files=0 /);
    assert.match(scan('--uid', String(UID), '--root', empty, '--extra', join(clean, 'ok')).stdout, /^scan: FAIL nothing scanned files=0 extras=1 /,
      'extra files never count as scanned (review fix 6)');
  } finally { child.kill(); }
}

async function r9(file = PROXY) {
  await inWorld(file, [], async (w) => {
    assert.equal((await messages(w, w.fake.access)).status, 200);
    assert.equal((await refresh(w, w.fake.refresh)).status, 200);
    await until(() => w.lines().length >= 3);
    const reals = [...w.stub.st.issued];
    assert.ok(!leaked(fs.readFileSync(w.log, 'utf8') + w.out, reals), 'no real value in the log or the output');
  });
  if (file !== PROXY) return;
  assert.ok(LOGS.length >= 8 && REALS.size >= 16);
  for (const w of LOGS) assert.ok(!leaked(fs.readFileSync(w.log, 'utf8') + w.out, [...REALS]), `real value in ${w.log}`);
}

async function r11(file = PROXY) {
  await inWorld(file, [], async (w) => {
    const r = await http(w, API, { path: '/v1/sessions/new', headers: bearer(w.fake.access) });
    assert.equal(r.status, 200);
    const v = JSON.parse(r.body).session.session_token;
    assert.ok(await until(() => w.lines().some((l) => l.keys?.includes('session_token'))));
    const poll = async (tok) => http(w, API, { path: '/v1/sessions/poll', headers: bearer(tok) });
    assert.equal((await poll(v)).status, 200);
    assert.equal(lastSeen(w).headers.authorization, `Bearer ${v}`, 'passed unchanged');
    assert.ok(await until(() => w.lines().some((l) => String(l.creds?.authorization).startsWith('upstream-issued:'))));
    await w.stop();
    await w.start();
    assert.equal((await poll(v)).status, 200, 'still known after a restart');
    assert.equal((await poll(rnd('sess-'))).status, 403, 'a value never issued is foreign');
  });
}

// The rule added after the first draft (run log 2026-12-07): a credential-like key in an inference reply
// (model output the client can steer) is never recorded, so a later request with its value is foreign.
async function r21(file = PROXY) {
  await inWorld(file, [], async (w) => {
    const chosen = rnd('chosen-by-the-client-');
    const r = await messages(w, w.fake.access, { model: 'm', messages: [], echo_tool_input: { api_token: chosen } });
    assert.equal(r.status, 200);
    assert.equal(JSON.parse(r.body).content[1].input.api_token, chosen, 'the reply did carry the value under a credential key');
    const n = w.stub.st.seen.length;
    assert.equal((await http(w, API, { path: '/v1/sessions/poll', headers: bearer(chosen) })).status, 403);
    assert.equal(w.stub.st.seen.length, n);
    assert.ok(await until(() => w.events().includes('foreign authorization')));
  });
}

async function r17(file = PROXY) {
  const w = await world(file, ['--crash-after-state-write']);
  try {
    const r = await refresh(w, w.fake.refresh);
    assert.ok(Number.isNaN(r.status), 'the client got no reply');
    assert.equal((await w.exited).sig, 'SIGKILL');
    assert.equal(w.st().seq, 1);
    await w.start([]);
    const m = await messages(w, w.fake.access); // the client still holds the fakes it had: now the previous ones
    assert.equal(m.status, 200, m.text);
    assert.equal(lastSeen(w).headers.authorization, `Bearer ${w.stub.st.issued.at(-2)}`, 'the rotated real token');
    const r2 = await refresh(w, w.fake.refresh);
    assert.equal(r2.status, 200, r2.text);
    assert.equal(w.stub.st.refreshes, 2);
  } finally { await w.close(); }
}

// ---- the tests ----

test('R1 swap: the stub gets the real access token, the client 200; the log shows host, path, fake-current, swapped', () => r1());
test('R2 a foreign Authorization, x-api-key and Cookie each get 403, logged foreign <header>; the stub sees none', () => r2());
test('R3 an unknown host is refused under --offline and listed unswapped; bad CONNECT targets get 400 bad-target and no leaf', () => r3());
test('R4 refresh: the stub gets the real refresh token; state.json rotated, both fake pairs, 0600; the client gets only fakes', () => r4());
test('R5 no oracle: fakes in a body or x-api-key reach the stub unchanged, logged fake-elsewhere; a mismatched Host gets 421', () => r5());
test('R6 five refreshes at once: the stub counts 1, all five clients get the same fakes', () => r6());
test('R7 invalid_grant: state unchanged, REAL REFRESH REJECTED logged, the error passed unchanged', () => r7());
test('R8 leak scan: a hidden file, an environ and a 16-character piece found, by name only; clean, other-uid and empty trees', () => r8());
test('R9 the logs and the proxy output of every run so far hold no real value', () => r9());

test('R10 WebSocket: the stub sees the real token in the upgrade, frames echo unchanged', async () => {
  await inWorld(PROXY, [], async (w) => {
    const c = await connect(w, API);
    c.sock.write(`GET /v1/session/ws HTTP/1.1\r\nHost: ${API}\r\nAuthorization: Bearer ${w.fake.access}\r\nUpgrade: websocket\r\n`
      + 'Connection: Upgrade\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n');
    assert.match(await untilHead(c.sock), /^HTTP\/1\.1 101 /);
    c.sock.write('frame-one');
    const back = await new Promise((r) => c.sock.once('data', (d) => r(d.toString())));
    assert.equal(back, 'frame-one');
    assert.equal(w.stub.st.wsAuth, `Bearer ${w.real.access}`);
    assert.ok(await until(() => w.events().includes('websocket: frames relayed unchanged')));
    c.sock.destroy();
  });
});

test('R11 upstream-issued: a session credential from a reply passes unchanged, also after a restart; one never issued is 403', () => r11());

test('R31 A96 run 1: a session credential packed as base64 JSON under "secret" passes unchanged; one never issued is still 403', async () => {
  await inWorld(PROXY, [], async (w) => {
    const r = await http(w, API, { path: '/v1/sessions/new-packed', headers: bearer(w.fake.access) });
    assert.equal(r.status, 200);
    const v = JSON.parse(Buffer.from(JSON.parse(r.body).data.secret, 'base64url').toString()).session_ingress_token;
    assert.ok(await until(() => w.lines().some((l) => l.keys?.includes('secret'))));
    const poll = async (tok) => http(w, API, { path: '/v1/sessions/poll', headers: bearer(tok) });
    assert.equal((await poll(v)).status, 200);
    assert.equal(lastSeen(w).headers.authorization, `Bearer ${v}`, 'passed unchanged');
    assert.equal((await poll(rnd('sess-'))).status, 403, 'a value never issued is foreign');
  });
});

test('R32 A96 run 1: --sk-ant-skip drops only the sk-ant-shape check there; a real value in the same folder is still a HIT', async () => {
  await inWorld(PROXY, [], async (w) => {
    const root = join(w.d, 'skroot'), ver = join(root, 'versions');
    fs.mkdirSync(ver, { recursive: true });
    fs.writeFileSync(join(ver, 'prog'), `literal sk-ant-${'x'.repeat(30)} in the program`);
    const scan = (...a) => py(['scan', '--state-dir', w.state, '--uid', String(UID), '--root', root, ...a], PROXY);
    assert.match(scan().stdout, /HIT .*prog unknown-sk-ant\(\? [0-9a-f]{8}\)\n/, 'without the skip: a HIT');
    assert.match(scan('--sk-ant-skip', ver).stdout, /^scan: OK files=1 /);
    fs.writeFileSync(join(ver, 'leak'), `x${w.real.access}y`);
    assert.match(scan('--sk-ant-skip', ver).stdout, /HIT .*leak first16,last16,whole\n/);
  });
});

test('R33 A96 run 2: the leak scan treats an Anthropic-issued sk-ant value (Remote Control\'s session token) as known; any other is a HIT with its kind', async () => {
  await inWorld(PROXY, [], async (w) => {
    const r = await http(w, API, { path: '/v1/sessions/new-packed', headers: bearer(w.fake.access) });
    const v = JSON.parse(Buffer.from(JSON.parse(r.body).data.secret, 'base64url').toString()).session_ingress_token;
    assert.ok(await until(() => w.lines().some((l) => l.keys?.includes('secret'))));
    const root = join(w.d, 'envroot'); fs.mkdirSync(root);
    fs.writeFileSync(join(root, 'environ'), `A=1\0TOKEN=${v}\0B=2\0`);
    const scan = () => py(['scan', '--state-dir', w.state, '--uid', String(UID), '--root', root], PROXY);
    assert.match(scan().stdout, /^scan: OK files=1 /, 'issued: known');
    fs.writeFileSync(join(root, 'other'), `${rnd('sk-ant-si-')}\0`);
    assert.match(scan().stdout, /HIT .*other unknown-sk-ant\(si [0-9a-f]{8}\)\n/, 'never issued: a HIT');
  });
});

test('R12 an unreadable 2xx refresh reply (not JSON, brotli) gives 502 REAL REFRESH UNREADABLE and no real value; the next refresh is a local 400, never resent', async () => {
  for (const mode of ['nonjson', 'brotli']) {
    await inWorld(PROXY, ['--replay-s', '0'], async (w) => {
      w.stub.st.mode = mode;
      const r = await refresh(w, w.fake.refresh);
      assert.equal(r.status, 502, mode);
      assert.equal(w.stub.st.refreshes, 1);
      assert.ok(!leaked(r.text, w.stub.st.issued), mode);
      assert.ok(await until(() => w.events().includes('REAL REFRESH UNREADABLE')), mode);
      assert.equal(w.st().seq, 0, 'nothing stored from an unreadable reply');
      const again = await refresh(w, w.fake.refresh);
      assert.equal(again.status, 400, mode);
      assert.equal(again.body.toString(), '{"error":"invalid_grant"}');
      assert.equal(w.stub.st.refreshes, 1, 'the possibly spent real refresh token is never sent again');
      assert.ok(await until(() => w.events().includes('REAL REFRESH LOST: sign in again')), mode);
      await w.stop(); await w.start(['--replay-s', '0']);
      assert.equal((await refresh(w, w.fake.refresh)).status, 400, 'the mark survives a restart');
      assert.equal(w.stub.st.refreshes, 1);
    });
  }
});

test('R13 test-only options need --rehearsal; --rehearsal refused with state under /var/lib or as uid 0', () => {
  const w = initState();
  const base = ['serve', '--state-dir', w.state, '--ca-dir', KIT, '--log', w.log];
  for (const extra of [['--offline'], ['--upstream-map', `${API}=127.0.0.1:9`], ['--fake-lifetime', '30'], ['--expect-uid', String(UID)], ['--crash-after-state-write']]) {
    const p = py([...base, ...extra]);
    assert.equal(p.status, 2, extra.join(' '));
    assert.match(p.stderr, /test-only options need --rehearsal/);
  }
  const v = py(['serve', '--state-dir', '/var/lib/signin-proxy-kit/real', '--ca-dir', KIT, '--log', w.log, '--rehearsal']);
  assert.equal(v.status, 2);
  assert.match(v.stderr, /never runs as uid 0 or with its state under \/var\/lib/);
  const src = fs.readFileSync(PROXY, 'utf8');
  assert.equal(src.split('os.geteuid()').length, 2, 'the effective-uid read occurs exactly once');
  const root = join(w.d, 'proxy-uid0.py');
  fs.writeFileSync(root, src.replace('os.geteuid()', '0'));
  const r = py([...base, '--rehearsal', '--expect-uid', String(UID)], root);
  assert.equal(r.status, 2, r.stdout + r.stderr);
  assert.match(r.stderr, /never runs as uid 0/);
  assert.equal(fs.existsSync(w.log), false, 'refused before the log is opened');
});

test('R14 a kit-CA leaf for a name outside the 4 suffixes is rejected by Node TLS (the name constraint); one inside is accepted', async () => {
  const outcome = async (host) => {
    const p = py(['leaf', KIT, host]);
    assert.equal(p.status, 0, p.stderr);
    const srv = tls.createServer({ key: fs.readFileSync(join(KIT, 'leaf.key')), cert: fs.readFileSync(p.stdout.trim()) }, (s) => s.end());
    await new Promise((r) => srv.listen(0, '127.0.0.1', r));
    try {
      return await new Promise((res) => {
        const c = tls.connect({ port: srv.address().port, host: '127.0.0.1', servername: host, ca: KITPEM }, () => { c.destroy(); res('ok'); });
        c.on('error', (e) => res(e.message)); // Node's code here is UNSPECIFIED
      });
    } finally { srv.close(); }
  };
  assert.equal(await outcome('claude.ai'), 'ok');
  assert.equal(await outcome('example.org'), 'permitted subtree violation');
});

test('R16 the real dir or file looser than 0700/0600, or owned by another uid, is refused', () => {
  const w = initState();
  const sj = join(w.state, 'state.json');
  const serve = (uid = UID) => py(['serve', '--state-dir', w.state, '--ca-dir', KIT, '--log', w.log, '--rehearsal', '--expect-uid', String(uid)]);
  for (const [path, mode, back] of [[w.state, 0o750, 0o700], [sj, 0o640, 0o600]]) {
    fs.chmodSync(path, mode);
    const p = serve();
    assert.equal(p.status, 1, p.stdout);
    assert.match(p.stderr, new RegExp(`refused: ${path} must be owned by uid ${UID}`));
    fs.chmodSync(path, back);
  }
  const o = serve(UID + 1);
  assert.equal(o.status, 1);
  assert.match(o.stderr, /refused: .* must be owned by uid/);
});

test('R17 crash after the state write: restarted, the previous fake reaches the rotated real token and the next refresh works', () => r17());

test('R18 with --pass-revoke (the kit), revoke after a rotation reaches the stub with the rotated real refresh token, never the spent one', async () => {
  await inWorld(PROXY, ['--pass-revoke'], async (w) => {
    assert.equal((await refresh(w, w.fake.refresh)).status, 200);
    const r = await http(w, PLAT, { method: 'POST', path: '/v1/oauth/token/revoke', headers: json, body: { token: w.fake.refresh, token_type_hint: 'refresh_token' } });
    assert.equal(r.status, 200);
    assert.deepEqual(w.stub.st.revoked, [w.stub.st.refresh]);
    assert.notEqual(w.stub.st.revoked[0], w.real.refresh);
    assert.ok(await until(() => w.events().includes('revoke-or-other /v1/oauth/token/revoke 200')));
  });
});

test('R19 caps: a platform body over 64 KiB gets 413 unforwarded; a gzip body past 8 MiB decoded passes unchanged, not scanned', async () => {
  await inWorld(PROXY, [], async (w) => {
    const big = await http(w, PLAT, { method: 'POST', path: '/v1/oauth/token', headers: json, body: 'x'.repeat(70 << 10) });
    assert.equal(big.status, 413);
    assert.equal(w.stub.st.seen.length, 0);
    const gz = zlib.gzipSync(Buffer.alloc(200 << 20)); // 200 MiB decoded: far past the cap
    const r = await messages(w, w.fake.access, gz, { 'Content-Encoding': 'gzip' });
    assert.equal(r.status, 200, r.text);
    assert.ok(lastSeen(w).body.equals(gz), 'byte-identical');
    assert.ok(await until(() => w.lines().some((l) => l.not_scanned_request === 'cap')));
    const hwm = Number(/VmHWM:\s+(\d+) kB/.exec(fs.readFileSync(`/proc/${w.proc.pid}/status`, 'utf8'))[1]);
    assert.ok(hwm < 100 * 1024, `proxy peak memory ${hwm} kB`);
  });
});

test('R20 an unknown fake gets 400 invalid_grant in a refresh body (nothing forwarded) and 401 as Authorization', async () => {
  await inWorld(PROXY, [], async (w) => {
    const never = rnd('fake-');
    const r = await refresh(w, never);
    assert.equal(r.status, 400);
    assert.equal(r.body.toString(), '{"error":"invalid_grant"}');
    assert.equal(w.stub.st.refreshes, 0);
    assert.equal((await messages(w, never)).status, 401);
    assert.equal(w.stub.st.seen.length, 0);
    assert.ok(await until(() => w.events().includes('fake-unknown authorization')));
  });
});

test('R21 a credential-like key in a /v1/messages reply is not recorded; a later request with it is foreign', () => r21());

test('R22 a state write that fails: before the send, 503 and nothing sent; after the reply, 502 and the next refresh a local 400', async () => {
  await inWorld(PROXY, ['--replay-s', '0'], async (w) => {
    fs.chmodSync(w.state, 0o500);
    try { assert.equal((await refresh(w, w.fake.refresh)).status, 503); } finally { fs.chmodSync(w.state, 0o700); }
    assert.equal(w.stub.st.seen.length, 0);
    assert.ok(await until(() => w.events().includes('REAL STATE NOT SAVED')));
    w.stub.st.delay = 600;
    const p = refresh(w, w.fake.refresh);
    assert.ok(await until(() => w.stub.st.seen.length === 1), 'the request reached the stub');
    fs.chmodSync(w.state, 0o500);
    try { assert.equal((await p).status, 502); } finally { fs.chmodSync(w.state, 0o700); }
    assert.equal(w.stub.st.refreshes, 1);
    assert.equal(w.st().seq, 0);
    assert.equal((await refresh(w, w.fake.refresh)).status, 400);
    assert.equal(w.stub.st.refreshes, 1, 'the spent real refresh token is not sent again');
    assert.equal(fs.existsSync(join(w.state, 'state.json.tmp')), false);
  });
});

test('R23 swap list: a fake to a host outside it passes unchanged; a refresh fake as Authorization 403; a fake in another platform body 400', async () => {
  await inWorld(PROXY, [], async (w) => {
    const r = await http(w, STATUS, { path: '/api/v2/status.json', headers: bearer(w.fake.access) });
    assert.equal(r.status, 200, r.text);
    assert.equal(lastSeen(w).headers.authorization, `Bearer ${w.fake.access}`, 'unchanged');
    assert.ok(await until(() => w.events().includes(`fake-elsewhere ${STATUS}/api/v2/status.json authorization`)));
    const n = w.stub.st.seen.length;
    assert.equal((await messages(w, w.fake.refresh)).status, 403);
    assert.ok(await until(() => w.events().includes('fake-refresh-in-auth')));
    const b = await http(w, PLAT, { method: 'POST', path: '/api/organizations/x/workspaces', headers: json, body: { name: `note ${w.fake.refresh}` } });
    assert.equal(b.status, 400);
    assert.equal(w.stub.st.seen.length, n, 'nothing forwarded');
    assert.ok(await until(() => w.events().includes('fake-in-body /api/organizations/x/workspaces')));
  });
});

test('R24 request shape: absolute-form target, two Host headers, a bare LF each get 400 bad-request-shape; the stub sees nothing', async () => {
  await inWorld(PROXY, [], async (w) => {
    for (const head of [`GET https://other.example/x HTTP/1.1\r\nHost: ${API}\r\nAuthorization: Bearer ${w.fake.access}\r\n\r\n`,
      `GET /v1/models HTTP/1.1\r\nHost: ${API}\r\nHost: other.example\r\nAuthorization: Bearer ${w.fake.access}\r\n\r\n`,
      `GET /v1/models HTTP/1.1\r\nHost: ${API}\r\nX-Junk: a\nAuthorization: Bearer k\r\n\r\n`,
      `POST /v1/models HTTP/1.1\r\nHost: ${API}\r\nContent-Length: 1\r\nTransfer-Encoding: chunked\r\n\r\n`]) {
      const c = await connect(w, API);
      c.sock.write(head);
      assert.equal(parseResp(await readAll(c.sock)).status, 400, JSON.stringify(head));
    }
    assert.equal(w.stub.st.seen.length, 0);
    assert.ok(await until(() => w.events().filter((e) => e === 'bad-request-shape').length === 4));
  });
});

test('R25 replies: Accept-Encoding br reaches the stub as gzip, deflate; a real value in a reply header gives 502', async () => {
  await inWorld(PROXY, [], async (w) => {
    assert.equal((await messages(w, w.fake.access, undefined, { 'Accept-Encoding': 'br, gzip' })).status, 200);
    assert.equal(lastSeen(w).headers['accept-encoding'], 'gzip, deflate');
    assert.ok(await until(() => w.events().includes('ae-narrowed')));
    const r = await http(w, API, { path: '/v1/echo-location', headers: bearer(w.fake.access) });
    assert.equal(r.status, 502);
    assert.ok(!leaked(r.text, [w.real.access, w.real.refresh]));
    assert.ok(await until(() => w.events().includes('real-in-reply-head')));
  });
});

test('R26 a refresh with no definite outcome (empty 2xx, 504) keeps the inflight mark: the next refresh is a local 400, never resent (r2 fix 3)', async () => {
  for (const [mode, code] of [['empty', 200], ['gateway', 504]]) {
    await inWorld(PROXY, ['--replay-s', '0'], async (w) => {
      w.stub.st.mode = mode;
      assert.equal((await refresh(w, w.fake.refresh)).status, code, mode);
      assert.ok(await until(() => w.events().includes('REAL REFRESH OUTCOME UNKNOWN: the next one is answered locally')), mode);
      const again = await refresh(w, w.fake.refresh);
      assert.equal(again.status, 400, mode);
      assert.equal(w.stub.st.refreshes, 1, `${mode}: the possibly spent real refresh token is never sent again`);
    });
  }
});

test('R27 the piece scan skips the known prefix: a reply holding the prefix plus 3 real characters passes; 16 of the random part give 502 (r2 fix 2)', async () => {
  await inWorld(PROXY, [], async (w) => {
    const guess = w.real.access.slice(0, 16);
    const ok = await messages(w, w.fake.access, { model: guess, messages: [{ role: 'user', content: 'ping' }] });
    assert.equal(ok.status, 200, 'no 502 oracle on prefix guesses');
    const hit = await messages(w, w.fake.access, { model: core(w.real.access).slice(0, 16), messages: [{ role: 'user', content: 'ping' }] });
    assert.equal(hit.status, 502);
  });
});

test('R28 log cap: past it one log-cap line, then nothing; the kit verdict counts log-cap as bad (r2 fix 7)', async () => {
  await inWorld(PROXY, ['--log-cap', '2000'], async (w) => {
    for (let i = 0; i < 12; i += 1) assert.equal((await messages(w, w.fake.access)).status, 200);
    await until(() => w.events().includes('log-cap'));
    const log = fs.readFileSync(w.log, 'utf8');
    assert.ok(log.length < 2600, `capped: ${log.length}`);
    assert.equal(log.trim().split('\n').at(-1), '{"events": ["log-cap"]}');
  });
  assert.match(fs.readFileSync(join(dirname(PROXY), 'kit.sh'), 'utf8'), /'fake-unknown', 'log-cap',/);
});

test('R29 leaf cap: past --leaf-max a suffix name outside the swap list gets no leaf (tunnelled, logged unswapped)', async () => {
  await inWorld(PROXY, ['--leaf-max', '0'], async (w) => {
    await connect(w, 'docs.anthropic.com').catch(() => null);
    assert.ok(await until(() => w.events().some((e) => e.startsWith('unswapped docs.anthropic.com'))), w.events().join('|'));
    assert.equal(fs.readdirSync(KIT).some((n) => n.includes('docs.anthropic.com')), false, 'no leaf written');
  });
});

test('R30 scan: --extra alone passes on its bytes (the kit\'s own checks); a directory removed mid-walk is no failure (r2 fix 1, fix 6d)', () => {
  const w = initState();
  const x = join(w.d, 'meta.json'); fs.writeFileSync(x, '{"a": 1}');
  const p = py(['scan', '--state-dir', w.state, '--uid', '0', '--extra', x]);
  assert.equal(p.status, 0, p.stdout + p.stderr);
  assert.match(p.stdout, /^scan: OK files=0 extras=1 /);
  const root = join(w.d, 'walk'); fs.mkdirSync(join(root, 'a/b'), { recursive: true }); fs.writeFileSync(join(root, 'f'), 'x');
  const src = fs.readFileSync(PROXY, 'utf8');
  const anchor = "            dirs[:] = [x for x in dirs if same_fs(os.path.join(dp, x))]";
  assert.equal(src.split(anchor).length, 2);
  const f = join(w.d, 'proxy-race.py');
  fs.writeFileSync(f, src.replace(anchor, `            if dp == ${JSON.stringify(root)}: __import__('shutil').rmtree(os.path.join(dp, 'a'))\n${anchor}`));
  const r = py(['scan', '--state-dir', w.state, '--uid', String(UID), '--root', root], f);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.doesNotMatch(r.stdout + r.stderr, /UNREADABLE|Traceback/);
});

// ---- mutations: each on a copy of proxy.py; its anchor must occur exactly once, and its check must fail ----

const MUTATIONS = [
  ['M1 swap removed: R1 fails (stub 401)', r1, 'h[1], h[2] = pre + S.fmap[tok][1], None', 'pass'],
  ['M2 refresh reply replacement removed: R4 fails', r4, "j['access_token'] = cur['access']", 'pass'],
  ['M3 the log writes the header value: R9 fails', r9, "rec['swapped'] = ['authorization']", "rec['swapped'] = [h[1]]"],
  ['M4 refresh lock removed: R6 fails (stub count above 1)', r6, 'with S.lock:', 'if True:'],
  ['M5 the scanner skips dot-files: R8 fails', r8, 'for name in names:', "for name in [n for n in names if not n.startswith('.')]:"],
  ['M6 body swap allowed on every host: R5 fails (the stub gets the real value)', r5, "host == PLATFORM and method == 'POST'", "method == 'POST'"],
  ['M7 issued values not recorded: R11 fails (403)', r11, 'names.append(k); s.record(v)', 'names.append(k)'],
  ['M8 fakes left out of state.json: R17 fails (fake-unknown after the restart)', r17, 'json.dump(st, f)', "json.dump({**st, 'cur': None, 'prev': None}, f)"],
  ['M9 inference replies recorded: R21 fails', r21, 'keys = [] if infer else S.record_json(body)', 'keys = S.record_json(body)'],
  ['M10 the pin is not compared: R35 fails (a steered refresh forwarded)', r35, 'if pin and pin != want:', 'if False:'],
  ['M11 the stream scrub replaces nothing: R37 fails', r37, 'if r in b: s.replaced += 1; b = b.replace(r, f)', 'pass'],
  ['M12 the tunnel list is not read: R38 fails', r38, 'return A.tunnel_allow is None or any(', 'return True or any('],
  ['M13 LAN addresses pass: R38 fails', r38, 'all(ipaddress.ip_address(a[0].split(\'%\')[0]).is_global for a in addrs)', 'True'],
];
for (const [name, check, anchor, replacement] of MUTATIONS) {
  test(name, async () => {
    const src = fs.readFileSync(PROXY, 'utf8');
    assert.equal(src.split(anchor).length, 2, `anchor occurs exactly once: ${anchor}`);
    const copy = join(fs.mkdtempSync(join(T, 'mut-')), 'proxy.py');
    fs.writeFileSync(copy, src.replace(anchor, replacement));
    await assert.rejects(check(copy), `${name}: the check stayed green`);
  });
}

// ---- W107 (G52 part 5 chunk 2, first slice): connectors, the proxy-built refresh, revoke, scrubbed streams ----

const revokeCmd = (w) => py(['revoke', '--state-dir', w.state, '--rehearsal', '--offline', '--expect-uid', String(UID),
  '--upstream-ca', join(STUBCA, 'ca.pem'), '--upstream-map', `${PLAT}=127.0.0.1:${w.stub.port}`]);

test('R34 W107 connectors: a fake to mcp-proxy.anthropic.com reaches the stub as the real token; a credential key in its reply is never recorded', async () => {
  await inWorld(PROXY, [], async (w) => {
    const r = await http(w, MCP, { method: 'POST', path: '/v1/mcp/mcpsrv_01x', headers: { ...bearer(w.fake.access), ...json }, body: { jsonrpc: '2.0', id: 1, method: 'tools/list' } });
    assert.equal(r.status, 200, r.text);
    assert.equal(lastSeen(w).headers.authorization, `Bearer ${w.real.access}`);
    const v = JSON.parse(r.body).result.session_token;
    assert.ok(await until(() => w.lines().some((l) => l.host === MCP && l.swapped?.[0] === 'authorization' && !l.keys)));
    assert.equal((await http(w, API, { path: '/v1/sessions/poll', headers: bearer(v) })).status, 403, 'connector output is not upstream-issued');
  });
});

async function r35(file = PROXY) {
  await inWorld(file, ['--replay-s', '0'], async (w) => {
    const send = (body) => http(w, PLAT, { method: 'POST', path: '/v1/oauth/token', headers: json, body });
    const ok = await send({ grant_type: 'refresh_token', refresh_token: w.fake.refresh, client_id: 'cid-1', scope: 'user:inference' });
    assert.equal(ok.status, 200, ok.text);
    assert.deepEqual(JSON.parse(lastSeen(w).body), { grant_type: 'refresh_token', refresh_token: w.real.refresh, client_id: 'cid-1', scope: 'user:inference' });
    assert.deepEqual(w.st().pin, { client_id: 'cid-1', scope: 'user:inference' });
    assert.ok(await until(() => w.events().includes('refresh pin learnt: client_id scope')));
    const fr = JSON.parse(ok.body).refresh_token;
    for (const [body, ev] of [
      [{ grant_type: 'refresh_token', refresh_token: fr, client_id: 'cid-2', scope: 'user:inference' }, 'refused refresh steered: client_id'],
      [{ grant_type: 'refresh_token', refresh_token: fr, client_id: 'cid-1', scope: 'org:admin' }, 'refused refresh steered: scope'],
      [{ grant_type: 'refresh_token', refresh_token: fr, client_id: 'cid-1', scope: 'user:inference', redirect_uri: 'x' }, 'refused refresh shape'],
      [{ grant_type: 'authorization_code', refresh_token: fr, client_id: 'cid-1', scope: 'user:inference' }, 'refused refresh shape'],
      [{ grant_type: 'refresh_token', refresh_token: JSON.parse(ok.body).access_token, client_id: 'cid-1', scope: 'user:inference' }, 'refused refresh fake'],
    ]) {
      const r = await send(body);
      assert.equal(r.status, 400, ev);
      assert.ok(await until(() => w.events().includes(ev)), ev);
    }
    assert.equal(w.stub.st.refreshes, 1, 'nothing refused was forwarded');
    const form = await http(w, PLAT, { method: 'POST', path: '/v1/oauth/token', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: `grant_type=refresh_token&refresh_token=${fr}` });
    assert.equal(form.status, 400);
    assert.equal(w.stub.st.refreshes, 1);
  });
}
test('R35 W107 A11: the proxy writes the refresh body; client_id and scope are pinned at the first refresh; a steered or reshaped one is 400, unforwarded', () => r35());

test('R36 W107 A11: the client\'s revoke is answered locally; proxy.py revoke is refused while serve runs, then ends the grant upstream and forgets it', async () => {
  await inWorld(PROXY, [], async (w) => {
    const r = await http(w, PLAT, { method: 'POST', path: '/v1/oauth/token/revoke', headers: json, body: { token: w.fake.refresh, token_type_hint: 'refresh_token' } });
    assert.equal(r.status, 200);
    assert.deepEqual(w.stub.st.revoked, [], 'nothing reached upstream');
    assert.ok(await until(() => w.events().includes('revoke-local: the grant stays (proxy.py revoke ends it)')));
    assert.equal((await messages(w, w.fake.access)).status, 200, 'the fakes still work');
    const busy = revokeCmd(w);
    assert.equal(busy.status, 1);
    assert.match(busy.stderr, /a proxy\.py serve holds .*; stop it first/);
    await w.stop();
    const p = await new Promise((res) => { // async: the stub answers in this process
      const c = spawn('python3', ['-I', '-B', PROXY, 'revoke', '--state-dir', w.state, '--rehearsal', '--offline', '--expect-uid', String(UID),
        '--upstream-ca', join(STUBCA, 'ca.pem'), '--upstream-map', `${PLAT}=127.0.0.1:${w.stub.port}`], { env: ENV });
      let stdout = '', stderr = '';
      c.stdout.on('data', (d) => { stdout += d; }); c.stderr.on('data', (d) => { stderr += d; });
      c.on('exit', (status) => res({ status, stdout, stderr }));
    });
    assert.equal(p.status, 0, p.stdout + p.stderr);
    assert.equal(p.stdout, 'revoke login: upstream 200\nrevoke setup-token: none held\n');
    assert.deepEqual(w.stub.st.revoked, [w.real.refresh]);
    assert.ok(!leaked(p.stdout + p.stderr, [w.real.access, w.real.refresh]));
    assert.equal(w.st().real, null);
    await w.start();
    assert.equal((await messages(w, w.fake.access)).status, 401, 'after revoke a fake is unknown');
  });
});

async function r37(file = PROXY) {
  await inWorld(file, [], async (w) => {
    const s = await http(w, API, { path: '/v1/echo-stream', headers: bearer(w.fake.access) });
    assert.equal(s.status, 200, s.text);
    assert.equal(s.headers['transfer-encoding'], 'chunked');
    assert.ok(!leaked(s.text, [w.real.access]), 'no real value or piece reached the client');
    assert.ok(s.text.includes(w.fake.access), `the fake took its place: ${JSON.stringify(s.text)} ${JSON.stringify(w.lines().at(-1))}`);
    assert.ok(await until(() => w.lines().some((l) => l.scrubbed === 'stream' && l.events.includes('real-in-reply replaced by fakes'))));
    assert.equal((await refresh(w, w.fake.refresh)).status, 200);
    w.stub.st.echo = w.real.access; // spent now: it has no fake
    const cut = await http(w, API, { path: '/v1/echo-stream', headers: bearer(w.fake.access) });
    assert.ok(!leaked(cut.text, [w.real.access]), 'nothing real before the cut');
    assert.ok(await until(() => w.events().includes('real-in-stream: cut')));
    w.stub.st.echo = null;
    const g = await http(w, API, { path: '/v1/big-gzip', headers: bearer(w.fake.access) });
    assert.equal(g.status, 200);
    assert.equal(g.headers['content-encoding'], undefined, 'sent decoded');
    const body = Buffer.from(g.text.slice(g.text.indexOf('\r\n\r\n') + 4), 'latin1').toString('latin1');
    assert.ok(!leaked(body, w.stub.st.issued), 'no real value in the scrubbed reply');
    assert.ok(await until(() => w.lines().some((l) => l.scrubbed === 'cap')));
  });
}
test('R37 W107 A10: a real value split across a stream\'s writes reaches the client as its fake; a spent one cuts the stream; past the cap a gzip reply is scrubbed too', () => r37());

async function r38(file = PROXY) {
  await inWorld(file, ['--tunnel-allow', 'git.example.org', '--tunnel-allow', '.npm.example.org',
    '--upstream-map', 'git.example.org=127.0.0.1:1', '--upstream-map', 'evil.example.org=127.0.0.1:1', '--upstream-map', 'a.npm.example.org=127.0.0.1:1'], async (w) => {
    assert.equal((await connect(w, 'evil.example.org')).status, 403, 'a name not listed: refused before any connect');
    assert.equal((await connect(w, 'npm.example.org')).status, 403, '.SUFFIX allows the names under it, not itself');
    assert.equal((await connect(w, 'git.example.org')).status, 502, 'a listed name is tunnelled (port 1: the connect fails, never refused)');
    assert.equal((await connect(w, 'a.npm.example.org')).status, 502);
    assert.ok(await until(() => w.events().includes('unswapped evil.example.org:443 refused (not allowed)')), w.events().join('|'));
    assert.ok(w.events().some((e) => e.startsWith('unswapped git.example.org:443 connect')), w.events().join('|'));
    const a = await connect(w, API); a.sock?.destroy();
    assert.equal(a.status, 200, 'Anthropic names are never subject to the list');
  });
  const lan = spawnSync('python3', ['-I', '-B', '-c', `import importlib.util as u, sys
s = u.spec_from_file_location('p', sys.argv[1]); m = u.module_from_spec(s); s.loader.exec_module(m)
print([m.public_addr(h) for h in ('127.0.0.1', '10.1.2.3', '192.168.1.5', '169.254.1.1', '::1', '8.8.8.8')])`, file], { env: ENV, encoding: 'utf8' });
  assert.equal(lan.stdout.trim(), "[None, None, None, None, None, ('8.8.8.8', 443)]", lan.stderr);
}
test('R38 W107 box: --tunnel-allow tunnels only the listed names (exact or .SUFFIX), never to a LAN address; --listen takes an IP only', async () => {
  await r38();
  const w = initState();
  const bad = py(['serve', '--state-dir', w.state, '--ca-dir', KIT, '--log', w.log, '--rehearsal', '--expect-uid', String(UID), '--listen', 'box.lan']);
  assert.match(bad.stderr, /--listen takes an IP address/);
  const bad2 = py(['serve', '--state-dir', w.state, '--ca-dir', KIT, '--log', w.log, '--rehearsal', '--expect-uid', String(UID), '--tunnel-allow', '.']);
  assert.match(bad2.stderr, /--tunnel-allow name is not a host name/);
});
