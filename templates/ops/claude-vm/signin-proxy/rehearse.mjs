// Rehearsal B (plan section 7 B; thrown away after the box run): the session's real `claude`, offline, against
// the stub Anthropic through proxy.py. Not in CHECKS (CI has no claude). Each claude gets an explicit environment,
// the kit's allowlist (finding 6, F19): the session's proxy variables and CLAUDE_CODE_* never reach it, and a case
// FAILs unless proxy.py logged a request in its window. Refused as root. Usage: node rehearse.mjs [claude-path]
import fs from 'node:fs';
import crypto from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { startStub } from './stub-anthropic.mjs';

if (process.getuid() === 0) { console.log('rehearse: FAIL refused as root'); process.exit(2); }
const PROXY = join(dirname(fileURLToPath(import.meta.url)), 'proxy.py');
const CLAUDE = process.argv[2] || spawnSync('bash', ['-c', 'command -v claude'], { encoding: 'utf8' }).stdout.trim();
const T = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), 'spkit-rehearse-')));
const SYS = { PATH: '/usr/bin:/bin', LANG: 'C.UTF-8' };
const PROMPT = 'Reply with the single word pong';
const py = (a) => spawnSync('python3', ['-I', '-B', PROXY, ...a], { env: SYS, encoding: 'utf8', timeout: 600000 });
const ok = (a) => { const p = py(a); if (p.status) throw new Error(`proxy.py ${a[0]}: ${p.stderr}`); return p.stdout; };
const rnd = (p) => p + crypto.randomBytes(24).toString('hex');
const [KIT, SCA, TMP, HT, HL] = ['kit-ca', 'stub-ca', 'tmp', 'home-token', 'home-login'].map((d) => join(T, d));
const S = join(T, 'state'), LOG = join(T, 'log.jsonl'), CREDS = join(HL, '.claude', '.credentials.json');
for (const d of [TMP, HT, join(HL, '.claude')]) fs.mkdirSync(d, { recursive: true });
for (const a of [['ca', KIT], ['ca', SCA], ['leaf', SCA, 'api.anthropic.com'], ['leaf', SCA, 'platform.claude.com']]) ok(a);
const real = { access: rnd('sk-ant-oat01-'), refresh: rnd('sk-ant-ort01-'), token: rnd('sk-ant-oat01-') };
const stub = await startStub({ caDir: SCA, real });
// The real side's files, shaped as the plan assumes .credentials.json is (U2: the kit reads it structurally).
fs.writeFileSync(join(T, 'real-login.json'), JSON.stringify({ claudeAiOauth: { accessToken: real.access, refreshToken: real.refresh,
  expiresAt: Date.now() + 8 * 3600e3, scopes: ['user:inference', 'user:profile', 'user:sessions:claude_code'], subscriptionType: 'max' } }));
fs.writeFileSync(join(T, 'real-token'), `${real.token}\n`);
const prefix = process.env.REHEARSE_FAKE_PREFIX || 'fake-';
ok(['init', '--state-dir', S, '--fake-prefix', prefix, '--login', join(T, 'real-login.json'), '--fake-login', CREDS,
  '--token', join(T, 'real-token'), '--fake-token', join(T, 'fake-token'), '--fresh',
  '--client-id', '9d1c250a-e61b-44d9-88ed-5944d1962f5e', '--scope', 'user:inference user:profile user:sessions:claude_code']);
fs.rmSync(join(T, 'real-login.json')); fs.rmSync(join(T, 'real-token'));
const map = (h) => ['--upstream-map', `${h}=127.0.0.1:${stub.port}`];
const proxy = spawn('python3', ['-I', '-B', PROXY, 'serve', '--state-dir', S, '--ca-dir', KIT, '--log', LOG, '--rehearsal', '--offline',
  '--expect-uid', String(process.getuid()), '--fake-lifetime', '3600', '--pass-revoke', '--upstream-ca', join(SCA, 'ca.pem'),
  ...map('api.anthropic.com'), ...map('platform.claude.com')], { env: SYS, stdio: ['ignore', 'pipe', 'inherit'] });
const port = await new Promise((res, rej) => {
  let out = '';
  proxy.stdout.on('data', (d) => { out += d; const m = /listening 127\.0\.0\.1:(\d+) REHEARSAL/.exec(out); if (m) res(Number(m[1])); });
  proxy.on('exit', (c) => rej(new Error(`proxy.py exited ${c}`)));
});
const P = `http://127.0.0.1:${port}`, NP = '127.0.0.1,localhost';
const env = (home, extra = {}) => ({ HOME: home, PATH: `${dirname(CLAUDE)}:/usr/bin:/bin`, LANG: 'C.UTF-8', TERM: 'dumb', TMPDIR: TMP,
  HTTPS_PROXY: P, https_proxy: P, HTTP_PROXY: P, http_proxy: P, NO_PROXY: NP, no_proxy: NP, NODE_EXTRA_CA_CERTS: join(KIT, 'ca.pem'),
  DISABLE_TELEMETRY: '1', DISABLE_ERROR_REPORTING: '1', DISABLE_AUTOUPDATER: '1', ...extra });
