#!/usr/bin/env python3
"""Sign-in proxy (G52 part 5; plan: .agent-runs/2026-12-07-g52-part5/plan.md, sections 3 and 4).

The real Claude sign-in stays here; the client (the VM, or the kit's throwaway user) holds only fakes.
A CONNECT proxy on 127.0.0.1 (the box: --listen on the VM bridge's address). A name under the 4 Anthropic suffixes is TLS-terminated with a leaf from the
kit CA (name-constrained to those suffixes) and relayed to the real host with system CA verification; any
other name is a blind tunnel, logged `unswapped`: with --tunnel-allow, only to the names listed (W107: github.com and
npm by name, which closes hole 9's shared-IP exit) and never to an address that is not global (the box's LAN).
Plain http (G52 hole 9, apt's only way out once the VM's direct one is closed): a GET or HEAD for http://NAME/... on
port 80 to a --tunnel-allow name, never an Anthropic one, relayed one request per connection and logged `http-relay`.
The swap rule (plan finding 1; the only places a real value ever enters a request): the Authorization
value of a current or previous fake, when the Host header equals the CONNECT host; and the fakes in an
identity-encoded POST body of at most 64 KiB to platform.claude.com (token refresh and revocation, D2).
A fake anywhere else is logged `fake-elsewhere` and sent unchanged, so the proxy is never an oracle.
Refresh (plan section 4): forwarded under one lock with the current real refresh token; the rotated real
pair and the new fakes are written to state.json (atomic) before the reply, whose real values become fakes.
Usage:
  proxy.py ca CA_DIR                    the kit CA and the leaf key (keys 0600)
  proxy.py leaf CA_DIR HOST             make (or reuse) HOST's leaf; prints its path
  proxy.py init --state-dir D --client-id C --scope S [--login CREDS --fake-login OUT] [--token FILE --fake-token OUT] [--fake-prefix P] [--fresh]
      the refresh pin (client id and scope) only from here, required unless --rehearsal; --fresh: a new sign-in (inflight, pin
      and seq cleared, every earlier real value moved to spent)
  proxy.py serve --state-dir D --ca-dir C --log L [--listen ADDR] [--port N] [--fake-lifetime S] [--pass-revoke (the kit: the client's revoke goes upstream)]
      [--tunnel-allow NAME... (exact, or .SUFFIX for the names under it)] [--client IP... (the only sources served; none: loopback only)]
      test only, accepted with --rehearsal alone: --upstream-map HOST=IP:PORT, --upstream-ca F, --offline,
      --expect-uid N, --fake-lifetime under 60, --crash-after-state-write, --replay-s N, --log-cap BYTES, --leaf-max N
  proxy.py revoke --state-dir D [--force]  ends the box's grant upstream, with serve stopped (W107 A11); --force: the grant
      is already dead upstream (400 invalid_grant), so it is only marked spent here, nothing sent. Prints per grant
      `revoke NAME: upstream STATUS[ ERROR][, kept]`, ERROR the reply's OAuth error code (W107 C4)
  proxy.py status --state-dir D --log F [--ca-dir C]  sign-in held, inflight, last refresh, refused upstream, the CA's and
      leaves' days left, alarms in 24 h (exit 1 on a problem, or the CA ending within 30 days)
  proxy.py scan --state-dir D --uid N [--root DIR...] [--tar -] [--procs] [--pid N...] [--extra F...] [--secret-file F...] [--sk-ant-skip DIR...]
serve also answers `GET /claude-usage` (origin form, from the client's address): how much of the plan's 5-hour and
weekly windows is used, read from the replies it relays and kept in memory only (vm-usage-todos part 1).
No token value (real, fake or upstream-issued) is ever printed or logged: fakes by 6 hex of their SHA-256,
upstream-issued values by 8 hex.
"""
import argparse, base64, calendar, collections, fcntl, hashlib, ipaddress, itertools, json, math, os, posixpath, re, secrets, signal, socket, socketserver, ssl, stat, subprocess, sys, tarfile, threading, time, zlib
from http import HTTPStatus
from urllib.parse import parse_qs, unquote

SUFFIXES = ('anthropic.com', 'claude.ai', 'claude.com', 'claudeusercontent.com')
PLATFORM = 'platform.claude.com'
MCP = 'mcp-proxy.anthropic.com'    # claude.ai connectors (A96 run 2: 401 on every call unswapped; W107, Claude's call: an Anthropic host)
SWAP_HOSTS = ('api.anthropic.com', 'claude.ai', PLATFORM, MCP)    # the only hosts an Authorization fake is swapped for (review fix 2)
NO_RECORD = (MCP,)    # replies relay connector output (third-party text): no value in them is recorded as upstream-issued
REFRESH_KEYS = ('grant_type', 'refresh_token', 'client_id', 'scope')    # A96 run 2's refresh body keys; any other is refused (W107 A11)
BODY_PATHS = ('/v1/oauth/token', '/v1/oauth/token/revoke')    # the only platform paths a body is swapped on (U1, U8)
LOG_CAP, LOG_KEEP, LEAF_MAX = 50 << 20, 3, 32    # the log rolls at LOG_CAP into .1 to .3 (W107 R2)
CA_DAYS, LEAF_DAYS, LEAF_RENEW = 1825, 90, 30 * 86400    # W107 R1: the CA lasts 5 years; a leaf 90 days, re-made under 30 left
MAX_CONN = 64    # W107 X4: open connections at once; past it a new one is closed at once
# W107 X1: on every swapped name (C3: not only api.anthropic.com) every path under /api/oauth/ is refused unless
# (method, path) matches one of these.
# The spec's two reads (profile, roles), then the reads and the validate call Claude Code made in A96 runs 1 and 2
# (2026-12-11; plugins, skills and marketplaces lists, skill downloads, referral eligibility, usage). Anything else,
# such as claude_cli/create_api_key, account or billing writes, never gets the real token.
ORG = r'/api/oauth/organizations/[0-9a-fA-F-]{36}'
OAUTH_ALLOW = tuple((m, re.compile(p)) for m, p in (
    ('GET', r'/api/oauth/profile'), ('GET', r'/api/oauth/claude_cli/roles'),
    ('POST', r'/api/oauth/validate'), ('GET', r'/api/oauth/usage'),
    ('GET', ORG + r'/(plugins/list-plugins|marketplaces|skills/list-skills|skills/[a-z0-9-]{1,64}/download|referral/eligibility)')))
# W107 X1: reply keys a credential may come under from Anthropic (Remote Control, A96 runs 1 and 2: environment_secret
# from /v1/environments/bridge, secret from work/poll with session_ingress_token packed inside it, cwk_cfg_key from
# /api/claude_cli/bootstrap; session_token: the stub's sessions). Any other CRED_KEY match in a recorded reply is refused.
RC_KEYS = re.compile(r'environment_secret|secret|session_ingress_token|session_token|cwk_cfg_key')
# W107 S6: the only paths (matched as sent, on a swapped host) whose replies may issue a credential: the ones that did in
# A96 run 2 (2026-12-11). Only there is a value under an RC key recorded, at any depth, and any other credential key
# refused. Every other reply is recorded nowhere and refused only for a credential key at its top level, so a nested
# one (a session transcript, a tool input) passes.
RC_PATHS = tuple(re.compile(p) for p in (r'/v1/environments/bridge', r'/v1/environments/[A-Za-z0-9_-]{1,128}/work/poll', r'/api/claude_cli/bootstrap'))
# W107 S6: SHA-256 of the strings the VM sent (targets, header values, scanned bodies) in its last SEEN_MAX values; such a
# value coming back later on an RC path is an echo, never recorded as issued. Bounded: a VM that sends more forgets the
# oldest (a known limit, docs/claude-vm.md section 11).
SEEN_MAX = 65536
SEEN_TOK = re.compile(rb'[A-Za-z0-9._~+/=-]{8,}')
# W107 X7/R8: the only WebSocket paths relayed on the swapped hosts (Claude Code's own pattern for its MCP session
# ingress; Remote Control itself is plain HTTP, A96 run 2). Frames are relayed unscanned.
WS_PATHS = (re.compile(r'/v2/session_ingress/mcp/ws/[A-Za-z0-9_-]{1,128}'),)
REFRESH_UA = 'signin-proxy/1'    # W107 X3: the refresh request's only User-Agent; nothing of the client's is sent
LABEL = re.compile(r'[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?')
CRED_KEY = re.compile(r'token|jwt|secret|credential|key', re.I)    # response keys whose values are recorded
SCAN_CAP, BODY_CAP, HEAD_CAP, REPLAY_S, MIN_ISSUED = 8 << 20, 64 << 10, 64 << 10, 60, 8
# vm-usage-todos part 1: the plan's usage windows, each its length in seconds, its utilization header (a fraction) and its
# reset header (epoch seconds). ASSUMED: Anthropic documents neither the names nor the units; a wrong one reads as
# unknown, and the answer's "headers" and "names" say what came instead. This table is the only place to change.
USAGE = {'five_hour': (18000, 'anthropic-ratelimit-unified-5h-utilization', 'anthropic-ratelimit-unified-5h-reset'),
         'seven_day': (604800, 'anthropic-ratelimit-unified-7d-utilization', 'anthropic-ratelimit-unified-7d-reset')}
USAGE_NAME = re.compile(r'anthropic-ratelimit-unified-[a-z0-9_-]{1,60}')
# A137: SHA-256 of the invented sign-ins written out in this repo's own tests (claude-vm-signin-proxy-kit.test.mjs): every
# clone and session worktree in the VM holds them, so the leak scan knows them, by exact value only. A real value is
# looked for first and apart from this list. A test fails when a tracked file holds one that is not here.
TEST_VALUES = frozenset((
    '44447b6b79200d2a0ee88d41c440527c695850c5de88700e5ac0334f696a8a31',
    'decb981a2e09e7ab033621535bf1f4dc6f7cb04369b82db66b1493b0bc631974',
    '49b966af7a5784bb1a8c6022fe4d66d46b816d90b26594b2899f4cfca594b8ac',))
EUID = os.geteuid()
CNF = """[req]
distinguished_name=dn
[dn]
[ca]
basicConstraints=critical,CA:TRUE,pathlen:0
keyUsage=critical,keyCertSign,cRLSign
nameConstraints=critical,""" + ','.join('permitted;DNS:' + s for s in SUFFIXES) + """
subjectKeyIdentifier=hash
[leaf]
basicConstraints=critical,CA:FALSE
keyUsage=critical,digitalSignature
extendedKeyUsage=serverAuth
authorityKeyIdentifier=keyid
"""
A = S = LOGFD = UPCTX = None
CAPPED = False
MAP, CTXS, CTX_AT, QUIET = {}, {}, {}, {}
LOG_LOCK, LEAF_LOCK, QUIET_LOCK, SEEN_LOCK = threading.Lock(), threading.Lock(), threading.Lock(), threading.Lock()
# The usage snapshot, never changed in place: {window: (percent, reset, clock when seen)}, {window: state}, names.
USED, USED_LOCK = ({}, dict.fromkeys(USAGE, 'none'), ()), threading.Lock()

def fail(code, msg):
    print(msg, file=sys.stderr)
    sys.exit(code)

def sha(v): return hashlib.sha256(v.encode('latin-1') if isinstance(v, str) else v).hexdigest()

def core(v): return re.sub(r'^sk-ant-[a-z0-9]+-', '', v)    # the random part, for the 16-char pieces

def valid_host(h):
    parts = h.split('.')
    return len(h) <= 253 and len(parts) >= 2 and all(LABEL.fullmatch(p) for p in parts)

def intercepted(h): return any(h == s or h.endswith('.' + s) for s in SUFFIXES)

