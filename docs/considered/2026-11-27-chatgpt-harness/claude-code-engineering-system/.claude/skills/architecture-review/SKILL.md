---
name: architecture-review
description: Investigate and challenge a design before a cross-module, high-impact, or hard-to-reverse change.
---

# Architecture Review

1. Read requirements, current architecture, ADRs, and actual implementation.
2. Map data flow, dependencies, ownership, boundaries, and lifecycle.
3. Identify coupling, failure modes, scaling constraints, security boundaries, migration and compatibility concerns.
4. Compare at least one simpler alternative with the proposed approach.
5. Evaluate operational complexity and maintenance cost.
6. Identify what should remain unchanged.
7. Produce an ADR-style recommendation with context, decision, alternatives, consequences, migration plan, and tests.

Do not implement. Mark unknowns and assumptions. Ask only questions whose answers change the design materially.
