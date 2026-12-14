#!/usr/bin/python3 -I
"""claude-push: a VM session's push, approved on the phone with a passkey (W99; plan:
.agent-runs/2026-12-14-w99-passkey-push/plan.md, sections 1.5-1.7; the contract Kanri's page will speak).
One file, stdlib only; ES256 through the system openssl. Rights come from the user running it, never from an
argument (plan 1.1), and the live code takes no path from the environment or argv (R5): every path is a
constant under the root '' (live) or a test root (`--test-root D`: D named selftest-<8hex>, holding
.claude-push-test-root, not a link, owned by the caller; under /var/lib/claude-push when the caller is root
or claude-push).
  challenge                      a request's challenge (1.6): its ten fields as a JSON object on stdin, the
                                 base64url of SHA-256(M) on stdout (exit 1 `bad <field>`)
  --test-root D verify ID FILE   test only: request ID approved with the inbox assertion in FILE (1.7 step 3)
                                 under D's lock; prints `ok`, `refused <code>` (exit 1) or `busy` (exit 3)
  [--test-root D] tick           as claude-push (the timer and the path unit): the inbox, the VM's requests,
                                 prepare, expire, verify, push, the view, the results (see tick() below)
  [--test-root D] page           as claude-push-web (claude-push-web.service): the approval page on fd 3, the
                                 socket unit's 127.0.0.1 listener (plan 1.4); reads the view, writes the inbox
  enroll, list, revoke, keys, selftest   later chunks (plan section 6), not built yet
verify_assertion() is the one check of an assertion: approve() (the tick) and enrollment's proof (1.9.1 d)
both call it.
"""
import base64, fcntl, hashlib, http.server, json, os, pwd, re, secrets, shutil, signal, socket, socketserver, stat, subprocess, sys, tempfile, threading, time

OPENSSL = '/usr/bin/openssl'
PUSHER = 'claude-push'
LIVE_HOME = '/var/lib/claude-push'
MARK = '.claude-push-test-root'
TEST_NAME = re.compile(r'selftest-[0-9a-f]{8}')
EXPIRY = 600                    # criterion 4: a request expires 10 minutes after preparation
CHECK_MAX = 180                 # R1: the Serve check's `ok` counts only while under 180 s old
CD_MAX, AD_MAX, CRED_MAX = 4096, 1024, 1023    # clientDataJSON; authenticatorData (R8); credential id (WebAuthn L3)
REC_MAX, INBOX_MAX, CONF_MAX = 1 << 20, 16 << 10, 1 << 20
UP, UV, AT, ED = 0x01, 0x04, 0x40, 0x80        # authenticatorData flags (WebAuthn L3, 6.1)
# DER SubjectPublicKeyInfo of an uncompressed P-256 key: this prefix (ecPublicKey, prime256v1), 0x04, x, y
P256 = bytes.fromhex('3059301306072a8648ce3d020106082a8648ce3d030107034200')
# Plan 1.5: the states, and the only moves (open and pushing are the only states that move)
STATES = ('refused', 'open', 'expired', 'denied', 'pushing', 'pushed', 'failed', 'unknown')
MOVES = {'open': ('expired', 'denied', 'pushing', 'failed'), 'pushing': ('pushed', 'failed', 'unknown')}
REC_KEYS = ('v', 'id', 'vmkey', 'repo', 'slug', 'branch', 'snap', 'target', 'tip', 'base', 'main', 'created',
            'expires', 'nonce', 'challenge', 'state', 'reason', 'facts', 'commits', 'from')
MSG_KEYS = ('id', 'credential', 'clientDataJSON', 'authenticatorData', 'signature')
CRED_KEYS = ('id', 'label', 'spki', 'aaguid', 'be', 'bs', 'added', 'revoked')


def rx(p):
    c = re.compile(p)
    return lambda v: isinstance(v, str) and c.fullmatch(v) is not None

ID, HEX40, NONCE, VMKEY, AAGUID = rx(r'[0-9a-f]{16}'), rx(r'[0-9a-f]{40}'), rx(r'[0-9a-f]{32}'), rx(r'[0-9]{1,12}-[0-9a-f]{16}'), rx(r'[0-9a-f]{32}')
LABEL = rx(r'[A-Za-z0-9][A-Za-z0-9 ._-]{0,63}')
B64U = rx(r'[A-Za-z0-9_-]*')
HOST = r'[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)+'
RP, ORIGIN = rx(HOST), re.compile(r'https://(' + HOST + r')(:[1-9][0-9]{0,4})?')
CHECK = re.compile(r'(ok|bad [a-z0-9-]{1,40}) ([0-9]{1,12})\n?')
# box-push's own patterns (box-push.sh lines 44-46, claude-vm-git.sh line 38), the same in the challenge
_repo, _slug, _branch = rx(r'[A-Za-z0-9][A-Za-z0-9._-]{0,99}'), rx(r'[A-Za-z0-9-]+/[A-Za-z0-9][A-Za-z0-9._-]{0,99}'), rx(r'[A-Za-z0-9_][A-Za-z0-9._/-]{0,199}')
def isint(v): return type(v) is int    # never a bool
def repo_ok(v): return _repo(v) and '..' not in v
def slug_ok(v): return _slug(v) and '..' not in v
def base_ok(v): return v == 'none' or HEX40(v)


def ref_ok(v):
    """box-push's branch pattern plus git check-ref-format's rules that its characters leave open: no `..`,
    no empty part (`//`, a trailing `/`), no part starting with `.` or ending in `.lock`, no trailing `.`."""
    return _branch(v) and '..' not in v and not v.endswith('.') and all(
        p and not p.startswith('.') and not p.endswith('.lock') for p in v.split('/'))


def targets_parse(s):
    """PUSHGATE_TARGETS (plan 1.8): space-separated items, each an exact branch name or `<prefix>/*` (`*`
    only as the last part). A list of (name, under) pairs, or None when any item is not one (never a guess)."""
    out = []
    for it in s.split() if isinstance(s, str) else ():
        under = it.endswith('/*')
        name = it[:-2] if under else it
        if not ref_ok(name):
            return None
        out.append((name, under))
    return out or None


def target_allowed(t, items):
    """Silent failure 10: a prefix match on whole parts only (vm/* takes vm/a and vm/a/b; never vm, vmx/a, main)."""
    return ref_ok(t) and any(t.startswith(n + '/') if under else t == n for n, under in items or ())


# --- the challenge (plan 1.6) ---

CH_FIELDS = (('id', ID), ('repo', repo_ok), ('slug', slug_ok), ('branch', ref_ok), ('target', ref_ok),
             ('tip', HEX40), ('base', base_ok), ('expires', lambda v: isint(v) and 0 < v < 10 ** 12), ('nonce', NONCE))


def message(r):
    """M: `claude-push-v1` then the nine fields as `key=value`, each line ending in \\n, nothing else. Every
    value passes its pattern first, so none holds a newline or a non-ASCII byte; expires is decimal with no sign
    and no leading zero (Python's int formatting of a positive int)."""
    for k, ok in CH_FIELDS:
        if not ok(r.get(k)):
            raise ValueError(f'bad {k}')
    return ('claude-push-v1\n' + ''.join(f'{k}={r[k]}\n' for k, _ in CH_FIELDS)).encode('ascii')