def inference(target):
    """An inference path (/v1/messages*, /v1/complete): its reply is model output the client can steer, so no value
    in it is ever recorded as upstream-issued (run log 2026-12-07: a VM could otherwise get a value of its choosing
    passed). Matched after decoding, collapsing slashes and dot segments, anywhere in the target (absolute form too)."""
    p = posixpath.normpath(re.sub(r'/+', '/', unquote(target.partition('?')[0]).lower()))
    return re.search(r'/v\d+/(messages|complete)', p) is not None

def clock(): return time.clock_gettime(time.CLOCK_BOOTTIME)    # ages: no clock step moves it, a suspend counts

def note_usage(rh):
    """The usage windows in a model reply's head, into USED. A window counts only with each of its two headers there once
    and in range; else its older reading stays, with its older time, and its state names the headers at fault. Reads rh
    only, writes nothing out, and never raises: the relayed reply is the same whatever it finds."""
    global USED
    try:
        names = [h[0].lower() for h in rh if USAGE_NAME.fullmatch(h[0].lower())]
        if not names: return
        now, at = time.time(), clock()
        with USED_LOCK:
            read, state = dict(USED[0]), dict(USED[1])
            for k, (length, *pair) in USAGE.items():
                if not any(n in names for n in pair): continue
                u, r = (hget(rh, n) if names.count(n) == 1 else '' for n in pair)
                ok = (re.fullmatch(r'[0-9]{1,2}(\.[0-9]{1,20})?', u) is not None and float(u) <= 2,
                      re.fullmatch(r'[0-9]{10}', r) is not None and now < int(r) <= now + 2 * length)
                if all(ok): read[k], state[k] = (round(float(u) * 100, 2), int(r), at), 'ok'
                else: state[k] = 'unparsed: ' + ', '.join(n for n, good in zip(pair, ok) if not good)
            seen = tuple(sorted({n for n in names if n.endswith('utilization')})[:10]) or USED[2]
            USED = read, state, seen if any(v != 'ok' for v in state.values()) else ()
    except Exception: pass

def usage_answer():
    (read, state, names), at = USED, clock()
    return json.dumps({'version': 1, **{k: {'used_percentage': p, 'resets_at': r, 'age': math.ceil(at - seen)} for k, (p, r, seen) in read.items()},
                       'headers': state, 'names': names}).encode()

def openssl(*args):    # argv list, never a shell; only reached with a name that passed valid_host
    subprocess.run(['openssl', *args], check=True, capture_output=True, env={'PATH': '/usr/bin:/bin'})

def make_ca(d):
    os.makedirs(os.path.join(d, 'leaves'), 0o700, exist_ok=True)
    with open(os.path.join(d, 'openssl.cnf'), 'w') as f: f.write(CNF)
    old = os.umask(0o077)
    try:
        for k in ('ca.key', 'leaf.key'):
            openssl('genpkey', '-algorithm', 'EC', '-pkeyopt', 'ec_paramgen_curve:P-256', '-out', os.path.join(d, k))
        openssl('req', '-new', '-x509', '-key', os.path.join(d, 'ca.key'), '-subj', '/CN=signin-proxy-kit CA', '-days', str(CA_DAYS),
                '-config', os.path.join(d, 'openssl.cnf'), '-extensions', 'ca', '-out', os.path.join(d, 'ca.pem'))
    finally: os.umask(old)
    os.chmod(os.path.join(d, 'ca.pem'), 0o644)

def not_after(path):
    """The notAfter of the first certificate in a PEM file, in epoch seconds, or None when it cannot be read (W107 R1).
    Read from the DER directly: Certificate > tbsCertificate > [version], serial, signature, issuer, validity."""
    def tlv(b, i):    # (tag, start of contents, end of contents)
        tag, n = b[i], b[i + 1]; i += 2
        if n & 0x80: k = n & 0x7f; n = int.from_bytes(b[i:i + k], 'big'); i += k
        if i + n > len(b): raise ValueError('short')
        return tag, i, i + n
    try:
        with open(path) as f: der = ssl.PEM_cert_to_DER_cert(f.read().strip())
        i = tlv(der, tlv(der, 0)[1])[1]
        if der[i] == 0xa0: i = tlv(der, i)[2]
        for _ in range(3): i = tlv(der, i)[2]
        i = tlv(der, tlv(der, i)[1])[2]
        tag, a, b = tlv(der, i)
        if tag not in (0x17, 0x18): return None
        return calendar.timegm(time.strptime(der[a:b].decode('ascii'), '%y%m%d%H%M%SZ' if tag == 0x17 else '%Y%m%d%H%M%SZ'))
    except (OSError, ValueError, IndexError, UnicodeDecodeError): return None

def make_leaf(d, host):
    if not valid_host(host): raise ValueError('bad host')
    out = os.path.join(d, 'leaves', host + '.pem')
    with LEAF_LOCK:    # W107 R1: a cached leaf is re-made when it cannot be read or has under 30 days left
        if not os.path.exists(out) or (not_after(out) or 0) - time.time() < LEAF_RENEW:
            openssl('req', '-new', '-x509', '-key', os.path.join(d, 'leaf.key'), '-subj', '/CN=' + host, '-days', str(LEAF_DAYS),
                    '-config', os.path.join(d, 'openssl.cnf'), '-extensions', 'leaf', '-addext', 'subjectAltName=DNS:' + host,
                    '-CA', os.path.join(d, 'ca.pem'), '-CAkey', os.path.join(d, 'ca.key'), '-set_serial', str(secrets.randbits(63)),
                    '-out', out + '.tmp')
            os.replace(out + '.tmp', out)
    return out

def write_private(path, text):
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    os.fchmod(fd, 0o600)
    with os.fdopen(fd, 'w') as f: f.write(text)

class State:
    """real/state.json: the real pair, the current and previous fake pairs, the setup-token pair, the spent real
    values and a sequence number, in one atomic write (plan section 4). issued.hashes: SHA-256 of upstream-issued
    values (finding 2), one per line, fsync per append."""
    def __init__(s, d, prefix='fake-', fresh=False):
        s.dir, s.path, s.hashes = d, os.path.join(d, 'state.json'), os.path.join(d, 'issued.hashes')
        s.lock, s.replay, s.seen, s.seen_q = threading.Lock(), {}, set(), collections.deque()
        if os.path.exists(s.path + '.tmp') and not fresh:    # W195 E4: init --fresh replaces it (save, over)
            fail(1, f'refused: leftover {s.path}.tmp (a crash before the rename; the real refresh token may be spent upstream): run sudo claude-vm signin')
        s.st = {'prefix': prefix, 'seq': 0, 'real': None, 'cur': None, 'prev': None, 'token': None, 'spent': []}
        if os.path.exists(s.path):
            with open(s.path) as f: s.st = json.load(f)
        s.issued = set(open(s.hashes).read().split()) if os.path.exists(s.hashes) else set()
        s.remap()

    def remap(s):
        st, m, r2f = s.st, {}, {}
        for cls, p in (('fake-previous', st['prev']), ('fake-current', st['cur'])):
            if p and st['real']:
                for k in ('access', 'refresh'): m[p[k]], r2f[st['real'][k]] = (cls, st['real'][k], k), p[k]
        if st['token']: m[st['token']['fake']], r2f[st['token']['real']] = ('fake-current', st['token']['real'], 'token'), st['token']['fake']
        s.fmap, s.r2f, s.allreals = m, r2f, list(r2f) + [v for v in st['spent'] if v not in r2f]

    def save(s, st=None, over=False):    # st becomes the state only once it is on disk (review fix 1)
        # W195 E4: over (init --fresh, a leftover .tmp): written over it, and it stays when this fails, so serve still refuses
        st, tmp = s.st if st is None else st, s.path + '.tmp'
        try:
            with os.fdopen(os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_NOFOLLOW | (os.O_TRUNC if over else os.O_EXCL), 0o600), 'w') as f:
                json.dump(st, f); f.flush(); os.fsync(f.fileno())
            os.replace(tmp, s.path)
        except BaseException:
            if os.path.exists(tmp) and not over: os.unlink(tmp)
            raise
        dfd = os.open(s.dir, os.O_RDONLY)
        try: os.fsync(dfd)
        finally: os.close(dfd)
        s.st = st; s.remap()

    def mark(s, path):    # review fix 1: on disk before a swapped token request leaves; cleared once its reply is handled
        st = dict(s.st)
        if path: st['inflight'] = {'seq': st['seq'], 'path': path}
        else: st.pop('inflight', None)
        s.save(st)

    def newfake(s): return s.st['prefix'] + secrets.token_urlsafe(32)

    def classify(s, v):
        if v in s.fmap: return s.fmap[v][0], sha(v)[:6]
        if sha(v) in s.issued: return 'upstream-issued', sha(v)[:8]
        return ('fake-unknown' if v.startswith(s.st['prefix']) else 'foreign'), ''

    def has_fake(s, text): return any(f in text for f in s.fmap)

    def holds_real(s, b, pieces=False, vals=None):
        for v in s.allreals if vals is None else vals:
            if v.encode() in b: return True
            c = core(v)    # r2 fix 2: windows over the random part only; a known prefix would make each 502 a 3-character oracle
            if pieces and any(c[i:i + 16].encode() in b for i in range(len(c) - 15)): return True
        return False

    def mask(s, text):
        for v in list(s.fmap) + s.allreals: text = text.replace(v, '<token>')
        return text

    def saw(s, text, body=b''):
        """W107 S6: remembers what the VM sent: each token-shaped run in text (the target and header values), and each
        string in body when it is JSON (else each token-shaped run in it); at most SEEN_MAX, the oldest forgotten."""
        vals = {m.group() for m in SEEN_TOK.finditer(text)}
        def leaves(o):
            for v in (o.values() if isinstance(o, dict) else o if isinstance(o, list) else ()):
                if isinstance(v, str): vals.add(v.encode('utf-8', 'replace'))
                else: leaves(v)
        try: leaves(json.loads(body)) if body.strip() else None
        except (ValueError, RecursionError): vals.update(m.group() for m in SEEN_TOK.finditer(body))
        with SEEN_LOCK:
            for v in vals:
                if len(v) < MIN_ISSUED: continue
                h = hashlib.sha256(v).digest()[:16]
                if h in s.seen: continue
                s.seen.add(h); s.seen_q.append(h)
                if len(s.seen_q) > SEEN_MAX: s.seen.discard(s.seen_q.popleft())

    def echo(s, v, sent):    # a value the client itself sent, in this request or an earlier one (W107, S6)
        b = v.encode('utf-8', 'replace')
        if len(v) >= MIN_ISSUED and b in sent: return True
        with SEEN_LOCK: return hashlib.sha256(b).digest()[:16] in s.seen

    def record(s, v):    # a value Anthropic issued (finding 2); real values and fakes are never recorded
        if not isinstance(v, str) or len(v) < MIN_ISSUED or v in s.fmap or v in s.allreals: return
        try: hx = sha(v)
        except UnicodeEncodeError: return    # A137 step 13: text no header can carry (a session title packed beside the credential)
        if hx in s.issued: return
        s.issued.add(hx)
        fd = os.open(s.hashes, os.O_WRONLY | os.O_APPEND | os.O_CREAT, 0o600)
        try: os.write(fd, (hx + '\n').encode()); os.fsync(fd)
        finally: os.close(fd)

    def record_json(s, body, sent=b'', rc=True):
        """Returns (the key names recorded, the credential key names refused) of a JSON reply.
        rc (an RC_PATHS reply, W107 S6): the values under RC keys at any depth are recorded (and the leaves of one
        packed as base64 JSON); any other credential key, at any depth, is refused (W107 X1).
        Not rc (any other reply on a swapped host, inference and connector replies too, W107 C3/S6): nothing is
        recorded; a credential key at the top level is refused, an RC key's too; a nested one passes (a transcript,
        a tool input). Either way a value the client itself sent (now or earlier, echo()) is an echo: never recorded,
        never refused."""
        names, unknown = [], []
        def inner(v):    # A96 run 1: a credential packed as base64 JSON (work/poll "secret"); its leaves are issued too
            if len(v) > BODY_CAP: return None
            try: o = json.loads(base64.urlsafe_b64decode(v.replace('+', '-').replace('/', '_') + '=' * (-len(v) % 4)))
            except (ValueError, RecursionError): return None
            return o if isinstance(o, (dict, list)) else None
        def leaves(o):
            for v in (o.values() if isinstance(o, dict) else o if isinstance(o, list) else ()):
                if isinstance(v, str):
                    if not s.echo(v, sent): s.record(v)
                else: leaves(v)
        def walk(o):
            for k, v in (o.items() if isinstance(o, dict) else enumerate(o) if isinstance(o, list) else ()):
                if isinstance(v, str) and isinstance(k, str) and CRED_KEY.search(k):
                    if s.echo(v, sent): continue
                    if not rc or not RC_KEYS.fullmatch(k): unknown.append(k); continue
                    names.append(k); s.record(v)
                    if (d := inner(v)) is not None: leaves(d)
                elif rc: walk(v)
        try: j = json.loads(body)
        except (ValueError, RecursionError): return names, unknown
        try: walk(j)
        except RecursionError: unknown.append('(nested too deep)')    # A140: not looked through to the end: refused, never dropped
        return names, unknown

    def rotate(s, j):    # a 2xx refresh reply: written before anything is sent back (plan section 4)
        st = dict(s.st); st.pop('inflight', None); old = st['real']
        new = {'access': j['access_token'], 'refresh': j.get('refresh_token') or old['refresh'],
               'expires': int(time.time()) + int(j.get('expires_in') or 0)}
        cur = {'access': s.newfake(), 'refresh': s.newfake() if new['refresh'] != old['refresh'] else st['cur']['refresh']}
        st.update(real=new, prev=st['cur'], cur=cur, seq=st['seq'] + 1, spent=(st['spent'] + [old['access'], old['refresh']])[-20:])
        s.save(st)

