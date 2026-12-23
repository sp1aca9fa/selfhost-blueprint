#!/usr/bin/python3 -I
"""todo-file: files an owner to-do item, or a note on one, from a session in Claude's VM into the private repo that
holds its project's list (W135 part 2b, plan section 1 C2; docs/claude-vm.md section 5). Installed as
/usr/local/bin/todo-file when the push gate is on.

  todo-file new <kind> <prefix> <title>   a new item; its body on stdin (may be empty: </dev/null)
  todo-file note <id>                     a note on the item <id>; its text on stdin
  todo-file answer <id>                   (global list) the owner's answer, given in chat, added to the item <id>
  todo-file done <id>                     (global list) closes the item <id>; what was done on stdin
  ... --for global                        (after any of these) for the global list, not the session's (W159)
  ... --no-wait                           (last) does not wait for the box's result: for all but the last of several
  todo-file list                          this VM's entries in the session's list, the last 30 days

The global list, with no tap (A142; the owner's call of 2026-12-21: "no tap for to-dos, keep it for code"): for the
global list (--for global, or a session of the repo it belongs to), while the box says it files (RES/.todo-direct,
written by the box's todo-ok after a run that worked, under 10 minutes old), the entry is a blob named by a ref
refs/vm-todo/<key> in the session's OWN repo's shared git folder. No commit and no branch, so it goes out with no push,
and a worktree of the public blueprint can make it. The box reads it within a minute (vm-git-serve todos), files it at
GitHub's main and writes the result to RES/<repo>/<key>: filed <id>, refused <code> or waiting <code>, which this waits
for (WAIT s). A key is later than every earlier one of the repo: the box files in key order (an answer, then its done).
Refs go 7 days after "filed", 30 after "refused", never before a result. Otherwise (the stamp old, a private part's own
checkout) new and note take the route below, with its tap; answer and done are refused.

An entry is one commit on top of the private repo's origin/main that adds vm-todo/<key>.md, on a new branch
vm/todo-<key>, made by plumbing only (no checkout, no index, no work tree, no ref but that branch), then
push-request for that branch: the owner's approval on the phone pushes it to GitHub, and the PC files it with an id
of its own (spec criterion 2: the VM never takes an id, never runs actions-index.mjs, never edits a list).

The list: the session's repo (push-request where) maps to the todo.conf repo whose repos.conf parent it is, or to
itself when private. Its git folder is reached as push-request reaches it (git_dir, plan C1): GIT_DIR=<git folder>
with GIT_WORK_TREE=<the session's own top>; every GIT_* variable of the caller goes first (plan F2). A linked
worktree whose list is a nested clone (the blueprint's private/) gets "no list reachable from here": that folder is
outside its shared git folder (spec criterion 3; no session gains a read or write).

Checks before anything is written, in this order (plan C2): the push gate on; the list reachable; kind and prefix
in the list's id index (W157 D2b: /opt/claude-vm/todo-ids/<repo>/index.json, root's, written by vm-base.py todo from the
read-only copy, which a session may not be allowed to read); the grammar; the owner-line refusal; the cap. The PC checks all of it again (plan C4): these walls only spare the owner a tap on a bad entry.

The kinds an entry may have (triage w135-2b fix 3): the list's _config.json "vmKinds" (default VM_KINDS), never
"waiting" (Claude's build queue), and only kinds that are sections there. No _config.json in the copy: the index's
default sections, as actions-index.mjs reads a list without one. vm-base.py id_index derives them.

The commit message is the entry's one line and nothing else (fix 1), the line the owner approves on the phone:
"vm-todo: <kind> <prefix>: <title>" or "vm-todo: note on <id>". The PC files an entry only when its message is that
line, rebuilt from the entry, byte for byte.

--for global (W159 plan C1): the entry still goes to the session's own list (every check above), but kind, prefix and
a note's id (its prefix, and <id>.md or detail/<id>.md there) are checked against the global list's id index:
todo.conf's row whose first path is global-actions.md. It is marked: a header line "for: global" after "from:", and the message
"vm-todo for global: ..."; each project's PC filer forwards it, the global list's filer files it. A session whose own
list is that row writes it unmarked, today's form byte for byte (R5): no marked entry ever sits in the global repo.

--verify <8 hex> (vm-verify only, hidden): the tap's route whatever the stamp says; the ref is
refs/heads/verify-<n8>-todo-<key>, not vm/, so the box sync never carries it; no push gate check, no push-request.

--verify-direct <8 hex> (vm-verify only, hidden): the route without a tap whatever the stamp says, the ref
refs/vm-todo-verify/<n8>-<key>, which the box never asks for; no wait.

--index-check <list> (vm-verify only, hidden; vm-bundle criterion 2): reads a todo.conf list's id index as an entry
would, in the caller's own view (a session's sandbox maps root to another uid, C1), and prints "index <list> ok <sha>"
or "index <list> refused <reason>" (exit 1). Writes nothing.
"""
import json
import os
import re
from stat import S_ISDIR, S_ISREG
import subprocess
import sys
import time
import unicodedata

