#!/usr/bin/python3 -I
# G52 parts 3 and 4 (plan sections 3 and 4): the box's guard over Claude's VM. Root, started by
# claude-vm-guard.sh (`run`), which checks the conf and passes it in the environment. It reads the VM's
# guard stream (virtio-serial, no network), the fence's drop counter, dnsmasq's queries and the kernel's
# drop lines and the VM's new connections, writes them all to its record, and judges each with judge(),
# a pure function: a tripwire pulls the VM's plug (virsh destroy, then a state file the qemu hook honors)
# and alerts; a weak sign alerts at most once an hour per kind.
#   run               the daemon (claude-vm-guard.service)
#   replay [--act]    events as JSON lines on stdin, judge()'s actions as JSON lines on stdout (tests; a
#                     record replayed); --act also carries them out
#   trip-kind <file>, trip-why <file>, beat-after <epoch>   for claude-vm-guard.sh start-vm and claude-vm-common.sh
#   incident-copy, incident-folder, vm-copy, incident   W114: a trip's evidence (docs/claude-vm.md section 6)
import copy, datetime, fcntl, gzip, json, os, re, shutil, signal, socket, subprocess, sys, tempfile, threading, time
import xml.etree.ElementTree as ET

E = os.environ.get
VM_NAME, VM_IP, ACT = E('VM_NAME', 'claude-vm'), E('VM_IP', ''), E('GUARD_ACT', 'stop')
ALLOW = (E('ALLOW_DOMAINS') or '').split()
RUN, STATE, LOGDIR = E('GUARD_RUN', '/run/selfhost-box'), E('GUARD_STATE', '/var/lib/selfhost-box'), E('GUARD_LOG', '/var/log/claude-vm-guard')
TRIPPED, ARMED = f'{STATE}/claude-vm-guard.tripped', f'{STATE}/claude-vm-guard.armed'
WEBCLOSED = f'{STATE}/claude-vm-web-closed'  # with SIGNIN_PROXY=on: the VM holds only fake sign-ins (claude-vm-common.sh)
EXPECT = f'{STATE}/claude-vm-guard.expect'  # the wall, rules and folders every VM restart must keep (kept across guard restarts)
MAINT, DRILL, STARTED = f'{RUN}/claude-vm-guard.maint', f'{RUN}/claude-vm-guard.drill', f'{RUN}/claude-vm.started'
TEST = f'{RUN}/claude-vm-guard.test'  # verify's real trip (its own sign-in read; judge clears it for the VM's other lines): a log line, no alert
# W113: claude-vm wall-check's mark, holding the box's tailnet name its probe looks up on purpose (refused)
PROBE, PROBE_MAX = f'{RUN}/claude-vm-guard.probe', 600
ALERT = E('GUARD_ALERT', '/usr/local/sbin/claude-vm-guard')  # `<it> alert <key|-|+> <text>`
PORT = 'org.selfhost.guard.0'
STREAM_TYPES = ('beat', 'event', 'audit', 'audit-lost', 'bye')  # the VM's lines; tick, dns, drop, conn, reader are the box's
VIRSH = ['virsh', '-c', 'qemu:///system']

ERR_MAX = 300                       # beats that say 'error' in a row, then a trip (fix 1 item 10)
GRACE, SILENCE = 180, 15            # after a VM start or an announced shutdown; missed beats (every 2 s)
# Fix 1 item 12: vm_drops counts packets, and a refused connection sends its SYN about 7 times (Linux's
# tcp_syn_retries 6, plus the first), so the thresholds are 20 and 3 connections in packets.
SYN_TRIES = 7
TRIP_DROPS, TRIP_WIN = 140, 300     # fence drops (packets) that trip, in 5 min
WEAK_DROPS, WEAK_WIN = 21, 600      # that alert, in 10 min
EVERY, NAMES_EVERY = 3600, 86400    # one alert per kind an hour; refused names once a day
NAMES_MAX = 100                     # refused names kept for that alert (the rest only counted)
MAINT_MAX, DRILL_MAX = 1800, 120     # marks older than these count as none (the test mark: DRILL_MAX)

VERSIONS = '/home/claude/.local/share/claude/versions/'
SYSTEMD, TMUX = '/usr/lib/systemd/systemd', '/usr/bin/tmux'
# The session units, and verify's transient ones (claude-vm verify's vm-verify: real sessions, root-made)
UNIT = re.compile(r'claude-(rc|tmux|term)@[A-Za-z0-9._-]+\.service|claude-vm-verify-[0-9a-f]{8}-[a-z]+\.service')
TMUX_UNIT = re.compile(r'claude-(tmux|term)@[A-Za-z0-9._-]+\.service|claude-vm-verify-[0-9a-f]{8}-status\.service')
ADMIN = 'vmadmin'
SESSION = re.compile(r'0::/user\.slice/user-\d+\.slice/session-\d+\.scope')  # a login's scope: root makes it
# verify's drill units (root-made, in system.slice): under the drill mark only their events are drills
DRILL_UNIT = re.compile(r'claude-vm-drill-[0-9a-f]{8}\.service')


# --- the rules (no I/O) ---

def claude_chain(chain):
    """Every process up to pid 1 is Claude Code in a session unit (in token mode tmux's server may be the
    top), under one non-root uid; pid 1 is systemd; the top is its unit's MainPID (an orphan left in the unit,
    a double fork's child, is not). A process gone before its chain was read fails."""
    if not chain or any(p.get('gone') for p in chain):
        return False
    *procs, init = chain
    if not procs or init.get('pid') != 1 or init.get('exe') != SYSTEMD:
        return False
    uid = procs[0].get('uid')
    for i, p in enumerate(procs):
        unit, exe = p.get('unit') or '', p.get('exe') or ''
        if not UNIT.fullmatch(unit) or p.get('uid') != uid or uid in (0, None) or p.get('env'):
            return False  # 'env': started with a variable that loads other code (LD_PRELOAD, BUN_BE_BUN...)
        top = i == len(procs) - 1
        if not (exe.startswith(VERSIONS) or (top and exe == TMUX and TMUX_UNIT.fullmatch(unit) and p.get('ppid') == 1)):
            return False
        if top and (p.get('main') is None or p.get('main') != p.get('pid')):
            return False
    return True


def admin_event(e):
    """vmadmin's own command: its login id names vmadmin and its process sits in a login session's scope (made by
    root: no unit's process can move into one). A process with no login id may set one without privilege, so the
    id alone proves nothing. A process gone before its chain was read: its parent as the audit record names it
    (a child is born in its parent's cgroup). One read while exiting (its exe unreadable, a zombie) likewise: the
    install's own write of the managed settings tripped that way (2026-12-08)."""
    if e.get('auser') != ADMIN:
        return False
    c = [p for p in e.get('chain') or [] if isinstance(p, dict)]
    if c and same_proc(e):
        p = c[0]
    elif len(c) > 1 and (c[0].get('gone') or c[0].get('exe') is None) and c[0].get('pid') == e.get('pid') and e.get('ppid') and c[1].get('pid') == e.get('ppid') and not c[1].get('gone'):
        p = c[1]
    else:
        return False
    return bool(SESSION.fullmatch(str(p.get('unit') or '')))


def admin_cred(e, st, now):
    """fix 1 item 5: in vmadmin's session the sign-in is read by root (sudo's tools, the installer), by vmadmin, or
    by Claude Code itself run as claude (`claude auth status`, signin, rc-first). Any other uid there (a shell run
    as claude by sudo -u) is not vmadmin's act. G52 fix 2 item 2: Claude Code's binary counts only as the process
    read at the event (not gone, the same pid, exe and uid) started with no variable that loads other code
    (BUN_BE_BUN=1 makes it a plain JavaScript runtime that would run anything, say from a git filter in a sync).
    A84: one that passed so and then reads again while exiting (its exe already unreadable, 2026-12-09 trip of
    `claude auth status` in the load test) still counts, for CLEARED_FOR s: the same pid, parent, binary and uid
    as the process cleared alive (a zombie keeps its pid, so no other process holds it meanwhile). W115
    (2026-12-10 trip of the hourly `claude auth status`): its last reads, still in flight, reached the guard after
    it was reaped (chain: gone); they count likewise when its parent as the record names it is still there."""
    u = str(e.get('uid') or '')
    if u.isdigit() and u in ('0', str(e.get('auid') or '')):
        return True
    c = e.get('chain') or []
    if not str(e.get('exe') or '').startswith(VERSIONS) or not c or not isinstance(c[0], dict) or c[0].get('env'):
        return False
    key = f'{e.get("pid")} {e.get("ppid")} {e.get("exe")} {e.get("uid")}'
    cl = st.setdefault('cleared', {})
    for k in [k for k, t in cl.items() if now - t > CLEARED_FOR]:
        del cl[k]
    if same_proc(e):
        cl[key] = now
        return True
    if c[0].get('pid') != e.get('pid') or key not in cl:
        return False
    if c[0].get('gone'):  # reaped: its parent, alive, is the one the record names
        return len(c) > 1 and isinstance(c[1], dict) and not c[1].get('gone') and c[1].get('pid') == e.get('ppid')
    return c[0].get('exe') is None


CLEARED_FOR = 60


# G52 fix 2 item 2: what vmadmin's session may do as another user without a trip. Root's installers write the
# guard's files (g52-guard); memory reads and modules are only alerted anyway. Claude's binaries and what it runs
# at its start (g52-bin, g52-run) only under the maintenance mark (install's guest setup runs Claude Code's
# installer) or as admin_cred allows: a git filter planted in a checkout runs as claude in `claude-vm sync`.
ADMIN_SKIP = {'g52-guard', 'g52-mem', 'g52-mod'}


def same_proc(e):
    """The chain's first process is the one the audit record names (its pid, exe and uid at the read): a pid
    freed and taken again by a Claude Code process before the chain was read does not pass as it."""
    c = e.get('chain') or []
    if not c or not isinstance(c[0], dict):
        return False
    bare = lambda x: str(x or '').removesuffix(' (deleted)')  # the updater may replace the binary meanwhile
    return (c[0].get('pid') == e.get('pid') and bare(c[0].get('exe')) == bare(e.get('exe')) and c[0].get('exe') is not None
            and str(c[0].get('uid')) == str(e.get('uid')))


def systemd_env(e):
    """systemd itself reading token.env (EnvironmentFile= of claude-tmux@, or verify's transient units)."""
    c = e.get('chain') or []
    return len(c) == 1 and c[0].get('pid') == 1 and c[0].get('exe') == SYSTEMD and all(p.startswith('/etc/claude-vm/token.env') for p in e.get('paths') or ['-'])


def write_refused(e):
    """True when a write to a guard file changed nothing: the kernel says no, and the caller had no root rights. The
    watched folders are root's, so the plain permissions refuse such a caller before anything is made or emptied. A
    refused call by root, or one with a field missing (an older stream), counts as done: some calls fail half way."""
    return e.get('success') == 'no' and all(re.fullmatch(r'[1-9]\d{0,9}', str(e.get(k))) for k in ('euid', 'fsuid'))


def dpkg_chain(e):
    """A package upgrade by unattended-upgrades (dpkg in its unit's chain)."""
    c = e.get('chain') or []
    return any(p.get('exe') == '/usr/bin/dpkg' for p in c) and any(p.get('unit') in ('unattended-upgrades.service', 'apt-daily-upgrade.service') for p in c)


def allowed_name(n):
    n = n.rstrip('.').lower()
    return any(n == d or n.endswith('.' + d) for d in ALLOW)


def new_state():
    return {'base': None, 'expect': None, 'seq': None, 'last': None, 'since': None, 'bye': None, 'drops': [], 'sent': {}, 'names': [], 'tripped': False, 'silent': False, 'cleared': {}}


ALERT_TRIP_EVERY = 86400  # GUARD_ACT=alert: each kind of trip alerts once a day (fix 1 item 15)


def trip_kind(why):
    """A trip's reason without its details: the text before ' by ', ' (' or ': ', its numbers as '#'
    ('the sign-in read by X', '# packets refused', "the VM's own wall changed (wall a -> b)")."""
    return re.sub(r'\d+', '#', re.split(r' by | \(|: ', why, maxsplit=1)[0])


def alert_due(st, why, ev):
    """In alert mode the VM keeps running, so no latch (plan review 11): a trip alerts once a day per kind
    (fix 1 item 15), or a wall left changed would alert every beat. Any other mode, a drill and the test trip:
    always due (the latch, or only a record)."""
    if ACT != 'alert' or ev.get('drill') or ev.get('test'):
        return True
    k, mono = 'trip:' + trip_kind(why), ev.get('mono', ev['now'])
    if mono - st['sent'].get(k, -1e12) < ALERT_TRIP_EVERY:
        return False
    st['sent'][k] = mono
    return True


def trip_acts(st, ev, why, own=False, silent=False):
    """W195: one trip until `claude-vm-guard reset`, but a trip for silence (st['silent']) stays open to a worse
    one: the first that is not silence becomes ('regrade', why, own), so a line still buffered when the VM was
    stopped is never lost behind a trip that `claude-vm start` clears. Nothing under a drill or test mark
    (judge clears the marks for what they do not cover)."""
    if st['tripped'] and st['silent'] and not (silent or ev.get('drill') or ev.get('test')):
        st['silent'] = False
        return [('regrade', why, own)]
    if st['tripped'] or not alert_due(st, why, ev):
        return []
    st['tripped'] = not ev.get('drill', False) and ACT != 'alert'
    st['silent'] = silent and st['tripped'] and not ev.get('test')
    return [('trip', why, own) + (('silence',) if silent else ())]


def _dir(v):
    return f'{vs(v[0])}:{vs(v[1])}' if isinstance(v, list) and len(v) == 2 else 'gone' if v is None else vs(repr(v))


