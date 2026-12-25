// W99 chunk 5 (plan: .agent-runs/2026-12-14-w99-passkey-push/plan.md, 1.9.1 enrollment, 1.9.5 keys, R7, R8):
// `claude-push enroll` end to end on a test root (the Serve mapping through its test double, serve.log), its window's
// refusals, list and revoke, enroll.js's pure part, `keys [--check]` with a fake runuser and ssh, vm-push-keycheck
// with a fake sudo and ssh, and `claude-vm push-keys-check`. E-M1 and E-M2 run a check on a mutated copy.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import crypto from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import * as k from './claude-vm-pushgate-kit.mjs';

const T = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), 'pushgate-enroll-')));
const PROCS = [];
after(async () => {
  for (const e of PROCS) if (e.proc.exitCode === null && e.proc.signalCode === null) await e.stop('SIGKILL');
  fs.rmSync(T, { recursive: true, force: true });
});
const CSP = "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'; require-trusted-types-for 'script'";
const J = (res) => JSON.parse(res.body);
const post = (port, path, body, o = {}) => k.ereq(port, { method: 'POST', path, body, ...o });
const serveLog = (root) => (fs.existsSync(join(root, 'serve.log')) ? fs.readFileSync(join(root, 'serve.log'), 'utf8') : '');
const creds = (root) => fs.readFileSync(join(root, k.credsPath), 'utf8');
const unb = (s) => Buffer.from(s, 'base64url');

// A window on a fresh root: { root, e (startEnroll's), port, code }. prep(root) runs before it starts.
async function open(keys = [], { label = 'phone', prep, file } = {}) {
  const root = k.enrollRoot(T, keys);
  if (prep) prep(root);
  const e = k.startEnroll(root, label, file);
  PROCS.push(e);
  return { root, e, port: await e.port, code: await e.code };
}
// The window's end: exit code, and the mapping made once and removed once (plan 1.9.1: removed on every exit).
async function ended(s, rc) {
  assert.equal(await s.e.exited, rc, s.e.out() + s.e.err());
  assert.equal(serveLog(s.root), `map 9444 ${s.port}\nunmap 9444\n`);
}
// Code, create and its finish: { r1 (the options answer), r2 (the finish answer) }. o: attest's options.
async function toFinish(s, key, o = {}) {
  const r1 = J(await post(s.port, '/options', { code: s.code }));
  const r2 = await post(s.port, '/finish', k.attest(key, unb(r1.publicKey.challenge), r1.token, o));
  return { r1, r2 };
}
// The whole page side of a good enroll: the proof's answer. po: proof's options.
async function toProof(s, key, po = {}) {
  const { r1, r2 } = await toFinish(s, key);
  assert.equal(r2.status, 200, r2.body);
  return post(s.port, '/prove', k.proof(key, unb(J(r2).challenge), r1.token, po));
}
// A refusal closes the window: its status and code, the plain words with "Nothing was added", exit 1, mapping removed.
async function closes(s, res, status, code) {
  assert.equal(res.status, status, res.body);
  assert.equal(J(res).error, code);
  assert.match(J(res).message, /Nothing was added; this window is closed\. Start a new one on the box/);
  await ended(s, 1);
  assert.match(s.e.err(), /closed: .*Nothing was added\./);
  return J(res).message;
}
const waitFor = async (f) => { for (let i = 0; i < 300 && !f(); i++) await new Promise((r) => setTimeout(r, 20)); assert.ok(f()); };

// ---- the window (1.9.1 a-d) ----

test('E1 a good enroll: shown in plain words, asked y/N, then appended atomically (0644, old entries kept)', async () => {
  const old = k.newKey('yubikey-1', { be: false, bs: false });
  const s = await open([old], { label: 'phone 2' });
  const before = fs.statSync(join(s.root, k.credsPath)).ino;
  const key = k.newKey();
  const res = await toProof(s, key);
  assert.equal(res.status, 200, res.body);
  assert.deepEqual(J(res), { ok: true });
  await waitFor(() => /\[y\/N\]/.test(s.e.out()));
  assert.equal(serveLog(s.root), `map 9444 ${s.port}\nunmap 9444\n`, 'unmapped before the question');
  const out = s.e.out();
  assert.match(out, /label: +phone 2/);
  assert.match(out, new RegExp(`id: +${key.id.slice(0, 12)}\\.\\.\\.`));
  assert.match(out, /AAGUID: +0{32} \(all zeros: the authenticator does not say its model\)/);
  assert.match(out, /kind: +synced passkey \(backed up; it can be on your other devices\)/);
  s.e.answer('y\n');
  await ended(s, 0);
  const j = JSON.parse(creds(s.root));
  assert.equal(j.v, 1);
  assert.deepEqual(j.keys[0], old.entry);
  assert.equal(j.keys.length, 2);
  const n = j.keys[1];
  assert.deepEqual(Object.keys(n), ['id', 'label', 'spki', 'aaguid', 'be', 'bs', 'added', 'revoked']);
  assert.deepEqual({ ...n, added: 'x' }, { id: key.id, label: 'phone 2', spki: key.entry.spki, aaguid: '0'.repeat(32), be: true, bs: true, added: 'x', revoked: null });
  assert.match(n.added, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/);
  const st = fs.statSync(join(s.root, k.credsPath));
  assert.equal(st.mode & 0o777, 0o644);
  assert.notEqual(st.ino, before, 'a new file renamed into place');
  assert.deepEqual(fs.readdirSync(join(s.root, 'etc/selfhost-box/claude-push')).filter((f) => !/^(rp|origins|targets|cap|enroll-origin|enroll-port|credentials\.json)$/.test(f)), []);
  assert.deepEqual(fs.readdirSync(join(s.root, 'run')).filter((f) => f.startsWith('claude-push-enroll-')), [], 'its temp folder removed');
  assert.match(s.e.out(), /added: phone 2/);
});

