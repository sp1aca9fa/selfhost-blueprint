// G52 part 5 (plan: .agent-runs/2026-12-07-g52-part5/plan.md, section 7 A): the sign-in proxy
// (claude-vm/signin-proxy/proxy.py) against a stub Anthropic, offline, as the session user, never root.
// A small client here stands in for Claude Code: CONNECT, TLS with the kit CA, raw HTTP/1.1.
// R1-R14 and R16-R54 check behaviour; M1-M24 run one of them on a mutated copy of proxy.py and must see it fail.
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

// A state dir made by the unmutated `proxy.py init` from a login file shaped like .credentials.json; pin: the refresh
// pin init sets (W107 X2), null for a rehearsal state without one.
function initState(pin = ['--client-id', 'cid-1', '--scope', 'user:inference']) {
  const d = fs.mkdtempSync(join(T, 'w-'));
  const real = { access: rnd('sk-ant-oat01-'), refresh: rnd('sk-ant-ort01-') };
  const creds = join(d, 'real-creds.json');
  fs.writeFileSync(creds, JSON.stringify({ claudeAiOauth: { accessToken: real.access, refreshToken: real.refresh, expiresAt: Date.now() + 3600e3, scopes: ['user:inference'], subscriptionType: 'max' } }));
  const state = join(d, 'state');
  const p = py(['init', '--state-dir', state, '--login', creds, '--fake-login', join(d, 'fake.json'), ...(pin || ['--rehearsal'])]);
  assert.equal(p.status, 0, p.stderr);
  fs.rmSync(creds);
  const f = JSON.parse(fs.readFileSync(join(d, 'fake.json'), 'utf8')).claudeAiOauth;
  assert.ok(f.accessToken.startsWith('fake-') && f.refreshToken.startsWith('fake-'));
  assert.ok(Math.abs(f.expiresAt - (Date.now() + 120e3)) < 10e3, 'fake expiry 2 minutes ahead, in ms like the real one');
  return { d, state, real, fake: { access: f.accessToken, refresh: f.refreshToken }, log: join(d, 'log.jsonl'), out: '' };
}

