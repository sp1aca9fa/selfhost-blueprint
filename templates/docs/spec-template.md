# Spec: <slug>

Trigger: <the owner's words with their date, an item id, or `escape <slug>`; its id (`request
YYYY-MM-DD` for words) goes in each commit's `Ship-From:`>

## Goal
<one or two sentences: what the owner or a user can do or see after this change, and how and when
that is checked (or `none: <why>`)>

## Rests on
<requirement sections and system-design sections, by file and heading; don't copy them>

## Pages touched
<page names as in docs/pages.md; "none" before D1 or with no UI>

## Files the builder may edit
<paths or globs, per chunk; a new session checks them for a dead builder's partial edits>

## Acceptance criteria
- [ ] <checkable statement>

## User tasks
<visible changes only: one per line, what a user does and then sees, with each expected value
written out or named in the seed's fixture facts ("add the seeded game Moon Garden to the Wishlist
with target 20 EUR; the Deals page then shows its alert at its seeded price, 18 EUR"); "none" with
no visible change>

## Out of scope
- <what not to do; later-stage details>

## Data and signal rules (Tier 2)
- <unknown and stale data, safe state, asOf, units and currency, what must never happen>

## Assumed
<filled in when the spec was ambiguous>

## Tier
<0, 1, 2 or 3, with the file or Tier 3 trigger that decided it>
