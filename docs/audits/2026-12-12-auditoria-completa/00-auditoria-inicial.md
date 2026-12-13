# Auditoría del repo PruebaMapJapan (TPlan)

Fecha: 11 de diciembre de 2026. Auditoría hecha por Claude a pedido del dueño del repo, sobre `main` en el commit 45a6cdd7.

## Resumen ejecutivo

La seguridad de la aplicación está muy por encima de lo normal para un proyecto personal. La validación de JWT, la autorización por rol, la CSP, CORS y el diseño de los códigos OTP están bien resueltos, y los hallazgos graves de las auditorías anteriores (OTP con Math.random, XSS en widgets, TOCTOU) ya están corregidos en el código actual.

Los riesgos que quedan son operativos más que de código:

1. **El repo es público y el CI de pull requests corre en runners self-hosted que viven en el mismo servidor de producción**, sin aislamiento de red. La documentación del runner asume que el repo es privado.
2. **Un secreto real de Keycloak (cliente `japan-trip-worker`, entorno local) sigue en el historial público de git.** Está tapado en HEAD, pero no hay constancia de que se haya rotado.
3. **La consola de administración de Keycloak en el hostname público depende de un único header** (`Tailscale-User-Login`).
4. **Hono tiene una vulnerabilidad publicada que afecta justo al patrón de middleware que usás para auth** (`use('*')`); se arregla subiendo a 4.13.16 o superior.

En mantenibilidad, el código es estricto y está muy testeado: los 12.887 tests unitarios pasan, con 90% de cobertura en backend y 87% en frontend, pero hay archivos muy grandes, mucho boilerplate repetido en las rutas, no hay linter ni umbral de cobertura, y el repo pesa mucho por imágenes de diseño y un node\_modules que quedó en el historial.

## Alcance y lo que no pude verificar

Revisé el clon completo de `manudubo/PruebaMapJapan` (1841 commits, todas las ramas) sin modificar nada: código de backend y frontend, Terraform de Keycloak, despliegue self-hosted (Compose, Caddy, scripts), workflows de GitHub Actions, documentación y el historial completo de git en busca de secretos.

No verifiqué:

- **Suites end-to-end:** no corrí las de Playwright en `tests/`, porque necesitan Keycloak, el backend y navegadores levantados. Sí corrí typecheck, tests unitarios, cobertura, build y un linter; los resultados están en Resultados de las pruebas.
- **Configuración del repo en GitHub:** no veo si está activado "Require approval for all outside collaborators" para PRs de forks, ni las variables `RUNNER`/`RUNNER_LIGHT` reales (las deduzco de `docs/CI-COST.md`).
- **Valores de producción de Terraform:** los `tfvars` privados no están en el repo, así que evalúo los valores por defecto.
- **El estado del servidor:** si el secreto del worker se rotó, si el header de Tailscale puede falsificarse desde afuera, o cómo está configurado Funnel/cloudflared en vivo.

## Hallazgos ordenados por severidad

### Alto

**A1. CI de PRs en un repo público corriendo en runners self-hosted del servidor de producción**

- **Dónde:** `.github/workflows/ci.yml:6` (trigger `pull_request`) y `runs-on: ${{ fromJSON(vars.RUNNER_LIGHT || vars.RUNNER ...) }}` (líneas 29, 192, 311, 368 y otras); lo mismo en `security.yml` y `keycloak-flow.yml`. `docs/SELF-HOSTED-RUNNER.md:13` dice "the repository is private". `deploy/selfhost/runner/travelmap-runner.service:29-32` sólo tiene `NoNewPrivileges` y `ProtectSystem=full`.
- **Por qué importa:** el repo es público. Si un fork puede abrir un PR y el job corre sin aprobación, ese código se ejecuta en legion-server. El runner no puede leer `.env` ni el socket de Docker, pero no tiene restricción de red: llega a `127.0.0.1:28081` (puerto de administración/management de Keycloak), al proxy local, a la tailnet y a cualquier otro servicio de la máquina. El modelo de amenazas documentado ya no coincide con la realidad.
- **Cómo arreglarlo (en orden de costo):**
  1. Confirmar hoy en Settings > Actions que los PRs de forks requieren aprobación para todos los colaboradores externos.
  2. Agregar un guard a los jobs self-hosted: `if: github.event_name != 'pull_request' || github.event.pull_request.head.repo.full_name == github.repository`, y mandar los PRs de forks a `ubuntu-latest`.
  3. Aislar la red del runner: `IPAddressDeny=localhost 100.64.0.0/10` (rango de Tailscale) más `IPAddressAllow` sólo para lo necesario, o correrlo en un network namespace / VM aparte.
  4. Alternativa simple: volver el repo privado, que es lo que asume toda la documentación.
- **Severidad:** Crítico si la aprobación de forks está desactivada; Alto si está activada (sigue habiendo un solo control entre internet y el servidor).

**A2. Secreto real de Keycloak en el historial público de git**

