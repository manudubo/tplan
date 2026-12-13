# UX / UI en vivo (mobile primero)

Recorrí en vivo el stack local (front `http://localhost:5173/PruebaMapJapan/`, Keycloak `:8280`, mail sink `:18125`) con Playwright 1.60. Usé seis perfiles: iPhone 15 y iPhone SE (WebKit), Pixel 7 y Galaxy S9+ (Chromium), Firefox a 390x844 y desktop a 1440x900, en claro y en oscuro, más una pasada con `reducedMotion: 'reduce'`. Firefox no emula un móvil completo (no tiene `isMobile`, toques ni la UA móvil), así que sólo sirve para ver el ancho. Registré una cuenta propia por la UI real: alta con passkey (autenticador virtual por CDP), verificación por código y después contraseña. Con esa cuenta creé un viaje "Kioto 5 días" con 15 lugares y probé todos los paneles del editor, la vista del viaje, el enlace público, la búsqueda, el planificador IA sin clave, el modo offline (con y sin service worker), el perfil (idioma, tema, passkeys, cambio de contraseña), la recuperación y, al final, el borrado de la cuenta. Las capturas quedaron en (entorno de la auditoría, no incluido) (340 en total) y copié 37 representativas a [`capturas/`](capturas/)ux-*.png`.

En general la UI está muy cuidada. No encontré overflow horizontal en ninguna vista ni dispositivo, ningún texto renderizado está por debajo de AA en claro ni en oscuro, en touch casi todos los controles llegan a 44 px y el modo de movimiento reducido se respeta en todo el sitio. Los problemas son de flujo y de honestidad del estado:

- un fallo de un servicio de terceros enciende el banner "Cannot reach the server";
- el mensaje de rate limit promete esperar 120 s cuando el servidor bloquea hasta casi una hora;
- planificar 5 días en Kioto con 3 lugares por día cuesta unos 37 toques y 17 textos;
- hay un CLS de 0,27–0,32 en el perfil;
- el español está incompleto en la vista del viaje.

Hallazgos: 0 críticos, 3 altos, 11 medios, 9 bajos, 4 informativos (27 en total). No modifiqué el repo. El stack siguió en pie todo el tiempo. Una nota operativa: el bucket por IP de creación de viajes (60 por hora, compartido por todos los agentes desde 127.0.0.1) se agotó durante el recorrido y tuve que esperar a que se liberara.

## Hallazgos

### Crítico

Ninguno.

### Alto

#### UX-01 — Un 502 de un servicio de terceros muestra "Cannot reach the server" con la app funcionando
- **Dónde:** `frontend/src/api/client.ts:189` (`reportApiStatus(response.status)` para toda respuesta); `frontend/src/modules/offlineBanner.ts:25` (`FAILURE_THRESHOLD = 2`), `:61-63` (`isGatewayFailure` cuenta 502/503/504) y `:97-100`; `backend/src/routes/city-feed.ts:341` (`feed_unavailable`, 502) y `backend/src/routes/geocode.ts:260` (`geocoder_unavailable`, 502).
- **Qué vi:** en la vista de ciudad del viaje propio (Pixel 7), el feed de noticias falló dos veces (Google News inaccesible) y apareció arriba el banner global "Cannot reach the server · Your device is online, but the last requests to this app failed…" con "Check again". Mientras tanto el itinerario cargaba y se podía editar. Captura: `shots/ux-pixel7-trip-city-false-unreachable.png`. Con el geocoder caído pasa lo mismo, y es lo que va a pasar cada vez que Nominatim o la fuente RSS limiten o se caigan.
- **Por qué importa:** es un falso negativo del estado del sistema (NN/g, heurística 1, *visibility of system status*). El usuario cree que perdió conexión, deja de editar o recarga, y además se acostumbra a ignorar el banner, que deja de servir cuando la caída es real.
- **Cómo arreglarlo:** que el backend distinga "nuestro servidor no responde" de "un proveedor de terceros no responde". El backend no debería contestar 502 cuando el error es del proveedor y la respuesta lleva nuestro sobre JSON:
  ```ts
  // backend/src/routes/city-feed.ts:341  (y geocode.ts:260)
  - return c.json({ success: false, error: 'feed_unavailable' }, 502);
  + c.header('Retry-After', '60');
  + return c.json({ success: false, error: 'feed_unavailable', upstream: true }, 503);
  ```
  ```ts
  // frontend/src/api/client.ts:189
  - reportApiStatus(response.status);
  + // Sólo un gateway sin nuestro sobre JSON (proxy/servidor caído) cuenta como "no llego al servidor".
  + const ours = response.headers.get('content-type')?.includes('application/json');
  + reportApiStatus(ours && response.status !== 502 && response.status !== 504 ? 200 : response.status);
  ```
  Y, para cada widget, un estado local ("Noticias no disponibles ahora · Reintentar") en vez del banner global. Agregar un test e2e: city-feed en 503 con sobre JSON no debe mostrar `.offline-banner`.
- **Esfuerzo:** S

#### UX-02 — El rate limit dice "Wait 120 seconds" cuando el bloqueo real es de hasta ~58 minutos
- **Dónde:** `frontend/src/modules/failure.ts:27` (`MAX_RETRY_WAIT_SEC = 120`) y `:33-35` (`Math.min(raw, MAX_RETRY_WAIT_SEC)`). En el backend, `backend/src/middleware/rate-limit.ts:260` (creación de viajes: 60 por hora por IP).
- **Qué vi:** al crear el viaje apareció "We couldn't create the trip · Too many requests. Wait 120 seconds and try again. What you typed is kept." con "Try again" habilitado (`shots/ux-pixel7-create-ratelimited.png`). El `Retry-After` real fue 198 s y, en el siguiente intento, 3506 s. Cada "Try again" a los 120 s volvió a fallar. Además, la página de pendiente tenía dos `h1` visibles ("We couldn't create the trip" y el nombre del viaje), y el borrador vivía sólo en `sessionStorage`: al abrir otra pestaña se perdió y me llevó al dashboard.
- **Por qué importa:** el mensaje promete algo falso y el botón invita a fallar otra vez. Esto rompe la confianza en el único momento en que el usuario está escribiendo su primer viaje. Con 60 viajes por hora por IP, una oficina o un CGNAT móvil comparten el cupo, así que en producción no es un caso raro.
- **Cómo arreglarlo:**
  ```ts
  // failure.ts: no recortar; formatear.
  - return { kind: 'rate', retryAfterSec: raw > 0 ? Math.min(raw, MAX_RETRY_WAIT_SEC) : null };
  + return { kind: 'rate', retryAfterSec: raw > 0 ? raw : null };
  ```
  En la vista, si la espera supera 120 s, mostrar "Probá de nuevo a las 03:04 (en 58 min)" con `Intl.DateTimeFormat`, y dejar "Try again" deshabilitado con una cuenta regresiva viva (`aria-live="polite"` cada 30 s). Guardar el borrador en `localStorage` con TTL de 24 h y un único `h1`. A producto: subir el bucket por usuario autenticado y no castigar por IP a usuarios con sesión.
- **Esfuerzo:** S (front) + S (ajuste de buckets)

#### UX-03 — Planificar "5 días en Kioto, 3 lugares por día" cuesta ~37 toques y 17 textos
- **Dónde:** el flujo atraviesa `frontend/dashboard.html:160-190` (hoja de creación), `frontend/src/modules/dateShortcuts.ts:21` (`LENGTHS = [3, 7, 14]`), la vista de ruta y la de ciudad del editor (`frontend/src/pages/trip-edit/…`) y el cambio de día (los chips de día del editor).
- **Qué medí** (Pixel 7, registro en (entorno de la auditoría, no incluido)):
  - Crear: New Trip, Pick dates, dos selectores nativos de fecha (~6 toques), Create, foco en "Add a destination", elegir Kyoto, "Add places": unos 12 toques y 2 textos (nombre y "Kyoto").
  - Lugares: 15 elecciones + 5 focos en el buscador + 4 cambios de día = 23 toques y 15 textos.
  - Total: unos 37 toques y 17 entradas de texto.
  - Cada "agregar" tarda 40–59 ms hasta guardar (muy bien).
  - Al agregar un lugar el foco se queda en el buscador (muy bien), pero al tocar otro día el foco se pierde: el `focusLog` vuelve a `""` y hay que volver a tocar el campo.
  - Los atajos no tienen "5 días" ni largo libre.
  - En un viaje de una sola ciudad igual se pasa por la vista de ruta, con una lista "Cities" de un elemento.
- **Por qué importa:** esta es la tarea central del producto. Wanderlog, que es la referencia del rubro, promete "Rearrange the order of places easily by drag-and-drop" y un optimizador de ruta ([App Store](https://apps.apple.com/app/id1476732439)). Ahí el costo por lugar es un toque más el texto, como acá, pero sin taxis entre pantallas.
- **Cómo arreglarlo** (de ~37 a ~20 toques):
  1. En la hoja de creación, un campo "¿A dónde?" con autocompletado de ciudad y un stepper "Días: [−] 5 [+]" con la fecha de inicio. Crea viaje, destino y días en un paso (ahorra ~7 toques).
  2. Si el viaje tiene una sola ciudad, entrar directo a la vista de ciudad (ahorra 1 toque y una pantalla).
  3. Al cambiar de día, mover el foco al buscador del día y mantener abierto el teclado (`input.focus({preventScroll:true})` dentro del handler del chip). Ahorra 4 toques.
  4. En el buscador vacío, sugerencias "Populares en Kioto" con un "+" de un toque (sin texto), alimentadas por la demo propia o por la caché del geocoder.
  5. Agregar `5` a `LENGTHS` o reemplazar los atajos por el stepper.
- **Esfuerzo:** M

### Medio

#### UX-04 — En iPhone SE la landing no muestra ningún CTA arriba del pliegue
- **Dónde:** `frontend/index.html:117-123` (`padding: calc(38svh + 16px) 20px 32px` y la foto en `height: 38svh`).
- **Qué vi:** a 320x568 el viewport muestra la foto, el wordmark y un título de tres líneas, y el botón "Create your trip" queda abajo (`shots/ux-iphonese-landing-light.png`). En iPhone 15 y Pixel 7 el CTA sí entra.
- **Por qué importa:** en las pantallas más chicas la primera acción no se ve sin scroll. NN/g documenta que la atención se concentra arriba del pliegue.
- **Cómo arreglarlo:**
  ```css
  @media (max-height: 640px) {
    .landing-hero { padding-top: calc(24svh + 12px); }
    .landing-hero::before { height: 24svh; }
    .landing-title { font-size: clamp(30px, 9vw, 40px); }
  }
  ```
  O un CTA fijo en la barra inferior para usuarios sin sesión ("Empezar", 48 px).
- **Esfuerzo:** S

#### UX-05 — El selector flotante Plan/Mapa tapa contenido interactivo mientras se scrollea
- **Dónde:** `frontend/src/styles/trip-edit.css:134-147` (`.te-tabs { position: fixed; bottom: … + 12px; }`) y `:163-168` (sólo se oculta con snackbar, reordenar o campo con foco).
- **Qué vi:** en todos los teléfonos el selector queda encima de filas de actividad, botones "Details"/"More" y "Pegar un enlace de Google Maps" (`shots/ux-iphonese-editor-city-tabs-overlap.png`, `ux-pixel7-es-city-days-english.png` en el editor). Al final hay `padding-bottom` para poder llegar, pero a mitad de scroll el selector tapa objetivos táctiles.
- **Por qué importa:** con un toque se puede cambiar de pestaña sin querer. WCAG 2.2 2.4.11 (*Focus Not Obscured*) pide que el foco no quede tapado por contenido fijo.
- **Cómo arreglarlo:** ocultarlo al scrollear hacia abajo y mostrarlo al subir (como las barras de Material 3), o integrarlo como control segmentado en la barra sticky `.te-bar`, que ya existe en mobile. Además, en `html` `scroll-padding-bottom: calc(var(--jp-bottomnav-h) + 68px)` para que el foco por teclado no quede debajo.
  ```ts
  let y = scrollY; addEventListener('scroll', () => { tabs.classList.toggle('is-tucked', scrollY > y && scrollY > 120); y = scrollY; }, { passive: true });
  ```
  ```css
  .te-tabs.is-tucked { translate: 0 calc(100% + 24px); }
  @media (prefers-reduced-motion: no-preference) { .te-tabs { transition: translate 200ms cubic-bezier(.2,0,0,1); } }
  ```
- **Esfuerzo:** S

#### UX-06 — Perfil: CLS de 0,315 (Pixel 7) y 0,269 (S9+), y el email repetido cinco veces
- **Dónde:** `frontend/profile.html:40-62` (`#profile-name`, `#profile-email`, `#info-name/email/username` arrancan en "—").
- **Qué vi:** con CPU 4x y 4G, al llegar los datos el email largo reemplaza a "—" y parte en dos o tres líneas en `h1`, en la bajada y en tres `dd`. Las secciones de abajo bajan 228 px (`SECTION.profile-section` pasa de y=536 a 764). El usuario sin nombre ve el mismo email en el `h1`, en la bajada, en Name, en Email y en Username (`shots/ux-pixel7-profile-dark.png`).
- **Por qué importa:** el umbral "bueno" de CLS es ≤ 0,1 ([web.dev](https://web.dev/articles/defining-core-web-vitals-thresholds)). Además, la repetición diluye la jerarquía.
- **Cómo arreglarlo:** reservar alto con skeletons de dos líneas (`min-height: 2lh`) o pintar desde `getUserInfo()` del token antes de la API. Mostrar el email una vez, con `overflow-wrap:anywhere`. Ocultar Name si es igual al email y Username si es igual al email.
- **Esfuerzo:** S

#### UX-07 — Dashboard con sesión: LCP de ~3,0 s en un móvil medio (4x CPU + 4G)
- **Dónde:** `frontend/dashboard.html` (esqueleto de `trips-grid`), `frontend/src/pages/dashboard.ts` (render tras auth + `GET /trips`).
- **Qué medí:** Pixel 7 3060 ms y S9+ 3036 ms. El LCP es un `P` que aparece cuando llegan los viajes. FCP 708 ms, TBT 0–20 ms. Sin throttling, 196 ms.
- **Por qué importa:** queda al borde del umbral "bueno" de 2,5 s. Es la pantalla que más se abre.
- **Cómo arreglarlo:** stale-while-revalidate. Pintar la última lista de viajes cacheada (la PWA ya guarda viajes "Saved on this device") en el primer frame y revalidar después. Fijar el alto del skeleton igual al de la tarjeta final para que no sume CLS. Precargar el chunk de dashboard con `<link rel="modulepreload">`.
- **Esfuerzo:** M

#### UX-08 — El saludo muestra el email completo cuando no hay nombre
- **Dónde:** `frontend/src/pages/dashboard.ts:493-496` (`cleanPersonName(user?.name ?? …)` y `name.split(' ')[0]`).
- **Qué vi:** "Hello, ux-main-mxjrch19@example.test", truncado a "Hello, ux-mai…" en iPhone SE (`shots/ux-pixel7-dashboard-empty.png`). El registro no pide nombre (es opcional), así que este es el caso por defecto.
- **Por qué importa:** queda robótico y expone el email en pantalla (por ejemplo, si se comparte la pantalla).
- **Cómo arreglarlo:**
  ```ts
  const raw = cleanPersonName(user?.name ?? getUserInfo()?.name);
  const name = raw && !raw.includes('@') ? raw : null;
  ```
  Sin nombre: "Tus viajes" como `h1` y un enlace sutil "Agregá tu nombre" al perfil.
- **Esfuerzo:** S

#### UX-09 — Español incompleto en la vista del viaje y en el editor
- **Dónde:**
  - `frontend/src/modules/tripAdapter.ts:75-78`: `defaultDayLabel` llama a `formatIsoDate` sin locale, y `dates.ts:128` usa `'en-US'` por defecto.
  - `frontend/src/pages/tripDetail.ts:505-509`: el país se muestra tal como está guardado.
  - `frontend/src/pages/tripDetail.ts:857`: ``mountMapElement(slot, `Map of ${stop.name}`)`` tiene el aria-label en inglés.
  - Encabezado de ciudad del editor: "Kyoto, Japan".
- **Qué vi:** con el idioma en Español, la vista de ciudad muestra los chips "Mon 5 · Tue 6 · Wed 7" y en la lista "Mon 5" (`shots/ux-pixel7-es-city-days-english.png`), mientras el editor dice "lun 5 abr". También aparece "País: Japan" en la vista y "Japan · 5 abr – 9 abr" en la ruta del editor, mientras el selector de países dice "Japón".
- **Por qué importa:** mezclar idiomas en la misma pantalla se lee como un error. Además, el lector de pantalla anuncia el mapa en inglés.
- **Cómo arreglarlo:**
  ```ts
  // tripAdapter.ts
  - const weekday = formatIsoDate(iso, { weekday: 'short' });
  - const day = formatIsoDate(iso, { day: 'numeric' });
  + const weekday = formatIsoDate(iso, { weekday: 'short' }, intlLocale());
  + const day = formatIsoDate(iso, { day: 'numeric' }, intlLocale());
  ```
  Para el país, mapear el nombre guardado a código ISO y pasarlo por `displayCountryName` (`countries.ts:140`). Para el mapa, `t('tripPage.mapOf', { city })`. Agregar al spec `dashboard-es` una aserción contra `/\b(Mon|Tue|Wed|Thu|Fri|Sat|Sun)\b/` en la vista de ciudad.
- **Esfuerzo:** S

#### UX-10 — El registro de Keycloak no pide un email "de verdad" al teclado y suma campos opcionales
- **Dónde:** `terraform/keycloak/main.tf:376-389` (atributo `email` sin anotaciones) y `:391-416` (`firstName`/`lastName` visibles en el alta).
- **Qué vi:** en `#kc-register-form`, `email` es `type="text"` sin `inputmode` (`shots/ux-pixel7-kc-register-light.png`). En el login, en cambio, `username` sí tiene `inputmode="email"` y `autocomplete="username webauthn"`. El alta además muestra "First name" y "Last name" opcionales antes de la passkey.
- **Por qué importa:** en iOS y Android el teclado no trae "@" ni ".com". Cada campo extra en un alta resta conversión, y acá el nombre después sirve para el saludo (UX-08), así que conviene pedirlo después.
- **Cómo arreglarlo:** en el user profile, `annotations = { inputType = "html5-email" }` en `email` (tipo HTML5 soportado por el user profile de KC; verificarlo contra la versión 26 en uso). Mover nombre y apellido a un paso posterior en el perfil, o pedir un solo "¿Cómo te llamamos?" opcional en el dashboard.
- **Esfuerzo:** S

#### UX-11 — La fila de actividad en mobile es densa y tiene un campo de hora vacío sin rótulo
- **Dónde:** `frontend/src/styles/trip-edit-activity.css:123-133` (`.te-act-time { width: 112px; }`) y la fila `.te-act-main` (grip + número + hora + Details + More).
- **Qué vi:** cada actividad ocupa unos 85 px de alto con cinco controles en línea. El campo de hora vacío se ve como una caja en blanco o "--:-- --" sin etiqueta visible (`shots/ux-pixel7-editor-day1-full.png`, `ux-iphonese-editor-city-tabs-overlap.png`). El nombre editable no parece un campo hasta que se toca.
- **Por qué importa:** el ojo no encuentra lo importante (qué y cuándo) y el usuario no sabe si la caja vacía es un bug. Refactoring UI recomienda bajar el peso de las acciones secundarias y no rellenar con controles vacíos.
- **Cómo arreglarlo:** sin hora, mostrar un chip "＋ hora" (texto secundario, 44 px) en lugar del input. Juntar Details y More en un único botón "⋯" que abra la hoja. Dejar el grip sólo en modo reordenar (ya existe). La fila queda en nombre grande, meta secundaria (hora · área) y "⋯".
- **Esfuerzo:** M

#### UX-12 — Las ediciones offline en el editor viven sólo en memoria ("Don't close the tab yet")
- **Dónde:** `frontend/src/pages/trip-edit/status.ts:66` y el catálogo `frontend/src/i18n/catalog/en/editor.ts:41`.
- **Qué vi:** con `setOffline(true)` la edición se aceptó ("Offline · will save when you're back") y se guardó al volver (`shots/ux-pixel7-editor-offline-edit.png`). Pero el banner pide no cerrar la pestaña. En un móvil, el sistema descarta pestañas en segundo plano sin avisar.
- **Por qué importa:** es el caso de uso real de la app (un viaje en Japón sin datos) y la pérdida es silenciosa.
- **Cómo arreglarlo:** persistir la cola de cambios en IndexedDB (con `navigator.storage.persist()`, que ya se pide: `jp-storage-persist-asked`) y reenviarla al reabrir o con Background Sync donde exista. Cambiar el texto a "Guardado en este dispositivo · se sincroniza al volver la conexión".
- **Esfuerzo:** M

#### UX-13 — Fechas contradictorias en la demo: "Japan 2026", cuenta regresiva a 2027 y ciudades en marzo de 2026 (pasado)
- **Dónde:** `frontend/index.html:405-410` ("Example trip: Japan 2026" con `data-trip-start="2027-02-22"`); `frontend/kyoto.html:7,16,42` ("Mar 8 – 13, 2026"); lo mismo en las otras siete páginas de ciudad.
- **Qué vi:** hoy (12-12-2026) la landing dice "Japan 2026" y cuenta 71 días a febrero de 2027, y al entrar a Kioto el viaje "ya pasó" en marzo de 2026.
- **Por qué importa:** la demo es la prueba social del producto y estas inconsistencias le restan credibilidad.
- **Cómo arreglarlo:** fechas relativas generadas en build ("dentro de ~10 semanas") o un único `DEMO_START` del que salgan el título, la cuenta regresiva y las páginas de ciudad. El spec `demo-parity.spec.ts` ya existe: agregarle una aserción de coherencia de año.
- **Esfuerzo:** S

#### UX-14 — Mensajes offline duplicados y apilados
- **Dónde:** `frontend/src/modules/offlineBanner.ts` y el aviso de Keycloak inaccesible en la landing y el dashboard.
- **Qué vi:** offline y con SW, la landing muestra "You are offline…" y debajo "Can't reach the sign-in service right now". El dashboard muestra el banner y además la lista "Saved on this device" con otra explicación (`shots/ux-pixel7-landing-offline-stacked.png`, `ux-pixel7-dashboard-offline-sw.png`).
- **Por qué importa:** dos mensajes para una sola causa suman ruido y empujan el contenido útil (los viajes guardados) hacia abajo.
- **Cómo arreglarlo:** cuando `navigator.onLine === false`, suprimir el aviso del IdP y unificar todo en un único banner con la acción útil ("Ver viajes guardados").
- **Esfuerzo:** S

### Bajo

#### UX-15 — Objetivos táctiles por debajo de 44 px (ninguno por debajo de 24 en touch)
- **Dónde:** ver el inventario de controles más abajo. Casos: `frontend/src/pages/trip-edit/views/shareView.ts:29` (`#trip-public`, 22x22 en todos los dispositivos, aunque su `label` amplía el área); controles de Leaflet (`core.css:1563`, 32x32 en Chromium y Firefox); marcadores numerados de 28x28; atribución de 24 px de alto; en desktop o puntero fino, `.te-back` 73x24, `.legend-action-btn` 36x36 (`core.css:1085`), los filtros de día del mapa 29 px, `.te-num` 36x36 y `.te-grip` 32x36.
- **Por qué importa:** WCAG 2.2 2.5.8 pide un mínimo de 24x24 CSS px, que se cumple ([W3C](https://www.w3.org/WAI/WCAG22/Understanding/target-size-minimum.html)). Material recomienda 48 dp ([Google](https://support.google.com/accessibility/android/answer/7101858)). En touch el equipo ya resolvió casi todo con `@media (pointer: coarse)`.
- **Cómo arreglarlo:** checkbox de visibilidad como `switch` de 44 px de alto (`role="switch"`). Controles de zoom a 44x44 con `@media (pointer:coarse)` (ver `core.css:2326`). Marcadores con área de toque invisible de 44 px (`.leaflet-marker-icon::after { inset: -8px }`).
- **Esfuerzo:** S

#### UX-16 — La búsqueda muestra atajos de teclado (↑↓ ↵ esc) en teléfonos
- **Dónde:** `frontend/src/components/searchPanel.ts:40-42`.
- **Por qué importa:** es ruido visual que no aplica en touch.
- **Cómo arreglarlo:** `@media (hover: none) { .keyboard-hint { display: none } }` en `searchPanelStyles.ts`.
- **Esfuerzo:** S

#### UX-17 — En el planificador IA, los chips de "Días" son radios dibujados como checkbox
- **Dónde:** `frontend/src/pages/aiPlannerCards.ts:51-52` (`checkIcon()` también para `type: 'radio'`).
- **Por qué importa:** el ícono cuadrado promete selección múltiple y la UI hace selección única.
- **Cómo arreglarlo:** para radios, ícono de punto o relleno completo del chip. `checkIcon` sólo cuando `o.multi`.
- **Esfuerzo:** S

#### UX-18 — "IN 114 DAYS" junto a "113 días 21 h" en la misma tarjeta
- **Dónde:** `frontend/src/modules/tripView.ts:129-138` (días de calendario) y la cuenta regresiva de `#trip-countdown` (horas reales).
- **Por qué importa:** son dos números distintos para lo mismo, uno arriba del otro (`shots/ux-iphone15-trip-dark.png`).
- **Cómo arreglarlo:** un solo número. Por ejemplo, el chip dice "En 114 días" y la cuenta regresiva se muestra sólo en las últimas 72 h.
- **Esfuerzo:** S

#### UX-19 — El enlace "Can't use your passkey? Recover your account" usa el azul por defecto del navegador
- **Dónde:** `frontend/dashboard.html:108` (`#auth-recover-link`). El color renderizado es `#0000ee` en claro y `#9e9eff` en oscuro (Firefox y desktop).
- **Por qué importa:** queda fuera de la paleta (el resto de los enlaces usa `#234a8f` o `#a9bdf0`). El contraste está bien.
- **Cómo arreglarlo:** `.login-prompt-help a { color: var(--jp-accent-text); }`.
- **Esfuerzo:** S

#### UX-20 — En las páginas de ciudad, el botón del hotel se anuncia como "H"
- **Dónde:** `frontend/kyoto.html:55` (y las otras siete): `<button id="hotel-btn" title="Go to hotel">H</button>`.
- **Por qué importa:** el nombre accesible es el contenido, "H", y el `title` queda como descripción. En `trip.html` el mismo botón tiene `aria-label`.
- **Cómo arreglarlo:** `aria-label="Go to hotel"` con `data-i18n-attr="aria-label:city.goHotel"`.
- **Esfuerzo:** S

#### UX-21 — La vista pública no invita a nada
- **Dónde:** `frontend/trip.html` en modo público (`shots/ux-iphone15-public-view.png`).
- **Qué vi:** el itinerario completo, una barra inferior anónima (Home, My Trips, Search, Sign in) y ninguna acción del tipo "Copiar este viaje" o "Planificá el tuyo".
- **Por qué importa:** cada enlace compartido es el canal de adquisición más barato que tiene la app.
- **Cómo arreglarlo:** una tarjeta final con "Usar como plantilla" (crea una copia al iniciar sesión, que el import ya soporta) y "Crear mi viaje".
- **Esfuerzo:** M

#### UX-22 — Con movimiento reducido, el spinner queda congelado
- **Dónde:** `frontend/src/styles/core.css:1914-1921` (`animation-duration: 0.01ms; animation-iteration-count: 1`) aplicado a `.loader` (`@keyframes spin`, `core.css:1401`) y a `.loading-bar` (`account.css:43`).
- **Por qué importa:** el indicador de carga deja de comunicar actividad y parece un ícono roto.
- **Cómo arreglarlo:** con `reduce`, en vez de girar, un pulso de opacidad lento (`opacity .6 ↔ 1`, 1,5 s), que WCAG 2.3.3 no considera movimiento, o texto "Cargando…" visible.
- **Esfuerzo:** S

#### UX-23 — Microcopy técnico cuando la URL del viaje está mal
- **Dónde:** `frontend/src/i18n/catalog/en/trip.ts:91-92` ("No trip specified. Check the URL.").
- **Qué vi:** `trip.html?id=22` (parámetro equivocado; el correcto es `tripId`) muestra ese texto y "Back to dashboard".
- **Cómo arreglarlo:** "Este enlace no lleva a ningún viaje" más la lista de los viajes del usuario si tiene sesión. Aceptar `id` como alias de `tripId`.
- **Esfuerzo:** S

### Info

#### UX-24 — Hoja de creación con teclado abierto: el último campo puede quedar debajo
- **Dónde:** hoja de creación en `frontend/dashboard.html`.
- **Qué vi:** con el viewport reducido a 509 px (teclado simulado), el foco en Description quedó con `bottom = 647 > 509` (`shots/ux-pixel7-create-sheet-keyboard.png`). El código ya usa `--jp-kb` y `dvh`. Hay que confirmarlo en un dispositivo real, porque Playwright no reproduce el `visualViewport` de iOS.
- **Esfuerzo:** —

#### UX-25 — Borrar la cuenta está muy bien resuelto, pero son 8 pasos con contraseña
- **Dónde:** `profile.html:114` → diálogo → Keycloak (reautenticación) → confirmación con email.
- **Qué vi:** el diálogo explica qué se borra y qué queda (backups 14 días), ofrece "Download my data (JSON)", pide reautenticarse y después tipear el email. Con un email incorrecto el botón queda deshabilitado (`shots/ux-pixel7-delete-account-dialog.png`, `ux-pixel7-account-deleted.png`). Con passkey son 4 pasos. La confirmación muestra "Expected: <email>" debajo del campo, lo que reduce la fricción intencional a copiar un texto. Es aceptable y consistente con GitHub.
- **Esfuerzo:** —

#### UX-26 — Firefox no emula mobile completo
- **Qué vi:** la pasada en Firefox 390x844 no tiene `isMobile`, toques ni UA móvil. Por eso ahí aparecen los tamaños de puntero fino (32 px) y no los de `pointer: coarse`. No es un bug de la app.
- **Esfuerzo:** —

#### UX-27 — axe-core no está instalado
- **Qué vi:** `tests/e2e/pages-a11y.spec.ts` lo carga desde `AXE_CORE_PATH`, pero no hay copia en `node_modules` (ni en la caché de npm). Por la regla de no instalar, usé un auditor propio en página: nombre accesible de botones, `alt`, `label`, ids duplicados, orden de encabezados, contraste renderizado y objetivos táctiles. Recomiendo agregar `axe-core` como devDependency fija en `tests/` para que ese spec corra en CI.
- **Esfuerzo:** S

## Lo que está bien

- Cero overflow horizontal en 6 perfiles × 2 esquemas × todas las vistas, incluido iPhone SE a 320 px.
- Contraste: ningún texto renderizado bajo AA, en claro ni en oscuro. El peor caso medido es el texto blanco de un marcador sobre `#a946dc` (4,57:1). El foco se ve en todas partes (2 px sólido `#234a8f` en Keycloak, `outline` con offset en la app).
- `@media (pointer: coarse)` lleva a 44 px casi todo en touch: `.te-back`, `.te-grip`, `.te-num`, chips, inputs y los botones de la hoja. La hoja usa `env(safe-area-inset-bottom)` y `--jp-kb`.
- El movimiento reducido está cubierto en tres capas: global en `core.css:1914`, por componente (`trip-edit.css`, `sheet.css:159`, `ai-planner.css:355`) y en JS (`modules/motion.ts`, `activityFocus.ts`). Las duraciones medidas están todas entre 80 y 600 ms.
- Imágenes: el hero sale en AVIF de 27 KB en mobile y 37 KB en desktop, con `image-set` y preload por media. No hay `<img>` de contenido sin `alt`. La landing pesa 308 KB en total, de los cuales 142 KB son JS.
- Web Vitals sin throttling: LCP < 400 ms y CLS ≈ 0 en todo. Con throttling, la landing tiene LCP de 0,9 s.
- Editor: guardado optimista de 40–59 ms, "All changes saved", "Undo" en la snackbar, modo reordenar con flechas además de arrastre, y estados vacío, cargando y error del buscador con "Try again" y "Add 'X' without a map location" cuando falla el geocoder.
- Alta con passkey en 3 toques; OTP de 6 casillas con reenvío y cuenta regresiva; checklist de requisitos de contraseña en vivo; "Password changed." claro.
- Offline con SW: viaje, ciudad, dashboard ("Saved on this device"), demo y landing abren sin red. "Save for the trip" guardó 947 KB.
- Recuperación: `type=email`, `autocomplete=email`, `inputmode=email`, 44 px de alto en mobile y un mensaje neutro ("If an account exists for…") que no revela si la cuenta existe.
- La microcopy es en general excelente y honesta: "Only you can see this", "Every time you share, you get a new link", las explicaciones del borrado de cuenta.

## Inventario de botones y controles (tamaño medido con `boundingBox`, CSS px)

| Control (selector) | Vista | Touch (Pixel 7 / iPhone) | Desktop 1440 / Firefox | Estado |
|---|---|---|---|---|
| CTA de la landing `.landing-btn` | landing | 48 alto, ancho completo | 48 alto | OK; sin `border-radius` (decisión de estilo) |
| Barra inferior (4 ítems) | global | 103x56 | (no se muestra) | OK; ítem activo con barra superior y relleno |
| `#new-trip-btn` | dashboard | 140x44 | 120x36 | OK |
| Atajos de fecha (3 días / 1 semana / 2 semanas / Elegir) | hoja de creación | 44 alto | 36 | Falta "5 días" (UX-03) |
| `.te-tool` Share / Budget | editor | 44x44, sólo ícono | 32 alto con texto | El ícono de Budget es ambiguo; poner rótulo en el primer uso |
| `.te-tabs` Plan / Mapa | editor | 64–90x44, flotante | no visible | Tapa contenido (UX-05) |
| Chips de día del editor | editor ciudad | 44 alto | 29–36 alto | Desktop chico (UX-15) |
| `.te-grip` | editor actividad | 44x44 | 32x36 | OK en touch |
| `.te-num` | editor actividad | 44x44 | 36x36 | OK en touch |
| `.te-act-time` | editor actividad | 112x44 | 112x36 | Vacío sin rótulo (UX-11) |
| Details / More | editor actividad | 60–70x44 | 36 alto | Redundantes (UX-11) |
| Reorder toggle | editor | 44 alto | 32 | OK |
| `#trip-public` (checkbox) | Share | 22x22 (label clickeable) | 22x22 | UX-15 |
| Copy link / Revoke | Share | 44 alto | 36 | OK |
| `.day-btn` vista | trip ciudad | 44 alto | 36 | OK |
| `.legend-action-btn` (pin / cómo llegar) | trip ciudad | 44x44 | 36x36 | OK en touch |
| `#hotel-btn` "H" | ciudad / demo | 44x44 | 36x36 | Nombre accesible "H" (UX-20) |
| Zoom de Leaflet | mapas | oculto en WebKit, 44 en coarse | 32x32 | UX-15 |
| Marcadores numerados | mapas | 28x28 (H 32x32) | 28x28 | UX-15 |
| Atribución OSM | mapas | 24 alto | 24 alto | En el límite de 2.5.8 |
| `.map-expand-btn` | demo | 124x32 | 124x32 | Subir a 44 en coarse |
| Enlaces del índice de privacidad | privacy | 42 alto | 42 | OK (≥ 24) |
| `.calendar-btn` en noticias | trip ciudad | 36x36 | 36x36 | Etiqueta "Add <titular> to calendar": rara para una noticia |
| `#btn-add-passkey`, `#btn-change-password` | perfil | 44 alto | 36 | OK |
| Selects de idioma / tema | perfil | 44 alto | 36 | OK |
| Cerrar hoja `.jp-sheet__close` | hojas | 44x44 | 44x44 | OK |
| Botones del diálogo de borrado | perfil | 44 alto | 44 | Confirmar deshabilitado hasta que el email coincide |
| Input email de recuperación | recover | 44 alto | 39 alto | Desktop < 44 (OK por 2.5.8) |

## Contraste de colores renderizados (medido en página, mezclando transparencias)

| Texto | Fondo | Ratio | Tamaño | Dónde | AA |
|---|---|---|---|---|---|
| `#ffffff` | `#a946dc` | 4,57 | 15 px 700 | número en marcador de ciudad | sí (justo) |
| `#ffffff` | `#0071ed` | 4,58 | 15 px 700 | marcador | sí (justo) |
| `#1d1d1f` | `#ff2d55` | 4,62 | 15 px 700 | marcador | sí (justo) |
| `#1d1d1f` | `#ff3b30` | 4,74 | 15 px | marcador | sí |
| `#a85a00` | `#fffdf9` | 5,01 | 14 px | `#hotel-btn` claro | sí |
| `#9b3fc8` | `#fffdf9` | 5,25 | 14 px | `.day-btn` color del día | sí |
| `#1e7a34` | `#fffdf9` | 5,32 | 12 px | "Directions" en la leyenda | sí |
| `#675f57` | `#f6f3ee` | 5,66 | 11 px | título de la sección demo | sí |
| `#c70013` | `#fffdf9` | 6,01 | 14 px | "Revoke link" | sí |
| `#ff6961` | `#1a1a1e` | 6,15 | 14 px | "Revoke link" oscuro | sí |
| `#a39d94` | `#1a1a1e` | 6,45 | 13 px | texto secundario oscuro | sí |
| `#234a8f` | `#e5e5e6` | 6,84 | 14 px | chip "IN 114 DAYS" | sí |
| `#ff9500` | `#232328` | 7,11 | 14 px | `#hotel-btn` oscuro | sí |
| `#0000ee` | `#f6f3ee` | 8,49 | 14 px | enlace de recuperación (color por defecto, UX-19) | sí |
| `#ffffff` | `#234a8f` | 8,58 | 16 px | botones primarios / skip link | sí |
| `#14110f` | `#f6f3ee` | 16,99 | 20 px | `h1` del dashboard | sí |

Los marcadores de 4,57–4,74 pasan, pero cualquier ajuste del color de día los deja abajo. Conviene fijar el color del número por luminancia (`contrast-color()` o un cálculo en build) en lugar de a mano.

## Web Vitals por dispositivo

Medí con PerformanceObserver: LCP, CLS, INP aproximado con *event timing* de las interacciones de la prueba y TBT a partir de *longtasks*. "4x+4G" significa CDP `setCPUThrottlingRate 4` y red de 150 ms RTT, 1,6 Mbps de bajada y 0,75 de subida. WebKit no expone `longtask` ni el DCL fiable, así que en WebKit los valores de 0 de esas columnas no significan nada. Umbrales "buenos": LCP ≤ 2,5 s, INP ≤ 200 ms, CLS ≤ 0,1 ([web.dev](https://web.dev/articles/defining-core-web-vitals-thresholds)).

| Dispositivo | Página | LCP (ms) | Elemento LCP | CLS | INP aprox. (ms) | TBT (ms) | Bytes (KB) |
|---|---|---|---|---|---|---|---|
| Pixel 7 4x+4G | landing | 920 | hero | 0 | 24 | 236 | 308 |
| Pixel 7 4x+4G | demo Kioto | **2552** | tile del mapa | 0,004 | 72 | 154 | 275 |
| Pixel 7 4x+4G | privacy | 1104 | `li` | 0,002 | — | 8 | 168 |
| Pixel 7 4x+4G | dashboard (sesión) | **3060** | `p` | 0,011 | 16 | 0 | 227 |
| Pixel 7 4x+4G | profile | 1080 | `p.profile-note` | **0,315** | — | 7 | 181 |
| S9+ 4x+4G | landing | 872 | hero | 0 | 24 | 192 | 308 |
| S9+ 4x+4G | demo Kioto | 2496 | tile | 0,011 | 64 | 238 | 275 |
| S9+ 4x+4G | dashboard | **3036** | `p` | 0,014 | 16 | 20 | 232 |
| S9+ 4x+4G | profile | 1076 | `p.profile-note` | **0,269** | — | 1 | 181 |
| Pixel 7 sin throttling | todas | 84–200 | — | 0 | 16–24 | 0 | — |
| iPhone 15 (WebKit) | landing / Kioto / dashboard | 365 / 327 / 218 | hero / span / p | 0 | 16–32 | n/d | 357 / 324 / 193 |
| iPhone SE (WebKit) | landing / Kioto / dashboard | 247 / 299 / 169 | — | 0 | 16–24 | n/d | — |
| Firefox 390x844 | landing / Kioto / dashboard | 291 / 272 / 367 | h1 / tile / p | 0 | 0–24 | 0 | 315 / 275 / 239 |
| Desktop 1440 | landing / Kioto / dashboard / profile | 108 / 224 / 204 / 108 | — | 0,004 / 0 / 0 / **0,057** | 16–40 | 0 | — |

En la edición en vivo (Pixel 7 sin throttling), el INP de la tarea completa fue de 32 ms, el CLS acumulado del editor de 0,089 y el tiempo de agregar a guardado de 40–59 ms. El LCP de Kioto lo marca un tile de OSM; en la prueba los tiles estaban mockeados, así que con red real será mayor. Recomiendo un placeholder de mapa (color plano más contorno SVG de la ciudad) que gane el LCP.

## Fichas por vista

Las marcadas con (*) están en la carpeta [`capturas/`](capturas/) con prefijo `ux-`; el resto de las capturas quedó en el entorno de la auditoría y no se sube al repo.

| Vista | Captura de referencia | Problemas | Mejoras priorizadas |
|---|---|---|---|
| Landing `/` | `anon-iphonese-landing-light.png`(*), `anon-pixel7-landing-dark.png`(*), `anon-desktop-landing-light.png`(*) | CTA bajo el pliegue en SE (UX-04); 8 tarjetas de ciudad de ~94 px cada una; año de la demo (UX-13); el mapa demo se carga en diferido al scrollear (234–446 ms) | 1) hero más bajo en pantallas cortas; 2) carrusel horizontal de ciudades; 3) demo con fechas coherentes |
| Demo de ciudad `kyoto.html` (y 7 más) | `anon-pixel7-kyoto-light.png`(*) | Todos los días a la vez con números repetidos que se superponen; "H" sin nombre (UX-20); fechas en el pasado; sin favicon | Arrancar filtrado en el día 1; `aria-label` en el hotel |
| Keycloak registro / login | `kc-pixel7-register-light.png`(*), `kc-iphone15-login-dark.png`(*) | Email `type=text` (UX-10); nombre y apellido en el alta; en WebKit de Playwright no aparece el botón de passkey (limitación de la herramienta) | Anotación `html5-email`; mover el nombre a después |
| Verificación de email | `auth-pixel7-03-verify-email.png`(*) | La barra inferior completa se ve durante la verificación (distrae); el asunto del mail lleva el código (bien para autocompletar en iOS) | Ocultar la barra en ese estado; `autocomplete="one-time-code"` en la primera casilla (verificar) |
| Dashboard vacío | `auth-pixel7-04-dashboard-empty.png`(*) | Saludo con email (UX-08); "Plan your first trip" repetido entre el encabezado y el texto | Un solo encabezado; CTA primario más sugerencia "Probá con Kioto en 5 días" |
| Dashboard con viaje | `db-pixel7-01-with-trip.png` | Una sola tarjeta "Next trip" sin imagen ni mapa; acciones "View itinerary / Edit / More" con el mismo peso | Tarjeta con portada o mini mapa; la tarjeta completa como destino principal |
| Hoja "Create trip" | `auth-pixel7-05-create-sheet.png`(*), `auth-pixel7-06b-create-keyboard-open.png`(*) | Sin destino ni "5 días" (UX-03); el último campo puede quedar bajo el teclado (UX-24) | Campo "¿A dónde?" + stepper de días |
| Creación con error / rate limit | `auth-pixel7-06c-create-fail.png`(*) | Espera falsa (UX-02); dos `h1`; borrador sólo en la sesión | Hora real + botón deshabilitado con cuenta regresiva |
| Editor: ruta | `ed-pixel7-01-editor-new.png`, `ed-pixel7-02-city-results.png`(*), `ed-pixel7-30-geocoder-down.png`(*) | "All changes saved / Nothing changed yet in this session" al entrar (dos estados a la vez); con el geocoder caído, buen estado de error | Al entrar, sólo "Guardado"; "Plan days" como CTA primario cuando hay un solo destino |
| Editor: ciudad / día | `ed-pixel7-05-city-view.png`(*), `ed-pixel7-08-day1-full.png`(*), `m-iphonese-ed-city-light.png`(*) | Fila densa (UX-11); el selector flotante tapa (UX-05); el foco se pierde al cambiar de día (UX-03); "Map zoom" numérico con texto técnico ("Lower shows wider region…") | Fila de dos niveles; foco al buscador; zoom como "Ciudad / Barrio" |
| Editor: pestaña Mapa | `ed-pixel7-10-map-tab.png`(*) | Mapa chico con la lista debajo; filtros de día de 29 px en desktop | Mapa a pantalla completa con hoja inferior arrastrable (ver Innovación) |
| Editor: More / Details / Reordenar | `ed-pixel7-12-activity-more.png`(*), `ed-pixel7-13-activity-details.png`, `ed-pixel7-14-reorder-mode.png`(*) | Details y More se superponen; checkboxes de 22x22 en "general area" (con label) | Unificar en una hoja "⋯" |
| Editor: Share | `ed-pixel7-18-share.png`(*) | Checkbox de 22 px (UX-15); muy bien explicado | Switch con rótulo de estado ("Privado" / "Público") |
| Editor: Budget | `ed-pixel7-19-budget.png`(*) | Ícono ambiguo en la barra; en español, lista de 150+ monedas sin "sugeridas" arriba | Fijar arriba JPY y la moneda local del usuario |
| Editor: datos del viaje | `ed-pixel7-20-trip-details.png` | Zona de peligro bien separada | — |
| Vista del viaje (dueño) | `tv-pixel7-01-owner-overview.png`(*), `m-iphone15-trip-dark.png`(*), `m-desktop-trip-dark.png`(*) | Con una sola ciudad, el resumen es un nivel extra; doble conteo de días (UX-18); tipografía serif en la vista y sans en el editor | Saltar el resumen si hay una ciudad |
| Vista de ciudad (dueño) | `tv-pixel7-02-owner-city.png`(*) | Falso "Cannot reach the server" (UX-01); lista primero y mapa después con "Show map" | Estado local por widget |
| Vista pública | `pub-iphone15-01-overview-light.png`(*), `pub-desktop-01-overview-light.png` | Sin CTA de adopción (UX-21) | "Usar como plantilla" |
| Planificador IA sin clave | `ai-pixel7-01-entry.png`(*) | Chips radio con forma de checkbox (UX-17); al pulsar el primario sin datos se marcan dos errores juntos | Explicar antes qué es una clave y cuánto cuesta; "Surprise me" muy bien |
| Búsqueda | `se-pixel7-02-results.png`(*), `se-pixel7-03-noresults.png` | Atajos de teclado en touch (UX-16); el alcance "Your trips" es claro | Ocultar los atajos |
| Perfil | `m-pixel7-profile-dark.png`(*), `pk-pixel7-02-list.png` | CLS (UX-06); email ×5; agregar passkey lleva a Keycloak y vuelve en 2,7 s (bien) | Skeletons con alto fijo; passkeys con nombre editable ("Chrome on Android (fecha)" se repite igual) |
| Cambio de contraseña | `auth-pixel7-21-change-password.png`, `auth-pixel7-23-change-password-done.png` | Envía el código al abrir el diálogo, aunque el usuario sólo esté mirando; al reabrir dice "A code was already sent" | Enviar el código con un botón explícito |
| Recuperación | `rec-iphone15-03-sent.png`(*) | Barra Home/Back y barra inferior a la vez | Ocultar la barra inferior en flujos de cuenta |
| Borrar cuenta | `del-pixel7-02-dialog.png`(*), `del-pixel7-07-done.png`(*) | Ver UX-25 | — |
| Offline | `off-pixel7-05-editor-edit-offline.png`(*), `off-sw-pixel7-dash.png`(*), `off-sw-pixel7-landing.png`(*) | Sólo en memoria (UX-12); mensajes apilados (UX-14) | Cola en IndexedDB |
| Español | `es-pixel7-city.png`(*), `es-pixel7-editor-city.png`, `es-pixel7-trip.png` | Días y país en inglés (UX-09); el selector flotante tapa "Pegar un enlace" | Pasar el locale en el adapter |
| 404 / sin id | `anon-pixel7-trip-404-light.png`, `anon-pixel7-trip-noid-light.png` | "Sign in to see this trip" bien; "Check the URL" técnico (UX-23) | — |

## Propuestas de mejora y modernización

### Principios
1. **Simple:** una sola acción primaria por pantalla. En el editor es "agregar un lugar al día"; todo lo demás va en "⋯".
2. **Intuitivo:** el modelo mental es un viaje con días y lugares en cada día, no destinos, días y actividades en tres niveles. Con una ciudad, el nivel "ruta" desaparece.
3. **Minimalista:** cada dato se muestra una vez. Ni el email repetido, ni dos cuentas regresivas, ni dos banners para la misma causa.
4. **Interactivo:** lo que se toca responde en menos de 100 ms (Nielsen, límite de 0,1 s: [NN/g](https://www.nngroup.com/articles/website-response-times/)) y el mapa refleja cada cambio de la lista.

### Arquitectura de información propuesta
- **Inicio:** "Próximo viaje" (tarjeta grande con mini mapa y "Día 1: 3 lugares"), otros viajes y "Nuevo viaje".
- **Viaje:** un solo lugar para ver y editar, con un interruptor "Editar" como en Notion. Así se elimina la duplicación entre `trip.html` y `trip-edit.html` y el salto "View trip ↔ Edit".
  - Pestañas: Itinerario (días), Mapa, Reservas y documentos, Presupuesto.
  - Compartir va en el encabezado.
- **Buscar:** global, también sobre lugares sugeridos y no sólo sobre los viajes propios.
- **Cuenta:** perfil, idioma, tema, passkeys y datos.

### Flujo de planificación ideal ("5 días en Kioto, 3 lugares por día")
1. Toco "Nuevo viaje" y se abre la hoja con el foco en "¿A dónde?" (teclado abierto).
2. Escribo "Kio", elijo "Kioto, Japón" (1 toque), ajusto "Días: 5" con el stepper o "Fechas" (1 o 2 toques) y toco "Crear" (1 toque).
3. Entro directo al Día 1 con el buscador enfocado y 8 sugerencias populares con "+".
4. Agrego 3 lugares con un toque cada uno (sugerencias) o con texto y un toque.
5. Deslizo horizontalmente al Día 2 (o toco el chip) y el foco ya está en el buscador.
6. Repito hasta el Día 5. Arriba se ve el mapa con las rutas del día y el tiempo a pie entre lugares.
7. "Ordenar por cercanía" (un toque) y "Compartir" (opcional).

Con sugerencias son unos 20 toques y 1 texto; sin sugerencias, unos 24 toques y 16 textos. Hoy son 37 toques y 17 textos.

### Sistema de motion
Tokens: `--dur-1: 100ms` (press y hover), `--dur-2: 200ms` (entrada de hojas, snackbar, selector), `--dur-3: 300ms` (transiciones de vista), `--ease-standard: cubic-bezier(.2,0,0,1)` (la app ya la usa en `scale`), `--ease-out: cubic-bezier(0,0,.2,1)` y `--ease-in: cubic-bezier(.4,0,1,1)` para salidas, que deben ser un 20–30 % más cortas que las entradas.

| Qué se anima | Cómo | Duración y curva | Con movimiento reducido |
|---|---|---|---|
| Hoja inferior | `translateY(24px)→0` + opacidad (ya existe) | 200 ms, ease-out | Sólo opacidad, 100 ms |
| Lugar agregado | Fila: alto 0→auto (`interpolate-size`) + fondo acento que se desvanece (existe, 600 ms) | 200 + 600 ms | Sólo el fondo |
| Marcador nuevo en el mapa | `scale .6→1` con un rebote leve | 200 ms, `cubic-bezier(.3,1.4,.5,1)` | Sin escala |
| Reordenar | FLIP de las filas | 200 ms, estándar | Sin animación |
| Cambio de día | View Transition con `translateX(±16px)` y fundido | 200 ms | Corte directo |
| Selector Plan/Mapa | Se esconde al scrollear | 200 ms | Sin transición |
| Botones | `scale .97` al presionar (existe, 80 ms) | 80 ms | Sin escala |
| Carga | Skeleton con brillo de 1,2 s | infinito | Pulso de opacidad (UX-22) |
| Cambio de tema | Ya transiciona `background-color` en 400 ms | Bajar a 200 ms | Sin transición |

Lo que no se anima: el layout del mapa, el scroll programático largo y los cambios de texto de estado (sólo `aria-live`).

### Mockups descriptivos
1. **Inicio "Próximo viaje":** tarjeta a todo el ancho con la portada (o un mini mapa estático en SVG) de 160 px, título grande, "En 114 días · 5 días · 15 lugares" y una barra de progreso del plan ("3 de 5 días con lugares"). Debajo, una fila horizontal "Otros viajes" con tarjetas de 140 px. FAB "Nuevo viaje" de 56 px abajo a la derecha, por encima de la barra.
2. **Día en el editor (mobile):** el encabezado sticky muestra el título del viaje y el estado ("Guardado"). Debajo, un carrusel de días deslizable con chips de 44 px que muestran el número de lugares. La lista del día tiene filas de 56 px: número de color, nombre en 16/600 y meta "10:00 · Higashiyama" en 13 px secundaria, más "⋯". Abajo, un buscador fijo "Agregar a Lun 5" (pegado al teclado) con sugerencias en chips. Un mapa mini de 120 px colapsable arriba de la lista, que al tocarlo se expande.
3. **Mapa como lienzo:** mapa a pantalla completa con una hoja inferior en tres alturas (pico de 96 px con "Lun 5 · 3 lugares · 2,4 km a pie", media, completa). Arrastrar un marcador a otro día cambia el día del lugar. Long-press en el mapa: "Agregar acá".
4. **Hoja de creación:** "¿A dónde vas?" con autocompletado y banderas, un stepper de días con "5" grande, la fecha de inicio opcional como chip ("Sin fecha" o "5 abr"), "Crear viaje" primario y "Planificar con IA" como enlace secundario con la nota "Usá tu clave".
5. **Vista pública:** el itinerario y, al final, una tarjeta "¿Te gusta este plan?" con "Usar como plantilla" (primario) y "Crear mi propio viaje" (secundario), más el nombre de quien lo compartió si dio permiso.

## Innovación

### 1. Planificación conversacional con UI generativa
- **Idea:** en lugar del formulario del planificador IA, un chat que responde con tarjetas accionables (día con 3 lugares, "Agregar este día", "Cambiar el tercero por algo cubierto") renderizadas con los mismos componentes del editor.
- **Base:** la UI generativa reduce la distancia entre la intención y la acción. Las heurísticas de *recognition over recall* (NN/g, heurística 6) favorecen elegir propuestas antes que componer desde cero.
- **En el repo:** `frontend/src/pages/aiPlannerCards.ts` ya tiene chips y tarjetas. Falta que la salida del modelo sea un JSON validado contra el esquema de import (el import ya existe) y que se renderice con los componentes de fila del editor.
- **Primer experimento:** sólo para el Día 1. El usuario escribe "un día tranquilo en Higashiyama", el modelo devuelve 3 lugares en JSON y se muestran como tarjetas con "Agregar los 3". Medir la tasa de aceptación y el tiempo hasta 3 lugares frente al flujo manual (hoy, unos 4 toques y 3 textos por día).
- **Riesgo:** costo y latencia del modelo con la clave del usuario; lugares alucinados (validarlos contra el geocoder antes de mostrarlos).

### 2. Timeline arrastrable con UI optimista
- **Idea:** una línea de tiempo horizontal por día donde se arrastran lugares entre días y horas; el cambio se aplica al instante y se confirma con el servidor después.
- **Base:** el límite de 0,1 s de Nielsen para la sensación de manipulación directa; el patrón optimista ([React `useOptimistic`](https://react.dev/reference/react/useOptimistic) lo formaliza, aunque acá no se usa React).
- **En el repo:** el editor ya guarda en 40–59 ms y tiene Undo. Hay que extender el modo reordenar (`trip-edit-reorder.css`) a un tablero de columnas por día en desktop y tablet.
- **Primer experimento:** en desktop ≥ 960 px, columnas por día con arrastre entre columnas (hoy existe "Move to day" en un select). Medir los cambios de día por sesión y los errores de Undo.
- **Riesgo:** conflictos con la edición colaborativa; accesibilidad del arrastre (mantener las flechas y el select como alternativa).

### 3. El mapa como lienzo
- **Idea:** el mapa es la superficie principal. Se agrega con long-press, se reasigna arrastrando el marcador a un chip de día y se ven rutas por día con tiempos.
- **Base:** Wanderlog: "View plans on a travel map & map your route" y "route optimizer" ([App Store](https://apps.apple.com/app/id1476732439)). Apple Maps y Google Travel también priorizan el mapa como contexto.
- **En el repo:** Leaflet ya está y hay "Drop pin" y `.leaflet-container.is-picking`. Falta la hoja inferior en tres alturas y las polilíneas por día.
- **Primer experimento:** en la pestaña Mapa del editor (mobile), hoja inferior con la lista del día y polilínea entre lugares, más "Ordenar por cercanía" con una heurística del vecino más cercano en el cliente (sin servicio de rutas). Medir el uso y cuántos reordenamientos manuales se evitan.
- **Riesgo:** rendimiento de Leaflet en gama baja (el LCP del tile ya es 2,5 s con throttling); tiles de terceros.

### 4. Sugerencias proactivas
- **Idea:** el sistema avisa antes de que el usuario pregunte, por ejemplo: "El Día 3 tiene 3 lugares a 25 km entre sí", "Kinkaku-ji cierra a las 17", "Lloverá el martes: ¿mover Arashiyama?".
- **Base:** prevención de errores (NN/g, heurística 5) y visibilidad del estado del sistema.
- **En el repo:** hay clima (`tripWeather.ts`) y coordenadas de cada lugar. Las distancias se calculan con haversine en el cliente.
- **Primer experimento:** una sola regla, la distancia total del día por encima de N km, como chip "Día largo" en el chip del día, con una hoja que explique y proponga reordenar. Medir clics y descartes.
- **Riesgo:** fatiga de avisos; limitar a uno por día y que se pueda descartar para siempre.

### 5. Colaboración en tiempo real con presencia
- **Idea:** avatares de quién está viendo, cursores o resaltados sobre la fila que otro edita y "Ana agregó Nishiki" en vivo.
- **Base:** Wanderlog anuncia "everyone can collaborate in real-time"; el patrón está consolidado en Notion y Linear.
- **En el repo:** ya hay roles Lector/Editor e invitaciones (Share). No vi canal en tiempo real.
- **Primer experimento:** sondeo cada 10 s del `updated_at` del viaje con un banner "Hay cambios de Ana · Actualizar" antes de invertir en WebSockets. Medir cuántos viajes tienen más de un editor activo.
- **Riesgo:** conflictos de escritura (definir antes *last-writer-wins* por campo); costo de infraestructura.

### 6. Modo viaje en el día
- **Idea:** durante el viaje, la app abre en "Hoy": el siguiente lugar, la distancia y el tiempo a pie desde la ubicación actual, "Cómo llegar", el clima de ahora y el check-in del hotel, todo offline.
- **Base:** el contexto cambia de planificar a ejecutar. TripIt y Google Travel muestran la agenda del día durante el viaje.
- **En el repo:** ya existe el widget "today" en el dashboard (`travelmap.dash.today`), el SW offline guarda el viaje y "Near me" usa geolocalización.
- **Primer experimento:** si `today ∈ [start, end]`, `trip.html` abre en el día actual con la primera actividad no pasada destacada y un botón grande "Ir" (deep link a mapas). Medir las aperturas durante el viaje y el uso de "Ir".
- **Riesgo:** batería y permisos de ubicación; la zona horaria (el viaje está en Japón y el teléfono puede seguir en la hora de origen).

## Manifiesto de cobertura

| Archivo | Líneas | Cómo |
|---|---|---|
| `frontend/index.html` | 480 | leído completo |
| `frontend/dashboard.html` | 201 | leído completo |
| `frontend/trip.html` | 203 | leído completo |
| `frontend/trip-edit.html` | 94 | leído completo |
| `frontend/profile.html` | 125 | leído completo |
| `frontend/privacy.html` | 114 | leído completo |
| `frontend/recover.html` | 55 | leído completo |
| `frontend/account-deleted.html` | 61 | leído completo |
| `frontend/kyoto.html` | 69 | leído completo |
| `frontend/{hakone,nagoya,naoshima,tokyo2}.html` | 65 c/u | comparados con `kyoto.html` por `diff` (misma estructura; difieren datos y textos) |
| `frontend/{osaka,takayama}.html` | 67 c/u | ídem |
| `frontend/tokyo.html` | 71 | ídem |
| `tests/e2e/fixtures/realStack.ts` | 193 | leído completo |
| `tests/e2e/fixtures/realStackApp.ts` | 458 | leído completo |
| `tests/e2e/fixtures/mailpit-helpers.ts` | 35 | leído completo |
| `tests/e2e/real-stack-journeys.spec.ts` | 865 | líneas 1–420 |
| `tests/e2e/fixtures/mockThirdParty.ts`, `editorHelpers.ts`, `pages-a11y.spec.ts` | — | partes relevantes (mocks, `confirmDestDates`, uso de axe) |
| `frontend/src/modules/failure.ts` | — | 20–45 |
| `frontend/src/modules/offlineBanner.ts` | — | 1–180 |
| `frontend/src/modules/tripAdapter.ts` | — | 20–45, 74–84, 128 |
| `frontend/src/modules/dates.ts` | — | 120–135 |
| `frontend/src/modules/countries.ts` | — | 136–150 |
| `frontend/src/modules/tripView.ts` | — | 125–140 |
| `frontend/src/modules/dateShortcuts.ts`, `geocoder.ts`, `personName.ts` | — | partes relevantes |
| `frontend/src/pages/dashboard.ts` | — | 476–497 |
| `frontend/src/pages/tripDetail.ts` | — | 500–509, 850–872 |
| `frontend/src/pages/aiPlannerCards.ts` | — | 45–56 |
| `frontend/src/pages/trip-edit/views/shareView.ts` | — | 29–31 |
| `frontend/src/components/searchPanel.ts` | — | 38–43 |
| `frontend/src/styles/trip-edit.css` | 631 | 120–170, más el bundle compilado de `dist/` revisado en búsqueda |
| `frontend/src/styles/trip-edit-activity.css` | — | 118–135, más grep de 10/39/123/264–318 |
| `frontend/src/styles/core.css` | 2441 | 1905–1925, más grep de reduced-motion, keyframes y leaflet |
| `backend/src/routes/password-change.ts` | — | 55–140 |
| `backend/src/middleware/rate-limit.ts` | — | extractos (buckets) |
| `backend/src/routes/geocode.ts`, `city-feed.ts` | — | 260 y 341 |
| `terraform/keycloak/main.tf` | — | 376–420 |

Suma: HTML completos, 1402 líneas; HTML comparados por diff, 465; tests, 1121 líneas leídas. El resto se leyó por rangos para fundamentar hallazgos.

Qué quedó afuera y por qué:
- Las hojas de estilo (`frontend/src/styles/*.css`, 9042 líneas en total) no se leyeron línea por línea. Mi alcance es la UI en vivo, así que las evalué por estilos computados en página: tamaños, contrastes, transiciones y animaciones en 6 perfiles × 2 esquemas, más la pasada con movimiento reducido ((entorno de la auditoría, no incluido)). La lectura completa del CSS corresponde al informe de sistema de diseño.
- Los módulos TS del front y del backend sólo se leyeron por rangos para ubicar la causa de lo observado; el análisis completo está en los informes de módulos.
- La mitad final de `real-stack-journeys.spec.ts` (líneas 421–865) quedó sin leer porque no hizo falta para operar el stack.
- No completé la recuperación hasta cambiar la contraseña, para no gastar el cupo OTP por IP compartido; llegué hasta el envío del código y el formulario.
- El arrastre real en iOS y el teclado real no se pueden emular con fidelidad en Playwright (UX-24).
- Las passkeys en WebKit no se probaron porque Playwright WebKit no expone WebAuthn.

Recorrido en vivo, por dispositivo: alrededor de 340 capturas y 20 scripts en (entorno de la auditoría, no incluido) (`pass-anon`, `pass-kc`, `a-signup`, `b-editor1..4`, `c-share`, `c-public`, `d-misc`, `e-sw`, `f-matrix`, `vitals`, `g-motion`, `h-es`, `h-recover`, `h-img`, `h-del1/2`). La cuenta de prueba `ux-main-…@example.test` y su viaje se borraron al final con el flujo "Delete my account".
