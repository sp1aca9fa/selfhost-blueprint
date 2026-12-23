#!/usr/bin/python3 -I
# G52 part 2 (plan section 2): root in Claude's VM (claude-guard-stream.service). Reads auditd's events from
# its af_unix plugin; for each event of a g52-* key it walks /proc from the pid up to pid 1 at once (a short
# reader is gone a moment later), then sends one JSON line per event to the box over the virtio-serial port
# (never the network). A heartbeat at start and every 2 s: boot id, start time, the guest wall's hash,
# audit's enabled flag, rule count and the kernel's lost count. Every line has a sequence number, so a line
# lost on the way shows as a gap. This only reports: the box judges (claude-vm-guard).
# An event names its login user (auser, from the audit login id) and its parent's pid: the box exempts vmadmin,
# the owner's ssh from the box, only for a process in a login session's scope (a process with no login id may
# set one without privilege, so the id alone proves nothing). The chain's top process under pid 1 carries its
# unit's MainPID ('main'): an orphan left in the unit is not the unit's own process. A stop says
# whether the VM is shutting down ('bye'), so the box tells a reboot from a stream stopped by hand.
# An event or trail line the box did not read (its guard restarting) is kept, 500 at most, and sent first once
# a write goes through again, with a new sequence number and 'late' (G52 fix 1 item 7); a beat is not kept. Lines
# dropped from a full queue are told once, as 'dropped' in the next beat the box takes (G52 fix 2 item 3c).
# A beat also sends the watched folders' inodes (G52 fix 2 item 1).
# A84 run 25: auditd's af_unix plugin drops what its socket cannot take at once (a flood of 2000 ptrace events
# while this stream walked /proc per event: 269 reached it, the sign-in read after them none; its plugin queue
# showed no overflow). So a second reader follows auditd's own log (GUARD_LOG, root's, every record): a g52
# event in it that the socket has not brought within LOG_WAIT s goes out from the log, its chain walked then,
# with 'from': 'log', and the beat counts them ('missed'). An event both bring goes out once.
# Tests set GUARD_PORT (a file), GUARD_AUDIT (- reads stdin), GUARD_PROC, GUARD_PASSWD, GUARD_BEAT, GUARD_QUEUE and GUARD_HOME.
import collections, errno, hashlib, json, os, re, select, signal, socket, subprocess, sys, threading, time

PORT = os.environ.get('GUARD_PORT', '/dev/virtio-ports/org.selfhost.guard.0')
AUDIT = os.environ.get('GUARD_AUDIT', '/var/run/audispd_events')
PROC = os.environ.get('GUARD_PROC', '/proc')
BEAT = float(os.environ.get('GUARD_BEAT', '2'))
PASSWD = os.environ.get('GUARD_PASSWD', '/etc/passwd')
QUEUE = int(os.environ.get('GUARD_QUEUE', '500'))
HOME = os.environ.get('GUARD_HOME', '/home/claude')
LOG = os.environ.get('GUARD_LOG', '' if AUDIT == '-' else '/var/log/audit/audit.log')
LOG_WAIT = float(os.environ.get('GUARD_LOG_WAIT', '0.5'))
# The folders the audit rules watch by name (G52 fix 2 item 1): claude's binaries, its launcher, its settings
DIRS = ('.local/share/claude', '.local/bin', '.claude')
REC = re.compile(r'(?:node=\S+ )?type=(\w+) msg=audit\((\d+\.\d+):(\d+)\):\s*(.*)')
FIELD = re.compile(r'(\w+)=("[^"]*"|\S+)')
HEXF = {'exe', 'comm', 'name', 'key', 'cwd', 'proctitle'}
TRAIL = {'CONFIG_CHANGE', 'DAEMON_END', 'DAEMON_ABORT', 'DAEMON_ERR', 'DAEMON_CONFIG'}


def val(k, v):
    if v.startswith('"'):
        return v[1:-1]
    if k in HEXF and re.fullmatch(r'(?:[0-9A-F]{2})+', v):  # auditd's hex for odd text and joined keys
        return bytes.fromhex(v).decode('utf-8', 'replace')
    return v


