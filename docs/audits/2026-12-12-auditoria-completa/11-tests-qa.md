# Tests y QA

Resumen. La suite es grande y, en general, seria: unos 12.900 tests unitarios (backend con Postgres real por worker, frontend con Vitest y jsdom) y unas 7.660 instancias de E2E en Playwright repartidas en 11 proyectos, con fakes guiados por contrato (`contracts/*.json`, respuesta 599 para lo no modelado) y una batería "real-stack" contra Keycloak, backend y Postgres de verdad. En esta auditoría corrí contra el stack local los 66 tests real-stack y de contrato de Chromium (`real-stack-journeys`, `-sessions`, `-account`, `-trips`, `contract-api`, `contract-idp` y `fake-fidelity`): todos pasaron, con 0 reintentos y 1 worker. También corrí una muestra hermética de 121 tests con 2 workers: pasaron 101 y fallaron 20, todos por entorno y explicados en QA-04. Un sondeo de flakiness con `--repeat-each=3` sobre los specs de resiliencia y colaboración dio 132 de 132 en verde.

Los problemas importantes no están en la cantidad sino en lo que la suite **no** ve:
- El fake con estado más usado (`mockTripStore`) responde distinto que el backend real en la concurrencia optimista: no manda 428 ni 400 `invalid_if_match`, no pone ETag y no modela roles, y nada verifica que coincida con el real (QA-01).
- No hay un solo E2E real con dos usuarios colaborando sobre el mismo viaje (QA-02).
- Las aserciones de axe de 7 specs nunca se ejecutan en ningún job de CI: quedan como `fixme` y el job da verde (QA-03).

Además, varias piezas de soporte asumen Keycloak en `localhost:8080`, y con el stack local en 8280 eso rompe 20 tests (QA-04). Hay fugas de hermeticidad y helpers de mail que se pisan entre workers. Del lado unitario, correr con jsdom global cuesta el doble de tiempo en los archivos que no tocan el DOM: lo medí (QA-10).

## Hallazgos

### Alto

#### QA-01. `mockTripStore` diverge del backend en las precondiciones (If-Match) y no tiene verificación de fidelidad

**Dónde**
- `tests/e2e/fixtures/mockTripStore.ts:204-211`: `staleWrite` y `stale`.
- `tests/e2e/fixtures/mockTripStore.ts:385`: PUT del hotel.
- La referencia real está en `backend/src/routes/preconditions.ts` (líneas 1-80) y se usa en `backend/src/routes/trips.ts`: PATCH de destino (593), día (717), actividad (856), PUT de hotel (1063) y PATCH de tramo (1223).
- `tests/e2e/fake-strictness.spec.ts:70` sólo prueba que una ruta inventada da 599.
- `tests/e2e/fake-fidelity.spec.ts:15` importa `emptyTrip` y nada más.

**Por qué importa.** El backend real tiene tres respuestas distintas:
- 400 `invalid_if_match` cuando el header está mal formado.
- 409 `stale_trip` cuando la versión es vieja.
- 428 `precondition_required` cuando falta el header y quien escribe es editor, o es el dueño de un viaje que tiene editores.

Además devuelve `ETag`. El fake, en cambio:
- trata cualquier header distinto como 409, incluido uno mal formado;
- **acepta siempre una escritura sin header**, así que nunca da 428;
- no setea `ETag`;
- responde igual a cualquier usuario sobre cualquier viaje, sin dueño ni roles.

Lo usan directamente 27 specs, y muchos más a través de `budgetHelpers.ts`, `mobileScreens.ts`, `layoutPages.ts` y `demoTrip.ts`. Hay dos regresiones típicas que pasarían en verde en todo el carril hermético:
1. Que el editor deje de mandar `If-Match` en alguna escritura. En producción eso falla con 428 apenas el viaje tiene un colaborador.
2. Que el frontend arme mal el header, por ejemplo sin comillas, y reciba 400 en vez de 409.

`contract-api.spec.ts` sí corre contra el backend real, pero `contracts/api-fidelity.json` no modela ningún caso de precondición. Hoy nadie compara la semántica del fake con la del real.

**Cómo arreglarlo.** Primero, modelar las precondiciones en el contrato compartido, así las verifican las dos puntas:

```jsonc
// contracts/api-fidelity.json (sección nueva)
"preconditions": [
  { "id": "malformed", "write": "PATCH /trips/{trip}/destinations/{dest}", "ifMatch": "7",       "as": "owner",  "status": 400, "code": "invalid_if_match" },
  { "id": "stale",     "write": "PATCH /trips/{trip}/destinations/{dest}", "ifMatch": "\"0\"",   "as": "owner",  "status": 409, "code": "stale_trip" },
  { "id": "missing-editor", "write": "PATCH /trips/{trip}/destinations/{dest}", "ifMatch": null, "as": "editor", "status": 428, "code": "precondition_required" },
  { "id": "ok-etag",   "write": "PATCH /trips/{trip}/destinations/{dest}", "ifMatch": "current", "as": "owner",  "status": 200, "etag": true }
]
```

Segundo, que `contract-api.spec.ts` recorra esa lista contra el backend real (con `createTripViaApi` y un segundo usuario invitado) y que `fake-fidelity.spec.ts` recorra la misma lista contra `mockTripStore`. Tercero, implementar en el fake lo que falta:

```ts
// mockTripStore.ts: reemplaza staleWrite/stale
type Pre = { status: 400 | 409 | 428; code: string } | null;
const IF_MATCH = /^"(\d+)"$/;
const precondition = (row: { version?: unknown } | null | undefined, role: 'owner' | 'editor', hasEditors: boolean): Pre => {
  const sent = req.headers()['if-match'];
  if (sent === undefined) return role === 'editor' || hasEditors ? { status: 428, code: 'precondition_required' } : null;
  const m = IF_MATCH.exec(sent);
  if (!m) return { status: 400, code: 'invalid_if_match' };
  return row && Number(m[1]) !== Number(row.version ?? 1) ? { status: 409, code: 'stale_trip' } : null;
};
// y en cada 200 de escritura: headers: { etag: `"${row.version}"` }
```

El rol y `hasEditors` salen de una opción nueva, `options.as = { role, hasEditors }`. Su valor por defecto es `owner` sin editores, para no romper los specs actuales.

**Esfuerzo:** M.

#### QA-02. No hay E2E real de colaboración ni de concurrencia entre dos usuarios

**Dónde**
- `tests/e2e/real-stack-trips.spec.ts` sólo prueba el aislamiento: el usuario B recibe 404.
- Los únicos tests de colaboración son con fakes: `collab-fakes.spec.ts`, `trip-edit-resilience.spec.ts`, `mobile-change-queue.spec.ts` y `transit-fake.spec.ts`.
- `tests/e2e/fixtures/collabRoutes.ts:2-4` lo dice explícitamente: "keep no state".
- Escrituras del backend que no piden versión: PATCH del viaje (`backend/src/routes/trips.ts:424`), `move` (904) y `reorder` (943).

**Por qué importa.** La colaboración (invitar, aceptar, roles, 409 y 428 entre personas) es el flujo de negocio con más estado y más fácil de romper entre capas. En el backend está bien cubierta (`collaboration-matrix.test.ts` y los tests de `idor`). Lo que nadie prueba es el recorrido completo: el editor ve el 409 que provocó otro usuario real, el banner aparece y la recarga resuelve el conflicto. Ese recorrido sólo se ejecuta contra `collabRoutes`, que no tiene estado y nunca responde 403 por rol.

Además, el PATCH del viaje, `move` y `reorder` aceptan escrituras sin versión. Si eso es una decisión de diseño (last-write-wins en metadatos y orden), hoy no hay ningún test que la fije. Si no lo es, se pierden actualizaciones sin aviso.

No repito B1 del informe anterior, que trata sobre DELETE. Esto es la falta de prueba del comportamiento, cualquiera sea la decisión.

**Cómo arreglarlo.** Agregar un spec real-stack con dos contextos y dos usuarios verificados, que reutilice los helpers de `fixtures/realStackApp.ts`:

```ts
// tests/e2e/real-stack-collab.spec.ts
test('editor y dueño editan el mismo destino: el segundo ve stale_trip y recupera', async ({ browser, request, baseURL, browserName }) => {
  await requireRealStack(request, browserName, baseURL);
  const owner = await newBrowserContext(browser), editor = await newBrowserContext(browser);
  const [po, pe] = [await owner.newPage(), await editor.newPage()];
  for (const p of [po, pe]) await stubMapThirdParty(p);            // ver QA-07: mejor a nivel context
  const bo = trackBearer(po), be = trackBearer(pe);
  await signUpVerified(po, ownerEmail, setEmailVerified);
  await signUpVerified(pe, editorEmail, setEmailVerified);
  const tripId = await createTripViaApi(request, await bearerOf(bo), 'Colab real');
  await request.post(`${API}/api/trips/${tripId}/collaborators`, { headers: auth(bo), data: { email: editorEmail, role: 'editor' } });
  const inv = (await (await request.get(`${API}/api/trips/invitations`, { headers: auth(be) })).json()).data[0];
  await request.post(`${API}/api/trips/invitations/${inv.id}/accept`, { headers: auth(be) });

  await po.goto(`trip-edit.html?tripId=${tripId}#route`); await pe.goto(`trip-edit.html?tripId=${tripId}#route`);
  await renameFirstDestination(po, 'Kioto A');                     // guarda, versión 2
  await renameFirstDestination(pe, 'Kioto B');                     // todavía tiene la versión 1
  await expect(pe.getByRole('alert')).toContainText(/someone else changed|otra persona/i);
  // y la verificación de API: un PATCH del editor sin If-Match da 428
  const r = await request.patch(`${API}/api/trips/${tripId}/destinations/${destId}`, { headers: auth(be), data: { city_name: 'x' } });
  expect(r.status()).toBe(428);
});
```

Sumar dos casos más:
1. Un test que fije la política de lost update del PATCH del viaje y de `reorder`, sea la que sea.
2. Un test de rol: un `viewer` que intenta escribir recibe 403 y la UI no ofrece el control.

Va en `keycloak-flow.yml`, dentro del bloque real-stack, con `--workers=1`.

**Esfuerzo:** M.

#### QA-03. Las aserciones de axe de 7 specs no corren en ningún job de CI y el job da verde

**Dónde**
- Los `test.fixme(!AXE, ...)` están en:
  - `ai-planner-flow.spec.ts:278`
  - `budget-es.spec.ts:151`
  - `landing-es.spec.ts:102`
  - `language-switch.spec.ts:101`
  - `pages-a11y.spec.ts:134`
  - `trip-edit-es.spec.ts:138`
  - `idp-passkey-first-render.spec.ts:297`
- El job principal es `.github/workflows/ci.yml:221` y no instala axe.
- axe sólo se instala en `ci.yml:283` (para `styleguide.spec.ts`) y en `security.yml:73`, que corre únicamente `registration-ui-a11y`, `editor-a11y`, `budget-a11y` e `idp-theme-render` (`security.yml:105`).
- `tests/package.json` no declara `axe-core`.

**Por qué importa.** `fixme` es la forma correcta de no ocultar una precondición, y `e2e-hygiene.test.ts` lo exige, pero el efecto práctico es el mismo que un skip. Las páginas logueadas en español, el cambio de idioma, el flujo del planificador con IA y el primer render del passkey en el IdP nunca pasan por axe en CI. Una regresión serious o critical ahí entra sin que nadie la vea. Encima, cada spec trae su propio cargador de axe, con su lista de `candidates` y su `require.resolve`: hay 12 copias del mismo patrón.

**Cómo arreglarlo.**
1. Declarar la dependencia y usar la integración oficial:

```bash
cd tests && npm i -D @axe-core/playwright@4.11.0   # versión fija; trae axe-core
```

2. Crear un fixture único:

```ts
// tests/e2e/fixtures/axe.ts
import AxeBuilder from '@axe-core/playwright';
import { expect, type Page } from '@playwright/test';
export async function expectNoSeriousA11y(page: Page, include?: string) {
  const b = new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21aa', 'wcag22aa']);
  if (include) b.include(include);
  const { violations } = await b.analyze();
  const bad = violations.filter((v) => v.impact === 'serious' || v.impact === 'critical');
  expect(bad.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(' ')).join(', ')}`)).toEqual([]);
}
```

3. Borrar los `fixme(!AXE)` y los cargadores ad hoc.

Mientras eso no esté, hay una alternativa mínima: exportar `AXE_CORE_PATH` en el job de `ci.yml:221` después de un `npm i --no-save axe-core@4.12.1`. Y agregar a `e2e-hygiene.test.ts` una regla que falle si algún `fixme` depende de una variable de entorno que ningún workflow define.

**Esfuerzo:** S.

### Medio

#### QA-04. El soporte de tests asume Keycloak en `localhost:8080`: con el stack en 8280 fallan 20 de 20 tests de sesión con fakes

**Dónde**
- `tests/e2e/fixtures/mockSessionIdp.ts:46-47` (`const KC = /:8080\//; const IDP_PORT = 8080;`) y `:260`.
- `tests/e2e/fixtures/kc-login-helper.ts:19` (`waitForURL(/localhost:8080/)`) y también `:54` y `:63` (`/localhost:5173/`).
- `tests/e2e/fake-fidelity.spec.ts:263` (`const KC = 'http://localhost:8080'`).

**Por qué importa.** Corrí `session-401.spec.ts` y `session-lifecycle.spec.ts`: fallaron 20 de 20. En el snapshot de error se ve la página "My Trips" con "Sign in": keycloak-js le preguntó al Keycloak real en 8280, que la regex del fake no intercepta, y quedó deslogueado. Clasificación: **entorno y acople del test**, no bug de la app.

Pasa lo mismo, por diseño, con los otros specs que usan `mockSessionIdp`: `session-recovery`, `session-401-new-device`, `session-checking-notice`, `home-session-recovery` y los `mobile-*` de sesión. `kc-login-helper` sólo funciona si Keycloak y el frontend están en esos puertos exactos.

Hoy no se ve porque CI construye con 8080 y `run-env.sh` define `SKIP_REAL_AUTH`. Pero cualquier desarrollador con otro puerto, o un entorno efímero por PR, ve fallar 20 o más tests sin pista alguna. El fake sí avisa en `:217`, pero sólo en el modo de servidor propio.

**Cómo arreglarlo.** Derivar el origen de la misma variable que usa el build:

```ts
// fixtures/env.ts
export const KC_ORIGIN = new URL(process.env.KEYCLOAK_URL ?? process.env.VITE_KEYCLOAK_URL ?? 'http://localhost:8080').origin;
export const APP_ORIGIN = new URL(process.env.BASE_URL ?? 'http://localhost:5173').origin;
const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
export const KC_ROUTE = new RegExp(`^${esc(KC_ORIGIN)}/`);
// mockSessionIdp.ts
const KC = KC_ROUTE; const IDP_PORT = Number(new URL(KC_ORIGIN).port || 80);
// kc-login-helper.ts
await page.waitForURL((u) => u.origin === KC_ORIGIN, { timeout: 30_000 });
```

Sumar además un chequeo en `globalSetup` que lea el `dist` (o `/config.js`) y aborte con un mensaje claro si el Keycloak horneado no coincide con `KC_ORIGIN`.

**Esfuerzo:** S.

#### QA-05. `isVisible({ timeout })` no espera: 6 usos que creen hacerlo

**Dónde**
- `tests/e2e/fixtures/kc-login-helper.ts:27`, `:43` y `:60`.
- `tests/e2e/session-management.spec.ts:126`, `:164` y `:266`.

**Por qué importa.** Desde Playwright 1.x, la opción `timeout` de `locator.isVisible()` está deprecada y se ignora: el método devuelve el estado de ese instante. El comentario de `kc-login-helper.ts:10-12` cuenta justamente que WebKit es lento y que por eso un `isVisible` falló. Sin embargo, las tres ramas condicionales siguientes (otro método de login, campo de contraseña y "skip" de la acción requerida) dependen de esperas que no existen. En una máquina lenta, el login de `globalSetup` toma la rama equivocada: es flakiness latente en el paso del que dependen todos los specs logueados de CI.

**Cómo arreglarlo.** Esperar el primer estado observable entre varios:

```ts
const which = await Promise.race([
  passwordField.waitFor({ state: 'visible', timeout: 5_000 }).then(() => 'password' as const),
  tryAnotherWay.first().waitFor({ state: 'visible', timeout: 5_000 }).then(() => 'another' as const),
]).catch(() => 'none' as const);
```