def challenge(r): return hashlib.sha256(message(r)).digest()


# --- strict decoders (silent failure 2) ---

def _pairs(pairs):
    d = {}
    for k, v in pairs:
        if k in d:
            raise ValueError(f'duplicate key {k!r}')
        d[k] = v
    return d


def _const(c): raise ValueError(f'{c} is not JSON')


def jload(b):
    """JSON from bytes: UTF-8 only (strict), duplicate keys, NaN and Infinity refused (plan 1.5)."""
    return json.loads(b.decode('utf-8'), object_pairs_hook=_pairs, parse_constant=_const)


def b64u(b): return base64.urlsafe_b64encode(b).rstrip(b'=').decode('ascii')


def b64u_dec(s, lo, hi):
    """Base64url with no padding, canonical (no stray bits: it encodes back to the same text), lo to hi bytes."""
    if not B64U(s) or len(s) % 4 == 1:
        raise ValueError('not base64url')
    b = base64.urlsafe_b64decode(s + '=' * (-len(s) % 4))
    if b64u(b) != s or not lo <= len(b) <= hi:
        raise ValueError('not canonical base64url, or out of size')
    return b


def der_sig_ok(b):
    """An ECDSA signature in strict DER: a SEQUENCE of two minimal positive INTEGERs of 1 to 33 bytes."""
    if not 8 <= len(b) <= 72 or b[0] != 0x30 or b[1] != len(b) - 2:
        return False
    i = 2
    for _ in range(2):
        if i + 2 > len(b) or b[i] != 0x02:
            return False
        n = b[i + 1]
        v = b[i + 2:i + 2 + n]
        if not 1 <= n <= 33 or len(v) != n or v[0] & 0x80 or (n > 1 and v[0] == 0 and not v[1] & 0x80):
            return False
        i += 2 + n
    return i == len(b)


def spki_ok(b): return len(b) == 91 and b.startswith(P256) and b[26] == 0x04


def pem_of(spki):
    t = base64.b64encode(spki).decode('ascii')
    return ('-----BEGIN PUBLIC KEY-----\n' + ''.join(t[i:i + 64] + '\n' for i in range(0, len(t), 64)) +
            '-----END PUBLIC KEY-----\n').encode('ascii')


# --- the assertion (plan 1.7 step 3, its store-free part) ---

def signed(spki, data, sig, tmp):
    """ES256 by the system openssl: true only on exit 0 with stdout exactly `Verified OK` (silent failure 1).
    The key and signature go to a fresh 0700 folder under tmp; the signed data on stdin."""
    d = None
    try:
        d = tempfile.mkdtemp(dir=tmp)
        pem, der = os.path.join(d, 'key.pem'), os.path.join(d, 'sig.der')
        for p, b in ((pem, pem_of(spki)), (der, sig)):
            with open(p, 'xb') as f:
                f.write(b)
        r = subprocess.run([OPENSSL, 'dgst', '-sha256', '-verify', pem, '-signature', der], input=data,
                           capture_output=True, env={'PATH': '/usr/bin:/bin', 'LC_ALL': 'C'}, timeout=30)
        return r.returncode == 0 and r.stdout == b'Verified OK\n'
    except (OSError, subprocess.SubprocessError):
        return False
    finally:
        if d:
            shutil.rmtree(d, ignore_errors=True)


def verify_assertion(a, chal, origins, rp, spki, tmp):
    """Checks one assertion against the expected 32-byte challenge, the exact origins, the RP ID and the key's
    DER (91 bytes); refuses at the first failure, in plan 1.7 step 3's order. a: a dict of the message's
    base64url strings (clientDataJSON, authenticatorData, signature). Returns (None, sign count) or (code, None).
    The caller checks the credential id, and the count against the stored one."""
    try:
        cd = b64u_dec(a.get('clientDataJSON'), 2, CD_MAX)
        ad = b64u_dec(a.get('authenticatorData'), 37, 4 * AD_MAX)    # past AD_MAX: bad-authdata below
        sig = b64u_dec(a.get('signature'), 8, 72)
        c = jload(cd)
        if not isinstance(c, dict) or not der_sig_ok(sig):
            raise ValueError('not an object, or not DER')
    except (AttributeError, ValueError):
        return 'bad-encoding', None
    if c.get('type') != 'webauthn.get':
        return 'bad-type', None
    if c.get('challenge') != b64u(chal):
        return 'bad-challenge', None
    if not isinstance(c.get('origin'), str) or c['origin'] not in origins:
        return 'bad-origin', None
    if c.get('crossOrigin', False) is not False or 'topOrigin' in c:
        return 'cross-origin', None
    # R8: attested credential data never comes with get(); with no extensions the data is exactly 37 bytes;
    # with ED set, 38 to 1024 bytes, not parsed (the signature covers every byte).
    fl = ad[32]
    if fl & AT or (len(ad) != 37 if not fl & ED else not 38 <= len(ad) <= AD_MAX):
        return 'bad-authdata', None
    if ad[:32] != hashlib.sha256(rp.encode('ascii')).digest():
        return 'bad-rp', None
    if not fl & UP:
        return 'no-up', None
    if not fl & UV:
        return 'no-uv', None
    if not signed(spki, ad + hashlib.sha256(cd).digest(), sig, tmp):
        return 'bad-signature', None
    return None, int.from_bytes(ad[33:37], 'big')


# --- the box's files ---

class Box:
    """Every path, under the live root '' or a test root (R5). trust: the uid that owns the root-only files
    (credentials, origins, rp, the check state): 0 live, the marker's owner under a test root."""
    def __init__(s, root='', trust=0):
        s.root, s.trust = root, trust
        s.home = root + LIVE_HOME
        s.store, s.events = s.home + '/store/requests', s.home + '/store/events.log'
        s.counters, s.lockf, s.tmp = s.home + '/state/counters.json', s.home + '/run.lock', s.home + '/tmp'
        etc = root + '/etc/selfhost-box/claude-push'
        s.creds, s.origins, s.rp = etc + '/credentials.json', etc + '/origins', etc + '/rp'
        s.check = root + '/run/claude-push-check/state'
        # the main session's calls (chunk 3): targets (one PUSHGATE_TARGETS item a line) and cap (PUSHGATE_CAP),
        # rendered by install, root's; last-bad (`bad <unix>`), written by the minute check (chunk 6)
        s.targets, s.cap, s.lastbad = etc + '/targets', etc + '/cap', root + '/run/claude-push-check/last-bad'
        s.pageport = etc + '/page-port'    # PUSHGATE_LOCAL_PORT, rendered by install like targets and cap (chunk 4)
        s.inbox, s.view = root + '/var/lib/claude-push-inbox', root + '/var/lib/claude-push-view/view.json'
        st = s.home + '/state'
        s.lastpoll, s.lasttick, s.stuck, s.sent = st + '/last-poll', st + '/last-tick', st + '/inbox-stuck', st + '/sent.json'

    def rec(s, rid): return f'{s.store}/{rid}.json'