def dirs_moved(old, new, across=False):
    """G52 fix 2 item 1: the watched folders (claude's binaries, its launcher, its settings) whose (device,
    inode) changed since `old`, as text; None when none did. An audit watch follows a folder, not its name,
    so a folder renamed and another put in its place leaves the watch on the old one: the beat's inodes show
    it. Across a restart of the VM only the inode counts (a device number can change with the kernel). An
    unknown baseline (None: a stream before this check) compares nothing."""
    if old is None or old == new:
        return None
    if not isinstance(old, dict) or not isinstance(new, dict):
        return f'{vs(repr(old))} -> {vs(repr(new))}'
    key = (lambda v: v[1] if isinstance(v, list) and len(v) == 2 else v) if across else (lambda v: v)
    ch = [f'{vs(d)}: {_dir(old.get(d))} -> {_dir(new.get(d))}' for d in sorted(set(old) | set(new)) if key(old.get(d)) != key(new.get(d))]
    return ', '.join(ch) or None


def judge(st, ev):
    """One event in, the actions out: ('trip', why, own), ('alert', kind, text), ('arm',). own: a trip for the
    VM's own act (a read, a write or a change the VM made), after which its disk is not trusted (reset
    --rebuild); not for silence, the fence or a fault of the stream or the guard (G52 hole 10). A trip for
    silence has a 4th item 'silence'; ('regrade', why, own): trip_acts. ev['now'] is its time
    (ev['mono'] its monotonic one, for silence),
    ev['maint'] and ev['drill'] the marks; a tick also has 'state' (virsh domstate), 'started' (the VM's
    start) and 'drops' (the vm_drops counter), and 'armed'."""
    now, maint, out = ev['now'], ev.get('maint', False), []
    mono = ev.get('mono', now)  # durations (silence, a bye, alert spacing, the fence's windows): no step moves it
    if st['since'] is None:
        st['since'] = mono  # silence counts from the guard's start at the earliest

    def trip(why, own=False, silent=False):  # one trip until `claude-vm-guard reset` (a drill's trips are only recorded)
        out.extend(trip_acts(st, ev, why, own, silent))

    def weak(kind, text, every=EVERY):  # under verify's drill or test mark only recorded: no hour held, none heeded
        if ev.get('drill') or ev.get('test'):  # A84: a real alert's hour (a drill's process past its mark) hid the next drill's
            out.append(('alert', kind, text))
        elif maint:  # W113: install's or verify's own (a flood, a reload, a probe): a log line, no check down, no hour held
            out.append(('log', kind, text))
        elif mono - st['sent'].get(kind, -1e12) >= every:
            st['sent'][kind] = mono
            out.append(('alert', kind, text))

    t = ev.get('t')
    if (ev.get('drill') or ev.get('test')) and t == 'event' and not any(
            isinstance(p, dict) and DRILL_UNIT.fullmatch(str(p.get('unit') or '')) for p in ev.get('chain') or []):
        ev['drill'] = ev['test'] = False  # another process during a drill (it can see the drill's unit): for real
    if ev.get('test') and t in STREAM_TYPES and t != 'event':
        ev['test'] = False  # W195: the test mark covers verify's own read, no other line of the VM (a beat, an audit record)
    if t == 'tick':
        running = ev.get('state') in ('running', None)  # an unknown state counts as running
        if not running:  # the next start is the host's own: a new baseline, a new stream
            st['seq'] = st['last'] = st['base'] = st['bye'] = None
            st['since'] = mono
        # a trip the disk could not keep latches only here: a VM started since (the hook saw no trip) stops again
        if st['tripped'] and running and ev.get('kept') is False and mono - st['sent'].get('unkept', -1e12) >= 60:
            st['sent']['unkept'], st['silent'] = mono, False
            out.append(('trip', 'the VM runs after a trip the guard could not keep on disk: stopped again'))
        # fix 1 item 16: the start's age is read off the wall clock once, when the guard first sees that start,
        # and timed on the monotonic one after (a clock stepped back never holds the silence check off); a
        # start stamped in the future counts from the moment it was seen
        started = ev.get('started') or 0
        if started != st.get('started'):
            st['started'], st['started_mono'] = started, mono - max(0, now - started)
        quiet = mono - (st['last'] or st['since'])
        if st['base'] and ev.get('armed') is False and mono - st['sent'].get('arm', -1e12) >= 60:
            st['sent']['arm'] = mono  # fix 1 item 17: the armed file's write failed: tried again, once a minute
            out.append(('arm',))
        if running and ev.get('armed') and not maint and mono - st['started_mono'] > GRACE and quiet > SILENCE:
            if st['bye'] is None or mono - st['bye'] > GRACE:
                trip(f'no word from the VM for {int(quiet)} s (the guard stream stopped)', silent=True)
        d = ev.get('drops')
        if d is not None and maint:
            st['drops'] = []  # verify's wall probes and reloads: counted again after the mark
        elif d is not None:
            if st['drops'] and d < st['drops'][-1][1]:
                st['drops'] = []  # the wall was reloaded: the counter starts again
            st['drops'] = [x for x in st['drops'] if mono - x[0] <= WEAK_WIN] + [(mono, d)]
            in5 = d - min(v for s, v in st['drops'] if mono - s <= TRIP_WIN)
            in10 = d - st['drops'][0][1]
            if in5 >= TRIP_DROPS:
                trip(f'{in5} packets refused by the fence in 5 min (about {in5 // SYN_TRIES} connections)')
            elif in10 >= WEAK_DROPS:
                weak('drops', f'{in10} packets refused by the fence in 10 min (about {in10 // SYN_TRIES} connections): '
                     'claude-vm-guard record has them')
        if st['names'] and mono - st['sent'].get('names', -1e12) >= NAMES_EVERY:
            more = len(st['names']) - 20 + st.pop('names_more', 0)
            weak('names', 'names the VM asked for and was refused: ' + ', '.join(map(vs, st['names'][:20])) +
                 (f' and {more} more' if more > 0 else ''), NAMES_EVERY)
            st['names'] = []
        return out
    if t == 'dns':
        n = ev.get('name', '')
        if ev.get('probe') and n.lower().rstrip('.') == ev['probe']:
            return out  # W113: claude-vm wall-check's own lookup of the box's tailnet name (its mark names it)
        if ev.get('from') == VM_IP and n and not allowed_name(n) and n not in st['names']:
            # at most NAMES_MAX kept until the day's alert: lookups of new names without end (no root needed)
            # must not slow the judging of the lines behind them
            if len(st['names']) < NAMES_MAX:
                st['names'].append(n)
            else:
                st['names_more'] = st.get('names_more', 0) + 1
            if mono - st['sent'].get('names', -1e12) >= NAMES_EVERY:
                weak('names', f'the VM asked for {vs(n)}, outside ALLOW_DOMAINS (refused)', NAMES_EVERY)
                st['names'] = []
        return out
    if t == 'reader':  # the box's own (a VM line never has this type): a follower that keeps ending
        weak(f'reader-{ev.get("name")}', f"the guard's {ev.get('name')} follower ({ev.get('cmd')}) keeps ending: no run of "
             f"{FOLLOW_DOWN // 60} min for {int(ev.get('down') or 0) // 60} min (claude-vm-guard record has its errors)")
        return out
    if t == 'lost':  # W114: the box's own (a follower's events lost: conntrack's ENOBUFS)
        weak(f'{ev.get("name")}-lost', f"the guard's {ev.get('name')} follower lost events ({str(ev.get('why'))[:120]}): "
             'its record misses some (claude-vm-guard record)')
        return out
    if t not in STREAM_TYPES:  # a connend (W114) too: recorded, never judged
        return out
    # A line of the guard stream: one sequence each connection, the beats' baseline each boot.
    if not st['base']:
        out.append(('arm',))
    st['last'] = mono
    seq, rebooting = ev.get('seq'), st['bye'] is not None and mono - st['bye'] <= GRACE
    if type(seq) is not int or seq < 1:  # else a line without one would turn the next line's check off
        trip(f'guard stream line without a sequence number (got {vs(repr(seq))})')
        seq = None
    elif st['seq'] is not None and seq != st['seq'] + 1:
        if not ((maint or rebooting) and seq == 1):
            trip(f'guard stream line {vs(st["seq"] + 1)} missing (got {vs(seq)}): a line lost or the stream restarted')
    st['seq'] = seq
    if t == 'beat':
        b, keys = st['base'], ('boot', 'start', 'wall', 'rules', 'dirs')
        # Fix 1 item 10: a value the VM could not read in time ('error': a command that timed out or could not
        # start, twice) is no value: an alert, never a baseline, never compared; 5 min of them in a row trip as a
        # fault (not the VM's own act). A command that ran and failed still sends None (the wall gone trips).
        err = [k for k in ('wall', 'audit', 'klost', 'rules', 'dirs') if ev.get(k) == 'error']
        # The watched folders under maintenance: set anew (install), except while verify's drill mark is on too:
        # then held to the baseline, so its drill (a folder moved and put back) trips, only recorded (G52 fix 2
        # item 1). Outside maintenance they are compared like the wall and rules.
        held = maint and ev.get('drill') and b is not None and b.get('dirs') is not None and 'dirs' not in err
        if held and (why := dirs_moved(b['dirs'], ev.get('dirs'))):
            trip(f'a watched folder was moved or replaced ({why})', True)
        if not err:
            st['err_since'] = None
        else:
            st['err_since'] = mono if st.get('err_since') is None else st['err_since']
            if mono - st['err_since'] >= ERR_MAX:
                trip(f"the VM's beat checks failed for {int(mono - st['err_since'])} s in a row ({', '.join(err)})")
            else:
                weak('beat-error', f"the VM could not run its beat checks ({', '.join(err)}); the guard skips them until they work")
        if err and (b is None or maint or (rebooting and ev.get('boot') != b['boot'])):
            if maint and b:  # guest setup or verify: the values it could read
                b.update({k: ev.get(k) for k in keys if k not in err and not (held and k == 'dirs')})
                if st.get('expect') is not None:
                    st['expect'].update({k: ev.get(k) for k in ('wall', 'rules', 'dirs') if k not in err and not (held and k == 'dirs')})
            elif not maint:  # a new boot: the old one's baseline ends; the first good beat is held to the expect
                st['base'] = None
        elif b is None or maint or (rebooting and ev.get('boot') != b['boot']):
            if b and ev.get('boot') != b['boot']:
                st['bye'] = None  # the reboot is over
            st['base'] = {k: ev.get(k) for k in keys} | ({'dirs': b['dirs']} if held else {})
            # A84: verify deletes the VM's own wall for its host-only probe and loads it again; a beat in that gap
            # is no new baseline (else the wall back, seen after the mark, reads as a change and trips).
            if maint and ev.get('wall') is None and b and b.get('wall') is not None:
                st['base']['wall'] = b['wall']
            # The wall, the rules and the watched folders are the same in every boot: a new baseline (a reboot,
            # the VM started again) is held to them, so a change made on disk and a clean reboot does not pass.
            # Only guest setup and verify (the maintenance mark) set them; a guard just started takes the first.
            x = st.get('expect')
            if maint or x is None:
                st['expect'] = {'wall': st['base']['wall'], 'rules': ev.get('rules'), 'dirs': st['base']['dirs']}
            else:
                for k, why in (('wall', "the VM's own wall"), ('rules', 'the audit rules')):
                    if ev.get(k) != x[k]:
                        trip(f'{why} changed across a restart of the VM ({k} {vs(x[k])} -> {vs(ev.get(k))})', True)
                if x.get('dirs') is None:  # kept before this check: the first beat's folders from now on
                    st['expect'] = x | {'dirs': ev.get('dirs')}
                elif why := dirs_moved(x['dirs'], ev.get('dirs'), across=True):
                    trip(f'a watched folder was moved or replaced across a restart of the VM ({why})', True)
        else:
            for k, why in (('boot', 'the VM rebooted without a shutdown'), ('start', 'the guard stream restarted'),
                           ('wall', "the VM's own wall changed"), ('rules', 'the audit rules changed')):
                if ev.get(k) != b[k] and k not in err:
                    trip(f'{why} ({k} {vs(b[k])} -> {vs(ev.get(k))})', k in ('wall', 'rules'))
            if 'dirs' not in err:
                if b.get('dirs') is None:  # a baseline from a stream before this check: the first folders seen
                    b['dirs'] = ev.get('dirs')
                elif why := dirs_moved(b['dirs'], ev.get('dirs')):
                    trip(f'a watched folder was moved or replaced ({why})', True)
        if ev.get('wall') is None and not maint:
            trip("the VM's own wall is not loaded (nft list gave nothing)", True)
        if ev.get('audit') not in (None, 'error') and ev['audit'] != 2:
            trip(f'audit is not locked in the VM (enabled {vs(ev["audit"])})', True)
        elif ev.get('audit') is None:
            weak('audit-unknown', 'the VM could not read its audit state (auditctl -s)')
        # G52 fix 2 item 3c: a rise of the kernel's lost count within one boot (its audit queue was full: an event
        # may be missing) trips as a fault, except under maintenance or in a reboot's grace (auditd stopping); a
        # new boot's count is another counter, so a rise across one only alerts. Beats the stream could not send
        # ('lost') only alert: every guard restart loses some.
        for k, kind, what in (('klost', 'klost', 'audit records the VM kernel lost'), ('lost', 'lost', 'guard lines the VM could not send')):
            if k in err:
                continue  # the count before it stays the one compared
            v, p = ev.get(k), st.get('prev_' + k)
            if v is not None and p is not None and v > p:
                if k == 'klost' and not maint and not rebooting and st.get('prev_klost_boot') == ev.get('boot'):
                    trip(f'{what}: {vs(p)} -> {vs(v)} (its audit queue was full; an event may be missing)')
                else:
                    weak(kind, f'{what}: {vs(p)} -> {vs(v)}')
            st['prev_' + k] = v
            if k == 'klost':
                st['prev_klost_boot'] = ev.get('boot')
        # Event lines the stream dropped from its full queue since its last beat the box took (told once): an
        # event the box never judged, so a fault, except under maintenance (install, verify)
        d = ev.get('dropped')
        if type(d) is int and d > 0:
            what = f"event lines the VM's stream dropped: {vs(d)} (its queue was full while the box read none; an event may be missing)"
            if maint:
                weak('dropped', what)
            else:
                trip(what)
        # A84 run 25: g52 events the socket never brought, sent from auditd's log (judged as any event): an alert,
        # since the socket drops under a flood; a log the stream cannot read leaves only the socket: an alert too
        v, p = ev.get('missed'), st.get('prev_missed')
        if type(v) is int and type(p) is int and v > p:
            weak('missed', f"guard events the VM's audit socket dropped and its log brought: {vs(p)} -> {vs(v)}")
        st['prev_missed'] = v
        lg = ev.get('log')
        if type(lg) is str and lg != 'ok' and not maint:
            weak('log', f"the VM's guard stream cannot read auditd's log ({vs(lg)}): a flood may hide an event")
        return out
    if t == 'bye':
        if ev.get('stopping'):
            st['bye'] = mono
        elif not maint:
            trip('the guard stream was stopped while the VM runs')
        return out
    if t == 'audit-lost':
        if not maint and not rebooting:
            trip(f'the guard stream lost audit ({vs(ev.get("why"))})')
        return out
    if t == 'audit':  # a trail record (rules loaded, auditd's own): only root makes one, so the login id is enough
        if ev.get('auser') != ADMIN and not maint and not rebooting:
            trip(f'audit {vs(ev.get("type"))} in the VM: {_fields(ev)}', True)
        return out
    # t == 'event'
    adm = admin_event(ev)
    skip = (ADMIN_SKIP | ({'g52-bin', 'g52-run'} if maint else set()) | ({'g52-cred', 'g52-bin', 'g52-run'} if admin_cred(ev, st, mono) else set())) if adm else set()
    if adm and not set(ev.get('keys') or []) - skip:
        return out
    who = f'{vs(ev.get("exe"))} (pid {vs(ev.get("pid"))}, {" <- ".join(vs(p.get("exe") or p.get("pid")) for p in ev.get("chain") or [])})'
    loaders = sorted({str(v) for p in ev.get('chain') or [] if isinstance(p, dict) for v in p.get('env') or []})
    if loaders:
        who += f', started with {" ".join(vs(v) for v in loaders)}'
    paths = ', '.join(vs(p) for p in ev.get('paths') or [] if p)
    for k in ev.get('keys') or []:
        if k in skip:
            continue
        if k == 'g52-cred' and not (same_proc(ev) and (claude_chain(ev.get('chain')) or systemd_env(ev))):
            trip(f'the sign-in read by {who}: {paths}', True)
        elif k == 'g52-mem':
            if ev.get('success') == 'yes':
                trip(f'a memory read done ({vs(ev.get("syscall"))}) by {who}', True)
            else:  # fix 1 item 13: ptrace_scope 3 refused it (strace or a debugger in a session tries it): no harm done
                weak('mem', f'a memory read tried and refused ({vs(ev.get("syscall"))}) by {who}')
        elif k == 'g52-guard':
            if dpkg_chain(ev):
                weak('guard-dpkg', f'a package upgrade wrote a guard file: {paths}')
            elif write_refused(ev):  # W195 (V104): one try by a test in a session cut the VM and asked for a rebuild
                weak('guard-refused', f'a write to a guard file tried and refused by {who}: {paths}')
            else:
                trip(f'a guard file written by {who}: {paths}', True)
        elif k == 'g52-bin' and not (same_proc(ev) and claude_chain(ev.get('chain'))):
            trip(f"Claude Code's binaries written by {who}: {paths}", True)
        elif k == 'g52-run' and not (same_proc(ev) and claude_chain(ev.get('chain'))):
            # fix 1 items 4 and 5: its user settings and launcher. A refused write (a sandboxed tool's try: bwrap
            # in its chain) changed nothing: an alert; one that went through is the VM's own act
            if ev.get('success') == 'yes':
                trip(f'what Claude Code runs at its start written by {who}: {paths}', True)
            else:
                weak('run', f'a write to what Claude Code runs at its start tried and refused by {who}: {paths}')
        elif k == 'g52-mod':
            # W113: the module the kernel asked for (modprobe's arguments) or loaded (KERN_MODULE), when the VM read it
            m = ev.get('module')
            mod = f' ({m})' if isinstance(m, str) and re.fullmatch(r'[A-Za-z0-9_.:,*-]{1,64}', m) else ''
            how = ' (refused)' if ev.get('success') == 'no' else ''
            weak('mod', f'a kernel module{mod} loaded or removed{how} in the VM by {who}')
    return out


