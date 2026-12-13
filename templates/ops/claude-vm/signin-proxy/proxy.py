#!/usr/bin/env python3
"""Sign-in proxy (G52 part 5; plan: .agent-runs/2026-12-07-g52-part5/plan.md, sections 3 and 4).

The real Claude sign-in stays here; the client (the VM, or the kit's throwaway user) holds only fakes.
A CONNECT proxy on 127.0.0.1 (the box: --listen on the VM bridge's address). A name under the 4 Anthropic suffixes is TLS-terminated with a leaf from the
kit CA (name-constrained to those suffixes) and relayed to the real host with system CA verification; any
other name is a blind tunnel, logged `unswapped`: with --tunnel-allow, only to the names listed (W107: github.com and
npm by name, which closes hole 9's shared-IP exit) and never to an address that is not global (the box's LAN).
The swap rule (plan finding 1; the only places a real value ever enters a request): the Authorization
value of a current or previous fake, when the Host header equals the CONNECT host; and the fakes in an
identity-encoded POST body of at most 64 KiB to platform.claude.com (token refresh and revocation, D2).
A fake anywhere else is logged `fake-elsewhere` and sent unchanged, so the proxy is never an oracle.
Refresh (plan section 4): forwarded under one lock with the current real refresh token; the rotated real
pair and the new fakes are written to state.json (atomic) before the reply, whose real values become fakes.
Usage:
  proxy.py ca CA_DIR                    the kit CA and the leaf key (keys 0600)
  proxy.py leaf CA_DIR HOST             make (or reuse) HOST's leaf; prints its path
  proxy.py init --state-dir D [--login CREDS --fake-login OUT] [--token FILE --fake-token OUT] [--fake-prefix P] [--client-id C --scope S (the refresh pin)]
  proxy.py serve --state-dir D --ca-dir C --log L [--listen ADDR] [--port N] [--fake-lifetime S] [--pass-revoke (the kit: the client's revoke goes upstream)]
      [--tunnel-allow NAME... (exact, or .SUFFIX for the names under it)]
      test only, accepted with --rehearsal alone: --upstream-map HOST=IP:PORT, --upstream-ca F, --offline,
      --expect-uid N, --fake-lifetime under 60, --crash-after-state-write, --replay-s N, --log-cap BYTES, --leaf-max N
  proxy.py revoke --state-dir D         ends the box's grant upstream, with serve stopped (W107 A11)
  proxy.py status --state-dir D --log F  sign-in held, last refresh, refused upstream, alarms in 24 h (exit 1 on a problem)
  proxy.py scan --state-dir D --uid N [--root DIR...] [--tar -] [--procs] [--pid N...] [--extra F...] [--secret-file F...] [--sk-ant-skip DIR...]
No token value (real, fake or upstream-issued) is ever printed or logged: fakes by 6 hex of their SHA-256,
upstream-issued values by 8 hex.
"""
import argparse, base64, fcntl, hashlib, ipaddress, json, os, posixpath, re, secrets, signal, socket, socketserver, ssl, stat, subprocess, sys, tarfile, threading, time, zlib
from http import HTTPStatus
from urllib.parse import parse_qs, unquote

SUFFIXES = ('anthropic.com', 'claude.ai', 'claude.com', 'claudeusercontent.com')
PLATFORM = 'platform.claude.com'
MCP = 'mcp-proxy.anthropic.com'    # claude.ai connectors (A96 run 2: 401 on every call unswapped; W107, Claude's call: an Anthropic host)
SWAP_HOSTS = ('api.anthropic.com', 'claude.ai', PLATFORM, MCP)    # the only hosts an Authorization fake is swapped for (review fix 2)
NO_RECORD = (MCP,)    # replies relay connector output (third-party text): no value in them is recorded as upstream-issued
REFRESH_KEYS = ('grant_type', 'refresh_token', 'client_id', 'scope')    # A96 run 2's refresh body keys; any other is refused (W107 A11)
BODY_PATHS = ('/v1/oauth/token', '/v1/oauth/token/revoke')    # the only platform paths a body is swapped on (U1, U8)
LOG_CAP, LEAF_MAX = 50 << 20, 32
LABEL = re.compile(r'[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?')
CRED_KEY = re.compile(r'token|jwt|secret|credential|key', re.I)    # response keys whose values are recorded
SCAN_CAP, BODY_CAP, HEAD_CAP, REPLAY_S, MIN_ISSUED = 8 << 20, 64 << 10, 64 << 10, 60, 8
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
MAP, CTXS = {}, {}
LOG_LOCK, LEAF_LOCK = threading.Lock(), threading.Lock()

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

