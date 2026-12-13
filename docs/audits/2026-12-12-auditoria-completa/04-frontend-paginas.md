# Frontend: páginas y vistas (prefijo FP)

Alcance: los 63 archivos no-test de `frontend/src/pages` (incluido `trip-edit/`), `frontend/src/main.ts`, `frontend/src/config` y `frontend/src/types`, 19.362 líneas leídas completas, más las páginas HTML que las montan. Revisión estática: no corrí la app ni Playwright para estos hallazgos; donde algo depende de comportamiento en runtime lo marco como "a verificar".

Resumen:
- La calidad base es alta para un proyecto de una persona: texto siempre vía `textContent`, `innerHTML` solo con DOMPurify, carga diferida de Leaflet y de cada hoja con fallback, guardas de época/`AbortController` contra respuestas viejas, alternativas a arrastrar (WCAG 2.5.7), temporizadores que se pausan (WCAG 2.2.1), y un editor con estado optimista, deshacer y reconciliación por clave que está mejor resuelto que muchas apps comerciales.
- El problema estructural es que conviven tres "frameworks caseros" y tres modelos de persistencia: el editor (signals + `h()` + `reconcile` + `SaveQueue` en memoria), la página de viaje (re-render completo + `changeQueue` persistida con `Idempotency-Key`) y el resto (dashboard, presupuesto, colaboradores, planner IA) con llamadas pesimistas, flags de módulo y reconstrucción de listas. Las fallas de UX más serias salen de esas costuras.
- Lo más grave: las ediciones del editor hechas sin conexión se pierden al cerrar la pestaña (FP-01), y el planner IA puede quedar trabado con el spinner girando tras un error no previsto, con el trabajo pagado sin forma de recuperarse (FP-02). Después, una tanda de problemas medios de foco, anuncios a lectores de pantalla, acciones destructivas sin deshacer y errores del servidor mostrados en inglés.
- Recomendación de arquitectura: no migrar de framework. Seguir con TypeScript vanilla y MPA, estandarizar el kit del editor (signals, `h`, `reconcile`, `field`, `announce`) como base de todas las páginas, unificar la persistencia sobre una sola cola persistida, y apoyarse en la plataforma (View Transitions entre documentos, Speculation Rules, Popover, `:user-invalid`, `CloseWatcher`) en vez de un router SPA.
- Conteo: 46 hallazgos (Crítico 0, Alto 2, Medio 17, Bajo 22, Info 5).

## Hallazgos

### Crítico

Sin hallazgos críticos en este alcance.

### Alto

#### FP-01. Las ediciones del editor hechas sin conexión viven solo en memoria y se pierden al cerrar o recargar la pestaña; la página de viaje usa otra cola, persistida

**Dónde:** `frontend/src/pages/trip-edit/saveQueue.ts:1-264` (cola en memoria, reintentos 1,5/4/10 s, línea 108), `frontend/src/pages/trip-edit/store.ts:406, 569, 630` (creates encolados), `frontend/src/pages/tripDetail.ts:1773` (la página de viaje monta `modules/changeQueue`, persistida), `frontend/src/pages/trip-edit/views/budgetView.ts:124-143, 384, 430` (presupuesto: llamadas directas, sin cola ni offline).

**Por qué importa:** la app vende uso en viaje (flags `offlineTripFlag`, `changeQueueFlag`, caché del viaje en IndexedDB). En la página de viaje, lo que el usuario agrega sin señal queda en una cola persistida y se manda al volver la conexión. En el editor, en cambio, `SaveQueue` solo existe en memoria: el estado "sin conexión, se guardará" es honesto mientras la pestaña viva, pero si el sistema operativo mata la pestaña (muy común en móviles en segundo plano), el usuario recarga o cierra, las ediciones desaparecen sin aviso. `draft.ts` guarda en `sessionStorage` solo el borrador de un alta, no la cola. Además el presupuesto ni siquiera es optimista: sin red, cada alta o baja falla. Para el usuario hay tres comportamientos distintos según en qué pantalla tocó, y el peor es silencioso.

**Cómo arreglarlo:** una sola cola persistida (la de `modules/changeQueue`, que ya tiene IndexedDB e `Idempotency-Key`) como transporte del editor. `SaveQueue` puede quedar como orquestador de estados y coalescencia, pero cada operación se escribe primero en el outbox persistido:

```ts
// saveQueue.ts (esquema)
async enqueue(op: QueuedOp): Promise<void> {
  const entry = { id: crypto.randomUUID(), tripId, kind: op.kind, payload: op.body, ifMatch: op.version };
  await outbox.put(entry);            // IndexedDB, misma store que changeQueue
  this.ops.push({ ...op, entryId: entry.id });
  this.pump();
}
private async onSent(op: QueuedOp) { await outbox.delete(op.entryId); }
// Al montar el editor: rehidratar desde outbox.list(tripId) y mostrar "N cambios pendientes de este dispositivo".
```

Mientras tanto, como parche barato: `beforeunload` (y `pagehide` con `persisted === false`) que advierta si `queue.pending > 0`, y un aviso visible "estos cambios se pierden si cerrás la pestaña" cuando la cola está en estado `offline`. Para el presupuesto, pasar sus altas/bajas por el mismo store optimista.

**Esfuerzo:** L.

#### FP-02. El planner IA relanza errores no previstos desde funciones llamadas con `void`: rechazo sin manejar y la interfaz queda en "trabajando" o con "Siguiente" deshabilitado para siempre

**Dónde:** `frontend/src/pages/aiPlanner.ts:798` y `:1219` (`if (!(err instanceof AiProviderError && err.kind === 'aborted')) throw err;`), llamadores `:1146`, `:1210` (`void suggestHotels(run)`), `:1439`, `:1652`, `:1658`, `:1726` (`void generate(...)`).

**Por qué importa:** el catch solo trata el caso "abortado" y relanza todo lo demás: un `TypeError` en el parseo de la respuesta, un error de `fetch` no envuelto, un fallo de render. Como todos los llamadores hacen `void promesa`, el error termina como `unhandledrejection` y no se ejecuta ningún camino de recuperación: la etapa "trabajando" queda con su spinner, y en hoteles `v.loading` sigue en `true` y `#ai-cities-next` deshabilitado. El usuario ya pagó tokens a su proveedor (BYOK), el flujo vive solo en memoria (ver FP-09) y la única salida es recargar y perder todo. Es el flujo más caro de la app y el que más depende de respuestas no deterministas.

**Cómo arreglarlo:** tratar cualquier error no-abort como falla visible de la etapa, con reintento, y registrar el detalle en el diagnóstico copiable que ya existe:

```ts
} catch (err) {
  if (!runIsLive(run)) return;
  if (err instanceof AiProviderError && err.kind === 'aborted') {
    notice = `${t('ai.working.questionsSkipped')} `;
  } else {
    recordDiagnostic(run, err);              // ya hay diagnóstico copiable
    showStageFailure(run, 'questions', () => void generate({ reuseQuestions: true }));
    return;
  }
}
```

Y en `suggestHotels`, el `finally` tiene que dejar `v.loading = false` y volver a habilitar la navegación con `renderHotelFailure(...)` también para errores desconocidos. Agregar un test por etapa que inyecte un `fetchImpl` que lance `TypeError` y verifique que aparece el botón Reintentar.

**Esfuerzo:** S.

### Medio

#### FP-03. Los altas del editor se reintentan sin `Idempotency-Key`: un timeout con respuesta perdida duplica destinos, días o actividades

**Dónde:** `frontend/src/pages/trip-edit/saveQueue.ts:63-80` (`classifyError`: sin status, 408, 425, 429 y 5xx son `transient` y se reintentan), `frontend/src/pages/trip-edit/store.ts:406, 569, 630` (`createDestination`, `createDay`, `createActivity`), contraste con `frontend/src/modules/changeQueue/send.ts:43` (`idempotencyKey: entry.id`) y `frontend/src/api/client.ts:63-74`.

**Por qué importa:** si el POST llega al servidor pero la respuesta se pierde (red móvil, proxy que corta, 502 de un balanceador después de commitear), la cola lo reintenta y el servidor crea un segundo registro. El usuario ve dos "Templo Kiyomizu" y no entiende por qué. La infraestructura ya existe y la usa la página de viaje; el editor no la aprovecha.

**Cómo arreglarlo:** generar la clave al encolar (no al enviar) y mandarla en cada intento:

```ts
// store.ts, al crear la op
const key = crypto.randomUUID();
queue.push({ kind: 'create-activity', run: () => this.api.createActivity(trip, dest, day, body, { idempotencyKey: key }) });
```

Verificar que los endpoints de destino/día/actividad honren la cabecera en el backend (fuera de mi alcance).

**Esfuerzo:** S (frontend) + lo que falte en backend.

#### FP-04. Si el editor no puede cargar el viaje, cualquier error termina en un toast y redirección al dashboard a los 1,5 s

**Dónde:** `frontend/src/pages/trip-edit.ts:172-189` (`loadEditor`).

**Por qué importa:** sin conexión, 404, 403, 500 o token vencido se tratan igual: se borra el shell que se había pintado desde la caché local y se expulsa al usuario. Offline es el caso más llamativo: la página de viaje sí funciona sin red con la caché, pero el editor descarta esa misma copia. El toast dura menos de lo que lleva leerlo y la redirección rompe el botón atrás (la entrada del editor queda en el historial y al volver se repite).

**Cómo arreglarlo:** distinguir casos y dejar al usuario en la página con un estado de error accionable:

```ts
} catch (err) {
  settled = true;
  const status = (err as { status?: number }).status;
  if (status === 404 || status === 403) return showEditorGone(status);         // mensaje + link al dashboard
  if (!navigator.onLine || status === undefined) return showEditorOffline({    // "Sin conexión" + Reintentar
    cached: Boolean(cachedTrip), onRetry: () => loadEditor(tripId, backToDashboard),
    onOpenReadOnly: () => location.assign(`trip.html?tripId=${encodeURIComponent(tripId)}`),
  });
  showEditorError({ onRetry: () => loadEditor(tripId, backToDashboard) });
}
```

**Esfuerzo:** M.

#### FP-05. Después de cada envío de la cola offline, la página de viaje se re-renderiza entera y reconstruye el mapa

**Dónde:** `frontend/src/pages/tripDetail.ts:1749-1764` (`refreshAfterSync` llama a `onLoaded(fresh)`, `mountSavePanel`, `mountDocs`), disparado desde `:1773` (`onSent`).

**Por qué importa:** cuando vuelve la señal y la cola manda, por ejemplo, tres cambios, el usuario que está leyendo el día 4 o mirando el mapa con zoom ve la página redibujarse: pierde scroll, foco, zoom/paneo del mapa y el filtro de día puede re-sincronizarse. Se repite por cada `onSent`. En móvil también cuesta batería y datos (se baja el viaje entero cada vez).

