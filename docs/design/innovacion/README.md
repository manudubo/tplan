# Programa de innovación: fichas

Auditoría 2026-12-12 (anexos 01, 02, 04, 09 y 13 de `docs/audits/2026-12-12-auditoria-completa/`). Una ficha
corta por experimento: hipótesis, primer experimento, métrica, riesgo y dependencias. Donde ya había un diseño en
`docs/design/`, la ficha lo enlaza y no lo repite.

Continúa en [../roadmap/](../roadmap/README.md) (ronda 3: fichas de roadmap y experimentos detrás de flags).

Estados: **ya hecho** (está en el repo; la ficha dice dónde), **prueba local** (código o test en el repo que no
cambia nada desplegado) y **solo ficha** (nada implementado).

| Experimento | Ficha | Estado | Código |
|---|---|---|---|
| View Transitions entre documentos | [view-transitions.md](view-transitions.md) | ya hecho + `rel=expect` detrás de flag (apagado) | `frontend/src/styles/core.css`, `frontend/src/modules/motion.ts`, `frontend/build/viewTransitionExpect.ts` |
| Speculation Rules | [speculation-rules.md](speculation-rules.md) | ya hecho (prefetch); prerender sólo ficha | `frontend/build/speculationRules.ts` |
| Modo viaje (vista Hoy) | [modo-viaje.md](modo-viaje.md) | ya hecho (WP-09); distancia en vivo sólo ficha | `frontend/src/modules/todayNowCard.ts` |
| Passkeys con la Signal API | [passkeys-signal.md](passkeys-signal.md) | solo ficha (`signalUnknownCredential` ya hecho) | `keycloak/themes/japan-trip-v5/login/resources/js/passkey-signal.js` |
| Step-up con ACR/LoA | [step-up-acr.md](step-up-acr.md) | solo ficha (diseño en `STEPUP-AND-CLIENT-SET.md`) | - |
| DPoP | [dpop.md](dpop.md) | solo ficha (decisión en `DPOP-AND-RECOVERY-SCOPE.md`) | - |
| PAR | [par.md](par.md) | solo ficha | - |
| Token Exchange | [token-exchange.md](token-exchange.md) | solo ficha | - |
| RLS en Postgres | [rls.md](rls.md) | prueba local (una tabla) | `backend/src/db/experiments/` |
| PostGIS y pgvector | [postgis-pgvector.md](postgis-pgvector.md) | solo ficha | - |
| Event sourcing liviano | [event-sourcing.md](event-sourcing.md) | solo ficha | - |
| Local-first | [local-first.md](local-first.md) | solo ficha | - |

## Citas y APIs del navegador

Citas web de los anexos 02 y 13, y afirmaciones sobre APIs del navegador del anexo 04, en las que se apoya alguna
ficha. Se sumaron las de Keycloak del anexo 09 porque varias fichas dependen de ellas. Revisadas el 2026-12-12 con
una o dos búsquedas cada una. Una ficha no se apoya en ninguna "sin confirmar": la nombra como tal.

