# V4-08: print as a deliverable

## Before (A4 PDF, Chromium print emulation, Lisboa / Oporto fixture)
- Trip page: one page, but no map, no hotel dates, notes cut at 50 characters, "Added by you" on every row, the footer Language and Theme selectors printed, only the city on screen printed (the overview printed just the city cards).
- Editor: 2 pages with the navigation bar, the map and every control (`before-editor-1.png`, `before-editor-2.png`).
- Pictures: `V4-08/before-trip-1.png`, `before-editor-*.png`.

## After
One document, `frontend/src/modules/printDoc.ts` + `frontend/src/styles/print-doc.css`, used by the trip page (`trip.html`, owner and public link) and the editor (`trip-edit.html`):
- Built from the trip data, not from the screen: every city and day prints whatever tab or view is on screen; the editor prints what is in the store when printing starts (`beforeprint`, plus the `print` media change for tools that switch the medium without the event).
- Cover block: TPlan logo (the existing `brand/tplan-logo.svg`, one colour), trip name, dates, cities, description, and "Open in TPlan: host/path/trip.html?slug=..." only when the trip is public.
- Per city: dates, hotel with check-in and check-out; per day: long date; rows with a time column, place, optional tag as a word in a hairline box, the full note, "Added by X" only when somebody else added the place, a stored map link as short text (host and start of path).
- Black on white, no backgrounds, ink tokens (`--pd-ink`, `--pd-soft`, `--pd-rule`, font-size tokens), no colour dependence.
- Rows and day headings never split across pages (`break-inside: avoid`, `break-after: avoid`).
- Running header (trip name, TPlan) and "page / pages" through `@page` margin boxes (Chromium 131+); first page has no header. A browser without margin boxes prints the same pages without that line.
- Everything else is hidden in print (`html[data-print-doc] body > *:not(.print-doc)`): navigation, map, buttons, selects, toggles, footer, toasts. Only once the document is built, so a page without it keeps the old print rules.
- Lisboa / Oporto fixture: 1 A4 page on both the trip page and the editor (`after-trip-1.png`, `after-editor-1.png`).
- New strings are `print.*` in the `core` catalog (English and Spanish).

## Assistive technology (item 4)
- The pin hint on the map (`#te-pick-banner`), the undo bar (`#te-snackbar`) and the hint in the plan (`#pick-hint`) are `hidden` + `inert` + `aria-hidden` while inactive (markup in `trip-edit.html`, `setHintShown` in `pages/trip-edit/app.ts`, `syncPick` in `views/cityView.ts`). The saved indicator is untouched.
- Found while testing: the map banner's Cancel left the plan's "Drop a pin" button pressed and its hint (a live region) on screen. It now notifies the view (`te-pick-off`).
- On the production build the hidden hints were already `display: none` at rest; the leak seen there was this stale hint after Cancel plus the lack of `aria-hidden`; I could not reproduce the exact concatenated string at rest (unverified).

## Tests
- `tests/e2e/print.spec.ts` (7 tests, Chromium): no `nav`, visible button, select, input, map or footer in print; key text; full notes; all cities; "Added by" rules; public line only for a public trip; Spanish; black/grey only; `page.pdf()` is 1-2 pages on both pages; hints out of the accessibility tree and the Cancel resync. Fixture: `tests/e2e/fixtures/printTrip.ts`.
- No picture baseline: `visual-baselines.md` allows baselines only from the CI workflow and a fixed set of screens. Left for the owner to decide; the PNGs here are evidence, not baselines.
- `frontend/tests/design-tokens.json` gained the baseline row for `print-doc.css` (font sizes are tokens, 0 literals).

## Not done / unverified
- Real printers, and Safari and Firefox print dialogs (Firefox and Safari ignore `@page` margin boxes in older versions; the content does not depend on them). Only Chromium was exercised.
- Address of a place: the data model has no address field, so only name, time, note and link print.
- Transit legs (flights, trains): printed since V5 under "Getting here" in the city each leg arrives in (name, times, route, booking reference, notes; never the price, which is the owner's budget data). A leg whose arrival city no longer exists prints under "Other transport" after the last city. `frontend/tests/print-doc-transits.test.ts`. Not verified: a real printer, and the public trip page only shows legs when the API returns them for that viewer.
- The "short URL" is the real public address (no shortener exists); the slug is a UUID, so the line is long but wraps.
- The logo prints with an empty `alt` (decorative; the title carries the name). It is loaded when the page mounts so it is ready at print time; offline it relies on the service worker precache.
- Unrelated failures in `npm run test:run` that exist without this change: `build-toolchain`, `workflows` (qa-continuous-audit.yml unpinned actions, workflow count).
- No bundle ceiling change; `core` catalog grew by 9 short strings.
