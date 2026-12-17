# Design tokens

Shared vocabulary for the UI restyle. Tokens live in the `:root` block of `frontend/src/styles/main.css`,
next to the colour tokens, all with the `--jp-` prefix. Changing a token value is a visual change; adding a
token is not.

## Scale in use

| Group | Tokens | Values |
|-------|--------|--------|
| Type | `--jp-text-xs / sm / base / md / lg / xl / 2xl / 3xl` | 12 / 13 / 14 / 16 / 18 / 20 / 24 / 32 px |
| Display type | `--jp-font-display`, `--jp-text-display` | Instrument Serif (regular only) then Georgia, serif; `clamp(44px, 9vw, 88px)`. Big headings only, never body text |
| Numerals | `.jp-tabular` | `font-variant-numeric: tabular-nums` for times, prices and counters |
| Layers | `--jp-z-popover / nav / overlay / toast / skip` | 1000 / 1500 / 2000 / 3000 / 9999 |
| Focus | `--jp-focus-ring`, `--jp-focus-offset` | `2px solid var(--jp-accent)`, 2px |
| Motion | `--jp-dur-fast / dur`, `--jp-ease` | 120 ms / 200 ms, `cubic-bezier(.2, 0, 0, 1)` |
| Space | `--jp-space-1 / 2 / 3 / 4 / 6 / 7` | 4 / 8 / 12 / 16 / 24 / 32 px |
| Targets | `--jp-target-min`, `--jp-target` | 24 px (WCAG 2.5.8 floor), 44 px (repo target) |
| Safe area | `--jp-safe-top / right / bottom / left` | `env(safe-area-inset-*, 0px)`; non-zero only with `viewport-fit=cover` |
| Shared runtime | `--jp-kb`, `--jp-bottomnav-h` | `0px` at `:root`; `viewportKeyboard` and `BottomNav` set them. Always read with a fallback: `var(--jp-kb, 0px)` |
| Text colours | `--jp-success-text`, `--jp-info-text`, `--jp-directions-icon` | AA on their tint (4.5:1) and 3:1 for the icon, light and dark (`ui-contrast-tokens`) |
| Fill pairs | `--jp-<role>-solid` / `--jp-<role>-fill` (and `-hover`) with `--jp-on-<role>` | every fill has its ink in both themes, >= 4.5:1, and rules use them together (`ui-fill-pairs`) |
| Scheme | `color-scheme` | `light` at `:root`, `dark` on `[data-theme="dark"]` (native pickers, selects, scrollbars) |

Layers sit above Leaflet's own panes (400) and controls. `--jp-z-nav` is the sticky site nav: above Leaflet's controls (1000) so the open search results are not painted over by the map, below dialogs (`--jp-z-overlay`).
`--jp-z-popover` is also used by the hotel button and the tile notice, which float over the map.

## Page heading sizes (defined, core.css)

Page headings use the display face, which has a single weight (400) and a smaller x-height than Inter, so they sit a touch above the Inter text scale: `--jp-h1-lg` (3xl x 1.2, page header), `--jp-h1-md` (2xl x 1.25, phones) and `--jp-h1-sm` (xl x 1.25, landscape phones). Defined as tokens because the design-tokens ratchet allows no new `font-size` literals.

## Planned scales (not defined yet)

The shared stylesheet has a gzip budget (`frontend/build/bundle-budget.json`) and an unused custom property
still costs bytes, so these are added in the change that first uses them, with exactly these values:

- Spacing `--jp-space-5` (20 px), `--jp-space-8` (40 px) and larger steps (48 / 64 / 96 px): the rest of the scale is defined above.
- Fluid `--jp-text-4xl: clamp(36px, 6vw, 48px)` for page headings (left out of the foundation: it was unused and the shared CSS is at its budget).
- Target `--jp-target-lg` 48 px (bottom bar actions).
- Motion `--jp-dur-slow` 320ms (the other three motion tokens are defined, see above). The blanket
  `prefers-reduced-motion` rule in `main.css` forces `transition-duration` and `animation-duration` to 0.01ms
  with `!important`; motion rules also sit inside `@media (prefers-reduced-motion: no-preference)`, animate only
  `opacity` and `translate`/`transform`, and use `modules/motion.ts` for View Transitions.
