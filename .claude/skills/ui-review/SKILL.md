---
name: ui-review
description: Review a UI change visually and geometrically before calling it done. Use after editing CSS, components or HTML pages, or when asked to check, polish or review the UI. Builds the app, screenshots the real pages at 390/768/1280/1920 px in light and dark, runs the layout lint, and applies the project checklist.
---

<!--
Single source: this file is tracked (`.gitignore` keeps the rest of `.claude/` ignored) and Claude Code loads it as a
project skill. Other tools: read it as a checklist (pointers in AGENTS.md and docs/practices/README.md).
-->

# UI review

Read first: `docs/practices/ui-layout-review.md` (twelve rules), `docs/practices/controls.md`, `docs/practices/ui-standards.md`,
`docs/practices/mobile-lens.md` and `docs/practices/desktop-lens.md`. Numbers first, pictures second, your own eyes last: a model
reads gross defects (overlap, clipping, missing content) well and 1 to 3 px differences poorly, so the lint comes before the looking.

## Steps
1. **Build the real thing.** From `frontend/`: `npm run typecheck`, then
   `VITE_SPANISH_UI=true VITE_API_URL=http://localhost:8787/api VITE_KEYCLOAK_URL=http://localhost:8080 VITE_KEYCLOAK_REALM=japan-trip VITE_KEYCLOAK_CLIENT_ID=japan-trip-frontend npx vite build`.
   Never review a stale `dist/`. A build without `VITE_SPANISH_UI=true` skips the Spanish copy checks.
2. **Serve it.** `npx vite preview --port 5173 --strictPort` (from `frontend/`; Playwright's default base URL is
   `http://localhost:5173/tplan/`; use another port with a local config that sets `baseURL`). Start it in the same shell
   command as the tests, or with `setsid nohup`: background servers die between commands.
3. **Run the lint.** `cd tests && SKIP_REAL_AUTH=1 npx playwright test ui-layout-lint controls-consistency trip-page-edges --project=chromium`
   (needs `npm ci` in `tests/`; axe is not needed). About 15 s. It loads landing, dashboard (a banner trip and card trips), trip page
   city view, profile and editor at 390, 768, 1280 and 1920 px, light and dark. Every failure names its check (EDGES, OCCLUDED,
   GAP, ANCHOR, CONTROLS, SELECT, OVERFLOW, CLIPPED, COPY), the selectors and the width. Fix the page, never the check or the
   allow-list, unless the word is truly phone-only (then `tests/e2e/fixtures/deviceWordAllowlist.ts` with a reason).
3b. **Run the styleguide.** If the change touches a control, the dialog shell, a card, a banner or a state, look at the one page that
   shows them all: build with `VITE_STYLEGUIDE=1` added to the build env of step 1, serve it and open `dev/styleguide.html`
   (`http://localhost:5173/tplan/dev/styleguide.html`), then `cd tests && SKIP_REAL_AUTH=1 npx playwright test styleguide --project=chromium`
   (layout lint, own control checks and, with `npm i --no-save axe-core@4.12.1`, axe; 390/768/1280/1920, light and dark, Spanish).
   A new control kind or state is added to `frontend/dev/styleguide.ts` and to `EXPECTED` in the spec. Rules: `docs/practices/visual-baselines.md`.
4. **Take the pictures.** `cd tests && UI_SHOTS_DIR=/tmp/ui-shots SKIP_REAL_AUTH=1 npx playwright test ui-review-shots --project=chromium`
   writes `<page>__<width>__<theme>__<top|mid|bottom>.png` for every page (120 files). For a page the change touches that is not
   in `tests/e2e/fixtures/layoutPages.ts`, add it there (mocks only) so lint and pictures cover it from then on.
   Picture baselines (`tests/e2e/visual.spec.ts`) exist only when the owner committed them from the manual workflow **Visual baselines**
   (mode update, artifact, commit under `tests/e2e/visual.spec.ts-snapshots/`); never generate or commit them on this machine. If a change is meant to
   alter a picture, say which baselines need refreshing and why; the compare mode of the workflow produces the diff report.
5. **Look at every picture** (Read tool), one width at a time, light then dark, top, mid and bottom. For each write down what is on
   screen, then the defects. Do not summarise across widths. For a change, take the same shots from the base branch for a
   before and after.
6. **Checklist per picture.**
   - Anything painted over something else (map, sticky bars, sheets, toasts), cut off, or hidden under a bar?
   - Controls in one row: same height, same border treatment, same centre line; arrows and icons have room.
   - One container and gutter: every section on the same left and right edge; cards the same width.
   - Copy: no phone words at 1024+; Spanish fits; no emoji; square corners; tokens only; state not by colour alone.
   - Dark: contrast, borders visible, images not washed out. The hero and every image identical at a given width in a fresh
     context and after a second load.
   - Mobile lens (thumb zone, 44 px targets, nothing repeated) at 390; desktop lens (two panes keep a gap, bars opaque) at 1280 and 1920.
7. **Report.** must-fix / suggestion / nit, each with page, width, theme and picture path. Attach before and after shots at the four
   widths to the PR (`docs/practices/engineering-process.md`, visual verification). If you cannot see the page, say so; do not
   write "looks fine".

## Lessons that cost the owner a review round (do not repeat)
- **Dates in fixtures.** A fixture dated relative to today turns a trip into the in-progress banner instead of a card (and
  absolute dates age into "past"). Assert the precondition (banner visible AND the card count) before checking anything, as
  `layoutPages.ts` does.
- **Focus hides the Plan/Map switch.** While an input has focus the switch hides (the on-screen keyboard rule), so a spec or a
  screenshot taken after typing shows a different screen: blur the field first.
- **`frontend/public/` cache rule.** Never replace the content of a file under the same name (HTTP cache of one day plus the
  service worker precache): rename it, update the references, `npm run lock:public`. `frontend/tests/public-assets-lock.test.ts` fails otherwise.
- **A sticky element's travel is bounded by its containing block, not its grid area.** Rows after the grid in the same container
  can be reached by a sticky map: opaque background and `--jp-z-raised` on them.
- **Signed in, up to 640 px, `travel-nav` is hidden on purpose (phone shell, bottom bar instead)**: wait for it `attached`, not `visible`, and measure the bar only above 640 px.