def uid_of(name):
    try:
        return pwd.getpwnam(name).pw_uid
    except KeyError:
        return None


def test_root(d):
    """A Box under test root d, or ValueError: d absolute, no link anywhere on it, named selftest-<8hex>, a
    directory owned by the caller and writable by no one else, holding the marker (a regular file of the same
    owner); root and claude-push accept only /var/lib/claude-push/selftest-<8hex> (selftest's, plan 3.17)."""
    st = os.lstat(d)
    me = os.geteuid()
    if not (os.path.isabs(d) and os.path.realpath(d) == d and TEST_NAME.fullmatch(os.path.basename(d))
            and stat.S_ISDIR(st.st_mode) and st.st_uid == me and not st.st_mode & 0o022):
        raise ValueError(f'{d} is not a test root')
    m = os.lstat(os.path.join(d, MARK))
    if not stat.S_ISREG(m.st_mode) or m.st_uid != me:
        raise ValueError(f'{d} has no {MARK}')
    if me in (0, uid_of(PUSHER)) and os.path.dirname(d) != LIVE_HOME:
        raise ValueError(f'{d} is not under {LIVE_HOME}')
    return Box(d, m.st_uid)


def read_file(path, cap, uid):
    """The bytes of a regular file opened without following a link, at most cap bytes, owned by uid and
    writable by no one else; None when it does not exist. OSError or ValueError for anything else."""
    try:
        fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK | os.O_CLOEXEC)
    except FileNotFoundError:
        return None
    with os.fdopen(fd, 'rb') as f:
        st = os.fstat(f.fileno())
        if not stat.S_ISREG(st.st_mode) or st.st_uid != uid or st.st_mode & 0o022 or st.st_size > cap:
            raise ValueError(f'{path}: not a regular file of uid {uid}, or writable by others, or too big')
        b = f.read(cap + 1)
    if len(b) > cap:
        raise ValueError(f'{path}: too big')
    return b


def write_json(path, obj, new=False, mode=0o600):
    write_bytes(path, json.dumps(obj, separators=(',', ':')).encode('ascii'), new, mode)


def write_bytes(path, data, new=False, mode=0o600):
    """Written whole (plan 1.5): a .tmp-<16hex> file beside it (mode, past the umask), fsync, then rename (new:
    link, which refuses an existing file, so a record is never overwritten by a new one), then the folder's fsync."""
    d = os.path.dirname(path)
    tmp = f'{d}/.tmp-{secrets.token_hex(8)}'
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW | os.O_CLOEXEC, 0o600)
    try:
        with os.fdopen(fd, 'wb') as f:
            os.fchmod(f.fileno(), mode)
            f.write(data)
            f.flush()
            os.fsync(f.fileno())
        if new:
            os.link(tmp, path)
        else:
            os.rename(tmp, path)
    finally:
        try:
            os.unlink(tmp)
        except FileNotFoundError:
            pass
    dfd = os.open(d, os.O_RDONLY | os.O_DIRECTORY | os.O_CLOEXEC)
    try:
        os.fsync(dfd)
    finally:
        os.close(dfd)


def home_ok(box):
    """The pusher's home is exactly a 0700 folder of the caller (plan 1.3); its folders are made 0700."""
    st = os.lstat(box.home)
    if not stat.S_ISDIR(st.st_mode) or st.st_uid != os.geteuid() or stat.S_IMODE(st.st_mode) != 0o700:
        return False
    for d in (box.store, os.path.dirname(box.counters), box.tmp):
        os.makedirs(d, 0o700, exist_ok=True)
    return True


def lock(box):
    """The one lock (plan 1.9.3), non-blocking: the fd, or None when another run holds it."""
    fd = os.open(box.lockf, os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW | os.O_CLOEXEC, 0o600)
    try:
        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except BlockingIOError:
        os.close(fd)
        return None
    return fd


def event(box, rid, frm, to, reason, now):
    """One line appended to events.log (append-only, plan 1.5)."""
    line = json.dumps({'t': now, 'id': rid, 'from': frm, 'to': to, 'reason': reason}, separators=(',', ':')) + '\n'
    fd = os.open(box.events, os.O_WRONLY | os.O_APPEND | os.O_CREAT | os.O_NOFOLLOW | os.O_CLOEXEC, 0o600)
    try:
        os.write(fd, line.encode('ascii'))
        os.fsync(fd)
    finally:
        os.close(fd)


def load_record(box, rid):
    """A request record, None when there is none. ValueError when the file is not one: not the pusher's own
    regular file, not strict JSON, another key set, another id or an unknown state."""
    if not ID(rid):
        raise ValueError('bad id')
    b = read_file(box.rec(rid), REC_MAX, os.geteuid())
    if b is None:
        return None
    r = jload(b)
    if not isinstance(r, dict) or sorted(r) != sorted(REC_KEYS) or not isint(r['v']) or r['v'] != 1 \
            or r['id'] != rid or r['state'] not in STATES:
        raise ValueError(f'{rid}: not a request record')
    return r


def put_record(box, r, now):
    """A new record (never over an existing one) and its event from none."""
    write_json(box.rec(r['id']), r, new=True)
    event(box, r['id'], None, r['state'], r['reason'], now)


def move(box, r, to, reason, now):
    """Plan 1.5's moves only: the record is rewritten whole, then the event appended (the record is the truth)."""
    if to not in MOVES.get(r['state'], ()):
        raise ValueError(f"{r['id']}: {r['state']} never moves to {to}")
    n = dict(r, state=to, reason=reason)
    write_json(box.rec(r['id']), n)
    event(box, r['id'], r['state'], to, reason, now)
    return n


def open_ok(r):
    """An open record holds every field as prepare writes it: the challenge's fields pass (1.6), the stored
    challenge is the one they give, and it expires at most EXPIRY after it was made."""
    try:
        ch = challenge(r)
    except ValueError:
        return False
    return (VMKEY(r['vmkey']) and r['snap'] == 'box-push/' + r['vmkey'] and base_ok(r['main'])
            and isint(r['created']) and 0 < r['expires'] - r['created'] <= EXPIRY and r['challenge'] == b64u(ch)
            and isinstance(r['facts'], dict) and isinstance(r['commits'], list) and (r['from'] is None or ID(r['from'])))


def check_code(box, now):
    """R1: None while the Serve check's state file (root's) reads `ok <unix>` under CHECK_MAX old;
    serve-bad when it reads bad; serve-unchecked for anything else (missing, stale, ahead of the clock, garbled)."""
    try:
        m = CHECK.fullmatch((read_file(box.check, 64, box.trust) or b'').decode('ascii'))
    except (OSError, ValueError):
        m = None
    if m and m.group(1) != 'ok':
        return 'serve-bad'
    return None if m and 0 <= now - int(m.group(2)) < CHECK_MAX else 'serve-unchecked'


