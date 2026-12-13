# Frontend: módulos m–z (`frontend/src/modules`, m a z) y service worker

Área FM2. Revisé línea por línea los 94 archivos no-test de `frontend/src/modules` cuyo nombre (o carpeta de primer nivel) empieza con m–z, incluidas las carpetas `offlineTrip/` y `tripDocs/`, más `frontend/public/sw.js`: 12.791 líneas en total (manifiesto al final). Para entender contexto miré, sin revisarlos a fondo, `auth/clientState.ts`, `build/cspPlugin.ts`, `modules/dates.ts`, `pages/dashboard.ts` (llamada a la campaña de passkeys) y `public/manifest.json`.

Resumen: el código está por encima del promedio. Hay guardas de URL consistentes, DOMPurify donde hay HTML, un service worker pensado con cuidado (no toca `/api` ni `/auth`, rechaza requests con `Authorization`, guarda una versión anterior, navigation preload, timeout de "lie-fi"), IndexedDB con migraciones versionadas y lógica de carga concurrente bien resuelta (`userSearchIndex.ts`). No encontré nada crítico ni alto.

Lo más importante a corregir:
1. **Teclado japonés (IME)**: ningún handler de `Enter`/`Escape` mira `isComposing`. En una app para viajar a Japón, confirmar una conversión con Enter guarda el formulario y Escape cierra la hoja (FM2-01).
2. **Accesibilidad de los anuncios**: `announceToScreenReader` crea la región viva junto con el texto y la borra al segundo, y en VoiceOver y en NVDA eso muchas veces no se anuncia. La usan 7 flujos (FM2-02).
3. **Clima**: nieve, chubascos y tormenta se muestran con el ícono de "nublado" y la etiqueta genérica (FM2-03).

Los demás hallazgos son estado obsoleto (banner offline, hoja de compartir), listeners que se acumulan, textos en inglés fijos, duplicaciones y un fan-out N+1 en la búsqueda. En la sección de propuestas recomiendo, por etapas, unificar en MapLibre.

Conteo: Crítico 0, Alto 0, Medio 8, Bajo 20, Info 6.

## Hallazgos

### Crítico

Ninguno.

### Alto

Ninguno.

### Medio

#### FM2-01. Enter y Escape no respetan la composición del IME (japonés, chino, coreano)

**Dónde**: `tripDocs/view.ts:252` (Enter en el nombre del documento guarda), `sheet.ts:167-171` (Escape cierra la hoja), `mapExpand.ts:57-66` (Escape cierra el mapa expandido). Un `grep` de `isComposing|compositionstart` en `frontend/src` no da resultados: el problema es transversal.

**Por qué importa**: con un IME, Enter confirma la conversión (por ejemplo かんさい → 関西) y Escape la cancela. Safari (macOS e iPadOS con teclado físico) y Firefox emiten `keydown` con `key === 'Enter'`/`'Escape'` y `isComposing === true`. Resultado: el documento se guarda con el texto a medio componer, y Escape cierra la hoja entera en vez de cancelar la conversión, perdiendo lo escrito. Chrome suele emitir `key: 'Process'` (keyCode 229), pero no siempre. El público de la app escribe nombres de lugares en japonés.

**Cómo arreglarlo**: un helper compartido y usarlo en cada handler de teclado.

```ts
// modules/keys.ts
export const isImeEvent = (e: KeyboardEvent): boolean => e.isComposing || e.keyCode === 229;

// tripDocs/view.ts:252
name.addEventListener('keydown', (e) => {
  if (e.key !== 'Enter' || isImeEvent(e)) return;
  e.preventDefault();
  save.click();
});

// sheet.ts:168
if (e.key !== 'Escape' || isImeEvent(e)) return;
```

Sumar una regla al linter (cuando exista) o un test que recorra los `addEventListener('keydown'` y exija el helper. Revisar también los handlers de teclado de los módulos a–l (fuera de mi alcance).

**Esfuerzo**: S.

#### FM2-02. `announceToScreenReader` crea una región viva efímera que los lectores no siempre anuncian

**Dónde**: `utils.ts:140-148`. Se usa en `todayNowCard.ts:198,235`, `map.ts:150`, `overviewMap.ts:201`, `cityPage.ts:254,257`, `activityFocus.ts:74,102,104`, `changeQueue/sheets.ts:81` y `changeQueue/ui.ts:126`.

**Por qué importa**: una región `aria-live` tiene que existir en el árbol de accesibilidad **antes** de que cambie su contenido. Si se inserta ya con el texto, VoiceOver (iOS y macOS) y NVDA muchas veces la ignoran. Además se borra a los 1000 ms, y si el lector estaba hablando se pierde el anuncio. Los anuncios afectados son críticos para quien no ve la pantalla: "marcado como hecho", "mostrando el día X", "cambios en espera".

**Cómo arreglarlo**: una región persistente creada al cargar, que se vacía y se vuelve a llenar.

```ts
let region: HTMLElement | null = null;
export function announceToScreenReader(message: string): void {
  if (!region) {
    region = document.createElement('div');
    region.className = 'sr-only';
    region.setAttribute('role', 'status');
    region.setAttribute('aria-live', 'polite');
    region.setAttribute('aria-atomic', 'true');
    document.body.appendChild(region);
  }
  region.textContent = '';
  // Next frame: the cleared state is noticed, and the same message twice in a row is announced again.
  requestAnimationFrame(() => { region!.textContent = message; });
}
```

Llamar a la creación desde el arranque de cada página (o crear la región en el HTML), así la primera llamada ya encuentra la región armada.

**Esfuerzo**: S.

#### FM2-03. El clima muestra nieve, chubascos y tormenta como "nublado" con la etiqueta genérica

**Dónde**: `weatherIcons.ts:8-18` (etiquetas solo para los códigos 0, 1, 2, 3, 45, 51, 61, 71 y 95) y `weatherIcons.ts:24-44` (íconos: todo código mayor a 67 cae en "Generic cloudy"). Lo usan `widgets.ts` y `tripWeather.ts`.

**Por qué importa**: Open-Meteo devuelve códigos WMO 4677: 48, 53, 55, 56, 57, 63, 65, 66, 67, 73, 75, 77, 80, 81, 82, 85, 86, 96 y 99. Con el mapa actual, una nevada en Takayama (73/75) o un chubasco fuerte (82) aparecen con el ícono de nube y la etiqueta "otro", y una tormenta (95) se ve con el ícono de nube. Es información de viaje que decide si llevar paraguas o cambiar el plan del día. Además el código 1 ("mayormente despejado") se dibuja como nublado.

**Cómo arreglarlo**: mapear por rangos según la tabla WMO y sumar íconos de nieve y tormenta.

```ts
type Kind = 'clear' | 'partly' | 'cloudy' | 'fog' | 'drizzle' | 'rain' | 'snow' | 'showers' | 'storm';
export function weatherKind(code: number): Kind {
  if (code === 0) return 'clear';
  if (code <= 2) return 'partly';
  if (code === 3) return 'cloudy';
  if (code === 45 || code === 48) return 'fog';
  if (code >= 51 && code <= 57) return 'drizzle';
  if (code >= 61 && code <= 67) return 'rain';
  if ((code >= 71 && code <= 77) || code === 85 || code === 86) return 'snow';
  if (code >= 80 && code <= 82) return 'showers';
  if (code >= 95) return 'storm';
  return 'cloudy';
}
```

Las claves de i18n pasan a ser `weather.kind.<kind>`, y conviene un test que recorra todos los códigos documentados y verifique que ninguno cae en el valor por defecto.

**Esfuerzo**: S.

#### FM2-04. El banner "sin conexión con el servidor" se limpia con una sonda que no toca el servidor

**Dónde**: `offlineBanner.ts:167-174`: `probe()` hace `HEAD window.location.href`.

**Por qué importa**: el banner se activa con fallas de la API (`sink.failed`), pero "Reintentar" prueba la URL de la página, que sirve el host estático (Caddy o GitHub Pages). Con el despliegue same-origin, el caso típico de caída (backend o Keycloak reiniciando, 502 en `/api`) deja el HTML respondiendo 200: el banner dice "listo" y la siguiente acción vuelve a fallar. Además el `HEAD` no pasa por el service worker (el SW solo intercepta `GET`), lo que está bien, pero el request tampoco mide lo que importa. El botón no tiene estado ocupado, y dos toques lanzan dos sondas.