Para una rama opcional: `await skipBtn.first().waitFor({ state: 'visible', timeout: 5_000 }).then(() => true, () => false)`. Y agregar a `e2e-hygiene.test.ts` el patrón `/\.is(Visible|Hidden)\(\s*\{[^}]*timeout/`.

**Esfuerzo:** S.

#### QA-06. Los helpers de mail se pisan entre workers

**Dónde:** `tests/e2e/fixtures/mailpit-helpers.ts:15-16` (`purgeInbox`, que hace DELETE de todo el buzón) y `:19-26` (`fetchLatestOtp` toma `messages[0]` sin filtrar por destinatario). Lo usa `otp.spec.ts`, que es serial dentro del archivo pero corre en paralelo con otros archivos.

**Por qué importa.** Con `fullyParallel` y 2 o 3 workers, `purgeInbox` borra el código que otro spec real-stack está esperando, y `fetchLatestOtp` puede devolver el OTP de otra persona. `realStackApp.mailedCode` (`:99`) ya hace esto bien: filtra por `to:` y por tiempo. Es un fallo intermitente clásico, de esos que los `retries: 2` de CI tapan.

**Cómo arreglarlo.** Borrar `mailpit-helpers.ts` y migrar `otp.spec.ts` a `mailedCode(request, email, /code/i, startedAt)` con un correo único por test (`otp+${testInfo.testId}@local`). Si hace falta limpiar, que sea por búsqueda: `DELETE /api/v1/search?query=to:${email}`.

**Esfuerzo:** S.

#### QA-07. Fugas de hermeticidad: stubs por página y un "blockExternal" que no bloquea

**Dónde**
- `tests/e2e/fixtures/mockThirdParty.ts:23-70` registra todo con `page.route`.
- `real-stack-journeys.spec.ts:694` abre `context.newPage()` sin stubs. Lo mismo en `real-stack-sessions` (59, 162, 228, 516, 563, 753), `real-stack-trips` (140, 224) y `real-stack-account` (196).
- `tests/e2e/fixtures/mobileScreens.ts:28-33`: `blockExternal` hace `r.fallback()` y sólo aborta las fuentes.

**Por qué importa**
- Durante la corrida de `real-stack-journeys`, el proxy registró **6 conexiones salientes rechazadas a `tile.openstreetmap.org`**: las páginas abiertas sin stubs pidieron tiles reales.
- Durante la corrida real-stack en segundo plano, el proxy también vio pedidos a `api.open-meteo.com`. Un trazado de `fetch` en los tests unitarios descartó que vinieran de Vitest.
- En CI, con red, esas pruebas dependen de terceros: tiempos, rate limit y contenido variable. Además le pegan a un servicio público de tiles con tráfico de test, algo que su política de uso desaconseja.
- `blockExternal` dice "Third-party hosts are not part of what we test", pero deja pasar todo lo que no sea fuentes.

**Cómo arreglarlo.** Pasar los stubs a fixtures de contexto con deny-by-default:

```ts
// fixtures/test.ts
export const test = base.extend<{ hermetic: void }>({
  hermetic: [async ({ context }, use) => {
    await stubMapThirdParty(context);           // misma función, tipada como BrowserContext | Page
    await stubWidgetApis(context);
    await context.route(/^https?:\/\/(?!localhost|127\.0\.0\.1)/, (r) => {
      test.info().annotations.push({ type: 'external-blocked', description: r.request().url() });
      return r.abort('blockedbyclient');
    });
    await use();
  }, { auto: true }],
});
```

Y que todos los specs importen `test` desde ahí. `context.route` cubre también las páginas nuevas y los popups.

**Esfuerzo:** M.

#### QA-08. La pirámide está cargada arriba, CI no reparte y los reintentos esconden la inestabilidad

**Dónde**
- `tests/playwright.config.ts:76` (`retries: process.env.CI ? 2 : 0`) y `:91` (reporter).
- `.github/workflows/ci.yml:221`: todo `--project=chromium` en un solo job.
- `ci.yml:398` y `:446`: mobile, mobile-android y webkit.

**Por qué importa**
- Por PR corren 2.640 tests de Chromium, más 822 por cada proyecto mobile y los de WebKit. Son unas 7.660 instancias E2E frente a 12.887 unitarios.
- Buena parte de los E2E verifican detalles de layout: 44 px, márgenes, alineación de líneas, filas (`fixtures/layoutAssertions.ts`, 590 líneas, y `fixtures/mobile.ts`, 482). Son valiosos, pero se repiten por ancho, tema y página.
- No hay sharding ni blob reports, así que el tiempo total es el de una sola máquina.
- Con `retries: 2` y sin `failOnFlakyTests`, un test que falla y después pasa queda en verde y nadie lo ve. La lista de "flaky" del reporte HTML no se publica ni se cuenta.

**Cómo arreglarlo**

```ts
// playwright.config.ts
retries: process.env.CI ? 1 : 0,
failOnFlakyTests: !!process.env.CI && process.env.PW_ALLOW_FLAKY !== '1',
reporter: process.env.CI ? [['blob'], ['github']] : [['line']],
```

```yaml
# ci.yml
strategy: { matrix: { shard: [1, 2, 3, 4] } }
run: npx playwright test --project=chromium --shard=${{ matrix.shard }}/4
# job final: npx playwright merge-reports --reporter=html,json ./all-blob-reports
```

Mover a tests de componente los barridos de layout que no dependen de la red ni del login: Vitest browser mode o Playwright CT sobre las vistas (ver Propuestas). Correr la matriz completa de anchos y temas una vez por día, y dejar en el PR un ancho por página.

**Esfuerzo:** M.

#### QA-09. Fakes sin verificación contra el real, además de `mockTripStore`

**Dónde**
- `fixtures/mockBudget.ts:56`: dice "owner-only", pero nunca responde 403.
- `fixtures/collabRoutes.ts:2-4`: no tiene estado y nunca responde 403 por rol.
- `fixtures/mockGemini.ts`, `fixtures/mockCityFeed.ts` y `fixtures/mockSearchTrips.ts`.
- `fixtures/layoutDialogs.ts:47-60`: rutas ad hoc para `PATCH /trips/41` y `/trips/import`.
- `backend/src/test-utils/fake-keycloak.ts:56-60`: Admin API de Keycloak sin contrato; cualquier otra URL va a la red real.

**Por qué importa.** `fake-fidelity` cubre `mockApi`, `mockSessionIdp`, `mockKeycloak`, `mockAuthFlows` y `mockOpenMeteo`. Es buena práctica, pero queda a medio camino. Cada fake sin contrato es un lugar donde el frontend puede "pasar" contra algo que el servidor no hace. El caso más claro: la UI de presupuesto para un editor (403 real) nunca se prueba. El fake de Keycloak del backend modela 404 y `enabled=false`, pero si Keycloak cambia la forma de la Admin API, nada avisa.

**Cómo arreglarlo**
1. Agregar `budget`, `collab` y `import` a `contracts/api-fidelity.json`, con casos de rol (owner, editor, viewer y extraño).
2. Hacer que `contract-api.spec.ts` los ejecute contra el real y `fake-fidelity.spec.ts` contra los fakes.
3. Para el fake de Keycloak del backend, grabar las respuestas reales de la Admin API una vez, en el job real-stack, como `contracts/kc-admin-fidelity.json`, y comparar las formas con `shapeDiffs`, igual que en `idp-fidelity.json`.
4. Que `fake-keycloak.ts` responda 599 en lugar de `prior(...)` para hosts no locales.

**Esfuerzo:** M.

#### QA-10. Vitest corre todo en jsdom: en los archivos que no tocan el DOM, el entorno se lleva el 68% del tiempo

**Dónde**
- `frontend/vitest.config.ts:13` (`environment: 'jsdom'`) y `:9` (`testTimeout: 20000` global).
- `frontend/tests/setup.ts:2-40`: registra todos los catálogos i18n, en inglés y en español, en cada archivo.

**Por qué importa.** Medición propia sobre 69 archivos de `frontend/tests` que, por heurística, no usan el DOM:

| Entorno | Resultado | Tiempo |
|---|---|---|
| jsdom (como hoy) | 69/69 en verde, 1.692 tests | 23,4 s (jsdom creado 69 veces = 25,6 s acumulados, 68% del tiempo medido) |
| node | 59/69 en verde; 10 usan `window` o `document` de forma indirecta | 11,4 s |

