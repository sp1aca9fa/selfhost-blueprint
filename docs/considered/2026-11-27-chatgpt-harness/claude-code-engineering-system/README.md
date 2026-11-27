# Claude Code Engineering System

A conservative, verification-first Claude Code setup for complex applications, with Saku as the initial proving ground.

## Important design decisions

This is a **starter engineering harness**, not a claim that any configuration makes AI-generated code secure or bug-free. It is deliberately designed to be installed in stages and adapted to the repository Claude actually finds.

### Language and architecture policy

Do not rewrite an existing application just to match this preference.

- **Use the repository's established language and framework** for existing application code unless a documented migration is approved.
- For new application code where there is no strong existing constraint, prefer **TypeScript with `strict: true`** for web/API/application layers. It offers strong tooling, broad ecosystem support, good refactoring support, and a single language across frontend and backend.
- Use **SQL** for schema, constraints, indexes, and queries where appropriate. Keep database integrity in the database, not only in application validation.
- Use **Python** for data science, research notebooks, independent reference implementations, one-off analysis, and test tooling when its ecosystem is materially better. Do not create a second production backend language without a clear reason.
- Use **Rust, Go, or another systems language** only when measured performance, resource use, deployment constraints, or safety requirements justify the additional complexity.
- Avoid language churn. The best language is the one the team can maintain, test, deploy, and debug reliably.

For Saku's financial/backtesting/trust-critical areas, prioritize deterministic behavior, explicit numeric semantics, no look-ahead bias, versioned fixtures, reproducible runs, and independent verification. Never assume a specific decimal, date/time, or market-calendar policy: inspect requirements and encode the intended policy explicitly.

## Install approach

1. Commit or back up the current repository state.
2. Ask Claude to inspect the repository and this package before copying anything.
3. Start with `CLAUDE.md`, `.claude/rules/`, `.claude/agents/`, and `.claude/skills/`.
4. Merge `settings.example.json` into the existing `.claude/settings.json`; do not overwrite user settings.
5. Review hook scripts and adapt commands to the actual stack before enabling them.
6. Run the project's existing checks and verify the hooks themselves.
7. Keep production deployment, destructive database operations, credential access, and irreversible financial actions behind explicit human approval.

## Included structure

```text
.
├── CLAUDE.md
├── MASTER_INSTALL_PROMPT.md
├── README.md
├── settings.example.json
├── .claude/
│   ├── agents/
│   │   ├── architect.md
│   │   ├── builder.md
│   │   ├── code-reviewer.md
│   │   ├── security-reviewer.md
│   │   ├── qa-engineer.md
│   │   ├── ui-ux-reviewer.md
│   │   ├── data-integrity-reviewer.md
│   │   └── release-manager.md
│   ├── rules/
│   │   ├── general.md
│   │   ├── testing.md
│   │   ├── security.md
│   │   ├── typescript.md
│   │   └── trust-critical-financial.md
│   └── skills/
│       ├── feature-delivery/SKILL.md
│       ├── architecture-review/SKILL.md
│       ├── adversarial-code-review/SKILL.md
│       ├── security-audit/SKILL.md
│       ├── test-design/SKILL.md
│       ├── visual-qa/SKILL.md
│       ├── database-change-review/SKILL.md
│       ├── financial-engine-change/SKILL.md
│       ├── release-readiness/SKILL.md
│       └── docs-sync/SKILL.md
└── scripts/
    ├── verify.sh
    └── verify.ps1
```

## Agent model selection

Model names and availability change. Do not hard-code a model alias that your Claude Code version or plan may not support. In agent frontmatter, `model: inherit` is the safest default. Select a stronger model manually for high-risk reasoning when available; use a faster model for bounded routine tasks. Model choice never replaces verification.

## Human-interaction policy

The system should proceed autonomously through reversible, low-risk work. It should stop and ask before:
- Production deployment or changes to production data.
- Destructive commands, data deletion, irreversible migrations, or force pushes.
- Creating, rotating, exposing, or using real credentials.
- Financial transactions, broker actions, or external side effects.
- Changing security boundaries, authentication/authorization models, or critical financial semantics without an approved requirement.
- Any action whose target, scope, or expected consequence is materially ambiguous.

When blocked, Claude should ask one concise, decision-focused question and include its recommended default and the consequence of each option. Do not ask for confirmation for ordinary file edits, local tests, formatting, or reversible changes within the assigned scope.

## Do not over-parallelize

Use subagents for independent investigation and review. Use one writer per file or tightly bounded area. Parallelize implementation only when tasks have separate ownership and clear integration contracts. Agents should not share a mutable worktree unless the task explicitly requires it and coordination is designed.

## What “done” means

A task is done only when:
1. The change matches the authoritative requirements.
2. Relevant tests were added or updated.
3. Required checks were actually run and their results captured.
4. The complete diff was reviewed.
5. Relevant documentation was synchronized.
6. Remaining risks and unverified areas are disclosed.
7. No unapproved destructive or external action was taken.

A green test suite is evidence, not proof of correctness.
