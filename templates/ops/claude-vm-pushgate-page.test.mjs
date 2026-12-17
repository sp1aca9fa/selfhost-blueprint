// W99 chunk 4 (plan: .agent-runs/2026-12-14-w99-passkey-push/plan.md, 1.4, 1.5 and 1.7 steps 1, 2 and 5):
// `claude-push --test-root R page` on a listener passed as fd 3, as claude-push-web.socket does, spoken to in raw
// HTTP (claude-vm-pushgate-kit.mjs). S: startup refusals; H: Host and headers; O: Origin; G: GET changes nothing;
// P: POST refusals; I: the inbox files; J: app.js's pure part against the contract.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import * as k from './claude-vm-pushgate-kit.mjs';

const PAGE = join(k.HERE, 'claude-vm/claude-push-page');
let T, W, port, srv;
const INBOX = () => join(W.root, 'var/lib/claude-push-inbox');
const inbox = () => fs.readdirSync(INBOX()).sort();
const drain = () => { for (const f of inbox()) fs.rmSync(join(INBOX(), f), { recursive: true }); };
const hash = (p) => k.sha256(fs.readFileSync(p)).toString('hex');
const req = (o) => k.request(port, o);
const post = (kind, id, body = { id }, o = {}) => req({ path: `/api/${kind}/${id}`, body, ...o });

// A world: one key, records in each state the page acts on, the inbox (0700 here, 3770 live), the view.
function world(dir) {
  const key = k.newKey();
  const root = k.makeRoot(fs.mkdtempSync(join(dir, 'w-')), [key]);
  const commits = [{ sha: k.hex(20), text: 'Author: a\n\n    Fix the import\n\n a.txt | 2 +-' }];
  const facts = { files: 1, paths: ['a.txt'], bytes: 10, count: 1 };
  const r = { open: k.record({ facts, commits }), open2: k.record({ facts, commits }),
    expired: k.record({ state: 'expired', reason: 'expired', facts }), again: k.record({ state: 'expired', reason: 'expired', facts }),
    denied: k.record({ state: 'denied', reason: 'denied on the page', facts }) };
  r.next = k.record({ facts, commits, from: r.again.id });
  for (const x of Object.values(r)) k.writeRecord(root, x);
  fs.mkdirSync(join(root, 'var/lib/claude-push-inbox'), { recursive: true, mode: 0o700 });
  const view = k.writeView(root);
  return { key, root, r, view };
}
async function serve(root, fd = 'listen', file = k.PUSH) {
  const s = k.startPage(root, fd, file);
  const p = await s.port;
  for (let i = 0; i < 100; i++) { // up when it answers
    try { await k.raw(p, `GET /x HTTP/1.1\r\nHost: ${k.HOST}\r\n\r\n`); return { s, p }; } catch { await new Promise((res) => setTimeout(res, 30)); }
  }
  throw new Error(`the page did not start: ${s.err()}`);
}

before(async () => {
  T = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), 'pushgate-page-')));
  W = world(T);
  ({ s: srv, p: port } = await serve(W.root));
});
after(async () => { await srv.stop(); fs.rmSync(T, { recursive: true, force: true }); });
beforeEach(() => drain());

// --- S: startup (plan 1.4: fd 3 a listening TCP socket on 127.0.0.1:PUSHGATE_LOCAL_PORT, else refused) ---
for (const [fd, why] of [['none', 'fd 3'], ['file', 'fd 3'], ['bound', 'fd 3'], ['other', 'fd 3'], ['noport', 'no page port']]) {
  test(`S1 refuses to start: ${fd}`, async () => {
    const s = k.startPage(k.makeRoot(fs.mkdtempSync(join(T, 's-'))), fd);
    assert.equal(await s.exited, 2);
    assert.match(s.err(), new RegExp(`refused: ${why}`));
  });
}
test('S2 live (no --test-root) it runs only as claude-push-web', () => {
  const r = k.py(['page']);
  assert.equal(r.status, 2);
  assert.match(r.stderr, /page runs as claude-push-web only/);
});
test('S3 live, the page port is below 1024 (R3); one plain number', () => {
  const at = (text) => {
    const p = k.put(T, `port-${k.hex(4)}`, text);
    return k.pyfn(`(lambda b: (setattr(b, 'pageport', ${JSON.stringify(p)}), setattr(b, 'trust', m.os.geteuid()), m.page_port(b))[2])(m.Box())`);
  };
  assert.equal(at('917\n'), '917');
  assert.equal(at('1023\n'), '1023');
  for (const bad of ['1024\n', '8080\n', '0\n', '-1\n', '917\n918\n', '0917\n', 'x\n', '']) assert.equal(at(bad), 'None', JSON.stringify(bad));
});