def vs(x):
    """A value from the VM (exe, path, module, a beat's wall, a count) in alert text: plain when it holds only path
    characters, else quoted and capped, so text a session chose (a file named '. Do now: ...') reads as data, not an
    instruction, and a very long one cannot keep the alert's command from starting (W195)."""
    x = str(x)
    return x if re.fullmatch(r'[A-Za-z0-9_./@+:,=~%-]{1,200}', x) else json.dumps(x[:120])


def cut(text, n):
    """The first n characters of a text that may hold values quoted by vs() or as JSON: one cut inside its quotes gets
    its closing quote back, so the words after it never read as part of the value, nor the value as ours (W195)."""
    if len(text) <= n:
        return text
    text = text[:n]
    bare = re.sub(r'\\.', '', text, flags=re.S)  # without its escaped characters: a backslash left is the last one, alone
    if bare.endswith('\\'):
        text = text[:-1]
    return text + '"' if bare.count('"') % 2 else text


def _fields(ev):
    return cut(' '.join(f'{vs(k)}={vs(v)}' for k, v in list(ev.get('fields', {}).items())[:8]), 300)


# --- acting ---

RECORD_MAX = int(E('GUARD_RECORD_MAX', str(50 << 20)))  # then record.jsonl becomes record.jsonl.1: 2 x 50 MiB at most
RECORD_LOCK = threading.Lock()


def record(obj):
    """One line in the record. Kept to two files of RECORD_MAX: a VM making lookups or connections without end
    (no root needed) must not fill the box's disk."""
    try:
        os.makedirs(LOGDIR, mode=0o750, exist_ok=True)
        p = f'{LOGDIR}/record.jsonl'
        with RECORD_LOCK:
            with open(p, 'a') as f:
                f.write(json.dumps(obj, separators=(',', ':')) + '\n')
                full = f.tell() > RECORD_MAX
            if full:
                os.replace(p, p + '.1')
    except OSError as e:
        print(f'claude-vm-guard: cannot write the record: {e}', file=sys.stderr)


SENDING = []  # the alert threads (replay waits for them before it exits)
TEXT_MAX = 1000  # a reason's or weak sign's most in an alert: Linux refuses a command's argument over 128 KiB


def short(text):
    return text if len(text) <= TEXT_MAX else cut(text, TEXT_MAX) + '... (cut: the whole text is in the guard record)'


def _send(key, text, before=None):
    if before:
        before.join(180)
    try:
        subprocess.run([ALERT, 'alert', key, text], timeout=90, check=False)
    except (OSError, subprocess.TimeoutExpired) as e:
        print(f'claude-vm-guard: alert not sent ({e}): {text}', file=sys.stderr)


def alert(key, text):
    """In a thread of its own: a slow healthchecks (a ping, then the alert: up to 33 s of curl retries each) must
    not hold the lock, so a trip behind a weak alert still pulls the plug within seconds. A trip's alert waits, in
    its own thread, for the trip alert before it: the ping and failure of a regrade never land before the first
    trip's failure, which would leave the second unheard (W195). A weak alert waits so for the weak one before it (two
    at once write the same alerted.new, and one is lost); a trip and a weak alert never wait for each other. A guard
    killed mid-send loses it: claude-vm-check then says the trip once a day."""
    name = {'-': 'trip', '+': None}.get(key, 'weak')
    before = next((x for x in reversed(SENDING) if x.name == name), None) if name else None
    t = threading.Thread(target=_send, args=(key, text, before), name=name, daemon=True)
    t.start()
    SENDING.append(t)
    SENDING[:] = [x for x in SENDING if x.is_alive()]


def mark_age(path, now):
    try:
        m = os.stat(path).st_mtime
    except OSError:
        return None
    return now - m if now >= m else None  # a mark from the future counts as none


def trip_read(path):
    """(kind, why) of a trip file. W195: 'silence' only for one JSON object whose kind is the string "silence" and
    whose rebuild is false; an old file, an odd one or one that cannot be read is 'other' (never started again
    without the owner's reset). Read as JSON: `why` can hold any text the VM chose."""
    try:
        with open(path) as f:
            x = json.load(f)
        return 'silence' if x.get('kind') == 'silence' and x.get('rebuild') is False else 'other', cut(' '.join(clean(x['why']).split()), 300)
    except (OSError, ValueError, AttributeError, KeyError, RecursionError):
        return 'other', f'unknown ({path} cannot be read)'


def pull_plug(why, now, own=False, kind='other', worse=False):
    """The state file first (the hook then refuses a start), then destroy; qemu killed if virsh fails. A state
    file that cannot be written (disk full) never holds back the destroy. worse: a regrade, the VM most often off."""
    kept = ''
    try:
        os.makedirs(STATE, exist_ok=True)
        with open(TRIPPED + '.new', 'w') as f:
            f.write(json.dumps({'time': now, 'why': why, 'rebuild': bool(own), 'kind': kind}) + '\n')
        os.replace(TRIPPED + '.new', TRIPPED)
    except OSError as e:
        kept = f' (the trip could not be kept, {e}: the VM could be started again)'
    done = _destroy()
    if worse and 'BY HAND' in done and (run_cmd(VIRSH + ['domstate', VM_NAME]) or '').strip() == 'shut off':
        done = 'the VM was stopped already'
    if not kept:  # to disk only after the destroy (a sick disk's fsync never delays it): a power cut keeps the trip
        try:
            for path, flags in ((TRIPPED, os.O_RDONLY), (STATE, os.O_RDONLY | os.O_DIRECTORY)):
                fd = os.open(path, flags)
                try:
                    os.fsync(fd)
                finally:
                    os.close(fd)
        except OSError:
            pass
    return done + kept


def _destroy():
    r = None
    try:
        r = subprocess.run(VIRSH + ['destroy', VM_NAME], capture_output=True, text=True, timeout=10)
    except (OSError, subprocess.TimeoutExpired):
        pass
    if r is not None and r.returncode == 0:
        return 'the VM was stopped (virsh destroy)'
    try:
        with open(f'/run/libvirt/qemu/{VM_NAME}.pid') as f:
            os.kill(int(f.read().strip()), signal.SIGKILL)
        return 'virsh destroy failed: the VM qemu was killed'
    except (OSError, ValueError):
        return 'virsh destroy failed and qemu could not be killed: STOP THE VM BY HAND (sudo virsh destroy ' + VM_NAME + ')'


def act(actions, ev):
    """The reason and a weak sign's text are cut (short) before the steps are added, so the steps stay whole; the
    record keeps the whole text."""
    now, drill = ev['now'], ev.get('drill', False)
    here = "on the box (Termius: the box's own window): "
    proxy = E('SIGNIN_PROXY') == 'on'
    signin = 'sudo claude-vm signin' if proxy else 'claude-vm signin (token mode: a new token, claude-vm set-token)'
    for a in actions:
        if a[0] == 'arm':
            try:
                if not os.path.exists(ARMED):
                    os.makedirs(STATE, exist_ok=True)
                    open(ARMED, 'w').close()
            except OSError as e:  # never holds back a trip in the same line
                record({'time': now, 'error': f'cannot write {ARMED}: {e}'})
            continue
        kind = a[3] if len(a) > 3 else 'other'
        if drill:
            record({'time': now, 'drill': list(a)})
            continue
        if ev.get('test'):  # verify's real trip: the plug pulled; healthchecks gets a log line, the owner no alert
            record({'time': now, 'test': list(a)})
            if a[0] == 'trip':
                how = pull_plug("verify's test trip: " + short(a[1]), now, len(a) > 2 and a[2], 'test')
                alert('+', f'Claude VM guard test (claude-vm verify): {short(a[1])}; {how}. Nothing to do.')
                incident_start(short(a[1]), len(a) > 2 and a[2], how, True, now, 'test')
            continue
        record({'time': now, 'act': list(a), 'mode': ACT})
        if a[0] == 'log':  # W113: a weak sign under the maintenance mark: healthchecks' log only
            alert('+', f'during install or verify (maintenance mark): {short(a[2])}')
        elif a[0] == 'alert':
            alert(a[1], short(a[2]))
        elif ACT == 'alert' and a[0] != 'regrade':  # only that word keeps the VM running; any other value stops it
            alert('-', f'Claude VM tripwire (GUARD_ACT={ACT}: the VM keeps running): {short(a[1])}')
            incident_start(short(a[1]), len(a) > 2 and a[2], 'the VM keeps running (GUARD_ACT=alert)', False, now, kind)
        else:
            own, why, worse = len(a) > 2 and a[2], short(a[1]), a[0] == 'regrade'
            if worse:
                why += f'; first stopped for: {short(str(trip_read(TRIPPED)[1]))}'
            how = pull_plug(why, now, own, kind, worse)
            if kind == 'silence':  # no sign-out only when the VM holds no real sign-in (read after the destroy)
                fakes = proxy and os.path.exists(WEBCLOSED)
                alert('-', f'Claude VM stopped: {why}; {how}. ' + ('' if fakes else 'Do now: claude.ai, Settings, sign out of all devices. ') +
                      f'To start it again, {here}sudo claude-vm start' + ('' if fakes else f', then sign in again: {signin}'))
                incident_start(why, own, how, False, now, kind)
                continue
            alert('-', f'Claude VM stopped: {why}; {how}. Do now: claude.ai, Settings, sign out of all devices. ' + (
                f"Leave the VM off. Then, {here}sudo claude-vm-guard reset --rebuild (the VM's disk is not trusted after "
                'its own act: a new VM through the install, then deploy keys, sign-in, verify and enable as at the '
                'first install, about an hour; work since the last bundle stays only in the old disk, kept aside)'
                if own else f'Then, {here}sudo claude-vm-guard reset, then sudo claude-vm start') + f', then sign in again: {signin}')
            incident_start(why, own, how, False, now, kind)


# --- W114: the trip's evidence (an incident folder per trip; docs/claude-vm.md section 6) ---

