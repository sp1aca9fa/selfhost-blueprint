// W99 chunk 1 (plan: .agent-runs/2026-12-14-w99-passkey-push/plan.md, sections 1.5-1.7 and 3): claude-push.py's
// verifier core under a test root, with a software authenticator (claude-vm-pushgate-kit.mjs). V1-V24 check
// behaviour; M1-M7 run one of them on a mutated copy of claude-push.py and must see it fail.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { spawn } from 'node:child_process';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import * as k from './claude-vm-pushgate-kit.mjs';

let T;
const UPUV = k.UP | k.UV;
before(() => { T = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), 'pushgate-verify-'))); });
after(() => fs.rmSync(T, { recursive: true, force: true }));

// A world: a test root with one enrolled key and one open record; file: claude-push.py or a mutated copy.
function world(file = k.PUSH, rec = {}) {
  const key = k.newKey();
  const root = k.makeRoot(fs.mkdtempSync(join(T, 'w-')), [key]);
  const r = k.record(rec);
  k.writeRecord(root, r);
  const run = (msg) => k.verify(root, msg, file);
  return { key, root, r, run, state: () => k.readRecord(root, r.id) };
}
// The assertion o gives is refused with code, nothing approved; moved: the record's state after (failed by default).
function refused(o, code, { file = k.PUSH, prep = () => {}, rec = {}, moved = 'failed', msg = null } = {}) {
  const w = world(file, rec);
  prep(w);
  const res = w.run(msg ? msg(w) : k.assertion(w.key, w.r, o));
  assert.equal(res.out, `refused ${code}`, res.err);
  assert.equal(res.status, 1);
  const s = w.state();
  assert.equal(s.state, moved);
  if (moved === 'failed' && !rec.state) assert.equal(s.reason, code);
  assert.ok(!fs.existsSync(k.countersPath(w.root)) || prep.toString().includes('counters'), 'no count written');
  return w;
}

const VECTOR = { id: '0123456789abcdef', repo: 'saku', slug: 'example/saku', branch: 'vm/fix-1', target: 'vm/fix-1',
  tip: '1'.repeat(40), base: 'none', expires: 1797206400, nonce: '00112233445566778899aabbccddeeff' };
const VECTOR_B64U = '5fNagC0H1JhFJZ4JbN3x8936ifysKCdoOMOZ4ZWqJ2Y';

test('V1 the challenge test vector of plan 1.6, from claude-push.py and from the kit', () => {
  const r = k.py(['challenge'], k.PUSH, JSON.stringify(VECTOR));
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout, `${VECTOR_B64U}\n`);
  assert.equal(k.b64u(k.challengeOf(VECTOR)), VECTOR_B64U);
});

test('V2 the challenge refuses every value outside its pattern, and a missing or extra field', () => {
  const bad = [['repo', 'saku\nid=x'], ['repo', 'a..b'], ['slug', 'example'], ['branch', 'vm/../x'], ['branch', 'vm//a'],
    ['target', 'vm/a.lock'], ['target', 'vm/.a'], ['target', 'vm/a/'], ['target', 'vm/a.'], ['tip', 'A'.repeat(40)],
    ['tip', '1'.repeat(39)], ['base', 'None'], ['expires', '1797206400'], ['expires', 0], ['expires', true], ['expires', 1.5],
    ['nonce', '00'], ['id', '0123456789ABCDEF']];
  for (const [f, v] of bad) {
    const r = k.py(['challenge'], k.PUSH, JSON.stringify({ ...VECTOR, [f]: v }));
    assert.equal(r.status, 1, `${f}=${JSON.stringify(v)} passed`);
    assert.match(r.stderr, new RegExp(`bad ${f}`));
  }
  const { nonce, ...less } = VECTOR;
  for (const o of [less, { ...VECTOR, extra: 1 }]) assert.equal(k.py(['challenge'], k.PUSH, JSON.stringify(o)).status, 1);
  assert.equal(k.py(['challenge'], k.PUSH, JSON.stringify(VECTOR).replace('"repo"', '"repo":"x","repo"')).status, 1, 'duplicate key');
});

