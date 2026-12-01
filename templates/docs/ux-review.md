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
  (`design/shoot.mjs`) takes them.
- One line per page: what it is for and who opens it.
- `docs/design.md`, the look every page follows (for the looks check; it is not the page's spec).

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
Against `docs/design.md`, on the screenshots:
- Same app, same look: the level's spacing, rows and radius; components from the base, not one-off.
- Colour: the accent marks the app only (links, selection, primary button, main chart line), never a
  state; status colours keep their meaning; no pure white surface in a light theme.
- Numbers: tabular figures, units and currency on every amount, "No data" or "Unknown" where a
  value is missing (never 0); nothing below 12 px; dark mode its own palette, every text readable.
- The fit check (`design/shoot.mjs`) output: any "scrolls N px", "not enlarged" or sideways
  scroll is a finding.

## How to report
At most 10 findings, most important first: `[fix|ask] <page> > <part>: what a user would get
wrong; one concrete change`. For an ask, give the options and the one you recommend. No praise.