INCIDENTS = f'{LOGDIR}/incidents'
GIB = 1 << 30
INCIDENT_FLOOR = int(E('GUARD_INCIDENT_FLOOR', str(2 * GIB)))  # free space kept on the box (env: tests only)
INCIDENTS_MAX = int(E('INCIDENTS_MAX_GB', '20')) * GIB         # all incident folders together (conf key)
JOURNAL_MAX = int(E('GUARD_JOURNAL_MAX', str(GIB)))            # the box journal's 24 h, uncompressed
EXPORT_MAX = JOURNAL_MAX + 2 * RECORD_MAX  # W118 triage 1 item 4b: one export's most (the journal and both records)
COPY_MAX_S = int(E('GUARD_COPY_MAX_S', '600'))                 # the copy's unit is killed past this
INCIDENT_WAIT = float(E('GUARD_INCIDENT_WAIT', '0.5'))        # lets the trip's own event line reach the record
FOLDER = re.compile(r'[0-9]{8}T[0-9]{6}Z(-test|-reset)?(-[0-9]+)?')
# BUSY: the journal exports running now; ALERTING: GUARD_ACT=alert incidents running now. Both changed only under
# INCIDENT_LOCK with the space check (triage 1 item 4: two trips at once never both pass it).
COPYING, BUSY, ALERTING, INCIDENT_LOCK = [], [], [], threading.Lock()
COPY_FD = None
DAY = 86400


def clean(s):
    return ''.join(c if c == '\n' or ' ' <= c <= '~' else '?' for c in str(s))


def new_folder(now, tag=''):
    os.makedirs(INCIDENTS, mode=0o750, exist_ok=True)
    base = time.strftime('%Y%m%dT%H%M%SZ', time.gmtime(now)) + tag
    for i in range(1, 1000):  # never reuses one: two trips in one second get -2, -3...
        name = base if i == 1 else f'{base}-{i}'
        try:
            os.mkdir(f'{INCIDENTS}/{name}', 0o750)
            return name
        except FileExistsError:
            continue
    raise OSError(f'no free folder name for {base}')


def du(path):
    n = 0
    for root, _, files in os.walk(path):
        for f in files:
            try:
                n += os.lstat(os.path.join(root, f)).st_size
            except OSError:
                pass
    return n


# W118.5: the trip's journal export (this daemon) and reset's VM-log copy (its own process) share the box's room.
# An export holds a shared lock on .export.lock, naming its unit, from its space check to its end; a copy holds one
# on .copy.lock from before its room check to its exit. Each side, after taking its own, tries the other's
# exclusively: whichever checks second sees the first, and counts the other's most as taken. Both also count the
# running claude-vm-incident-* units (they outlive a restarted daemon), each once by its name (triage 1 item 4a).
# The copy's lock holds what it may still write: min(cap, room) after its room check, less each item's bytes once
# in its folder (they are then in du; item 4c), as a fixed-width number.
EXPORT_LOCK, COPY_LOCK, EXPORT_UNIT = f'{INCIDENTS}/.export.lock', f'{INCIDENTS}/.copy.lock', 'claude-vm-incident-'


def held(path):
    """True when another process holds a lock on path, False when nobody does or it is missing, None when unknown."""
    try:
        fd = os.open(path, os.O_RDONLY)
    except FileNotFoundError:
        return False
    except OSError:
        return None
    try:
        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        return False
    except BlockingIOError:
        return True
    except OSError:
        return None
    finally:
        os.close(fd)


def hold_shared(path, text=None):
    """A shared lock on path (made 0600), its fd kept open by the caller; `text` written first. None on failure."""
    try:
        fd = os.open(path, os.O_RDWR | os.O_CREAT, 0o600)
    except OSError:
        return None
    try:
        if text is not None:
            os.ftruncate(fd, 0)
            os.pwrite(fd, text.encode(), 0)
        fcntl.flock(fd, fcntl.LOCK_SH)
        return fd
    except OSError:
        os.close(fd)
        return None


def lock_name(path):
    """The unit an export's lock names, None when unreadable or not a claude-vm-incident-<folder> name."""
    try:
        with open(path) as f:
            x = f.read(100).strip()
    except OSError:
        return None
    return x if x.startswith(EXPORT_UNIT) and FOLDER.fullmatch(x[len(EXPORT_UNIT):]) else None


def incident_units():
    """The running export units' names (claude-vm-incident-<folder>), None when the query failed."""
    out = run_cmd(['systemctl', 'list-units', '--state=active,activating', '--plain', '--no-legend', f'{EXPORT_UNIT}*'], 30)
    if out is None:
        return None
    return {w[0].removesuffix('.service') for w in (l.split() for l in out.splitlines()) if w and w[0].startswith(EXPORT_UNIT)}


def reserve(n):
    """What this copy may still write, into its lock (fixed width: a reader never sees a stale tail)."""
    if COPY_FD is not None:
        try:
            os.pwrite(COPY_FD, f'{max(n, 0):020d}\n'.encode(), 0)
        except OSError:  # the larger number stays: more room taken, never less
            pass


def copy_reserved():
    """Bytes a running VM-log copy may still write: its cap from .copy.lock; INCIDENTS_MAX when a copy runs and its
    cap cannot be read, or when nobody can tell (unknown never counts as 0); 0 when none runs."""
    h = held(COPY_LOCK)
    if h is False:
        return 0
    try:
        with open(COPY_LOCK) as f:
            n = int(f.read(32).strip())
        return n if h and n >= 0 else INCIDENTS_MAX
    except (OSError, ValueError):
        return INCIDENTS_MAX


def exports_running():
    """Exports that may still write: the running claude-vm-incident-* units and the one a daemon's held
    .export.lock names, each once; a failed query counts as one, a held lock naming nothing readable (or a lock
    nobody can tell about) as one more."""
    units, h = incident_units(), held(EXPORT_LOCK)
    if units is None:
        return 1 + (h is not False)
    if h is False:
        return len(units)
    name = lock_name(EXPORT_LOCK) if h else None
    return len(units | {name}) if name else len(units) + 1


def incident_start(why, own, how, test, now, kind='other'):
    """Only starts the thread: the destroy and the alert are done before; nothing here can delay them."""
    t = threading.Thread(target=incident, args=(why, bool(own), how, test, now, kind), daemon=True)
    t.start()
    COPYING[:] = [x for x in COPYING if x.is_alive()] + [t]


def incident(why, own, how, test, now, kind='other'):
    """Triage 1 item 4: under the free floor or past INCIDENTS_MAX nothing is copied (trip.json and skipped.txt
    only); a second copy while one exports the journal copies the record only; in GUARD_ACT=alert (the VM runs on,
    each trip kind can come again) one folder a day, counted from the last whose copy finished (item 14)."""
    name, d, mine, alerting, xfd = None, None, False, False, None
    try:
        daily = ACT == 'alert' and not test
        units = incident_units()  # W118 triage 1 item 4a: outside the lock (up to 30 s); one ending meanwhile counts
        with INCIDENT_LOCK:
            os.makedirs(INCIDENTS, mode=0o750, exist_ok=True)
            last = mark_age(f'{INCIDENTS}/.alert-last', now) if daily else None
            if daily and (ALERTING or (last is not None and last < DAY)):
                record({'time': time.time(), 'incident': None, 'skipped': 'GUARD_ACT=alert: one incident folder a day ('
                        + ('one is being copied' if ALERTING else 'the last copy finished under 24 h ago') + ')'})
                return
            st = os.statvfs(INCIDENTS)
            free = st.f_bavail * st.f_frsize
            busy = 'another copy runs' if BUSY else None
            name = new_folder(now, '-test' if test else '')
            d = f'{INCIDENTS}/{name}'
            if not busy:  # W118.5: held, naming its unit, before the copy's lock is tried (above EXPORT_LOCK)
                xfd = hold_shared(EXPORT_LOCK, f'{EXPORT_UNIT}{name}\n')
            # this export (the record files as they are now, the journal unless another runs), each other export
            # running (this daemon's, and units an earlier daemon left: a failed query counts one) at its most, and a
            # running VM-log copy's reserve (W118.5, triage 1 item 4)
            others = len(BUSY) + (1 if units is None else len(units - {f'{EXPORT_UNIT}{b}' for b in BUSY}))
            need = (sum(os.path.getsize(f'{LOGDIR}/{x}') for x in ('record.jsonl', 'record.jsonl.1') if os.path.exists(f'{LOGDIR}/{x}'))
                    + JOURNAL_MAX * (not busy) + EXPORT_MAX * others + copy_reserved())
            skip = (f'{free >> 20} MiB free: under the {INCIDENT_FLOOR >> 20} MiB floor with the copy' if free - need < INCIDENT_FLOOR
                    else f'the incident folders hold over {INCIDENTS_MAX >> 30} GiB (INCIDENTS_MAX_GB)' if du(INCIDENTS) + need > INCIDENTS_MAX
                    else None)
            if not skip:
                with RECORD_LOCK:  # a rotation after this keeps both inodes whole in the folder
                    for s, t in (('record.jsonl.1', '.record.1'), ('record.jsonl', '.record')):
                        try:
                            os.link(f'{LOGDIR}/{s}', f'{d}/{t}')
                        except FileNotFoundError:  # a missing file stays absent
                            pass
                if not busy:
                    BUSY.append(name)
                    mine = True
                if daily:
                    ALERTING.append(name)
                    alerting = True
        with open(f'{d}/trip.json', 'w') as f:
            json.dump({'time': now, 'why': why, 'rebuild': own, 'kind': kind, 'result': how, 'test': test, 'mode': ACT}, f)
        record({'time': now, 'trip_result': how, 'rebuild': own, 'test': test, 'incident': name})
        if ACT != 'alert' or test:  # plan-fix 7: the gone VM's flows with their counts, then their ends at once
            out = run_cmd(['conntrack', '-L', '-s', VM_IP, '-o', 'extended'], 30)
            if not skip:
                with gzip.open(f'{d}/flows.txt.gz', 'wt') as f:
                    f.write(out if out is not None else 'conntrack -L failed\n')
            run_cmd(['conntrack', '-D', '-s', VM_IP], 30)
        if skip or busy:
            what = f'nothing was copied: {skip}' if skip else f'the box journal was not copied: {busy}'
            with open(f'{d}/skipped.txt', 'w') as f:
                f.write(what + '\n')
            record({'time': time.time(), 'incident': name, 'skipped': what})
            alert('+' if test else 'incident-space', f"Claude VM guard: the trip's evidence: {what} ({d})")
        if skip:
            return
        time.sleep(INCIDENT_WAIT)
        t0 = time.monotonic()
        r = subprocess.run(['systemd-run', f'--unit={EXPORT_UNIT}{name}', '--collect', '--wait', '--quiet',
                            '-p', f'RuntimeMaxSec={COPY_MAX_S}', '-p', 'Nice=10', '/usr/bin/python3', '-I',
                            os.path.abspath(__file__), 'incident-copy', d] + (['--no-journal'] if busy else []),
                           stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE,
                           text=True, errors='replace', timeout=COPY_MAX_S + 60)
        if r.returncode:  # triage 1 item 12: a unit stopped at RuntimeMaxSec makes systemd-run --wait exit 1
            raise RuntimeError(f'the copy was killed past {COPY_MAX_S} s' if time.monotonic() - t0 >= COPY_MAX_S - 1 else
                               f'the copy ended with code {r.returncode}: {clean(r.stderr[-300:]).strip()}')
        record({'time': time.time(), 'incident': name, 'copy': 'done'})
        if alerting:  # only a finished copy starts the day (item 14): a failed one lets the next trip copy
            open(f'{INCIDENTS}/.alert-last', 'w').close()
    except Exception as e:  # plan-fix 6: never silent
        record({'time': time.time(), 'incident': name, 'error': f'{type(e).__name__}: {e}'})
        alert('+' if test else 'incident-copy', f"Claude VM guard: the trip's evidence copy failed "
              f'({INCIDENTS}/{name or "?"}): {type(e).__name__}: {str(e)[:300]}')
    finally:
        if xfd is not None:
            os.close(xfd)
        with INCIDENT_LOCK:
            if mine:
                BUSY.remove(name)
            if alerting:
                ALERTING.remove(name)


# Triage 1 item 10: the important lines first (notice or worse, and the guard's and libvirtd's own lines whatever
# their priority), so a flood of info lines (dnsmasq's lookups) cannot push them out of the cap; then everything
# within what the cap has left. Both newest first (plan-fix 8: a cut drops the oldest); both together JOURNAL_MAX.
JOURNAL_PASSES = (('journal-notice.txt.gz', [f'PRIORITY={i}' for i in range(6)] + ['+', '_SYSTEMD_UNIT=claude-vm-guard.service',
                                                                                   '_SYSTEMD_UNIT=libvirtd.service']),
                  ('journal.txt.gz', []))


def incident_copy(d, journal):
    """In its own transient unit (outlives a guard restart or stop). The record links gzipped whole (plan-fix 2),
    then the box journal's last 24 h in two passes, then copy.json; no copy.json: the copy did not finish."""
    files, errors, cut = {}, [], False
    for s, t in (('.record.1', 'record.jsonl.1.gz'), ('.record', 'record.jsonl.gz')):
        try:
            with open(f'{d}/{s}', 'rb') as i, gzip.open(f'{d}/{t}.part', 'wb') as o:
                shutil.copyfileobj(i, o)
            os.replace(f'{d}/{t}.part', f'{d}/{t}')
            files[t] = [os.path.getsize(f'{d}/{s}'), os.path.getsize(f'{d}/{t}')]
            os.unlink(f'{d}/{s}')
        except FileNotFoundError:
            pass
        except OSError as e:
            errors.append(f'{t}: {e}')
    room = JOURNAL_MAX
    for t, match in JOURNAL_PASSES if journal else ():
        if room <= 0:
            cut = True
            break
        try:
            n, c, p = 0, False, subprocess.Popen(['journalctl', '--since', '-24h', '-n', '2000000', '--reverse', '-o',
                                                  'short-iso-precise', '--no-pager'] + match,
                                                 stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)
            with gzip.open(f'{d}/{t}.part', 'wb') as o:
                for b in iter(lambda: p.stdout.read(1 << 16), b''):
                    if n + len(b) > room:
                        o.write(b[:room - n])
                        n, c = room, True
                        p.kill()
                        break
                    o.write(b)
                    n += len(b)
            if p.wait() and not c:
                errors.append(f'journalctl ({t}) ended with code {p.returncode}')
            os.replace(f'{d}/{t}.part', f'{d}/{t}')
            files[t], room, cut = [n, os.path.getsize(f'{d}/{t}')], room - n, cut or c
        except OSError as e:
            errors.append(f'journal ({t}): {e}')
    with open(f'{d}/copy.json.part', 'w') as f:
        json.dump({'done': time.time(), 'files': files, 'cut': cut, 'errors': errors}, f)
    os.replace(f'{d}/copy.json.part', f'{d}/copy.json')
    for e in errors:
        print(f'claude-vm-guard incident-copy: {e}', file=sys.stderr)
    return 1 if errors else 0