- **Dónde:** client secret del cliente confidencial `japan-trip-worker` (Keycloak local de desarrollo, el que usa `tests/.env.test`). Aparece en el commit `44af50a9`, archivo `.planning/phases/13-security-audit-documentation/13-03-PLAN.md` (línea \~81), en `b2b4f6dd`, archivo `.planning/phases/07-passkey-login-.../07-08-SUMMARY.md` (línea \~38), y en copias bajo `.planning/milestones/v3.0-phases/` (commit `c820cd9d`). No escribo el valor en este informe.
- **Por qué importa:** está redactado en HEAD pero cualquiera puede leerlo en el historial público. `docs/security/gitleaks-triage.md` dice que la rotación no está confirmada. Ese cliente tiene el rol `manage-users`, que en tu propio Terraform describís como "a standing account-takeover credential". En producción Terraform no lo crea por defecto (`create_worker_client`), lo que reduce el riesgo a entornos donde se haya reutilizado.
- **Cómo arreglarlo:** rotar el secreto en todo Keycloak donde exista ese cliente (o borrar el cliente si no se usa), confirmar que en producción `create_worker_client` es `false`, y registrar la rotación en el triage de gitleaks. Reescribir el historial es opcional una vez rotado.
- **Lo bueno:** fuera de esto, el escaneo completo del historial no encontró otros secretos reales; nunca se commiteó un `.env`, `tfstate` ni `.dev.vars`.

**A3. Consola de administración de Keycloak expuesta en el hostname público detrás de un solo header**

- **Dónde:** `deploy/selfhost/caddy/snippets.caddy:7` y `:102`, el bloque generado `generated/kc-admin.caddy` y `scripts/lib/common.sh` (\~líneas 384-414). `/auth/admin` y el realm `master` responden 404 salvo que el request traiga `Tailscale-User-Login` igual a tu login.
- **Por qué importa:** la protección depende de que Tailscale Funnel (o cloudflared, si es la ruta activa) nunca deje pasar ese header desde un cliente. El propio `smoke.sh` marca como obligatoria una prueba manual de header falsificado desde fuera de la tailnet. Si alguna vez cambia el proxy delante (por ejemplo, pasar a cloudflared) y nadie repite esa prueba, el panel de admin queda abierto a quien adivine el valor del header.
- **Cómo arreglarlo:** servir la consola de admin sólo por la tailnet (`tailscale serve` en otro puerto, nunca por Funnel) y que el hostname público devuelva 404 siempre para `/auth/admin` y `master`. Además, exigir MFA (TOTP o passkey) en el realm `master`, y automatizar la prueba de header falsificado en el smoke test.

**A4. Hono con una vulnerabilidad que afecta el middleware de auth**

- **Dónde:** `backend/package.json:28` (`hono ^4.13.14`, resuelto a 4.13.14) y `:24` (`@hono/node-server`). La auth se monta como `tripsRoute.use('*', authMiddleware, ...)` en `backend/src/routes/trips.ts`.
- **Por qué importa:** el aviso de `npm audit` para hono <=4.13.15 incluye "RegExpRouter skips wildcard middleware for some route sets and for paths with an encoded line terminator". Ese es exactamente el mecanismo que protege tus rutas: si el router se salta el `use('*')`, se salta la autenticación. No lo reproduje, pero el patrón coincide.
- **Cómo arreglarlo:** subir `hono` a >=4.13.16 y `@hono/node-server` a >=2.1.3, regenerar el lockfile y agregar un test que pida una ruta protegida con `%0A`/`%0D` en el path y espere 401.

### Medio

**M1. Sin auditoría de dependencias ni SAST en CI; Dependabot ignora las versiones mayores**

- **Dónde:** `.github/workflows/security.yml` (tiene gitleaks, axe, Lighthouse y presupuesto de bundle, pero no `npm audit` ni CodeQL). `.github/dependabot.yml:32-34` ignora `semver-major`.
- **Por qué importa:** `npm audit` del lockfile raíz da 20 avisos (2 críticos, 10 altos, 8 moderados). Los de producción son hono, @hono/node-server, zod (<4.6.6, agotamiento de memoria, mitigado por tus límites de body) y dompurify (<=3.4.18, en una opción que no usás). Los críticos y la mayoría de los altos son de desarrollo: vitest 2.1.9 y tinypool en el backend, vite 5.4.21, wrangler 3 con miniflare/undici/ws/sharp/esbuild, drizzle-kit. Como Dependabot ignora mayores, el backend quedó en vitest 2 y wrangler 3 mientras el frontend ya usa vitest 5 y vite 8.
- **Cómo arreglarlo:** agregar un paso `npm audit --omit=dev --audit-level=high` que falle el build, activar CodeQL (gratis en repos públicos), y una vez por trimestre aceptar manualmente las mayores de herramientas de desarrollo. Alinear vitest/vite entre backend y frontend.

**M2. El workflow de QA convierte salida de un LLM en issues y PRs con token de escritura**

- **Dónde:** `.github/workflows/qa-continuous-audit.yml:14-17` (`contents: write`, `pull-requests: write`, `issues: write` a nivel de workflow), `:141` (`git push -f origin "$BRANCH"`) y `:144` (`gh pr create`).
- **Por qué importa:** Playwright recorre el sitio en vivo, Gemini analiza el resultado y el workflow crea hasta 5 issues a partir del `new-bugs.json` que generó el modelo, y fuerza un push a `qa/audit-FECHA`. Cualquier texto que llegue a la página (por ejemplo, el nombre de un viaje compartido o contenido de terceros en los widgets) termina en el prompt. Una inyección de prompt puede producir issues o contenido de PR engañosos con tu token.
- **Cómo arreglarlo:** bajar los permisos a nivel de job (sólo el job que publica necesita escribir), validar `new-bugs.json` contra un esquema estricto, escapar el contenido antes de `gh issue create`, y abrir los PRs como borrador con una etiqueta que exija revisión.

