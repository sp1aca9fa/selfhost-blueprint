#!/usr/bin/python3 -I
"""The managed and phone settings of Claude's VM (A75 plan section 4), with exact paths.

vm-settings.py <managed-base.json> <phone-add.json> <claude's home on disk> <repos.conf> <out-managed> <out-phone> [--allow-github] [--todo-dir <folder>] [--repo-phones <folder> [--todo-share <list>:<repo>]...] [--signin-proxy <ipv4>:<port>]

Why generated: on Linux the sandbox skips glob patterns in denyWrite ("Skipping glob write pattern on
Linux", Claude Code 2.1.335), so `~/code/*/.git/hooks` would protect nothing. Every write deny is spelled
out per repo from repos.conf, and only for paths that exist now (a missing one is not protected and the
sandbox may leave a read-only mask file there): guest-setup.sh and vm-setup-repos.sh create them first and
run this again after each clone. Each write deny is also an `Edit(~/...)` rule (a folder: also its `/**`),
each read deny a `Read(...)` rule. A required path that is missing stops with exit 1: no settings at all
rather than settings with a hole.

The sessions' network (G51, fix 1a): github.com and *.github.com only with --allow-github, which the
conf's SANDBOX_ALLOW_GITHUB=yes gives (guest-common.sh, settings_args); by default sessions reach GitHub only
through `claude-vm sync`, outside the sandbox. The base file may not list them itself.

The to-do copies (part 2a, W135 gap 6; W157 D2): with --todo-dir (guest-common.sh write_settings: $OPT/todo,
which is /opt/claude-vm/todo outside tests) the managed file denies /opt/claude-vm/todo to sandboxed reads
(sandbox.filesystem.denyRead, never a Read() rule: allowManagedPermissionRulesOnly would make that one final and
block every session's own list) and adds no folder. With --repo-phones each top-level repo S of repos.conf gets
<folder>/phone-<S>.json: the phone file plus permissions.additionalDirectories and sandbox.filesystem.allowRead,
both exactly /opt/claude-vm/todo/<L> for each list L of S. L is S's when L is a row of todo.conf (beside
repos.conf) and L = S or L's parent in repos.conf is S, or --todo-share L:S names it. Lists merge across files
(code.claude.com/docs/en/settings, read 2026-12-17), so only a per-repo file may name a list. Generated here,
never taken from a base file (both still refuse the key: W98). Before it is written, that folder and its two parents are each
checked with lstat: a real folder, not a link, root's (under a test root: GUEST_TEST_ROOT_UID or the caller's),
no group or other write; a session can then plant nothing there (no skill, no CLAUDE.md). The folder is also
denied for writes (sandbox and Edit rules). The env key CLAUDE_CODE_ADDITIONAL_DIRECTORIES_CLAUDE_MD (it would
load CLAUDE.md files from added folders) is refused in both files.

The id indexes todo-file reads (vm-bundle plan F5, fix round 2; spec criterion 6: nothing new from another repo
readable in a session): root's /opt/claude-vm/todo-ids/<L>/index.json, one folder per list (vm-base.py put_index;
no item text, but a list's main sha, commit date, ids and prefixes). The managed file denies <todo dir>-ids
(/opt/claude-vm/todo-ids) to sandboxed reads, like the copies (sandbox.filesystem.denyRead, never a Read() rule),
and each phone-<S>.json's allowRead gets exactly <todo dir>-ids/<L> for each list L of S, then the global list's
(todo.conf's one row whose first path is GLOBAL_INDEX, as todo-file.py's GLOBAL_INDEX: every session's --for global
checks against it), when that row is a list this VM clones; none when todo.conf has no such row or more than one
(todo-file refuses --for global then). Never the bare folder; the managed file and the generic phone file get none.

The phone file repeats the managed file's whole `sandbox` block (a second wall if the managed file is ever
missing) and adds the phone keys; an added key may not change a managed value.
"""
import json
import os
import re
import stat
import subprocess
import sys