def parse(line):
    m = REC.match(line.split('\x1d', 1)[0])  # the log's ENRICHED part (after GS) is auditd's reading, not the record
    if not m:
        return None
    return m[1], m[3], float(m[2]), {k: val(k, v) for k, v in FIELD.findall(m[4])}


# Variables that load other code into a process, or point Claude Code's sign-in API (CLAUDE_CODE_API_BASE_URL)
# or Remote Control's bridge (CLAUDE_BRIDGE_BASE_URL) elsewhere, which no managed setting pins (G52 fix 2 item 6):
# a session never starts with any of them, so a chain carrying one is not Claude's.
LOADERS = {'LD_PRELOAD', 'LD_AUDIT', 'LD_LIBRARY_PATH', 'BUN_BE_BUN', 'BUN_OPTIONS', 'BUN_INSPECT', 'BUN_INSPECT_CONNECT_TO',
           'NODE_OPTIONS', 'CLAUDE_CODE_API_BASE_URL', 'CLAUDE_BRIDGE_BASE_URL'}


def proc(pid):
    try:
        with open(f'{PROC}/{pid}/stat') as f:
            ppid = int(f.read().rsplit(')', 1)[1].split()[1])
        try:
            exe = os.readlink(f'{PROC}/{pid}/exe')
        except OSError:
            exe = None  # a kernel thread
        with open(f'{PROC}/{pid}/status') as f:
            uid = next(int(l.split()[1]) for l in f if l.startswith('Uid:'))
        with open(f'{PROC}/{pid}/cgroup') as f:
            cg = f.read().strip()
        # the unit's name only for a system unit (made by root); a cgroup a user made under their own
        # manager could take any name, so its full path is sent and no unit rule matches it
        # A84 run 20: a template's instances sit in the slice systemd makes for it (claude-rc@saku.service in
        # system.slice/system-claude\x2drc.slice), also root's: the slice must name the unit's own template
        m = re.fullmatch(r'0::/(?:system\.slice/(?:system-([^/\s]+)\.slice/)?)?([^/\s]+)', cg)  # a system unit, or init.scope
        if m and m[1] is not None and not m[2].startswith(m[1].replace('\\x2d', '-') + '@'):
            m = None
        unit = m[2] if m else cg
        out = {'pid': pid, 'ppid': ppid, 'exe': exe, 'uid': uid, 'unit': unit}
        try:  # the environment it was started with: a variable that loads other code into it (never in a session)
            with open(f'{PROC}/{pid}/environ', 'rb') as f:
                env = sorted({v.split(b'=', 1)[0].decode('utf-8', 'replace') for v in f.read().split(b'\0') if v} & LOADERS)
            if env:
                out['env'] = env
        except OSError:
            pass
        return out
    except (OSError, ValueError, IndexError, StopIteration):
        return None


HZ = os.sysconf('SC_CLK_TCK')
MAIN = {}  # unit -> (its MainPID, the boot clock just before systemctl gave it)


def born(pid):
    """When the process started, in s on the boot clock (/proc/<pid>/stat field 22, in clock ticks since boot);
    None when it cannot be read."""
    try:
        with open(f'{PROC}/{pid}/stat') as f:
            t = f.read().rsplit(')', 1)[1].split()[19]
        return int(t) / HZ if t.isdigit() else None
    except (OSError, IndexError):
        return None


def main_pid(unit, pid):
    """The unit's MainPID for a chain's top process (G52 fix 2 item 3a). A cached answer serves only a process
    that already ran when it was asked (its start, 2 ticks of rounding aside, before the ask): the main then,
    for as long as it lives; another (an orphan left in the unit), for 1 s, after which it is asked again. So
    a flood of an orphan's events asks systemctl once a second, not once an event, and a main started after the
    answer (the unit restarted, its old main gone) is always asked about afresh. An ask that fails is not kept."""
    c, b = MAIN.get(unit), born(pid)
    now = time.clock_gettime(time.CLOCK_BOOTTIME)
    if c and b is not None and b + 2 / HZ < c[1] and (pid == c[0] or now - c[1] < 1):
        return c[0]
    m = run(time.monotonic() + 6, 'systemctl', 'show', '-p', 'MainPID', '--value', unit)
    if m in (None, 'error'):
        return None
    m = m.strip()
    MAIN[unit] = (int(m) if m.isdigit() else None, now)
    return MAIN[unit][0]


