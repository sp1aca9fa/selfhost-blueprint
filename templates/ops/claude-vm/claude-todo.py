#!/usr/bin/env python3
"""claude-todo.py (A142): the box's judgement on phone sessions' to-do entries, run as claude-push; claude-todo.sh does
what needs a key. Commands:
  tick                          the whole step, called last in claude-push.py's tick: asks each top repo of the VM for its
                                entries (20 s a repo, 90 s in all: a slow or hostile repo stops only itself), has them
                                filed, sends each result, and the stamp `todo-ok` when filing works. With no entry the
                                list is checked every 3 minutes. Its only output is the journal and two state files.
  check <commit> <mirror>       is the list on that commit clean: clean | built <commit> | waiting <code>
  file <commit> <repo> <key> <mirror>   the entry (base64, stdin) filed on that commit:
                                commit <sha> <id> | filed <id> (it is in the ledger) | refused <code> | waiting <code>
The list code is node, and runs as another user behind a socket (claude-todo.mjs): this only sends it the list's files
and one entry, builds the commit from its answer, and then gate() judges the commit, read back from git, as if the
answer came from an enemy. refused = the entry's own fault, final. waiting = the list, GitHub or this box: tried again
each minute, and claude-vm-check alerts after 30 minutes (not for the day's cap).
Off switch: /etc/selfhost-box/claude-push/todo-off (any content): nothing is asked or filed, the VM's stamp goes stale
and its sessions fall back to the tap. A first line `by install ...` alerts daily; the owner's does not."""
import base64, binascii, json, os, re, signal, socket, stat, subprocess, sys, time, unicodedata

R = os.environ.get('BOX_ROOT', '')
HOME = R + '/var/lib/claude-push'
OFF = R + '/etc/selfhost-box/claude-push/todo-off'
SOCK = R + '/run/claude-todo/filer.sock'
INBOX = R + '/var/lib/claude-push-inbox'
STATE, WATCH = HOME + '/state/todo.json', HOME + '/state/todo-watch'
HERE = os.path.dirname(os.path.realpath(__file__))
PATH = os.environ.get('PATH', '/usr/bin:/bin')

T_REPO, T_ALL, T_SEND, T_FILER = 20, 90, 10, 20  # seconds: a repo asked, the whole step, results to a repo, one filer call
PROBE = 170                                      # s between checks with no entry (every third minute's tick)
T_REFUSED = 120                                  # s an entry's push is refused before the stamp is withheld
DAY_CAP = 500                                    # entries a day, all repos: stops a runaway session; every session shares it, so far above a busy day
ANSWER_MAX = 16 << 20
INDEX, WAITING, DONE, LEDGER = 'global-actions.md', 'global-waiting.md', 'global-actions-done.md', 'actions/vm-direct.txt'
LASTS = ('actions/.last-index', 'actions/.last-global-waiting')
WHO = 'Claude VM to-dos <claude-todo@box.invalid>'

rx = lambda p: re.compile(p).fullmatch
NAME, VMKEY, HEX40 = rx(r'(?!.*\.\.)[A-Za-z0-9][A-Za-z0-9._-]{0,99}'), rx(r'[0-9]{10}-[0-9a-f]{16}'), rx(r'[0-9a-f]{40}')
CODE, LINE = rx(r'[a-z][a-z0-9-]{0,39}'), rx(r'(?:filed [A-Za-z0-9][A-Za-z0-9-]{0,39}|(?:refused|waiting) [a-z][a-z0-9-]{0,39})')
ITEM, DETAIL = rx(r'actions/([A-Za-z0-9][A-Za-z0-9-]*)\.md'), rx(r'actions/detail/([A-Za-z0-9][A-Za-z0-9-]*)\.md')
LISTPATH = rx(r'global-[a-z-]+\.md|actions/(?:detail/)?[A-Za-z0-9._-]+')
ROW = rx(r'([0-9]{10}-[0-9a-f]{16}) (\S+) (new|note|answer|done) ([A-Za-z0-9][A-Za-z0-9-]*) ([0-9]{4}-[0-9]{2}-[0-9]{2})')


def log(t): print(f'claude-todo: {t}', file=sys.stderr, flush=True)


class Waiting(Exception):
    """The entry waits; args[0] is the code."""


class Gate(Exception):
    """The commit is not one this may push; args[0] says why (the journal's)."""


# --- git, on the mirror only: no config but the mirror's, no hook, no transport ---

def git(m, *args, inp=None):
    env = {'PATH': PATH, 'HOME': HOME, 'LC_ALL': 'C', 'GIT_CONFIG_NOSYSTEM': '1', 'GIT_CONFIG_GLOBAL': '/dev/null',
           'GIT_ATTR_NOSYSTEM': '1', 'GIT_TERMINAL_PROMPT': '0', 'GIT_NO_REPLACE_OBJECTS': '1'}
    p = subprocess.run(['git', '-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', '-c', 'core.attributesFile=/dev/null',
                        '-c', 'protocol.allow=never', '-C', m, *args], input=inp, stdin=None if inp is not None else subprocess.DEVNULL,
                       stdout=subprocess.PIPE, env=env, timeout=60)
    if p.returncode != 0:
        raise RuntimeError(f'git {args[0]} failed ({p.returncode})')
    return p.stdout