for _k in [k for k in os.environ if k.startswith("GIT_")]:
    del os.environ[_k]

R = os.environ.get("GUEST_ROOT", "")
CONF, TODO_CONF = R + "/etc/claude-session/repos.conf", R + "/etc/claude-session/todo.conf"
CODE, RES, IDS = R + "/home/claude/code", R + "/var/lib/claude-vm-push/results", R + "/opt/claude-vm/todo-ids"
PUSH_REQUEST = os.path.join(os.path.dirname(os.path.realpath(__file__)), "push-request.sh")
GITC = ["-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", "-c", "core.logAllRefUpdates=false"]
NOLIST = "no list reachable from here: put it in your reply"
GLOBAL_INDEX = "global-actions.md"  # todo.conf's global row: its first path (W159; no repo name in code)
# The grammar (plan C2 check 4; the PC's filer holds the same, plan C4). TITLE_MAX is under actions-index.mjs's
# TITLE_MAX (160) and counted the same way, in UTF-16 units (JavaScript's length; fix 5); PREFIX and the <kind>-
# refusal are newUnlocked's. BODY_LINES 20 (fix 8): the longest entry quoted in an item is 32 lines, so a reply fits
# under actions-index.mjs's 40-line cap.
TITLE_MAX, BODY_LINES, LINE_MAX, BODY_BYTES, CAP, LIST_DAYS = 150, 20, 300, 4096, 20, 30
TITLE_BAD = set("[]*<>|\\`")
BLANKS = set("\u115f\u1160\u3164\uffa0\u2800")  # hidden() (fix 5)
PREFIX = re.compile(r"^[A-Za-z][A-Za-z-]*$")
ID = re.compile(r"^([A-Za-z][A-Za-z-]*)(\d{1,6})$")
KEY = re.compile(r"^\d{10}-[0-9a-f]{16}$")
# The route without a tap (A142): the refs, the stamp's longest age, the entries a day (the box's own cap, all repos
# together), the wait for a result, the days a ref stays after one.
TODO_REFS, STAMP_MAX, DIRECT_CAP, WAIT, KEEP_DAYS = "refs/vm-todo/", 600, 500, 100, {"filed": 7, "refused": 30}
RESULT = re.compile(r"(?:(filed) ([A-Za-z0-9][A-Za-z0-9-]{0,39})|(refused|waiting) ([a-z][a-z0-9-]{0,39}))\n?")
FILER = "the box's own filing failed (it alerts the owner when that lasts 30 minutes)"
WHY = {
    "item-closed": "that item is closed already", "no-item": "no item of that id in the global list",
    "item-full": "the item would be too long with it: file it as a note (todo-file note <id>)",
    "owner-unread": "the item holds a line of the owner's that nobody answered yet: it cannot be closed from here",
    "no-answer": "a decision closes only with an answer in it: todo-file answer <id> first, then done",
    "owner-line": "its text would read as the owner's own line: reword it",
    "id-above-highest": "its text names an item id that does not exist yet: reword it",
    "kind-not-taken": "the list takes no such kind from here", "bad-entry": "its form is not one the list takes",
    "list-full": "the list is at its length limit: closing items makes room", "daily-cap": "the day's limit is reached: it is filed tomorrow",
    "list-not-clean": "the list on GitHub does not pass its own check: the owner's PC must look at it",
    "main-moved": "the list changed at the same moment", "github-away": "the box cannot reach GitHub",
    "push-refused": "GitHub does not take the box's push",
    "filer-away": FILER, "filer-failed": FILER, "gate-refused": FILER, "no-setup": FILER,
}


def why(code):
    m = re.fullmatch(r"list-not-clean-([a-z][a-z0-9-]*)", code)
    if m:
        return (f"the list on GitHub does not pass its own check, at item {m[1].upper()}: undoing the last edit of "
                "that item on github.com is enough, or the owner's PC repairs it")
    return WHY.get(code, code)


# Body lines actions-index.mjs could read as the owner's or as Claude's reply (ownerWroteLast, ticks), after NFKC
# and casefold (a fullwidth ＞ is >). Narrowed (plan F16): "Owner: renew the domain" passes.
OWNERISH = [re.compile(r"^\s*>"), re.compile(r"^\s*[-*+]\s*\[[ x]\]"), re.compile(r"^\s*(>\s*)?claude \(\d{4}-\d{2}-\d{2}")]


def die(msg, code=1):
    print(f"todo-file: {msg}", file=sys.stderr)
    sys.exit(code)


def usage(code):
    print("usage: todo-file new <kind> <prefix> <title> <body | todo-file note|answer|done <id> <text (each: [--for global] [--no-wait]) | todo-file list", file=sys.stderr)
    sys.exit(code)


