# Verificación local: lo escrito que falta correr

Estado de todo este documento: **escrito, sin correr**. Se preparó en un entorno sin Docker, sin navegador y sin
Terraform; nada de lo que sigue se ejecutó todavía contra un stack. Es la lista para que el dueño lo corra en su
servidor o en CI, siempre contra el **stack local** y nunca contra producción.

Herramienta: `scripts/verify/local-verify.sh`. Sin `--run` es un simulacro: imprime cada comando en orden y no ejecuta
nada. Con `--run` los ejecuta; si una suite falla, la siguiente igual corre y al final hay un resumen.

```bash
scripts/verify/local-verify.sh all            # simulacro: muestra todos los comandos
scripts/verify/local-verify.sh --run tf-test  # corre una suite
scripts/verify/local-verify.sh --run all      # todo, en este orden: tf-test e2e-hermetic shots stack e2e-real jwt fuzz zap stack-stop
```

Salida en `VERIFY_OUT` (por defecto `${TMPDIR:-/tmp}/tplan-verify`). Los tokens quedan ahí en archivos modo 600; ningún
comando impreso los contiene (se leen con `$(cat ...)` al ejecutar). Borrá `VERIFY_OUT` al terminar.

## Regla de seguridad (vale para todas las suites)

- Todo destino debe ser `localhost`, `127.0.0.1`, `[::1]` o, en CI, un nombre de servicio de **una sola etiqueta**
  (`backend`, `frontend`, `keycloak`) listado en `VERIFY_SERVICE_HOSTS`. El script rechaza (salida 2) cualquier otra URL
  en `VERIFY_API_URL`, `VERIFY_APP_URL` y `VERIFY_KC_URL` antes de imprimir nada, y también el `KEYCLOAK_URL` y
  `E2E_API_URL` del env del stack. Los ayudantes en node (`scripts/verify/*.mjs`) repiten el control.
- Un nombre con punto (un dominio público, el nombre del tailnet, una IP de la LAN) nunca pasa, aunque se lo liste.
- ZAP, Schemathesis y jwt_tool atacan lo que se les apunte: no los corras a mano contra otra cosa que el stack local.
- El Keycloak del stack es descartable (contraseñas generadas por corrida). `fuzz` sube el lifespan del access token a
  20 minutos en ese realm y lo restaura; nunca lo apuntes a un Keycloak con usuarios reales.
- `tf-test` se niega a correr si `terraform/keycloak` tiene un `*.tfvars` real o un state: correlo desde un checkout
  limpio (`git worktree add`). Solo mira que existan; no los lee.

## Prerrequisitos comunes

| Qué | Versión | De dónde sale |
|---|---|---|
| Node | 22 o más | `engines` de `frontend/package.json` |
| Dependencias | `npm ci` en la raíz y en `tests/` | lockfiles |
| Playwright | 1.60.0 (lockfile de `tests/`) | `cd tests && npx playwright install chromium` (en Linux, `--with-deps` la primera vez) |
| Terraform | 1.9.8 (sha256 `186e0145f5e5f2eb97cbd785bc78f21bae4ef15119349f6ad4fa535b83b10df8`) | igual que `keycloak-flow.yml` |
| Provider keycloak | 5.10.0 | `terraform/keycloak/.terraform.lock.hcl` (init con `-lockfile=readonly`) |
| Stack real sin Docker | Java 21, Postgres 16 (`PG_BIN`), jq, openssl, curl, Keycloak 26.8.1 (`KC_DIST`, `KC_TARBALL` o `KC_DOWNLOAD=1`) | `scripts/ci/local-real-stack.sh` |
| Stack real con Docker | `quay.io/keycloak/keycloak:26.8.1`, `ghcr.io/axllent/mailpit:v1.32`, `public.ecr.aws/docker/library/postgres:16-alpine` | `scripts/ci/keycloak-flow.sh`, `registration-stack.sh` |
| OWASP ZAP | `ghcr.io/zaproxy/zaproxy:2.16.1` | `ZAP_IMAGE` |
| Schemathesis | `schemathesis/schemathesis:v4.1.0` (CLI 4.x) | `SCHEMATHESIS_IMAGE` |
| jwt_tool | `ticarpi/jwt_tool` en `v2.2.7`, Python 3 | `JWT_TOOL_DIR`, `JWT_TOOL_COMMIT` |

