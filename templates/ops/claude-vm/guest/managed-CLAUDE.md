# Claude's VM (managed: /etc/claude-code/CLAUDE.md, root-owned)

- Run test suites, typecheck and builds through `qrun <command>` (for example `qrun pnpm test`,
  `qrun pnpm typecheck`): it waits for one of the VM's few check slots, so the box's apps and the
  other sessions keep their share. It prints `qrun: waiting (N of N busy)` while it waits, then runs
  the command and exits with its code. `qrun --status` shows how many slots are busy.
- Never leave a server or watcher running in the background under `qrun`: it holds the slot until it
  ends. An error starting with `qrun:` (exit 125) is the queue itself, not your check: report it.

## The shared setup in this VM
- The global rules (`~/.claude/CLAUDE.md`), the `/build` loop and the shared agents are root's copies of
  the blueprint at a pinned commit, under `/opt/claude-vm/base/current/claude/` (agents, commands) and
  `/opt/claude-vm/rules/current/`. They are read-only here: a change to them is made on the PC.
- A path `~/code/sp1aca9fa/<repo>` in the global rules or the loop means `~/code/<repo>` in this VM.
- The Read tool cannot open files outside your working folder: read the loop or an agent's file with
  `cat` (for example `cat /opt/claude-vm/base/current/claude/commands/build.md`).
- Items you file here (actions, notes, global items) are seen by sessions elsewhere only once the PC
  has merged your branch; say so in your report when another session depends on them.