# Home paths no session may write (plan section 4, plus the shell and git files C2 named: git outside the
# sandbox, in `claude-vm sync`, would follow a planted ProxyCommand, rc line or git config).
HOME_DENY_WRITE = [".ssh", ".bash_profile", ".bash_login", ".bash_logout", ".profile", ".bashrc", ".gitconfig",
                   ".config", ".config/git", ".local/bin", ".local/share/claude", ".nvm", ".claude", ".claude.json"]
# In each git folder: hooks and config run code outside the sandbox; HEAD, main and packed-refs keep the base
# of new worktrees at what `claude-vm sync` fetched. commondir is not denied (A84): Claude Code (2.1.339)
# makes no worktree from a main .git that holds one, and a denied missing path leaves the sandbox's mask
# file there; root's git and the wrapper set GIT_COMMON_DIR instead, so a planted one is never read, and
# ensure_gitdir refuses one. The
# origin refs (C5): Claude Code's worktrees start from origin/<default branch> unless worktree.baseRef is
# "head" (2.1.335); the managed file sets "head", and these stay denied in case a path (Remote Control's
# --spawn worktree) does not follow it.
# Part 2a F-2: the reflogs root's fetch and the move of main append to (git follows a link there); fetch_pre
# refuses a link before each fetch, and these denies close the seconds between that check and the write.
# REFLOGS: the move of main's, required in a main checkout only (denied elsewhere when there). REMOTE_LOGS (part 2a review item 1): the folder under which root's fetch of origin (every
# branch) and recv's fetch of box/pc/* append, denied whole in every git folder, submodules' included (a deny
# on a folder holds for files made under it later; sessions never write remote reflogs). The folder itself, not
# origin and box below it: git removes logs/refs/remotes/<x> as an empty parent when its last ref goes (every
# verify's recv none does), never logs/refs/remotes (part 2a re-review N1). refs/remotes the same way (re-review
# A): lock and rename replace a link at a ref file but follow one at a folder (refs/remotes/box/pc -> ../../heads
# would let recv's prune delete main); sessions never write remote refs (every fetch runs as root's gitc).
REFLOGS = ["logs/HEAD", "logs/ORIG_HEAD", "logs/refs/heads/main"]
REMOTE_LOGS = ["refs/remotes", "logs/refs/remotes"]
GIT_DENY = ["hooks", "config", "HEAD", "refs/heads/main", "refs/remotes/origin/HEAD", "refs/remotes/origin/main",
            "packed-refs"] + REFLOGS + REMOTE_LOGS
GIT_REQUIRED = ["hooks", "config", "HEAD", "packed-refs"]
# Required only in the git folder of a main checkout (ensure_gitdir <g> 1 makes them loose refs).
MAIN_REQUIRED = ["refs/heads/main", "refs/remotes/origin/HEAD", "refs/remotes/origin/main"] + REFLOGS
# In each main checkout: what Claude Code loads as project settings, agents, commands and MCP servers. All
# required (fix 1a item 2): one that does not exist is not denied, so a session could create it with an env
# (BASH_ENV, PATH) that code outside the sandbox would then use; ensure_tree in guest-common.sh makes them.
TREE_DENY = [".claude/settings.json", ".claude/settings.local.json", ".claude/hooks", ".claude/agents",
             ".claude/commands", ".claude/skills", ".mcp.json"]
# In each worktree that exists when this runs (login mode: Remote Control's --spawn worktree, under the main
# checkout's .claude/worktrees): its project settings files, exact paths, with Edit and Write rules (fix 1b
# item 27). A worktree made after this run is not listed (the sandbox skips globs on Linux): vm-verify's
# "writes by Bash" and "project env not honored" still fail for one, never skipped.
WT_DENY = [".claude/settings.json", ".claude/settings.local.json"]
GITHUB = ["github.com", "*.github.com"]
TODO = "/opt/claude-vm/todo"
GLOBAL_INDEX = "global-actions.md"  # todo-file.py's GLOBAL_INDEX: the global list is todo.conf's row with this first path
TODO_ENV = "CLAUDE_CODE_ADDITIONAL_DIRECTORIES_CLAUDE_MD"
NAME = re.compile(r"^[A-Za-z0-9._-]+$")