def open_log(path): return os.open(path, os.O_WRONLY | os.O_APPEND | os.O_CREAT | os.O_NOFOLLOW | os.O_CLOEXEC, 0o640)

def log(**rec):
    """One JSON line. W107 R2: at LOG_CAP the file rolls (.2 to .3, .1 to .2, the log to .1, the oldest dropped) and a
    new one is opened, so the alarms after a full log are still written. A roll that fails writes one log-cap line
    (an alarm) and the log stops, as before: never a file without bound."""
    global CAPPED, LOGFD
    if LOGFD is None or CAPPED: return
    line = (json.dumps({'t': round(time.time(), 3), **rec}) + '\n').encode()
    with LOG_LOCK:
        size = os.fstat(LOGFD).st_size
        if size and size + len(line) > LOG_CAP:
            try:
                for i in range(LOG_KEEP - 1, 0, -1):
                    if os.path.exists(f'{A.log}.{i}'): os.replace(f'{A.log}.{i}', f'{A.log}.{i + 1}')
                os.replace(A.log, A.log + '.1'); fd = open_log(A.log); os.close(LOGFD); LOGFD = fd
            except OSError:
                CAPPED, line = True, (json.dumps({'t': round(time.time(), 3), 'events': ['log-cap']}) + '\n').encode()
        os.write(LOGFD, line)

def read_head(f):
    head = b''
    while True:
        line = f.readline(HEAD_CAP + 1)
        if not line:
            if head: raise ConnectionError('eof in head')
            return None
        head += line
        if line in (b'\r\n', b'\n') and head.strip(): return head
        if len(head) > HEAD_CAP: raise ValueError('head over cap')

def parse(head):
    lines = head.decode('latin-1').strip('\r\n').split('\r\n')
    hdrs = []
    for raw in lines[1:]:
        n, sep, v = raw.partition(':')
        if not sep or not n.strip(): raise ValueError('bad header')
        hdrs.append([n.strip(), v.strip(), raw])    # raw kept: unchanged headers go out byte-identical
    return lines[0], hdrs

def hget(hdrs, name): return next((h[1] for h in hdrs if h[0].lower() == name), '')
def without(hdrs, *names): return [h for h in hdrs if h[0].lower() not in names]
def build(line, hdrs): return (line + '\r\n' + ''.join((h[2] if h[2] is not None else f'{h[0]}: {h[1]}') + '\r\n' for h in hdrs) + '\r\n').encode('latin-1')

def exact(f, n):
    while n > 0:
        d = f.read1(min(n, 65536))
        if not d: raise ConnectionError('short body')
        n -= len(d); yield d, d

def body_pieces(f, hdrs, response):
    """(wire bytes, payload bytes) of one body: chunked, Content-Length, or (a response) until close."""
    te, cl = hget(hdrs, 'transfer-encoding').lower(), hget(hdrs, 'content-length')
    if 'chunked' in te:
        while True:
            line = f.readline(1024)
            if not line.endswith(b'\n'): raise ConnectionError('bad chunk')
            n = int(line.split(b';')[0].strip(), 16)
            if n == 0:
                while (t := f.readline(8192)) not in (b'\r\n', b'\n', b''): line += t
                yield line + t, b''; return
            yield line, b''
            yield from exact(f, n)
            yield f.read(2), b''
    elif cl: yield from exact(f, int(cl))
    elif response:
        while d := f.read1(65536): yield d, d

def drain(rf, hdrs):
    n = 0
    for raw, _ in body_pieces(rf, hdrs, False):
        n += len(raw)
        if n > SCAN_CAP: break

class Dec:
    """Decodes a body for detection only, up to SCAN_CAP decoded (plan section 3); wire bytes never change here."""
    def __init__(s, enc):
        enc = (enc or 'identity').strip().lower(); s.buf, s.why = bytearray(), None
        s.z = zlib.decompressobj(47) if enc in ('gzip', 'x-gzip') else zlib.decompressobj() if enc == 'deflate' else None
        if enc not in ('identity', 'gzip', 'x-gzip', 'deflate'): s.why = 'encoding ' + enc[:20]

    def feed(s, d):
        if s.why or not d: return
        try: d = s.z.decompress(s.z.unconsumed_tail + d, SCAN_CAP + 1 - len(s.buf)) if s.z else d
        except zlib.error: s.why = 'decode error'; return
        s.buf += d
        if len(s.buf) > SCAN_CAP: s.why, s.buf = 'cap', bytearray()

def zpieces(z, d, last=False):
    """Decoded output of d in pieces of at most 1 MiB (a small gzip body never expands in memory at once)."""
    while d:
        out = z.decompress(d, 1 << 20); d = z.unconsumed_tail
        if out: yield out
    if last and (out := z.flush()): yield out

class Scrub:
    """W107 A10: a reply that cannot be held whole (a stream, past SCAN_CAP) is decoded on the fly, each real value
    replaced by its fake, and sent on chunked as identity. Only a suffix that could begin a real value, or a 16-character
    piece of one, is held back, so a stream's events still flow. A real value with no fake (a spent one) or a piece: the
    connection is cut, so nothing real ever leaves. The values are re-read after a rotation."""
    def __init__(s, enc):
        enc = (enc or 'identity').strip().lower()
        s.z = zlib.decompressobj(47) if enc in ('gzip', 'x-gzip') else zlib.decompressobj() if enc == 'deflate' else None
        s.ok, s.tail, s.seq, s.replaced = enc in ('identity', 'gzip', 'x-gzip', 'deflate'), b'', None, 0

    def load(s):
        s.seq = S.st['seq']
        s.reps = [(r.encode(), f.encode()) for r, f in S.r2f.items()]
        s.reals = [v.encode() for v in S.allreals]
        s.cores = [core(v).encode() for v in S.allreals]
        s.longest = max((len(r) for r in s.reals), default=0)
        pieces = {c[i:i + 16] for c in s.cores for i in range(len(c) - 15)} | set(s.reals)
        s.bad = re.compile(b'|'.join(re.escape(x) for x in sorted(pieces, key=len, reverse=True))) if pieces else None

    def hold(s, b):
        for k in range(min(len(b), s.longest), 0, -1):
            x = b[-k:]
            if any(r.startswith(x) for r in s.reals) or (k < 16 and any(x in c for c in s.cores)): return k
        return 0

    def feed(s, d, last=False):
        """Bytes to send now, or None: a real value that cannot be replaced (cut the connection). zlib.error propagates."""
        if s.seq != S.st['seq']: s.load()
        b = s.tail + (b''.join(zpieces(s.z, d, last)) if s.z else d)
        for r, f in s.reps:
            if r in b: s.replaced += 1; b = b.replace(r, f)
        k = 0 if last else s.hold(b)
        if s.bad and any(m.start() < len(b) - k for m in s.bad.finditer(b)): return None    # the held suffix is checked once complete
        s.tail = b[len(b) - k:] if k else b''
        return b[:len(b) - k]

def elide(target):
    p, q, qs = target.partition('?')
    return S.mask(p[:300] + (q + '&'.join(x.split('=')[0] + '=' for x in qs.split('&')) if q else ''))[:400]

def local(t, code, rec, event, body=b''):
    rec.update(status=code, local=True); rec['events'].append(event); log(**rec)
    t.sendall(f'HTTP/1.1 {code} {HTTPStatus(code).phrase}\r\nContent-Length: {len(body)}\r\nConnection: close\r\n\r\n'.encode() + body)
    return False

# G52 hole 9 fix S1: the proxy connects over IPv4 only (the box's wall drops its user's IPv6, and its private,
# loopback and router addresses, claude-vm-wall.nft): a name is resolved to IPv4 addresses alone, tried in order.
def open4(dest, timeout):
    h, p = dest
    try: ipaddress.ip_address(h); lit = True
    except ValueError: lit = False
    if lit: return socket.create_connection(dest, timeout=timeout)
    err = OSError(f'{h}: no IPv4 address')
    for *_, sa in socket.getaddrinfo(h, p, family=socket.AF_INET, type=socket.SOCK_STREAM):
        s = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        try: s.settimeout(timeout); s.connect(sa); return s
        except OSError as e: s.close(); err = e
    raise err

def upstream(host):
    if A.offline and host not in MAP: raise ConnectionRefusedError('offline: not mapped')
    return UPCTX.wrap_socket(open4(MAP.get(host, (host, 443)), 300), server_hostname=host)

def server_ctx(host):    # W107 R1: re-checked once a day, so a long-running proxy renews its leaves too
    if host not in CTXS or time.time() - CTX_AT.get(host, 0) > 86400:
        ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
        ctx.load_cert_chain(make_leaf(A.ca_dir, host), os.path.join(A.ca_dir, 'leaf.key'))
        ctx.set_alpn_protocols(['http/1.1']); CTXS[host], CTX_AT[host] = ctx, time.time()
    return CTXS[host]

def relay(a, b, ra=None, rb=None):
    """Copies both ways until one side ends; ra and rb are buffered readers that may hold bytes already read."""
    n = [0, 0]
    def pipe(src, dst, i):
        try:
            while d := (src.read1(65536) if hasattr(src, 'read1') else src.recv(65536)): dst.sendall(d); n[i] += len(d)
        except OSError: pass
        for x in (a, b):
            try: x.shutdown(socket.SHUT_RDWR)
            except OSError: pass
    th = threading.Thread(target=pipe, args=(rb or b, a, 1), daemon=True); th.start()
    pipe(ra or a, b, 0); th.join()
    return n