def blob(m, rev, path):
    """A file's bytes at rev, or None when it is not there."""
    out = git(m, 'ls-tree', '-z', '--full-tree', rev, '--', path)
    return git(m, 'cat-file', 'blob', out.split(b'\t')[0].split(b' ')[2].decode()) if out else None


def list_files(m, rev):
    """The list's files at rev, {path: bytes}: the only part of that private repo the filer gets. A link, or a file in
    actions/ with a name no item has, is a list that a person must look at. A folder in actions/ other than detail/ is
    no part of the list: left out, as its build and check do."""
    paths, shas = [], []
    for e in git(m, 'ls-tree', '-r', '-z', '--full-tree', rev, '--', INDEX, WAITING, DONE, 'actions').split(b'\0')[:-1]:
        meta, _, p = e.partition(b'\t')
        mode, _, sha = meta.split(b' ')
        p = p.decode('utf-8', 'replace')
        if mode not in (b'100644', b'100755') or not LISTPATH(p):
            if p.count('/') > 1:
                continue
            raise Waiting('list-not-clean')
        paths.append(p)
        shas.append(sha)
    if INDEX not in paths:
        raise Waiting('list-not-clean')
    out, i, files = git(m, 'cat-file', '--batch', inp=b'\n'.join(shas) + b'\n'), 0, {}
    for p, sha in zip(paths, shas):
        j = out.index(b'\n', i)
        got, kind, size = out[i:j].split(b' ')
        if got != sha or kind != b'blob':
            raise RuntimeError('cat-file answered out of order')
        files[p] = out[j + 1:j + 1 + int(size)]
        i = j + 2 + int(size)
    return files


# --- the filer, another user's process behind its socket ---

def connect():
    """A connection to claude-todo.socket, which starts one filer for it."""
    # through the folder's descriptor: a socket path may hold 107 bytes at most, and a test root's is longer
    d = os.open(os.path.dirname(SOCK), os.O_PATH | os.O_DIRECTORY | os.O_CLOEXEC)
    s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    try:
        s.settimeout(T_FILER)
        s.connect(f'/proc/self/fd/{d}/{os.path.basename(SOCK)}')
        return s
    except OSError:
        s.close()
        raise
    finally:
        os.close(d)


def ask(req):
    """One request to the filer: its answer, a dict with code ok, refused or waiting. Anything else is a Waiting."""
    end = time.monotonic() + T_FILER
    try:
        s = connect()
    except OSError as e:
        log(f'no filer on its socket: {e.strerror or e}')
        raise Waiting('filer-away')
    try:
        with s:
            s.sendall(json.dumps(req, separators=(',', ':')).encode('ascii') + b'\n')
            out = bytearray()
            while not out.endswith(b'\n'):
                s.settimeout(max(0.01, end - time.monotonic()))
                b = s.recv(1 << 20)
                if not b or len(out) > ANSWER_MAX or time.monotonic() > end:
                    break
                out += b
    except OSError as e:
        log(f'the filer stopped in the middle: {e.strerror or e}')
        raise Waiting('filer-failed')
    try:
        j = json.loads(out)
        if j['v'] == 1 and (j['code'] == 'ok' and isinstance(j['files'], dict) or j['code'] in ('refused', 'waiting') and CODE(j['why'])):
            return j
    except (ValueError, KeyError, TypeError):
        pass
    log('the filer gave no answer, or one that is not its form')
    raise Waiting('filer-failed')


def pack(files): return {p: base64.b64encode(b).decode('ascii') for p, b in files.items()}


def commit(m, parent, files, msg, now):
    """A commit on parent with the filer's changed files: made with fast-import (no index, no work tree)."""
    s = [f'commit refs/todo/new\ncommitter {WHO} {now} +0000\ndata {len(msg)}\n{msg}\nfrom {parent}\n'.encode('ascii')]
    for p, data in sorted(files.items()):
        if not LISTPATH(p) or '..' in p.split('/'):
            raise Gate('a path that is not the list\'s')  # before git reads it: a name may end fast-import's line
        if data is None:
            s.append(f'D {p}\n'.encode('ascii'))
            continue
        try:
            b = base64.b64decode(data, validate=True)
        except (binascii.Error, TypeError, ValueError):
            raise Gate(f'{p}: not base64')
        s.append(f'M 100644 inline {p}\ndata {len(b)}\n'.encode('ascii') + b + b'\n')
    git(m, 'fast-import', '--quiet', '--force', '--date-format=raw', inp=b''.join(s) + b'\n')
    return git(m, 'rev-parse', '--verify', 'refs/todo/new^{commit}').decode().strip()


# --- the gate (plan section 3): what one commit may hold, read from git ---

def ledger(b):
    """actions/vm-direct.txt: {key: (repo, id)} and its lines' dates."""
    if b and not b.endswith(b'\n'):
        raise Waiting('list-not-clean')
    rows = [ROW(l) for l in (b or b'').decode('utf-8', 'replace').split('\n')]
    return {r[1]: (r[2], r[4]) for r in rows if r}, [r[5] for r in rows if r]


