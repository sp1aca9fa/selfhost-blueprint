#!/usr/bin/python3 -I
"""Root's copies of the blueprint's base (agents, commands, the stop and slug gates) and of the global rules
in Claude's VM (vm-parity part 1, W135 gaps 1 and 2; plan-fixes F-3, F-8, R-3).

vm-base.py base|rules <git folder> <pin sha> <origin/main sha> <out folder> <state folder>
vm-base.py paths base|rules   the paths taken (PATHS), one a line
vm-base.py changed base|rules <git folder> <pin sha> <origin/main sha>   base_status's STALE check (fix round 2
   item 1): exit 0 when the files the copy takes are the same at both commits, 1 when they differ or cannot be
   read or would be refused (a forged object counts as a change: every object read is rehashed, as for a copy).

The copy is taken from the VM's own clone, never from a working tree: a session can rewrite object files in
the clone's .git/objects and git does not rehash a loose object on a normal read. So every object read here
comes from one `git cat-file --batch` run as claude (vm-git-batch.sh: timeout, no hooks, no replace objects)
and is rehashed here; a mismatch, an unexpected type or an object over 1 MiB refuses the whole copy.

1. The pin must be on origin/main's first-parent chain (F-3): walked from origin/main back, at most CHAIN
   commits, each rehashed (a forged parent cannot be made without a hash collision). Not found: refused, so a
   rewound or rewritten GitHub main never installs, and the old copy stays.
2. Only the listed paths are taken (PATHS). In them: plain files (git mode 100644 or 100755) and folders
   only; a link, a gitlink or another mode refuses; names NAME; at most DEPTH parts, FILES files, TOTAL bytes.
   A listed path that is missing refuses (the rules file absent: loud, F-8).
3. Written as <out>/.new-<sha> (folders 755, files 644, never executable), renamed to <out>/<sha>; <out>/current
   then points there through a new link renamed over the old one (atomic); <state>/<kind>.sha names it. The
   previous copy is kept, older ones removed (root's copies of GitHub content, rebuilt from git).
Already at <sha> with current pointing there: nothing written. Last line "<kind> <sha> installed|current" or
"vm-base: FAIL: <why>", exit 1, current untouched.
"""
import hashlib
import os
import re
import shutil
import subprocess
import sys

PATHS = {
    "base": {"dirs": ["claude/agents", "claude/commands"],
             "files": ["tools/stop-gate.mjs", "tools/agent-slug-gate.mjs", "tools/usage.mjs"]},
    "rules": {"dirs": [], "files": ["claude-global/global-rules.md"]},
}
NAME = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$")
HEX = re.compile(r"^[0-9a-f]{40}$")
OBJ_MAX, FILES, TOTAL, DEPTH, CHAIN = 1 << 20, 400, 8 << 20, 4, 5000
BATCH = os.path.join(os.path.dirname(os.path.realpath(__file__)), "vm-git-batch.sh")


class Refused(Exception):
    pass


class Objects:
    """One cat-file --batch as claude; every answer rehashed against its name."""

    def __init__(self, gitdir):
        self.p = subprocess.Popen(["/bin/bash", BATCH, gitdir], stdin=subprocess.PIPE, stdout=subprocess.PIPE)

    def get(self, sha, want):
        if not HEX.match(sha):
            raise Refused(f"'{sha[:80]}' is not a sha1 object name (a sha256 repo is not taken)")
        self.p.stdin.write(sha.encode() + b"\n")
        self.p.stdin.flush()
        head = self.p.stdout.readline(256).decode("ascii", "replace").split()
        if len(head) != 3 or head[0] != sha or not head[2].isdigit():
            raise Refused(f"object {sha} is missing or unreadable ({' '.join(head)[:80] or 'no answer'})")
        typ, size = head[1], int(head[2])
        if size > OBJ_MAX:
            raise Refused(f"object {sha} is over 1 MiB ({size} bytes)")
        data = self.p.stdout.read(size + 1)
        if len(data) != size + 1 or data[-1:] != b"\n":
            raise Refused(f"object {sha}: short answer from git")
        data = data[:-1]
        if hashlib.sha1(f"{typ} {size}\0".encode() + data).hexdigest() != sha:
            raise Refused(f"object {sha} does not hash to its name (replaced in the clone's objects?)")
        if typ != want:
            raise Refused(f"object {sha} is a {typ}, not a {want}")
        return data

    def close(self):
        # Our end of its output closed first: a git still writing an answer we refused (over 1 MiB) gets
        # SIGPIPE instead of blocking on a full pipe.
        for f in (self.p.stdout, self.p.stdin):
            try:
                f.close()
            except OSError:
                pass
        try:
            self.p.wait(timeout=10)
        except subprocess.TimeoutExpired:
            self.p.kill()