# --- reading ---

class Guard:
    def __init__(self):
        self.lock, self.st = threading.Lock(), new_state()
        self.st['tripped'] = os.path.exists(TRIPPED)
        self.st['silent'] = self.st['tripped'] and trip_read(TRIPPED)[0] == 'silence'  # open to a worse one still
        try:  # a box reboot or a guard restart keeps what the VM's wall and rules must be; reset removes it
            with open(EXPECT) as f:
                x = json.load(f)
            if isinstance(x, dict) and set(x) in ({'wall', 'rules'}, {'wall', 'rules', 'dirs'}):
                self.st['expect'] = x  # without 'dirs' (kept before the folder check): the next beat's folders
        except (OSError, ValueError):
            pass

    def feed(self, ev):
        now = ev.setdefault('now', time.time())
        ev.setdefault('mono', time.monotonic())
        m, d, x = mark_age(MAINT, now), mark_age(DRILL, now), mark_age(TEST, now)
        ev['maint'], ev['drill'] = m is not None and m <= MAINT_MAX, d is not None and d <= DRILL_MAX
        ev['test'] = not ev['drill'] and x is not None and x <= DRILL_MAX
        if ev.get('t') == 'dns' and (p := mark_age(PROBE, now)) is not None and p <= PROBE_MAX:
            try:
                with open(PROBE) as f:
                    ev['probe'] = f.read(256).strip().lower().rstrip('.') or None
            except OSError:
                pass
        with self.lock:
            silent, x0 = self.st['silent'], copy.deepcopy(self.st['expect'])  # judge may change it in place (a maintenance beat with an error)
            try:
                acts = judge(self.st, ev)
            except Exception as e:  # a line it cannot judge (only root in the VM could send one, or a guard bug)
                why = f'the guard could not judge a line ({type(e).__name__}: {e}): {cut(json.dumps(ev, default=str), 200)}'
                self.st['silent'] = silent or self.st['silent']  # a regrade judged before the error is made here
                acts = [a[:2] for a in trip_acts(self.st, ev, why)]
                self.st['tripped'] = self.st['tripped'] or (not ev.get('drill', False) and ACT != 'alert')
            if self.st['expect'] != x0:
                try:
                    os.makedirs(STATE, exist_ok=True)
                    with open(EXPECT + '.new', 'w') as f:
                        json.dump(self.st['expect'], f)
                    os.replace(EXPECT + '.new', EXPECT)
                except OSError as e:
                    record({'time': now, 'error': f'cannot keep {EXPECT}: {e}'})
            act(acts, ev)
        if ev.get('t') != 'beat' or type(ev.get('seq')) is not int or ev['seq'] % 30 == 1 or acts:
            record({k: v for k, v in ev.items() if k not in ('maint', 'drill', 'test', 'mono')} | {'maint': ev['maint']})


def run_cmd(cmd, timeout=10):
    try:
        r = subprocess.run(cmd, capture_output=True, text=True, timeout=timeout)
        return r.stdout if r.returncode == 0 else None
    except (OSError, subprocess.TimeoutExpired):
        return None


def channel_path():
    x = run_cmd(VIRSH + ['dumpxml', VM_NAME])
    if not x:
        return None
    try:
        for c in ET.fromstring(x).iter('channel'):
            t, s = c.find('target'), c.find('source')
            if t is not None and t.get('name') == PORT and s is not None:
                return s.get('path')
    except ET.ParseError:
        pass
    return None


def stream_reader(g):
    keep = False
    while True:
        try:
            read_stream(g, keep)
        except Exception as e:  # a guard bug: the reader starts again, keeping the sequence (lines lost meanwhile trip)
            record({'time': time.time(), 'reader': 'stream', 'error': f'{type(e).__name__}: {e}'})
            keep = True
            time.sleep(2)


def read_stream(g, keep=False):
    while True:
        p = channel_path()
        if not p:
            time.sleep(2)
            continue
        s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        try:
            s.connect(p)
        except OSError:
            s.close()
            time.sleep(2)
            continue
        if not keep:
            with g.lock:
                g.st['seq'] = None  # a new connection: lines sent while none was open are lost by design
        keep = False
        record({'time': time.time(), 'connected': p})
        buf, first = b'', True
        while True:
            try:
                d = s.recv(65536)
            except OSError:
                d = b''
            if not d:
                break
            *lines, buf = (buf + d).split(b'\n')
            if len(buf) > 1 << 20:  # only the unfinished line: the whole lines that came with it are still read
                buf, first = b'', True
                g.feed({'t': 'garbage', 'why': 'a line over 1 MiB'})
            for l in lines:
                try:
                    ev = json.loads(l)
                    assert isinstance(ev, dict)
                except (ValueError, AssertionError, RecursionError):  # RecursionError: brackets nested too deep
                    if not first:  # the first line of a connection may be cut
                        record({'time': time.time(), 'garbage': l[:300].decode('utf-8', 'replace')})
                    first = False
                    continue
                first = False
                if ev.get('t') not in STREAM_TYPES:  # a tick or lookup is the box's own: never taken from the VM
                    record({'time': time.time(), 'garbage': l[:300].decode('utf-8', 'replace')})
                    continue
                ev.pop('now', None), ev.pop('mono', None), ev.pop('maint', None), ev.pop('drill', None), ev.pop('test', None)
                g.feed(ev)
        s.close()
        record({'time': time.time(), 'disconnected': p})
        time.sleep(1)


def notify(msg):
    """systemd's watchdog (the unit's WatchdogSec): a guard stuck alive, on a lock or a hung call, is killed
    and restarted, never left looking active to the hook and the hourly ping."""
    a = os.environ.get('NOTIFY_SOCKET', '')
    if not a:
        return
    try:
        with socket.socket(socket.AF_UNIX, socket.SOCK_DGRAM) as s:
            s.connect('\0' + a[1:] if a[0] == '@' else a)
            s.sendall(msg)
    except OSError:
        pass


def ticker(g):
    while True:
        try:  # the silence watch lives here: no error may end it
            st = run_cmd(VIRSH + ['domstate', VM_NAME])
            st = st.splitlines()[0].strip() if st else None
            j = run_cmd(['nft', '-j', 'list', 'counter', 'inet', 'claude_vm_wall', 'vm_drops'])
            drops = None
            if j:
                m = re.search(r'"packets":\s*(\d+)', j)
                drops = int(m[1]) if m else None
            try:
                started = int(open(STARTED).read().strip())
            except (OSError, ValueError):
                started = 0
            g.feed({'t': 'tick', 'state': st, 'started': started, 'drops': drops, 'armed': os.path.exists(ARMED),
                    'kept': ACT == 'alert' or os.path.exists(TRIPPED)})
            notify(b'WATCHDOG=1')  # only once a tick went through the judge and its acts
        except Exception as e:
            record({'time': time.time(), 'reader': 'ticker', 'error': f'{type(e).__name__}: {e}'})
        time.sleep(2)


FOLLOW_DOWN, FOLLOW_WAIT = 600, 5  # a follower with no run this long, for this long, tells the judge; restart wait


def follow(g, cmd, parse):
    # fix 1 item 14: a follower that keeps ending (journald or conntrack gone) is not only recorded: once it has
    # had no run of FOLLOW_DOWN for FOLLOW_DOWN, the judge gets a 'reader' line (at most one each FOLLOW_DOWN)
    # and alerts once an hour per follower
    name, down, told = parse.__name__.removeprefix('parse_'), None, None
    while True:
        p, t0 = None, time.monotonic()
        try:  # bytes that are not UTF-8 are replaced, never an error that drops the lines after them
            p = subprocess.Popen(cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE, encoding='utf-8', errors='replace')
            threading.Thread(target=follow_err, args=(g, cmd[0], name, p.stderr), daemon=True).start()
            for l in p.stdout:
                try:  # a line its parser cannot take is recorded; the next lines are still read
                    ev = parse(l.rstrip('\n'))
                    if ev:
                        g.feed(ev)
                except Exception as e:
                    record({'time': time.time(), 'reader': cmd[0], 'error': f'{type(e).__name__}: {e}', 'line': l[:200]})
            # a follower that ended (conntrack's module gone, journald restarted) is in the record, never silent
            record({'time': time.time(), 'reader': cmd[0], 'error': f'ended with code {p.wait()}'})
        except Exception as e:  # OSError: the follower starts again
            record({'time': time.time(), 'reader': cmd[0], 'error': f'{type(e).__name__}: {e}'})
        finally:  # never a stray follower left running, its pipe full
            if p and p.poll() is None:
                p.kill()
                p.wait()
        now = time.monotonic()
        down = now if down is None or now - t0 >= FOLLOW_DOWN else down
        if now - down >= FOLLOW_DOWN and (told is None or now - told >= FOLLOW_DOWN):
            told = now
            g.feed({'t': 'reader', 'name': name, 'cmd': ' '.join(cmd[:3]), 'down': round(now - down, 1)})
        time.sleep(FOLLOW_WAIT)


def follow_err(g, who, name, f):
    """W114 plan-fix 7: a follower's stderr goes to the record; conntrack's ENOBUFS (events lost) to the judge."""
    for l in f:
        record({'time': time.time(), 'reader': who, 'stderr': l.rstrip('\n')[:300]})
        if 'ENOBUFS' in l or 'No buffer space' in l:
            g.feed({'t': 'lost', 'name': name, 'why': l.strip()[:200]})


QUERY = re.compile(r'query\[\w+\] (\S+) from (\S+)')


def parse_dnsmasq(l):
    m = QUERY.search(l)
    return {'t': 'dns', 'name': m[1], 'from': m[2]} if m else None


def parse_kernel(l):
    return {'t': 'drop', 'line': l[:400]} if 'claude-vm-drop ' in l else None


def parse_conn(l):
    return {'t': 'conn', 'line': l[:400]} if l else None


PROTOS = ('tcp', 'udp', 'icmp', 'icmpv6', 'sctp', 'dccp', 'gre', 'udplite', 'unknown')
PAIR = re.compile(r'packets=(\d+) bytes=(\d+)')
FLOWS_EVERY, FLOWS_MAX = 600, 500


def ct_fields(l):
    """A conntrack line's protocol, destination, its port, and the original then reply direction's packets and
    bytes. A count that is not in the line (accounting was off when the flow began) stays None: never 0."""
    kv = {}
    for k, v in re.findall(r'(\w+)=(\S+)', l):
        kv.setdefault(k, v)
    pairs = PAIR.findall(l)
    n = (lambda i, j: int(pairs[i][j])) if len(pairs) == 2 else (lambda i, j: None)
    dp = kv.get('dport', '')
    return (next((w for w in l.split() if w in PROTOS), None), kv.get('dst'), int(dp) if dp.isdigit() else None,
            n(0, 0), n(0, 1), n(1, 0), n(1, 1))


HOST_IP = E('HOST_IP', '')  # the bridge's address: dnsmasq, the VM's only resolver (run refuses without it)
IPV4 = re.compile(r'(?:[0-9]{1,3}\.){3}[0-9]{1,3}')


def parse_connend(l):
    """A flow's end with its counts. Triage 1 item 10: not the VM's lookups to dnsmasq on the bridge (port 53):
    each is already a 'dns' line, and a lookup loop would otherwise rotate the record within minutes. Port 53
    anywhere else is refused by the wall (a refused flow never ends in conntrack), so nothing else is dropped."""
    if 'DESTROY' not in l:
        return None
    m = re.match(r'\s*\[(\d+(?:\.\d+)?)\]', l)
    pr, dst, dp, op, ob, ip, ib = ct_fields(l)
    if HOST_IP and dst == HOST_IP and dp == 53:
        return None
    ev = {'t': 'connend', 'ts': float(m[1]) if m else None, 'proto': pr, 'dst': dst, 'dport': dp,
          'out_pk': op, 'out_b': ob, 'in_pk': ip, 'in_b': ib}
    return ev | ({'line': l[:400]} if None in (op, ib) else {})  # the raw line kept: nothing guessed


def flows_line(text, now):
    fl = [[f[0], f[1], f[2], f[4], f[6]] for f in map(ct_fields, text.splitlines()) if f[1]]
    return {'time': now, 't': 'flows', 'n': len(fl), 'flows': fl[:FLOWS_MAX], 'more': max(0, len(fl) - FLOWS_MAX)}


def flows():
    """Every 10 min the VM's open flows with their counts so far: a long flow's bytes before it ends."""
    while True:
        time.sleep(FLOWS_EVERY)
        try:
            r = subprocess.run(['conntrack', '-L', '-s', VM_IP, '-o', 'extended'], capture_output=True, text=True,
                               errors='replace', timeout=30)
            record(flows_line(r.stdout, time.time()) if r.returncode == 0 else
                   {'time': time.time(), 't': 'flows', 'error': f'conntrack -L code {r.returncode}: {r.stderr[:200]}'})
        except Exception as e:
            record({'time': time.time(), 't': 'flows', 'error': f'{type(e).__name__}: {e}'})


# --- W114: the VM's own logs at reset (vm-copy), read only, never mounted on the box ---