def run(args, inp=None, env=None):
    p = subprocess.run(args, input=inp, capture_output=True, env=env)
    return p.returncode, p.stdout.decode("utf-8", "replace"), p.stderr.decode("utf-8", "replace")


def rows():
    """repos.conf: {repo: (kind, parent, path, submodule name)}."""
    out = {}
    try:
        with open(CONF, encoding="utf-8") as f:
            for line in f:
                p = line.split()
                if p and not p[0].startswith("#"):
                    p += [""] * 5
                    out[p[0].split("/", 1)[-1]] = (p[1], p[2], p[3], p[4])
    except OSError:
        die("cannot read /etc/claude-session/repos.conf")
    return out


def git_dir(conf, repo):
    """The repo's git folder, push-request's and guest-common.sh's rule (a parity test keeps the three equal)."""
    kind, parent, sub, mod = conf[repo]
    if mod:
        return f"{CODE}/{parent}/.git/modules/{mod}"
    return f"{CODE}/{parent}/{sub}/.git" if parent else f"{CODE}/{repo}/.git"


def repo_dir(conf, repo):
    kind, parent, sub, mod = conf[repo]
    return f"{CODE}/{parent}/{sub}" if parent else f"{CODE}/{repo}"


class Git:
    def __init__(self, gd, wt):
        self.env = dict(os.environ, GIT_DIR=gd, GIT_WORK_TREE=wt, GIT_AUTHOR_NAME="Claude VM", GIT_AUTHOR_EMAIL="vm@invalid",
                        GIT_COMMITTER_NAME="Claude VM", GIT_COMMITTER_EMAIL="vm@invalid")

    def __call__(self, *args, inp=None, ok=False):
        c, out, err = run(["git", *GITC, *args], inp, self.env)
        if ok:
            return c == 0, out
        if c != 0:
            die(f"git {args[0]} failed: {err.strip()}")
        return out


def here_git(*args):
    c, out, _ = run(["git", *args])
    return out.strip() if c == 0 else ""


def real(p):
    return os.path.realpath(p) if p else ""


def todo_rows():
    """todo.conf: {repo: [paths]}, a ?path's ? and a +path's + stripped (an optional file or folder; vm-base.py alone reads it)."""
    todo = {}
    try:
        with open(TODO_CONF, encoding="utf-8") as f:
            for line in f:
                p = line.split()
                if p and not p[0].startswith("#"):
                    todo[p[0]] = [x[1:] if x[:1] in ("?", "+") else x for x in p[1:]]
    except OSError:
        die("cannot read /etc/claude-session/todo.conf: " + NOLIST)
    return todo


def the_list(gate, fail=die):
    """(list repo, its todo.conf paths, session repo, Git) or a refusal (fail)."""
    if gate and not os.path.isdir(RES):
        fail("push gate off: put it in your reply")
    conf = rows()
    c, out, err = run(["bash", PUSH_REQUEST, "where"])
    if c != 0:
        fail(err.strip().removeprefix("push-request: ") + ": " + NOLIST)
    me = out.strip()
    todo = todo_rows()
    found = [r for r in todo if r in conf and conf[r][0] == "private" and (conf[r][1] == me or r == me)]
    if len(found) != 1:
        fail(NOLIST)
    lst = found[0]
    # A linked worktree (its git folder is not the common one) reaches its parent's shared git folder, a submodule's
    # included, never a nested clone's .git (the blueprint's private/): refused, nothing tried.
    linked = real(here_git("rev-parse", "--absolute-git-dir")) != real(here_git("rev-parse", "--path-format=absolute", "--git-common-dir"))
    if linked and conf[lst][1] and not conf[lst][3]:
        fail(NOLIST)
    gd = git_dir(conf, lst)
    wt = here_git("rev-parse", "--show-toplevel") or repo_dir(conf, lst)
    if not os.path.isdir(gd) or not os.path.isdir(wt):
        fail(NOLIST)
    g = Git(gd, wt)
    if not g("rev-parse", "-q", "--verify", "refs/remotes/origin/main^{commit}", ok=True)[0]:
        fail(NOLIST)
    return lst, todo[lst], me, g


def global_row(todo):
    glob = [r for r, p in todo.items() if p[:1] == [GLOBAL_INDEX]]
    if len(glob) != 1:
        die(f"todo.conf names no global list ({GLOBAL_INDEX}): put it in your reply")
    return glob[0]


def own_repo():
    """(the session's repo, Git on its shared git folder), where an entry with no tap goes; None in no repo, or in a
    private part's own checkout (the box asks the top repos only)."""
    conf = rows()
    c, out, _ = run(["bash", PUSH_REQUEST, "where"])
    me = out.strip()
    if c != 0 or me not in conf or conf[me][1]:
        return None
    gd, wt = git_dir(conf, me), here_git("rev-parse", "--show-toplevel") or repo_dir(conf, me)
    return (me, Git(gd, wt)) if os.path.isdir(gd) and os.path.isdir(wt) else None


