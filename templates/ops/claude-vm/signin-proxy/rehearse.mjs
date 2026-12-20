// Rehearsal B (plan section 7 B; thrown away after the box run): the session's real `claude`, offline, against
// the stub Anthropic through proxy.py. Not in CHECKS (CI has no claude). Each claude gets an explicit environment,
// the kit's allowlist (finding 6, F19): the session's proxy variables and CLAUDE_CODE_* never reach it, and a case
// FAILs unless proxy.py logged a request in its window. Refused as root. Usage: node rehearse.mjs [claude-path]
// W173 (criterion 3): node rehearse.mjs [claude-path] --interactive [--before <proxy.py>] [--after <proxy.py>] [--screens <dir>] runs instead
// an interactive claude on a terminal (a pty, 160x48: a sandboxed run cannot reach a tmux socket) through the proxy, driven
// as vm-verify drives its interactive check (the screen read from 5 s to 20 s, Enter only on the trust prompt, the session read at
// 30 s), in arms: the proxy before the
// fix (--before; its arms skipped without it), then the proxy after (--after, default this folder's proxy.py) with the
// account's Consumer Terms answer given or never given. Ends with one verdict line on H1 (plan section 3).
import fs from 'node:fs';
import crypto from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { startStub } from './stub-anthropic.mjs';

