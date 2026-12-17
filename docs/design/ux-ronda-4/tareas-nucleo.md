# Protocolo de medición de las cinco tareas núcleo

Fecha: 2026-12-17. Ronda 4 de UX/UI, paso 1 de
[10-ux-ui-profundizacion.md](../roadmap/10-ux-ui-profundizacion.md) ("medir antes de diseñar").

Este documento sirve como guion para medir en un teléfono real, tanto en producción con sesión iniciada como en el
stack local real.

- **Pasos actuales:** cada tarea trae los pasos de hoy, sacados del código en b61b82ed. Es el mismo frontend que
  producción (8429984, #241).
- **Conteo estimado:** se deja escrito para comparar con lo que se mida.
- **Estado:** escrito, sin correr. Nadie lo ejecutó todavía en un dispositivo.

## Las cinco tareas

| Tarea | Enunciado que se le lee a la persona |
|---|---|
| (a) | "Creá un viaje a Kioto de 5 días." |
| (b) | "Agregá 3 lugares a cada día." |
| (c) | "En el día 2, pasá el tercer lugar al primer puesto." |
| (d) | "Compartí el viaje con [email de prueba] para que pueda editarlo." |
| (e) | "Sin conexión, abrí el viaje." |

(a) y (b) se miden juntas y por separado, porque la auditoría dio un total para las dos: 37 toques y 17 textos
(anexo [01](../../audits/2026-12-12-auditoria-completa/01-ux-ui-en-vivo.md), UX-03). La meta de la ficha 10 es unos 20
toques.

## Reglas de conteo

Se usan siempre las mismas reglas, para que los números de una ronda se puedan comparar con los de la siguiente.

1. **Toque:** cada contacto que termina en una acción o abre algo. Cuentan:
   - un botón, un chip o una opción de una lista;
   - un toque en un campo para enfocarlo (si el foco ya estaba ahí, no cuenta);
   - abrir y elegir en un select nativo, que son dos toques, y tres en iOS si hace falta "Listo";
   - la tecla Enter o "Ir" del teclado cuando es necesaria para avanzar.
2. **No cuentan como toque:** desplazar con el dedo (se anota aparte como "scroll"), las letras que se escriben y cerrar
   el teclado solo para ver.
3. **Arrastre:** cuenta como un toque y se anota aparte como "arrastre", porque 2.5.7 pide una alternativa sin
   arrastrar.
4. **Texto:** cada vez que se escribe en un campo, sin importar el largo. "Kioto" es un texto y un email es un texto.
   Pegar también cuenta como un texto.
5. **Pasos de sistema:** el cuadro de una passkey, el permiso de ubicación o el selector de fecha nativo se cuentan con
   sus toques reales y se marcan "sistema", porque TPlan no los diseña.
6. **Camino mínimo:** el conteo estimado es el del camino más corto que da el resultado pedido. Lo que se mide es lo
   que la persona hizo de verdad: la diferencia entre los dos es parte del hallazgo.
7. **Inicio y fin:**
   - Cada tarea empieza con la página indicada ya cargada.
   - (a) termina cuando el editor muestra los 5 chips de día.
   - (b) termina cuando el tercer lugar del día 5 aparece en la lista.
   - (c) termina cuando la lista del día 2 muestra el nuevo orden.
   - (d) termina cuando aparece "Invitación guardada".
   - (e) termina cuando se ve el itinerario.

## Flags que cambian los pasos

Todos van prendidos en el build de producción, porque el valor por defecto es prendido:

- `VITE_FEATURE_DEST_FIRST`
- `VITE_FEATURE_ADD_DEFAULT`
- `VITE_FEATURE_REORDER_MODE`
- `VITE_FEATURE_OFFLINE_TRIP`
- `VITE_FEATURE_OPTIMISTIC_CREATE`
- `VITE_FEATURE_MAP_SHEET`, que además necesita `?layout=sheet`.

`VITE_FEATURE_INDOC_HANDOFF` va apagado.

El buscador de lugares tiene dos modos:

- **'proxy':** con `VITE_API_URL`, que es el caso de producción. Busca mientras se escribe.
- **'direct':** sin `VITE_API_URL`. Necesita Enter: suma un toque por búsqueda.

Antes de medir, anotá en la hoja qué build y qué modo corrían.

## (a) Crear un viaje a Kioto de 5 días

Empieza en `dashboard.html`, con sesión y al menos un viaje, para que no se vea el estado vacío.

| # | Paso | Toques | Textos | Dónde en el código |
|---|---|---|---|---|
| 1 | "Nuevo viaje" | 1 | | `dashboard.html`, `dashboard.ts` (abre la hoja) |
| 2 | Tocar "¿A dónde vas?" si el teclado no se abrió solo. El foco inicial va a ese campo después de una importación diferida, y iOS a veces no abre el teclado sin un gesto | 0 o 1 | | `dashboard.ts:568` |
| 3 | Escribir "Kioto" | | 1 | `createDest.*` |
| 4 | Tocar "Kioto, Japón" en la lista | 1 | | El nombre del viaje se completa solo (`dashboard.ts:536-538`) |
| 5 | Tocar "5 días". Sin fecha de inicio, arranca hoy | 1 | | `modules/dateShortcuts.ts:22,126-129` |
| 6 | "Crear viaje" | 1 | | Abre `trip-edit.html?pending=1` sin esperar al servidor y la primera parada queda en Kioto con 5 chips (`dashboard.ts:725-741`) |

Camino mínimo: **4 o 5 toques y 1 texto.**

Variantes que hay que anotar si aparecen:

- **Inicio el mes que viene:** "Elegir fechas", "Mes que viene" y "5 días" suman 2 toques, así que da 6 o 7.
- **Fecha exacta con el selector nativo:** "Elegir fechas", el campo de inicio, el día en el calendario del sistema y
  "Listo" o "Aceptar" suman unos 4 toques más, así que da 8 o 9.
- **La persona escribe un nombre aunque ya se completó solo:** suma 1 toque y 1 texto.

Comparación: la auditoría midió unos 12 toques y 2 textos para (a) sola. La baja viene de REF-03, el destino primero y
el atajo "5 días".

## (b) Agregar 3 lugares a cada día

Empieza en el editor, recién creado el viaje: vista de la ciudad, día 1 elegido, 5 chips.

Hay dos caminos. Anotá cuál usó la persona y en qué día cambió de uno al otro.

### Camino de búsqueda

| # | Paso | Toques | Textos | Dónde |
|---|---|---|---|---|
| 1 | Tocar el buscador del día 1, si no tiene foco | 1 | | `views/cityView.ts` |
| 2 | Escribir un lugar y tocar el resultado. Se agrega al día elegido con `VITE_FEATURE_ADD_DEFAULT` y el foco vuelve al buscador | 1 | 1 | `cityView.ts:243` |
| 3 | Repetir el paso 2 dos veces | 2 | 2 | |
| 4 | Por cada día del 2 al 5: tocar el chip del día. Si el día está vacío, el foco va solo al buscador. Después, 3 veces escribir y tocar el resultado | 4 por día | 3 por día | `cityView.ts:421-430` |

Total: 1 + 3 + 4 × 4 = **20 toques y 15 textos.** Con el buscador en modo 'direct' se suman 15 Enter, así que da 35
toques.

### Camino de sugerencias

- Por día: el chip del día y 3 toques en "+ Agregar" de las sugerencias (`cityView.ts:282-283`).
- El editor muestra 3 sugerencias (`modules/suggestions.ts:30`), así que con 4 toques se completa un día:
  **5 × 4 = 20 toques y 0 textos**, si siempre hay 3 sugerencias que sirvan.
- Fricción esperada, que hay que observar:
  - Después de cada "+ Agregar" el foco vuelve al buscador y en un teléfono se abre el teclado, que tapa las
    sugerencias siguientes. Es el hallazgo E-02 de [heuristica-wcag22.md](heuristica-wcag22.md). Cerrar el teclado no
    cuenta como toque (regla 2), pero se anota como vacilación.
  - Las sugerencias quedan debajo del buscador y de la lista del día (E-03): anotá cuánto scroll hace falta.
  - Las sugerencias pueden agotarse en días siguientes. Anotá en qué día la persona tuvo que pasar a buscar.

### Total de (a) + (b)

| Medición | Toques | Textos |
|---|---|---|
| Auditoría 2026-12-12 | 37 | 17 |
| Estimado hoy, camino de búsqueda | 24 o 25 | 16 |
| Estimado hoy, camino de sugerencias | 24 o 25 | 1 |
| Meta de la ficha 10 | unos 20 | |

## (c) Reordenar un día

Empieza en el editor, en la ciudad, con el día 2 que tiene 3 lugares. Objetivo: que el tercero quede primero.

Hay cuatro caminos. Anotá cuál descubrió la persona sola y cuánto tardó en encontrarlo.

| Camino | Pasos | Toques | Notas |
|---|---|---|---|
| Arrastre | Chip "día 2", arrastrar el asa del tercer lugar hasta arriba | 2, uno de ellos arrastre | `modules/sortable.ts`. Si el selector Plan \| Mapa tapa la zona de destino (E-01), anotarlo |
| Modo reordenar | Chip "día 2", "Modo reordenar", "Subir" dos veces en la fila y "Listo" | 5 | `views/reorderMode.ts`, `editor.reorder.mode`, `reorder.done` |
| Menú de la fila (teléfono angosto) | Chip "día 2", "Más" en la fila, "Subir" y "Subir" | 4 | `views/activityRow.ts:98-104,140-150`. Después de "Subir" el foco vuelve al mismo botón; a verificar en el dispositivo si el menú sigue abierto o hay que volver a tocar "Más" (serían 5) |
| Ordenar por cercanía | "Opciones del día", "Ordenar por cercanía" | 2 o 3 | `hints.sort`. Cambia el orden de todo el día según distancia: no siempre da el orden pedido. Se anota solo si la persona lo intenta |

Camino mínimo: **2 toques con arrastre y 4 sin arrastre.**

## (d) Compartir con alguien que edite

Empieza en el editor, en cualquier paso, con una cuenta de prueba para invitar.

| # | Paso | Toques | Textos | Dónde |
|---|---|---|---|---|
| 1 | Ícono de compartir en la barra (en el teléfono no tiene texto, ver E-04) | 1 | | `trip-edit.html:51`, `te-tool-share` |
| 2 | Bajar hasta "Personas en este viaje" | scroll | | `editor.collab.title` |
| 3 | Tocar "Dirección de correo" | 1 | | `collaboratorsPanel.ts:78` |
| 4 | Escribir el email | | 1 | |
| 5 | Abrir el select "Rol" y elegir "Editor", que arranca en "Lector". En iOS se suma "Listo" | 2 o 3 | | `collaboratorsPanel.ts:19,79-80` |
| 6 | "Invitar" | 1 | | Muestra "Invitación guardada…" (`editor.collab.inviteSent`) |

Camino mínimo: **5 o 6 toques y 1 texto.**

Notas para el registro:

- **TPlan no manda ningún mail.** El aviso lo dice: "No le escribimos: avisale vos". Para que la tarea se complete de
  verdad, la persona tiene que avisar por otro canal. Se anota si lo entendió, porque es la diferencia más grande con
  las apps de referencia ([benchmark-tareas.md](benchmark-tareas.md)).
- **Lado de quien recibe:** si ya tiene cuenta, ve la invitación en su panel después de iniciar sesión y toca
  "Aceptar" (`sharedWithMe.accept`, `pages/sharedTrips.ts:77`). Si no tiene cuenta, la invitación espera 14 días y
  aparece cuando se registra con esa dirección. Si se mide este lado, son 2 toques más (abrir la app y "Aceptar") y el
  alta, si hace falta, se mide aparte.

## (e) Abrir el viaje sin conexión

Antes, con conexión: hay que haber abierto la página del viaje (`trip.html?tripId=…`) una vez en ese dispositivo.

- **Copia automática:** `tripCache` guarda los últimos 3 viajes propios que se vieron (`MAX_TRIPS = 3`) y se borra al
  cerrar sesión.
- **Copia explícita:** "Guardar para el viaje", al final de la página (`trip.html:182-189`). Guarda también cambios de
  moneda y el pronóstico.
- **Qué registrar:** si la persona encontró la sección sin ayuda y cuánto scroll hizo. Es el hallazgo V-02.

Sin conexión: avión activado, Wi-Fi apagado.

| # | Paso | Toques | Textos | Dónde |
|---|---|---|---|---|
| 1 | Abrir la app desde el ícono instalado o escribir la dirección | 1 | 0, o 1 si escribe | El service worker precachea `index.html`, `dashboard.html`, `trip.html`, `trip-edit.html` y `profile.html` |
| 2 | Tocar la tarjeta del viaje en "Mis viajes" | 1 | | `dashboard.ts:156` (enlace a `trip.html?tripId`) |
| 3 | Esperar a que la comprobación de sesión se rinda y se muestre la copia ("Sin conexión: mostrando la copia guardada el …") | 0 | | `tripPage.offline` |

Camino mínimo: **2 toques y 0 textos.**

Qué hay que medir:

- El tiempo del paso 3, que es la espera más larga probable de este flujo.
- Si "Mis viajes" muestra la lista guardada o un error sin conexión.
- Si el viaje número 4 que se abrió (fuera de los últimos 3) falla de forma clara.

## Qué registrar en el teléfono

Una fila por persona y tarea. Usá la hoja de abajo, o una planilla con las mismas columnas.

| Campo | Cómo se mide |
|---|---|
| Dispositivo | Modelo, sistema, navegador y versión; PWA instalada o pestaña |
| Red | Wi-Fi, 4G o sin conexión. Si se limita la red, con qué perfil |
| Build | Commit desplegado (en producción, el que informe el dueño; hoy 8429984), modo del buscador y `?layout=` |
| Tiempo | Desde que se lee el enunciado hasta el estado de fin (reglas de conteo, punto 7), con cronómetro o desde el video |
| Toques y textos | Con las reglas de arriba, contados en el video, no de memoria |
| Scroll | Cantidad de gestos de desplazamiento |
| Camino | El que usó: búsqueda o sugerencias, arrastre o botones, etc. |
| Errores | Acción que hubo que deshacer, lugar en el día equivocado, toque que no hizo nada, mensaje de error. Para cada uno: qué pasó y en qué paso |
| Vacilación | Pausa de más de 3 s sin tocar nada, o un toque de exploración: abrir algo y cerrarlo sin usarlo. Anotá el paso y lo que dijo la persona, si piensa en voz alta |
| Ayuda | Si hubo que darle una pista y cuál. Una tarea con pista cuenta como "completada con ayuda" |
| Éxito | Completa, completa con ayuda o abandonada |
| Satisfacción | Una pregunta al final de cada tarea, de 1 a 7: "¿Qué tan fácil fue?" (SEQ) |

Grabá la pantalla con la grabación del sistema (iOS: Centro de control; Android: grabador de pantalla) y, si se puede,
también las manos. Contar desde el video es lo que hace comparables las rondas.

Tamaño: con 5 personas por ronda se ve la mayoría de los problemas grandes. Para comparar números entre rondas hacen
falta las mismas 5 tareas, el mismo enunciado y el mismo dispositivo o uno parecido.

## Cómo preparar cada entorno

### Producción, con sesión

- **Cuenta:** una cuenta de prueba propia, nunca la de una persona real. Crearla es una acción manual del dueño. El
  viaje de prueba se borra al final desde el editor.
- **Antes de (a):** que la cuenta tenga un viaje viejo, así el dashboard no muestra el estado vacío.
- **Para (d):** una segunda cuenta de prueba, para invitarla y, si se mide, aceptar del otro lado.
- **Para (e):** haber abierto el viaje en ese mismo teléfono antes de cortar la red.
- **Reglas:** no medir con datos de otra persona. No dejar viajes de prueba compartidos de forma pública. No probar la
  carga ni el límite de pedidos contra producción.

### Stack local real

Referencia: [docs/verification/README.md](../../verification/README.md).

- **`npm run dev`:** frontend en `http://localhost:5173/tplan/`, API en `:8787` y Keycloak en `:8080`. Así el buscador
  corre en modo 'proxy'.
- **`scripts/ci/local-real-stack.sh`:** levanta el stack real (Postgres, backend migrado, el frontend construido en `:5173` y Keycloak en `:8280`). Usa las cuentas de prueba del
  realm local (`testuser@local` y `new_user_test@local`, en `terraform/keycloak/main.tf`). Sus contraseñas no se
  copian acá: están en el script y en la configuración local.
- **Teléfono contra el stack local:** como `localhost` no se ve desde el teléfono, hay dos opciones.
  - **Android (recomendado):** Chrome con depuración remota (`chrome://inspect`) y reenvío de puertos de 5173, 8787 y
    8080 (o 8280). Así `localhost` funciona igual que en la computadora y se ven la consola y la red.
  - **iOS:** Safari con el inspector web desde una Mac en la misma red. Pero Keycloak y las passkeys necesitan un
    origen seguro o `localhost`, así que en iOS conviene medir solo en producción.
- **Para (e) en local:** el service worker solo se registra en el build de producción (`import.meta.env.PROD`,
  `frontend/src/main.ts:109-110`), no con `npm run dev`. Medir (e) con `local-real-stack.sh`, que sirve el frontend
  construido, o en producción.

## Hoja de registro

```
Persona: P__   Fecha: ____   Dispositivo: ____________   Navegador: ________   PWA: sí/no
Entorno: producción / local   Commit: ________   Buscador: proxy/direct   Red: ________

Tarea | Tiempo | Toques | Textos | Scroll | Camino | Errores (paso: qué) | Vacilaciones (paso) | Ayuda | Éxito | SEQ 1-7
(a)   |        |        |        |        |        |                     |                     |       |       |
(b)   |        |        |        |        |        |                     |                     |       |       |
(c)   |        |        |        |        |        |                     |                     |       |       |
(d)   |        |        |        |        |        |                     |                     |       |       |
(e)   |        |        |        |        |        |                     |                     |       |       |
Notas:
```

## Resumen de lo estimado

| Tarea | Camino mínimo hoy | Referencia anterior | Lo que más puede subir el número real |
|---|---|---|---|
| (a) | 4 o 5 toques, 1 texto | unos 12 toques y 2 textos (anexo 01) | Elegir fecha exacta con el selector nativo (8 o 9 toques) |
| (b) | 20 toques; 15 textos con búsqueda o 0 con sugerencias | (a)+(b): 37 toques y 17 textos | Modo 'direct' (+15 Enter); teclado sobre las sugerencias (E-02) |
| (c) | 2 toques con arrastre, 4 sin arrastre | sin medir | No encontrar el asa ni "Más"; el selector flotante tapa el destino |
| (d) | 5 o 6 toques, 1 texto | sin medir | El ícono sin texto (E-04); el select de rol; avisar a mano |
| (e) | 2 toques, 0 textos | sin medir | La espera de la comprobación de sesión; viaje fuera de los últimos 3 |

## Medición en producción, 17 de diciembre de 2026

Medido por Claude en producción (`legion-server`, commit `536f77d8`), con la cuenta de prueba
`manudubovis+tplan1@gmail.com`, en un navegador remoto de 500 px de ancho. Viaje "Kioto, diciembre de 2026".
No es una persona real usando el teléfono: cuenta toques y textos del camino más corto, no tiempos ni vacilaciones.

| Tarea | Toques | Textos | Cómo | Contra lo estimado |
|---|---|---|---|---|
| (a) | 4 | 1 | Abrir la hoja, elegir Kioto, "5 días", Crear viaje | Igual (4 o 5) |
| (b) | ≈20 | 15 | Un texto y un toque por lugar, más los toques de pestaña de día | Igual; (a)+(b) ≈24 toques contra 37 antes |
| (c) | 4 | 0 | Pestaña del día, Más, Subir, Subir | Igual al camino sin arrastre |
| (d) | 3 | 1 | Compartir, Rol = Editor, Invitar | Mejor (5 o 6 estimado) |
| (e) | sin medir | | El navegador remoto no tiene modo sin conexión | Pendiente en un teléfono |

### Lo que encontró y qué se hizo

1. **Enter no elegía la primera sugerencia** en (b): se apretaba Enter y no pasaba nada. Ahora Enter agrega la fila de
   arriba si las sugerencias corresponden a lo escrito; si no, busca de nuevo. Una fila resaltada con las flechas gana.
   Prueba: `frontend/tests/place-box-enter.test.ts`.
2. **Filas iguales sin saber qué eran** (la estación y el santuario "Fushimi Inari"). El proxy de búsqueda ahora pasa
   la categoría de OpenStreetMap y la caja muestra "Estación", "Templo o santuario", "Museo", etc. antes de la dirección.
   Pruebas: `frontend/tests/place-kind.test.ts`, `backend/tests/adversarial/geocode.test.ts`.
3. **El mail de invitación llegaba en inglés** aunque la interfaz estaba en español: solo el alta mandaba
   `Content-Language`. Ahora todo pedido a la API lo manda.
4. **Pantalla del viaje sin estilos después de un deploy** (reportado por Manu en `trip.html?tripId=15`): el service
   worker servía una página vieja que pedía un CSS con hash que la imagen nueva ya no tiene, y el 404 venía como
   `text/plain`. Ahora `deploy.sh` copia los assets servidos a un volumen `frontend_previous` (se borran a los 30 días) y
   Caddy los sirve cuando el archivo no está en la versión nueva. Prueba en `deploy/selfhost/tests/frontend-static.test.sh`:
   escrito, sin correr (no hay `caddy` en este entorno).
5. **Las páginas de ciudad de la demo no tenían cómo volver** a la demo completa. Ahora tienen "Todo el viaje" en el
   encabezado. Las otras vistas ya tenían cómo volver: `trip.html` ("Mis viajes"), el editor ("Mis viajes" y "Volver a
   la ruta"), perfil y panel (navegación de abajo).
6. **Keycloak en inglés desde el segundo paso** del alta: las cuentas de prueba quedaron con idioma `en` (el navegador
   de Manu está en inglés). No es un cambio del repo.
7. **Reordenar no tiene "Mover al principio"**: llevar el tercero al primero son dos "Subir". Queda anotado; con
   arrastre es un solo gesto.