**M3. Los backups incluyen el `.env` completo y la copia externa no está cifrada**

- **Dónde:** `deploy/selfhost/scripts/backup.sh:6` (copia de `.env`) y `:91-94` (`rclone copy` sin cifrado).
- **Por qué importa:** el directorio local es `chmod 700`, bien. Pero si `BACKUP_RCLONE_REMOTE` apunta a un Drive o S3 común, ahí quedan en claro todos los secretos de producción (contraseñas de Postgres, secretos de clientes de Keycloak, SMTP) más los dumps de las dos bases.
- **Cómo arreglarlo:** usar un remoto `rclone crypt`, o cifrar el tar con `age` hacia una clave pública antes de subirlo. Guardar la clave privada fuera del servidor.

**M4. Endurecimiento de Keycloak apagado por defecto en Terraform**

- **Dónde:** `terraform/keycloak/variables.tf:620-643`: `frontend_dedicated_scope = false`, `frontend_full_scope_allowed = true`, `client_policies_enabled = false`. En producción `ALLOWED_AZP` está vacío (`docker-compose.prod.yml`), así que `azp` cae a `VALID_AUDIENCES`.
- **Por qué importa:** con full scope, todos los roles del realm terminan en el access token del SPA, aunque el backend no los use. Con las client policies apagadas, el enforcer de PKCE y la política de sesión segura no corren del lado del servidor: hoy PKCE S256 está configurado en el cliente, pero nada impide que una edición futura lo saque. `SELF-HOSTING.md` (líneas 1385-1415) describe la secuencia de endurecimiento, pero no pude ver si se aplicó en tus `tfvars`.
- **Cómo arreglarlo:** invertir los valores por defecto (`full_scope_allowed = false`, `dedicated_scope = true`, `client_policies_enabled = true`) para que un entorno nuevo nazca endurecido, y fijar `ALLOWED_AZP=japan-trip-frontend` explícito en producción.

**M5. La recuperación por email salta las passkeys**

- **Dónde:** `backend/src/routes/recovery.ts` con `auth/otp-core.ts` y `db/queries/otp.ts`; usa el cliente `travelmap-recovery` con `manage-users`.
- **Por qué importa:** el diseño del OTP es bueno (6 dígitos de `crypto.getRandomValues`, guardado como HMAC-SHA256, comparación en tiempo constante, 5 intentos reservados atómicamente, 10 minutos, respuestas que no revelan si existe la cuenta). Pero quien controle el email de un usuario con sólo passkey puede fijarle una contraseña y entrar, lo que degrada la cuenta de passkey a contraseña.
- **Cómo arreglarlo:** para cuentas con passkey, que la recuperación agregue una passkey nueva en lugar de una contraseña, o exigir un período de espera con aviso al email y a las sesiones activas, o códigos de recuperación generados al registrar la passkey.

**M6. El enlace público de un viaje muestra dónde y cuándo duerme la persona**

- **Dónde:** `backend/src/routes/public.ts`.
- **Por qué importa:** el slug es un UUID y la ruta tiene rate limit, y excluís bien `user_id`, `version` y `reference_code`. Pero el itinerario completo incluye nombre del hotel, coordenadas, fechas de check-in y check-out y las notas de las actividades. Un link compartido en redes le dice a cualquiera dónde va a estar alguien y cuándo su casa está vacía. También expone los ids numéricos seriales.
- **Cómo arreglarlo:** una opción al compartir para ocultar hoteles, notas y fechas exactas (mostrar "día 1, día 2"), redondear coordenadas de alojamiento, y no exponer ids seriales en la respuesta pública.

**M7. Proxies CORS públicos de terceros en el frontend**

- **Dónde:** `frontend/src/modules/widgets.ts:155` y `:232-236` (`api.allorigins.win` y `corsproxy.io`), permitidos en `connect-src` por `build/cspPlugin.ts`.
- **Por qué importa:** cada búsqueda de noticias manda la ciudad del viaje y la IP del usuario a dos servicios que no controlás, y la respuesta pasa por un intermediario no confiable. El parseo es seguro (DOMParser, `textContent`, `safeHref` sólo http/https), así que el riesgo es de privacidad y disponibilidad más que de XSS.
- **Cómo arreglarlo:** traer el RSS desde el backend (ya tenés `city-feed` con upstreams fijos y `redirect: 'error'`) y sacar esos dos hosts de la CSP.

**M8. Detalles de infraestructura de producción en el repo público**

- **Dónde:** el hostname de la tailnet de producción aparece en `deploy/selfhost/scripts/smoke.sh:54`; los puertos internos, la topología Caddy/Funnel/cloudflared y el modelo de runners están en `deploy/` y `docs/`.
- **Por qué importa:** no es un secreto, pero le da a un atacante el mapa completo y el nombre exacto de la máquina, lo que hace más fácil apuntar a A1 y A3.
- **Cómo arreglarlo:** reemplazar el hostname por un placeholder y leerlo de `.env`. Si el repo sigue público, considerar mover la documentación operativa sensible a un repo privado.