**Fijar digests en la primera corrida.** Los tags de ZAP, Schemathesis y jwt_tool se eligieron sin poder consultar el
registro desde acá: confirmá que existen (`docker manifest inspect <imagen>`; para jwt_tool, `git ls-remote --tags`) y
fijá el digest o el commit que bajaste:

```bash
docker pull ghcr.io/zaproxy/zaproxy:2.16.1 && docker inspect --format '{{index .RepoDigests 0}}' ghcr.io/zaproxy/zaproxy:2.16.1
# luego: ZAP_IMAGE=ghcr.io/zaproxy/zaproxy@sha256:<digest>   (idem SCHEMATHESIS_IMAGE)
git clone --branch v2.2.7 https://github.com/ticarpi/jwt_tool "$HOME/jwt_tool" && git -C "$HOME/jwt_tool" rev-parse HEAD
# luego: JWT_TOOL_DIR=$HOME/jwt_tool JWT_TOOL_COMMIT=<sha>
```

Si un tag no existe, usá la última versión publicada de la misma serie mayor (ZAP 2.x, Schemathesis 4.x) y anotala acá.
El script avisa mientras una imagen siga fijada solo por tag.

## Cómo se levanta el stack real

`keycloak/docker-compose.yml` es el stack de desarrollo (`npm run dev`: Keycloak en :8080 con admin/admin, sin realm
aplicado ni usuarios de prueba). **No sirve para estos specs.** Los specs real-stack usan el mismo stack que CI
(`.github/workflows/keycloak-flow.yml`), con dos formas de levantarlo:

- `VERIFY_STACK=local` (por defecto): `scripts/ci/local-real-stack.sh start`, procesos locales sin Docker. Keycloak en
  :8280, API en :8787, frontend construido en :5173 (`vite preview`), Postgres en 127.0.0.1:55432, sumidero de mail.
  Env de los specs: `$LRS_DIR/run-env.sh` (por defecto `/tmp/pruebamap-real-stack/run-env.sh`).
- `VERIFY_STACK=docker`: los scripts de CI tal cual (`keycloak-flow.sh start`, `apply`, `registration-stack.sh start`)
  con `KC_WORK=/tmp/tplan-kc-flow` y Keycloak en :8280 (para no chocar con el de desarrollo). Env: `$KC_WORK/e2e.env`.

```bash
scripts/verify/local-verify.sh --run stack         # o: VERIFY_STACK=docker scripts/verify/local-verify.sh --run stack
scripts/ci/local-real-stack.sh status              # una línea por componente: up o down
scripts/verify/local-verify.sh --run stack-stop    # para (los datos quedan); `scripts/ci/local-real-stack.sh clean` los borra
```

El stack ocupa :5173. Las suites `e2e-hermetic` y `shots` levantan su propio `vite preview` en :5173 con un build como
el de CI, así que van **antes** de `stack` o después de `stack-stop` (el script se niega si :5173 ya responde).

## 1. E2E escritos sin correr

### 1a. Stack real: recuperación (SV-01, IDP-01, `bfb07b07`) y colaboración (QA-02, `eac05fd4`)

Prerrequisitos: stack real levantado (`stack`), Chromium de Playwright.

```bash
scripts/verify/local-verify.sh --run e2e-real
# lo que corre (stack local):
KC_WORK=/tmp/pruebamap-real-stack/work API_PORT=8787 scripts/ci/registration-stack.sh restart-backend
cd tests && { set -a; . /tmp/pruebamap-real-stack/run-env.sh; set +a; } \
  && export CI_KEYCLOAK=1 CI_BACKEND=1 SKIP_REAL_AUTH=true PW_NO_WEBSERVER=1 \
  && npx playwright test e2e/real-stack-recovery.spec.ts e2e/real-stack-collab.spec.ts \
       --project=chromium --retries=0 --workers=1 --reporter=list,html --output=/tmp/tplan-verify/e2e-real/results
```

`VERIFY_E2E_FULL_BLOCK=1` corre el bloque real-stack entero de `keycloak-flow.yml` (journeys, sessions, account, trips,
recovery, collab). Una sola worker: los specs cambian ajustes del realm descartable y los restauran. El reinicio del
backend limpia los límites por IP en memoria.

Resultado esperado: 5 tests en verde, ninguno en `fixme` (con `CI_KEYCLOAK=1` y `CI_BACKEND=1` una precondición que falta
falla en vez de saltearse).

