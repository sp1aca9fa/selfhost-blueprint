// W99 (plan: .agent-runs/2026-12-14-w99-passkey-push/plan.md): the shared kit of the pushgate tests. A test root
// for claude-push.py (selftest-<8hex> with its marker, the live layout under it), a software authenticator (a
// P-256 key the test holds, DER signatures) and the request records of plan 1.5. Unprivileged; no network.
import fs from 'node:fs';
import crypto from 'node:crypto';
import net from 'node:net';
import { spawn, spawnSync } from 'node:child_process';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

export const HERE = dirname(fileURLToPath(import.meta.url));
export const PUSH = join(HERE, 'claude-vm/claude-push.py');
export const ENV = { PATH: '/usr/bin:/bin', LANG: 'C.UTF-8' };
export const RP = 'example-tail.ts.net';
export const ORIGIN = `https://box.${RP}:9443`;
export const UP = 0x01, UV = 0x04, AT = 0x40, ED = 0x80;
export const FIELDS = ['id', 'repo', 'slug', 'branch', 'target', 'tip', 'base', 'expires', 'nonce'];

export const now = () => Math.floor(Date.now() / 1000);
export const hex = (n) => crypto.randomBytes(n).toString('hex');
export const b64u = (b) => Buffer.from(b).toString('base64url');
export const sha256 = (b) => crypto.createHash('sha256').update(b).digest();
export const py = (args, file = PUSH, input = undefined) =>
  spawnSync('python3', ['-I', '-B', file, ...args], { env: ENV, encoding: 'utf8', timeout: 30000, input });
// A pure function of claude-push.py (loaded as a module, so main() does not run): prints repr(expr).
export const pyfn = (expr, file = PUSH) => {
  const code = `import importlib.util as u, sys\ns = u.spec_from_file_location('cp', sys.argv[1]); m = u.module_from_spec(s); s.loader.exec_module(m)\nprint(repr(${expr}))`;
  const r = spawnSync('python3', ['-I', '-B', '-c', code, file], { env: ENV, encoding: 'utf8', timeout: 30000 });
  if (r.status !== 0) throw new Error(r.stderr);
  return r.stdout.trim();
};

// The challenge of plan 1.6, computed here independently of claude-push.py (silent failure 3).
export const message = (r) => 'claude-push-v1\n' + FIELDS.map((k) => `${k}=${r[k]}\n`).join('');
export const challengeOf = (r) => sha256(message(r));

// A test root under dir: selftest-<8hex> (0700), its marker, the pusher's home (0700) and the root-owned files
// (here the test's own): rp, origins, targets (vm/*), cap (6), an `ok` check state, and credentials for keys.
export function makeRoot(dir, keys = []) {
  const root = join(fs.realpathSync(dir), `selftest-${hex(4)}`);
  fs.mkdirSync(root, { mode: 0o700 });
  fs.writeFileSync(join(root, '.claude-push-test-root'), '');
  const home = join(root, 'var/lib/claude-push');
  fs.mkdirSync(join(home, 'store/requests'), { recursive: true, mode: 0o700 });
  fs.chmodSync(home, 0o700);
  put(root, 'etc/selfhost-box/claude-push/rp', `${RP}\n`);
  put(root, 'etc/selfhost-box/claude-push/origins', `${ORIGIN}\n`);
  put(root, 'etc/selfhost-box/claude-push/targets', 'vm/*\n');
  put(root, 'etc/selfhost-box/claude-push/cap', '6\n');
  fs.writeFileSync(join(root, '.box-test-root'), ''); // box-common.sh's marker, for the runner
  setCheck(root, `ok ${now()}`);
  writeCreds(root, keys);
  return root;
}
export function put(root, rel, data, mode = 0o644) {
  const p = join(root, rel);
  fs.mkdirSync(dirname(p), { recursive: true });
  fs.writeFileSync(p, data, { mode });
  fs.chmodSync(p, mode); // past the umask
  return p;
}
export const setCheck = (root, text) => put(root, 'run/claude-push-check/state', `${text}\n`);
export const credsPath = 'etc/selfhost-box/claude-push/credentials.json';
export const writeCreds = (root, keys) =>
  put(root, credsPath, JSON.stringify({ v: 1, keys: keys.map((k) => k.entry ?? k) }));