MODOK = re.compile(r'[A-Za-z0-9_.:,*-]{1,64}')


def modok(n):
    """A module name fit for the alert text, else None: a session can put any text in modprobe's arguments."""
    return n if isinstance(n, str) and MODOK.fullmatch(n) else None


def modargs(a):
    """The module names in a modprobe's arguments: after `--`, else the words that are neither options nor an
    option's value; one name, or with -a/--all every name (joined by `,`). Parameters (x=y) are left out."""
    if '--' in a:
        w, many = a[a.index('--') + 1:], '-a' in a[:a.index('--')] or '--all' in a[:a.index('--')]
    else:
        w, skip, many = [], False, False
        for x in a[1:]:
            if skip:
                skip = False
            elif x in ('-o', '-d', '-C', '-S', '--name', '--dirname', '--config', '--set-version'):
                skip = True
            elif x in ('-a', '--all'):
                many = True
            elif not x.startswith('-'):
                w.append(x)
    w = [x for x in w if '=' not in x] if many else w[:1]
    n = [modok(x) for x in w[:8]]
    return modok(','.join(n)) if n and all(n) else None


def modset(e, rank, m):
    """W113: the event's module name from the best source seen: 3 the kernel's KERN_MODULE record, 2 the
    event's own PROCTITLE (the process's arguments at the call, so a refused load the kernel asked for is
    named too), 1 /proc/<pid>/cmdline read when the event came (may be a reused pid's)."""
    if m and rank > e.get('_rank', 0):
        e['module'], e['_rank'] = m, rank


def modtitle(v):
    """The module from a PROCTITLE (the kernel keeps its first 128 bytes): none when the title may be cut."""
    return modargs([x for x in v.split('\0') if x]) if v and len(v.encode()) < 128 else None


def modname(pid):
    """W113: the module a modprobe was asked for (the kernel's own request runs `modprobe -q -- <name>`), read
    while it still runs; None once gone or unreadable. Only text for the alert: nothing is judged on it."""
    try:
        with open(f'{PROC}/{pid}/cmdline', 'rb') as f:
            a = [x.decode('utf-8', 'replace') for x in f.read(4096).split(b'\0') if x]
    except OSError:
        return None
    return modargs(a)


def chain(pid, ppid=None):
    """The process and its parents up to pid 1. One gone before it was read: then its parent as the audit
    record names it (ppid), whose cgroup it was born in."""
    out = []
    while pid > 0 and len(out) < 64:
        p = proc(pid)
        if p is None:
            out.append({'pid': pid, 'gone': True})
            if len(out) == 1 and ppid:
                out += chain(ppid)
            break
        out.append(p)
        pid = 0 if pid == 1 else p['ppid']
    top = out[-2] if len(out) > 1 and out[-1].get('pid') == 1 and not out[-1].get('gone') else None
    if top and not top.get('gone') and '/' not in top['unit']:  # a system unit's own process, or an orphan in it
        top['main'] = main_pid(top['unit'], top['pid'])
    return out


