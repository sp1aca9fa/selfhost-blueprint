# Claude's VM (managed: /etc/claude-code/CLAUDE.md, root-owned)

- Run test suites, typecheck and builds through `qrun <command>` (for example `qrun pnpm test`,
  `qrun pnpm typecheck`): it waits for one of the VM's few check slots, so the box's apps and the
  other sessions keep their share. It prints `qrun: waiting (N of N busy)` while it waits, then runs
  the command and exits with its code. `qrun --status` shows how many slots are busy.
- Never leave a server or watcher running in the background under `qrun`: it holds the slot until it
  ends. An error starting with `qrun:` (exit 125) is the queue itself, not your check: report it.

## Pushing a branch to GitHub
- Where `push-request` exists, `push-request <repo> <branch>` asks the box to push the branch's current
  tip to the same name on GitHub (`vm/*` only, fast-forward) once the owner approves it on the phone.
  Later commits are not in that request: file a new one. Never push any other way.
- `push-request status [<repo>]` shows each request's state; "not picked up after 5 min" or an error
  starting with `push-request:`: report it with the request's id.

## The shared setup in this VM
- The global rules (`~/.claude/CLAUDE.md`), the `/build` loop and the shared agents are root's copies of
  the blueprint at a pinned commit, under `/opt/claude-vm/base/current/claude/` (agents, commands) and
  `/opt/claude-vm/rules/current/`. They are read-only here: a change to them is made on the PC.
- A path `~/code/sp1aca9fa/<repo>` in the global rules or the loop means `~/code/<repo>` in this VM.
- The Read tool cannot open files outside your working folder: read the loop or an agent's file with
  `cat` (for example `cat /opt/claude-vm/base/current/claude/commands/build.md`).

## The to-do lists in this VM
- Root keeps read-only copies of the private repos' to-do lists (the actions indexes and their item
  files, the global actions and waiting lists) at GitHub's main, refreshed by the box, under
  `/opt/claude-vm/todo/<repo>/current/`. Each repo's index:
  - the blueprint's global actions: `/opt/claude-vm/todo/selfhost-blueprint-private/current/global-actions.md`
  - Saku: `/opt/claude-vm/todo/saku-private/current/ops/actions.md`
  - Tora: `/opt/claude-vm/todo/tora-collectors/current/ops/actions.md`
  - Kanri: `/opt/claude-vm/todo/kanri/current/private/ops/actions.md`
  Read them there with the Read tool. A Read refused there: say so in your reply, with the path.
- Filing from the VM is not available yet: put each new item (an action, a decision, a global item, a
  note) in your reply, written in full, and the owner files it on the PC.
- Never run `actions-index.mjs` `new`, `done` or `build`, and never edit an actions file, its item files
  or the done files in this VM, in any repo or branch.
- Never copy text from `/opt/claude-vm/todo/` into a tracked file of a public repo: it is private.