def openssl(*args):    # argv list, never a shell; only reached with a name that passed valid_host
    subprocess.run(['openssl', *args], check=True, capture_output=True, env={'PATH': '/usr/bin:/bin'})

def make_ca(d):
    os.makedirs(os.path.join(d, 'leaves'), 0o700, exist_ok=True)
    with open(os.path.join(d, 'openssl.cnf'), 'w') as f: f.write(CNF)
    old = os.umask(0o077)
    try:
        for k in ('ca.key', 'leaf.key'):
            openssl('genpkey', '-algorithm', 'EC', '-pkeyopt', 'ec_paramgen_curve:P-256', '-out', os.path.join(d, k))
        openssl('req', '-new', '-x509', '-key', os.path.join(d, 'ca.key'), '-subj', '/CN=signin-proxy-kit CA', '-days', '30',
                '-config', os.path.join(d, 'openssl.cnf'), '-extensions', 'ca', '-out', os.path.join(d, 'ca.pem'))
    finally: os.umask(old)
    os.chmod(os.path.join(d, 'ca.pem'), 0o644)

def make_leaf(d, host):
    if not valid_host(host): raise ValueError('bad host')
    out = os.path.join(d, 'leaves', host + '.pem')
    with LEAF_LOCK:
        if not os.path.exists(out):
            openssl('req', '-new', '-x509', '-key', os.path.join(d, 'leaf.key'), '-subj', '/CN=' + host, '-days', '30',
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
    def __init__(s, d, prefix='fake-'):
        s.dir, s.path, s.hashes = d, os.path.join(d, 'state.json'), os.path.join(d, 'issued.hashes')
        s.lock, s.replay = threading.Lock(), {}
        if os.path.exists(s.path + '.tmp'):
            fail(1, f'refused: leftover {s.path}.tmp (a crash before the rename; the real refresh token may be spent upstream)')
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

    def save(s, st=None):    # st becomes the state only once it is on disk (review fix 1)
        st, tmp = s.st if st is None else st, s.path + '.tmp'
        try:
            with os.fdopen(os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600), 'w') as f:
                json.dump(st, f); f.flush(); os.fsync(f.fileno())
            os.replace(tmp, s.path)
        except BaseException:
            if os.path.exists(tmp): os.unlink(tmp)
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

    def holds_real(s, b, pieces=False):
        for v in s.allreals:
            if v.encode() in b: return True
            c = core(v)    # r2 fix 2: windows over the random part only; a known prefix would make each 502 a 3-character oracle
            if pieces and any(c[i:i + 16].encode() in b for i in range(len(c) - 15)): return True
        return False

    def mask(s, text):
        for v in list(s.fmap) + s.allreals: text = text.replace(v, '<token>')
        return text

    def record(s, v):    # a value Anthropic issued (finding 2); real values and fakes are never recorded
        if not isinstance(v, str) or len(v) < MIN_ISSUED or v in s.fmap or v in s.allreals: return
        hx = sha(v)
        if hx in s.issued: return
        s.issued.add(hx)
        fd = os.open(s.hashes, os.O_WRONLY | os.O_APPEND | os.O_CREAT, 0o600)
        try: os.write(fd, (hx + '\n').encode()); os.fsync(fd)
        finally: os.close(fd)

    def record_json(s, body):
        names = []
        def inner(v):    # A96 run 1: a credential packed as base64 JSON (work/poll "secret"); its leaves are issued too
            if len(v) > BODY_CAP: return None
            try: o = json.loads(base64.urlsafe_b64decode(v.replace('+', '-').replace('/', '_') + '=' * (-len(v) % 4)))
            except (ValueError, RecursionError): return None
            return o if isinstance(o, (dict, list)) else None
        def leaves(o):
            for v in (o.values() if isinstance(o, dict) else o if isinstance(o, list) else ()):
                if isinstance(v, str): s.record(v)
                else: leaves(v)
        def walk(o):
            for k, v in (o.items() if isinstance(o, dict) else enumerate(o) if isinstance(o, list) else ()):
                if isinstance(v, str) and isinstance(k, str) and CRED_KEY.search(k):
                    names.append(k); s.record(v)
                    if (d := inner(v)) is not None: leaves(d)
                else: walk(v)
        try: walk(json.loads(body))
        except (ValueError, RecursionError): pass
        return names

    def rotate(s, j, pin=None):    # a 2xx refresh reply: written before anything is sent back (plan section 4)
        st = dict(s.st); st.pop('inflight', None); old = st['real']
        if pin: st['pin'] = pin
        new = {'access': j['access_token'], 'refresh': j.get('refresh_token') or old['refresh'],
               'expires': int(time.time()) + int(j.get('expires_in') or 0)}
        cur = {'access': s.newfake(), 'refresh': s.newfake() if new['refresh'] != old['refresh'] else st['cur']['refresh']}
        st.update(real=new, prev=st['cur'], cur=cur, seq=st['seq'] + 1, spent=(st['spent'] + [old['access'], old['refresh']])[-20:])
        s.save(st)

