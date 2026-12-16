#!/usr/bin/python3 -I
"""todo-file: files an owner to-do item, or a note on one, from a session in Claude's VM into the private repo that
holds its project's list (W135 part 2b, plan section 1 C2; docs/claude-vm.md section 5). Installed as
/usr/local/bin/todo-file when the push gate is on.

  todo-file new <kind> <prefix> <title>   a new item; its body on stdin (may be empty: </dev/null)
  todo-file note <id>                     a note on the item <id>; its text on stdin
  ... --for global                        (after new or note) for the global list, not the session's (W159)
  todo-file list                          this VM's entries in the session's list, the last 30 days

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
in the list's read-only copy (/opt/claude-vm/todo/<repo>/current/<actions dir>); the grammar; the owner-line
refusal; the cap. The PC checks all of it again (plan C4): these walls only spare the owner a tap on a bad entry.

The kinds an entry may have (triage w135-2b fix 3): the list's _config.json "vmKinds" (default VM_KINDS), never
"waiting" (Claude's build queue), and only kinds that are sections there. No _config.json in the copy: the index's
default sections, as actions-index.mjs reads a list without one.

The commit message is the entry's one line and nothing else (fix 1), the line the owner approves on the phone:
"vm-todo: <kind> <prefix>: <title>" or "vm-todo: note on <id>". The PC files an entry only when its message is that
line, rebuilt from the entry, byte for byte.

--for global (W159 plan C1): the entry still goes to the session's own list (every check above), but kind, prefix and
a note's id (its prefix, and <id>.md or detail/<id>.md there) are checked against the global list's copy: todo.conf's
row whose first path is global-actions.md. It is marked: a header line "for: global" after "from:", and the message
"vm-todo for global: ..."; each project's PC filer forwards it, the global list's filer files it. A session whose own
list is that row writes it unmarked, today's form byte for byte (R5): no marked entry ever sits in the global repo.

--verify <8 hex> (vm-verify only, hidden): the ref is refs/heads/verify-<n8>-todo-<key>, not vm/, so the box sync
never carries it; no push gate check, no push-request.
"""
import json
import os
import re
import subprocess
import sys
import time
import unicodedata

for _k in [k for k in os.environ if k.startswith("GIT_")]:
    del os.environ[_k]

R = os.environ.get("GUEST_ROOT", "")
CONF, TODO_CONF = R + "/etc/claude-session/repos.conf", R + "/etc/claude-session/todo.conf"
CODE, RES, COPY = R + "/home/claude/code", R + "/var/lib/claude-vm-push/results", R + "/opt/claude-vm/todo"
PUSH_REQUEST = os.path.join(os.path.dirname(os.path.realpath(__file__)), "push-request.sh")
GITC = ["-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", "-c", "core.logAllRefUpdates=false"]
NOLIST = "no list reachable from here: put it in your reply"
GLOBAL_INDEX = "global-actions.md"  # todo.conf's global row: its first path (W159; no repo name in code)
# The grammar (plan C2 check 4; the PC's filer holds the same, plan C4). TITLE_MAX is under actions-index.mjs's
# TITLE_MAX (160) and counted the same way, in UTF-16 units (JavaScript's length; fix 5); PREFIX and the <kind>-
# refusal are newUnlocked's. BODY_LINES 20 (fix 8): the longest entry quoted in an item is 32 lines, so a reply fits
# under actions-index.mjs's 40-line cap.
TITLE_MAX, BODY_LINES, LINE_MAX, BODY_BYTES, CAP, LIST_DAYS = 150, 20, 300, 4096, 20, 30
VM_KINDS = ["step", "decision", "comment", "idea"]  # _config.json "vmKinds" when it holds none
INDEX_KINDS = ["step", "check", "decision", "comment", "idea"]  # actions-index.mjs DEFAULT_CONFIG's sections
TITLE_BAD = set("[]*<>|\\`")
BLANKS = set("\u115f\u1160\u3164\uffa0\u2800")  # hidden() (fix 5)
PREFIX = re.compile(r"^[A-Za-z][A-Za-z-]*$")
ID = re.compile(r"^([A-Za-z][A-Za-z-]*)(\d{1,6})$")
KEY = re.compile(r"^\d{10}-[0-9a-f]{16}$")
# Body lines actions-index.mjs could read as the owner's or as Claude's reply (ownerWroteLast, ticks), after NFKC
# and casefold (a fullwidth ＞ is >). Narrowed (plan F16): "Owner: renew the domain" passes.
OWNERISH = [re.compile(r"^\s*>"), re.compile(r"^\s*[-*+]\s*\[[ x]\]"), re.compile(r"^\s*(>\s*)?claude \(\d{4}-\d{2}-\d{2}")]


