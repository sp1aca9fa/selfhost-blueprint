---
name: financial-engine-change
description: Govern changes to backtesting, strategy signals, portfolio accounting, returns, market data, costs, and other financial calculations.
---

# Financial Engine Change

## Before implementation
1. Locate authoritative requirement and decision records.
2. Write the exact mathematical/business definition, units, timing, data source semantics, and missing-data policy.
3. Identify look-ahead, survivorship, selection, and execution-timing risks.
4. Specify numeric representation, precision, rounding, overflow, and serialization.
5. Define invariants and expected outputs independently.

## Implementation
- Keep calculations deterministic and separate from presentation/I/O where practical.
- Use only information available at the simulated decision time.
- Make signal time and execution time explicit.
- Never silently coerce invalid or missing prices/data.
- Preserve auditability and provenance.

## Verification
- Unit tests for formulas and boundaries.
- Golden fixtures with provenance and versioning.
- Property-based invariants.
- Independent/differential reference calculation where feasible.
- Regression tests for previously observed defects.
- Explicit tests for missing/duplicate/out-of-order data, market closures, costs, cash, and rebalance boundaries as relevant.
- Review fixture changes; never auto-regenerate them to silence failures.

## Stop conditions
Ask before changing strategy semantics, accounting definitions, historical data interpretation, audit-chain behavior, or other consequential assumptions not specified by requirements.

## Output
Definition, assumptions, invariants, changed components, fixture provenance, test evidence, independent review findings, limitations. Backtests do not establish future performance.