**Cómo arreglarlo:** coalescer (un refresh cuando la cola queda vacía, no por cada envío) y aplicar diffs: el renderer de paradas ya es determinista por `id`, así que se puede reusar `reconcile` para la lista y el diff de marcadores de `previewMap.ts` (WP-14) para el mapa. Mínimo inmediato: guardar y restaurar `scrollY`, el elemento enfocado (`data-id`) y `map.getCenter()/getZoom()` alrededor de `onLoaded`.

**Esfuerzo:** M.

#### FP-06. El filtro por día de la página de viaje solo funciona cuando terminó de cargar Leaflet

**Dónde:** `frontend/src/pages/tripDetail.ts:877-884` (`replayAfterLoad`), `:1034` (`setupDayFilter`).

**Por qué importa:** el filtro por día es una función de lista (mostrar el itinerario de un día), pero está acoplado al chunk del mapa. Con red lenta, el chunk de Leaflet bloqueado o el mapa que falla, los botones de día no filtran o filtran tarde, sin indicación. Es el caso típico de "uso en viaje con 3G".

**Cómo arreglarlo:** separar el estado del filtro (un signal `selectedDay`) de sus consumidores: la lista se filtra de inmediato con CSS (`[data-day]:not([data-day="3"]) { display:none }` sobre un atributo en el contenedor) y el mapa se suscribe cuando existe. `aria-pressed` y el anuncio no deberían esperar al mapa.

**Esfuerzo:** S.

#### FP-07. Verificación por código (OTP) en el dashboard: el botón "Reenviar" nunca se cablea, los errores se tragan y el 429 no tiene cuenta regresiva

**Dónde:** `frontend/src/pages/dashboard.ts:785-790` (se crea `#otp-resend-btn` deshabilitado y sin listener), `:855-882` (`handleSendOtp`: `catch {}` vacío, rama 429 escribe "reenviar en N s" una vez y no lo actualiza, cualquier otro status no hace nada), `:860` y `:901` (`fetch` crudo en lugar del cliente `api`).

**Por qué importa:** si el mail no llega, el usuario no tiene forma de pedir otro código desde el diálogo: el botón existe, se ve, está deshabilitado para siempre. Si el pedido falla (red, 500, 400), no pasa nada visible: el botón vuelve a habilitarse y el usuario no sabe si se mandó. Usar `fetch` directo saltea el manejo común de errores, el refresh de token y la telemetría del cliente.

**Cómo arreglarlo:**

```ts
resendBtn.addEventListener('click', () => { void handleSendOtp({ resend: true }); });

function startResendCountdown(seconds: number) {
  const until = Date.now() + seconds * 1000;
  const tick = () => {
    const left = Math.ceil((until - Date.now()) / 1000);
    resendBtn.disabled = left > 0;
    resendBtn.textContent = left > 0 ? t('otp.resendIn', { s: left }) : t('otp.resend');
    if (left > 0) setTimeout(tick, 1000);
  };
  tick();
}
// handleSendOtp: 201 -> openOtpModal(); startResendCountdown(60)
//                429 -> startResendCountdown(body.retryAfter)
//                otro / catch -> showOtpError(t('otp.sendFailed')) con role="alert"
```

Y pasar ambos pedidos por `api` (`request('/auth/otp-request', { method: 'POST', auth: true })`). El texto de la cuenta regresiva no debe estar en una región viva (se anunciaría cada segundo).

**Esfuerzo:** S.

#### FP-08. Recuperación de cuenta: los pasos no están en el historial y el botón de ingreso puede quedar deshabilitado para siempre

**Dónde:** `frontend/src/pages/recoverView.ts:98-103` (`void import('@/auth/keycloak').then(...)` sin `catch`), `:470-478` (`starting = true; btn.disabled = true; signIn(...)`), y la máquina de pasos del mismo archivo (cambios de paso sin `history.pushState`); el ticker de enfriamiento reescribe el texto cada segundo.

**Por qué importa:** si el chunk de Keycloak no carga (red, deploy nuevo que invalidó el hash), el botón queda deshabilitado y `starting` en `true`: no hay mensaje ni reintento. Además, el botón atrás del navegador (y el gesto de Android) saca al usuario de "Recuperar acceso" en vez de volver al paso anterior; si recarga, vuelve al primer paso, en algunos casos detrás de un enfriamiento que el servidor sigue aplicando. Es un flujo que se usa en un momento de estrés (perdí el acceso).

**Cómo arreglarlo:**

```ts
btn.addEventListener('click', () => {
  if (starting) return;
  starting = true; btn.disabled = true;
  import('@/auth/keycloak')
    .then((kc) => kc.login(kc.appPageUrl('dashboard.html'), { loginHint: email.trim() }))
    .catch(() => { starting = false; btn.disabled = false; showError(t('recover.loadFailed')); });
});
```

Para los pasos: `history.pushState({ step }, '', '#step-2')` al avanzar y `popstate` que vuelva al paso guardado (los datos que no sean secretos pueden ir en `sessionStorage`). El ticker: actualizar un elemento fuera de cualquier `aria-live` y anunciar solo el inicio y el fin del enfriamiento.

**Esfuerzo:** M.

#### FP-09. El flujo del planner IA (varios minutos, consumo pago) vive solo en memoria: atrás, recarga o un cierre de pestaña lo pierden

**Dónde:** `frontend/src/pages/aiPlanner.ts` (estado de módulo: `run`, etapas, respuestas, preview; sin `history` ni `sessionStorage`), apertura desde el dashboard.

**Por qué importa:** el flujo tiene preguntas, rutas, hoteles y una vista previa editable. En Android, el gesto atrás sale del dashboard (no cierra el planner ni vuelve una etapa). Una recarga accidental o la pestaña descartada en segundo plano tira el trabajo y el dinero gastado en tokens. Escape sí retrocede una etapa sin cerrar (buen diseño), pero el botón atrás del sistema no sigue esa misma lógica.

**Cómo arreglarlo:** persistir un snapshot serializable por etapa en `sessionStorage` (sin la clave del proveedor) y restaurarlo al abrir; integrar el atrás del sistema con `CloseWatcher` donde exista y con una entrada de historial por etapa como fallback:

```ts
const snap = () => sessionStorage.setItem('ai.run', JSON.stringify(toSnapshot(run)));   // al cerrar cada etapa
// al entrar a una etapa:
history.pushState({ ai: stage }, '');
addEventListener('popstate', (e) => { if (e.state?.ai) goToStage(e.state.ai); else confirmDiscardOrClose(); });
```

**Esfuerzo:** M.

#### FP-10. Acciones destructivas o con efecto inmediato sin confirmación ni deshacer, inconsistentes con el patrón del editor

**Dónde:** `frontend/src/pages/trip-edit/views/collaboratorsPanel.ts:130-137` (quitar colaborador: llamada directa), `frontend/src/pages/trip-edit/views/budgetView.ts:427-440` (borrar gasto) y `:384` (borrar tipo de cambio), `frontend/src/pages/trip-edit/ui/coverField.ts:296-325` (quitar foto de portada: `DELETE` inmediato), `frontend/src/pages/trip-edit/views/shareView.ts` (dejar de compartir sin confirmación), `frontend/src/pages/trip-edit/views/cityView.ts` (quitar hotel; a verificar si el store ofrece deshacer).

**Por qué importa:** el editor educó al usuario con "borrar y deshacer durante 8-10 s" para actividades y destinos. En estas pantallas el mismo gesto es irreversible: quitar a un colaborador le corta el acceso al instante (y para volver hay que reinvitarlo, con mail incluido), un gasto borrado no se recupera, y la foto de portada se borra del servidor. Un toque accidental en móvil, donde estos botones son links chicos, alcanza.

**Cómo arreglarlo:** reutilizar el patrón del store (borrado diferido con deshacer) para gastos y portada, y un confirm inline (como el de revocar link, que ya enfoca Cancelar primero) para quitar colaborador:

```ts
del.addEventListener('click', () => {
  const removed = expenses.find((e) => e.id === x.id)!;
  expenses = expenses.filter((e) => e.id !== x.id); renderAll();
  undoToast(tr('editor.budget.deleted', { name: x.description }), {
    onUndo: () => { expenses = insertBack(expenses, removed); renderAll(); },
    onCommit: () => api.deleteExpense(tripId, x.id).catch(() => { expenses = insertBack(expenses, removed); renderAll(); say(tr('editor.budget.deleteFailed')); }),
  });
});
```

**Esfuerzo:** M.

#### FP-11. El foco se pierde cuando una lista se reconstruye después de una acción

**Dónde:** `frontend/src/pages/sharedTrips.ts:338` y `:430` (aceptar/rechazar invitación quita la fila), `frontend/src/pages/dashboard.ts:451-490` (`refreshTrips` tras Duplicar/Compartir), `frontend/src/pages/trip-edit/views/collaboratorsPanel.ts:135` (`void load()` reconstruye la lista), `frontend/src/pages/trip-edit/views/budgetView.ts:436` (`renderAll()`).

**Por qué importa:** el botón que tenía el foco desaparece del DOM y el foco cae en `<body>`. Con teclado o lector de pantalla, el usuario vuelve al principio de la página y tiene que navegar de nuevo hasta donde estaba (WCAG 2.4.3 Orden del foco). El editor ya lo resuelve bien con `reconcile` por clave; estas pantallas no lo usan.

**Cómo arreglarlo:** una utilidad compartida que, antes de reconstruir, recuerde el `data-id` de la fila con foco y su índice, y después enfoque la misma fila, la siguiente, o el encabezado de la lista si quedó vacía:

```ts
export function keepFocus(list: HTMLElement, rebuild: () => void): void {
  const row = document.activeElement?.closest<HTMLElement>('[data-id]');
  const id = row?.dataset.id; const idx = row ? [...list.children].indexOf(row) : -1;
  rebuild();
  const same = id ? list.querySelector<HTMLElement>(`[data-id="${CSS.escape(id)}"] button, [data-id="${CSS.escape(id)}"]`) : null;
  const next = (same ?? list.children[Math.min(idx, list.children.length - 1)] as HTMLElement | undefined);
  (next ?? list.closest('section')?.querySelector<HTMLElement>('h2, h3'))?.focus();
}
```

Mejor a mediano plazo: migrar estas listas a `reconcile` (ver Propuestas).

**Esfuerzo:** S (utilidad) / M (migración).

#### FP-12. Mensajes de error de campo con `role="alert"` que se re-anuncian en cada tecla

**Dónde:** `frontend/src/pages/trip-edit/ui/fields.ts` (el `<p>` de error con `role="alert"`), mismo patrón en `frontend/src/pages/trip-edit/views/activityRow.ts` (`nameError`), `frontend/src/pages/trip-edit/views/routeView.ts` (`dateError`) y `frontend/src/pages/aiPlannerView.ts` (campo de fecha/ruta).

**Por qué importa:** con autosave por `input`, mientras el campo sea inválido cada pulsación reescribe el texto del alert y el lector de pantalla interrumpe al usuario con "El nombre es obligatorio" una y otra vez. `role="alert"` es asertivo: corta lo que se estaba leyendo. Es de las quejas más comunes de usuarios de lector de pantalla en formularios con validación en vivo.