def log(**rec):
    global CAPPED
    if LOGFD is None or CAPPED: return
    line = (json.dumps({'t': round(time.time(), 3), **rec}) + '\n').encode()
    with LOG_LOCK:
        if os.fstat(LOGFD).st_size + len(line) > LOG_CAP: CAPPED, line = True, b'{"events": ["log-cap"]}\n'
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

def upstream(host):
    if A.offline and host not in MAP: raise ConnectionRefusedError('offline: not mapped')
    return UPCTX.wrap_socket(socket.create_connection(MAP.get(host, (host, 443)), timeout=300), server_hostname=host)

def server_ctx(host):
    if host not in CTXS:
        ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
        ctx.load_cert_chain(make_leaf(A.ca_dir, host), os.path.join(A.ca_dir, 'leaf.key'))
        ctx.set_alpn_protocols(['http/1.1']); CTXS[host] = ctx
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
            f = c.makefile('rb', buffering=0); line, _ = parse(read_head(f) or b'x'); f.close()
        except (ValueError, OSError): return
        method, target = (line.split(' ') + ['', ''])[:2]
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

def public_addr(host):
    """The first address of host if every address it resolves to is global, else None (a name pointed at the LAN)."""
    try: infos = socket.getaddrinfo(host, 443, type=socket.SOCK_STREAM)
    except OSError: return None
    addrs = [i[4][:2] for i in infos]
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
    try: u = socket.create_connection(dest, timeout=30)
    except OSError as e:
        log(host=host, events=[f'unswapped {host}:443 connect {type(e).__name__}'])
        return c.sendall(b'HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\n\r\n')
    c.sendall(b'HTTP/1.1 200 Connection established\r\n\r\n'); c.settimeout(None); u.settimeout(None)
    with u: up, down = relay(c, u)
    log(host=host, events=[f'unswapped {host}:443'], bytes_up=up, bytes_down=down)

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
    te, cl = hget(hdrs, 'transfer-encoding').lower(), hget(hdrs, 'content-length')
    has_body = 'chunked' in te or cl not in ('', '0')
    if host == PLATFORM and method == 'POST' and has_body: return platform(t, rf, host, line, hdrs, rec, refuse) and not qclose
    try: u = upstream(host)
    except OSError as e: return refuse(502, 'upstream ' + type(e).__name__)
    with u:
        u.sendall(build(line, hdrs)); dec = Dec(hget(hdrs, 'content-encoding'))
        for raw, data in body_pieces(rf, hdrs, False): u.sendall(raw); dec.feed(data)
        if has_body and dec.why: rec['not_scanned_request'] = dec.why
        elif has_body:
            if S.has_fake(dec.buf.decode('latin-1')): ev.append(f'fake-elsewhere {host}{rec["path"]} body')
            if S.holds_real(bytes(dec.buf)): ev.append('REAL VALUE FROM CLIENT')
        return response(t, rf, u, method, rec, qclose, inference(target) or not swap or host in NO_RECORD, swap and host not in NO_RECORD)

