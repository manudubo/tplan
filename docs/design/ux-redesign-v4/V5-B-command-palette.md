# V5-B: command palette (Ctrl/Cmd+K)

## What

On the account pages (dashboard, trip, editor, profile) Ctrl/Cmd+K opens a modal palette: a text field and a filtered list of
navigation and light commands. It is also one click away through a labelled **Commands** button in the top bar.

Commands (no data changes, no sign-out):

| Command | Does |
|---|---|
| Go to My trips | opens the dashboard |
| New trip | on the dashboard clicks the existing New Trip button; elsewhere opens `dashboard.html?new=1`, which opens the same create form once and drops the flag |
| Profile and account | opens the profile page |
| Theme: Light / Dark / System | `setThemePreference` (modules/theme.ts); the current one says "Current" |
| Language: English / Espanol | `setLocale` + reload, like the footer selector; left out when the build has no Spanish |
| Trip overview, Go to {stop} | only on a trip page whose data is loaded: `tripDetail` hands its stops to the palette (`setTripPaletteContext`) and clears them on teardown |
| Search places and notes for "{q}" | the only row when nothing matches: hands `q` to the top bar's search field |

Matching (`modules/commandPalette/rank.ts`): case and accents ignored; every typed word must match; a label start beats a label
word start beats inside the label beats an alias; ties keep the declared order. Aliases live in the catalog (`palette.kw.*`,
in both languages), so "dashboard", "panel" or "oscuro" find the right row.

## The rule for the shortcut

The palette replaces "focus the search field" **only on the account pages**: that is where there is somewhere to go. On the
landing and the demo city pages (and anywhere else) Ctrl/Cmd+K still focuses the search field, and no palette code is loaded or
imported there. Least surprise: nothing changes for a visitor who never signs in; a signed-in person finds search one row
down in the palette (the last-resort command) and in the top bar. If the palette chunk cannot be fetched (offline, first
load), the shortcut falls back to the search field.

## Why lazy, and what it costs

`modules/commandPalette/launcher.ts` is the only up-front part and only the four account pages import it (the shortcut, the
button, the slot for a trip's stops). `palette.ts`, `palette.css` and the `palette` text area are dynamic imports, fetched on
the first shortcut or click. The button is added by the launcher into the top bar's shadow tree (the bar tells it when it
renders again: a one-line `nav-render` event), so the shared bar code carries nothing for it.

Measured with the CI build env (`VITE_SPANISH_UI=true`, `build/bundleBudget.ts`), gzip bytes, same tree before and after:

| Page up-front JS | Before | After | Change |
|---|---:|---:|---:|
| index.html and the 8 city pages | 64407 / 64065 | 64713 / 64368 | +306 / +303 (two shared strings, one event) |
| dashboard.html | 78048 | 79829 | +1781 |
| trip.html | 112727 | 114487 | +1760 |
| profile.html | 64235 | 65933 | +1698 |
| trip-edit.html | 185396 | 187099 | +1703 |
| recover, privacy, account-deleted | 58015 / 48425 / 45390 | +338 / +323 / +323 | shared strings and event only |
| total JS (all chunks) | 473141 | 478511 | +5370 |
| total CSS | 53493 | 53991 | +498 |

The lazy chunks: palette JS 2.7 KB, palette text 0.6 KB, palette CSS 0.5 KB (the Sheet and its CSS are already a lazy chunk the
create form shares). The launcher itself is about 1.4 KB gzip. **Ceilings raised** (`build/bundle-budget.json`, reason written
in its note): dashboard.html 79605 to 81426, profile.html 65520 to 67252, trip-edit.html 185760 to 190841
(ceil(measured * 1.02)). Not approved by the owner yet. The landing and the city pages stay inside their old ceilings.

## Accessibility decisions

- Built on the Sheet (`openSheet`): a native `<dialog>` with `showModal`, the page behind inert, a focus trap (the Sheet's
  own; without `<dialog>` it falls back to `modules/modalFocus.ts`), Escape closes, focus returns to the opener, the title
  names the dialog (`aria-labelledby`), the 44 px close button, the phone bottom sheet that rises above the keyboard.
- ARIA 1.2 combobox with a listbox popup: the field has `role="combobox"`, `aria-expanded="true"`, `aria-controls`,
  `aria-autocomplete="list"`, `aria-activedescendant` (the highlighted row); rows are `role="option"` with `aria-selected`.
  Focus never leaves the field, so typing keeps working while arrows move the highlight.
- Keys: Down/Up move and wrap, Enter runs (not while an IME composition is open), Escape closes, Ctrl/Cmd+K again closes.
  Home/End stay with the caret in the field.
- A polite live region says "N commands available" as the list changes; a visually hidden help line (`aria-describedby`)
  explains the keys.
- The highlight is a tint and a start-edge bar, never colour alone; "Current" is a word.
- Touch: rows are 44 px (`--jp-control-h`), run on tap; pressing a row does not take the focus from the field
  (`mousedown` default prevented), so the keyboard does not flicker.
- Dark mode and the square corners come from the tokens; `palette.css` uses no raw font size or z-index (the design-token
  ratchet has a zero baseline for it). No motion of its own: the Sheet's own entry animation already respects
  `prefers-reduced-motion`, and the list scrolls the highlighted row with `block: nearest` (no smooth scrolling).
- Added to `tests/e2e/fixtures/layoutDialogs.ts` (`DIALOGS`), so `ui-layout-lint` measures it at 390, 768, 1280 and 1920 px in
  light and dark.

## Tests

- Vitest: `tests/command-palette-rank.test.ts` (matching, ranking, arrow rule, the command list, the search fallback, Spanish),
  `tests/command-palette-ui.test.ts` (dialog, ARIA wiring, keyboard, click, focus return), `tests/command-palette-launcher.test.ts`
  (where it is on, the shortcut order against the search bar, the button, close on the shortcut).
- Playwright: `tests/e2e/command-palette.spec.ts` (Ctrl+K, filter, arrows and Enter, Escape and focus, aria attributes,
  Spanish, the trip stops, the demo pages unchanged, 375 px).

## What is left

- **Phones have no button.** The top bar is a brand strip there and the bottom bar has four slots (Home, My Trips, Search,
  Account); a touch-only visitor has no way to open the palette until the owner decides where a fifth entry goes (a More item,
  or an entry inside the search sheet). The palette itself works on touch once open.
- Jumping to a **day** of the open trip is not offered (stops only); days need the city view's data.
- No recent-commands memory, no ranking by use, no commands that change data (by design).
- The bundle ceiling raise above needs the owner's approval.