**Cómo arreglarlo:** el error del campo va como texto estático referenciado por `aria-describedby` + `aria-invalid`, y se anuncia solo cuando cambia de estado (válido a inválido) o al salir del campo/enviar. Mostrar el error con `:user-invalid` (Baseline 2023) evita validar antes de que el usuario interactúe:

```ts
function setError(input: HTMLInputElement, p: HTMLElement, msg: string | null) {
  const was = input.getAttribute('aria-invalid') === 'true';
  input.setAttribute('aria-invalid', String(Boolean(msg)));
  p.textContent = msg ?? '';
  if (msg && !was) announce(msg);   // un solo anuncio por transición, cortés
}
```

**Esfuerzo:** S.

#### FP-13. Modo solo lectura: `lockControls` pisa `aria-describedby`, usa `disabled` (los campos dejan de ser enfocables) y reprocesa todo el árbol en cada mutación

**Dónde:** `frontend/src/pages/trip-edit/ui/readOnly.ts:42-49` y el `MutationObserver` con `subtree` del mismo archivo.

**Por qué importa:** (1) `el.setAttribute('aria-describedby', noteId)` borra los ids de ayuda y error que el campo ya tenía, así que un Viewer pierde la descripción del campo. (2) Un `<input disabled>` no recibe foco: con teclado o lector, el Viewer no puede recorrer ni seleccionar/copiar el valor (dirección del hotel, número de reserva), justo lo que un colaborador de solo lectura quiere hacer. (3) El observer re-consulta todos los controles del host en cada mutación de cualquier descendiente: en vistas con muchas filas y re-renders parciales es trabajo cuadrático.

**Cómo arreglarlo:**

```ts
const ids = new Set((el.getAttribute('aria-describedby') ?? '').split(/\s+/).filter(Boolean));
ids.add(noteId);
el.setAttribute('aria-describedby', [...ids].join(' '));
if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) el.readOnly = true;   // enfocable y copiable
else (el as HTMLSelectElement | HTMLButtonElement).disabled = true;
```

Y en el observer, procesar solo `record.addedNodes` (y sus descendientes) en vez del host completo.

**Esfuerzo:** S.

#### FP-14. Perfil: las llamadas a la API de cuenta de Keycloak usan `keycloak.token` sin refrescarlo

**Dónde:** `frontend/src/pages/profile.ts:95-110` (`fetchPasskeys`), mismo patrón en las demás llamadas a `/account` del archivo; `:71-82` (`showStatus` con timers superpuestos y sin `role`), `showLastingStatus` con `role="alert"` permanente.

**Por qué importa:** si el usuario dejó la pestaña de perfil abierta más que la vida del access token, "Mis passkeys" falla con 401 y se muestra como error genérico, aunque la sesión siga viva (el refresh token es válido). En el resto de la app el cliente `api` hace `updateToken` antes de cada pedido; acá no. Además, dos `showStatus` seguidos dejan corriendo el timer del primero, que oculta el segundo antes de tiempo, y el mensaje no se anuncia por no tener `role="status"`.

**Cómo arreglarlo:**

```ts
async function accountFetch(path: string, init: RequestInit = {}) {
  await keycloak.updateToken(30);
  return fetch(`${KEYCLOAK_URL}/realms/${KEYCLOAK_REALM}/account${path}`, {
    ...init, credentials: 'include',
    headers: { ...init.headers, Authorization: `Bearer ${keycloak.token}`, Accept: 'application/json' },
  });
}
let statusTimer: number | undefined;
function showStatus(msg: string) { clearTimeout(statusTimer); el.setAttribute('role', 'status'); el.textContent = msg; statusTimer = window.setTimeout(hide, 5000); }
```

**Esfuerzo:** S.

#### FP-15. Errores del servidor que llegan al usuario en inglés en cualquier idioma, y validación que depende del texto en inglés de zod

**Dónde:** `frontend/src/pages/trip-edit/model.ts:501-523` (`mapServerIssues` interpreta los mensajes de zod por su texto), `frontend/src/pages/trip-edit/formHelpers.ts` (`saveErrorMessage` usa el texto del servidor solo en `en`), `frontend/src/pages/aiPlanner.ts:185-195` (`describeSaveError` muestra `issue.message` del servidor en cualquier idioma), `frontend/src/pages/trip-edit/views/budgetView.ts` (`serverMessage`).

**Por qué importa:** (1) Un usuario en español recibe "String must contain at least 1 character(s)" al guardar el borrador del planner. (2) Mapear errores a campos parseando el texto de zod se rompe en silencio con cualquier actualización de zod (zod 4 cambió los mensajes por defecto) o si el backend personaliza un mensaje; el error termina como genérico y sin campo.

**Cómo arreglarlo:** que el backend devuelva `issues: [{ path, code, params }]` (zod ya expone `code`, `minimum`, `maximum`, etc.) y que el frontend traduzca por `code`:

```ts
const MSG: Record<string, (p: Issue) => string> = {
  too_small: (p) => t('validation.tooSmall', { min: p.minimum }),
  invalid_date: () => t('validation.date'),
};
const text = MSG[issue.code]?.(issue) ?? t('validation.generic');
```

Unificar `describeSaveError`, `saveErrorMessage` y `serverMessage` en un solo helper.

**Esfuerzo:** M (contrato frontend-backend).

#### FP-16. "Hoy" calculado en UTC en el planner IA: de noche en zonas UTC-x la fecha mínima es mañana

**Dónde:** `frontend/src/pages/aiPlanner.ts:201-202` (`new Date().toISOString().slice(0, 10)`), usado en `:212` y `:271` (`min` del `<input type="date">`).

**Por qué importa:** en Buenos Aires (UTC-3), desde las 21:00 `todayIso()` devuelve el día siguiente: el usuario no puede elegir hoy como inicio y la duración por defecto se corre un día. En zonas UTC+x pasa lo inverso de madrugada. El resto de la app usa fechas locales; esto es una inconsistencia puntual.

**Cómo arreglarlo:**

```ts
function todayIso(): string {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}
```

(o reutilizar el helper de fecha local que ya usa el dashboard). Test con `vi.setSystemTime` y `TZ=America/Argentina/Buenos_Aires`.

**Esfuerzo:** S.

#### FP-17. Selects que disparan una acción remota en `change`: con teclado se dispara una llamada por cada flecha

**Dónde:** `frontend/src/pages/trip-edit/views/collaboratorsPanel.ts:120-128` (rol del colaborador), `frontend/src/pages/trip-edit/views/budgetView.ts:124-143` (moneda base, recalcula todo), `frontend/src/pages/trip-edit/views/activityRow.ts` (`data-role="move-day"`: mueve la actividad al instante).

**Por qué importa:** en Chrome y Firefox sobre Windows (y en algunos lectores de pantalla), recorrer un `<select>` cerrado con flechas dispara `change` en cada opción. Cambiar el rol de "Viewer" a "Owner-like" pasando por el intermedio hace dos `setRole` y manda notificaciones intermedias; "mover al día" hace saltar la actividad por cada día que el usuario recorre. Durante la llamada el select se deshabilita, lo que además saca el foco.

**Cómo arreglarlo:** para acciones con efecto en otras personas (rol), un botón "Aplicar" o confirmación inline; para mover de día, un menú de botones (ya existe el menú de la fila) en lugar de un select; para la moneda base, aplicar en `change` pero con un debounce de 500 ms y sin deshabilitar el control (cancelar el pedido anterior con `AbortController`).

**Esfuerzo:** S-M.

#### FP-18. El service worker se registra sin ningún flujo de actualización

**Dónde:** `frontend/src/main.ts` (registro del SW solo en `PROD`, sin manejo de `updatefound`/`controllerchange`).

**Por qué importa:** con un SW que cachea el shell, después de un deploy el usuario sigue con la versión vieja hasta cerrar todas las pestañas. Si el deploy cambió un contrato de API o el hash de un chunk diferido, la versión vieja pide chunks que ya no existen (falla la carga del mapa, de las hojas, de Keycloak; ver FP-08) o habla un contrato viejo. Como la app es MPA, cada navegación sigue sirviéndose desde la versión vieja.

**Cómo arreglarlo:** el patrón estándar: detectar el SW en `waiting`, mostrar "Hay una versión nueva. Actualizar" (role=status, no modal) y al aceptar mandar `SKIP_WAITING` y recargar en `controllerchange`; si hay cambios pendientes en una cola, posponer la recarga hasta vaciarla. Complementario: `vite:preloadError` para recargar una vez cuando falla un import dinámico por hash viejo.

```ts
window.addEventListener('vite:preloadError', (e) => {
  if (!sessionStorage.getItem('reloaded-for-chunk')) { sessionStorage.setItem('reloaded-for-chunk', '1'); e.preventDefault(); location.reload(); }
});
```

**Esfuerzo:** S-M.

#### FP-19. Un 409 de conflicto descarta el cambio del usuario y solo ofrece recargar

**Dónde:** `frontend/src/pages/trip-edit/saveQueue.ts:73-75` (`409 stale_trip`/`428` y `409` son `permanent`), banner de recarga en el editor.

**Por qué importa:** con colaboradores (`collabVisibleFlag`), dos personas editando el mismo viaje es el caso esperado, no la excepción. Hoy quien pierde la carrera pierde su edición: el banner pide recargar y lo que tipeó se descarta. Para un campo de notas largo es frustrante.

**Cómo arreglarlo:** antes de descartar, bajar la versión del servidor y, para cambios a campos distintos, re-aplicar el parche local sobre la versión nueva (merge a nivel de campo, que el modelo ya permite porque los PATCH son por campo). Si el mismo campo cambió en ambos lados, mostrar las dos versiones ("Tu versión / La de Ana") y dejar elegir. A largo plazo, ver "local-first" en Innovación.

**Esfuerzo:** M-L.

### Bajo

#### FP-20. "Copiar enlace" agrega un listener nuevo cada vez que el viaje se recarga

**Dónde:** `frontend/src/pages/tripDetail.ts:1593` (`onLoaded` llama a `wireOwnerControls`), `:1695-1705` (`copyLinkBtn.addEventListener('click', ...)` sin guarda).

**Por qué importa:** `onLoaded` corre en la carga inicial, en cada `refreshAfterSync` (FP-05) y al volver de otras acciones; tras N recargas, un clic copia N veces y arma N timers que restauran el texto del botón en momentos distintos (parpadeo del rótulo). Es una fuga de listeners que crece con el uso offline.

**Cómo arreglarlo:** `copyLinkBtn.onclick = ...` (reemplaza), o una guarda `if (!copyLinkBtn.dataset.wired)`, o mejor, cablear una sola vez en el arranque y leer `tr.public_slug` del estado actual en el handler.

**Esfuerzo:** S.

#### FP-21. Si falla el cambio de "avisos por mail" de invitaciones se muestra el mensaje de "bloquear todas"