| Id | Afirmación (anexo) | Estado |
|---|---|---|
| C-01 | View Transitions entre documentos son Baseline "newly available" desde el 2026-12-08, con Firefox 162 (02, REF-09) | confirmado (web-features explorer, `cross-document-view-transitions`, 2026-12-12) |
| C-02 | Interop 2026 incluye `<link rel="expect">`, `blocking="render"` y `:active-view-transition-type()` (02, REF-09) | confirmado (web.dev, "Interop 2026", 2026-12-12) |
| C-03 | Soporte en Chromium 126 y Safari 18.2 (04, Innovación 1) | confirmado (Chrome for Developers, "Cross-document view transitions"; web-features explorer, 2026-12-12) |
| C-04 | Eventos `pageswap` y `pagereveal`; el listener de `pagereveal` va en un script clásico en `<head>` (04) | confirmado (Chrome for Developers, misma página, 2026-12-12) |
| C-05 | La transición se cancela si la navegación tarda más de unos 4 s (04, riesgo) | confirmado ("more than four seconds in Chrome's case", misma página, 2026-12-12) |
| C-06 | `rel=expect` exige presencia en el DOM, no carga; usar `blocking=render` sólo midiendo el impacto | confirmado (misma página, 2026-12-12) |
| C-07 | Speculation Rules en Chromium 109+, `eagerness` desde 121 (04, Innovación 2) | confirmado (Chrome for Developers, "Prerender pages in Chrome", 2026-12-12); la versión de las reglas de documento (`where`) no figura: sin confirmar |
| C-08 | `moderate` dispara con 200 ms de hover o en `pointerdown` (04) | confirmado en escritorio; en móvil, desde agosto de 2025, usa heurísticas del viewport (corrige al anexo; misma página, 2026-12-12) |
| C-09 | `document.prerendering` y el evento `prerenderingchange` (04) | confirmado (misma página, 2026-12-12) |
| C-10 | Signal API de WebAuthn en Chrome y Edge 132+ (09 y 06; ver también `PASSKEY-SIGNAL.md`) | confirmado: Chrome y Edge 132, Safari 26, Firefox no; "Limited availability" (web-features explorer, `webauthn-signals`, 2026-12-12) |
| C-11 | "Local-first software", Kleppmann et al., Ink & Switch, 2019, https://www.inkandswitch.com/local-first/ (02 y 13) | confirmado (título, autores y URL en los resultados de búsqueda, 2026-12-12; el texto no se releyó) |
| C-12 | ElectricSQL, Zero y PGlite como opciones de sync sobre Postgres (02, Innovación 7) | sin confirmar |
| C-13 | pgvector con índice HNSW, `vector(384)` (13, X-DB-1) | confirmado: HNSW soportado, índice hasta 2.000 dimensiones (README de pgvector v0.8.0, 2026-12-12) |
| C-14 | Keycloak: passkeys, DPoP y FAPI 2 supported en 26.4; Standard Token Exchange supported en 26.2; delegación con `act` experimental en 26.7 y preview en 26.8 (09) | confirmado (notas de versión de Keycloak 26.8.1, 2026-12-12). PAR nativo "desde 13": sin confirmar |
| C-15 | Keycloak: Client ID Metadata Document experimental en 26.6 (09, 13) | confirmado (mismas notas, 2026-12-12); no lo usa ninguna ficha |
| C-16 | Step-up OIDC con ACR/LoA en Keycloak (09, P3) | sin confirmar: las notas de 26.8 sólo hablan de step-up para SAML (supported en 26.8) |
| C-17 | RFC 9470 (step-up challenge) | confirmado (datatracker y rfc-editor en los resultados, 2026-12-12). RFC 9449 (DPoP), 9126 (PAR) y 8693 (Token Exchange): sin revalidar en esta pasada (los cita también `DPOP-AND-RECOVERY-SCOPE.md`) |
| C-18 | `keycloak-js` sin soporte publicado de DPoP (09) | sin confirmar (`DPOP-AND-RECOVERY-SCOPE.md` 2.4 dice "merged but not released" al 2026-10-27) |
| C-19 | PostGIS `geography(Point, 4326)` con GiST (08) | sin confirmar (no es cita web del anexo; no la revisé) |

Citas de los anexos 02 y 13 que ninguna ficha usa y que no revalidé: Generative UI de Google Research, A2UI,
NN/g ("AI agent" y "mobile input checklist"), calmtech.com, Prompt API de Chrome, OAuth en Postgres 18, la
especificación de autorización de MCP (RFC 9728), las extensiones de UI de MCP y el soporte de OID4VCI en Keycloak
(13 ya las marca "sin verificar"), y la sintaxis temporal de Postgres 18 (`WITHOUT OVERLAPS`, 13 X-DB-2).