class Out:
    def __init__(self):
        self.lock, self.fd, self.seq, self.lost, self.queue = threading.Lock(), None, 0, 0, collections.deque()
        self.down = False  # the last write did not go through
        self.dropped = 0  # event lines dropped from the full queue since the last beat the port took

    def write(self, obj):
        """One line with the next sequence number; False when it did not go through (the seq stays used, so a
        reader that missed it sees the gap). It waits up to 2 s for the port, except after a write that did not
        go through: then not at all until one does (G52 fix 2 item 5), so a guard that is down costs one wait,
        not 2 s per send, and the reader thread keeps up with the events. Once part of a line is written, the
        rest gets the 2 s, so a line is not cut short for want of a wait."""
        self.seq += 1
        obj['seq'] = self.seq
        b = (json.dumps(obj, separators=(',', ':')) + '\n').encode()
        try:
            if self.fd is None:
                self.fd = os.open(PORT, os.O_WRONLY | os.O_NONBLOCK | os.O_NOCTTY | os.O_APPEND)
            end, wait = time.monotonic() + 2, 0 if self.down else None
            while b:
                if not select.select([], [self.fd], [], wait if wait is not None else max(0, end - time.monotonic()))[1]:
                    raise TimeoutError
                b, wait = b[os.write(self.fd, b):], None
            self.down = False
            return True
        except (OSError, TimeoutError):
            if self.fd is not None:
                os.close(self.fd)
            self.fd, self.down = None, True
            return False

    def send(self, obj):
        with self.lock:
            # fix 1 item 7: the kept lines first, oldest first; while one still fails, this one is not tried
            while self.queue and self.write(self.queue[0]):
                self.queue.popleft()
            if not self.queue:
                if obj.get('t') == 'beat':
                    obj['dropped'] = self.dropped
                if self.write(obj):
                    if obj.get('t') == 'beat':
                        self.dropped = 0  # told once (G52 fix 2 item 3c): the box trips on it
                    return
            if obj.get('t') in ('event', 'audit'):  # kept for the next write that goes through
                obj['late'] = True
                if len(self.queue) >= QUEUE:  # full: the oldest is dropped, counted apart from lost beats
                    self.queue.popleft()
                    self.dropped += 1
                self.queue.append(obj)
            else:  # the box not reading: the line is lost, the next seq shows the gap
                self.lost += 1


def user(uid):
    if not uid or not uid.isdigit() or uid == '4294967295':
        return None
    try:
        with open(PASSWD) as f:
            return next((l.split(':')[0] for l in f if l.split(':')[2:3] == [uid]), None)
    except OSError:
        return None


def run(end, *cmd):
    """A beat's command, tried twice (fix 1 item 10), 3 s each and all by `end`: its output; None when it ran
    and failed both times (what it lists is not there: the box trips on a wall gone); 'error' when it could not
    run in time (a timeout, ENOMEM at fork): the box alerts, and trips only after 5 min of them."""
    r = 'error'
    for _ in range(2):
        left = min(3, end - time.monotonic())
        if left <= 0:
            break
        try:
            p = subprocess.run(cmd, capture_output=True, text=True, timeout=left)
            if p.returncode == 0:
                return p.stdout
            r = None
        except (OSError, subprocess.TimeoutExpired):
            r = 'error'
    return r


def dirs():
    """Each watched folder's [device, inode], following links as a path is followed, or None when it is not
    there (gone, a link to nothing, a file in its path); 'error' when one cannot be read for another reason.
    An audit watch follows a folder, not its name: a folder renamed and another put in its place leaves the
    watch on the old one, so the box compares these with its baseline (G52 fix 2 item 1)."""
    out = {}
    for d in DIRS:
        try:
            s = os.stat(f'{HOME}/{d}')
            out[d] = [s.st_dev, s.st_ino]
        except OSError as e:
            if e.errno not in (errno.ENOENT, errno.ENOTDIR, errno.ELOOP):
                return 'error'
            out[d] = None
    return out


def beat(out, boot, start, ev=None):
    end = time.monotonic() + 9  # a beat well within the box's 15 s of silence
    wall, st, rules = run(end, 'nft', 'list', 'table', 'inet', 'claude_guest_wall'), run(end, 'auditctl', '-s'), run(end, 'auditctl', '-l')
    num = lambda k: 'error' if st == 'error' else int(m[1]) if st and (m := re.search(rf'^{k} (\d+)$', st, re.M)) else None
    out.send({'t': 'beat', 'time': time.time(), 'boot': boot, 'start': start,
              'wall': wall if wall == 'error' else hashlib.sha256(wall.encode()).hexdigest() if wall else None,
              'audit': num('enabled'), 'klost': num('lost'),
              'rules': rules if rules in (None, 'error') else len([l for l in rules.splitlines() if l.startswith('-')]),
              'dirs': dirs(), 'lost': out.lost, 'missed': ev.missed if ev else None, 'log': ev.log if ev else None})