class Handler(socketserver.BaseRequestHandler):
    def handle(self):
        c = self.request; c.settimeout(600)
        try:
            f = c.makefile('rb', buffering=0); head = read_head(f) or b'x'; line, hdrs = parse(head); f.close()
        except (ValueError, OSError): return
        method, target = (line.split(' ') + ['', ''])[:2]
        if method != 'CONNECT' and target[:7].lower() == 'http://': return plain(c, head, line, hdrs)    # G52 hole 9: apt
        if line == 'GET /claude-usage HTTP/1.1':    # vm-usage-todos: read-only, nothing sent on, not logged
            body = usage_answer()
            c.sendall(f'HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {len(body)}\r\nConnection: close\r\n\r\n'.encode() + body); return
        host, _, port = target.rpartition(':'); host = host.lower()
        if method != 'CONNECT' or port != '443' or not valid_host(host):    # before any openssl call (F22)
            log(events=['bad-target'], length=len(target)); c.sendall(b'HTTP/1.1 400 Bad Request\r\nContent-Length: 0\r\n\r\n'); return
        if not intercepted(host) or (host not in SWAP_HOSTS and host not in CTXS and len(CTXS) >= LEAF_MAX): return tunnel(c, host)
        c.sendall(b'HTTP/1.1 200 Connection established\r\n\r\n')
        try: t = server_ctx(host).wrap_socket(c, server_side=True)
        except (ssl.SSLError, OSError, subprocess.CalledProcessError) as e: return log(host=host, events=['client-tls ' + type(e).__name__])
        try:
            rf = t.makefile('rb')
            while (head := read_head(rf)) and one(t, rf, host, head): pass
        except Exception as e: log(host=host, events=['error ' + type(e).__name__])
        finally: t.close()

def allowed(host):
    return A.tunnel_allow is None or any(host == n or (n.startswith('.') and host.endswith(n)) for n in A.tunnel_allow)

# Fix S1: NAT64 (64:ff9b::/96) and 6to4 (2002::/16) carry an IPv4 address inside; never taken (with IPv4 only
# they never come back from the lookup; kept as a second check).
WRAPPED6 = (ipaddress.ip_network('64:ff9b::/96'), ipaddress.ip_network('2002::/16'))

def public_addr(host):
    """The first IPv4 address of host if every address it resolves to is global, else None (a name pointed at the LAN)."""
    try: infos = socket.getaddrinfo(host, 443, family=socket.AF_INET, type=socket.SOCK_STREAM)
    except OSError: return None
    addrs = [i[4][:2] for i in infos]
    if any(isinstance(x := ipaddress.ip_address(a[0].split('%')[0]), ipaddress.IPv6Address) and any(x in n for n in WRAPPED6) for a in addrs): return None
    return addrs[0] if addrs and all(ipaddress.ip_address(a[0].split('%')[0]).is_global for a in addrs) else None

def tunnel(c, host):
    if not intercepted(host) and not allowed(host):
        log(host=host, events=[f'unswapped {host}:443 refused (not allowed)'])
        return c.sendall(b'HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\n\r\n')
    if A.offline and host not in MAP:
        log(host=host, events=[f'unswapped {host}:443 refused (offline)'])
        return c.sendall(b'HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\n\r\n')
    dest = MAP.get(host) or (public_addr(host) if A.tunnel_allow is not None else (host, 443))
    if dest is None:
        log(host=host, events=[f'unswapped {host}:443 refused (not a global address)'])
        return c.sendall(b'HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\n\r\n')
    try: u = open4(dest, 30)
    except OSError as e:
        log(host=host, events=[f'unswapped {host}:443 connect {type(e).__name__}'])
        return c.sendall(b'HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\n\r\n')
    c.sendall(b'HTTP/1.1 200 Connection established\r\n\r\n'); c.settimeout(None); u.settimeout(None)
    with u: up, down = relay(c, u)
    log(host=host, events=[f'unswapped {host}:443'], bytes_up=up, bytes_down=down)

# G52 hole 9: with the VM's direct web way closed (SIGNIN_PROXY=on), apt reaches its mirrors over plain http through
# here: GET or HEAD only, an absolute http:// URI on port 80, no body, a name --tunnel-allow lists (none given: nothing)
# and never an Anthropic name (those only ever go through the swap, over TLS). One request per connection: the
# request is rebuilt (origin form, hop-by-hop and Proxy-* headers dropped, Host set, Connection: close), nothing
# the client sends after its head goes upstream, and the reply is relayed as is (no swap, no scan) up to the
# upstream's close. Same client check, connection cap and timeouts as a CONNECT.
HOP = ('connection', 'keep-alive', 'te', 'trailer', 'transfer-encoding', 'upgrade', 'host', 'expect')
TOKEN = re.compile(r"[!#$%&'*+.^_`|~0-9A-Za-z-]+")
PATH_OK = re.compile(r'/[\x21-\x7e]*')

def plain(c, head, line, hdrs):
    def no(code, why, host=None, extra=b''):
        log(**({'host': host} if host else {}), events=[f'http-relay {host or "-"} refused ({why})'], status=code)
        c.sendall(f'HTTP/1.1 {code} {HTTPStatus(code).phrase}\r\n'.encode() + extra + b'Content-Length: 0\r\nConnection: close\r\n\r\n')
    parts = line.split(' ')
    if len(parts) != 3 or parts[2] not in ('HTTP/1.0', 'HTTP/1.1'): return no(400, 'request line')
    method, target, ver = parts
    auth, _, path = target[7:].partition('/'); path = '/' + path
    host, _, port = auth.rpartition(':') if ':' in auth else (auth, '', ''); host = host.lower()
    if '@' in auth or port not in ('', '80') or not valid_host(host) or not PATH_OK.fullmatch(path): return no(400, 'target')
    if b'\r' in head.replace(b'\r\n', b'') or b'\n' in head.replace(b'\r\n', b''): return no(400, 'line ends', host)
    if any(not TOKEN.fullmatch(h[2].partition(':')[0]) or any(ord(ch) < 32 and ch != '\t' or ord(ch) == 127 for ch in h[1]) for h in hdrs):
        return no(400, 'header', host)
    if method not in ('GET', 'HEAD'): return no(405, 'method', host, b'Allow: GET, HEAD\r\n')
    if any(h[0].lower() == 'transfer-encoding' or (h[0].lower() == 'content-length' and h[1] != '0') for h in hdrs): return no(400, 'body', host)
    if intercepted(host): return no(403, 'anthropic', host)
    if A.tunnel_allow is None or not allowed(host): return no(403, 'not allowed', host)
    if A.offline and host not in MAP: return no(502, 'offline', host)
    a = MAP.get(host) or public_addr(host)
    if a is None: return no(502, 'not a global address', host)
    named = {x.strip().lower() for h in hdrs if h[0].lower() == 'connection' for x in h[1].split(',')}
    keep = [h for h in hdrs if (k := h[0].lower()) not in HOP and k not in named and not k.startswith('proxy-')]
    try: u = open4(a if host in MAP else (a[0], 80), 30)
    except OSError as e: return no(502, 'connect ' + type(e).__name__, host)
    n, code = 0, 0
    with u:
        try:
            u.settimeout(600)
            u.sendall(build(f'{method} {path} {ver}', keep + [['Host', host, None], ['Connection', 'close', None]]))
            uf = u.makefile('rb', buffering=0); rhead = read_head(uf); rline, rh = parse(rhead or b'x')
            code = int(rline.split(' ')[1]) if rhead and re.fullmatch(r'HTTP/1\.[01] [1-5][0-9][0-9]( .*)?', rline) else 0
            if not code: return no(502, 'reply head', host)
            c.sendall(build(rline, [h for h in rh if (k := h[0].lower()) not in ('connection', 'keep-alive') and not k.startswith('proxy-')]
                            + [['Connection', 'close', None]]))
            while d := u.recv(65536): c.sendall(d); n += len(d)
        except (ValueError, OSError) as e:
            if not code: return no(502, 'reply ' + type(e).__name__, host)
            log(host=host, events=[f'http-relay {host} cut {type(e).__name__}'], status=code, bytes_down=n); return
    log(host=host, events=[f'http-relay {host} {code}'], status=code, bytes_down=n)

def one(t, rf, host, head):
    """One request on an intercepted connection; returns whether to read another."""
    line, hdrs = parse(head)
    method, target = (line.split(' ') + ['', ''])[:2]
    rec = {'host': host, 'method': method[:16], 'path': elide(target), 'creds': {}, 'events': []}
    ev, qclose = rec['events'], 'close' in hget(hdrs, 'connection').lower()
    def refuse(code, event, body=b''): drain(rf, hdrs); return local(t, code, rec, event, body)
    names = [h[0].lower() for h in hdrs]
    if (not target.startswith('/') or names.count('host') != 1 or b'\n' in head.replace(b'\r\n', b'') or b'\r' in head.replace(b'\r\n', b'')
            or any(h[2][:1] in (' ', '\t') for h in hdrs) or names.count('content-length') > 1
            or ('content-length' in names and 'transfer-encoding' in names) or not re.fullmatch(r'\d*', hget(hdrs, 'content-length'))):
        return local(t, 400, rec, 'bad-request-shape')    # review fix 2 (A5); the body is not read, the connection closes
    swap = host in SWAP_HOSTS
    hh = hget(hdrs, 'host').lower()
    if (hh.rsplit(':', 1)[0] if ':' in hh else hh) != host: return refuse(421, 'host-mismatch')
    rawp = target.partition('?')[0]    # matched as sent: an encoded or dotted form of an allowed path is refused
    norm = posixpath.normpath(re.sub(r'/+', '/', unquote(rawp).lower()))
    # W107 X1, C3: on every swapped host (normalized, so an encoded or dotted form is caught; the allowlist matches the
    # path as sent, so such a form of an allowed path is refused too)
    if swap and (norm + '/').startswith('/api/oauth/') and not any(method == m and rx.fullmatch(rawp) for m, rx in OAUTH_ALLOW):
        return refuse(403, f'oauth-path-refused {method[:8]} {rec["path"][:120]}')
    te, cl = hget(hdrs, 'transfer-encoding').lower(), hget(hdrs, 'content-length')
    has_body = 'chunked' in te or cl not in ('', '0')
    is_platform = host == PLATFORM and method == 'POST' and has_body
    if swap and (norm + '/').startswith('/v1/oauth/') and not is_platform:
        return refuse(403, f'oauth-path-refused {method[:8]} {rec["path"][:120]}')    # W107 X1: token calls only through platform()
    ws = not swap or any(rx.fullmatch(rawp) for rx in WS_PATHS)
    if not ws and (hget(hdrs, 'upgrade') or 'upgrade' in hget(hdrs, 'connection').lower()):
        return refuse(403, f'upgrade-refused {rec["path"][:120]}')    # W107 X7/R8
    sent = (target + '\n' + '\n'.join(h[1] for h in hdrs)).encode('latin-1', 'replace')
    for h in hdrs:
        ln = h[0].lower()
        if ln not in ('authorization', 'x-api-key', 'cookie'):
            if S.has_fake(h[1]): ev.append(f'fake-elsewhere {host}{rec["path"]} header {ln}')
            continue
        items = [(ln, h[1])] if ln != 'cookie' else [('cookie ' + S.mask(p.partition('=')[0].strip())[:40], p.partition('=')[2].strip()) for p in h[1].split(';') if p.strip()]
        for name, v in items:
            pre = v[:7] if ln == 'authorization' and v[:7].lower() == 'bearer ' else ''
            tok = v[len(pre):]
            cls, i = S.classify(tok)
            rec['creds'][name] = f'{cls}:{i}' if i else cls
            if cls == 'foreign': return refuse(403, 'foreign ' + name)
            if cls == 'fake-unknown': return refuse(401, 'fake-unknown ' + name)
            if cls.startswith('fake-') and ln == 'authorization' and S.fmap[tok][2] == 'refresh': return refuse(403, 'fake-refresh-in-auth')
            if cls.startswith('fake-') and ln == 'authorization' and swap:
                h[1], h[2] = pre + S.fmap[tok][1], None
                rec['swapped'] = ['authorization']
            elif cls.startswith('fake-'): ev.append(f'fake-elsewhere {host}{rec["path"]} {name}')
    if S.has_fake(target): ev.append(f'fake-elsewhere {host}{rec["path"]} url')
    for h in hdrs:    # review fix 2 (N8): only encodings the scan can read
        if h[0].lower() == 'accept-encoding' and {x.split(';')[0].strip().lower() for x in h[1].split(',')} - {'gzip', 'x-gzip', 'deflate', 'identity', ''}:
            h[1], h[2] = 'gzip, deflate', None; ev.append('ae-narrowed')
    rec['creds'] = rec['creds'] or 'no-auth'
    if is_platform: return platform(t, rf, host, line, hdrs, rec, refuse) and not qclose
    try: u = upstream(host)
    except OSError as e: return refuse(502, 'upstream ' + type(e).__name__)
    with u:
        u.sendall(build(line, hdrs)); dec = Dec(hget(hdrs, 'content-encoding'))
        for raw, data in body_pieces(rf, hdrs, False): u.sendall(raw); dec.feed(data)
        rbody = b''
        if has_body and dec.why: rec['not_scanned_request'] = dec.why
        elif has_body:
            rbody = bytes(dec.buf)
            if S.has_fake(dec.buf.decode('latin-1')): ev.append(f'fake-elsewhere {host}{rec["path"]} body')
            if S.holds_real(rbody): ev.append('REAL VALUE FROM CLIENT')
        infer = inference(target)
        # W107 S6: what the VM sends is remembered (an inference body is model context, often megabytes: left out, so it
        # cannot flush the memory; an RC reply never carries one back), so it can never come back as issued
        if swap and not infer: S.saw(sent, rbody)
        sent += b'\n' + rbody
        rc = swap and host not in NO_RECORD and not infer and any(rx.fullmatch(rawp) for rx in RC_PATHS)
        mode = 'rc' if rc else 'top' if swap else None    # W107 C3/S6: what record_json does with the reply
        return response(t, rf, u, method, rec, qclose, mode, swap and host not in NO_RECORD, ws, sent, infer and host == 'api.anthropic.com')

