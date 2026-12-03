#!/usr/bin/python3 -I
"""The managed and phone settings of Claude's VM (A75 plan section 4), with exact paths.

vm-settings.py <managed-base.json> <phone-add.json> <claude's home on disk> <repos.conf> <out-managed> <out-phone>

Why generated: on Linux the sandbox skips glob patterns in denyWrite ("Skipping glob write pattern on
Linux", Claude Code 2.1.335), so `~/code/*/.git/hooks` would protect nothing. Every write deny is spelled
out per repo from repos.conf, and only for paths that exist now (a missing one is not protected and the
sandbox may leave a read-only mask file there): guest-setup.sh and vm-setup-repos.sh create them first and
run this again after each clone. Each write deny is also an `Edit(~/...)` rule (a folder: also its `/**`),
each read deny a `Read(...)` rule. A required path that is missing stops with exit 1: no settings at all
rather than settings with a hole.

The phone file repeats the managed file's whole `sandbox` block (a second wall if the managed file is ever
missing) and adds the phone keys; an added key may not change a managed value.
"""
import json
import os
import re
import sys

# Home paths no session may write (plan section 4, plus the shell and git files C2 named: git outside the
# sandbox, in `claude-vm sync`, would follow a planted ProxyCommand, rc line or git config).
HOME_DENY_WRITE = [".ssh", ".bash_profile", ".bash_login", ".bash_logout", ".profile", ".bashrc", ".gitconfig",
                   ".config", ".config/git", ".local/bin", ".local/share/claude", ".nvm", ".claude", ".claude.json"]
# In each git folder: hooks and config run code outside the sandbox; HEAD, main and packed-refs keep the base
# of new worktrees at what `claude-vm sync` fetched; commondir would point git at a foreign config. The
# origin refs (C5): Claude Code's worktrees start from origin/<default branch> unless worktree.baseRef is
# "head" (2.1.335); the managed file sets "head", and these stay denied in case a path (Remote Control's
# --spawn worktree) does not follow it.
GIT_DENY = ["hooks", "config", "HEAD", "refs/heads/main", "refs/remotes/origin/HEAD", "refs/remotes/origin/main",
            "packed-refs", "commondir"]
GIT_REQUIRED = ["hooks", "config", "HEAD", "packed-refs", "commondir"]
# Required only in the git folder of a main checkout (ensure_gitdir <g> 1 makes them loose refs).
MAIN_REQUIRED = ["refs/heads/main", "refs/remotes/origin/HEAD", "refs/remotes/origin/main"]
# In each main checkout: what Claude Code loads as project settings, agents, commands and MCP servers.
TREE_DENY = [".claude/settings.json", ".claude/settings.local.json", ".claude/hooks", ".claude/agents",
             ".claude/commands", ".claude/skills", ".mcp.json"]
NAME = re.compile(r"^[A-Za-z0-9._-]+$")


def die(msg):
    print(f"vm-settings: FAIL: {msg}", file=sys.stderr)
    sys.exit(1)


def load(path):
    try:
        with open(path, encoding="utf-8") as f:
            data = json.load(f)
    except (OSError, ValueError) as e:
        die(f"cannot read {path}: {e}")
    if not isinstance(data, dict):
        die(f"{path} is not a JSON object")
    return data


def repos(conf):
    out = []
    with open(conf, encoding="utf-8") as f:
        for line in f:
            w = line.split()
            if not w or w[0].startswith("#"):
                continue
            if len(w) not in (2, 4) or w[1] not in ("public", "private"):
                die(f"bad line in {conf}: {line.strip()}")
            name = w[0].split("/", 1)[-1]
            parts = [name] + ([w[2]] + w[3].split("/") if len(w) == 4 else [])
            if not all(NAME.match(p) and p not in (".", "..") for p in parts):
                die(f"bad name in {conf}: {line.strip()}")
            out.append((name, w[1], w[2] if len(w) == 4 else None, w[3] if len(w) == 4 else None))
    return out


def submodules(gitmodules):
    """name by path, from a .gitmodules file (git config syntax; names and paths are plain)."""
    found, name = {}, None
    try:
        text = open(gitmodules, encoding="utf-8").read()
    except FileNotFoundError:
        return found
    for line in text.splitlines():
        m = re.match(r'^\s*\[submodule\s+"([^"]+)"\]\s*$', line)
        if m:
            name = m.group(1)
            continue
        m = re.match(r"^\s*path\s*=\s*(\S+)\s*$", line)
        if m and name:
            found[m.group(1)] = name
    return found


def main(argv):
    if len(argv) != 7:
        die("usage: vm-settings.py <managed-base> <phone-add> <home> <repos.conf> <out-managed> <out-phone>")
    base, phone_add, home, conf, out_m, out_p = argv[1:]
    managed, add = load(base), load(phone_add)
    home = home.rstrip("/")
    deny_write, dirs = [], set()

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
    for name, kind, parent, sub in repos(conf):
        if parent is None:
            top = f"code/{name}"
            if not os.path.isdir(os.path.join(home, top, ".git")):
                if kind == "private":
                    continue  # not cloned yet: vm-setup-repos.sh runs this again after the clone
                die(f"~/{top} is not cloned (run guest-setup.sh)")
            gits = [(f"{top}/.git", True)]
            trees = [top]
        else:
            mods = submodules(os.path.join(home, "code", parent, ".gitmodules"))
            if sub in mods:
                g = f"code/{parent}/.git/modules/{mods[sub]}"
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
                deny(f"{g}/{x}", x in GIT_REQUIRED or (main_ref and x in MAIN_REQUIRED))
        for t in trees:
            for x in TREE_DENY:
                deny(f"{t}/{x}", False)

    sb = managed.setdefault("sandbox", {})
    fs = sb.setdefault("filesystem", {})
    if fs.get("denyWrite"):
        die(f"{base} already lists denyWrite paths: they are generated here")
    fs["denyWrite"] = deny_write
    perms = managed.setdefault("permissions", {})
    rules = list(perms.get("deny", []))
    for p in deny_write:
        rules.append(f"Edit({p})")
        if p in dirs:
            rules.append(f"Edit({p}/**)")
    for p in fs.get("denyRead", []):
        r = p if p.startswith("~/") else "/" + p  # an absolute path is //path in a rule
        rules.append(f"Read({r})")
        if os.path.isdir(os.path.join(home, p[2:])) if p.startswith("~/") else os.path.isdir(p):
            rules.append(f"Read({r}/**)")
    perms["deny"] = list(dict.fromkeys(rules))

    phone = json.loads(json.dumps({"sandbox": sb}))
    merge(phone["sandbox"], add.get("sandbox", {}), "sandbox")
    for k, v in add.items():
        if k != "sandbox":
            phone[k] = v
    for path, data in ((out_m, managed), (out_p, phone)):
        with open(path, "w", encoding="utf-8") as f:
            json.dump(data, f, indent=2)
            f.write("\n")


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
