# The Claude Code sandbox

Every Claude Code session runs in the sandbox, in any folder: the user settings turn it on for all
sessions ([Every session](#every-session-claudesettingsjson)), and a project made from the template
adds its own baseline. The sandbox confines shell commands: file writes only inside the project
(and listed caches), network only to listed domains. It protects against a wrong command and
against instructions hidden in fetched content; it should not get in the way of normal work.

## Every session (`~/.claude/settings.json`)

The block in [user-settings-sandbox.json](user-settings-sandbox.json) holds the template's sandbox
switches, network list, cache writes and the `env` that points every tool's cache at them (Baseline,
below). It denies reads of the credential files: `~/.ssh`, git's
(`~/.git-credentials`, `~/.config/git/credentials`), `~/.netrc` and Claude Code's own sign-in
(`~/.claude/.credentials.json`), both for shell commands (`filesystem.denyRead`) and for the Read
tool (`permissions.deny`). It denies reads of `.env` and `.env.*` in every project under `~/code`,
and edits of Claude's settings files (`~/.claude/settings*.json`, `.claude/settings*.json`) by the
Edit and Write tools; shell commands cannot write them either (the sandbox keeps `~/.claude` and
`.claude/settings*.json` read-only on its own). So a session cannot loosen its own sandbox: a
settings change Claude wants becomes an owner step. It
rests on the machine's login setup: `gh` signs in with a fine-grained, read-only token (Actions,
Contents, Metadata, Pull requests), and the ssh key has a passphrase with no standing ssh agent (only the
owner's `ssh-unlock`, for one terminal and a limited time, out of a sandboxed command's reach: `docs/main-pc.md`), so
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

So are `templates/ops/run-log.sh` (each owner step runs through it) and `templates/ops/claude-vm/pc/` (its
installer runs with sudo), and the Edit tool is denied `~/.local/bin/**`, `~/.zshenv` and each repo's
`.claude/settings*.json` and `.claude/hooks/**` under `~/code/<group>/` (a settings file that turned the sandbox off
would undo every deny; a hook runs outside the sandbox) (W158; a machine merged before it adds them with W158's
paste). Only repos at that depth: a nested repo's `.claude/` and a project's `.mcp.json` are not covered (global
W164). The installer also copies `../claude-vm-git.sh` and reads `../guest/repos.conf`, which stay writable in the
main checkout: it runs only from the base clone and refuses a tree the owner can write (`docs/claude-vm.md` section
9). The base clone is not a reviewed copy: it holds whatever the owner pushed, session commits included, so the
push is the gate (a guard on denied paths at push: global W163).
Changes to them go as patches the owner applies, as for `tools/`; the land queue and a patch rewritten after
review still reach them unreviewed (apply steps use `git apply --include=<reviewed paths>`; global W163). Moving one: the owner's W158 undo, the move (a deny makes each folder above it a mount
point, so `git mv` fails part way), then a paste for the new path.

Wire it (the owner; Claude never edits `~/.claude`). Run from the blueprint folder; `merge` keeps a
copy at `~/.claude/settings.json.before-sandbox`, a second `merge` writes nothing, `undo` restores
that copy byte for byte, or removes only the block's entries if the file changed since. `merge` fills
the home folder into the `env` paths, creates each `~/` folder of the write list (700), and refuses,
writing nothing, when one is a link, not a folder or not the owner's, or when `env` already holds a
different value for one of its keys, or when the file still writes `~/.cache`, `~/.npm` or
`~/.local/share/pnpm` (settings merged before W86: run `node tools/narrow-cache.mjs <file>` first,
Baseline below; `undo` says so too when the file it leaves still writes them). Then open a new
session: `/status` shows the sandbox, and `cat ~/.ssh/known_hosts` fails.

```bash
cd ~/code/<<GROUP>>/selfhost-blueprint
sed -n '/^```js wire-user-settings$/,/^```$/p' docs/sandbox.md | sed '1d;$d' | node - merge
sed -n '/^```js wire-user-settings$/,/^```$/p' docs/sandbox.md | sed '1d;$d' | node - undo   # to undo
```