test('E2 the options: the box\'s creation options (ES256, UV required, attestation none, the enrolled keys excluded)', async () => {
  const a = k.newKey('a'), b = k.newKey('b', { revoked: '2026-12-14T00:00:00Z' });
  const s = await open([a, b], { label: 'yubikey-2' });
  const res = await post(s.port, '/options', { code: s.code });
  assert.equal(res.status, 200);
  const o = J(res);
  assert.match(o.token, /^[0-9a-f]{32}$/);
  const p = o.publicKey;
  assert.deepEqual(p.rp, { id: k.RP, name: 'claude-push' });
  assert.equal(unb(p.user.id).length, 16);
  assert.equal(p.user.name, 'yubikey-2');
  assert.equal(unb(p.challenge).length, 32);
  assert.deepEqual(p.pubKeyCredParams, [{ type: 'public-key', alg: -7 }]);
  assert.equal(p.attestation, 'none');
  assert.deepEqual(p.authenticatorSelection, { userVerification: 'required', residentKey: 'discouraged' });
  assert.deepEqual(p.excludeCredentials.map((c) => c.id), [a.id, b.id].sort());
  await s.e.stop();
  await ended(s, 1);
});

test('E3 a wrong code closes the window', async () => {
  const s = await open();
  const bad = s.code === '00000000' ? '00000001' : '00000000';
  assert.equal(await closes(s, await post(s.port, '/options', { code: bad }), 403, 'bad-code'), 'Wrong code. Nothing was added; this window is closed. Start a new one on the box: sudo claude-push enroll <label>.');
  assert.match(s.e.out(), /refused \/options: bad-code/);
});

test('E4 a code with another key in the body, or as a number, closes', async () => {
  for (const body of [{ code: 'x', extra: 1 }, { code: 12345678 }]) {
    const s = await open();
    if (typeof body.code === 'string') body.code = s.code;
    await closes(s, await post(s.port, '/options', body), 403, 'bad-code');
  }
});

test('E5 a second options request closes the window, and the first token is dead with it', async () => {
  const s = await open();
  assert.equal((await post(s.port, '/options', { code: s.code })).status, 200);
  await closes(s, await post(s.port, '/options', { code: s.code }), 409, 'used');
  await assert.rejects(post(s.port, '/finish', {}), 'the listener is gone');
});

test('E6 finish without the token, with another token, or before the code, closes', async () => {
  const key = k.newKey();
  for (const tok of [undefined, 'f'.repeat(32), 'before']) {
    const s = await open();
    if (tok === 'before') { await closes(s, await post(s.port, '/finish', k.attest(key, Buffer.alloc(32), 'x')), 409, 'out-of-order'); continue; }
    const r1 = J(await post(s.port, '/options', { code: s.code }));
    const body = k.attest(key, unb(r1.publicKey.challenge), tok);
    if (tok === undefined) delete body.token;
    await closes(s, await post(s.port, '/finish', body), 403, 'bad-token');
  }
});

test('E7 prove before finish closes; a finish body with a key missing or added closes', async () => {
  let s = await open();
  const r1 = J(await post(s.port, '/options', { code: s.code }));
  await closes(s, await post(s.port, '/prove', { token: r1.token, assertion: {} }), 409, 'out-of-order');
  for (const f of [(b) => { delete b.publicKey; }, (b) => { b.extra = 1; }]) {
    s = await open();
    const o = J(await post(s.port, '/options', { code: s.code }));
    const body = k.attest(k.newKey(), unb(o.publicKey.challenge), o.token);
    f(body);
    await closes(s, await post(s.port, '/finish', body), 400, 'bad-message');
  }
});