**M9. Imágenes Docker fijadas por tag, no por digest**

- **Dónde:** `deploy/selfhost/docker-compose.prod.yml` (`caddy:2.11-alpine`, `postgres:16-alpine`, `cloudflared:2025.9.1`, Keycloak).
- **Por qué importa:** un tag puede cambiar de contenido sin que lo notes. Las actions de GitHub sí están fijadas por SHA, así que el criterio ya existe; falta aplicarlo a las imágenes.
- **Cómo arreglarlo:** fijar `imagen:tag@sha256:...` y dejar que Dependabot (ecosistema `docker`) proponga las actualizaciones.

### Bajo

- **B1. DELETE de actividad sin If-Match.** `backend/src/routes/trips.ts:876` borra sin precondición, mientras el PATCH sí usa If-Match (`:855`). Con colaboradores, alguien puede borrar una actividad que otro acaba de editar. Arreglo: exigir If-Match también en los DELETE de destino, día, actividad y hotel (`:613`, `:737`, `:876`, `:1082`).
- **B2. Clave de IA guardada en localStorage en claro.** `frontend/src/modules/ai/rememberedKey.ts:5` y `:38`. Es opt-in, por usuario, se borra al cerrar sesión y está documentado. Cualquier XSS futuro la leería. Arreglo opcional: guardarla cifrada con una clave no exportable de WebCrypto en IndexedDB, o pasar las llamadas de IA por el backend.
- **B3. Plantillas con innerHTML.** Varios widgets interpolan `t()` y `cityName` de datos estáticos en `innerHTML`. Hoy es seguro, pero es un patrón frágil. Arreglo: un helper de templates que escape por defecto, o construir con `textContent`.
- **B4. Rate limits y estado del signup gate en memoria.** `backend/src/routes/signup-gate.ts` y el middleware de rate limit. Está bien para un solo nodo; se pierde al reiniciar y no escala horizontalmente. Documentarlo como límite conocido.
- **B5. Portadas guardadas como bytea en Postgres.** `backend/src/routes/cover.ts`. La validación es muy buena (magic bytes, WebP/JPEG, límite de tamaño, cuota, `nosniff` y CSP sandbox al servirlas), pero agranda la base y los backups. A futuro, almacenamiento de objetos.
- **B6. Detalles menores de JWT.** En `backend/src/auth/keycloak.ts` los claims se validan antes que la firma (inofensivo porque falla igual) y no se revisa `jwk.alg` (la importación fuerza RSASSA-SHA256). Se puede ordenar para que la firma vaya primero.

## Lo que está bien hecho

- **Validación de JWT:** sólo RS256, `kid` obligatorio, `typ` en header y claim, `iss` exacto, `aud`, allow-list de `azp`, `exp`/`nbf`/`iat` con 60 s de tolerancia. JWKS con caché de 1 h, refresco forzado con enfriamiento de 60 s y deduplicación de requests en vuelo. Errores genéricos con `WWW-Authenticate`.
- **Cliente OIDC:** tokens sólo en memoria de keycloak-js, PKCE S256, `responseMode` fragment, access token de 5 minutos, rotación de refresh tokens y sin scopes offline en el SPA. El service worker se niega a cachear requests con `Authorization`, y la copia offline en IndexedDB se borra al cerrar sesión o ante un 401.
- **Autorización:** mapa de permisos por rol en `db/queries/access.ts` (owner/editor/viewer), 404 si no tenés rol y 403 si el rol no alcanza, claves foráneas compuestas y verificación de que las paradas pertenecen al viaje.
- **Cabeceras y CORS:** la API sirve `default-src 'none'; sandbox`, HSTS, `nosniff`, COOP; CORS con allow-list exacta y sin credenciales. El frontend tiene CSP sin `unsafe-inline` en scripts (con hashes) y `frame-ancestors 'none'` desde Caddy.
- **Entradas y SSRF:** esquemas zod estrictos, `httpUrl` rechaza `javascript:`, el endpoint de errores del cliente tiene tope de 8 KB y rate limit, y todos los fetch salientes van a upstreams fijos con `redirect: 'error'`. No encontré SSRF.
- **Despliegue:** contenedores con `no-new-privileges`, `cap_drop`, `read_only` y límites de memoria; backend sin puerto publicado; Caddy limpia los headers de Tailscale hacia upstream y enmascara IPs en los logs. Actions de GitHub fijadas por SHA y gitleaks sobre todo el historial.

## Arquitectura

Es un monorepo con frontend en Vite + TypeScript + Web Components (Leaflet y MapLibre), backend en Hono con Drizzle sobre Postgres 16, y Keycloak 26 gestionado con Terraform. Producción corre self-hosted con Docker Compose, Caddy y Tailscale Funnel o cloudflared.

La separación por capas en el backend es razonable (rutas, middleware, auth, queries, validación). El punto débil es el **doble runtime**: el backend compila para Node (producción) y para Cloudflare Workers, y siguen existiendo los workflows de deploy a Workers, Neon y Railway aunque el README dice que esa ruta ya no es producción. Mantener dos runtimes duplica superficie de pruebas y dependencias (wrangler 3 trae buena parte de los avisos de `npm audit`). Recomendación: decidir si Workers sigue siendo una opción real; si no, sacar el target, `wrangler` y los workflows asociados.