def direct_on():
    """The box said within STAMP_MAX that it files entries (only vmfetch can write in RES, never a session)."""
    try:
        st = os.lstat(RES + "/.todo-direct")
    except OSError:
        return False
    return S_ISREG(st.st_mode) and abs(time.time() - st.st_mtime) < STAMP_MAX


def direct_route(cmd, target, forced):
    """(global list, its paths, session repo, Git) when this entry takes the route without a tap, else None."""
    direct_only = cmd in ("answer", "done")
    if not (forced or direct_only or direct_on()):
        return None
    if not forced and not os.path.isdir(RES):
        die("push gate off: put it in your reply")
    todo, own = todo_rows(), own_repo()
    if not target and own:
        conf, rs = rows(), [r for r, p in todo.items() if p[:1] == [GLOBAL_INDEX]]
        target = len(rs) == 1 and rs[0] in conf and own[0] in (rs[0], conf[rs[0]][1])
    if direct_only and own and not target:
        die(f"{cmd} works on the global list only (--for global); for an item of this repo's list: todo-file note <id>")
    if own and target and (forced or direct_on()):
        lst = global_row(todo)
        return lst, todo[lst], own[0], own[1]
    if direct_only or forced:
        die(f"{cmd} needs the route without a tap, and the box has not confirmed it in the last {STAMP_MAX // 60} minutes "
            "(or this folder is not a project's own): put it in your reply")
    return None


def owner_rule():
    """(anchor, me) for root_owned (vm-bundle plan criterion 1, F4): the anchor is the owner todo-file's own file shows
    (root's /usr/local/lib/claude-vm/todo-file.py, through the link), me the caller's uid. Claude Code's sandbox
    (bubblewrap, --unshare-user) shows root's files as uid 65534, so a fixed uid 0 refused every index in a session
    (cause C1). Whatever mapping the session is in, root's files all show one owner and the session's own files its
    own uid: an index the session could plant never matches. Root itself running todo-file is refused (it is the
    session's tool). No /proc read (the managed settings deny Read(//proc/**)). Under a test root:
    GUEST_TEST_ROOT_UID, when set, stands for the anchor; GUEST_TEST_SELF_UID for me (unset: no self check there,
    as the tests own every file)."""
    if R and "GUEST_TEST_ROOT_UID" in os.environ:
        anchor = int(os.environ["GUEST_TEST_ROOT_UID"])
    else:
        anchor = os.stat(os.path.realpath(__file__)).st_uid
    me = os.getuid() if not R else (int(os.environ["GUEST_TEST_SELF_UID"]) if "GUEST_TEST_SELF_UID" in os.environ else None)
    return anchor, me


def root_owned(st, anchor, me):
    """The owner rule (F4): the anchor's owner, never the caller's own uid, no group or other write. The caller checks
    the type (a plain file, a real folder)."""
    return st.st_uid == anchor and (me is None or st.st_uid != me) and not st.st_mode & 0o022


def read_index(lst, fail=die):
    """The list's id index (W157 D2b), as root wrote it, or fail (die) naming the reason. vm-bundle fix round 2: the
    index is <IDS>/<list>/index.json, the <list> folder a real folder and the file a plain one, both under root_owned;
    the folder is opened without following a link and the file opened in it (no swap between check and read). The
    parent IDS must be a real folder but is not held to the owner rule: the managed settings deny it to sandboxed
    reads and each phone file allows back only <IDS>/<list> for its own lists and the global list, so inside a
    session IDS shows as the sandbox's own empty folder, owned by the session's uid (round 1's finding)."""
    anchor, me = owner_rule()
    d, shown_d = f"{IDS}/{lst}", f"{IDS[len(R):]}/{lst}"
    shown = f"{shown_d}/index.json"
    why = lambda path, st, what="": (f"{path}: {what}owner uid {st.st_uid}, mode {st.st_mode & 0o7777:o}; "
                                     f"todo-file's owner {anchor}, you {os.getuid() if me is None else me}")
    dfd = None
    try:
        if not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9._-]{0,99}", lst):
            raise LookupError(f"{shown_d}: not a list name")
        st = os.lstat(IDS)
        if not S_ISDIR(st.st_mode):
            raise LookupError(f"{IDS[len(R):]}: not a folder")
        try:
            dfd = os.open(d, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC)
        except OSError as e:
            if os.path.islink(d) or (os.path.lexists(d) and not os.path.isdir(d)):
                st = os.lstat(d)
                raise LookupError(why(shown_d, st, "not a folder, "))
            raise
        st = os.fstat(dfd)
        if not S_ISDIR(st.st_mode) or not root_owned(st, anchor, me):
            raise LookupError(why(shown_d, st))
        try:
            fd = os.open("index.json", os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK | os.O_CLOEXEC, dir_fd=dfd)
        except OSError as e:
            raise FileError(e) from e
        with os.fdopen(fd, "rb") as f:
            st = os.fstat(fd)
            if not S_ISREG(st.st_mode) or not root_owned(st, anchor, me):
                raise LookupError(why(shown, st, "" if S_ISREG(st.st_mode) else "not a plain file, "))
            x = json.loads(f.read(4 << 20).decode("utf-8"))
        if not isinstance(x, dict):
            raise ValueError("not an object")
        return x
    except LookupError as e:
        reason = str(e)
    except FileError as e:
        reason = f"{shown}: {e.args[0].strerror or type(e.args[0]).__name__}"
    except OSError as e:
        reason = f"{shown_d}: {e.strerror or type(e).__name__}"
    except ValueError as e:
        reason = f"{shown}: not an index ({type(e).__name__})"
    finally:
        if dfd is not None:
            os.close(dfd)
    fail(f"no id index for {lst} ({reason}): put it in your reply")