// Each refused finish (1.9.1 c, R7): o is attest's options; the window closes with that code.
const other = k.newKey();
const FINISH = [
  ['another challenge (the first window\'s)', { chal: crypto.randomBytes(32) }, 'bad-challenge'],
  ['type webauthn.get', { type: 'webauthn.get' }, 'bad-type'],
  ['the approval origin', { origin: k.ORIGIN }, 'bad-origin'],
  ['crossOrigin true', { cdExtra: { crossOrigin: true } }, 'cross-origin'],
  ['a topOrigin', { cdExtra: { topOrigin: 'https://evil.example' } }, 'cross-origin'],
  ['another RP ID hash', { rp: 'evil.example' }, 'bad-rp'],
  ['no UP', { flags: k.UV | k.AT }, 'no-up'],
  ['no UV', { flags: k.UP | k.AT | k.BE }, 'no-uv'],
  ['no AT', { flags: k.UP | k.UV }, 'no-at'],
  ['BS without BE', { flags: k.UP | k.UV | k.AT | k.BS }, 'bad-authdata'],
  ['alg -257', { alg: -257 }, 'bad-alg'],
  ['an SPKI of 90 bytes', { spki: (key) => unb(key.entry.spki).subarray(0, 90) }, 'bad-key'],
  ['a P-384 SPKI', { spki: () => crypto.generateKeyPairSync('ec', { namedCurve: 'P-384' }).publicKey.export({ type: 'spki', format: 'der' }) }, 'bad-key'],
  ['a compressed point', { spki: (key) => { const b = Buffer.from(unb(key.entry.spki)); b[26] = 3; return b; } }, 'bad-key'],
  ['another id in authData', { idInAd: crypto.randomBytes(16) }, 'id-mismatch'],
  ['rawId another key\'s', { rawId: other.id }, 'id-mismatch'],
];
for (const [name, o, code] of FINISH) {
  test(`E8 finish refused: ${name} (${code}) closes, said in plain words`, async () => {
    const s = await open();
    const key = k.newKey();
    const r1 = J(await post(s.port, '/options', { code: s.code }));
    const ao = { ...o, spki: typeof o.spki === 'function' ? o.spki(key) : o.spki };
    const msg = await closes(s, await post(s.port, '/finish', k.attest(key, ao.chal ?? unb(r1.publicKey.challenge), r1.token, ao)), 403, code);
    assert.doesNotMatch(msg, /^Refused \(/, 'a plain sentence, not the bare code');
    assert.doesNotMatch(msg, /reset/i);
    if (code === 'no-uv') assert.match(msg, /^UV not given: .*A YubiKey needs a FIDO2 PIN for this\./);
    assert.equal(creds(s.root), JSON.stringify({ v: 1, keys: [] }));
  });
}

test('E9 a passkey already enrolled, revoked ones included, is refused', async () => {
  for (const over of [{}, { revoked: '2026-12-14T00:00:00Z' }]) {
    const key = k.newKey('phone', over);
    const s = await open([key]);
    const { r2 } = await toFinish(s, key);
    await closes(s, r2, 403, 'already-enrolled');
  }
});

test('E10 the proof: signed by another key, by the new key over another challenge, or naming another credential, refuses', async () => {
  for (const [po, code, wrap] of [[{ signer: k.newKey() }, 'bad-signature'], [{ chal: crypto.randomBytes(32) }, 'bad-challenge'],
    [{ origin: k.ORIGIN }, 'bad-origin'], [{ flags: k.UP }, 'no-uv'], [{}, 'other-key', (b) => { b.assertion.credential = other.id; }],
    [{}, 'bad-message', (b) => { b.assertion.id = 'x'; }]]) {
    const s = await open();
    const key = k.newKey();
    const { r1, r2 } = await toFinish(s, key);
    const body = k.proof(key, unb(J(r2).challenge), r1.token, po);
    if (wrap) wrap(body);
    await closes(s, await post(s.port, '/prove', body), code === 'bad-message' ? 400 : 403, code);
    assert.equal(creds(s.root), JSON.stringify({ v: 1, keys: [] }));
  }
});

test('E11 the owner says no (or nothing): nothing is added, exit 1', async () => {
  for (const ans of ['n\n', '', 'yess\n']) {
    const s = await open([k.newKey('a')]);
    const before = creds(s.root);
    assert.equal((await toProof(s, k.newKey())).status, 200);
    await waitFor(() => /\[y\/N\]/.test(s.e.out()));
    s.e.answer(ans);
    await ended(s, 1);
    assert.match(s.e.err(), /not added\./);
    assert.equal(creds(s.root), before);
  }
});

test('E12 the mapping is removed on a timeout, on SIGTERM, SIGINT and SIGHUP, and after a failed map', async () => {
  let s = await open([], { prep: (r) => k.put(r, 'enroll-window', '1\n') });
  await ended(s, 1);
  assert.match(s.e.err(), /closed: the window ran out\. Nothing was added\./);
  for (const sig of ['SIGTERM', 'SIGINT', 'SIGHUP']) {
    s = await open();
    await s.e.stop(sig);
    await ended(s, 1);
    assert.match(s.e.err(), new RegExp(`stopped \\(${sig}\\)`));
  }
  // a signal while the owner is asked: no, and the mapping is already gone
  s = await open();
  assert.equal((await toProof(s, k.newKey())).status, 200);
  await waitFor(() => /\[y\/N\]/.test(s.e.out()));
  await s.e.stop('SIGTERM');
  await ended(s, 1);
  assert.equal(creds(s.root), JSON.stringify({ v: 1, keys: [] }));
  // the map half made: removed too
  const root = k.enrollRoot(T);
  k.put(root, 'serve-fail-map', '');
  const e = k.startEnroll(root);
  PROCS.push(e);
  const port = await e.port;
  assert.equal(await e.exited, 1);
  assert.equal(serveLog(root), `map 9444 ${port}\nunmap 9444\n`);
  assert.doesNotMatch(e.out(), /Code:/, 'no code shown without a mapping');
});

test('E13 Serve refused: nothing mapped, so nothing to remove; an unmap failure is said loudly, exit 1', async () => {
  let root = k.enrollRoot(T);
  k.put(root, 'serve-refuse', '');
  let r = k.py(['--test-root', root, 'enroll', 'phone']);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /nothing was mapped/);
  assert.equal(serveLog(root), '');
  const s = await open([], { prep: (x) => k.put(x, 'serve-fail-unmap', '') });
  assert.equal((await toProof(s, k.newKey())).status, 200);
  assert.equal(await s.e.exited, 1);
  assert.match(s.e.err(), /THE ENROLL MAPPING MAY STILL BE ON: removing https port 9444 failed .*Run: sudo tailscale serve --https=9444 off/);
  assert.doesNotMatch(s.e.out(), /\[y\/N\]/, 'not asked: nothing is added while the mapping may be on');
  assert.equal(creds(s.root), JSON.stringify({ v: 1, keys: [] }));
});

test('E14 refused before any mapping: a bad label, a garbled credentials file, the config, a second enroll', async () => {
  const no = (root, args, re, rc = 2) => {
    const r = k.py(['--test-root', root, ...args]);
    assert.equal(r.status, rc, r.stderr);
    assert.match(r.stderr, re);
    assert.equal(serveLog(root), '');
  };
  for (const l of ['', ' a', '-a', 'a/b', 'x'.repeat(65), 'a\u00e9']) no(k.enrollRoot(T), ['enroll', l], /a label is 1 to 64/);
  for (const c of ['{"v":1,"keys":[{"id":["x"]}]}', '{"v":1}', 'not json', '{"v":1,"keys":[],"v":1}']) {
    const root = k.enrollRoot(T);
    k.put(root, k.credsPath, c);
    no(root, ['enroll', 'phone'], /is not a credentials file/);
    assert.equal(creds(root), c, 'left as it was');
  }
  const cfg = [['enroll-origin', `${k.ORIGIN}\n`], ['enroll-origin', 'https://evil.example:9444\n'], ['enroll-origin', `https://box.${k.RP}\n`],
    ['enroll-origin', `https://box.${k.RP}:70000\n`], ['enroll-origin', `${k.EORIGIN}\n${k.EORIGIN}\n`], ['enroll-port', '70000\n'], ['enroll-port', 'x\n']];
  for (const [f, v] of cfg) {
    const root = k.enrollRoot(T);
    k.put(root, `etc/selfhost-box/claude-push/${f}`, v);
    no(root, ['enroll', 'phone'], /no enroll origin or port/);
  }
  const root = k.enrollRoot(T);
  fs.chmodSync(join(root, 'etc/selfhost-box/claude-push/enroll-origin'), 0o666);
  no(root, ['enroll', 'phone'], /no enroll origin or port/);
  const s = await open();
  const r = k.py(['--test-root', s.root, 'enroll', 'other']);
  assert.equal(r.status, 2);
  assert.match(r.stderr, /another enroll is running/);
  assert.equal(serveLog(s.root), `map 9444 ${s.port}\n`, 'the first window untouched');
  await s.e.stop();
  await ended(s, 1);
});

