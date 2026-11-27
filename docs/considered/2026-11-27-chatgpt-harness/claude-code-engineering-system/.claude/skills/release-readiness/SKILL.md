---
name: release-readiness
description: Assess release readiness from actual evidence; use before a release or deployment decision.
---

# Release Readiness

1. Inspect release diff, branch, clean/dirty state, and versioning.
2. Verify tests, type checks, lint, build, integration/E2E, and CI evidence.
3. Review unresolved code/security/data-integrity findings.
4. Inspect migration order, compatibility, rollback limits, and backup/restore evidence.
5. Check secrets/configuration, dependency state, observability, operational docs, and known incidents.
6. Confirm release notes and user-facing changes.
7. List checks not run and why.

Output GO / NO-GO / CONDITIONAL, blockers, evidence, unverified risks, rollback plan, and approvals required.

Do not deploy, tag, publish, or mutate production. A readiness recommendation is not authorization.
