# Design base

<<This app's level (Pro, Standard or Friendly) and its accent.>>

One design system with three levels (Pro, Standard, Friendly) that change only tokens (the owner,
G28, 2026-11-29): one set of components for every app (`design/levels.css`, `design/levels.js`) and
the levels in `design/tokens.css`. If a level ever needs its own component, it is no longer one
system. It comes from the owner's 6 Levels design sample (the look of the "Clean" sample at the
compact sizing of the "Dense" one), chosen on 2026-11-29.

| Level | App | Data per screen | Character |
|---|---|---|---|
| Pro | Saku | much | cool neutrals, the densest spacing |
| Standard | Tora | some | warm paper neutrals, taller rows, rounder panels |
| Friendly | the hub | less, more to interact with | warm palette, rounder, fewer things per screen; warmth from colour, radius and fewer items, never bigger elements |

## Using the base

| File | Goes to | What it is |
|---|---|---|
| `design/scale.js` | static | zooms `<html>` by the monitor (2x on a 4K at 100%); sets `--app-w`, `--app-h`. Load it first in `<head>` |
| `design/tokens.css` | static | the levels and the app accents, nothing else |
| `design/levels.css` | static | every component; reads tokens only |
| `design/levels.js` | static | `window.C`: shell, page tabs, tooltips, folds, tables, SVG charts. Load it last |
| `design/shoot.mjs` | `scripts/` | the fit check (below); `shoot.test.mjs` tests it |
| `design/base.test.mjs` | `scripts/` | tests the number helpers in `levels.js` and the tokens |

- Only the four static files go in the web app's static files (they are served to every visitor),
  loaded in that order. `shoot.mjs` and the two tests go in `scripts/`. CHECKS runs them with
  `node --test scripts/shoot.test.mjs scripts/base.test.mjs`, with `DESIGN_DIR=<the static design
  folder>` so `base.test.mjs` finds the files; a project on Vitest adds both to its `exclude` (they
  use `node:test`, and Vitest collects `*.test.mjs`). The page sets three
  attributes on `<html>`: `data-level` (`pro`, `standard` or `friendly`), `data-theme` (`light` or
  `dark`; there are no colours without it; honour `?theme=` so the fit check can set it) and
  `data-app` (the accent).
