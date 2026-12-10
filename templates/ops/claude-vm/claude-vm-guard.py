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
import copy, json, os, re, signal, socket, subprocess, sys, threading, time
import xml.etree.ElementTree as ET

E = os.environ.get
VM_NAME, VM_IP, ACT = E('VM_NAME', 'claude-vm'), E('VM_IP', ''), E('GUARD_ACT', 'stop')
ALLOW = (E('ALLOW_DOMAINS') or '').split()
RUN, STATE, LOGDIR = E('GUARD_RUN', '/run/selfhost-box'), E('GUARD_STATE', '/var/lib/selfhost-box'), E('GUARD_LOG', '/var/log/claude-vm-guard')
TRIPPED, ARMED = f'{STATE}/claude-vm-guard.tripped', f'{STATE}/claude-vm-guard.armed'
EXPECT = f'{STATE}/claude-vm-guard.expect'  # the wall, rules and folders every VM restart must keep (kept across guard restarts)
MAINT, DRILL, STARTED = f'{RUN}/claude-vm-guard.maint', f'{RUN}/claude-vm-guard.drill', f'{RUN}/claude-vm.started'
TEST = f'{RUN}/claude-vm-guard.test'  # verify's real trip: the VM stopped, a log line instead of the alert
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
UNIT = re.compile(r'claude-(rc|tmux)@[A-Za-z0-9._-]+\.service|claude-vm-verify-[0-9a-f]{8}-[a-z]+\.service')
TMUX_UNIT = re.compile(r'claude-tmux@[A-Za-z0-9._-]+\.service|claude-vm-verify-[0-9a-f]{8}-status\.service')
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


def dpkg_chain(e):
    """A package upgrade by unattended-upgrades (dpkg in its unit's chain)."""
    c = e.get('chain') or []
    return any(p.get('exe') == '/usr/bin/dpkg' for p in c) and any(p.get('unit') in ('unattended-upgrades.service', 'apt-daily-upgrade.service') for p in c)


def allowed_name(n):
    n = n.rstrip('.').lower()
    return any(n == d or n.endswith('.' + d) for d in ALLOW)


def new_state():
    return {'base': None, 'expect': None, 'seq': None, 'last': None, 'since': None, 'bye': None, 'drops': [], 'sent': {}, 'names': [], 'tripped': False, 'cleared': {}}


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


def _dir(v):
    return f'{v[0]}:{v[1]}' if isinstance(v, list) and len(v) == 2 else 'gone' if v is None else repr(v)


def dirs_moved(old, new, across=False):
    """G52 fix 2 item 1: the watched folders (claude's binaries, its launcher, its settings) whose (device,
    inode) changed since `old`, as text; None when none did. An audit watch follows a folder, not its name,
    so a folder renamed and another put in its place leaves the watch on the old one: the beat's inodes show
    it. Across a restart of the VM only the inode counts (a device number can change with the kernel). An
    unknown baseline (None: a stream before this check) compares nothing."""
    if old is None or old == new:
        return None
    if not isinstance(old, dict) or not isinstance(new, dict):
        return f'{old!r} -> {new!r}'
    key = (lambda v: v[1] if isinstance(v, list) and len(v) == 2 else v) if across else (lambda v: v)
    ch = [f'{d}: {_dir(old.get(d))} -> {_dir(new.get(d))}' for d in sorted(set(old) | set(new)) if key(old.get(d)) != key(new.get(d))]
    return ', '.join(ch) or None