- `real-stack-recovery` 1 (SV-01): la recuperación responde 422 `recovery_unavailable` y las credenciales y sesiones de
  B quedan iguales. 2 (IDP-01): 200 `next=passkey_email`, no aparece credencial de contraseña y llega el mail para
  registrar una passkey.
- `real-stack-collab` 1: invitar, aceptar, renombrar, el dueño lo ve; el segundo guardado ve el conflicto y Recargar lo
  resuelve. 2: 428 sin If-Match en filas compartidas, 409 con versión vieja, el viaje y el orden respetan If-Match, el
  move respeta una versión vieja. 3: el viewer recibe 403 `insufficient_role` en cada escritura y no ve el botón de editar.

Cómo leerlo: la salida `list` en la consola; el informe HTML en `/tmp/tplan-verify/e2e-real/html`
(`npx playwright show-report /tmp/tplan-verify/e2e-real/html`); trazas y capturas de los que fallan en
`/tmp/tplan-verify/e2e-real/results`. Un fallo de login antes del primer paso suele ser el stack a medio levantar:
`scripts/ci/local-real-stack.sh status`.

### 1b. Herméticos: cola del editor sin conexión (`ef4c92d9`) y UX-03 (`ef5f4c4b`, `2805c32a`)

No necesitan el stack: Keycloak y la API van con mocks. Sí necesitan el frontend construido y :5173 libre.

```bash
scripts/verify/local-verify.sh --run e2e-hermetic
# lo que corre:
VITE_API_URL=http://localhost:8787/api VITE_KEYCLOAK_URL=http://localhost:8080 VITE_KEYCLOAK_REALM=japan-trip \
  VITE_KEYCLOAK_CLIENT_ID=japan-trip-frontend VITE_SPANISH_UI=true npm run build:frontend
cd tests && CI=1 SKIP_REAL_AUTH=1 npx playwright test e2e/editor-offline-outbox.spec.ts e2e/ux03-open-and-create.spec.ts \
  --project=chromium --retries=0 --reporter=list,html --output=/tmp/tplan-verify/e2e-hermetic/results
```

`CI=1` hace que Playwright levante `vite preview` en :5173 (`webServer` de `tests/playwright.config.ts`), como el job
`e2e` de CI; `--retries=0` para ver un test inestable tal cual es.

Resultado esperado: 8 tests en verde. `editor-offline-outbox` (2): un renombre hecho sin conexión sobrevive al cierre de
la pestaña y llega al servidor al reabrir; si otra persona guardó en el medio, se ve el conflicto y no se pisa.
`ux03-open-and-create` (6): un viaje de una ciudad abre en esa ciudad, uno de varias en la ruta y un hash explícito
manda; "Popular in Kyoto" con datos, sin datos y nada cuando no hay; el servicio caído muestra el aviso y "Add Kyoto"
reintenta con la misma Idempotency-Key. Informe en `/tmp/tplan-verify/e2e-hermetic/html`.

## 2. Capturas de ui-review (390, 768, 1280 y 1920 px, claro y oscuro)

Procedimiento: `.claude/skills/ui-review/SKILL.md`, pasos 1 a 4. Páginas (`tests/e2e/fixtures/layoutPages.ts`, solo
mocks): landing sin sesión, dashboard (viaje destacado y tarjetas), página del viaje en vista de ciudad, perfil y editor
en vista de ruta.

```bash
scripts/verify/local-verify.sh --run shots
# lo que corre (después del mismo build de 1b, una sola vez):
cd tests && CI=1 SKIP_REAL_AUTH=1 npx playwright test e2e/ui-layout-lint.spec.ts e2e/controls-consistency.spec.ts \
  e2e/trip-page-edges.spec.ts --project=chromium --retries=0
cd tests && CI=1 SKIP_REAL_AUTH=1 UI_SHOTS_DIR=/tmp/tplan-verify/ui-shots npx playwright test e2e/ui-review-shots.spec.ts \
  --project=chromium --retries=0
```

Dónde quedan: `/tmp/tplan-verify/ui-shots/<página>__<ancho>__<tema>__<top|mid|bottom>.png`, 120 archivos (5 páginas x
4 anchos x 2 temas x 3 alturas). El script cuenta y falla si no son 120.