En los 59 archivos que sí corren en node, el tiempo baja a la mitad. Extrapolado a la suite (jsdom creado 316 veces), es el principal costo evitable. El `testTimeout` de 20 s, puesto "porque los scans tardan", además esconde tests que se vuelven lentos.

**Cómo arreglarlo.** Separar entornos con `projects`:

```ts
// frontend/vitest.config.ts
test: {
  testTimeout: 5000,
  projects: [
    { extends: true, test: { name: 'unit', environment: 'node', include: ['tests/**/*.test.ts'], exclude: DOM_TESTS, setupFiles: ['tests/setup.node.ts'] } },
    { extends: true, test: { name: 'dom', environment: 'happy-dom', include: DOM_TESTS, setupFiles: ['tests/setup.ts'] } },
    { extends: true, test: { name: 'scans', environment: 'node', include: ['tests/*-scan*.test.ts', 'tests/i18n-*.test.ts'], testTimeout: 20000 } },
  ],
}
```

- `DOM_TESTS` puede arrancar como la lista de los 257 archivos restantes y achicarse con el tiempo.
- La alternativa barata, sin reclasificar: `pool: 'vmThreads'` o `isolate: false`, como sugiere el propio Vitest en la salida de la medición.
- happy-dom suele ser entre 2 y 4 veces más rápido que jsdom. Validarlo con la suite DOM antes de adoptarlo.
- `setup.ts` debería registrar los catálogos de forma perezosa, dentro de `beforeAll` y sólo en los tests que renderizan texto.

**Esfuerzo:** M.

#### QA-11. 122 tests unitarios verifican el texto del código fuente

**Dónde.** 122 archivos de `frontend/tests` usan `readFileSync` y hay 366 aserciones `toMatch` o `toContain` sobre texto leído. 29 de ellos leen directamente `src/**/*.ts`. Ejemplo en `frontend/tests/add-place-flag.test.ts:29-30`:

```ts
expect(view).toContain('const addDefaultOn = isAddDefaultEnabled();');
expect(view).toContain('if (addDefaultOn && addedSlot && addTools) {');
```

**Por qué importa**
- Un refactor sin cambio de comportamiento, como renombrar una variable o pasar a early return, rompe el test.
- Una regresión real escrita "con el mismo texto" lo deja pasar. Es cobertura de forma, no de comportamiento, y engorda los porcentajes.
- Los guardias legítimos (que el i18n no tenga literales, presupuestos de bundle, CSP, Dockerfile) son otra cosa y conviene separarlos.

**Cómo arreglarlo**
1. Clasificar. Los guardias de repo pasan a un proyecto `scans` o a reglas de ESLint (`no-restricted-syntax`, reglas locales).
2. Reemplazar los que verifican lógica por tests de comportamiento. En el ejemplo, renderizar la vista con el flag en `true` y en `false` y verificar que aparece `addTools`.
3. Agregar a `e2e-hygiene.test.ts`, o a un test hermano, un contador que no pueda crecer: un ratchet como el de i18n.

**Esfuerzo:** L, incremental.

#### QA-12. Selectores CSS frente a roles: 4.220 contra 525

**Dónde.** En los 179 specs, el barrido automático cuenta:

| Tipo de selector | Cantidad |
|---|---|
| CSS por id | 2.971 |
| CSS por clase | 511 |
| CSS por atributo | 114 |
| CSS por tag | 607 |
| `getBy*` | 525 |
| `getByTestId` | 6 |
| `.nth()` | 137 |
| `.first()` | 370 |

Ejemplo: `fixtures/aiPlannerHelpers.ts:16-17` (`#empty-state-create-btn` y `#plan-with-ai-btn`).

**Por qué importa.** Los ids son estables, y por eso la suite no es frágil hoy. Pero no prueban lo que ve una persona ni lo que lee un lector de pantalla: un botón sin nombre accesible pasa igual. `.first()` y `.nth()` (507 en total) además ocultan ambigüedades.

**Cómo arreglarlo**
- Adoptar `eslint-plugin-playwright` en `tests/` con `prefer-native-locators`, `no-nth-methods`, `no-raw-locators` (en modo warn al principio), `no-wait-for-timeout`, `no-skipped-test` y `missing-playwright-await`.
- Migrar primero los flujos críticos: login, crear viaje, invitar y borrar. Por ejemplo, `page.getByRole('button', { name: /plan with ai|planificar con ia/i })`.
- Dejar los ids para medir layout.

**Esfuerzo:** M.

### Bajo

#### QA-13. `e2e-hygiene` no detecta los sleeps hechos con `setTimeout`

**Dónde.** `frontend/tests/e2e-hygiene.test.ts:21-24` sólo prohíbe `waitForTimeout`, `test.skip`, `describe.skip` y `fixme` sin motivo. Hay 12 sleeps manuales:

| Archivo y línea | Espera |
|---|---|
| `map-tiles.spec.ts:89` | 800 ms |
| `real-stack-account.spec.ts:99` | 500 ms |
| `real-stack-account.spec.ts:365` | 1.100 ms, por la resolución de `iat` |
| `idp-security-notices.spec.ts:229` | 1.200 ms |
| `mobile-platform.spec.ts:216` | |
| `qa-sw.spec.ts:22` | |
| `qa-followup.spec.ts:239` | |
| `qa-followup.spec.ts:307` | |
| `trip-page-cover.spec.ts:53` | |
| `idp-passkey-signal-unit.spec.ts:70` | |

A eso se suman drenajes de requestAnimationFrame.

**Por qué importa.** Las mismas razones que la regla ya escrita. Además, en `idp-security-notices` ya existe la herramienta correcta, `fixtures/kc-pacing.ts` (`FailurePacer`), y no se usa.

**Cómo arreglarlo.** Agregar la regla `['manual sleep', /new Promise\(\s*\(?\s*r(esolve)?\s*\)?\s*=>\s*setTimeout\(/]`, con una lista blanca explícita para el caso de `iat`, que sí necesita que pase un segundo de reloj. Reemplazar el resto por `expect.poll`, `FailurePacer` o `page.clock`.

**Esfuerzo:** S.

#### QA-14. Helpers real-stack duplicados

**Dónde:** `tests/e2e/fixtures/realStackApp.ts:17` ("The same helpers live inline in real-stack-journeys.spec.ts (kept as it was)"). `real-stack-journeys.spec.ts` redefine `virtualAuthenticator`, `mailedCode`, `signUp`, `trackBearer`, `withRealm` y `masterToken`.

**Por qué importa.** Un arreglo, por ejemplo en el filtro de mail o en la restauración del realm, se aplica en un solo lado.

**Cómo arreglarlo.** Importar desde `realStackApp.ts` y borrar las copias. Los 11 journeys pasaron en esta auditoría, así que hay una línea base para verificar el cambio.

**Esfuerzo:** S.

#### QA-15. `fakeIdb` hecho a mano no respeta el auto-commit de IndexedDB

**Dónde.** En `frontend/tests/helpers/fakeIdb.ts:60-75`, la transacción se completa con `setTimeout(0)` y `onupgradeneeded` es síncrono dentro de un microtask.

**Por qué importa.** En un navegador, una transacción se cierra sola cuando el código hace `await` de algo que no es un request de esa transacción, y lanza `TransactionInactiveError`. Con el fake, ese código funciona. Es exactamente el tipo de bug de la caché offline que un test unitario debería atrapar.

**Cómo arreglarlo.** Usar `fake-indexeddb` (`import 'fake-indexeddb/auto'`), que pasa los web-platform-tests de IndexedDB, y conservar `fakeIdb` sólo para inyectar fallas (`failNextWrite` y `rejectBlobs`) envolviendo al otro.

**Esfuerzo:** S.

#### QA-16. Versiones de Vitest desalineadas

**Dónde.** `backend/package.json:41` tiene `vitest ^2.1.8`; `frontend/package.json:26` tiene `^5.1.0`, igual que `@vitest/coverage-v8`.

**Por qué importa.** Hay dos APIs y dos configuraciones de cobertura y de proyectos. Además, impide un `vitest.workspace` o unos `projects` en la raíz para correr todo con un solo comando y un solo reporte.

**Cómo arreglarlo.** Subir el backend a la misma versión mayor (de 2 a 5 hay cambios en `poolOptions` y en los reporters) y unificar con `projects` en la raíz.

**Esfuerzo:** S.

#### QA-17. `run-env.sh` del stack local no exporta `E2E_API_URL` ni `E2E_BACKEND_LOG`