test('E14b every refusal code the window or the proof can give has plain words', () => {
  const src = fs.readFileSync(k.PUSH, 'utf8');
  const body = (name) => src.split(`\ndef ${name}(`)[1].split('\ndef ')[0];
  const codes = new Set();
  for (const f of ['check_create', 'verify_assertion']) for (const m of body(f).matchAll(/return '([a-z-]+)'/g)) codes.add(m[1]);
  for (const c of ['bad-signature', 'bad-code', 'used', 'bad-token', 'out-of-order', 'bad-host', 'bad-message', 'not-found', 'other-key',
    'length-required', 'too-big', 'not-json', 'closed']) codes.add(c);
  assert.ok(codes.size > 20);
  for (const c of codes) assert.doesNotMatch(k.pyfn(`m.enroll_words(${JSON.stringify(c)})`), /^'Refused \(/, c);
});

test('E15 live: enroll, list, revoke and keys run as root only', () => {
  for (const args of [['enroll', 'phone'], ['list'], ['revoke', 'abcdefgh'], ['keys'], ['keys', '--check']]) {
    const r = k.py(args);
    assert.equal(r.status, 2, args.join(' '));
    assert.match(r.stderr, /runs as root only \(sudo claude-push /);
  }
  assert.equal(k.py(['keys', '--now']).status, 2);
  assert.equal(k.py(['list', 'x']).status, 2);
});

// ---- the listener: what it answers ----

test('E16 GET: the enroll files only, with the page headers; a wrong Host or Origin refused, the window open', async () => {
  const s = await open();
  const page = join(k.HERE, 'claude-vm/claude-push-page');
  for (const [path, file, type] of [['/', 'enroll.html', /^text\/html/], ['/enroll.html', 'enroll.html', /^text\/html/],
    ['/enroll.js', 'enroll.js', /javascript/], ['/style.css', 'style.css', /^text\/css/], ['/?x=1', 'enroll.html', /^text\/html/]]) {
    const res = await k.ereq(s.port, { path });
    assert.equal(res.status, 200, path);
    assert.match(res.headers['content-type'], type);
    assert.equal(res.body, fs.readFileSync(join(page, file), 'latin1'));
    assert.equal(res.headers['content-security-policy'], CSP);
    assert.equal(res.headers['cache-control'], 'no-store');
    assert.equal(res.headers['x-content-type-options'], 'nosniff');
    assert.equal(res.headers['x-frame-options'], 'DENY');
    assert.equal(res.headers.connection, 'close');
  }
  for (const [o, st] of [[{ path: '/app.js' }, 404], [{ path: '/index.html' }, 404], [{ path: '/api/view' }, 404], [{ host: k.HOST }, 421],
    [{ host: null }, 421], [{ host: `${k.EHOST}.evil.example` }, 421], [{ origin: k.ORIGIN }, 403], [{ headers: [`Host: ${k.EHOST}`] }, 421]]) {
    const res = await k.ereq(s.port, o);
    assert.equal(res.status, st, JSON.stringify(o));
    assert.equal(res.headers['content-security-policy'], CSP);
  }
  // still open: the code works
  assert.equal((await post(s.port, '/options', { code: s.code })).status, 200);
  await s.e.stop();
  await ended(s, 1);
});

test('E17 POST: a wrong Host or Origin, no Origin, a cross-site fetch, another path or a bad body closes the window', async () => {
  const CASES = [[{ host: k.HOST }, 421, 'bad-host'], [{ origin: k.ORIGIN }, 403, 'bad-origin'], [{ origin: null }, 403, 'bad-origin'],
    [{ headers: ['Sec-Fetch-Site: cross-site'] }, 403, 'bad-origin'], [{ path: '/approve' }, 404, 'not-found'],
    [{ body: '[1]' }, 400, 'bad-message'], [{ body: '{"code":"1","code":"1"}' }, 400, 'bad-message']];
  for (const [o, st, code] of CASES) {
    const s = await open();
    await closes(s, await post(s.port, o.path ?? '/options', o.body ?? { code: s.code }, o), st, code);
  }
});

// ---- list and revoke (plan 1.5: append-only, revoke marks) ----

test('E18 list shows each key; revoke marks one and keeps every entry; a short, ambiguous or unknown prefix changes nothing', () => {
  const a = k.newKey('phone'), b = k.newKey('yubikey-1', { be: false, bs: false, aaguid: 'ee882879721c491397753dfcce97072a' });
  b.entry.id = b.id = `${a.id.slice(0, 9)}${a.id[9] === 'Z' ? 'Y' : 'Z'}${b.id.slice(10)}`;
  const root = k.makeRoot(T, [a, b]);
  const run = (...args) => k.py(['--test-root', root, ...args]);
  let r = run('list');
  assert.equal(r.status, 0);
  assert.match(r.stdout, new RegExp(`${a.id.slice(0, 12)}  phone  active  added 2026-12-14T00:00:00Z\n {4}synced passkey`));
  assert.match(r.stdout, /yubikey-1  active .*\n {4}device-bound \(lives only on this authenticator\); AAGUID ee882879721c491397753dfcce97072a \(its model\)/);
  const before = creds(root);
  for (const [arg, re, rc] of [[a.id.slice(0, 7), /first 8 or more/, 2], [a.id.slice(0, 9), /2 keys match/, 1], ['zzzzzzzzzz', /0 keys match/, 1], ['abc/defgh', /first 8 or more/, 2]]) {
    r = run('revoke', arg);
    assert.equal(r.status, rc, arg);
    assert.match(r.stderr, re);
    assert.equal(creds(root), before);
  }
  r = run('revoke', a.id.slice(0, 10));
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /revoked: phone .*its entry stays/);
  const j = JSON.parse(creds(root));
  assert.equal(j.keys.length, 2);
  assert.deepEqual({ ...j.keys[0], revoked: null }, a.entry);
  assert.match(j.keys[0].revoked, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/);
  assert.deepEqual(j.keys[1], b.entry);
  assert.equal(fs.statSync(join(root, k.credsPath)).mode & 0o777, 0o644);
  r = run('revoke', a.id);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /was revoked at/);
  r = run('revoke', b.id);
  assert.match(r.stdout, /No active passkey is left: every approval is refused/);
  assert.equal(JSON.parse(creds(root)).keys.length, 2);
  assert.match(run('list').stdout, /phone  revoked \d{4}-/);
  assert.match(k.py(['--test-root', k.makeRoot(T), 'list']).stdout, /No passkey is enrolled/);
  const g = k.makeRoot(T);
  k.put(g, k.credsPath, '{"v":1,"keys":[{"id":1}]}');
  assert.equal(k.py(['--test-root', g, 'list']).status, 1);
  assert.equal(k.py(['--test-root', g, 'revoke', 'abcdefgh']).status, 1);
  assert.equal(creds(g), '{"v":1,"keys":[{"id":1}]}');
});

