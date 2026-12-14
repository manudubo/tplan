# Spike Svelte 5: la vista de perfil

> **Código borrado (2026-12-12).** Siguiendo la recomendación de este informe (quedarse con el kit propio), la carpeta
> `spikes/svelte-profile/` se borró en un commit aparte. Este documento queda como registro de la medición y la
> decisión. Para recuperar el spike, revertí ese commit (`git log -- spikes/svelte-profile` lo encuentra).

Fecha: 2026-12-12. Rama `wip/ola6-v`. Origen: auditoría 2026-12-12, anexo 02 (sección C, decisión de stack; REF-01 y
REF-02) y anexo 04 (evaluación de frameworks, alrededor de la línea 736). Los dos anexos recomiendan cosas distintas:
el 02 propone adoptar Svelte 5 por vistas (estrangulador) y el 04 propone quedarse con TypeScript y el kit propio. Este
spike mide una vista real para decidir con datos.

## Objetivo

Migrar **solo** la vista de perfil a Svelte 5, con un tope de una semana-persona, y medir contra la versión actual:

1. el JS inicial de la página (gzip y bytes sin comprimir);
2. las líneas de código de la vista;
3. el esfuerzo de un cambio real hecho en las dos versiones.

Ninguna otra vista se migró. El frontend no cambió: ni `frontend/package.json`, ni `vite.config.ts`, ni el build de
producción.

## Armado

- Carpeta propia `spikes/svelte-profile/`, con su `package.json` y su `package-lock.json`. No está en los `workspaces`
  de la raíz. Se instaló con `npm install --ignore-scripts`, desde el registro oficial de npm:
  `svelte` 5.60.2, `@sveltejs/vite-plugin-svelte` 7.3.3 y `vite` 8.3.8, la misma versión de Vite que usa el
  frontend. `node_modules`, `dist` y `dist-baseline` de esa carpeta están en `.gitignore`. El `package-lock.json` de
  la raíz y los `package.json` del frontend y del backend no cambiaron.
- Bandera: el build del spike exige `VITE_FEATURE_SVELTE_PROFILE=1` (los scripts npm la ponen) y, si falta, se niega
  a construir. Como el spike no está conectado al frontend, no hay bandera en producción: el spike no puede llegar a
  un usuario.
- La app del spike importa por ruta relativa, con el mismo alias `@`, los módulos reales: cliente de la API, auth,
  i18n, estilos, `Sheet`, diálogos de cuenta y contraseña, nav y buscador. También usa los mismos plugins de build
  que tocan el HTML (`cspPlugin`, `authPreloadPlugin`, `bootGuardPlugin`, `mobileMetaPlugin`) y el mismo target de
  navegadores (`BUILD_TARGET`).
- `npm run build:baseline` arma la página de perfil **actual** (`frontend/profile.html` + `src/pages/profile.ts`) sola,
  con esa misma configuración. Así la comparación usa el mismo chunking en las dos versiones (ver Resultados).
- Comandos, desde `spikes/svelte-profile/`: `npm run build`, `npm run build:baseline`, `npm run measure`,
  `npm test` y `node --experimental-strip-types scripts/loc.ts`.

## Qué se migró

| Actual | Svelte 5 |
|---|---|
| La tarjeta de `frontend/profile.html` (dentro de `<main>`) | `src/Profile.svelte` (marcado y lógica) |
| `src/pages/profile.ts` (493 líneas) | `src/Profile.svelte` y `src/main.ts` (arranque, `watchAuth`) |
| `src/modules/passkeyList.ts` | `src/PasskeyList.svelte` |
| Hoja de borrar llave armada con `createElement` en `profile.ts` | `src/PasskeyDelete.svelte`, montado dos veces (cuerpo y pie) dentro del `Sheet` propio |

Se conservó todo lo visible: los mismos ids, clases, textos por `t()` (copy en español), botones deshabilitados hasta
conocer la sesión, mensajes de estado (incluido el temporizador tal como está hoy), esquinas rectas (no hay estilos
nuevos: los componentes no tienen `<style>`) y nada de emojis. Siguen siendo imperativos y compartidos, sin migrar:
`Sheet`, los diálogos de borrar cuenta y de contraseña, la tarjeta de contraseña de respaldo (se monta con
`{@attach}`), los selectores de idioma y tema (los monta `initI18n` en los slots que pinta el componente), la nav y el
buscador.

No hay navegador en este entorno: **no hay capturas** y no se corrió el lint de Playwright ni los e2e. La paridad
visible se comprobó con tests en jsdom (abajo), no mirando la página.

Pruebas del spike (`tests/profile.test.ts`, corren con el Vitest del frontend, sin instalar nada): el árbol de
elementos es el mismo que el de `profile.html` antes de la sesión; después de la sesión, la lista de llaves es igual,
nodo por nodo, a la que arma `passkeyList.ts` (sin los comentarios ancla de Svelte y con los atributos ordenados); un
error al registrar muestra el estado; la hoja de borrar abre con el foco en Cancelar y muestra el resguardo de la
última llave. La primera corrida encontró una diferencia real: espacios en blanco entre los `span` de la lista, que
la plantilla de Svelte agrega si no se escribe todo pegado. Se corrigió en la plantilla.