def response(t, rf, u, method, rec, qclose, infer, cookies=True):
    """infer: no body value is recorded as upstream-issued (an inference path, or a host outside SWAP_HOSTS).
    cookies: Set-Cookie values are recorded (False only outside SWAP_HOSTS; the model cannot write reply headers, r2 fix 6)."""
    urf = u.makefile('rb')
    while True:
        head = read_head(urf)
        if not head: raise ConnectionError('no reply')
        if S.holds_real(head, pieces=True): return local(t, 502, rec, 'real-in-reply-head')    # review fix 2 (A10)
        line, rh = parse(head); status = rec['status'] = int(line.split(' ')[1])
        if not (100 <= status < 200 and status != 101): break
        t.sendall(head)
    for h in rh if cookies else ():
        if h[0].lower() == 'set-cookie':
            name, _, val = h[1].split(';')[0].partition('=')
            S.record(val.strip()); rec.setdefault('keys', []).append('set-cookie ' + S.mask(name.strip())[:40])
    close = qclose or 'close' in hget(rh, 'connection').lower()
    if status == 101:    # WebSocket: headers were handled above; frames relayed unchanged (U4)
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
    keys = [] if infer else S.record_json(body)    # never from model output (inference())
    if keys: rec.setdefault('keys', []).extend(S.mask(k)[:40] for k in keys)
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
        for d in (*pay, *(d for _, d in pieces)):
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
    if found and path not in BODY_PATHS: return local(t, 400, rec, f'fake-in-body {S.mask(path)[:80]}')    # review fix 2 (N3)
    if found and path == BODY_PATHS[1] and not A.pass_revoke:    # W107 A11: the client never ends the box's grant
        return local(t, 200, rec, 'revoke-local: the grant stays (proxy.py revoke ends it)', b'{}')
    learn = None
    if found and path == BODY_PATHS[0]:    # W107 A11: the proxy writes the refresh body; the client only names its fake
        txt, learn = refresh_body(body, hdrs, found)
        if txt.startswith('refused '): return local(t, 400, rec, txt, b'{"error":"invalid_request"}')
        found = sorted(f for f in S.fmap if f in txt)
    if not found:    # nothing to swap (for example a sign-in code exchange): forwarded as sent, reply scanned
        try: u = upstream(host)
        except OSError as e: return local(t, 502, rec, 'upstream ' + type(e).__name__)
        with u: u.sendall(build(line, h2) + body); return response(t, rf, u, 'POST', rec, False, inference(line.split(' ')[1]))
    key = (rec['path'], tuple(found))
    with S.lock:
        hit = S.replay.get(key)
        if hit and time.time() - hit[0] < REPLAY_S:
            rec.update(status=hit[2]); rec['events'].append('refresh-replay'); log(**rec); t.sendall(hit[1]); return True
        if S.st.get('inflight'):    # review fix 1: an earlier swapped token request has no stored outcome
            return local(t, 400, rec, 'REAL REFRESH LOST: sign in again', b'{"error":"invalid_grant"}')
        try:
            S.mark(path)
        except OSError: return local(t, 503, rec, 'REAL STATE NOT SAVED')
        for f in found: txt = txt.replace(f, S.fmap[f][1])
        body = txt.encode('latin-1')
        h2 = without(hdrs, 'content-length', 'transfer-encoding', 'accept-encoding') + [['Content-Length', str(len(body)), None], ['Accept-Encoding', 'identity', None]]
        rec['swapped'] = ['body']
        status, out = refresh(host, line, h2, body, rec, learn)
        done = status in (400, 401) or (path == BODY_PATHS[1] and 200 <= status < 300)    # r2 fix 3: rotate() clears it on a stored refresh
        if not done and status != 502 and S.st.get('inflight'): rec['events'].append('REAL REFRESH OUTCOME UNKNOWN: the next one is answered locally')
        if done and S.st.get('inflight'):    # a definite outcome without a rotation; any other reply keeps the mark
            try: S.mark(None)
            except OSError: status, out = 502, b'HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\nConnection: close\r\n\r\n'; rec['events'].append('REAL STATE NOT SAVED')
        S.replay[key] = (time.time(), out, status)
    log(**rec); t.sendall(out)
    return status != 502