**Cómo arreglarlo**: sondear un endpoint barato de la API (por ejemplo `GET /api/health` o `HEAD /api/`) con el cliente de la API y un timeout, y deshabilitar el botón mientras corre.

```ts
async function probe(): Promise<void> {
  if (probing) return;
  probing = true; retry.disabled = true; retry.setAttribute('aria-busy', 'true');
  try {
    const res = await fetch(apiUrl('/health'), { method: 'GET', cache: 'no-store', signal: AbortSignal.timeout(5000) });
    if (isGatewayFailure(res.status)) failed(); else succeeded();
  } catch (err) {
    if (isNetworkFailure(err) || (err as Error).name === 'TimeoutError') failed();
  } finally {
    probing = false; retry.disabled = false; retry.removeAttribute('aria-busy');
  }
}
```

Renombrar también `isNetworkFailure` de este módulo, que choca con `tripCache.isNetworkFailure` y tiene otra semántica.

**Esfuerzo**: S.

#### FM2-05. La búsqueda hace un fan-out N+1 de hasta 50 `GET /trips/:id`, y los timeouts no cancelan nada

**Dónde**: `userSearchIndex.ts:98-106` (`withTimeout` solo deja de esperar), `userSearchIndex.ts:297-319` (pool de 4 workers sobre hasta `maxTrips = 50` viajes) y `DEFAULT_USER_INDEX_CONFIG` en la línea 62.

**Por qué importa**: abrir la búsqueda con la caché vencida (TTL de 5 minutos) dispara 1 + N requests del árbol completo de cada viaje. En datos móviles en Japón (roaming, SIM de datos), para un usuario con 30 viajes son decenas de respuestas JSON completas cada 5 minutos de uso. Cuando vence el presupuesto (12 s) o un timeout, la promesa se abandona pero el `fetch` sigue: consume datos y cuota del backend y compite con lo que el usuario hace en pantalla. El diseño de concurrencia y generaciones es bueno; el problema es el contrato de la API.

**Cómo arreglarlo**:
1. Backend (coordinar con quien revisa la API): un endpoint de índice, por ejemplo `GET /trips/search-index`, que devuelva solo lo que `buildTripEntries` necesita (ids, nombres, ciudades, días y actividades con nombre y tipo), con `ETag` para que una revalidación con `If-None-Match` cueste un 304.
2. Mientras tanto, pasar un `AbortSignal` a `getTrip` y abortar al vencer el timeout o el presupuesto:

```ts
const ctrl = new AbortController();
const timer = setTimeout(() => ctrl.abort(new UserIndexError('timeout')), this.deps.timeoutMs);
try { trip = await this.deps.getTrip(id, ctrl.signal); } finally { clearTimeout(timer); }
```

3. Sembrar el índice desde IndexedDB (viajes guardados y `tripCache`) para que la búsqueda funcione offline y arranque sin red.

**Esfuerzo**: M (con el endpoint), S (solo abort).

#### FM2-06. Los documentos del viaje (pasajes, QR, PDFs) quedan en claro en IndexedDB, y las imágenes se abren como `data:` URL de hasta ~20 MB

**Dónde**: `tripDocs/store.ts` (stores `documents` y `docblobs` de `travelmap-offline`), `auth/clientState.ts` (el 401 conserva la base a propósito, para el modo offline) y `tripDocs/viewer.ts:46` (`readAsDataURL`).

**Por qué importa**: son los datos más sensibles de la app (localizadores de reserva, QR de embarque, a veces el pasaporte escaneado como PDF). Hoy quedan legibles para cualquiera con acceso al perfil del navegador: un equipo compartido o un backup del perfil, y siguen ahí si la sesión vence en vez de cerrarse. La regla de "un dueño por navegador" y el borrado al cerrar sesión cubren el caso voluntario, pero no el de la sesión vencida en un equipo prestado. Aparte, `readAsDataURL` de una imagen de 15 MB genera un string base64 de unos 20 MB en el heap de JS (más la copia decodificada): en un teléfono de gama media eso es un pico de memoria evitable. El comentario de la línea 6 dice que se eligió `data:` por la CSP; `img-src blob:` es una alternativa segura si se agrega solo para esta vista.

**Cómo arreglarlo**:
- Corto plazo: mostrar las imágenes con `URL.createObjectURL(blob)` y `revokeObjectURL` al cerrar, y agregar `blob:` a `img-src` en `build/cspPlugin.ts`. Un `blob:` creado por la app solo puede apuntar a datos que la app ya tiene, así que el riesgo es mínimo.
- Mediano plazo: cifrar en reposo (ver la idea de Innovación "Documentos cifrados con una clave derivada de la passkey (PRF)"), y ofrecer en el aviso de sesión vencida "Borrar los documentos de este dispositivo".

**Esfuerzo**: S (blob URL), L (cifrado).

#### FM2-07. La campaña de passkeys redirige a Keycloak sin preguntar a los usuarios existentes

**Dónde**: `passkeyCampaign.ts:25-49` (`checkPasskeyCampaign`), invocada desde `pages/dashboard.ts:976` cuando el dispositivo es capaz.

**Por qué importa**: el propio módulo dice que el flujo de usuarios nuevos es "un diálogo, nunca una redirección sorpresa" (línea 7), pero el de usuarios existentes, la primera vez en cada dispositivo, saca al usuario del tablero y lo lleva directo al AIA `webauthn-register-passwordless`. En la práctica: entra a ver su viaje y aparece una pantalla de Keycloak que pide crear una passkey. Muchos usuarios cancelan esas pantallas (y la cookie evita repetirla, así que se pierde la única oportunidad), y si la cancelación del AIA falla vuelve a la app con un error genérico. Además, `countCredentials` manda `credentials: 'include'` junto con el Bearer, lo que envía cookies de Keycloak que el endpoint no necesita.

**Cómo arreglarlo**: reutilizar el diálogo y la persistencia de preferencias (`createPrefsStore`) del flujo nuevo para todos, con "Ahora no" y "No volver a preguntar", y redirigir solo después del sí. Usar `credentials: 'omit'` en `countCredentials`. Con `PublicKeyCredential.getClientCapabilities()` (WebAuthn L3) se puede decidir mejor a quién ofrecer (`passkeyPlatformAuthenticator`, `hybridTransport`).

**Esfuerzo**: S.

#### FM2-08. Dos bases IndexedDB con la misma regla de dueño, y la de `tripCache` no maneja `versionchange` ni serializa escrituras

**Dónde**: `tripCache.ts:161-237` (base `travelmap-trip-cache`) frente a `offlineTrip/store.ts:160-323` (base `travelmap-offline`, con `UPGRADES` versionados, `onversionchange` en la línea 234 y una cola de escrituras).

**Por qué importa**:
- Si un deploy sube la versión de `travelmap-trip-cache` mientras otra pestaña la tiene abierta, la pestaña vieja no cierra su conexión (no hay `onversionchange`): la nueva recibe `blocked` (línea 178) y la caché queda desactivada en silencio hasta que se cierren todas las pestañas.
- `save` y `saveList` pueden intercalarse (no hay cola), así que una lista vieja puede pisar a una más nueva.
- La regla "un dueño por navegador" está implementada dos veces, y si divergen pueden quedar datos de otro usuario en una de las dos bases.

**Cómo arreglarlo**: mover `tripCache` como un store más de `travelmap-offline` (otra entrada en `UPGRADES`), reutilizar `DbOpener`, `runInStore` y la cola, y borrar la base vieja en la migración (`indexedDB.deleteDatabase('travelmap-trip-cache')`). Si se mantiene separada, como mínimo:

```ts
req.onsuccess = () => {
  const db = req.result;
  db.onversionchange = () => { db.close(); dbPromise = null; };
  resolve(db);
};
```

**Esfuerzo**: M.

### Bajo

#### FM2-09. Listeners que se acumulan y nunca se quitan

