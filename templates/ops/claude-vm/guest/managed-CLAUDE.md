# Claude's VM (managed: /etc/claude-code/CLAUDE.md, root-owned)

- Run test suites, typecheck and builds through `qrun <command>` (for example `qrun pnpm test`,
  `qrun pnpm typecheck`): it waits for one of the VM's few check slots, so the box's apps and the
  other sessions keep their share. It prints `qrun: waiting (N of N busy)` while it waits, then runs
  the command and exits with its code. `qrun --status` shows how many slots are busy.
- Never leave a server or watcher running in the background under `qrun`: it holds the slot until it
  ends. An error starting with `qrun:` (exit 125) is the queue itself, not your check: report it.
