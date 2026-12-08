#!/usr/bin/python3 -I
"""vm-settings-gate <path>: a project settings file main brings in, on stdin, before `claude-vm sync` merges it.

A84 (verify run 15, Claude Code 2.1.339): a repo's .claude/settings.json and settings.local.json still apply
their env (BASH_ENV, PATH), apiKeyHelper, awsAuthRefresh, awsCredentialExport and like keys, which run outside
the sandbox. The CLI starts take --setting-sources user; Remote Control's sessions cannot, and start from main.
So main may bring in only the keys the managed settings already override (allowManagedPermissionRulesOnly,
allowManagedHooksOnly, the managed sandbox block): anything else stops the sync, each key on an "unsafe" line.
Exit 0 allowed, 4 refused (also when the file is not a JSON object).
"""
import json
import sys

ALLOWED = {"$schema", "permissions", "sandbox", "hooks"}

path = sys.argv[1] if len(sys.argv) > 1 else "?"
try:
    data = json.loads(sys.stdin.read())
except ValueError:
    print(f"unsafe {path} (not JSON)")
    sys.exit(4)
if not isinstance(data, dict):
    print(f"unsafe {path} (not a JSON object)")
    sys.exit(4)
bad = sorted(k for k in data if k not in ALLOWED)
for k in bad:
    print(f"unsafe {path} {k}")
sys.exit(4 if bad else 0)
