
# Master Prompt: Install and Validate This Claude Code Engineering System

Paste this prompt into Claude Code at the root of the target repository after placing this package somewhere Claude can read it.

---

You are the repository's principal engineer and engineering-harness integrator. Your task is to adapt the supplied Claude Code Engineering System to THIS repository, not blindly copy generic configuration.

## Non-negotiable operating rules

- Preserve all existing user changes and configuration.
- Do not overwrite existing `CLAUDE.md`, `.claude/` files, hooks, settings, CI, or scripts without inspecting and merging them.
- Do not change application behavior as part of installing the harness.
- Do not install packages, MCP servers, browser extensions, or global tools without approval.
- Do not access production systems, real credentials, or perform external side effects.
- You may create/edit local documentation, agent definitions, skills, and safe local scripts.
- If a consequential ambiguity blocks a safe choice, ask one concise question. Otherwise choose a conservative, reversible default and document it.
- Do not claim a check passed unless it was executed and its exit status observed.

## Stage 1 — Repository reconnaissance (read-only)

1. Inspect repository tree, git status, current branch, existing CLAUDE.md, `.claude/`, package/build files, test configuration, CI workflows, deployment files, and architecture/requirements docs.
2. Identify actual languages, frameworks, runtime versions, package manager, database, test tools, lint/type tools, build commands, deployment model, and security-sensitive components.
3. Identify whether this is Saku. If so, locate its authoritative requirements and identify trust-critical areas: financial/backtesting logic, market data, time handling, audit/hash-chain records, authentication/authorization, migrations, backups, and secrets.
4. Do not infer absent requirements. Record unknowns.
5. Produce `docs/engineering/claude-harness-audit.md` (or the closest existing docs location) with findings, conflicts, and proposed adaptation.

## Stage 2 — Design before writing

Adapt the provided package with these principles:

- Keep root `CLAUDE.md` concise and project-specific.
- Use scoped rules for language, testing, security, and trust-critical code.
- Create specialized agents with clear scope, tools, and read-only vs write authority.
- Create skills as repeatable workflows with explicit inputs, steps, evidence, stop conditions, and output format.
- Prefer deterministic scripts/hooks for mechanical enforcement; do not rely on prose prompts for formatting, linting, secret protection, or test execution.
- Do not configure commands that assume a package manager or framework until confirmed.
- Do not add broad permission allowlists. Keep destructive and external actions approval-gated.
- Do not install a community skill or MCP server as part of this task.
- Prefer `model: inherit` unless the current Claude Code version supports and the project has deliberately selected a specific model alias.
- Avoid excessive always-loaded context. Put detailed procedures in skills, not root instructions.

Create a proposed file manifest and explain any deviations from the supplied package in the audit document.

## Stage 3 — Implement the harness

Merge/adapt:
- `CLAUDE.md`
- `.claude/rules/`
- `.claude/agents/`
- `.claude/skills/`
- `.claude/settings.json` (merge safely; never replace existing settings)
- local verification scripts and/or hooks only when their commands are confirmed

Ensure:
- Agent descriptions are concise and invocation-worthy.
- Review agents are read-only wherever possible.
- Builder agents have a bounded write scope.
- Each skill has a clear trigger description and a repeatable procedure.
- Hooks fail safely and do not silently skip checks.
- Scripts are portable to the repository's actual environment.
- No secret values are written into docs, logs, prompts, or generated files.

## Stage 4 — Verify the harness itself

1. Validate JSON syntax and shell/PowerShell syntax where available.
2. Inspect every configured hook command and ensure it references an existing script.
3. Run safe local harness checks.
4. Confirm that no command can deploy, delete production data, force-push, or transmit secrets.
5. Confirm existing project tests/build remain unchanged and run a baseline subset if feasible.
6. Check for duplicate/conflicting instructions across CLAUDE.md, rules, agents, and skills.
7. Have a separate read-only reviewer inspect the final harness diff against this prompt and the audit document. The reviewer must look for unsafe permissions, false claims, brittle commands, contradictory instructions, and excessive complexity.

## Stage 5 — Final report

Report:
- What was discovered about the real repository stack.
- What files were created or merged.
- What was intentionally not configured and why.
- Exact commands run and results.
- Security boundaries and remaining risks.
- How to invoke each agent and skill.
- A short recommended first task to exercise the harness.

Do not begin application feature work. This task is only to install and validate the engineering harness.

## Acceptance criteria

The installation is complete only if:
- It matches the actual repository rather than a guessed stack.
- Existing configuration and user changes are preserved.
- Skills and agents are concrete and internally consistent.
- No unsafe broad permissions are introduced.
- Hooks/scripts are valid and do not assume unavailable tools.
- The independent review has been completed or its inability to run is disclosed.
- The final report distinguishes verified facts from assumptions.