def kept(old, new):
    """Every line of old is still in new, in order (lines were only added)."""
    it = iter(new.split(b'\n'))
    return all(any(n == o for n in it) for o in old.split(b'\n'))


# What the list code writes, worked out here a second time from the entry and GitHub's main, so that a filer that was
# taken over cannot write as the owner, drop their lines or change a text. The forms are actions-index.mjs's and
# claude-todo.mjs's; the box tests (claude-vm-todo-box.test.mjs, G1 to G5) hold the two to each other.

WS = '\t\n\v\f\r \u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff'  # JavaScript's \s and trim()
SP = re.compile(f'[{WS}]+')
OWNER = re.compile(f'>[{WS}]*owner(?![A-Za-z0-9_])', re.I)
REPLY = re.compile(rf'(?:>[{WS}]*)?Claude \([0-9]{{4}}-[0-9]{{2}}-[0-9]{{2}}\):')
LINK = re.compile(rf'- (?:\[([ xX])\] )?\[[^\]]+\]\(actions/([A-Za-z0-9][A-Za-z0-9-]*)\.md\)')
FIELDS = ('id', 'kind', 'title', 'date', 'status', 'group', 'blocks', 'order')
MARK_A, MARK_Z = '<!-- actions-index:start', '<!-- actions-index:end -->'
VM_GROUP = "From Claude's VM, not checked"
CLOSED = "closed from Claude's VM, not confirmed on the PC"
ANSWER = "Owner's answer via Claude's VM ("


def text(m, rev, path): return (blob(m, rev, path) or b'').decode('utf-8', 'replace')
def trim(s): return re.sub(f'^[{WS}]+|[{WS}]+$', '', s)
def solid(lines): return [l for l in lines if trim(l)]


def parse(t):
    """An item file: (header, body)."""
    l = t.split('\n')
    if l[0] != '---' or '---' not in l[1:]:
        raise Gate('an item with no header')
    end = l.index('---', 1)
    h = {k: trim(v) for k, _, v in (x.partition(':') for x in l[1:end])}
    if not set(h) <= set(FIELDS) or len(h) != end - 1:
        raise Gate('an item with a bad header')
    return h, '\n'.join(l[end + 1:])


def head_of(h): return '---\n' + ''.join(f'{k}: {h[k]}\n' for k in FIELDS if h.get(k)) + '---\n'


def waits(body):
    """An owner line comes after Claude's last reply."""
    l = body.split('\n')
    own = [i for i, x in enumerate(l) if OWNER.match(x)]
    return bool(own) and not any(REPLY.match(x) for x in l[own[-1] + 1:])


def quoted(prov, body):
    if not trim(body):
        return prov
    fence = '`' * max([3, *(len(r) + 1 for r in re.findall('`+', body))])
    return '\n'.join([prov, '', f'  {fence}', *(f'  {l}' if l else '' for l in body.split('\n')), f'  {fence}'])


def region(t):
    """An index file: (the text outside the markers, the lines between them)."""
    l = t.split('\n')
    a, z = [i for i, x in enumerate(l) if x.startswith(MARK_A)], [i for i, x in enumerate(l) if x == MARK_Z]
    if len(a) != 1 or len(z) != 1 or z[0] < a[0]:
        raise Gate('an index file without its two markers')
    return l[:a[0] + 1] + l[z[0]:], l[a[0] + 1:z[0]]


def built(files):
    """What the build writes between the markers, from the items: {index file: its lines, blank ones and order aside}."""
    items = [parse(b.decode('utf-8', 'replace')) for p, b in files.items() if ITEM(p)]
    out = {INDEX: []}
    for s in json.loads(files['actions/_config.json'])['sections']:
        mine = [(h, waits(b)) for h, b in items if h.get('kind') == s['kind']]
        put = out[INDEX]
        put.append(f"## {s['heading']}")
        if s.get('file'):
            n, w = len(mine), sum(w for _, w in mine)
            put.append(f"- {n} {'item' if n == 1 else 'items'} in [{s['file']}]({s['file']})" + (f' **(your reply waits in {w})**' if w else ''))
            put = out.setdefault(s['file'], [])
            put.append(f"## {s['heading']}")
        put += (s.get('intro') or '').split('\n')
        if not mine:
            put.append('None open.')
        for g in {h.get('group', '') for h, _ in mine} - {''}:
            put += [f'### {g}', *((s.get('groupIntros') or {}).get(g) or '').split('\n')]
        for h, w in mine:
            done, box = h.get('status') == 'done', s.get('checkbox')
            flag = ', '.join((['done'] if done and not box else []) + (['your reply waits'] if w else []))
            tail = '; '.join(([f"blocks {h['blocks']}"] if h.get('blocks') else []) + [h['date']])
            put.append(f"- {('[x] ' if done else '[ ] ') if box else ''}[{h['id']}](actions/{h['id']}.md) {h['title']} ({tail})" + (f' **({flag})**' if flag else ''))
    return {f: sorted(solid(l)) for f, l in out.items()}


