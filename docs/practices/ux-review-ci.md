# Revisión de UX en CI (capturas, axe y líneas base por pull request)

Estado: **escrito, sin correr.** El workflow, el spec y los scripts están en el repo y tienen tests estáticos, pero nunca
corrieron en GitHub ni en un navegador (donde se escribieron no hay navegador). Está apagado hasta que el dueño lo active.

Origen: auditoría 2026-12-12, anexo 13 (catálogo de agentes, fila "UX con Playwright") y paso 5 de
`docs/design/roadmap/10-ux-ui-profundizacion.md` ("que la calidad visual no vuelva a depender de una persona").

## Por qué

Hoy la calidad visual depende de que alguien se acuerde de mirar: el lint de layout mide geometría, las líneas base de
`visual.spec.ts` solo corren a mano (`visual-baselines.yml`) y el skill `ui-review` lo corre una persona o un agente cuando
se acuerda. Este workflow saca las capturas y corre axe solo, en cada pull request que toca la interfaz, y deja el resultado
en un comentario. No bloquea: informa.

## Qué hace

Workflow `.github/workflows/ux-review.yml`, en `pull_request` (abierto, push nuevo, reabierto, listo para revisar) cuando el
cambio toca `frontend/`, los fixtures de los specs o la propia revisión. Dos jobs:

1. **`shots`** (sin permiso de escritura: solo `contents: read`, sin secretos, sin token en disco).
   - Calcula las vistas tocadas: `git diff` del merge commit contra su base y `scripts/ux-review/views.mjs` con el mapa
     `scripts/ux-review/view-map.json`. Por cada ruta: lo de `ignore` (tests unitarios, docs, páginas demo) no elige nada;
     lo de `global` (estilos compartidos, componentes, i18n, build, fixtures, la revisión misma) elige **todas** las vistas;
     las `rules` eligen vistas con nombre; una ruta de `frontend/` que ninguna regla cubre elige todas. Si no queda ninguna,
     también todas. Ante la duda, todas.
   - Vistas: `landing`, `dashboard`, `dialog-create-trip`, `trip-city`, `profile`, `editor-route` y `styleguide` (las mismas
     de `tests/e2e/visual.spec.ts`, con los mismos fixtures).
   - Instala con `npm ci --ignore-scripts` (nunca corre scripts de instalación) y axe-core 4.12.1 con `--ignore-scripts`.
   - Compila el frontend con el entorno de los jobs e2e y la página del styleguide (`VITE_STYLEGUIDE=1`). No hay Keycloak
     ni backend: el spec mockea la API, el IdP y los terceros (`tests/e2e/fixtures/`).
   - Corre `tests/e2e/ux-review.spec.ts`: por vista, captura a 390, 768, 1280 y 1920 px, claro y oscuro (8 por vista), con
     las mismas condiciones que las líneas base (animaciones apagadas, sin caret, `fixtures/visual.css`); axe (WCAG 2.2 AA)
     sobre la misma página; y comparación con la línea base commiteada de `visual.spec.ts` si existe (hoy solo hay nombres
     para 390 y 1280, y todavía no hay ninguna commiteada). Una línea base que falta se informa, nunca falla. El paso tiene
     `continue-on-error`: un hallazgo nunca rompe el job; si una página no abre, esa captura falta en el resumen.
   - Sube dos artifacts: `ux-review` (capturas, imágenes de diferencia, registros y el reporte de Playwright, **3 días**) y
     `ux-review-summary` (solo `ux-summary.json`, **1 día**), validado con el esquema cerrado antes de subirlo.