// ---- enroll.js's pure part, and the whole flow through it with a software authenticator ----

vm.runInThisContext(fs.readFileSync(join(k.HERE, 'claude-vm/claude-push-page/enroll.js'), 'utf8'));
const P = globalThis.PushEnroll;
const ab = (s) => { const b = unb(s); return b.buffer.slice(b.byteOffset, b.byteOffset + b.length); };

test('E19 enroll.js: base64url both ways, the code rule, the options decoded, an old browser refused', () => {
  for (const n of [0, 1, 2, 3, 31, 32, 33]) {
    const b = crypto.randomBytes(n);
    assert.equal(P.enc(b), k.b64u(b));
    assert.deepEqual(Buffer.from(P.dec(k.b64u(b))), b);
    assert.equal(P.enc(new Uint8Array(b).buffer), k.b64u(b));
  }
  assert.ok(P.codeOk('01234567'));
  for (const c of ['1234567', '123456789', '1234567a', ' 12345678', '']) assert.ok(!P.codeOk(c), c);
  assert.throws(() => P.finishBody('t', { response: {} }), /old-browser/);
  // the two buttons: where the passkey goes, named for a computer as well as a phone (triage-2 fix 13)
  const html = fs.readFileSync(join(k.HERE, 'claude-vm/claude-push-page/enroll.html'), 'utf8');
  assert.deepEqual([...html.matchAll(/<button id="([^"]+)"[^>]*>([^<]+)</g)].map((m) => [m[1], m[2]]),
    [['platform', 'This device'], ['security-key', 'Security key']]);
  assert.throws(() => P.finishBody('t', { response: { getPublicKey: () => null, getAuthenticatorData: () => new ArrayBuffer(1) } }), /no-key/);
});

test('E20 the whole enroll through enroll.js (create, then get with the new key alone), then yes', async () => {
  const s = await open([k.newKey('a')]);
  const key = k.newKey();
  const o = J(await post(s.port, '/options', { code: s.code }));
  // the owner's pick (triage-1 fix 28) only adds where the browser looks; every field the box sent is kept as sent
  const box = o.publicKey;
  const kept = (co) => { for (const f of ['rp', 'pubKeyCredParams', 'attestation', 'timeout']) assert.deepEqual(co.publicKey[f], box[f], f); };
  const none = P.createOptions(o);
  kept(none);
  assert.deepEqual(none.publicKey.authenticatorSelection, box.authenticatorSelection);
  assert.equal(none.publicKey.hints, undefined);
  const phone = P.createOptions(o, 'platform');
  kept(phone);
  assert.deepEqual(phone.publicKey.authenticatorSelection, { ...box.authenticatorSelection, authenticatorAttachment: 'platform' });
  assert.equal(phone.publicKey.hints, undefined);
  const co = P.createOptions(o, 'security-key');
  kept(co);
  assert.deepEqual(co.publicKey.authenticatorSelection, { userVerification: 'required', residentKey: 'discouraged', authenticatorAttachment: 'cross-platform' });
  assert.deepEqual(co.publicKey.hints, ['security-key']);
  assert.deepEqual(box.authenticatorSelection, { userVerification: 'required', residentKey: 'discouraged' }); // the box's options untouched
  assert.equal(P.createOptions(o, 'other').publicKey.authenticatorSelection, box.authenticatorSelection);
  assert.ok(co.publicKey.challenge instanceof Uint8Array && co.publicKey.user.id instanceof Uint8Array);
  assert.equal(co.publicKey.excludeCredentials[0].id.length, 16);
  // the browser's credential: its bytes from the kit's authenticator, over the challenge the page decoded
  const a = k.attest(key, Buffer.from(co.publicKey.challenge), o.token);
  const cred = { rawId: ab(a.rawId), response: { clientDataJSON: ab(a.clientDataJSON), getAuthenticatorData: () => ab(a.authenticatorData),
    getPublicKey: () => ab(a.publicKey), getPublicKeyAlgorithm: () => -7 } };
  const fb = P.finishBody(o.token, cred);
  assert.deepEqual(fb, a);
  const f = J(await post(s.port, '/finish', fb));
  const go = P.proveOptions(f);
  assert.deepEqual(go.publicKey.allowCredentials.map((c) => k.b64u(c.id)), [key.id]);
  assert.equal(go.publicKey.userVerification, 'required');
  assert.equal(go.publicKey.rpId, k.RP);
  const g = k.proof(key, Buffer.from(go.publicKey.challenge), o.token).assertion;
  const pb = P.proveBody(o.token, { rawId: ab(g.credential), response: { clientDataJSON: ab(g.clientDataJSON),
    authenticatorData: ab(g.authenticatorData), signature: ab(g.signature) } });
  assert.deepEqual(pb, { token: o.token, assertion: g });
  assert.equal((await post(s.port, '/prove', pb)).status, 200);
  await waitFor(() => /\[y\/N\]/.test(s.e.out()));
  s.e.answer('yes\n');
  await ended(s, 0);
  assert.deepEqual(JSON.parse(creds(s.root)).keys.map((x) => x.id).slice(1), [key.id]);
});

// ---- mutations: each on a copy of claude-push.py; its anchor must occur exactly once, and its check must fail ----

const MUTATIONS = [
  ['E-M1 UV not required at enroll', async (file) => {
    const s = await open([], { file });
    const { r2 } = await toFinish(s, k.newKey(), { flags: k.UP | k.AT });
    await closes(s, r2, 403, 'no-uv');
  }, 'if not (fl & UV):', 'if False:'],
  ['E-M2 the proof not checked: another key\'s signature passes', async (file) => {
    const s = await open([], { file });
    await closes(s, await toProof(s, k.newKey(), { signer: k.newKey() }), 403, 'bad-signature');
  }, "code, _ = verify_assertion(a, s.c2, [s.origin], s.rp, b64u_dec(s.new['spki'], 91, 91), s.tmp)", 'code = None'],
];
for (const [name, check, anchor, replacement] of MUTATIONS) {
  test(name, async () => {
    const src = fs.readFileSync(k.PUSH, 'utf8');
    assert.equal(src.split(anchor).length, 2, `anchor occurs exactly once: ${anchor}`);
    await check(k.PUSH);
    const copy = join(fs.mkdtempSync(join(T, 'mut-')), 'claude-push.py');
    fs.writeFileSync(copy, src.replace(anchor, replacement));
    await assert.rejects(() => check(copy), `${name}: the check stayed green`);
  });
}

