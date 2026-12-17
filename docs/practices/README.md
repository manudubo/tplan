# Repo best practices

Binding rules for this repo, one file per topic. They are **mandatory reading** before a change in the
area they cover, for every contributor, human or AI (Claude, Codex, Gemini, Copilot, Cursor, any other).
`AGENTS.md` is the tool-neutral entry point and points here; `CLAUDE.md`, `GEMINI.md` and
`.github/copilot-instructions.md` defer to it. Reviewers check changes against this folder.

## Index

| Topic | Rule in one line | File |
|---|---|---|
| Keycloak themes and flows | Non-trivial change: clone as `-vN`, edit the clone, repoint; rollback = repoint back | [keycloak-theme-flow-versioning.md](keycloak-theme-flow-versioning.md) |
| Engineering process | Small focused CLs, WHY in the description, self-review, must-fix / suggestion / nit | [engineering-process.md](engineering-process.md) |
| UI | Square corners, no emojis, state never by glyph or colour alone; guarded by tests | [ui-standards.md](ui-standards.md) |
| Controls | One control height token (`--jp-control-h`), one shape language: text links, borderless icon buttons, one filled primary, one outlined secondary, selects with a CSS chevron | [controls.md](controls.md) |
| UI layout review | Twelve rules from the visual bugs (v2 redesign, then the Manage sheet): text in a button starts on one edge, one dialog rhythm, one height per row; one container and edge set, nothing sticky over content, z-index tokens, uniform controls and select arrows, no device words on desktop, never change `public/` content under the same name, look at 390/768/1280/1920 shots, fixtures independent of today; guarded by `ui-layout-lint` | [ui-layout-review.md](ui-layout-review.md) |
| Dialogs and sheets | One frame (the Sheet): 520 px card or window-wide bottom sheet, one inset, 44 px close on the title, end-aligned footer, 16 px copy; two-line buttons are stretched columns; guarded by `ui-layout-lint` DIALOG and MULTILINE | [dialogs.md](dialogs.md) |
| Styleguide and visual baselines | One dev-only page shows every control with the real components (checked at four widths, both themes, es, axe); picture baselines are made only on the CI runner by a manual workflow, never committed from a laptop | [visual-baselines.md](visual-baselines.md) |
| UX review in CI | Each pull request that touches the UI gets screenshots of the touched views (390/768/1280/1920, light and dark), axe and a baseline comparison, reported in one comment that never blocks; GitHub-hosted only, on by default (`UX_REVIEW_ENABLED=false` turns it off); written, not yet run | [ux-review-ci.md](ux-review-ci.md) |
| Web Vitals budgets | Every view of the visual baselines has a lab budget per metric (LCP, CLS, TBT, INP proxy, KB) with its reason in Spanish, measured on a 390 px throttled phone on the mocked stack; CI fails only past budget plus margin, warns otherwise; GitHub-hosted only, on by default (`WEB_VITALS_ENABLED=false` turns it off), not required; written, not yet run | [web-vitals-budgets.md](web-vitals-budgets.md) |
| Fluidity | Handle every View Transition promise (`runViewTransition`), never wait in silence, abort stale requests, motion tokens behind `prefers-reduced-motion`, offline says what works; guarded by `view-transition-rejections` | [fluidity.md](fluidity.md) |
| Desktop lens | Five questions answered in the PR for every feature or UI change at 1280 and 1920 px (eighth lens, next to the mobile one) | [desktop-lens.md](desktop-lens.md) |
| Phone actions | First list row visible at 390x844; secondary actions behind one More sheet; nothing floats over content; every box 44 px with the paint unchanged; generated cover when there is no photo | [phone-actions.md](phone-actions.md) |
| See it before shipping | Look at the real output and do the gesture (copy, tap, type); a guess about a third party never beats the visible design; nothing the reader does not need; say what was not seen | [see-it-before-shipping.md](see-it-before-shipping.md) |
| New-user walkthrough | Walk each flow as a first-time user on a phone with a fresh account; answer the one-thing, say-it-once, defaults, waiting, icon-only, out-of-place and tap-count questions in writing; no waiting for a person | [new-user-walkthrough.md](new-user-walkthrough.md) |
| Mobile lens | Seven questions answered in the PR for every feature or UI change (thumb zone, states, reflow, nothing repeated on screen, coverage row) | [mobile-lens.md](mobile-lens.md) |

The repo skill `.claude/skills/ui-review/SKILL.md` (tracked; the one copy) runs the UI review procedure step by step.

## Adding a practice

1. One topic per file, `kebab-case.md`, in this folder.
2. Structure: **Why**, **Rule**, **Procedure** (if any), **Review checklist**. Short and imperative.
3. Add a row to the index above in the same commit.
4. If a test or CI check already enforces it, name it in the file.
5. Changing or dropping a practice needs the owner's explicit decision; state it in the commit body.

Design decisions and research (the "why we chose X" history) stay in `docs/design/`. This folder holds
only standing rules.
