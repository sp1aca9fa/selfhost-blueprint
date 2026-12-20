# Starting a new project

Parts to replace are in `<<CAPITALS>>`. `myapp` / `MyApp` / `MYAPP` in the templates become the
project's name in lower case, its display name, and its environment prefix.

## 1. Decide before code

Write `docs/requirements/` first (templates in `templates/docs/requirements/`):
- vision, pillars in priority order, the worst failure;
- the stages, with only stage A detailed and its gate;
- the architecture choices, each with its reason: stack, auth, hosting, **containers or not**
  ([containers.md](containers.md)), **which parts are plug-ins**, what is public and what is
  private;
- the plug-in contract (what a plug-in may and may not do).

Decide the answer to every direction in [directions.md](directions.md) (a departure only with the
owner's OK, logged); step 3 writes them in the profile.

Ask the owner what is unclear; don't invent later-stage details.

## 2. Repos

```bash
mkdir -p ~/code/<<GROUP>> && cd ~/code/<<GROUP>>
git init -b main <<APP>> && cd <<APP>>
# The private repo (create it empty on GitHub first, private):
git submodule add git@github.com:<<USER>>/<<APP>>-private.git private
for g in .git .git/modules/private; do printf '.\n' > "$g/commondir"; done   # why: sandbox.md
```

Then the owner, with no Claude session open, write-protects both `commondir` files, the
submodule's `.git` file and its git folder's `config` and `hooks` for every session (expected
`write-protected: 5 paths`; the push guard, `tools/git-guard.sh`, refuses a repo without them):

```bash
node -e 'const fs=require("fs"),f=process.env.HOME+"/.claude/settings.json",b=f+".before-<<APP>>",r="~/code/<<GROUP>>/<<APP>>/",g=[".git/commondir",".git/modules/private/commondir","private/.git",".git/modules/private/config",".git/modules/private/hooks"].map(x=>r+x);const s=JSON.parse(fs.readFileSync(f,"utf8"));if(!fs.existsSync(b))fs.copyFileSync(f,b);s.sandbox??={};s.sandbox.filesystem??={};const w=s.sandbox.filesystem.denyWrite??=[];s.permissions??={};const d=s.permissions.deny??=[];for(const p of g){if(!w.includes(p))w.push(p);const e="Edit("+p+(p.endsWith("/hooks")?"/**":"")+")";if(!d.includes(e))d.push(e)}fs.writeFileSync(f,JSON.stringify(s,null,2)+"\n");console.log("write-protected: "+g.length+" paths")'
```

A new session then checks each path is refused both ways: `: >> <path>` (shell) and a Write of its
current text (tools). A private repo or submodule added later gets the same.

Copy the templates and rename:

```bash
B=~/code/<<GROUP>>/selfhost-blueprint/templates
cp -r $B/. .
grep -rl 'myapp\|MyApp\|MYAPP' . --exclude-dir=.git | xargs sed -i 's/myapp/<<APP>>/g; s/MyApp/<<DISPLAY_NAME>>/g; s/MYAPP/<<PREFIX>>/g'
for f in ops/systemd/myapp-*; do mv "$f" "${f/myapp/<<APP>>}"; done
```

The template's `private/ops/` lands inside the private submodule; commit it there. Add a test
that runs `node ops/actions-index.mjs check private/ops/actions.md` when the submodule is checked
out (skipped when it is not), so the actions index cannot go stale or grow unnoticed. A project
whose list takes entries from Claude's VM needs two rows, its repo in todo.conf
(`templates/ops/claude-vm/guest/todo.conf`) and in the PC's `/etc/pc-box-sync.conf`, and goes into
the global list's `"vmGlobalRepos"` (W159, `docs/claude-setup.md`); `node
templates/ops/actions-ingest.mjs global-check private/global-actions.md` in the blueprint then
passes. An eslint config that lists the globals of `ops/*.mjs` by name needs `URL` among them (the
filer uses it). Then fill in every `<<...>>` left in `CLAUDE.md`, `docs/agents.md`, `docs/ux-review.md` and the
private files (`grep -rn '<<' .` lists them). Remove what the project does not use (the trust
review, the container files, the jobs units, and `design/` with `docs/design.md` when it has no
pages). An app with pages moves the four page files of `design/` into its web app's static files
and the fit check with its tests into `scripts/`, adds them to CHECKS (`docs/design.md`, "Using
the base"), and fills in the "Page crawler" line of `docs/agents.md` with the fit check, so the
`/build` step-5 gate runs it on every changed page.

## 3. The agent profile

`docs/agents.md`: what the app is and its worst failure, the trust territory, the Security paths and
Assets, the domain checklist, "Owner decides" (project wants only, `/build`
section 4), texts and time zone, CHECKS, the models table, and
the Acceptance line: `none yet` until the app has pages and a guarded seed, then
`docs/acceptance.md` filled in from its template. Choose models with
[claude/README.md](../claude/README.md), "Choosing per project": heavy where mistakes are silent and
lasting, light where they are visible or recomputed.

The profile's "Directions" section holds step 1's answers; then
`node <blueprint>/tools/directions-check.mjs <project>` passes.

## 4. Tooling

- pnpm workspace, TypeScript strict, ESLint, Prettier, Vitest; `check:all` runs typecheck, lint,
  format check, tests and `docs:check`.
- `.nvmrc` with the Node version; `packageManager` in `package.json`.
- CI from the template; the first push should be green.
- The sandbox baseline is in `.claude/settings.json`; add only what the project needs
  ([sandbox.md](sandbox.md)).

## 5. Hosting

On the home server: section 2-7 of [home-server.md](home-server.md) (a new port and job minute in
the private table). On the main PC ([main-pc.md](main-pc.md)), the backup copy runs only through
run-pushed ([sandbox.md](sandbox.md#commands-that-must-run-outside-the-sandbox)):
- The project's `ops/run-pushed.conf` from the template, with the server alias filled in; it and
  `ops/copy-backups.sh` go on the profile's trust-territory paths. Committed, then pushed by the
  owner.
- `~/backups/<<APP>>` and `~/.local/share/<<APP>>/analysis` exist and are write-protected for every
  Claude session in the user settings (`sandbox.filesystem.denyWrite`, plus `Edit` and `Write`
  denies in `permissions.deny`, in `~/` form): an owner step, before the first copy.
- The owner adds the project with O1 (`run-pushed-install.sh --project`), then, once the table is on
  main, registers the Windows task with O4 (`run-pushed-install.sh --task <<APP>>`).

Record the real values in `private/ops/notes.md`.

## 6. First loop

Run one small task through `/build` to check the profile, CHECKS and the ledger path work, then
start stage A.