**Dónde**: `themeSwitch.ts:44` (`theme-changed` sin remover), `tripDocs/controller.ts:169` (`deps.onDropped(...)`: `DbOpener` no ofrece forma de desuscribirse, y cada montaje agrega otro listener al `Set` `dropped` de `offlineTrip/store.ts`), `overviewMap.ts:196-199` (listeners de la lista que `destroy()` no quita; si el mapa se recrea sobre la misma lista, se duplican), `motion.ts:22` (`animationend` sin `{ once: true }`) y `map.ts` (`resize` y `document.fonts.ready` sin limpieza; `window.currentMap` queda apuntando a un mapa destruido).

**Por qué importa**: en navegación de varias páginas el costo es chico, pero los montajes repetidos dentro de una misma página (tablero, editor, hoja del mapa) acumulan closures que retienen nodos y mapas Leaflet completos, y disparan trabajo duplicado al cambiar el tema o al cerrarse la base.

**Cómo arreglarlo**: que `onDropped` devuelva un `() => void` para desuscribirse; usar un `AbortController` por montaje y pasar `{ signal }` a cada `addEventListener`; usar `{ once: true }` en `markEntering`; en `destroy()` limpiar `window.currentMap` si apunta a este mapa.

```ts
const ac = new AbortController();
list?.addEventListener('focusin', onIn, { signal: ac.signal });
// destroy(): ac.abort();
```

**Esfuerzo**: S.

#### FM2-10. La hoja de compartir no avisa al tablero cuando se invita o se quita a alguien

**Dónde**: `shareSheet.ts:108` (`let changed`), `:280` (solo `setLink` lo pone en `true`), `:367` (`onChanged` al cerrar).

**Por qué importa**: invitar o quitar colaboradores desde el panel no marca `changed`, así que el resumen del tablero ("Compartido con 2") queda viejo hasta recargar.

**Cómo arreglarlo**: pasar al panel de colaboradores un callback `onMutated: () => { changed = true; }`. Ya que se toca: ofrecer `navigator.share` (ya existe en `share.ts`) junto a "Copiar enlace" en teléfonos, y un QR del enlace para compartirlo en persona.

**Esfuerzo**: S.

#### FM2-11. En el cambio de contraseña, un error que no es de red deja la UI ocupada para siempre

**Dónde**: `passwordChangeDialog.ts:263-267` (relanza el error con `busy = true`) y `:373` (`void sendCode(true)` en "Reenviar", sin `catch`).

**Por qué importa**: si `request()` falla con algo que no es `AuthFlowNetworkError` (un JSON inválido, un 500 con cuerpo raro), "Reenviar" deja `busy = true`: los botones quedan deshabilitados, `canClose` devuelve `false` (la hoja no se puede cerrar con Escape) y el rechazo termina en el toast genérico de `unhandledrejection`. Solo la apertura (línea 401) tiene `catch`.

**Cómo arreglarlo**:

```ts
try {
  result = await request();
} catch (err) {
  if (!(err instanceof AuthFlowNetworkError)) {
    if (!closed) { setBusy(false); fail(t('genericError')); render(); }
    return;
  }
}
```

Corregir de paso la indentación de la línea 158 y que `initialFocus` busque dentro de la hoja en vez de usar un `querySelector` global.

**Esfuerzo**: S.

#### FM2-12. El mapa expandido: estado inconsistente tras volver del bfcache y sin integración con "Atrás"

**Dónde**: `mapExpand.ts:53` (`expanded`), `:67-77` (`unlock()` desde `pagehide` no pone `expanded = false` ni repinta el botón).

**Por qué importa**: tras volver con el botón Atrás desde el bfcache, el botón dice "Cerrar mapa" y el primer toque no hace nada visible (`toggle()` calcula `next = false` y solo desbloquea). En Android, el gesto Atrás con el mapa en pantalla completa sale de la página en vez de cerrar el mapa, que es lo que la gente espera de una vista modal.

**Cómo arreglarlo**: en `onPageHide` llamar `toggle(false)` (o poner `expanded = false; render(false)`). Para Atrás, al expandir hacer `history.pushState({ mapExpanded: true }, '')` y escuchar `popstate` para cerrar; al cerrar con el botón, `history.back()` si el estado es el propio. Dónde esté disponible, la Navigation API (`navigation.addEventListener('navigate')`) lo resuelve más limpio.

**Esfuerzo**: S.

#### FM2-13. Textos en inglés fijos en una interfaz traducida

**Dónde**: `transits.ts:274` (`` `${a} to ${b}` ``), `transits.ts:277` y `tripAdapter.ts:229-230` (`From …` / `Until …`).

**Por qué importa**: en la interfaz en español aparecen "Kyoto to Osaka" y "From 3 mar". `tripView.ts:29-30` ya resolvió el mismo caso con `t('trip.range.from')`.

**Cómo arreglarlo**: usar `t('transit.route', { from, to })` y reutilizar `formatRange` de `tripView.ts` en `tripAdapter.buildDateRange`. Agregar un test que, con el locale en `es`, verifique que ninguna salida contenga " to ", "From " o "Until ". En `transits.ts:263` la variable del bucle `t` tapa la función `t` de i18n, y eso es justo lo que vuelve torpe esta corrección: renombrarla a `leg`.

**Esfuerzo**: S.

#### FM2-14. "Guardar para el viaje" relee todos los archivos guardados en cada visita en línea

**Dónde**: `offlineTrip/panel.ts:364` (llama a `askWorkerForTripFiles()` en cada montaje en línea de un viaje guardado) y `sw.js:262-270` (`hit.clone().arrayBuffer()` de cada asset para sumar bytes).

**Por qué importa**: no vuelve a descargar (bien: es idempotente), pero en cada apertura del viaje el SW lee del disco el cuerpo completo de todos los chunks de `SAVE_ASSETS` (cientos de KB a varios MB) solo para medir el tamaño. Además, en un deploy nuevo descarga todo en segundo plano sin avisar, lo que en roaming puede no ser deseado.

**Cómo arreglarlo**: guardar el tamaño al descargar (cabecera `Content-Length` o el `byteLength` en ese momento) en un registro aparte del cache, por ejemplo una entrada `__sizes__` con JSON, o devolver solo `{ fetched, missing }` cuando no se bajó nada. En el panel, llamar al worker solo si cambió `BUILD_VERSION` (guardarlo junto con `files.cachedAt`).

```js
if (!hit) { const res = await fetch(url); const buf = await res.clone().arrayBuffer(); await cache.put(url, res); sizes[url] = buf.byteLength; }
bytes += sizes[url] ?? 0;
```

**Esfuerzo**: S.

#### FM2-15. Service worker: sin página offline propia y filtro de dominios por substring

**Dónde**: `sw.js:191-195` (el `fallback` termina devolviendo `undefined`, así que `respondWith` falla con la página de error del navegador), `sw.js:68-70` (`url.includes(domain)`) y `sw.js:3-5` (prefijo `japan-trip-` después del cambio de marca a TPlan).

**Por qué importa**:
- Una navegación offline a una página no visitada (por ejemplo `profile.html` si falló su precache) muestra el dinosaurio de Chrome en vez de una pantalla de la app.
- `includes` decide por cualquier parte de la URL: `?q=corsproxy.io` en una URL propia la vuelve network-only. Hoy no hay consecuencias de seguridad (falla hacia la red), pero es frágil.
- El nombre viejo de la caché confunde al depurar.

**Cómo arreglarlo**: precachear un `offline.html` mínimo (o reutilizar `index.html`, que ya está) y devolverlo cuando `shellFallback` es verdadero. Comparar por host:

```js
const host = new URL(url).hostname;
return NETWORK_ONLY_DOMAINS.some(d => host === d || host.endsWith('.' + d)) || isTileUrl(url) || isSameOriginBackend(url);
```

Si se renombra el prefijo, la limpieza de `activate` tiene que borrar también las claves `japan-trip-*`.

**Esfuerzo**: S.

#### FM2-16. Las actualizaciones del SW toman el control sin aviso

**Dónde**: `sw.js:119` (`skipWaiting()` siempre), `sw.js:162` (`clients.claim()`) y `swRegister.ts` (no hay UI de "hay una versión nueva").