// ---- the pusher's GitHub keys (1.9.5) ----

// A test root for keys: repos.conf, and fakes under it: runuser (runs what follows --), mkdir and ssh-keygen (the
// real ones), ssh (per repo the answer in <root>/ssh-<repo>: adv, refuse or hang; its arguments in ssh.log).
const ADV = `00${'a'.repeat(2)}${'0123456789abcdef0123456789abcdef01234567'} refs/heads/main\0report-status delete-refs\n0000`;
function keysRoot(repos = 'example/saku private\nexample/tora public\n') {
  const root = k.makeRoot(T);
  k.put(root, 'repos.conf', repos);
  k.put(root, 'usr/sbin/runuser', '#!/bin/sh\nwhile [ "$1" != -- ]; do shift; done\nshift\nexec "$@"\n', 0o755);
  k.put(root, 'usr/bin/mkdir', '#!/bin/sh\nexec /usr/bin/mkdir "$@"\n', 0o755);
  k.put(root, 'usr/bin/ssh-keygen', '#!/bin/sh\nexec /usr/bin/ssh-keygen "$@"\n', 0o755);
  k.put(root, 'usr/bin/ssh', `#!/bin/bash
R=${JSON.stringify(root)}
printf '%s\\n' "$*" >>"$R/ssh.log"
last="\${!#}"; repo="\${last#*/}"; repo="\${repo%%.git*}"
case "$(cat "$R/ssh-$repo" 2>/dev/null)" in
  adv) printf '${ADV.replace(/\0/g, '\\0')}' ;;
  hang) sleep 100 ;;
  *) echo "ERROR: The key you are authenticating with has been marked as read only." >&2; exit 1 ;;
esac
`, 0o755);
  return root;
}
const keyFile = (root, repo) => join(root, 'var/lib/claude-push/keys', `gh-${repo}`);

test('K1 keys: one ed25519 key per repo made by claude-push (0600, in a 0700 folder), shown with where to add it; never made again', () => {
  const root = keysRoot();
  let r = k.py(['--test-root', root, 'keys']);
  assert.equal(r.status, 0, r.stderr);
  for (const [slug, repo] of [['example/saku', 'saku'], ['example/tora', 'tora']]) {
    const f = keyFile(root, repo);
    assert.equal(fs.statSync(f).mode & 0o777, 0o600);
    const pub = fs.readFileSync(`${f}.pub`, 'utf8');
    assert.match(pub, /^ssh-ed25519 \S+ claude-push write \S+\n$/);
    assert.ok(r.stdout.includes(`gh-${repo} (${slug}): made now\n  key:    ${pub.split(' ').slice(0, 2).join(' ')}\n  title:  claude-push write `));
    assert.ok(r.stdout.includes(`add at: https://github.com/${slug}/settings/keys/new\n  Allow write access: on`));
  }
  assert.equal(fs.statSync(join(root, 'var/lib/claude-push/keys')).mode & 0o777, 0o700);
  const before = fs.readFileSync(keyFile(root, 'saku'));
  r = k.py(['--test-root', root, 'keys']);
  assert.equal(r.status, 0);
  assert.match(r.stdout, /gh-saku \(example\/saku\): already there/);
  assert.deepEqual(fs.readFileSync(keyFile(root, 'saku')), before);
});

test('kumo-vm: the pusher\'s own list is the shipped repos.conf, both Kumo repos in it, a write key for each', () => {
  assert.equal(k.pyfn("[x for x in m.host_repos(type('B', (), dict(root='', trust=m.os.geteuid()))()) if 'kumo' in x[1]]"),
    "[('sp1aca9fa/kumo', 'kumo'), ('sp1aca9fa/kumo-private', 'kumo-private')]");
  const root = keysRoot('example/kumo private\nexample/kumo-private private kumo private\n');
  const p = k.py(['--test-root', root, 'keys']);
  assert.equal(p.status, 0, p.stderr);
  assert.deepEqual([...p.stdout.matchAll(/add at: (\S+)/g)].map((m) => m[1]), ['kumo', 'kumo-private'].map((r) => `https://github.com/example/${r}/settings/keys/new`));
});

test('K2 keys: a key file that is not the pusher\'s 0600 ed25519 key is a FAIL and left as it is', () => {
  const root = keysRoot('example/saku private\n');
  const f = keyFile(root, 'saku');
  fs.mkdirSync(join(root, 'var/lib/claude-push/keys'), { mode: 0o700 });
  fs.writeFileSync(f, 'old', { mode: 0o600 });
  fs.writeFileSync(`${f}.pub`, 'ssh-rsa AAAA x\n');
  let r = k.py(['--test-root', root, 'keys']);
  assert.equal(r.status, 1);
  assert.match(r.stdout, /gh-saku: FAIL: .* not an ed25519 public key \(nothing was changed\)/);
  assert.equal(fs.readFileSync(f, 'utf8'), 'old');
  fs.chmodSync(f, 0o644);
  r = k.py(['--test-root', root, 'keys']);
  assert.match(r.stdout, /gh-saku: FAIL: .* is not a 0600 file of claude-push/);
  for (const [rel, mode] of [['var/lib/claude-push', 0o755], ['var/lib/claude-push/keys', 0o750]]) {
    const x = keysRoot();
    fs.mkdirSync(join(x, 'var/lib/claude-push/keys'), { recursive: true, mode: 0o700 });
    fs.chmodSync(join(x, rel), mode);
    r = k.py(['--test-root', x, 'keys']);
    assert.equal(r.status, 2, rel);
    assert.match(r.stderr, /must be 0700 folders of claude-push/);
    assert.ok(!fs.existsSync(keyFile(x, 'saku')));
  }
  for (const bad of ['', '# only\n', 'example/a..b private\n', 'example/saku secret\n', 'example private\n']) {
    r = k.py(['--test-root', keysRoot(bad), 'keys']);
    assert.equal(r.status, 2, bad);
    assert.match(r.stderr, /refused: /);
  }
});