// --- H: Host and the headers every answer carries ---
const CSP = "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'; require-trusted-types-for 'script'";
function guarded(res) {
  assert.equal(res.headers['content-security-policy'], CSP);
  assert.equal(res.headers['cache-control'], 'no-store');
  assert.equal(res.headers['x-content-type-options'], 'nosniff');
  assert.equal(res.headers['x-frame-options'], 'DENY');
  assert.equal(res.headers.connection, 'close');
}
test('H1 the headers on 200, 404, 421, 403, 501 and a bad request line', async () => {
  for (const [o, code] of [[{}, 200], [{ path: '/api/view' }, 200], [{ path: '/nope' }, 404], [{ host: 'other.example' }, 421],
    [{ origin: 'https://evil.example' }, 403], [{ method: 'PUT', body: '', type: null, length: null }, 501]]) {
    const res = await req(o);
    assert.equal(res.status, code, JSON.stringify(o));
    guarded(res);
  }
  const bad = await k.raw(port, `GET / x HTTP/1.1\r\nHost: ${k.HOST}\r\n\r\n`);
  assert.equal(bad.status, 400);
  guarded(bad);
});
test('H2 a bad Host is refused (421): none, two, another host, another port, case, absolute form', async () => {
  const [name] = k.HOST.split(':');
  for (const o of [{ host: null }, { headers: [`Host: ${k.HOST}`] }, { host: 'evil.example:9443' }, { host: `${name}:9444` },
    { host: name }, { host: k.HOST.toUpperCase() }, { host: `${k.HOST}.evil.example` }, { path: `${k.ORIGIN}/` }, { path: '*' }]) {
    const res = await req(o);
    assert.equal(res.status, 421, JSON.stringify(o));
    assert.deepEqual(JSON.parse(res.body), { error: 'bad-host' });
  }
});
test('H3 no origins or RP ID configured: 503, nothing served', async () => {
  const o = join(W.root, 'etc/selfhost-box/claude-push/origins');
  fs.renameSync(o, `${o}.away`);
  try {
    assert.equal((await req({})).status, 503);
  } finally { fs.renameSync(`${o}.away`, o); }
  assert.equal((await req({})).status, 200);
});

// --- O: Origin ---
test('O1 a GET with an Origin other than the approval origin is refused (403); none or the origin passes', async () => {
  assert.equal((await req({ path: '/api/view', origin: 'https://evil.example' })).status, 403);
  assert.equal((await req({ path: '/api/view', headers: [`Origin: ${k.ORIGIN}`, `Origin: ${k.ORIGIN}`] })).status, 403);
  assert.equal((await req({ path: '/api/view', origin: k.ORIGIN })).status, 200);
  assert.equal((await req({ path: '/api/view' })).status, 200);
});
test('O2 a POST without the approval origin is refused (403), nothing written', async () => {
  const id = W.r.open.id;
  const [name] = k.HOST.split(':');
  for (const o of [{ origin: null }, { origin: 'null' }, { origin: `http://${k.HOST}` }, { origin: `https://${name}` },
    { origin: `https://${name}:9444` }, { origin: 'https://evil.example' }, { origin: `${k.ORIGIN}/` },
    { origin: null, headers: [`Origin: ${k.ORIGIN}`, `Origin: ${k.ORIGIN}`] }, { headers: ['Sec-Fetch-Site: cross-site'] },
    { headers: ['Sec-Fetch-Site: same-site'] }, { headers: ['Sec-Fetch-Site: none'] }]) {
    const res = await post('deny', id, { id }, o);
    assert.equal(res.status, 403, JSON.stringify(o));
  }
  assert.deepEqual(inbox(), []);
  assert.equal((await post('deny', id, { id }, { headers: ['Sec-Fetch-Site: same-origin'] })).status, 202);
});