def response(t, rf, u, method, rec, qclose, mode, cookies=True, ws=False, sent=b'', usage=False):
    """mode (W107 C3/S6): 'rc' an RC_PATHS reply, its RC keys recorded; 'top' any other reply on a swapped host
    (inference and connector replies too), nothing recorded, a top-level credential key refused; None (a host outside
    SWAP_HOSTS, which never got a real value) neither. A stream or a reply past SCAN_CAP is never parsed, so neither
    check reaches it (a known limit, docs/claude-vm.md section 11).
    cookies: Set-Cookie values are recorded (False only outside SWAP_HOSTS; the model cannot write reply headers, r2 fix 6).
    ws: a 101 reply may be relayed (W107 X7/R8). sent: what the client sent, never recorded as issued (W107).
    usage: a model reply, its usage headers noted (vm-usage-todos part 1)."""
    urf = u.makefile('rb')
    while True:
        head = read_head(urf)
        if not head: raise ConnectionError('no reply')
        if S.holds_real(head, pieces=True): return local(t, 502, rec, 'real-in-reply-head')    # review fix 2 (A10)
        line, rh = parse(head); status = rec['status'] = int(line.split(' ')[1])
        if not (100 <= status < 200 and status != 101): break
        t.sendall(head)
    if usage: note_usage(rh)
    for h in rh if cookies else ():
        if h[0].lower() == 'set-cookie':
            name, _, val = h[1].split(';')[0].partition('=')
            if not S.echo(val.strip(), sent): S.record(val.strip())    # W107: never an echo of the request
            rec.setdefault('keys', []).append('set-cookie ' + S.mask(name.strip())[:40])
    close = qclose or 'close' in hget(rh, 'connection').lower()
    if status == 101 and not ws: return local(t, 502, rec, 'upgrade-refused reply 101')    # W107 X7/R8
    if status == 101:    # WebSocket: headers were handled above; frames relayed unchanged and unscanned (U4; a known limit)
        t.sendall(head); rec['events'].append('websocket: frames relayed unchanged'); log(**rec)
        t.settimeout(None); u.settimeout(None); relay(t, u, rf, urf)
        return False
    if method == 'HEAD' or status in (204, 304):
        t.sendall(head); log(**rec); return not close
    enc = hget(rh, 'content-encoding')
    close = close or ('chunked' not in hget(rh, 'transfer-encoding').lower() and not hget(rh, 'content-length'))
    pieces, dec, raw, pay, n = body_pieces(urf, rh, True), Dec(enc), [], [], 0
    if 'text/event-stream' in hget(rh, 'content-type').lower(): dec.why = 'stream'
    if not dec.why:
        for r, d in pieces:
            raw.append(r); pay.append(d); n += len(r); dec.feed(d)
            if n > SCAN_CAP: dec.why = 'cap'; break
    if dec.why in ('stream', 'cap') and Scrub(enc).ok: return scrubbed(t, line, rh, enc, pay, pieces, rec, dec.why) and not close
    if dec.why:    # other encodings, a decode error: passed unchanged, logged (Accept-Encoding is narrowed, so rare)
        t.sendall(head + b''.join(raw))
        for r, _ in pieces: t.sendall(r); n += len(r)
        rec.update(not_scanned=dec.why, bytes=n); log(**rec); return not close
    body = bytes(dec.buf); rec['bytes'] = n
    keys, unknown = S.record_json(body, sent, mode == 'rc') if mode else ([], [])    # never from model output (inference())
    if keys: rec.setdefault('keys', []).extend(S.mask(k)[:40] for k in keys)
    if unknown: return local(t, 502, rec, 'credential-key-unknown ' + ' '.join(sorted({S.mask(k)[:40] for k in unknown}))[:200])    # W107 X1
    out = head + b''.join(raw)
    if S.holds_real(body, pieces=True):
        for real, fake in S.r2f.items(): body = body.replace(real.encode(), fake.encode())
        if enc.strip().lower() not in ('', 'identity') or S.holds_real(body, pieces=True):
            return local(t, 502, rec, 'real-in-reply not replaceable')
        out = build(line, without(rh, 'content-length', 'transfer-encoding') + [['Content-Length', str(len(body)), None]]) + body
        rec['events'].append('real-in-reply replaced by fakes')
    t.sendall(out); log(**rec)
    return not close

def scrubbed(t, line, rh, enc, pay, pieces, rec, why):
    """W107 A10: a stream or a reply past the cap, re-sent chunked through a Scrub; returns whether it ended whole."""
    sc, n = Scrub(enc), 0
    t.sendall(build(line, without(rh, 'content-length', 'transfer-encoding', 'content-encoding') + [['Transfer-Encoding', 'chunked', None]]))
    rec['scrubbed'] = why
    def cut(event): rec['events'].append(event); rec['bytes'] = n; log(**rec); return False
    try:
        for d in itertools.chain(pay, (d for _, d in pieces)):    # each piece as it comes: a tuple here read an open stream to its end first
            out = sc.feed(d); n += len(d)
            if out is None: return cut('real-in-stream: cut')
            if out: t.sendall(b'%x\r\n' % len(out) + out + b'\r\n')
        out = sc.feed(b'', last=True)
        if out is None: return cut('real-in-stream: cut')
        t.sendall((b'%x\r\n' % len(out) + out + b'\r\n' if out else b'') + b'0\r\n\r\n')
    except zlib.error: return cut('stream decode error: cut')
    if sc.replaced: rec['events'].append('real-in-reply replaced by fakes')
    rec['bytes'] = n; log(**rec)
    return True

def body_keys(b):
    try:
        j = json.loads(b)
        return sorted(j) if isinstance(j, dict) else [type(j).__name__]
    except ValueError: return sorted(parse_qs(b.decode('latin-1'), keep_blank_values=True))

def platform(t, rf, host, line, hdrs, rec, refuse):
    """A POST with a body to platform.claude.com (D2: token exchange, refresh, revocation; plan section 4)."""
    cl = hget(hdrs, 'content-length')
    if cl and int(cl) > BODY_CAP: return refuse(413, 'platform body over 64 KiB')
    if hget(hdrs, 'content-encoding').strip().lower() not in ('', 'identity'): return refuse(415, 'platform body encoded')
    body = b''
    for _, d in body_pieces(rf, hdrs, False):
        body += d
        if len(body) > BODY_CAP: return local(t, 413, rec, 'platform body over 64 KiB')
    txt = body.decode('latin-1')
    found = sorted(f for f in S.fmap if f in txt)
    rec.update(ctype=hget(hdrs, 'content-type')[:60], body_keys=S.mask(' '.join(body_keys(body)))[:300])
    if any(m not in S.fmap for m in re.findall(re.escape(S.st['prefix']) + r'[A-Za-z0-9_-]+', txt)):
        return local(t, 400, rec, 'fake-unknown body', b'{"error":"invalid_grant"}')
    h2 = without(hdrs, 'content-length', 'transfer-encoding') + [['Content-Length', str(len(body)), None]]
    path = line.split(' ')[1].partition('?')[0]
    S.saw(line.encode('latin-1', 'replace'), body)    # W107 S6 (the headers here already hold a swapped value)
    if rec.get('swapped') and path not in BODY_PATHS:    # W107 C3: the real access token goes to platform only on the token paths
        return local(t, 403, rec, f'oauth-path-refused POST {S.mask(path)[:80]} (authorization)')
    if found and path not in BODY_PATHS: return local(t, 400, rec, f'fake-in-body {S.mask(path)[:80]}')    # review fix 2 (N3)
    if found and path == BODY_PATHS[1] and not A.pass_revoke:    # W107 A11: the client never ends the box's grant
        return local(t, 200, rec, 'revoke-local: the grant stays (proxy.py revoke ends it)', b'{}')
    if found and path == BODY_PATHS[0]:    # W107 A11: the proxy writes the refresh body; the client only names its fake
        txt = refresh_body(body, hdrs, found, rec['events'])
        if txt.startswith('refused '): return local(t, 400, rec, txt, b'{"error":"invalid_request"}')
        found = sorted(f for f in S.fmap if f in txt)
    if not found:    # nothing to swap (for example a sign-in code exchange): forwarded as sent, reply scanned
        try: u = upstream(host)
        except OSError as e: return local(t, 502, rec, 'upstream ' + type(e).__name__)
        with u: u.sendall(build(line, h2) + body); return response(t, rf, u, 'POST', rec, False, 'top', sent=line.encode('latin-1') + body)
    key = (rec['path'], tuple(found))
    with S.lock:
        hit = S.replay.get(key)
        if hit and time.time() - hit[0] < REPLAY_S:
            rec.update(status=hit[2]); rec['events'].append('refresh-replay'); log(**rec); t.sendall(hit[1]); return True
        if S.st.get('inflight'):    # review fix 1: an earlier swapped token request has no stored outcome
            return local(t, 400, rec, 'REAL REFRESH LOST: sign in again', b'{"error":"invalid_grant"}')
        # W195 E1: connected (TLS too) before the mark: a connection that never opened spent nothing, so it leaves no mark
        # and no stored reply. The mark is on disk before the request's first byte (refresh sends it).
        try: u = upstream(host)
        except OSError as e: return local(t, 502, rec, f'upstream {type(e).__name__}: not sent')
        try: S.mark(path)
        except OSError: u.close(); return local(t, 503, rec, 'REAL STATE NOT SAVED')
        for f in found: txt = txt.replace(f, S.fmap[f][1])
        body = txt.encode('latin-1')
        # W107 X3: the request is the proxy's own: a fixed line and these headers only; the client's query string and
        # headers never reach the token endpoint with a real value
        h2 = [['Host', PLATFORM, None], ['Content-Type', 'application/json' if path == BODY_PATHS[0] else hget(hdrs, 'content-type')[:100] or 'application/json', None],
              ['Content-Length', str(len(body)), None], ['Accept-Encoding', 'identity', None], ['User-Agent', REFRESH_UA, None]]
        rec['swapped'] = ['body']
        status, out = refresh(u, f'POST {path} HTTP/1.1', h2, body, rec)
        # A complete 4xx: upstream did not rotate, the old pair stays (W107 X3); a stored refresh: rotate() cleared it (r2 fix 3)
        done = 400 <= status < 500 or (path == BODY_PATHS[1] and 200 <= status < 300)
        if not done and S.st.get('inflight'): rec['events'].append('REAL REFRESH OUTCOME UNKNOWN: the next one is answered locally')
        if done and S.st.get('inflight'):    # a definite outcome without a rotation; any other reply keeps the mark
            try: S.mark(None)
            except OSError: status, out = 502, b'HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\nConnection: close\r\n\r\n'; rec['events'].append('REAL STATE NOT SAVED')
        S.replay[key] = (time.time(), out, status)
    log(**rec); t.sendall(out)
    return status != 502