**Por qué importa**: una pestaña abierta con JS viejo pasa a estar controlada por el SW nuevo. Se mitiga guardando una versión anterior y con el guard de `vite:preloadError` en `swRegister.ts`, pero con dos deploys seguidos (la anterior a la anterior se borra) un chunk lazy falla y la página se recarga en medio de una edición. La recarga automática puede perder lo que el usuario estaba escribiendo si no pasó por la cola de cambios.

**Cómo arreglarlo**: `skipWaiting` solo a pedido (`message: 'tplan:activate'`). En la página, escuchar `registration.waiting` y `updatefound` para mostrar un toast "Hay una versión nueva · Actualizar", y recargar en `controllerchange` solo si el usuario lo pidió o si no hay formularios con cambios sin guardar. Mantener la versión previa como hoy.

**Esfuerzo**: M.

#### FM2-17. `paintMarker` pinta con un color sin validar

**Dónde**: `markerColors.ts:46` (`el.style.setProperty('background', bg)`).

**Por qué importa**: el backend valida `color_hex` (`backend/src/validation/schemas.ts:242`), pero el color también llega desde datos cacheados u offline (IndexedDB) y desde viajes compartidos. `background` acepta `url(...)`: un valor manipulado hace que el navegador pida una URL (aunque la CSP `img-src` lo acota). Es defensa en profundidad barata.

**Cómo arreglarlo**: `const bg = /^#[0-9a-f]{6}$/i.test(value) ? value : DEFAULT_MARKER;` y usar `background-color` en vez de `background`.

**Esfuerzo**: S.

#### FM2-18. El visor de documentos abre una ventana sin `noopener`

**Dónde**: `tripDocs/viewer.ts:150` (`window.open('', '_blank')` y después se navega a un `blob:`).

**Por qué importa**: la ventana nueva conserva `window.opener` apuntando a la app. Con un PDF propio el riesgo es bajo, pero un blob de la app tiene el mismo origen que la app: un archivo con un tipo inesperado que el navegador terminara renderizando como HTML tendría acceso completo a la página que lo abrió. Hoy los tipos están acotados (SVG rechazado); conviene que el aislamiento no dependa de eso.

**Cómo arreglarlo**: después de abrir, `win.opener = null` antes de asignar `location`, y además forzar el `type` del `Blob` a la lista blanca (`application/pdf`, `image/png`, `image/jpeg`, `image/webp`) al construirlo, en lugar de confiar en el `mime` guardado (que viene de `File.type`, es decir, de la extensión).

**Esfuerzo**: S.

#### FM2-19. Normalización de texto incompleta para japonés: búsqueda y horas tecleadas

**Dónde**: `search.ts:203-209` (`normalize('NFD')` sin NFKC) y `typedTime.ts:21-29` (la regex solo acepta dígitos ASCII).

**Por qué importa**: con un IME japonés es habitual escribir dígitos y letras de ancho completo (０９３０, Ｋｙｏｔｏ) o katakana de medio ancho (ｶﾌｪ). Hoy "０９３０" en una hora tecleada da "formato inválido", y buscar "Ｋｙｏｔｏ" no encuentra "Kyoto". La búsqueda tampoco iguala hiragana con katakana (かふぇ / カフェ).

**Cómo arreglarlo**:

```ts
export function normalizeText(text: string): string {
  return text
    .normalize('NFKC')                     // full-width -> ASCII, half-width kana -> full-width
    .toLowerCase()
    .normalize('NFD').replace(/[̀-ͯ]/g, '')
    .replace(/[ァ-ヶ]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0x60)) // katakana -> hiragana
    .trim();
}
// typedTime.parseTypedTime: const text = raw.normalize('NFKC').trim().toLowerCase();
```

**Esfuerzo**: S.

#### FM2-20. Cada fila de passkey tiene un botón "Eliminar" sin nombre propio

**Dónde**: `passkeyList.ts:75-76`.

**Por qué importa**: con dos o más passkeys, un lector de pantalla lista varios botones idénticos "Eliminar" (WCAG 2.4.6 y 2.4.9). Tampoco se muestra qué gestor guarda cada una (iCloud Keychain, Google Password Manager, 1Password), que es lo que permite decidir cuál borrar.

**Cómo arreglarlo**: `btn.setAttribute('aria-label', t('passkeys.deleteNamed', { label }))`. Mostrar el proveedor a partir del AAGUID (la lista pública `passkey-authenticator-aaguids` de la comunidad) si Keycloak lo expone en `/account/credentials`, y la fecha de último uso si está disponible.

**Esfuerzo**: S.

#### FM2-21. Los toasts anidan dos regiones vivas

**Dónde**: `toast.ts:50-52` (contenedor `aria-live="polite"`) y `toast.ts:88-89` (cada tarjeta `role="alert"`/`"status"`, la de error con `aria-live="assertive"`).

**Por qué importa**: regiones vivas anidadas producen anuncios dobles en NVDA y JAWS, o el contenedor `polite` pisa al `assertive`. Además, el handler global de `unhandledrejection` hace `preventDefault()` y muestra un toast genérico para cualquier rechazo, lo que oculta errores reales en la consola y no tiene tope de toasts apilados.

**Cómo arreglarlo**: el contenedor sin `aria-live`, con dos regiones hermanas persistentes (una `status`, una `alert`) que reciben el texto, y las tarjetas visuales sin rol. En `unhandledrejection` no llamar a `preventDefault()` y limitar la pila a 3.

**Esfuerzo**: S.

#### FM2-22. El deep link del mapa demo se aplica con un `setTimeout(300)`

**Dónde**: `map.ts:143`, y el global `window.currentMap`/`currentTileLayer` en el mismo archivo.

**Por qué importa**: 300 ms es una apuesta. En un teléfono lento los marcadores o el `fitBounds` todavía no terminaron y el foco se aplica sobre un estado intermedio; en uno rápido es demora pura. Los globales acoplan módulos (`theme.ts` y `mapExpand.ts` los leen) y dificultan los tests.

**Cómo arreglarlo**: `map.whenReady(() => requestAnimationFrame(applyDeepLink))`, o esperar el `moveend` del `fitBounds` inicial. Exponer el mapa por un pequeño registro (`getActiveMap()`/`onActiveMap(cb)`) en vez de `window`.

**Esfuerzo**: S.

#### FM2-23. Carreras menores en el guardado offline

**Dónde**: `offlineTrip/panel.ts` (`mount()` sin token de generación, con estado de módulo), `offlineTrip/files.ts:50-61` (el `MessageChannel` no se cierra al vencer el timeout) y `offlineTrip/store.ts:271-275` (si `work()` lanza, la transacción no se aborta explícitamente).

**Por qué importa**: si el panel se monta dos veces seguidas para viajes distintos (navegación rápida en el tablero), la respuesta tardía del primero (`refreshSavedTrip` y después `askWorkerForTripFiles`) escribe `saved` y renderiza sobre el segundo. El puerto abierto retiene el closure hasta que el worker responde. La transacción sin abortar se autocommitea vacía; es inofensivo pero confuso.

**Cómo arreglarlo**: `const gen = ++mountGen;` al inicio de `mount()` y `if (gen !== mountGen) return;` después de cada `await`. En `files.ts`, `channel.port1.close()` en el timeout. En `runInStore`, `tx.abort()` dentro del `catch`.

**Esfuerzo**: S.

#### FM2-24. Basemap vectorial (prototipo): sin manejo de pérdida de contexto WebGL ni de errores después de cargar

**Dónde**: `vectorBasemap.ts:112-115`.

**Por qué importa**: en iOS y Android el contexto WebGL se pierde al pasar la app a segundo plano o con presión de memoria. Después de `load`, los errores se ignoran: si el contexto se pierde o los tiles fallan offline (el SW no los guarda), queda un fondo liso sin calles y sin fallback a raster. Está detrás de un flag, pero conviene resolverlo antes de la medición en dispositivos reales.

**Cómo arreglarlo**: escuchar `webglcontextlost` en el canvas y caer a raster (o recrear el mapa en `webglcontextrestored`). Contar los errores de tile después de `load` y, si pasan un umbral en una ventana corta, llamar a `fail('tiles')`.

**Esfuerzo**: S.

#### FM2-25. `suggestions.ts` usa `fetch` directo, sin timeout ni cancelación

**Dónde**: `suggestions.ts:107`.