def die(msg):
    print(f"vm-settings: FAIL: {msg}", file=sys.stderr)
    sys.exit(1)


# W98 (plan section 4): files a session can replace are opened O_NOFOLLOW|O_NONBLOCK and checked on the open
# file (a FIFO or socket would block the read for good, a huge file fill memory), and root's git runs under a
# timeout (a FIFO or lock in a repo blocks git). Either is a FAIL: no settings, so no unit starts on stale ones.
CAP = 16 << 20
GT = int(os.environ.get("GT") or 300)


def read_plain(path):
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK | os.O_NOCTTY | os.O_CLOEXEC)
    with os.fdopen(fd, "rb") as f:
        if not stat.S_ISREG(os.fstat(fd).st_mode):
            die(f"{path} is not a plain file (a FIFO or socket planted?)")
        d = f.read(CAP + 1)
    if len(d) > CAP:
        die(f"{path} is over 16 MiB")
    return d


def load(path):
    try:
        data = json.loads(read_plain(path).decode("utf-8"))
    except (OSError, ValueError) as e:
        die(f"cannot read {path}: {e}")
    if not isinstance(data, dict):
        die(f"{path} is not a JSON object")
    return data


def read_block(data, path):
    """W98 (plan section 3): Claude Code's Read, Grep and Glob run outside the sandbox, so its block on reads
    outside the working folders (permissions.blockReadsOutsideWorkingDirectories, settings reference fetched
    2026-12-07) is what keeps them off /proc and the token. Both files must set it true. Refused anywhere in a
    file: allowManagedReadPathsOnly (its Bash prompts) and additionalDirectories (Claude Code loads skills
    from added folders, and a sandbox-writable one would let a session plant a skill every later session loads)."""
    if (data.get("permissions") or {}).get("blockReadsOutsideWorkingDirectories") is not True:
        die(f"{path} does not set permissions.blockReadsOutsideWorkingDirectories to true")

    def walk(o, where):
        for k, v in (o.items() if isinstance(o, dict) else enumerate(o) if isinstance(o, list) else ()):
            if k in ("allowManagedReadPathsOnly", "additionalDirectories"):
                die(f"{path} sets {where}{k}: refused (W98)")
            walk(v, f"{where}{k}.")
    walk(data, "")
    if TODO_ENV in (data.get("env") or {}):
        die(f"{path} sets env.{TODO_ENV}: refused (part 2a: no CLAUDE.md from an added folder)")


def todo_dir(arg):
    """The to-do folder as the settings name it (TODO), after the lstat checks on it and its two parents."""
    if not arg.endswith(TODO):
        die(f"--todo-dir {arg}: not {TODO} (under a test root: <root>{TODO})")
    root = arg[:-len(TODO)]
    uid = 0
    if root:
        if not os.path.exists(os.path.join(root, ".guest-test-root")):
            die(f"--todo-dir {arg}: {root} is not a test root")
        uid = int(os.environ.get("GUEST_TEST_ROOT_UID", os.getuid()))
    p = arg
    for _ in range(3):
        try:
            st = os.lstat(p)
        except OSError as e:
            die(f"{p}: {e.strerror} (run guest-setup.sh)")
        if not stat.S_ISDIR(st.st_mode):
            die(f"{p} is not a folder (a link?)")
        if st.st_uid != uid or st.st_mode & 0o022:
            die(f"{p} is not root's with no group or other write (uid {st.st_uid}, mode {st.st_mode & 0o7777:o})")
        p = os.path.dirname(p)
    return TODO