// --- G: GET changes nothing ---
test('G1 GET of every path, the API ones included, writes nothing', async () => {
  const files = [k.viewPath(W.root), ...Object.values(W.r).map((r) => k.recPath(W.root, r.id))];
  const before = files.map(hash);
  for (const path of ['/', '/index.html', '/app.js', '/style.css', '/api/view', `/api/deny/${W.r.open.id}`,
    `/api/approve/${W.r.open.id}`, `/api/prepare/${W.r.expired.id}`, '/api/view?x=1']) {
    const res = await req({ path });
    assert.ok([200, 404].includes(res.status), path);
  }
  assert.equal((await req({ path: `/api/deny/${W.r.open.id}`, headers: ['Content-Length: 2'], body: undefined })).status, 400);
  assert.deepEqual(files.map(hash), before);
  assert.deepEqual(inbox(), []);
});
test('G2 the static files and the view as written; any other path 404', async () => {
  const types = { '/': 'text/html', '/index.html': 'text/html', '/app.js': 'text/javascript', '/style.css': 'text/css' };
  for (const [path, type] of Object.entries(types)) {
    const res = await req({ path });
    assert.equal(res.status, 200, path);
    assert.equal(res.headers['content-type'], `${type}; charset=utf-8`);
    assert.equal(res.body, fs.readFileSync(join(PAGE, path === '/' ? 'index.html' : path.slice(1)), 'latin1'));
  }
  const v = await req({ path: '/api/view' });
  assert.equal(v.headers['content-type'], 'application/json');
  assert.equal(v.body, fs.readFileSync(k.viewPath(W.root), 'latin1'));
  for (const path of ['/claude-push.py', '/../claude-push.py', '/%2e%2e/claude-push.py', '/enroll.html', '/api', '/api/approve',
    '/app.js/', '/APP.JS']) assert.equal((await req({ path })).status, 404, path);
  const p = k.viewPath(W.root);
  fs.renameSync(p, `${p}.away`);
  try {
    assert.deepEqual([(await req({ path: '/api/view' })).status, JSON.parse((await req({ path: '/api/view' })).body)], [503, { error: 'no-view' }]);
  } finally { fs.renameSync(`${p}.away`, p); }
});