class FileError(Exception):
    """An OSError opening the index file itself (named by the file's path, not its folder's)."""


def copy_of(lst, paths, fail=die):
    """The kinds an entry may have, every section's kind, the id prefixes in use, the item ids, and what the copy is
    ("commit <sha7> of <date>", W171), from the list's id index (W157 D2b; read_index: root's, a session can plant
    nothing there)."""
    if len(paths) < 2:
        fail(f"todo.conf names no actions folder for {lst}: {NOLIST}")
    x = read_index(lst, fail)
    if "error" in x:
        fail(f"cannot read the list's copy in /opt/claude-vm/todo/{lst}/current/{paths[1]} ({x['error']}): {NOLIST}")
    try:
        out = tuple(set(x[k]) for k in ("kinds", "prefixes", "sections", "ids"))
        if not all(isinstance(v, str) for s in out for v in s):
            raise ValueError("not lists of names")
    except (ValueError, KeyError, TypeError):
        fail(f"no id index for {lst} ({IDS[len(R):]}/{lst}/index.json: not an index (kinds, prefixes, sections, ids)): put it in your reply")
    sha, date = str(x.get("sha", ""))[:7] or "unknown", x.get("date")
    return out + (f"commit {sha} of {date if isinstance(date, str) and date.isprintable() else 'an unknown date'}",)


def hidden(s):
    """A Unicode control or format character (bidi marks, a tab, a zero-width space), or a line or paragraph
    separator (Python's splitlines would split there, JavaScript's split('\\n') not): hidden text. Cs: a lone
    surrogate, an argument's bytes that are not UTF-8 (refused here, not a traceback at the write). BLANKS: the Hangul
    fillers and the braille blank, letters or symbols that render as a space (triage 2 fix 5, adversarial re-review A3:
    "your<U+2800>reply<U+2800>waits" faked the index's flag); actions-ingest.mjs HIDDEN holds the same."""
    return next((f"U+{ord(ch):04X}" for ch in s if unicodedata.category(ch) in ("Cc", "Cf", "Zl", "Zp", "Cs") or ch in BLANKS), None)


def utf16_len(s):
    """JavaScript's length (UTF-16 units), which actions-index.mjs's TITLE_MAX counts: an emoji is 2 (fix 5)."""
    return len(s.encode("utf-16-le", "surrogatepass")) // 2


def check_title(title):
    if not title.strip() or title != title.strip():
        die("the title is empty or starts or ends with a space")
    if utf16_len(title) > TITLE_MAX:
        die(f"the title is over {TITLE_MAX} characters (UTF-16 units: an emoji counts 2)")
    if hidden(title):
        die(f"the title holds a hidden character ({hidden(title)})")
    # Raw and after NFKC (fix 6a), as the PC checks: a fullwidth ［ or ＃ is one.
    norm = unicodedata.normalize("NFKC", title)
    bad = sorted((set(title) | set(norm)) & TITLE_BAD)
    if bad or norm.startswith("#"):
        die("the title holds " + (" ".join(bad) if bad else "# at its start") + " (none of [ ] * < > | \\ ` and no # first, fullwidth forms included)")
    # The index's own flag (fix 3): a title must not fake it. NFKC, case folding and runs of spaces as one.
    if "your reply waits" in re.sub(r"\s+", " ", norm.casefold()):
        die("the title holds \"your reply waits\", the index's own flag: reword it")


def read_body(need):
    if sys.stdin is None or sys.stdin.isatty():
        die("give the text on stdin (a heredoc, or </dev/null for none)")
    raw = sys.stdin.buffer.read(BODY_BYTES * 4 + 1)
    try:
        body = raw.decode("utf-8").rstrip("\n")
    except UnicodeDecodeError:
        die("the text is not UTF-8")
    if need and not body.strip():
        die("the note is empty")
    if len(body.encode()) > BODY_BYTES:
        die(f"the text is over {BODY_BYTES} bytes")
    lines = body.split("\n") if body else []
    if len(lines) > BODY_LINES:
        die(f"the text is over {BODY_LINES} lines")
    for n, line in enumerate(lines, 1):
        if len(line) > LINE_MAX:
            die(f"line {n} is over {LINE_MAX} characters")
        if hidden(line):
            die(f"line {n} holds a hidden character ({hidden(line)})")
        folded = unicodedata.normalize("NFKC", line).casefold()
        if any(p.search(folded) for p in OWNERISH):
            die(f"line {n} reads as an owner line, a tick or a reply (starts with >, - [ ], or Claude (<date>)): reword it")
    return body


