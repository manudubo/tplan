# Auditoría completa de TPlan (PruebaMapJapan)

Fecha: 12 de diciembre de 2026. Auditoría hecha por Claude a pedido del dueño del repo, sobre `main` en el commit 45a6cdd7.

Este documento es el índice y la síntesis. El detalle de cada área, con archivo:línea, el porqué y el arreglo con código, está en los anexos numerados de esta carpeta.

## Cómo se hizo

- **Código:** 13 revisiones en paralelo, una por área, que leyeron completo cada archivo no-test del repo. Cada anexo termina con un manifiesto de cobertura (archivo y líneas). Lo que se leyó en barrido y no línea por línea está declarado ahí.
- **App en vivo:** el stack real (Keycloak 26.8.1 con el realm aplicado por Terraform, Postgres 16, backend Hono y frontend compilado) se levantó localmente con `scripts/ci/local-real-stack.sh`. Sobre esa copia se recorrió la UX con Playwright 1.60 en WebKit (iPhone 15, iPhone SE), Chromium (Pixel 7, Galaxy S9+), Firefox y desktop, en claro, oscuro y movimiento reducido.
- **Tests:** 12.887 tests unitarios en verde (backend 4.156, frontend 8.731), cobertura backend 90% y frontend 87%. Contra el stack real, los specs real-stack y de contrato pasaron 66 de 66 en Chromium, y 132 de 132 repetidos tres veces sin flakiness.
- **Producción:** todo lo anterior se hizo contra la copia local. Después, a pedido del dueño, se recorrieron en producción las pantallas, los flujos y el IdP con una cuenta de prueba descartable, sin probar ahí ningún hallazgo de seguridad ([14-contraste-produccion.md](14-contraste-produccion.md)). Se reprodujeron 12 hallazgos de UX e IdP y aparecieron 7 nuevos.

## Pentesting: qué se hizo y qué no

- **No se hizo el pentesting ofensivo** (manipulación de JWT, fuzzing de inyección y SSRF, uploads maliciosos, verificación en vivo del bypass de Hono A4, exposición de Keycloak). Un control de seguridad del sistema frenó esa parte y no se reintentó con otro enfoque.
- **Sí se hizo una verificación funcional de autorización y configuración** en la copia local, con dos usuarios reales ([12-verificacion-seguridad.md](12-verificacion-seguridad.md)):
  - Pasa: aislamiento entre usuarios (48 de 48 rutas con ids ajenos dieron 404), roles de colaborador, revocación de links, 462 de 462 pedidos sin token válido dieron 401, escapado de HTML en 8 vistas, validación de portadas, headers, CORS, cookies y rate limits.
  - Falla: el recovery le pone contraseña a otra identidad de Keycloak (SV-01), los DELETE ignoran If-Match y uno borra en cascada (SV-02), textos de hasta 900 KB sin límite (SV-03), colaboradores que ven los emails de los demás (SV-05).
- **Pendiente para que lo corras vos o con una herramienta dedicada:**
  1. Fuzzing de la API guiado por esquema con Schemathesis contra el stack local, después de generar el OpenAPI (BE, propuesta de OpenAPI desde zod).
  2. DAST con OWASP ZAP (baseline y full scan) contra `localhost:5173` y `localhost:8787`.
  3. Manipulación de tokens: alg, kid, iss, aud, azp, typ y firma, con jwt_tool o Burp, contra el stack local.
  4. Bypass de Hono A4 en las rutas reales, antes y después de subir hono.
  5. Uploads de portada con tipos falsos y polyglots, y SSRF en geocoder, widgets y proxies.
  6. En producción, sólo vos: el header `Tailscale-User-Login` forjado contra la consola de admin (A3) y la superficie que ve el runner (OPS-01). Los procedimientos sugeridos están en [00-auditoria-inicial.md](00-auditoria-inicial.md) y [10-infra-ci-supply-chain.md](10-infra-ci-supply-chain.md).

## Resultado en números

Unos 345 hallazgos nuevos, sumados a los 19 de la auditoría inicial. Varios se repiten entre áreas y se cruzan en los anexos.