**Dónde.** `scripts/ci/local-real-stack.sh`, función `write_run_env`: lee `e2e.env` antes de que `start_app` lo complete, porque `start_app` retorna temprano cuando la app ya está levantada.

**Por qué importa.** Los specs real-stack que leen esas variables caen en sus valores por defecto o pierden el diagnóstico del log del backend. En esta auditoría tuve que exportarlas a mano. Clasificación: entorno.

**Cómo arreglarlo.** Que `write_run_env` escriba esas dos variables a partir de los puertos conocidos, sin depender de `e2e.env`, o que `start_app` regenere `e2e.env` también en el camino temprano.

**Esfuerzo:** S.

#### QA-18. Auditoría casera de contraste y tamaño de objetivos que duplica reglas de axe

**Dónde.** `tests/e2e/fixtures/mobile.ts:85-330`: contraste por canvas, luminancia WCAG, objetivos de 24 y 44 px, desborde.

**Por qué importa.** Son unas 250 líneas que hay que mantener y que reimplementan `color-contrast` y `target-size` de axe (4.7 o posterior). La versión casera tiene ventajas reales: entra al shadow DOM, mide después de las animaciones y separa los marcadores del mapa. Pero sus umbrales y exenciones no se contrastan con una referencia.

**Cómo arreglarlo.** Dejar los chequeos que axe no tiene (el zoom de iOS por fuente menor a 16 px, el CLS y el contrato del teclado) y comparar una vez el contraste propio con axe sobre las mismas pantallas. Si coinciden, delegar a axe (QA-03).

**Esfuerzo:** M.

#### QA-19. `resetDb` trunca una lista manual de tablas

**Dónde.** `backend/src/test-utils/db.ts`, `resetDb`: users, trips, destinations, hotels, days, activities, email_otp_codes, pending_recovery, app_events y client_errors.

**Por qué importa.** Hoy las demás tablas caen por cascada de FK. Lo verifiqué para `credential_leases`, `trip_fx_rates`, `idempotency_keys`, `pending_email_invitations` y `activity_authors`. Pero una tabla nueva sin FK hacia esas filtra estado entre tests, en silencio.

**Cómo arreglarlo.** Truncar todo excepto las migraciones, leyendo `pg_tables`:

```sql
DO $$ DECLARE r record; BEGIN
  FOR r IN SELECT tablename FROM pg_tables WHERE schemaname = 'public' AND tablename <> 'schema_migrations' LOOP
    EXECUTE format('TRUNCATE %I RESTART IDENTITY CASCADE', r.tablename); END LOOP; END $$;
```

**Esfuerzo:** S.

#### QA-20. Lighthouse CI: una sola corrida y reportes subidos a almacenamiento público

**Dónde.** `.github/workflows/security.yml:123-130`: `--collect.numberOfRuns=1` y `--upload.target=temporary-public-storage`.

**Por qué importa.** Con una sola corrida en un host compartido, el piso de performance de 0,6 detecta colapsos, pero no tendencias (el comentario lo reconoce). Además, los reportes quedan en un almacenamiento público de Google durante días. Hoy sólo mide páginas públicas, así que el riesgo es bajo, pero cualquier URL nueva que se agregue también se publicaría.

**Cómo arreglarlo.** Usar `numberOfRuns=3` con la mediana, `--upload.target=filesystem` y `actions/upload-artifact`, y sumar presupuestos por recurso en `lighthouserc.json` (`resource-summary:script:size`, `largest-contentful-paint`).

**Esfuerzo:** S.

### Info

#### QA-21. No hay property-based testing ni mutation testing

**Dónde.** No hay ningún uso de `fast-check` ni de Stryker en el repo.

**Por qué importa.** Los módulos con más reglas (fechas de viaje y destinos, montos en unidades menores, `rate_e8`, validación del borrador de IA, If-Match) se prueban con ejemplos. La cobertura de líneas alta (90% y 87%, del informe anterior) no dice si las aserciones matan mutantes. Ver la propuesta.

**Esfuerzo:** M.

#### QA-22. Firefox de escritorio (2.600 tests) y `firefox-mobile` no corren en ningún workflow

**Dónde.** `keycloak-flow.yml:161` sólo corre `--project=firefox` sobre los specs de IdP.

**Por qué importa.** Que esos proyectos estén definidos en `playwright.config.ts` da una falsa idea de cobertura.

**Cómo arreglarlo.** Correrlos en el cron semanal que ya existe (`ci.yml:13-14`) o quitarlos de la config.

**Esfuerzo:** S.

## Lo que está bien

- **Fakes guiados por contrato, con respuesta ruidosa ante lo no modelado.**
  - `contracts/*.json` funciona como fuente única.
  - `contract-api` y `contract-idp` contrastan el contrato con el servicio real, y `fake-fidelity` lo contrasta con los fakes.
  - Lo que el fake no conoce responde 599 más un `expect.soft` (`fixtures/unmodelled.ts`). Pocos proyectos llegan a esto.
  - `contracts/ai-draft-corpus.json` lo comparten el frontend y el backend, para que el validador del navegador y el import del servidor no puedan divergir.
- **La batería real-stack es excelente.** Cubre:
  - Rotación de refresh token.
  - Desfase del reloj, adelantado y atrasado (`real-stack-sessions` 12a y 12b).
  - Expiración por inactividad y por vida máxima.
  - Logout en otra pestaña.
  - Deep links sin sesión.
  - Passkeys con un autenticador virtual por CDP.
  - Cambios de realm restaurados en `finally` y en `afterEach`.

  Los 66 tests corrieron en verde a la primera, sin reintentos.
- **Casi no hay sleeps.** Hay una sola mención a `waitForTimeout`, y es un comentario. Se espera por señales reales: `layoutQuiet` con `PerformanceObserver`, `frames()`, `FailurePacer` y `expect.poll`.
- **Las precondiciones son explícitas.** Se usa `test.fixme(condición, motivo)` en lugar de `skip`, con un test que lo exige (`e2e-hygiene.test.ts`). QA-03 muestra el límite de este enfoque, no su error.
- **Los diagnósticos son ricos.** `probeReport`, `sideScroll` nombra cada elemento que desborda, `signUpVerified` adjunta el estado y las auditorías devuelven listas legibles en lugar de un booleano.
- **Backend con Postgres real.** Usa una DB plantilla y un clon por worker, un servidor SMTP real con TLS y AUTH (`smtp-sink.ts`), un fake de Keycloak con inyección de fallas por etapa y tests adversariales: IDOR, rate limit y una matriz de colaboración por rol.
- **Hay una guarda contra hosts no locales** en `requireRealStack` (`E2E_ALLOW_NON_LOCAL`): un descuido no puede apuntar los tests destructivos a otro lado.
- **Los snapshots visuales nacen en CI** (`visual-baselines.yml`) y no en máquinas de desarrollo. Los umbrales están explícitos.
- **Lighthouse CI y un barrido de axe ya existen.** Por eso las propuestas de abajo los amplían en lugar de inventarlos.

## Propuestas de mejora y modernización

No repito la falta de umbrales de cobertura del informe anterior. Esto es cómo implementarlo bien, con los ratchets que el repo ya usa.

### 1. Cobertura con umbral por zona y ratchet

```ts
// frontend/vitest.config.ts (backend análogo)
coverage: {
  provider: 'v8',
  reporter: ['text-summary', 'json-summary', 'lcov'],
  thresholds: {
    autoUpdate: (n) => Math.floor(n),          // sube sola, nunca baja (Vitest >= 3)
    lines: 87, branches: 80,
    'src/modules/ai/**': { lines: 95, branches: 90 },
    'src/modules/auth*/**': { lines: 95, branches: 90 },
  },
},
```

En CI: `npm run test:run -- --coverage`, en un job aparte para no frenar el feedback rápido. Más útil que el número global es la cobertura de los archivos cambiados en el PR: `vitest --coverage --changed origin/main`.

### 2. Mutation testing con Stryker sobre módulos críticos

Hay que empezar por lo que más cuesta si se rompe y tiene lógica pura: `backend/src/routes/preconditions.ts`, la validación de import y del borrador de IA (`backend/src/validation/`), el cálculo de presupuesto y monedas, y `frontend/src/modules/ai/draft.ts`.