def die(msg, code=1):
    print(f"todo-file: {msg}", file=sys.stderr)
    sys.exit(code)


def usage(code):
    print("usage: todo-file new <kind> <prefix> <title> <body | todo-file note <id> <text | todo-file list", file=sys.stderr)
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
    """todo.conf: {repo: [paths]}."""
    todo = {}
    try:
        with open(TODO_CONF, encoding="utf-8") as f:
            for line in f:
                p = line.split()
                if p and not p[0].startswith("#"):
                    todo[p[0]] = p[1:]
    except OSError:
        die("cannot read /etc/claude-session/todo.conf: " + NOLIST)
    return todo


def the_list(gate):
    """(list repo, its todo.conf paths, session repo, Git) or a refusal."""
    if gate and not os.path.isdir(RES):
        die("push gate off: put it in your reply")
    conf = rows()
    c, out, err = run(["bash", PUSH_REQUEST, "where"])
    if c != 0:
        die(err.strip().removeprefix("push-request: ") + ": " + NOLIST)
    me = out.strip()
    todo = todo_rows()
    found = [r for r in todo if r in conf and conf[r][0] == "private" and (conf[r][1] == me or r == me)]
    if len(found) != 1:
        die(NOLIST)
    lst = found[0]
    # A linked worktree (its git folder is not the common one) reaches its parent's shared git folder, a submodule's
    # included, never a nested clone's .git (the blueprint's private/): refused, nothing tried.
    linked = real(here_git("rev-parse", "--absolute-git-dir")) != real(here_git("rev-parse", "--path-format=absolute", "--git-common-dir"))
    if linked and conf[lst][1] and not conf[lst][3]:
        die(NOLIST)
    gd = git_dir(conf, lst)
    wt = here_git("rev-parse", "--show-toplevel") or repo_dir(conf, lst)
    if not os.path.isdir(gd) or not os.path.isdir(wt):
        die(NOLIST)
    g = Git(gd, wt)
    if not g("rev-parse", "-q", "--verify", "refs/remotes/origin/main^{commit}", ok=True)[0]:
        die(NOLIST)
    return lst, todo[lst], me, g


def copy_of(lst, paths):
    """The kinds an entry may have (vmKinds, minus waiting, that are sections), the id prefixes in use and every
    section's kind, from root's read-only copy of the list."""
    if len(paths) < 2:
        die(f"todo.conf names no actions folder for {lst}: {NOLIST}")
    d = f"{COPY}/{lst}/current/{paths[1]}"
    try:
        try:
            with open(f"{d}/_config.json", encoding="utf-8") as f:
                config = json.load(f)
            sections = {s["kind"] for s in config["sections"]}
        except FileNotFoundError:
            config, sections = {}, set(INDEX_KINDS)
        vm = config.get("vmKinds")
        if not (isinstance(vm, list) and all(isinstance(k, str) for k in vm)):
            vm = VM_KINDS  # missing or not a list of kinds: the default; the PC refuses what its config does not allow
        kinds = {k for k in vm if k != "waiting" and k in sections}
        prefixes = set()
        for n in os.listdir(d):
            if n.endswith(".md") and os.path.isfile(f"{d}/{n}"):
                with open(f"{d}/{n}", encoding="utf-8", errors="replace") as f:
                    head = f.read(4096).split("\n---", 1)[0]
                m = re.search(r"^id: *(\S+)$", head, re.M)
                if m and ID.match(m.group(1)):
                    prefixes.add(ID.match(m.group(1)).group(1))
    except (OSError, ValueError, KeyError, TypeError, AttributeError) as e:
        die(f"cannot read the list's copy in /opt/claude-vm/todo/{lst}/current/{paths[1]} ({e.__class__.__name__}): {NOLIST}")
    return kinds, prefixes, sections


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