**Por qué importa**: esquiva el cliente de la API (sin `reportApiStatus`, de modo que el banner offline no se entera de las fallas) y, en red lenta, una respuesta vieja puede pisar a la de un destino elegido después.

**Cómo arreglarlo**: pasar por el cliente de la API o, como mínimo, `signal: AbortSignal.any([callerSignal, AbortSignal.timeout(8000)])` y descartar la respuesta si cambió el destino.

**Esfuerzo**: S.

#### FM2-26. El modo oscuro del mapa es un filtro CSS sobre el panel de tiles

**Dónde**: `theme.ts:8` (comentario) y la regla en `main.css` sobre `.leaflet-tile-pane`.

**Por qué importa**: un `filter: invert() hue-rotate()` sobre el panel de tiles obliga a componer una capa grande filtrada en cada frame de pan o zoom. En teléfonos de gama media eso se ve como saltos durante el arrastre. Además, el resultado cromático (agua marrón, parques violáceos) no es un estilo oscuro real.

**Cómo arreglarlo**: en raster, usar un proveedor con variante oscura (por ejemplo los estilos dark de un proveedor con licencia adecuada, o los tiles propios). Con MapLibre ya está resuelto: `vectorStyle.ts` genera la paleta oscura desde los tokens, sin filtro.

**Esfuerzo**: S (cambio de proveedor), parte de la migración si se unifica.

#### FM2-27. Duplicaciones que conviene consolidar

**Dónde**:
- Parser de flags de build copiado 6 veces: `mapSheetFlag.ts:10-16`, `offlineTripFlag.ts`, `optimisticCreateFlag.ts`, `reorderModeFlag.ts`, `todayFlag.ts` y `tripDocsFlag.ts`.
- Paleta de paradas triplicada: `overviewMap.ts:40`, `tripView.ts:209` y `markerColors.ts:15` (y el `#af52de` suelto en `map.ts`).
- Dos implementaciones del widget de clima: `widgets.ts:76-153` (strings HTML e `innerHTML`, `timezone: 'Asia/Tokyo'` fijo) y `tripWeather.ts` (DOM puro, validación robusta).
- URLs de Google Maps en `utils.ts:131-137` (`createPlaceUrl`, `createDirectionsUrl`) y en `mapsLink.ts`, que es la versión con guardas.
- `withStageTransition` y `runViewTransition` en `motion.ts:44,81`, con el mismo contrato.

**Por qué importa**: cada copia diverge con el tiempo. Ya pasó: el widget demo no valida cada número del payload como sí lo hace `tripWeather.parseForecast`.

**Cómo arreglarlo**: `flags.ts` con `readFlag(name, raw)`; una sola `STOP_PALETTE` en `markerColors.ts`; que `widgets.ts` use `pickForecastWindow`, `parseForecast` y `renderWeatherView` de `tripWeather.ts`; borrar las URLs de `utils.ts` en favor de `mapsLink.ts`; dejar una sola función de transición.

**Esfuerzo**: M.

#### FM2-28. `utils.ts` es un cajón de sastre

**Dónde**: `utils.ts` completo: caché en localStorage, listas negras de noticias, `escapeHtml`, debounce y throttle, URLs de Google, anuncios de accesibilidad.

**Por qué importa**: cualquier módulo que importe `createElement` arrastra conceptualmente el filtro de noticias. Además `throttle` (`utils.ts:113-124`) descarta la última llamada (no tiene trailing), así que si se usa para scroll o resize el estado final se pierde. Hoy no tiene usos productivos.

**Cómo arreglarlo**: separar en `dom.ts`, `lsCache.ts`, `a11y/announce.ts` y `news/filter.ts`. Borrar `throttle` o agregarle trailing.

**Esfuerzo**: S.

### Info

#### FM2-29. Los tiles nunca se cachean: un viaje guardado se abre offline sin mapa de fondo

**Dónde**: `sw.js:50-80` (`NETWORK_ONLY_DOMAINS` e `isTileUrl`).

Es una decisión correcta: la política de uso de tiles de OSM prohíbe la descarga masiva y el uso offline. Pero el resultado es que "Guardar para el viaje" deja los marcadores sobre un fondo gris (salvo lo que haya en la caché HTTP). La salida legal es servir tiles propios; ver Innovación "Mapas offline del viaje con PMTiles". Mientras tanto, la UI offline podría explicarlo ("El mapa de fondo necesita conexión; los lugares y las rutas sí están").

#### FM2-30. `printDoc.ts` depende de `style-src 'unsafe-inline'`

**Dónde**: `printDoc.ts` (inyecta un `<style>` en tiempo de ejecución). El escape de strings CSS es correcto. Solo importa si algún día se endurece la CSP; ahí habría que pasar el CSS de impresión a un archivo con `media="print"` o a una hoja constructable (`adoptedStyleSheets`).

#### FM2-31. Las hojas inferiores no se cierran deslizando

**Dónde**: `sheet.ts`. En teléfono, la hoja inferior no tiene asa ni gesto de deslizar hacia abajo para cerrar, que es la convención de iOS y Android. El cierre por botón, Escape y fondo funciona bien. Ver Propuestas.

#### FM2-32. La búsqueda es por substring, sin tolerancia a errores de tipeo

**Dónde**: `search.ts`. "Kiyomizudera" no encuentra "Kiyomizu-dera"; "Fushimi Inary" no encuentra nada. Además, `getTypeIcon` devuelve HTML como string y `typeBoost` se recrea por ítem. Ver Propuestas.

#### FM2-33. Detalles del manifiesto que toca el SW

**Dónde**: `public/manifest.json` (fuera de alcance estricto). El ícono `icon-maskable-512.png` no está en `PRECACHE_ASSETS` (`sw.js:28-31`); `lang` es `en` pero los `shortcuts` están en español; no hay `share_target`, `screenshots` ni `launch_handler`. Ver Innovación.

#### FM2-34. APIs deprecadas y sombras de nombres

**Dónde**: `mapGestures.ts:37` (`navigator.platform`, que está deprecado; mejor `navigator.userAgentData?.platform` con fallback), `viewportKeyboard.ts:190` (`orientationchange`, que está deprecado; alcanza con `visualViewport.resize`) y `transits.ts:263` (variable `t` que tapa la función de i18n).

## Lo que está bien

- **Guardas de URL coherentes**: `mapsLink.ts`, `widgets.safeHref`, `tripAdapter.safeHttpUrl` y `tripCover.ts` (la URL pasa por `new URL` y se serializa antes de ir a `url(...)`) aceptan solo http(s). En `widgets.ts` los datos del RSS van siempre por `textContent`.
- **El HTML dinámico pasa por DOMPurify** (`map.ts`, `todayCard.ts`), y los módulos nuevos (`tripWeather.ts`, `tripDocs/*`, `shareSheet.ts`, `passkeyList.ts`) construyen el DOM sin `innerHTML`.
- **Service worker** bien razonado: no intercepta `/api` ni `/auth` en same-origin, no guarda ni responde requests con `Authorization` (cita RFC 9111 §3.5), clave de caché sin query para las páginas, precache tolerante a fallas con un núcleo obligatorio, `ignoreVary` justificado, conserva una versión anterior para pestañas viejas, navigation preload, y timeout de navegación con revalidación en segundo plano. El mensaje de guardado no acepta URLs de la página: el SW solo baja su propia lista sellada.
- **IndexedDB de `offlineTrip/store.ts`**: migraciones como lista versionada (`UPGRADES`), `onversionchange` que cierra y avisa, escrituras serializadas y errores tipados que la UI convierte en frases.
- **`userSearchIndex.ts`**: promesa compartida, conteo de esperas con cancelación, generaciones contra resultados viejos, cooldown de errores para no martillar la API, prioridad del viaje en pantalla y snapshot memorizado. Es el módulo de concurrencia mejor resuelto del área.
- **`tripWeather.ts`**: lógica pura testeable (`pickForecastWindow`, `parseForecast`), payload tratado como no confiable, timeout real con `AbortController`, carga perezosa por `IntersectionObserver`, coordenadas redondeadas a ~1 km por privacidad y caché, y ninguna excepción escapa.
- **`money.ts`** con BigInt (sin errores de coma flotante en divisiones de gastos). **`sheet.ts`** sobre `<dialog>` nativo, con guardas para cierres mientras hay un request en curso. **`viewportKeyboard.ts`** agrupa por `requestAnimationFrame` e ignora el pinch-zoom. **`typedTime.ts`** es una alternativa real al selector nativo, sin reemplazarlo.
- **`tripDocs`** rechaza SVG (vector clásico de XSS en "imágenes") y los documentos viajan por blob.
- **`vectorStyle.ts`** es puro y está testeado, con una lista de capas prohibidas que protege la intención de diseño.
- Comentarios que explican el porqué, con referencias a decisiones de diseño (WP-xx, D-xx).