**Dónde:** `frontend/src/pages/sharedTrips.ts:400` (`say(t('sharedWithMe.blockAllFailed'))` dentro de `onEmails`).

**Por qué importa:** bug de texto: el usuario cambia la preferencia de mails, falla, y escucha/lee que falló bloquear todas las invitaciones, una opción que no tocó.

**Cómo arreglarlo:** clave propia `sharedWithMe.emailsFailed` en los diccionarios y usarla en la línea 400.

**Esfuerzo:** S.

#### FP-22. Cuatro implementaciones de anunciador y varios anuncios dobles

**Dónde:** `frontend/src/pages/trip-edit/ui/h.ts` (`announce`), `utils` (`announceToScreenReader`), regiones `trips-status` y `shared-status` del dashboard; anuncios dobles en `frontend/src/pages/sharedTrips.ts:247-250` (`say()` + `announce`), `frontend/src/pages/trip-edit/views/dayHints.ts` (región con `aria-live="polite"` + `announce()`), `frontend/src/pages/transferDialog.ts` (`role="alert"` + `aria-live="assertive"` redundantes), `frontend/src/pages/trip-edit/ui/placeBox.ts` (el estado "Buscando..." cambia en cada tecla).

**Por qué importa:** el lector dice dos veces el mismo mensaje, o lee la región completa cuando se reemplazan sus hijos, o habla en cada pulsación mientras se busca. Cuatro implementaciones con detalles distintos (limpiar antes de escribir, cola, tiempo) hacen que el comportamiento varíe por pantalla.

**Cómo arreglarlo:** un único `announce(msg, { politeness })` con una región cortés y otra asertiva montadas una vez por documento, que limpie y escriba en el siguiente frame y de-duplique mensajes idénticos en menos de 1 s; quitar `aria-live` de las regiones visibles que además llaman a `announce`; en búsquedas, anunciar solo el resultado ("8 lugares") con debounce, no el "Buscando".

**Esfuerzo:** S.

#### FP-23. Dashboard: máquina de estados implícita en flags de módulo y repintado total de la lista cacheada

**Dónde:** `frontend/src/pages/dashboard.ts` (flags de módulo como `webauthnCapable`, `verifyingOtp`, estado de carga y sheet), `:381-416` (lista pintada desde caché y repintada entera cuando contesta el servidor).

**Por qué importa:** cuando el servidor contesta igual a la caché (caso más común) la lista se reconstruye igual: si el usuario ya estaba con el foco en una tarjeta o en su menú, lo pierde; en móvil se nota un parpadeo de imágenes de portada. Los flags dispersos hacen difícil razonar combinaciones (cargando + offline + OTP abierto).

**Cómo arreglarlo:** comparar por firma (`id:version` de cada viaje) antes de repintar y, si difiere, reconciliar por clave (el `reconcile` del editor sirve tal cual). Modelar el estado de la página como unión discriminada (`{ kind: 'loading' } | { kind: 'cached', trips } | { kind: 'fresh', trips } | { kind: 'error', cached? }`) en un solo signal.

**Esfuerzo:** M.

#### FP-24. Al navegar con atrás/adelante (popstate) no se mueve el foco ni se anuncia el cambio de vista

**Dónde:** `frontend/src/pages/tripDetail.ts:1889`, `frontend/src/pages/trip-edit/app.ts:225-234` (`onPopState`).

**Por qué importa:** en `go()` hacia adelante el editor mueve el foco al encabezado de la pantalla nueva, pero con el botón atrás no: el foco queda en un elemento que ya no existe y el lector no se entera del cambio de pantalla.

**Cómo arreglarlo:** reutilizar el mismo `focusScreenHeading()` en `onPopState` (con `preventScroll` si se restaura scroll) y anunciar el título de la pantalla.

**Esfuerzo:** S.

#### FP-25. Pestañas y chips de días con `role="tab"` incompletos

**Dónde:** `frontend/src/pages/trip-edit/views/cityView.ts` (chips de día con `role="tab"` sin `aria-controls` ni Inicio/Fin), `frontend/src/pages/trip-edit/app.ts` (tabs sin Inicio/Fin).

**Por qué importa:** el patrón ARIA de tabs promete navegación con flechas, Inicio y Fin y relación con el panel; un usuario de lector espera ese contrato. Si no se cumple entero, es mejor usar botones con `aria-pressed`/`aria-current`.

**Cómo arreglarlo:** agregar `aria-controls` al panel, Inicio/Fin y `tabindex` itinerante; o cambiar los chips de día a `<button aria-pressed>` dentro de un `role="group"` con etiqueta, que es lo que semánticamente son (filtros).

**Esfuerzo:** S.

#### FP-26. El menú "Más" de destinos no se cierra al hacer clic afuera ni al perder el foco

**Dónde:** `frontend/src/pages/trip-edit/views/routeView.ts` (menú de cada destino), comparado con el de `frontend/src/pages/trip-edit/views/activityRow.ts`, que sí lo hace.

**Por qué importa:** dos menús iguales que se comportan distinto; en el de destinos se pueden acumular varios abiertos y en móvil tapan contenido.

**Cómo arreglarlo:** extraer el menú a un componente único; idealmente sobre Popover API (`popover="auto"` cierra solo con clic afuera y Escape, y se cierra el anterior al abrir otro). Ver Innovación.

**Esfuerzo:** S.

#### FP-27. Los ítems de la leyenda del mapa de vista previa son `li` con `onclick`, no accesibles por teclado

**Dónde:** `frontend/src/pages/trip-edit/ui/previewCards.ts` (`updateLegendItem`, `el.onclick`).

**Por qué importa:** con mouse se puede enfocar un lugar en el mapa desde la leyenda; con teclado no (no es enfocable ni tiene rol). WCAG 2.1.1.

**Cómo arreglarlo:** envolver el contenido en `<button type="button">` dentro del `li`.

**Esfuerzo:** S.

#### FP-28. Textos en inglés fijos en código

**Dónde:** `frontend/src/pages/tripDetail.ts:857` (`aria-label` = `Map of ${stop.name}`), `frontend/src/pages/trip-edit/model.ts:603` (`'(return)'` en `routeStops`), `frontend/src/pages/aiPlanner.ts` (`adjustRoute`: nota por defecto "Please adjust the route to match my edits." que se manda al modelo, aceptable, pero también se muestra).

**Por qué importa:** usuarios en español escuchan "Map of Kioto" o ven "(return)" en la ruta.

**Cómo arreglarlo:** claves i18n (`tripPage.mapOf`, `route.return`); la nota al modelo puede seguir en inglés si no se muestra.

**Esfuerzo:** S.

#### FP-29. Notas truncadas con `substring(0, 50)` cortan emojis y caracteres compuestos; constantes duplicadas

**Dónde:** `frontend/src/pages/tripDetail.ts:282-286`, `frontend/src/pages/trip-edit/ui/previewCards.ts` (mismo `slice(0, 50)`), color `'#af52de'` repetido en `tripDetail.ts`, `previewCards.ts` y `previewMap.ts`.

**Por qué importa:** cortar en el medio de un par sustituto deja un carácter roto (rombo con signo de pregunta) en popups y tarjetas; los usuarios ponen emojis en notas de viaje. El color fijo no respeta el tema oscuro ni los tokens de diseño.

**Cómo arreglarlo:** `truncate(text, 50)` compartido con `Intl.Segmenter` (graphemes) y elipsis; el color a una variable CSS/token leído una vez.

```ts
const seg = new Intl.Segmenter(undefined, { granularity: 'grapheme' });
export const truncate = (s: string, n: number) => { const g = [...seg.segment(s)]; return g.length <= n ? s : g.slice(0, n).map((x) => x.segment).join('') + '…'; };
```

**Esfuerzo:** S.

#### FP-30. `addPlace` usa ids fijos

**Dónde:** `frontend/src/pages/trip-edit/addPlace.ts` (`'near-panel'`, `'added-change'`, `'paste-link'`, `'near-me'`).

**Por qué importa:** si el panel se monta dos veces (dos días, o hoja + inline), hay ids duplicados y `aria-controls`/`label for` apuntan al primero.

**Cómo arreglarlo:** `uid('near-panel')` de `ui/h.ts`, como el resto del editor.

**Esfuerzo:** S.

#### FP-31. Landing: atajo al dashboard que se cablea dos veces, destello del estado "conectado" y parallax por JavaScript

**Dónde:** `frontend/src/pages/landing.ts:23-46` y `:79-83` (`showDashboardShortcut` puede correr dos veces y suma listeners; se pinta el estado conectado y luego `location.replace`), `frontend/src/pages/landingHero.ts` (parallax con listeners de `scroll` y `resize`, `prefers-reduced-motion` leído una sola vez).

**Por qué importa:** doble listener inocuo pero sucio; el destello hace que el usuario vea un botón que no llega a tocar; el parallax por scroll en el hilo principal compite con el scroll en móviles de gama baja y no reacciona si el usuario cambia la preferencia de movimiento.

**Cómo arreglarlo:** guarda de idempotencia; redirigir antes de pintar si ya se sabe que hay sesión; reemplazar el parallax por una animación guiada por scroll en CSS (ver Innovación) con `@media (prefers-reduced-motion: no-preference)`.

**Esfuerzo:** S.

#### FP-32. Jerarquía de encabezados con saltos y texto redundante en esqueletos

**Dónde:** `frontend/src/pages/tripCards.ts` (tarjetas con `h3` directamente bajo el `h1` de la página), texto `sr-only` en los esqueletos además de `aria-busy`.

**Por qué importa:** la navegación por encabezados del lector salta un nivel; el lector lee "Cargando" por cada esqueleto.

**Cómo arreglarlo:** `h2` para "Tus viajes" y `h3` para tarjetas (o `h2` si no hay sección); un único "Cargando viajes" en la región con `aria-busy="true"` y esqueletos `aria-hidden="true"`.

**Esfuerzo:** S.

#### FP-33. Listeners y observers que no se atan al ciclo de vida

**Dónde:** `frontend/src/pages/trip-edit/ui/placeBox.ts` (`search.subscribe(render)` sin desuscribir; listener de `visualViewport.resize` que queda si se quita el box abierto), `frontend/src/pages/tripDetail.ts:1647-1670` (`wireMoreMenu`: `MutationObserver` nunca desconectado y guarda de módulo `moreWired`), varios `addEventListener` de `tripDetail.ts` fuera de `lifeOpt`.

**Por qué importa:** hoy, en MPA, la página muere con la navegación y el costo es bajo. Con el router de traspaso en el documento (`handoffFlag`) las páginas se desmontan y montan: `moreWired` queda en `true` a nivel de módulo y en un segundo montaje el menú "Más" no se cablea (a verificar con el flag encendido), y los observers viejos siguen vivos sobre nodos desprendidos.

**Cómo arreglarlo:** todo listener con `{ signal: life.signal }`, todo observer registrado en un `disposers[]` de la página, y nada de guardas a nivel de módulo; o mover el estado "ya cableado" al propio elemento (`bar.dataset.wired`).

