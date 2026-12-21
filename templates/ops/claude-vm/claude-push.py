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
  [--test-root D] enroll LABEL   as root, on a terminal: add a passkey (plan 1.9.1; see enroll() below)
  [--test-root D] list           as root: the enrolled keys, revoked ones included
  [--test-root D] revoke ID      as root: mark the key whose id is or starts with ID (8 or more characters)
                                 revoked; the entry stays (append-only, plan 1.5)
  [--test-root D] keys [--check] as root: the pusher's GitHub write deploy keys, made if missing and printed
                                 with the page that adds each; --check proves each can write (plan 1.9.5)
  selftest                       as root (claude-vm verify): nine cases in a fresh test root as claude-push, the
                                 live credentials, counters and store unchanged (see selftest() below)
  content LIST MIRROR CORPUS [REF..]
                                 push_gates step 7 (W157), as its caller (box-push, the runner), no rights of its
                                 own, so its paths come from argv: the mirror's new blobs and messages against the
                                 private repos' text (see ct_query below); exit 0 clean, 1 with findings, 2 error
  serve-judge HTTPS LOCAL EHTTPS ELOCAL UNPRIV [OPERATOR]
                                 the Serve rules of plan 1.9.6 on {serve, prefs, status} (Tailscale's JSON) on
                                 stdin: `<page> <enroll> <rp> <host> <page port alone>` (install, claude-vm-check)
verify_assertion() is the one check of an assertion: approve() (the tick) and enrollment's proof (1.9.1 d)
both call it.
"""
import array, base64, bisect, fcntl, hashlib, html, html.entities, http.server, json, os, pwd, re, secrets, select, shutil, signal, socket, socketserver, stat, subprocess, sys, tempfile, threading, time, unicodedata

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
        # chunk 5, rendered by install (chunk 6): the enroll origin (https://<the box's tailnet name>:<PUSHGATE_ENROLL_
        # HTTPS_PORT>) and the enroll listener's port (PUSHGATE_ENROLL_LOCAL_PORT)
        s.enrollorigin, s.enrollport = etc + '/enroll-origin', etc + '/enroll-port'
        s.operatorok = etc + '/operator-ok'     # chunk 6: PUSHGATE_OPERATOR_OK, rendered by install (may be empty)
        s.enrolllock, s.credslock = root + '/run/claude-push-enroll.lock', root + '/run/claude-push-creds.lock'
        s.keys = s.home + '/keys'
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


def creds_of(j):
    """{id: entry} of a credentials.json object (plan 1.5); ValueError when it is not exactly the format or holds an
    id twice. The id is checked to be a string before it is looked up (a list there would not be hashable)."""
    if not isinstance(j, dict) or sorted(j) != ['keys', 'v'] or not isint(j['v']) or j['v'] != 1 or not isinstance(j['keys'], list):
        raise ValueError('not a credentials file')
    out = {}
    for k in j['keys']:
        if not (isinstance(k, dict) and sorted(k) == sorted(CRED_KEYS) and isinstance(k['id'], str) and k['id'] not in out
                and LABEL(k['label']) and spki_ok(b64u_dec(k['spki'], 91, 91)) and AAGUID(k['aaguid']) and type(k['be']) is bool
                and type(k['bs']) is bool and isinstance(k['added'], str) and (k['revoked'] is None or isinstance(k['revoked'], str))):
            raise ValueError('not a key entry, or an id twice')
        b64u_dec(k['id'], 1, CRED_MAX)
        out[k['id']] = k
    return out


def load_creds(box):
    """credentials.json (plan 1.5, root's) as {id: entry}; None when missing, unreadable, not exactly the
    format, or holding an id twice (every approval then refused no-keys, silent failure 11)."""
    try:
        return creds_of(jload(read_file(box.creds, CONF_MAX, box.trust) or b'null')) or None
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
    if not code and now + 60 < r['created']:
        code = 'clock-back'         # triage fix 7: the clock went back past the request (its expiry no longer holds)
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
TODO = os.path.join(os.path.dirname(os.path.realpath(__file__)), 'claude-todo.py')
T_TODO = 100                                    # A142: the to-do step (its own limit is 90 s)
INBOX_NAME = re.compile(r'(assert|deny|prepare)-([0-9a-f]{16})-[0-9a-f]{16}\.json')
TMP_NAME = re.compile(r'\.tmp-[0-9a-f]{16}')
CODE = rx(r'[a-z][a-z0-9-]{0,39}')              # vm-git-serve's result grammar (chunk 2)
LASTBAD = re.compile(r'bad ([0-9]{1,12})\n?')
# Refusals before any git work: not counted by the cap (plan 1.5 counts what got past the name checks; a target
# or config refusal and the cap's own refusal fetch nothing either, and counting them would let them feed it).
PRE_GATE = ('bad-name', 'bad-target', 'bad-config', 'cap')
# Triage fix 4 (a VM filing without end must neither fill the disk nor stall the gate): a poll prepares at most
# POLL_NEW new requests a repo (the runner passes at most as many lines a repo); after PRE_QUIET refusals before
# any git work in a repo's rolling hour, more such refusals write no record (the request is tried again at the
# next poll); a closed record older than ARCHIVE_AGE (past the VM keys' window, so its request is never read
# again) moves to <store>/old/, kept, never read by a tick.
POLL_NEW, PRE_QUIET = 20, 10
ARCHIVE_AGE = VMKEY_PAST + VMKEY_AHEAD
CLOSED = ('refused', 'denied', 'expired', 'pushed', 'failed')
_quiet = set()                                  # the repos whose quiet refusals this run already said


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


def archive(box, recs, now):
    """Triage fix 4 (d): each closed record made more than ARCHIVE_AGE ago moves to <store>/old/ (linked there,
    then unlinked here: never over a file already there; one already there with the same bytes, a run stopped
    between the two, lets the unlink go on); open, pushing and unknown records never move. Returns the records
    left."""
    old = [r for r in recs if r['state'] in CLOSED and isint(r['created']) and now - r['created'] > ARCHIVE_AGE]
    if not old:
        return recs
    d = box.store + '/old'
    os.makedirs(d, 0o700, exist_ok=True)
    gone = set()
    for r in old:
        try:
            try:
                os.link(box.rec(r['id']), f"{d}/{r['id']}.json")
            except FileExistsError:
                with open(box.rec(r['id']), 'rb') as a, open(f"{d}/{r['id']}.json", 'rb') as b:
                    if a.read() != b.read():
                        raise
            os.unlink(box.rec(r['id']))
            gone.add(r['id'])
        except OSError as e:
            log(f"{r['id']} not archived: {e}")
    for x in (d, box.store):
        fd = os.open(x, os.O_RDONLY | os.O_DIRECTORY)
        try:
            os.fsync(fd)
        finally:
            os.close(fd)
    return [r for r in recs if r['id'] not in gone]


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


def runner(box, args, limit, inp=b'', cmd=('/bin/bash', RUNNER)):
    """claude-push-run.sh beside this file (or cmd): (exit code, stdout) or None when it could not start or ran past
    limit (its whole process group killed). Its stderr goes to ours (the journal). Live: a fixed PATH and
    nothing else from our environment (R5); under a test root, the caller's PATH and BOX_ROOT."""
    env = ({'PATH': os.environ.get('PATH', '/usr/bin:/bin'), 'BOX_ROOT': box.root, 'HOME': box.home, 'LC_ALL': 'C'}
           if box.root else {'PATH': '/usr/sbin:/usr/bin:/sbin:/bin', 'HOME': LIVE_HOME, 'LC_ALL': 'C'})
    try:
        p = subprocess.Popen([*cmd, *args], stdin=subprocess.PIPE, stdout=subprocess.PIPE, env=env,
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


def prepare(box, recs, q, frm=None, want_tip=None):
    """A VM request q = (repo, vmkey, branch, target) through every gate (plan 1.7, criterion 3): a new record,
    open (the challenge made from the box's own facts) or refused with the first failing check's code. want_tip
    (prepare again): the expired record's tip; a snapshot that holds another now is refused moved-tip (triage
    fix 6). None, writing nothing, for a refusal before any git work past PRE_QUIET in the repo's hour (fix 4);
    never for a prepare again (frm set): the owner clicked it and is shown its record (triage-2 fix 5)."""
    repo, vmkey, branch, target = q
    now = int(time.time())
    base = dict.fromkeys(REC_KEYS)
    base.update({'v': 1, 'id': secrets.token_hex(8), 'vmkey': vmkey, 'snap': f'box-push/{vmkey}', 'from': frm,
                 'repo': repo if repo_ok(repo) else None, 'branch': branch if ref_ok(branch) else None,
                 'target': target if ref_ok(target) else None, 'created': now, 'state': 'refused'})

    def done(r):
        if frm is None and r['reason'] in PRE_GATE and sum(1 for x in recs if x['repo'] == r['repo'] and x['state'] == 'refused'
                                           and x['reason'] in PRE_GATE and now - made(x) < CAP_WINDOW) >= PRE_QUIET:
            if r['repo'] not in _quiet:
                _quiet.add(r['repo'])
                log(f"{printable(str(r['repo']), 100)}: over {PRE_QUIET} requests refused before any git work this hour: "
                    'more are refused without a record (tried again at the next poll)')
            return None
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
    # Silent failure 16: preparations in the rolling hour, counted from the records alone (R10). One dated after
    # now (the clock went back) counts too (triage fix 7).
    n = sum(1 for r in recs if now - made(r) < CAP_WINDOW and not (r['state'] == 'refused' and r['reason'] in PRE_GATE))
    if n >= cap:
        return done(dict(base, reason='cap'))
    f = prepared(runner(box, ['prepare', repo, vmkey, target], T_PREP))
    if isinstance(f, str):
        return done(dict(base, reason=f))
    if want_tip is not None and f['tip'] != want_tip:
        return done(dict(base, reason='moved-tip'))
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
    res = runner(box, ['push', r['repo'], r['vmkey'], r['target'], r['tip'], r['base'], r['slug']], T_PUSH)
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
    """The VM's requests (at most once a POLL_EVERY, R9): each new one prepared, at most POLL_NEW a repo (the rest
    at the next poll). The sent map is cut to what the VM lists, so results go only to requests that are still
    there."""
    write_bytes(box.lastpoll, f'{now}\n'.encode('ascii'))
    res = runner(box, ['requests'], T_REQ)
    if not res or res[0] != 0:
        log('the VM\'s requests could not be read')
        return sent
    out, have, new = {}, {(r['repo'], r['vmkey']) for r in recs}, {}
    for line in res[1].decode('ascii', 'replace').split('\n'):
        p = line.split(' ')
        if len(p) != 5 or p[0] != 'req' or not VMKEY(p[2]) or not now - VMKEY_PAST <= int(p[2].split('-')[0]) <= now + VMKEY_AHEAD:
            if line:
                log(f'a VM request skipped: {printable(line, 120)}')
            continue
        key = f'{p[1]} {p[2]}'
        out[key] = sent.get(key, '')
        if (p[1], p[2]) not in have and new.get(p[1], 0) < POLL_NEW:
            new[p[1]] = new.get(p[1], 0) + 1
            have.add((p[1], p[2]))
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
    start = now
    recs = archive(box, all_records(box), now)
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
            prepare(box, recs, (o['repo'], o['vmkey'], o['branch'], o['target']), frm=rid, want_tip=o['tip'])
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
    print('ok', flush=True)
    todo_step(box, start)


def todo_step(box, start=None):
    """A142: phone sessions' to-do entries into the global list (claude-todo.py, which shares no code and no record with
    the push gate). After everything else, last-tick too: nothing it does or fails at changes this run's result."""
    try:
        runner(box, ['tick', *([str(start)] if start else [])], T_TODO, cmd=(sys.executable, '-I', '-B', TODO))
    except Exception as e:  # any: the code pushes of this run are done
        log(f'the to-do step failed: {type(e).__name__}')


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

    def read_body(s):
        """A POST's body: (0, bytes), or (status, error answer) for a missing or doubled Content-Length or any
        Transfer-Encoding (411), over INBOX_MAX (413), a Content-Type other than application/json (415), or fewer
        bytes than announced (400)."""
        cl, ct = s.headers.get_all('Content-Length') or [], s.headers.get_all('Content-Type') or []
        if s.headers.get_all('Transfer-Encoding') or len(cl) != 1 or not re.fullmatch(r'[0-9]{1,9}', cl[0]):
            return 411, {'error': 'length-required'}
        n = int(cl[0])
        if n > INBOX_MAX:
            return 413, {'error': 'too-big'}
        if len(ct) != 1 or ct[0].strip().lower() != 'application/json':
            return 415, {'error': 'not-json'}
        body = s.rfile.read(n)
        return (0, body) if len(body) == n else (400, {'error': 'bad-message'})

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
        st, body = s.read_body()
        if st:
            return s.answer(st, body)
        kind, rid = m.groups()
        try:
            ok = page_body(jload(body), kind, rid)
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


# --- enrollment (plan 1.9.1; chunk 5) ---
# Root's command, on the box's terminal. It serves its own two static files (beside the page's, root-owned) on a
# listener of its own for one window, and writes credentials.json, the only file it changes. The proof's sign count
# is not stored: counters.json is the pusher's own file (approve_checks), where a count of 0 or one above it passes.

ENROLL_STATIC = {'/': 'enroll.html', '/enroll.html': 'enroll.html', '/enroll.js': 'enroll.js', '/style.css': 'style.css'}
ENROLL_WINDOW, ENROLL_ASK, ENROLL_CONN = 600, 300, 8    # plan 1.9.1: the window is 10 minutes
REG_AD_MAX = 4096       # a registration's authenticatorData: 55 bytes, the credential id (to 1023), its COSE key, extensions
BE, BS = 0x08, 0x10     # backup eligible, backed up (WebAuthn L3, 6.1)
FINISH_KEYS = ('authenticatorData', 'clientDataJSON', 'publicKey', 'publicKeyAlgorithm', 'rawId', 'token')
PROVE_KEYS = ('authenticatorData', 'clientDataJSON', 'credential', 'signature')
SIGS = (signal.SIGTERM, signal.SIGHUP, signal.SIGINT)
# What the page and the terminal say for a refusal (any other code: "Refused (<code>).")
ENROLL_SAY = {
    'bad-code': 'Wrong code.', 'used': 'The code was already used once.', 'bad-token': 'This page is not the one that entered the code.',
    'out-of-order': 'The steps came out of order.', 'bad-host': 'Not the enroll address.',
    'bad-origin': 'The request or the passkey came from another address than the enroll page.',
    'no-up': 'The authenticator did not report a touch or tap (user presence).',
    'no-uv': 'UV not given: the authenticator did not verify you (a PIN, fingerprint or face). A YubiKey needs a FIDO2 PIN for this.',
    'no-at': 'The authenticator sent no new key.', 'bad-alg': 'The passkey does not use ES256 (P-256), the only kind the box checks.',
    'bad-key': 'The public key is not an uncompressed P-256 key.', 'id-mismatch': "The key's id differs from the one the browser reported.",
    'already-enrolled': 'This passkey is already enrolled (revoked ones included).',
    'other-key': 'The proof was signed by another passkey than the one just made.',
    'bad-signature': "The proof's signature did not check against the new key.", 'closed': 'This enrollment window is closed.',
    'bad-challenge': 'The passkey signed another challenge than this window gave (an old or another page?).',
    'bad-type': 'The browser reported another kind of WebAuthn step than the one asked.',
    'cross-origin': 'The passkey was used from inside another site (a frame), which is refused.',
    'bad-rp': 'The passkey was made for another site name (RP ID) than the box.',
    'bad-authdata': "The authenticator's data is malformed or inconsistent.",
    'bad-encoding': 'The page sent data in a wrong format.', 'bad-message': 'The page sent a malformed request.',
    'not-found': 'No such step.', 'length-required': 'The page sent a malformed request.',
    'too-big': 'The page sent too much data.', 'not-json': 'The page sent a malformed request.',
}
CLOSED_TAIL = ' Nothing was added; this window is closed. Start a new one on the box: sudo claude-push enroll <label>.'


class ServeRefused(Exception):
    """The Serve mapping was not made and nothing was changed (so there is nothing to remove)."""


TAILSCALE = '/usr/bin/tailscale'
LOWPORT = '/proc/sys/net/ipv4/ip_unprivileged_port_start'
TS_LIMIT = 30


def serve_judge(j, https, local, ehttps, elocal, unpriv, opok, raw=False):
    """Plan 1.9.6 (R1, R3) on the three Tailscale readings j = {serve: `tailscale serve status --json`, prefs:
    `tailscale debug prefs`, status: `tailscale status --json`}: (page, enroll, rp, host). page: ok (the page port
    mapped exactly to http://127.0.0.1:<local>, Funnel off), unmapped, or a bad code in this order:
    tailscale-unreadable, operator-set (OperatorUser set and not opok), low-ports-open (an unprivileged user may
    bind a local port), funnel-on, serve-taken (any other use of the port). enroll: free, ours (exactly
    https://<host>:<ehttps> to http://127.0.0.1:<elocal>), ours-funnel (that with Funnel on) or taken. rp: the
    tailnet's MagicDNS suffix; host: this box's MagicDNS name (both None when unreadable). Any other string in the
    Serve reading naming either local port, or any naming either HTTPS port, makes the page serve-taken (triage
    fix 5, triage-2 fix 1). raw: a fifth, the page port
    alone as the enroll port is judged (an uninstall removes only exactly ours, whatever the operator)."""
    try:
        sv, pr, st = j['serve'], j['prefs'], j['status']
        rp, host = st['MagicDNSSuffix'].rstrip('.').lower(), st['Self']['DNSName'].rstrip('.').lower()
        op = pr.get('OperatorUser') or ''
        if not (isinstance(sv, dict) and isinstance(op, str) and RP(rp) and RP(host) and host.endswith('.' + rp)):
            raise ValueError('not the expected shapes')
        cfgs = [sv] + list((sv.get('Foreground') or {}).values())
        if not all(isinstance(c, dict) for c in cfgs):
            raise ValueError('not the expected shapes')
    except (KeyError, TypeError, AttributeError, ValueError):
        return ('tailscale-unreadable', 'taken', None, None) + (('taken',) if raw else ())

    def port(p, loc):
        tcp = [c['TCP'][str(p)] for c in cfgs if isinstance(c.get('TCP'), dict) and str(p) in c['TCP']]
        web = [(k, v) for c in cfgs if isinstance(c.get('Web'), dict) for k, v in c['Web'].items() if k.endswith(f':{p}')]
        fun = [k for c in cfgs if isinstance(c.get('AllowFunnel'), dict) for k, v in c['AllowFunnel'].items()
               if k.endswith(f':{p}') and v]
        if not tcp and not web and not fun:
            return 'free'
        ours = (tcp == [{'HTTPS': True}] and len(web) == 1 and web[0][0] == f'{host}:{p}' and (sv.get('Web') or {}).get(web[0][0]) is web[0][1]
                and web[0][1] == {'Handlers': {'/': {'Proxy': f'http://127.0.0.1:{loc}'}}})
        return ('ours-funnel' if fun else 'ours') if ours else 'taken'
    pg, en = port(https, local), port(ehttps, elocal)

    # Triage fix 5: any other way into the two local ports, wherever Tailscale puts it (another HTTPS port's
    # handler, a TCP forward, a service): every string in the whole reading that names the port (`:<port>`, any
    # host, leading zeros allowed, any non-digit after it: `/`, `?`, `#`, the end; triage-2 fix 1) is counted; only
    # our exact mappings may account for one each. And any string naming either HTTPS port (a TCP forward or a
    # proxy onto it, any host) is another way in: our own mappings hold those ports only as keys, never as values.
    def walk(v):
        if isinstance(v, dict):
            for x in v.values():
                yield from walk(x)
        elif isinstance(v, list):
            for x in v:
                yield from walk(x)
        elif isinstance(v, str):
            yield v
    hits = lambda n: sum(1 for t in walk(sv) if re.search(rf'(?:^|:)\+?0*{n}(?![0-9])', t))
    extra = (hits(local) > (pg in ('ours', 'ours-funnel'))) or (hits(elocal) > (en in ('ours', 'ours-funnel'))) \
        or hits(https) > 0 or hits(ehttps) > 0
    if op and op != opok:
        code = 'operator-set'
    elif unpriv <= max(local, elocal):
        code = 'low-ports-open'
    else:
        code = {'free': 'unmapped', 'ours': 'ok', 'ours-funnel': 'funnel-on', 'taken': 'serve-taken'}[pg]
        if extra and code in ('ok', 'unmapped'):
            code = 'serve-taken'
    return (code, en, rp, host) + ((pg,) if raw else ())


def ts_read(box):
    """The three readings serve_judge takes, from the tailscale command (under a test root <root>/usr/bin/
    tailscale); ValueError when one does not run or is not JSON."""
    j = {}
    for k, argv in (('serve', ['serve', 'status', '--json']), ('prefs', ['debug', 'prefs']), ('status', ['status', '--json'])):
        try:
            r = subprocess.run([box.root + TAILSCALE, *argv], stdin=subprocess.DEVNULL, capture_output=True, timeout=TS_LIMIT,
                               env={'PATH': '/usr/bin:/bin', 'LC_ALL': 'C'}, cwd='/')
        except (OSError, subprocess.SubprocessError) as e:
            raise ValueError(f'tailscale {" ".join(argv)}: {e}')
        if r.returncode != 0:
            raise ValueError(f'tailscale {" ".join(argv)}: exit {r.returncode}')
        j[k] = jload(r.stdout or b'{}' if k == 'serve' else r.stdout)
    return j


def ts_run(box, argv):
    """One Serve change; OSError when tailscale does not run, exits non-zero or runs past TS_LIMIT."""
    try:
        r = subprocess.run([box.root + TAILSCALE, *argv], stdin=subprocess.DEVNULL, capture_output=True, timeout=TS_LIMIT,
                           env={'PATH': '/usr/bin:/bin', 'LC_ALL': 'C'}, cwd='/')
    except (OSError, subprocess.SubprocessError) as e:
        raise OSError(f'tailscale {" ".join(argv)}: {e}')
    if r.returncode != 0:
        raise OSError(f'tailscale {" ".join(argv)}: exit {r.returncode}: {printable(r.stderr.decode("ascii", "replace"), 200)}')


def serve_state(box, https, local):
    """serve_judge on the box's own readings, its settings from root-owned files: the page's https port (the
    first approval origin's), the page's local port, operator-ok (the one tolerated operator; empty: none),
    and the low-port floor. ServeRefused when a setting is missing or Tailscale cannot be read."""
    cfg = load_config(box)
    pp = load_lines(box.pageport, box.trust, rx(r'[1-9][0-9]{0,4}'))
    try:
        ok = read_file(box.operatorok, 64, box.trust)
        low = int((read_file(box.root + LOWPORT, 64, 0 if not box.root else box.trust) or b'x').decode('ascii').strip())
        j = ts_read(box)
    except (OSError, ValueError) as e:
        raise ServeRefused(f'cannot read the Serve state or its settings ({e})')
    op = (ok or b'').decode('ascii', 'replace').strip()
    port = ORIGIN.fullmatch(cfg[0][0]).group(ORIGIN.groups) if cfg else None  # the last group: ':<port>' (HOST has its own)
    if not port or not pp or ok is None:
        raise ServeRefused(f'no page port, approval origin or {box.operatorok}')
    return serve_judge(j, int(port[1:]), int(pp[0]), https, local, low, op)


def enroll_serve(box, on, https, local):
    """The one place enrollment touches Tailscale Serve (plan 1.9.1, 1.9.6). on: check the Serve state, then map
    https://<this box>:<https> to http://127.0.0.1:<local>; raises ServeRefused when it refused before changing
    anything, any other error once a change may have begun. off: remove exactly that mapping (`tailscale serve
    --https=<https> off`, never `serve reset`). enroll() calls off after every on that did not raise ServeRefused.
    Live (and under a test root holding usr/bin/tailscale): on refuses unless the operator rule and the low-port
    rule hold, the page port is ours or unmapped (not another's, Funnel off) and the enroll port is free or ours
    (Funnel off); it maps, then reads again and requires exactly that mapping. off removes the mapping only
    while it points at our local port (gone already: nothing to do; another's: refused, said). Under a test root
    without it, a double: each call appends `map <https> <local>` or `unmap <https>` to <root>/serve.log; the
    file serve-refuse makes on refuse first (nothing logged), serve-fail-map makes on fail after logging (a
    mapping half made), serve-fail-unmap makes off fail after logging."""
    if not box.root or os.path.lexists(box.root + TAILSCALE):
        pg, en, _, _ = serve_state(box, https, local)
        if on:
            if pg not in ('ok', 'unmapped') or en not in ('free', 'ours'):
                raise ServeRefused(f'Serve: the page port is {pg}, the enroll port {en}')
            ts_run(box, ['serve', '--bg', f'--https={https}', f'http://127.0.0.1:{local}'])
            try:
                pg, en, _, _ = serve_state(box, https, local)
            except ServeRefused as e:      # a change was made: never 'nothing was mapped'
                raise RuntimeError(str(e))
            if en != 'ours' or pg not in ('ok', 'unmapped'):
                raise RuntimeError(f'after mapping, the page port is {pg} and the enroll port {en}')
        elif en in ('ours', 'ours-funnel'):
            ts_run(box, ['serve', f'--https={https}', 'off'])
            if serve_state(box, https, local)[1] != 'free':
                raise RuntimeError(f'https port {https} is still mapped after its removal')
        elif en != 'free':
            raise RuntimeError(f'https port {https} now points elsewhere (not ours): left as it is')
        return
    if on and os.path.lexists(box.root + '/serve-refuse'):
        raise ServeRefused('the Serve state is not as plan 1.9.6 requires (test double)')
    with open(box.root + '/serve.log', 'a') as f:
        f.write(f'map {https} {local}\n' if on else f'unmap {https}\n')
    if os.path.lexists(box.root + ('/serve-fail-map' if on else '/serve-fail-unmap')):
        raise OSError('tailscale serve failed (test double)')


def enroll_config(box, cfg):
    """(enroll origin, its https port, the local port) or None. enroll-origin: one exact https origin with an
    explicit port, its host the RP ID or under it (WebAuthn's rule, as load_config), never an approval origin.
    enroll-port: 1 to 1023 live (R3: no unprivileged user can bind it first); under a test root 1 to 65535, or 0
    for any free port (said on stderr)."""
    eo = load_lines(box.enrollorigin, box.trust, ORIGIN.fullmatch)
    ep = load_lines(box.enrollport, box.trust, rx(r'0|[1-9][0-9]{0,4}'))
    if not eo or len(eo) != 1 or not ep or len(ep) != 1:
        return None
    h = ORIGIN.fullmatch(eo[0]).group(1)
    port, local = eo[0][len('https://') + len(h) + 1:], int(ep[0])
    if not port or int(port) > 65535 or eo[0] in cfg[0] or (h != cfg[1] and not h.endswith('.' + cfg[1])):
        return None
    if not (0 < local < 1024 or (box.root and 0 <= local < 65536)):
        return None
    return eo[0], int(port), local


def check_create(m, c1, origin, rp, known):
    """Plan 1.9.1's finish checks, in its order, on a body holding exactly FINISH_KEYS (the browser's bytes:
    rawId, clientDataJSON, authenticatorData from getAuthenticatorData(), publicKey from getPublicKey(), the
    algorithm from getPublicKeyAlgorithm()). No COSE comparison (R7). Returns (None, the new entry's id, spki,
    aaguid, be and bs) or (code, None)."""
    try:
        raw = b64u_dec(m['rawId'], 1, CRED_MAX)
        cd = b64u_dec(m['clientDataJSON'], 2, CD_MAX)
        ad = b64u_dec(m['authenticatorData'], 37, REG_AD_MAX)
        pk = b64u_dec(m['publicKey'], 1, 1024)
        c = jload(cd)
        if not isinstance(c, dict) or not isint(m['publicKeyAlgorithm']):
            raise ValueError('not an object, or the algorithm not a number')
    except ValueError:
        return 'bad-encoding', None
    if c.get('type') != 'webauthn.create':
        return 'bad-type', None
    if c.get('challenge') != b64u(c1):
        return 'bad-challenge', None
    if c.get('origin') != origin:
        return 'bad-origin', None
    if c.get('crossOrigin', False) is not False or 'topOrigin' in c:
        return 'cross-origin', None
    if ad[:32] != hashlib.sha256(rp.encode('ascii')).digest():
        return 'bad-rp', None
    fl = ad[32]
    if not (fl & UP):
        return 'no-up', None
    if not (fl & UV):
        return 'no-uv', None
    if not (fl & AT) or len(ad) < 55:
        return 'no-at', None
    if fl & BS and not fl & BE:     # WebAuthn L3 6.1.3: backed up but not backup eligible is not a valid pair
        return 'bad-authdata', None
    if m['publicKeyAlgorithm'] != -7:
        return 'bad-alg', None
    if not spki_ok(pk):
        return 'bad-key', None
    n = int.from_bytes(ad[53:55], 'big')   # rpIdHash 32, flags 1, count 4, AAGUID 16, then the id's length
    if not 1 <= n <= CRED_MAX or 55 + n > len(ad) or ad[55:55 + n] != raw:
        return 'id-mismatch', None
    rid = b64u(raw)
    if rid in known:
        return 'already-enrolled', None
    return None, {'id': rid, 'spki': b64u(pk), 'aaguid': ad[37:53].hex(), 'be': bool(fl & BE), 'bs': bool(fl & BS)}


def say(m): print(m, flush=True)


def enroll_words(code): return ENROLL_SAY.get(code, f'Refused ({code}).')


class Flow:
    """One enroll window (plan 1.9.1): code, then options (c1 and the token given), then proving (c2 given), then
    proved; any refused POST closes it. Every step runs under s.lock; s.done is set once it is proved or closed."""
    def __init__(s, label, origin, rp, known, tmp):
        s.label, s.origin, s.host, s.rp, s.known, s.tmp = label, origin, origin[len('https://'):], rp, known, tmp
        s.code = f'{secrets.randbelow(10 ** 8):08d}'
        s.token, s.user, s.c1, s.c2 = secrets.token_hex(16), secrets.token_bytes(16), secrets.token_bytes(32), None
        s.step, s.why, s.new = 'code', None, None
        s.lock, s.done = threading.Lock(), threading.Event()

    def close(s, why):
        if s.step not in ('proved', 'closed'):
            s.step, s.why = 'closed', why
            s.done.set()

    def token_ok(s, m):
        t = m.get('token')
        return isinstance(t, str) and secrets.compare_digest(t.encode('utf-8'), s.token.encode('ascii'))

    def options(s, m):
        if s.step != 'code':
            return 409, {'error': 'used'}
        c = m.get('code')
        if sorted(m) != ['code'] or not isinstance(c, str) or not secrets.compare_digest(c.encode('utf-8'), s.code.encode('ascii')):
            return 403, {'error': 'bad-code'}
        s.step = 'options'
        say('enroll: the code was entered; waiting for the new passkey')
        return 200, {'token': s.token, 'publicKey': {
            'rp': {'id': s.rp, 'name': 'claude-push'},
            'user': {'id': b64u(s.user), 'name': s.label, 'displayName': s.label},
            'challenge': b64u(s.c1), 'pubKeyCredParams': [{'type': 'public-key', 'alg': -7}], 'timeout': 120000,
            'attestation': 'none', 'authenticatorSelection': {'userVerification': 'required', 'residentKey': 'discouraged'},
            'excludeCredentials': [{'type': 'public-key', 'id': i} for i in sorted(s.known)]}}

    def finish(s, m):
        if s.step != 'options':
            return 409, {'error': 'out-of-order'}
        if not s.token_ok(m):
            return 403, {'error': 'bad-token'}
        if sorted(m) != list(FINISH_KEYS):
            return 400, {'error': 'bad-message'}
        code, new = check_create(m, s.c1, s.origin, s.rp, s.known)
        if code:
            return 403, {'error': code}
        s.step, s.new, s.c2 = 'proving', new, secrets.token_bytes(32)
        say('enroll: a new passkey came in; waiting for its proof (the second prompt)')
        return 200, {'challenge': b64u(s.c2), 'rpId': s.rp, 'credential': new['id']}

    def prove(s, m):
        if s.step != 'proving':
            return 409, {'error': 'out-of-order'}
        if not s.token_ok(m):
            return 403, {'error': 'bad-token'}
        a = m.get('assertion')
        if sorted(m) != ['assertion', 'token'] or not isinstance(a, dict) or sorted(a) != list(PROVE_KEYS):
            return 400, {'error': 'bad-message'}
        if a['credential'] != s.new['id']:
            return 403, {'error': 'other-key'}
        code, _ = verify_assertion(a, s.c2, [s.origin], s.rp, b64u_dec(s.new['spki'], 91, 91), s.tmp)
        if code:
            return 403, {'error': code}
        s.step = 'proved'
        s.done.set()
        return 200, {'ok': True}


class EnrollHandler(PageHandler):
    """The window's listener. Every request: exactly one Host, the enroll origin's (else 421); an Origin, when
    sent, that origin (else 403). GET serves ENROLL_STATIC only and never changes the window. POST: an Origin,
    Sec-Fetch-Site same-origin when sent, /options, /finish or /prove, read_body's rules, a JSON object; a POST
    refused for any reason closes the window (plan 1.9.1); once it is closed every POST gets 410."""
    def log_message(s, fmt, *a): pass       # the terminal shows the steps (say), not each request

    def where(s):
        f = s.server.flow
        hs, os_ = s.headers.get_all('Host') or [], s.headers.get_all('Origin') or []
        if len(hs) != 1 or hs[0] != f.host or not s.path.startswith('/'):
            return 421, 'bad-host'
        if len(os_) > 1 or (os_ and os_[0] != f.origin):
            return 403, 'bad-origin'
        return None

    def do_GET(s):
        bad = s.where()
        if bad:
            return s.answer(bad[0], {'error': bad[1]})
        if s.headers.get_all('Content-Length') or s.headers.get_all('Transfer-Encoding'):
            return s.answer(400, {'error': 'body-on-get'})
        name = ENROLL_STATIC.get(s.path.partition('?')[0])
        if name is None:
            return s.answer(404, {'error': 'not-found'})
        try:
            b = read_file(f'{PAGE_DIR}/{name}', STATIC_MAX, s.server.box.trust)
        except (OSError, ValueError):
            b = None
        if b is None:
            return s.answer(500, {'error': 'static'})
        s.answer(200, b, CTYPE[name.rsplit('.', 1)[1]])

    def post(s, f):
        if f.step in ('proved', 'closed'):
            return 410, {'error': 'closed'}
        bad = s.where()
        if bad:
            return bad[0], {'error': bad[1]}
        if not s.headers.get_all('Origin') or any(v != 'same-origin' for v in s.headers.get_all('Sec-Fetch-Site') or []):
            return 403, {'error': 'bad-origin'}
        if s.path not in ('/options', '/finish', '/prove'):
            return 404, {'error': 'not-found'}
        st, body = s.read_body()
        if st:
            return st, body
        try:
            m = jload(body)
        except ValueError:
            m = None
        if not isinstance(m, dict):
            return 400, {'error': 'bad-message'}
        return getattr(f, s.path[1:])(m)

    def do_POST(s):
        f = s.server.flow
        with f.lock:
            st, ans = s.post(f)
            if st not in (200, 410):
                f.close(ans['error'])
                say(f"enroll: refused {printable(s.path, 20)}: {ans['error']}: {enroll_words(ans['error'])}")
        if st != 200:
            ans = dict(ans, message=enroll_words(ans['error']) + CLOSED_TAIL)
        s.answer(st, ans)


class EnrollServer(PageServer):
    """At most ENROLL_CONN connections at once. Handler threads are joined at server_close, so an answer in
    flight is sent before the mapping goes."""
    daemon_threads = False

    def __init__(s, sock, box, flow):
        socketserver.BaseServer.__init__(s, sock.getsockname(), EnrollHandler)
        s.socket, s.box, s.flow = sock, box, flow
        s.slots = threading.BoundedSemaphore(ENROLL_CONN)


class Stopped(BaseException):
    """A signal during enroll (Ctrl-C, a hangup, a stop): the window ends, nothing is added."""


def on_signal(sig, frame): raise Stopped(signal.Signals(sig).name)


def synced_words(be, bs):
    if be and bs:
        return 'synced passkey (backed up; it can be on your other devices)'
    return 'can be synced, not backed up yet' if be else 'device-bound (lives only on this authenticator)'


def aaguid_words(a):
    return f'{a} (all zeros: the authenticator does not say its model)' if a == '0' * 32 else f'{a} (its model)'


def read_creds(box):
    """credentials.json strictly, for root's commands: (the object, {id: entry}); a missing file is an empty list.
    OSError or ValueError when it is not exactly the format (the command then refuses, nothing changed)."""
    b = read_file(box.creds, CONF_MAX, box.trust)
    j = {'v': 1, 'keys': []} if b is None else jload(b)
    return j, creds_of(j)


def creds_lock(box):
    fd = os.open(box.credslock, os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW | os.O_CLOEXEC, 0o600)
    fcntl.flock(fd, fcntl.LOCK_EX)
    return fd


def write_creds(box, keys):
    """The whole file, atomically (write_bytes), 0644 (the pusher reads it); in root's folder only (plan 1.3).
    Signals are ignored while it is written."""
    j = {'v': 1, 'keys': keys}
    creds_of(j)
    d = os.path.dirname(box.creds)
    st = os.lstat(d)
    if not stat.S_ISDIR(st.st_mode) or st.st_uid != box.trust or st.st_mode & 0o022:
        raise ValueError(f'{d} is not a folder of uid {box.trust} that only it can write')
    old = [signal.signal(sg, signal.SIG_IGN) for sg in SIGS]
    try:
        write_json(box.creds, j, mode=0o644)
    finally:
        for sg, h in zip(SIGS, old):
            signal.signal(sg, h)


def utc_now(): return time.strftime('%Y-%m-%dT%H:%M:%SZ', time.gmtime())


def ask(prompt, limit):
    """y or yes (any case) within limit seconds is yes; n, no, an empty line, end of input or no answer is no.
    W147: keys typed before the prompt (on a terminal) are dropped, so they never join the answer; an answer that is
    neither yes nor no is shown back and asked once more (within what is left of limit), then it is no."""
    end = time.monotonic() + limit
    try:  # never a crash before the prompt (termios.error is no OSError; isatty() on a closed stdin raises)
        if sys.stdin.isatty():
            import termios
            termios.tcflush(sys.stdin.fileno(), termios.TCIFLUSH)
    except Exception:
        pass
    for again in (False, True):
        print(prompt, end='', flush=True)
        r, _, _ = select.select([sys.stdin], [], [], max(0, end - time.monotonic()))
        if not r:
            print()
            return False
        a = sys.stdin.readline()
        if not a:  # end of input
            return False
        raw = a.strip()
        if raw.lower() in ('y', 'yes'):
            return True
        if raw.lower() in ('', 'n', 'no') or again:
            return False
        say(f'claude-push: read {raw[:20]!r}, which is neither y nor n.')
    return False


def enroll(box, label):
    """Plan 1.9.1. Refuses before anything is mapped unless: the label passes, live on a terminal, the RP ID, the
    origins and the enroll origin and port are set, credentials.json is missing or exactly the format, and no other
    enroll holds the lock. Then the listener, the mapping (removed on every exit once made: cleanup), the code on
    the terminal and the window; once proved the mapping goes, the terminal shows the key and asks; yes appends
    the entry under the creds lock. Exit 0 only when a key was added."""
    if not LABEL(label):
        fail(2, 'refused: a label is 1 to 64 of A-Z a-z 0-9 space . _ -, starting with a letter or digit')
    if not box.root and not (sys.stdin.isatty() and sys.stdout.isatty()):
        fail(2, 'refused: enroll runs on a terminal (it shows the code there and asks there)')
    cfg = load_config(box)
    if cfg is None:
        fail(2, f'refused: no RP ID or approval origins in {box.rp} and {box.origins}')
    ec = enroll_config(box, cfg)
    if ec is None:
        fail(2, f'refused: no enroll origin or port in {box.enrollorigin} and {box.enrollport} (live port: 1 to 1023)')
    origin, https, port = ec
    try:
        _, known = read_creds(box)
    except (OSError, ValueError) as e:
        fail(2, f'refused: {box.creds} is not a credentials file ({e}); nothing was changed')
    lk = os.open(box.enrolllock, os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW | os.O_CLOEXEC, 0o600)
    try:
        fcntl.flock(lk, fcntl.LOCK_EX | fcntl.LOCK_NB)      # held until the process ends, past the unmap
    except BlockingIOError:
        fail(2, f'refused: another enroll is running (it holds {box.enrolllock})')
    window = ENROLL_WINDOW
    if box.root:
        w = load_lines(box.root + '/enroll-window', box.trust, rx(r'[1-9][0-9]{0,3}'))
        window = int(w[0]) if w else window
    tmp, sock, srv, mapped, unmap_err, local = None, None, None, False, None, port
    old = [signal.signal(sg, on_signal) for sg in SIGS]

    def cleanup():
        """Idempotent: signals off, the listener stopped (answers in flight sent), then the mapping removed."""
        nonlocal srv, sock, mapped, unmap_err
        for sg in SIGS:
            signal.signal(sg, signal.SIG_IGN)
        if srv:
            srv.shutdown()
            srv.server_close()
            srv = sock = None
        if sock:
            sock.close()
            sock = None
        if mapped:
            mapped = False
            try:
                enroll_serve(box, False, https, local)
            except Exception as e:    # said loudly below; the exit is 1
                unmap_err = f'{type(e).__name__}: {e}'
        for sg in SIGS:
            signal.signal(sg, on_signal)

    flow, why = None, None
    try:
        tmp = tempfile.mkdtemp(dir=box.root + '/run', prefix='claude-push-enroll-')
        sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        sock.bind(('127.0.0.1', port))
        sock.listen(16)
        local = sock.getsockname()[1]
        if box.root:
            log(f'enroll: listening on 127.0.0.1:{local}')
        flow = Flow(label, origin, cfg[1], set(known), tmp)
        srv = EnrollServer(sock, box, flow)
        threading.Thread(target=srv.serve_forever, kwargs={'poll_interval': 0.2}, daemon=True).start()
        mapped = True
        try:
            enroll_serve(box, True, https, local)
        except ServeRefused as e:
            mapped = False
            raise RuntimeError(f'Serve: {e}; nothing was mapped')
        say(f'Open this on the device with the passkey (a phone, or this PC with the YubiKey):\n  {origin}/')
        say(f'Code: {flow.code}   (the window closes in {window // 60}:{window % 60:02d} min, after a wrong code, or on Ctrl-C)')
        if not flow.done.wait(window):
            with flow.lock:
                flow.close('timeout')
        cleanup()
        if flow.step != 'proved':
            why = 'the window ran out' if flow.why == 'timeout' else f'{flow.why}: {enroll_words(flow.why)}'
    except Stopped as e:
        why = f'stopped ({e})'
    except (OSError, RuntimeError) as e:
        why = str(e)
    finally:
        while True:     # a signal between cleanup's first lines would skip the rest: run it again
            try:
                cleanup()
                break
            except Stopped:
                continue
        if tmp:
            shutil.rmtree(tmp, ignore_errors=True)
    if unmap_err:
        print(f'claude-push: THE ENROLL MAPPING MAY STILL BE ON: removing https port {https} failed ({unmap_err}). '
              f'Run: sudo tailscale serve --https={https} off', file=sys.stderr)
        fail(1, 'nothing was added')
    if why:
        fail(1, f'closed: {why}. Nothing was added.')
    n = flow.new
    say(f'\nThe new passkey passed (it signed the box\'s second challenge with the key it sent):\n'
        f'  label:   {label}\n  id:      {n["id"][:12]}...\n  AAGUID:  {aaguid_words(n["aaguid"])}\n'
        f'  kind:    {synced_words(n["be"], n["bs"])}')
    try:
        yes = ask('Add it to the keys that can approve pushes? [y/N] ', ENROLL_ASK)
    except Stopped:
        yes = False
    if not yes:
        fail(1, 'not added.')
    fd = creds_lock(box)
    try:
        j, have = read_creds(box)
        if n['id'] in have:
            fail(1, 'not added: that passkey was enrolled meanwhile')
        write_creds(box, j['keys'] + [{'id': n['id'], 'label': label, 'spki': n['spki'], 'aaguid': n['aaguid'],
                                      'be': n['be'], 'bs': n['bs'], 'added': utc_now(), 'revoked': None}])
    except (OSError, ValueError) as e:
        fail(1, f'not added: {box.creds}: {e}')
    finally:
        os.close(fd)
    for sg, h in zip(SIGS, old):
        signal.signal(sg, h)
    say(f'added: {label} ({n["id"][:12]}...); {len(have) + 1} keys in {box.creds}')


def list_keys(box):
    try:
        j, _ = read_creds(box)
    except (OSError, ValueError) as e:
        fail(1, f'{box.creds} is not a credentials file ({e})')
    if not j['keys']:
        say('No passkey is enrolled (sudo claude-push enroll <label>).')
    for k in j['keys']:
        st = f"revoked {k['revoked']}" if k['revoked'] else 'active'
        say(f"{k['id'][:12]}  {k['label']}  {st}  added {k['added']}\n"
            f"    {synced_words(k['be'], k['bs'])}; AAGUID {aaguid_words(k['aaguid'])}")


def revoke(box, arg):
    """Marks one key revoked (plan 1.5: the entry stays, append-only). arg: its id, or a prefix of 8 or more
    characters that matches exactly one key."""
    if not (B64U(arg) and 8 <= len(arg) <= 2 * CRED_MAX):
        fail(2, 'refused: give the id, or its first 8 or more characters, as `claude-push list` shows it')
    fd = creds_lock(box)
    try:
        j, _ = read_creds(box)
        hits = [i for i, k in enumerate(j['keys']) if k['id'].startswith(arg)]
        if len(hits) != 1:
            fail(1, f'refused: {len(hits)} keys match {arg}' + ('; give more characters' if hits else ''))
        k = j['keys'][hits[0]]
        if k['revoked']:
            fail(1, f"refused: {k['label']} ({k['id'][:12]}) was revoked at {k['revoked']}")
        keys = [dict(x, revoked=utc_now()) if i == hits[0] else x for i, x in enumerate(j['keys'])]
        write_creds(box, keys)
    except (OSError, ValueError) as e:
        fail(1, f'nothing changed: {box.creds}: {e}')
    finally:
        os.close(fd)
    say(f"revoked: {k['label']} ({k['id'][:12]}); its entry stays in {box.creds}")
    if not any(x['revoked'] is None for x in keys):
        say('No active passkey is left: every approval is refused until one is enrolled.')


# --- the pusher's GitHub keys (plan 1.9.5; chunk 5) ---

# GitHub's ssh host key: claude-vm-git.sh's GH_HOSTKEY (https://api.github.com/meta, checked 2026-12-03); a test
# holds the two equal.
GH_HOSTKEY = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl'
EDPUB = re.compile(r'(ssh-ed25519 AAAAC3NzaC1lZDI1NTE5[A-Za-z0-9+/]+={0,2})( [ -~]*)?\n?')
# A ref advertisement's first line (git's pack protocol v0): 4 hex of pkt length, 40 hex, a space, then refs/, or
# capabilities^{} for an empty repo. GitHub sends it for git-receive-pack only to a key that may write.
ADV = re.compile(rb'[0-9a-f]{4}[0-9a-f]{40} (refs/|capabilities\^\{\})')
REPOS_LINE = re.compile(r'([A-Za-z0-9-]+/[A-Za-z0-9][A-Za-z0-9._-]{0,99})\s+(public|private)(\s.*)?')
KEYS_LIMIT = 60


def host_repos(box):
    """The host's guest/repos.conf beside this file (claude-vm-git.sh's HREPOS, read_host_repos's rule): [(slug,
    repo)], every repo, public and private (the pusher writes to each). Under a test root <root>/repos.conf."""
    p = box.root + '/repos.conf' if box.root else os.path.join(os.path.dirname(os.path.realpath(__file__)), 'guest', 'repos.conf')
    out = []
    for n, line in enumerate((read_file(p, CONF_MAX, box.trust) or b'').decode('ascii').split('\n'), 1):
        if not line.strip() or line.lstrip().startswith('#'):
            continue
        m = REPOS_LINE.fullmatch(line.strip())
        if not m or '..' in m.group(1):
            raise ValueError(f"{p} line {n} is not '<owner/repo> public|private [<parent> <path>]'")
        out.append((m.group(1), m.group(1).split('/', 1)[1]))
    if not out:
        raise ValueError(f'{p} is missing or lists no repo')
    return out


def as_pusher(box, argv, limit=KEYS_LIMIT):
    """argv as claude-push through runuser, in a session of its own (a timeout kills the whole group): (exit,
    stdout, stderr), or (None, b'', why) when it could not start or ran past limit. A fixed environment, cwd /,
    stdin empty."""
    try:
        p = subprocess.Popen([box.root + '/usr/sbin/runuser', '-u', PUSHER, '--', *argv], stdin=subprocess.DEVNULL,
                             stdout=subprocess.PIPE, stderr=subprocess.PIPE, env={'PATH': '/usr/bin:/bin', 'LC_ALL': 'C'},
                             cwd='/', start_new_session=True)
    except OSError as e:
        return None, b'', str(e).encode()
    try:
        out, err = p.communicate(timeout=limit)
        return p.returncode, out, err
    except subprocess.TimeoutExpired:
        try:
            os.killpg(p.pid, signal.SIGKILL)
        except OSError:
            pass
        p.communicate()
        return None, b'', f'no answer within {limit} s'.encode()


def owned_dir(path, uid):
    st = os.lstat(path)
    return stat.S_ISDIR(st.st_mode) and st.st_uid == uid and stat.S_IMODE(st.st_mode) == 0o700


def keys(box, check):
    """Plan 1.9.5: per repo, keys/gh-<repo> made by claude-push if missing (never over one), then printed with the
    page that adds it; --check proves each can write instead. Exit 1 when any repo failed."""
    try:
        repos = host_repos(box)
    except (OSError, ValueError) as e:
        fail(2, f'refused: {e}')
    pusher = box.trust if box.root else uid_of(PUSHER)
    if pusher is None:
        fail(2, f'no user {PUSHER}')
    try:
        ok = owned_dir(box.home, pusher)
        if ok:
            as_pusher(box, [box.root + '/usr/bin/mkdir', '-p', '-m', '0700', box.keys])
            ok = owned_dir(box.keys, pusher)
    except OSError:
        ok = False
    if not ok:
        fail(2, f'refused: {box.home} and {box.keys} must be 0700 folders of {PUSHER} (the install makes the first)')
    host = re.sub(r'[^A-Za-z0-9.-]', '', socket.gethostname())[:64] or 'box'
    kh, bad = None, 0
    try:
        if check:   # GitHub's pinned key, readable by claude-push, in a folder of root's under /run
            kh = tempfile.mkdtemp(dir=box.root + '/run', prefix='claude-push-keys-')
            os.chmod(kh, 0o755)
            with open(kh + '/known_hosts', 'x') as f:
                f.write(f'github.com {GH_HOSTKEY}\n')
            os.chmod(kh + '/known_hosts', 0o644)
        for slug, repo in repos:
            k = f'{box.keys}/gh-{repo}'
            err = key_one(box, k, repo, slug, host, pusher, not check)
            if not err and check:
                err = key_check(box, k, slug, kh + '/known_hosts')
            bad += bool(err)
            if err:
                say(f'gh-{repo}: FAIL: {err}')
            elif check:
                say(f'gh-{repo}: write allowed')
    finally:
        if kh:
            shutil.rmtree(kh, ignore_errors=True)
    if bad:
        fail(1, f'{bad} of {len(repos)} repos failed')


def key_one(box, k, repo, slug, host, pusher, show):
    """The key made if missing (ssh-keygen never runs over an existing file), then checked; printed when show.
    An error text or None."""
    made = not os.path.lexists(k)
    if made:
        rc, _, err = as_pusher(box, [box.root + '/usr/bin/ssh-keygen', '-q', '-t', 'ed25519', '-N', '', '-C',
                                     f'claude-push write {host}', '-f', k])
        if rc != 0:
            return f'ssh-keygen failed: {printable(err.decode("ascii", "replace"), 200)}'
    try:
        st = os.lstat(k)
        if not stat.S_ISREG(st.st_mode) or st.st_uid != pusher or stat.S_IMODE(st.st_mode) != 0o600:
            return f'{k} is not a 0600 file of {PUSHER}'
        m = EDPUB.fullmatch((read_file(k + '.pub', 4096, pusher) or b'').decode('ascii'))
    except (OSError, ValueError) as e:
        return f'{k}.pub: {e}'
    if not m:
        return f'{k}.pub is missing or not an ed25519 public key (nothing was changed)'
    if show:
        say(f'gh-{repo} ({slug}): {"made now" if made else "already there"}\n  key:    {m.group(1)}\n'
            f'  title:  claude-push write {host}\n  add at: https://github.com/{slug}/settings/keys/new\n'
            f'  Allow write access: on')
    return None


def key_check(box, k, slug, kh):
    """git-receive-pack over ssh with that key alone, GitHub's host key pinned, stdin empty: a ref advertisement
    means GitHub lets the key write. Nothing is sent back, so nothing is written and no ref is named."""
    rc, out, err = as_pusher(box, [
        box.root + '/usr/bin/ssh', '-F', '/dev/null', '-i', k, '-o', 'IdentitiesOnly=yes', '-o', 'IdentityAgent=none',
        '-o', 'StrictHostKeyChecking=yes', '-o', f'UserKnownHostsFile={kh}', '-o', 'GlobalKnownHostsFile=/dev/null',
        '-o', 'HostKeyAlgorithms=ssh-ed25519', '-o', 'HostKeyAlias=github.com', '-o', 'ForwardAgent=no',
        '-o', 'ClearAllForwardings=yes', '-o', 'ConnectTimeout=15', '-o', 'BatchMode=yes', '-p', '443',
        'git@ssh.github.com', f"git-receive-pack '{slug}.git'"])
    if ADV.match(out):
        return None
    last = err.decode('ascii', 'replace').strip().split('\n')[-1] if err.strip() else f'exit {rc}'
    return f'no write: GitHub sent no ref advertisement ({printable(last, 200)}); add the key with "Allow write access" on'


# --- the selftest (plan 3.17, 5.4; chunk 6) ---

ME = os.path.realpath(__file__)
ST_LIMIT = 900
ST_CASES = ('ok', 'bad-signature', 'replay', 'moved-target', 'trust', 'private-copy', 'private-edit', 'private-message',
            'private-target')
ST_RP = 'selftest.example'
ST_ORIGIN = f'https://box.{ST_RP}:9443'


def live_marks(home):
    """Plan 3.17: SHA-256 of the live credentials and sign counters and of the store's listing ('none' for a
    missing file), compared before and after the selftest."""
    out = []
    for p in ('/etc/selfhost-box/claude-push/credentials.json', home + '/state/counters.json'):
        try:
            with open(p, 'rb') as f:
                out.append(hashlib.sha256(f.read()).hexdigest())
        except FileNotFoundError:
            out.append('none')
    try:
        names = sorted(os.listdir(home + '/store/requests'))
    except FileNotFoundError:
        names = []
    return out + [hashlib.sha256('\n'.join(names).encode()).hexdigest()]


def selftest_live():
    """As root (claude-vm verify, R5): the nine cases as claude-push in a fresh test root under its home, its
    live lock held meanwhile (never made here: a missing lock means no tick ever ran), then the live state
    compared and the test root removed. Exit 0 only when every case passed and the live state is unchanged."""
    pu = uid_of(PUSHER)
    st = os.lstat(LIVE_HOME) if pu is not None and os.path.lexists(LIVE_HOME) else None
    if not st or not stat.S_ISDIR(st.st_mode) or st.st_uid != pu or stat.S_IMODE(st.st_mode) != 0o700:
        fail(2, f'no {PUSHER} user with a 0700 home {LIVE_HOME} (PUSHGATE=on in claude-vm.conf, then sudo claude-vm-install)')
    try:
        lk = os.open(LIVE_HOME + '/run.lock', os.O_RDWR | os.O_NOFOLLOW | os.O_CLOEXEC)
    except FileNotFoundError:
        lk = None
    for _ in range(300 if lk is not None else 0):  # a tick with its to-do step (T_TODO) and a push can go past 2 minutes
        try:
            fcntl.flock(lk, fcntl.LOCK_EX | fcntl.LOCK_NB)
            break
        except BlockingIOError:
            time.sleep(1)
    else:
        if lk is not None:
            fail(1, 'a live tick held the lock for 5 minutes: nothing tested, try again')
    before = live_marks(LIVE_HOME)
    d = f'{LIVE_HOME}/selftest-{secrets.token_hex(4)}'
    os.mkdir(d, 0o700)
    try:
        fd = os.open(d, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC)
        try:
            os.fchown(fd, pu, pwd.getpwuid(pu).pw_gid)
            m = os.open(MARK, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW | os.O_CLOEXEC, 0o644, dir_fd=fd)
            os.fchown(m, pu, pwd.getpwuid(pu).pw_gid)
            os.close(m)
        finally:
            os.close(fd)
        rc, out, err = as_pusher(Box(), ['/usr/bin/python3', '-I', '-B', ME, '--test-root', d, 'selftest'], ST_LIMIT)
    finally:
        shutil.rmtree(d, ignore_errors=True)
    sys.stdout.write(out.decode('ascii', 'replace'))
    sys.stdout.flush()
    if rc != 0:
        tail = err.decode('ascii', 'replace').strip().split('\n')[-3:]
        print('\n'.join(f'  {printable(t)}' for t in tail), file=sys.stderr)
    after = live_marks(LIVE_HOME)
    names = [n for n, a, b in zip(('credentials', 'sign counters', 'store'), before, after) if a != b]
    print('live state unchanged' if not names else f'live state CHANGED: {", ".join(names)}')
    sys.exit(0 if rc == 0 and not names else 1)


def selftest(box):
    """Plan 3.17, 5.4, under a test root only (selftest_live makes it): a world like the tick tests' (a VM
    stand-in reached by a fake ssh running the real vm-git-serve in pusher mode, a bare repo for GitHub, a
    software passkey from openssl), then the real tick and verifier on nine cases: ok (approved, pushed, GitHub
    shows the tip), bad-signature, replay (case ok's assertion again), moved-target (GitHub's target moved after
    prepare: nothing pushed), trust (a .github change refused at prepare), and W157's push_gates step 7:
    private-copy, private-edit (10% of the lines changed, reflowed) and private-message (six lines quoted in a
    commit message) refused private-content at prepare, private-target (the same text pushed to the private repo
    itself) left open. The first repo of the host's repos.conf with no parent names the world's public repo, the
    first private one with no parent its private repo; every repos.conf repo gets a stand-in (the step fetches
    them all). A fake `id` says claude-push (pusher_ctx), so a test user can run it too."""
    os.umask(0o077)
    D, here = box.root, os.path.dirname(ME)
    gen = {'PATH': '/usr/bin:/bin', 'HOME': D + '/tmp', 'LC_ALL': 'C', 'GIT_CONFIG_NOSYSTEM': '1', 'GIT_CONFIG_GLOBAL': '/dev/null',
           'GIT_AUTHOR_NAME': 'selftest', 'GIT_AUTHOR_EMAIL': 'selftest@example.com', 'GIT_COMMITTER_NAME': 'selftest',
           'GIT_COMMITTER_EMAIL': 'selftest@example.com'}

    def run(argv, env=None, inp=None, what=None):
        r = subprocess.run(argv, input=inp, capture_output=True, env=env or gen, timeout=ST_LIMIT, cwd='/')
        if what and r.returncode != 0:
            raise RuntimeError(f'{what}: exit {r.returncode}: {printable(r.stderr.decode("ascii", "replace").strip()[-200:])}')
        return r

    def git(d, *a):
        return run(['git', '-c', 'core.hooksPath=/dev/null', '-c', 'init.defaultBranch=main', '-C', d, *a],
                   what=f'git {a[0]}').stdout.decode('ascii', 'replace').strip()

    def put(rel, data, mode=0o644):
        p = f'{D}/{rel}'
        os.makedirs(os.path.dirname(p), exist_ok=True)
        write_bytes(p, data.encode() if isinstance(data, str) else data, mode=mode)

    try:
        hr = [m for m in (REPOS_LINE.fullmatch(x.strip()) for x in open(here + '/guest/repos.conf')) if m]
        top = [m for m in hr if not (m.group(3) or '').strip()]
        if not any(m.group(2) == 'private' for m in top):
            raise ValueError('repos.conf has no private repo with no parent (the private-text cases need one)')
        slug = top[0].group(1)
        pslug = next(m.group(1) for m in top if m.group(2) == 'private')
        repo, prepo = slug.split('/', 1)[1], pslug.split('/', 1)[1]
        conf = open(here + '/claude-vm.conf.example').read()
        put('etc/selfhost-box/claude-vm.conf', re.sub(r'(?m)^PUSH_FREE_FLOOR_GB=.*$', 'PUSH_FREE_FLOOR_GB=0', conf))
        put('.box-test-root', '')
        for n, v in (('rp', ST_RP), ('origins', ST_ORIGIN), ('targets', 'vm/*'), ('cap', '12')):
            put(f'etc/selfhost-box/claude-push/{n}', v + '\n')
        for d in (box.store, box.tmp, box.inbox, os.path.dirname(box.view), os.path.dirname(box.check), D + '/bin'):
            os.makedirs(d, 0o700, exist_ok=True)
        put('var/lib/claude-push/keys/vmfetch', 'not a key\n', 0o600)
        pem = box.tmp + '/selftest-key.pem'
        run([OPENSSL, 'genpkey', '-algorithm', 'EC', '-pkeyopt', 'ec_paramgen_curve:P-256', '-out', pem], what='openssl genpkey')
        spki = run([OPENSSL, 'pkey', '-in', pem, '-pubout', '-outform', 'DER'], what='openssl pkey').stdout
        cid = b64u(os.urandom(16))
        write_json(box.creds, {'v': 1, 'keys': [{'id': cid, 'label': 'selftest', 'spki': b64u(spki), 'aaguid': '0' * 32,
                                                 'be': False, 'bs': False, 'added': utc_now(), 'revoked': None}]}, mode=0o644)
        put('vm/.guest-test-root', '')
        put('vm/etc/claude-vm/repos.conf', f'{slug} public\n{pslug} private\n')
        os.makedirs(f'{D}/vm/var/lib/claude-vm-push/results', exist_ok=True)
        app, gh = f'{D}/vm/home/claude/code/{repo}', f'{D}/github/{slug}.git'
        os.makedirs(app)
        git(app, 'init', '-q')
        put(f'vm/home/claude/code/{repo}/README.md', 'selftest\n')
        git(app, 'add', 'README.md')
        git(app, 'commit', '-q', '-m', 'c1')
        base = git(app, 'rev-parse', 'HEAD')
        os.makedirs(gh)
        git(gh, 'init', '-q', '--bare')
        git(app, 'push', '-q', gh, 'main')
        # W157: the private repo's text, words no other file holds; its VM clone and its stand-in share main
        lines = [' '.join(secrets.token_hex(4) for _ in range(12)) for _ in range(60)]
        priv = f'{D}/vm/home/claude/code/{prepo}'
        os.makedirs(priv)
        git(priv, 'init', '-q')
        put(f'vm/home/claude/code/{prepo}/list.md', '\n'.join(lines) + '\n')
        git(priv, 'add', 'list.md')
        git(priv, 'commit', '-q', '-m', 'p1')
        for m in hr:   # every repos.conf repo's stand-in, the step's corpus
            g2 = f'{D}/github/{m.group(1)}.git'
            if m.group(1) != slug:
                os.makedirs(g2)
                git(g2, 'init', '-q', '--bare')
                git(priv if m.group(1) == pslug else app, 'push', '-q', g2, 'main')
        edit = lines[:]
        for k in range(3, 60, 10):
            edit[k] = f'line {k} changed in the selftest'
        edit = ' '.join(edit).split(' ')
        edit = '\n'.join(' '.join(edit[k:k + 9]) for k in range(0, len(edit), 9)) + '\n'
        for c, d, f, text, msg in (('ok', app, 'selftest/ok.txt', 'ok\n', ''), ('bad', app, 'selftest/bad.txt', 'bad\n', ''),
                                   ('move', app, 'selftest/move.txt', 'move\n', ''),
                                   ('trust', app, '.github/workflows/selftest.yml', 'trust\n', ''),
                                   ('pcopy', app, 'selftest/copy.md', '\n'.join(lines) + '\n', ''),
                                   ('pedit', app, 'selftest/edit.md', edit, ''),
                                   ('pmsg', app, 'selftest/message.txt', 'message\n', '\n\n' + '\n'.join(lines[20:26])),
                                   ('ptarget', priv, 'selftest/target.md', '\n'.join(lines) + '\n', '')):
            git(d, 'checkout', '-q', '-b', f'vm/selftest-{c}', 'main')
            put(os.path.relpath(f'{d}/{f}', D), text)
            git(d, 'add', f)
            git(d, 'commit', '-q', '-m', f'selftest {c}{msg}')
            git(d, 'checkout', '-q', 'main')
        sh = '#!/bin/bash\n'
        put('bin/ssh', sh + 'key=""\nwhile [ $# -gt 0 ]; do case "$1" in -i) key="$2"; shift 2 ;; -[FopSlcEJLRDWwbBeIm]) shift 2 ;; '
            '-*) shift ;; *) break ;; esac; done\nshift\n'
            f'[[ "$key" == {box.keys}/vmfetch ]] || {{ echo "selftest ssh: key $key" >&2; exit 255; }}\n'
            f'exec env -i PATH=/usr/bin:/bin TMPDIR={box.tmp} GUEST_ROOT={D}/vm "SSH_ORIGINAL_COMMAND=$*" /bin/bash '
            f'{here}/guest/vm-git-serve.sh pusher\n', 0o700)
        put('bin/id', sh + 'case "$*" in -un) echo claude-push ;; *) exec /usr/bin/id "$@" ;; esac\n', 0o700)
    except (OSError, ValueError, StopIteration, RuntimeError, subprocess.SubprocessError) as e:
        fail(1, f'selftest: the test world could not be made: {e}')

    def tick(poll=False):
        write_bytes(box.check, f'ok {int(time.time())}\n'.encode(), mode=0o644)
        if poll and os.path.lexists(box.lastpoll):
            os.unlink(box.lastpoll)
        r = run([sys.executable, '-I', '-B', ME, '--test-root', D, 'tick'], env={'PATH': f'{D}/bin:/usr/bin:/bin', 'LC_ALL': 'C'})
        if r.returncode != 0 or r.stdout != b'ok\n':
            raise RuntimeError(f'tick: exit {r.returncode}: {printable(r.stderr.decode("ascii", "replace").strip()[-200:])}')

    def rec(vk):
        rs = [r for r in all_records(box) if r.get('vmkey') == vk]
        return max(rs, key=made) if rs else {'state': 'none', 'reason': 'no record'}

    def assertion(r, n, wrong=False):
        ad = hashlib.sha256(ST_RP.encode()).digest() + bytes([UP | UV]) + n.to_bytes(4, 'big')
        cd = json.dumps({'type': 'webauthn.get', 'challenge': b64u(challenge(r)), 'origin': ST_ORIGIN, 'crossOrigin': False},
                        separators=(',', ':')).encode()
        data = ad + hashlib.sha256(cd + (b' ' if wrong else b'')).digest()
        sig = run([OPENSSL, 'dgst', '-sha256', '-sign', pem], inp=data, what='openssl dgst').stdout
        return json.dumps({'id': r['id'], 'credential': cid, 'clientDataJSON': b64u(cd), 'authenticatorData': b64u(ad),
                           'signature': b64u(sig)}).encode()

    def approve_by_page(m, rid):
        write_bytes(f'{box.inbox}/assert-{rid}-{secrets.token_hex(8)}.json', m, mode=0o644)
        tick()

    def verify(m, rid):
        f = f'{box.tmp}/selftest-msg-{secrets.token_hex(8)}.json'
        write_bytes(f, m)
        return run([sys.executable, '-I', '-B', ME, '--test-root', D, 'verify', rid, f]).stdout.decode('ascii', 'replace').strip()

    def ghref(t):
        return run(['git', '-C', gh, 'rev-parse', '-q', '--verify', f'refs/heads/{t}']).stdout.decode('ascii', 'replace').strip()

    got = {c: 'not run' for c in ST_CASES}
    try:
        vk = {}
        for c in ('ok', 'bad', 'move', 'trust', 'pcopy', 'pedit', 'pmsg', 'ptarget'):
            vk[c], d = f'{int(time.time())}-{secrets.token_hex(8)}', priv if c == 'ptarget' else app
            git(d, 'symbolic-ref', f'refs/box-push/{vk[c]}/vm/selftest-{c}', f'refs/heads/vm/selftest-{c}')
            git(d, 'update-ref', f'refs/heads/box-push/{vk[c]}', f'refs/heads/vm/selftest-{c}')
        tick(poll=True)
        r = {c: rec(vk[c]) for c in vk}
        got['trust'] = f"{r['trust']['state']} {r['trust']['reason']}"
        for c, k in (('private-copy', 'pcopy'), ('private-edit', 'pedit'), ('private-message', 'pmsg'), ('private-target', 'ptarget')):
            got[c] = 'open' if r[k]['state'] == 'open' else f"{r[k]['state']} {r[k]['reason']}"
        m1 = assertion(r['ok'], 1) if r['ok']['state'] == 'open' else None
        if m1:
            approve_by_page(m1, r['ok']['id'])
            ro, tip = rec(vk['ok']), git(app, 'rev-parse', 'vm/selftest-ok')
            got['ok'] = 'pushed' if ro['state'] == 'pushed' and ro['tip'] == tip == ghref('vm/selftest-ok') else f"{ro['state']} {ro['reason']}"
            got['replay'] = verify(m1, r['ok']['id'])
        else:
            got['ok'] = f"{r['ok']['state']} {r['ok']['reason']}"
        if r['bad']['state'] == 'open':
            got['bad-signature'] = verify(assertion(r['bad'], 2, wrong=True), r['bad']['id'])
        if r['move']['state'] == 'open':
            git(app, 'push', '-q', gh, f'{base}:refs/heads/vm/selftest-move')
            approve_by_page(assertion(r['move'], 3), r['move']['id'])
            rm = rec(vk['move'])
            got['moved-target'] = f"{rm['state']} {rm['reason']}" + ('' if ghref('vm/selftest-move') == base else ' (GitHub moved)')
    except (OSError, ValueError, RuntimeError, subprocess.SubprocessError) as e:
        log(f'selftest: {e}')
    want = {'ok': 'pushed', 'bad-signature': 'refused bad-signature', 'replay': 'refused not-open',
            'moved-target': 'failed moved-target', 'trust': 'refused trust-path', 'private-copy': 'refused private-content',
            'private-edit': 'refused private-content', 'private-message': 'refused private-content', 'private-target': 'open'}
    n = 0
    for c in ST_CASES:
        n += got[c] == want[c]
        print(f'selftest {c}: ' + ('ok' if got[c] == want[c] else f'FAIL (wanted {want[c]}, got {printable(got[c])})'))
    print(f'claude-push selftest: {"PASS" if n == len(ST_CASES) else "FAIL"} ({n} of {len(ST_CASES)})')
    sys.exit(0 if n == len(ST_CASES) else 1)


# --- W157: the private-content check (claude-vm-git.sh push_gates step 7; plan D4, D5) ---
# The rule (plan D5; thresholds re-measured 2026-12-17 on the PC's clones, R7 R8; R10 for H; fix rounds 1 and 2,
# R3 re-run in r3/results-fix1.md, r3/results-fix2.md; W162 items 1-4). Text (ct_text): a UTF-32 or UTF-16 BOM
# decodes as such, anything else as UTF-8 (a bad byte a separator); no text is ever dropped as markup (adv-3 finding
# 1: a strip of `<...>` deleted whole passages between a `<` and a `>`, so `th<b></b>e` is a miss, docs section 11);
# then NFKC, and every character of categories Cf, Mn and Me and the other Default_Ignorable code points dropped
# (zero-width, soft hyphen, bidi marks, BOM, variation selectors, combining marks, the Hangul fillers). Each text is
# read up to three ways (W162 item 4), and the shingles of every reading are taken: 0, every HTML entity read as its
# character, as a browser shows it (`t&#104;e` is "the", `&notify` is "¬ify"); 1, reading 0 split at a lower-to-upper
# case step (camelCase, so "fooBar" reads as "foo bar"; lowercasing already reads "bAnk" as "bank"); 2, only a named
# entity read, as GitHub's Markdown (CommonMark) reads it: with its ';' and a known name; a numeric one stays as
# written, since a raw view shows its digits and reading 0 already reads it (`&notify`, `&#2500;` and `&#2500` stay
# as written; W162 fix round 2), made only when it differs from reading 0.
# Tokens are runs of [a-z0-9] after lowercasing (`_` and everything else
# separate); a shingle is 8 tokens in a row, blake2b to 64 bits. Private-only shingles: the private mains' current
# files and their whole history's commit messages (all readings), minus every public main's current files and
# messages (all cached), minus the target's refs/gh/* trees (at query time); the public side is read with readings
# 0 and 1 only (W162 fix 3: so reading 2 only ever adds refusals). A new blob is refused as a copy when it has at
# least 32 bytes, is reachable from a private main and from no public history (the public mains', the target's
# refs/gh/*); as a near-copy when a reading, or a union of readings, has at least 10 private-only distinct shingles
# making at least 0.3 of its distinct shingles, or when 600 are, over all readings (H: a list appended to a large
# doc). Every reading and union is judged on its own (W162 item 3: capitals inside words, whose split shingles match
# nothing, never lower the share; the union of readings 0 and 1 is the share before W162, so nothing refused then
# passes). A new commit is refused at 40 hits over its whole object (headers, author and committer included), or
# when its message (the text after the headers) has, in a reading or union, 40 distinct shingles at containment 0.5;
# hits also drop the public mains' message shingles found in the private files (X). Misses (docs section 11):
# paraphrase, fragments under 10 runs, a passage under 30% of every reading of a file and 600 runs or split over
# files or commits, words run together or split by markup, an `&` name joined to a camelCase word (`&notifyList`:
# reading 2 is not split), a ';'-ended named entity in a file or code span GitHub shows as written (`.txt`, `.csv`,
# code: every reading decodes `&and;`), a numeric entity in the same 8 runs as an `&` name (`&notify t&#104;e`:
# reading 0 reads both, reading 2 neither), other alphabets, encodings (base64, gzip, UTF-16 without a BOM),
# private branches other than main, file names.
CT_RULE = 'w162-3'
CT_K, CT_MIN_BLOB = 8, 32
CT_FILE_HITS, CT_FILE_FRAC, CT_FILE_H = 10, 0.3, 600
CT_MSG_HITS, CT_MSG_MIN, CT_MSG_FRAC = 40, 40, 0.5
CT_TOK = re.compile(rb'[a-z0-9]+')
CT_TOKEND = re.compile(rb'[a-z0-9]*')
CT_CAMEL = re.compile(r'(?<=[a-z])(?=[A-Z])')
# W162 item 4, fix rounds 1 and 2: reading 2's entities, CommonMark's named ones (spec 0.31, entity references): each
# with its ';', read when the name is known. Numeric ones stay as written in reading 2 (fix round 2, adversarial
# re-review finding 1): reading 0 already reads them, and a raw view (`.txt`, `.csv`, code) shows `&#2500;` as
# written, so keeping their digits refuses private figures hidden as `&#N;` in any file.
CT_ENT = re.compile(r'&([A-Za-z][A-Za-z0-9]{1,31};)')
CT_RD = 3           # readings (ct_hashes): 0 as a browser shows the text, 1 that split at camelCase, 2 as Markdown
# The Default_Ignorable code points outside Cf (Unicode DerivedCoreProperties), as fix 2 item 3 lists them.
CT_IGN = [0x034F, 0x115F, 0x1160, 0x17B4, 0x17B5, *range(0x180B, 0x1810), 0x3164, *range(0xFE00, 0xFE10), 0xFFA0,
          *range(0xE0100, 0xE01F0)]
CT_DROP = None  # {code point: None} for each character dropped, made on the first non-ASCII text (str.translate)
CT_CHUNK = 1 << 20  # bytes of text tokenized at a time: the token list stays small whatever the file's size
CT_NB = 32          # buckets ct_hits splits a file's shingles into: one bucket's set at a time is in memory
CT_SMALL = 1 << 16  # W162 fix 7: a text of this many bytes or fewer goes into one bucket (no 3 x 32 arrays per blob)
CT_MAGIC = b'claude-push corpus idx 1\n'


def ct_git(gd, *args, stdin=None):
    """git in gd as claude-vm-git.sh's hgit runs it: no system or global config, hook, fsmonitor, attributes, transport."""
    env = {'PATH': os.environ.get('PATH', '/usr/bin:/bin'), 'HOME': os.environ.get('HOME', '/'), 'LANG': 'C', 'LC_ALL': 'C',
           'GIT_CONFIG_NOSYSTEM': '1', 'GIT_CONFIG_GLOBAL': '/dev/null', 'GIT_ATTR_NOSYSTEM': '1', 'GIT_TERMINAL_PROMPT': '0',
           'GIT_NO_REPLACE_OBJECTS': '1', 'GIT_PROTOCOL_FROM_USER': '0'}
    return subprocess.Popen(['git', '-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', '-c', 'core.attributesFile=/dev/null',
                             '-c', 'protocol.allow=never', '-C', gd, *args], env=env, stdin=stdin, stdout=subprocess.PIPE)


def ct_run(gd, *args):
    p = ct_git(gd, *args)
    out = p.stdout.read()
    if p.wait():
        raise RuntimeError(f'git {args[0]} in {gd} failed (exit {p.returncode})')
    return out


def ct_objects(gd, *revs):
    """Every object id reachable from revs (rev-list's own list, never parsed from names)."""
    return ct_run(gd, 'rev-list', '--objects', '--no-object-names', *revs).decode().split()


def ct_cat(gd, ids, body=True):
    """(id, type, size, bytes or None) per id through one cat-file; a missing object or a short read raises."""
    with tempfile.TemporaryFile() as f:
        f.write(''.join(i + '\n' for i in ids).encode())
        f.seek(0)
        p = ct_git(gd, 'cat-file', '--batch' if body else '--batch-check', stdin=f)
        try:
            for i in ids:
                h = p.stdout.readline().split()
                if len(h) != 3 or h[0] != i.encode() or not h[2].isdigit():
                    raise RuntimeError(f'cat-file in {gd}: no object {i}')
                n, d = int(h[2]), None
                if body:
                    d = p.stdout.read(n + 1)
                    if len(d) != n + 1:
                        raise RuntimeError(f'cat-file in {gd}: {i} cut short')
                    d = d[:n]
                yield i, h[1].decode(), n, d
        finally:
            p.stdout.close()
            rc = p.wait()
        if rc:
            raise RuntimeError(f'cat-file in {gd} failed (exit {rc})')


def ct_tree(gd, rev):
    """The blob ids of rev's tree (submodule links and the rest left out)."""
    out = set()
    for e in ct_run(gd, 'ls-tree', '-r', '-z', '--full-tree', rev).split(b'\0'):
        m = e.split(b'\t', 1)[0].split()
        if len(m) == 3 and m[1] == b'blob':
            out.add(m[2].decode())
    return sorted(out)


def ct_ent(mo):
    """Reading 2's entity (CT_ENT, a named one with its ';'): read as html.unescape reads it when the name is known."""
    return html.unescape(mo[0]) if mo[1] in html.entities.html5 else mo[0]


def ct_text(data, v=0):
    """Reading v (0 or 2) of data's text, the rule above (W157 fix 1 item 2, fix 2 item 3, adv-3 finding 1; W162 item
    4), so that a word split by an invisible character or mark or an entity, written in fullwidth letters, or in UTF-16
    or UTF-32 with a BOM, is read as its words: 0 with every entity html.unescape knows read as its character; 2 with
    only the named ones CommonMark reads (CT_ENT: with the ';', known names; numeric ones kept as written), or
    None when that is reading 0's text. Markup is kept as text: dropping it could delete a whole passage. The camelCase
    split (reading 1) is ct_hashes'."""
    global CT_DROP
    if data[:4] in (b'\xff\xfe\x00\x00', b'\x00\x00\xfe\xff'):
        s = data.decode('utf-32', 'replace')
    elif data[:2] in (b'\xff\xfe', b'\xfe\xff'):
        s = data.decode('utf-16', 'replace')
    else:
        s = data.decode('utf-8', 'replace')
    if v == 0:
        if '&' in s:
            s = html.unescape(s)
    elif '&' not in s:
        return None
    else:
        t = CT_ENT.sub(ct_ent, s)
        if t == html.unescape(s):
            return None
        s = t
        del t
    if not s.isascii():
        if CT_DROP is None:
            CT_DROP = dict.fromkeys([*(c for c in range(sys.maxunicode + 1) if unicodedata.category(chr(c)) in ('Cf', 'Mn', 'Me')),
                                     *CT_IGN])
        s = unicodedata.normalize('NFKC', s).translate(CT_DROP)
    return s


def ct_hashes(data, rd=CT_RD):
    """(reading, its shingle hashes) for data's readings 0 to rd - 1 (the rule above), one list per chunk of text,
    duplicates kept; a reading that is not made (no camelCase step, reading 2 the same as 0) yields nothing. Reading 2
    is built only once readings 0 and 1 are freed (W162 fix 2), so the peak is that of the two before W162."""
    s = ct_text(data)
    vs = [s, CT_CAMEL.sub(' ', s) if CT_CAMEL.search(s) else None]
    del s
    b2 = hashlib.blake2b
    for v in range(rd):
        if v == 2:
            vs.append(ct_text(data, 2))
        if vs[v] is None:
            continue
        # non-ASCII left after NFKC becomes '?', a separator: it never joins the ASCII on either side
        b, vs[v] = vs[v].lower().encode('ascii', 'replace'), None
        i, n, tail = 0, len(b), []
        while i < n:
            j = CT_TOKEND.match(b, min(n, i + CT_CHUNK)).end()    # a chunk ends where a token does
            t = tail + CT_TOK.findall(b, i, j)
            yield v, [int.from_bytes(b2(b' '.join(t[k:k + CT_K]), digest_size=8).digest(), 'big') for k in range(len(t) - CT_K + 1)]
            tail = t[-(CT_K - 1):]                                  # the next chunk's shingles start with these
            i = j
        b = t = tail = None


def ct_shingles(data, rd=CT_RD):
    """The distinct shingles of data's readings 0 to rd - 1 (the corpus side: the repos' mains; a public one with
    readings 0 and 1 only, W162 fix 3)."""
    D = set()
    for _, h in ct_hashes(data, rd):
        D.update(h)
    return D


def ct_hits(data, S, rd=CT_RD):
    """(H, C) for the distinct shingles D of data's readings 0 to rd - 1, sorted by the readings that have each (a bit
    mask, bit v for reading v): H {mask: array('Q') of the hits D & S} (W162 item 1: 8 bytes a hit, where a set item
    takes about 60), C [count of D] by mask. D's whole set is never in memory (W157 fix 2 item 1: a VM-made file of
    one-letter words has one shingle per 2 bytes): the hashes go into CT_NB buckets by their top bits as array items,
    then one bucket's sets at a time; a text of CT_SMALL bytes or fewer into one bucket."""
    nb = CT_NB if len(data) > CT_SMALL else 1
    arr = [[array.array('Q') for _ in range(nb)] for _ in range(rd)]
    sh = 64 - (nb - 1).bit_length()
    for v, h in ct_hashes(data, rd):
        h.sort()
        lo = 0
        for k in range(nb):
            hi = bisect.bisect_left(h, (k + 1) << sh, lo)
            arr[v][k].extend(h[lo:hi])
            lo = hi
        del h
    H, C = {}, [0] * (1 << CT_RD)
    for k in range(nb):
        G = {}    # {mask: this bucket's shingles in exactly the readings of mask}, disjoint
        for v in range(rd):
            y = set(arr[v][k])
            arr[v][k] = None
            rest = y.difference(*G.values())
            G = {m | b << v: g for m, z in G.items() for b, g in ((1, z & y), (0, z - y)) if g}
            if rest:
                G[1 << v] = rest
            del y, rest
        for m, g in G.items():
            C[m] += len(g)
            g &= S
            if g:
                H.setdefault(m, array.array('Q')).extend(g)
        del G
    return H, C


def ct_left(H, *drop):
    """The hits of all readings in none of the sets in drop."""
    return sum(len(set(a).difference(*drop)) for a in H.values())


def ct_share(H, C, nmin, hmin, *drop):
    """(the hits of all readings, the highest private share of a reading or a union of readings that has at least nmin
    shingles and hmin hits), counting the hits in none of the sets in drop. W162 item 3: every reading and union is
    judged on its own, so capitals inside words (whose split shingles match nothing) never lower the share; the union
    of readings 0 and 1 is the share before W162, with the same nmin and hmin, so no file or message refused then passes."""
    L = [0] * (1 << CT_RD)
    for m, a in H.items():
        L[m] = len(set(a).difference(*drop)) if drop else len(a)
    best = 0.0
    for u in range(1, 1 << CT_RD):
        h, n = sum(L[m] for m in range(1 << CT_RD) if m & u), sum(C[m] for m in range(1 << CT_RD) if m & u)
        if n >= nmin and n and h >= hmin:
            best = max(best, h / n)
    return sum(L), best


def ct_corpus(path):
    """The corpus list pg_corpus wrote: '<repo> <kind> <main sha> <git dir>' per repos.conf repo, one private at least."""
    out = []
    with open(path, encoding='ascii') as f:
        for line in f:
            v = line.split()
            if len(v) != 4 or not re.fullmatch(r'[A-Za-z0-9][A-Za-z0-9._-]{0,99}', v[0]) or v[1] not in ('public', 'private') \
                    or not re.fullmatch(r'[0-9a-f]{40}|[0-9a-f]{64}', v[2]) or not v[3].startswith('/') or not os.path.isdir(v[3]):
                raise ValueError(f'a bad corpus line: {printable(line.strip())}')
            out.append(v)
    if not any(v[1] == 'private' for v in out):
        raise ValueError('no private repo in the corpus list')
    return out


def ct_build(corpus):
    """(S, X, B): private-only shingles, those of them in public messages, private-only blob ids (bytes). S also
    holds the private mains' commit messages (W157 fix 1 item 3: Saku and Tora sessions read their submodule's
    history), less every public main's files and messages. The private side with every reading, the public side with
    readings 0 and 1 only (W162 fix 3: what a public main shows the Markdown way, `&notify the team`, never takes the
    plain words out of S, so reading 2 only ever adds refusals)."""
    S, PM, X, B = set(), set(), set(), set()
    for _, kind, sha, gd in corpus:
        if kind == 'private':
            for _, _, _, d in ct_cat(gd, ct_tree(gd, sha)):
                S |= ct_shingles(d)
            for m in ct_run(gd, 'log', '--format=%B%x00', sha).split(b'\0'):
                PM |= ct_shingles(m)
            B |= {bytes.fromhex(i) for i, t, n, _ in ct_cat(gd, ct_objects(gd, sha), False) if t == 'blob' and n >= CT_MIN_BLOB}
    if not S and not B and not PM:
        raise ValueError('the private repos hold no text')
    pub = [c for c in corpus if c[1] == 'public']
    for _, _, sha, gd in pub:
        for _, _, _, d in ct_cat(gd, ct_tree(gd, sha)):
            D = ct_shingles(d, 2)
            S -= D
            PM -= D
        B -= {bytes.fromhex(i) for i in ct_objects(gd, sha)}
    for _, _, sha, gd in pub:
        for m in ct_run(gd, 'log', '--format=%B%x00', sha).split(b'\0'):
            D = ct_shingles(m, 2)
            X |= D & S
            PM -= D
    S |= PM
    return S, X, B


def ct_pack(S, X, B, idl):
    def q(s):
        a = array.array('Q', sorted(s))
        if sys.byteorder == 'little':
            a.byteswap()
        return a.tobytes()
    body = CT_MAGIC + b''.join(n.to_bytes(8, 'big') for n in (len(S), len(X), len(B), idl)) + q(S) + q(X) + b''.join(sorted(B))
    return body + hashlib.sha256(body).digest()


def ct_unpack(raw):
    """(S, X, B) from an idx file's bytes, or None when it is cut short, changed or of another layout."""
    h = len(CT_MAGIC) + 32
    if len(raw) < h + 32 or not raw.startswith(CT_MAGIC) or hashlib.sha256(raw[:-32]).digest() != raw[-32:]:
        return None
    ns, nx, nb, idl = (int.from_bytes(raw[len(CT_MAGIC) + 8 * k:len(CT_MAGIC) + 8 * k + 8], 'big') for k in range(4))
    if idl not in (20, 32) or len(raw) != h + 8 * (ns + nx) + idl * nb + 32:
        return None
    def q(o, n):
        a = array.array('Q')
        a.frombytes(raw[o:o + 8 * n])
        if sys.byteorder == 'little':
            a.byteswap()
        return set(a)
    o = h + 8 * (ns + nx)
    return q(h, ns), q(h + 8 * ns, nx), {raw[o + idl * k:o + idl * (k + 1)] for k in range(nb)}


def ct_index(corpus, cd):
    """The cached (S, X, B) for this corpus (plan D5 cache, R6): a missing, cut or unreadable idx is rebuilt; the
    newest two idx files are kept. The key changes with the rule, this file, and any repo's kind or main. A temp
    file a cut-off build left (timeout's SIGTERM skips the finally below) goes first: pg_content holds the lock."""
    for p in os.listdir(cd):
        if p.startswith('.idx-') and stat.S_ISREG(os.lstat(f'{cd}/{p}').st_mode):
            os.unlink(f'{cd}/{p}')
    with open(os.path.abspath(__file__), 'rb') as f:
        me = hashlib.sha256(f.read()).hexdigest()
    key = hashlib.sha256('\n'.join([CT_RULE, me] + sorted(f'{n} {k} {s}' for n, k, s, _ in corpus)).encode()).hexdigest()
    path, got = f'{cd}/{key}.idx', None
    try:
        st = os.lstat(path)
        if stat.S_ISREG(st.st_mode) and st.st_uid == os.geteuid():
            with open(path, 'rb') as f:
                got = ct_unpack(f.read())
    except OSError:
        got = None
    if got is None:
        got = ct_build(corpus)
        fd, tmp = tempfile.mkstemp(dir=cd, prefix='.idx-')
        try:
            with os.fdopen(fd, 'wb') as f:
                f.write(ct_pack(*got, len(bytes.fromhex(corpus[0][2]))))
            os.replace(tmp, path)
        finally:
            if os.path.exists(tmp):
                os.unlink(tmp)
    os.utime(path)
    old = sorted((p for p in os.listdir(cd) if re.fullmatch(r'[0-9a-f]{64}\.idx', p)), key=lambda p: os.lstat(f'{cd}/{p}').st_mtime, reverse=True)
    for p in old[2:]:
        if p != f'{key}.idx':
            os.unlink(f'{cd}/{p}')
    return got


def ct_query(m, excl, S, X, B):
    """The finding lines for what refs/vm/incoming adds over excl in the mirror m."""
    revs = ['refs/vm/incoming', '--not', *excl]
    blobs = [i for i, t, _, _ in ct_cat(m, ct_objects(m, *revs), False) if t == 'blob']
    exact, near, msgs = [], [], []
    # only each candidate's hits (arrays, W162 item 1) and counts are kept (fix 1 item 6: memory follows one file)
    # (fix 2 item 1: nothing of a file outlives its pass, so two large files are never in memory together)
    for i, _, n, d in ct_cat(m, blobs):
        if n >= CT_MIN_BLOB and bytes.fromhex(i) in B:
            exact.append(i)
        else:
            H, k = ct_hits(d, S)
            if sum(map(len, H.values())) >= CT_FILE_HITS:
                near.append((i, H, k))
            del H
        del d
    # a commit (fix 1 item 1): hits over the whole object, so a custom header or the author's name counts too;
    # containment over its message only, as R3 measured it
    for i, _, _, d in ct_cat(m, ct_run(m, 'rev-list', *revs).decode().split()):
        PA, _ = ct_hits(d, S)
        if ct_left(PA, X) >= min(CT_MSG_HITS, CT_MSG_MIN * CT_MSG_FRAC):
            PD, k = ct_hits(d.split(b'\n\n', 1)[1] if b'\n\n' in d else b'', S)
            msgs.append((i, PA, PD, k))
        del d, PA
    # the target's own refs/gh/* (public already), only when something is left to judge
    th, ts = set(), set()
    if excl and exact:
        th = set(ct_objects(m, *excl))
    if excl and (near or msgs):
        # each blob once; readings 0 and 1 only, as the public mains (W162 fix 3); only ts & S is ever used
        for _, _, _, d in ct_cat(m, sorted({i for r in excl for i in ct_tree(m, r)})):
            for x in ct_hits(d, S, 2)[0].values():
                ts.update(x)
            del d
    # a file's name only for a blob a finding can name, rev-list's names read one line at a time (W162 fix round 1:
    # held whole, every path's bytes three times, 200,000 objects under long nested folders passed MemoryMax)
    names, want = {}, set(exact) | {i for i, _, _ in near}
    if want:
        p = ct_git(m, 'rev-list', '--objects', *revs)
        for line in p.stdout:
            i, _, nm = line.rstrip(b'\n').partition(b' ')
            i = i.decode('ascii', 'replace')
            if nm and i in want:
                names.setdefault(i, nm.decode('utf-8', 'replace'))
        if p.wait():
            raise RuntimeError(f'git rev-list in {m} failed (exit {p.returncode})')
    label = lambda i: printable(names.get(i) or f'blob {i[:12]}')
    out = [f'{label(i)}: a copy of a file in a private repo' for i in exact if i not in th]
    for i, H, n in near:
        h, c = ct_share(H, n, 1, CT_FILE_HITS, ts)
        if c >= CT_FILE_FRAC:
            out.append(f'{label(i)}: {int(c * 100)}% of its text is in a private repo')
        elif h >= CT_FILE_H:
            out.append(f'{label(i)}: {h} runs of words from a private repo')
    for i, PA, PD, n in msgs:
        h = ct_left(PA, X, ts)
        hd, c = ct_share(PD, n, CT_MSG_MIN, 0, X, ts)
        if c >= CT_MSG_FRAC:
            out.append(f'commit {i[:12]} message: {int(c * 100)}% of its text is in a private repo')
        elif hd >= CT_MSG_HITS:
            out.append(f'commit {i[:12]} message: {hd} runs of words from a private repo')
        elif h >= CT_MSG_HITS:
            out.append(f'commit {i[:12]} headers: {h} runs of words from a private repo')
    return out


def content(clist, m, cd, excl):
    """claude-push content (push_gates step 7, as the pusher or the owner): exit 0 with no output when clean, 1 with
    one line per finding, 2 on anything else (pg_content reads exit 2, a crash or a timeout as gate-error)."""
    try:
        found = ct_query(m, excl, *ct_index(ct_corpus(clist), cd))
    except Exception as e:    # any failure is a refusal, never a pass
        print(f'claude-push content: {printable(str(e))}', file=sys.stderr)
        return 2
    for line in found:
        print(line)
    return 1 if found else 0


# --- the command line ---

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
    elif (cmd, len(args)) in (('enroll', 1), ('list', 0), ('revoke', 1), ('keys', 0)) or (cmd, args) == ('keys', ['--check']):
        if box is None:
            if os.geteuid() != 0:
                fail(2, f'{cmd} runs as root only (sudo claude-push {cmd})')
            box = Box()
        if cmd == 'enroll':
            enroll(box, args[0])
        elif cmd == 'list':
            list_keys(box)
        elif cmd == 'revoke':
            revoke(box, args[0])
        else:
            keys(box, bool(args))
    elif cmd == 'selftest' and not args:
        if box is None:
            if os.geteuid() != 0:
                fail(2, 'selftest runs as root only (sudo claude-push selftest)')
            selftest_live()
        selftest(box)
    elif cmd == 'content' and box is None and len(args) >= 3 and all(re.fullmatch(r'refs/gh/(main|target)', a) for a in args[3:]):
        sys.exit(content(args[0], args[1], args[2], args[3:]))
    elif cmd == 'serve-judge' and len(args) in (5, 6) and all(re.fullmatch(r'[1-9][0-9]{0,4}', a) for a in args[:4]) and re.fullmatch(r'0|[1-9][0-9]{0,4}', args[4]):
        try:
            j = jload(sys.stdin.buffer.read(CONF_MAX + 1))
        except ValueError:
            j = None
        pg, en, rp, host, raw = serve_judge(j, *map(int, args[:5]), args[5] if len(args) == 6 else '', raw=True)
        print(pg, en, rp or '-', host or '-', raw)
    else:
        fail(2, 'usage: claude-push [--test-root D] challenge | verify ID FILE | tick | page | enroll LABEL | list | '
                'revoke ID | keys [--check] | selftest | content LIST MIRROR CORPUS [REF..] | serve-judge HTTPS LOCAL EHTTPS ELOCAL UNPRIV [OPERATOR] '
                '(see the file head)')


if __name__ == '__main__':
    main(sys.argv[1:])