## Calidad de código y mantenibilidad

- **Tamaño:** backend/src \~39k líneas, frontend/src \~66k, tests \~49k, temas de Keycloak \~14k. Los archivos más grandes son `tripDetail.ts` (1986), `aiPlanner.ts` (1752), `routes/trips.ts` (1508), `dashboard.ts` (1212) y `auth/keycloak.ts` del frontend (1207).
- **Boilerplate en rutas:** cada handler de `trips.ts` repite `parseId` + `isNaN` + `resolveTrip/resolveDay/resolveActivity`. Un middleware de validación de params con zod y un router por entidad (destinos, días, actividades, tránsitos, colaboradores) lo bajaría a la mitad y haría más difícil olvidarse un chequeo.
- **Herramientas:** TypeScript en modo estricto, bien. No hay ESLint, Prettier ni Biome. Recomendación: Biome (un solo binario, rápido) con reglas de seguridad básicas (`noDangerouslySetInnerHtml`, `noGlobalEval`).
- **Autoría:** 1051 commits de "Claude" y 749 tuyos. El código es consistente, pero hay mucha documentación de proceso generada que no es del producto (ver Documentación).

## Tests

Hay 622 archivos de test (124 en backend, 316 en frontend, 180 en `tests/`, más un `uat-passkeys.spec.ts` suelto en la raíz). CI corre typecheck, tests unitarios y suites de Playwright, incluido un flujo real de Keycloak.

Faltan dos cosas: **no hay umbral de cobertura** y la cobertura no se mide en CI, así que no sabés si una zona crítica (por ejemplo `access.ts` o la recuperación) pierde tests con el tiempo. Recomendación: `vitest --coverage` en CI con umbrales mínimos por carpeta, más altos en `auth/`, `middleware/` y `db/queries/access.ts`.

Corrí las suites unitarias: los 12.887 tests pasan y la cobertura es alta (backend 90% de líneas, frontend 87%). El detalle está en Resultados de las pruebas.

## CI/CD y despliegue

- Los workflows de deploy (`deploy-backend.yml`, `deploy-frontend.yml`) usan `workflow_run` con las guardas correctas (evento push, rama main, mismo repo) y corren en runners de GitHub. Bien.
- `ci.yml`, `security.yml` y `keycloak-flow.yml` tienen `permissions: contents: read`, bien, pero corren en self-hosted para PRs (A1).
- El deploy de backend migra con `MIGRATION_DATABASE_URL` antes de desplegar; no vi un paso de rollback de migraciones. Con 36 migraciones, conviene que cada una sea compatible hacia atrás con la versión anterior del código.
- 62 ramas remotas: limpiar las mergeadas reduce ruido y superficie.

## Rendimiento

No medí carga, así que esto es revisión de código. El esquema tiene 17 índices y las consultas de acceso pasan por claves compuestas, lo que está bien. Riesgos a vigilar: las portadas en `bytea` (B5) inflan la base; el rate limit en memoria no sirve si un día hay más de un nodo; y `security.yml` ya controla el presupuesto de bundle y Lighthouse, lo que es un buen hábito. Los archivos de frontend de más de 1500 líneas probablemente terminan en chunks grandes; vale revisar el split por ruta.

## Documentación y experiencia de desarrollo

- **README desactualizado:** dice "Vite 5" (el frontend usa vite 8), menciona "keycloak/ (Docker + Railway)" y presenta Workers/Neon/Railway como ruta secundaria mientras sus workflows siguen activos.
- **Exceso de documentación de proceso:** `.planning/` tiene 518 archivos (13 MB) y en la raíz hay tres auditorías previas (`ANALISIS-REPO.md` de 103 KB, `codex-review.md`, `AUDITORIA-GEMINI.md`). Fueron útiles, pero hoy confunden sobre qué está vigente. Recomendación: mover las auditorías a `docs/audits/` con fecha y estado, y archivar `.planning/` fuera de la rama principal.
- **Peso del repo:** `docs/` pesa 74 MB (499 PNG de diseño) y hay un `node_modules` (incluido un `esbuild.exe` de Windows) que quedó en el historial alrededor del commit `bf3af0c2`. El pack total es de \~117 MB. Recomendación: Git LFS para imágenes y, si querés, `git filter-repo` para sacar `node_modules` del historial (implica reescribir historia y re-clonar).
- **Lo bueno:** `SELF-HOSTING.md`, `SELF-HOSTED-RUNNER.md`, `CI-COST.md` y el triage de gitleaks son muy detallados; pocos proyectos personales documentan así su operación.

## Modelo de datos y API

- Drizzle con 36 migraciones y un modelo viaje → destino → día → actividad, más tránsitos, hotel, colaboradores e invitaciones. Las claves foráneas compuestas evitan que se mezclen entidades de viajes distintos, que es el error clásico de IDOR en este tipo de app.
- Concurrencia optimista con `If-Match` en los PATCH (falta en los DELETE, B1).
- La API expone ids seriales; para la parte pública (M6) conviene usar sólo el slug o UUIDs.
- Respuestas de error consistentes y sin filtrar detalles internos.