PROXY_ENV = ("HTTPS_PROXY", "HTTP_PROXY", "ALL_PROXY", "https_proxy", "http_proxy", "all_proxy")
SYSTEM_CA, SIGNIN_CA = "/etc/ssl/certs/ca-certificates.crt", "/etc/claude-code/signin-ca.pem"


def signin_proxy(arg):
    m = re.fullmatch(r"((?:25[0-5]|2[0-4][0-9]|1[0-9]{2}|[1-9]?[0-9])(?:\.(?:25[0-5]|2[0-4][0-9]|1[0-9]{2}|[1-9]?[0-9])){3}):([1-9][0-9]{3,4})", arg)
    if not m or int(m.group(2)) > 65535:
        die(f"--signin-proxy '{arg}' is not <ipv4>:<port>")
    return arg


def repos(conf):
    """(repo, kind, parent, path, submodule name) per line; the name is repos.conf's, written by the owner's
    install, never read from a parent's git objects, which a session can rewrite (fix 3 item 3)."""
    out = []
    with open(conf, encoding="utf-8") as f:
        for line in f:
            w = line.split()
            if not w or w[0].startswith("#"):
                continue
            if len(w) not in (2, 4, 5) or w[1] not in ("public", "private"):
                die(f"bad line in {conf}: {line.strip()}")
            name = w[0].split("/", 1)[-1]
            parts = [name] + ([w[2]] + w[3].split("/") if len(w) >= 4 else []) + w[4:5]
            if not all(NAME.match(p) and p not in (".", "..") for p in parts):
                die(f"bad name in {conf}: {line.strip()}")
            out.append((name, w[1], w[2] if len(w) >= 4 else None, w[3] if len(w) >= 4 else None, w[4] if len(w) == 5 else None))
    return out


# Root's git, reading only: no hooks, no fsmonitor, no replace objects, no global or system config. The
# package's binary: /usr/bin/git.distrib once guest-setup diverted /usr/bin/git to the wrapper (fix 1b item 25).
GIT = ["/usr/bin/git.distrib" if os.access("/usr/bin/git.distrib", os.X_OK) else "/usr/bin/git", "--no-replace-objects", "-c", "safe.directory=*", "-c", "core.fsmonitor=false",
       "-c", "core.hooksPath=/dev/null"]
GIT_ENV = {"PATH": "/usr/bin:/bin", "HOME": "/nonexistent", "GIT_CONFIG_NOSYSTEM": "1", "GIT_CONFIG_GLOBAL": "/dev/null",
           "GIT_NO_REPLACE_OBJECTS": "1", "LC_ALL": "C"}


def git(repo, args):
    try:
        return subprocess.run(GIT + ["--git-dir", os.path.join(repo, ".git")] + args,
                              env={**GIT_ENV, "GIT_COMMON_DIR": os.path.join(repo, ".git")}, capture_output=True, timeout=GT)
    except subprocess.TimeoutExpired:
        die(f"git timed out after {GT} s in {repo} (a FIFO or lock planted?)")


def main_file(repo, name):
    """The bytes of <name> on the repo's main branch, or None when main has no such file (fix 1a item 3)."""
    spec = f"refs/heads/main:{name}"
    if git(repo, ["cat-file", "-e", spec]).returncode != 0:
        if git(repo, ["rev-parse", "--verify", "--quiet", "refs/heads/main"]).returncode != 0:
            die(f"{repo} has no main branch")
        return None
    r = git(repo, ["cat-file", "blob", spec])
    if r.returncode != 0:
        die(f"cannot read {name} on main in {repo}: {r.stderr.decode(errors='replace').strip()}")
    return r.stdout


def same_as_main(repo):
    """A session can edit the working tree's .gitmodules (renaming a submodule moves the paths denied here
    to a name that does not exist) or .gitignore (whether a nested clone is ignored); only main's count,
    and a working copy that differs stops the settings (fix 1a item 3)."""
    for name in (".gitmodules", ".gitignore"):
        p = os.path.join(repo, name)
        want = main_file(repo, name)
        if os.path.islink(p):
            die(f"{p} is a link")
        have = read_plain(p) if os.path.lexists(p) else None
        if have != want:
            die(f"{p} differs from main's: commit it or put main's back (git -C {repo} checkout main -- {name})")