// A world: state, a stub that knows the real pair, and proxy.py (file: the unmutated one or a mutated copy).
async function world(file = PROXY, extra = [], pin = undefined) {
  const w = initState(pin);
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
async function inWorld(file, extra, fn, pin = undefined) {
  const w = await world(file, extra, pin);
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
    // W107 X3: the proxy's own request: a fixed line and its own headers, none of the client's
    assert.equal(st.seen.at(-1).path, '/v1/oauth/token');
    assert.deepEqual(Object.keys(st.seen.at(-1).headers).sort(), ['accept-encoding', 'content-length', 'content-type', 'host', 'user-agent']);
    assert.equal(st.seen.at(-1).headers['user-agent'], 'signin-proxy/1');
    assert.equal(st.seen.at(-1).headers['accept-encoding'], 'identity');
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
    const r = await http(w, API, { path: '/v1/environments/env_1/work/poll', headers: bearer(w.fake.access) });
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
    // an RC key (session_token), its value packed in the request so the echo rule cannot be what keeps it out
    const packed = rnd('chosen-packed-');
    const b = await messages(w, w.fake.access, { model: 'm', messages: [], echo_tool_input_b64: Buffer.from(JSON.stringify({ session_token: packed })).toString('base64') });
    assert.equal(b.status, 200, b.text);
    assert.equal(JSON.parse(b.body).content[1].input.session_token, packed);
    const n = w.stub.st.seen.length;
    assert.equal((await http(w, API, { path: '/v1/sessions/poll', headers: bearer(chosen) })).status, 403);
    assert.equal((await http(w, API, { path: '/v1/sessions/poll', headers: bearer(packed) })).status, 403);
    assert.equal(w.stub.st.seen.length, n);
    assert.ok(await until(() => w.events().filter((e) => e === 'foreign authorization').length === 2));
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

test('R10 WebSocket (W107 X7/R8): on an RC path the stub sees the real token in the upgrade, frames echo unchanged; any other upgrade or a 101 to a plain request is refused', async () => {
  await inWorld(PROXY, [], async (w) => {
    const c = await connect(w, API);
    c.sock.write(`GET /v2/session_ingress/mcp/ws/abc HTTP/1.1\r\nHost: ${API}\r\nAuthorization: Bearer ${w.fake.access}\r\nUpgrade: websocket\r\n`
      + 'Connection: Upgrade\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n');
    assert.match(await untilHead(c.sock), /^HTTP\/1\.1 101 /);
    c.sock.write('frame-one');
    const back = await new Promise((r) => c.sock.once('data', (d) => r(d.toString())));
    assert.equal(back, 'frame-one');
    assert.equal(w.stub.st.wsAuth, `Bearer ${w.real.access}`);
    assert.ok(await until(() => w.events().includes('websocket: frames relayed unchanged')));
    c.sock.destroy();
    const n = w.stub.st.seen.length;
    for (const path of ['/v1/session/ws', '/v2/session_ingress/mcp/ws/abc/x', '/v2/session_ingress/mcp/ws/%61bc']) {
      const d = await connect(w, API);
      d.sock.write(`GET ${path} HTTP/1.1\r\nHost: ${API}\r\nAuthorization: Bearer ${w.fake.access}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n`);
      assert.equal(parseResp(await readAll(d.sock)).status, 403, path);
      assert.ok(await until(() => w.events().includes(`upgrade-refused ${path}`)), path);
    }
    assert.equal(w.stub.st.seen.length, n, 'no refused upgrade reached the stub');
    const s = await http(w, API, { path: '/v1/surprise-101', headers: bearer(w.fake.access) });
    assert.equal(s.status, 502);
    assert.ok(await until(() => w.events().includes('upgrade-refused reply 101')));
  });
});

test('R11 upstream-issued: a session credential from a reply passes unchanged, also after a restart; one never issued is 403', () => r11());

test('R31 A96 run 1: a session credential packed as base64 JSON under "secret" passes unchanged; one never issued is still 403', async () => {
  await inWorld(PROXY, [], async (w) => {
    const r = await http(w, API, { path: '/v1/environments/env_2/work/poll', headers: bearer(w.fake.access) });
    assert.equal(r.status, 200);
    const v = JSON.parse(Buffer.from(JSON.parse(r.body).data.secret, 'base64url').toString()).session_ingress_token;
    assert.ok(await until(() => w.lines().some((l) => l.keys?.includes('secret'))));
    const poll = async (tok) => http(w, API, { path: '/v1/sessions/poll', headers: bearer(tok) });
    assert.equal((await poll(v)).status, 200);
    assert.equal(lastSeen(w).headers.authorization, `Bearer ${v}`, 'passed unchanged');
    assert.equal((await poll(rnd('sess-'))).status, 403, 'a value never issued is foreign');
  });
});

test('A137 step 13: a work/poll reply whose packed JSON holds text outside latin-1 (a session title) reaches the client whole; its credential is issued, the text is not', async () => {
  await inWorld(PROXY, [], async (w) => {
    const r = await http(w, API, { path: '/v1/environments/env_text/work/poll', headers: bearer(w.fake.access) });
    assert.equal(r.status, 200);
    const o = JSON.parse(Buffer.from(JSON.parse(r.body).data.secret, 'base64url').toString());
    assert.match(o.title, /\u2026 \u65e5/);
    assert.ok(await until(() => w.lines().some((l) => l.keys?.includes('secret'))));
    assert.ok(!w.lines().some((l) => l.events?.some((e) => e.startsWith('error '))), 'no crash logged');
    const poll = async (tok) => http(w, API, { path: '/v1/sessions/poll', headers: bearer(tok) });
    assert.equal((await poll(o.session_ingress_token)).status, 200, 'the credential beside the text is issued');
    assert.equal((await poll(Buffer.from(o.title).toString('latin1'))).status, 403, 'the text is foreign as a credential');
    const sha = (v) => crypto.createHash('sha256').update(v).digest('hex');
    assert.deepEqual(fs.readFileSync(join(w.state, 'issued.hashes'), 'utf8').trim().split('\n').sort(),
      [JSON.parse(r.body).data.secret, o.session_ingress_token].map(sha).sort(), 'only the credential and its wrapper are recorded');
  });
});

test('A140: an RC reply nested deeper than the proxy looks is refused with a 502 and logged, the connection not dropped', async () => {
  await inWorld(PROXY, [], async (w) => {
    const r = await http(w, API, { path: '/v1/environments/env_deep/work/poll', headers: bearer(w.fake.access) });
    assert.equal(r.status, 502);
    assert.ok(await until(() => w.events().some((e) => e === 'credential-key-unknown (nested too deep)')), JSON.stringify(w.events()));
    assert.ok(!w.events().some((e) => e.startsWith('error ')), 'no crash logged');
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
    const r = await http(w, API, { path: '/v1/environments/env_2/work/poll', headers: bearer(w.fake.access) });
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

test('A140 leak scan: a session token of three parts joined by dots, as Remote Control gets it, is known once issued, also across two reads; another with the same first part is a HIT', async () => {
  await inWorld(PROXY, [], async (w) => {
    const r = await http(w, API, { path: '/v1/environments/env_jwt/work/poll', headers: bearer(w.fake.access) });
    const v = JSON.parse(Buffer.from(JSON.parse(r.body).data.secret, 'base64url').toString()).session_ingress_token;
    assert.equal(v.split('.').length, 3);
    assert.ok(await until(() => w.lines().some((l) => l.keys?.includes('secret'))));
    const root = join(w.d, 'jwtroot'); fs.mkdirSync(root);
    const put = (s) => fs.writeFileSync(join(root, 'environ'), s);
    const scan = () => py(['scan', '--state-dir', w.state, '--uid', String(UID), '--root', root], PROXY).stdout;
    put(`A=1\0TOKEN=${v}\0B=2\0`); assert.match(scan(), /^scan: OK files=1 /, 'issued: known');
    put(`the token is ${v}.`); assert.match(scan(), /^scan: OK files=1 /, 'a full stop after it');
    const dot = v.indexOf('.');
    for (const cut of [3, dot, dot + 1, v.length - 5, v.length]) { // the scan reads 1 MiB at a time
      put(`${' '.repeat((1 << 20) - cut)}${v}\0end`); assert.match(scan(), /^scan: OK files=1 /, `known, cut at ${cut}`);
    }
    const other = `${v.slice(0, v.lastIndexOf('.'))}.${'x'.repeat(86)}`;
    put(`TOKEN=${other}\0`); assert.match(scan(), /HIT .*environ unknown-sk-ant\(si [0-9a-f]{8} 3 parts\)\n/, 'never issued: a HIT');
    for (const cut of [3, dot + 1, other.length - 5]) {
      put(`${' '.repeat((1 << 20) - cut)}${other}\0end`); assert.match(scan(), /HIT .*environ unknown-sk-ant\(si /, `a HIT, cut at ${cut}`);
    }
    put(`${v} ${w.real.access}.x`); assert.match(scan(), /HIT .*environ first16,last16,whole\n/, 'a real value with a dot after it');
  });
});

test('A137 leak scan: the invented sign-ins in this repo\'s tests are known by exact value; one character more, or a real value beside them, is a HIT; no tracked file holds another', async () => {
  const shape = /sk-ant-[A-Za-z0-9_-]{20,}/g, repo = fileURLToPath(new URL('../..', import.meta.url));
  const vals = [...new Set(fs.readFileSync(fileURLToPath(new URL('claude-vm-signin-proxy-kit.test.mjs', import.meta.url)), 'utf8').match(shape))];
  assert.equal(vals.length, 3);
  await inWorld(PROXY, [], async (w) => {
    const root = join(w.d, 'tvroot'); fs.mkdirSync(root);
    const scan = () => py(['scan', '--state-dir', w.state, '--uid', String(UID), '--root', root], PROXY);
    const ls = spawnSync('git', ['-C', repo, 'ls-files', '-z'], { encoding: 'utf8' });
    assert.equal(ls.status, 0, ls.stderr);
    const held = new Set();
    for (const n of ls.stdout.split('\0').filter(Boolean)) {
      const p = join(repo, n);
      if (fs.existsSync(p) && fs.lstatSync(p).isFile()) for (const v of fs.readFileSync(p, 'latin1').match(shape) ?? []) held.add(v);
    }
    assert.ok(vals.every((v) => held.has(v)));
    fs.writeFileSync(join(root, 'held'), [...held].map((v) => `'${v}'\n`).join(''));
    assert.match(scan().stdout, /^scan: OK files=1 /, 'a tracked file holds an sk-ant- text the scan does not know: build it in pieces');
    for (const v of vals) {
      fs.writeFileSync(join(root, 'more'), `'${v}x'\n`);
      assert.match(scan().stdout, /HIT .*more unknown-sk-ant\(o[ar]t01 [0-9a-f]{8}\)\n/);
    }
    fs.writeFileSync(join(root, 'more'), `'${vals[0]}' ${w.real.access}`);
    assert.match(scan().stdout, /HIT .*more first16,last16,whole\n/);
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

// W195 E1: a port between the proxy and the stub's platform name: 'closed' (refused), 'hangup' (closed before the TLS
// handshake is done) or 'pass'; cut() drops the open connections.
async function gated(file, extra, fn) {
  const g = { stub: 0 }, socks = new Set();
  let mode = 'closed';
  const srv = net.createServer((c) => {
    c.on('error', () => {});
    if (mode === 'hangup') { c.destroy(); return; }
    const u = net.connect(g.stub, '127.0.0.1');
    for (const [a, b] of [[c, u], [u, c]]) { socks.add(a); a.on('error', () => {}); a.on('close', () => { socks.delete(a); b.destroy(); }); a.pipe(b); }
  });
  const listen = (p) => new Promise((r) => srv.listen(p, '127.0.0.1', r)), close = () => new Promise((r) => srv.close(r));
  await listen(0);
  const { port } = srv.address();
  await close();
  g.set = async (m) => { if (mode !== 'closed') await close(); mode = m; if (m !== 'closed') await listen(port); };
  g.cut = () => { for (const s of socks) s.destroy(); };
  try {
    await inWorld(file, [...extra, '--upstream-map', `${PLAT}=127.0.0.1:${port}`], (w) => { g.stub = w.stub.port; return fn(w, g); });
  } finally { g.cut(); await g.set('closed'); }
}

test('R61 W195 E1: a refresh whose connection never opened (refused, or closed in the TLS handshake) is a 502 with no inflight mark and no alarm; the same refresh goes through once the server is back', async () => {
  await gated(PROXY, [], async (w, g) => {
    for (const m of ['closed', 'hangup']) {
      await g.set(m);
      assert.equal((await refresh(w, w.fake.refresh)).status, 502, m);
      assert.equal(w.st().inflight, undefined, `${m}: nothing was sent, so nothing is marked`);
    }
    assert.ok(await until(() => w.events().filter((e) => /^upstream \w+: not sent$/.test(e)).length === 2), w.events().join('\n'));
    assert.equal(w.stub.st.seen.length, 0);
    assert.match(status(w).stdout, /^alarms \(24 h\): none$/m);
    await g.set('pass');
    assert.equal((await refresh(w, w.fake.refresh)).status, 200, 'neither refused locally nor the 502 replayed');
    assert.equal(w.st().seq, 1);
    assert.equal(w.stub.st.refreshes, 1);
  });
});

async function r62(file = PROXY) {
  await gated(file, ['--replay-s', '0'], async (w, g) => {
    await g.set('pass');
    w.stub.st.delay = 600;
    const p = refresh(w, w.fake.refresh);
    assert.ok(await until(() => w.stub.st.seen.length === 1), 'the request reached the stub');
    g.cut();
    assert.equal((await p).status, 502);
    assert.ok(w.st().inflight, 'the refresh token may be spent: marked');
    assert.ok(await until(() => w.events().includes('REAL REFRESH OUTCOME UNKNOWN: the next one is answered locally')));
    assert.equal((await refresh(w, w.fake.refresh)).status, 400);
    await w.stop(); await w.start();
    assert.equal((await refresh(w, w.fake.refresh)).status, 400, 'after a restart too');
    assert.equal(w.stub.st.seen.length, 1, 'never sent again');
  });
}
test('R62 W195 E1: a refresh that was sent and whose answer was lost stays marked: the next is a local 400, never resent, after a restart too', () => r62());

// a copy of the proxy that kills itself once, just before the refresh's first byte
async function r63(file = PROXY) {
  const src = fs.readFileSync(file, 'utf8'), anchor = 'u.sendall(build(line, hdrs) + body)';
  assert.equal(src.split(anchor).length, 2);
  const copy = join(fs.mkdtempSync(join(T, 'kill-')), 'proxy.py');
  fs.writeFileSync(copy, src.replace(anchor, `k = os.path.join(os.path.dirname(S.dir), 'killed'); os.path.exists(k) or (open(k, 'w').close(), os.kill(os.getpid(), signal.SIGKILL)); ${anchor}`));
  await inWorld(copy, [], async (w) => {
    await refresh(w, w.fake.refresh);
    assert.equal((await w.exited).sig, 'SIGKILL');
    assert.equal(w.stub.st.seen.length, 0, 'killed before the first byte');
    assert.ok(w.st().inflight, 'the mark was on disk before the first byte');
    await w.start();
    assert.equal((await refresh(w, w.fake.refresh)).status, 400);
    assert.equal(w.stub.st.seen.length, 0, 'never sent');
  });
}
test('R63 W195 E1: a kill between the mark and the send still refuses the next refresh', () => r63());

test('R27 the piece scan skips the known prefix: a reply holding the prefix plus 3 real characters passes; 16 of the random part give 502 (r2 fix 2)', async () => {
  await inWorld(PROXY, [], async (w) => {
    const guess = w.real.access.slice(0, 16);
    const ok = await messages(w, w.fake.access, { model: guess, messages: [{ role: 'user', content: 'ping' }] });
    assert.equal(ok.status, 200, 'no 502 oracle on prefix guesses');
    const hit = await messages(w, w.fake.access, { model: core(w.real.access).slice(0, 16), messages: [{ role: 'user', content: 'ping' }] });
    assert.equal(hit.status, 502);
  });
});

test('R28 log roll (W107 R2): past the cap the log rolls to .1-.3, whole lines; status still counts an alarm rolled out; the kit verdict counts log-cap as bad', async () => {
  await inWorld(PROXY, ['--log-cap', '2000'], async (w) => {
    for (let i = 0; i < 40; i += 1) assert.equal((await messages(w, w.fake.access)).status, 200);
    assert.ok(await until(() => fs.existsSync(`${w.log}.3`)));
    assert.equal(fs.existsSync(`${w.log}.4`), false, 'three rolled files kept');
    for (const f of [w.log, `${w.log}.1`, `${w.log}.2`, `${w.log}.3`]) {
      const txt = fs.readFileSync(f, 'utf8');
      assert.ok(txt.length <= 2000, `${f}: ${txt.length}`);
      for (const l of txt.split('\n').filter(Boolean)) JSON.parse(l);
    }
    assert.ok(!w.events().includes('log-cap'), 'a roll is no cap');
  });
  await inWorld(PROXY, ['--log-cap', '2000'], async (w) => { // an alarm rolled into .2 is still counted
    for (let i = 0; i < 4; i += 1) assert.equal((await messages(w, w.fake.access)).status, 200);
    assert.equal((await http(w, API, { path: '/v1/other-cred', headers: bearer(w.fake.access) })).status, 502);
    for (let i = 0; i < 12; i += 1) assert.equal((await messages(w, w.fake.access)).status, 200);
    assert.ok(await until(() => fs.existsSync(`${w.log}.1`)));
    assert.ok(!w.events().some((e) => e.startsWith('credential-key-unknown')), 'rolled out of the current log');
    const s = py(['status', '--state-dir', w.state, '--log', w.log]);
    assert.equal(s.status, 1, s.stdout);
    assert.match(s.stdout, /^alarms \(24 h\): credential-key-unknown 1$/m);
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
  ['M9 every swapped reply read as an RC reply (inference too): R21 fails', r21, "mode = 'rc' if rc else 'top' if swap else None", "mode = 'rc' if swap else None"],
  ['M10 the pin is not compared: R35 fails (a steered refresh forwarded)', r35, 'if steered: return', 'if False: return'],
  ['M11 the stream scrub replaces nothing: R37 fails', r37, 'if r in b: s.replaced += 1; b = b.replace(r, f)', 'pass'],
  ['M12 the tunnel list is not read: R38 fails', r38, 'return A.tunnel_allow is None or any(', 'return True or any('],
  ['M13 LAN addresses pass: R38 fails', r38, 'all(ipaddress.ip_address(a[0].split(\'%\')[0]).is_global for a in addrs)', 'True'],
  ['M14 a swapped Authorization reaches any platform path: R46 fails', r46, "if rec.get('swapped') and path not in BODY_PATHS:", 'if False:'],
  ['M15 the plain relay ignores the tunnel list: R49 fails', r49, "if A.tunnel_allow is None or not allowed(host): return no(403, 'not allowed', host)", 'pass'],
  ['M16 the plain relay keeps Proxy-* and hop-by-hop headers: R49 fails', r49, "not in HOP and k not in named and not k.startswith('proxy-')", "!= ''"],
  // G52 hole 9 fix C6: the real path's address check (no --upstream-map), which R49 never reaches
  ['M17 the plain relay skips the global-address check: R50 fails', r50, 'a = MAP.get(host) or public_addr(host)', 'a = MAP.get(host) or (host, 80)'],
  ['M18 the address lookup takes IPv6 too: R50 fails', r50, "socket.getaddrinfo(host, 443, family=socket.AF_INET, type=socket.SOCK_STREAM)", "socket.getaddrinfo(host, 443, type=socket.SOCK_STREAM)"],
  ['M25 a stream is read to its end before it is passed on: R60 fails', r60, 'itertools.chain(pay, (d for _, d in pieces))', '(*pay, *(d for _, d in pieces))'],
  ['M26 no mark before the send: R62 fails (a refresh sent, its answer lost, is sent again)', r62, 'S.mark(path)', 'pass'],
  ['M27 no mark before the send: R63 fails (a kill before the send)', r63, 'S.mark(path)', 'pass'],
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
    assert.deepEqual(w.st().pin, { client_id: 'cid-1', scope: 'user:inference' }, 'the pin comes from init');
    // the client names neither: the pin's values are sent all the same
    const ok = await send({ grant_type: 'refresh_token', refresh_token: w.fake.refresh });
    assert.equal(ok.status, 200, ok.text);
    assert.deepEqual(JSON.parse(lastSeen(w).body), { grant_type: 'refresh_token', refresh_token: w.real.refresh, client_id: 'cid-1', scope: 'user:inference' });
    assert.ok(!w.events().some((e) => /pin learnt/.test(e)), 'never learnt from a client');
    const fr = JSON.parse(ok.body).refresh_token;
    for (const [body, ev] of [
      [{ grant_type: 'refresh_token', refresh_token: fr, client_id: 'cid-2', scope: 'user:inference' }, 'refused refresh steered: client_id'],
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
    // W107 C2: a wider scope is no refusal (Claude Code may ask for a scope the pin lacks): the pin's scope goes
    // upstream all the same, logged scope-narrowed, never an alarm
    const held = w.st().real.refresh;
    const wide = await send({ grant_type: 'refresh_token', refresh_token: fr, client_id: 'cid-1', scope: 'org:admin user:inference' });
    assert.equal(wide.status, 200, wide.text);
    assert.deepEqual(JSON.parse(lastSeen(w).body), { grant_type: 'refresh_token', refresh_token: held, client_id: 'cid-1', scope: 'user:inference' });
    assert.equal(w.stub.st.refreshes, 2);
    assert.ok(await until(() => w.events().includes('scope-narrowed')));
    assert.match(status(w).stdout, /^alarms \(24 h\): refresh-refused \d+$/m, 'scope-narrowed is no alarm');
  });
  if (file !== PROXY) return;
  await inWorld(file, [], async (w) => { // no pin (a rehearsal state): a refresh is refused, nothing forwarded
    assert.equal(w.st().pin, undefined);
    const r = await refresh(w, w.fake.refresh);
    assert.equal(r.status, 400);
    assert.equal(w.stub.st.refreshes, 0);
    assert.ok(await until(() => w.events().includes('refused refresh: no pin (proxy.py init --client-id --scope)')));
    const s = py(['status', '--state-dir', w.state, '--log', w.log]);
    assert.match(s.stdout, /^alarms \(24 h\): refresh-refused 1$/m);
  }, null);
}
test('R35 W107 A11, X2: the proxy writes the refresh body; client_id and scope come from init only; a steered or reshaped one, or one with no pin, is 400, unforwarded', () => r35());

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

// 2026-12-21: a phone session gets its messages on a stream that stays open for hours. The proxy read such a stream to
// its end before passing on a byte, so every app session hung, and each retry left a connection open behind it (conn-cap).
async function r60(file = PROXY) {
  await inWorld(file, [], async (w) => {
    const c = await connect(w, API);
    let got = '';
    c.sock.on('data', (d) => { got += d.toString('latin1'); });
    c.sock.on('error', () => {});
    try {
      c.sock.write(`GET /v1/live-stream HTTP/1.1\r\nHost: ${API}\r\nAuthorization: Bearer ${w.fake.access}\r\n\r\n`);
      assert.ok(await until(() => got.includes('{"n":1,') && got.includes('{"n":3,'), 3000), `events arrive while the stream is open: ${JSON.stringify(got)}`);
      assert.equal(w.stub.st.live, 1, 'the stream is still open upstream');
      // the sign-in changes while the stream is open: the new real value still leaves as a fake, the spent one cuts the stream
      const old = w.real.access;
      assert.equal((await refresh(w, w.fake.refresh)).status, 200);
      const now = w.st().real.access;
      assert.notEqual(now, old);
      w.stub.st.echo = now;
      assert.ok(await until(() => got.includes(w.st().cur.access), 3000), `the new fake took its place: ${got.slice(-300)}`);
      w.stub.st.echo = old;
      assert.ok(await until(() => w.events().includes('real-in-stream: cut'), 3000), 'the spent value cuts the stream');
      assert.ok(!leaked(got, [old, now]), 'no real value or piece reached the client');
    } finally { c.sock.destroy(); }
    assert.ok(await until(() => w.stub.st.live === 0, 3000), 'the client gone, the proxy lets the upstream stream go too');
  });
}
test('R60 an open stream\'s events reach the client as they come, and a client that leaves frees the connection', () => r60());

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

// ---- W107 review fixes, chunk A (.agent-runs/w107/fix-spec.md) ----

const status = (w, ...more) => py(['status', '--state-dir', w.state, '--log', w.log, ...more]);

test('R39 W107 R1: the CA lasts 5 years and a leaf 90 days; a leaf under 30 days is re-made; a CA within 30 days fails status; a bad client handshake is the client-tls alarm', async () => {
  const w = initState();
  assert.equal(py(['leaf', KIT, API]).status, 0);
  const s = status(w, '--ca-dir', KIT);
  assert.equal(s.status, 0, s.stdout);
  assert.match(s.stdout, /^ca-days-left: 182[45]$/m);
  assert.match(s.stdout, /^leaf-min-days-left: (89|90)$/m);
  assert.match(s.stdout, /^inflight: no$/m);
  assert.match(status(w).stdout, /^ca-days-left: unknown$/m, 'no CA beside the state: unknown, not a failure');
  // a short-lived CA and leaf, made by a copy with shorter lives
  const src = fs.readFileSync(PROXY, 'utf8');
  const anchor = 'CA_DAYS, LEAF_DAYS, LEAF_RENEW = 1825, 90, 30 * 86400';
  assert.equal(src.split(anchor).length, 2);
  const short = join(w.d, 'proxy-short.py');
  fs.writeFileSync(short, src.replace(anchor, 'CA_DAYS, LEAF_DAYS, LEAF_RENEW = 20, 10, 0'));
  const ca = join(w.d, 'short-ca');
  for (const a of [['ca', ca], ['leaf', ca, API]]) assert.equal(py(a, short).status, 0);
  const leaf = join(ca, 'leaves', `${API}.pem`);
  const before = fs.readFileSync(leaf, 'utf8');
  const bad = status(w, '--ca-dir', ca);
  assert.equal(bad.status, 1, bad.stdout);
  assert.match(bad.stdout, /^ca-days-left: 19$/m);
  assert.match(bad.stdout, /^leaf-min-days-left: 9$/m);
  assert.match(bad.stdout, /^problem: the proxy CA ends .*: a new CA \(sudo claude-vm-install\)$/m);
  assert.equal(py(['leaf', ca, API]).status, 0);
  const after = fs.readFileSync(leaf, 'utf8');
  assert.notEqual(after, before, 'a leaf with 9 days left is re-made');
  assert.match(status(w, '--ca-dir', ca).stdout, /^leaf-min-days-left: (89|90)$/m);
  assert.equal(py(['leaf', ca, API]).status, 0);
  assert.equal(fs.readFileSync(leaf, 'utf8'), after, 'a leaf with 90 days left is kept');
  await inWorld(PROXY, [], async (v) => {
    const c = net.connect(v.port, '127.0.0.1');
    c.on('error', () => {});
    c.write(`CONNECT ${API}:443 HTTP/1.1\r\nHost: ${API}:443\r\n\r\n`);
    assert.match(await untilHead(c), /^HTTP\/1\.1 200 /);
    c.write('GET / HTTP/1.1\r\nHost: x\r\n\r\n'); // plain text where a TLS hello belongs
    await readAll(c, 5000);
    assert.ok(await until(() => v.events().some((e) => e.startsWith('client-tls '))), v.events().join('|'));
    const st = status(v);
    assert.equal(st.status, 1);
    assert.match(st.stdout, /^alarms \(24 h\): client-tls 1$/m);
  });
});

test('R40 W107 R3: expires kept in seconds; an unknown outcome shows inflight: yes; init --fresh clears inflight and pin and moves the old reals to spent; init needs the pin', async () => {
  let w;
  await inWorld(PROXY, ['--replay-s', '0'], async (x) => {
    w = x;
    const e = w.st().real.expires;
    assert.ok(Math.abs(e - (Date.now() / 1000 + 3600)) < 60, `seconds: ${e}`);
    w.stub.st.mode = 'gateway';
    assert.equal((await refresh(w, w.fake.refresh)).status, 504);
    assert.ok(await until(() => w.st().inflight));
  });
  const s = status(w);
  assert.equal(s.status, 1);
  assert.match(s.stdout, /^inflight: yes$/m);
  assert.match(s.stdout, /^alarms \(24 h\): outcome-unknown 1$/m);
  assert.match(s.stdout, /^access expires: .* \(in (59|60) min\)$/m, 'seconds read as seconds');
  // a state written before the fix holds ms: status reads it the same
  const old = w.st(); old.real.expires *= 1000; fs.writeFileSync(join(w.state, 'state.json'), JSON.stringify(old), { mode: 0o600 });
  assert.match(status(w).stdout, /^access expires: .* \(in (59|60) min\)$/m);
  const real2 = { access: rnd('sk-ant-oat01-'), refresh: rnd('sk-ant-ort01-') };
  const creds = join(w.d, 'creds2.json');
  const write = () => fs.writeFileSync(creds, JSON.stringify({ claudeAiOauth: { accessToken: real2.access, refreshToken: real2.refresh, expiresAt: Date.now() + 7200e3 } }));
  const init = (...more) => py(['init', '--state-dir', w.state, '--login', creds, '--fake-login', join(w.d, 'fake2.json'), ...more]);
  write();
  for (const more of [[], ['--client-id', 'cid-1'], ['--scope', 'user:inference'], ['--client-id', ' ', '--scope', 'user:inference']]) {
    const p = init(...more);
    assert.equal(p.status, 2, more.join(' '));
    assert.match(p.stderr, /--client-id and --scope/);
  }
  const p = init('--fresh', '--client-id', 'cid-9', '--scope', 'user:inference  user:profile');
  assert.equal(p.status, 0, p.stderr);
  const st = w.st();
  assert.equal(st.inflight, undefined);
  assert.equal(st.seq, 0);
  assert.deepEqual(st.pin, { client_id: 'cid-9', scope: 'user:inference user:profile' });
  assert.equal(st.real.access, real2.access);
  for (const v of [w.real.access, w.real.refresh]) assert.ok(st.spent.includes(v), 'the old sign-in is spent');
  const q = init('--fresh', '--rehearsal');
  assert.equal(q.status, 0, q.stderr);
  assert.equal(w.st().pin, undefined, '--fresh drops the old pin');
  assert.ok(w.st().spent.includes(real2.refresh));
  // W107 C1: an init that fails (a login file missing a field, a real value that would reach a fake file) leaves
  // state.json and the fake file as they were: one save, last
  const before = fs.readFileSync(join(w.state, 'state.json'), 'utf8'), fakeBefore = fs.readFileSync(join(w.d, 'fake2.json'), 'utf8');
  fs.writeFileSync(creds, JSON.stringify({ claudeAiOauth: { accessToken: rnd('sk-ant-oat01-'), refreshToken: rnd('sk-ant-ort01-') } }));
  const m = init('--fresh', '--client-id', 'cid-1', '--scope', 'user:inference');
  assert.equal(m.status, 1);
  assert.match(m.stderr, /init: no expiry field in the login file/);
  fs.writeFileSync(creds, JSON.stringify({ claudeAiOauth: { accessToken: real2.access + 'x', refreshToken: rnd('sk-ant-ort01-'), expiresAt: 1, note: core(real2.refresh).slice(3, 19) } }));
  const leak = init('--fresh', '--client-id', 'cid-1', '--scope', 'user:inference');
  assert.equal(leak.status, 1);
  assert.match(leak.stderr, /init: a real value would reach .*fake2\.json; nothing written/);
  assert.equal(fs.readFileSync(join(w.state, 'state.json'), 'utf8'), before, 'state.json untouched');
  assert.equal(fs.readFileSync(join(w.d, 'fake2.json'), 'utf8'), fakeBefore, 'the fake file untouched');
  assert.ok(!fs.existsSync(join(w.state, 'state.json.tmp')));
});

test('R64 W195 E4: a leftover state.json.tmp: init --fresh takes it away only with the new state saved; a failed one (login file, disk) leaves it and the old state; without --fresh, and in serve, still refused, naming the repair', () => {
  const w = initState(), state = join(w.state, 'state.json'), tmp = `${state}.tmp`, creds = join(w.d, 'creds2.json');
  const before = fs.readFileSync(state, 'utf8'), real2 = { access: rnd('sk-ant-oat01-'), refresh: rnd('sk-ant-ort01-') };
  const login = (o) => fs.writeFileSync(creds, JSON.stringify({ claudeAiOauth: { accessToken: real2.access, refreshToken: real2.refresh, ...o } }));
  const args = ['init', '--state-dir', w.state, '--login', creds, '--fake-login', join(w.d, 'fake2.json'), '--client-id', 'cid-1', '--scope', 'user:inference'];
  const init = (...more) => py([...args, ...more]);
  const kept = (why) => { assert.ok(fs.existsSync(tmp), `${why}: the leftover stays`); assert.equal(fs.readFileSync(state, 'utf8'), before, `${why}: the old state stays`); };
  fs.writeFileSync(tmp, '{"half', { mode: 0o600 });
  login({});
  let p = init('--fresh');
  assert.equal(p.status, 1);
  assert.match(p.stderr, /init: no expiry field in the login file/, 'the new login file is read first');
  kept('a bad login file');
  login({ expiresAt: Date.now() + 7200e3 });
  p = init();
  assert.equal(p.status, 1);
  assert.match(p.stderr, /refused: leftover/);
  kept('no --fresh');
  // a copy whose save fails at the rename, in a folder it can write (a read-only one would keep the leftover by itself)
  const src = fs.readFileSync(PROXY, 'utf8'), anchor = 'os.replace(tmp, s.path)', full = join(w.d, 'proxy-full.py');
  assert.equal(src.split(anchor).length, 2);
  fs.writeFileSync(full, src.replace(anchor, "raise OSError(28, 'No space left on device')"));
  p = py([...args, '--fresh'], full);
  assert.equal(p.status, 1);
  assert.match(p.stderr, /No space left on device/);
  kept('a state that cannot be saved');
  p = init('--fresh');
  assert.equal(p.status, 0, p.stderr);
  assert.ok(!fs.existsSync(tmp));
  assert.equal(fs.statSync(state).mode & 0o777, 0o600);
  const st = JSON.parse(fs.readFileSync(state, 'utf8'));
  assert.equal(st.real.access, real2.access);
  assert.ok(st.spent.includes(w.real.refresh), 'the old sign-in is spent');
  fs.writeFileSync(tmp, '{"half', { mode: 0o600 });
  p = py(['serve', '--state-dir', w.state, '--ca-dir', KIT, '--log', w.log, '--rehearsal', '--offline', '--expect-uid', String(UID)]);
  assert.equal(p.status, 1);
  assert.match(p.stderr, /refused: leftover .*state\.json\.tmp .*: run sudo claude-vm signin/);
});

test('R41 W107 X1: /api/oauth paths outside the allowlist and token calls off the refresh path are refused unforwarded; a reply key outside the RC keys is 502 and never recorded; an echo is never recorded', async () => {
  await inWorld(PROXY, [], async (w) => {
    const n0 = w.stub.st.seen.length;
    for (const [method, path] of [['POST', '/api/oauth/claude_cli/create_api_key'], ['GET', '/api/oauth/%70rofile'], ['POST', '/api//oauth/claude_cli/create_api_key'],
      ['POST', '/v1/../api/oauth/claude_cli/create_api_key'], ['POST', '/api/oauth/profile'], ['POST', '/v1/oauth/token'], ['GET', '/API/OAUTH/account/settings']]) {
      const r = await http(w, API, { method, path, headers: { ...bearer(w.fake.access), ...json }, body: method === 'POST' ? {} : undefined });
      assert.equal(r.status, 403, `${method} ${path}`);
    }
    assert.equal((await http(w, PLAT, { path: '/v1/oauth/token', headers: bearer(w.fake.access) })).status, 403, 'a GET to the token path');
    assert.equal(w.stub.st.seen.length, n0, 'nothing refused reached the stub');
    assert.ok(await until(() => w.events().filter((e) => e.startsWith('oauth-path-refused ')).length === 8), w.events().join('|'));
    for (const path of ['/api/oauth/profile', '/api/oauth/claude_cli/roles']) {
      const r = await http(w, API, { path, headers: bearer(w.fake.access) });
      assert.equal(r.status, 200, path);
      assert.equal(lastSeen(w).headers.authorization, `Bearer ${w.real.access}`);
    }
    const o = await http(w, API, { path: '/v1/other-cred', headers: bearer(w.fake.access) });
    assert.equal(o.status, 502);
    assert.ok(!o.text.includes('sk-ant-api03-'), 'the value never reaches the client');
    assert.ok(await until(() => w.events().some((e) => e.startsWith('credential-key-unknown '))));
    const key = w.stub.st.issued.at(-1);
    assert.equal((await http(w, API, { path: '/v1/sessions/poll', headers: bearer(key) })).status, 403, 'never recorded: still foreign');
    const b = await http(w, API, { path: '/v1/environments/bridge', headers: bearer(w.fake.access) });
    assert.equal(b.status, 200);
    assert.ok(await until(() => w.lines().some((l) => l.keys?.includes('environment_secret'))));
    const env = JSON.parse(b.body).environment_secret;
    await http(w, API, { path: '/v1/sessions/poll', headers: bearer(env) });
    assert.ok(await until(() => w.lines().some((l) => l.path === '/v1/sessions/poll' && String(l.creds?.authorization).startsWith('upstream-issued:'))));
    const mine = rnd('sess-');
    const e = await http(w, API, { path: '/v1/echo-cred', headers: { ...bearer(w.fake.access), 'x-echo': mine } });
    assert.equal(JSON.parse(e.body).session_token, mine);
    assert.ok(await until(() => w.lines().some((l) => l.path === '/v1/echo-cred')));
    assert.ok(!w.lines().find((l) => l.path === '/v1/echo-cred').keys, 'an echo is not issued');
    assert.equal((await http(w, API, { path: '/v1/sessions/poll', headers: bearer(mine) })).status, 403);
  });
});

test('R42 W107 X3: a refresh refused upstream (403) is passed on, the old pair kept, the mark cleared, refresh-refused logged; the next refresh is forwarded', async () => {
  await inWorld(PROXY, ['--replay-s', '0'], async (w) => {
    w.stub.st.mode = 'forbidden';
    const before = w.st().real;
    const r = await refresh(w, w.fake.refresh);
    assert.equal(r.status, 403);
    assert.ok(await until(() => w.events().includes('refresh-refused upstream 403')));
    assert.ok(!w.events().includes('REAL REFRESH OUTCOME UNKNOWN: the next one is answered locally'));
    assert.equal(w.st().inflight, undefined);
    assert.deepEqual(w.st().real, before);
    w.stub.st.mode = 'ok';
    assert.equal((await refresh(w, w.fake.refresh)).status, 200);
    assert.equal(w.stub.st.refreshes, 2, 'forwarded again');
    assert.match(status(w).stdout, /^alarms \(24 h\): refresh-refused 1$/m);
  });
});

test('R43 W107 X4: only --client addresses (none: loopback) may connect, refusals logged once a minute; past 64 open connections one is closed at once; a bad --client exits 2', async () => {
  await inWorld(PROXY, ['--client', '10.9.9.9'], async (w) => {
    for (let i = 0; i < 2; i += 1) assert.ok(Number.isNaN((await connect(w, API)).status), 'closed at once');
    assert.ok(await until(() => w.events().includes('client-refused 127.0.0.1')));
    await sleep(200);
    assert.equal(w.events().filter((e) => e === 'client-refused 127.0.0.1').length, 1, 'once a minute');
  });
  await inWorld(PROXY, [], async (w) => {
    const open = [];
    try {
      for (let i = 0; i < 64; i += 1) {
        const s = net.connect(w.port, '127.0.0.1'); s.on('error', () => {});
        await new Promise((r) => s.once('connect', r)); open.push(s);
      }
      const extra = net.connect(w.port, '127.0.0.1'); extra.on('error', () => {});
      const t0 = Date.now();
      const got = await readAll(extra, 5000);
      assert.equal(got.length, 0);
      assert.ok(Date.now() - t0 < 3000, `closed at once, not left open (${Date.now() - t0} ms)`);
      assert.ok(await until(() => w.events().includes('conn-cap 64: closed at once')));
    } finally { for (const s of open) s.destroy(); }
    let ok = false;
    for (const end = Date.now() + 5000; !ok && Date.now() < end; await sleep(100)) ok = (await messages(w, w.fake.access)).status === 200;
    assert.ok(ok, 'the slots come back once the connections close');
  });
  const w = initState();
  const bad = py(['serve', '--state-dir', w.state, '--ca-dir', KIT, '--log', w.log, '--rehearsal', '--expect-uid', String(UID), '--client', 'box.lan']);
  assert.equal(bad.status, 2);
  assert.match(bad.stderr, /--client takes an IP address/);
});

test('R44 W107 R3: revoke --force marks a dead grant spent with nothing sent upstream, in one pass', async () => {
  await inWorld(PROXY, [], async (w) => {
    await w.stop();
    const n = w.stub.st.seen.length;
    const p = py(['revoke', '--state-dir', w.state, '--rehearsal', '--offline', '--expect-uid', String(UID), '--force',
      '--upstream-ca', join(STUBCA, 'ca.pem'), '--upstream-map', `${PLAT}=127.0.0.1:${w.stub.port}`]);
    assert.equal(p.status, 0, p.stdout + p.stderr);
    assert.equal(p.stdout, 'revoke login: forced, marked spent (nothing sent)\nrevoke setup-token: none held\n');
    assert.equal(w.stub.st.seen.length, n);
    const st = w.st();
    assert.equal(st.real, null);
    for (const v of [w.real.access, w.real.refresh]) assert.ok(st.spent.includes(v));
    assert.ok(!leaked(p.stdout + p.stderr, [w.real.access, w.real.refresh]));
  });
});

test('R45 W107 R3: status names each new alarm (the events that once passed silently); routine events are not alarms', () => {
  const w = initState();
  const t = Date.now() / 1000;
  const evs = ['REAL REFRESH LOST: sign in again', 'REAL REFRESH OUTCOME UNKNOWN: the next one is answered locally', 'refresh-refused upstream 403',
    'refused refresh steered: client_id', 'real-in-stream: cut', 'real-in-reply not replaceable', 'real-in-reply-head', 'client-tls SSLError',
    'oauth-path-refused POST /api/oauth/x', 'credential-key-unknown api_key', 'upgrade-refused /v1/x', 'refresh-replay', 'real-in-reply replaced by fakes', 'ae-narrowed',
    'conn-cap 64: closed at once', 'client-refused 10.0.0.9', 'scope-narrowed', 'http-relay mirror.example.org 200',
    'http-relay api.anthropic.com refused (anthropic)', 'http-relay other.example.org refused (not allowed)'];
  fs.writeFileSync(w.log, evs.map((e) => JSON.stringify({ t, events: [e] })).join('\n') + '\n');
  const s = status(w);
  assert.equal(s.status, 1);
  assert.match(s.stdout, /^alarms \(24 h\): refresh-lost 1, outcome-unknown 1, refresh-refused 2, real-in-stream 1, real-in-reply 2, client-tls 1, oauth-path-refused 1, credential-key-unknown 1, upgrade-refused 1, conn-cap 1, client-refused 1$/m);
});

// W107 fix round 2 (C3, S5): /api/oauth/ on every swapped host; the real access token to platform only on the token
// paths; a top-level credential key in any swapped reply that is not an RC reply (inference, connectors too) is 502.
async function r46(file = PROXY) {
  await inWorld(file, [], async (w) => {
    const n0 = w.stub.st.seen.length;
    for (const host of ['claude.ai', MCP, PLAT]) {
      const r = await http(w, host, { method: 'POST', path: '/api/oauth/claude_cli/create_api_key', headers: { ...bearer(w.fake.access), ...json }, body: {} });
      assert.equal(r.status, 403, host);
    }
    const p = await http(w, PLAT, { method: 'POST', path: '/v1/other', headers: { ...bearer(w.fake.access), ...json }, body: { a: 1 } });
    assert.equal(p.status, 403, p.text);
    assert.equal(w.stub.st.seen.length, n0, 'nothing refused reached the stub');
    assert.ok(await until(() => w.events().includes('oauth-path-refused POST /v1/other (authorization)')), w.events().join('|'));
    const q = await http(w, PLAT, { method: 'POST', path: '/v1/other', headers: json, body: { a: 1 } });
    assert.equal(q.status, 404, 'with no Authorization swapped it is forwarded as before');
    for (const [host, path, method, body] of [[API, '/v1/messages?beta=true', 'POST', { model: 'm', messages: [], reply_api_key: 1 }],
      [MCP, '/v1/mcp/top-cred', 'POST', { jsonrpc: '2.0' }], [API, '/v1/top-cred', 'GET', undefined]]) {
      const r = await http(w, host, { method, path, headers: { ...bearer(w.fake.access), ...(body ? json : {}) }, body });
      assert.equal(r.status, 502, `${host}${path}`);
    }
    assert.ok(await until(() => w.events().filter((e) => e.startsWith('credential-key-unknown ')).length === 3), w.events().join('|'));
    const nested = await http(w, API, { path: '/v1/nested-cred', headers: bearer(w.fake.access) });
    assert.equal(nested.status, 200, 'nested keys (a transcript, a tool input) pass');
    const inner = JSON.parse(nested.body).messages[0].content[0].input;
    assert.ok(await until(() => w.lines().some((l) => l.path === '/v1/nested-cred')));
    assert.ok(!w.lines().find((l) => l.path === '/v1/nested-cred').keys, 'nothing recorded off an RC path');
    for (const v of [inner.api_key, inner.session_token]) assert.equal((await http(w, API, { path: '/v1/sessions/poll', headers: bearer(v) })).status, 403);
  });
}
test('R46 W107 C3/S5: /api/oauth/ refused on every swapped host; a swapped Authorization to platform off the token paths is 403; a top-level credential key in an inference, connector or other non-RC reply is 502, a nested one passes unrecorded', () => r46());

test('R47 W107 S6: a value the VM sent earlier that comes back on an RC path is an echo: never recorded, still foreign', async () => {
  await inWorld(PROXY, [], async (w) => {
    const mine = rnd('sess-mine-');
    assert.equal((await http(w, API, { method: 'POST', path: '/v1/store', headers: { ...bearer(w.fake.access), ...json }, body: { value: mine } })).status, 200);
    const r = await http(w, API, { path: '/v1/environments/env_echo/work/poll', headers: bearer(w.fake.access) });
    assert.equal(r.status, 200);
    assert.equal(JSON.parse(r.body).data.session_token, mine);
    assert.ok(await until(() => w.lines().some((l) => l.path === '/v1/environments/env_echo/work/poll')));
    assert.ok(!w.lines().find((l) => l.path === '/v1/environments/env_echo/work/poll').keys, 'an echo is not issued');
    assert.equal((await http(w, API, { path: '/v1/sessions/poll', headers: bearer(mine) })).status, 403);
    const hashes = join(w.state, 'issued.hashes');
    assert.ok(!(fs.existsSync(hashes) ? fs.readFileSync(hashes, 'utf8') : '').includes(crypto.createHash('sha256').update(mine).digest('hex')));
    // the same path with a value the VM never sent: recorded, so the check above is the echo rule, not the path
    w.stub.st.stored = rnd('sess-issued-');
    await http(w, API, { path: '/v1/environments/env_echo/work/poll', headers: bearer(w.fake.access) });
    assert.ok(await until(() => w.lines().some((l) => l.path === '/v1/environments/env_echo/work/poll' && l.keys?.includes('session_token'))));
  });
});

test('R48 W107 C4: proxy.py revoke prints the OAuth error code of a refused revoke and keeps the grant; a code that is not plain is left out', async () => {
  await inWorld(PROXY, [], async (w) => {
    await w.stop();
    const run = () => new Promise((res) => {
      const c = spawn('python3', ['-I', '-B', PROXY, 'revoke', '--state-dir', w.state, '--rehearsal', '--offline', '--expect-uid', String(UID),
        '--upstream-ca', join(STUBCA, 'ca.pem'), '--upstream-map', `${PLAT}=127.0.0.1:${w.stub.port}`], { env: ENV });
      let stdout = '';
      c.stdout.on('data', (d) => { stdout += d; });
      c.on('exit', (status) => res({ status, stdout }));
    });
    for (const [reply, line] of [[[400, { error: 'invalid_grant' }], 'revoke login: upstream 400 invalid_grant, kept'],
      [[400, { error: 'invalid_client', error_description: 'x' }], 'revoke login: upstream 400 invalid_client, kept'],
      [[400, { error: `Bad ${w.real.refresh}` }], 'revoke login: upstream 400, kept'], [[503, 'busy'], 'revoke login: upstream 503, kept']]) {
      w.stub.st.revokeReply = reply;
      const p = await run();
      assert.equal(p.status, 1, p.stdout);
      assert.equal(p.stdout.split('\n')[0], line);
      assert.equal(w.st().real.refresh, w.real.refresh, 'kept');
      assert.ok(!leaked(p.stdout, [w.real.access, w.real.refresh]));
    }
  });
});

// G52 hole 9: apt over plain http once the VM's direct way is closed. A stub http mirror on loopback (mapped, as
// --upstream-map maps the TLS stub) records each request it gets and answers one per connection.
async function httpMirror() {
  const got = [];
  const srv = net.createServer((s) => {
    let buf = Buffer.alloc(0);
    s.on('error', () => {});
    s.on('data', (d) => {
      buf = Buffer.concat([buf, d]);
      const i = buf.indexOf('\r\n\r\n');
      if (i < 0 || s.answered) return;
      s.answered = true;
      const head = buf.subarray(0, i).toString('latin1');
      got.push({ head, rest: buf.subarray(i + 4).toString('latin1') });
      const body = 'hello apt\n';
      s.end(`HTTP/1.1 200 OK\r\nContent-Length: ${body.length}\r\nConnection: keep-alive\r\nKeep-Alive: timeout=5\r\nETag: "e1"\r\n\r\n${head.startsWith('HEAD ') ? '' : body}`);
    });
  });
  await new Promise((res) => srv.listen(0, '127.0.0.1', res));
  return { got, port: srv.address().port, close: () => new Promise((res) => srv.close(res)) };
}

async function plainReq(w, text) {
  const s = net.connect(w.port, '127.0.0.1');
  s.on('error', () => {});
  s.write(text);
  return parseResp(await readAll(s));
}

async function r49(file = PROXY) {
  const m = await httpMirror();
  try {
    await inWorld(file, ['--tunnel-allow', 'mirror.example.org', '--tunnel-allow', '.anthropic.com',
      '--upstream-map', `mirror.example.org=127.0.0.1:${m.port}`, '--upstream-map', `other.example.org=127.0.0.1:${m.port}`], async (w) => {
      const req = (line, more = '') => `${line}\r\nHost: mirror.example.org\r\nUser-Agent: Debian APT-HTTP/1.3\r\n${more}\r\n`;
      // a GET, with a second request pipelined behind it: only the first goes upstream
      const g = await plainReq(w, req('GET http://mirror.example.org/ubuntu/dists/noble/InRelease HTTP/1.1',
        'Proxy-Authorization: Basic dm06eA==\r\nProxy-Connection: keep-alive\r\nConnection: keep-alive, X-Drop\r\nKeep-Alive: 300\r\nX-Drop: 1\r\nTE: trailers\r\nCache-Control: max-age=0\r\n')
        + req('GET http://mirror.example.org/second HTTP/1.1'));
      assert.equal(g.status, 200, g.text);
      assert.equal(g.body.toString(), 'hello apt\n');
      assert.equal(g.headers.connection, 'close');
      assert.equal(g.headers['keep-alive'], undefined, 'the reply loses its hop-by-hop headers');
      assert.equal(g.headers.etag, '"e1"', 'the rest of the reply is relayed as is');
      assert.equal(m.got.length, 1, 'one request per connection');
      const [first, ...hl] = m.got[0].head.split('\r\n');
      assert.equal(first, 'GET /ubuntu/dists/noble/InRelease HTTP/1.1', 'origin form upstream');
      const names = hl.map((l) => l.split(':')[0].toLowerCase());
      assert.deepEqual(names.sort(), ['cache-control', 'connection', 'host', 'user-agent']);
      assert.ok(hl.includes('Host: mirror.example.org') && hl.includes('Connection: close'), hl.join('|'));
      assert.equal(m.got[0].rest, '', 'nothing after the head reaches the mirror');
      assert.ok(await until(() => w.lines().some((l) => l.events?.includes('http-relay mirror.example.org 200') && l.bytes_down === 10)), w.events().join('|'));
      // HEAD, :80 written out
      const h = await plainReq(w, req('HEAD http://mirror.example.org:80/ubuntu/ HTTP/1.1'));
      assert.equal(h.status, 200, h.text);
      assert.equal(m.got.length, 2);
      assert.match(m.got[1].head, /^HEAD \/ubuntu\/ HTTP\/1\.1\r\n/);
      // every refusal: nothing reaches the mirror
      for (const [text, code, why] of [
        [req('GET http://api.anthropic.com/v1/messages HTTP/1.1'), 403, 'an Anthropic name, even listed'],
        [req('GET http://other.example.org/x HTTP/1.1'), 403, 'a name not listed'],
        [req('POST http://mirror.example.org/x HTTP/1.1', 'Content-Length: 0\r\n'), 405, 'POST'],
        [req('PUT http://mirror.example.org/x HTTP/1.1'), 405, 'PUT'],
        [req('GET http://mirror.example.org:8080/x HTTP/1.1'), 400, 'another port'],
        [req('GET http://mirror.example.org:443/x HTTP/1.1'), 400, 'port 443 in plain'],
        [req('GET http://u@mirror.example.org/x HTTP/1.1'), 400, 'userinfo'],
        [req('GET http://mirror.example.org/x HTTP/1.1', 'Content-Length: 5\r\n') + 'hello', 400, 'a body'],
        [req('GET http://mirror.example.org/x HTTP/1.1', 'Transfer-Encoding: chunked\r\n') + '0\r\n\r\n', 400, 'a chunked body'],
        [req('GET http://mirror.example.org/x HTTP/1.1', 'X-A: 1\nX-B: 2\r\n'), 400, 'a bare LF in the head'],
        [req('GET http://mirror.example.org/x HTTP/1.1', ' folded: 1\r\n'), 400, 'an obs-fold line'],
        [req('GET http://mirror.example.org/x y HTTP/1.1'), 400, 'a space in the target'],
        [req('GET http://mirror.example.org/x HTTP/2.0'), 400, 'another version'],
        [req('GET https://mirror.example.org/x HTTP/1.1'), 400, 'https in plain form (as before)'],
        [req('GET /x HTTP/1.1'), 400, 'origin form (as before)'],
      ]) {
        const r = await plainReq(w, text);
        assert.equal(r.status, code, `${why}: ${r.text}`);
        if (code === 405) assert.equal(r.headers.allow, 'GET, HEAD');
      }
      assert.equal(m.got.length, 2, 'no refused request reached the mirror');
      assert.ok(await until(() => ['http-relay api.anthropic.com refused (anthropic)', 'http-relay other.example.org refused (not allowed)',
        'http-relay mirror.example.org refused (method)', 'http-relay mirror.example.org refused (body)'].every((e) => w.events().includes(e))), w.events().join('|'));
      const c = await connect(w, 'mirror.example.org', 80);
      assert.equal(c.status, 400, 'CONNECT stays 443 only');
    });
  } finally { await m.close(); }
}
test('R49 G52 hole 9: plain http GET or HEAD to a listed name on port 80 is relayed one request at a time with hop-by-hop and Proxy-* headers dropped; Anthropic names, other names, ports, methods, bodies and malformed heads are refused unforwarded', () => r49());

// G52 hole 9 fix C6 and S1, on the module itself (no --upstream-map, so the real lookup path runs): socket.getaddrinfo
// patched (it must take family and type). A plain GET to a listed name that resolves to a loopback or LAN address is
// 502 "not a global address", unforwarded; a lookup is IPv4 only (family AF_INET, public_addr and open4); an
// address that wraps IPv4 in IPv6 (NAT64 64:ff9b::/96, 6to4 2002::/16) is never taken.
async function r50(file = PROXY) {
  const lg = join(fs.mkdtempSync(join(T, 'r50-')), 'proxy.jsonl');
  const p = spawnSync('python3', ['-I', '-B', '-c', `import importlib.util as u, sys, socket, json, argparse
s = u.spec_from_file_location('p', sys.argv[1]); m = u.module_from_spec(s); s.loader.exec_module(m)
calls = []
def fake(ans):
    def g(host, port, family=0, type=0, proto=0, flags=0):
        calls.append((host, family))
        return [(f, socket.SOCK_STREAM, 6, '', (a, port) if f == socket.AF_INET else (a, port, 0, 0)) for f, a in ans
                if family in (0, f)]
    return g
m.A = argparse.Namespace(tunnel_allow=['mirror.example.org'], offline=False, log=sys.argv[2]); m.LOGFD = m.open_log(sys.argv[2])
out = {}
socket.getaddrinfo = fake([(socket.AF_INET, '127.0.0.1')])
c, peer = socket.socketpair(); peer.settimeout(20)
head = b'GET http://mirror.example.org/ubuntu/x HTTP/1.1\\r\\nHost: mirror.example.org\\r\\n\\r\\n'
line, hdrs = m.parse(head)
m.plain(c, head, line, hdrs); c.close()
out['reply'] = peer.recv(4096).decode().split('\\r\\n')[0]
out['plain_calls'] = calls[:]; calls.clear()
socket.getaddrinfo = fake([(socket.AF_INET, '192.168.1.5')])
out['lan'] = m.public_addr('mirror.example.org')
socket.getaddrinfo = fake([(socket.AF_INET, '8.8.8.8')])
out['global'] = m.public_addr('mirror.example.org')
socket.getaddrinfo = fake([(socket.AF_INET6, '64:ff9b::808:808'), (socket.AF_INET, '8.8.8.8')])
out['nat64'] = m.public_addr('a.example.org')
socket.getaddrinfo = fake([(socket.AF_INET6, '2002:808:808::1'), (socket.AF_INET, '8.8.8.8')])
out['6to4'] = m.public_addr('a.example.org')
socket.getaddrinfo = fake([(socket.AF_INET6, '2001:4860:4860::8888')])
try: m.open4(('only6.example.org', 443), 5); out['open4'] = 'connected'
except OSError as e: out['open4'] = str(e)
out['families'] = sorted({f for _, f in calls})
print(json.dumps(out))`, file, lg], { env: ENV, encoding: 'utf8', timeout: 60000 });
  assert.equal(p.status, 0, p.stderr);
  const o = JSON.parse(p.stdout);
  assert.equal(o.reply, 'HTTP/1.1 502 Bad Gateway', 'a name pointed at loopback: refused, never fetched');
  assert.deepEqual(o.plain_calls, [['mirror.example.org', 2]], 'one IPv4 lookup, no connect');
  const ev = fs.readFileSync(lg, 'utf8').trim().split('\n').map((l) => JSON.parse(l).events).flat();
  assert.deepEqual(ev, ['http-relay mirror.example.org refused (not a global address)']);
  assert.equal(o.lan, null, 'a LAN address');
  assert.deepEqual(o.global, ['8.8.8.8', 443]);
  assert.deepEqual([o.nat64, o['6to4']], [['8.8.8.8', 443], ['8.8.8.8', 443]], 'asked for IPv4 only, an IPv6 answer never comes back');
  assert.equal(o.open4, 'only6.example.org: no IPv4 address', 'an IPv6-only name is not connected to');
  assert.deepEqual(o.families, [2], 'every lookup asks for AF_INET');
  // the second check: an IPv6 answer that wraps IPv4 is refused even when the lookup lets it through
  const w = spawnSync('python3', ['-I', '-B', '-c', `import importlib.util as u, sys, socket
s = u.spec_from_file_location('p', sys.argv[1]); m = u.module_from_spec(s); s.loader.exec_module(m)
r = []
for a in ('64:ff9b::808:808', '2002:808:808::1', '2001:4860:4860::8888'):
    socket.getaddrinfo = lambda *x, a=a, **k: [(socket.AF_INET6, socket.SOCK_STREAM, 6, '', (a, 443, 0, 0))]
    r.append(m.public_addr('a.example.org'))
print(r)`, file], { env: ENV, encoding: 'utf8' });
  assert.equal(w.stdout.trim(), "[None, None, ('2001:4860:4860::8888', 443)]", w.stderr);
}
test('R50 G52 hole 9 fix C6/S1: the plain relay refuses a listed name that resolves to a non-global address; lookups are IPv4 only; NAT64 and 6to4 addresses are never taken', () => r50());

// ---- vm-usage-todos part 1: the plan's usage windows, read from the model replies the proxy relays ----

const UH = (w, x) => `anthropic-ratelimit-unified-${w}-${x}`;
const inS = (s) => Math.floor(Date.now() / 1000) + s;
// The four headers as ASSUMED (a fraction, epoch seconds); a key given as undefined is left out.
const limits = (o = {}) => Object.fromEntries(Object.entries({ [UH('5h', 'utilization')]: '0.05', [UH('5h', 'reset')]: String(inS(3600)),
  [UH('7d', 'utilization')]: '0.41', [UH('7d', 'reset')]: String(inS(86400)), ...o }).filter(([, v]) => v !== undefined));
// One raw request to the proxy itself, no CONNECT.
async function raw(w, text, ms = 5000) {
  const s = net.connect(w.port, '127.0.0.1');
  s.on('error', () => {});
  s.write(text);
  return parseResp(await readAll(s, ms));
}
const ASK = 'GET /claude-usage HTTP/1.1\r\nHost: x\r\n\r\n';
async function usage(w) {
  const r = await raw(w, ASK);
  assert.equal(r.status, 200, r.text);
  assert.equal(r.headers['content-type'], 'application/json');
  assert.equal(Number(r.headers['content-length']), r.body.length);
  return JSON.parse(r.body);
}
const NONE = { version: 1, headers: { five_hour: 'none', seven_day: 'none' }, names: [] };

async function r51(file = PROXY) {
  for (const [how, body, status] of [['JSON', undefined, 200], ['a stream', { model: 'm', stream: true, messages: [] }, 200], ['a 429', undefined, 429]]) {
    await inWorld(file, [], async (w) => {
      assert.deepEqual(await usage(w), NONE, 'nothing seen yet: unknown, never 0');
      await messages(w, w.fake.access);
      assert.deepEqual(await usage(w), NONE, 'a reply without the headers changes nothing');
      w.stub.st.usage = limits();
      if (status !== 200) w.stub.st.modelStatus = status;
      const r = await messages(w, w.fake.access, body);
      assert.equal(r.status, status, how);
      const u = await usage(w);
      for (const k of ['five_hour', 'seven_day']) {
        assert.ok(Number.isInteger(u[k]?.age) && u[k].age >= 0 && u[k].age <= 5, `${how}: ${JSON.stringify(u)}`);
        delete u[k].age;
      }
      assert.deepEqual(u, { version: 1, five_hour: { used_percentage: 5, resets_at: Number(w.stub.st.usage[UH('5h', 'reset')]) },
        seven_day: { used_percentage: 41, resets_at: Number(w.stub.st.usage[UH('7d', 'reset')]) }, headers: { five_hour: 'ok', seven_day: 'ok' }, names: [] }, how);
      // kept in memory only: no file of the state folder and no log line holds it, and a restart forgets it
      const files = fs.readdirSync(w.state, { recursive: true }).map((x) => join(w.state, x)).filter((x) => fs.statSync(x).isFile());
      for (const x of [...files, w.log]) assert.doesNotMatch(fs.readFileSync(x, 'latin1'), /ratelimit|used_percentage|utilization|claude-usage/, x);
      assert.doesNotMatch(w.out, /ratelimit|used_percentage|utilization|claude-usage/);
      await w.stop();
      await w.start();
      assert.deepEqual(await usage(w), NONE, 'a restart: unknown again');
    });
  }
}
test('R51 usage: a model reply\'s two windows (JSON, stream, 429) are given with their age; nothing seen, no such header or a restart is no window; no file or log holds them', () => r51());

// Each bad form gives no window for it and leaves an older reading with its older time; `headers` names the header at fault.
async function r52(file = PROXY) {
  const U = UH('5h', 'utilization'), Z = UH('5h', 'reset');
  const bad = [['missing', { [U]: undefined }, U], ['missing reset', { [Z]: undefined }, Z], ['twice', { [U]: ['0.05', '0.05'] }, U], ['reset twice', { [Z]: [String(inS(60)), String(inS(60))] }, Z],
    ...['NaN', '5%', '-1', '3', '2.01', '', '1e-1', '0,05', '.5', 'inf'].map((v) => [v, { [U]: v }, U]),
    ['past reset', { [Z]: String(inS(-10)) }, Z], ['ms reset', { [Z]: `${inS(3600)}000` }, Z], ['far reset', { [Z]: String(inS(36000 + 600)) }, Z], ['a date', { [Z]: '2026-12-20T10:00:00Z' }, Z],
    ['both', { [U]: 'x', [Z]: 'y' }, `${U}, ${Z}`]];
  await inWorld(file, [], async (w) => {
    for (const [how, o, names] of bad) {
      w.stub.st.usage = limits(o);
      assert.equal((await messages(w, w.fake.access)).status, 200);
      const u = await usage(w);
      assert.equal(u.five_hour, undefined, how);
      assert.equal(u.headers.five_hour, `unparsed: ${names}`, how);
      assert.equal(u.seven_day.used_percentage, 41, `${how}: the other window is read on its own`);
    }
    // the edges that count: 0 and 2 (over the limit), a reset just inside twice the window
    for (const [v, pct] of [['0', 0], ['0.0', 0], ['2', 200], ['1.07', 107], ['0.123456', 12.35]]) {
      w.stub.st.usage = limits({ [U]: v, [Z]: String(inS(36000 - 5)) });
      await messages(w, w.fake.access);
      assert.equal((await usage(w)).five_hour?.used_percentage, pct, v);
    }
    const before = (await usage(w)).five_hour;
    await sleep(2100);
    w.stub.st.usage = limits({ [U]: 'NaN' });
    await messages(w, w.fake.access);
    const u = await usage(w);
    assert.equal(u.five_hour.used_percentage, before.used_percentage);
    assert.equal(u.five_hour.resets_at, before.resets_at);
    assert.ok(u.five_hour.age >= before.age + 2, `the older reading keeps its older time: ${JSON.stringify(u)}`);
    assert.ok(u.seven_day.age < u.five_hour.age, 'the window read just now is newer');
    assert.equal(u.headers.five_hour, `unparsed: ${U}`);
  });
  // one header renamed beside its real reset: the state is unparsed, not none, and the names still say what came
  await inWorld(file, [], async (w) => {
    const N = UH('5h', 'used_utilization');
    w.stub.st.usage = { ...limits({ [U]: undefined }), [N]: '0.777' };
    await messages(w, w.fake.access);
    const u = await usage(w);
    assert.equal(u.headers.five_hour, `unparsed: ${U}`);
    assert.deepEqual(u.names, [N, UH('7d', 'utilization')].sort());
    w.stub.st.usage = limits();
    await messages(w, w.fake.access);
    assert.deepEqual((await usage(w)).names, [], 'both read: nothing to name');
  });
  // another name: both windows none, and the names (never a value) say what came; at most 10
  await inWorld(file, [], async (w) => {
    w.stub.st.usage = { ...Object.fromEntries([...Array(12)].map((_, i) => [UH(`x${String(i).padStart(2, '0')}`, 'utilization'), '0.777'])), [UH('5h', 'status')]: 'allowed',
      [`${UH('y'.repeat(60), 'utilization')}`]: '0.777', 'x-other-utilization': '0.777' };
    await messages(w, w.fake.access);
    const r = await raw(w, ASK);
    assert.deepEqual(JSON.parse(r.body), { ...NONE, names: [...Array(10)].map((_, i) => UH(`x${String(i).padStart(2, '0')}`, 'utilization')) });
    assert.doesNotMatch(r.text, /777|allowed/);
  });
}
test('R52 usage: each bad header (missing, twice, not a fraction, out of range, a reset past, far or in ms) gives no window and is named; the older reading keeps its age; unknown names are listed, never their values', () => r52());

// Where a reading may come from and who may ask: only the model calls of api.anthropic.com, only that exact request.
async function r53(file = PROXY) {
  await inWorld(file, [], async (w) => {
    w.stub.st.usage = limits();
    assert.equal((await http(w, MCP, { method: 'POST', path: '/v1/mcp/x', headers: { ...bearer(w.fake.access), ...json }, body: {} })).status, 200);
    assert.equal((await http(w, MCP, { method: 'POST', path: '/v1/messages', headers: { ...bearer(w.fake.access), ...json }, body: {} })).status, 200);
    assert.equal((await http(w, API, { path: '/api/oauth/profile', headers: bearer(w.fake.access) })).status, 200);
    assert.equal((await refresh(w, w.fake.refresh)).status, 200);
    assert.equal((await messages(w, rnd('someone-elses-'))).status, 403); // the proxy's own answer
    // the VM sending the headers itself changes nothing
    const own = limits(); w.stub.st.usage = {};
    assert.equal((await messages(w, w.fake.access, undefined, own)).status, 200);
    assert.deepEqual(await usage(w), NONE);
    const n = w.stub.st.seen.length, bads = () => w.events().filter((e) => e === 'bad-target').length, lines = w.lines().length;
    await usage(w);
    assert.equal(w.lines().length, lines, 'an answer is not logged');
    const other = ['POST /claude-usage HTTP/1.1', 'PUT /claude-usage HTTP/1.1', 'HEAD /claude-usage HTTP/1.1', 'GET /claude-usage?x=1 HTTP/1.1', 'GET /claude-usage/ HTTP/1.1', 'GET /other HTTP/1.1',
      'GET https://api.anthropic.com/claude-usage HTTP/1.1', 'get /claude-usage HTTP/1.1', 'GET /claude-usage'];
    for (const [i, l] of other.entries()) {
      const r = await raw(w, `${l}\r\nHost: x\r\nContent-Length: 2\r\n\r\n{}`);
      assert.equal(r.text, 'HTTP/1.1 400 Bad Request\r\nContent-Length: 0\r\n\r\n', l);
      assert.ok(await until(() => bads() === i + 1), l);
    }
    assert.notEqual((await raw(w, 'GET http://x.example/claude-usage HTTP/1.1\r\nHost: x.example\r\n\r\n')).status, 200, 'the absolute form is the plain relay\'s');
    assert.deepEqual(await usage(w), NONE);
    assert.equal(w.stub.st.seen.length, n, 'nothing went upstream');
  });
  await inWorld(file, ['--client', '10.9.9.9'], async (w) => {
    assert.equal((await raw(w, ASK)).text, '', 'another address gets no answer');
  });
}
test('R53 usage: not from the connector host, another path, a refresh or the proxy\'s own answer, nor from the VM; only `GET /claude-usage` is answered, unlogged; any other request and client as before', () => r53());

// The relayed reply is the same byte for byte with the note or without it, with it failing, and with clients that never read.
const sameBytes = async (file) => {
  let head;
  await inWorld(file, [], async (w) => {
    w.stub.st.usage = { ...limits({ [UH('5h', 'reset')]: '4000000000', [UH('7d', 'reset')]: '4000000000' }), date: 'Sun, 20 Dec 2026 10:00:00 GMT' };
    const idle = [];
    for (let i = 0; i < 5; i += 1) { const s = net.connect(w.port, '127.0.0.1'); s.on('error', () => {}); s.pause(); s.write(ASK); idle.push(s); }
    const t0 = Date.now();
    const r = await messages(w, w.fake.access);
    assert.ok(Date.now() - t0 < 5000, 'clients that never read do not slow a reply');
    for (const s of idle) s.destroy();
    head = r.text;
  });
  return head;
};
async function r54(file = PROXY) {
  const src = fs.readFileSync(file, 'utf8');
  const copy = (name, anchor, to) => {
    assert.equal(src.split(anchor).length, 2, anchor);
    const f = join(fs.mkdtempSync(join(T, 'mut-')), `${name}.py`);
    fs.writeFileSync(f, src.replace(anchor, to));
    return f;
  };
  const got = await sameBytes(file);
  assert.match(got, /^HTTP\/1\.1 200 OK\r\n[^]*pong/);
  assert.equal(await sameBytes(copy('without', '    if usage: note_usage(rh)\n', '')), got);
  assert.equal(await sameBytes(copy('raising', '        now, at = time.time(), clock()\n', "        raise RuntimeError('x')\n")), got);
}
test('R54 usage: the relayed reply is byte for byte the same without the note and with the note failing; askers that never read slow nothing', () => r54());

for (const [name, check, anchor, replacement] of [
  ['M19 the usage note left out: R51 fails', r51, '    if usage: note_usage(rh)\n', ''],
  ['M20 a header there twice is read: R52 fails', r52, "if names.count(n) == 1 else ''", "if n in names else ''"],
  ['M21 a refused value takes the older reading away: R52 fails', r52, "else: state[k] = 'unparsed: '", "else: read.pop(k, None); state[k] = 'unparsed: '"],
  ['M22 any host\'s model path is read: R53 fails', r53, "infer and host == 'api.anthropic.com'", 'infer'],
  ['M23 any path of the host is read: R53 fails', r53, "infer and host == 'api.anthropic.com'", "host == 'api.anthropic.com'"],
  ['M24 a failing note reaches the reply: R54 fails', r54, '            USED = read, state, seen if any(v != \'ok\' for v in state.values()) else ()\n    except Exception: pass', '            USED = read, state, seen if any(v != \'ok\' for v in state.values()) else ()\n    except KeyError: pass'],
]) {
  test(name, async () => {
    const src = fs.readFileSync(PROXY, 'utf8');
    assert.equal(src.split(anchor).length, 2, `anchor occurs exactly once: ${anchor}`);
    const copy = join(fs.mkdtempSync(join(T, 'mut-')), 'proxy.py');
    fs.writeFileSync(copy, src.replace(anchor, replacement));
    await assert.rejects(check(copy), `${name}: the check stayed green`);
  });
}

// W173 [F8]: `refusals` lists the refusals logged inside a window (both ends kept), most first, at most 5 kinds; lines
// without a number for t, not JSON or not an object, and other events are skipped; the rolled files are read too.
test('W173 F8: refusals lists only the refusals inside the window, from the log and its rolled files', () => {
  const d = fs.mkdtempSync(join(T, 'refusals-')), lg = join(d, 'proxy.jsonl');
  const ev = (t, method, path, e) => JSON.stringify({ t, method, path, events: [e] });
  fs.writeFileSync(lg, [
    ev(99, 'GET', '/api/oauth/a', 'oauth-path-refused GET /api/oauth/a'),
    ev(100, 'GET', '/api/oauth/a', 'oauth-path-refused GET /api/oauth/a'),
    ev(150, 'GET', '/api/oauth/a', 'oauth-path-refused GET /api/oauth/a'),
    ev(151, 'POST', '/v1/messages', 'swapped'),
    'not json', '[1, 2]', JSON.stringify({ t: true, method: 'GET', path: '/api/oauth/b', events: ['oauth-path-refused GET /api/oauth/b'] }),
    JSON.stringify({ method: 'GET', path: '/api/oauth/c', events: ['oauth-path-refused GET /api/oauth/c'] }),
    ev(160, 'GET', '/api/oauth/\u0007x', 'oauth-path-refused GET /api/oauth/?x'),
    ev(201, 'GET', '/api/oauth/late', 'oauth-path-refused GET /api/oauth/late'),
  ].join('\n') + '\n');
  fs.writeFileSync(`${lg}.1`, [ev(120, 'GET', '/v1/sessions/ws', 'upgrade-refused /v1/sessions/ws'),
    JSON.stringify({ t: 130, host: 'example.com', events: ['unswapped example.com:443 refused (not allowed)'] })].join('\n') + '\n');
  let p = py(['refusals', '--log', lg, '--start', '100', '--end', '200']);
  assert.equal(p.status, 0, p.stderr);
  assert.equal(p.stdout, 'GET /api/oauth/a (2), GET /api/oauth/?x (1), GET /v1/sessions/ws (1), CONNECT example.com:443 (1)\n');
  // nothing in the window, or no log: no output
  p = py(['refusals', '--log', lg, '--start', '300', '--end', '400']);
  assert.equal(p.status, 0, p.stderr);
  assert.equal(p.stdout, '');
  p = py(['refusals', '--log', join(d, 'none.jsonl'), '--start', '0', '--end', '400']);
  assert.equal(p.status, 0, p.stderr);
  assert.equal(p.stdout, '');
  // more than 5 kinds: the 5 most, then how many more
  fs.writeFileSync(lg, [...Array(7)].map((_, i) => ev(110, 'GET', `/api/oauth/k${i}`, `oauth-path-refused GET /api/oauth/k${i}`)).join('\n') + '\n');
  fs.rmSync(`${lg}.1`);
  p = py(['refusals', '--log', lg, '--start', '100', '--end', '200']);
  assert.match(p.stdout, /^GET \/api\/oauth\/k0 \(1\), .*GET \/api\/oauth\/k4 \(1\), 2 more\n$/);
});