def entries(g, prefix):
    """{key: subject} of this git folder's <prefix><key> branches (refs/heads/vm/todo-<key>)."""
    out = {}
    for line in g("for-each-ref", "--format=%(refname)\t%(contents:subject)", "refs/heads/vm/").splitlines():
        ref, _, subj = line.partition("\t")
        k = ref.removeprefix("refs/heads/" + prefix)
        if ref.startswith("refs/heads/" + prefix) and KEY.match(k):
            out[k] = subj
    return out


def result(repo, key):
    """The box's result of an entry: (word, id or code), or ("", "") when there is none yet."""
    p = f"{RES}/{repo}/{key}"
    try:
        if not os.path.islink(p):
            with open(p, encoding="ascii", errors="replace") as f:
                m = RESULT.fullmatch(f.read(200))
            if m:
                return m.group(1) or m.group(3), m.group(2) or m.group(4)
    except OSError:
        pass
    return "", ""


def direct_refs(g):
    """{key: object} of this repo's refs/vm-todo/<key>."""
    out = {}
    for line in g("for-each-ref", "--format=%(refname) %(objectname)", TODO_REFS).splitlines():
        ref, _, sha = line.partition(" ")
        if KEY.match(ref.removeprefix(TODO_REFS)):
            out[ref.removeprefix(TODO_REFS)] = sha
    return out


def day_start():
    lt = time.localtime()
    return int(time.mktime((lt.tm_year, lt.tm_mon, lt.tm_mday, 0, 0, 0, 0, 0, -1)))


def wait_secs():
    return float(os.environ["GUEST_TEST_TODO_WAIT"]) if R and "GUEST_TEST_TODO_WAIT" in os.environ else WAIT


def file_direct(me, g, cmd, head, body, verify, wait):
    """The entry as a blob and its ref in the session's own repo, then the box's result (the docstring at the top)."""
    now, refs = int(time.time()), direct_refs(g)
    for k, sha in [] if verify else list(refs.items()):  # a ref goes only after its final result; verify moves none
        if now - int(k[:10]) > KEEP_DAYS.get(result(me, k)[0], 10**6) * 86400:
            g("update-ref", "-d", TODO_REFS + k, sha, ok=True)
            del refs[k]
    if not verify and sum(1 for k in refs if int(k[:10]) >= day_start()) >= DIRECT_CAP:
        die(f"{DIRECT_CAP} entries today already: put the rest in your reply")
    # later than every earlier key (one far ahead, a clock once wrong, is not followed)
    t = max([now] + [int(k[:10]) + 1 for k in refs if int(k[:10]) < now + 600])
    key = f"{t}-{os.urandom(8).hex()}"
    if not KEY.match(key):
        die(f"the clock reads {now}")
    text = f"vm-todo 1\nkey: {key}\n{head}\n---\n" + (body + "\n" if body else "")
    blob = g("hash-object", "-w", "--no-filters", "--stdin", inp=text.encode()).strip()
    ref = f"refs/vm-todo-verify/{verify}-{key}" if verify else TODO_REFS + key
    g("update-ref", ref, blob, "")  # create only
    if verify:
        print(f"todo-file: {ref} {blob[:12]} in {me}")
        return
    print(f"todo-file: saved {key} for the global list (no tap needed)", flush=True)
    if not wait:
        print("todo-file: the box files it within about 2 minutes: todo-file list shows the result")
        return
    end = time.monotonic() + wait_secs()
    while True:
        word, what = result(me, key)
        if word == "filed":
            print(f"todo-file: {dict(answer='answer added to', done='closed').get(cmd, 'filed as')} {what} "
                  "(the copy under /opt/claude-vm/todo shows it in a few minutes)")
            return
        if word == "refused":
            die(f"refused, the list is unchanged: {why(what)} ({what})")
        if time.monotonic() >= end:
            break
        time.sleep(0.5)
    print(f"todo-file: not in the list yet{': ' + why(what) if word else ''}. It is saved and the box tries again "
          "each minute: do not file it again; todo-file list shows the result")