## Resultados

Medición del JS inicial: bytes gzip (nivel 9) y sin comprimir de los `<script>` y `modulepreload` de `profile.html`,
con el mismo método que `frontend/build/bundleBudget.ts` (`scripts/measure.ts` reutiliza su `upFrontAssets`). Builds
con `CSP_ALLOW_MISSING_ORIGINS=true`.

| Métrica | Kit propio (actual) | Svelte 5 | Diferencia |
|---|---:|---:|---:|
| JS inicial, página sola (gzip) | 49 036 B | 67 134 B | **+18 098 B (+36,9 %)** |
| JS inicial, página sola (sin comprimir) | 144 494 B | 191 033 B | +46 539 B (+32,2 %) |
| de eso, runtime de Svelte (gzip / sin comprimir) | 0 | 16 570 B / 42 060 B | +16,6 KB gzip |
| de eso, chunk de la página (gzip / sin comprimir) | 13 953 B / 44 870 B | 16 140 B / 49 590 B | +2,2 KB gzip (el marcado pasa del HTML al JS) |
| Documento HTML (gzip / sin comprimir) | 2 739 B / 8 819 B | 1 470 B / 3 763 B | -1 269 B gzip |
| Total primera carga, HTML + JS (gzip) | 51 775 B | 68 604 B | +16 829 B (+32,5 %) |
| CSS inicial (gzip) | 10 956 B | 10 956 B | 0 |
| Líneas de la vista (regla abajo) | 538 | 411 | -127 (-23,6 %) |
| Caracteres de la vista, sin espacios | 18 624 | 17 098 | -1 526 (-8,2 %) |
| Cambio real (FP-14): archivos tocados | 2 | 2 | igual |
| Cambio real (FP-14): líneas del diff, código | +7 / -1 | +8 / -3 | igual en la práctica |
| Cambio real (FP-14): líneas del diff, test | +17 (escaneo del fuente) | +17 (conducta, con timers falsos) | igual en tamaño; distinto en lo que prueba |

Contexto de producción: en el build completo del frontend (16 páginas, chunks compartidos) `profile.html` carga hoy
64 951 B gzip y 183 735 B sin comprimir en 26 archivos, con un techo de presupuesto de 65 520 B. Sumar el runtime de
Svelte (unos 16,6 KB gzip, que en el MPA sería un chunk compartido) la dejaría cerca de 81 a 83 KB, por encima de su
techo. El piso del runtime, medido con un componente mínimo (un botón con un `$state`), es de unos 11,9 KB gzip: es
costo fijo por página que use Svelte, y lo pagan todas las páginas que tengan aunque sea un componente.

Cómo se midió cada cosa:

- **JS inicial.** Página sola en las dos versiones, con la misma configuración, para que el número compare framework
  contra framework y no chunking contra chunking. La separación runtime / página sale de un build aparte que pone
  `svelte`, `esm-env` y `clsx` en un chunk propio (`SPIKE_SPLIT_SVELTE=1`).
- **Líneas.** `scripts/loc.ts`. Cuenta una línea si, recortada, no está vacía y no es solo comentario (`//`, bloque
  `/* */` o `<!-- -->`). Las líneas mixtas cuentan. De `frontend/profile.html` solo cuenta la tarjeta dentro de
  `<main>`: el resto del documento (head, nav, pie) es igual en las dos versiones. Actual: tarjeta (70) +
  `profile.ts` (395) + `passkeyList.ts` (73). Svelte: `main.ts` (41) + `Profile.svelte` (287) +
  `PasskeyList.svelte` (49) + `PasskeyDelete.svelte` (34). Aviso: escribí la versión Svelte más compacta (varias
  sentencias por línea), así que parte de la baja de líneas es estilo. Por eso agregué los caracteres sin espacios,
  que no cambian al juntar o partir líneas: ahí la diferencia es de 8 %.
- **Cambio real.** El hallazgo FP-14 del anexo 04, en su parte de estados: dos mensajes seguidos dejan corriendo el
  temporizador del primero, que oculta el segundo antes de tiempo, y el mensaje temporal no se anuncia (sin
  `role="status"`). Lo hice en las dos versiones, cada una con un test que falla sin el arreglo (lo comprobé), y medí
  el diff. Los dos diffs están en `svelte5-spike-perfil/cambio-fp14-kit-actual.diff` y
  `svelte5-spike-perfil/cambio-fp14-svelte.diff`. Ninguno quedó aplicado: la versión actual sigue igual (FP-14 no se
  arregla en esta rama) y el spike conserva la conducta actual para que la comparación sea justa. El esfuerzo de
  escribir el código fue el mismo. La diferencia está en el test: `profile.ts` no tiene un arnés que lo monte (corre
  `init` al importarse), así que el test de la versión actual, como los demás tests de esa página, solo puede revisar
  el texto del fuente; el componente Svelte se monta en jsdom y el test prueba la conducta con timers falsos.

