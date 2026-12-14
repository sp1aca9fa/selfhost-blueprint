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
  tick, page, enroll, list, revoke, keys, selftest   later chunks (plan section 6), not built yet
verify_assertion() is the one check of an assertion: approve() (the tick) and enrollment's proof (1.9.1 d)
both call it.
"""
import base64, fcntl, hashlib, json, os, pwd, re, secrets, shutil, stat, subprocess, sys, tempfile, time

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


def write_json(path, obj, new=False):
    """Written whole (plan 1.5): a .tmp-<16hex> file beside it (0600), fsync, then rename (new: link, which
    refuses an existing file, so a record is never overwritten by a new one), then the folder's fsync."""
    d = os.path.dirname(path)
    tmp = f'{d}/.tmp-{secrets.token_hex(8)}'
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW | os.O_CLOEXEC, 0o600)
    try:
        with os.fdopen(fd, 'wb') as f:
            f.write(json.dumps(obj, separators=(',', ':')).encode('ascii'))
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
    if not code and now >= r['expires']:
        return 'expired', move(box, r, 'expired', 'expired', now)
    if not code:
        code = approve_checks(box, r, msg)
    if code:
        return code, move(box, r, 'failed', code, now)
    return None, move(box, r, 'pushing', f"key {msg['credential'][:12]}", now)


def approve_checks(box, r, msg):
    """The credential, the configuration and the assertion; on success writes the sign count. A code or None."""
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


# --- the command line ---

LATER = {'tick': 3, 'page': 4, 'enroll': 5, 'list': 5, 'revoke': 5, 'keys': 5, 'selftest': 6}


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
    elif cmd in LATER:
        fail(2, f'{cmd} is not built yet (plan section 6, chunk {LATER[cmd]})')
    else:
        fail(2, 'usage: claude-push [--test-root D] challenge | verify ID FILE (see the file head)')


if __name__ == '__main__':
    main(sys.argv[1:])