## Propuestas de mejora y modernización

### 1. ¿Unificar Leaflet y MapLibre? Sí, por etapas, y no antes de medir V4-09

Hoy conviven dos motores: Leaflet dibuja todo (marcadores DivIcon, popups, ruta, gestos, decluttering propio) y MapLibre, detrás de `VITE_MAP_VECTOR=1` y `?map=vector`, solo pinta el fondo debajo de Leaflet, sincronizado con `jumpTo` en cada evento `move` (`vectorBasemap.ts:154-159`).

**A favor de quedarse solo con MapLibre**:
- **Un solo bucle de render**. El híbrido actual hace dos composiciones por frame, queda limitado al zoom entero de Leaflet (el propio módulo lo documenta) y no permite rotación ni inclinación.
- **El decluttering y el clustering pasan a la GPU**. Una fuente GeoJSON con `cluster: true` y capas `symbol` con detección de colisiones reemplazan el pase de decluttering propio y escalan a cientos de puntos sin tocar el DOM. Hoy cada marcador es un nodo DOM (unos 40 por ciudad, bien; un viaje largo en el overview, no).
- **Estilos reales en vez de filtros**: modo oscuro nativo (FM2-26), etiquetas en alfabeto latino primero (ya hecho en `vectorStyle.ts`) y menos ruido.
- **Offline y datos propios**: el protocolo `pmtiles://` (`maplibregl.addProtocol`) habilita mapas offline legales (ver Innovación). Con Leaflet raster eso implica bajar miles de PNG.
- **Terreno y 3D** si alguna vez suman (Hakone, Takayama).

**En contra y riesgos**:
- **WebGL obligatorio**: hay que mantener un fallback (puede ser una lista sin mapa, que la app ya tiene, o un raster mínimo).
- **Peso**: MapLibre pesa del orden de 200 KB gzip más el worker, contra unos 40 KB de Leaflet. Se compensa cargándolo de forma perezosa y sacando Leaflet.
- **Accesibilidad**: los marcadores de Leaflet son elementos enfocables; las capas `symbol` son píxeles en un canvas. Para no retroceder, la primera etapa usa `maplibregl.Marker` con elementos DOM (mismo HTML y CSS que hoy), y la lista por día sigue siendo la vía accesible principal.
- **Hay que reescribir código con tests**: popups, gestos cooperativos (`cooperativeGestures` existe nativo en MapLibre), `mapExpand.ts` y el foco por actividad.

**Plan sugerido**:
1. Medir V4-09 en dispositivos reales (fps al arrastrar, memoria, tiempo hasta el primer frame).
2. Si el fondo vectorial gana: crear un adaptador `MapEngine` (`setView`, `fitBounds`, `addMarkers`, `focus`, `on('select')`) con dos implementaciones, migrar `overviewMap.ts` primero (pocos marcadores, sin edición) y después el mapa de ciudad con `Marker` DOM.
3. Cuando los dos usan el adaptador, pasar los marcadores a capas `symbol` con clustering y borrar Leaflet.

Esfuerzo total: L, y como cada etapa se puede publicar por separado, se reparte en varios entregables M.

### 2. Arquitectura objetivo del frontend de este área

- **Capas claras**: `domain/` (puro: `tripView`, `transits`, `money`, `typedTime.parse`, `search` scoring), `data/` (cliente API, `userSearchIndex`, IndexedDB unificada), `ui/` (componentes: `sheet`, `toast`, `shareSheet`, `passkeyList`) y `map/` (detrás del adaptador `MapEngine`). Hoy `modules/` mezcla las cuatro capas en un mismo nivel.
- **Una base IndexedDB** (`travelmap-offline`) con stores `saved`, `outbox`, `documents`, `docblobs`, `tripCache` y `searchIndex`, un solo `DbOpener` y una sola regla de dueño (FM2-08).
- **Ciclo de vida explícito**: cada `mount()` devuelve `dispose()`, implementado con un `AbortController` cuyo `signal` se pasa a listeners y fetches (FM2-09, FM2-23). Si se adopta una librería, un patrón tipo `@lit/reactive-element` ordena esto en los Web Components existentes.
- **Teclado e IME**: helper `keys.ts` (FM2-01) y una región viva global (FM2-02).
- **i18n**: test que recorra las salidas con el locale `es` buscando palabras en inglés (FM2-13).
- **Búsqueda**: normalización NFKC más kana (FM2-19), un índice con tolerancia a errores (MiniSearch o FlexSearch, unos 7 KB, con fuzzy y prefijos), sembrado desde IndexedDB para funcionar offline y alimentado por el endpoint de índice (FM2-05).

### 3. Interacción móvil

- **Hoja inferior con gesto**: un asa (`::before` de 36x5 px) y arrastre con Pointer Events sobre la cabecera. Cerrar si el desplazamiento supera el 30% de la altura o la velocidad supera ~0,5 px/ms; durante el arrastre, `transform` y `will-change` solamente; respetar `prefers-reduced-motion`.
- **Teclado virtual**: además de `--jp-kb`, declarar `<meta name="viewport" content="..., interactive-widget=resizes-content">` en las páginas con formularios largos (Chrome Android lo soporta) y, donde exista, la VirtualKeyboard API (`navigator.virtualKeyboard.overlaysContent = true` con `env(keyboard-inset-height)`). `viewportKeyboard.ts` queda como fallback para Safari.
- **Atrás cierra lo modal**: mapa expandido y hojas (FM2-12), con la Navigation API donde exista y `history.pushState` como fallback.
- **Compartir**: hoja nativa (`navigator.share`) y QR en `shareSheet.ts` (FM2-10).

### 4. PWA

- **Actualización con consentimiento** (FM2-16) y una página offline propia (FM2-15).
- **Medir el guardado** sin releer cuerpos (FM2-14) y avisar el tamaño antes de bajar en una conexión medida (`navigator.connection.saveData` o `effectiveType`, donde exista).
- **`navigator.storage.persist()`** ya está (`storagePersist.ts`). Sumar `navigator.storage.estimate()` en el panel offline para mostrar cuánto ocupa el viaje y cuánto queda.

### 5. Credenciales

- **Unificar la campaña de passkeys en un diálogo** (FM2-07).
- **Step-up con passkey para cambiar la contraseña**: hoy es OTP por mail. Si el usuario tiene passkey, pedir una reautenticación con `max_age=0` y `acr_values` de nivel passkey en Keycloak (más fuerte que un código por mail, que hereda la seguridad de la casilla), y dejar el OTP para quien no tiene passkey. Esto complementa M5 (recuperación por mail) sin repetirlo.
- **Nombre accesible y proveedor por AAGUID** en la lista (FM2-20).

## Innovación

### I-1. Mapas offline del viaje con PMTiles (Protomaps)

**Idea**: al tocar "Guardar para el viaje", bajar un recorte vectorial de las zonas del viaje (cada ciudad con un radio, zoom hasta 15 o 16) como un único archivo PMTiles, guardarlo en el Origin Private File System y que MapLibre lo lea con el protocolo `pmtiles://`. Así el viaje guardado tiene mapa de fondo real sin conexión.

**Base teórica**: PMTiles v3 (especificación de Protomaps: archivo único con directorio comprimido y lectura por *HTTP range requests*, RFC 9110 §14). Origin Private File System (WHATWG File System Standard, con `createSyncAccessHandle` en workers para lecturas aleatorias rápidas). Licencia ODbL de OpenStreetMap: los datos se pueden redistribuir con atribución; lo que prohíbe la política de tiles de OSM es usar *sus servidores* para descarga masiva, no hospedar los datos propios. El extracto se genera con `pmtiles extract <planet.pmtiles> out.pmtiles --bbox=...` o con el build diario de Protomaps.

