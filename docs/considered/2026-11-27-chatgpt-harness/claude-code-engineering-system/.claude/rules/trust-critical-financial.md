---
description: Apply when changing financial calculations, backtesting, market data, strategy signals, accounting, audit records, or other trust-critical Saku behavior.
---

# Trust-Critical Financial and Data Rules

- Read the authoritative requirement and relevant decision records before editing.
- State the mathematical/business definition before implementation when behavior is non-trivial.
- Make time semantics explicit: timezone, trading calendar, observation timestamp, signal timestamp, execution timestamp, and missing-data policy.
- Prevent look-ahead bias: a decision may use only information available at the decision time.
- Define price/return/dividend/split/total-return semantics from requirements; never guess.
- Define numeric precision, rounding mode, overflow behavior, and serialization explicitly.
- Preserve deterministic replay: same versioned inputs/configuration should yield the same result unless nondeterminism is explicitly part of the design.
- Add or update versioned golden fixtures with provenance; never casually regenerate expected outputs.
- Test edge cases: missing bars, duplicate timestamps, gaps, zero/negative/invalid values, market closures, partial periods, extreme values, and boundary dates as applicable.
- Verify transaction costs, cash handling, position sizing, and rebalance timing independently.
- Treat audit/hash-chain records as integrity-sensitive. Do not mutate history or bypass verification.
- Changes to core semantics require explicit requirement/decision approval and independent review.
- Never describe a backtest as proof of future performance.