## Resultados de las pruebas

Todo lo que corrí pasa: 12.887 tests en verde, typecheck sin errores y build de producción correcto. El linter no encontró bugs reales, sólo estilo. Corrido el 11 de diciembre de 2026 sobre `main`, con Node 22.23.5, `npm ci` y Postgres 16 local.

| Control | Resultado | Detalle |
| --- | --- | --- |
| `npm ci` | OK | 320 paquetes, sin errores de instalación |
| Typecheck backend (`tsc --noEmit`) | OK | 0 errores, modo estricto |
| Typecheck frontend (`tsc --noEmit`) | OK | 0 errores, modo estricto |
| Tests backend (vitest 2.1.9) | 4156 / 4156 | 124 archivos, 117 s; requieren un Postgres real |
| Tests frontend (vitest 5) | 8731 pasan, 8 omitidos | 316 archivos, 119 s |
| Cobertura backend | 90,4% líneas | 92,1% ramas, 92,5% funciones |
| Cobertura frontend | 87,0% líneas | 76,7% ramas, 80,8% funciones |
| Build frontend (`vite build`) | OK | 3,1 MB en `dist`; chunks más grandes: trip-edit 157 kB, leaflet 149 kB, aiPlanner 147 kB (sin comprimir) |
| Linter (Biome 2, reglas recomendadas) | 112 errores, 950 avisos | Revisé los errores: todos son falsos positivos o estilo |
| E2E Playwright (`tests/`) | No corrido | Necesita Keycloak, backend y navegadores |

Lo que sale de esto:

- **El build exige configurar la CSP.** Sin `VITE_API_URL` y `VITE_KEYCLOAK_URL` el build de producción falla a propósito (`CspConfigError`). Es un buen cierre por defecto.
- **Vite 8 avisa por la configuración.** `vite.config.ts` usa `__dirname` e imports sin extensión, que el cargador nativo de configuración (futuro default) no soporta. Conviene usar `import.meta.dirname` y agregar las extensiones.
- **El entorno de jsdom se crea 316 veces** y ocupa el 44% del tiempo de los tests de frontend. Con `pool: 'vmThreads'` en `vitest.config` el tiempo baja sin perder aislamiento.
- **Los errores del linter no son bugs:** `[^]` en regex de tests (válido en JS), una función llamada `fit` confundida con `fit()` de Jasmine, `document.cookie` usado a propósito para el aviso de passkeys, y 18 propiedades CSS duplicadas que son fallbacks. Lo más frecuente es estilo: 714 aserciones no nulas (`!`), 698 accesos con corchetes y 75 usos de `isNaN` global.
- **El backend no tiene `@vitest/coverage-v8`.** Para medir la cobertura del backend lo instalé en mi entorno sin tocar el lockfile. Agregarlo como dependencia de desarrollo permite medirla en CI.

## Otros controles revisados

Estos puntos los revisé a propósito y están bien resueltos, salvo lo que se indica.

- **IP del cliente detrás de proxies:** `backend/src/middleware/client-ip.ts` sólo lee `X-Forwarded-For` si `TRUSTED_PROXY_HOPS` es mayor que 0, valida y normaliza IPv4/IPv6, y agrupa IPv6 por /64 para el rate limit. Caddy usa `trusted_proxies_strict` y le reescribe a Keycloak `X-Forwarded-For` con la IP real (`snippets.caddy:94`), lo que evita que un cliente falsee su IP ante el brute-force detector. Pendiente: confirmar que `TRUSTED_PROXY_HOPS=2` coincide con la cadena real (Funnel o cloudflared, más Caddy); si sobra un salto, el rate limit se puede evadir con un header falso.
- **Exportar y borrar la cuenta:** existen exportación de datos y borrado de cuenta con tests (`account-export*.test.ts`, `account-delete.test.ts`), y 28 claves foráneas con `onDelete: 'cascade'`. Cumple lo esperable para datos personales.
- **Temas de Keycloak:** `?no_esc` aparece sólo en una lista blanca comentada (por ejemplo `login/template.ftl:63-67`, dentro de JavaScript ya escapado con `?js_string`), y hay un test e2e que verifica que no aparezca en otro lado (`idp-theme-escape-static`).
- **innerHTML en el frontend:** hay 50 asignaciones fuera de los tests. Las que interpolan valores (por ejemplo `widgets.ts:327`, `theme.ts:101`, `Navbar.ts:525`) sólo usan textos de traducción o íconos estáticos. No encontré ninguna que meta datos del usuario sin escapar (ver B3).
- **Concurrencia en borrados:** ningún DELETE de `trips.ts` exige If-Match (líneas 493, 613, 737, 876, 1082 y 1242), aunque los PATCH sí. Esto amplía B1 a todos los borrados.
- **Actions de GitHub:** todas las `uses:` están fijadas por SHA con el número de versión en un comentario. Bien hecho.

## Propuestas de mejora

Cada propuesta corresponde a un hallazgo y trae el cambio concreto. Son borradores para revisar: no apliqué nada en el repo.

### A1. Sacar los PRs de forks del servidor y aislar la red del runner