if (process.getuid() === 0) { console.log('rehearse: FAIL refused as root'); process.exit(2); }
const PROXY = join(dirname(fileURLToPath(import.meta.url)), 'proxy.py');
const ARGV = process.argv.slice(2);
const opt = (n) => { const i = ARGV.indexOf(n); return i >= 0 ? ARGV.splice(i, 2)[1] : null; };
const BEFORE = opt('--before'), AFTER = opt('--after') || PROXY, SCREENS = opt('--screens');
const INTER = ARGV.includes('--interactive');
const CLAUDE = ARGV.find((x) => x !== '--interactive') || spawnSync('bash', ['-c', 'command -v claude'], { encoding: 'utf8' }).stdout.trim();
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
let proxy = null, P = '';
// (Re)starts proxy.py from file on the same state and log; P is its address.
async function startProxy(file) {
  if (proxy && proxy.exitCode === null && proxy.signalCode === null) { const gone = new Promise((r) => proxy.once('exit', r)); proxy.kill('SIGTERM'); await gone; }
  proxy = spawn('python3', ['-I', '-B', file, 'serve', '--state-dir', S, '--ca-dir', KIT, '--log', LOG, '--rehearsal', '--offline',
    '--expect-uid', String(process.getuid()), '--fake-lifetime', '3600', '--pass-revoke', '--upstream-ca', join(SCA, 'ca.pem'),
    ...map('api.anthropic.com'), ...map('platform.claude.com')], { env: SYS, stdio: ['ignore', 'pipe', 'inherit'] });
  const port = await new Promise((res, rej) => {
    let out = '';
    proxy.stdout.on('data', (d) => { out += d; const m = /listening 127\.0\.0\.1:(\d+) REHEARSAL/.exec(out); if (m) res(Number(m[1])); });
    proxy.on('exit', (c) => rej(new Error(`proxy.py exited ${c}`)));
  });
  P = `http://127.0.0.1:${port}`;
}
await startProxy(INTER ? (BEFORE || AFTER) : PROXY);
const NP = '127.0.0.1,localhost';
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
if (INTER) await interactive();
else await cases();
async function cases() {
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
}
proxy.kill('SIGTERM'); await stub.close();
const sc = py(['scan', '--state-dir', S, '--uid', String(process.getuid()), '--root', HT, '--root', HL, '--root', TMP, '--extra', LOG]);
const last = sc.stdout.trim().split('\n').at(-1);
const all = fs.readFileSync(LOG, 'utf8') + sc.stdout + sc.stderr;
const realOut = stub.st.issued.some((v) => all.includes(v)) ? 'FAIL a real value in the log or scan output' : 'none in the log';
console.log(`rehearse: ${lines()[0]?.mode} (stub upstream), leak ${last}; real values: ${realOut}`);
fs.rmSync(T, { recursive: true, force: true });
// W173 (criterion 3): vm-verify's interactive check, rehearsed. TRUST, CONSENT and DIALOG are vm-verify.sh's own patterns
// (kept equal by claude-vm-guest.cases.mjs): Enter is sent only on the workspace trust prompt, never on a consent dialog,
// and only once the prompt's marker (SEL) stands before its Yes line (YES) on one row, moved there by Down (TRUSTMOVES
// at most): vm-verify's own select, with the same patterns and count. The terminal is a pty read by drive() into a
// terminal grid of the pty's size (vm-bundle approach 2, rereview 2 finding 4): "the screen" is the grid's rows, as
// verify reads tmux's capture-pane, so a prompt Ink redraws in part after a key still reads whole, and one erased reads
// as gone. Sequences the grid neither acts on nor knows to be without effect on the text are named in the arm's line
// (unhandled). The poll is vm-verify's (fix round 2 items 3 and 4): read at 5 s, then each second to 20 s (16 reads
// at most) until two reads in a row are the same and show TRUST and YES (steady); a prompt with its Yes line never
// steady gets no key. The verdict is read 30 s after the start. Blind (the old verify's rule): Enter at 10 s whatever
// the screen. DRIVE_SCALE (tests only; the arms' environment never has it) scales every wait.
function drive() { return String.raw`
import codecs, fcntl, json, os, pty, re, select, signal, struct, sys, termios, time, unicodedata
trust, consent, dialog, blind = re.compile(sys.argv[1]), re.compile(sys.argv[2], re.I), re.compile(sys.argv[3], re.I), sys.argv[4] == '1'
sel, yes, moves = sys.argv[5], re.compile(sys.argv[6]), int(sys.argv[7])
selyes = re.compile(re.escape(sel) + ' *' + sys.argv[6])
K = float(os.environ.get('DRIVE_SCALE', '1'))
H, W = 48, 160
# vm-bundle approach 2 (rereview 2 finding 4): a terminal grid of the pty's size, as tmux keeps verify's pane. Plan-2
# review finding 3: xterm's pending wrap (a character in the last column sets a flag; the next printable wraps first; CR,
# LF, BS, TAB and every cursor move clear it). Finding 4: CSI read as ESC [ <prefix> <params> <intermediates> <final>,
# each form acted on or ignored by name (no effect on the text); anything else is listed in 'unhandled'.
CSI = re.compile(r'\x1b\[([<=>?]?)([0-9;:]*)([ -/]*)([@-~])')
CSIPART = re.compile(r'\x1b\[[<=>?]?[0-9;:]*[ -/]*\Z')
NOMODE = {1, 9, 12, 25, 1000, 1001, 1002, 1003, 1004, 1005, 1006, 1015, 1016, 1034, 1035, 1036, 1039, 2004, 2026, 2027, 2031}
NOFORM = {('', '', 'm'), ('', '', 'c'), ('', '', 'n'), ('', '', 't'), ('', '', 'q'), ('?', '', 'u'), ('>', '', 'u'), ('<', '', 'u'),
  ('=', '', 'u'), ('>', '', 'm'), ('>', '', 'c'), ('>', '', 'q'), ('>', '', 'n'), ('>', '', 't'), ('>', '', 'p'), ('=', '', 'c'),
  ('?', '', 'n'), ('?', '', 'm'), ('?', '', 'c'), ('?', '', 's'), ('?', '', 'r'), ('', ' ', 'q'), ('', '$', 'p'), ('?', '$', 'p'), ('', '"', 'q')}
class Screen:
    def __init__(s):
        s.unhandled = []; s.dec = codecs.getincrementaldecoder('utf-8')('replace'); s.pend = ''; s.reset()
    def reset(s):
        s.g = s.blank(); s.x = s.y = 0; s.wrap = False; s.awm = True; s.top, s.bot = 0, H - 1; s.saved = (0, 0); s.alt = None
    def blank(s): return [[' '] * W for _ in range(H)]
    def unh(s, k):
        if k not in s.unhandled and len(s.unhandled) < 20: s.unhandled.append(k)
    def text(s): return '\n'.join(''.join(r).rstrip() for r in s.g).rstrip()
    def go(s, y, x): s.y, s.x, s.wrap = max(0, min(H - 1, y)), max(0, min(W - 1, x)), False
    def scroll(s, n, top=None, bot=None):  # n > 0 up, n < 0 down, within the region
        top = s.top if top is None else top; bot = s.bot if bot is None else bot
        for _ in range(min(abs(n), bot - top + 1)):
            if n > 0: del s.g[top]; s.g.insert(bot, [' '] * W)
            else: del s.g[bot]; s.g.insert(top, [' '] * W)
    def lf(s):
        s.wrap = False
        if s.y == s.bot: s.scroll(1)
        elif s.y < H - 1: s.y += 1
    def ri(s):
        s.wrap = False
        if s.y == s.top: s.scroll(-1)
        elif s.y > 0: s.y -= 1
    def clr(s, y, a, b):
        r = s.g[y]
        if a > 0 and r[a] == '': r[a - 1] = ' '
        if b < W and r[b] == '': r[b] = ' '
        for i in range(a, b): r[i] = ' '
    def put(s, c):
        w = 2 if unicodedata.east_asian_width(c) in 'WF' else 0 if unicodedata.combining(c) or unicodedata.category(c) in ('Mn', 'Me', 'Cf') else 1
        if w == 0:
            x = s.x if s.wrap else s.x - 1
            if x >= 0 and s.g[s.y][x] == '' and x > 0: x -= 1
            if x >= 0: s.g[s.y][x] += c
            return
        if s.wrap and s.awm: s.x = 0; s.lf()
        if w == 2 and s.x == W - 1:
            if not s.awm: return
            s.g[s.y][s.x] = ' '; s.x = 0; s.lf()
        s.clr(s.y, s.x, s.x + w); s.g[s.y][s.x] = c
        if w == 2: s.g[s.y][s.x + 1] = ''
        if s.x + w >= W: s.x = W - 1; s.wrap = s.awm
        else: s.x += w; s.wrap = False
    def feed(s, b):
        t = s.pend + s.dec.decode(b); n = len(t); i = 0
        while i < n:
            c = t[i]
            if c == '\x1b':
                if i + 1 >= n: break
                d = t[i + 1]
                if d == '[':
                    m = CSI.match(t, i)
                    if not m:
                        if CSIPART.match(t, i): break
                        s.unh('CSI ' + repr(t[i + 2:i + 6])); i += 2; continue
                    s.csi(*m.groups()); i = m.end(); continue
                if d in ']P_^X':  # OSC, DCS, APC, PM, SOS: skipped to BEL (OSC) or ESC \
                    j, e = i + 2, -1
                    while j < n:
                        if t[j] == '\x07' and d == ']': e = j + 1; break
                        if t[j] == '\x1b' and j + 1 < n and t[j + 1] == '\\': e = j + 2; break
                        j += 1
                    if e < 0: break
                    i = e; continue
                if d in '()*+-./#% NO':  # charsets, DEC line forms, SS2/SS3: one byte more
                    if i + 2 >= n: break
                    if d == '#' and t[i + 2] == '8': s.g = [['E'] * W for _ in range(H)]
                    i += 3; continue
                if d == '7': s.saved = (s.y, s.x)
                elif d == '8': s.go(*s.saved)
                elif d == 'M': s.ri()
                elif d == 'D': s.lf()
                elif d == 'E': s.x = 0; s.lf()
                elif d == 'c': s.reset()
                elif d in '=>\\': pass
                else: s.unh('ESC ' + repr(d))
                i += 2; continue
            if c == '\r': s.x = 0; s.wrap = False
            elif c in '\n\x0b\x0c': s.lf()
            elif c == '\b': s.go(s.y, s.x - 1)
            elif c == '\t': s.go(s.y, (s.x // 8 + 1) * 8)
            elif c < ' ' or '\x7f' <= c <= '\x9f': pass  # BEL, SO, SI, other controls, C1: no text effect
            else: s.put(c)
            i += 1
        s.pend = t[i:]
    def mode(s, p, ps, on):
        for v in ps:
            if p == '?' and v == 7: s.awm = on; s.wrap = s.wrap and on
            elif p == '?' and v in (47, 1047, 1049):
                if on and s.alt is None: s.alt = (s.g, s.y, s.x); s.g = s.blank(); s.wrap = False
                elif not on and s.alt is not None: s.g, y, x = s.alt; s.alt = None; s.go(y, x)
            elif p == '?' and v == 1048:
                if on: s.saved = (s.y, s.x)
                else: s.go(*s.saved)
            elif p == '?' and v in NOMODE: pass
            else: s.unh('CSI %s%d%s' % (p, v, 'h' if on else 'l'))
    def csi(s, p, raw, im, f):
        ps = [int(v.split(':')[0]) if v.split(':')[0] else 0 for v in raw.split(';')] if raw else []
        a = (ps[0] if ps else 0) or 1
        if (p, im, f) in NOFORM: return
        if im == '!' and f == 'p' and not p: s.awm = True; s.top, s.bot = 0, H - 1; s.saved = (0, 0); s.wrap = False; return
        if im or (p and not (p == '?' and f in 'JKhl')): s.unh('CSI ' + p + im + f); return
        if f in 'hl': s.mode(p, ps or [0], f == 'h'); return
        if f == 'A': s.go(max(s.y - a, s.top if s.y >= s.top else 0), s.x)
        elif f == 'B': s.go(min(s.y + a, s.bot if s.y <= s.bot else H - 1), s.x)
        elif f == 'C': s.go(s.y, s.x + a)
        elif f == 'D': s.go(s.y, s.x - a)
        elif f == 'E': s.go(s.y + a, 0)
        elif f == 'F': s.go(s.y - a, 0)
        elif f in ('G', '\x60'): s.go(s.y, a - 1)
        elif f in 'Hf': s.go(a - 1, ((ps[1] if len(ps) > 1 else 0) or 1) - 1)
        elif f == 'd': s.go(a - 1, s.x)
        elif f == 'J':
            v = ps[0] if ps else 0
            if v == 0: s.clr(s.y, s.x, W); rows = range(s.y + 1, H)
            elif v == 1: s.clr(s.y, 0, s.x + 1); rows = range(0, s.y)
            else: rows = range(H)
            for y in rows: s.clr(y, 0, W)
        elif f == 'K':
            v = ps[0] if ps else 0
            if v == 0: s.clr(s.y, s.x, W)
            elif v == 1: s.clr(s.y, 0, s.x + 1)
            else: s.clr(s.y, 0, W)
        elif f == 'X': s.clr(s.y, s.x, min(W, s.x + a))
        elif f == '@': r = s.g[s.y]; r[s.x:s.x] = [' '] * a; del r[W:]; s.wrap = False
        elif f == 'P': r = s.g[s.y]; del r[s.x:s.x + a]; r.extend([' '] * (W - len(r))); s.wrap = False
        elif f in 'LM':
            if s.top <= s.y <= s.bot: s.scroll(a if f == 'M' else -a, s.y, s.bot)
            s.x = 0; s.wrap = False
        elif f == 'S': s.scroll(a)
        elif f == 'T' and len(ps) <= 1: s.scroll(-a)
        elif f == 'r':
            t_, b_ = (ps[0] if ps else 0) or 1, (ps[1] if len(ps) > 1 else 0) or H
            if t_ < b_ <= H: s.top, s.bot = t_ - 1, b_ - 1; s.go(0, 0)
        elif f == 's': s.saved = (s.y, s.x)
        elif f == 'u': s.go(*s.saved)
        else: s.unh('CSI ' + f)
scr = Screen()
t0 = time.time()
pid, fd = pty.fork()
if pid == 0:
    os.execv(sys.argv[8], sys.argv[8:])
fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack('HHHH', H, W, 0, 0))
def read_for(sec):
    end = time.time() + sec * K
    while time.time() < end:
        r, _, _ = select.select([fd], [], [], 0.2 * K)
        if r:
            try: d = os.read(fd, 65536)
            except OSError: d = b''
            if not d: time.sleep(0.2 * K); continue
            scr.feed(d)
def screen(): return scr.text()
def flat(t): return re.sub(r'\s+', ' ', t).strip()
def selected(): return bool(selyes.search(screen()))
def key_(k): os.write(fd, k)
key = 'no key sent'; steady = False
if blind:
    read_for(10); first = screen(); key_(b'\r'); key = 'Enter sent blind'
else:
    read_for(5); s0, s1, i = None, screen(), 1
    while True:
        if s1 == s0 and trust.search(s1) and yes.search(s1): steady = True; break
        if i >= 16 or time.time() >= t0 + 20 * K: break
        read_for(1); s0, s1, i = s1, screen(), i + 1
    first = s1
    if not steady and trust.search(first) and yes.search(first) and not consent.search(first):
        key = 'not steady, no key sent'
    elif trust.search(first) and not consent.search(first):
        n = 0
        while True:
            now = screen()
            if not trust.search(now) or consent.search(now):  # vm-verify's fix round 1 item 2: checked before any Enter
                key = '%d Down sent, no Enter (%s)' % (n, 'consent text shown' if consent.search(now) else 'the trust prompt gone'); break
            if selected():
                key_(b'\r'); key = 'Enter sent on Yes after %d Down' % n; break
            if n >= moves or not yes.search(now):
                key = '%d Down sent, no Enter' % n; break
            key_(b'\x1b[B'); n += 1; read_for(1)
read_for(max(0, (t0 + 30 * K - time.time()) / K))
w, st = os.waitpid(pid, os.WNOHANG)
dead = w != 0
if not dead:
    os.kill(pid, signal.SIGTERM); time.sleep(1)
    if os.waitpid(pid, os.WNOHANG)[0] == 0: os.kill(pid, signal.SIGKILL); os.waitpid(pid, 0)
after = screen()
print(json.dumps({'dead': dead, 'status': os.WEXITSTATUS(st) if dead and os.WIFEXITED(st) else None,
  'signal': os.WTERMSIG(st) if dead and os.WIFSIGNALED(st) else None, 'key': key, 'first': flat(first)[-300:], 'after': flat(after)[-300:], 'first_full': first, 'after_full': after,
  'consent_after': bool(consent.search(after)), 'trust_after': bool(trust.search(after)), 'dialog_after': bool(dialog.search(after)), 'unhandled': scr.unhandled}))
`; }
async function interactive() {
  const TRUST = 'Quick safety check|Accessing workspace|Do you trust the files in this folder|Trust this folder[?]';
  const CONSENT = 'Consumer Terms|Privacy Policy|privacy settings';
  const DIALOG = 'enter to confirm|esc to (cancel|close)';
  const SEL = '❯';
  const YES = '([0-9]+[.] *)?Yes, I trust this folder';
  const TRUSTMOVES = 2;
  const ver = spawnSync(CLAUDE, ['--version'], { encoding: 'utf8', env: { ...SYS, HOME: HT } }).stdout.trim().split(' ')[0] || 'unknown';
  // One arm: a fresh trusted (or not) folder, claude.json as a used VM home (onboarding done, and the account's
  // oauthAccount entry, which `claude-vm signin` copies into the VM; made-up values), claude on the pty; blind: Enter
  // at 10 s whatever the screen (the old verify's rule). --screens <dir>: each arm's screens kept there, whole.
  async function arm(label, file, grove, { blind = false, untrusted = false } = {}) {
    await startProxy(file);
    stub.st.grove = grove;
    const wd = join(T, `work-${label.replace(/[^a-z]+/g, '-')}`);
    fs.mkdirSync(wd, { recursive: true });
    spawnSync('git', ['init', '-q', wd], { env: SYS });
    fs.writeFileSync(join(HL, '.claude.json'), JSON.stringify({ hasCompletedOnboarding: true, // the first-run mark alone, as vm-trust.py sets it
      numStartups: 5, lastReleaseNotesSeen: ver, oauthAccount: { accountUuid: '00000000-0000-4000-8000-000000000001',
        emailAddress: 'owner@example.com', organizationUuid: '00000000-0000-4000-8000-000000000002', organizationRole: 'admin',
        workspaceRole: null, organizationName: 'owner@example.com\'s Organization', displayName: 'Owner', billingType: 'stripe_subscription' },
      projects: untrusted ? {} : { [wd]: { hasTrustDialogAccepted: true, hasCompletedProjectOnboarding: true } } }));
    const n0 = lines().length, s0 = stub.st.seen.length;
    const r = await new Promise((res) => {
      const c = spawn('python3', ['-I', '-c', drive(), TRUST, CONSENT, DIALOG, blind ? '1' : '0', SEL, YES, String(TRUSTMOVES), CLAUDE],
        { env: { ...env(HL), TERM: 'xterm-256color' }, cwd: wd, stdio: ['ignore', 'pipe', 'pipe'] });
      let o = '', e = '';
      c.stdout.on('data', (d) => { o += d; }); c.stderr.on('data', (d) => { e += d; });
      c.on('close', () => { try { res(JSON.parse(o)); } catch { res({ error: `driver: ${(e || o).slice(-300)}` }); } });
    });
    if (r.error) return { label, out: r.error };
    if (SCREENS) fs.writeFileSync(join(SCREENS, `${ver}-${label.replace(/[^a-z]+/g, '-')}.txt`), `before the key:\n${r.first_full}\n\nafter:\n${r.after_full}\n`);
    let out;
    if (r.dead) out = `dead status ${r.status ?? '-'} signal ${r.signal ?? '-'}, ${r.key}`;
    else if (r.consent_after) out = `consent dialog, ${r.key}`;
    else if (r.trust_after) out = `trust prompt still shown, ${r.key}`;
    else if (r.dialog_after) out = `a dialog still shown, ${r.key}`;
    else out = `alive, ${r.key}`;
    if (r.unhandled?.length) out += ` (unhandled: ${r.unhandled.join(', ')})`;
    const reads = lines().slice(n0).filter((l) => (l.path || '').startsWith('/api/oauth/account/'))
      .map((l) => `${l.method} ${l.path} ${l.status ?? '-'}${l.local ? ' (proxy)' : ''} ${(l.events || []).join('|')}`.trim());
    const up = stub.st.seen.slice(s0).filter((x) => x.path.startsWith('/api/oauth/account/')).map((x) => `${x.method} ${x.path}`);
    return { label, out, detail: `settings: ${reads.join('; ') || 'not asked'}; stub saw: ${up.join('; ') || 'nothing'}; before the key: '...${r.first.slice(-160)}'; at 30 s: '...${r.after.slice(-200)}'` };
  }
  const arms = [];
  if (BEFORE) {
    arms.push(await arm('proxy as now', BEFORE, 'answered'));
    arms.push(await arm('proxy as now, blind Enter as the old verify', BEFORE, 'answered', { blind: true }));
  }
  arms.push(await arm('settings read, bare path', AFTER, 'answered'));
  arms.push(await arm('settings read, never answered', AFTER, 'never'));
  arms.push(await arm('settings read, folder not trusted', AFTER, 'answered', { untrusted: true }));
  for (const x of arms) console.log(`rehearse: interactive ${ver} (${x.label}): ${x.out}\nrehearse:   ${x.detail || ''}`);
  const o = Object.fromEntries(arms.map((x) => [x.label, x.out]));
  const h1 = [
    !BEFORE ? 'no --before arms' : null,
    BEFORE && !/^(dead|consent dialog)/.test(o['proxy as now']) ? 'proxy as now not dead or dialog' : null,
    BEFORE && !/^dead/.test(o['proxy as now, blind Enter as the old verify']) ? 'blind Enter did not end the session' : null,
    !/^alive/.test(o['settings read, bare path']) ? 'bare path read not alive' : null,
    o['settings read, never answered'] !== 'consent dialog, no key sent' ? 'never answered: no unanswered consent dialog' : null,
    !/^alive, Enter sent on Yes after [0-9]+ Down$/.test(o['settings read, folder not trusted']) ? 'trust prompt not answered to alive' : null,
  ].filter(Boolean);
  console.log(`rehearse: interactive ${ver} verdict: ${h1.length ? `H1 NOT shown (${h1.join('; ')})` : 'H1 holds'}`);
}