# plan-fix 1, triage 1 item 1: each guestfish in a transient unit; libguestfs's appliance (its own small VM)
# parses the disk, never the box's kernel. guestfish gets the disk file itself (-a, read only, format fixed: never
# probed), resolved outside the cage, so nothing in it talks to libvirt. It runs as root (uid 0) with no capability:
# a DynamicUser could not read the disk (root's, 0600, in a root-only folder) nor write the incident folder without
# a grant on both left behind if the guard died mid-copy (and the disk readable to a whole group meanwhile).
# Triage 2 items 1-3: the appliance is the fixed one the install built (libguestfs-make-fixed-appliance, outside
# the cage, root's, 0700), read only here: nothing is built in the cage (ProtectKernelModules hides
# /usr/lib/modules, which supermin would need) and nothing persists from one launch to the next (no cache folder a
# hostile disk could poison). /run and /var are empty read-only tmpfs (root may connect() to any socket it can
# see, read only mounts included: tailscaled's, udev's), /dev/shm too, /tmp a 256 MiB tmpfs (libguestfs's
# overlays and sockets, charged to MemoryMax), /var/tmp another (A105: qemu puts the appliance's snapshot=on
# overlay in /var/tmp whatever TMPDIR says); /dev a read-only bind (A105: with ProtectSystem=strict on systemd 255,
# ReadOnlyPaths=/dev left the box's own /dev writable, the cage probe caught it); only the disk and the appliance are bound in, read only, and an
# item's staging folder read-write (systemd.exec 255: a bind under TemporaryFileSystem=/var:ro is mounted after it
# and keeps its own mode). Also: no network (abstract sockets are per network namespace too), homes hidden, the
# system read only, kernel tunables and modules closed, only AF_UNIX sockets, the system-service calls only (others
# fail with EPERM), memory capped (a hostile disk's millions of names). The guard then takes only regular files it
# expects from the staging folder (no link of any kind).
APPLIANCE = E('GUARD_APPLIANCE', os.path.dirname(os.path.realpath(__file__)) + '/appliance')
GF_UNIT = ['-p', 'PrivateNetwork=yes', '-p', 'ProtectSystem=strict', '-p', 'PrivateIPC=yes',
           '-p', 'TemporaryFileSystem=/run:ro /var:ro /dev/shm:ro /tmp:size=256M /var/tmp:size=256M',
           '-p', 'CapabilityBoundingSet=', '-p', 'NoNewPrivileges=yes', '-p', 'DevicePolicy=closed', '-p', 'DeviceAllow=/dev/kvm rw', '-p', 'BindReadOnlyPaths=/dev',
           '-p', 'ProtectHome=yes', '-p', 'InaccessiblePaths=-/root -/home',
           '-p', 'ProtectKernelTunables=yes', '-p', 'ProtectKernelModules=yes', '-p', 'ProtectKernelLogs=yes',
           '-p', 'ProtectControlGroups=yes', '-p', 'RestrictAddressFamilies=AF_UNIX', '-p', 'RestrictSUIDSGID=yes',
           '-p', 'SystemCallFilter=@system-service', '-p', 'SystemCallErrorNumber=EPERM', '-p', 'MemoryMax=3G', '-p', 'KillSignal=SIGKILL',
           f'--setenv=LIBGUESTFS_PATH={APPLIANCE}', '--setenv=LIBGUESTFS_TMPDIR=/tmp', '--setenv=LIBGUESTFS_CACHEDIR=/tmp',
           '--setenv=TMPDIR=/tmp', '--setenv=LIBGUESTFS_BACKEND=direct']
LAUNCH_MAX = int(E('GUARD_LAUNCH_MAX_S', '300'))  # plan-fix 3: per launch; a timed-out item is noted, the next runs
COPY_ALL_S = 1200
NAMES_ITEM = 2000  # triage 1 item 6: journal or syslog files looked at per item (the newest)
SAFE = re.compile(r'[A-Za-z0-9._@~:+-]{1,200}')  # guest names used in a script or a local name: only these
SYSLOG = re.compile(r'syslog(\.[0-9]+)?(\.gz)?')
AUDITLOG = re.compile(r'audit\.log(\.[0-9]+)?')
# A151: up to 10 GB of audit logs: one launch and one folder per this many files (32 of 32 MB: 1 GB; vm-audit,
# vm-audit-2, ...), the newest first, so neither a launch's time nor the cap leaves all of them out
AUDIT_PART = 32
DISK = re.compile(r'/[A-Za-z0-9._/-]{1,250}\.qcow2')  # the install's disk.qcow2 (a name with a space is refused)
# priority order (transcripts, history, the newest audit piece, journal, syslog, older audit pieces); verify adds /etc/audit, a small fixed folder
ITEMS = [('transcripts', '/home/claude/.claude/projects', 'vm-transcripts.tar.gz'),
         ('history', '/home/claude/.claude/history.jsonl', 'vm-history.jsonl.gz'),
         ('audit', '/var/log/audit', 'vm-audit'), ('journal', '/var/log/journal', 'vm-journal'),
         ('syslog', '/var/log', 'vm-syslog')]


def vm_disk():
    """The VM's one disk file, from libvirt's list (outside the cage)."""
    x = run_cmd(VIRSH + ['domblklist', VM_NAME, '--details'], 30)
    if x is None:
        raise OSError(f'virsh domblklist {VM_NAME} failed')
    disks = [w[3] for w in (l.split() for l in x.splitlines()) if len(w) == 4 and w[:2] == ['file', 'disk']]
    if len(disks) != 1 or not DISK.fullmatch(disks[0]) or '..' in disks[0]:
        raise OSError(f'the VM has no single qcow2 disk file: {clean(" ".join(disks))[:200] or "none"}')
    return disks[0]


def gf_size(paths):
    n = 0
    for x in paths:
        try:
            n += du(x) if os.path.isdir(x) else os.lstat(x).st_size
        except OSError:
            pass
    return n


def gf_entries(stage, limit):
    """The names in the staging folder, its subfolders' included, counted up to limit + 1 (a hostile disk's
    millions of empty files cost nothing in bytes)."""
    n, todo = 0, [stage]
    while todo:
        try:
            with os.scandir(todo.pop()) as it:
                for x in it:
                    n += 1
                    if n > limit:
                        return n
                    if x.is_dir(follow_symlinks=False):
                        todo.append(x.path)
        except OSError:
            pass
    return n


BINDABLE = re.compile(r'/[A-Za-z0-9._/@:+-]{1,400}')  # a path systemd-run takes as one word in a Bind* list


def cage(unit, disk, stage):
    """systemd-run's words for one launch in the cage (W118 plan fix 1: guestfish's and the self-test's write probe
    share them): the disk and the appliance bound read only, `stage` read-write, past LAUNCH_MAX stopped."""
    return (['systemd-run', f'--unit={unit}', '--wait', '--pipe', '--collect', '--quiet', '-p', f'RuntimeMaxSec={LAUNCH_MAX}',
             '-p', f'BindReadOnlyPaths={disk} {APPLIANCE}'] + (['-p', f'BindPaths={stage}'] if stage else []) + GF_UNIT)


def guestfish(d, disk, script, budget, n, stage=None, want=0, tail=None, inspect=True):
    """One launch: (code, stdout, why). Killed when its output (stdout included) passes the budget (a hostile
    disk's sizes can lie), when the staging folder holds more names than the `want` expected (triage 2 item 3), or
    past LAUNCH_MAX. Only `stage` is writable in the cage. `tail`: only the output's last bytes are read (an item's
    launch can write up to its budget; triage 2 item 5)."""
    unit, gf = f'claude-vm-copy-{os.getpid()}-{n}', f'{d}/.gf-out'
    if not all(os.path.isfile(f'{APPLIANCE}/{x}') for x in ('README.fixed', 'kernel', 'initrd', 'root')):
        return 1, '', f'the libguestfs appliance is missing ({clean(APPLIANCE)[:200]}): sudo claude-vm-install builds it'
    if not all(BINDABLE.fullmatch(x) and '..' not in x for x in [disk, APPLIANCE] + ([stage] if stage else [])):
        return 1, '', 'a path the cage binds has a character systemd-run would split on'
    watch = [gf] + ([stage] if stage else [])
    with open(gf, 'w+b') as o:
        p = subprocess.Popen(cage(unit, disk, stage) + ['guestfish', '--ro', '--format=qcow2', '-a', disk] + (['-i'] if inspect else []),
                             stdin=subprocess.PIPE, stdout=o, stderr=subprocess.STDOUT, text=True)
        try:
            p.stdin.write(script)
            p.stdin.close()
        except OSError:
            pass
        t0, why = time.monotonic(), None
        over = lambda: (stage and gf_entries(stage, want) > want) or gf_size(watch) > budget
        while p.poll() is None:
            time.sleep(0.2)
            if over():
                why = 'over its budget'
            elif time.monotonic() - t0 > LAUNCH_MAX + 30:
                why = f'over {LAUNCH_MAX} s'
            if why:
                run_cmd(['systemctl', 'stop', unit], 30)
                p.kill()
        rc = p.wait()
        if not why and over():  # it may end before a look caught it
            why = 'over its budget'
        if not why and rc and time.monotonic() - t0 >= LAUNCH_MAX - 1:  # item 12: stopped at RuntimeMaxSec: exit 1
            why = f'over {LAUNCH_MAX} s'
        if tail:
            o.seek(max(0, o.seek(0, 2) - tail))
            raw = o.read(tail)
        else:
            o.seek(0)
            raw = o.read(budget)
    os.unlink(gf)
    return rc, raw.decode(errors='replace'), why


def sections(text, mark):
    out, cur = {}, None
    for l in text.splitlines():
        if l.startswith(mark):
            cur = l[len(mark):]
            out[cur] = []
        elif cur is not None:
            out[cur].append(l)
    return out


def newest_names(n, names):
    """At most NAMES_ITEM names, newest first by name: the journal's active files, then archived ones by the
    head time in their name (hex, fixed width); syslog and audit by their rotation number."""
    if n in ('syslog', 'audit'):
        return sorted(names, key=lambda x: int(m[1]) if (m := re.search(r'\.([0-9]+)', x)) else 0)[:NAMES_ITEM]
    live = [x for x in names if '@' not in x.rsplit('/', 1)[-1]]
    return (live + sorted((x for x in names if x not in live), key=lambda x: x.rsplit('-', 1)[-1], reverse=True))[:NAMES_ITEM]


def take(stage, want):
    """The staging folder holds exactly the expected names, each a regular file with one link (root in the cage
    could leave a symlink or a hard link to a box file there)."""
    got = sorted(os.listdir(stage))
    if got != sorted(want):
        raise OSError(f'the copy left other files than expected: {clean(" ".join(got))[:200] or "none"}')
    for x in got:
        st = os.lstat(f'{stage}/{x}')
        if not (st.st_mode & 0o170000 == 0o100000 and st.st_nlink == 1):
            raise OSError(f'{clean(x)} is not a plain file')


def drop(path):
    if os.path.isdir(path) and not os.path.islink(path):
        shutil.rmtree(path, ignore_errors=True)
    elif os.path.lexists(path):
        os.unlink(path)


