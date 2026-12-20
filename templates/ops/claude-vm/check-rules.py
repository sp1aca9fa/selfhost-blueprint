#!/usr/bin/env python3
"""check-rules.py [<owner/repo> ...]: is GitHub's rule of cloud-rule.json (beside this file) on in each repo, whole?
Read without any login, 6 calls per repo of the 60 an address gets per hour. Who may bypass it is shown only to the
repo's admin, so that is never called OK here. Exit 0: on in all; 1: FAIL in at least one; 3: no FAIL, but GitHub gave
no readable answer for at least one, so nothing is known about it; 2: usage. A 404 is an answer (gone, renamed, private)."""
import datetime, http.client, json, pathlib, re, sys, urllib.error, urllib.request

REPOS = ["sp1aca9fa/selfhost-blueprint", "sp1aca9fa/saku", "sp1aca9fa/tora-v2"]
WANT = json.loads(pathlib.Path(__file__).with_name("cloud-rule.json").read_text())
TYPES = {r["type"] for r in WANT["rules"]}
GONE = object()  # a 404


class Gone(Exception):
    """What is missing: a FAIL, and nothing more to read in this repo."""


class NoAnswer(Exception):
    """Why GitHub's answer is not known."""


def github(path):
    """The answer's JSON, or GONE; a ValueError when it is not JSON."""
    req = urllib.request.Request("https://api.github.com/" + path, headers={"Accept": "application/vnd.github+json", "User-Agent": "check-rules"})
    try:
        with urllib.request.urlopen(req, timeout=20) as r:
            return json.loads(r.read())
    except urllib.error.HTTPError as e:
        if e.code == 404:
            return GONE
        raise NoAnswer(f"HTTP {e.code}" + (", GitHub's hourly limit" if e.headers.get("x-ratelimit-remaining") == "0" else ""))
    except (OSError, http.client.HTTPException) as e:
        raise NoAnswer("timeout" if isinstance(getattr(e, "reason", e), TimeoutError) else "no connection")


def check_repo(slug, get):
    """(0, the date of the rule's last change), (1, all that is wrong) or (3, why nothing is known)."""
    bad = []

    def ask(path, kind, what):
        a = get(f"repos/{slug}{path}")
        if a is GONE:
            raise Gone(f"{what} is gone (404)")
        if not isinstance(a, kind):
            raise ValueError
        return a

    def same(what, got, want, verb="is"):
        if got != want:
            bad.append(f"{what} {verb} {json.dumps(got, default=sorted)}, not {json.dumps(want, default=sorted)}")

    try:
        repo = ask("", dict, "the repo")
        same("name", repo["full_name"].lower(), slug.lower())  # renamed: GitHub sends the old address on
        same("default branch", repo["default_branch"], "main")
        ids = [s["id"] for s in ask("/rulesets?per_page=100", list, "the list of rules") if s["name"] == WANT["name"]]
        if len(ids) != 1:
            raise Gone(f"{len(ids)} rules of this name" if ids else "no such rule")
        rule = ask(f"/rulesets/{int(ids[0])}", dict, "the rule")
        if rule["enforcement"] != "active":
            bad.append(f"it is {rule['enforcement']}")
        same("target", rule["target"], WANT["target"])
        refs = (rule.get("conditions") or {}).get("ref_name") or {}  # null is GitHub's way to say: none
        for k, want in WANT["conditions"]["ref_name"].items():
            same(k, set(refs.get(k, [])), set(want))
        same("rules", {r["type"] for r in rule["rules"]}, TYPES)
        bad += [f"{k} is on" for r in rule["rules"] for k, v in (r.get("parameters") or {}).items() if v]
        # GitHub's own reading of the patterns; the branches need not exist. Only our rule counts: another one has its own bypass list.
        for branch, want in (("main", TYPES), ("other/probe", TYPES), ("claude/probe/x", set())):
            on = ask(f"/rules/branches/{branch}?per_page=100", list, f"the answer for {branch}")
            same(branch, {r["type"] for r in on if r["ruleset_id"] == ids[0]}, want, "is held by")
        when = datetime.datetime.fromisoformat(rule["updated_at"])
        if when.tzinfo is None:
            raise ValueError
    except Gone as e:
        bad.append(str(e))
    except (NoAnswer, KeyError, TypeError, AttributeError, ValueError) as e:
        why = str(e) if isinstance(e, NoAnswer) else "unreadable answer"
        if not bad:
            return 3, why
        bad.append(f"no answer to the rest: {why}")
    return (1, "; ".join(bad)) if bad else (0, when.astimezone(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"))


def main(repos):
    if not all(re.fullmatch(r"[A-Za-z0-9-]+/(?!\.\.?$)[A-Za-z0-9._-]+", s) for s in repos):
        print("usage: check-rules.py [<owner/repo> ...]", file=sys.stderr)
        return 2
    codes, n = [], len(repos)
    for slug in repos:
        code, text = check_repo(slug, github)
        codes.append(code)
        print(f"{slug}: " + {0: f"rule: OK (main and every branch but claude/...; last changed {text})", 1: f"FAIL: {text}", 3: f"NO ANSWER: {text}"}[code])
        if code == 0:
            print(f"{slug}: who may bypass: NOT CHECKED here (the test push with the account key shows it)")
    if 1 in codes:
        print(f"check-rules: FAIL in {codes.count(1)} of {n} repos: disconnect GitHub at claude.ai/customize/connectors until it is back")
    elif 3 in codes:
        print(f"check-rules: NO ANSWER for {codes.count(3)} of {n} repos: nothing is known about them now")
    else:
        print(f"check-rules: the rule is on in {n} of {n} repos; who may bypass was NOT checked")
    return 1 if 1 in codes else max(codes)


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:] or REPOS))