def load_creds(box):
    """credentials.json (plan 1.5, root's) as {id: entry}; None when missing, unreadable, not exactly the
    format, or holding an id twice (every approval then refused no-keys, silent failure 11)."""
    try:
        j = jload(read_file(box.creds, CONF_MAX, box.trust) or b'null')
        if not isinstance(j, dict) or sorted(j) != ['keys', 'v'] or not isint(j['v']) or j['v'] != 1 or not isinstance(j['keys'], list):
            return None
        out = {}
        for k in j['keys']:
            if not (isinstance(k, dict) and sorted(k) == sorted(CRED_KEYS) and k['id'] not in out and LABEL(k['label'])
                    and spki_ok(b64u_dec(k['spki'], 91, 91)) and AAGUID(k['aaguid']) and type(k['be']) is bool
                    and type(k['bs']) is bool and isinstance(k['added'], str) and (k['revoked'] is None or isinstance(k['revoked'], str))):
                return None
            b64u_dec(k['id'], 1, CRED_MAX)
            out[k['id']] = k
        return out or None
    except (OSError, ValueError):
        return None


def load_lines(path, uid, ok):
    """A root-owned list, one item per line, each passing ok; None when missing, empty or any line does not."""
    try:
        t = (read_file(path, 4096, uid) or b'').decode('ascii')
    except (OSError, ValueError):
        return None
    ls = t[:-1].split('\n') if t.endswith('\n') else t.split('\n')
    return ls if t and all(ok(x) for x in ls) else None


def load_config(box):
    """(origins, rp), or None: the RP ID one host name; each origin exact https, its host the RP ID or under
    it (WebAuthn's rule; a list that breaks it is a mistake, refused rather than half used)."""
    rp = load_lines(box.rp, box.trust, RP)
    origins = load_lines(box.origins, box.trust, ORIGIN.fullmatch)
    if not rp or len(rp) != 1 or not origins:
        return None
    for o in origins:
        h = ORIGIN.fullmatch(o).group(1)
        if h != rp[0] and not h.endswith('.' + rp[0]):
            return None
    return origins, rp[0]


def load_counters(box):
    """{credential id: last sign count}; {} when none was written yet; None when unreadable or not that."""
    try:
        j = jload(read_file(box.counters, CONF_MAX, os.geteuid()) or b'{}')
    except (OSError, ValueError):
        return None
    ok = isinstance(j, dict) and all(isint(v) and 0 <= v < 1 << 32 for v in j.values())
    return j if ok else None


def approve(box, msg, now=None):
    """Plan 1.7 step 3 on one inbox assertion, the caller holding run.lock. Refuses at the first failure, nothing
    pushed: an open record moves to failed with the code as reason (to expired when past its expiry); a record
    that is not open (replay, denied, done) or not readable does not move. On success the sign count, then the
    move to pushing, are written before any push. Returns (None, record) or (code, record or None)."""
    now = int(time.time()) if now is None else now
    if not isinstance(msg, dict) or not ID(msg.get('id')):
        return 'bad-message', None
    code = check_code(box, now)
    try:
        r = load_record(box, msg['id'])
    except (OSError, ValueError):
        return 'bad-record', None
    if r is None or r['state'] != 'open':
        return code or 'not-open', r
    if not code and not open_ok(r):
        return 'bad-record', r
    if not code:
        code = was_bad(box, r)
    if not code and now >= r['expires']:
        return 'expired', move(box, r, 'expired', 'expired', now)
    if not code:
        code = approve_checks(box, r, msg)
    if code:
        return code, move(box, r, 'failed', code, now)
    return None, move(box, r, 'pushing', f"key {msg['credential'][:12]}", now)


def approve_checks(box, r, msg):
    """The target, the credential, the configuration and the assertion; on success writes the sign count. A code
    or None. The target is checked again against the rendered list (it may have narrowed since prepare)."""
    tg = load_targets(box)
    if tg is None:
        return 'bad-config'
    if not target_allowed(r['target'], tg):
        return 'bad-target'
    creds = load_creds(box)
    if creds is None:
        return 'no-keys'
    k = creds.get(msg.get('credential')) if isinstance(msg.get('credential'), str) else None
    if k is None:
        return 'unknown-key'
    if k['revoked'] is not None:
        return 'revoked-key'
    if sorted(msg) != sorted(MSG_KEYS):
        return 'bad-encoding'
    cfg = load_config(box)
    if cfg is None:
        return 'bad-config'
    code, n = verify_assertion(msg, challenge(r), cfg[0], cfg[1], b64u_dec(k['spki'], 91, 91), box.tmp)
    if code:
        return code
    cs = load_counters(box)
    if cs is None:
        return 'bad-counters'
    # Criterion 5 (WebAuthn L3 6.1.1): a count that is not 0 on both sides must grow; a stored one only rises.
    old = cs.get(k['id'], 0)
    if (old or n) and n <= old:
        return 'counter-back'
    write_json(box.counters, dict(cs, **{k['id']: n}))
    return None


# --- the tick (plan 1.7 steps 3-5, 1.9.2-1.9.4; chunk 3) ---

RUNNER = os.path.join(os.path.dirname(os.path.realpath(__file__)), 'claude-push-run.sh')
WEB = 'claude-push-web'
POLL_EVERY, CAP_WINDOW, TMP_KEEP, INBOX_FILES, VIEW_CLOSED = 60, 3600, 10, 50, 30
VMKEY_PAST, VMKEY_AHEAD = 7 * 86400, 86400      # silent failure 15: the VM's clock only drops a request
T_REQ, T_PREP, T_PUSH = 120, 300, 600           # the runner's limits (s); the unit's own is 30 min
INBOX_NAME = re.compile(r'(assert|deny|prepare)-([0-9a-f]{16})-[0-9a-f]{16}\.json')
TMP_NAME = re.compile(r'\.tmp-[0-9a-f]{16}')
CODE = rx(r'[a-z][a-z0-9-]{0,39}')              # vm-git-serve's result grammar (chunk 2)
LASTBAD = re.compile(r'bad ([0-9]{1,12})\n?')
# Refusals before any git work: not counted by the cap (plan 1.5 counts what got past the name checks; a target
# or config refusal and the cap's own refusal fetch nothing either, and counting them would let them feed it).
PRE_GATE = ('bad-name', 'bad-target', 'bad-config', 'cap')


def log(m): print(f'claude-push: {m}', file=sys.stderr)


def was_bad(box, r):
    """The swap window (main session's call): the minute check writes `bad <unix>` to last-bad when it last saw a
    bad Serve state; a request made at or before then is refused serve-was-bad (its page may not have been ours).
    No file: never bad. Unreadable or garbled: serve-unchecked."""
    try:
        b = read_file(box.lastbad, 64, box.trust)
    except (OSError, ValueError):
        return 'serve-unchecked'
    if b is None:
        return None
    m = LASTBAD.fullmatch(b.decode('ascii', 'replace'))
    if not m:
        return 'serve-unchecked'
    return 'serve-was-bad' if int(m.group(1)) >= r['created'] else None


def load_targets(box):
    """The rendered PUSHGATE_TARGETS, one item a line (targets_parse's items); None when missing or any line is
    not one item (bad-config: never a guess)."""
    ls = load_lines(box.targets, box.trust, lambda x: x.split() == [x] and targets_parse(x) is not None)
    return targets_parse(' '.join(ls)) if ls else None


def load_cap(box):
    ls = load_lines(box.cap, box.trust, rx(r'[1-9][0-9]?'))
    return int(ls[0]) if ls and len(ls) == 1 else None


