---
name: database-change-review
description: Review schema, migration, index, query, and persistence changes for correctness, integrity, performance, and safe rollout.
---

# Database Change Review

1. Inspect database engine/version, migration conventions, data volume assumptions, and current schema.
2. Check constraints, nullability, uniqueness, foreign keys, cascades, defaults, indexes, and transaction boundaries.
3. Check migration lock risk, table rewrites, backfill duration, deploy ordering, and compatibility with old/new application versions.
4. Ensure application validation is not the only protection for critical invariants.
5. Check rollback feasibility; do not promise rollback if data transformation is lossy.
6. Test migration from a representative prior schema and test fresh setup.
7. Inspect query plans/performance when material.
8. Confirm backups and restore path before production changes; production execution requires approval.

Output findings, rollout sequence, rollback limitations, and tests. Never run production migrations.