function good(file = k.PUSH) {
  const w = world(file);
  const res = w.run(k.assertion(w.key, w.r, { counter: 7 }));
  assert.equal(res.out, 'ok', res.err);
  assert.equal(res.status, 0);
  const s = w.state();
  assert.equal(s.state, 'pushing');
  assert.equal(s.reason, `key ${w.key.id.slice(0, 12)}`);
  assert.deepEqual(JSON.parse(fs.readFileSync(k.countersPath(w.root), 'utf8')), { [w.key.id]: 7 });
  assert.deepEqual(k.events(w.root).map((e) => [e.id, e.from, e.to]), [[w.r.id, 'open', 'pushing']]);
  assert.equal((fs.statSync(k.countersPath(w.root)).mode & 0o777), 0o600);
  assert.equal(fs.readdirSync(join(w.root, 'var/lib/claude-push/tmp')).length, 0, 'openssl scratch removed');
  return w;
}
test('V3 a good approval: ok, the record pushing, the count and one event written', () => { good(); });

test('V4 replay: the same assertion again is refused not-open, nothing moves', () => {
  const w = good();
  const m = k.assertion(w.key, w.r, { counter: 7 });
  for (const msg of [m, k.assertion(w.key, w.r, { counter: 8 })]) assert.equal(w.run(msg).out, 'refused not-open');
  assert.equal(w.state().state, 'pushing');
  assert.equal(k.events(w.root).length, 1);
});

test('V5 not-open: no record, a denied one, a refused one', () => {
  const w = world();
  assert.equal(w.run(k.assertion(w.key, k.record())).out, 'refused not-open');
  for (const st of ['denied', 'refused', 'expired', 'failed']) {
    refused({}, 'not-open', { rec: { state: st }, moved: st });
  }
});

test('V6 expired: approval at or after expiry moves the record to expired', () => {
  const t = k.now();
  refused({}, 'expired', { rec: { created: t - 700, expires: t - 100 }, moved: 'expired' });
  refused({}, 'expired', { rec: { created: t - 600, expires: t }, moved: 'expired' });
});

test('V7 the Serve check state (R1): bad, missing, stale, ahead of the clock, garbled, writable by others', () => {
  refused({}, 'serve-bad', { prep: (w) => k.setCheck(w.root, `bad serve-port ${k.now()}`) });
  refused({}, 'serve-unchecked', { prep: (w) => fs.rmSync(join(w.root, 'run/claude-push-check/state')) });
  refused({}, 'serve-unchecked', { prep: (w) => k.setCheck(w.root, `ok ${k.now() - 180}`) });
  refused({}, 'serve-unchecked', { prep: (w) => k.setCheck(w.root, `ok ${k.now() + 60}`) });
  refused({}, 'serve-unchecked', { prep: (w) => k.setCheck(w.root, 'ok') });
  refused({}, 'serve-unchecked', { prep: (w) => k.put(w.root, 'run/claude-push-check/state', `ok ${k.now()}\n`, 0o666) });
  // fresh at 170 s: passes
  const w = world();
  k.setCheck(w.root, `ok ${k.now() - 170}`);
  assert.equal(w.run(k.assertion(w.key, w.r)).out, 'ok');
});

test('V8 credentials: missing, malformed or a duplicate key -> no-keys; unknown and revoked keys', () => {
  refused({}, 'no-keys', { prep: (w) => fs.rmSync(join(w.root, k.credsPath)) });
  refused({}, 'no-keys', { prep: (w) => k.put(w.root, k.credsPath, JSON.stringify({ v: 1, keys: [w.key.entry] }).replace('"v":1', '"v":1,"v":1')) });
  refused({}, 'no-keys', { prep: (w) => k.writeCreds(w.root, [{ ...w.key.entry, label: 'a\nb' }]) });
  refused({}, 'no-keys', { prep: (w) => k.writeCreds(w.root, [w.key, w.key]) });
  refused({}, 'no-keys', { prep: (w) => k.writeCreds(w.root, [{ ...w.key.entry, spki: w.key.entry.spki.slice(4) }]) });
  refused({}, 'no-keys', { prep: (w) => k.put(w.root, k.credsPath, JSON.stringify({ v: 1, keys: [w.key.entry] }), 0o666) });
  refused({}, 'unknown-key', { prep: (w) => k.writeCreds(w.root, [k.newKey()]) });
  refused({}, 'revoked-key', { prep: (w) => k.writeCreds(w.root, [{ ...w.key.entry, revoked: '2026-12-14T01:00:00Z' }]) });
  // a second, live key still approves
  const w = world();
  const k2 = k.newKey('yubikey');
  k.writeCreds(w.root, [{ ...w.key.entry, revoked: '2026-12-14T01:00:00Z' }, k2]);
  assert.equal(w.run(k.assertion(k2, w.r)).out, 'ok');
});