def judge(st, ev):
    """One event in, the actions out: ('trip', why, own), ('alert', kind, text), ('arm',). own: a trip for the
    VM's own act (a read, a write or a change the VM made), after which its disk is not trusted (reset
    --rebuild); not for silence, the fence or a fault of the stream or the guard (G52 hole 10). ev['now'] is its time
    (ev['mono'] its monotonic one, for silence),
    ev['maint'] and ev['drill'] the marks; a tick also has 'state' (virsh domstate), 'started' (the VM's
    start) and 'drops' (the vm_drops counter), and 'armed'."""
    now, maint, out = ev['now'], ev.get('maint', False), []
    mono = ev.get('mono', now)  # durations (silence, a bye, alert spacing, the fence's windows): no step moves it
    if st['since'] is None:
        st['since'] = mono  # silence counts from the guard's start at the earliest

    def trip(why, own=False):  # one trip until `claude-vm-guard reset` (a drill's trips are only recorded)
        if st['tripped'] or not alert_due(st, why, ev):
            return
        out.append(('trip', why, own))
        st['tripped'] = not ev.get('drill', False) and ACT != 'alert'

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
    if t == 'tick':
        running = ev.get('state') in ('running', None)  # an unknown state counts as running
        if not running:  # the next start is the host's own: a new baseline, a new stream
            st['seq'] = st['last'] = st['base'] = st['bye'] = None
            st['since'] = mono
        # a trip the disk could not keep latches only here: a VM started since (the hook saw no trip) stops again
        if st['tripped'] and running and ev.get('kept') is False and mono - st['sent'].get('unkept', -1e12) >= 60:
            st['sent']['unkept'] = mono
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
                trip(f'no word from the VM for {int(quiet)} s (the guard stream stopped)')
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
            weak('names', 'names the VM asked for and was refused: ' + ', '.join(st['names'][:20]) +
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
                weak('names', f'the VM asked for {n}, outside ALLOW_DOMAINS (refused)', NAMES_EVERY)
                st['names'] = []
        return out
    if t == 'reader':  # the box's own (a VM line never has this type): a follower that keeps ending
        weak(f'reader-{ev.get("name")}', f"the guard's {ev.get('name')} follower ({ev.get('cmd')}) keeps ending: no run of "
             f"{FOLLOW_DOWN // 60} min for {int(ev.get('down') or 0) // 60} min (claude-vm-guard record has its errors)")
        return out
    if t not in STREAM_TYPES:
        return out
    # A line of the guard stream: one sequence each connection, the beats' baseline each boot.
    if not st['base']:
        out.append(('arm',))
    st['last'] = mono
    seq, rebooting = ev.get('seq'), st['bye'] is not None and mono - st['bye'] <= GRACE
    if type(seq) is not int or seq < 1:  # else a line without one would turn the next line's check off
        trip(f'guard stream line without a sequence number (got {seq!r})')
        seq = None
    elif st['seq'] is not None and seq != st['seq'] + 1:
        if not ((maint or rebooting) and seq == 1):
            trip(f'guard stream line {st["seq"] + 1} missing (got {seq}): a line lost or the stream restarted')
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
                        trip(f'{why} changed across a restart of the VM ({k} {x[k]} -> {ev.get(k)})', True)
                if x.get('dirs') is None:  # kept before this check: the first beat's folders from now on
                    st['expect'] = x | {'dirs': ev.get('dirs')}
                elif why := dirs_moved(x['dirs'], ev.get('dirs'), across=True):
                    trip(f'a watched folder was moved or replaced across a restart of the VM ({why})', True)
        else:
            for k, why in (('boot', 'the VM rebooted without a shutdown'), ('start', 'the guard stream restarted'),
                           ('wall', "the VM's own wall changed"), ('rules', 'the audit rules changed')):
                if ev.get(k) != b[k] and k not in err:
                    trip(f'{why} ({k} {b[k]} -> {ev.get(k)})', k in ('wall', 'rules'))
            if 'dirs' not in err:
                if b.get('dirs') is None:  # a baseline from a stream before this check: the first folders seen
                    b['dirs'] = ev.get('dirs')
                elif why := dirs_moved(b['dirs'], ev.get('dirs')):
                    trip(f'a watched folder was moved or replaced ({why})', True)
        if ev.get('wall') is None and not maint:
            trip("the VM's own wall is not loaded (nft list gave nothing)", True)
        if ev.get('audit') not in (None, 'error') and ev['audit'] != 2:
            trip(f'audit is not locked in the VM (enabled {ev["audit"]})', True)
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
                    trip(f'{what}: {p} -> {v} (its audit queue was full; an event may be missing)')
                else:
                    weak(kind, f'{what}: {p} -> {v}')
            st['prev_' + k] = v
            if k == 'klost':
                st['prev_klost_boot'] = ev.get('boot')
        # Event lines the stream dropped from its full queue since its last beat the box took (told once): an
        # event the box never judged, so a fault, except under maintenance (install, verify)
        d = ev.get('dropped')
        if type(d) is int and d > 0:
            what = f"event lines the VM's stream dropped: {d} (its queue was full while the box read none; an event may be missing)"
            if maint:
                weak('dropped', what)
            else:
                trip(what)
        # A84 run 25: g52 events the socket never brought, sent from auditd's log (judged as any event): an alert,
        # since the socket drops under a flood; a log the stream cannot read leaves only the socket: an alert too
        v, p = ev.get('missed'), st.get('prev_missed')
        if type(v) is int and type(p) is int and v > p:
            weak('missed', f"guard events the VM's audit socket dropped and its log brought: {p} -> {v}")
        st['prev_missed'] = v
        lg = ev.get('log')
        if type(lg) is str and lg != 'ok' and not maint:
            weak('log', f"the VM's guard stream cannot read auditd's log ({lg}): a flood may hide an event")
        return out
    if t == 'bye':
        if ev.get('stopping'):
            st['bye'] = mono
        elif not maint:
            trip('the guard stream was stopped while the VM runs')
        return out
    if t == 'audit-lost':
        if not maint and not rebooting:
            trip(f'the guard stream lost audit ({ev.get("why")})')
        return out
    if t == 'audit':  # a trail record (rules loaded, auditd's own): only root makes one, so the login id is enough
        if ev.get('auser') != ADMIN and not maint and not rebooting:
            trip(f'audit {ev.get("type")} in the VM: {_fields(ev)}', True)
        return out
    # t == 'event'
    adm = admin_event(ev)
    skip = (ADMIN_SKIP | ({'g52-bin', 'g52-run'} if maint else set()) | ({'g52-cred', 'g52-bin', 'g52-run'} if admin_cred(ev, st, mono) else set())) if adm else set()
    if adm and not set(ev.get('keys') or []) - skip:
        return out
    who = f'{ev.get("exe")} (pid {ev.get("pid")}, {" <- ".join(str(p.get("exe") or p.get("pid")) for p in ev.get("chain") or [])})'
    loaders = sorted({str(v) for p in ev.get('chain') or [] if isinstance(p, dict) for v in p.get('env') or []})
    if loaders:
        who += f', started with {" ".join(loaders)}'
    paths = ', '.join(p for p in ev.get('paths') or [] if p)
    for k in ev.get('keys') or []:
        if k in skip:
            continue
        if k == 'g52-cred' and not (same_proc(ev) and (claude_chain(ev.get('chain')) or systemd_env(ev))):
            trip(f'the sign-in read by {who}: {paths}', True)
        elif k == 'g52-mem':
            if ev.get('success') == 'yes':
                trip(f'a memory read done ({ev.get("syscall")}) by {who}', True)
            else:  # fix 1 item 13: ptrace_scope 3 refused it (strace or a debugger in a session tries it): no harm done
                weak('mem', f'a memory read tried and refused ({ev.get("syscall")}) by {who}')
        elif k == 'g52-guard':
            if dpkg_chain(ev):
                weak('guard-dpkg', f'a package upgrade wrote a guard file: {paths}')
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
            mod = f' ({ev.get("module")})' if ev.get('module') else ''
            how = ' (refused)' if ev.get('success') == 'no' else ''
            weak('mod', f'a kernel module{mod} loaded or removed{how} in the VM by {who}')
    return out


def _fields(ev):
    return ' '.join(f'{k}={v}' for k, v in list(ev.get('fields', {}).items())[:8])[:300]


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


def _send(key, text):
    try:
        subprocess.run([ALERT, 'alert', key, text], timeout=60, check=False)
    except (OSError, subprocess.TimeoutExpired) as e:
        print(f'claude-vm-guard: alert not sent ({e}): {text}', file=sys.stderr)


def alert(key, text):
    """In a thread of its own: a slow healthchecks (curl retries, up to 60 s) must not hold the lock, so a trip
    behind a weak alert still pulls the plug within seconds. A guard killed mid-send loses it: claude-vm-check
    then says the trip once a day."""
    t = threading.Thread(target=_send, args=(key, text), daemon=True)
    t.start()
    SENDING.append(t)
    SENDING[:] = [x for x in SENDING if x.is_alive()]


def mark_age(path, now):
    try:
        m = os.stat(path).st_mtime
    except OSError:
        return None
    return now - m if now >= m else None  # a mark from the future counts as none


def pull_plug(why, now, own=False):
    """The state file first (the hook then refuses a start), then destroy; qemu killed if virsh fails. A state
    file that cannot be written (disk full) never holds back the destroy."""
    kept = ''
    try:
        os.makedirs(STATE, exist_ok=True)
        with open(TRIPPED + '.new', 'w') as f:
            f.write(json.dumps({'time': now, 'why': why, 'rebuild': bool(own)}) + '\n')
        os.replace(TRIPPED + '.new', TRIPPED)
    except OSError as e:
        kept = f' (the trip could not be kept, {e}: the VM could be started again)'
    done = _destroy()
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
    now, drill = ev['now'], ev.get('drill', False)
    for a in actions:
        if a[0] == 'arm':
            try:
                if not os.path.exists(ARMED):
                    os.makedirs(STATE, exist_ok=True)
                    open(ARMED, 'w').close()
            except OSError as e:  # never holds back a trip in the same line
                record({'time': now, 'error': f'cannot write {ARMED}: {e}'})
            continue
        if drill:
            record({'time': now, 'drill': list(a)})
            continue
        if ev.get('test'):  # verify's real trip: the plug pulled; healthchecks gets a log line, the owner no alert
            record({'time': now, 'test': list(a)})
            if a[0] == 'trip':
                alert('+', f'Claude VM guard test (claude-vm verify): {a[1]}; {pull_plug("verify's test trip: " + a[1], now, len(a) > 2 and a[2])}. Nothing to do.')
            continue
        record({'time': now, 'act': list(a), 'mode': ACT})
        if a[0] == 'log':  # W113: a weak sign under the maintenance mark: healthchecks' log only
            alert('+', f'during install or verify (maintenance mark): {a[2]}')
        elif a[0] == 'alert':
            alert(a[1], a[2])
        elif ACT == 'alert':  # only that word keeps the VM running; any other value stops it
            alert('-', f'Claude VM tripwire (GUARD_ACT={ACT}: the VM keeps running): {a[1]}')
        else:
            own = len(a) > 2 and a[2]
            how = pull_plug(a[1], now, own)
            alert('-', f'Claude VM stopped: {a[1]}; {how}. Do now: claude.ai, Settings, sign out of all devices. ' + (
                "Then, at the PC: ssh box 'sudo claude-vm-guard reset --rebuild' (the VM's disk is not trusted after "
                'its own act: a new VM through the install, then deploy keys, sign-in, verify and enable as at the '
                'first install, about an hour; work since the last bundle stays only in the old disk, kept aside)'
                if own else "Then, at the PC: ssh box 'sudo claude-vm-guard reset'") +
                ", then sign in again: ssh -t box 'claude-vm signin' (token mode: a new token, claude-vm set-token)")


# --- reading ---

class Guard:
    def __init__(self):
        self.lock, self.st = threading.Lock(), new_state()
        self.st['tripped'] = os.path.exists(TRIPPED)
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
            x0 = copy.deepcopy(self.st['expect'])  # judge may change it in place (a maintenance beat with an error)
            try:
                acts = judge(self.st, ev)
            except Exception as e:  # a line it cannot judge (only root in the VM could send one, or a guard bug)
                why = f'the guard could not judge a line ({type(e).__name__}: {e}): {json.dumps(ev, default=str)[:200]}'
                acts = [] if self.st['tripped'] or not alert_due(self.st, why, ev) else [('trip', why)]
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
            p = subprocess.Popen(cmd, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, encoding='utf-8', errors='replace')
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


QUERY = re.compile(r'query\[\w+\] (\S+) from (\S+)')


def parse_dnsmasq(l):
    m = QUERY.search(l)
    return {'t': 'dns', 'name': m[1], 'from': m[2]} if m else None


def parse_kernel(l):
    return {'t': 'drop', 'line': l[:400]} if 'claude-vm-drop ' in l else None


def parse_conn(l):
    return {'t': 'conn', 'line': l[:400]} if l else None


def main():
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
        for t in SENDING:
            t.join(70)
        return
    if sys.argv[1:] != ['run'] or not VM_IP:
        sys.exit('usage: claude-vm-guard run (from claude-vm-guard.sh) | replay [--act]')
    g = Guard()
    record({'time': time.time(), 'guard': 'started', 'act': ACT, 'tripped': g.st['tripped']})
    for target, args in ((stream_reader, ()), (ticker, ()),
                         (follow, (['journalctl', '-f', '-n', '0', '-o', 'cat', '-t', 'dnsmasq'], parse_dnsmasq)),
                         (follow, (['journalctl', '-k', '-f', '-n', '0', '-o', 'cat'], parse_kernel)),
                         (follow, (['conntrack', '-E', '-e', 'NEW', '-s', VM_IP, '-o', 'timestamp'], parse_conn))):
        threading.Thread(target=target, args=(g, *args), daemon=True).start()
    threading.Event().wait()


if __name__ == '__main__':
    main()