class Events:
    """Gathers one audit event's records (SYSCALL, then PATH and the rest, then EOE) into one line."""

    def __init__(self, out):
        self.out, self.pending, self.lock = out, {}, threading.Lock()
        self.sent = collections.OrderedDict()  # g52 serials taken from either reader (the socket, the log), 2 min
        self.missed = 0  # g52 events the socket never brought, sent from the log

    def take(self, serial):
        """True the first time a g52 event's serial is seen (by either reader)."""
        now = time.monotonic()
        while self.sent and now - next(iter(self.sent.values())) > 120:
            self.sent.popitem(last=False)
        if serial in self.sent:
            return False
        self.sent[serial] = now
        return True

    def record(self, line):
        r = parse(line)
        if not r:
            return
        rtype, serial, ts, f = r
        with self.lock:
            if rtype == 'SYSCALL':
                keys = [k for k in f.get('key', '').split('\x01') if k.startswith('g52-')]
                if keys and self.take(serial):
                    pid = int(f['pid']) if f.get('pid', '').isdigit() else 0
                    ppid = int(f['ppid']) if f.get('ppid', '').isdigit() else None
                    self.pending[serial] = {'t': 'event', 'time': ts, 'serial': serial, 'keys': keys,
                                            'syscall': f.get('syscall'), 'success': f.get('success'), 'pid': pid, 'ppid': ppid,
                                            'auid': f.get('auid'), 'auser': user(f.get('auid')), 'uid': f.get('uid'), 'euid': f.get('euid'), 'fsuid': f.get('fsuid'), 'exe': f.get('exe'),
                                            'comm': f.get('comm'), 'paths': [], 'chain': chain(pid, ppid), 'seen': time.monotonic()}
                    if 'g52-mod' in keys:
                        modset(self.pending[serial], 1, modname(pid))
            elif rtype == 'PATH' and serial in self.pending:
                self.pending[serial]['paths'].append(f.get('name'))
            elif rtype == 'KERN_MODULE' and serial in self.pending:
                modset(self.pending[serial], 3, modok(f.get('name')))  # W113: a load that went through names it
            elif rtype == 'PROCTITLE' and serial in self.pending and 'g52-mod' in self.pending[serial]['keys']:
                modset(self.pending[serial], 2, modtitle(f.get('proctitle')))
            elif rtype == 'EOE' and serial in self.pending:
                self.flush(serial)
            elif rtype in TRAIL:
                self.out.send({'t': 'audit', 'type': rtype, 'time': ts, 'auser': user(f.get('auid')), 'fields': f})

    def flush(self, serial):
        e = self.pending.pop(serial)
        del e['seen']
        e.pop('_rank', None)
        self.out.send(e)

    def from_log(self, pending):
        """The log reader's g52 events held LOG_WAIT s: those the socket has not brought go out now."""
        now = time.monotonic()
        for serial in [s for s, e in pending.items() if now - e['seen'] >= LOG_WAIT]:
            e = pending.pop(serial)
            with self.lock:
                if not self.take(serial):
                    continue
                self.missed += 1
            del e['seen']
            e.pop('_rank', None)
            e['chain'], e['from'] = chain(e['pid'], e['ppid']), 'log'
            self.out.send(e)

    def stale(self, age=1.0):  # an event whose EOE never came goes out anyway
        with self.lock:
            for s in [s for s, e in self.pending.items() if time.monotonic() - e['seen'] > age]:
                self.flush(s)