def commit_fields(data):
    tree, parents = None, []
    for line in data.split(b"\n\n", 1)[0].split(b"\n"):
        if line.startswith(b"tree ") and tree is None:
            tree = line[5:].decode("ascii", "replace")
        elif line.startswith(b"parent "):
            parents.append(line[7:].decode("ascii", "replace"))
    if tree is None:
        raise Refused("a commit without a tree")
    return tree, parents


def entries(data):
    out, i = [], 0
    while i < len(data):
        sp, nul = data.index(b" ", i), data.index(b"\0", i)
        mode, name = data[i:sp].decode("ascii", "replace"), data[sp + 1:nul].decode("utf-8", "replace")
        out.append((mode, name, data[nul + 1:nul + 21].hex()))
        i = nul + 21
    return out


def on_chain(objs, origin, pin):
    c = origin
    for _ in range(CHAIN):
        if c == pin:
            return
        _, parents = commit_fields(objs.get(c, "commit"))
        if not parents:
            break
        c = parents[0]
    raise Refused(f"the pin {pin[:7]} is not on origin/main's first-parent chain (within {CHAIN} commits of {origin[:7]})")


def take(objs, root_tree, kind):
    files, total = {}, [0]

    def lookup(path):
        sha, mode = root_tree, "40000"
        for part in path.split("/"):
            if mode != "40000":
                raise Refused(f"{path}: {part}'s folder is not a folder")
            hit = [e for e in entries(objs.get(sha, "tree")) if e[1] == part]
            if not hit:
                raise Refused(f"{path} is missing at the pin")
            mode, _, sha = hit[0]
        return mode, sha

    def blob(path, mode, sha):
        if mode not in ("100644", "100755"):
            raise Refused(f"{path}: git mode {mode} (a link, a gitlink or other): refused")
        if len(path.split("/")) > DEPTH:
            raise Refused(f"{path} is deeper than {DEPTH} parts")
        data = objs.get(sha, "blob")
        total[0] += len(data)
        files[path] = data
        if len(files) > FILES or total[0] > TOTAL:
            raise Refused(f"over {FILES} files or {TOTAL >> 20} MiB in the {kind} copy")

    def walk(path, sha):
        for mode, name, s in entries(objs.get(sha, "tree")):
            if not NAME.match(name):
                raise Refused(f"{path}/{name[:80]!r}: not a plain name")
            p = f"{path}/{name}"
            if mode == "40000":
                if len(p.split("/")) >= DEPTH:
                    raise Refused(f"{p} is deeper than {DEPTH} parts")
                walk(p, s)
            else:
                blob(p, mode, s)

    for d in PATHS[kind]["dirs"]:
        mode, sha = lookup(d)
        if mode != "40000":
            raise Refused(f"{d} is not a folder at the pin")
        walk(d, sha)
    for f in PATHS[kind]["files"]:
        mode, sha = lookup(f)
        blob(f, mode, sha)
    return files