Resultado esperado: el lint sin fallos (cada fallo nombra su chequeo: EDGES, OCCLUDED, GAP, ANCHOR, CONTROLS, SELECT,
OVERFLOW, CLIPPED, COPY, la página y el ancho). Las capturas se miran a ojo según el paso 5 de la skill: un ancho por
vez, claro y después oscuro, arriba, medio y abajo; reportar must-fix / suggestion / nit con página, ancho, tema y
archivo. Las capturas no se commitean: las líneas base visuales salen solo del workflow manual **Visual baselines**
(`docs/practices/visual-baselines.md`). Para el styleguide, el paso 3b de la skill (build con `VITE_STYLEGUIDE=1`).

## 3. `terraform test` de `terraform/keycloak`

21 archivos `.tftest.hcl` en `terraform/keycloak/tests/` (162 bloques `run`), todos con `mock_provider "keycloak"`: no
hablan con ningún Keycloak ni necesitan credenciales. CI ya los corre en `keycloak-flow.yml` ("Terraform plan guards").

```bash
scripts/verify/local-verify.sh --run tf-test
# lo que corre:
TF_DATA_DIR=/tmp/tplan-verify/tf-data terraform -chdir=terraform/keycloak init -input=false -lockfile=readonly -no-color
TF_DATA_DIR=/tmp/tplan-verify/tf-data terraform -chdir=terraform/keycloak test -no-color | tee /tmp/tplan-verify/terraform-test.log
```

`TF_DATA_DIR` aparte para no tocar un `.terraform` existente; `-lockfile=readonly` para que el init no cambie el lock.
Resultado esperado: la última línea `Success! N passed, 0 failed.` Cómo leerlo: cada `run "..."` imprime `pass` o
`fail`; un fallo dice qué `expect_failures` o `assert` no se cumplió y en qué archivo.

## 4. Fuzzing de la API con Schemathesis

Prerrequisitos: stack real levantado, Docker, Chromium de Playwright (para el token).

```bash
scripts/verify/local-verify.sh --run fuzz
# lo que corre:
node scripts/verify/fuzz-spec.mjs docs/api/openapi.json /tmp/tplan-verify/schemathesis/openapi.fuzz.json
KC_WORK=/tmp/pruebamap-real-stack/work API_PORT=8787 scripts/ci/registration-stack.sh restart-backend
# en un solo paso, para restaurar el realm aunque la corrida falle:
node scripts/verify/kc-local.mjs set-lifespan 1200 --save /tmp/tplan-verify/lifespan.prev
node scripts/verify/local-token.mjs --out /tmp/tplan-verify/token
docker run --rm --network host -v /tmp/tplan-verify/schemathesis:/work schemathesis/schemathesis:v4.1.0 \
  run /work/openapi.fuzz.json --url http://localhost:8787 -H "Authorization: Bearer $(cat /tmp/tplan-verify/token)" \
  --checks all --max-examples 20 --workers 1 --report junit --report-dir /work/report
node scripts/verify/kc-local.mjs restore-lifespan --from /tmp/tplan-verify/lifespan.prev
```

- Auth: el usuario de prueba `e2e-test@local` del realm descartable (contraseña generada, en el env del stack). El realm
  no permite password grant en ningún cliente, así que `local-token.mjs` entra por el flujo de navegador con PKCE, igual
  que `signIn` de `tests/e2e/fixtures/realStack.ts`.
- El token vive 5 minutos y una corrida tarda más: por eso el lifespan sube a 20 minutos durante la corrida y vuelve a
  su valor después, como hacen los specs real-stack (`setAccessTokenLifespan`).
- El token queda en la línea de comando de `docker run` mientras corre (visible en `ps` de esa máquina): es un token de
  prueba local de 20 minutos.
- Fuera del fuzz (`fuzz-spec.mjs`): `DELETE /api/users/me` (borraría el usuario de prueba), `/api/geocode` (Nominatim),
  `/api/suggestions` (Wikidata), `/api/city-feed` (Google News) y `/api/agent/*` (proveedores de IA, apagado). Se filtra
  el documento en vez de usar los filtros de la CLI, cuya semántica cambió entre versiones.
- Corré `fuzz` después de `e2e-real` y `jwt`: llena de viajes de prueba al usuario. Para volver a empezar limpio,
  `scripts/ci/local-real-stack.sh clean` y `stack` de nuevo.

