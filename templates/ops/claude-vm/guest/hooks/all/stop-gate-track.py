# The stop gate's tracker in Claude's VM (vm-parity R-1): a managed PostToolUse hook on Edit, Write,
# MultiEdit and NotebookEdit, run by the hook dispatcher (`dispatch all stop-gate-track.py`) as claude,
# outside the sandbox. It mirrors the blueprint's tools/stop-gate-track.mjs track() (same list, same skips:
# docs/claude-setup.md "Stop gate"), with one difference: every part of the list's path is opened from the
# repo's real folder with O_NOFOLLOW, so a link a session planted at .agent-runs, .stop-gate or the list
# never makes it write outside the worktree (the .mjs follows links, which the PC's own user may; here it
# would hand a sandboxed session a write as claude outside its sandbox).
# Input: the hook JSON on stdin. Output: nothing; exit 0 always (it never blocks a tool call); a note on
# stderr when it skips after an error. Git: the PATH's git (the wrapper, strict under the dispatcher).
# The project root: the gate's projectRoot() without CLAUDE_PROJECT_DIR (the dispatcher removes it): the
# cwd's work tree, out of a submodule (up to 5 levels) and out of a nested private/.
import json
import os
import signal
import stat
import subprocess
import sys
import time

BUDGET = 0.8
TOOLS = {"Edit", "Write", "MultiEdit", "NotebookEdit"}
NESTED = ["private"]
LIST_DIR = [".agent-runs", ".stop-gate"]
DEADLINE = time.monotonic() + BUDGET


class Skip(Exception):
    pass


def git(d, *args):
    left = DEADLINE - time.monotonic()
    if left <= 0:
        raise Skip("time budget used up")
    env = dict(os.environ, GIT_OPTIONAL_LOCKS="0", GIT_TERMINAL_PROMPT="0")
    return subprocess.run(["git", "-C", d, *args], capture_output=True, text=True, timeout=left, env=env)


def toplevel(d):
    r = git(d, "rev-parse", "--show-toplevel")
    # The strict wrapper refusing (a session cd'd into a clone setup did not record): a skip with a stderr line,
    # which the dispatcher puts in the journal, never a silent "not in a git repo" (fix round 2 item 4,
    # adversarial review 2 finding 2; the gate's own half is tools/stop-gate.mjs, filed).
    if r.returncode != 0 and "git (claude-vm): refused" in r.stderr:
        why = next((x for x in r.stderr.splitlines() if "git (claude-vm): refused" in x), "")
        raise Skip(f"the git wrapper refused git in {d}: {why[:300]}")
    t = r.stdout.strip()
    return os.path.normpath(t) if r.returncode == 0 and t else None


def project_root(cwd):
    top = toplevel(cwd)
    if top is None:
        return None
    for _ in range(5):
        r = git(top, "rev-parse", "--show-superproject-working-tree")
        sup = r.stdout.strip() if r.returncode == 0 else ""
        if not sup:
            break
        top = os.path.normpath(sup)
    for n in NESTED:
        tail = "/" + n
        if top.endswith(tail):
            outer = toplevel(top[: -len(tail)] or "/")
            if outer is not None:
                return outer
    return top


def canonical(p):
    # stop-gate.mjs canonical(): the folders' links resolved, the name kept; missing folders kept as named
    a = os.path.normpath(p)
    d, tail = os.path.dirname(a), [os.path.basename(a)]
    while True:
        if os.path.exists(d):
            return os.path.join(os.path.realpath(d), *tail)
        up = os.path.dirname(d)
        if up == d:
            return a
        tail.insert(0, os.path.basename(d))
        d = up


def open_dir(parent, name, make):
    flags = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC
    try:
        return os.open(name, flags, dir_fd=parent)
    except FileNotFoundError:
        if not make:
            raise
        os.mkdir(name, 0o777, dir_fd=parent)
        return os.open(name, flags, dir_fd=parent)
    except OSError as e:
        raise Skip(f"{name} is a link or not a folder ({e.strerror})")