// --- P: POST refusals, nothing written ---
test('P1 411, 413, 415: no length, chunked, two lengths, a signed length, too big, not JSON', async () => {
  const id = W.r.open.id;
  const body = JSON.stringify({ id });
  for (const [o, code] of [[{ length: null }, 411], [{ length: null, headers: ['Transfer-Encoding: chunked'] }, 411],
    [{ headers: ['Transfer-Encoding: chunked'] }, 411], [{ headers: [`Content-Length: ${body.length}`] }, 411], [{ length: `+${body.length}` }, 411],
    [{ length: 16385 }, 413], [{ type: null }, 415], [{ type: 'text/plain' }, 415], [{ type: 'application/json; charset=utf-8' }, 415],
    [{ headers: ['Content-Type: application/json'] }, 415]]) {
    const res = await post('deny', id, body, o);
    assert.equal(res.status, code, JSON.stringify(o));
  }
  assert.equal((await post('deny', id, body, { type: 'Application/JSON' })).status, 202); // media types are case-insensitive
  drain();
  assert.equal((await post('deny', id, { id, pad: 'x'.repeat(16 << 10) })).status, 413);
  assert.deepEqual(inbox(), []);
});
test('P2 400: not the body plan 1.5 names', async () => {
  const id = W.r.open.id;
  const good = k.assertion(W.key, W.r.open);
  const bad = [
    ['deny', '{"id":"' + id + '"', 'cut'], ['deny', `{"id":"${id}","id":"${id}"}`, 'duplicate key'], ['deny', { id: W.r.open2.id }, 'another id'],
    ['deny', { id, extra: 1 }, 'extra key'], ['deny', [id], 'a list'], ['deny', {}, 'no id'], ['deny', { id: id.toUpperCase() }, 'case'],
    ['approve', { id }, 'no assertion'], ['approve', { ...good, extra: 'x' }, 'extra key'], ['approve', { ...good, id: W.r.open2.id }, 'another id'],
    ['approve', { ...good, signature: good.signature + '=' }, 'padding'], ['approve', { ...good, signature: good.signature.replace(/[-_A-Z]/, '+') }, 'not base64url'],
    ['approve', { ...good, authenticatorData: k.b64u(Buffer.alloc(36)) }, 'authenticator data too short'],
    ['approve', { ...good, signature: k.b64u(Buffer.alloc(73)) }, 'signature too long'], ['approve', { ...good, credential: '' }, 'no credential'],
    ['approve', { ...good, clientDataJSON: 7 }, 'a number'], ['approve', Object.fromEntries(Object.keys(good).filter((x) => x !== 'signature').map((x) => [x, good[x]])), 'no signature'],
    ['prepare', { id: W.r.expired.id, x: 1 }, 'extra key'],
  ];
  for (const [kind, body, why] of bad) {
    const rid = kind === 'prepare' ? W.r.expired.id : id;
    const res = await post(kind, rid, body);
    assert.equal(res.status, 400, why);
  }
  assert.deepEqual(inbox(), []);
});
test('P3 409: the action does not fit the request\'s state in the view; an unknown id; a request already prepared again', async () => {
  const msg = (r) => k.assertion(W.key, r);
  for (const [kind, r, body, err] of [['approve', W.r.expired, msg(W.r.expired), 'not-open'], ['approve', W.r.denied, msg(W.r.denied), 'not-open'],
    ['deny', W.r.denied, null, 'not-open'], ['deny', W.r.expired, null, 'not-open'], ['prepare', W.r.open, null, 'not-expired'],
    ['prepare', W.r.denied, null, 'not-expired'], ['prepare', W.r.again, null, 'not-expired'], ['deny', { id: k.hex(8) }, null, 'not-open']]) {
    const res = await post(kind, r.id, body ?? { id: r.id });
    assert.deepEqual([res.status, JSON.parse(res.body)], [409, { error: err }], `${kind} ${r.state}`);
  }
  assert.deepEqual(inbox(), []);
});
test('P4 503 with 50 entries in the inbox; nothing added', async () => {
  for (let i = 0; i < 50; i++) fs.writeFileSync(join(INBOX(), `deny-${k.hex(8)}-${k.hex(8)}.json`), '{}');
  const res = await post('deny', W.r.open.id);
  assert.deepEqual([res.status, JSON.parse(res.body)], [503, { error: 'inbox-full' }]);
  assert.equal(inbox().length, 50);
  fs.rmSync(join(INBOX(), inbox()[0]));
  assert.equal((await post('deny', W.r.open.id)).status, 202);
});
test('P5 POST to a path that is not an action: 404', async () => {
  for (const path of ['/', '/api/view', `/api/approve/${W.r.open.id}/`, `/api/approve/${W.r.open.id}?x=1`, `/api/push/${W.r.open.id}`, '/api/deny/123'])
    assert.equal((await req({ path, body: { id: W.r.open.id } })).status, 404, path);
  assert.deepEqual(inbox(), []);
});