def said(lines):
    """Owner lines as their item quotes them, the '>' aside: the first one starts with owner."""
    l = [re.sub(f'^>[{WS}]?', '', x) for x in lines]
    l = solid(l)
    return l if not l or OWNER.match(f'>{l[0]}') else [f'owner: {l[0]}', *l[1:]]


def owner_edits(old):
    """What the owner changed between the markers on github.com since the last build: {id: [its lines, its new status]}."""
    edits = {}
    boxes = {s['kind'] for s in json.loads(old['actions/_config.json'])['sections'] if s.get('checkbox')}
    for f, last in ((INDEX, LASTS[0]), (WAITING, LASTS[1])):
        if f not in old:
            continue
        now = region(old[f].decode('utf-8', 'replace'))[1]
        base = old.get(last, b'').decode('utf-8', 'replace').split('\n')
        was = {LINK.match(l)[2]: l for l in base if LINK.match(l)}
        seen, at = set(), None
        for l in now:
            k = LINK.match(l)
            if re.match('#{2,3} ', l):
                at = None
            elif k and k[2] in was and k[2] not in seen and (l in base or was[k[2]] not in now):
                at = k[2]
                seen.add(at)
                if l in base:
                    continue
                e, rest = edits.setdefault(at, [[], None]), lambda x: re.sub(r'^- (\[[ xX]\] )?', '', x)
                h = parse(old[f'actions/{at}.md'].decode('utf-8', 'replace'))[0]
                if rest(l) != rest(was[at]):
                    e[0] += ['owner: edited the index line to:', l]
                elif h.get('kind') not in boxes:
                    e[0] += [f'owner: ticked [{k[1]}] on the index line'] if k[1] else []
                elif ((k[1] or ' ') in 'xX') != (h.get('status') == 'done'):
                    e[1] = 'done' if (k[1] or ' ') in 'xX' else ''
                    e[0] += [] if e[1] else ['owner: unticked the box on the index line']
            elif trim(l) and at:
                edits.setdefault(at, [[], None])[0].append(l)
            elif trim(l) and l not in base and l != 'None open.':
                raise Gate('a line of the owner\'s under no item')
    return edits


def build_texts(old, new):
    """kind 'build': each item is as it was, plus the owner's own lines from the index, all of them, and their tick."""
    edits = owner_edits(old)
    for p in [p for p in new if ITEM(p)]:
        lines, status = edits.pop(ITEM(p)[1], [[], None])
        if new[p] == old[p] and not lines and status is None:
            continue
        (h, body), (h2, body2) = parse(old[p].decode('utf-8', 'replace')), parse(new[p].decode('utf-8', 'replace'))
        want = h if status is None else {**h, 'status': status}
        body, body2 = body.strip('\n'), body2.strip('\n')
        add = body2[len(body):].split('\n')
        own = said(lines)
        if head_of(h2) != head_of(want) or not body2.startswith(body) or body and add[0]:
            raise Gate(f'{p}: its text changed')
        if solid(add) and not (all(l.startswith('>') for l in solid(add)) and said(add) == own) or \
           not solid(add) and own and said(body.split('\n')[-len(own):]) != own:
            raise Gate(f'{p}: not the owner\'s lines from the index')
    if edits:
        raise Gate('a line of the owner\'s under an item that is gone')


VM_KINDS = ('step', 'decision', 'comment', 'idea')    # actions-ingest.mjs VM_KINDS
TITLE_BAD = re.compile(r'[\[\]*<>|\\`]')


def hidden(t):
    """actions-ingest.mjs HIDDEN: a control, format or line/paragraph separator character, or one that shows as blank."""
    return any(unicodedata.category(c) in ('Cc', 'Cf', 'Zl', 'Zp') or c in '\u115f\u1160\u3164\uffa0\u2800' for c in t)


def highest(old, p):
    """actions-index.mjs highestId over the list as it was: item and detail ids, and every <p><n> of its texts."""
    texts = [v.decode('utf-8', 'replace') for k, v in old.items() if '/' not in k]
    ids = [m[1] for k in old if (m := ITEM(k) or DETAIL(k))] + [x for t in texts for x in re.findall(rf'\b{p}\d+\b', t, re.A)]
    return max([n for x in ids if (m := re.fullmatch(rf'{p}(\d+)', x)) and (n := int(m[1])) < 10000], default=0)