def refresh_body(body, hdrs, found):
    """(the body to send with the client's fake still in it, a pin to learn or None), or ('refused <why>', None).
    The client may name only its own refresh fake; grant_type is fixed and client_id and scope must equal the pin:
    set by `init --client-id --scope`, or learnt from the first refresh and kept in state.json (W107 A11)."""
    if not hget(hdrs, 'content-type').lower().startswith('application/json'): return 'refused refresh not JSON', None
    try: j = json.loads(body)
    except ValueError: return 'refused refresh not JSON', None
    if not isinstance(j, dict) or set(j) - set(REFRESH_KEYS) or j.get('grant_type') != 'refresh_token':
        return 'refused refresh shape', None
    f = j.get('refresh_token')
    if found != [f] or S.fmap[f][2] != 'refresh': return 'refused refresh fake', None
    want = {k: j.get(k) for k in ('client_id', 'scope')}
    if any(v is not None and not isinstance(v, str) for v in want.values()): return 'refused refresh shape', None
    pin = S.st.get('pin')
    if pin and pin != want: return 'refused refresh steered: ' + ' '.join(k for k in want if want[k] != pin.get(k)), None
    out = {'grant_type': 'refresh_token', 'refresh_token': f, **{k: v for k, v in want.items() if v is not None}}
    return json.dumps(out), (None if pin else want)

def refresh(host, line, hdrs, body, rec, learn=None):
    ev = rec['events']
    def bad(event): ev.append(event); rec['status'] = 502; return 502, b'HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\nConnection: close\r\n\r\n'
    try:
        with upstream(host) as u:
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
                S.rotate(j, learn)    # a pin is kept only with a refresh upstream accepted
                if learn: ev.append('refresh pin learnt: ' + ' '.join(sorted(k for k, v in learn.items() if v is not None)))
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
    elif status in (400, 401): ev.append('REAL REFRESH REJECTED: sign in again')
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
        body = json.dumps({'token': v, **({'token_type_hint': hint} if hint else {}), **({'client_id': pin['client_id']} if pin.get('client_id') else {})}).encode()
        status = 0
        try:
            with upstream(PLATFORM) as u:
                u.sendall(build('POST ' + BODY_PATHS[1] + ' HTTP/1.1', [['Host', PLATFORM, None], ['Content-Type', 'application/json', None],
                                ['Content-Length', str(len(body)), None], ['Connection', 'close', None]]) + body)
                status = int(parse(read_head(u.makefile('rb')) or b'x')[0].split(' ')[1])
        except (OSError, ValueError, IndexError) as e: print(f'revoke {name}: {type(e).__name__}, kept'); bad += 1; continue
        print(f'revoke {name}: upstream {status}' + ('' if 200 <= status < 300 else ', kept'))
        if not 200 <= status < 300: bad += 1; continue
        st['spent'] = (st['spent'] + [v])[-20:]
        if name == 'login': st.update(real=None, cur=None, prev=None)
        else: st['token'] = None
    S.save(st)
    sys.exit(1 if bad else 0)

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
    S = State(a.state_dir)
    if a.replay_s is not None: REPLAY_S = a.replay_s
    if a.log_cap is not None: LOG_CAP = a.log_cap
    if a.leaf_max is not None: LEAF_MAX = a.leaf_max
    upstream_setup(a)
    LOGFD = os.open(a.log, os.O_WRONLY | os.O_APPEND | os.O_CREAT, 0o640)
    srv = socketserver.ThreadingTCPServer((a.listen, a.port), Handler, bind_and_activate=False)
    srv.daemon_threads = srv.allow_reuse_address = True; srv.server_bind(); srv.server_activate()
    log(events=['start'], mode='REHEARSAL' if a.rehearsal else 'box', upstream='stub' if MAP else 'real', seq=S.st['seq'])
    print(f'listening {a.listen}:{srv.server_address[1]}' + (' REHEARSAL' if a.rehearsal else ''), flush=True)
    srv.serve_forever()