**Esfuerzo:** S.

#### FP-34. `store.replaceTrip` no limpia el deshacer pendiente ni la cola; `swapStore` no descarta la cola vieja

**Dónde:** `frontend/src/pages/trip-edit/store.ts:914-921`, `frontend/src/pages/trip-edit/app.ts` (`swapStore`).

**Por qué importa:** tras recargar el viaje por un conflicto, un "Deshacer" que seguía en pantalla puede re-crear algo sobre la versión nueva, y la cola vieja puede seguir reintentando contra un store que ya no se muestra.

**Cómo arreglarlo:** en `replaceTrip`, cancelar `lastDelete` (commit o descarte explícito) y vaciar `home`; en `swapStore`, llamar `oldQueue.dispose()` (ya existe para el desmontaje).

**Esfuerzo:** S.

#### FP-35. Portada: el slider de posición re-codifica y sube la imagen en cada cambio

**Dónde:** `frontend/src/pages/trip-edit/ui/coverField.ts` (listener `change` del control de posición).

**Por qué importa:** con teclado, cada flecha es un `change` y una subida; en móvil con datos medidos son varias imágenes por ajuste.

**Cómo arreglarlo:** previsualizar localmente con `object-position` en `input` y subir una vez, con debounce de 800 ms o al confirmar.

**Esfuerzo:** S.

#### FP-36. El selector de países deshabilita el input al llegar al máximo y el foco puede caer en `body`

**Dónde:** `frontend/src/pages/trip-edit/ui/countryPicker.ts`.

**Por qué importa:** al elegir el último país permitido, el campo con foco se deshabilita y el foco se pierde (WCAG 2.4.3).

**Cómo arreglarlo:** `aria-disabled="true"` + `readonly` con un mensaje "Llegaste al máximo", o mover el foco a la lista de chips elegidos.

**Esfuerzo:** S.

#### FP-37. La hora de "Guardado a las..." usa el locale del navegador y no el de la app

**Dónde:** `frontend/src/pages/trip-edit/status.ts:284` (`toLocaleTimeString(undefined, ...)`).

**Por qué importa:** con la app en español y el navegador en inglés se mezcla "Guardado a las 9:41 PM".

**Cómo arreglarlo:** `toLocaleTimeString(dateLocale(), ...)` como el resto.

**Esfuerzo:** S.

#### FP-38. Ids de viaje sin codificar al armar URLs

**Dónde:** `frontend/src/pages/dashboard.ts:661` (`` `trip-edit.html?tripId=${newTrip.id}` ``) y otros armados similares.

**Por qué importa:** hoy los ids son UUID y no rompe; es una invariante implícita. `encodeURIComponent` o `URLSearchParams` lo hace robusto.

**Cómo arreglarlo:** `` `trip-edit.html?${new URLSearchParams({ tripId: newTrip.id })}` ``.

**Esfuerzo:** S.

#### FP-39. El widget de "próximo viaje" muestra "0 días" cuando no puede calcular la diferencia

**Dónde:** `frontend/src/pages/dashboard.ts:127-129` (`daysBetween(...) ?? 0`).

**Por qué importa:** con una fecha inválida o faltante se informa algo falso ("faltan 0 días"); mejor ocultar la cuenta.

**Cómo arreglarlo:** `if (daysUntil === null) countdown.hidden = true;`.

**Esfuerzo:** S.

#### FP-40. Filas de actividad con propiedades "expando" en el DOM y un elemento de medición agregado en cada apertura de menú

**Dónde:** `frontend/src/pages/trip-edit/views/activityRow.ts` (`__sync`, `__dispose`, `__sig` sobre el nodo; `bottomInset()` que anexa un nodo de prueba en cada apertura).

**Por qué importa:** las expandos esquivan el sistema de tipos y dificultan migrar a cualquier abstracción; el nodo de medición repetido genera layout extra (y si no se quita siempre, acumula).

**Cómo arreglarlo:** un `WeakMap<HTMLElement, RowCtl>` para el controlador de cada fila; medir con `visualViewport` o con `env(safe-area-inset-bottom)` vía CSS una sola vez.

**Esfuerzo:** S.

#### FP-41. La marca "ya intenté iniciar sesión desde el editor" nunca se borra

**Dónde:** `frontend/src/pages/trip-edit.ts:124-132` (`EDITOR_LOGIN_ATTEMPT_KEY` en `sessionStorage`).

**Por qué importa:** la marca evita un bucle de redirecciones, pero queda puesta toda la sesión de la pestaña. Si el usuario entró una vez por el editor y más tarde (misma pestaña) la sesión expira, abrir el editor lo manda al dashboard en silencio en lugar de pedirle iniciar sesión.

**Cómo arreglarlo:** borrar la clave cuando el editor arranca autenticado (`openEditor`), o guardar un timestamp y considerarla vencida a los 2 minutos.

**Esfuerzo:** S.

### Info

#### FP-42. `signals.ts` no tiene propiedad de efectos anidados ni orden sin glitches

**Dónde:** `frontend/src/pages/trip-edit/signals.ts`.

**Por qué importa:** hoy funciona porque cada fila dispone su efecto vía el hook de `reconcile`. Pero un `effect` creado dentro de otro no se limpia al re-ejecutarse el padre, los `computed` no se liberan, y en un diamante (A -> B, A -> C, B+C -> D) D puede correr con un valor intermedio. Son las fallas típicas de una librería de signals casera cuando crece.

**Cómo arreglarlo:** agregar `root()`/`onCleanup()` con un owner actual, o reemplazar el archivo por `@preact/signals-core` o `alien-signals` (misma forma `signal/computed/effect/batch`, probadas y diminutas). Ver Propuestas.

**Esfuerzo:** S-M.

#### FP-43. `reconcile` mueve nodos con `insertBefore`, que hace perder el foco al elemento movido

**Dónde:** `frontend/src/pages/trip-edit/ui/reconcile.ts`.

**Por qué importa:** si se reordena una fila que contiene el foco (por ejemplo, un cambio remoto mientras se edita) el foco se va. `sortable.ts` lo compensa re-enfocando, pero otros caminos no.

**Cómo arreglarlo:** usar `Element.prototype.moveBefore` cuando exista (preserva foco, estado de iframes y animaciones; Chromium 133+) con fallback a `insertBefore` + restaurar foco. Ver Innovación.

**Esfuerzo:** S.

#### FP-44. Búsqueda de lugares: comentario que contradice el valor y caché FIFO

**Dónde:** `frontend/src/pages/trip-edit/placeSearch.ts` (cabecera dice 650 ms; `DEFAULT_DEBOUNCE_MS = 450` en la línea 73), `:251-257` (`get` no refresca la entrada, así que es FIFO y no LRU).

**Por qué importa:** documentación engañosa para el próximo cambio; con FIFO, las búsquedas más repetidas pueden expulsarse antes que una rara.

**Cómo arreglarlo:** corregir el comentario; en `get`, `map.delete(k); map.set(k, v)` para LRU.

**Esfuerzo:** S.

#### FP-45. Duplicación de piezas base entre páginas

**Dónde:** dos fábricas de DOM (`trip-edit/ui/h.ts` y `el()` en `aiPlannerView.ts`/`aiPlannerCards.ts`), dos `field()` (editor y planner), cuatro anunciadores (FP-22), tres modos de manejar errores de guardado (FP-15), umbrales de "carga lenta" distintos (`SLOW_TRIPS_MS` 8000 en dashboard vs 3000 en `tripDetail.ts`), comentario de cabecera de `main.ts` con el nombre viejo del proyecto y cuenta regresiva de la demo en `index.html` (2027-02-22) que no coincide con las fechas de las páginas de ciudad (2026).

**Por qué importa:** cada copia evoluciona por separado; los arreglos de accesibilidad (FP-12, FP-22) hay que hacerlos N veces.

**Cómo arreglarlo:** un paquete interno `src/ui/` con `h`, `field`, `announce`, `keepFocus`, `menu`, `confirmInline`, `undoToast` y umbrales compartidos, y migrar los usos por archivo con tests verdes en cada paso.

**Esfuerzo:** M.

#### FP-46. Imágenes de sugerencias desde URLs externas en la vista de ciudad

**Dónde:** `frontend/src/pages/trip-edit/views/cityView.ts` (sugerencias con imágenes de terceros).

**Por qué importa:** fuera del tema de proxies ya informado (M7), desde UX: sin `width/height` ni `loading="lazy"`/`decoding="async"` explícitos (a verificar en el CSS) pueden generar saltos de layout, y si el host cae se ve la imagen rota sin fallback.

**Cómo arreglarlo:** `width`/`height` o `aspect-ratio`, `loading="lazy"`, `decoding="async"`, `referrerpolicy="no-referrer"` y `onerror` que muestre un placeholder.

**Esfuerzo:** S.

## Lo que está bien

- **Seguridad del DOM consistente.** Todo el texto de usuario y de IA se escribe con `textContent` o con la fábrica `h()`; el único `innerHTML` con datos (popups del mapa en `tripDetail.ts:227-247`) pasa por `escapeHtml` y DOMPurify. El planner IA nunca inserta HTML del modelo.
- **Carga diferida bien hecha.** Leaflet, hojas, `addPlace`, `dayHints`, `reorderMode`, `mapSheet`, codificador de portada y planner IA son chunks aparte, cada uno con camino de fallo (la vista sigue usable si el chunk no llega).
- **Editor con estado optimista serio.** `EditorStore` aplica al instante, coalesce PATCH con debounce, manda `If-Match`, ofrece deshacer de 8-10 s para bajas, y `SaveQueue` expone estados honestos (guardando, sin conexión, error, sesión) con reintentos acotados. Los borradores de alta sobreviven en `sessionStorage` (`draft.ts`) y las altas pendientes reciben las ediciones hechas mientras se crean (`pendingCreate.ts`, `transitEditor.ts`).
- **Reconciliación por clave** (`ui/reconcile.ts`) con hook de `dispose` por fila: no hay re-render total en el editor, y cada fila limpia su efecto.
- **Protección contra respuestas viejas.** Épocas, `seq`, `AbortController` por búsqueda (`placeSearch.ts`), `loadSeq` en colaboradores, `runIsLive` en el planner, `stale(born)` en la página de viaje.
- **Accesibilidad pensada, no agregada.** Alternativas a arrastrar con botones y teclado (`sortable.ts`, WCAG 2.5.7), Inicio/Fin en el ordenamiento, `alertdialog` con foco inicial en Cancelar, temporizadores de deshacer que se pausan con foco o puntero (WCAG 2.2.1), gráficos de presupuesto con patrones y tabla alternativa (`budgetChart.ts`), checklist de contraseña con palabras y no solo color, combobox ARIA correcto en `countryPicker.ts` y `placeBox.ts`, `aria-current` en navegación, animaciones FLIP que respetan `prefers-reduced-motion`.
- **Detalles de producto finos.** Leer el portapapeles solo con gesto del usuario, explicar por qué se pide la ubicación antes de pedirla (`addPlace.ts`), mensaje anti-enumeración al invitar (`collaboratorsPanel.ts`), confirmación de revocar link con foco en Cancelar (`shareView.ts`), "ordenar por cercanía" como vista previa con deshacer (`dayHints.ts`), Escape en el planner que retrocede una etapa en vez de cerrar con trabajo en curso, diagnóstico copiable de fallos de IA.
- **Navegación del editor razonable.** `go()` usa `replaceState` para cambiar de día y `pushState` para cambiar de pantalla (`app.ts:190-212`): el atrás vuelve de pantalla, no de día. Enlaces profundos por hash.
- **bfcache cuidado.** Manejo de `pageshow` para repintar al volver desde la caché de ida y vuelta, en vez de bloquearla con `unload`.
- **Hoja de mapa no modal** (`ui/mapSheet.ts`) con posiciones en el historial, alternativa por botones al arrastre y `ResizeObserver`/`MutationObserver` desconectados al destruir.

