---
name: docs-sync
description: Find and update documentation affected by code, API, configuration, schema, operational, or behavior changes.
---

# Documentation Synchronization

1. Identify authoritative requirements, ADRs, architecture docs, API docs, runbooks, and setup instructions.
2. Compare changed behavior/interfaces/configuration with documentation.
3. Update only documents that are genuinely affected.
4. Preserve source-of-truth hierarchy; do not duplicate requirements into competing documents.
5. Flag conflicts between implementation and requirements instead of silently rewriting requirements.
6. Ensure examples and commands are current and tested where practical.
7. Report changed docs and any unresolved drift.

Do not document unverified behavior as fact.