const e0 = env(HT);
const leaks = Object.keys(e0).filter((k) => /^(ALL_PROXY|all_proxy|CLAUDE_CODE_)/.test(k));
console.log(`rehearse env: explicit; HTTPS_PROXY=https_proxy=proxy.py; ${leaks.length ? 'FAIL ' + leaks : 'no ALL_PROXY; no session CLAUDE_CODE_* variables'}`);
const lines = () => (fs.existsSync(LOG) ? fs.readFileSync(LOG, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
const run = (args, e) => new Promise((res) => {
  const c = spawn(CLAUDE, args, { env: e, cwd: e.HOME, stdio: ['ignore', 'pipe', 'pipe'], timeout: 180000 });
  let out = '';
  c.stdout.on('data', (d) => { out += d; }); c.stderr.on('data', (d) => { out += d; });
  c.on('close', (code) => res({ code, out }));
});
// One case: claude in its window; PASS needs pong and at least one request proxy.py logged (F19).
async function step(args, e) {
  const n0 = lines().length, r = await run(args, e), w = lines().slice(n0).filter((l) => l.method);
  const hosts = [...new Set(w.map((l) => `${l.host} ${l.method} ${l.path} ${l.status ?? '-'} ${l.events?.join('|') || ''}`.trim()))];
  const pass = /pong/i.test(r.out) && w.length > 0;
  return { r, w, pass, why: pass ? '' : w.length ? `claude said: ${r.out.trim().split('\n').at(-1)?.slice(0, 200)}` : 'proxy saw nothing', hosts };
}
const expire = () => { const j = JSON.parse(fs.readFileSync(CREDS, 'utf8')); j.claudeAiOauth.expiresAt = Date.now() - 60e3; fs.writeFileSync(CREDS, JSON.stringify(j)); };
const tok = fs.readFileSync(join(T, 'fake-token'), 'utf8').trim();
const a = await step(['-p', PROMPT], env(HT, { CLAUDE_CODE_OAUTH_TOKEN: tok }));
console.log(`rehearse token/intercept: ${a.pass ? 'PASS pong' : 'FAIL ' + a.why}; proxy saw ${a.w.length} requests; hosts: ${a.hosts.join('; ') || 'none'}; fake format: ${prefix === 'fake-' ? 'plain' : 'sk-ant-shaped'}`);
let seq0 = JSON.parse(fs.readFileSync(join(S, 'state.json'), 'utf8')).seq, stored = 0, b, shape = 'none';
for (let i = 0; i < 2; i++) {
  expire(); b = await step(['-p', PROMPT], env(HL));
  const seq = JSON.parse(fs.readFileSync(join(S, 'state.json'), 'utf8')).seq; if (seq === seq0 + 1) stored += 1; seq0 = seq;
  const rf = b.w.find((l) => l.host === 'platform.claude.com' && l.method === 'POST');
  if (rf) shape = `${rf.method} ${rf.host}${rf.path} ${rf.ctype || '-'} keys [${rf.body_keys || ''}] ${rf.status} ${rf.events?.join('|') || ''}`.trim();
  if (!b.pass || !rf) break;
}
console.log(`rehearse login/intercept: ${b.pass && stored === 2 ? 'PASS pong' : 'FAIL ' + (b.why || 'refresh not stored')}; refresh: ${shape}; forwarded ${stored} stored; hosts (last run): ${b.hosts.join('; ') || 'none'}`);
const c = await step(['auth', 'logout'], env(HL));
const rv = c.w.find((l) => l.host === 'platform.claude.com' && l.method === 'POST');
const got = stub.st.revoked.at(-1) === stub.st.refresh ? 'the current real refresh token' : `${stub.st.revoked.length} other`;
console.log(`rehearse login/intercept logout: ${rv ? `${rv.method} ${rv.host}${rv.path} ${rv.ctype || '-'} keys [${rv.body_keys || ''}] upstream ${rv.status}; stub got ${got}` : 'no revoke request (U8)'}; exit ${c.r.code}`);
proxy.kill('SIGTERM'); await stub.close();
const sc = py(['scan', '--state-dir', S, '--uid', String(process.getuid()), '--root', HT, '--root', HL, '--root', TMP, '--extra', LOG]);
const last = sc.stdout.trim().split('\n').at(-1);
const all = fs.readFileSync(LOG, 'utf8') + sc.stdout + sc.stderr;
const realOut = stub.st.issued.some((v) => all.includes(v)) ? 'FAIL a real value in the log or scan output' : 'none in the log';
console.log(`rehearse: ${lines()[0]?.mode} (stub upstream), leak ${last}; real values: ${realOut}`);
fs.rmSync(T, { recursive: true, force: true });
