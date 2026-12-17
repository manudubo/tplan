# Presupuestos de Web Vitals (laboratorio en CI)

Estado: **escrito, sin correr.** El workflow, el spec y los scripts están en el repo con tests estáticos y unitarios, pero
nunca corrieron en GitHub ni en un navegador (donde se escribieron no hay navegador). Los pull requests no lo corren hasta que
el dueño ponga la variable; a mano se puede correr desde que esté en `main`.

Origen: paso 5 de `docs/design/roadmap/10-ux-ui-profundizacion.md` ("Presupuestos de bundle y de Web Vitals, con alerta en
CI") y el pendiente 16 de `docs/audits/2026-12-12-auditoria-completa/15-estado-ejecucion.md` (medir el LCP con y sin
`VITE_VT_EXPECT_MAP`). La auditoría midió en producción un LCP de unos 3 s y un CLS de 0,27 a 0,32 en el dashboard, el
editor y el perfil.

## Por qué

El presupuesto de bundle (`frontend/build/bundle-budget.json`, `tests/bundle-budget.test.ts`, en `security.yml`) cuenta
bytes. No ve una imagen que se carga tarde, un bloque que empuja la página cuando llega el dato, una tarea larga al
arrancar ni un `blocking="render"`. Esas cosas se ven en un navegador, y hoy solo se miden cuando alguien corre
`scripts/perf/perf.mts` o los specs del proyecto `perf` a mano. Este workflow mide lo mismo en cada pull request que toca
el frontend y avisa cuando una vista empeora.

## Regla

1. Cada vista de `tests/e2e/visual.spec.ts` (más la ciudad demo `city-tokyo`) tiene un tope por métrica en
   `scripts/web-vitals/budgets.json`, cada uno con su explicación en castellano (`por_que`). Una vista nueva en la revisión de
   UX (`scripts/ux-review/view-map.json`) necesita su presupuesto: lo exige `scripts/web-vitals/web-vitals.test.mjs`.
2. Métricas: **LCP** (ms), **CLS** (ventana de sesión, como Core Web Vitals), **TBT** (lo que pasa de 50 ms de cada tarea
   larga después del FCP), una **aproximación de INP** (la interacción más larga, hoy solo al abrir Nuevo viaje) y los
   **KB transferidos** desde el origen de la app (HTML, JS, CSS, fuentes e imágenes; la API, el IdP y los terceros están
   simulados y no cuentan).
3. Perfil fijo (`perfil` en el JSON): 390 x 844 a 3x con toque, CPU 4 veces más lenta y 4G lento (150 ms, 1,6 Mibit/s de
   bajada, 750 kibit/s de subida) por CDP, solo en Chromium. Tres cargas en frío por vista, sin service worker; vale la
   mediana.
4. Estados: **ok** hasta el tope; **aviso** sobre el tope pero dentro del margen (anotación amarilla, el job pasa);
   **falla** sobre el tope más el margen (el job falla). El margen es por métrica (`margen`): 15 % para el LCP, 25 % para
   TBT e INP, 5 % para los bytes y 0,02 absoluto para el CLS. Una vista que no abrió queda **sin dato** (aviso: el spec ya
   informa la página rota). No medir ninguna vista es un arnés roto y falla.
5. Los topes solo bajan, salvo con una razón escrita en el commit, igual que el presupuesto de bundle. Los de CLS en 0,3
   (dashboard, diálogo, perfil, editor) son lo que midió la auditoría, para que el primer día no falle por un problema
   conocido: bajan a 0,25 y después a 0,1 a medida que se corrigen UX-06 y UX-07.
6. No es un check requerido. Volverlo requerido es una decisión del dueño, después de unas semanas de corridas estables.

## Qué corre

Workflow `.github/workflows/web-vitals.yml`, solo en runners de GitHub (`ubuntu-24.04`): los self-hosted viven en el host
de producción y solo corren código confiable de `main` (A1, OPS-01, OPS-04). Sin secretos, solo `contents: read`, nunca en
forks, Dependabot ni drafts. Todas las instalaciones con `--ignore-scripts`; no agrega dependencias (`web-vitals` no está en
ningún lockfile, así que los observadores están escritos a mano con `PerformanceObserver`).

- **`budgets`**: en un pull request que toca `frontend/`, los fixtures, el spec o los scripts, si la variable
  `WEB_VITALS_ENABLED` no vale `false` (prendido por defecto); o a mano (**Actions > Web Vitals > Run workflow**, modo `presupuestos`).
  1. Compila el frontend con el entorno de los e2e y la página del styleguide.
  2. Corre `tests/e2e/web-vitals.spec.ts` con un solo worker. El spec mide y nunca juzga: escribe un registro crudo por
     carga en `records/<vista>-<n>.json`. Un test falla solo si su página no abre.
  3. `node scripts/web-vitals/summarize.mjs <dir> <dir>/summary.json` calcula las medianas, las compara con el JSON, deja la
     tabla en el resumen del job, una anotación por métrica en aviso o falla, y sale con 1 solo si algo falla.
  4. Sube el artifact `web-vitals` (solo JSON, 7 días).