def track(inp):
    if not isinstance(inp, dict):
        raise Skip("hook input is not a JSON object")
    sid = inp.get("session_id")
    if not isinstance(sid, str) or not sid or not all(c.isascii() and (c.isalnum() or c == "-") for c in sid):
        return "no usable session_id"
    if inp.get("tool_name") not in TOOLS:
        return "tool not tracked"
    ti = inp.get("tool_input") if isinstance(inp.get("tool_input"), dict) else {}
    p = ti.get("file_path") if isinstance(ti.get("file_path"), str) and ti.get("file_path") else ti.get("notebook_path")
    if not isinstance(p, str) or not p:
        return "no file path"
    if "\r" in p or "\n" in p:
        return "a file path with a line break"
    cwd = inp.get("cwd") if isinstance(inp.get("cwd"), str) and inp.get("cwd") else os.getcwd()
    top = project_root(cwd)
    if top is None:
        return "not in a git repo"
    ab = p if os.path.isabs(p) else os.path.join(cwd, p)
    paths = [canonical(ab)]
    if os.path.islink(ab) and os.path.exists(ab):
        paths.append(os.path.realpath(ab))
    real_top = os.path.realpath(top)

    def inside(f):
        rel = os.path.relpath(f, real_top)
        return rel != "." and not rel.startswith("..") and not os.path.isabs(rel) and "\n" not in rel and "\r" not in rel

    files = list(dict.fromkeys(f for f in paths if inside(f)))
    if not files:
        return "outside the project"
    ig = git(top, "check-ignore", "-q", "--no-index", "--", "/".join(LIST_DIR + [sid + ".list"]))
    if ig.returncode == 1:
        return "the list path is not git-ignored: project not set up"
    if ig.returncode != 0:
        raise Skip(f"git check-ignore exited {ig.returncode}")
    # real_top part by part from /, then the list's folders (made when missing), then the list: no link anywhere
    fds = []
    try:
        fd = os.open("/", os.O_RDONLY | os.O_DIRECTORY | os.O_CLOEXEC)
        fds.append(fd)
        for part in [x for x in real_top.split("/") if x]:
            fd = open_dir(fd, part, False)
            fds.append(fd)
        for part in LIST_DIR:
            fd = open_dir(fd, part, True)
            fds.append(fd)
        try:
            lf = os.open(sid + ".list", os.O_RDWR | os.O_APPEND | os.O_CREAT | os.O_NOFOLLOW | os.O_NONBLOCK | os.O_CLOEXEC, 0o666, dir_fd=fd)
        except OSError as e:
            raise Skip(f"the list is a link or cannot be opened ({e.strerror})")
        fds.append(lf)
        st = os.fstat(lf)
        if not stat.S_ISREG(st.st_mode) or st.st_nlink != 1:
            raise Skip("the list is not a plain file with one name (a FIFO, device or hard link planted?)")
        text = b""
        while True:
            b = os.read(lf, 1 << 16)
            if not b:
                break
            text += b
            if len(text) > 16 << 20:
                raise Skip("the list is over 16 MiB")
        have = set(text.decode("utf-8", "replace").split("\n"))
        fresh = [f for f in files if f not in have]
        if not fresh:
            return "already listed"
        os.write(lf, "".join(f + "\n" for f in fresh).encode())
        return "recorded"
    finally:
        for x in fds:
            os.close(x)


def main():
    signal.signal(signal.SIGALRM, lambda *_: os._exit(0))
    signal.alarm(1)
    try:
        track(json.loads(sys.stdin.read()))
    except (Skip, OSError, ValueError, subprocess.SubprocessError) as e:
        sys.stderr.write(f"stop-gate-track: skipped after an error: {e}\n")
    sys.exit(0)


if __name__ == "__main__":
    main()