def log_reader(ev):
    """Follows auditd's log from its end; a rotation (the path names another file) is read to its end first."""
    pending, f, ino, buf = {}, None, None, b''
    while True:
        try:
            if f is None:
                f = open(LOG, 'rb')
                ino = os.fstat(f.fileno()).st_ino
                if ev.log is None:
                    f.seek(0, os.SEEK_END)  # the first open: from now on
                ev.log = 'ok'
            d = f.read(1 << 20)
            if not d:
                if os.stat(LOG).st_ino != ino:
                    f.close()
                    f, buf = None, b''
                    continue
                time.sleep(0.1)
            buf += d
            *lines, buf = buf.split(b'\n')
            for l in lines:
                r = parse(l.decode('utf-8', 'replace'))
                if not r:
                    continue
                rtype, serial, ts, fl = r
                if rtype == 'SYSCALL':
                    keys = [k for k in fl.get('key', '').split('\x01') if k.startswith('g52-')]
                    if keys and serial not in ev.sent:
                        pid = int(fl['pid']) if fl.get('pid', '').isdigit() else 0
                        ppid = int(fl['ppid']) if fl.get('ppid', '').isdigit() else None
                        pending[serial] = {'t': 'event', 'time': ts, 'serial': serial, 'keys': keys,
                                           'syscall': fl.get('syscall'), 'success': fl.get('success'), 'pid': pid, 'ppid': ppid,
                                           'auid': fl.get('auid'), 'auser': user(fl.get('auid')), 'uid': fl.get('uid'), 'euid': fl.get('euid'), 'fsuid': fl.get('fsuid'),
                                           'exe': fl.get('exe'), 'comm': fl.get('comm'), 'paths': [], 'seen': time.monotonic()}
                elif rtype == 'PATH' and serial in pending:
                    pending[serial]['paths'].append(fl.get('name'))
                elif rtype == 'KERN_MODULE' and serial in pending:
                    modset(pending[serial], 3, modok(fl.get('name')))
                elif rtype == 'PROCTITLE' and serial in pending and 'g52-mod' in pending[serial]['keys']:
                    modset(pending[serial], 2, modtitle(fl.get('proctitle')))
            ev.from_log(pending)
        except OSError as e:
            if f is not None:
                f.close()
            f, ev.log = None, f'{type(e).__name__}: {e.strerror}'
            time.sleep(1)



def main():
    with open(f'{PROC}/sys/kernel/random/boot_id') as f:
        boot = f.read().strip()
    start, out = time.time(), Out()
    ev = Events(out)
    ev.log = None if LOG else 'off'
    beat(out, boot, start, ev)
    if LOG:
        threading.Thread(target=log_reader, args=(ev,), daemon=True).start()

    def beats():
        while True:
            time.sleep(BEAT)
            ev.stale()
            beat(out, boot, start, ev)

    threading.Thread(target=beats, daemon=True).start()

    def bye_send():
        try:  # it exits non-zero in every state but running, so its text is read whatever the code
            st = subprocess.run(['systemctl', 'is-system-running'], capture_output=True, text=True, timeout=5).stdout.strip()
        except (OSError, subprocess.TimeoutExpired):
            st = None
        out.send({'t': 'bye', 'stopping': st == 'stopping', 'state': st})
        os._exit(0)

    def bye(*_):  # in a thread: the handler runs in the main thread, which may hold out's lock mid-send
        threading.Thread(target=bye_send, daemon=True).start()

    signal.signal(signal.SIGTERM, bye)
    if AUDIT == '-':
        src = sys.stdin.buffer
        read = lambda: src.readline()
    else:
        s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        for _ in range(30):  # auditd makes the socket as it starts
            try:
                s.connect(AUDIT)
                break
            except OSError:
                time.sleep(1)
        else:
            out.send({'t': 'audit-lost', 'why': f'cannot connect to {AUDIT}'})
            sys.exit(1)
        read = lambda: s.recv(65536)
    buf = b''
    while d := read():
        buf += d
        *lines, buf = buf.split(b'\n')
        for l in lines:
            ev.record(l.decode('utf-8', 'replace'))
    ev.stale(0)
    out.send({'t': 'audit-lost', 'why': 'the audit socket closed'})
    sys.exit(1)


if __name__ == '__main__':
    main()