- **`expect-map`**: solo a mano, modo `expect-map`. Ver abajo.

## Cómo correrlo en local

Necesita Chromium de Playwright (no existe donde se escribió) y el build de producción servido en :5173:

```bash
VITE_STYLEGUIDE=1 VITE_API_URL=http://localhost:8787/api VITE_KEYCLOAK_URL=http://localhost:8080 \
  VITE_KEYCLOAK_REALM=japan-trip VITE_KEYCLOAK_CLIENT_ID=japan-trip-frontend npm run build:frontend
npm run preview --workspace=frontend -- --port 5173 --strictPort &
cd tests && WEB_VITALS_OUT=/tmp/wv SKIP_REAL_AUTH=1 npx playwright test --project=chromium e2e/web-vitals.spec.ts --workers=1
node ../scripts/web-vitals/summarize.mjs /tmp/wv /tmp/wv/summary.json --sugerir
```

`WEB_VITALS_VIEWS=landing,profile` limita las vistas y `WEB_VITALS_REPS=5` cambia las repeticiones. `--sugerir` agrega al
JSON los topes que saldrían de esa corrida (mediana más 20 %, nunca por debajo de los umbrales "buenos"): es la forma de
calibrar.

## Medición de `VITE_VT_EXPECT_MAP` (pendiente 16)

`VITE_VT_EXPECT_MAP=true` agrega `<link rel="expect" href="#map" blocking="render">` a las páginas con `#map` (portada,
viaje, editor y ciudades demo; `frontend/build/viewTransitionExpect.ts`). Retiene el primer render hasta que el parser llega
al mapa, así que puede atrasar el LCP de toda carga, no solo de las transiciones. La ficha
(`docs/design/innovacion/view-transitions.md`) pide una diferencia de LCP de 50 ms o menos antes de encenderlo.

En CI: **Actions > Web Vitals > Run workflow**, modo `expect-map`. El job compila sin el flag, mide, compila con el flag,
vuelve a medir (cinco cargas por vista en `landing`, `trip-city`, `editor-route` y `city-tokyo`, más `dashboard` y
`profile` como control, que no tienen `#map`) y corre `scripts/web-vitals/compare-ab.mjs`. El resumen del job tiene la
tabla y el artifact `web-vitals-expect-map` los números.

En local, con el mismo entorno de build de arriba:

```bash
VITE_VT_EXPECT_MAP=false npm run build:frontend   # A
(cd tests && WEB_VITALS_OUT=/tmp/ab/sin-expect WEB_VITALS_LABEL=sin-expect WEB_VITALS_REPS=5 \
  WEB_VITALS_VIEWS=landing,trip-city,editor-route,city-tokyo,dashboard,profile SKIP_REAL_AUTH=1 \
  npx playwright test --project=chromium e2e/web-vitals.spec.ts --workers=1)
VITE_VT_EXPECT_MAP=true npm run build:frontend    # B (reiniciar el preview después de cada build)
(cd tests && WEB_VITALS_OUT=/tmp/ab/con-expect WEB_VITALS_LABEL=con-expect WEB_VITALS_REPS=5 \
  WEB_VITALS_VIEWS=landing,trip-city,editor-route,city-tokyo,dashboard,profile SKIP_REAL_AUTH=1 \
  npx playwright test --project=chromium e2e/web-vitals.spec.ts --workers=1)
node scripts/web-vitals/compare-ab.mjs /tmp/ab/sin-expect /tmp/ab/con-expect /tmp/ab/ab.json
```

Cómo leerlo, por vista con `#map`:

- **sin-impacto-medible**: la diferencia es de 50 ms o menos.
- **dentro-del-ruido**: la diferencia no supera la dispersión (máximo menos mínimo) de ninguno de los dos lados; repetir con
  más cargas antes de concluir. Lo que se mueven las vistas de control es el ruido de la máquina.
- **empeora** o **mejora**: más de 50 ms y más que el ruido.

El script se niega a comparar (sale con 1, conclusión `invalida`) si un lado no es el build que dice ser: cada registro dice
si la página tenía `#map` y `<link rel="expect">`. Dos builds iguales nunca se leen como "sin impacto".

El laboratorio no reemplaza la medición en un teléfono real que pide la ficha (Chrome y Safari, con y sin red lenta,
transiciones saltadas por cada 100 navegaciones): la acota. Encender el flag en el deploy sigue siendo decisión del dueño.

## Baliza de Web Vitals de campo (apagada)

El laboratorio dice cómo carga la app en un teléfono simulado; la baliza dice cómo cargó para personas reales. Está
detrás de **dos** flags y ambos vienen apagados:

| Flag | Dónde | Efecto |
|---|---|---|
| `VITE_WEB_VITALS_BEACON` | build del frontend (`WEB_VITALS_BEACON` en `deploy/selfhost/.env.example`) | vacío o `false`: el módulo ni se incluye. `true`/`1`/`yes`: muestrea 10 % de las visitas. `0.25`: muestrea 25 %. |
| `WEB_VITALS_BEACON_ENABLED` | backend | sin `true`/`1`, `POST /api/web-vitals` responde 404. |

Qué manda, una vez por visita muestreada (al pasar la pestaña a oculta o al salir):

- `page`: un tipo de página de una lista cerrada (`landing`, `dashboard`, `trip`, `trip-edit`, `profile`, `city`,
  `account`, `other`). Nunca la URL, ni el id del viaje, ni la ciudad elegida.
- `nav`: el tipo de navegación (`navigate`, `reload`, `back-forward`, `prerender`, `other`).
- `lcp`, `fcp`, `ttfb`, `inp` en milisegundos enteros y `cls`; cada uno opcional.

Qué **no** manda: usuario, cookies propias de la baliza, user agent, idioma, tamaño de pantalla ni texto de la página.
Quien escribe `travelmap.webVitals = off` en `localStorage` no manda nada.

Límites en el backend: esquema cerrado (campo de más o valor fuera de rango: 422), cuerpo de hasta 1 KB (413), 30 por IP
cada 15 minutos y 1200 por hora en total (429). No hay tabla: cada muestra válida queda como una línea de log
estructurada `webvitals.sample` con esos campos y nada más, en nivel `info` (con `LOG_LEVEL=warn` no queda nada). No se
agregó migración.

Cómo leerlo: filtrar las líneas `webvitals.sample` del log del backend y sacar percentiles por `page`. Por ejemplo, con el
log en JSON por línea (`{"level","ts","event",...}`, ver `backend/src/observability/logger.ts`):

```bash
docker compose logs backend --no-log-prefix --since 24h \
  | jq -cR 'fromjson? | select(.event? == "webvitals.sample")' \
  | jq -s 'group_by(.page) | map({page: .[0].page, n: length,
      lcp_p75: (map(.lcp // empty) | sort | .[(length*0.75|floor)])})'
```

Activación (acción del dueño): poner `WEB_VITALS_BEACON_ENABLED=true` en el backend, `WEB_VITALS_BEACON=true` (o una
fracción) en el build del frontend, reconstruir y desplegar. Para apagar: volver cualquiera de los dos a `false`.

Decisión del dueño, no tomada: si hiciera falta guardar las muestras para comparar semanas, una tabla mínima sería

```sql
CREATE TABLE web_vitals_samples (
  id BIGSERIAL PRIMARY KEY,
  received_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  page TEXT NOT NULL,
  nav TEXT NOT NULL,
  lcp INTEGER, fcp INTEGER, ttfb INTEGER, inp INTEGER, cls REAL
);
```

con un borrado periódico de lo que tenga más de 30 días. No está creada; el log alcanza para empezar.

## Cómo activarlo

Acción del dueño, fuera del repo:

1. Que el workflow esté en `main` (para correrlo a mano alcanza con eso).
2. Prendido por defecto desde 2026-12-17: corre en cada pull request que toque el frontend. Para apagarlo, **Settings >
   Secrets and variables > Actions > Variables**: `WEB_VITALS_ENABLED` con el valor `false`.
3. Mirar las tres primeras corridas: que cada vista tenga tres registros, que los números sean estables entre corridas
   (dispersión del LCP menor al margen) y calibrar los topes con `--sugerir` en un commit que diga por qué.

Apagarlo: borrar la variable. Volverlo requerido: branch protection, decisión del dueño.

## Costo

Estimación, no medida. En runners de GitHub: instalar y navegadores 2 a 3 minutos, build 1, y 8 vistas por 3 cargas con la
CPU y la red frenadas (10 a 20 s cada una con un worker) 4 a 8 minutos. Entre 7 y 12 minutos por push a un pull request de
frontend; con los 2000 minutos gratis son unas 170 corridas al mes si no corre nada más. Por eso está apagado por defecto y
documentado en `docs/CI-COST.md`. La medición de `expect-map` (manual) son unos 20 a 30 minutos.

## Revisión

- Un pull request que sube un tope dice por qué en el commit, con el número medido.
- Una vista nueva en `visual.spec.ts` o en `view-map.json` agrega su presupuesto y su abridor en `web-vitals.spec.ts`.
- Una métrica en aviso en dos corridas seguidas se investiga antes de que se vuelva falla.
- Lo que el spec no puede medir (un teléfono real, Safari, la red del usuario) se dice en el pull request; no se infiere del
  laboratorio.