## Propuestas de mejora y modernización

### Fichas por vista

**Landing (`index.html`, `landing.ts`, `landingHero.ts`).**
Propósito: presentar el producto, demo de ciudades, entrada a sesión. Acciones: iniciar sesión, ir al dashboard si hay sesión, navegar ciudades demo. Problemas: destello del estado conectado antes de redirigir, listener duplicado del atajo, parallax por JS (FP-31), cuenta regresiva de demo con fecha inconsistente (FP-45). Mejoras: redirección temprana (en el script inline del tema ya se puede leer la marca de sesión), animación guiada por scroll en CSS, Speculation Rules para precargar `dashboard.html` al pasar sobre "Entrar".

**Dashboard (`dashboard.html`, `dashboard.ts`, `tripCards.ts`, `sharedTrips.ts`, `transferDialog.ts`).**
Propósito: lista de viajes propios y compartidos, crear viaje, invitaciones, verificación de mail, entrada al planner IA. Acciones: crear (hoja con formulario), abrir, duplicar, compartir, aceptar/rechazar invitaciones, bloquear invitaciones, preferencias de mails, aceptar transferencia, verificar mail por código, abrir planner. Problemas: repintado total (FP-23), foco perdido tras acciones (FP-11), OTP sin reenviar ni errores (FP-07), mensaje de error equivocado (FP-21), anuncios dobles (FP-22), "0 días" (FP-39), salto de encabezados (FP-32). Mejoras: estado como unión discriminada, reconciliación por clave, menú de tarjeta con Popover API, transición de vista tarjeta -> encabezado del viaje (View Transitions entre documentos).

**Página de viaje (`trip.html`, `tripDetail.ts`).**
Propósito: ver el itinerario (dueño, colaborador, público), mapa, día de hoy, documentos, cola offline. Acciones: filtrar por día, ver en mapa, abrir en Maps, copiar link público, más opciones (calendario, exportar), ir al editor, agregar rápido sin conexión. Problemas: re-render total tras sync (FP-05), filtro atado a Leaflet (FP-06), listener duplicado de copiar (FP-20), popstate sin foco (FP-24), textos en inglés (FP-28), notas truncadas mal (FP-29), observers fuera de ciclo de vida (FP-33). Es el archivo más grande (1.986 líneas) y mezcla carga, render, mapa, filtros, hoy, offline y controles de dueño. Mejoras: separar en módulos `tripLoad`, `itineraryList` (reconcile), `mapController`, `dayFilter` (signal), `ownerControls`; contenedores con container queries para la tarjeta de parada.

**Editor: shell y navegación (`trip-edit.html`, `trip-edit.ts`, `trip-edit/app.ts`, `shell.ts`, `nav.ts`, `status.ts`).**
Propósito: montar el editor, autenticar, cargar el viaje, enrutar pantallas por hash, mostrar estado de guardado. Acciones: cambiar de pantalla (ruta, ciudad, viaje, presupuesto, compartir), volver, ver estado. Problemas: error de carga que expulsa (FP-04), marca de login eterna (FP-41), popstate sin foco (FP-24), tabs incompletas (FP-25), hora con locale del navegador (FP-37), cola en memoria (FP-01). Mejoras: estados de error/offline dentro del editor, abrir en solo lectura desde caché.

**Editor: ruta (`views/routeView.ts`, `views/transitZone.ts`, `transitEditor.ts`, `views/reorderMode.ts`).**
Propósito: armar destinos y traslados. Acciones: agregar, reordenar (arrastrar, teclado, modo ordenar), editar fechas, borrar con deshacer, editar traslados. Problemas: menú "Más" sin cierre externo (FP-26), error de fecha con `role="alert"` (FP-12). Mejoras: menú único sobre Popover + anchor positioning; `moveBefore` en el reordenamiento.

**Editor: ciudad y día (`views/cityView.ts`, `views/activityRow.ts`, `views/dayHints.ts`, `addPlace.ts`, `placeSearch.ts`, `ui/placeBox.ts`, `ui/mapSheet.ts`, `ui/previewMap.ts`, `ui/previewCards.ts`).**
Propósito: planificar cada día: actividades, hotel, sugerencias, mapa. Acciones: buscar y agregar lugares, pegar link, "cerca mío", mover de día, ordenar por cercanía, borrar con deshacer, ver mapa en hoja. Problemas: chips de día como tabs incompletas (FP-25), mover de día por `select` (FP-17), ids fijos (FP-30), leyenda no accesible por teclado (FP-27), expandos y nodo de medición (FP-40), suscripciones sin limpiar en `placeBox` (FP-33), anuncios de búsqueda verbosos (FP-22). Es la vista mejor resuelta de la app. Mejoras: container queries para que la fila cambie de una a dos columnas según el ancho de su panel (hoy depende del viewport y del modo hoja), Popover para el menú de fila.

**Editor: datos del viaje (`views/tripView.ts`, `ui/coverField.ts`, `ui/countryPicker.ts`, `ui/fields.ts`, `ui/readOnly.ts`, `model.ts`, `formHelpers.ts`).**
Propósito: nombre, fechas, países, portada, notas. Acciones: autosave por campo, elegir países, subir/tomar/quitar portada, ajustar posición. Problemas: `role="alert"` por tecla (FP-12), solo lectura que pisa descripciones y vuelve los campos no enfocables (FP-13), errores del servidor en inglés (FP-15), portada sin deshacer y subidas repetidas (FP-10, FP-35), foco perdido en el selector de países (FP-36).

**Editor: presupuesto (`views/budgetView.ts`, `ui/budgetChart.ts`).**
Propósito: gastos, monedas, tipos de cambio, resumen por categoría. Acciones: alta/edición/baja de gastos, moneda base, tipos de cambio, gráfico. Problemas: modelo pesimista sin offline (FP-01), borrados irreversibles (FP-10), foco perdido (FP-11), moneda base por `change` (FP-17), `renderAll` reconstruye dos selects de ~160 opciones y recalcula el resumen tres veces por cambio. Mejoras: pasar al store optimista, memoizar `summarize` con un `computed`, construir las opciones de moneda una vez y clonar.

**Editor: compartir y colaboradores (`views/shareView.ts`, `views/collaboratorsPanel.ts`, `sharePreview.ts`, `transferDialog.ts`).**
Propósito: link público, invitaciones, roles, transferencia de propiedad. Acciones: hacer público (inmediato, ver M6 del informe anterior), revocar con confirmación, invitar, cambiar rol, reenviar, quitar, ofrecer y retirar transferencia. Problemas: quitar colaborador inmediato y lista que se reconstruye (FP-10, FP-11), rol por `change` (FP-17), alert redundante en el diálogo (FP-22).

**Planner IA (`aiPlanner.ts`, `aiPlannerView.ts`, `aiPlannerStages.ts`, `aiPlannerCards.ts`, `aiPlannerTech.ts`, `types/aiDraft.ts`).**
Propósito: generar un viaje con el modelo del usuario (BYOK) en etapas: datos, preguntas, ruta, hoteles, vista previa, guardar. Acciones: elegir proveedor y modelo, responder preguntas, editar ruta, reintentar o saltear paradas, elegir hoteles, vista previa, guardar como viaje, copiar diagnóstico. Problemas: errores que traban la UI (FP-02), flujo solo en memoria y sin integración con atrás (FP-09), "hoy" en UTC (FP-16), errores de guardado en inglés (FP-15), quitar elementos de la vista previa sin deshacer, `el()`/`field()` duplicados (FP-45), estado singleton de módulo con `getElementById(...)!` por todas partes (1.752 líneas). Mejoras: máquina de estados explícita por etapa con snapshot serializable, streaming de la respuesta a tarjetas (UI generativa acotada, ver Innovación).

**Perfil (`profile.html`, `profile.ts`).**
Propósito: datos de cuenta, passkeys, contraseña, idioma, borrar cuenta. Problemas: token sin refrescar (FP-14), timers de estado superpuestos, `role="alert"` permanente, "Cambiar contraseña" ofrecido a usuarios que solo tienen passkey, fallback de realm fijo en el código. Mejoras: un `accountFetch` con refresh; ocultar o reetiquetar "Cambiar contraseña" como "Agregar contraseña" según las credenciales.

**Recuperar acceso (`recover.html`, `recover.ts`, `recoverView.ts`).**
Propósito: recuperar la cuenta por mail con enfriamiento. Problemas: pasos fuera del historial, botón trabado si falla el chunk, ticker que reescribe cada segundo (FP-08). Mejoras: pasos en el historial y snapshot en `sessionStorage`.

**Privacidad y cuenta borrada (`privacy.ts`, `accountDeleted.ts`).**
Páginas casi estáticas con navegación y tema; sin problemas relevantes. Son candidatas naturales a no cargar JavaScript más allá del tema y la barra.

**Páginas de ciudad de demo (`tokyo.html`, `kyoto.html`, etc.).**
Se montan con `main.ts` y los componentes globales; fuera de las inconsistencias de fechas (FP-45), no tienen lógica propia en el alcance.

### Arquitectura limpia propuesta (sin cambiar de stack)