```jsonc
// backend/stryker.config.json
{
  "testRunner": "vitest",
  "plugins": ["@stryker-mutator/vitest-runner"],
  "mutate": ["src/routes/preconditions.ts", "src/validation/**/*.ts", "!src/**/*.test.ts"],
  "thresholds": { "high": 85, "low": 70, "break": 65 },
  "incremental": true, "incrementalFile": ".stryker-incremental.json",
  "concurrency": 2, "timeoutMS": 30000
}
```

- Correrlo semanal en el cron con `--incremental` y publicar el reporte HTML.
- Primer objetivo: subir el puntaje de mutación de `preconditions.ts` al 90%.
- Hay un riesgo: el backend usa Postgres real, así que hay que asegurar el aislamiento con `vitest.related` o restringir los tests ejecutados por archivo mutado.

### 3. Property-based testing con fast-check

Hay tres zonas donde rinde enseguida.

**Fechas.** Rangos de destino dentro del viaje, días generados y cruces de medianoche y de zona horaria:

```ts
import fc from 'fast-check';
const isoDay = fc.date({ min: new Date('2000-01-01'), max: new Date('2100-12-31'), noInvalidDate: true }).map((d) => d.toISOString().slice(0, 10));
it('los días generados cubren exactamente el rango, sin duplicados, en cualquier zona', () => {
  fc.assert(fc.property(isoDay, fc.integer({ min: 0, max: 60 }), fc.constantFrom('UTC', 'America/Argentina/Buenos_Aires', 'Asia/Tokyo', 'Pacific/Kiritimati'),
    (start, len, tz) => {
      process.env.TZ = tz;
      const end = addDays(start, len);
      const days = daysBetween(start, end);
      expect(days).toHaveLength(len + 1);
      expect(new Set(days).size).toBe(days.length);
      expect(days[0]).toBe(start); expect(days.at(-1)).toBe(end);
    }));
});
```

**Presupuesto.** Invariantes de dinero en unidades menores y `rate_e8`: la conversión de ida y vuelta pierde como mucho 1 unidad menor, la suma por categoría es igual al total y nunca aparece un float en la salida.

```ts
fc.assert(fc.property(fc.array(fc.record({ amount_minor: fc.integer({ min: 1, max: 1e12 }), category: fc.constantFrom('food','lodging','transport','leisure','other') })),
  (rows) => { const t = totals(rows, 'JPY', []); expect(Object.values(t.byCategory).reduce((a, b) => a + b, 0)).toBe(t.total); expect(Number.isInteger(t.total)).toBe(true); }));
```

**Validaciones, con pruebas diferenciales.** Sirven para el corpus de IA: generar borradores arbitrarios y verificar que `validateDraft` (cliente) seguido de `ImportTripSchema` (servidor) sea siempre `ok`. Es la misma invariante que hoy fija `ai-draft-corpus.json` con unos pocos ejemplos.

```ts
fc.assert(fc.property(arbDraft, (draft) => {
  const sent = validateDraft(draft, window);
  fc.pre(sent.ok);
  expect(ImportTripSchema.safeParse(sent.value).success).toBe(true);
}), { numRuns: 500 });
```

Hay que fijar la semilla en CI (`seed` con `FC_SEED`) y, cuando falle, guardar el contraejemplo como un caso más en el corpus JSON.

### 4. Contract testing

El repo ya tiene contratos propios (`api-fidelity.json`). El paso siguiente es derivarlos del código, no escribirlos a mano. Hay dos caminos.

**OpenAPI generado desde Zod.** Es el camino recomendado: el backend ya usa `hono` más `zod` (`@hono/zod-validator`), así que migrar las rutas a `@hono/zod-openapi` publica `/openapi.json`. Después:
- Usar `openapi-typescript` para tipar el cliente del frontend y los fakes (`mockApi` y `mockTripStore` construyen las respuestas con esos tipos, y TypeScript detecta la divergencia de forma).
- Validar en `contract-api.spec.ts` cada respuesta real contra el esquema con `ajv`.
- Agregar `oasdiff breaking` en el PR para detectar cambios incompatibles.

**Pact, consumer-driven.** Tiene sentido si el frontend y el backend se despliegan por separado. Hoy salen del mismo monorepo y del mismo PR, así que OpenAPI con validación de respuestas da el 80% del valor con menos infraestructura (no hace falta un broker).

En ambos casos, QA-01 y QA-09 entran como casos de contrato con rol y precondición.

### 5. Tests visuales y de accesibilidad automatizados

- **Visual.** Ya hay un proyecto `visual` con baselines nacidas en CI. Falta ejecutarlo como check de PR con un subconjunto pequeño y estable (styleguide más 5 pantallas) y `maxDiffPixelRatio` por pantalla. Si el ruido entre runners es un problema, conviene un servicio con DOM snapshot (Argos o Chromatic), que compara en una infraestructura fija.
- **Accesibilidad.** Usar `@axe-core/playwright` como dependencia y el fixture `expectNoSeriousA11y` (QA-03), aplicado automáticamente en un `afterEach` opcional en los specs de pantallas (`mobileScreens.SCREENS` ya es el catálogo). Sumar `page.accessibility` y los snapshots de ARIA de Playwright (`expect(locator).toMatchAriaSnapshot()`) para fijar la estructura accesible de diálogos y formularios. Es más estable que un screenshot y detecta nombres accesibles perdidos.

### 6. Rendimiento: Lighthouse CI y Web Vitals

- Lighthouse CI ya existe (QA-20): sumar 3 corridas, presupuestos por recurso y las páginas logueadas mediante un script de `puppeteerScript` con el fake de sesión.
- **Web Vitals en E2E.** El repo ya mide CLS (`fixtures/mobile.ts`, `CLS_INIT` y `readCls`). Generalizarlo con la librería `web-vitals` inyectada en `addInitScript` para medir LCP, CLS e INP en el proyecto `perf`, con throttling por CDP (`Network.emulateNetworkConditions` y `Emulation.setCPUThrottlingRate: 4`), y fallar por presupuesto:

```ts
await page.addInitScript({ path: require.resolve('web-vitals/dist/web-vitals.iife.js') });
await page.addInitScript(() => { (window as any).__wv = {}; const w = (window as any).webVitals;
  w.onLCP((m: any) => ((window as any).__wv.lcp = m.value)); w.onINP((m: any) => ((window as any).__wv.inp = m.value), { reportAllChanges: true }); });
// ... interacción ...
const wv = await page.evaluate(() => (window as any).__wv);
expect(wv.lcp).toBeLessThan(2500); expect(wv.inp ?? 0).toBeLessThan(200);
```

- **RUM.** El backend ya recibe `client_errors`. Un endpoint gemelo para `web-vitals` (con muestreo) daría datos reales de campo para comparar con los de laboratorio.

### 7. Matriz mobile con device descriptors

Hoy existen `mobile` (iPhone 13; Chromium salvo `MOBILE_ENGINE=webkit`), `mobile-android` (Pixel 7), `mobile-webkit`, `mobile-webkit-p2` y `firefox-mobile`. La propuesta es una matriz explícita y de bajo costo:

```ts
const PHONE_MATRIX = [
  { name: 'android-chromium', use: { ...devices['Pixel 7'] } },
  { name: 'ios-webkit',       use: { ...devices['iPhone 15'], serviceWorkers: 'block' as const } },
  { name: 'ios-webkit-small', use: { ...devices['iPhone SE (3rd gen)'] } },
  { name: 'android-firefox',  use: { ...devices['Galaxy S9+'], browserName: 'firefox', isMobile: false } }, // Firefox no soporta isMobile
] as const;
```

- En el PR: `android-chromium` e `ios-webkit` sobre `MOBILE_SPECS` con un ancho.
- En el cron: la matriz completa.
- Quitar la ambigüedad de `mobile`, que se llama "iPhone" pero por defecto corre Chromium.
- Documentar que WebKit de Playwright no es Safari de iOS: no reproduce el teclado virtual, el zoom por foco ni ITP. Para eso queda un smoke manual o en granja de dispositivos (BrowserStack o Sauce, con Appium y Safari real) sobre los 5 flujos críticos.

### 8. Pirámide y velocidad

- **Tests de componente.** Usar Vitest browser mode con el provider de Playwright para las vistas (`trip-edit`, diálogos, `budget`). Los chequeos de layout de `layoutAssertions.ts` funcionan igual dentro de un navegador real sin levantar páginas completas ni fakes de red. Esto le saca peso a QA-08.
- **Sharding y blob reports** (QA-08), y `--only-changed=origin/main` como check rápido adicional en el PR (Playwright 1.46 o posterior).
- **Un solo `vitest` en la raíz** con `projects` (backend, frontend unit, frontend dom, scans) para un reporte único y para `--changed`.