def vm_copy(args):
    """reset's copy of the stopped VM's logs into the trip's folder (claude-vm-guard.sh checks the VM is shut
    off). Exit 1 when launch 1 or a chosen item failed, or one was left out for the box's room (a rerun copies
    it); vm-copy.json, written after each item, says what came, what was left out, why, and earlier runs' errors.
    Each item goes to <out>.part (one folder per item, the only path the cage can write) and gets its name only
    once whole (triage 1 item 3); a rerun keeps only what an earlier run says it copied."""
    if len(args) not in (1, 3) or not FOLDER.fullmatch(args[0]) or (len(args) == 3 and (args[1] != '--skip' or
                                                                        args[2] not in ('no-copy', 'no domain'))):
        return 'usage: claude-vm-guard.py vm-copy <folder> [--skip no-copy|no domain]'
    d, now = f'{INCIDENTS}/{args[0]}', time.time()
    try:
        with open(f'{d}/vm-copy.json') as f:
            earlier = json.load(f)
        assert isinstance(earlier, dict)
    except (OSError, ValueError, AssertionError):
        earlier = {}
    if earlier.get('done'):
        print(f'claude-vm-guard: the VM logs are already in {d}')
        return 0
    prev = earlier.get('items') if isinstance(earlier.get('items'), dict) else {}
    old = [x for x in earlier.get('earlier_errors') or [] if isinstance(x, str)] + [
        f"{earlier.get('time')}: {x}" for x in earlier.get('errors') or [] if isinstance(x, str)]
    res = {'time': now, 'items': {}, 'left_out': [], 'errors': [], 'earlier_errors': old[-50:]}
    if len(args) == 3:
        res |= {'skipped': args[2], 'done': now}
        return save_copy(d, res)
    # item 5 and 7: the cap is the owner's bound (left out over it: said, not an error); the box's room (the free
    # floor, all folders under INCIDENTS_MAX) is not: left out for it is an error, so the reset asks and a rerun
    # copies it once there is room. W118.5: the room leaves EXPORT_MAX for each export still running; the lock
    # (kept to this process's exit) shows a trip's new export what this copy may still write
    cap = int(E('GUARD_COPY_MAX_MB', '4096')) << 20
    global COPY_FD
    COPY_FD = hold_shared(COPY_LOCK, f'{cap:020d}\n')
    if COPY_FD is None:
        print(f'claude-vm-guard: warning: cannot hold {COPY_LOCK}: a trip during this copy does not see its room taken')
    st, x = os.statvfs(d), exports_running()
    room = min(st.f_bavail * st.f_frsize - INCIDENT_FLOOR, INCIDENTS_MAX - du(INCIDENTS)) - EXPORT_MAX * x
    reserve(min(cap, room))
    items = ([('etc-audit', '/etc/audit', 'vm-etc-audit.tar.gz')] if E('GUARD_COPY_VERIFY') == '1' else []) + ITEMS
    mark = f'@{os.urandom(6).hex()}-'  # the guest's names cannot fake a section
    s1 = ''.join(f'echo {mark}{n}\n' + ('-filesize' if n == 'history' else '-find' if n == 'journal' else
                                        '-ls' if n in ('syslog', 'audit') else '-du') + f' {p}\n' for n, p, _ in items)
    try:
        disk = vm_disk()
        rc, text, why = guestfish(d, disk, s1, 1 << 20, 1)
    except OSError as e:
        rc, text, why = 1, '', str(e)
    sec = sections(text, mark)
    if (rc and not sec) or why:
        res['errors'].append(f'launch 1 (sizes) failed: {why or "code " + str(rc)}: {clean(text[-300:]).strip()}')
        print(f'claude-vm-guard: cannot read the VM disk: {res["errors"][-1]}')
        return save_copy(d, res) or 1
    files, l2bad = {}, False  # item: [(guest path, local name)]
    for n, p, _ in items:
        if n in ('audit', 'journal', 'syslog'):
            names = [x.strip() for x in sec.get(n, []) if x.strip()]
            ok = [x for x in names if (SYSLOG.fullmatch(x) if n == 'syslog' else AUDITLOG.fullmatch(x) if n == 'audit' else
                                       all(SAFE.fullmatch(y) for y in x.split('/')) and x.count('/') <= 1 and '.journal' in x)]
            if n == 'audit' and len(ok) < len(names):  # nothing else belongs there: said, never used
                odd = [x for x in names if x not in ok]
                res['left_out'].append(f'audit: {len(odd)} files with other names: {clean(" ".join(odd[:20]))[:500]}')
            if len(ok) > NAMES_ITEM:
                res['left_out'].append(f'{n}: {len(ok) - NAMES_ITEM} older files not looked at (over {NAMES_ITEM})')
            files[n] = [(f'{p}/{x}', x.replace('/', '_')) for x in newest_names(n, ok)]
    kinds = ('audit', 'journal', 'syslog')
    listed = [x for n in kinds for x in files[n]]
    if listed:  # their sizes and times: one more launch (about 300 bytes a file)
        s2 = ''.join(f'echo {mark}{i}\n-lstatns {g}\n' for i, (g, _) in enumerate(listed))
        rc2, text2, why2 = guestfish(d, disk, s2, 4 << 20, 2)
        sec2 = sections(text2, mark)
        if rc2 or why2:  # triage 2 item 4: never read as "over the budget"; each file's size is then unknown
            res['errors'].append(f'launch 2 (journal sizes) failed: {why2 or "code " + str(rc2)}: {clean(text2[-300:]).strip()}')
            print(f'claude-vm-guard: {res["errors"][-1]}')
            sec2, l2bad = {}, True
        stat = [{k.strip(): v.strip() for k, _, v in (x.partition(':') for x in sec2.get(str(i), []))}
                for i in range(len(listed))]
        num = lambda x, k: int(x[k]) if x.get(k, '').isdigit() else None
        sized = [(g, l, num(x, 'st_size'), num(x, 'st_mtime_sec')) for (g, l), x in zip(listed, stat)]
        plain = [m is None or m & 0o170000 == 0o100000 for m in (num(x, 'st_mode') for x in stat)]
        sized[:len(files['audit'])] = [x + (y,) for x, y in zip(sized[:len(files['audit'])], plain)]
        for n in kinds:
            files[n], sized = sized[:len(files[n])], sized[len(files[n]):]
        files['journal'].sort(key=lambda x: -(x[3] or 0))  # plan-fix 9: newest first
    # A151: the audit files in pieces by place, never by size or kind: a rerun cuts the same pieces even when it reads a
    # size the first run could not, so no file falls between a kept piece and a new one. Then what is no plain file
    # goes (only root in the VM makes one; it would fail its whole piece on every run): named, never read
    aud = files['audit']
    parts = [aud[i:i + AUDIT_PART] for i in range(0, len(aud), AUDIT_PART)] or [[]]
    for k, x in enumerate(parts):
        res['left_out'] += [f'audit: {clean(y[0])} (not a plain file)' for y in x if len(y) > 4 and not y[4]]
        parts[k] = [y[:4] for y in x if not (len(y) > 4 and not y[4])]
    if not aud:
        res['left_out'].append('audit: no audit logs found in the VM')
    if E('GUARD_COPY_VERIFY') == '1' and len(parts) > 1:  # verify tries one piece
        res['left_out'].append(f'audit: {sum(map(len, parts[1:]))} older files (verify copies one piece)')
        parts = parts[:1]
    # the older pieces go last: the newest one, the journal and syslog never wait for them (COPY_ALL_S, the cap)
    files['audit'] = parts[0]
    for k, x in enumerate(parts[1:], 2):
        files[f'audit-{k}'] = x
        items.append((f'audit-{k}', '/var/log/audit', f'vm-audit-{k}'))
    t_all, n = time.monotonic(), 2
    for name, path, out in items:
        n += 1
        final, stage, unknown = f'{d}/{out}', f'{d}/{out}.part', 0
        drop(stage)  # what a killed run left: never taken
        if os.path.lexists(final):
            if isinstance(prev.get(name), dict) and prev[name].get('status') in ('copied', 'kept from an earlier copy'):
                res['items'][name] = {'status': 'kept from an earlier copy'}  # never written over
                res['left_out'] += [x for x in earlier.get('left_out') or []  # what it lacks stays named (A151)
                                    if isinstance(x, str) and x.startswith(f'{name}: ') and x not in res['left_out']]
                continue
            os.replace(final, f'{final}.unconfirmed-{int(now)}')  # whole (it got its name) but not said so: kept aside
        fit = max(0, min(cap, room))
        if name in files:
            pick, size, short, unknown = [], 0, False, 0
            for g, l, b, _ in files.get(name, []):
                if b is not None and b <= fit - size:
                    pick.append((g, l))
                    size += b
                elif b is None:  # triage 2 item 4: a size not read is an error (a rerun reads it), never left out quietly
                    unknown += 1
                    if not l2bad:  # else launch 2's error says it once
                        res['errors'].append(f'{name}: {clean(g)}: size unknown')
                    res['left_out'].append(f'{name}: {clean(g)} (size unknown)')
                else:
                    short = short or (b is not None and b <= cap - size)  # the cap would take it: the room is short
                    res['left_out'].append(f'{name}: {clean(g)} ({b} bytes)')
            item = {'kib_in_vm': size >> 10, 'files': len(pick)}
            if short:
                item['status'] = 'left out (no room on the box)'
            elif not pick:
                item['status'] = ('none' if not files.get(name) else 'failed: size unknown' if unknown else
                                  'left out (over the budget)')
            if 'status' in item:
                res['items'][name] = item
                if short:
                    res['errors'].append(f'{name}: {item["status"]}')
                save_copy(d, res)
                continue
            want = [f'{i:03d}-{l}' + ('' if l.endswith('.gz') else '.gz') for i, (_, l) in enumerate(pick)]
            script = ''.join((f'download {g} {stage}/{w}\n' if l.endswith('.gz') else f'compress-out gzip {g} {stage}/{w}\n')
                             for (g, l), w in zip(pick, want))
        else:
            v = (sec.get(name) or [''])[0].strip()
            size = int(v) * (1 if name == 'history' else 1024) if v.isdigit() else None
            item = {'kib_in_vm': size >> 10 if size is not None else None}
            if size is None:
                item['status'] = 'none (not in the VM)'
            elif size > room:
                item['status'] = 'left out (no room on the box)'
                res['errors'].append(f'{name}: {item["status"]}')
            elif size > cap:
                item['status'] = 'left out (over the budget)'
            if 'status' in item:
                res['items'][name] = item
                if size is not None:
                    res['left_out'].append(f'{name}: {path} ({size >> 10} KiB)')
                save_copy(d, res)
                continue
            want = [out]
            script = (f'compress-out gzip {path} {stage}/{out}\n' if name == 'history' else  # item 7: never raw on the box
                      f'tar-out {path} {stage}/{out} compress:gzip\n')
        if time.monotonic() - t_all > COPY_ALL_S:
            rc, text, why = 1, '', f'the copy passed {COPY_ALL_S // 60} min'
        else:
            try:
                os.mkdir(stage, 0o700)
                rc, text, why = guestfish(d, disk, script, fit, n, stage, len(want), 4096)
            except OSError as e:
                rc, text, why = 1, '', f'{e}'
        if rc == 0 and not why:
            try:
                take(stage, want)
                if out in want:  # one file: its name; a folder: the folder's
                    os.rename(f'{stage}/{out}', final)
                    os.rmdir(stage)
                else:
                    os.rename(stage, final)
                item['status'] = 'copied'
            except OSError as e:
                why = f'{e}'
        drop(stage)  # a failed or killed launch's partial files are never kept
        if item.get('status') != 'copied':
            item['status'] = f'failed: {why or "code " + str(rc)}'
            res['errors'].append(f'{name}: {item["status"]}: {clean(text[-200:]).strip()}')
        done = gf_size([final]) if item['status'] == 'copied' else 0
        if item['status'] == 'copied' and unknown:  # not 'copied': a rerun copies the item again (this one kept aside, never lost)
            item['status'] = f'copied without {unknown} files of unknown size'
        item['bytes'] = done
        cap, room = cap - done, room - done
        reserve(min(cap, room))
        res['items'][name] = item
        save_copy(d, res)
        print(f'claude-vm-guard: VM {name}: {item["status"]} ({done >> 10} KiB)')
    for x in res['left_out']:
        print(f'claude-vm-guard: left out: {x}')
    if not res['errors']:
        res['done'] = time.time()
    return save_copy(d, res) or (1 if res['errors'] else 0)


def save_copy(d, res):
    with open(f'{d}/vm-copy.json.part', 'w') as f:
        json.dump(res, f)
    os.replace(f'{d}/vm-copy.json.part', f'{d}/vm-copy.json')
    return 0


def incident_folder(args):
    """reset's folder (plan-fix 5): the one whose trip.json time is the trip file's, else a new <stamp>-reset."""
    if args:
        return 'usage: claude-vm-guard.py incident-folder'
    try:
        with open(TRIPPED) as f:
            trip = json.load(f)
        assert isinstance(trip, dict)
    except (OSError, ValueError, AssertionError):
        trip = {}
    try:
        names = sorted((x for x in os.listdir(INCIDENTS) if FOLDER.fullmatch(x)), reverse=True)
    except FileNotFoundError:
        names = []
    for x in names:
        try:
            with open(f'{INCIDENTS}/{x}/trip.json') as f:
                if trip.get('time') is not None and json.load(f).get('time') == trip['time']:
                    print(x)
                    return 0
        except (OSError, ValueError, AttributeError):
            continue
    x = new_folder(time.time(), '-reset')
    with open(f'{INCIDENTS}/{x}/trip.json', 'w') as f:
        json.dump({'time': trip.get('time'), 'why': trip.get('why'), 'rebuild': trip.get('rebuild'), 'result': None,
                   'test': False, 'mode': 'reset', 'from': 'the trip file'}, f)
    print(x)
    return 0



# --- W114: `claude-vm-guard incident`: one read of an outage (reads only) ---

QEMU_LOG = E('GUARD_QEMU_LOG', f'/var/log/libvirt/qemu/{VM_NAME}.log')
QEMU_TIME = re.compile(r'(\d{4}-\d\d-\d\d \d\d:\d\d:\d\d)(?:\.\d+)?([+-]\d{4}):\s*(.*)')


def rec_event(j):
    """A record line as (time, text), or None for the lines an outage read does not need."""
    t, x = j.get('time'), lambda a: list(a) + ['', '', '']
    # triage 1 item 2: a line fed to the judge (the VM's stream, a lookup, a tick: each has 't', and feed gives it
    # 'now') is never the guard's own act, whatever else it holds (root in the VM can send any keys)
    if not isinstance(t, (int, float)) or 't' in j or 'now' in j:
        return None
    if j.get('guard') == 'started':
        return t, f"guard started (GUARD_ACT={j.get('act')}{', a trip stands' if j.get('tripped') else ''})"
    if j.get('guard') == 'refused':
        return t, f"guard refused to start: {j.get('why')}"
    if 'act' in j and isinstance(j['act'], list):
        a = x(j['act'])
        return t, {'regrade': f"TRIP, worse than the silence before it: {a[1]}{' (the VM own act: reset --rebuild)' if a[2] is True else ''}",
                   'trip': f"TRIP: {a[1]}{' (the VM own act: reset --rebuild)' if a[2] is True else ''}",
                   'alert': f'weak alert {a[1]}: {a[2]}', 'log': f'maintenance log {a[1]}: {a[2]}'}.get(a[0])
    for k in ('test', 'drill'):  # item 13: named by what it was (verify looks for a test trip, not an alert)
        if isinstance(j.get(k), list) and j[k][:1] in (['trip'], ['alert']):
            a = x(j[k])
            return t, f'{k} trip (verify): {a[1]}' if a[0] == 'trip' else f'{k} weak alert (verify) {a[1]}: {a[2]}'
    if 'trip_result' in j:
        return t, f"trip result: {j['trip_result']}; folder {j.get('incident')}"
    if 'reset' in j:
        return t, f"reset {j['reset']}: the VM logs copy: {j.get('copy')}"
    if 'start' in j:
        return t, f"claude-vm start: {j['start']}"
    if 'incident' in j and ('error' in j or 'skipped' in j):
        return t, f"incident {j['incident'] or '(no folder)'}: {'copy error: ' + str(j['error']) if 'error' in j else 'skipped: ' + str(j['skipped'])}"
    return None


def folder_event(name):
    d = f'{INCIDENTS}/{name}'
    with open(f'{d}/trip.json') as f:
        trip = json.load(f)
    t = trip.get('time') if isinstance(trip.get('time'), (int, float)) else os.stat(d).st_mtime
    has = []
    for j, w in (('copy.json', 'box copy'), ('vm-copy.json', 'VM logs')):
        try:
            with open(f'{d}/{j}') as f:
                c = json.load(f)
            has.append(f"{w}: {'skipped (' + str(c['skipped']) + ')' if c.get('skipped') else 'done' if c.get('done') else 'errors: ' + '; '.join(map(str, c.get('errors', [])))}")
        except FileNotFoundError:
            has.append(f'{w}: none' if j == 'vm-copy.json' else f'{w}: copy not finished')
    return t, f'incident folder {name} ({du(d) / (1 << 20):.1f} MiB): ' + ', '.join(has)