test('V9 bad-encoding: padding, the standard alphabet, a non-DER signature, duplicate keys, non-UTF-8, a key too many or missing', () => {
  const tweak = (f) => ({ msg: (w) => f(k.assertion(w.key, w.r)) });
  refused({}, 'bad-encoding', tweak((m) => ({ ...m, authenticatorData: `${m.authenticatorData}==` })));
  refused({}, 'bad-encoding', tweak((m) => ({ ...m, signature: `+${m.signature.slice(1)}` })));
  refused({}, 'bad-encoding', tweak((m) => ({ ...m, clientDataJSON: Buffer.from(m.clientDataJSON, 'base64url').toString('base64') + '=' })));
  refused({ dsaEncoding: 'ieee-p1363' }, 'bad-encoding');
  refused({ cdBytes: Buffer.from(`{"type":"webauthn.get","type":"webauthn.get","challenge":"x","origin":"${k.ORIGIN}"}`) }, 'bad-encoding');
  refused({ cdBytes: Buffer.from([...Buffer.from('{"type":"webauthn.get","x":"'), 0xff, ...Buffer.from('"}')]) }, 'bad-encoding');
  refused({ cdBytes: Buffer.from('[1]') }, 'bad-encoding');
  refused({ cdBytes: Buffer.from('{"type":NaN}') }, 'bad-encoding');
  refused({}, 'bad-encoding', tweak((m) => ({ ...m, extra: 'x' })));
  refused({}, 'bad-encoding', tweak(({ signature, ...m }) => m));
  refused({}, 'bad-encoding', tweak((m) => ({ ...m, signature: 7 })));
});

test('V10 a message that is not one, or names another request, moves nothing', () => {
  const w = world();
  for (const [msg, id] of [['not json', w.r.id], [JSON.stringify({ ...k.assertion(w.key, w.r), id: 'ABC' }), 'ABC'],
    [JSON.stringify(k.assertion(w.key, w.r)), k.record().id]]) {
    const res = k.verify(w.root, msg, k.PUSH, id);
    assert.equal(res.out, 'refused bad-message', res.err);
  }
  assert.equal(w.state().state, 'open');
});

test('V11 clientDataJSON: type, challenge, origin, crossOrigin, topOrigin', () => {
  refused({ type: 'webauthn.create' }, 'bad-type');
  refused({ cdExtra: { type: undefined } }, 'bad-type');
  const flip = (w) => { const c = k.challengeOf(w.r); c[0] ^= 1; return c; };
  refused({}, 'bad-challenge', { msg: (w) => k.assertion(w.key, w.r, { chal: flip(w) }) });
  refused({}, 'bad-challenge', { msg: (w) => k.assertion(w.key, w.r, { chal: k.challengeOf(k.record()) }) });
  refused({}, 'bad-challenge', { msg: (w) => k.assertion(w.key, w.r, { cdExtra: { challenge: `${k.b64u(k.challengeOf(w.r))}=` } }) });
  refused({ origin: `${k.ORIGIN}/` }, 'bad-origin');
  refused({ origin: `https://kanri.${k.RP}` }, 'bad-origin');
  refused({ cdExtra: { origin: [k.ORIGIN] } }, 'bad-origin');
  refused({ cdExtra: { crossOrigin: true } }, 'cross-origin');
  refused({ cdExtra: { crossOrigin: 0 } }, 'cross-origin');
  refused({ cdExtra: { topOrigin: k.ORIGIN } }, 'cross-origin');
  // crossOrigin absent and unknown keys pass
  const w = world();
  assert.equal(w.run(k.assertion(w.key, w.r, { cdExtra: { crossOrigin: undefined, other_keys_can_be_added_here: 'x' } })).out, 'ok');
});