// --- I: the inbox files (R9) ---
const ID16 = '[0-9a-f]{16}';
const readInbox = () => k.pyfn(`[(a, b, sorted(c.items())) for a, b, c in m.read_inbox(m.test_root(${JSON.stringify(W.root)}), m.os.geteuid(), ${k.now()})]`);
test('I1 deny and prepare: one file each, the body as sent, 0644, a name the tick takes', async () => {
  assert.deepEqual([(await post('deny', W.r.open.id)).status, (await post('prepare', W.r.expired.id)).status], [202, 202]);
  const names = inbox();
  assert.equal(names.length, 2);
  assert.match(names[0], new RegExp(`^deny-${W.r.open.id}-${ID16}\\.json$`));
  assert.match(names[1], new RegExp(`^prepare-${W.r.expired.id}-${ID16}\\.json$`));
  for (const n of names) {
    const st = fs.statSync(join(INBOX(), n));
    assert.equal(st.mode & 0o777, 0o644);
    assert.equal(st.nlink, 1);
  }
  assert.equal(fs.readFileSync(join(INBOX(), names[0]), 'utf8'), JSON.stringify({ id: W.r.open.id }));
  assert.equal(readInbox(), `[('deny', '${W.r.open.id}', [('id', '${W.r.open.id}')]), ('prepare', '${W.r.expired.id}', [('id', '${W.r.expired.id}')])]`);
  assert.deepEqual(inbox(), []);
});
test('I2 written as .tmp-<16hex> (0644, whole), then renamed onto the name', async () => {
  const logf = join(T, 'renames.log');
  const wrap = k.put(T, 'wrap.py', `import importlib.util as u, os, sys, json
real = os.rename
def rename(a, b):
    st = os.lstat(a)
    with open(${JSON.stringify(logf)}, 'a') as f:
        f.write(json.dumps([os.path.basename(a), os.path.basename(b), os.path.dirname(a) == os.path.dirname(b), st.st_mode & 0o777, open(a, 'rb').read().decode()]) + '\\n')
    return real(a, b)
os.rename = rename
s = u.spec_from_file_location('cp', ${JSON.stringify(k.PUSH)}); m = u.module_from_spec(s); s.loader.exec_module(m)
m.main(sys.argv[1:])
`);
  const w = world(T);
  const { s, p } = await serve(w.root, 'listen', wrap);
  try {
    const res = await k.request(p, { path: `/api/deny/${w.r.open.id}`, body: { id: w.r.open.id } });
    assert.equal(res.status, 202);
  } finally { await s.stop(); }
  const [tmp, name, same, mode, text] = JSON.parse(fs.readFileSync(logf, 'utf8').trim());
  assert.match(tmp, new RegExp(`^\\.tmp-${ID16}$`));
  assert.match(name, new RegExp(`^deny-${w.r.open.id}-${ID16}\\.json$`));
  assert.deepEqual([same, mode, text], [true, 0o644, JSON.stringify({ id: w.r.open.id })]);
  assert.deepEqual(fs.readdirSync(join(w.root, 'var/lib/claude-push-inbox')), [name]);
});
test('I3 approve end to end: app.js builds the options and the message, the page writes it, the tick reads it, the verifier says ok', async () => {
  const PG = page();
  const r = W.view.requests.find((x) => x.id === W.r.open2.id);
  const opts = PG.options(W.view, r).publicKey;
  // the software authenticator signs the challenge the browser was handed, and answers as a browser does
  const a = k.assertion(W.key, W.r.open2, { chal: Buffer.from(opts.challenge) });
  const ab = (s) => { const b = Buffer.from(s, 'base64url'); return b.buffer.slice(b.byteOffset, b.byteOffset + b.length); };
  const cred = { rawId: ab(a.credential), response: { clientDataJSON: ab(a.clientDataJSON), authenticatorData: ab(a.authenticatorData), signature: ab(a.signature) } };
  const msg = PG.message(r.id, cred);
  assert.deepEqual(Object.keys(msg), ['id', 'credential', 'clientDataJSON', 'authenticatorData', 'signature']);
  assert.deepEqual({ ...msg }, a);
  const res = await post('approve', r.id, msg);
  assert.deepEqual([res.status, JSON.parse(res.body)], [202, { ok: true }]);
  const [name] = inbox();
  assert.match(name, new RegExp(`^assert-${r.id}-${ID16}\\.json$`));
  assert.equal(fs.statSync(join(INBOX(), name)).mode & 0o777, 0o644);
  const sent = fs.readFileSync(join(INBOX(), name), 'utf8');
  assert.equal(sent, JSON.stringify(msg));
  assert.match(readInbox(), new RegExp(`^\\[\\('assert', '${r.id}', `));
  assert.equal(k.verify(W.root, JSON.parse(sent)).out, 'ok');
});