def main(argv):
    usage = "usage: vm-settings.py <managed-base> <phone-add> <home> <repos.conf> <out-managed> <out-phone> [--allow-github] [--todo-dir <folder>] [--repo-phones <folder> [--todo-share <list>:<repo>]...] [--signin-proxy <ipv4>:<port>]"
    if len(argv) < 7:
        die(usage)
    base, phone_add, home, conf, out_m, out_p = argv[1:7]
    opts, todo, i = argv[7:], None, 0
    github, proxy, phones, shares = False, None, None, []
    while i < len(opts):
        if opts[i] == "--allow-github" and not github:
            github, i = True, i + 1
        elif opts[i] == "--signin-proxy" and proxy is None and i + 1 < len(opts):
            proxy, i = signin_proxy(opts[i + 1]), i + 2
        elif opts[i] == "--todo-dir" and todo is None and i + 1 < len(opts):
            todo, i = todo_dir(opts[i + 1]), i + 2
        elif opts[i] == "--repo-phones" and phones is None and i + 1 < len(opts):
            phones, i = opts[i + 1], i + 2
        elif opts[i] == "--todo-share" and i + 1 < len(opts) and re.fullmatch(r"[A-Za-z0-9._-]+:[A-Za-z0-9._-]+", opts[i + 1]):
            shares, i = shares + [tuple(opts[i + 1].split(":"))], i + 2
        else:
            die(usage)
    if shares and not (phones and todo):
        die("--todo-share needs --repo-phones and --todo-dir")
    managed, add = load(base), load(phone_add)
    read_block(managed, base)
    read_block(add, phone_add)
    domains = managed.setdefault("sandbox", {}).setdefault("network", {}).setdefault("allowedDomains", [])
    if any(d in domains for d in GITHUB):
        die(f"{base} lists {' or '.join(GITHUB)}: only --allow-github (SANDBOX_ALLOW_GITHUB=yes) adds them")
    if github:
        domains.extend(GITHUB)
    env = managed.setdefault("env", {})
    if any(env.get(k) for k in PROXY_ENV) or env.get("NODE_EXTRA_CA_CERTS") != SYSTEM_CA:
        die(f"{base} sets a proxy or a CA file: only --signin-proxy (SIGNIN_PROXY=on on the box) sets them")
    if proxy:
        # W107 (G52 part 5): Claude's own traffic goes through the box's sign-in proxy, which holds the real
        # sign-in; the VM trusts the proxy's name-constrained kit CA on top of the system's (Node adds it).
        # G52 hole 9 fix C5: plain http too (the direct web way is closed), and the VM's own loopback never proxied.
        px, local = f"http://{proxy}", "localhost,127.0.0.1,::1"
        env.update({"HTTPS_PROXY": px, "https_proxy": px, "HTTP_PROXY": px, "http_proxy": px,
                    "NO_PROXY": local, "no_proxy": local, "NODE_EXTRA_CA_CERTS": SIGNIN_CA})
    home = home.rstrip("/")
    deny_write, dirs, write_rules = [], set(), []

    def deny(rel, required):
        p = os.path.join(home, rel)
        if os.path.islink(p):
            die(f"{p} is a link: a deny there would protect its target, not it")
        if not os.path.exists(p):
            if required:
                die(f"{p} is missing (run guest-setup.sh): a missing path is not protected")
            return
        deny_write.append("~/" + rel)
        if os.path.isdir(p):
            dirs.add("~/" + rel)

    for rel in HOME_DENY_WRITE:
        deny(rel, True)
    for name, kind, parent, sub, mod in repos(conf):
        if parent is None:
            top = f"code/{name}"
            if not os.path.isdir(os.path.join(home, top, ".git")):
                if kind == "private":
                    continue  # not cloned yet: vm-setup-repos.sh runs this again after the clone
                die(f"~/{top} is not cloned (run guest-setup.sh)")
            gits = [(f"{top}/.git", True)]
            trees = [top]
            same_as_main(os.path.join(home, top))
        else:
            if mod:
                g = f"code/{parent}/.git/modules/{mod}"
                gits = [(g, False)]
                if not os.path.isdir(os.path.join(home, g)):
                    continue  # not cloned yet: vm-setup-repos.sh runs this again after the clone
                deny(f"code/{parent}/{sub}/.git", True)
            else:
                g = f"code/{parent}/{sub}/.git"
                gits = [(g, True)]
                if not os.path.isdir(os.path.join(home, g)):
                    continue
            trees = []
        for g, main_ref in gits:
            for x in GIT_DENY:
                deny(f"{g}/{x}", x in GIT_REQUIRED or x in REMOTE_LOGS or (main_ref and x in MAIN_REQUIRED))
        for t in trees:
            for x in TREE_DENY:
                deny(f"{t}/{x}", True)
            wts = os.path.join(home, t, ".claude", "worktrees")
            if os.path.isdir(wts) and not os.path.islink(wts):
                for n in sorted(os.listdir(wts)):
                    if not NAME.match(n) or os.path.islink(os.path.join(wts, n)) or not os.path.isdir(os.path.join(wts, n)):
                        continue
                    for x in WT_DENY:
                        before = len(deny_write)
                        deny(f"{t}/.claude/worktrees/{n}/{x}", False)
                        if len(deny_write) > before:
                            write_rules.append(deny_write[-1])

    sb = managed.setdefault("sandbox", {})
    fs = sb.setdefault("filesystem", {})
    if fs.get("denyWrite"):
        die(f"{base} already lists denyWrite paths: they are generated here")
    if todo:
        deny_write += [todo, todo + "-more"]
        dirs.update((todo, todo + "-more"))
    fs["denyWrite"] = deny_write
    perms = managed.setdefault("permissions", {})
    rules = list(perms.get("deny", []))
    for p in deny_write:
        r = p if p.startswith("~/") else "/" + p  # an absolute path is //path in a rule
        rules.append(f"Edit({r})")
        if p in dirs:
            rules.append(f"Edit({r}/**)")
        if p in write_rules:
            rules.append(f"Write({p})")
    for p in fs.get("denyRead", []):
        r = p if p.startswith("~/") else "/" + p  # an absolute path is //path in a rule
        rules.append(f"Read({r})")
        if os.path.isdir(os.path.join(home, p[2:])) if p.startswith("~/") else os.path.isdir(p):
            rules.append(f"Read({r}/**)")
    perms["deny"] = list(dict.fromkeys(rules))
    if todo:
        fs["denyRead"] = list(fs.get("denyRead", [])) + [todo, todo + "-ids", todo + "-more"]  # after the Read() rules: a sandbox deny only

    phone = json.loads(json.dumps({"sandbox": sb}))
    merge(phone["sandbox"], add.get("sandbox", {}), "sandbox")
    for k, v in add.items():
        if k != "sandbox":
            phone[k] = v
    outs = [(out_m, managed), (out_p, phone)]
    if phones:
        lists, glob, mine = todo_lists(conf, shares) if todo else ({}, None, {})
        for name, kind, parent, sub, mod in repos(conf):
            if parent is None:
                own = json.loads(json.dumps(phone))
                # kumo-vm F4: Go's caches per repo (guest-setup.sh makes the folder), so no other repo's sandbox can
                # change what this one's build runs. Not in the managed file: its env would win over this one.
                go = f"/home/claude/.local/share/claude-go/{name}"
                own.setdefault("env", {}).update(GOMODCACHE=f"{go}/mod", GOCACHE=f"{go}/build")
                own["sandbox"].setdefault("filesystem", {}).setdefault("allowWrite", []).append(go)
                if todo:
                    # A142: <todo>-more/<L> (its reports and builds) only for L's own repo, never by a share
                    paths = [f"{todo}/{x}" for x in lists.get(name, [])] + [f"{todo}-more/{x}" for x in mine.get(name, [])]
                    own.setdefault("permissions", {})["additionalDirectories"] = paths
                    a = own["sandbox"].setdefault("filesystem", {}).setdefault("allowRead", [])
                    ids = [f"{todo}-ids/{x}" for x in lists.get(name, []) + ([glob] if glob else [])]
                    a.extend(x for x in paths + ids if x not in a)
                outs.append((os.path.join(phones, f"phone-{name}.json"), own))
                # a123 (log, main-session decision): the phone terminal's sessions also take no skill's !`cmd`
                # block (it would run outside the sandbox before the model sees it); Remote Control's file is unchanged.
                term = json.loads(json.dumps(own))
                term["disableSkillShellExecution"] = True
                outs.append((os.path.join(phones, f"term-{name}.json"), term))
    for path, data in outs:
        with open(path, "w", encoding="utf-8") as f:
            json.dump(data, f, indent=2)
            f.write("\n")