- `levels.js` was moved as is from the sample: its app shells (the `APPS` block, Saku's day banner
  and footer, the amounts eye's labels) read the sample's data. A project replaces them with its
  own nav; the components and charts stay. Fire `g7-level` after changing `data-level` and
  `g7-theme` after changing `data-theme` (the sample's event names) so pages rebuild and redraw.
- Fit check: `node scripts/shoot.mjs <outdir> <page URL or file> [...]` (Playwright from the
  project) screenshots every page, light and dark, at the three layouts and one 4K check: phone;
  half (a portrait full HD screen, and a half window on the 4K); desktop at full HD (1920x940); a
  full 4K window. It reports a desktop page taller than the window, at full HD and on the 4K
  ("scrolls N layout px"); a page not laid out at its full HD width ("not enlarged": wider, so a
  bigger monitor would relay it; "zoomed too far": narrower, zoomed where it should not be);
  sideways page scroll, console errors and failed requests (no answer, or HTTP 400 and up); and
  exits 1 on any. A failed font request is only a warning (`WARN` line). Two pages with the same
  file name refuse; tabs in the URL hash get their own names.
- The fit check is the builder's gate, not the UX reviewer's (who gets screenshots only): it is the
  page crawler named in `docs/agents.md`, so `/build` step 5 runs it on the changed pages
  (`node scripts/shoot.mjs .agent-runs/<run>/shots <changed pages>`), its output goes in the run
  folder, and a `FAIL` fails that gate like a CHECKS failure. Its screenshots are the ones the UX
  reviewer gets.
- Every changed page gets the looks check in `docs/ux-review.md`.
- Each app keeps its own words and page tabs in its own docs (the sample's are in the owner's
  private design samples).

## The size rule

Pages are designed for a full HD window (about 1920x940) and enlarged on bigger monitors, never
relaid with more columns; layouts: phone, half (a portrait screen or half window), desktop. (The
owner, G28, 2026-11-29.)

Pages are checked at a full HD window, about 1920x940 (the fit check). `design/scale.js` zooms
`<html>` on a bigger monitor, so the layout space is never wider than about 1920. Consequences:
- Every width breakpoint is a container query on `#app` (`container: app`), never a
  `@media (min/max-width)`: a media query sees the unzoomed window. `@media (prefers-*)` is fine.
- Full height is `var(--app-h)`, never `100vh`.
- Three layouts by layout width: phone (< 700), half (700-1439: a portrait screen, a half window
  on the 4K), desktop (>= 1440, checked at 1920).
- Pointer maths (tooltips, chart hover) divide by the zoom (`C.z()`).
- A page shorter than the screen is fine: empty height is not a defect. Unbalanced columns are (one
  long column beside a short one with a hole): rebalance by moving a panel, never by adding content.
- Standard and Friendly are roomier than Pro: a page built at Pro keeps a little slack so it still
  fits at Standard.

## No unnecessary scrolling

On desktop a page's main view fits without vertical scrolling; only a list of one kind scrolls,
inside its own panel; separate concerns go to tabs; explanations behind tooltips. Room the page does
not need goes to a detail panel of the selected thing, never another concern. (The owner, G28,
2026-11-29.)

The base has the parts for it: `.panel.scroll` (a list of one kind that scrolls inside its panel,
table heads pinned), page tabs, tooltips (`C.tip`) and folds (`C.fold`, `details.fold`). The phone
scrolls, with the same tabs.

## Navigation (the same in every app)

| Layout | App sections | Page sub-sections |
|---|---|---|
| Desktop | left sidebar, `--nav-w` wide: logo and app name, the sections with neutral count badges, then language, the amounts eye and log out at the foot | tabs along the top of the content, under the page title |
| Half | icon rail, `--rail-w` wide; labels become tooltips; the foot stacks | same tabs |
| Phone | bottom tab bar with the app's sections (the page reserves its height) | the same tabs at the top, scrolling sideways |

The selected section has the accent-soft background and accent icon. A tab sits in the URL hash
(`#tab=signals`) so a link or reload opens it; `def` names a default other than the first.

Page head: an optional back link, the title, a one-line lead, and actions on the right (a primary
button, a "How to use this page" expander, a few head figures).

## Type

Geist for everything, Noto Sans JP as the fallback for Japanese names. Tabular figures on every
number. Sentence case, no all-caps labels. Nothing below 12 px; text keeps AA contrast.

The base loads no web font: a font CDN sees every visitor's address, and the sandbox blocks it.
Without the fonts, pages use the system fallbacks in `--font`. To use Geist and Noto Sans JP, a
project self-hosts them: the woff2 files (both under the SIL Open Font License; keep its `OFL.txt`
beside them; subset Noto Sans JP, it is several MB) in `design/fonts/`, and a `design/fonts.css`
loaded before `tokens.css` with one `@font-face` per family, for example
`@font-face { font-family: "Geist"; src: url("fonts/Geist-Variable.woff2") format("woff2"); font-weight: 100 900; font-display: swap; }`.

| Role | Token | Pro | Standard | Friendly |
|---|---|---|---|---|
| Page title | `--t-title` / `--lh-title` | 20 / 26, 600 | 20 / 26 | 20 / 28 |
| Panel title, tabs | `--t-block` | 13.5, 600 (tabs 500) | 14 | 14 |
| Body, table cells | `--t-body` / `--lh` | 13.5 / 19 | 14 / 20 | 14 / 21 |
| Labels, meta, table heads | `--t-meta` / `--lh-meta` | 12.5 / 17 | 12.5 / 17 | 12.5 / 18 |
| Floor | `--t-tiny` | 12 | 12 | 12 |
| Key figure | `--t-fig` / `--lh-fig` | 24 / 30, currency sign at 0.62em, muted | 24 / 30 | 24 / 30 |
| Small figure | `--t-fig-s` / `--lh-fig-s` | 18 / 24 | 18 / 24 | 18 / 24 |

Running text keeps a readable line length (`.measure`, 68 characters) inside its own column.

## Space, rows and shape

4 px steps shared by all levels: `--s1` 4 to `--s6` 32.

| Token | Pro | Standard | Friendly | Use |
|---|---|---|---|---|
| `--gap` | 12 | 14 | 16 | between panels |
| `--pad` | 20 | 22 | 24 | content inset |
| `--panel-px` / `--panel-py` | 14 / 12 | 15 / 13 | 18 / 14 | inside a panel |
| `--hd-h` | 40 | 42 | 46 | panel header |
| `--fig-px` / `--fig-py` | 16 / 10 | 16 / 11 | 18 / 12 | figure strip cells |
| `--row` / `--row-dense` / `--th-h` | 32 / 28 / 30 | 36 / 31 / 32 | 38 / 32 / 32 | table rows, dense tables, table heads |
| `--ctl-h` / `--ctl-h-sm` | 30 / 26 | 32 / 27 | 32 / 28 | inputs, buttons, small buttons and chips |
| `--tab-h` / `--nav-h` | 38 / 32 | 40 / 34 | 40 / 36 | page tabs, sidebar items |
| `--r-block` / `--r-ctl` / `--r-feature` | 8 / 6 / 10 | 10 / 7 / 14 | 14 / 10 / 18 | panels, controls, the decision block |
| `--nav-w` / `--rail-w` / `--day-h` | 208 / 56 / 32 | 212 / 56 / 32 | 216 / 60 / 34 | sidebar, rail, the Saku day banner |

The steps between levels are small on purpose: type grows by half a pixel at most, and the room
goes into rows, gaps and radius. Standard's step from Pro is meant to be seen: warm paper canvas,
rows 36 against 32, panel radius 10 against 8, body 14 against 13.5. Friendly rows are taller so
lists show fewer items, which is the point; its elements are not bigger.

## Colour

Status colours mean the same everywhere: green good, amber warning, red bad, a data problem or a
loss (Saku: red only for a loss or a data problem). The accent marks the app (logo, selected nav,
primary button, links, focus, the main chart line) and never a state: a card that needs action gets
an ink edge and an "Action needed" ink label, nav counts are neutral badges, bars are neutral and a
loss shows only in its red figure.

Light themes never use pure white surfaces: Pro and Standard use soft greys (the owner,
2026-11-29: white strains the eyes); Friendly is warm sand. Selected rows blend the accent into the
surface (12%).

Pro neutrals (cool):

| Token | Light | Dark |
|---|---|---|
| canvas | #DADFE5 | #070B14 |
| side (sidebar) | #E1E5EA | #0A101C |
| surface | #E7EAEE | #0D1422 |
| sunken (table heads, wells) | #DEE2E7 | #0A101C |
| line / line-strong | #C9CFD8 / #AEB7C3 | #1C2536 / #2C3850 |
| ink / muted / faint | #0B1526 / #485264 / #4C566A | #E8EDF5 / #9AA5B8 / #8893A9 |
| good (bg) | #0A6B3A (#D3EADC) | #3FCF8E (#0C2A20) |
| warn (bg, edge) | #8A4A00 (#F1E2C2, #D88E1E) | #F5B454 (#2A1F0C, #C98A2C) |
| bad (bg) | #B81C2A (#F1D6D9) | #FF6B7D (#2E1219) |
| slate, series 3, series 4 (chart lines) | #7A8597, #C9741F, #23897D | #8C97AB, #F0A35E, #4FC7B6 |
| feature (decision block) | #0B1526 with #F3F6FA text | #111B2E with an edge line |

Standard neutrals (warm paper: Pro's structure, visibly warmer; status colours as Pro):

| Token | Light | Dark |
|---|---|---|
| canvas | #E0DCD3 | #0E0D0B |
| side / surface | #E7E3DB / #ECE9E2 | #13120F / #191714 |
| sunken / hover | #E3DFD6 / #E2DED5 | #13120F / #211F1B |
| line / line-strong | #D2CCC0 / #B7B0A2 | #2A2723 / #3C3832 |
| ink / muted / faint | #1B1813 / #4D483F / #524D44 | #EFECE6 / #ADA79D / #9D978D |
| slate / slate-2 | #847E73 / #BDB6A9 | #9E988D / #57524A |
| feature | #1B1813 with #F7F4EE text | #1D1B17 with a #36322B edge line |

Friendly neutrals (blush sand and espresso: warm from the neutrals, not from a cream canvas and a
terracotta accent; status colours as Pro; series 4 is indigo so no chart line reads as the hub's
accent):

| Token | Light | Dark |
|---|---|---|
| canvas | #F8EEE8 | #14100E |
| side / surface | #FFF8F4 / #FFFCFA | #1A1512 / #201A17 |
| sunken / hover | #F5EBE5 / #F9F0EB | #1A1512 / #2A221E |
| line / line-strong | #EDE0D8 / #D9C7BD | #342A25 / #4B3D36 |
| ink / muted / faint | #2B1F1B / #66544E / #6E5C55 | #F5ECE7 / #C3B3AB / #AF9F97 |
| slate / slate-2 | #8C7D76 / #CDBDB4 | #A8978E / #5A4B44 |
| series 3, series 4 | #C9741F, #4E63B8 | as Pro, #93A2F0 |
| feature | #2B1F1B with #FBF3EE text | #271F1B with a #3F322C edge line |

Every text pair at every level passes AA (the lowest is 4.56:1, good on the neutral badge in
Friendly light).

App accents (every level), one token set per app in `tokens.css`, chosen by `data-app`. A new app
adds its own set there (`--accent`, `--accent-ink`, `--accent-soft`, `--accent-text`, light and
dark), kept apart from the status colours and at AA contrast:

| App | Light | Dark |
|---|---|---|
| Tora | #6741F5 (links #5530E0) | #9C86FF |
| Saku | #0D6EDD (links #0956B0) | #5AA6FF |
| Hub | #0B5E86 (links #0A5379), a deep petrol blue kept apart from the green "Running" pill | #62B9E3 |

## Blocks

- Figure strip (`C.figs`): the few numbers a page is about, cells divided by hairlines; on the phone
  2 per row (`even` gives a 2x2 grid).
- Panel (`C.panel`): surface, 1 px line, `--r-block`, no shadow; a title row with an "i" tooltip and
  controls on the right. Charts, lists, forms.
- Decision block (`.feature`): the one raised block per page (the Saku decision card, the Tora
  verdict): ink surface in light, an edged navy surface in dark.
- Notice (`.notice`): a strip tinted by status with a 3 px edge: day status, warnings, limited data.
- Fold (`C.fold`): a closed panel with its title and a one-line summary; secondary detail.
- Pills (`C.pill`): a short state next to a thing (good, warn, bad, line, ink).

## Tables and numbers

- Table (`C.table`): a sunken head row, `--row` rows (`--row-dense` for long lists), numbers right
  aligned with tabular figures, units always (¥, $, %, days, pp). Group rows (`tr.grp`) split kinds;
  a group with other columns gets its own head row.
- Long names wrap to two lines (`.clamp2`) with the full name on hover; never cut a number.
- On the phone the main tables become stacked rows (`C.rows`) with labelled values; secondary tables
  scroll inside their box.
- Tora signs amounts with ▲ / ▼ and colours them; Saku signs with + / - and uses red only for losses.
- Unknown stays unknown: "No data" or "Unknown", never 0 and never a guess. Money carries its
  currency. The eye hides every amount (`C.amt`).

## Charts

Inline SVG from the data (`C.line`), redrawn on resize, level and theme change. Main line in the
accent, comparisons in slate and the series colours, dashed for cost or reference, area fill at
`--fill-alpha`. Y labels on the left, 4-5 ticks, horizontal hairlines only. Bands for zones (the buy
zone), dotted lines for ranges, dashed for asks or targets; their labels sit inside the plot, never
over the axis; a chart with a right margin (`right`) puts reference-line labels (`hlines` with `out`)
outside the plot, spaced so they never overlap. A noisy daily series is drawn faint (`opacity`) under
its 7-day average. Hover: a crosshair, dots and a legend row with the date and values. A chart that
fills its panel (`.chart-fill`) takes its height from the layout; charts redraw once the web fonts
have loaded, so a fill chart never keeps a height measured before them.

## Dark mode

Its own navy palette, not an inversion: surfaces one step above the canvas, lines barely visible,
accents and status colours lifted for contrast, chart fills lower. The decision block turns from an
ink surface to an edged one.

## Interaction

Tooltips on "i" buttons and column heads (hover, focus or tap). Expanders are `details`. Tabs move
with the arrow keys; rows that select a thing take Enter or Space. A visible accent focus ring.
Phone tap targets at least 32 px (tabs and period chips 40 px). Reduced motion stops transitions.

Scroll cues (`C.cues`): a tab strip or table that scrolls sideways fades out on the side that holds
more (`.cue-r`, `.cue-l`), and the selected tab scrolls into view. On the phone the page tabs scroll
sideways with this cue; secondary tables scroll inside their box with it.