Primero, el guard en cada job que usa `vars.RUNNER` o `vars.RUNNER_LIGHT` de `ci.yml`, `security.yml` y `keycloak-flow.yml`. Un PR de un fork cae en un runner de GitHub:

```yaml
runs-on: ${{ (github.event_name == 'pull_request' && github.event.pull_request.head.repo.full_name != github.repository) && 'ubuntu-latest' || fromJSON(vars.RUNNER || '"ubuntu-latest"') }}
```

Segundo, cortar la red local para el usuario del runner con nftables. `IPAddressDeny` en la unidad no alcanza, porque los contenedores del Docker rootless corren bajo el servicio de usuario, fuera de ese cgroup. Una regla por UID cubre los dos casos:

```
table inet runner_jail {
  chain out {
    type filter hook output priority 0; policy accept;
    meta skuid "gh-runner" ip daddr { 127.0.0.0/8, 10.0.0.0/8, 172.16.0.0/12, 192.168.0.0/16, 100.64.0.0/10 } reject
    meta skuid "gh-runner" ip6 daddr { ::1, fc00::/7, fd7a:115c:a1e3::/48 } reject
  }
}
```

Antes de activarla hay que confirmar que ningún job necesite un servicio del host. Los Postgres y Keycloak que levanta el propio job dentro de Docker siguen funcionando, porque viven en el namespace de red de rootlesskit.

Tercero, actualizar `docs/SELF-HOSTED-RUNNER.md:13` para que diga que el repo es público y qué controles lo compensan.

### A2. Cerrar el secreto del historial

1. Rotar el secreto del cliente `japan-trip-worker` en cada Keycloak donde exista, o borrar el cliente si ya no se usa.
2. Confirmar en los `tfvars` de producción que `create_worker_client = false`.
3. Anotar fecha y alcance de la rotación en `docs/security/gitleaks-triage.md`, y dejar la entrada de `.gitleaksignore` sólo con esa referencia.
4. Opcional, una vez rotado: `git filter-repo --replace-text` sobre los tres archivos de `.planning/`, junto con la limpieza del peso del repo (ver Mantenibilidad), para hacer un solo reescrito de historia.

### A3. Consola de Keycloak sólo por la tailnet

En el hostname público, que el bloque de admin responda siempre 404, sin excepción por header:

```
@kc_admin path /auth/admin* /auth/realms/master*
respond @kc_admin 404
```

Y servir la consola en un puerto que sólo exista dentro de la tailnet, nunca por Funnel:

```bash
tailscale serve --bg --https=8443 http://127.0.0.1:28081
```

Completar con MFA obligatorio en el realm `master` (Authentication > Required actions > Configure OTP, o una política de passkey) y una prueba automática en `smoke.sh` que pida `/auth/admin/` desde afuera con `Tailscale-User-Login` falso y espere 404.

### A4. Actualizar Hono y probar el bypass

```bash
npm install -w backend hono@^4.13.16 @hono/node-server@^2.1.3
```

`@hono/node-server` 2.x es una versión mayor: revisar `src/server.ts` contra sus notas de cambio. Agregar un test de regresión:

```ts
it.each(['/api/trips%0A', '/api/trips%0D/1', '/api/trips/1%0A'])('rechaza %s sin token', async (path) => {
  const res = await app.request(path);
  expect(res.status).toBe(401);
});
```

### M1. Auditoría de dependencias y análisis estático en CI

Un job nuevo en `security.yml`, en runner de GitHub:

```yaml
  deps-audit:
    runs-on: ubuntu-latest
    permissions: { contents: read }
    steps:
      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1
      - run: npm audit --omit=dev --audit-level=high
      - run: npm audit --omit=dev --audit-level=high --prefix tests
```

Activar CodeQL desde Settings > Code security (configuración por defecto, JavaScript/TypeScript y Actions). En `dependabot.yml`, cambiar el `ignore` de mayores por un grupo semanal de herramientas de desarrollo para revisar a mano, y alinear vitest 5 y vite 8 también en el backend.

### M2. Menos permisos en el workflow de QA

Permisos en cero a nivel de workflow y sólo en el job que publica:

```yaml
permissions: {}
jobs:
  audit:
    permissions: { contents: read }
  publish:
    needs: audit
    permissions: { contents: write, issues: write, pull-requests: write }
```

Además, validar `new-bugs.json` con un esquema estricto (título de hasta 120 caracteres, cuerpo de hasta 4 KB, sin URLs fuera del dominio del sitio) antes de `gh issue create`, y crear los PRs con `--draft --label qa-bot`.

### M3. Backups cifrados

Cifrar antes de que el archivo salga del servidor, con una clave pública cuya privada no vive ahí:

```bash
tar -C "$dest" -cf - . | age -r "$BACKUP_AGE_RECIPIENT" > "$dest.tar.age"
rclone copy "$dest.tar.age" "$BACKUP_RCLONE_REMOTE/$stamp"
```

Y que `backup.sh` falle si `BACKUP_RCLONE_REMOTE` está definido sin `BACKUP_AGE_RECIPIENT`. Alternativa sin código: un remoto `rclone crypt`.

### M4. Keycloak endurecido por defecto

En `terraform/keycloak/variables.tf`:

```hcl
variable "frontend_dedicated_scope"    { default = true }
variable "frontend_full_scope_allowed" { default = false }
variable "client_policies_enabled"     { default = true }
```

Correr `terraform plan` contra producción antes de aplicar, para ver si algún rol del token desaparece y el frontend lo usaba. En `docker-compose.prod.yml`, fijar `ALLOWED_AZP: ${ALLOWED_AZP:-japan-trip-frontend}`.

### M5. Recuperación que no degrade passkeys

Para una cuenta con passkey, que el código por email lleve a registrar una passkey nueva (acción requerida `webauthn-register-passwordless`) en vez de fijar una contraseña. Si se mantiene la contraseña, sumar una espera de 24 horas con aviso por email y cierre de las sesiones abiertas al completar.

### M6. Privacidad del enlace público

Una columna `share_detail` en `trips` (`full` o `summary`, por defecto `summary`). En modo `summary`, `public.ts` omite `hotel`, `notes` y las fechas exactas, devuelve días relativos y redondea coordenadas de alojamiento a 2 decimales (alrededor de 1 km). Los ids seriales se reemplazan por índices de posición en la respuesta pública.

### M7. Noticias desde el backend

Un endpoint `GET /api/city-feed/news?city=` que pida el RSS a un upstream fijo con `redirect: 'error'`, cachee 15 minutos y devuelva JSON. Luego borrar `PROXIES` de `widgets.ts:155` y sacar `api.allorigins.win` y `corsproxy.io` de `connect-src` en `cspPlugin.ts`.

### M8 y M9. Infra fuera del repo e imágenes por digest

En `smoke.sh:54`, reemplazar el hostname real por `PUBLIC_HOST=<tu-host>.ts.net`. En `docker-compose.prod.yml`, fijar cada imagen como `postgres:16-alpine@sha256:…` y sumar el ecosistema `docker` a `dependabot.yml` para que proponga los cambios de digest.

### B1. If-Match también en los borrados

En cada DELETE de `trips.ts`, antes de borrar, el mismo chequeo que ya usan los PATCH:

```ts
const pre = await checkPrecondition(c, db, tripId, result.role, result.activity.version);
if (pre instanceof Response) return pre;
```

Con el frontend mandando `If-Match` en los borrados, un borrado sobre una versión vieja devuelve 412 en vez de pisar la edición de otro.

### Mantenibilidad

- **Validación de parámetros en un solo lugar.** Hoy cada handler repite `parseId` + `isNaN` + 400. Con `@hono/zod-validator`, que ya es dependencia:

```ts
const ids = z.object({ tripId: idSchema, destId: idSchema, dayId: idSchema, actId: idSchema });
tripsRoute.delete('/:tripId/destinations/:destId/days/:dayId/activities/:actId',
  zValidator('param', ids, invalidIdHook), async (c) => {
    const { tripId, destId, dayId, actId } = c.req.valid('param');
    // ...
  });
```

- **Partir `trips.ts`** (1508 líneas) en routers por entidad: `destinations.ts`, `days.ts`, `activities.ts`, `transits.ts`, `collaborators.ts`, montados con `tripsRoute.route()`. Igual para `tripDetail.ts` y `aiPlanner.ts` en el frontend.
- **Linter y formato.** Un `biome.json` en la raíz con las reglas recomendadas, desactivando por ahora `noNonNullAssertion` y `useLiteralKeys` (los 1400 avisos de estilo), y `biome ci` en el job de typecheck.
- **Cobertura con umbral.** En `vitest.config.ts` de cada paquete, partiendo de lo medido hoy:

```ts
coverage: {
  provider: 'v8',
  thresholds: {
    lines: 85, branches: 75,
    'src/auth/**': { lines: 95, branches: 90 },
    'src/middleware/**': { lines: 95, branches: 90 },
  },
}
```

- **Un solo runtime.** Si Workers ya no es producción, borrar `wrangler`, `wrangler.toml`, el build de Workers y `deploy-backend.yml`. Eso también saca la mayor parte de los avisos de desarrollo de `npm audit`.
- **Peso y orden del repo.** Pasar `docs/design/*.png` a Git LFS; mover las tres auditorías de la raíz a `docs/audits/AAAA-MM-DD-*.md`; archivar `.planning/` en una rama `archive/planning`; mover `uat-passkeys.spec.ts` a `tests/`; borrar las ramas remotas ya mergeadas; actualizar el README (Vite 8, Railway, estado de Workers).
- **Tests de frontend más rápidos.** `pool: 'vmThreads'` en `frontend/vitest.config.ts`, y `import.meta.dirname` más imports con extensión en `vite.config.ts` para el cargador nativo de Vite 8.

## Orden sugerido

1. Esta semana: confirmar la aprobación de PRs de forks y agregar el guard de fork (A1); rotar o borrar el cliente `japan-trip-worker` (A2); subir hono y @hono/node-server (A4).
2. Después: sacar la consola de admin del hostname público y activar MFA en `master` (A3); cifrar los backups externos (M3); `npm audit` y CodeQL en CI (M1).
3. Cuando haya tiempo: endurecer los defaults de Terraform (M4), opciones de privacidad del link público (M6), sacar los proxies CORS (M7), y la limpieza de mantenibilidad (linter, cobertura, refactor de rutas, peso del repo).