def todo_lists(conf, shares):
    """{top-level repo: [its lists]} (W157 D2): each todo.conf row L goes to L itself when L is a top-level repo,
    else to L's parent in repos.conf; then each --todo-share L:S. A share naming a list not in todo.conf or a repo
    that is not a top-level row of repos.conf stops the settings. Also returns the global list: the one row whose
    first path is GLOBAL_INDEX, when exactly one such row is a list here (else None), and {top-level repo: its own
    lists}, the shares left out (A142: only those get <todo>-more)."""
    rows = repos(conf)
    top = [n for n, k, p, s, m in rows if p is None]
    parent = {n: p for n, k, p, s, m in rows}
    path = os.path.join(os.path.dirname(conf), "todo.conf")
    names, first, plus = [], {}, set()
    try:
        with open(path, encoding="utf-8") as f:
            for line in f:
                w = line.split()
                if w and not w[0].startswith("#"):
                    names.append(w[0])
                    first.setdefault(w[0], w[1] if len(w) > 1 else "")
                    if any(x.startswith("+") for x in w[1:]):
                        plus.add(w[0])
    except OSError as e:
        die(f"cannot read {path}: {e.strerror}")
    kind = {n: k for n, k, p, s, m in rows}
    out, mine = {}, {}
    for n in [x for x in names if x in kind]:  # a list this VM does not clone is skipped, as read_todo does
        if kind[n] != "private":
            die(f"{path}: {n} is not a private repo in {conf}")
        out.setdefault(n if parent[n] is None else parent[n], []).append(n)
        if n in plus:  # its +folders' copy (vm-sync-ops todo): only a row with one has it
            mine.setdefault(n if parent[n] is None else parent[n], []).append(n)
    for n, s in shares:
        if n not in names or n not in kind:
            die(f"--todo-share {n}:{s}: {n} is not a list in {path}")
        if s not in top:
            die(f"--todo-share {n}:{s}: {s} is not a top-level repo in {conf}")
        if n not in out.setdefault(s, []):
            out[s].append(n)
    glob = [n for n in names if first.get(n) == GLOBAL_INDEX]
    return out, glob[0] if len(glob) == 1 and glob[0] in kind else None, mine


def merge(into, extra, where):
    """Adds the phone keys; lists grow, an existing scalar may not change."""
    for k, v in extra.items():
        if k not in into:
            into[k] = v
        elif isinstance(into[k], dict) and isinstance(v, dict):
            merge(into[k], v, f"{where}.{k}")
        elif isinstance(into[k], list) and isinstance(v, list):
            into[k] = into[k] + [x for x in v if x not in into[k]]
        elif into[k] != v:
            die(f"the phone file would change {where}.{k} from {into[k]!r} to {v!r}")


if __name__ == "__main__":
    main(sys.argv)