| Anexo | Área | Alto | Medio | Bajo | Info |
|---|---|---|---|---|---|
| [01](01-ux-ui-en-vivo.md) | UX/UI en vivo, mobile | 3 | 11 | 9 | 4 |
| [02](02-referentes-ux-y-stack.md) | Referentes UX y decisión de stack | 0 | 4 | 3 | 3 |
| [03](03-frontend-design-system.md) | Design system, CSS, i18n, auth del cliente, build | 4 | 13 | 10 | 4 |
| [04](04-frontend-paginas.md) | Páginas y vistas | 2 | 17 | 22 | 5 |
| [05](05-frontend-modulos-a-l.md) | Módulos a–l (IA, cola offline) | 0 | 10 | 23 | 9 |
| [06](06-frontend-modulos-m-z.md) | Módulos m–z y service worker | 0 | 8 | 20 | 6 |
| [07](07-backend-api.md) | Backend: rutas, middleware, runtime | 0 | 5 | 14 | 7 |
| [08](08-backend-db-identidad-email.md) | Base de datos, identidad, email, cuenta | 0 | 7 | 13 | 8 |
| [09](09-idp-keycloak.md) | Keycloak, temas y Terraform | 1 | 8 | 11 | 5 |
| [10](10-infra-ci-supply-chain.md) | Infra, CI/CD, supply chain | 4 | 14 | 10 | 3 |
| [11](11-tests-qa.md) | Tests y QA | 3 | 9 | 8 | 2 |
| [12](12-verificacion-seguridad.md) | Verificación de seguridad en vivo | 0 | 3 | 4 | 4 |
| [13](13-ia-agentes-innovacion.md) | IA, agentes e innovación | 3 | 5 | 3 | 2 |
| [14](14-contraste-produccion.md) | Contraste con producción | 0 | 2 | 3 | 2 |

Ningún revisor marcó un crítico. Este índice sube dos a crítico: el revisor de infra condicionó OPS-01 y OPS-03 a que el repo fuera privado, como dice `docs/SELF-HOSTED-RUNNER.md`, y el repo es público.

## Lo que hay que hacer primero

En orden. Cada línea dice qué hacer y dónde está el detalle.

### Esta semana: seguridad

1. **Sacar el CI del host de producción (crítico).** Los PR y los bumps de Dependabot corren `npm ci` con scripts de instalación en un runner persistente del servidor de producción, que ve Keycloak admin por loopback y comparte caché de imágenes entre jobs. Mover PR y Dependabot a runners de GitHub, y dejar el self-hosted sólo para `main` con `--ignore-scripts`. A1, OPS-01, OPS-03, OPS-04, IDP-04.
2. **Rotar el secreto de `japan-trip-worker`** que quedó en el historial, y confirmar la rotación. A2.
3. **Subir hono** a una versión sin el bypass de middleware wildcard. A4.
4. **Cerrar la consola de admin de Keycloak** al host público y dejarla sólo por tailnet. A3, OPS-01.
5. **Partir el workflow de QA con LLM** en un job de análisis sin permisos y otro que publica JSON validado, sin `base_url` libre y con artifacts de 1 a 3 días. AI-01 a AI-03, OPS-06, M2.
6. **Cifrar los backups off-site** (age o restic) y rotarlos; incluir el ledger de borrados. OPS-02, M3.
7. **Arreglar el recovery:** pasar `expectedUserId` en `recovery.ts:224` (confirmado en vivo), limitar el service account de recuperación con Fine-Grained Admin Permissions v2, tope acumulado de intentos de OTP, y que recuperar no convierta una cuenta passkey-only en una con contraseña. SV-01, BE-01, AU-01, AU-02, IDP-01, M5.

### Este mes: integridad de datos y API