## Innovación

### I1. Generación de casos con LLM guiada por contrato y por mutantes

**Base teórica**
- *Meta TestGen-LLM* (Alshahwan et al., "Automated Unit Test Improvement using Large Language Models at Meta", FSE 2024): genera tests y sólo acepta los que compilan, pasan de forma repetida y suben la cobertura.
- *MuTAP* (Dakhel et al., 2023): usa mutantes sobrevivientes como señal para pedirle al LLM tests que los maten.

**Cómo se aplica.** Stryker (Propuesta 2) produce la lista de mutantes vivos en `preconditions.ts` y en las validaciones. Un script le da al modelo el mutante, el archivo y los tests existentes, y le pide un test de Vitest. El script ejecuta tres filtros: que compile, que pase 5 veces y que mate al mutante. Sólo lo que pasa los tres va a un PR para revisión humana. Lo mismo vale para `contracts/api-fidelity.json`: generar casos nuevos de precondición y rol a partir del código de `trips.ts`, validados contra el backend real.

**Primer experimento.** Tomar `preconditions.ts` (unas 80 líneas), correr Stryker, generar tests para los mutantes vivos y medir cuántos sobreviven a los filtros y cuánto sube el puntaje de mutación. Lleva menos de un día.

**Riesgo.** Tests que verifican la implementación en lugar del comportamiento (el mismo vicio de QA-11). Mitigación: rechazar automáticamente los tests que leen archivos fuente o que usan `toContain` sobre código.

### I2. Agente exploratorio con Playwright MCP sobre el stack hermético

**Base teórica**
- Testing exploratorio basado en sesiones (Bach), combinado con agentes de navegación con LLM: *WebArena*, Zhou et al. 2023, y *AutoDroid*, Wen et al. 2024.
- Playwright MCP (Microsoft) expone el árbol de accesibilidad al modelo, no píxeles.

**Cómo se aplica.** Un agente recibe una "carta de exploración" ("como editor de un viaje compartido, intentá perder cambios ajenos") y el stack con fakes (`mobileScreens.SCREENS` como mapa de pantallas). Navega por roles y nombres accesibles. Un oráculo automático marca como hallazgo cualquiera de estas señales:
- `pageerror` o un error en consola;
- una respuesta 5xx;
- un 599 de "no modelado" (señal de que la UI hace algo que el fake no conoce);
- una violación de axe;
- un control sin nombre accesible.

Cada hallazgo se convierte en un spec de Playwright reproducible, generado a partir de la traza.

**Primer experimento.** 30 minutos de agente sobre el editor con `mockTripStore` (ya con QA-01 implementado), contando los hallazgos únicos y los falsos positivos.

**Riesgo.** No determinismo y costo. Se mitiga corriéndolo fuera del PR (nocturno), con un presupuesto de pasos y sin acceso al stack real ni a red externa (deny-by-default de QA-07).

### I3. Selectores autorreparables, pero con propuesta y no en runtime

**Base teórica.** Productos como Healenium, Testim o mabl reparan localizadores en tiempo de ejecución usando similitud de DOM. La literatura sobre tests frágiles (Leotta et al., "ROBULA+", 2016) muestra que la causa raíz es depender de la estructura y no del significado.

**Cómo se aplica.** No hay que "curar" en runtime, porque eso esconde regresiones reales. Cuando un locator CSS falla en CI, un paso posterior toma el `error-context.md` (que Playwright ya genera con el snapshot ARIA, como el que usé en QA-04), le pide al modelo el `getByRole` equivalente y abre un PR con el cambio y la evidencia. Se combina con la migración de QA-12.

**Primer experimento.** Sobre las fallas históricas de los últimos 3 meses de CI (artefactos), medir qué porcentaje de propuestas son correctas según una revisión humana.

**Riesgo.** Confundir un bug de la app con un locator roto. Mitigación: proponer el cambio sólo si el elemento existe con el mismo nombre accesible y el resto del test pasa.

### I4. Evaluación de la salida del planificador con LLM-as-judge

**Base teórica**
- Zheng et al., "Judging LLM-as-a-Judge with MT-Bench and Chatbot Arena" (NeurIPS 2023): acuerdo con humanos cerca del 80% cuando hay rúbrica.
- G-Eval (Liu et al., 2023): rúbrica con pasos y puntuación por probabilidad.
- Guía de sesgos del juez: posición, verbosidad y autopreferencia.

**Cómo se aplica.** El planificador (`frontend/src/modules/ai/`, `mockGemini.ts` en E2E) produce borradores. Hoy se verifica la forma: `validateDraft`, `ImportTripSchema` y el corpus JSON. Falta medir la calidad con dos capas.

1. **Chequeos deterministas**, que no necesitan LLM:
   - las fechas están dentro de la ventana;
   - no hay ciudades repetidas sin motivo;
   - la distancia entre actividades del mismo día es razonable (haversine con las coordenadas);
   - hay a lo sumo N actividades por día según el "ritmo" pedido;
   - se respeta el idioma pedido (`ai-language.test.ts` ya fija la instrucción).
2. **Juez LLM con rúbrica**, de 1 a 5 por criterio:
   - ¿respeta las preferencias explícitas ("un día tranquilo", "comida")?
   - ¿el orden geográfico es coherente?
   - ¿hay alucinaciones de lugares? Esto se cruza con el geocoder: un lugar que no geocodifica es sospechoso.

   El juez es un modelo distinto del generador, con la temperatura en 0. Cada evaluación se corre dos veces con el orden de los criterios cambiado y, si las puntuaciones discrepan en más de 1, se descarta.

Hace falta un "golden set" de unas 30 consultas reales anonimizadas, con 2 anotadores humanos para calibrar el juez: se mide el acuerdo de Cohen entre el juez y los humanos.

**Primer experimento.**
- 30 prompts por 3 corridas del generador.
- Sólo la capa determinista en CI nocturno, con un umbral (por ejemplo, 0 borradores con fechas fuera de la ventana y más del 90% con un orden geográfico razonable).
- El juez LLM queda como reporte, no como gate, hasta tener un acuerdo con humanos de al menos 0,6.

**Riesgo.** Costo y no determinismo del juez. Sesgo de autopreferencia si el juez y el generador son de la misma familia. Además, los prompts del golden set pueden contener datos personales: hay que anonimizarlos antes de guardarlos en el repo.

## Manifiesto de cobertura

"Detalle" significa leído completo, línea por línea. "Barrido" significa recorrido completo por el script de métricas ((entorno de la auditoría, no incluido): conteos de selectores, sleeps, `fixme`, rutas, `evaluate` y patrones) más lectura de títulos de tests y de fragmentos puntuales. No implica lectura humana de cada línea.

### tests/: configuración y soporte (leído en detalle)