def all_records(box):
    """Every readable record; one that is not is skipped and said (it never moves)."""
    out = []
    for n in sorted(os.listdir(box.store)):
        if n.endswith('.json') and ID(n[:-5]):
            try:
                r = load_record(box, n[:-5])
            except (OSError, ValueError) as e:
                log(f'skipped {n}: {e}')
                continue
            if r:
                out.append(r)
    return out


def made(r): return r['created'] if isint(r['created']) else 0


def newest(recs, repo, vmkey):
    """The record that speaks for a VM request: of those holding it, one no other was prepared again from."""
    g = [r for r in recs if r['repo'] == repo and r['vmkey'] == vmkey]
    froms = {r['from'] for r in g}
    g = [r for r in g if r['id'] not in froms] or g
    return max(g, key=made) if g else None


def result_line(r):
    """The line the VM's push-request status shows (chunk 2's grammar); None for pushing (never left by a tick)."""
    why = (r['reason'] or '').split(' ')[0]
    code = why if CODE(why) else 'error'
    s = r['state']
    return {'refused': f'refused {code}', 'open': f"open {r['id']}", 'pushed': f"pushed {r['tip']}",
            'failed': f'failed {code}', 'denied': s, 'expired': s, 'unknown': s}.get(s)


def runner(box, args, limit, inp=b''):
    """claude-push-run.sh beside this file: (exit code, stdout) or None when it could not start or ran past
    limit (its whole process group killed). Its stderr goes to ours (the journal). Live: a fixed PATH and
    nothing else from our environment (R5); under a test root, the caller's PATH and BOX_ROOT."""
    env = ({'PATH': os.environ.get('PATH', '/usr/bin:/bin'), 'BOX_ROOT': box.root, 'HOME': box.home, 'LC_ALL': 'C'}
           if box.root else {'PATH': '/usr/sbin:/usr/bin:/sbin:/bin', 'HOME': LIVE_HOME, 'LC_ALL': 'C'})
    try:
        p = subprocess.Popen(['/bin/bash', RUNNER, *args], stdin=subprocess.PIPE, stdout=subprocess.PIPE, env=env,
                             start_new_session=True, close_fds=True)
    except OSError as e:
        log(f'cannot start the runner: {e}')
        return None
    try:
        out, _ = p.communicate(inp, timeout=limit)
    except subprocess.TimeoutExpired:
        os.killpg(p.pid, signal.SIGKILL)
        p.communicate()
        log(f'the runner\'s {args[0]} ran past {limit} s: stopped')
        return None
    return p.returncode, out


def printable(t, n=200): return re.sub(r'[^ -~]', '?', t)[:n]


def prepared(res):
    """The runner's prepare answer (claude-push-run.sh's head): the facts as a dict, or a refusal code."""
    if res is None:
        return 'prepare-error'
    head, sep, text = res[1].decode('ascii', 'replace').partition('\nlog\n')
    ls = head.split('\n')
    if ls[0].startswith('refused '):
        return ls[0][8:] if CODE(ls[0][8:]) else 'prepare-error'
    if res[0] != 0 or ls[0] != 'ok' or not sep:
        return 'prepare-error'
    f, paths = {}, []
    for line in ls[1:]:
        k, _, v = line.partition(' ')
        if k == 'path':
            paths.append(printable(v, 4096))
        elif k in f or k not in ('slug', 'tip', 'base', 'main', 'bytes', 'count', 'files'):
            return 'prepare-error'
        else:
            f[k] = v
    num = rx(r'[0-9]{1,15}')
    if not (len(f) == 7 and slug_ok(f['slug']) and HEX40(f['tip']) and base_ok(f['base']) and base_ok(f['main'])
            and num(f['bytes']) and num(f['count']) and num(f['files']) and len(paths) <= 50):
        return 'prepare-error'
    commits = []
    for line in text.split('\n'):
        if HEX40(line):
            commits.append({'sha': line, 'text': ''})
        elif commits:
            commits[-1]['text'] += printable(line, 1 << 20) + '\n'
    for c in commits:
        c['text'] = c['text'].strip('\n')
    return dict(f, paths=paths, commits=commits)


def prepare(box, recs, q, frm=None):
    """A VM request q = (repo, vmkey, branch, target) through every gate (plan 1.7, criterion 3): a new record,
    open (the challenge made from the box's own facts) or refused with the first failing check's code."""
    repo, vmkey, branch, target = q
    now = int(time.time())
    base = dict.fromkeys(REC_KEYS)
    base.update({'v': 1, 'id': secrets.token_hex(8), 'vmkey': vmkey, 'snap': f'box-push/{vmkey}', 'from': frm,
                 'repo': repo if repo_ok(repo) else None, 'branch': branch if ref_ok(branch) else None,
                 'target': target if ref_ok(target) else None, 'created': now, 'state': 'refused'})

    def done(r):
        put_record(box, r, now)
        recs.append(r)
        return r
    if None in (base['repo'], base['branch'], base['target']):
        return done(dict(base, reason='bad-name'))
    tg, cap = load_targets(box), load_cap(box)
    if tg is None or cap is None:
        return done(dict(base, reason='bad-config'))
    if not target_allowed(target, tg):
        return done(dict(base, reason='bad-target'))
    # Silent failure 16: preparations in the rolling hour, counted from the records alone (R10).
    n = sum(1 for r in recs if 0 <= now - made(r) < CAP_WINDOW and not (r['state'] == 'refused' and r['reason'] in PRE_GATE))
    if n >= cap:
        return done(dict(base, reason='cap'))
    f = prepared(runner(box, ['prepare', repo, vmkey, target], T_PREP))
    if isinstance(f, str):
        return done(dict(base, reason=f))
    t = int(time.time())
    r = dict(base, slug=f['slug'], tip=f['tip'], base=f['base'], main=f['main'], created=t, expires=t + EXPIRY,
             nonce=secrets.token_hex(16), state='open', commits=f['commits'],
             facts={'files': int(f['files']), 'paths': f['paths'], 'bytes': int(f['bytes']), 'count': int(f['count'])})
    r['challenge'] = b64u(challenge(r))
    put_record(box, r, t)
    recs.append(r)
    return r


def push(box, r):
    """Plan 1.7 step 4, r just moved to pushing: pushed only on the runner's `pushed <tip>`; failed on its
    `refused <code>` (nothing pushed); unknown on anything else (never retried by itself)."""
    res = runner(box, ['push', r['repo'], r['vmkey'], r['target'], r['tip'], r['base']], T_PUSH)
    first = printable(res[1].decode('ascii', 'replace').split('\n')[0]) if res else ''
    now = int(time.time())
    if res and res[0] == 0 and first == f"pushed {r['tip']}":
        return move(box, r, 'pushed', 'pushed', now)
    if res and res[0] == 1 and re.fullmatch(r'refused [a-z][a-z0-9-]{0,39}( .*)?', first):
        return move(box, r, 'failed', first[8:], now)
    return move(box, r, 'unknown', f'no verdict: {first}' if first else 'no verdict', now)