test('K3 keys --check: write allowed only on a ref advertisement; the probe pins GitHub\'s host key and sends nothing', () => {
  const root = keysRoot();
  k.put(root, 'ssh-saku', 'adv');
  k.put(root, 'ssh-tora', 'refuse');
  let r = k.py(['--test-root', root, 'keys', '--check']);
  assert.equal(r.status, 1);
  assert.match(r.stdout, /^gh-saku: write allowed$/m);
  assert.match(r.stdout, /^gh-tora: FAIL: no write: GitHub sent no ref advertisement \(ERROR: The key .*read only\.\); add the key with "Allow write access" on$/m);
  assert.match(r.stderr, /1 of 2 repos failed/);
  const log = fs.readFileSync(join(root, 'ssh.log'), 'utf8').trim().split('\n');
  assert.equal(log.length, 2);
  assert.ok(log[0].startsWith(`-F /dev/null -i ${keyFile(root, 'saku')} -o IdentitiesOnly=yes -o IdentityAgent=none -o StrictHostKeyChecking=yes -o UserKnownHostsFile=`));
  assert.ok(log[0].includes('-o GlobalKnownHostsFile=/dev/null -o HostKeyAlgorithms=ssh-ed25519 -o HostKeyAlias=github.com'));
  assert.ok(log[0].endsWith("-o BatchMode=yes -p 443 git@ssh.github.com git-receive-pack 'example/saku.git'"));
  assert.deepEqual(fs.readdirSync(join(root, 'run')).filter((f) => f.startsWith('claude-push-keys-')), [], 'its known_hosts folder removed');
  k.put(root, 'ssh-tora', 'adv');
  r = k.py(['--test-root', root, 'keys', '--check']);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.doesNotMatch(r.stdout, /key: /, '--check shows no key');
  // an advertisement not at the start, or a 40-hex without refs/, proves nothing
  k.put(root, 'usr/bin/ssh', `#!/bin/sh\nprintf 'hello\\n${ADV.replace(/\0/g, '\\0')}'\n`, 0o755);
  assert.equal(k.py(['--test-root', root, 'keys', '--check']).status, 1);
});

test('K4 keys --check: the known_hosts it pins is GitHub\'s key, the same as claude-vm-git.sh\'s', () => {
  const sh = fs.readFileSync(join(k.HERE, 'claude-vm/claude-vm-git.sh'), 'utf8').match(/^GH_HOSTKEY="([^"]+)"$/m);
  assert.ok(sh);
  assert.equal(k.pyfn('m.GH_HOSTKEY'), `'${sh[1]}'`);
  const root = keysRoot('example/saku private\n');
  k.put(root, 'usr/bin/ssh', '#!/bin/bash\nfor a; do case "$a" in UserKnownHostsFile=*) cat "${a#*=}" >"$(dirname "$0")/../../kh"; stat -c %a "${a#*=}" >>"$(dirname "$0")/../../kh";; esac; done\nexit 1\n', 0o755);
  k.py(['--test-root', root, 'keys', '--check']);
  assert.equal(fs.readFileSync(join(root, 'kh'), 'utf8'), `github.com ${sh[1]}\n644\n`);
});

test('K5 keys --check: an ssh that hangs is killed at the limit and is a FAIL', { timeout: 120000 }, () => {
  const root = keysRoot('example/saku private\n');
  k.put(root, 'ssh-saku', 'hang');
  const copy = join(fs.mkdtempSync(join(T, 'lim-')), 'claude-push.py');
  fs.writeFileSync(copy, fs.readFileSync(k.PUSH, 'utf8').replace('KEYS_LIMIT = 60\n', 'KEYS_LIMIT = 1\n'));
  const t0 = Date.now();
  const r = k.py(['--test-root', root, 'keys', '--check'], copy);
  assert.equal(r.status, 1);
  assert.match(r.stdout, /gh-saku: FAIL: no write: .*no answer within 1 s/);
  assert.ok(Date.now() - t0 < 20000);
});

// ---- the VM's deploy keys: vm-push-keycheck and claude-vm push-keys-check ----

const GUEST = join(k.HERE, 'claude-vm/guest');
// A guest root with repos.conf; fakes: id (0), sudo (runs the command after `-H`, /usr/bin/ssh swapped for the
// fake), ssh (per repo and service the answer in $FAKE/<repo>-<service>: adv, refuse, ok0 or none; args in $FAKE/log).
function guestRun(answers, repos = 'example/web public\nexample/saku private\nexample/tora private\n') {
  const G = fs.mkdtempSync(join(T, 'guest-'));
  const R = join(G, 'root'), BIN = join(G, 'bin'), FAKE = join(G, 'fake');
  for (const d of [R, BIN, FAKE, join(G, 'tmp')]) fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(join(R, '.guest-test-root'), '');
  k.put(R, 'etc/claude-vm/repos.conf', repos);
  for (const [n, v] of Object.entries(answers)) fs.writeFileSync(join(FAKE, n), v);
  k.put(G, 'bin/id', '#!/bin/sh\necho 0\n', 0o755);
  k.put(G, 'bin/sudo', `#!/bin/bash\nwhile [ "$1" != -H ]; do shift; done; shift\na=(); for x; do [ "$x" = /usr/bin/ssh ] && x=${JSON.stringify(join(BIN, 'ssh'))}; a+=("$x"); done\nexec "\${a[@]}"\n`, 0o755);
  k.put(G, 'bin/ssh', `#!/bin/bash
F=${JSON.stringify(FAKE)}
printf '%s\\n' "$*" >>"$F/log"
svc="\${!#}"; svc="\${svc%% *}"; host="\${@: -2:1}"; repo="\${host#gh-}"
case "$(cat "$F/$repo-$svc" 2>/dev/null)" in
  adv) printf '${ADV.replace(/\0/g, '\\0')}' ;;
  ok0) exit 0 ;;
  refuse) echo "ERROR: The key you are authenticating with has been marked as read only." >&2; exit 1 ;;
  *) echo "Permission denied (publickey)." >&2; exit 255 ;;
esac
`, 0o755);
  const r = spawnSync('bash', [join(GUEST, 'vm-push-keycheck.sh')], { encoding: 'utf8', timeout: 60000,
    env: { PATH: `${BIN}:/usr/bin:/bin`, GUEST_ROOT: R, TMPDIR: join(G, 'tmp'), LC_ALL: 'C' } });
  const log = fs.existsSync(join(FAKE, 'log')) ? fs.readFileSync(join(FAKE, 'log'), 'utf8') : '';
  return { ...r, log };
}