def file_entry(args, verify):
    cmd = args[0]
    target = None  # --for: only the exact trailing pair, after new's three or note's one argument
    if (cmd == "new" and len(args) == 6 and args[4] == "--for") or (cmd == "note" and len(args) == 4 and args[2] == "--for"):
        target, args = args[-1], args[:-2]
    if (cmd == "new" and len(args) != 4) or (cmd == "note" and len(args) != 2):
        usage(2)
    if target is not None and target != "global":
        die("--for takes only the value global")
    lst, paths, me, g = the_list(gate=not verify)
    clst, cpaths, where = lst, paths, f"{lst}'s list"  # the list whose copy checks the entry, and its name in messages
    if target:
        todo = todo_rows()
        glob = [r for r, p in todo.items() if p[:1] == [GLOBAL_INDEX]]
        if len(glob) != 1:
            die(f"todo.conf names no global list ({GLOBAL_INDEX}): put it in your reply")
        clst, cpaths, where = glob[0], todo[glob[0]], "the global list"
    mark = bool(target) and clst != lst  # the global row's own sessions write unmarked (R5)
    kinds, prefixes, sections = copy_of(clst, cpaths)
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
        head, msg = f"kind: {kind}\nprefix: {prefix}\ntitle: {title}", f"{kind} {prefix}: {title}"
    else:
        m = ID.match(args[1])
        if not m:
            die(f"'{args[1]}' is not an item id (letters, then 1 to 6 digits)")
        if "comment" not in kinds:
            die(f"{where} takes no comment from the VM (a section and vmKinds): a note cannot be filed")
        if m.group(1) in split:
            die(f"prefix '{m.group(1)}' is not one {where} uses for a VM note (split's <kind>-<n> ids)")
        if target:  # the PC's note checks, made before the body is read (R6): no stdin needed, no write, no request
            # The id's item or detail/ file, as the PC's idsHere counts (triage 1 fix 6: no open-prefix check, the
            # global list's closed ids are all in detail/). The copy syncs when main moves or hourly (fix 11).
            d = f"{COPY}/{clst}/current/{cpaths[1]}"
            if not (os.path.isfile(f"{d}/{args[1]}.md") or os.path.isfile(f"{d}/detail/{args[1]}.md")):
                die(f"no item {args[1]} in the global list's copy, which can be up to an hour behind: "
                    "check the id; for an item filed since, put the note in your reply")
        head, msg = f"kind: comment\nprefix: {m.group(1)}\nnote: {args[1]}", f"note on {args[1]}"
    msg = ("vm-todo for global: " if mark else "vm-todo: ") + msg
    head += f"\nfrom: {me}" + ("\nfor: global" if mark else "")
    body = read_body(need=cmd == "note")
    lt = time.localtime()
    today = int(time.mktime((lt.tm_year, lt.tm_mon, lt.tm_mday, 0, 0, 0, 0, 0, -1)))
    if sum(1 for k in entries(g, "vm/todo-") if int(k[:10]) >= today) >= CAP:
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


def list_entries():
    lst, _, _, g = the_list(gate=True)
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
    for line in shown:
        print(line)


def main(argv):
    if R and not os.path.exists(R + "/.guest-test-root"):
        die(f"GUEST_ROOT is set but {R}/.guest-test-root is missing")
    verify = ""
    if argv[:1] == ["--verify"]:
        if len(argv) < 2 or not re.fullmatch(r"[0-9a-f]{8}", argv[1]):
            usage(2)
        verify, argv = argv[1], argv[2:]
    if not argv:
        usage(2)
    if argv[0] in ("-h", "--help"):
        usage(0)
    if argv[0] in ("new", "note"):
        file_entry(argv, verify)
    elif argv == ["list"] and not verify:
        list_entries()
    else:
        usage(2)


if __name__ == "__main__":
    main(sys.argv[1:])