**Aplicación en el repo**: `vectorBasemap.ts` y `vectorStyle.ts` ya usan el esquema OpenMapTiles (OpenFreeMap). Basemaps de Protomaps usa otro esquema, así que o se genera con Planetiler en esquema OpenMapTiles o se adapta `vectorStyle.ts` (son 10 capas). `sw.js` sigue sin guardar tiles de terceros; el archivo vive en OPFS, fuera de la caché.

**Primer experimento**: generar un extracto de Kioto con bbox `135.65,34.90,135.85,35.10` hasta zoom 15, medir el tamaño (se espera en el orden de las decenas de MB) y servirlo estático. En `vectorBasemap.ts`, registrar `addProtocol('pmtiles', new Protocol().tile)` con `pmtiles.FileSource` sobre el `File` de OPFS, poner el teléfono en modo avión y medir fps y tiempo hasta el primer frame.

**Riesgo**: el tamaño (hay que elegir bien el zoom máximo y las capas), la generación periódica de extractos (pipeline en el backend) y que hoy el fondo vectorial es un prototipo, así que depende de la decisión de la Propuesta 1. Mantener la atribución de OSM visible.

### I-2. Ruteo de transporte público en el dispositivo (GTFS y RAPTOR)

**Idea**: sugerir horarios reales entre paradas del itinerario ("salí 9:12, llegás 9:47, 1 trasbordo") en vez de solo registrar traslados escritos a mano (`transits.ts`).

**Base teórica**: GTFS (General Transit Feed Specification, gtfs.org) y su perfil japonés GTFS-JP; datos abiertos de ODPT (Public Transportation Open Data Center, Japón). Algoritmo RAPTOR (Delling, Pajor y Werneck, "Round-Based Public Transit Routing", Transportation Science, 2015): sin preprocesamiento pesado, del orden de milisegundos por consulta para una red urbana, ideal para correr en un Web Worker.

**Aplicación en el repo**: `transits.ts` y `transitView.ts` ya modelan tramos con origen, destino y hora. Un worker `transitRouter.worker.ts` recibe un feed GTFS compacto (preprocesado a arrays tipados) y devuelve opciones; la UI las ofrece como "Sugerencia" sin escribirlas solas.

**Primer experimento**: tomar un feed GTFS-JP abierto de una red de buses de una ciudad del itinerario, convertirlo a un binario de pocos MB y correr RAPTOR en un worker con consultas entre dos actividades de un día de la demo. Medir tiempo por consulta en un teléfono de gama media y comparar con Google Maps en 10 casos.

**Riesgo**: cobertura de datos (JR y varias privadas no publican todo en abierto; la Propuesta funciona como "sugerencia cuando hay datos"), actualización de feeds y tamaño. No reemplaza a las apps de transporte; las complementa offline.

### I-3. Sincronización en segundo plano de la cola de cambios, sin dar el token al SW

**Idea**: cuando vuelve la conectividad, el sistema despierta al service worker para que la cola (`outbox`) se envíe aunque la pestaña esté cerrada o en segundo plano.

**Base teórica**: Background Synchronization API (WICG, en Chromium; Safari y Firefox no la tienen) y Periodic Background Sync para refrescar el viaje del día. El límite de diseño del repo es correcto: hoy ningún token llega al worker (`sw.js:248-251`).

**Aplicación en el repo**: dos variantes. (a) Sin token: el evento `sync` hace `clients.matchAll()`; si hay una pestaña abierta le pide que vacíe la cola (`postMessage`), y si no la hay muestra una notificación "Tenés 3 cambios sin enviar" (requiere permiso, ver I-4). (b) Con token: dar al SW un *token de acceso de alcance reducido* solo para `POST /changes`, de vida corta, guardado en IndexedDB. Es más potente pero cambia el modelo de amenazas, así que lo dejaría para después de (a).

**Primer experimento**: variante (a). En `changeQueue/outbox.ts`, al encolar, `registration.sync.register('tplan-outbox')` si existe. En `sw.js`, `self.addEventListener('sync', e => { if (e.tag === 'tplan-outbox') e.waitUntil(wakeClients()); })`. Medir en Android cuánto tarda el disparo después de salir del modo avión.

**Riesgo**: solo Chromium; el comportamiento depende de la batería y del sistema. La variante (b) amplía la superficie de robo de tokens.

### I-4. Avisos push de cambios de colaboradores y del día del viaje

**Idea**: "Ana agregó 2 lugares a Kioto" o "Mañana: tren a Osaka 9:12, andén 3", con una notificación aunque la app esté cerrada.

**Base teórica**: Web Push: RFC 8030 (protocolo), RFC 8291 (cifrado del mensaje) y RFC 8292 (VAPID). Soportado en Chromium, Firefox y Safari (macOS, y en iOS 16.4+ solo para PWAs instaladas en la pantalla de inicio). Notification Triggers fue abandonado, así que los avisos del día los programa el servidor.

**Aplicación en el repo**: el SW suma `push` y `notificationclick` (abre `trip.html?tripId=...`). El backend guarda suscripciones por usuario y dispositivo. El permiso se pide desde una acción explícita ("Avisarme cambios de este viaje"), nunca al cargar.

**Primer experimento**: un solo tipo de aviso (cambio de un colaborador en un viaje compartido), con `web-push` en el backend y una suscripción de prueba en Android e iOS instalado. Medir la tasa de aceptación del permiso con el pedido contextual.

**Riesgo**: fatiga de notificaciones; en iOS solo funciona instalada; las suscripciones caducan y hay que limpiarlas en los 410.

### I-5. Recibir pasajes y confirmaciones desde el menú "Compartir" del sistema

**Idea**: desde el mail o la app de la aerolínea, Compartir → TPlan → el PDF o la captura del QR entra a los documentos del viaje.

**Base teórica**: Web Share Target (W3C/WICG): `share_target` en el manifiesto con `method: "POST"` y `enctype: "multipart/form-data"`, que el service worker atiende. Soportado en Chromium de Android; iOS no lo soporta (ahí sirve el selector de archivos de siempre).

**Aplicación en el repo**: `manifest.json` suma `share_target` con `action: "./share-target"` y `files: [{ name: "doc", accept: ["application/pdf", "image/*"] }]`. El SW intercepta ese `POST`, guarda el archivo en un store `incoming` de `travelmap-offline` y redirige (303) a una página que pregunta a qué viaje va. `tripDocs/store.ts` ya valida el tipo y rechaza SVG.

**Primer experimento**: implementarlo solo para PDF e imágenes, en un build con flag. Instalar la PWA en Android, compartir un PDF desde Gmail y verificar que llega con nombre y tamaño correctos.

**Riesgo**: el SW pasa a manejar archivos del usuario (validar tamaño y tipo ahí también) y la ruta tiene que existir aunque el SW no esté activo (servir una página que explique).

### I-6. Passkeys modernas: autocompletado condicional, Signal API, Related Origins y capacidades del cliente

**Idea**: cuatro mejoras de WebAuthn Level 3 que encajan con lo que ya hay.

1. **Conditional mediation** (autocompletado de passkeys en el campo de usuario): `navigator.credentials.get({ mediation: 'conditional', publicKey })` con `autocomplete="username webauthn"`. Vive en el tema de login de Keycloak, no en la app. Keycloak incorporó soporte de passkeys con autocompletado en la línea 26; verificar si la versión desplegada lo trae activable.
2. **Signal API**: `PublicKeyCredential.signalUnknownCredential`, `signalAllAcceptedCredentials` y `signalCurrentUserDetails` (WebAuthn L3, ya en Chrome y Safari recientes). Después de borrar una passkey en `passkeyDelete.ts`, llamar a `signalAllAcceptedCredentials({ rpId, userId, allAcceptedCredentialIds })` para que el gestor (Google Password Manager, iCloud Keychain) oculte la passkey borrada y no siga ofreciéndola. Hoy el usuario la sigue viendo y falla al usarla.
3. **Related Origin Requests**: `/.well-known/webauthn` con la lista de orígenes relacionados permite usar la misma passkey desde el despliegue de GitHub Pages y desde el dominio propio sin crear otra.
4. **`getClientCapabilities()`**: reemplaza a `isUserVerifyingPlatformAuthenticatorAvailable` con un mapa (`conditionalGet`, `passkeyPlatformAuthenticator`, `hybridTransport`, `signalAllAcceptedCredentials`) para decidir qué ofrecer (FM2-07).