test('V12 authenticatorData (R8): AT set, ED clear with extra bytes, ED set with none or past 1024 bytes', () => {
  refused({ flags: UPUV | k.AT }, 'bad-authdata');
  refused({ ext: Buffer.from([0xa0]) }, 'bad-authdata');
  refused({ flags: UPUV | k.ED }, 'bad-authdata');
  refused({ flags: UPUV | k.ED, ext: Buffer.alloc(988, 0xa0) }, 'bad-authdata');
  for (const n of [1, 987]) {
    const w = world();
    const res = w.run(k.assertion(w.key, w.r, { flags: UPUV | k.ED, ext: Buffer.alloc(n, 0xa0) }));
    assert.equal(res.out, 'ok', `ED with ${n} extension bytes: ${res.err}`);
  }
});
test('V13 rpIdHash, UP and UV', () => {
  refused({ rp: 'other-tail.ts.net' }, 'bad-rp');
  refused({ flags: k.UV }, 'no-up');
  refused({ flags: k.UP }, 'no-uv');
});

test('V14 bad-signature: another key, a bit flipped in the signature, in authenticatorData, in clientDataJSON', () => {
  refused({}, 'bad-signature', { msg: (w) => k.assertion(w.key, w.r, { signer: k.newKey() }) });
  refused({}, 'bad-signature', { msg: (w) => {
    const m = k.assertion(w.key, w.r);
    const s = Buffer.from(m.signature, 'base64url');
    s[s.length - 1] ^= 1;
    return { ...m, signature: k.b64u(s) };
  } });
  refused({}, 'bad-signature', { msg: (w) => {
    const signAd = Buffer.from(k.assertion(w.key, w.r, { counter: 2 }).authenticatorData, 'base64url');
    return k.assertion(w.key, w.r, { counter: 3, signAd });
  } });
  refused({}, 'bad-signature', { msg: (w) => {
    const signCd = Buffer.from(k.assertion(w.key, w.r).clientDataJSON, 'base64url');
    return k.assertion(w.key, w.r, { cdExtra: { note: 'x' }, signCd });
  } });
});

test('V15 counters: equal or lower refused, 0 and 0 passes, a non-zero then 0 refused, a corrupt file refused', () => {
  const at = (stored, n) => {
    const w = world();
    if (stored !== null) k.put(w.root, 'var/lib/claude-push/state/counters.json', JSON.stringify({ [w.key.id]: stored }), 0o600);
    const res = w.run(k.assertion(w.key, w.r, { counter: n }));
    return [res.out, JSON.parse(fs.readFileSync(k.countersPath(w.root), 'utf8'))[w.key.id], w.state().state];
  };
  assert.deepEqual(at(5, 5), ['refused counter-back', 5, 'failed']);
  assert.deepEqual(at(5, 4), ['refused counter-back', 5, 'failed']);
  assert.deepEqual(at(5, 0), ['refused counter-back', 5, 'failed']);
  assert.deepEqual(at(5, 6), ['ok', 6, 'pushing']);
  assert.deepEqual(at(0, 0), ['ok', 0, 'pushing']);
  assert.deepEqual(at(null, 0), ['ok', 0, 'pushing']);
  assert.deepEqual(at(null, 2 ** 32 - 1), ['ok', 2 ** 32 - 1, 'pushing']);
  for (const bad of ['{"a":1,"a":2}', '{"x":-1}', '{"x":true}', '[]', 'nope']) {
    refused({}, 'bad-counters', { prep: (w) => k.put(w.root, 'var/lib/claude-push/state/counters.json', bad, 0o600) });
  }
});