def entry_head(args, copy, where, strict):
    """(the entry's lines kind to title or note, the message's end) after the checks against the list's copy. strict:
    a note's id must be in the copy (the tap route to the global list); without a tap the box checks it at GitHub's
    main, which knows an item filed a minute ago."""
    cmd = args[0]
    kinds, prefixes, sections, ids, what = copy
    # Every section's <kind>- (triage 2 fix 3, re-review N2), not only the VM kinds': split's <kind>-<n> ids, which
    # actions-index.mjs's new refuses, so the PC could never file the entry.
    split = {f"{k}-" for k in sections}
    if cmd == "new":
        _, kind, prefix, title = args
        if kind not in kinds:
            die(f"kind '{kind}' is not one a VM entry may have in {where} ({' '.join(sorted(kinds))})")
        if not PREFIX.match(prefix) or prefix in split or prefix not in prefixes:
            die(f"prefix '{prefix}' is not one {where} uses ({' '.join(sorted(prefixes))})")
        check_title(title)
        return f"kind: {kind}\nprefix: {prefix}\ntitle: {title}", f"{kind} {prefix}: {title}"
    else:
        m = ID.match(args[1])
        if not m:
            die(f"'{args[1]}' is not an item id (letters, then 1 to 6 digits)")
        if cmd == "note" and "comment" not in kinds:
            die(f"{where} takes no comment from the VM (a section and vmKinds): a note cannot be filed")
        if m.group(1) in split:
            die(f"prefix '{m.group(1)}' is not one {where} uses for a VM note (split's <kind>-<n> ids)")
        if strict:  # the PC's note checks, made before the body is read (R6): no stdin needed, no write, no request
            # The id's item or detail/ file, as the PC's idsHere counts (triage 1 fix 6: no open-prefix check, the
            # global list's closed ids are all in detail/). The copy syncs when main moves or hourly (fix 11).
            if args[1] not in ids:
                die(f"no item {args[1]} in the global list's copy ({what}, GitHub's main then; up to an "
                    "hour behind it): check the id; for an item filed since, put the note in your reply")
        return f"kind: {'comment' if cmd == 'note' else cmd}\nprefix: {m.group(1)}\nnote: {args[1]}", f"{cmd} on {args[1]}"


def file_entry(args, verify, forced=False, wait=True):
    cmd = args[0]
    n = 4 if cmd == "new" else 2
    target = None  # --for: only the exact trailing pair, after new's three or the one id
    if len(args) == n + 2 and args[n] == "--for":
        target, args = args[-1], args[:-2]
    if len(args) != n:
        usage(2)
    if target is not None and target != "global":
        die("--for takes only the value global")
    # --verify tries the tap's route, also while the box files with no tap (--verify-direct tries that one)
    direct = None if verify and not forced and cmd in ("new", "note") else direct_route(cmd, bool(target), forced)
    if direct:
        glst, gpaths, me, g = direct
        head = entry_head(args, copy_of(glst, gpaths), "the global list", strict=False)[0]
        file_direct(me, g, cmd, f"{head}\nfrom: {me}\nfor: global", read_body(need=cmd != "new"), verify, wait)
        return
    lst, paths, me, g = the_list(gate=not verify)
    clst, cpaths, where = lst, paths, f"{lst}'s list"  # the list whose copy checks the entry, and its name in messages
    if target:
        todo = todo_rows()
        clst = global_row(todo)
        cpaths, where = todo[clst], "the global list"
    mark = bool(target) and clst != lst  # the global row's own sessions write unmarked (R5)
    head, msg = entry_head(args, copy_of(clst, cpaths), where, strict=bool(target))
    msg = ("vm-todo for global: " if mark else "vm-todo: ") + msg
    head += f"\nfrom: {me}" + ("\nfor: global" if mark else "")
    body = read_body(need=cmd == "note")
    if sum(1 for k in entries(g, "vm/todo-") if int(k[:10]) >= day_start()) >= CAP:
        die(f"{CAP} entries today already: put the rest in your reply")
    base = g("rev-parse", "--verify", "refs/remotes/origin/main^{commit}").strip()
    if g("cat-file", "-e", f"{base}:vm-todo", ok=True)[0]:
        die(f"{lst}'s origin/main already holds vm-todo/ (an entry merged by hand?): tell the owner, put it in your reply")
    key = f"{int(time.time())}-{os.urandom(8).hex()}"
    if not KEY.match(key):
        die(f"the clock reads {key[:-17]}")
    text = f"vm-todo 1\nkey: {key}\n{head}\n---\n{body}\n" if body else f"vm-todo 1\nkey: {key}\n{head}\n---\n"
    blob = g("hash-object", "-w", "--no-filters", "--stdin", inp=text.encode()).strip()
    sub = g("mktree", "-z", inp=f"100644 blob {blob}\t{key}.md\0".encode()).strip()
    top = g("ls-tree", "-z", base).encode() + f"040000 tree {sub}\tvm-todo\0".encode()
    tree = g("mktree", "-z", inp=top).strip()
    commit = g("commit-tree", "--no-gpg-sign", tree, "-p", base, "-m", msg).strip()  # the message: msg and one \n
    branch = f"verify-{verify}-todo-{key}" if verify else f"vm/todo-{key}"
    g("update-ref", f"refs/heads/{branch}", commit, "")  # create only: an existing ref fails
    print(f"todo-file: {branch} {commit[:12]} in {lst}")
    if verify:
        return
    c, out, err = run(["bash", PUSH_REQUEST, lst, branch])
    sys.stdout.write(out)
    if c != 0:
        sys.stderr.write(err)
        die(f"the entry is made, its push request not: file it with: push-request {lst} {branch}")
    print("todo-file: saved; it needs the owner's approval on the phone, then it enters the list when the PC is back")