**Base teórica**: W3C Web Authentication Level 3 (Candidate Recommendation): §5.1.3 conditional mediation, §5.1.7 `getClientCapabilities`, Signal API (§5.1.10 y siguientes) y Related Origin Requests (§5.11). Guías de passkeys de la FIDO Alliance (passkeys.dev).

**Aplicación en el repo**: `passkeyDelete.ts` y `passkeyCampaign.ts`. Para (2), el `rpId` debe ser un sufijo registrable del origen de la app; con hosting same-origin (Keycloak en `/auth`) se cumple.

**Primer experimento**: (2) es lo más chico y visible. Después de un `DELETE` exitoso, si `'signalAllAcceptedCredentials' in PublicKeyCredential`, mandar la lista que devuelve `/account/credentials` (con los ids en base64url) y verificar en Chrome con Google Password Manager que la passkey desaparece del selector.

**Riesgo**: el `userId` que espera la API es el user handle de WebAuthn (el id de usuario de Keycloak en base64url), no el `sub` legible, y hay que obtenerlo bien. Mandar una lista incompleta oculta passkeys válidas, así que solo se llama cuando la lista vino completa del servidor.

### I-7. Documentos del viaje cifrados con una clave derivada de la passkey (extensión PRF)

**Idea**: cifrar en reposo los blobs de `tripDocs` con AES-GCM usando una clave que solo se obtiene con la passkey del usuario. Ataca FM2-06 sin perder el modo offline.

**Base teórica**: extensión `prf` de WebAuthn L3 (basada en `hmac-secret` de CTAP2.1): devuelve un secreto de 32 bytes, estable por credencial y por *salt*, solo tras la verificación del usuario. HKDF (RFC 5869) para derivar la clave y AES-GCM de WebCrypto (`SubtleCrypto.encrypt`) con un IV de 96 bits por blob. Soporte: Chrome y Android con Google Password Manager, Safari 18+ con iCloud Keychain, y llaves de seguridad con `hmac-secret`.

**Aplicación en el repo**: `tripDocs/store.ts` guarda `{ iv, ciphertext }` en lugar del blob. La primera apertura offline pide la passkey (un toque con Face ID o huella) y se guarda la clave en memoria como `CryptoKey` no exportable durante la sesión. Si se pierde la passkey, se pierden los documentos *locales*, pero siguen en el servidor (son una caché), así que el costo es una nueva descarga.

**Primer experimento**: un prototipo aislado, fuera del repo, con `navigator.credentials.get({ publicKey: { rpId, allowCredentials, extensions: { prf: { eval: { first: salt } } } } })`, verificar `getClientExtensionResults().prf.results.first`, derivar con `HKDF-SHA-256` y cifrar y descifrar un PDF de 5 MB. Medir el tiempo de cifrado en un teléfono de gama media (se espera poco, porque AES-GCM está acelerado por hardware).

**Riesgo**: usuarios sin passkey o con un gestor sin PRF necesitan un camino alternativo (seguir como hoy, o una clave atada a la sesión). La UX de "tocá tu huella para ver el pasaje" tiene que ser instantánea en la puerta de embarque: el desbloqueo se hace al abrir la app, no al tocar el documento.

## Manifiesto de cobertura

Leí completos, línea por línea, todos los archivos de la tabla. Rutas relativas a `frontend/src/modules/`, salvo la última fila. Archivos de contexto que consulté parcialmente y no forman parte del alcance: `auth/clientState.ts` (líneas 35-110), `build/cspPlugin.ts` (140-200), `modules/dates.ts` (`formatIsoDate`), `pages/dashboard.ts` (960-990) y `public/manifest.json`. No dejé nada del alcance sin leer.

| Archivo | Líneas |
|---|---|
| `map.ts` | 175 |
| `mapEarly.ts` | 16 |
| `mapExpand.ts` | 118 |
| `mapGestures.ts` | 148 |
| `mapLoadError.ts` | 73 |
| `mapSheetFlag.ts` | 35 |
| `mapsLink.ts` | 143 |
| `markerColors.ts` | 48 |
| `markerScale.ts` | 35 |
| `modalFocus.ts` | 73 |
| `money.ts` | 218 |
| `motion.ts` | 102 |
| `nav.ts` | 11 |
| `offlineBanner.ts` | 191 |
| `offlineTrip/age.ts` | 42 |
| `offlineTrip/files.ts` | 66 |
| `offlineTrip/install.ts` | 75 |
| `offlineTrip/installCapture.ts` | 35 |
| `offlineTrip/mapNote.ts` | 90 |
| `offlineTrip/panel.ts` | 397 |
| `offlineTrip/read.ts` | 37 |
| `offlineTrip/save.ts` | 183 |
| `offlineTrip/savedList.ts` | 64 |
| `offlineTrip/store.ts` | 323 |
| `offlineTrip/weatherPort.ts` | 49 |
| `offlineTripFlag.ts` | 14 |
| `optimisticCreateFlag.ts` | 14 |
| `otpInput.ts` | 139 |
| `overviewLazy.ts` | 19 |
| `overviewMap.ts` | 217 |
| `passkeyCampaign.ts` | 349 |
| `passkeyDelete.ts` | 64 |
| `passkeyList.ts` | 100 |
| `passwordBackup.ts` | 102 |
| `passwordChangeDialog.ts` | 410 |
| `passwordToggle.ts` | 68 |
| `pendingTrip.ts` | 68 |
| `personName.ts` | 12 |
| `placeDedupe.ts` | 46 |
| `placeScope.ts` | 129 |
| `printDoc.ts` | 240 |
| `reorderModeFlag.ts` | 16 |
| `retryAfter.ts` | 11 |
| `ruleIcon.ts` | 25 |
| `search.ts` | 318 |
| `searchScope.ts` | 109 |
| `share.ts` | 63 |
| `shareSheet.ts` | 382 |
| `sheet.ts` | 226 |
| `stopZone.ts` | 102 |
| `storagePersist.ts` | 57 |
| `suggestions.ts` | 117 |
| `swRegister.ts` | 104 |
| `theme.ts` | 135 |
| `themeSwitch.ts` | 63 |
| `toast.ts` | 127 |
| `todayCard.ts` | 90 |
| `todayExtras.ts` | 37 |
| `todayFlag.ts` | 12 |
| `todayNow.ts` | 98 |
| `todayNowCard.ts` | 282 |
| `todayRoom.ts` | 21 |
| `transitView.ts` | 90 |
| `transits.ts` | 285 |
| `tripActions.ts` | 168 |
| `tripAdapter.ts` | 231 |
| `tripCache.ts` | 237 |
| `tripClock.ts` | 118 |
| `tripCover.ts` | 135 |
| `tripCoverArt.ts` | 41 |
| `tripDeletedNotice.ts` | 36 |
| `tripDocs/controller.ts` | 242 |
| `tripDocs/mount.ts` | 94 |
| `tripDocs/signOut.ts` | 51 |
| `tripDocs/store.ts` | 359 |
| `tripDocs/today.ts` | 110 |
| `tripDocs/view.ts` | 320 |
| `tripDocs/viewer.ts` | 182 |
| `tripDocsFlag.ts` | 16 |
| `tripDuplicate.ts` | 123 |
| `tripEntries.ts` | 117 |
| `tripMore.ts` | 81 |
| `tripView.ts` | 408 |
| `tripWeather.ts` | 435 |
| `tripsChanged.ts` | 9 |
| `typedTime.ts` | 162 |
| `userSearchIndex.ts` | 385 |
| `utils.ts` | 148 |
| `vectorBasemap.ts` | 182 |
| `vectorStyle.ts` | 142 |
| `viewportKeyboard.ts` | 60 |
| `weatherIcons.ts` | 44 |
| `widgetFold.ts` | 20 |
| `widgets.ts` | 336 |
| `frontend/public/sw.js` | 291 |
| **Total (95 archivos)** | **12791** |