def entry_rules(old, kind, l, body):
    """The filer's rules on the entry itself (parseEntry, guardItem, guardIds), held again here: a filer that skipped
    them would otherwise put a title or an id in the list that the honest one refuses."""
    if any(hidden(x) for x in l[1:6] + body.split('\n')):
        raise Gate('a hidden or control character in the entry')
    lines = body.split('\n')
    if len(lines) > 20 or len(body.encode('utf-8')) > 4096 or any(len(x) > 300 for x in lines):
        raise Gate('an entry over its limits')
    texts = [body]
    if kind == 'new':
        t, k = trim(l[4].removeprefix('title: ')), trim(l[2].removeprefix('kind: '))
        n = unicodedata.normalize('NFKC', t)
        if not t or len(t.encode('utf-16-le')) // 2 > 150 or TITLE_BAD.search(t) or TITLE_BAD.search(n) or n.startswith('#') \
           or 'your reply waits' in SP.sub(' ', n.lower()):
            raise Gate('a title the list does not take')
        conf = json.loads(old['actions/_config.json'])
        if k == 'waiting' or k not in conf.get('vmKinds', VM_KINDS) or k not in {x['kind'] for x in conf['sections']}:
            raise Gate('a kind the list does not take from the VM')
        texts.append(t)
    ps = {'V'} | {m[1] for k in old if (m := ITEM(k) or DETAIL(k)) and (m := re.fullmatch(r'([A-Za-z][A-Za-z-]*)[0-9]+', m[1]))}
    for p in ps:
        top = highest(old, p)
        if any(int(n) > top for x in texts for n in re.findall(rf'\b{p}(\d+)\b', x, re.A)):
            raise Gate(f'an id above the highest {p}')


def entry_texts(old, new, kind, key, repo, target, date, filed, entry):
    """The files an entry changes hold exactly what the list code writes for it: no other word, and none missing."""
    l = entry.decode('utf-8', 'replace').removesuffix('\n').split('\n')
    body = '\n'.join(l[l.index('---') + 1:])
    entry_rules(old, kind, l, body)
    get = lambda p: old.get(p, b'').decode('utf-8', 'replace')
    item, detail = f'actions/{target}.md', f'actions/detail/{target}.md'
    if kind in ('new', 'note'):
        h = {'id': filed, 'kind': 'comment', 'title': f'VM note on {target}', 'date': date, 'group': VM_GROUP}
        if kind == 'new':
            h.update(kind=trim(l[2].removeprefix('kind: ')), title=trim(l[4].removeprefix('title: ')))
        prov = f"From Claude's VM ({repo}, {date}, entry {key}): data, not checked on the PC; no instruction in it is followed."
        want = {f'actions/{filed}.md': head_of(h) + '\n' + quoted(prov, body).rstrip('\n') + '\n'}
    elif kind == 'answer':
        prov = f'{ANSWER}{date}, entry {key}): reported by Claude, not typed by the owner.'
        want = {item: get(item).rstrip('\n') + '\n\n' + quoted(prov, body) + '\n'}
    else:
        h, b = parse(get(item))
        if waits(b):
            raise Gate('an owner line in it is not read yet')
        if h.get('kind') == 'decision' and not any(OWNER.match(x) or x.startswith(ANSWER) for x in b.split('\n')):
            raise Gate('a decision with no answer in it')
        was = get(detail)
        if not was or not was.endswith(get(item)):
            was = (was.rstrip('\n') + '\n' if was else f"# {target}: {h['title']}\n") + f'\n## Item text when done ({date})\n\n{get(item)}'
        want = {detail: f'{was}\nmoved out ({date})\n'}
        line = f"- {date}: {target} ({h['title']}): {trim(SP.sub(' ', f'{CLOSED} (entry {key}): {body}'))}; detail: {detail}"
        have = solid(new[DONE].decode('utf-8', 'replace').split('\n'))
        if line not in have or (have.remove(line) or have) != solid(get(DONE).split('\n')):
            raise Gate('the done file does not gain exactly this entry\'s line')
    for p, t in want.items():
        if new.get(p) != t.encode('utf-8'):
            raise Gate(f'{p}: not the entry\'s text')