class NoList(Exception):
    pass


def direct_lines():
    """This repo's entries that need no tap, newest first, each with its result; None when that route is not here."""
    own = own_repo()
    refs = {k: s for k, s in direct_refs(own[1]).items() if int(k[:10]) >= time.time() - LIST_DAYS * 86400} if own else {}
    if not refs and not (own and direct_on()):
        return None
    n, lines = {"filed": 0, "refused": 0, "waiting": 0}, []
    for k in sorted(refs, reverse=True):
        word, what = result(own[0], k)
        n[word or "waiting"] += 1
        if len(lines) >= 40:
            continue
        _, text = own[1]("cat-file", "blob", refs[k], ok=True)
        f = dict(x.split(": ", 1) for x in text.split("\n")[:6] if ": " in x)
        kind = f.get("kind", "?")
        subj = f"{kind}: {f['title']}" if "title" in f else f"{'note' if kind == 'comment' else kind} on {f.get('note', '?')}"
        say = {"filed": what, "": "the box has not read it yet"}.get(word, why(what))
        lines.append("".join(c for c in f"  {k} {word or 'saved'}: {subj} ({say})" if c.isprintable()))
    return [f"todo-file: global list, no tap, from {own[0]}: {n['waiting']} not in the list yet, {n['refused']} refused, "
            f"{n['filed']} filed (last {LIST_DAYS} days)"] + lines


def list_entries():
    def stop(msg):
        raise NoList(msg)
    direct = direct_lines()
    try:
        lst, _, _, g = the_list(gate=True, fail=stop)
    except NoList as e:
        if direct is None:
            die(str(e))
        print("\n".join(direct))
        return
    since, pushed, shown = int(time.time()) - LIST_DAYS * 86400, 0, []
    for k, subj in sorted(entries(g, "vm/todo-").items(), reverse=True):
        if int(k[:10]) < since:
            continue
        c, out, err = run(["bash", PUSH_REQUEST, "state", lst, f"vm/todo-{k}"])
        vk, _, word = out.strip().partition(" ")
        if c != 0 or not word:
            word = "unknown"
        if word == "pushed":
            pushed += 1
            continue
        again = f"; again: push-request {lst} vm/todo-{k}"
        say = {"open": "waiting for the owner's approval", "queued": "the box is preparing the request",
               "none": "no push request" + again if vk == "-" else "not picked up by the box yet"}.get(word, word + again)
        shown.append(f"  {k} {word}: {subj.removeprefix('vm-todo: ')} ({say})")
    print(f"todo-file: {lst}: {len(shown)} not pushed, {pushed} pushed (last {LIST_DAYS} days)")
    for line in shown + (direct or []):
        print(line)


class IndexRefused(Exception):
    pass


def index_check(lst):
    """--index-check (the docstring above): the same reads as an entry's (copy_of, then read_index for the full sha),
    each refusal's text as the reason. A name todo.conf does not list is refused, never looked up."""
    def stop(msg, code=1):
        raise IndexRefused(msg)
    try:
        todo = todo_rows()
        if lst not in todo:
            raise IndexRefused("not a todo.conf list")
        copy_of(lst, todo[lst], stop)
        sha = read_index(lst, stop).get("sha")
        if not (isinstance(sha, str) and re.fullmatch(r"[0-9a-f]{40}", sha)):
            raise IndexRefused("its index names no commit")
    except IndexRefused as e:
        print(f"index {lst} refused {' '.join(str(e).split())[:300]}")
        sys.exit(1)
    print(f"index {lst} ok {sha}")


def main(argv):
    if R and not os.path.exists(R + "/.guest-test-root"):
        die(f"GUEST_ROOT is set but {R}/.guest-test-root is missing")
    if argv[:1] == ["--index-check"]:
        if len(argv) != 2 or not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9._-]{0,99}", argv[1]):
            usage(2)
        index_check(argv[1])
        return
    verify, forced = "", argv[:1] == ["--verify-direct"]
    if forced or argv[:1] == ["--verify"]:
        if len(argv) < 2 or not re.fullmatch(r"[0-9a-f]{8}", argv[1]):
            usage(2)
        verify, argv = argv[1], argv[2:]
    if not argv:
        usage(2)
    if argv[0] in ("-h", "--help"):
        usage(0)
    if argv[0] in ("new", "note", "answer", "done"):
        wait = argv[-1] != "--no-wait"
        file_entry(argv if wait else argv[:-1], verify, forced, wait)
    elif argv == ["list"] and not verify:
        list_entries()
    else:
        usage(2)


if __name__ == "__main__":
    main(sys.argv[1:])