def refresh_body(body, hdrs, found, ev):
    """The body to send with the client's fake still in it, or 'refused <why>'. The client may name only its own
    refresh fake; grant_type is fixed; client_id and scope always come from the pin, set only by `init --client-id
    --scope` (W107 X2/R6: never learnt from the client). No pin: refused. The client's client_id, when sent, must equal
    the pin's. Its scope is never sent: upstream always gets the pin's; a client scope with a word the pin lacks (a newer
    Claude Code in the VM than the box's login) is logged scope-narrowed, not an alarm, and the refresh goes on (W107 C2)."""
    if not hget(hdrs, 'content-type').lower().startswith('application/json'): return 'refused refresh not JSON'
    try: j = json.loads(body)
    except ValueError: return 'refused refresh not JSON'
    if not isinstance(j, dict) or set(j) - set(REFRESH_KEYS) or j.get('grant_type') != 'refresh_token':
        return 'refused refresh shape'
    f = j.get('refresh_token')
    if found != [f] or S.fmap[f][2] != 'refresh': return 'refused refresh fake'
    want = {k: j.get(k) for k in ('client_id', 'scope')}
    if any(v is not None and not isinstance(v, str) for v in want.values()): return 'refused refresh shape'
    pin = S.st.get('pin')
    if not (isinstance(pin, dict) and pin.get('client_id') and pin.get('scope')): return 'refused refresh: no pin (proxy.py init --client-id --scope)'
    steered = [k for k, ok in (('client_id', want['client_id'] in (None, pin['client_id'])),) if not ok]
    if steered: return 'refused refresh steered: ' + ' '.join(steered)
    if want['scope'] is not None and set(want['scope'].split()) - set(pin['scope'].split()): ev.append('scope-narrowed')
    return json.dumps({'grant_type': 'refresh_token', 'refresh_token': f, 'client_id': pin['client_id'], 'scope': pin['scope']})

def refresh(u, line, hdrs, body, rec):    # u: the open connection, closed here
    ev = rec['events']
    def bad(event): ev.append(event); rec['status'] = 502; return 502, b'HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\nConnection: close\r\n\r\n'
    try:
        with u:
            u.sendall(build(line, hdrs) + body)
            urf = u.makefile('rb'); rhead = read_head(urf) or b'x'; rline, rh = parse(rhead)
            status, rbody = int(rline.split(' ')[1]), b''
            for _, d in body_pieces(urf, rh, True):
                rbody += d
                if len(rbody) > SCAN_CAP: return bad('REAL REFRESH UNREADABLE')
    except (OSError, ValueError, IndexError) as e: return bad('upstream ' + type(e).__name__)
    rec['status'] = status
    if S.holds_real(rhead, pieces=True): return bad('real-in-reply-head')
    identity = hget(rh, 'content-encoding').strip().lower() in ('', 'identity')
    if rbody.strip() and not identity: return bad('REAL REFRESH UNREADABLE')
    if 200 <= status < 300 and rbody.strip():
        try:
            j = json.loads(rbody)
            if isinstance(j, dict) and isinstance(j.get('access_token'), str):
                S.rotate(j)
                if A.crash_after_state_write: os.kill(os.getpid(), signal.SIGKILL)
                cur = S.st['cur']
                j['access_token'] = cur['access']
                if 'refresh_token' in j: j['refresh_token'] = cur['refresh']
                if A.fake_lifetime and 'expires_in' in j: j['expires_in'] = A.fake_lifetime
                rbody = json.dumps(j).encode(); ev.append(f'refresh rotated seq {S.st["seq"]}')
            else: ev.append(f'revoke-or-other {rec["path"]} {status}')
        except (ValueError, TypeError, KeyError): return bad('REAL REFRESH UNREADABLE')
        except OSError: return bad('REAL STATE NOT SAVED')    # the mark stays set: the next refresh is answered locally
    elif 200 <= status < 300: ev.append(f'revoke-or-other {rec["path"]} {status}')
    elif 400 <= status < 500:    # W107 X3: refused upstream, nothing rotated; 400 and 401 mean the grant is gone
        ev.append(f'refresh-refused upstream {status}')
        if status in (400, 401): ev.append('REAL REFRESH REJECTED: sign in again')
    if S.holds_real(rbody, pieces=True): return bad('REAL REFRESH UNREADABLE')    # nothing real leaves
    return status, build(rline, without(rh, 'content-length', 'transfer-encoding') + [['Content-Length', str(len(rbody)), None]]) + rbody

def check_perms(d, uid):
    for p in [d] + sorted(os.path.join(d, n) for n in os.listdir(d)):
        s, want = os.lstat(p), (stat.S_ISDIR if p == d else stat.S_ISREG)
        if s.st_uid != uid or stat.S_IMODE(s.st_mode) & 0o077 or not want(s.st_mode):
            fail(1, f'refused: {p} must be owned by uid {uid}, mode {"0700" if p == d else "0600"} or stricter')

LOCKFD = None