def write_copy(out, sha, files):
    new = os.path.join(out, f".new-{sha}")
    shutil.rmtree(new, ignore_errors=True)
    os.mkdir(new, 0o755)
    os.chmod(new, 0o755)
    for path, data in sorted(files.items()):
        d = new
        for part in path.split("/")[:-1]:
            d = os.path.join(d, part)
            if not os.path.isdir(d):
                os.mkdir(d, 0o755)
                os.chmod(d, 0o755)
        f = os.open(os.path.join(new, path), os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o644)
        with os.fdopen(f, "wb") as fh:
            fh.write(data)
        os.chmod(os.path.join(new, path), 0o644)
    dest = os.path.join(out, sha)
    if os.path.lexists(dest):
        shutil.rmtree(dest) if os.path.isdir(dest) and not os.path.islink(dest) else os.unlink(dest)
    os.rename(new, dest)


def changed(kind, gitdir, pin, origin):
    """0: the taken files are equal at pin and origin; 1: they differ, or a read failed or was refused (one line
    why on stderr). A session writes the clone's objects, so a plain git diff could be fooled by a forged tree."""
    objs = Objects(gitdir)
    try:
        a = take(objs, commit_fields(objs.get(pin, "commit"))[0], kind)
        b = take(objs, commit_fields(objs.get(origin, "commit"))[0], kind)
    except (Refused, OSError, ValueError) as e:
        print(f"vm-base: changed: counted as a change: {e}", file=sys.stderr)
        return 1
    finally:
        objs.close()
    return 0 if a == b else 1


def main(argv):
    if len(argv) == 3 and argv[1] == "paths" and argv[2] in PATHS:
        print("\n".join(PATHS[argv[2]]["dirs"] + PATHS[argv[2]]["files"]))
        return 0
    if len(argv) == 6 and argv[1] == "changed" and argv[2] in PATHS:
        return changed(*argv[2:])
    if len(argv) != 7 or argv[1] not in PATHS:
        print("usage: vm-base.py base|rules <git folder> <pin sha> <origin/main sha> <out folder> <state folder> | paths base|rules | changed base|rules <git folder> <pin> <origin>", file=sys.stderr)
        return 2
    kind, gitdir, pin, origin, out, state = argv[1:]
    for s in (pin, origin):
        if not HEX.match(s):
            raise Refused(f"'{s[:80]}' is not a 40-hex commit name")
    if not os.path.isdir(out) or os.path.islink(out):
        raise Refused(f"{out} is not a folder")
    cur = os.path.join(out, "current")
    old = os.readlink(cur) if os.path.islink(cur) else None
    objs = Objects(gitdir)
    try:
        on_chain(objs, origin, pin)
        if old == pin and os.path.isdir(os.path.join(out, pin)):
            print(f"{kind} {pin} current")
            return 0
        tree, _ = commit_fields(objs.get(pin, "commit"))
        files = take(objs, tree, kind)
    finally:
        objs.close()
    write_copy(out, pin, files)
    tmp = os.path.join(out, ".current.new")
    if os.path.lexists(tmp):
        os.unlink(tmp)
    os.symlink(pin, tmp)
    os.rename(tmp, cur)
    t = os.path.join(state, f".{kind}.sha.new")
    with open(t, "w", encoding="ascii") as fh:
        fh.write(pin + "\n")
    os.chmod(t, 0o644)
    os.rename(t, os.path.join(state, f"{kind}.sha"))
    for n in os.listdir(out):
        p = os.path.join(out, n)
        if n in (pin, old, "current") or not (HEX.match(n) or n.startswith(".new-")):
            continue
        shutil.rmtree(p) if os.path.isdir(p) and not os.path.islink(p) else os.unlink(p)
    print(f"{kind} {pin} installed")
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main(sys.argv))
    except Refused as e:
        print(f"vm-base: FAIL: {e}")
        sys.exit(1)
    except (OSError, ValueError) as e:
        print(f"vm-base: FAIL: {e}")
        sys.exit(1)