```js wire-user-settings
const fs = require('fs'), os = require('os'), path = require('path');
const f = process.env.SETTINGS || os.homedir() + '/.claude/settings.json', bak = f + '.before-sandbox';
const block = JSON.parse(fs.readFileSync('docs/user-settings-sandbox.json', 'utf8')), home = os.homedir();
// The env's /home/<user> becomes this home folder (env expands no ~; W86).
for (const k of Object.keys(block.env || {})) block.env[k] = block.env[k].replace(/^\/home\/<user>(?=\/)/, home);
// Each ~/ folder of the write list exists (the sandbox binds only existing paths), owner-only, and is
// a real folder of this user: a link planted there would hand sessions its target (as narrow-cache).
const dirsOk = () => { for (const d of block.sandbox.filesystem.allowWrite.filter((x) => x.startsWith('~/'))) {
  const p = home + d.slice(1); try { fs.mkdirSync(p, { recursive: true, mode: 0o700 }); } catch {}
  let st = null; try { st = fs.lstatSync(p); } catch {}
  const why = !st ? 'missing' : st.isSymbolicLink() ? 'a link' : !st.isDirectory() ? 'not a folder' : st.uid !== process.getuid() ? 'not yours' : '';
  if (why) { console.log('refused: ' + p + ' is ' + why + '; nothing written'); process.exitCode = 1; return false; }
  fs.chmodSync(p, 0o700); } return true; };
// Sessions in other projects file items in the blueprint's own actions files: its private folder
// is writable to shell commands (not a working directory), found from the folder this runs in.
if (fs.existsSync('private')) block.sandbox.filesystem.allowWrite.push(path.resolve('private'));
// Its tools/ holds scripts the owner runs outside the sandbox: no session may rewrite them.
if (fs.existsSync('tools')) { const t = path.resolve('tools'), fsb = block.sandbox.filesystem;
  fsb.denyWrite = [...(fsb.denyWrite || []), t]; block.permissions.deny.push('Edit(/' + t + '/**)'); }
// So do run-log (a file: no /**), which every owner step runs, and claude-vm/pc, whose installer runs with sudo (W158).
if (fs.existsSync('templates/ops/run-log.sh')) { const t = path.resolve('templates/ops/run-log.sh'), fsb = block.sandbox.filesystem;
  fsb.denyWrite = [...(fsb.denyWrite || []), t]; block.permissions.deny.push('Edit(/' + t + ')'); }
if (fs.existsSync('templates/ops/claude-vm/pc')) { const t = path.resolve('templates/ops/claude-vm/pc'), fsb = block.sandbox.filesystem;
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
// Writes to ~/.cache, ~/.npm or ~/.local/share/pnpm (or above them, or inside other than the two
// session roots): settings merged before W86, which a merge would keep (narrow-cache moves them).
const under = (x, t) => x === t || x.startsWith(t === '/' ? '/' : t + '/');
const wide = (l) => (Array.isArray(l) ? l : []).filter((e) => {
  const p = path.posix.normalize(String(e).replace(/^~(?=\/|$)/, home).replace(/^\$\{?HOME\}?(?=\/|$)/, home))
    .replace(/\/\*\*$/, '').replace(/(.)\/$/, '$1');
  const at = (t) => home + '/' + t;
  return !['.cache/claude-session', '.cache/claude-go'].some((r) => under(p, at(r)))
    && ['.cache', '.npm', '.local/share/pnpm'].some((t) => under(at(t), p) || under(p, at(t))); });
const narrowFirst = (s) => { const w = wide(s.sandbox?.filesystem?.allowWrite);
  return w.length ? f + ' still writes ' + w.join(', ') + ': run node tools/narrow-cache.mjs ' + f + ' first' : ''; };
const text = fs.readFileSync(f, 'utf8'), cur = JSON.parse(text);
if (process.argv[2] === 'merge') {
  const out = merge(JSON.parse(text), block);
  if (narrowFirst(cur)) { console.log('refused: ' + narrowFirst(cur) + '; nothing written'); process.exitCode = 1; process.exit(); }
  const clash = Object.keys(block.env || {}).find((k) => isObj(cur.env) && k in cur.env && cur.env[k] !== block.env[k]);
  if (clash) { console.log('refused: env ' + clash + ' is already ' + JSON.stringify(cur.env[clash]) + '; nothing written'); process.exitCode = 1; }
  else if (!dirsOk()) {}
  else if (canon(out) === canon(cur)) console.log('already merged: nothing written');
  else if (fs.existsSync(bak)) { console.log('refused: ' + bak + ' exists from an earlier merge; undo first'); process.exitCode = 1; }
  else { fs.copyFileSync(f, bak); write(JSON.stringify(out, null, 2) + '\n'); console.log('merged; backup ' + bak); }
} else if (process.argv[2] === 'undo') {
  if (!fs.existsSync(bak)) { console.log('no backup: nothing to undo'); process.exit(); }
  const old = JSON.parse(fs.readFileSync(bak, 'utf8')), out = unmerge(cur, old, block);
  if (canon(out) === canon(old)) { fs.copyFileSync(bak, f); console.log('restored the backup byte for byte'); }
  else { write(JSON.stringify(out, null, 2) + '\n'); console.log('removed the block; later edits kept'); }
  fs.unlinkSync(bak);
  if (narrowFirst(out)) console.log('note: ' + narrowFirst(out));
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
two entries, and so do that git folder's `config` and `hooks` (the Edit rule as `hooks/**`): the
owner's push guard (`tools/git-guard.sh`) pushes only a repo whose files are on both lists. The paths differ per machine, so the shared block lacks them; a new repo adds its own
([new-project.md](new-project.md), Repos).

## Baseline (`templates/.claude/settings.json`, committed)

- `sandbox.enabled: true`, `failIfUnavailable: true` (no silent fallback to no sandbox),
  `allowUnsandboxedCommands: false`.
- Network: the npm registry, GitHub (`github.com`, `*.github.com`, `*.githubusercontent.com`),
  and the documentation sites the project's providers publish. Nothing else by default.
- Writes beyond the project: two folders only sessions use, `~/.cache/claude-session` and
  `~/.cache/claude-go` (W86). The user settings' `env` points the tools' caches into the first
  (`XDG_CACHE_HOME`, which also holds node-gyp's headers, npm's cache and pnpm's cache;
  absolute paths, since `env` expands no `~`), and two variables at the owner's read-only copies:
  `PLAYWRIGHT_BROWSERS_PATH` (the browsers in `~/.cache/ms-playwright`) and `COREPACK_HOME` (corepack's
  pnpm in `~/.cache/node/corepack`; without it `XDG_CACHE_HOME` would move pnpm where sessions write,
  and an excluded command would run their copy). `~/.cache`, `~/.npm` and `~/.local/share/pnpm` stay
  read-only: they hold code the owner runs outside the sandbox (browsers, corepack's pnpm, npx and
  dlx installs, the pnpm store every `node_modules` links to, the owner's Go build cache). A tool
  that ignores its variable fails closed, with a write error; so does corepack fetching a new pnpm:
  after a project's `packageManager` changes, the owner runs `corepack install` in it outside the
  sandbox. Excluded commands inherit the same `env`, so their caches go to the session root too. The
  pnpm store is each project's own (`store-dir=.pnpm-store` in its `.npmrc`, git-ignored; the
  template has both), never one shared root: pnpm hardlinks the store into `node_modules`, so a shared
  store would let a session in one project rewrite what another project runs outside the sandbox. The
  same sharing remains for the session root's node-gyp headers and pnpm's metadata cache (known limit,
  W96). The
  `env` lives only in the user settings, which every session merges: a project's committed settings
  carry the write list alone, so no account name lands in a repo. `tools/narrow-cache.mjs` moves an
  older settings file to these roots (its header says how; the owner runs it outside the sandbox,
  then commits a tracked file in its repo).
- Denied: what the template's `permissions.deny` lists (see [claude-setup.md](claude-setup.md),
  Permissions); editing `.claude/**` among them, so Claude cannot loosen its own settings.
- `excludedCommands`: none, in the committed or the local settings. A command that must run
  outside the sandbox becomes a run-pushed entry ([below](#commands-that-must-run-outside-the-sandbox));
  the only exclusions are run-pushed's exact entries, which the owner's install writes into the user
  settings. A dev server, a page crawler's browser or a production build run sandboxed (Limits).
  Never an e2e command (`docs/acceptance.md`; the e2e dev command included, never started by hand),
  nor a run-pushed entry for one: its launcher refuses outside the sandbox, and the server and its
  client run in one command (each command has its own network).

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
  the settings point both at folders only sessions use, under `~/.cache/claude-go` (on the
  baseline's write list; absolute paths, since `env` expands no `~`; the user-settings `merge` and
  `tools/narrow-cache.mjs` create it owner-only and refuse a link there), and set
  `GOTOOLCHAIN=local`: a session builds with
  the owner's Go, and a command that overrides it fetches only into the sessions' cache. No write
  to `~/go`, no `go` command in `excludedCommands`. Go stays the owner's install at `~/.local/go`,
  off PATH (the project's private rules say how a session runs it), so `go.dev` and
  `dl.google.com` stay unlisted. Sessions cannot write the owner's own Go build cache
  (`~/.cache/go-build`, off the write list since W86); one kept elsewhere with
  `go env -w GOCACHE=$HOME/.local/state/go-build` is out of reach too.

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

## Commands that must run outside the sandbox

The rule: a command a session runs outside the sandbox runs only what is on the project's GitHub
main, never the checkout, since a session can write the checkout. Such a command is an entry of
run-pushed, the blueprint's wrapper, installed by the owner as
`~/.local/share/run-pushed/run-pushed.sh` (the area, a folder no session can read or write).
- Each call fetches the project's main over anonymous https into the wrapper's own clone in the
  area, compares the checkout's copy of the entry's files with main's, and refuses (naming the file)
  on any difference (a checkout file is read only at its own real path, never through a link). Otherwise it runs main's copy, with the arguments fixed in main's
  `ops/run-pushed.conf`, under `env -i` with a fixed environment. `XDG_STATE_HOME` is the area's
  `state/<project>`, so an entry's state and logs stay owner-only. A session's edit can make a call
  refuse, never make it run.
- The push is the only gate: what reaches main runs as the owner at the next call, or within hours
  through a Windows task. `ops/run-pushed.conf` and every entry's files are on the project's
  trust-territory paths, so each change gets a Tier 2 review.

The table, `ops/run-pushed.conf` (template: `templates/ops/run-pushed.conf`):
`run <name> <script> [args...]` (bash runs main's copy with these arguments), `uses <name> <file>...`
(files the script reads, compared like the script), `env <name>` (the env file O1 recorded with
`--env` is linked into the run as `.env`; with none recorded the entry refuses; only when needed).
The name `status` is reserved. An argument never starts with `-`, and an unfilled `<<...>>`
placeholder fails the argument check, so an unfinished table refuses.

Rules for an entry (the reviewer checks them on every change to the table or an entry's files):
- bash and system tools only: no Windows programs (`.exe`, `cmd`, `powershell`), checked by grep;
  no node or pnpm.
- Never execute or source anything from the checkout or another place a session can write.
- Write only outside every session's writable places, or inside an existing folder every session
  has write-protected (`denyWrite`). A protected path stays protected only while it exists when a
  session starts; the entry never deletes it.
- Treat what it reads from places a session can write (names and contents) as untrusted data.
- Send a secret only to a URL from pushed code or from a file no session can write (an `env` file
  the install protected). No secret on stdout: the output goes back to the session.
- Safe to repeat.

From a session: run exactly `<home>/.local/share/run-pushed/run-pushed.sh <project> <entry>`, the
absolute path as the user settings hold it, alone in its command (no `cd`, pipe, redirect or second
command): anything else runs sandboxed, where the wrapper cannot even be read (O1's read protection
of the area gives a permission error); if that protection ever lapses, the wrapper still refuses, as
it cannot write the area. `<project> status` comes first. It prints:
- main's commit and fetch time, `area: ok`, and `env file: <path>` when O1 recorded one;
- the last 3 lines of the wrapper's log and the last 20 of each entry log (the `*.log` files in the
  entry's state folder; sessions can read an entry's log only here);
- `changed on main <date time>: <file> <blob>` for each change to the table or an entry's file first
  seen in the last 7 days (the first call also prints `new on main` or `changed since last run`
  once, and logs it);
- for each entry `entry <name>: same`, or `differs`, `cannot read` or `refused` with the reason,
  then `files <name>:` with its files, and `not in settings: rerun O1` when the user settings lack
  the entry.
A changed entry is tested sandboxed, committed and pushed by the owner, then run.

Wrapper exit codes: the entry's own, or 2 usage (or not called by its absolute path), 3 a file
differs from main or cannot be compared, 4 no main fetched yet, 5 the area is not owner-only or not
writable (a sandboxed call), 6 a bad URL, table or entry (or an `env` entry with no env file
recorded), 8 another run of the project held the lock for 15 minutes.

Install (the owner, in a WSL terminal, from a fresh clone of the blueprint's main, with every Claude
session closed; `<<GITHUB>>` is the GitHub account holding the repos):
```bash
cd ~ && d=$(mktemp -d) && git clone -q --depth 1 https://github.com/<<GITHUB>>/selfhost-blueprint "$d/bp" && bash "$d/bp/tools/run-pushed-install.sh" --project <<APP>> https://github.com/<<GITHUB>>/<<APP>> ~/code/<<GROUP>>/<<APP>> --env ~/code/<<GROUP>>/<<APP>>/.env; rm -rf "$d"
```
- O1 (above; `--project` repeats per project, `--env` only for a project with an `env` entry):
  installs the wrapper, adds the projects (an `--env` file is recorded as the project's env file,
  one per project), and adds to `~/.claude/settings.json` what is missing: the area's read and
  write protections, each project's exact `status` command (as an exclusion and an allow rule), the
  entries already on main, and the write protection of each `--env` file. Rerun it when
  `tools/run-pushed.sh` changes on the blueprint's main (no self-update).
- O4, once per project after its table is on main: the same line with `--task <<APP>>` in place of
  the `--project` arguments. It points the Windows task `<<APP>>-backup-copy` at
  `conhost.exe --headless wsl.exe -d <distro> --exec <wrapper> <<APP>> copy-backups --main`, reads
  the action back, and only on an exact match adds the entries and lifts the write protection of
  the `copy-backups` entry's files and `~/.local/state/<<APP>>`. It prints the previous action; on
  `read back: differs` nothing was lifted. It changes nothing (exit 6) unless `status` shows the
  entry as `same`, `differs` or `cannot read` (not missing or `refused`).
- Undo: the same line with `--uninstall` in place of the arguments. It re-adds what O4 lifted,
  then removes each task and prints `task <name>: removed; its previous action was: <action>`. The
  previous action is never restored: it ran the checkout's script unsandboxed, the very thing this
  removes; the owner can set it again by hand after a look. Each removal is checked (stopping there
  on a difference). Then it removes the entries it added for the area and the commands, keeps each
  `--env` file's write protection (`kept ...`), and deletes the area. The Windows backup copies stop
  until a task is set again.
- Every run that changes the settings keeps a dated backup next to them
  (`settings.json.before-run-pushed-<date>`) and records the change in the area's
  `settings-manifest.json`. In the sandbox lists (`denyRead`, `denyWrite`) `~/x` and
  `/home/<user>/x` are the same entry; in `Read`/`Edit`/`Write` rules `~/x` equals
  `//home/<user>/x`, and a single-slash `/x` (relative to the settings folder) equals neither.
- Install exit codes: 0 done or nothing to do, 1 the settings cannot be read or written or a Windows
  call failed, 2 usage or a bad argument, 6 the entry `copy-backups` is missing or refused on main,
  7 a Windows task did not read back as set (nothing else changed).

Limits: the exact entries hold only while Claude Code matches the whole command text, so any added
word, operator or newline makes a call fall back to the sandbox; the repos must stay public for
anonymous reads (a private one keeps running its last fetched main with a warning); submodule files
are not in the run copy; entries are bash only, so a dev server, crawl or build stays sandboxed.

## Limits

- ssh to the home server is outside the baseline; the owner runs server commands and pastes the
  output. A project may allow its server's address when the owner wants Claude to read logs
  directly (read-only commands only).
- Some tools need workarounds inside the sandbox (for example `next build`, or pnpm's store lock
  needing `XDG_RUNTIME_DIR`); write them in the private rules' "Commands" section.
