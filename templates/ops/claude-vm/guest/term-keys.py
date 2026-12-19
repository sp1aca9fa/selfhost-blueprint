"""The phone terminal's tmux checks shared by vm-verify-ops term-window (term-verify.sh) and the PC rehearsal
(term-rehearse/rehearse-tmux.sh), a123 plan section 1 (R1-9).
  term-keys.py keys <conf> <list-keys output>  each (table, key, command) of the conf's `bind -T` lines is in the
      server's list-keys and nothing else is; prints the count (exit 0) or the first difference (exit 1)
  term-keys.py opts                            the options read back with `show -gv`, one "name=value" a line
  term-keys.py hooks <show-hooks -g output>    exit 0 when no hook is set (a set hook shows a command after its
      name; an unset one, if listed at all, the name alone), else prints the first and exits 1
tmux prints PageUp as PPage and PageDown as NPage, may escape a key with a backslash, and prints a command alias by
its full name: both sides are read the same way."""
import sys

OPTS = [("default-shell", "/usr/sbin/nologin"), ("exit-empty", "off"), ("set-clipboard", "off"),
        ("allow-passthrough", "off"), ("update-environment", ""), ("mouse", "off"), ("lock-after-time", "0"),
        ("remain-on-exit", "off"), ("set-titles", "off"), ("allow-rename", "off")]
ALIAS = {"send": "send-keys", "bind": "bind-key", "selectw": "select-window", "neww": "new-window",
         "detach": "detach-client", "next": "next-window", "prev": "previous-window"}
KEYS = {"PPage": "PageUp", "NPage": "PageDown"}


def norm(t, k, c):
    k = k[1:] if k.startswith("\\") and len(k) > 1 else k
    return (t, KEYS.get(k, k), ALIAS.get(c, c))


def keys(conf, listed):
    want, have = set(), []
    for line in open(conf, encoding="utf-8"):
        w = line.split()
        if w[:2] == ["bind", "-T"] and len(w) > 4:
            want.add(norm(w[2], w[3], w[4]))
    for line in open(listed, encoding="utf-8", errors="replace"):
        w = line.split()
        if not w:
            continue
        if w[0] != "bind-key":
            return f"not a binding: {line.strip()[:100]}"
        w = [x for x in w[1:] if x != "-r"]
        if len(w) < 4 or w[0] != "-T":
            return f"unread binding: {line.strip()[:100]}"
        have.append(norm(w[1], w[2], w[3]))
    if not want:
        return "the conf binds nothing"
    if len(have) != len(set(have)) or set(have) != want:
        extra, miss = sorted(set(have) - want)[:3], sorted(want - set(have))[:3]
        return f"{len(have)} bindings, want {len(want)}; extra {extra}, missing {miss}"
    return len(have)


def main(a):
    if a[:1] == ["keys"] and len(a) == 3:
        r = keys(a[1], a[2])
        print(r)
        return 0 if isinstance(r, int) else 1
    if a == ["opts"]:
        for k, v in OPTS:
            print(f"{k}={v}")
        return 0
    if a[:1] == ["hooks"] and len(a) == 2:
        for line in open(a[1], encoding="utf-8", errors="replace"):
            if len(line.split(None, 1)) > 1:
                print(line.strip()[:100])
                return 1
        return 0
    print("usage: term-keys.py keys <conf> <list-keys output> | opts | hooks <show-hooks output>", file=sys.stderr)
    return 2


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