2. **`comment`** (solo `pull-requests: write`, más `contents: read` para el checkout; sin secretos).
   - Hace checkout del commit **base** del pull request, solo `scripts/ux-review`: el esquema, la lista de vistas y el
     publicador vienen de la rama destino, no del pull request.
   - No instala nada y corre un solo script: `scripts/ux-review/publish-comment.mjs`.
   - Descarga **solo** `ux-review-summary`, lo valida de nuevo con `summary-schema.mjs` (claves cerradas, vistas del mapa de
     la base, anchos, temas e impactos conocidos, ids de reglas de axe con la forma `[a-z0-9-]`, números acotados) y exige
     que sea del commit cabeza del pull request. Si algo no encaja, no publica nada.
   - Crea o edita **un** comentario (marcador `<!-- tplan-ux-review -->`, autor `github-actions[bot]`): violaciones de axe por
     impacto (una por regla y vista), por vista las capturas, las reglas y las diferencias visuales (ancho, tema y
     porcentaje), y el link al artifact, armado con el entorno del job (servidor, repo, número de corrida) más el id numérico
     validado. El texto del comentario sale solo de números e ids validados: nada del pull request llega como texto libre.
   - Nunca aprueba, mergea, etiqueta ni pushea. Solo usa los endpoints de comentarios de issue.

Nunca corre en forks, en Dependabot ni en drafts. Corre solo en runners de GitHub (`ubuntu-24.04`), nunca en los
self-hosted: esos viven en el host de producción y solo corren código confiable de `main` (A1, OPS-01, OPS-04). No es un check
requerido.

## Cómo activarlo

Acción del dueño, fuera del repo:

1. Que este workflow esté en `main`. El job `comment` corre los scripts del commit base, así que el pull request que lo
   agrega no puede comentar (fallaría el job `comment`, sin efectos): funciona desde el pull request siguiente.
2. Prendido por defecto desde 2026-12-17: corre en cada pull request que toque la interfaz. Para apagarlo, **Settings >
   Secrets and variables > Actions > Variables**: `UX_REVIEW_ENABLED` con el valor `false`.
3. Opcional, para que haya comparación: generar las líneas base con **Actions > Visual baselines > Run workflow**, modo
   **update**, mirarlas y commitearlas (`docs/practices/visual-baselines.md`). Sin ellas, cada captura sale "sin línea base".
4. Mirar la primera corrida: que el job `shots` encuentre axe (con `CI_AXE=1` falla si falta), que el artifact tenga 8
   capturas por vista y que el comentario aparezca una sola vez y se edite en el push siguiente.

Apagarlo: borrar la variable o ponerle otro valor. Volverlo bloqueante (check requerido o fallar ante `critical`) es una
decisión del dueño, después de unas semanas de comentarios útiles; no está hecho.

## Costo

Estimación, no medida (nunca corrio). Todo en runners de GitHub, así que gasta minutos del plan aunque el resto del CI use
el runner propio:

- `shots`: instalar (1 a 2 min con cache), navegadores con dependencias (1 a 1,5 min), build (alrededor de 1 min) y el
  spec (8 capturas con axe por vista, unos 5 s cada una con 2 workers: unos 3 min con las 7 vistas). Entre 4 y 9 minutos.
- `comment`: menos de 1 minuto (se factura 1).
- Por push a un pull request de interfaz: unos 5 a 10 minutos. Con los 2000 minutos gratis de un repo privado son unas 200
  a 400 corridas por mes, compartidos con el resto de lo que corre en GitHub (`docs/CI-COST.md`). La `concurrency` cancela
  la corrida vieja cuando llega un push nuevo, y los drafts no corren: abrir como draft y marcar listo una vez.
- Sin modelo: no hay costo de API.
- Artifacts: decenas de MB por corrida, borrados a los 3 días (capturas) y a 1 día (resumen).

## Qué no detecta

- Páginas y estados fuera de las 7 vistas: páginas demo de ciudades, `recover`, `privacy`, `account-deleted`, el planner con
  IA, la mayoria de los diálogos y hojas, menús abiertos, errores, carga, offline. Solo el estado inicial, arriba de todo
  (salvo el styleguide, página completa, y el dialogo de crear viaje).