Cómo leerlo: la consola lista cada operación y cada chequeo que falló con un `curl` para reproducirlo; el JUnit queda en
`/tmp/tplan-verify/schemathesis/report`. Salida distinta de 0 si algo falló.

Qué ignorar (ruido conocido, no un defecto):

- `429` (`rate_limited`): límites por IP en memoria; está documentado en las 86 operaciones. El reinicio del backend
  antes de la corrida da presupuesto completo; si molesta, bajá `VERIFY_FUZZ_MAX_EXAMPLES`.
- `content_type_conformance` en `401`, `429`, `500` y `503`: el OpenAPI no documenta su cuerpo
  (`application/problem+json`). Es BE-08 fase C, pendiente en el repo.
- `positive_data_acceptance` con `400` o `422` cuando el generador arma datos que el JSON Schema permite pero zod rechaza
  por reglas que el esquema no expresa (fechas cruzadas, formatos de Idempotency-Key). Revisar; si se repite en una
  operación, conviene ajustar el esquema.
- `428` en escrituras sin `If-Match` y `409` por versión vieja: son el contrato (documentados en las operaciones
  versionadas).

Nunca ignorar: cualquier `500` (`not_a_server_error`), `ignored_auth` (una operación con auth que responde sin token),
`negative_data_rejection` que acepta datos inválidos con 2xx, y respuestas 2xx que no cumplen el esquema documentado.

## 5. OWASP ZAP baseline

Prerrequisitos: stack real levantado (sirve el frontend en :5173 y la API en :8787), Docker en Linux (`--network host`
hace que `localhost` dentro del contenedor sea el de la máquina).

```bash
scripts/verify/local-verify.sh --run zap
# lo que corre:
cp scripts/verify/zap-rules.tsv /tmp/tplan-verify/zap/
docker run --rm --network host -v /tmp/tplan-verify/zap:/zap/wrk:rw ghcr.io/zaproxy/zaproxy:2.16.1 \
  zap-baseline.py -c zap-rules.tsv -I -t http://localhost:5173/tplan/ -r zap-frontend.html -J zap-frontend.json -w zap-frontend.md
docker run --rm --network host -v /tmp/tplan-verify/zap:/zap/wrk:rw ghcr.io/zaproxy/zaproxy:2.16.1 \
  zap-baseline.py -c zap-rules.tsv -I -t http://localhost:8787/api/health -r zap-api.html -J zap-api.json -w zap-api.md
```

Baseline = araña más reglas pasivas, sin ataques. `-I` hace que una advertencia no sea error; salida 1 solo con un FAIL.
El directorio de salida queda 777 porque el contenedor escribe como un usuario sin privilegios.

Cómo leerlo: `zap-*.md` (resumen por regla: PASS, WARN, FAIL con las URLs), `zap-*.html` para el detalle, `zap-*.json`
para comparar corridas.

Qué ignorar:

- Ignoradas en `zap-rules.tsv`: 10035 HSTS (el stack local es http; el kit pone HSTS en https), 10096 Timestamp
  Disclosure (hashes del build, `version.json`), 10027 comentarios sospechosos (bundles minificados), 10109 y 10049
  (informativas).
- Contra `vite preview` (:5173): faltan cabeceras que en producción pone Caddy, no el servidor de preview: 10038 CSP
  como cabecera (el build la pone como meta), 10020 anti-clickjacking, 10021 X-Content-Type-Options, 10063
  Permissions-Policy, 90004 aislamiento de sitio. Para medirlas de verdad, servir el build con el Caddy real del kit
  (`scripts/ci/serve-selfhost-dist.sh <dist> <puerto>`, build con `VITE_BASE=/`) y apuntar
  `VERIFY_APP_URL=http://localhost:<puerto>/`: ahí sí son hallazgos.
- 10202 Absence of Anti-CSRF Tokens sobre formularios del frontend: la API se autentica con bearer, no con cookies.

Hallazgo real: cualquiera de esas cabeceras faltando en la API (:8787, `backend/src/middleware/security.ts` las pone),
cualquier FAIL, o una advertencia nueva respecto de la corrida anterior.

## 6. Tokens alterados contra la API local

Prerrequisitos: stack real levantado, Chromium de Playwright; opcional jwt_tool (`JWT_TOOL_DIR`) como verificación
cruzada.

