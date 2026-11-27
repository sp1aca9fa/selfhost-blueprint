---
name: feature-delivery
description: Deliver a bounded application feature from requirements through implementation, tests, independent review, and documentation. Use for non-trivial feature work.
---

# Feature Delivery

## Inputs
Task description, authoritative requirement, repository context, acceptance criteria if already defined.

## Procedure
1. Inspect git status; preserve user changes.
2. Read relevant requirements, architecture docs, decisions, and applicable rules.
3. Trace existing implementation and tests.
4. If scope crosses boundaries or ambiguity is consequential, ask `architect` for read-only investigation.
5. Write a concise plan: scope, files/components, acceptance criteria, risks, and commands.
6. Ask `qa-engineer` to derive independent scenarios for complex/high-risk behavior.
7. Implement the smallest coherent change. Do not expand scope.
8. Add/update tests. Include negative and boundary cases.
9. Run targeted tests, then relevant type/lint/build/integration checks.
10. Ask `code-reviewer` to inspect the full diff. Add `security-reviewer` and/or `data-integrity-reviewer` when relevant.
11. Fix confirmed defects and rerun affected checks.
12. Update docs if behavior, interfaces, operations, or decisions changed.
13. Inspect final diff and produce completion report.

## Autonomy
Proceed without asking for routine edits and local checks. Stop for production/external/destructive actions, real secrets, or materially ambiguous business/security/financial semantics.

## Definition of done
Requirement met; tests meaningful; checks actually run; review findings resolved or disclosed; docs synchronized; no unapproved side effects.

## Output
Summary, changed files, acceptance criteria, test evidence, review findings, unverified risks, decisions needed.