def take(path, web):
    """An inbox file's bytes (R9): a regular file of the page's user, one link, writable by no one else, at
    most INBOX_MAX, opened without following a link or blocking on a fifo. ValueError or OSError otherwise."""
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK | os.O_CLOEXEC)
    with os.fdopen(fd, 'rb') as f:
        st = os.fstat(f.fileno())
        if not stat.S_ISREG(st.st_mode) or st.st_uid != web or st.st_nlink != 1 or st.st_mode & 0o022 or st.st_size > INBOX_MAX:
            raise ValueError('not a plain file of the page, or too big')
        b = f.read(INBOX_MAX + 1)
    if len(b) > INBOX_MAX:
        raise ValueError('too big')
    return b


def read_inbox(box, web, now):
    """The page's messages, each file removed once read: [(kind, id, message dict)]. A .tmp- file under TMP_KEEP
    old is left for the page to rename; anything else that is not a message is removed and said; past
    INBOX_FILES the rest are removed unread. An entry that cannot be removed is written to inbox-stuck (the
    check alerts on it); the file goes when none is left."""
    out, stuck, n = [], [], 0
    try:
        names = sorted(os.listdir(box.inbox))
    except OSError as e:
        log(f'cannot read the inbox: {e}')
        return out
    for name in names:
        p = f'{box.inbox}/{name}'
        if TMP_NAME.fullmatch(name):
            try:
                st = os.lstat(p)
                if stat.S_ISREG(st.st_mode) and 0 <= now - int(st.st_mtime) < TMP_KEEP:  # now is whole seconds
                    continue
            except OSError:
                continue
        m = INBOX_NAME.fullmatch(name)
        msg, why = None, 'not a message name'
        if m and n < INBOX_FILES:
            n += 1
            try:
                msg = jload(take(p, web))
                ok = isinstance(msg, dict) and msg.get('id') == m.group(2) and (m.group(1) == 'assert' or sorted(msg) == ['id'])
                why = None if ok else 'not its message'
            except (OSError, ValueError) as e:
                why = str(e)
        elif m:
            why = f'over {INBOX_FILES} messages'
        try:
            os.unlink(p)
        except IsADirectoryError:
            try:
                os.rmdir(p)
            except OSError:
                stuck.append(printable(name, 80))
        except FileNotFoundError:
            pass
        except OSError:
            stuck.append(printable(name, 80))
        if why:
            log(f'inbox: {printable(name, 80)} removed: {why}')
        else:
            out.append((m.group(1), m.group(2), msg))
    if stuck:
        write_bytes(box.stuck, f'{now} {" ".join(stuck)}\n'.encode('ascii'))
    elif os.path.lexists(box.stuck):
        os.unlink(box.stuck)
    return out


def stamp(path):
    try:
        b = read_file(path, 64, os.geteuid())
        return int(b) if b and re.fullmatch(rb'[0-9]{1,12}\n', b) else None
    except (OSError, ValueError):
        return None


def poll(box, recs, sent, now):
    """The VM's requests (at most once a POLL_EVERY, R9): each new one prepared. The sent map is cut to what the
    VM lists, so results go only to requests that are still there."""
    write_bytes(box.lastpoll, f'{now}\n'.encode('ascii'))
    res = runner(box, ['requests'], T_REQ)
    if not res or res[0] != 0:
        log('the VM\'s requests could not be read')
        return sent
    out = {}
    for line in res[1].decode('ascii', 'replace').split('\n'):
        p = line.split(' ')
        if len(p) != 5 or p[0] != 'req' or not VMKEY(p[2]) or not now - VMKEY_PAST <= int(p[2].split('-')[0]) <= now + VMKEY_AHEAD:
            if line:
                log(f'a VM request skipped: {printable(line, 120)}')
            continue
        key = f'{p[1]} {p[2]}'
        out[key] = sent.get(key, '')
        if not any(r['repo'] == p[1] and r['vmkey'] == p[2] for r in recs):
            prepare(box, recs, tuple(p[1:]))
    return out


def send_results(box, recs, sent):
    """Each listed request's line, written to the VM when it differs from the one last sent."""
    todo = []
    for key in sent:
        r = newest(recs, *key.split(' '))
        line = result_line(r) if r else None
        if line and line != sent[key]:
            todo.append((key, line))
    if not todo:
        return sent
    res = runner(box, ['results'], T_REQ, ''.join(f'{k} {l}\n' for k, l in todo).encode('ascii'))
    took = set(line[5:] for line in (res[1].decode('ascii', 'replace').split('\n') if res else ()) if line.startswith('sent '))
    return dict(sent, **{k: l for k, l in todo if k in took})


def load_sent(box):
    try:
        j = jload(read_file(box.sent, CONF_MAX, os.geteuid()) or b'{}')
        return j if isinstance(j, dict) and all(isinstance(v, str) for v in j.values()) else {}
    except (OSError, ValueError):
        return {}


def write_view(box, recs, now):
    """The page's only source (plan 1.5): every open request, then the 30 newest closed ones (commits left out),
    each minus nonce, vmkey and snap, plus `left`; the keys not revoked; the check. 0640, the folder's group."""
    creds, cfg, code = load_creds(box) or {}, load_config(box), check_code(box, now)
    newest_first = sorted(recs, key=made, reverse=True)
    shown = [r for r in newest_first if r['state'] == 'open'] + [r for r in newest_first if r['state'] != 'open'][:VIEW_CLOSED]
    reqs = []
    for r in shown:
        v = {k: x for k, x in r.items() if k not in ('nonce', 'vmkey', 'snap')}
        v['left'] = max(0, r['expires'] - now) if r['state'] == 'open' else None
        if r['state'] != 'open':
            v['commits'] = None
        reqs.append(v)
    write_json(box.view, {'v': 1, 'made': now, 'rp': cfg[1] if cfg else None, 'check': 'ok' if code is None else f'bad {code}',
                          'keys': [i for i, k in creds.items() if k['revoked'] is None], 'requests': reqs}, mode=0o640)


def tick(box):
    """One run under run.lock, in order: a `pushing` record left by a stopped run becomes unknown (silent failure
    4); the inbox (approve then push, deny, prepare again); open records past expiry expire; the VM's requests
    (at most once a POLL_EVERY); the results to the VM; the view; last-tick (the heartbeat, only when all ran)."""
    now = int(time.time())
    web = box.trust if box.root else uid_of(WEB)
    if web is None:
        fail(2, f'no user {WEB}')
    if not home_ok(box):
        fail(2, f'{box.home} is not a 0700 folder of this user')
    if lock(box) is None:
        print('busy')
        return
    recs = all_records(box)
    by = lambda rid: next((i for i, r in enumerate(recs) if r['id'] == rid), None)
    for i, r in enumerate(recs):
        if r['state'] == 'pushing':
            recs[i] = move(box, r, 'unknown', 'found pushing: a run stopped mid-push', now)
    for kind, rid, msg in read_inbox(box, web, now):
        i = by(rid)
        if kind == 'assert':
            code, r = approve(box, msg)
            if r is not None and i is not None:
                recs[i] = r
            if code is None:
                r = push(box, r)
                if i is not None:
                    recs[i] = r
            else:
                log(f'approval of {rid} refused: {code}')
        elif kind == 'deny' and i is not None and recs[i]['state'] == 'open':
            recs[i] = move(box, recs[i], 'denied', 'denied on the page', int(time.time()))
        elif kind == 'prepare' and i is not None and recs[i]['state'] == 'expired' and not any(r['from'] == rid for r in recs):
            o = recs[i]
            prepare(box, recs, (o['repo'], o['vmkey'], o['branch'], o['target']), frm=rid)
        else:
            log(f'{kind} {rid}: no such request in a state that takes it')
    now = int(time.time())
    for i, r in enumerate(recs):
        if r['state'] == 'open' and now >= r['expires']:
            recs[i] = move(box, r, 'expired', 'expired', now)
    sent = load_sent(box)
    last = stamp(box.lastpoll)
    if last is None or not 0 <= now - last < POLL_EVERY:
        sent = poll(box, recs, sent, now)
    sent = send_results(box, recs, sent)
    write_json(box.sent, sent)
    now = int(time.time())
    write_view(box, recs, now)
    write_bytes(box.lasttick, f'{now}\n'.encode('ascii'))
    print('ok')


