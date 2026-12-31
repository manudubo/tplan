# 07 - Roadmap v5 (replaces `.planning/ROADMAP.md`, which stops at v4.2)

Written 2026-12-11 from the v4 work notes (00 to 06, V4-xx), the owner's brief (simple, modern, intuitive,
fluid, intelligent; free or open-source options; quality first; a generic planner for any place) and the
state of `main` after PR #215. Items marked "not re-verified" were read from the documents, not measured again.

## Done since the last roadmap

| Area | Where |
|---|---|
| UX v4: optimistic create, compact account chrome, language and theme in Account, offline copy, collab, planner, print | V4-01 to V4-10 |
| Generic destination clock and budget currency (any country) | V5-A |
| Generic tile provider and resilience (OSM policy, OpenFreeMap-ready, SW never caches tiles) | 06 |
| Generic package names, User-Agent, SW message name, SW cache prefix `tplan-` (legacy `japan-trip-` retired on activate) | 05 sections 1 and 2 (row 11) |
| Main reunited with the working branch; CI green on self-hosted runners | PR #215 |

## State on 2026-12-31 (checked on branch `claude/main-verde-roadmap`, report `docs/audits/2026-12-31-estado-agente.md`)

| Item | State |
|---|---|
| Repo rename `PruebaMapJapan` to `tplan` | Done: the repository is `manudubo/tplan`. The old name is left only in historical docs, the archive patch, a comment of migration 0000, the V4-09 measure script and the guard test `repo-rename-refs.test.ts` |
| Command palette (Cmd/Ctrl+K) | In `main` (squash of #220, `5856386a`) |
| Print: transit legs | In `main` (squash of #219, `de086b39`) |
| F2, the editor draft survives re-login | Verified on a local real stack: `real-stack-sessions.spec.ts` test 7 (FP-01) passes |
| F8, stop sharing and revoke | Verified on a local real stack: `real-stack-trips.spec.ts` test 2 passes. What the product does: unticking "public" and ticking it again gives a **new** slug and the old one stays a 404 (ID-D06); "Stop sharing..." makes the trip private and rotates the slug in one call. An earlier version of this page said that pausing keeps the slug; it does not |
| Print: place address field | Not started (needs migration 0044 and a data-model field) |
| Per-row actions menu, motion beyond `@view-transition` | Not started |

The rename leftovers in item 1 below are still not safe to do alone: plan G needs no open UI branches (10 PRs were open on
2026-12-31), plan C goes with plan A or B (owner's decision), row 8 (local database `japan_trip`) breaks local volumes, and row 11
(`LEGACY_CACHE_PREFIX`) waits for two releases.

## Next, in order

1. **Rename leftovers that are safe to do alone** (05, section 2): plan G (`jp-` to `tp-` class and token prefix) on a quiet `main`
   after the repo rename merges; plan C (Terraform `moved` blocks) only together with plan A or B.
2. **Map with identity** (V4-09): the vector prototype (MapLibre + OpenFreeMap) costs about 445 kB lazily, 3.2 times the whole
   raster city page; decide with the owner whether that is worth it before building more. Raster tiles stay the default.
3. **Print gaps** (V4-08 "Not done"): a place address field (needs a data-model field and a migration), a printer pass on Safari
   and Firefox. Transit legs are done (#219).
4. **Product follow-ups** (checked against `.planning/REQUIREMENTS.md` and the code on 2026-12-11):
   - F1, re-signup after the Keycloak account was deleted: the app answers `409 email_conflict` with an honest message and the dashboard
     says who can help (`backend/src/middleware/errors.ts`, `frontend/src/pages/dashboard.ts`, `account-f1.test.ts`). What is left is the
     **owner's decision**: who resolves it and with what proof (an automatic re-link would be an account-takeover risk).
   - F2, the editor draft survives re-login (`pages/trip-edit/draft.ts`) and F8, a re-shared trip gets a new slug and
     `share/revoke` rotates it: done, and verified on a local real stack on 2026-12-31 (see the state table above). Not checked on
     production.
5. **Per-row actions in a menu** and **motion beyond the basic `@view-transition`** (00, "not done" list).
6. **Positioning decision**: planner for any place vs Japan specialist. The brief says generic; the landing copy and demo already
   follow it. Keep the full Japan 2026 demo (owner's decision).

## Needs the owner (cannot be done from here)

- Real-device validation on iOS Safari, an installed PWA and the keyboard (`DEVICE-CHECKLIST.md`). The owner validated OTP autofill,
  phone fluidity, print, Firefox and WebKit on 2026-12-08; the checklist has more.
- The rename steps above.
- Archived by the owner on 2026-12-09, not to be pursued: off-site backup with rclone, healthchecks.io uptime alert.

## Rules for every item

Quality before breadth; no emojis, square corners; free or open-source services only; every change with a test that fails
without it; bundle budget raises need a written reason; check the real thing (preview, screenshots, layout lint) before
calling a UI change done.