- `--jp-measure: 68ch` for reading width.
- Layers `--jp-z-sticky` 10, `--jp-z-map-controls` 400.

## Editorial Minimal palette (core.css, 2026-11)

Warm paper neutrals and one brand accent. Radius stays 0 and the 8 marker colours (and their `-fg` pairs) are untouched.
`config/design-tokens.json` holds the same values for the IdP (`node scripts/gen-idp-tokens.mjs --write`).

| Token | Light | Dark | Contrast (light / dark) |
|---|---|---|---|
| `--jp-bg` | `#f6f3ee` | `#121214` | page background |
| `--jp-surface`, `-raised`, `-subtle` | `#fffdf9` | `#1a1a1e`, raised `#232328` | cards and panels |
| `--jp-text` | `#14110f` | `#f3f0ea` | 17.0 on bg / 16.5 |
| `--jp-text-secondary` | `#4f4a44` | `#b3ada4` | 7.9 / 8.4 |
| `--jp-text-tertiary` | `#675f57` | `#a39d94` | 5.7 / 5.8 on raised |
| `--jp-accent`, `--jp-accent-text` | `#234a8f` | `#8fabe8`, text `#a9bdf0` | 7.8 on bg / 8.2 |
| `--jp-accent-solid` (white text) | `#234a8f` | `#2f5bb0` | 8.6 / 6.5 |
| `--jp-accent-solid-hover` | `#1b3b75` | `#2a53a3` | 10.9 / 7.3 with white |
| `--jp-on-accent` | `#ffffff` | `#ffffff` | ink on `--jp-accent-solid` and its hover; never on `--jp-accent` (2.29:1 in dark) |
| `--jp-success-fill` / `--jp-on-success` | `#1e7a34` / `#ffffff` | `#30d158` / `#1d1d1f` | 5.4 / 8.3; done check and progress bars. `--jp-success` (`#34c759`) is decoration beside text only |
| `--jp-accent-hover` | `#2c5aa8` | `#a9bdf0` | link and outline hover |
| `--jp-accent-subtle`, `--jp-accent-border` | 8 % / 20 % of the accent | 15 % of `#8fabe8`; border = same mix as light | tints |
| Borders | ink at 8 % and 14 % | white at 8 % and 12 % | decorative |

Danger (`#c70013`, 5.5 on bg), success text and hotel/optional text keep their values and still pass on the warm background.

Inside one trip card, the trip page header or the editor bar, the accent family above can be replaced by colours taken from the
trip's cover photo, computed to the same AA pairs (opt-in `VITE_FEATURE_COVER_THEME`, off by default; `docs/design/COVER-THEME.md`).
Danger, success and warning never change there.

### Decision record: indigo, not vermilion
- Vermilion/red is how this app says "danger" (`--jp-danger`, delete, errors). A red brand colour would make a primary button and a
  destructive one look alike, and state must never rely on colour alone.
- Indigo (`#234a8f`) is far from every marker hue (red, orange, yellow, green, cyan, blue `#0071ed`, purple, pink) in lightness: it is
  darker than all of them, so route lines and links do not blur with markers, yet it reads as blue ink on warm paper.
- Keeps contrast cheap: solid accent with white text is 8.6:1 in light; in dark the deep `#2f5bb0` fill carries white at 6.5:1 and
  the light `#8fabe8` is used for text and outlines.
- Dark mode is near-black `#121214`, not pure `#000`: less halation with the warm ink text and room for a lighter surface step.

### Display face
Instrument Serif regular (SIL OFL 1.1), self-hosted in `src/assets/fonts/instrument-serif/` (latin only, 21 KB, `font-display: swap`),
obtained from the devDependency `@fontsource/instrument-serif` (copied, not imported at runtime). Because the shared stylesheet is at
its gzip budget the foundation ships no latin-ext face (a macron such as O-macron falls back to Georgia) and no size-adjust fallback
face; use it for short, large headings only so a swap cannot move much. Add either back with a budget decision.

## Marker colours and their foregrounds (defined, core.css)