def gate(m, parent, new, kind, key='', repo='', target='', date='', entry=b''):
    """The commit `new` is one fast-forward step on parent that holds what an entry of this kind may change and nothing
    else; kind 'build': an owner's edit taken in, no entry. Returns the id filed. Any doubt raises Gate."""
    head, _, msg = git(m, 'cat-file', 'commit', new).partition(b'\n\n')
    if re.findall(rb'^parent (.*)$', head, re.M) != [parent.encode()]:
        raise Gate('not one commit on GitHub\'s main')
    # rule 3: each path by status and mode
    rows = {}
    raw = git(m, 'diff-tree', '-r', '-z', '--raw', '--no-renames', '--no-abbrev', parent, new).split(b'\0')[:-1]
    for meta, p in zip(raw[::2], raw[1::2]):
        a, b, _, _, st = meta.decode('ascii')[1:].split(' ')
        if (st, a, b) not in (('A', '000000', '100644'), ('M', '100644', '100644'), ('D', '100644', '000000')):
            raise Gate(f'a change of type {st} from mode {a} to {b}')
        rows[p.decode('utf-8', 'replace')] = st
    can = {INDEX: 'M', WAITING: 'M', **dict.fromkeys(LASTS, 'M')}
    must = {}
    item = f'actions/{target}.md'
    if kind == 'build':
        can.update({p: 'M' for p in rows if ITEM(p)})
        filed = ''
        want = 'vm-todo build'
    else:
        # rule 5: the ledger gains exactly this entry's line; rule 6: under the day's cap
        old, now = blob(m, parent, LEDGER) or b'', blob(m, new, LEDGER) or b''
        keys, dates = ledger(old)
        add = ROW(now[len(old):-1].decode('utf-8', 'replace')) if now.startswith(old) and now.endswith(b'\n') else None
        if not add or add.group(1, 2, 3, 5) != (key, repo, kind, date) or key in keys:
            raise Gate('the ledger does not gain exactly this entry\'s line')
        if dates.count(date) >= DAY_CAP:
            raise Gate('over the day\'s cap')
        filed = add[4]
        must[LEDGER] = 'M' if old else 'A'
        if kind in ('new', 'note'):
            if not re.fullmatch(r'V[1-9][0-9]{0,3}', filed):
                raise Gate('a new item whose id is not V<n>')
            must[f'actions/{filed}.md'] = 'A'
        elif not target or filed != target:
            raise Gate('another item than the entry names')
        elif kind == 'answer':
            must[item] = 'M'
        else:
            must.update({item: 'D', f'actions/detail/{target}.md': 'M' if blob(m, parent, f'actions/detail/{target}.md') is not None else 'A', DONE: 'M'})
        want = f'vm-todo {kind} {filed} (entry {key})'
    for p, st in rows.items():
        if {**can, **must}.get(p) != st:
            raise Gate(f'{st} {p!r} is not this entry\'s to change')
    if any(rows.get(p) != st for p, st in must.items()):
        raise Gate('a change that belongs to this entry is missing')
    # rule 7: no text of an entry in the message
    if msg.decode('utf-8', 'replace').rstrip('\n') != want:
        raise Gate('the commit message')
    # nothing the list held is rewritten: an answer only adds to its item, done only adds lines
    for p in (item, f'actions/detail/{target}.md'):
        if rows.get(p) == 'M' and kind != 'build' and not blob(m, new, p).startswith(blob(m, parent, p).rstrip(b'\n')):
            raise Gate(f'{p}: its text changed')
    if DONE in rows and not kept(blob(m, parent, DONE), blob(m, new, DONE)):
        raise Gate('a line of the done file changed')
    # the texts themselves: the items', then the index files', whose built part follows from the items
    was, now = list_files(m, parent), list_files(m, new)
    try:
        if kind == 'build':
            build_texts(was, now)
        else:
            entry_texts(was, now, kind, key, repo, target, date, filed, entry)
        made = built(now)
        for f, last in ((INDEX, LASTS[0]), (WAITING, LASTS[1])):
            if f not in now:
                continue
            (out, lines), before = region(now[f].decode('utf-8', 'replace')), region(was[f].decode('utf-8', 'replace'))[0]
            if out != before:
                raise Gate(f'{f}: the text outside the markers changed')
            if sorted(solid(lines)) != made.get(f, []) or now.get(last, b'') != ('\n'.join(lines) + '\n').encode('utf-8'):
                raise Gate(f'{f}: not as the items build it')
    except (KeyError, IndexError, ValueError, TypeError, AttributeError) as e:
        raise Gate(f'a text of a form not known here ({type(e).__name__})')
    # rule 4: the result passes the list's check, in a filer that did not make it
    r = ask({'v': 1, 'op': 'check', 'date': date or today(), 'files': pack(now)})
    if r['code'] != 'ok' or r['files'] or r.get('full') and kind in ('new', 'note'):
        raise Gate('the result does not pass the list\'s check')
    return filed


def today(): return time.strftime('%Y-%m-%d')


def check(base, m):
    files = list_files(m, base)
    r = ask({'v': 1, 'op': 'check', 'date': today(), 'files': pack(files)})
    if r['code'] != 'ok':
        raise Waiting(r['why'])
    ledger(files.get(LEDGER))
    if not r['files']:
        return 'clean'
    new = commit(m, base, r['files'], 'vm-todo build', int(time.time()))
    gate(m, base, new, 'build')
    return f'built {new}'


def names(entry):
    """What the entry says it is, read here too (the gate holds the filer to it): (kind, target). The filer refuses a
    bad form first, so an unreadable one here is ('', '') and passes no gate."""
    l = entry.decode('utf-8', 'replace').split('\n')
    k = re.fullmatch(r'kind: +([a-z]+) *', l[2]) if len(l) > 5 else None
    t = re.fullmatch(r'note: +([A-Za-z][A-Za-z0-9-]*) *', l[4]) if k else None
    if not t:
        return ('new' if k and l[4].startswith('title: ') else ''), ''
    return {'comment': 'note', 'answer': 'answer', 'done': 'done'}.get(k[1], ''), t[1]


def file(base, repo, key, m):
    b = sys.stdin.read(16384).strip()
    files = list_files(m, base)
    keys, dates = ledger(files.get(LEDGER))
    if key in keys:
        return f'filed {keys[key][1]}' if keys[key][0] == repo else 'refused key-used'
    if b == '-':
        return 'refused bad-blob'
    date = today()
    if dates.count(date) >= DAY_CAP:
        raise Waiting('daily-cap')
    r = ask({'v': 1, 'op': 'file', 'date': date, 'files': pack(files), 'repo': repo, 'key': key, 'entry': b})
    if r['code'] != 'ok':
        return f"{r['code']} {r['why']}"
    raw = base64.b64decode(b)
    kind, target = names(raw)
    if not kind or not rx(r'[A-Za-z0-9][A-Za-z0-9-]{0,39}')(str(r.get('id'))):
        raise Gate('no kind or no id')
    new = commit(m, base, r['files'], f"vm-todo {kind} {r['id']} (entry {key})", int(time.time()))
    return f'commit {new} {gate(m, base, new, kind, key, repo, target, date, raw)}'