8. **Concurrencia:** exigir If-Match en todos los DELETE, en `PATCH /trips/:id`, gastos, move y reorder. SV-02, SV-04, B1, DB-03.
9. **Límites:** `.max()` en zod y `CHECK` en la base para textos y URLs, y cuotas por viaje. SV-03, BE-02.
10. **Audiencia y scopes:** que el access token apunte a `japan-trip-api` y que el backend aplique scopes. Es la base de cualquier agente. IDP-03, AI-10.
11. **Base de datos:** `statement_timeout` y `idle_in_transaction_session_timeout`, rol de la app sin DDL, y volver a hacer de `schema.ts` la fuente de verdad (hoy `db:push` borraría índices y CHECKs). BE-05, DB-01, DB-06, DB-14, OPS-17.
12. **No perder trabajo del usuario:** cola persistente con `Idempotency-Key` también en el editor, y manejar los errores del planner IA. FP-01, FP-02, FP-03, FP-09, UX-12.
13. **Emails de colaboradores:** no usar `preferred_username` como nombre visible. SV-05.

### Este trimestre: UX, accesibilidad y calidad

14. Contraste en oscuro, búsqueda como combobox accesible y links de la demo que se cuelan en viajes reales. DS-01 a DS-04.
15. Mensajes honestos: un 502 de un tercero no es "servidor caído", y el rate limit tiene que decir el tiempo real. UX-01, UX-02.
16. Flujo de planificación más corto (de unos 37 a unos 20 toques) y crear el viaje empezando por el destino. UX-03, REF-03.
17. Tests: fake de trips fiel a If-Match, E2E real de colaboración entre dos usuarios, axe corriendo de verdad en CI, y vitest en `node` donde no hay DOM. QA-01 a QA-03, QA-10.

## UX/UI: diagnóstico

**Lo que está bien:** sin overflow horizontal en ningún dispositivo, texto en AA en las vistas medidas en vivo (salvo los rellenos de DS-01 y DS-02), casi todos los targets táctiles en 44 px, movimiento reducido respetado en todo el sitio, imágenes del hero en AVIF livianas, tokens en memoria y CSP estricta.

**Lo que más pesa:**
- **Planificar cuesta demasiado.** 5 días en Kioto con 3 lugares por día son unos 37 toques y 17 textos. El foco se pierde al cambiar de día y un viaje de una ciudad pasa igual por la vista de ruta. UX-03.
- **Mensajes que asustan o mienten:** banner de caída falso, rate limit con espera inventada, avisos offline duplicados. UX-01, UX-02, UX-14.
- **Rendimiento en un móvil medio:** LCP de unos 3 s en el dashboard y CLS de 0,27 a 0,32 en el perfil. El editor carga 186 KB gzip de JS inicial y el presupuesto de bundle ya no limita nada. UX-06, UX-07, REF-02, DS-15.
- **Accesibilidad:** contraste roto en oscuro, búsqueda sin semántica de combobox, foco perdido al reconstruir listas, anuncios a lectores de pantalla que no llegan, Enter y Escape que rompen la escritura en japonés. DS-01 a DS-03, FP-11, FM2-01, FM2-02.
- **Idioma mezclado:** días, países y errores del servidor en inglés con la interfaz en español. UX-09, DS-13, FP-15.

**Rediseño propuesto** (detalle y mockups descriptivos en 01 y 02):
- Principios: el destino primero, el mapa como lienzo, una acción principal por pantalla, todo deshacible, nada se pierde sin conexión.
- Flujo ideal: destino y fechas, ideas sin día (banco de lugares), arrastrar a los días con UI optimista, optimizar ruta, revisar y compartir.
- Sistema de motion: sólo `transform` y `opacity`, 150 a 250 ms para respuestas y 300 a 400 ms para cambios de contexto, springs accesibles, View Transitions entre páginas y respeto de `prefers-reduced-motion`.
- Design system: CSS nativo con `@layer`, tokens semánticos en OKLCH con pares relleno/tinta y test de contraste automático. Tailwind 4 se descarta porque exige navegadores por encima del piso declarado.

## Decisión de stack

Dos revisores llegaron a recomendaciones distintas y las dos tienen fundamento:
- [02](02-referentes-ux-y-stack.md) recomienda Svelte 5 como capa de componentes dentro del MPA de Vite, migrando vista por vista (90 sobre 100 en la matriz ponderada, primero en los cuatro juegos de pesos probados), con 10 a 16 semanas-persona.
- [04](04-frontend-paginas.md) recomienda no migrar: extender a todas las páginas el kit que ya usa el editor (signals, `h`, `reconcile`) y, si pesa, pasar a Lit sin shadow DOM.