def init(a):
    """Writes state.json from the real side's files and the fake files the client gets; no value passes argv."""
    os.makedirs(a.state_dir, 0o700, exist_ok=True)
    lock_state(a.state_dir, 'init')    # never under a running serve, whose state in memory would overwrite it
    s = State(a.state_dir, a.fake_prefix)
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
        s.st.update(real={'access': oa[ka], 'refresh': orf[kr], 'expires': oe[ke]}, cur={'access': s.newfake(), 'refresh': s.newfake()}, prev=None)
        oa[ka], orf[kr] = s.st['cur']['access'], s.st['cur']['refresh']
        oe[ke] = int((time.time() + 120) * (1000 if oe[ke] > 1e11 else 1))    # 2 minutes ahead, unit kept
        s.save(); write_private(a.fake_login, json.dumps(j))
    if a.token:
        with open(a.token) as f: real = f.read().strip()
        if not real: fail(1, 'init: the token file is empty')
        s.st['token'] = {'real': real, 'fake': s.newfake()}; s.save(); write_private(a.fake_token, s.st['token']['fake'] + '\n')
    if a.client_id or a.scope: s.st['pin'] = {'client_id': a.client_id, 'scope': a.scope}; s.save()    # W107 A11
    for p in (a.fake_login, a.fake_token):
        if p and s.holds_real(open(p, 'rb').read(), pieces=True): os.unlink(p); fail(1, f'init: a real value reached {p}; removed')

def scan(a):
    """Leak scan (F3, F4): each real value whole and the first and last 16 characters of its random part, and any
    sk-ant- value that is neither an issued fake nor Anthropic-issued (printed as its kind and 8 hex of its SHA-256), in the files owned by --uid under each root (one filesystem per root),
    in --extra files, and in the environ and cmdline of the processes of --uid. Prints names and pids, never values."""
    with open(os.path.join(a.state_dir, 'state.json')) as f: st = json.load(f)
    vals = [v for v in [(st['real'] or {}).get('access'), (st['real'] or {}).get('refresh'), (st['token'] or {}).get('real')] + st['spent'] if v]
    for p in a.secret_file or []:
        with open(p) as f: vals += [w for w in f.read().split() if len(w) >= 40 and '-----' not in w]
    pats = [(p.encode(), k) for v in vals for p, k in ((v, 'whole'), (core(v)[:16], 'first16'), (core(v)[-16:], 'last16'))]
    fakes = {p[k].encode() for p in (st['cur'], st['prev']) if p for k in ('access', 'refresh')} | ({st['token']['fake'].encode()} if st['token'] else set())
    skant = re.compile(rb'sk-ant-[A-Za-z0-9_-]{20,}')
    hp = os.path.join(a.state_dir, 'issued.hashes')    # A96 run 2: an Anthropic-issued value (Remote Control's session token) is known
    issued = set(open(hp).read().split()) if os.path.exists(hp) else set()
    reals = {v.encode() for v in vals}    # a real value is already a 'whole' HIT; never print even a hash of it
    def unknown(m): return m not in fakes and not any(r in m for r in reals) and sha(m) not in issued
    out, bad, tot = [], [], {'files': 0, 'bytes': 0, 'procs': 0, 'extras': 0}

    skip = tuple(os.path.join(os.path.abspath(d), '') for d in a.sk_ant_skip or [])

    def scan_stream(f, label, sk=True):
        found, tail = set(), b''
        while True:
            chunk = f.read(1 << 20); data = tail + chunk; tot['bytes'] += len(chunk)
            found |= {k for p, k in pats if p in data}
            if sk: found |= {f'unknown-sk-ant({re.match(rb"sk-ant-([a-z0-9]+)-", m.group()).group(1).decode() if re.match(rb"sk-ant-[a-z0-9]+-", m.group()) else "?"} {sha(m.group())[:8]})'
                             for m in skant.finditer(data) if unknown(m.group()) and (m.end() < len(data) or not chunk)}
            if not chunk: break
            tail = data[-512:]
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
ALARMS = ('REAL VALUE FROM CLIENT', 'REAL REFRESH UNREADABLE', 'REAL STATE NOT SAVED', 'fake-elsewhere', 'log-cap')
STATUS_TAIL = 8 << 20