## Riesgos

- **CSP.** La política generada es idéntica en las dos versiones (el mismo `cspPlugin`): sin `unsafe-eval` y sin
  scripts inline nuevos. Los componentes no tienen `<style>` y se compilan con `css: 'external'`, así que no se
  inyectan estilos en tiempo de ejecución. Dos notas: la política actual ya permite `style-src 'unsafe-inline'`, así
  que el spike no prueba que Svelte funcione sin eso; y el runtime arma las plantillas con `innerHTML` sobre un
  `<template>`, lo que exigiría una política de Trusted Types el día que se active `require-trusted-types-for` (hoy
  no está).
- **Tests a reescribir.** 7 archivos de tests unitarios leen el fuente de `profile.ts` o de `passkeyList.ts` con
  expresiones regulares (`profile-actions`, `profile-es`, `passkey-delete`, `passkey-list-xss`,
  `in-app-banner-coverage`, `form-normalization`, `change-queue-misc`). Otros 2 leen el marcado de la tarjeta en
  `profile.html` (`dashboard-profile-redesign` y `first-run-simplified`; `profile-actions` y `profile-es` también lo
  leen). Habría que rehacerlos todos como tests de conducta. Los e2e de perfil y llaves
  (`profile-es`, `profile-passkey-delete`, `passkeys`, `account-delete`, `real-stack-account`) usan ids y roles que
  se conservaron, pero no se pudieron correr aquí.
- **Dos sistemas.** Mientras dure la migración conviven `h()`/`reconcile`/`signals.ts` del editor, el DOM imperativo
  de las demás páginas y Svelte. El spike ya lo muestra en chico: la hoja de borrar es Svelte montado dentro de un
  `Sheet` imperativo, montando el pie en un `DocumentFragment` (funciona, pero los tipos de `mount` piden un
  `Element` y hubo que forzarlo). Cada página que use un componente paga el runtime completo.
- **Herramientas que faltan.** No instalé `svelte-check`, `eslint-plugin-svelte` ni `@testing-library/svelte` (serían
  dependencias nuevas). Sin `svelte-check`, el TypeScript de los `.svelte` no se revisa: el `npm run typecheck` del
  frontend no los ve. Adoptar Svelte en serio las necesita, más un archivo de convenciones para agentes (el riesgo de
  sintaxis de Svelte 4 que ya marca el anexo 02).
- **Piso de navegadores.** Pasé los chunks del spike por esbuild con target `safari16` sin errores. No es una prueba
  en Safari real.

## Recomendación

**Quedarse con el kit propio** para las vistas existentes, como propone el anexo 04, y no seguir con la migración por
vistas del anexo 02.

Razones, con lo medido:

1. El criterio de salida de la fase 0 del anexo 02 era un delta de 5 KB gzip como máximo. El medido es de 18,1 KB
   gzip de JS (16,8 KB contando el HTML que se ahorra): más de tres veces el tope. El runtime solo ya cuesta entre
   12 y 16,6 KB gzip, y en una app multipágina lo paga cada página que tenga un componente. Perfil quedaría por
   encima de su presupuesto actual.
2. La vista no se achica de verdad: 8 % menos caracteres. El marcado se mueve del HTML al JS, en lugar de
   desaparecer. La lógica (auth, borrar llave con reautenticación, export, resguardo de la última llave) es la misma
   en los dos lados, porque vive en los módulos compartidos.
3. El cambio real costó lo mismo en código. Lo que Svelte sí mejoró es que la vista se pueda probar por conducta.
   Eso se consigue también en el kit propio con lo que el anexo 04 ya pide (estado explícito por página y una función
   de montaje que no corra `init` al importarse), sin sumar un segundo sistema ni runtime.

Svelte sigue siendo razonable para una pieza grande y nueva que se escriba desde cero, como dice el anexo 04. Si se
reabre la decisión, el próximo dato a medir es el editor (`trip-edit`), donde el kit propio pesa más (REF-02) y el
runtime se amortiza mejor. Esta medición de perfil no alcanza para eso.

## Tiempo y lo que quedó afuera

Tope: una semana-persona. La migración, los tests de paridad, las mediciones y el cambio real entraron holgadamente
(estimo dos a tres días-persona de trabajo equivalente). Quedó afuera:

- capturas, lint de Playwright y e2e, porque no hay navegador aquí;
- conectar el spike al frontend real con `VITE_FEATURE_SVELTE_PROFILE` (se eligió una app aparte para no tocar
  `frontend/package.json` ni el build de producción);
- `svelte-check`, `eslint-plugin-svelte` y `@testing-library/svelte` (dependencias nuevas, no autorizadas);
- medir INP y LCP en un teléfono real;
- migrar `Sheet` o los diálogos de cuenta: no son de la vista de perfil, los comparten otras páginas.

Acción manual del dueño: ninguna obligatoria. Si se decide no seguir, la carpeta `spikes/svelte-profile/` se puede
borrar entera, porque nada del frontend depende de ella.