test('V16 configuration: origins or rp missing, an origin outside the RP ID, a bad line -> bad-config', () => {
  const o = 'etc/selfhost-box/claude-push/origins';
  refused({}, 'bad-config', { prep: (w) => fs.rmSync(join(w.root, o)) });
  refused({}, 'bad-config', { prep: (w) => fs.rmSync(join(w.root, 'etc/selfhost-box/claude-push/rp')) });
  refused({}, 'bad-config', { prep: (w) => k.put(w.root, o, `${k.ORIGIN}\nhttps://evil.example.com\n`) });
  refused({}, 'bad-config', { prep: (w) => k.put(w.root, o, `${k.ORIGIN}\n\n`) });
  refused({}, 'bad-config', { prep: (w) => k.put(w.root, o, `http://box.${k.RP}\n`) });
  refused({}, 'bad-config', { prep: (w) => k.put(w.root, o, `${k.ORIGIN}\n`, 0o666) });
  // two origins, the second used
  const w = world();
  k.put(w.root, o, `https://other.${k.RP}\n${k.ORIGIN}`);
  assert.equal(w.run(k.assertion(w.key, w.r)).out, 'ok');
});

test('V17 a record that is not one: writable by others, a field off its pattern or missing, a wrong stored challenge -> bad-record', () => {
  const w = world();
  k.writeRecord(w.root, w.r, 0o622);
  assert.equal(w.run(k.assertion(w.key, w.r)).out, 'refused bad-record');
  const { challenge, ...base } = w.r;
  const { from, ...less } = w.r;
  for (const c of [k.record({ ...base, challenge: k.b64u(k.challengeOf(k.record())) }), k.record({ ...base, expires: w.r.created + 601 }),
    k.record({ ...base, snap: 'box-push/x' }), k.record({ ...base, target: 'vm/../main' }), k.record({ ...base, created: true }), less]) {
    k.writeRecord(w.root, c);
    assert.equal(w.run(k.assertion(w.key, c)).out, 'refused bad-record', JSON.stringify(c));
    assert.equal(k.readRecord(w.root, w.r.id).state, 'open');
  }
  assert.equal(k.events(w.root).length, 0);
});

test('V18 the test root: name, marker, link, others\' write, the home folder; verify needs one', () => {
  const w = world();
  const msg = k.assertion(w.key, w.r);
  const f = join(T, 'm.json');
  fs.writeFileSync(f, JSON.stringify(msg));
  const run = (root) => k.py(['--test-root', root, 'verify', w.r.id, f]);
  const other = join(T, 'notself-12345678');
  fs.mkdirSync(other, { mode: 0o700 });
  fs.writeFileSync(join(other, '.claude-push-test-root'), '');
  const link = join(T, `selftest-${k.hex(4)}`);
  fs.symlinkSync(w.root, link);
  for (const root of [other, link, `${w.root}/`, 'selftest-00000000']) {
    const r = run(root);
    assert.equal(r.status, 2, `${root} accepted`);
    assert.match(r.stderr, /refused/);
  }
  fs.chmodSync(w.root, 0o770);
  assert.equal(run(w.root).status, 2, 'group-writable root accepted');
  fs.chmodSync(w.root, 0o700);
  fs.rmSync(join(w.root, '.claude-push-test-root'));
  assert.equal(run(w.root).status, 2, 'root without its marker accepted');
  fs.writeFileSync(join(w.root, '.claude-push-test-root'), '');
  fs.chmodSync(join(w.root, 'var/lib/claude-push'), 0o750);
  assert.equal(run(w.root).status, 2, 'home not 0700 accepted');
  fs.chmodSync(join(w.root, 'var/lib/claude-push'), 0o700);
  const live = k.py(['verify', w.r.id, f]);
  assert.equal(live.status, 2);
  assert.match(live.stderr, /tests only/);
  assert.match(k.py(['selftest']).stderr, /selftest runs as root only/); // the live selftest (chunk 6): only root
  assert.match(k.py(['tick']).stderr, /tick runs as claude-push only/); // the live tick (chunk 3): only its user
  assert.match(k.py(['page']).stderr, /page runs as claude-push-web only/); // the live page (chunk 4): only its user
  assert.equal(w.state().state, 'open');
  assert.equal(run(w.root).stdout, 'ok\n');
});

test('V19 the lock: a second run while one holds run.lock prints busy and moves nothing', async () => {
  const w = world();
  const lockf = join(w.root, 'var/lib/claude-push/run.lock');
  const holder = spawn('python3', ['-I', '-c', `import fcntl,os,sys,time\nfd=os.open(sys.argv[1],os.O_RDWR|os.O_CREAT,0o600)\nfcntl.flock(fd,fcntl.LOCK_EX)\nprint('held',flush=True)\ntime.sleep(30)`, lockf], { env: k.ENV });
  await new Promise((res) => holder.stdout.once('data', res));
  try {
    const r = w.run(k.assertion(w.key, w.r));
    assert.equal(r.out, 'busy');
    assert.equal(r.status, 3);
    assert.equal(w.state().state, 'open');
  } finally { holder.kill(); }
});