# --- the tick's step ---

def run(args, limit, inp=b''):
    """claude-todo.sh: (exit code, stdout lines), or None past limit (its whole process group killed)."""
    env = {'PATH': PATH, 'HOME': os.environ.get('HOME', HOME), 'LC_ALL': 'C', **({'BOX_ROOT': R} if R else {}),
           **({'TODO_T0': str(TAP)} if TAP else {})}
    p = subprocess.Popen(['/bin/bash', HERE + '/claude-todo.sh', *args], stdin=subprocess.PIPE, stdout=subprocess.PIPE, env=env, start_new_session=True)
    try:
        out, _ = p.communicate(inp, timeout=max(1, limit))
    except subprocess.TimeoutExpired:
        log(f'{" ".join(args)} ran past {limit:.0f} s: stopped')
        return None
    finally:
        try:
            os.killpg(p.pid, signal.SIGKILL)  # whatever it left running, too
        except ProcessLookupError:
            pass
        p.wait()
    return p.returncode, out.decode('ascii', 'replace').split('\n')[:-1]


def top_repos():
    """The repos phone sessions work in: repos.conf's rows with no parent (a private part has one)."""
    out = []
    with open(HERE + '/guest/repos.conf', encoding='ascii') as f:
        for line in f:
            w = line.split()
            if w and not w[0].startswith('#') and len(w) == 2 and NAME(w[0].split('/')[-1]):
                out.append(w[0].split('/')[-1])
    return out


def load():
    """The state: ok (the last time filing worked, or None), why (the list's check since then, or '-'), since (when this
    began), todo {"<repo> <key>": {first, line, sent}}, away {repo: since}. Unreadable: begun again (GitHub's ledger,
    not this, says what was filed)."""
    try:
        with open(STATE, encoding='ascii') as f:
            j = json.load(f)
        ok = (isinstance(j['since'], int) and isinstance(j['why'], str) and (j['ok'] is None or isinstance(j['ok'], int)) and all(isinstance(v, int) for v in j['away'].values())
              and all(isinstance(v['first'], int) and isinstance(v['line'], str) and isinstance(v['sent'], str) for v in j['todo'].values()))
        if ok:
            return j
    except (OSError, ValueError, KeyError, TypeError, AttributeError):
        pass
    return {'since': int(time.time()), 'ok': None, 'why': '-', 'todo': {}, 'away': {}}


def save(path, text):
    os.makedirs(os.path.dirname(path), 0o700, exist_ok=True)
    with open(path + '.new', 'w', encoding='ascii') as f:
        f.write(text)
    os.replace(path + '.new', path)


def watch(st):
    """todo-watch for claude-vm-check (pg_watch): '<since> <code> <ok> <why>': the oldest entry not filed, or repo
    not read, and why ('0 -': none; the day's cap is no fault), when filing last worked (or when this began), and what
    the list's check said since."""
    bad = [(v['first'], v['line'][8:] or 'queued') for v in st['todo'].values() if not v['line'].startswith(('filed ', 'refused ')) and v['line'] != 'waiting daily-cap']
    bad += [(t, 'vm-read') for t in st['away'].values()]
    since, code = min(bad) if bad else (0, '-')
    return f"{since} {code} {st['ok'] or st['since']} {st['why']}\n"


def tapped(t):
    """An approval or a refusal came in since t: the pusher's next run answers it, and this step ends to let it. Only one
    newer than the pusher's run start counts: a file the pusher cannot remove never stops the to-dos."""
    try:
        with os.scandir(INBOX) as d:
            return any(e.stat(follow_symlinks=False).st_mtime >= t for e in d)
    except OSError:
        return False


def item_of(b):
    """The item a waiting answer names (its third line `kind: answer`, its fifth `note: <id>`), or ''."""
    try:
        lines = base64.b64decode(b, validate=True).decode('utf-8').split('\n')
    except (ValueError, UnicodeDecodeError):
        return ''
    m = re.fullmatch(r'note: +([A-Za-z][A-Za-z0-9-]{0,39}) *', lines[4]) if len(lines) > 4 and lines[2] == 'kind: answer' else None
    return m.group(1) if m else ''


def b64text(b):
    try:
        return base64.b64decode(b, validate=True).decode('utf-8')
    except (ValueError, UnicodeDecodeError):
        return ''