**Recomendación de esta síntesis:** primero estabilizar sin migrar (los puntos 8 a 17 no dependen del framework). Después, un spike de Svelte 5 de una o dos semanas sobre el perfil, medido contra tres criterios: JS inicial, líneas de código de la vista y tiempo para implementar un cambio real. Si mejora los tres, seguir vista por vista; si no, quedarse con el kit propio. El backend se queda en Hono sobre Node, con el runtime Workers declarado no soportado. La base se queda en Postgres, con subida planificada a 17 o 18.

## Agentes de IA para el repo

Detalle en [13](13-ia-agentes-innovacion.md).
- **Para desarrollar:** revisor de PR y actualizador de dependencias en runners de GitHub con permisos mínimos; agente de UX que corre Playwright y compara capturas; triage de CI con propuesta de fix y no auto-merge. Antes, un solo AGENTS.md como fuente (hoy CLAUDE.md describe la demo vieja y tiene puertos que no coinciden) y un `.claude/settings.json` con reglas deny, ask y hooks.
- **Dentro del producto:** el planificador pasa de "generar un JSON enorme" a un agente con herramientas sobre la API del viaje, con salida estructurada validada por un esquema zod compartido, evals en CI y defensa contra prompt injection indirecta desde notas de lugares (spotlighting). Después, un servidor MCP de TPlan con OAuth 2.1 y Keycloak como authorization server.

## Programa de innovación

Experimentos fundamentados que usan el repo como laboratorio. Cada uno tiene base teórica, primer experimento, métrica y riesgo en su anexo.

**UX/UI** (01, 02, 03, 04)
- Planificación conversacional con UI generativa acotada: el modelo elige componentes de un catálogo cerrado, no HTML libre.
- El mapa como lienzo principal y timeline arrastrable con UI optimista y `Element.moveBefore`.
- View Transitions entre documentos, Speculation Rules, anchor positioning y Popover API.
- Temas dinámicos a partir de la portada del viaje, con contraste calculado en OKLCH.
- Modo viaje: en el día, la app muestra lo próximo con clima, horario y ruta (calm technology).

**IdP y Keycloak** (09, 13)
- Passkeys como método principal con Signal API de WebAuthn y recuperación que enrola una passkey nueva.
- Step-up con ACR/LoA (RFC 9470) para borrar la cuenta, compartir o transferir un viaje.
- DPoP (RFC 9449, soportado desde Keycloak 26.4) en el SPA y en el backend.
- PAR (RFC 9126) y perfil FAPI 2.0 como línea base.
- Token Exchange (RFC 8693, estándar desde 26.2) para delegar a un agente un token con alcance reducido a un viaje; CIBA para que el usuario apruebe desde el celular lo que el agente quiere hacer.
- Organizations para viajes grupales; Shared Signals (CAEP y RISC, experimental en 26.7) para cortar sesiones ante eventos de riesgo.
- MCP con OAuth 2.1: Protected Resource Metadata (RFC 9728) servido por el MCP y Client ID Metadata Documents (experimental en 26.6).
- OID4VCI y OID4VP para credenciales verificables, por ejemplo una reserva.

**Backend** (07, 13)
- API lista para agentes: OpenAPI generado desde zod, errores RFC 9457, idempotencia y servidor MCP.
- Itinerario con event sourcing o CRDT, que habilita deshacer, historial y colaboración en vivo.
- HTTP Message Signatures (RFC 9421) para el feed ICS y llamadas entre servicios; caché condicional con ETag y 304.

**Base de datos** (08, 13)
- Row Level Security de Postgres atada al usuario del request, como segunda barrera detrás de la autorización de la app.
- PostGIS para lugares y rutas, pgvector para memoria de preferencias del agente y búsqueda semántica de lugares.
- Historial temporal (bitemporal) del itinerario, y `EXCLUDE` con gist para impedir actividades superpuestas.
- Sync local-first (ElectricSQL, PowerSync o Zero) para colaboración en tiempo real.