test('V20 the store: a new record never overwrites one; moves only as plan 1.5 allows', () => {
  const w = world();
  const B = `m.Box(${JSON.stringify(w.root)})`;
  const J = (o) => `__import__('json').loads(${JSON.stringify(JSON.stringify(o))})`;
  const put = (rec) => k.pyfn(`(m.put_record(${B}, ${J(rec)}, 1), 'ok')[1]`);
  const mv = (id, to) => k.pyfn(`m.move(${B}, m.load_record(${B}, '${id}'), '${to}', 'x', 2)['state']`);
  assert.throws(() => put(k.record({ id: w.r.id })), /FileExistsError/);
  assert.equal(k.readRecord(w.root, w.r.id).nonce, w.r.nonce, 'the old record kept');
  const r2 = k.record();
  assert.equal(put(r2), "'ok'");
  assert.equal((fs.statSync(k.recPath(w.root, r2.id)).mode & 0o777), 0o600);
  assert.deepEqual(k.events(w.root).at(-1), { t: 1, id: r2.id, from: null, to: 'open', reason: null });
  assert.equal(mv(r2.id, 'denied'), "'denied'");
  for (const to of ['open', 'pushing', 'pushed', 'expired']) assert.throws(() => mv(r2.id, to), /never moves/);
  assert.equal(mv(w.r.id, 'pushing'), "'pushing'");
  assert.throws(() => mv(w.r.id, 'denied'), /never moves/);
  assert.equal(mv(w.r.id, 'unknown'), "'unknown'");
  assert.throws(() => mv(w.r.id, 'pushed'), /never moves/);
  assert.deepEqual(k.events(w.root).slice(-3).map((e) => [e.from, e.to, e.reason]), [['open', 'denied', 'x'], ['open', 'pushing', 'x'], ['pushing', 'unknown', 'x']]);
  assert.equal(fs.readdirSync(join(w.root, 'var/lib/claude-push/store/requests')).filter((n) => n.startsWith('.tmp-')).length, 0);
});

test('V21 the target matcher (silent failure 10) and the strict decoders', () => {
  const allowed = (t, s = 'vm/*') => k.pyfn(`m.target_allowed(${JSON.stringify(t)}, m.targets_parse(${JSON.stringify(s)}))`);
  for (const t of ['vm/a', 'vm/a/b', 'vm/fix-1']) assert.equal(allowed(t), 'True', t);
  for (const t of ['main', 'vm', 'vm/', 'vmx/a', 'vm/../main', 'vm//a', 'vm/a.lock', 'xvm/a', 'vm/.a']) assert.equal(allowed(t), 'False', t);
  assert.equal(allowed('release', 'vm/* release'), 'True');
  assert.equal(allowed('release/x', 'vm/* release'), 'False');
  for (const s of ['', ' ', 'vm/**', '*', 'vm/*/x', 'vm/../*']) assert.equal(k.pyfn(`m.targets_parse(${JSON.stringify(s)})`), 'None', s);
  const dec = (s) => k.pyfn(`(lambda: m.b64u_dec(${JSON.stringify(s)}, 0, 99))()`);
  assert.equal(dec('AQ'), "b'\\x01'");
  for (const s of ['AR', 'AQ==', 'A', 'A+', 'A/', 'AQ\n']) assert.throws(() => dec(s), /ValueError/, s);
  const der = (h) => k.pyfn(`m.der_sig_ok(bytes.fromhex('${h}'))`);
  assert.equal(der('3006020101020101'), 'True');
  for (const h of ['3006020101020181', '300702020001020101', '3007020101020101', '3106020101020101', '30060201010201']) assert.equal(der(h), 'False', h);
});

// ---- mutations: each on a copy of claude-push.py; its anchor must occur exactly once, and its check must fail ----

