# Claude's VM (managed: /etc/claude-code/CLAUDE.md, root-owned)

- Run test suites, typecheck and builds through `qrun <command>` (for example `qrun pnpm test`): it
  queues heavy checks so the box's apps and the other sessions keep their share.