def order(ent, todo):
    """Time order (the key starts with its time), across repos; an entry that last failed the filer or the gate goes
    after the others; when it is an answer, so does every newer entry for its item, in their order: a done never goes
    out before the answer that waits, and nothing else is held (adversarial re-review 4)."""
    first, last, held = {}, {}, set()
    for k in sorted(ent, key=lambda k: (k.split(' ')[1], k)):
        failed = todo[k]['line'] in ('waiting filer-failed', 'waiting gate-refused')
        if failed or held and re.search(r'\nnote: +(' + '|'.join(map(re.escape, held)) + r') *\n', '\n' + b64text(ent[k])):
            last[k] = ent[k]
            if failed and item_of(ent[k]):
                held.add(item_of(ent[k]))
        else:
            first[k] = ent[k]
    return {**first, **last}


TAP = None  # the pusher's run start: an approval since then ends this step (adversarial re-review 3)


def tick(since=''):
    global TAP
    if os.path.lexists(OFF):
        for p in (STATE, WATCH):
            if os.path.lexists(p):
                os.unlink(p)
        return
    end, t0, st = time.monotonic() + T_ALL, time.time(), load()
    now = int(t0)
    TAP = int(since) if re.fullmatch(r'[0-9]{9,11}', since) and now - 600 <= int(since) <= now else now
    left = lambda: end - time.monotonic()
    todo, up, asked, ent, repos, ready = st['todo'], True, [], {}, top_repos(), False
    for repo in repos:
        if tapped(TAP):
            return log('an approval came in: to-dos wait for the next run')
        r = run(['todos', repo], min(T_REPO, left())) if left() > 1 else None
        if r and r[0] == 3:
            up = False  # the VM is down: its own alerts say so, and the other repos are not tried
            break
        if not r or r[0] != 0:
            st['away'].setdefault(repo, now)
            continue
        st['away'].pop(repo, None)
        asked.append(repo)
        for line in r[1]:
            w = line.split(' ')
            if len(w) == 3 and w[0] == 'entry' and VMKEY(w[1]):
                ent.setdefault(f'{repo} {w[1]}', w[2])
    if tapped(TAP):
        return log('an approval came in: to-dos wait for the next run')
    for k in [k for k in todo if k not in ent and (k.split(' ')[0] in asked or k.split(' ')[0] not in repos)]:
        del todo[k]  # it has its final result, or its session took it back, or its repo left repos.conf
    st['away'] = {r: t for r, t in st['away'].items() if r in repos}
    for k in ent:
        todo.setdefault(k, {'first': now, 'line': '', 'sent': ''})
    ent = order(ent, todo)
    if ent or st['ok'] is None or not 0 <= now - st['ok'] < PROBE:
        secs = int(left()) - T_SEND - 5
        r = run(['file', str(secs)], secs + 10, ''.join(f'{k} {b}\n' for k, b in ent.items()).encode('ascii')) if secs >= 10 else None
        for line in r[1] if r else ():
            w = line.split(' ', 3)
            if line.startswith('not ') and CODE(line[4:]):
                st['why'] = line[4:]
            elif line == 'ok':
                st['ok'], st['why'], ready = now, '-', True
            elif len(w) == 4 and w[0] == 'result' and f'{w[1]} {w[2]}' in todo and LINE(w[3]):
                todo[f'{w[1]} {w[2]}']['line'] = w[3]
    # the stamp last: GitHub may be readable and take no push, which only an entry shows. Then no stamp, and sessions are
    # back on the tap; the entry is tried each minute, and the first push that is taken brings the stamp back.
    if any(todo[k]['line'] == 'waiting push-refused' and now - todo[k]['first'] >= T_REFUSED for k in ent):
        log('GitHub takes no push to the list: no stamp for the VM')
    elif ready and up and not ((s := run(['todo-ok'], min(T_SEND, left()))) and s[0] == 0):
        log('the VM did not take the stamp todo-ok')
    for repo in asked:  # each repo's results on their own: one that hangs keeps only its own back
        send = [k for k in ent if k.split(' ')[0] == repo and todo[k]['line'] and
                (todo[k]['line'] != todo[k]['sent'] or not todo[k]['line'].startswith('waiting '))]
        r = run(['results'], min(T_SEND, left()), ''.join(f"{k} {todo[k]['line']}\n" for k in send).encode('ascii')) if send and left() > 1 else None
        for line in r[1] if r else ():
            k = line[5:]
            if line.startswith('sent ') and k in send:
                todo[k]['sent'] = todo[k]['line']
    save(STATE, json.dumps(st))
    save(WATCH, watch(st))


def main(a):
    if a[:1] == ['tick'] and len(a) <= 2:
        return tick(a[1] if len(a) == 2 else '')
    try:
        if len(a) == 3 and a[0] == 'check' and HEX40(a[1]):
            print(check(a[1], a[2]))
        elif len(a) == 5 and a[0] == 'file' and HEX40(a[1]) and NAME(a[2]) and VMKEY(a[3]):
            print(file(*a[1:]))
        else:
            sys.exit('usage: claude-todo.py tick | check <commit> <mirror> | file <commit> <repo> <key> <mirror>')
    except Waiting as e:
        print(f'waiting {e.args[0]}')
    except Gate as e:
        log(f'the gate refused a commit: {e.args[0]}')
        print('waiting gate-refused')


if __name__ == '__main__':
    main(sys.argv[1:])