test('G1 vm-push-keycheck: each private repo\'s key reads and is refused a push; public repos not probed', { timeout: 60000 }, () => {
  const r = guestRun({ 'saku-git-upload-pack': 'adv', 'saku-git-receive-pack': 'refuse', 'tora-git-upload-pack': 'adv', 'tora-git-receive-pack': 'refuse' });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.equal(r.stdout, 'vm deploy-saku: refused\nvm deploy-tora: refused\npush-keys-check: all 2 deploy keys refused a push (good)\n');
  assert.equal(r.log, "-F /home/claude/.ssh/config gh-saku git-upload-pack 'example/saku.git'\n-F /home/claude/.ssh/config gh-saku git-receive-pack 'example/saku.git'\n" +
    "-F /home/claude/.ssh/config gh-tora git-upload-pack 'example/tora.git'\n-F /home/claude/.ssh/config gh-tora git-receive-pack 'example/tora.git'\n");
});

test('G2 vm-push-keycheck: write allowed, a key that cannot read, and a push probe that exits 0 are each a FAIL', { timeout: 60000 }, () => {
  const r = guestRun({ 'saku-git-upload-pack': 'adv', 'saku-git-receive-pack': 'adv', 'tora-git-upload-pack': 'none' });
  assert.equal(r.status, 1);
  assert.match(r.stdout, /^vm deploy-saku: FAIL: write allowed: untick 'Allow write access' for claude-vm saku on GitHub$/m);
  assert.match(r.stdout, /^vm deploy-tora: FAIL: unknown, cannot read example\/tora \(Permission denied \(publickey\)\.; exit 255\): add the key on GitHub first$/m);
  assert.doesNotMatch(r.log, /gh-tora git-receive-pack/, 'no push probe on a key that cannot read');
  assert.match(r.stdout, /vm-push-keycheck: FAIL: 2 of 2 deploy keys not proven read-only/);
  const z = guestRun({ 'saku-git-upload-pack': 'adv', 'saku-git-receive-pack': 'ok0' }, 'example/saku private\n');
  assert.equal(z.status, 1);
  assert.match(z.stdout, /vm deploy-saku: FAIL: unknown, the push probe exited 0 without an advertisement/);
  const n = guestRun({}, 'example/web public\n');
  assert.equal(n.status, 1);
  assert.match(n.stdout, /lists no private repo/);
});

test('G3 vm-push-keycheck: linked by guest-setup.sh; claude-vm push-keys-check runs it and passes its exit code', () => {
  const gs = fs.readFileSync(join(GUEST, 'guest-setup.sh'), 'utf8');
  assert.match(gs, /\nfor l in vm-setup-repos\.sh:vm-setup-repos [^\n]*\\\n {2}[^\n]* vm-push-keycheck\.sh:vm-push-keycheck; do\n/);
  assert.equal(fs.statSync(join(GUEST, 'vm-push-keycheck.sh')).mode & 0o111, 0o111);
  const cv = fs.readFileSync(join(k.HERE, 'claude-vm/claude-vm.sh'), 'utf8');
  const c = cv.match(/\n {2}push-keys-check\)\n([\s\S]*?);;\n/);
  assert.ok(c);
  assert.match(c[1], /args \$# 0 0\n {4}set \+e\n {4}vm "sudo \/usr\/local\/sbin\/vm-push-keycheck" 2>&1 \| clean\n {4}rc="\$\{PIPESTATUS\[0\]\}"\n {4}set -e\n {4}exit "\$rc" $/);
  assert.match(cv.split('\nusage()')[1].split('\n}')[0], /push gate: push-keys-check/);
  assert.match(cv.split('\nset -euo')[0], /#   the push gate \(W99\): push-keys-check/);
});

// W147 (A120 2026-12-15): on a terminal, keys typed while enroll waited ("23") joined the y/N answer, so "y" read
// as no. ask() drops what was typed before its prompt, and shows back an answer that is neither y nor n and asks
// once more. Run on a pseudo-terminal: queued "23", then "y" -> yes; "x" then "y" -> yes, shown back; "x" twice ->
// no; "23" queued on a pipe (no terminal to flush) still reads as no.
test('W147 ask(): keys typed before the prompt are dropped on a terminal; an unclear answer is asked once more', () => {
  const py = `import importlib.util as u, os, pty, sys, threading, time, io
s = u.spec_from_file_location("cp", sys.argv[1]); m = u.module_from_spec(s); s.loader.exec_module(m)
def run(before, after, tty=True):
    if tty:
        mfd, sfd = pty.openpty()
    else:
        sfd, mfd = os.pipe()
    os.dup2(sfd, 0); sys.stdin = io.TextIOWrapper(io.FileIO(0, closefd=False))
    if before: os.write(mfd, before.encode())
    def later():
        for a in after:
            time.sleep(0.4); os.write(mfd, a.encode())
    t = threading.Thread(target=later); t.start()
    r = m.ask('Q? [y/N] ', 5 if tty else 1); t.join(); os.close(mfd); os.close(sfd)
    print('RESULT', r, flush=True)
run('23', ['y\\n'])
run('', ['X\\n', 'y\\n'])
run('', ['x\\n', 'x\\n'])
run('23', ['y\\n'], tty=False)
`;
  const p = spawnSync('python3', ['-I', '-B', '-c', py, join(k.HERE, 'claude-vm/claude-push.py')], { encoding: 'utf8', timeout: 30000 });
  assert.equal(p.status, 0, p.stderr);
  assert.deepEqual(p.stdout.match(/RESULT \w+/g), ['RESULT True', 'RESULT True', 'RESULT False', 'RESULT False']);
  assert.equal((p.stdout.match(/read '[xX]', which is neither y nor n\./g) || []).length, 2);
  assert.match(p.stdout, /read 'X', which/, 'shown as typed');
});