| Archivo | Líneas | Modo |
|---|---:|---|
| tests/playwright.config.ts | 242 | detalle |
| tests/incident.playwright.config.ts | 22 | detalle |
| tests/package.json | 17 | detalle |
| tests/.env.test.example | 18 | detalle |
| tests/global-setup.ts | 177 | detalle |
| e2e/fixtures/aiPlannerHelpers.ts | 98 | detalle |
| e2e/fixtures/apiRows.ts | 132 | detalle |
| e2e/fixtures/budgetHelpers.ts | 43 | detalle |
| e2e/fixtures/collabRoutes.ts | 93 | detalle |
| e2e/fixtures/compat.ts | 84 | detalle |
| e2e/fixtures/contracts.ts | 261 | detalle |
| e2e/fixtures/demoTrip.ts | 231 | detalle (bloques de datos de actividades en barrido) |
| e2e/fixtures/deviceWordAllowlist.ts | 8 | detalle |
| e2e/fixtures/directCreate.ts | 16 | detalle |
| e2e/fixtures/editorHelpers.ts | 120 | detalle |
| e2e/fixtures/kc-admin.ts | 218 | detalle |
| e2e/fixtures/kc-login-helper.ts | 65 | detalle |
| e2e/fixtures/kc-pacing.ts | 41 | detalle |
| e2e/fixtures/layoutAssertions.ts | 590 | detalle |
| e2e/fixtures/layoutDialogs.ts | 256 | detalle |
| e2e/fixtures/layoutPages.ts | 119 | detalle |
| e2e/fixtures/mailpit-helpers.ts | 35 | detalle |
| e2e/fixtures/mapScreens.ts | 60 | detalle |
| e2e/fixtures/mobile.ts | 482 | detalle |
| e2e/fixtures/mobileScreens.ts | 321 | detalle |
| e2e/fixtures/mockApi.ts | 352 | detalle |
| e2e/fixtures/mockAuthFlows.ts | 168 | detalle |
| e2e/fixtures/mockBudget.ts | 142 | detalle |
| e2e/fixtures/mockCityFeed.ts | 85 | detalle |
| e2e/fixtures/mockGemini.ts | 114 | detalle |
| e2e/fixtures/mockKeycloak.ts | 160 | detalle |
| e2e/fixtures/mockOpenMeteo.ts | 85 | detalle |
| e2e/fixtures/mockSearchTrips.ts | 117 | detalle |
| e2e/fixtures/mockSessionIdp.ts | 278 | detalle |
| e2e/fixtures/mockThirdParty.ts | 73 | detalle |
| e2e/fixtures/mockTrip.ts | 79 | detalle |
| e2e/fixtures/mockTripStore.ts | 448 | detalle |
| e2e/fixtures/mockTripView.ts | 311 | detalle |
| e2e/fixtures/pixelDiff.ts | 99 | detalle |
| e2e/fixtures/printTrip.ts | 75 | detalle |
| e2e/fixtures/probe.ts | 45 | detalle |
| e2e/fixtures/realStack.ts | 193 | detalle |
| e2e/fixtures/realStackApp.ts | 458 | detalle |
| e2e/fixtures/redirect.ts | 22 | detalle |
| e2e/fixtures/samplePhoto.ts | 46 | detalle |
| e2e/fixtures/sessionControls.ts | 23 | detalle |
| e2e/fixtures/sideScroll.ts | 136 | detalle |
| e2e/fixtures/styleguidePage.ts | 31 | detalle |
| e2e/fixtures/tripSnapshot.ts | 351 | detalle |
| e2e/fixtures/unmodelled.ts | 59 | detalle |
| e2e/fixtures/visual.css | 24 | detalle |
| e2e/fixtures/widgetFold.ts | 10 | detalle |
| **Subtotal tests/ config y soporte** | **7.733** | |

### tests/: specs y otros

| Archivo o grupo | Líneas | Modo |
|---|---:|---|
| e2e/real-stack-journeys.spec.ts | 865 | detalle |
| e2e/accessibility.spec.ts | 93 | detalle |
| Los 177 specs restantes de e2e/ | 37.750 | barrido. Además: títulos completos de fake-fidelity, contract-api, contract-idp, real-stack-trips, real-stack-sessions, trip-edit-resilience, mobile-change-queue y trip-delete; fragmentos de map-tiles 82-95, real-stack-account 92-102 y 358-368, idp-security-notices 222-232, session-management 120-170 y 260-270, y las líneas `fixme(!AXE)` de los 12 specs de axe |
| probes/mobile-session-2026-10-19.spec.ts | 169 | barrido (primeras 40 líneas en detalle) |
| e2e/fixtures/idp-theme/* (html, css, mjs, ts) | 2.322 | barrido: son capturas y estilos del tema de Keycloak que usan los specs `idp-theme-*`, no código de soporte con lógica de test |
| **Subtotal specs y otros** | **41.199** | |

### Backend

| Archivo o grupo | Líneas | Modo |
|---|---:|---|
| backend/src/test-utils/app.ts | 65 | detalle |
| backend/src/test-utils/db.ts | 151 | detalle |
| backend/src/test-utils/fake-auth.ts | 48 | detalle |
| backend/src/test-utils/setup.ts | 21 | detalle |
| backend/src/test-utils/migrations.ts | 78 | detalle |
| backend/src/test-utils/global-setup.ts | 147 | detalle |
| backend/src/test-utils/fake-keycloak.ts | 163 | detalle |
| backend/src/test-utils/smtp-sink.ts | 188 | detalle |
| backend/src/test-utils/fixtures/cover.jpg y cover.webp | binarios | no aplica |
| backend/vitest.config.ts | 16 | detalle |
| backend/src/**/*.test.ts (101 archivos) | 20.367 | barrido rápido completo por patrones: Promise.all, race y concurrencia (35 archivos), fake timers (8), fast-check (0), uso de `x-test-sub` y `resetDb` |
| backend/src/routes/preconditions.ts (referencia, fuera de alcance) | 80 de las primeras | detalle |
| **Subtotal backend** | **21.244** | |

### Frontend

| Archivo o grupo | Líneas | Modo |
|---|---:|---|
| frontend/vitest.config.ts | 28 | detalle |
| frontend/vitest.live.config.ts | 16 | detalle |
| frontend/tests/setup.ts | 101 | detalle |
| frontend/tests/helpers/aiStaged.ts | 129 | detalle |
| frontend/tests/helpers/fakeIdb.ts | 143 | detalle |
| frontend/tests/helpers/i18nScan.ts | 242 | detalle |
| frontend/tests/helpers/pageListeners.ts | 72 | detalle |
| frontend/tests/live/tiles.live.ts | 49 | detalle |
| frontend/tests/fixtures/searchTrips.ts | 115 | barrido (datos) |
| frontend/tests/e2e-hygiene.test.ts | 61 | detalle |
| frontend/tests/**/*.test.ts (los otros 313 archivos) | 52.259 | barrido rápido completo por patrones: DOM o no DOM (lista de 69 en (entorno de la auditoría, no incluido)), `readFileSync` (122), `@vitest-environment` (17) y aserciones sobre el código fuente (366) |
| frontend/src/**/*.test.ts (2 archivos) | 153 | barrido |
| **Subtotal frontend** | **53.368** | |

### Total

| Bloque | Líneas |
|---|---:|
| tests/ config y soporte | 7.733 |
| tests/ specs y otros | 41.199 |
| Backend | 21.244 |
| Frontend | 53.368 |
| **Total del alcance** | **123.544** |

Leído en detalle: 7.733 líneas de soporte de tests/, más 958 líneas de specs, 877 del backend y 841 del frontend. En total, unas 10.400 líneas. El resto se cubrió en barrido.

### Ejecuciones

Todas las salidas están en (entorno de la auditoría, no incluido).

| Corrida | Resultado | Clasificación de los fallos |
|---|---|---|
| `journeys.log`: `real-stack-journeys`, chromium, 1 worker, sin reintentos | 11/11 en verde, 98 s | Ninguno. Hubo 6 pedidos a tiles reales rechazados por el proxy (QA-07) |
| `realstack2.log`: `real-stack-sessions`, `-account`, `-trips`, `contract-api`, `contract-idp` y `fake-fidelity` | 55/55 en verde, 298 s | Ninguno |
| `hermetic.log`: 10 specs herméticos con 2 workers | 101 en verde y 20 fallidos, 167 s | Los 20 fallos están en `session-401` (5) y `session-lifecycle` (15): son de entorno por el puerto 8080 frente a 8280 (QA-04), no de la app |
| `repeat.log`: `trip-edit-resilience`, `mobile-change-queue` y `collab-fakes` con `--repeat-each=3` y 2 workers | 132/132 en verde, 76 s | Ninguno: no apareció flakiness en esta muestra |
| `vitest-exp/`: 69 archivos de unidad, node frente a jsdom | node 11,4 s (59/69 en verde) frente a jsdom 23,4 s (69/69 en verde) | Los 10 que fallan en node usan `window` o `document` de forma indirecta (QA-10) |

### Fuera de alcance o no ejecutado

- **WebKit, Firefox y los proyectos mobile.** No los corrí completos. Corrí sólo Chromium por tiempo y para respetar el máximo de 2 workers. Los conteos de `--list` sí están medidos: firefox 2.600, webkit 194, mobile 822 y mobile-android 822.
- **`chromium-passkeys`, `perf` y `visual`.** No los corrí. `visual` necesita `VISUAL=1` y un build con `VITE_STYLEGUIDE=1`, que no es el del stack local.
- **Los 27 specs que necesitan el stack real.** Corrí los 7 centrales. Los de IdP (`idp-*`, `otp` y `passkeys`) no, porque cambian el realm compartido y los otros agentes usan el mismo stack.
