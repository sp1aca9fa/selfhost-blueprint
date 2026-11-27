# Considered

Outside material the owner brought in and that was weighed at least once when the setup was
decided. Each folder keeps the files exactly as their source produced them (format, names and
all); only Windows download markers (`Zone.Identifier`) were dropped, and the harness's `CLAUDE.md` is
named `CLAUDE.md.original`, since Claude Code would otherwise load it as rules for any session
reading files there (the `.zip` holds it under its own name). They are reference, not rules:
what was taken from them lives in the docs, the loop and the private global actions.

| Folder | What it is | Where it was weighed |
|---|---|---|
| [2026-11-27-chatgpt-harness](2026-11-27-chatgpt-harness/) | ChatGPT's "Claude Code engineering system": a master install prompt, a `CLAUDE.md`, eight agents, rules and skills, a settings example, verify scripts; the `.zip` is the package as delivered, the folder its extraction | Review of 2026-11-27: three ideas taken for the next setup edit (settings that enforce the "never" rules, a security pass, path-scoped rules for splitting the loop); the rest already covered by the setup, more strictly |
| [2026-11-27-chatgpt-n150-plan](2026-11-27-chatgpt-n150-plan/) | ChatGPT's plan for running Claude Code on the N150 mini PC, and the blind-review prompt used on it | The mini-PC plan (private `minipc/plan.md`): what to keep, containers not now, remote-use options, the questions for a later requirements phase; and the choice of Go for new apps |