1. **Un kit único `src/ui/`** a partir de lo que ya funciona en el editor: `signals` (o una librería equivalente, ver abajo), `h`, `reconcile` (con `moveBefore`), `field` (con `aria-invalid` + anuncio por transición), `announce` (una región por documento), `keepFocus`, `menu` (Popover), `confirmInline`, `undoToast`, `sheet`/`dialog`. Todo lo demás se migra a esto por archivo, con los tests existentes como red.
2. **Estado explícito por página.** Cada página expone un `state` como unión discriminada en un signal y un `view(state)` que solo pinta; los efectos remotos van en "acciones" que devuelven nuevos estados. Ejemplo para el dashboard: `loading | cached | fresh | error`; para el planner: `form | questions | route | hotels | preview | saving | failed(stage)`. Esto reemplaza los flags de módulo y hace testeable cada transición sin DOM.
3. **Componentes chicos.** Ningún archivo de vista por encima de ~400 líneas. `tripDetail.ts` se parte en carga, lista, mapa, filtro, hoy, controles de dueño; `aiPlanner.ts` en un orquestador de etapas y un archivo por etapa (la vista y las tarjetas ya están separadas, falta la lógica).
4. **Una sola capa de persistencia.** Un `TripRepository` con lectura desde caché + red (stale-while-revalidate) y escritura por un outbox persistido con `Idempotency-Key`, usado por editor, página de viaje y presupuesto (FP-01, FP-03, FP-05). El `EditorStore` queda como modelo optimista encima.
5. **Router: quedarse en MPA.** Cada página ya es un documento con su HTML; la experiencia de "app" se logra con View Transitions entre documentos y Speculation Rules (ver Innovación), sin la complejidad de un router SPA. El enrutado por hash interno del editor sigue siendo correcto. El router de traspaso en el documento (`handoffFlag`, apagado) se puede retirar si las transiciones entre documentos cubren el objetivo; si se mantiene, exige FP-33.
6. **Contratos con el backend.** Errores con `code` y `params` (FP-15), versión en cada respuesta, `Idempotency-Key` en todos los POST.

### Evaluación de frameworks

Contexto que pesa: ~19.400 líneas de páginas, ~12.900 tests unitarios verdes (cobertura FE 87%) que en su mayoría consultan el DOM real, varias funciones internas exportadas solo para tests (por ejemplo `handleVerifyOtp`), MPA con HTML por página y CSP por hash, componentes globales como custom elements, y una sola persona manteniendo.

| Opción | Pros | Contras | Costo de migración |
|---|---|---|---|
| **Vanilla TS + kit propio (actual, consolidado)** | Cero dependencias nuevas; los tests siguen igual; el editor ya demuestra que el kit alcanza; control total de accesibilidad; bundles mínimos | Mantener signals/reconcile propios; sin ecosistema de componentes; disciplina necesaria para no volver a `getElementById` sueltos | Bajo, incremental por archivo |
| **Lit** | Estándar de Web Components; plantillas con actualización parcial (resuelve re-renders totales); convive con el código actual y con `<travel-nav>`; se puede usar sin shadow DOM para el CSS global; ~5 KB | Otra forma de escribir vistas además de `h()`; los tests que esperan nodos sincrónicos tienen que esperar `updateComplete`; decoradores y propiedades reactivas suman conceptos | Medio, componente por componente |
| **Svelte 5 (runes) / SvelteKit** | Runes son signals con compilador: el modelo mental es el mismo que el del editor; muy poco código por vista; transiciones y accesibilidad con avisos en compilación; buen DX | Reescritura real de cada vista; los tests de DOM se rehacen con `@testing-library/svelte`; SvelteKit empuja a SSR/adapter y a otro esquema de rutas y CSP; dos sistemas durante años si se hace incremental | Alto |
| **SolidJS / SolidStart** | Reactividad fina idéntica en espíritu a `signals.ts`; rendimiento excelente; JSX familiar | Ecosistema más chico; SolidStart todavía se mueve; mismo costo de reescritura que Svelte; menor base de ayuda para una persona sola | Alto |
| **Preact + signals (o React) con Astro** | Astro encaja muy bien con un MPA: páginas estáticas sin JS e "islas" interactivas; Preact pesa poco; ecosistema enorme | Dos capas (Astro + framework de islas); la mayor parte del valor está en vistas muy interactivas detrás de login donde Astro aporta poco; migrar build, CSP por hash y SW; reescritura de vistas | Alto (vistas) + Medio (build) |
| **React con meta-framework (Next/Remix)** | Ecosistema máximo | Pensado para SSR con servidor propio; peso de runtime; el patrón de la app (backend separado, MPA, offline) no lo aprovecha | Muy alto |

**Recomendación:** seguir con TypeScript vanilla y consolidar el kit del editor como estándar de todas las páginas (Arquitectura, puntos 1 a 4). Es la opción con mejor relación costo/beneficio para una persona: conserva los 12.900 tests, ataca directamente las causas de los hallazgos (re-renders totales, foco, persistencia duplicada) y no agrega una segunda forma de pensar. Dos ajustes concretos:

- Reemplazar `signals.ts` por `@preact/signals-core` o `alien-signals` (misma API `signal/computed/effect/batch`, propiedad de efectos y orden sin glitches ya resueltos) en lugar de seguir endureciendo la versión casera (FP-42). Si el reemplazo no se quiere, agregar `root/onCleanup` al propio.
- Si en algún momento el kit se vuelve una carga, el paso natural es **Lit** sin shadow DOM, componente por componente, empezando por las listas que hoy se reconstruyen (dashboard, colaboradores, presupuesto). Svelte 5 solo se justifica para una reescritura grande y nueva (por ejemplo, un planner IA v2 completo), no como migración del resto. Astro no se recomienda: las páginas que se beneficiarían (privacidad, cuenta borrada, ciudades demo) son pocas y ya son casi estáticas.

Orden sugerido: (1) FP-02, FP-07, FP-08, FP-12, FP-16, FP-21 (rápidos y de alto impacto); (2) kit `src/ui/` y unificación de anunciadores; (3) outbox único (FP-01, FP-03); (4) partir `tripDetail.ts` y `aiPlanner.ts` con estado explícito; (5) experimentos de Innovación.

## Innovación

Cada idea apunta a una vista concreta. Los niveles de soporte son a diciembre de 2026 según lo que conozco; conviene confirmarlos en caniuse/MDN antes de depender de cada API sin fallback. Todas se proponen como mejora progresiva: sin soporte, la app sigue funcionando como hoy.

### 1. View Transitions entre documentos (MPA)

- **Idea:** que pasar de una tarjeta del dashboard a la página del viaje, o del viaje al editor, se sienta como una app: la portada de la tarjeta se expande al encabezado del viaje.
- **Base teórica:** CSS View Transitions Module Level 2 (`@view-transition { navigation: auto; }`, `view-transition-name`, eventos `pageswap`/`pagereveal`), soportado en Chromium desde 126 y en Safari desde 18.2. La continuidad visual reduce la carga cognitiva de cambio de contexto (principio de "object constancy").
- **Aplicación:** `dashboard.html` -> `trip.html` -> `trip-edit.html`. La app ya usa transiciones dentro del documento en reordenamiento y en el planner (`withStageTransition`); esto las extiende a la navegación sin router SPA.
- **Primer experimento:** agregar en el CSS común `@view-transition { navigation: auto; }` y, en `pageswap` del dashboard, poner `view-transition-name: trip-cover` solo a la portada de la tarjeta clickeada; en `trip.html` el mismo nombre en la portada del encabezado. Medir con `PerformanceObserver` que no empeore el LCP del viaje.
- **Riesgo:** bajo. Necesita `prefers-reduced-motion` y que el documento destino sea rápido (si tarda más de ~4 s la transición se cancela). En Firefox se navega como hoy.

### 2. Speculation Rules (prerender)

- **Idea:** que abrir un viaje desde el dashboard sea instantáneo.
- **Base teórica:** Speculation Rules API (WICG, Chromium 109+ para prefetch/prerender por documento, reglas por `href_matches` y `eagerness` desde 121). El prerender ejecuta la página en segundo plano y la activa al navegar.
- **Aplicación:** `<script type="speculationrules">` en `dashboard.html` con `{"prerender":[{"where":{"href_matches":"/trip.html*"},"eagerness":"moderate"}]}`; `moderate` dispara al hover de ~200 ms o al iniciar el toque.
- **Primer experimento:** agregar la regla (hash en la CSP como los demás scripts inline) y verificar que `tripDetail.ts` no haga escrituras ni analítica antes de `document.prerendering === false` (escuchar `prerenderingchange`). Comparar tiempos de navegación en Playwright con y sin regla.
- **Riesgo:** medio-bajo: consumo extra de datos en móvil (usar `moderate`, no `eager`), y la página prerenderizada no debe consumir el token de forma visible ni registrar visitas falsas.

### 3. Navigation API y CloseWatcher

- **Idea:** un solo lugar para interceptar navegaciones del editor y dar al botón atrás del sistema un comportamiento predecible en hojas, diálogos y el planner.
- **Base teórica:** Navigation API (WHATWG HTML; `navigation.addEventListener('navigate', e => e.intercept({ handler, focusReset: 'after-transition' }))`), disponible en Chromium y llegada a los demás motores entre fines de 2025 y 2026; trae manejo de foco y scroll integrado, que es justo lo que falta en FP-24. `CloseWatcher` (Chromium 120+) y `<dialog closedby="any">` unifican Escape y el atrás de Android para cerrar capas.
- **Aplicación:** router por hash del editor (`app.ts:190-234`), `mapSheet.ts` (hoy crea entradas de historial por posición), planner IA (FP-09), pasos de recuperación (FP-08).
- **Primer experimento:** en el planner, crear un `CloseWatcher` por etapa abierta: `onclose` retrocede una etapa (la misma lógica que Escape). Con detección de característica y el `pushState` actual como fallback.
- **Riesgo:** bajo con detección de característica; mantener dos caminos hasta que el soporte sea pleno.

### 4. Popover API + CSS anchor positioning para menús de fila

- **Idea:** reemplazar los menús caseros de actividad y destino (y el "Más" de la página de viaje) por popovers nativos anclados a su botón.
- **Base teórica:** Popover API (`popover`, `popovertarget`, Baseline 2024: cierre por clic afuera y Escape, capa superior sin z-index, un `auto` cierra al anterior) y CSS Anchor Positioning (`anchor-name`, `position-anchor`, `position-try-fallbacks: flip-block`), en Chromium 125+ y Safari 26.
- **Aplicación:** `activityRow.ts` (menú + cálculo manual de `bottomInset`, FP-40), `routeView.ts` (menú sin cierre externo, FP-26).
- **Primer experimento:** en `routeView.ts`, `<button popovertarget="m-{id}">` + `<div id="m-{id}" popover>`, con `position-area: block-end span-inline-end` y `position-try-fallbacks: flip-block`; mantener el posicionamiento JS actual como fallback con `@supports not (anchor-name: --a)`. Verificar foco: al abrir, mover el foco al primer ítem; al cerrar, devolverlo al botón (el navegador ya lo devuelve con `popovertarget`).
- **Riesgo:** bajo-medio: anchor positioning aún no está en todos los motores (Firefox lo está implementando); por eso el fallback.

### 5. Animaciones guiadas por scroll

- **Idea:** el parallax del hero y efectos de encabezado compacto sin JavaScript.
- **Base teórica:** CSS Scroll-driven Animations (`animation-timeline: scroll()` / `view()`), Chromium 115+ y Safari 26; corren en el compositor, sin listeners de scroll en el hilo principal.
- **Aplicación:** `landingHero.ts` (FP-31), encabezado de la página de viaje que se compacta al bajar.
- **Primer experimento:** `@supports (animation-timeline: scroll()) { @media (prefers-reduced-motion: no-preference) { .hero-bg { animation: parallax linear both; animation-timeline: scroll(root); } } }` y que `landingHero.ts` no se cargue si `CSS.supports('animation-timeline: scroll()')`.
- **Riesgo:** bajo; sin soporte, hero estático.