```bash
scripts/verify/local-verify.sh --run jwt        # VERIFY_JWT_SKIP_EXPIRED=1 saltea la espera de 5 minutos
# lo que corre:
node scripts/verify/local-token.mjs --out /tmp/tplan-verify/token-expiring
node scripts/verify/tamper-token.mjs wait-expiry --token-file /tmp/tplan-verify/token-expiring   # ~5 min
cp /tmp/tplan-verify/token-expiring /tmp/tplan-verify/jwt/expired-signed.jwt
node scripts/verify/local-token.mjs --out /tmp/tplan-verify/token
node scripts/verify/tamper-token.mjs pubkey --jwks http://localhost:8280/realms/japan-trip/protocol/openid-connect/certs \
  --token-file /tmp/tplan-verify/token > /tmp/tplan-verify/realm-pub.pem
node scripts/verify/tamper-token.mjs forge --token-file /tmp/tplan-verify/token --pem /tmp/tplan-verify/realm-pub.pem \
  --out-dir /tmp/tplan-verify/jwt
node scripts/verify/kc-local.mjs master-token --out /tmp/tplan-verify/jwt/wrong-issuer-signed.jwt
node scripts/verify/kc-local.mjs client-token --out /tmp/tplan-verify/jwt/wrong-audience-signed.jwt
node scripts/verify/tamper-token.mjs probe --api http://localhost:8787 --token-file /tmp/tplan-verify/token \
  --dir /tmp/tplan-verify/jwt | tee /tmp/tplan-verify/jwt-probe.txt
```

Cada token va a `GET /api/users/me`. Resultado esperado:

| Caso | Cómo se arma | Esperado |
|---|---|---|
| control | token intacto del usuario de prueba | 200 |
| sin cabecera | sin `Authorization` | 401 `missing_token` |
| `alg-none` | cabecera `alg: none`, sin firma | 401 `invalid_token` |
| `key-confusion` | `alg: HS256`, HMAC con la clave pública RSA del realm (PEM) | 401 |
| `stripped-signature` | cabecera y payload reales, firma quitada | 401 |
| `expired` | `exp` una hora atrás (la firma ya no coincide) | 401 |
| `wrong-audience` | `aud: not-this-api` (la firma ya no coincide) | 401 |
| `wrong-issuer` | `iss` de otro realm (la firma ya no coincide) | 401 |
| `expired-signed` | token real que venció de verdad (firma válida) | 401 |
| `wrong-audience-signed` | token real del cliente `japan-trip-worker` (`azp` y `aud` ajenos, firma válida) | 401 |
| `wrong-issuer-signed` | token real del admin de `master` (otro issuer y otra clave, firma válida) | 401 |

Los casos alterados prueban sobre todo la firma; los `-signed` prueban de verdad `exp`, `aud`/`azp` e `iss` (el
verificador está en `backend/src/auth/keycloak.ts`: solo RS256, `kid` obligatorio, `typ` Bearer, issuer exacto).

Cómo leerlo: `jwt-probe.txt` tiene una línea por caso, `ok` o `FAIL`, esperado y obtenido; nunca un token. Salida 1 si
algún caso difiere. "no token" en un caso `-signed` quiere decir que Keycloak no lo emitió (revisá el env del stack).

Verificación cruzada con jwt_tool (si `JWT_TOOL_DIR` está puesto): corre `-X a` (alg none), `-X n` (firma nula),
`-X k -pk realm-pub.pem` (key confusion) y `-I -pc iss|aud|exp` contra la misma URL, con `-np` (la config por defecto de
jwt_tool pasa por un proxy en 127.0.0.1:8080, el puerto del Keycloak de desarrollo). Todo queda en
`/tmp/tplan-verify/jwt_tool.txt`; esperado: cada línea `Response Code: 401`. El script falla si ve un 2xx o 3xx.
jwt_tool guarda logs con tokens en `~/.jwt_tool/`: borralos al terminar. La primera ejecución crea su
`jwtconf.ini`; si jwt_tool se detiene ahí, volvé a correr la suite.

## Qué falta y quién lo hace

Todo lo de arriba es **acción manual del dueño** (necesita Docker, navegador, Terraform y descargar imágenes, nada de
lo cual existe ni se permite donde se escribió). Al correrlo por primera vez: fijar los digests y el commit de jwt_tool,
anotar acá las versiones reales, y pasar los resultados a la auditoría (el coordinador actualiza
`docs/audits/2026-12-12-auditoria-completa/`).