Owner decision: the markers keep the Apple system palette and ink `#1d1d1f` number colour, whatever the page skin. The hues are
kept; each marker gets a fixed foreground (`--jp-marker-N-fg`, the same in light and dark because the fills do not
change with the theme), picked as the one of ink or white that reaches 4.5:1. Two fills were too light for white
(4.0-4.1:1) and too dark for ink, so they were darkened in the same hue, by the minimum that reaches 4.5:1.
`modules/markerColors.ts` maps a stored day colour to its token pair; a custom colour keeps its fill and gets ink or white.
Guarded by `frontend/tests/ui-marker-contrast.test.ts` (4.5:1 for every pair, 3:1 for the non-text glyphs).

| Marker | Fill before | Fill after | Number before | Number after | Ratio before -> after |
|---|---|---|---|---|---|
| 1 | `#ff3b30` | `#ff3b30` | white | ink `#1d1d1f` | 3.55 -> 4.74 |
| 2 | `#ff9500` | `#ff9500` | white | ink | 2.20 -> 7.65 |
| 3 | `#ffcc00` | `#ffcc00` | white | ink | 1.51 -> 11.13 |
| 4 | `#34c759` | `#34c759` | white | ink | 2.22 -> 7.58 |
| 5 | `#5ac8fa` | `#5ac8fa` | white | ink | 1.90 -> 8.88 |
| 6 | `#007aff` | **`#0071ed`** | white | white | 4.02 -> 4.58 |
| 7 (and optional) | `#af52de` | **`#a946dc`** | white | white | 4.13 -> 4.57 |
| 8 | `#ff2d55` | `#ff2d55` | white | ink | 3.65 -> 4.62 |

Other pairs introduced with it: `--jp-hotel-fg` `#1d1d1f` on the orange hotel "H" (2.20 -> 7.65); `--jp-hotel-text` `#a85a00`
(light, 5.09 on white; dark keeps `--jp-hotel`) for the hotel button glyph (was `#ff9500`, 2.2:1); `--jp-optional-text`
`#9b3fc8` (light) / `#c47ae8` (dark) for the optional label and the dashed day button (was 4.13:1);
`--jp-directions-icon` `#248a3d` -> `#1e7a34` (4.40 -> 5.40 on white; dark `#30d158`) with `--jp-directions-fg`
(white light, ink dark) for the hover state. Numbers stay the identity of a marker (label inside, not colour alone).

Not changed here, for the editor owner (`trip-edit*.css`, `trip-view.css`, `dashboard.css`): their markers already take
the colours from the same JS helper, so they follow; their `color: var(--jp-white)` fallbacks only show before the JS runs.

## Mobile rules (main.css, guarded by tests)

- Every visual `:hover` sits in `@media (hover: hover)` so a tap leaves no stuck hover (`ui-hover-gating`; focus styles are not gated).
- No `font-size` literal below 12 px: use `--jp-text-xs`.
- A `dvh` height keeps a `vh` line before it as fallback; modals and overlays use `overscroll-behavior: contain`.
- View Transitions: `site-nav` (`travel-nav`) and `site-map` (`#map`) are named only under `prefers-reduced-motion: no-preference`
  and not while `html.ai-vt` is set (the AI dialog's in-page transition).

## Rules

1. Use a token when the value equals one; do not invent near values (13px vs 14px) or new layers.
2. Odd sizes (10, 11, 15, 22 px ...) stay literals until the restyle decides; do not add more.
3. Do not rename or move the colour tokens or their blocks: `frontend/tests/css-tokens.test.ts` parses them.
4. Square corners and no emoji still apply (`ui-square-corners`, `ui-no-emoji`).
5. Name properties in `transition`, never `transition: all`.
6. `trip-edit.css` is swapped separately.

## Ratchets

`frontend/tests/design-tokens.test.ts` counts, per stylesheet in `src/styles/`, the distinct `font-size`
literals, the distinct `z-index` literals and the `transition: all` occurrences (a value that is only
`var(...)` does not count). The limits are stored in `frontend/tests/design-tokens.json` and can only go down:
a higher count fails the test. After removing literals, lower the stored numbers with

```bash
cd frontend && UPDATE_DESIGN_TOKENS=1 npx vitest run tests/design-tokens.test.ts
```

(it never raises a number; `force` is for a new stylesheet). `CHECK_DESIGN_TOKENS_STRICT=1` also fails when a
count is below its stored limit.