### 6. Container queries para filas y tarjetas

- **Idea:** que la fila de actividad y la tarjeta de viaje se adapten al ancho de su contenedor (panel lateral, hoja, columna) y no al del viewport.
- **Base teórica:** CSS Containment Level 3 (`container-type: inline-size`, `@container`), Baseline 2023. Es la base del diseño "intrínseco" de componentes.
- **Aplicación:** `activityRow.ts` dentro de `cityView` (que cambia de ancho entre modo hoja y modo columna), `tripCards.ts`.
- **Primer experimento:** `.te-day-list { container-type: inline-size }` y `@container (min-width: 32rem) { .te-row { grid-template-columns: auto 1fr auto } }`, quitando las media queries equivalentes; screenshots de Playwright en 3 anchos de panel.
- **Riesgo:** muy bajo.

### 7. UI optimista con outbox persistido (local-first liviano)

- **Idea:** que toda escritura sea instantánea y sobreviva a cierres y cortes, con conciliación al reconectar.
- **Base teórica:** "Local-first software" (Kleppmann, Wiggins, van Hardenberg, McGranaghan, Ink & Switch, Onward! 2019): los datos viven primero en el dispositivo, la red sincroniza. Patrón "transactional outbox" para entregas al menos una vez con idempotencia. `navigator.storage.persist()` para que el navegador no expulse el almacenamiento.
- **Aplicación:** FP-01, FP-03, FP-05, FP-19: unificar editor, página de viaje y presupuesto sobre el outbox de `modules/changeQueue`.
- **Primer experimento:** hacer que `SaveQueue` escriba cada operación en el outbox existente antes de enviarla y rehidrate al montar; test de Playwright: editar con la red cortada (`context.setOffline(true)`), recargar, reconectar y verificar que el cambio llegó una sola vez.
- **Riesgo:** medio: orden de operaciones dependientes (crear día -> crear actividad con id temporal) y migración de datos de la cola; mitigarlo con ids de cliente (UUID v7) aceptados por el backend.

### 8. CRDT para edición colaborativa sin conflictos

- **Idea:** que dos colaboradores editen el mismo viaje sin el "recargá y perdé tu cambio" (FP-19).
- **Base teórica:** CRDTs (Shapiro et al., "Conflict-free Replicated Data Types", 2011); librerías Yjs y Automerge 2 (Rust/WASM), con listas ordenables (ideal para el orden de actividades y destinos) y texto colaborativo (notas).
- **Aplicación:** solo notas y orden de actividades al principio; el resto del modelo sigue con PATCH y versiones.
- **Primer experimento:** en el scratch, un prototipo con Yjs para el campo de notas de una actividad: dos pestañas, ediciones concurrentes offline, merge al reconectar; medir tamaño de bundle (Yjs ~70 KB min) contra el beneficio.
- **Riesgo:** alto: requiere cambios de backend (almacenar y retransmitir updates), crecimiento del historial y otro modelo de permisos. Experimento acotado antes de decidir.

### 9. UI generativa acotada en el planner IA

- **Idea:** que el planner muestre la ruta y los hoteles a medida que el modelo los genera, como tarjetas reales y editables, en lugar de esperar la respuesta completa detrás de un spinner.
- **Base teórica:** salidas estructuradas con esquema JSON (OpenAI Structured Outputs, `responseSchema` de Gemini) + parseo incremental de JSON; patrón de "generative UI" donde el modelo elige componentes de un catálogo cerrado (Vercel AI SDK `streamUI`, el trabajo de Google Research de 2025 sobre interfaces generadas). El catálogo cerrado evita inyectar HTML del modelo y mantiene la accesibilidad.
- **Aplicación:** etapas de ruta y hoteles de `aiPlanner.ts`; las tarjetas ya existen en `aiPlannerCards.ts` y el contrato en `types/aiDraft.ts`.
- **Primer experimento:** para un proveedor (Gemini), pedir la ruta con `stream: true` y un parser incremental (por ejemplo, partir por objetos completos del array `stops`); pintar cada parada con la tarjeta existente al completarse, anunciando "Parada 3 de 7 lista" en la región cortés. Comparar tiempo a la primera tarjeta contra el flujo actual.
- **Riesgo:** medio: diferencias entre proveedores en streaming estructurado, validación parcial (una parada puede ser inválida), y que el usuario edite algo que el modelo todavía está generando (bloquear edición de la parada en curso).

### 10. `Element.moveBefore` para reordenar sin perder estado

- **Idea:** reordenar filas preservando foco, selección y animaciones en curso.
- **Base teórica:** propuesta DOM "atomic move" (`ParentNode.prototype.moveBefore`), disponible en Chromium 133+.
- **Aplicación:** `ui/reconcile.ts` (FP-43), `sortable.ts`, `slideRows.ts`.
- **Primer experimento:** en `reconcile`, `const move = 'moveBefore' in parent ? parent.moveBefore.bind(parent) : parent.insertBefore.bind(parent);` y un test que verifique que el `activeElement` sigue siendo el mismo tras un reorden remoto (en jsdom cae al fallback; el test real va en Playwright con Chromium).
- **Riesgo:** muy bajo.

### 11. Validación con `:user-invalid` y `field-sizing`

- **Idea:** errores de formulario que aparecen en el momento correcto (después de interactuar) y notas que crecen solas.
- **Base teórica:** Selectors Level 4 `:user-invalid` (Baseline 2023); `field-sizing: content` (Chromium 123+, Safari 26) para `textarea` autoajustable sin JS.
- **Aplicación:** FP-12 en `ui/fields.ts`; notas de actividad y de viaje.
- **Primer experimento:** en `fields.ts`, mostrar el texto de error con `input:user-invalid + .field-error { display: block }` y anunciar solo en la transición; `textarea { field-sizing: content; max-block-size: 12lh }`.
- **Riesgo:** muy bajo.

## Manifiesto de cobertura

Todos los archivos del alcance se leyeron completos, línea por línea. Raíz: `frontend/src/`.

| Archivo | Líneas |
|---|---|
| config/configUrl.ts | 19 |
| main.ts | 158 |
| pages/accountDeleted.ts | 33 |
| pages/aiPlanner.ts | 1752 |
| pages/aiPlannerCards.ts | 235 |
| pages/aiPlannerStages.ts | 232 |
| pages/aiPlannerTech.ts | 76 |
| pages/aiPlannerView.ts | 229 |
| pages/dashboard.ts | 1212 |
| pages/landing.ts | 101 |
| pages/landingHero.ts | 27 |
| pages/privacy.ts | 28 |
| pages/profile.ts | 493 |
| pages/recover.ts | 32 |
| pages/recoverView.ts | 492 |
| pages/sharedTrips.ts | 459 |
| pages/transferDialog.ts | 136 |
| pages/trip-edit.ts | 201 |
| pages/trip-edit/addPlace.ts | 280 |
| pages/trip-edit/app.ts | 797 |
| pages/trip-edit/draft.ts | 250 |
| pages/trip-edit/formHelpers.ts | 109 |
| pages/trip-edit/lastDay.ts | 30 |
| pages/trip-edit/model.ts | 661 |
| pages/trip-edit/nav.ts | 51 |
| pages/trip-edit/pendingCreate.ts | 122 |
| pages/trip-edit/placeSearch.ts | 274 |
| pages/trip-edit/previewModel.ts | 130 |
| pages/trip-edit/saveQueue.ts | 264 |
| pages/trip-edit/sharePreview.ts | 83 |
| pages/trip-edit/shell.ts | 60 |
| pages/trip-edit/signals.ts | 88 |
| pages/trip-edit/status.ts | 84 |
| pages/trip-edit/store.ts | 922 |
| pages/trip-edit/transitEditor.ts | 435 |
| pages/trip-edit/ui/budgetChart.ts | 157 |
| pages/trip-edit/ui/countryPicker.ts | 191 |
| pages/trip-edit/ui/coverField.ts | 393 |
| pages/trip-edit/ui/fields.ts | 51 |
| pages/trip-edit/ui/h.ts | 126 |
| pages/trip-edit/ui/mapSheet.ts | 338 |
| pages/trip-edit/ui/pickHint.ts | 9 |
| pages/trip-edit/ui/placeBox.ts | 251 |
| pages/trip-edit/ui/previewCards.ts | 216 |
| pages/trip-edit/ui/previewMap.ts | 285 |
| pages/trip-edit/ui/readOnly.ts | 74 |
| pages/trip-edit/ui/reconcile.ts | 70 |
| pages/trip-edit/ui/slideRows.ts | 58 |
| pages/trip-edit/ui/sortable.ts | 236 |
| pages/trip-edit/views/activityRow.ts | 398 |
| pages/trip-edit/views/budgetView.ts | 609 |
| pages/trip-edit/views/cityView.ts | 706 |
| pages/trip-edit/views/collaboratorsPanel.ts | 251 |
| pages/trip-edit/views/dayHints.ts | 165 |
| pages/trip-edit/views/reorderMode.ts | 210 |
| pages/trip-edit/views/routeView.ts | 443 |
| pages/trip-edit/views/shareView.ts | 218 |
| pages/trip-edit/views/transitZone.ts | 353 |
| pages/trip-edit/views/tripView.ts | 252 |
| pages/trip-edit/views/types.ts | 78 |
| pages/tripCards.ts | 375 |
| pages/tripDetail.ts | 1986 |
| types/aiDraft.ts | 51 |
| types/index.ts | 257 |
| **Total (63 archivos)** | **19.362** |

Consultados como contexto (no son parte del alcance de líneas): `frontend/dashboard.html`, `trip.html`, `trip-edit.html`, `profile.html`, `recover.html`, `account-deleted.html`, `index.html`, `privacy.html` y `tokyo.html` (estructura, scripts y montaje); el resto de páginas de ciudad (`hakone`, `kyoto`, `nagoya`, `naoshima`, `osaka`, `takayama`, `tokyo2`) solo por listado, porque comparten el montaje de `tokyo.html`. También miré puntualmente `frontend/src/api/client.ts:63-74` y `frontend/src/modules/changeQueue/send.ts:43` para confirmar FP-03.

Fuera del alcance o no hecho, y por qué:
- Archivos `*.test.ts`: excluidos por el pedido (solo no-test).
- Módulos fuera de `pages/`, `config/`, `types/` y `main.ts` (`modules/`, `components/`, `api/`, `utils/`, `i18n/`, CSS): solo se consultaron puntualmente para entender un uso; sus hallazgos corresponden a otras áreas.
- Verificación en runtime: no levanté Playwright contra el stack local para estos hallazgos. Los marcados "a verificar" (FP-10 hotel, FP-33 con `handoffFlag`, FP-46 CSS de imágenes) dependen de comportamiento que no confirmé ejecutando.
- Soporte de APIs del navegador en Innovación: según mi conocimiento a la fecha, sin consulta web; confirmar en caniuse/MDN.
