# The Claude Code sandbox

Every Claude Code session runs in the sandbox, in any folder: the user settings turn it on for all
sessions ([Every session](#every-session-claudesettingsjson)), and a project made from the template
adds its own baseline. The sandbox confines shell commands: file writes only inside the project
(and listed caches), network only to listed domains. It protects against a wrong command and
against instructions hidden in fetched content; it should not get in the way of normal work.

## Every session (`~/.claude/settings.json`)

The block in [user-settings-sandbox.json](user-settings-sandbox.json) holds the template's sandbox
switches, network list and cache writes. It denies reads of the credential files: `~/.ssh`, git's
(`~/.git-credentials`, `~/.config/git/credentials`), `~/.netrc` and Claude Code's own sign-in
(`~/.claude/.credentials.json`), both for shell commands (`filesystem.denyRead`) and for the Read
tool (`permissions.deny`). It denies reads of `.env` and `.env.*` in every project under `~/code`,
and edits of Claude's settings files (`~/.claude/settings*.json`, `.claude/settings*.json`) by the
Edit and Write tools; shell commands cannot write them either (the sandbox keeps `~/.claude` and
`.claude/settings*.json` read-only on its own). So a session cannot loosen its own sandbox: a
settings change Claude wants becomes an owner step. It
rests on the machine's login setup: `gh` signs in with a fine-grained, read-only token (Actions,
Contents, Metadata, Pull requests), and the ssh key has a passphrase with no ssh agent, so
`git push` of `main` stays the owner's, typed in their own shell, and a local session never pushes
(a cloud task pushes only its own `claude/*` branch, from its own machine, to a public repo only
when the owner's ask names that push: `/build` section 5 step 8).

What stays readable, and why: `~/.config/gh/hosts.yml` holds the token and `gh` reads it on every
call; denying it breaks `gh run list`, which the loop needs. The token's own permissions are the
barrier, plus each project's `gh` deny rules and hook. `~/.gitconfig` stays readable (git needs it).
Other files in the home folder stay readable to shell commands; writes stay refused.

A project's settings combine with it: arrays are joined, and a project's scalar wins, so a project
setting `sandbox.enabled: false` turns the sandbox off for its sessions (`/status` shows it).

The merge also lets every session's shell commands write the blueprint's `private/` folder
(`sandbox.filesystem.allowWrite`, its path taken from where the merge runs): a session in another
project files items in the blueprint's own actions files (`actions-index.mjs new`, `build`). The
Read, Edit and Write tools still ask there, as anywhere outside the session's folder.

It also denies every session writes to the blueprint's `tools/` (`sandbox.filesystem.denyWrite`
and an `Edit` deny, same path rule): the owner runs scripts there outside the sandbox
(`tools/land-all.sh`, the status line), so a session that could rewrite one would run its code
with the owner's rights. Check from a session: `test -w tools/land-all.sh` fails.

Wire it (the owner; Claude never edits `~/.claude`). Run from the blueprint folder; `merge` keeps a
copy at `~/.claude/settings.json.before-sandbox`, a second `merge` writes nothing, `undo` restores
that copy byte for byte, or removes only the block's entries if the file changed since. Then open a
new session: `/status` shows the sandbox, and `cat ~/.ssh/known_hosts` fails.

```bash
cd ~/code/<<GROUP>>/selfhost-blueprint
sed -n '/^```js wire-user-settings$/,/^```$/p' docs/sandbox.md | sed '1d;$d' | node - merge
sed -n '/^```js wire-user-settings$/,/^```$/p' docs/sandbox.md | sed '1d;$d' | node - undo   # to undo
```

```js wire-user-settings
const fs = require('fs'), os = require('os'), path = require('path');
const f = process.env.SETTINGS || os.homedir() + '/.claude/settings.json', bak = f + '.before-sandbox';
const block = JSON.parse(fs.readFileSync('docs/user-settings-sandbox.json', 'utf8'));
// Sessions in other projects file items in the blueprint's own actions files: its private folder
// is writable to shell commands (not a working directory), found from the folder this runs in.
if (fs.existsSync('private')) block.sandbox.filesystem.allowWrite.push(path.resolve('private'));
// Its tools/ holds scripts the owner runs outside the sandbox: no session may rewrite them.
if (fs.existsSync('tools')) { const t = path.resolve('tools'), fsb = block.sandbox.filesystem;
  fsb.denyWrite = [...(fsb.denyWrite || []), t]; block.permissions.deny.push('Edit(/' + t + '/**)'); }
const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const canon = (v) => JSON.stringify(v, (k, x) => isObj(x) ? Object.fromEntries(Object.entries(x).sort()) : x);
const merge = (c, b) => { for (const [k, v] of Object.entries(b)) {
  if (Array.isArray(v)) { const a = Array.isArray(c[k]) ? c[k] : []; c[k] = [...a, ...v.filter((x) => !a.includes(x))]; }
  else if (isObj(v)) c[k] = merge(isObj(c[k]) ? c[k] : {}, v); else c[k] = v; } return c; };
const unmerge = (c, o, b) => { for (const [k, v] of Object.entries(b)) { if (!(k in c)) continue;
  if (Array.isArray(v) && Array.isArray(c[k])) { const was = Array.isArray(o[k]) ? o[k] : [];
    c[k] = c[k].filter((x) => !v.includes(x) || was.includes(x)); if (!(k in o) && !c[k].length) delete c[k]; }
  else if (isObj(v) && isObj(c[k])) { unmerge(c[k], isObj(o[k]) ? o[k] : {}, v); if (!(k in o) && !Object.keys(c[k]).length) delete c[k]; }
  else if (k in o) c[k] = o[k]; else delete c[k]; } return c; };
const write = (text) => { fs.writeFileSync(f + '.tmp', text); fs.renameSync(f + '.tmp', f); };
const text = fs.readFileSync(f, 'utf8'), cur = JSON.parse(text);
if (process.argv[2] === 'merge') {
  const out = merge(JSON.parse(text), block);
  if (canon(out) === canon(cur)) console.log('already merged: nothing written');
  else if (fs.existsSync(bak)) { console.log('refused: ' + bak + ' exists from an earlier merge; undo first'); process.exitCode = 1; }
  else { fs.copyFileSync(f, bak); write(JSON.stringify(out, null, 2) + '\n'); console.log('merged; backup ' + bak); }
} else if (process.argv[2] === 'undo') {
  if (!fs.existsSync(bak)) { console.log('no backup: nothing to undo'); process.exit(); }
  const old = JSON.parse(fs.readFileSync(bak, 'utf8')), out = unmerge(cur, old, block);
  if (canon(out) === canon(old)) { fs.copyFileSync(bak, f); console.log('restored the backup byte for byte'); }
  else { write(JSON.stringify(out, null, 2) + '\n'); console.log('removed the block; later edits kept'); }
  fs.unlinkSync(bak);
} else { console.log('usage: node - merge|undo'); process.exitCode = 2; }
```

What it refuses, and the allowance where one exists:
- A shell command writing outside the session's folder, such as a blueprint session working in a
  sibling project: add that folder with `/add-dir` or `permissions.additionalDirectories` (the
  sandbox treats it as a write root). The Edit and Write tools follow permissions, not the sandbox.
- `git fetch`, `pull` and `ssh` (the key is hidden, and the network allows no ssh): the owner runs
  them.
- A nested `claude -p` from a session (`api.anthropic.com` is not listed and `~/.claude` is not
  writable), so drill runs stay owner commands.
- The stand-ins below appear at the session folder's root as untracked files in any repo, the
  blueprint included; ignore them there too.
- A `.env` is masked from the next command on: one that a command creates stays readable to that
  same command. A project moved out of `~/code` loses the `.env` rule (its own settings keep theirs).
- So a script a session runs finds `.env` present but cannot open it (ENOENT). Each project's env
  loader skips a `.env` it cannot open and goes on with its defaults (local data only, never a hosted
  database); check it when a project adopts the deny list (G25; Tora's `loadRootEnv` was the case).

Each repo's git folder (a submodule's too, `.git/modules/<name>`) holds a `commondir` with `.`: one a
session planted could point git at its own config and hooks, run at the owner's next git command or
prompt there, outside the sandbox. Two entries in the owner's settings keep each file:
`sandbox.filesystem.denyWrite` stops shell commands, `Edit(~/<path>)` in `permissions.deny` the
Edit and Write tools (they follow permissions, not the sandbox; a rule's `/home/...` is read from
the settings file's folder). A submodule's `.git` file, which names its git folder, gets the same
two entries. The paths differ per machine, so the shared block lacks them; a new repo adds its own
([new-project.md](new-project.md), Repos).

## Baseline (`templates/.claude/settings.json`, committed)

- `sandbox.enabled: true`, `failIfUnavailable: true` (no silent fallback to no sandbox),
  `allowUnsandboxedCommands: false`.
- Network: the npm registry, GitHub (`github.com`, `*.github.com`, `*.githubusercontent.com`),
  and the documentation sites the project's providers publish. Nothing else by default.
- Writes beyond the project: package-manager caches only (`~/.cache`, `~/.local/share/pnpm`,
  `~/.npm`).
- Denied: what the template's `permissions.deny` lists (see [claude-setup.md](claude-setup.md),
  Permissions); editing `.claude/**` among them, so Claude cannot loosen its own settings.
- `excludedCommands`: only commands that cannot run sandboxed and are safe (the dev server, the
  page crawler's browser, a production build that needs real sockets). Each one named exactly.
  Never an e2e command (`docs/acceptance.md`; the e2e dev command included, never started by
  hand): its launcher refuses outside the sandbox, and the server and its client run in one command
  (each command has its own network).

## Per project

- Add the official API domains a one-off check may need, and the project's own public address
  (in `settings.local.json` when it reveals something private, such as a tailnet name).
- Add a `PreToolUse` hook for a hard rule the sandbox cannot express (for example: never touch
  the hosted database), committed in `.claude/hooks/`.
- Denied domains for what must never be reached (a hosted database, a source with `noAi` terms).
- A Go project adds Go's module proxy and checksum database (`proxy.golang.org`,
  `sum.golang.org`; toolchains come through the proxy too) in its own `.claude/settings.json`, an
  owner step. Nothing a session writes may run outside one later, and Go's caches hold code (the
  module cache: dependencies and downloaded toolchains; the build cache: compiled packages). So
  the settings point both at folders only sessions use, under `~/.cache` (already writable;
  absolute paths, since `env` expands no `~`), and set `GOTOOLCHAIN=local`: a session builds with
  the owner's Go, and a command that overrides it fetches only into the sessions' cache. No write
  to `~/go`, no `go` command in `excludedCommands`. Go stays the owner's install at `~/.local/go`,
  off PATH (the project's private rules say how a session runs it), so `go.dev` and
  `dl.google.com` stay unlisted. Sessions can write all of `~/.cache`, so the owner's own Go keeps
  its build cache elsewhere, set once outside a session with
  `go env -w GOCACHE=$HOME/.local/state/go-build`.

  ```json
  {
    "env": {
      "GOTOOLCHAIN": "local",
      "GOMODCACHE": "/home/<user>/.cache/claude-go/mod",
      "GOCACHE": "/home/<user>/.cache/claude-go/build"
    },
    "sandbox": { "network": { "allowedDomains": ["proxy.golang.org", "sum.golang.org"] } }
  }
  ```

## Personal settings (`.claude/settings.local.json`, git-ignored)

Permission allow-lists the owner built up, MCP tool permissions, private domains. Array settings
from both files are combined, so the local file only adds.

## What it needs from a project

Run the project's full checks once under it, in the first session after turning it on. Two things
commonly fail:
- While a command runs, the sandbox mounts empty stand-ins at names like `.bashrc`, `.gitconfig`,
  `.idea`, `.vscode` and `.mcp.json` in the repo. A format check over `.` cannot open them, so list
  them in `.prettierignore` (no trailing slash: they are not folders). `git status` may show them
  inside the sandbox; never add them.
- Writes outside the repo and `$TMPDIR` are refused. Tests use `os.tmpdir()`, never a literal
  `/tmp`, and a test that clears a script's environment passes `TMPDIR` on.

## Limits

- ssh to the home server is outside the baseline; the owner runs server commands and pastes the
  output. A project may allow its server's address when the owner wants Claude to read logs
  directly (read-only commands only).
- Some tools need workarounds inside the sandbox (for example `next build`, or pnpm's store lock
  needing `XDG_RUNTIME_DIR`); write them in the private rules' "Commands" section.