// A software authenticator: a credential id, the private key and the credentials.json entry of its public key.
export function newKey(label = 'phone', over = {}) {
  const { privateKey, publicKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const id = b64u(crypto.randomBytes(16));
  const spki = b64u(publicKey.export({ type: 'spki', format: 'der' }));
  return { id, privateKey, entry: { id, label, spki, aaguid: '0'.repeat(32), be: true, bs: true, added: '2026-12-14T00:00:00Z', revoked: null, ...over } };
}

// An open request record as prepare writes it (plan 1.5), challenge included.
export function record(over = {}) {
  const t = now();
  const vmkey = `${t}-${hex(8)}`;
  const r = { v: 1, id: hex(8), vmkey, repo: 'saku', slug: 'example/saku', branch: 'vm/fix-1', snap: `box-push/${vmkey}`,
    target: 'vm/fix-1', tip: hex(20), base: 'none', main: hex(20), created: t, expires: t + 600, nonce: hex(16),
    challenge: '', state: 'open', reason: null, facts: { files: 1, paths: ['a.txt'], bytes: 10 }, commits: [], from: null, ...over };
  if (!('challenge' in over)) r.challenge = b64u(challengeOf(r));
  return r;
}
export const recPath = (root, id) => join(root, 'var/lib/claude-push/store/requests', `${id}.json`);
export const writeRecord = (root, r, mode = 0o600) => put(root, `var/lib/claude-push/store/requests/${r.id}.json`, JSON.stringify(r), mode);
export const readRecord = (root, id) => JSON.parse(fs.readFileSync(recPath(root, id), 'utf8'));
export const countersPath = (root) => join(root, 'var/lib/claude-push/state/counters.json');
export const events = (root) => {
  const p = join(root, 'var/lib/claude-push/store/events.log');
  return fs.existsSync(p) ? fs.readFileSync(p, 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : [];
};

// An inbox assertion (plan 1.5) for record r by key. o: rp, origin, type, flags, counter, ext (extension bytes),
// chal (the challenge bytes signed into clientDataJSON), cdExtra (keys merged into clientDataJSON; undefined
// drops one), cdBytes (clientDataJSON as given), signer (another key signs), signAd and signCd (the bytes signed
// in place of the ones sent), dsaEncoding.
export function assertion(key, r, o = {}) {
  const u32 = Buffer.alloc(4);
  u32.writeUInt32BE(o.counter ?? 1);
  const ad = Buffer.concat([sha256(o.rp ?? RP), Buffer.from([o.flags ?? UP | UV]), u32, o.ext ?? Buffer.alloc(0)]);
  const cd = o.cdBytes ?? Buffer.from(JSON.stringify({ type: o.type ?? 'webauthn.get', challenge: b64u(o.chal ?? challengeOf(r)),
    origin: o.origin ?? ORIGIN, crossOrigin: false, ...o.cdExtra }));
  const sig = crypto.sign('sha256', Buffer.concat([o.signAd ?? ad, sha256(o.signCd ?? cd)]),
    { key: (o.signer ?? key).privateKey, dsaEncoding: o.dsaEncoding ?? 'der' });
  return { id: r.id, credential: key.id, clientDataJSON: b64u(cd), authenticatorData: b64u(ad), signature: b64u(sig) };
}

// `claude-push --test-root ROOT verify ID FILE` on msg: { status, out (stdout trimmed), err }.
export function verify(root, msg, file = PUSH, id = msg.id) {
  const f = join(dirname(root), `msg-${hex(4)}.json`);
  fs.writeFileSync(f, typeof msg === 'string' ? msg : JSON.stringify(msg));
  const r = py(['--test-root', root, 'verify', id, f], file);
  fs.rmSync(f);
  return { status: r.status, out: r.stdout.trim(), err: r.stderr };
}

// --- the page (chunk 4) ---
// The view as the tick writes it, from the records in the store (claude-push.py's own write_view).
export const viewPath = (root) => join(root, 'var/lib/claude-push-view/view.json');
export function writeView(root) {
  fs.mkdirSync(dirname(viewPath(root)), { recursive: true });
  pyfn(`m.write_view(m.test_root(${JSON.stringify(root)}), m.all_records(m.test_root(${JSON.stringify(root)})), ${now()})`);
  return JSON.parse(fs.readFileSync(viewPath(root), 'utf8'));
}
// As claude-push-web.socket does (plan 1.4): a listener on 127.0.0.1 passed as fd 3, its port in the root's page-port
// file, then `claude-push --test-root ROOT page` (file: claude-push.py or a wrapper taking its arguments). fd:
// listen (the unit's), bound (not listening), file, none, other (page-port names another port), noport (no
// page-port file).
const LAUNCH = `import os, socket, sys
fd, root, push = sys.argv[1:4]
s = socket.socket(); s.bind(('127.0.0.1', 0))
port = s.getsockname()[1]
if fd != 'bound': s.listen(64)
p = root + '/etc/selfhost-box/claude-push/page-port'
open(p, 'w').write(f"{port + (fd == 'other')}\\n"); os.chmod(p, 0o644)
if fd == 'noport': os.unlink(p)
if fd == 'file': os.dup2(os.open(p, os.O_RDONLY), 3)
elif fd != 'none': os.dup2(s.fileno(), 3)
if fd != 'none': os.set_inheritable(3, True)  # dup2 onto itself keeps close-on-exec
print(port, flush=True)
os.execv(sys.executable, [sys.executable, '-I', '-B', push, '--test-root', root, 'page'])`;
export function startPage(root, fd = 'listen', file = PUSH) {
  const proc = spawn('python3', ['-I', '-B', '-c', LAUNCH, fd, root, file], { env: ENV, stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '', err = '';
  proc.stdout.on('data', (d) => { out += d; });
  proc.stderr.on('data', (d) => { err += d; });
  const exited = new Promise((res) => proc.on('exit', (code) => res(code)));
  const port = new Promise((res) => { const f = () => (out.includes('\n') ? res(Number(out.split('\n')[0])) : setTimeout(f, 20)); f(); });
  return { proc, port, exited, err: () => err, stop: () => { proc.kill('SIGTERM'); return exited; } };
}
// One raw HTTP request (the page closes every connection): { status, headers (lower-case names), body }.
export const HOST = ORIGIN.slice('https://'.length);
export function raw(port, text) {
  return new Promise((res, rej) => {
    const s = net.connect(port, '127.0.0.1');
    let buf = '';
    s.setEncoding('latin1');
    s.on('data', (d) => { buf += d; });
    s.on('close', () => {  // after the answer, the page may reset a connection it did not read whole
      if (!buf) return rej(new Error('no answer'));
      const [head, ...rest] = buf.split('\r\n\r\n');
      const [line, ...hs] = head.split('\r\n');
      const headers = {};
      for (const h of hs) { const i = h.indexOf(':'); headers[h.slice(0, i).toLowerCase()] = h.slice(i + 1).trim(); }
      res({ status: Number(line.split(' ')[1]), headers, body: rest.join('\r\n\r\n') });
    });
    s.on('error', (e) => { if (!buf) rej(e); });
    s.write(text);
  });
}
// A request as a browser on the approval origin sends it; o: method, path, host, origin (null: none), headers
// (extra lines), body, type (Content-Type; null: none), length (Content-Length; null: none).
export function request(port, o = {}) {
  const body = o.body === undefined ? '' : typeof o.body === 'string' ? o.body : JSON.stringify(o.body);
  const method = o.method ?? (o.body === undefined ? 'GET' : 'POST');
  const lines = [`${method} ${o.path ?? '/'} HTTP/1.1`];
  if (o.host !== null) lines.push(`Host: ${o.host ?? HOST}`);
  const origin = o.origin === undefined ? (method === 'POST' ? ORIGIN : null) : o.origin;
  if (origin !== null) lines.push(`Origin: ${origin}`);
  if (method === 'POST') {
    if (o.type !== null) lines.push(`Content-Type: ${o.type ?? 'application/json'}`);
    if (o.length !== null) lines.push(`Content-Length: ${o.length ?? Buffer.byteLength(body)}`);
  }
  return raw(port, [...lines, ...(o.headers ?? []), '', body].join('\r\n'));
}