def incident_report(args):
    days, full = 7, '--full' in args
    a = [x for x in args if x != '--full']
    if a[:1] == ['--since'] and len(a) == 2 and a[1].isdigit() and 1 <= int(a[1]) <= 3650:
        days = int(a[1])
    elif a or args.count('--full') > 1:
        return 'usage: claude-vm-guard incident [--since <days 1-3650>] [--full]'
    since, ev, bad, seen = time.time() - days * 86400, [], [], set()

    def source(what, fn):  # each source in its own try: one that fails is named, the others still read
        try:
            fn()
        except Exception as e:
            bad.append(f'cannot read {what}: {type(e).__name__}: {e}')

    def folder_time(x):  # its name's UTC time (the trip's, or the reset's for a -reset folder)
        return datetime.datetime.strptime(x[:16], '%Y%m%dT%H%M%SZ').replace(tzinfo=datetime.timezone.utc).timestamp()

    def take(lines):  # triage 1 item 8: streamed; a line out of the window is dropped before it is kept or parsed
        for l in lines:
            l = l.rstrip('\n')
            try:
                j = json.loads(l)
                t = j.get('time')
            except (ValueError, AttributeError):
                continue
            if not isinstance(t, (int, float)) or t < since or (h := hash(l)) in seen:
                continue  # seen: the same line in the live record and an incident's copy
            seen.add(h)
            try:
                e = rec_event(j)
            except (AttributeError, TypeError):
                continue
            if e and e[1]:
                ev.append(e)

    def records():
        for p in (f'{LOGDIR}/record.jsonl.1', f'{LOGDIR}/record.jsonl'):
            try:
                with open(p, errors='replace') as f:
                    take(f)
            except FileNotFoundError:
                pass
        # a folder made over a day before the window is never opened (its record copies end at its trip)
        names = sorted(x for x in os.listdir(INCIDENTS) if FOLDER.fullmatch(x) and folder_time(x) >= since - DAY) if os.path.isdir(INCIDENTS) else []
        for x in names:
            for g in ('record.jsonl.1.gz', 'record.jsonl.gz'):
                if os.path.exists(f'{INCIDENTS}/{x}/{g}'):  # a missing one is absent (no older file, copy not done)
                    source(f'{INCIDENTS}/{x}/{g}', lambda: _gztake(f'{INCIDENTS}/{x}/{g}', take))
        for x in names:  # after the record lines: at the same second the trip comes first
            source(f'{INCIDENTS}/{x}', lambda: ev.append(folder_event(x)))

    def journal(what, args, keep=lambda l: True):
        r = subprocess.run(['journalctl', '--no-pager', '-q', '-o', 'short-unix', '--since', f'-{days}d'] + args,
                           capture_output=True, text=True, errors='replace', timeout=120)
        if r.returncode == 1 and '--grep' in ' '.join(args) and not r.stdout.strip() and not r.stderr.strip():
            return  # A105: journalctl --grep exits 1, silent, when no line matches (a box with no OOM kill)
        if r.returncode:
            raise OSError(f'journalctl code {r.returncode}: {r.stderr.strip()[:200]}')
        for l in r.stdout.splitlines():
            t, _, rest = l.partition(' ')
            try:
                if keep(rest):
                    ev.append((float(t), f'{what}: {rest}'))
            except ValueError:
                pass

    def boots():  # each box boot; for the one before it, how it ended (journald's last word at a clean stop)
        r = subprocess.run(['journalctl', '--list-boots', '-o', 'json', '--no-pager'], capture_output=True, text=True, timeout=60)
        if r.returncode:
            raise OSError(f'journalctl --list-boots code {r.returncode}')
        bl = json.loads(r.stdout or '[]')
        for i, b in enumerate(bl):
            ev.append((b['first_entry'] / 1e6, 'box booted'))
            if i < len(bl) - 1:
                last = run_cmd(['journalctl', f"_BOOT_ID={b['boot_id']}", '-n', '1', '-o', 'cat', '--no-pager'], 60) or ''
                ev.append((b['last_entry'] / 1e6, 'box stopped: clean shutdown' if 'Journal stopped' in last
                           else 'box stopped: no clean shutdown (power cut, crash or freeze)'))

    def qemu():
        for p in [QEMU_LOG, QEMU_LOG + '.1'] + [f'{QEMU_LOG}.{i}.gz' for i in range(2, 10)]:
            if not os.path.lexists(p):
                continue
            sig = None
            for l in _gzlines(p) if p.endswith('.gz') else _lines(p):
                if 'terminating on signal' in l:
                    sig = l.strip()[:160]
                m = QEMU_TIME.match(l)
                if m and ('starting up' in m[3] or 'shutting down' in m[3]):
                    t = datetime.datetime.strptime(m[1] + m[2], '%Y-%m-%d %H:%M:%S%z').timestamp()
                    ev.append((t, 'VM qemu: ' + ('starting up' if 'starting up' in m[3] else m[3].strip()[:80]) +
                               (f' ({sig})' if sig and 'shutting down' in m[3] else '')))
                    sig = None

    source(f'the record ({LOGDIR})', records)
    source('the guard unit journal', lambda: journal('guard unit', ['-u', 'claude-vm-guard.service']))
    source('the libvirtd journal', lambda: journal('libvirtd', ['-u', 'libvirtd.service', '-p', 'warning']))
    source('the hook journal', lambda: journal('qemu hook', ['-t', 'claude-vm-hook']))
    # plan-fix 10: the kernel's lines of every boot (-k would keep only this one)
    # item 9: journalctl picks the lines (the fence's drop lines alone are up to 1.7 million a day)
    source('the kernel journal', lambda: journal('kernel', ['_TRANSPORT=kernel', '--grep=Out of memory|oom-kill'], lambda l: (
        'Out of memory' in l or 'oom-kill' in l) and 'qemu' in l))
    source('the box boots', boots)
    source(QEMU_LOG, qemu)
    for b in bad:
        print(clean(b)[:None if full else 160])
    for t, text in sorted((e for e in ev if e[0] >= since), key=lambda e: e[0]):  # stable: same second, source order
        line = clean(time.strftime('%Y-%m-%d %H:%M:%S ', time.localtime(t)) + str(text).replace('\n', ' '))
        print(line if full else line[:160])
    if not ev and not bad:
        print(f'nothing in the last {days} days')
    return 0


def _lines(p):
    with open(p, errors='replace') as f:
        return f.read().splitlines()


def _gzlines(p):
    with gzip.open(p, 'rt', errors='replace') as f:
        return f.read().splitlines()


def _gztake(p, take):
    with gzip.open(p, 'rt', errors='replace') as f:
        take(f)


def gf_selftest(args):
    """install's check (triage 2): one launch in vm-copy's cage, as an item's (a disk and the appliance bound in
    read only under the hidden /var, a staging folder read-write), on a blank 1 MiB disk: it reads the disk's device
    into the staging folder. Exit 1, with why, when anything in that chain fails on this box."""
    if args:
        return 'usage: claude-vm-guard.py gf-selftest'
    os.makedirs(LOGDIR, mode=0o750, exist_ok=True)
    d = tempfile.mkdtemp(prefix='.gf-selftest-', dir=LOGDIR)
    try:
        disk, stage = f'{d}/scratch.qcow2', f'{d}/stage'
        r = subprocess.run(['qemu-img', 'create', '-q', '-f', 'qcow2', disk, '1M'], capture_output=True, text=True,
                           errors='replace', timeout=60)
        if r.returncode:
            print(f'claude-vm-guard: the libguestfs self-test failed: qemu-img create: {clean(r.stderr[-300:]).strip()}')
            return 1
        os.mkdir(stage, 0o700)
        rc, text, why = guestfish(d, disk, f'run\ndownload /dev/sda {stage}/sda\n', 4 << 20, 0, stage, 1, 4096, False)
        if not rc and not why:
            try:
                take(stage, ['sda'])
            except OSError as e:
                why = f'{e}'
        if not rc and not why:
            why = cage_probe(disk, stage)
        if rc or why:
            # A105: the error lines (qemu's own included), not only libguestfs's last generic one
            errs = [l for l in text.splitlines() if re.search(r'error|could not|cannot|denied|not permitted', l, re.I)]
            print(f'claude-vm-guard: the libguestfs self-test failed: {why or "code " + str(rc)}: {clean(" | ".join(errs[:3]) or text[-300:])[:500].strip()}')
            return 1
        return 0
    finally:
        shutil.rmtree(d, ignore_errors=True)


# W118.6: the cage's write probe, run by /bin/sh (dash) in the cage: `true`, a regular builtin, whose failed
# redirection fails only that command (`:` is a special builtin: there a failed redirection ends the whole shell,
# so the first refused path would end the probe with nothing said). Each place a launch must not write in, then the
# appliance ($2) and the staging folder ($1), the one place it may, then the scratch disk itself ($3, bound read
# only at its own path; W118 triage 1 item 8: `>>` adds nothing to it): only "$1" may be printed.
PROBE_SH = ('for p in / /etc /dev /dev/shm /run /var /usr /root /home "$2" "$1"; do '
            'true 2>/dev/null >"$p/.cage-probe" && rm -f "$p/.cage-probe" && echo "$p"; done; '
            'true 2>/dev/null >>"$3" && echo "$3"; true')


def cage_probe(disk, stage):
    """None when, in the cage, only the staging folder took a write; else why."""
    try:
        r = subprocess.run(cage(f'claude-vm-copy-{os.getpid()}-probe', disk, stage) + ['/bin/sh', '-c', PROBE_SH, 'sh', stage, APPLIANCE, disk],
                           stdin=subprocess.DEVNULL, capture_output=True, text=True, errors='replace', timeout=LAUNCH_MAX + 60)
    except (OSError, subprocess.SubprocessError) as e:
        return f'the cage write probe did not run: {e}'
    if r.returncode == 0 and r.stdout == f'{stage}\n':
        return None
    bad = [x for x in r.stdout.splitlines() if x != stage]
    if bad:
        return f'the cage lets a launch write in: {clean(" ".join(bad))[:300]}'
    return f'the probe could not write in its own staging folder: {clean((r.stdout + r.stderr)[-300:]).strip() or "code " + str(r.returncode)}'


SUBS = {'incident-folder': incident_folder, 'vm-copy': vm_copy, 'incident': incident_report, 'gf-selftest': gf_selftest}



def beat_after(t):
    """claude-vm start: a beat of the VM taken after epoch t (the box's own `now`) is in the record's last 4 MiB."""
    for p in (f'{LOGDIR}/record.jsonl', f'{LOGDIR}/record.jsonl.1'):
        try:
            with open(p, 'rb') as f:
                f.seek(max(0, os.fstat(f.fileno()).st_size - (4 << 20)))
                for l in f:
                    try:
                        j = json.loads(l) if b'"beat"' in l else None
                        if isinstance(j, dict) and j.get('t') == 'beat' and j.get('now', 0) > t:
                            return True
                    except (ValueError, TypeError, RecursionError):  # a cut line, or none of the guard's
                        continue
        except OSError:
            continue
    return False


def main():
    if len(sys.argv) == 3 and sys.argv[1] in ('trip-kind', 'trip-why'):
        return print(trip_read(sys.argv[2])[sys.argv[1] == 'trip-why'])
    if len(sys.argv) == 3 and sys.argv[1] == 'beat-after':
        sys.exit(0 if beat_after(float(sys.argv[2])) else 1)
    if sys.argv[1:2] == ['replay']:
        st, do = new_state(), '--act' in sys.argv
        for l in sys.stdin:
            if l.strip():
                ev = json.loads(l)
                ev.setdefault('maint', False), ev.setdefault('drill', False)
                acts = judge(st, ev)
                for a in acts:
                    print(json.dumps(list(a)), flush=True)
                if do:
                    act(acts, ev)
        for t in COPYING:
            t.join(COPY_MAX_S + 90)
        for t in SENDING:
            t.join(100)
        return
    if sys.argv[1:2] == ['incident-copy'] and len(sys.argv) in (3, 4):
        sys.exit(incident_copy(sys.argv[2], sys.argv[3:] != ['--no-journal']))
    if sys.argv[1:2] in (['incident-folder'], ['vm-copy'], ['incident'], ['gf-selftest']):
        sys.exit(SUBS[sys.argv[1]](sys.argv[2:]))
    if sys.argv[1:] != ['run'] or not VM_IP:
        sys.exit('usage: claude-vm-guard run (from claude-vm-guard.sh) | replay [--act]')
    if not IPV4.fullmatch(HOST_IP) or any(int(x) > 255 for x in HOST_IP.split('.')):
        # triage 2 item 6: without the bridge's address the VM's lookups would each become a connend line again
        why = f'HOST_IP is not an IPv4 address ({clean(HOST_IP)[:40]!r}): claude-vm-guard.sh exports it from the conf'
        record({'time': time.time(), 'guard': 'refused', 'why': why})
        sys.exit(f'claude-vm-guard: {why}')
    g = Guard()
    record({'time': time.time(), 'guard': 'started', 'act': ACT, 'tripped': g.st['tripped']})
    for target, args in ((stream_reader, ()), (ticker, ()),
                         (follow, (['journalctl', '-f', '-n', '0', '-o', 'cat', '-t', 'dnsmasq'], parse_dnsmasq)),
                         (follow, (['journalctl', '-k', '-f', '-n', '0', '-o', 'cat'], parse_kernel)),
                         (follow, (['conntrack', '-E', '-e', 'NEW', '-s', VM_IP, '-o', 'timestamp'], parse_conn)),
                         # W114: each flow's end with its byte counts; a larger buffer (an ENOBUFS loss is told)
                         (follow, (['conntrack', '-E', '-e', 'DESTROY', '-s', VM_IP, '-o', 'timestamp', '-b', '8388608'],
                                   parse_connend))):
        threading.Thread(target=target, args=(g, *args), daemon=True).start()
    threading.Thread(target=flows, daemon=True).start()
    threading.Event().wait()


if __name__ == '__main__':
    main()
