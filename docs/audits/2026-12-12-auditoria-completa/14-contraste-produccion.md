# 14. Contraste con producción

Fecha: 12 de diciembre de 2026, 03:05 a 03:15 UTC. A pedido del dueño, después de cerrar los anexos 00 a 13.

## Alcance y método

- Recorrido como usuario normal en el sitio de producción (servidor propio), con un navegador Chromium remoto en ventana angosta (500 × 900; el navegador no permite menos de 500 px de ancho, así que no se pudo emular un iPhone).
- Cuenta de prueba descartable creada por el dueño. Con ella se creó un viaje de prueba, se agregó una ciudad y un lugar, se cambió el idioma, se hizo público y se volvió a privado, y al final se borró la cuenta desde Perfil, lo que borró también el viaje.
- **No se probó en producción ningún hallazgo de seguridad** que pudiera tocar otra cuenta o borrar datos ajenos: el recovery que pone contraseña a otra identidad (SV-01, IDP-01), los DELETE sin If-Match (SV-02, SV-04), los textos sin límite (SV-03), el bypass de Hono, ids ajenos ni rate limits. Esos siguen confirmados sólo en la copia local ([12](12-verificacion-seguridad.md)).

## Qué versión corre en producción

- Los workflows `deploy-frontend.yml` y `deploy-backend.yml` publican en GitHub Pages, no en el servidor propio. Su última corrida exitosa fue el 7 de diciembre y las del 10 quedaron en `skipped`.
- El `sw.js` de producción trae código del 9 de diciembre (proveedor de tiles elegido en build, mensaje `LEGACY_SAVE_MESSAGE`), así que producción es por lo menos de esa fecha. No hay forma pública de saber el commit exacto.
- **Propuesta (nueva, OPS):** exponer el commit desplegado, por ejemplo un `version.json` generado en el build o un header `X-App-Version`, y que el deploy al servidor propio sea un workflow con el mismo gate que el de Pages. Hoy no se puede saber qué código corre sin entrar al servidor.

## Resultado por hallazgo

| Hallazgo | En producción | Qué se vio |
|---|---|---|
| UX-04 CTA abajo del pliegue en pantallas bajas | Se reproduce | En 500 × 900 el botón Sign up queda a unos 650 px del tope; en un iPhone SE (667 px de alto) quedaría abajo del pliegue. |
| UX-05 Selector Plan/Mapa flotante tapa contenido | Se reproduce | Flota sobre la sección Hotel del editor. |
| UX-06 Perfil inestable | Se reproduce | El perfil pinta primero un esqueleto en inglés con "—" en Nombre, Email y Usuario, y después cambia a los datos y al español. |
| UX-09 Español incompleto | Se reproduce | "País: Japan" en el itinerario; "Loading trip…" en el editor con la app en español; "Japón" en los datos del viaje y "Japan" en la fila de la ciudad; placeholder "name@example.com"; la landing y la página de cuenta borrada siguen en inglés. |
| UX-10 Registro con campos opcionales | Se reproduce | Pide Email, Nombre y Apellido; los dos últimos opcionales. El título de la pestaña del registro es "Sign in to TPlan". |
| UX-11 Hora vacía sin rótulo en la fila de actividad | Se reproduce | La fila muestra "--:-- --" sin etiqueta visible. |
| UX-13 Fechas contradictorias en la demo | Se reproduce | "Example trip: Japan 2026" con cuenta regresiva de 71 días, a febrero de 2027. |
| UX-18 Dos formas de contar el tiempo | Se reproduce en el itinerario | "EN 20 DÍAS" arriba y "19 días 20 h 50 min" abajo, en la misma vista. En el dashboard con un solo viaje sólo aparece "Departing in 20 days". |
| UX-23 Microcopy de URL de viaje mal formada | Se reproduce, con otra forma | `trip.html?tripId=abc` dice "El servidor tuvo un problema. Probá de nuevo en un momento." y deja una flecha "←" suelta. No es un problema del servidor: el viaje no existe. |
| UX-25 Borrar la cuenta | Se confirma | Dos diálogos, re-login y escribir el email. Funciona y la página final explica qué queda en backups. |
| IDP-14 i18n del IdP | Se reproduce, parcial | El primer paso del login sale en español, pero la re-autenticación para borrar la cuenta sale en inglés ("Enter your password", "Please re-authenticate to continue") aunque la app pide `ui_locales=es`. |
| UX-03 Costo de planificar | Consistente | Crear el viaje con fechas costó 4 toques y 2 textos; cada lugar, 1 texto y 1 toque, y cada cambio de día 1 toque. Para 5 días con 3 lugares por día da del orden de lo medido en local. |

## Nuevos en producción

- **PRD-01 (medio, UX):** la fila de la ciudad en el itinerario dice "1 día" cuando la ciudad tiene 5 días (cuenta los días con lugares, no los días de estadía). El encabezado del mismo viaje dice "5 días".
- **PRD-02 (medio, privacidad):** después de borrar la cuenta, el login sigue mostrando el email de la cuenta borrada y "Recordarme" viene tildado por defecto. Conviene borrar la cookie de login hint al borrar la cuenta y dejar "Recordarme" sin tildar.
- **PRD-03 (bajo, UX):** "Dejar de compartir" y "Revocar enlace…" hacen casi lo mismo y conviven; "Revocar enlace…" se muestra aunque el viaje sea privado.
- **PRD-04 (bajo, UX):** el buscador de lugares devuelve la estación "Fushimi-Inari" y no el santuario Fushimi Inari Taisha. Es una limitación de Nominatim para puntos de interés; ver la propuesta de geocoder en [02](02-referentes-ux-y-stack.md).
- **PRD-05 (bajo, UX):** el login dice "clave de acceso" y la app dice "passkey". Conviene un solo término.
- **PRD-06 (info):** los ids de viaje son secuenciales y bajos. No es un problema de autorización (en local, 48 de 48 rutas con ids ajenos dieron 404), pero deja ver cuántos viajes hay.
- **PRD-07 (info):** la navegación rápida muestra "Cuenta" sin sesión, en la página de recuperación.

## Limpieza

- La cuenta de prueba y su viaje se borraron desde Perfil. El servidor confirmó "Your account was deleted".
- No quedó ninguna otra cuenta de prueba creada en esta pasada.