- Interacción: no toca, no escribe, no hace scroll ni gestos. El lint de layout, el styleguide y los specs e2e cubren parte.
- Otros motores y dispositivos: solo Chromium de escritorio con viewport cambiado; ni WebKit, ni Firefox, ni un teléfono real
  (sin tacto, sin barra de URL, sin teclado en pantalla).
- Datos reales: los fixtures son sintéticos y cortos; textos largos, idiomas y fotos reales quedan afuera.
- Gusto y jerarquía: no hay modelo que opine si algo se ve bien. axe encuentra una parte de los problemas de accesibilidad
  (contraste, nombres, roles), no todos, y nada de usabilidad.
- Diferencias a 768 y 1920 px: `visual.spec.ts` solo tiene líneas base a 390 y 1280, así que esas capturas siempre salen
  "sin línea base". Y hasta que el dueño commitee líneas base, ninguna se compara.
- La comparación usa `tests/e2e/fixtures/pixelDiff.ts` (distancia de color por pixel, tope 0,2 % como
  `maxDiffPixelRatio`), parecida pero no identica al comparador de `toHaveScreenshot`: un porcentaje chico puede ser ruido.
- Rendimiento y Web Vitals (Lighthouse sigue en `security.yml`), el tema de Keycloak y cualquier cosa del backend.
- Pull requests de forks y de Dependabot: no se revisan.

## Agregar un modelo después

No hay paso con LLM. Si más adelante se quiere que un modelo mire las capturas, seguir el patrón de
`.github/workflows/qa-continuous-audit.yml` (AI-01 a AI-03): un job aparte, sin permiso de escritura y con solo el secreto
del modelo, que lea el artifact de capturas como dato no confiable y produzca un JSON con esquema cerrado; el job `comment`
sigue siendo el único que escribe, sin secretos, y solo publica lo que pasa la validación, como texto inerte.

## Correrlo a mano

```bash
cd frontend && VITE_STYLEGUIDE=1 VITE_API_URL=http://localhost:8787/api VITE_KEYCLOAK_URL=http://localhost:8080 \
  VITE_KEYCLOAK_REALM=japan-trip VITE_KEYCLOAK_CLIENT_ID=japan-trip-frontend npx vite build && npx vite preview --port 5173 --strictPort
cd tests && UX_REVIEW_DIR=/tmp/ux UX_REVIEW_VIEWS=profile,landing SKIP_REAL_AUTH=1 \
  AXE_CORE_PATH=/ruta/a/axe-core/axe.min.js npx playwright test --project=chromium e2e/ux-review.spec.ts
UX_REVIEW_VIEWS=profile,landing HEAD_SHA=$(git rev-parse HEAD) node scripts/ux-review/build-summary.mjs /tmp/ux /tmp/ux-summary.json
```

Las capturas hechas en una laptop no se commitean nunca como líneas base (`visual-baselines.md`, regla 5).

## Checklist de revisión

- [ ] Una página o vista nueva que importa: agregarla a `view-map.json` (vista y reglas) y su apertura en `ux-review.spec.ts`.
- [ ] Un archivo compartido nuevo (estilo base, componente): agregarlo a `global` del mapa.
- [ ] Ningún cambio da permisos de escritura al job `shots`, ni hace que `comment` lea otro artifact que el resumen.
- [ ] Ninguna acción nueva sin fijar por SHA a uno que el repo ya usa.

## Enforcement

`frontend/tests/workflows-ux-review.test.ts` (runner de GitHub, la variable, permisos por job, pins, retención, el job
`comment` lee solo el resumen validado), `frontend/tests/workflows-runner-trust.test.ts` y `workflows.test.ts` (reglas de
todos los workflows), `frontend/tests/axe-in-ci.test.ts` (axe instalado y obligatorio en el paso que corre el spec),
`scripts/ux-review/ux-review.test.mjs` (mapa de rutas a vistas, esquema, armado del resumen y del comentario; corre en el job
`test-scripts` de `ci.yml`).