**Horizontes** (detalle en 13, Roadmap en 3 horizontes)
- **Semanas:** QA con LLM seguro, AGENTS.md único, esquema compartido con salida estructurada, evals mínimos, OpenAPI y un MCP de sólo lectura en local.
- **Trimestre:** audiencia y scopes, client policies, agente servidor con planner y executor, memoria con pgvector, DPoP y event sourcing.
- **Año:** step-up o CIBA para acciones sensibles, MCP de escritura con CIMD cuando Keycloak lo marque soportado, UI generativa, delegación con `act`, credenciales verificables y local-first.

## Anexos

| Archivo | Contenido |
|---|---|
| [00-auditoria-inicial.md](00-auditoria-inicial.md) | Auditoría del 11 de diciembre: hallazgos A1–A4, M1–M9, B1–B6, arquitectura, tests, CI, rendimiento y propuestas |
| [01-ux-ui-en-vivo.md](01-ux-ui-en-vivo.md) | Recorrido en vivo: fichas por vista, inventario de controles, contraste medido, Web Vitals, rediseño |
| [02-referentes-ux-y-stack.md](02-referentes-ux-y-stack.md) | Benchmark de 22 patrones, checklist de 52 ítems, matriz de stack, north star |
| [03-frontend-design-system.md](03-frontend-design-system.md) | CSS, tokens, contraste, i18n, auth del cliente, API client, HTML y build |
| [04-frontend-paginas.md](04-frontend-paginas.md) | Cada página y vista, con ficha por vista |
| [05-frontend-modulos-a-l.md](05-frontend-modulos-a-l.md) | Módulos a–l: planificador IA, cola offline, calendario, geocoder |
| [06-frontend-modulos-m-z.md](06-frontend-modulos-m-z.md) | Módulos m–z: mapa, búsqueda, sheets, passkeys, offline, service worker |
| [07-backend-api.md](07-backend-api.md) | Rutas, middleware, validación, runtimes, arquitectura objetivo |
| [08-backend-db-identidad-email.md](08-backend-db-identidad-email.md) | Esquema, queries, migraciones, auth, OTP, email, export y borrado |
| [09-idp-keycloak.md](09-idp-keycloak.md) | Realm, clientes, flujos, temas, Terraform e innovación en identidad |
| [10-infra-ci-supply-chain.md](10-infra-ci-supply-chain.md) | Docker, Caddy, runner, backups, workflows, supply chain |
| [11-tests-qa.md](11-tests-qa.md) | Estrategia de tests, fidelidad de fakes, corridas reales |
| [12-verificacion-seguridad.md](12-verificacion-seguridad.md) | Verificación de autorización y configuración en vivo |
| [13-ia-agentes-innovacion.md](13-ia-agentes-innovacion.md) | Agentes para el repo y el producto, MCP con Keycloak, programa de innovación |
| [14-contraste-produccion.md](14-contraste-produccion.md) | Qué se reproduce en producción, qué versión corre y hallazgos nuevos |
| [15-estado-ejecucion.md](15-estado-ejecucion.md) | Estado de ejecución del plan de acción: qué se hizo, qué quedó preparado y las acciones manuales del dueño |
| [16-plan-de-prs.md](16-plan-de-prs.md) | La rama partida en ocho paquetes de PR: orden de merge, dependencias y cómo armar cada rama con `armar-paquete.sh` |
| [17-estado-ronda-3.md](17-estado-ronda-3.md) | Estado de la ronda 3: ítems, hallazgos de la revisión, lo escrito sin correr, decisiones y acciones manuales |
| [capturas/](capturas/) | 37 capturas del recorrido en mobile |

Algunas citas web de los anexos 02 y 13 no se pudieron revalidar al final porque el entorno bloqueaba esos sitios; están marcadas en sus manifiestos. Las APIs de navegador citadas en 04 se pusieron sin consultar la web: conviene confirmar soporte antes de apoyarse en ellas.
