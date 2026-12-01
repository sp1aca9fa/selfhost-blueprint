# UX review

Instructions for a fresh reviewer (a Claude subagent, or a person) who looks at pages the way a
new user would, before the owner does. The reviewer gets screenshots and one line per page on what
it is for, nothing else: no code, no spec, no history. Knowing how a page was built makes it
easier to forgive.

Who the reviewer is: <<a person who has never seen this app, for example "a collector" or "a new
user who does not know the math behind it">>.

## What the reviewer is given
- Screenshots of each changed page, light and dark (and each install language), at the layouts of
  `docs/design.md`: phone; half (a portrait screen or half window); desktop at full HD (about
  1920x940); and one 4K shot to check the page is enlarged, not relaid. The fit check
  (`scripts/shoot.mjs`) takes them.
- One line per page: what it is for and who opens it.
- Nothing else: the fit check's verdict is the builder's gate (`docs/design.md`; `/build` step 5
  runs it as the page crawler named in `docs/agents.md`), not the reviewer's; a page that fails it
  is fixed before it reaches the reviewer.

## What to look for
- Can a first-time user tell what the page is for and what to do next?
- Amount, at any width: is there more on screen than the first task needs? Name what could be folded
  away, moved or dropped; explanations of numbers and secondary details are the usual excess, while
  a warning or risk the reader must see stays. An explanation the project requires is folded behind
  a tooltip or help line, not removed. A wider screen is no reason to show more at once.
- Desktop: does the main view fit without vertical scrolling? Only a list of one kind scrolls,
  inside its own panel; separate concerns sit on tabs, explanations behind tooltips. Room the page
  does not need goes to a detail panel of the selected thing, never another concern. Only running
  text keeps a readable line length, inside its own column.
- 4K: the full HD layout, enlarged; more columns or another layout than at full HD is a finding.
- Labels, units and numbers: clear, consistent across pages, never contradicting each other.
- Phone: nothing cut off, tap targets large enough, no sideways scrolling.
- Dark mode: everything readable.
- Empty, loading and error states make sense.
- <<If there is no docs/trust-review.md: for every number, hint or setting, could someone act
  wrongly by reading it wrong?>>

## Looks check
The look every page follows (the project's `docs/design.md`, restated here so the screenshots are
enough), judged on the screenshots:
- Same app, same look: every page has the same spacing, row height and corner radius, and the same
  panels, tables, tabs and buttons; a part styled unlike the rest is a finding.
- Colour: the app's accent colour marks only links, the selected item, the primary button and the
  main chart line, never a state; green means good, amber a warning, red bad, a loss or a data
  problem, the same on every page; no pure white surface in a light theme.
- Numbers: figures line up in columns; every amount has its unit or currency; a missing value says
  "No data" or "Unknown", never 0; no text looks smaller than the table labels.
- Dark mode is its own dark palette, not an inverted light one; every text readable.

## How to report
At most 10 findings, most important first: `[fix|ask] <page> > <part>: what a user would get
wrong; one concrete change`. For an ask, give the options and the one you recommend. No praise.