const anotherKey = (file) => refused({}, 'bad-signature', { file, msg: (w) => k.assertion(w.key, w.r, { signer: k.newKey() }) });
const MUTATIONS = [
  ['M1 openssl\'s answer ignored (the check returns true): another key\'s signature passes', anotherKey,
    "return r.returncode == 0 and r.stdout == b'Verified OK\\n'", 'return True'],
  ['M2 the challenge not compared', (file) => refused({}, 'bad-challenge', { file, msg: (w) => k.assertion(w.key, w.r, { chal: k.challengeOf(k.record()) }) }),
    "if c.get('challenge') != b64u(chal):", 'if False:'],
  ['M3 UV not required', (file) => refused({ flags: k.UP }, 'no-uv', { file }), "if not fl & UV:", 'if False:'],
  ['M4 counters not compared', (file) => refused({ counter: 5 }, 'counter-back', { file, prep: (w) => k.put(w.root, 'var/lib/claude-push/state/counters.json', JSON.stringify({ [w.key.id]: 5 }), 0o600) }),
    'if (old or n) and n <= old:', 'if False:'],
  ['M5 a stale check state taken as ok', (file) => refused({}, 'serve-unchecked', { file, prep: (w) => k.setCheck(w.root, `ok ${k.now() - 600}`) }),
    "return None if m and 0 <= now - int(m.group(2)) < CHECK_MAX else 'serve-unchecked'", 'return None'],
  ['M6 AT not refused', (file) => refused({ flags: UPUV | k.AT }, 'bad-authdata', { file }), 'if fl & AT or (', 'if ('],
  ['M7 revoked keys taken', (file) => refused({}, 'revoked-key', { file, prep: (w) => k.writeCreds(w.root, [{ ...w.key.entry, revoked: 'x' }]) }),
    "if k['revoked'] is not None:", 'if False:'],
];
for (const [name, check, anchor, replacement] of MUTATIONS) {
  test(name, () => {
    const src = fs.readFileSync(k.PUSH, 'utf8');
    assert.equal(src.split(anchor).length, 2, `anchor occurs exactly once: ${anchor}`);
    check(k.PUSH); // green on the real file
    const copy = join(fs.mkdtempSync(join(T, 'mut-')), 'claude-push.py');
    fs.writeFileSync(copy, src.replace(anchor, replacement));
    assert.throws(() => check(copy), `${name}: the check stayed green`);
  });
}

test('V22 clock-back (triage fix 7): an approval 2 min before the request was made is refused; 1 min is within the slack', () => {
  const t = k.now();
  refused({}, 'clock-back', { rec: { created: t + 120, expires: t + 720 } });
  const w = world(k.PUSH, { created: t + 50, expires: t + 650 });
  assert.equal(w.run(k.assertion(w.key, w.r)).out, 'ok');
});

test('V23 serve_judge (triage fix 5): any other Serve entry naming a local port is serve-taken; our exact mappings alone are ok', () => {
  const H = `box.${k.RP}`;
  const map = (p, loc) => ({ TCP: { [p]: { HTTPS: true } }, Web: { [`${H}:${p}`]: { Handlers: { '/': { Proxy: `http://127.0.0.1:${loc}` } } } } });
  const judge = (sv) => k.pyfn(`m.serve_judge({'serve': m.json.loads(${JSON.stringify(JSON.stringify(sv))}), 'prefs': {}, `
    + `'status': {'MagicDNSSuffix': '${k.RP}.', 'Self': {'DNSName': '${H}.'}}}, 9443, 917, 9444, 918, 1024, '')[:2]`);
  const page = map('9443', '917');
  const both = { TCP: { ...page.TCP, ...map('9444', '918').TCP }, Web: { ...page.Web, ...map('9444', '918').Web } };
  assert.equal(judge(page), "('ok', 'free')");
  assert.equal(judge(both), "('ok', 'ours')");
  assert.equal(judge({}), "('unmapped', 'free')");
  assert.equal(judge({ TCP: page.TCP, Web: { ...page.Web, [`${H}:443`]: { Handlers: { '/': { Proxy: 'http://127.0.0.1:9170' } } } } }), "('ok', 'free')"); // only starts the same
  assert.equal(judge({ TCP: page.TCP, Web: { ...page.Web, [`${H}:443`]: { Handlers: { '/x': { Proxy: 'http://127.0.0.1:917/x' } } } } }), "('serve-taken', 'free')");
  assert.equal(judge({ ...page, TCP: { ...page.TCP, 8443: { TCPForward: '127.0.0.1:918' } } }), "('serve-taken', 'free')");
  assert.equal(judge({ ...page, Services: { 'svc:web': { TCP: { 443: { HTTPS: true } }, Web: { 'web:443': { Handlers: { '/': { Proxy: 'localhost:917' } } } } } } }), "('serve-taken', 'free')");
  assert.equal(judge({ ...both, Foreground: { s1: { TCP: { 80: { TCPForward: '[::1]:918' } } } } }), "('serve-taken', 'ours')");
  assert.equal(judge({ TCP: { 8443: { TCPForward: '127.0.0.1:917' } } }), "('serve-taken', 'free')"); // unmapped plus another way in
});