# --- the page (plan 1.4, 1.7 steps 1, 2 and 5; criterion 3; chunk 4) ---
# The page process only relays: it serves its root-owned static files and the view's bytes as written by the
# tick, and writes what the browser posts to the inbox after checking its shape. It never computes a challenge
# and never reads the store, the keys or the counters (its unit cannot).

PAGE_DIR = os.path.join(os.path.dirname(os.path.realpath(__file__)), 'claude-push-page')
STATIC = {'/': 'index.html', '/index.html': 'index.html', '/app.js': 'app.js', '/style.css': 'style.css'}
CTYPE = {'html': 'text/html; charset=utf-8', 'js': 'text/javascript; charset=utf-8', 'css': 'text/css; charset=utf-8'}
API = re.compile(r'/api/(approve|deny|prepare)/([0-9a-f]{16})')
KIND = {'approve': 'assert', 'deny': 'deny', 'prepare': 'prepare'}     # the inbox names (plan 1.5)
WANT = {'approve': 'open', 'deny': 'open', 'prepare': 'expired'}       # the view state each one takes (plan 1.7)
# the approve body's base64url fields and their sizes, as the verifier decodes them (approve_checks, verify_assertion)
SIZES = {'credential': (1, CRED_MAX), 'clientDataJSON': (2, CD_MAX), 'authenticatorData': (37, AD_MAX), 'signature': (8, 72)}
VIEW_MAX, STATIC_MAX, PAGE_CONN, PAGE_TIMEOUT = 16 << 20, 256 << 10, 32, 10
# Every answer. CSP: only this origin's own script, style and fetches; no inline code, no framing, no
# innerHTML-like sinks (Trusted Types); no-store, so a phone never shows a stale request from its cache.
PAGE_HEADERS = (
    ('Content-Security-Policy', "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; "
     "base-uri 'none'; form-action 'none'; frame-ancestors 'none'; require-trusted-types-for 'script'"),
    ('Cache-Control', 'no-store'), ('X-Content-Type-Options', 'nosniff'), ('X-Frame-Options', 'DENY'),
    ('Referrer-Policy', 'no-referrer'), ('Cross-Origin-Opener-Policy', 'same-origin'),
    ('Cross-Origin-Resource-Policy', 'same-origin'), ('Connection', 'close'))


def page_port(box):
    """PUSHGATE_LOCAL_PORT from the root-owned page-port file; live it must be under 1024 (R3: no unprivileged
    user can bind it while the page is down). None when missing or not that."""
    ls = load_lines(box.pageport, box.trust, rx(r'[1-9][0-9]{0,4}'))
    p = int(ls[0]) if ls and len(ls) == 1 else 0
    return p if 0 < p < (65536 if box.root else 1024) else None


def listener(port):
    """Plan 1.4: fd 3 (from claude-push-web.socket) is a listening TCP socket bound to 127.0.0.1:port; else None."""
    try:
        s = socket.socket(fileno=3)
    except OSError:
        return None
    try:
        if (s.family == socket.AF_INET and s.type == socket.SOCK_STREAM and s.getsockname() == ('127.0.0.1', port)
                and s.getsockopt(socket.SOL_SOCKET, socket.SO_ACCEPTCONN)):
            s.settimeout(None)
            return s
    except OSError:
        pass
    s.detach()
    return None


def page_body(msg, kind, rid):
    """True when a posted body is the inbox message plan 1.5 names for kind: approve, exactly the assert keys with
    the path's id and each value strict base64url of the verifier's sizes; deny and prepare, exactly {"id"}."""
    if not isinstance(msg, dict) or msg.get('id') != rid:
        return False
    if kind != 'approve':
        return sorted(msg) == ['id']
    if sorted(msg) != sorted(MSG_KEYS):
        return False
    try:
        for k, (lo, hi) in SIZES.items():
            b64u_dec(msg[k], lo, hi)
    except (TypeError, ValueError):
        return False
    return True