def status(a):
    now, bad = time.time(), []
    iso = lambda t: time.strftime('%Y-%m-%d %H:%M UTC', time.gmtime(t))
    try:
        with open(os.path.join(a.state_dir, 'state.json')) as f: st = json.load(f)
        exp, seq = int(st['real']['expires']), int(st['seq'])
    except FileNotFoundError: print('sign-in: none (sudo claude-vm signin)'); sys.exit(1)
    except (OSError, ValueError, KeyError, TypeError): print('sign-in: state unreadable'); sys.exit(1)
    ok = rej = 0; seen = dict.fromkeys(ALARMS, 0)
    try:
        with open(a.log, 'rb') as f:
            f.seek(max(0, os.fstat(f.fileno()).st_size - STATUS_TAIL))
            for line in f:
                try: r = json.loads(line)
                except ValueError: continue
                if not isinstance(r, dict): continue
                t, evs = r.get('t'), r.get('events')
                if not isinstance(evs, list): continue
                t = t if isinstance(t, (int, float)) else now    # log-cap carries no time: counted as now
                for e in (e for e in evs if isinstance(e, str)):
                    if e.startswith('refresh rotated'): ok = max(ok, t)
                    elif e.startswith('REAL REFRESH REJECTED'): rej = max(rej, t)
                    for k in ALARMS:
                        if e.startswith(k) and t >= now - a.window: seen[k] += 1
    except FileNotFoundError: pass
    except OSError: bad.append('log unreadable')
    print(f'sign-in: held, refreshed {seq} times')
    print(f'access expires: {iso(exp)} ({"in" if exp > now else "past, renewed on next use;"} {abs(int(exp - now)) // 60} min{"" if exp > now else " ago"})')
    print(f'last refresh: {iso(ok) if ok else "none logged"}')
    if rej > ok: bad.append(f'refresh REJECTED upstream at {iso(rej)}: sudo claude-vm signin')
    n = {k: v for k, v in seen.items() if v}
    print('alarms (%d h): %s' % (a.window // 3600, ', '.join(f'{k} {v}' for k, v in n.items()) or 'none'))
    if n: bad.append('alarms in the log: ' + ', '.join(n))
    for b in bad: print(f'problem: {b}')
    sys.exit(1 if bad else 0)

def main():
    ap = argparse.ArgumentParser(description='sign-in proxy (see the file header)')
    sub = ap.add_subparsers(dest='cmd', required=True)
    sub.add_parser('ca').add_argument('ca_dir')
    p = sub.add_parser('leaf'); p.add_argument('ca_dir'); p.add_argument('host')
    p = sub.add_parser('init')
    for o in ('--state-dir', '--login', '--fake-login', '--token', '--fake-token', '--client-id', '--scope'): p.add_argument(o)
    p.add_argument('--fake-prefix', default='fake-')
    p = sub.add_parser('serve')
    for o in ('--state-dir', '--ca-dir', '--log'): p.add_argument(o, required=True)
    p.add_argument('--port', type=int, default=0); p.add_argument('--fake-lifetime', type=int); p.add_argument('--listen', default='127.0.0.1')
    p.add_argument('--tunnel-allow', action='append', type=str.lower)
    p.add_argument('--upstream-map', action='append'); p.add_argument('--upstream-ca'); p.add_argument('--expect-uid', type=int)
    p.add_argument('--replay-s', type=int); p.add_argument('--log-cap', type=int); p.add_argument('--leaf-max', type=int)
    for o in ('--rehearsal', '--offline', '--crash-after-state-write', '--pass-revoke'): p.add_argument(o, action='store_true')
    p = sub.add_parser('revoke')
    p.add_argument('--state-dir', required=True); p.add_argument('--upstream-map', action='append'); p.add_argument('--upstream-ca')
    p.add_argument('--expect-uid', type=int); p.add_argument('--rehearsal', action='store_true'); p.add_argument('--offline', action='store_true')
    p = sub.add_parser('status')
    p.add_argument('--state-dir', required=True); p.add_argument('--log', required=True); p.add_argument('--window', type=int, default=86400)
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
        init(a)
    elif a.cmd == 'serve': serve(a)
    elif a.cmd == 'revoke': revoke(a)
    elif a.cmd == 'status': status(a)
    else: scan(a)

if __name__ == '__main__':
    main()