test('V24 serve_judge (triage-2 fix 1): a local port followed by ?, # or written with leading zeros, and anything onto either HTTPS port, are serve-taken; ours alone stays ok', () => {
  const H = `box.${k.RP}`;
  const map = (p, loc) => ({ TCP: { [p]: { HTTPS: true } }, Web: { [`${H}:${p}`]: { Handlers: { '/': { Proxy: `http://127.0.0.1:${loc}` } } } } });
  const judge = (sv) => k.pyfn(`m.serve_judge({'serve': m.json.loads(${JSON.stringify(JSON.stringify(sv))}), 'prefs': {}, `
    + `'status': {'MagicDNSSuffix': '${k.RP}.', 'Self': {'DNSName': '${H}.'}}}, 9443, 917, 9444, 918, 1024, '')[:2]`);
  const page = map('9443', '917');
  const en = map('9444', '918');
  const both = { TCP: { ...page.TCP, ...en.TCP }, Web: { ...page.Web, ...en.Web } };
  // our own exact mappings, alone and together, as Tailscale writes them, stay ok
  assert.equal(judge(page), "('ok', 'free')");
  assert.equal(judge(both), "('ok', 'ours')");
  const other = (proxy) => ({ TCP: page.TCP, Web: { ...page.Web, [`${H}:443`]: { Handlers: { '/': { Proxy: proxy } } } } });
  for (const px of ['http://127.0.0.1:917?x', 'http://127.0.0.1:917#a', 'http://127.0.0.1:0917', 'http://127.0.0.1:00918/', 'http://127.0.0.1:918?'])
    assert.equal(judge(other(px)), "('serve-taken', 'free')", px);
  assert.equal(judge(other('http://127.0.0.1:9170')), "('ok', 'free')"); // only starts the same
  assert.equal(judge(other('http://127.0.0.1:19443')), "('ok', 'free')"); // ends the same: another port
  assert.equal(judge({ ...page, TCP: { ...page.TCP, 8443: { TCPForward: `${H}:9443` } } }), "('serve-taken', 'free')");
  assert.equal(judge({ ...both, TCP: { ...both.TCP, 8443: { TCPForward: '127.0.0.1:09444' } } }), "('serve-taken', 'ours')");
  assert.equal(judge(other(`https://${H}:9443/`)), "('serve-taken', 'free')");
  assert.equal(judge({ TCP: { 8443: { TCPForward: `${H}:9443` } } }), "('serve-taken', 'free')"); // unmapped plus a way onto the port
  // third round (G34, code-reviewer-3 #1): a bare-digit Proxy (Tailscale expands it to 127.0.0.1) and Go's '+' port
  for (const px of ['917', '0917'])
    assert.equal(judge(other(px)), "('serve-taken', 'free')", px);
  assert.equal(judge({ ...page, TCP: { ...page.TCP, 8443: { TCPForward: '127.0.0.1:+917' } } }), "('serve-taken', 'free')");
  assert.equal(judge({ TCP: { 443: { HTTPS: true } }, Web: { [`${H}:443`]: { Handlers: { '/': { Proxy: '917' } } } } }), "('serve-taken', 'free')"); // unmapped plus a bare port
  for (const px of ['9170', 'http://127.0.0.1:19917'])
    assert.equal(judge(other(px)), "('ok', 'free')", px);
});