// --- J: app.js (run in this realm, no document: it exports its pure part as PushPage) ---
let PG_;
function page() {
  if (!PG_) { vm.runInThisContext(fs.readFileSync(join(PAGE, 'app.js'), 'utf8'), { filename: 'app.js' }); PG_ = globalThis.PushPage; }
  return PG_;
}
test('J1 options are plan 1.7 step 1 exactly: the view\'s challenge bytes, RP ID and key ids; UV required; 120 s', () => {
  const PG = page();
  const r = W.view.requests.find((x) => x.id === W.r.open.id);
  const o = PG.options(W.view, r);
  assert.deepEqual(Object.keys(o), ['publicKey']);
  const pk = o.publicKey;
  assert.deepEqual(Object.keys(pk).sort(), ['allowCredentials', 'challenge', 'rpId', 'timeout', 'userVerification']);
  assert.ok(pk.challenge instanceof Uint8Array);
  assert.deepEqual(Buffer.from(pk.challenge), k.challengeOf(W.r.open)); // the box's challenge, checked independently
  assert.equal(pk.rpId, k.RP);
  assert.equal(pk.userVerification, 'required');
  assert.equal(pk.timeout, 120000);
  assert.deepEqual(pk.allowCredentials.map((c) => [c.type, Buffer.from(c.id).toString('base64url'), Object.keys(c).length]), [['public-key', W.key.id, 2]]);
});
test('J2 base64url both ways, every length mod 3, the URL-safe characters', () => {
  const PG = page();
  for (let n = 0; n < 40; n++) {
    const b = Buffer.from(Array.from({ length: n }, (_, i) => (i * 97 + n * 31 + 251) & 255));
    assert.equal(PG.enc(new Uint8Array(b)), b.toString('base64url'));
    assert.equal(PG.enc(b.buffer.slice(b.byteOffset, b.byteOffset + n)), b.toString('base64url'));
    assert.deepEqual(Buffer.from(PG.dec(b.toString('base64url'))), b);
  }
  assert.equal(PG.enc(new Uint8Array([0xfb, 0xff, 0xbf])), '-_-_');
  assert.equal(PG.enc(new Uint8Array([1, 2, 3, 4]).subarray(1, 3)), 'AgM');
});
test('J3 the small helpers: countdown, size, age', () => {
  const PG = page();
  assert.deepEqual([PG.clock(605), PG.clock(59.9), PG.clock(0), PG.clock(-5)], ['10:05', '0:59', '0:00', '0:00']);
  assert.deepEqual([PG.size(10), PG.size(2048), PG.size(3 << 20)], ['10 B', '2.0 KB', '3.0 MB']);
  assert.deepEqual([PG.ago(10), PG.ago(600), PG.ago(7200), PG.ago(200000)], ['just now', '10 min ago', '2 h ago', '2 d ago']);
});
test('J4 the static files hold no inline code or style and no HTML sink (the CSP and Trusted Types refuse them)', () => {
  for (const [page, script] of [['index.html', 'app.js'], ['enroll.html', 'enroll.js']]) { // the approval page; enrollment's (chunk 5)
    const html = fs.readFileSync(join(PAGE, page), 'utf8');
    const js = fs.readFileSync(join(PAGE, script), 'utf8');
    assert.deepEqual(html.match(/<script\b[^>]*>/g), [`<script src="/${script}">`]);
    assert.deepEqual(html.match(/<link\b[^>]*>/g), ['<link rel="stylesheet" href="/style.css">']);
    assert.doesNotMatch(html, /\son[a-z]+=|\sstyle=|<style|javascript:|https?:\/\//i);
    assert.doesNotMatch(js, /innerHTML|outerHTML|insertAdjacentHTML|document\.write|\beval\(|new Function|setTimeout\("|https?:\/\//);
  }
  assert.doesNotMatch(fs.readFileSync(join(PAGE, 'style.css'), 'utf8'), /@import|url\(/);
  assert.deepEqual(fs.readdirSync(PAGE).sort(), ['app.js', 'enroll.html', 'enroll.js', 'index.html', 'style.css']);
});
test('J5 the box\'s codes have plain words; the full hash in groups of 10; every id the scripts look up is in their page', () => {
  const PG = page();
  const W = PG.WHY;
  assert.equal(W['denied on the page'], 'You denied it');
  for (const c of ['bad-slug', 'clock-back', 'enroll-port-taken', 'enroll-port-ours', 'enroll-port-ours-funnel', 'expired', 'not-ff', 'private-content', 'too-much-text', 'trust-path']) {
    assert.ok(typeof W[c] === 'string' && W[c].length > 8 && !W[c].includes(c), c);
  }
  const h = 'a'.repeat(10) + 'b'.repeat(10) + 'c'.repeat(10) + 'd'.repeat(10);
  assert.deepEqual(PG.hash(h), ['a'.repeat(10), 'b'.repeat(10), 'c'.repeat(10), 'd'.repeat(10)]);
  assert.equal(PG.hash(h + 'e'.repeat(24)).join(''), h + 'e'.repeat(24)); // sha256 commits: 64, last group 4
  assert.deepEqual(PG.hash(''), []);
  for (const [html, js] of [['index.html', 'app.js'], ['enroll.html', 'enroll.js']]) {
    const ids = new Set([...fs.readFileSync(join(PAGE, html), 'utf8').matchAll(/\sid="([^"]+)"/g)].map((m) => m[1]));
    const src = fs.readFileSync(join(PAGE, js), 'utf8');
    const used = [...src.matchAll(/\$\("([^"]+)"\)/g)].map((m) => m[1]);
    if (js === 'enroll.js') used.push(...JSON.parse(src.match(/const KINDS = (\[[^\]]*\])/)[1]));
    assert.ok(used.length > 3, js);
    for (const id of used) assert.ok(ids.has(id), `${js} looks up #${id}, not in ${html}`);
  }
});
test('J6 round-2 wording and order: soonest expiry first, the heading, the base, the commit count lines, the help in a fixed spot', () => {
  const PG = page();
  const r = (id, expires, created, state = 'open') => ({ id, expires, created, state });
  const reqs = [r('a', 900, 300), r('b', 400, 200), r('x', 100, 50, 'pushed'), r('c', 400, 100), r('e', 400, 100), r('d', 400, 100)];
  assert.deepEqual(PG.order(reqs).map((x) => x.id), ['c', 'd', 'e', 'b', 'a']); // expiry, then creation, then id; closed ones out
  assert.deepEqual(PG.order([]), []);
  assert.equal(reqs[0].id, 'a'); // the view's array is not reordered in place
  assert.deepEqual([PG.heading(0), PG.heading(1), PG.heading(2)], ['Waiting', '1 waiting', '2 waiting']);
  assert.equal(PG.base('none'), 'new branch on GitHub');
  assert.equal(PG.base('c0ffee12ab34' + 'f'.repeat(28)), "GitHub's branch is now at c0ffee12ab34");
  assert.equal(PG.shown(12, 20), 'The text of 12 of 20 commits is shown (the box keeps up to 200 KB). Approve pushes all 20.');
  assert.equal(PG.shown(0, 1), 'The text of 0 of 1 commits is shown (the box keeps up to 200 KB). Approve pushes all 1.');
  for (const [n, c] of [[3, 3], [3, undefined], [3, null], [3, 'x'], [0, 0]]) assert.equal(PG.shown(n, c), null, `${n} of ${c}`); // all shown, or unknown: no line
  assert.deepEqual([PG.scroll(3, 3), PG.scroll(1, 1), PG.scroll(12, 20)], ['Scroll to read all 3 commits', 'Scroll to read all 1 commit', 'Scroll to read all 12 shown']);
  assert.equal(PG.WHY['clock-back'], "the box's clock went back; the session must ask again");
  const js = fs.readFileSync(join(PAGE, 'app.js'), 'utf8');
  assert.match(js, /row\("Last commit"/);
  assert.doesNotMatch(js, /`updates \$\{/);
  // the help link sits under Recent, outside the scrolling list of cards, so it stays in view at full HD
  const html = fs.readFileSync(join(PAGE, 'index.html'), 'utf8');
  const side = html.slice(html.indexOf('<div class="side">'), html.indexOf('</main>'));
  assert.ok(html.indexOf('<div class="side">') > html.indexOf('</section>'), 'the side column comes after the open column');
  assert.ok(side.indexOf('class="panel recent"') >= 0 && side.indexOf('<details class="x how">') > side.indexOf('</section>'));
  assert.equal(html.match(/<details class="x how">/g).length, 1);
  const css = fs.readFileSync(join(PAGE, 'style.css'), 'utf8');
  const phone = css.slice(css.indexOf('@container app (max-width: 699px)'), css.indexOf('@container app (min-width: 1440px)'));
  assert.match(phone, /\.link\.deny \{[^}]*min-width: 44px;[^}]*height: 44px;/); // Deny's tap target on phone
});
