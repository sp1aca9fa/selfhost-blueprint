#!/usr/bin/python3 -I
"""Folder trust for Claude's VM without a terminal (A75 plan section 6; permissions.md: a folder whose
projects entry in ~/.claude.json has hasTrustDialogAccepted true is trusted), and Claude Code's first-run
setup marked done (hasCompletedOnboarding). Without that mark an interactive claude starts with the first-run
screens, whose connection test asks platform.claude.com for /v1/oauth/hello: the sign-in proxy refuses that path,
and claude exits with status 1 (A137 step 6, 2026-12-20; the same flag alone was enough on 2.1.349 and 2.1.353).

vm-trust.py --check <claude.json> <dir>...   exit 0: every dir trusted and the mark set; 3: a change is needed
vm-trust.py <claude.json> <dir>...           sets them, keeping every other key; prints "trusted <dir>", "first run marked done"

Exit 1 on anything unexpected, without writing: a file that is not JSON or not an object, a projects
entry that is not an object, a link, a dir that is not an absolute plain path. Run while no Claude
process of that user runs (it rewrites the whole file). A new file is mode 0600; an existing one keeps
its mode and owner. The write is a rename of a complete file in the same folder.
"""
import json
import os
import re
import stat
import sys

DIR = re.compile(r"^/home/claude/code/[A-Za-z0-9][A-Za-z0-9._-]{0,63}$")


def die(msg):
    print(f"vm-trust: FAIL: {msg}", file=sys.stderr)
    sys.exit(1)


def main(argv):
    check = len(argv) > 1 and argv[1] == "--check"
    args = argv[2:] if check else argv[1:]
    if len(args) < 2:
        die("usage: vm-trust.py [--check] <claude.json> <dir>...")
    path, dirs = args[0], args[1:]
    for d in dirs:
        if not DIR.match(d) or ".." in d:
            die(f"'{d}' is not a repo folder under /home/claude/code")
    if os.path.islink(path):
        die(f"{path} is a link")
    data, st = {}, None
    if os.path.exists(path):
        # W98: opened without following a link or waiting on a FIFO, and checked on the open file
        try:
            fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK | os.O_NOCTTY | os.O_CLOEXEC)
        except OSError as e:
            die(f"cannot open {path}: {e.strerror}")
        st = os.fstat(fd)
        if not stat.S_ISREG(st.st_mode):
            os.close(fd)
            die(f"{path} is not a plain file (a FIFO or socket planted?)")
        try:
            with os.fdopen(fd, "rb") as f:
                raw = f.read((16 << 20) + 1)
            if len(raw) > 16 << 20:
                die(f"{path} is over the limit of 16 MiB (a normal one is far under 1 MB; what filled it?): "
                    "move it away and run setup again, which makes a new one: nothing written")
            data = json.loads(raw.decode("utf-8"))
        except ValueError as e:
            die(f"{path} is not JSON ({e}): nothing written")
        if not isinstance(data, dict):
            die(f"{path} is not a JSON object: nothing written")
    projects = data.setdefault("projects", {})
    if not isinstance(projects, dict):
        die(f"projects in {path} is not an object: nothing written")
    todo = []
    for d in dirs:
        entry = projects.setdefault(d, {})
        if not isinstance(entry, dict):
            die(f"projects[{d}] in {path} is not an object: nothing written")
        if entry.get("hasTrustDialogAccepted") is not True:
            entry["hasTrustDialogAccepted"] = True
            todo.append(d)
    first = data.get("hasCompletedOnboarding") is not True
    if check:
        sys.exit(3 if todo or first else 0)
    if not todo and not first:
        return
    data["hasCompletedOnboarding"] = True
    tmp = f"{path}.vm-trust.tmp"
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600 if st is None else st.st_mode & 0o777)
    try:
        if st is not None:
            os.fchown(fd, st.st_uid, st.st_gid)
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            json.dump(data, f, indent=2)
            f.write("\n")
            f.flush()
            os.fsync(f.fileno())
        os.replace(tmp, path)
    except BaseException:
        if os.path.exists(tmp):
            os.unlink(tmp)
        raise
    for d in todo:
        print(f"trusted {d}")
    if first:
        print("first run marked done")


if __name__ == "__main__":
    main(sys.argv)