def lock_state(d, who):
    """serve holds state.lock while it runs; revoke takes it too, so it never races a running proxy's state."""
    global LOCKFD
    LOCKFD = os.open(os.path.join(d, 'state.lock'), os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW | os.O_CLOEXEC, 0o600)
    try: fcntl.flock(LOCKFD, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except BlockingIOError: fail(1, f'refused: a proxy.py serve holds {d}' + ('; stop it first' if who != 'serve' else ''))

def upstream_setup(a):
    global UPCTX
    for m in a.upstream_map or []:
        h, _, addr = m.partition('='); ip, _, port = addr.rpartition(':'); MAP[h.lower()] = (ip, int(port))
    UPCTX = ssl.create_default_context(cafile=a.upstream_ca); UPCTX.set_alpn_protocols(['http/1.1'])

def oauth_error(f, hdrs):
    """W107 C4: the OAuth `error` code of a revoke reply (RFC 6749 section 5.2, e.g. invalid_grant), read up to
    SCAN_CAP; '' when the body is unreadable, over the cap, not JSON or holds no plain code. Never a value: only
    [a-z_]{1,40} passes."""
    try:
        d = Dec(hget(hdrs, 'content-encoding'))
        for _, p in body_pieces(f, hdrs, True):
            d.feed(p)
            if d.why: return ''
        e = json.loads(bytes(d.buf)).get('error')
    except (OSError, ValueError, AttributeError, RecursionError): return ''
    return e if isinstance(e, str) and re.fullmatch(r'[a-z_]{1,40}', e) else ''

def revoke(a):
    """W107 A11: ends the box's grant (the login refresh token, then the setup-token), as the state's owner with the
    proxy stopped. A value is forgotten (moved to spent) only once its revoke got a 2xx; prints statuses, never values."""
    global A, S
    A = a
    if (a.upstream_map or a.upstream_ca or a.expect_uid is not None) and not a.rehearsal: fail(2, 'refused: test-only options need --rehearsal')
    if a.rehearsal and EUID == 0: fail(2, 'refused: --rehearsal never runs as uid 0')
    check_perms(a.state_dir, EUID if a.expect_uid is None else a.expect_uid)
    lock_state(a.state_dir, 'revoke')
    S = State(a.state_dir); upstream_setup(a)
    st, pin, bad = dict(S.st), S.st.get('pin') or {}, 0
    for name, v, hint in (('login', (st['real'] or {}).get('refresh'), 'refresh_token'), ('setup-token', (st['token'] or {}).get('real'), None)):
        if not v: print(f'revoke {name}: none held'); continue
        if a.force:    # W107 R3: the grant is already dead upstream (400 invalid_grant); marked spent, nothing sent, one pass
            print(f'revoke {name}: forced, marked spent (nothing sent)')
            st['spent'] = (st['spent'] + [x for x in ((st['real'] or {}).values() if name == 'login' else [v]) if isinstance(x, str)])[-20:]
            if name == 'login': st.update(real=None, cur=None, prev=None); st.pop('inflight', None)
            else: st['token'] = None
            continue
        body = json.dumps({'token': v, **({'token_type_hint': hint} if hint else {}), **({'client_id': pin['client_id']} if pin.get('client_id') else {})}).encode()
        status = 0
        try:
            with upstream(PLATFORM) as u:
                u.sendall(build('POST ' + BODY_PATHS[1] + ' HTTP/1.1', [['Host', PLATFORM, None], ['Content-Type', 'application/json', None],
                                ['Content-Length', str(len(body)), None], ['Connection', 'close', None]]) + body)
                uf = u.makefile('rb'); line, rh = parse(read_head(uf) or b'x'); status = int(line.split(' ')[1])
                err = oauth_error(uf, rh)
        except (OSError, ValueError, IndexError) as e: print(f'revoke {name}: {type(e).__name__}, kept'); bad += 1; continue
        print(f'revoke {name}: upstream {status}' + (' ' + err if err else '') + ('' if 200 <= status < 300 else ', kept'))
        if not 200 <= status < 300: bad += 1; continue
        st['spent'] = (st['spent'] + [v])[-20:]
        if name == 'login': st.update(real=None, cur=None, prev=None); st.pop('inflight', None)
        else: st['token'] = None
    S.save(st)
    sys.exit(1 if bad else 0)

def quiet(key, every=60):    # True at most once per key per `every` seconds: refusal lines never flood the log
    now = time.time()
    with QUIET_LOCK:
        if now - QUIET.get(key, 0) < every: return False
        if len(QUIET) > 4096: QUIET.clear()
        QUIET[key] = now; return True

class Server(socketserver.ThreadingTCPServer):
    """W107 X4: only the listed clients (--client; none listed: loopback only) and at most MAX_CONN connections at
    once; any other connection is closed at once, before a thread or a read, and logged at most once a minute."""
    daemon_threads = allow_reuse_address = True
    request_queue_size = MAX_CONN    # a burst of connects waits in the backlog, not in SYN retries
    slots = threading.BoundedSemaphore(MAX_CONN)

    def verify_request(self, request, client_address):
        ip = client_address[0]
        try: ok = ip in A.client if A.client else ipaddress.ip_address(ip).is_loopback
        except ValueError: ok = False
        if not ok and quiet('client ' + ip): log(events=[f'client-refused {ip[:45]}'])
        return ok

    def process_request(self, request, client_address):
        if not self.slots.acquire(blocking=False):
            if quiet('conn-cap'): log(events=[f'conn-cap {MAX_CONN}: closed at once'])
            return self.shutdown_request(request)
        try: super().process_request(request, client_address)
        except BaseException: self.slots.release(); raise

    def process_request_thread(self, request, client_address):
        try: super().process_request_thread(request, client_address)
        finally: self.slots.release()

def serve(a):
    global A, S, LOGFD, UPCTX, REPLAY_S, LOG_CAP, LEAF_MAX
    A = a
    if (a.upstream_map or a.replay_s is not None or a.log_cap is not None or a.leaf_max is not None or a.upstream_ca or a.offline or a.expect_uid is not None or a.crash_after_state_write
            or (a.fake_lifetime is not None and a.fake_lifetime < 60)) and not a.rehearsal:
        fail(2, 'refused: test-only options need --rehearsal')
    if a.rehearsal and (EUID == 0 or os.path.realpath(a.state_dir).startswith('/var/lib/')):
        fail(2, 'refused: --rehearsal never runs as uid 0 or with its state under /var/lib (finding 5)')
    check_perms(a.state_dir, EUID if a.expect_uid is None else a.expect_uid)    # the box: the unit's own user (W107)
    lock_state(a.state_dir, 'serve')
    if a.tunnel_allow is not None and not all(n.lstrip('.') and valid_host(n.lstrip('.')) for n in a.tunnel_allow): fail(2, 'refused: a --tunnel-allow name is not a host name')
    try: ipaddress.ip_address(a.listen)
    except ValueError: fail(2, 'refused: --listen takes an IP address')
    try: [ipaddress.ip_address(c) for c in a.client or []]
    except ValueError: fail(2, 'refused: --client takes an IP address')
    S = State(a.state_dir)
    if a.replay_s is not None: REPLAY_S = a.replay_s
    if a.log_cap is not None: LOG_CAP = a.log_cap
    if a.leaf_max is not None: LEAF_MAX = a.leaf_max
    upstream_setup(a)
    LOGFD = open_log(a.log)
    a.client = [str(ipaddress.ip_address(c)) for c in a.client or []]
    srv = Server((a.listen, a.port), Handler, bind_and_activate=False)
    srv.server_bind(); srv.server_activate()
    log(events=['start'], mode='REHEARSAL' if a.rehearsal else 'box', upstream='stub' if MAP else 'real', seq=S.st['seq'])
    print(f'listening {a.listen}:{srv.server_address[1]}' + (' REHEARSAL' if a.rehearsal else ''), flush=True)
    srv.serve_forever()

def init(a):
    """Writes state.json from the real side's files and the fake files the client gets; no value passes argv.
    W107 C1: every change is made on a copy of the state in memory; the fake files are checked, then written, and
    state.json is saved once, last. Any failure before that (a login file missing a field, a write error) leaves
    state.json as it was, so a sign-in again that fails keeps the old grant and its revoke copy."""
    os.makedirs(a.state_dir, 0o700, exist_ok=True)
    lock_state(a.state_dir, 'init')    # never under a running serve, whose state in memory would overwrite it
    s = State(a.state_dir, a.fake_prefix, a.fresh)
    st, files = json.loads(json.dumps(s.st)), []
    if a.fresh:    # W107 R3: a new sign-in; nothing of the old one is ever accepted again
        old = [v for v in [*((st.get('real') or {}).get(k) for k in ('access', 'refresh')), (st.get('token') or {}).get('real')] if isinstance(v, str)]
        st.update(seq=0, real=None, cur=None, prev=None, token=None, prefix=a.fake_prefix, spent=(st.get('spent', []) + old)[-20:])
        for k in ('inflight', 'pin'): st.pop(k, None)
    newfake = lambda: st['prefix'] + secrets.token_urlsafe(32)
    if a.client_id: st['pin'] = {'client_id': a.client_id, 'scope': ' '.join(a.scope.split())}    # W107 X2: the pin, only from here
    if a.login:
        with open(a.login) as f: j = json.load(f)
        found = {}
        def walk(o):
            for k, v in (o.items() if isinstance(o, dict) else enumerate(o) if isinstance(o, list) else ()):
                if isinstance(v, (dict, list)): walk(v)
                elif isinstance(k, str) and isinstance(v, str) and CRED_KEY.search(k):
                    kind = 'access' if re.search('access', k, re.I) else 'refresh' if re.search('refresh', k, re.I) else None
                    if not kind or kind in found: fail(1, f'init: unexpected credential key {k} in the login file')
                    found[kind] = (o, k)
                elif isinstance(k, str) and re.search('expir', k, re.I) and type(v) in (int, float): found['expiry'] = (o, k)
        walk(j)
        missing = sorted({'access', 'refresh', 'expiry'} - set(found))
        if missing: fail(1, f'init: no {" or ".join(missing)} field in the login file')
        (oa, ka), (orf, kr), (oe, ke) = found['access'], found['refresh'], found['expiry']
        if not isinstance(oa[ka], str) or not isinstance(orf[kr], str) or not oa[ka] or not orf[kr]: fail(1, 'init: an empty credential in the login file')
        # W107 R3: expires is kept in seconds; .credentials.json holds ms (a value past 1e11 cannot be seconds: year 5138)
        exp = int(oe[ke] / 1000 if oe[ke] > 1e11 else oe[ke])
        st.update(real={'access': oa[ka], 'refresh': orf[kr], 'expires': exp}, cur={'access': newfake(), 'refresh': newfake()}, prev=None)
        oa[ka], orf[kr] = st['cur']['access'], st['cur']['refresh']
        oe[ke] = int((time.time() + 120) * (1000 if oe[ke] > 1e11 else 1))    # 2 minutes ahead, unit kept
        files.append((a.fake_login, json.dumps(j)))
    if a.token:
        with open(a.token) as f: real = f.read().strip()
        if not real: fail(1, 'init: the token file is empty')
        st['token'] = {'real': real, 'fake': newfake()}
        files.append((a.fake_token, st['token']['fake'] + '\n'))
    reals = [v for v in [*(st['real'] or {}).values(), (st['token'] or {}).get('real')] if isinstance(v, str)] + s.allreals + st['spent']
    for p, text in files:    # checked before anything is written: a real value never reaches a fake file
        if s.holds_real(text.encode(), pieces=True, vals=reals): fail(1, f'init: a real value would reach {p}; nothing written')
    for p, text in files: write_private(p, text)
    s.save(st, over=os.path.exists(s.path + '.tmp'))

def scan(a):
    """Leak scan (F3, F4): each real value whole and the first and last 16 characters of its random part, and any
    sk-ant- value that is neither an issued fake, Anthropic-issued nor one of TEST_VALUES (printed as its kind and 8 hex of its SHA-256), in the files owned by --uid under each root (one filesystem per root),
    in --extra files, and in the environ and cmdline of the processes of --uid. Prints names and pids, never values."""
    with open(os.path.join(a.state_dir, 'state.json')) as f: st = json.load(f)
    vals = [v for v in [(st['real'] or {}).get('access'), (st['real'] or {}).get('refresh'), (st['token'] or {}).get('real')] + st['spent'] if v]
    for p in a.secret_file or []:
        with open(p) as f: vals += [w for w in f.read().split() if len(w) >= 40 and '-----' not in w]
    pats = [(p.encode(), k) for v in vals for p, k in ((v, 'whole'), (core(v)[:16], 'first16'), (core(v)[-16:], 'last16'))]
    fakes = {p[k].encode() for p in (st['cur'], st['prev']) if p for k in ('access', 'refresh')} | ({st['token']['fake'].encode()} if st['token'] else set())
    # A140 verify: Remote Control's session token has parts joined by dots and is recorded whole, so the text is read whole
    # too (a match cut at the first dot was never known); a known value with a dot and more text after it stays known.
    skant = re.compile(rb'sk-ant-[A-Za-z0-9_-]{20,}[A-Za-z0-9_.-]*')
    hp = os.path.join(a.state_dir, 'issued.hashes')    # A96 run 2: an Anthropic-issued value (Remote Control's session token) is known
    issued = set(open(hp).read().split()) if os.path.exists(hp) else set()
    reals = {v.encode() for v in vals}    # a real value is already a 'whole' HIT; never print even a hash of it
    def known(v): return v in fakes or sha(v) in issued or sha(v) in TEST_VALUES
    def unknown(v): return not any(r in v for r in reals) and not known(v) and not known(v.partition(b'.')[0])
    def shown(v):    # its kind, 8 hex of its SHA-256 and, with dots, how many parts
        k = re.match(rb'sk-ant-([a-z0-9]+)-', v); n = v.count(b'.') + 1
        return f'unknown-sk-ant({k.group(1).decode() if k else "?"} {sha(v)[:8]}{f" {n} parts" if n > 1 else ""})'
    out, bad, tot = [], [], {'files': 0, 'bytes': 0, 'procs': 0, 'extras': 0}

    skip = tuple(os.path.join(os.path.abspath(d), '') for d in a.sk_ant_skip or [])

    def scan_stream(f, label, sk=True):
        found, tail = set(), b''
        while True:
            chunk = f.read(1 << 20); data = tail + chunk; tot['bytes'] += len(chunk)
            found |= {k for p, k in pats if p in data}
            if sk: found |= {shown(v) for m in skant.finditer(data) if (m.end() < len(data) or not chunk) and unknown(v := m.group().rstrip(b'.'))}
            if not chunk: break
            tail = data[-16384:]    # longer than any token: one across two reads is seen whole in the next
        if found: out.append(f'HIT {label} {",".join(sorted(found))}')

    def scan_file(path, label):
        try:
            with open(path, 'rb') as f: scan_stream(f, label, not os.path.abspath(path).startswith(skip))
        except FileNotFoundError: return
        except OSError: bad.append(label); return

    seen = set()    # r2 fix 10: $FH under / is walked once
    for root in a.root or []:
        dev = os.lstat(root).st_dev
        def same_fs(x):
            try: return os.lstat(x).st_dev == dev
            except OSError: return False    # gone mid-walk
        for dp, dirs, names in os.walk(root, onerror=lambda e: None if isinstance(e, FileNotFoundError) else bad.append(e.filename)):
            dirs[:] = [x for x in dirs if same_fs(os.path.join(dp, x))]
            for name in names:
                p = os.path.join(dp, name)
                try: s = os.lstat(p)
                except OSError: continue
                if stat.S_ISREG(s.st_mode) and s.st_uid == a.uid and (s.st_dev, s.st_ino) not in seen:
                    seen.add((s.st_dev, s.st_ino)); tot['files'] += 1; scan_file(p, p)
    for p in a.extra or []: tot['extras'] += 1; scan_file(p, p)    # never counted as scanned (review fix 6)
    if a.tar:
        # W107: the VM's files as a tar stream on stdin (claude-vm leak-scan), read in memory, never written to disk;
        # its names are the VM's, so they are printed made safe. sk-ant- texts under a member name that starts with
        # an --sk-ant-skip entry (Claude Code's own program) count only as real-value hits.
        tskip = tuple(d.lstrip('/') for d in a.sk_ant_skip or [])
        safe = lambda n: 'tar:' + re.sub(r'[^A-Za-z0-9._/@+-]', '?', n)[:200]
        try:
            with tarfile.open(fileobj=sys.stdin.buffer if a.tar == '-' else open(a.tar, 'rb'), mode='r|') as tf:    # plain tar only: no decompression of the VM's data
                for m in tf:
                    if not m.isreg(): continue
                    f = tf.extractfile(m)
                    if f is None: continue
                    tot['files'] += 1; scan_stream(f, safe(m.name), not m.name.lstrip('./').startswith(tskip) if tskip else True)
        except (tarfile.TarError, OSError, EOFError): bad.append('tar stream')
    pids = a.pid or ([int(x) for x in os.listdir('/proc') if x.isdigit()] if a.procs else [])
    for pid in pids:
        try:
            if os.stat(f'/proc/{pid}').st_uid != a.uid or pid == os.getpid(): continue
        except OSError: continue
        tot['procs'] += 1
        for part in ('environ', 'cmdline'): scan_file(f'/proc/{pid}/{part}', f'pid {pid} {part}')
    for line in out + [f'UNREADABLE {b}' for b in bad]: print(line)
    why = ('real value found' if out else 'unreadable' if bad else
           'nothing scanned' if ((a.root or a.tar) and not tot['files']) or not tot['bytes'] or ((a.procs or a.pid) and not tot['procs']) else '')
    print(f'scan: {"FAIL " + why if why else "OK"} files={tot["files"]}' + (f' extras={tot["extras"]}' if a.extra else '') + f' bytes={tot["bytes"]} procs={tot["procs"]} hits={len(out)}')
    sys.exit(1 if why else 0)

# status (W107): what claude-vm status and claude-vm-check read; key: value lines, never a value from the state.
# The alarm names (W107 R3: each one an event that once passed silently) and the event prefixes counted for each.
ALARMS = {
    'REAL VALUE FROM CLIENT': ('REAL VALUE FROM CLIENT',), 'REAL REFRESH UNREADABLE': ('REAL REFRESH UNREADABLE',),
    'REAL STATE NOT SAVED': ('REAL STATE NOT SAVED',), 'fake-elsewhere': ('fake-elsewhere',), 'log-cap': ('log-cap',),
    'refresh-lost': ('REAL REFRESH LOST',), 'outcome-unknown': ('REAL REFRESH OUTCOME UNKNOWN',),
    'refresh-refused': ('refresh-refused', 'refused refresh'), 'real-in-stream': ('real-in-stream',),
    'real-in-reply': ('real-in-reply not replaceable', 'real-in-reply-head'), 'client-tls': ('client-tls',),
    'oauth-path-refused': ('oauth-path-refused',), 'credential-key-unknown': ('credential-key-unknown',),
    'upgrade-refused': ('upgrade-refused',), 'conn-cap': ('conn-cap',), 'client-refused': ('client-refused',)}
WATCH = re.compile(rb'refresh rotated|REAL REFRESH REJECTED|' + b'|'.join(re.escape(p.encode()) for ps in ALARMS.values() for p in ps))
CA_WARN = 30    # days: status fails when the CA ends within this (W107 R1)

def status(a):
    now, bad = time.time(), []
    iso = lambda t: time.strftime('%Y-%m-%d %H:%M UTC', time.gmtime(t))
    try:
        with open(os.path.join(a.state_dir, 'state.json')) as f: st = json.load(f)
        exp, seq = st['real']['expires'], int(st['seq'])
        exp = int(exp / 1000 if exp > 1e11 else exp)    # W107 R3: a state written before the fix holds ms
    except FileNotFoundError: print('sign-in: none (sudo claude-vm signin)'); sys.exit(1)
    except (OSError, ValueError, KeyError, TypeError): print('sign-in: state unreadable'); sys.exit(1)
    ok = rej = 0; seen = dict.fromkeys(ALARMS, 0)
    # W107 R2: the current log and its rolled files; a rolled file last written before the window holds nothing in it
    for i, path in enumerate([a.log] + [f'{a.log}.{k}' for k in range(1, LOG_KEEP + 1)]):
        try:
            with open(path, 'rb') as f:
                if i and ok and os.fstat(f.fileno()).st_mtime < now - a.window: continue    # older than a rotation already found
                for line in f:
                    if not WATCH.search(line): continue
                    try: r = json.loads(line)
                    except ValueError: continue
                    if not isinstance(r, dict): continue
                    t, evs = r.get('t'), r.get('events')
                    if not isinstance(evs, list): continue
                    t = t if isinstance(t, (int, float)) else now    # an old log-cap line carries no time: counted as now
                    for e in (e for e in evs if isinstance(e, str)):
                        if e.startswith('refresh rotated'): ok = max(ok, t)
                        elif e.startswith('REAL REFRESH REJECTED'): rej = max(rej, t)
                        for k, ps in ALARMS.items():
                            if e.startswith(ps) and t >= now - a.window: seen[k] += 1
        except FileNotFoundError: pass
        except OSError: bad.append(f'log unreadable: {os.path.basename(path)}')
    ca_dir = a.ca_dir or os.path.join(os.path.dirname(os.path.abspath(a.state_dir)), 'ca')
    days = lambda t: int((t - now) // 86400)
    ca = not_after(os.path.join(ca_dir, 'ca.pem')) if os.path.exists(os.path.join(ca_dir, 'ca.pem')) else None
    try: lv = [not_after(os.path.join(ca_dir, 'leaves', n)) for n in os.listdir(os.path.join(ca_dir, 'leaves')) if n.endswith('.pem')]
    except OSError: lv = []
    print(f'sign-in: held, refreshed {seq} times')
    print(f'inflight: {"yes" if st.get("inflight") else "no"}')
    print(f'access expires: {iso(exp)} ({"in" if exp > now else "past, renewed on next use;"} {abs(int(exp - now)) // 60} min{"" if exp > now else " ago"})')
    print(f'last refresh: {iso(ok) if ok else "none logged"}')
    print(f'ca-days-left: {days(ca) if ca else "unknown"}')
    print(f'leaf-min-days-left: {min(days(t) for t in lv) if lv and None not in lv else "unknown"}')
    if ca and ca - now < CA_WARN * 86400: bad.append(f'the proxy CA ends {iso(ca)}: a new CA (sudo claude-vm-install)')
    if rej > ok: bad.append(f'refresh REJECTED upstream at {iso(rej)}: sudo claude-vm signin')
    n = {k: v for k, v in seen.items() if v}
    print('alarms (%d h): %s' % (a.window // 3600, ', '.join(f'{k} {v}' for k, v in n.items()) or 'none'))
    if n: bad.append('alarms in the log: ' + ', '.join(n))
    for b in bad: print(f'problem: {b}')
    sys.exit(1 if bad else 0)

# W173 [F8] (vm-bundle plan, criterion 3): the refusals logged inside one window (epoch s, both ends kept), for
# claude-vm verify's one detail line after a FAILed interactive check: '<method path> (<n>)' per kind, most first.
# Only the refusal events count (an oauth path or an upgrade refused, a CONNECT to a host not allowed); paths as the
# log has them (ids masked by elide). Nothing in the window: no output. Reads the current log and its rolled files.
REFUSALS = ('oauth-path-refused', 'upgrade-refused')

def refusals(a):
    seen = {}
    for path in [a.log] + [f'{a.log}.{k}' for k in range(1, LOG_KEEP + 1)]:
        try:
            with open(path, 'rb') as f:
                for line in f:
                    try: r = json.loads(line)
                    except ValueError: continue
                    if not isinstance(r, dict) or not isinstance(r.get('events'), list): continue
                    t = r.get('t')
                    if not isinstance(t, (int, float)) or isinstance(t, bool) or not a.start <= t <= a.end: continue
                    for e in (e for e in r['events'] if isinstance(e, str)):
                        if e.startswith(REFUSALS): k = f'{str(r.get("method", "?"))[:16]} {str(r.get("path", "?"))[:120]}'
                        elif e.endswith(':443 refused (not allowed)') and e.startswith('unswapped '): k = f'CONNECT {e.split(" ")[1][:120]}'
                        else: continue
                        k = re.sub(r'[^\x20-\x7e]', '?', k)
                        seen[k] = seen.get(k, 0) + 1
        except FileNotFoundError: pass
        except OSError: print(f'log unreadable: {os.path.basename(path)}'); sys.exit(1)
    top = sorted(seen.items(), key=lambda kv: -kv[1])
    if top: print(', '.join(f'{k} ({n})' for k, n in top[:5]) + (f', {len(top) - 5} more' if len(top) > 5 else ''))

def main():
    ap = argparse.ArgumentParser(description='sign-in proxy (see the file header)')
    sub = ap.add_subparsers(dest='cmd', required=True)
    sub.add_parser('ca').add_argument('ca_dir')
    p = sub.add_parser('leaf'); p.add_argument('ca_dir'); p.add_argument('host')
    p = sub.add_parser('init')
    for o in ('--state-dir', '--login', '--fake-login', '--token', '--fake-token', '--client-id', '--scope'): p.add_argument(o)
    p.add_argument('--fake-prefix', default='fake-'); p.add_argument('--fresh', action='store_true')
    p.add_argument('--rehearsal', action='store_true')    # tests only: the pin may be left out (never as uid 0)
    p = sub.add_parser('serve')
    for o in ('--state-dir', '--ca-dir', '--log'): p.add_argument(o, required=True)
    p.add_argument('--port', type=int, default=0); p.add_argument('--fake-lifetime', type=int); p.add_argument('--listen', default='127.0.0.1')
    p.add_argument('--tunnel-allow', action='append', type=str.lower); p.add_argument('--client', action='append')
    p.add_argument('--upstream-map', action='append'); p.add_argument('--upstream-ca'); p.add_argument('--expect-uid', type=int)
    p.add_argument('--replay-s', type=int); p.add_argument('--log-cap', type=int); p.add_argument('--leaf-max', type=int)
    for o in ('--rehearsal', '--offline', '--crash-after-state-write', '--pass-revoke'): p.add_argument(o, action='store_true')
    p = sub.add_parser('revoke')
    p.add_argument('--state-dir', required=True); p.add_argument('--upstream-map', action='append'); p.add_argument('--upstream-ca')
    p.add_argument('--expect-uid', type=int); p.add_argument('--rehearsal', action='store_true'); p.add_argument('--offline', action='store_true')
    p.add_argument('--force', action='store_true')
    p = sub.add_parser('status')
    p.add_argument('--state-dir', required=True); p.add_argument('--log', required=True); p.add_argument('--window', type=int, default=86400)
    p.add_argument('--ca-dir')    # default: ca beside the state dir (the box: /var/lib/claude-signin/ca)
    p = sub.add_parser('refusals')    # W173 [F8]
    p.add_argument('--log', required=True); p.add_argument('--start', type=int, required=True); p.add_argument('--end', type=int, required=True)
    p = sub.add_parser('scan')
    p.add_argument('--state-dir', required=True); p.add_argument('--uid', type=int, required=True)
    for o in ('--root', '--extra', '--secret-file'): p.add_argument(o, action='append')
    p.add_argument('--tar')    # W107: '-' reads the VM's tar stream from stdin
    p.add_argument('--sk-ant-skip', action='append')    # A96 run 1: Claude Code's own program holds an sk-ant-shaped text; real values are still looked for there
    p.add_argument('--pid', type=int, action='append'); p.add_argument('--procs', action='store_true')
    a = ap.parse_args()
    if a.cmd == 'ca': make_ca(a.ca_dir)
    elif a.cmd == 'leaf': print(make_leaf(a.ca_dir, a.host.lower()))
    elif a.cmd == 'init':
        if not a.state_dir or bool(a.login) != bool(a.fake_login) or bool(a.token) != bool(a.fake_token): fail(2, 'init: see usage')
        if bool(a.client_id and a.client_id.strip()) != bool(a.scope and a.scope.strip()): fail(2, 'init: --client-id and --scope go together')
        if a.rehearsal and EUID == 0: fail(2, 'refused: --rehearsal never runs as uid 0')
        if not a.client_id and not a.rehearsal: fail(2, 'init: --client-id and --scope are required (the refresh pin, W107 X2)')
        init(a)
    elif a.cmd == 'serve': serve(a)
    elif a.cmd == 'revoke': revoke(a)
    elif a.cmd == 'status': status(a)
    elif a.cmd == 'refusals': refusals(a)
    else: scan(a)

if __name__ == '__main__':
    main()