class PageHandler(http.server.BaseHTTPRequestHandler):
    """One request per connection. Every request: exactly one Host, equal to an approval origin's host and port
    (else 421); an Origin, when sent, equal to that origin (else 403). GET never writes. POST: an Origin (the
    browser sends it on every POST), Sec-Fetch-Site same-origin when sent, Content-Length (411), at most
    INBOX_MAX (413), Content-Type application/json (415), the body plan 1.5 names (400), the request in the
    state its action takes in the view (409), room in the inbox (503); then the inbox file and 202."""
    protocol_version, server_version, sys_version, timeout = 'HTTP/1.1', 'claude-push', '', PAGE_TIMEOUT

    def log_message(s, fmt, *a): log('page: ' + printable(fmt % a, 300))

    def end_headers(s):
        for k, v in PAGE_HEADERS:
            s.send_header(k, v)
        s.close_connection = True
        super().end_headers()

    def answer(s, code, body, ctype='application/json'):
        if isinstance(body, dict):
            body = json.dumps(body, separators=(',', ':')).encode('ascii')
        s.send_response(code)
        s.send_header('Content-Type', ctype)
        s.send_header('Content-Length', str(len(body)))
        s.end_headers()
        if s.command != 'HEAD':
            s.wfile.write(body)

    def send_error(s, code, message=None, explain=None):    # http.server's own refusals (bad request line, ...)
        s.answer(code, {'error': printable(s.responses.get(code, ('error',))[0], 60)})

    def site(s):
        """The approval origin this request came to, or None once it is answered."""
        cfg = load_config(s.server.box)
        if cfg is None:
            return s.answer(503, {'error': 'not-configured'})
        by_host = {o[len('https://'):]: o for o in cfg[0]}
        hs, os_ = s.headers.get_all('Host') or [], s.headers.get_all('Origin') or []
        if len(hs) != 1 or hs[0] not in by_host or not s.path.startswith('/'):
            return s.answer(421, {'error': 'bad-host'})
        if len(os_) > 1 or (os_ and os_[0] != by_host[hs[0]]):
            return s.answer(403, {'error': 'bad-origin'})
        return by_host[hs[0]]

    def view(s):
        """The view as the tick wrote it (the pusher's file, read without following a link), or None."""
        try:
            return read_file(s.server.box.view, VIEW_MAX, s.server.pusher)
        except (OSError, ValueError):
            return None

    def do_GET(s):
        if s.site() is None:
            return
        if s.headers.get_all('Content-Length') or s.headers.get_all('Transfer-Encoding'):
            return s.answer(400, {'error': 'body-on-get'})
        path = s.path.partition('?')[0]
        if path == '/api/view':
            b = s.view()
            return s.answer(200, b) if b is not None else s.answer(503, {'error': 'no-view'})
        name = STATIC.get(path)
        if name is None:
            return s.answer(404, {'error': 'not-found'})
        try:
            b = read_file(f'{PAGE_DIR}/{name}', STATIC_MAX, s.server.box.trust)
        except (OSError, ValueError):
            b = None
        if b is None:
            return s.answer(500, {'error': 'static'})
        s.answer(200, b, CTYPE[name.rsplit('.', 1)[1]])

    def do_POST(s):
        if s.site() is None:
            return
        if not s.headers.get_all('Origin') or any(v != 'same-origin' for v in s.headers.get_all('Sec-Fetch-Site') or []):
            return s.answer(403, {'error': 'bad-origin'})
        m = API.fullmatch(s.path)
        if not m:
            return s.answer(404, {'error': 'not-found'})
        cl, ct = s.headers.get_all('Content-Length') or [], s.headers.get_all('Content-Type') or []
        if s.headers.get_all('Transfer-Encoding') or len(cl) != 1 or not re.fullmatch(r'[0-9]{1,9}', cl[0]):
            return s.answer(411, {'error': 'length-required'})
        n = int(cl[0])
        if n > INBOX_MAX:
            return s.answer(413, {'error': 'too-big'})
        if len(ct) != 1 or ct[0].strip().lower() != 'application/json':
            return s.answer(415, {'error': 'not-json'})
        body = s.rfile.read(n)
        kind, rid = m.groups()
        try:
            ok = len(body) == n and page_body(jload(body), kind, rid)
        except ValueError:
            ok = False
        if not ok:
            return s.answer(400, {'error': 'bad-message'})
        try:
            v = jload(s.view() or b'null')
            reqs = v['requests'] if isinstance(v, dict) and isinstance(v.get('requests'), list) else []
        except ValueError:
            reqs = []
        r = next((x for x in reqs if isinstance(x, dict) and x.get('id') == rid), None)
        if r is None or r.get('state') != WANT[kind] or (kind == 'prepare' and any(isinstance(x, dict) and x.get('from') == rid for x in reqs)):
            return s.answer(409, {'error': f'not-{WANT[kind]}'})
        box = s.server.box
        with s.server.inbox_lock:
            try:
                if len(os.listdir(box.inbox)) >= INBOX_FILES:
                    return s.answer(503, {'error': 'inbox-full'})
                # R9: written as .tmp-<16hex> (0644, fsync), then renamed: a tick never reads half a file
                write_bytes(f'{box.inbox}/{KIND[kind]}-{rid}-{secrets.token_hex(8)}.json', body, mode=0o644)
            except OSError as e:
                log(f'page: cannot write the inbox: {e}')
                return s.answer(500, {'error': 'inbox'})
        s.answer(202, {'ok': True})


class PageServer(socketserver.ThreadingTCPServer):
    """On the socket unit's listener (never bound here); at most PAGE_CONN connections at once, any other closed
    at once (as the sign-in proxy's Server)."""
    daemon_threads = True

    def __init__(s, sock, box, pusher):
        socketserver.BaseServer.__init__(s, sock.getsockname(), PageHandler)
        s.socket, s.box, s.pusher = sock, box, pusher
        s.slots, s.inbox_lock = threading.BoundedSemaphore(PAGE_CONN), threading.Lock()

    def process_request(s, request, client_address):
        if not s.slots.acquire(blocking=False):
            return s.shutdown_request(request)
        try:
            super().process_request(request, client_address)
        except BaseException:
            s.slots.release()
            raise

    def process_request_thread(s, request, client_address):
        try:
            super().process_request_thread(request, client_address)
        finally:
            s.slots.release()


def page(box):
    port = page_port(box)
    if port is None:
        fail(2, f'refused: no page port in {box.pageport} (live: 1 to 1023)')
    sock = listener(port)
    if sock is None:
        fail(2, f'refused: fd 3 is not a listening TCP socket on 127.0.0.1:{port} (claude-push-web.socket, plan 1.4)')
    pusher = box.trust if box.root else uid_of(PUSHER)
    if pusher is None:
        fail(2, f'no user {PUSHER}')
    log(f'page: serving on 127.0.0.1:{port}')
    PageServer(sock, box, pusher).serve_forever()


# --- the command line ---

LATER = {'enroll': 5, 'list': 5, 'revoke': 5, 'keys': 5, 'selftest': 6}


def fail(code, msg):
    print(f'claude-push: {msg}', file=sys.stderr)
    sys.exit(code)


def main(argv):
    box = None
    if argv[:1] == ['--test-root']:
        if len(argv) < 2:
            fail(2, '--test-root needs a folder')
        try:
            box = test_root(argv[1])
        except (OSError, ValueError) as e:
            fail(2, f'refused: {e}')
        argv = argv[2:]
    cmd, args = (argv[0], argv[1:]) if argv else ('', [])
    if cmd == 'challenge' and not args:
        try:
            r = jload(sys.stdin.buffer.read(INBOX_MAX + 1))
            if not isinstance(r, dict) or sorted(r) != sorted(k for k, _ in CH_FIELDS):
                raise ValueError('bad fields')
            print(b64u(challenge(r)))
        except ValueError as e:
            fail(1, str(e))
    elif cmd == 'verify' and len(args) == 2:
        if box is None:
            fail(2, 'verify is for tests only (no --test-root)')
        if not home_ok(box):
            fail(2, f'{box.home} is not a 0700 folder of this user')
        fd = lock(box)
        if fd is None:
            print('busy')
            sys.exit(3)
        try:
            msg = jload(read_file(args[1], INBOX_MAX, os.geteuid()) or b'null')
        except (OSError, ValueError):
            msg = None
        code, _ = approve(box, msg if isinstance(msg, dict) and msg.get('id') == args[0] else None)
        print('ok' if code is None else f'refused {code}')
        sys.exit(0 if code is None else 1)
    elif cmd == 'tick' and not args:
        if box is None:
            if os.geteuid() != uid_of(PUSHER):
                fail(2, f'tick runs as {PUSHER} only')
            box = Box()
        tick(box)
    elif cmd == 'page' and not args:
        if box is None:
            if os.geteuid() != uid_of(WEB):
                fail(2, f'page runs as {WEB} only')
            box = Box()
        page(box)
    elif cmd in LATER:
        fail(2, f'{cmd} is not built yet (plan section 6, chunk {LATER[cmd]})')
    else:
        fail(2, 'usage: claude-push [--test-root D] challenge | verify ID FILE | tick | page (see the file head)')


if __name__ == '__main__':
    main(sys.argv[1:])
