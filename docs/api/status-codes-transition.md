# Transicion de codigos de estado y forma de la API (BE-08, puntos 4 a 9)

Auditoria 2026-12-12, `07-backend-api.md`, hallazgo BE-08. Los puntos 1 a 3 ya estan hechos (fase 0 de RFC 9457, ver
`docs/api/README.md`). Este documento era el plan de los puntos 4 a 9; ahora dice **que se decidio, que esta
aplicado y que falta**.

Quien decidio: el dueno pidio que los cambios de status no se activen, solo se preparen, y despues que toda decision
que se pueda tomar sin el se tome (2026-12-12). Las decisiones de abajo las tomo el equipo de implementacion con esa
autorizacion, cada una con su motivo. **Activar el flag no es una decision: es una accion manual del dueno**, con el
orden de despliegue de la ultima seccion.

## Resumen

| Punto | Cambio | Donde | Estado |
| --- | --- | --- | --- |
| 4 | `GET /users/me` siempre 200 | detras de `API_STATUS_V2` | listo, apagado |
| 5 | `Location` en cada 201, tambien en la repeticion idempotente | **prendido** (aditivo) | aplicado |
| 6 | Reorder invalido: 409 `ordering_mismatch` o 422 `invalid_order` | detras de `API_STATUS_V2` | listo, apagado |
| 7 | If-Match vencido: 412 con `code: stale_trip` | detras de `API_STATUS_V2` | listo, apagado |
| 8 | Paginacion opcional (`limit`, `cursor`) en tres listas; sin `/api/v1` | detras de `API_STATUS_V2` | listo, apagado |
| 9 | Rutas de accion (RPC): no se renombran | nada que cambiar | decidido |

## Como se hace sin romper clientes

1. **Fase A, activa ahora.** Todo cliente del repo acepta el status viejo y el nuevo de cada cambio:
   - frontend: `frontend/src/api/statusCompat.ts` (`isStaleTrip`, `isOrderingMismatch`), usado por la cola del editor
     (`pages/trip-edit/saveQueue.ts`, que tambien rige el reenvio de la cola guardada en el dispositivo), el panel de
     presupuesto y el dialogo de borrar viaje; la cola offline (`modules/changeQueue/send.ts`) ya trataba 409 y 412
     como conflicto; nadie lee el status de `/users/me` ni pide paginas;
   - contratos: `contracts/api-fidelity.json` (`statusesV2`), `contracts/api-preconditions.json` (`statusV2` por
     escenario) y `contracts/api-problems.json` (`v2` por caso) describen las dos fases. Los tests del backend
     (`precondition-contract.test.ts`, `error-contract.test.ts`) corren cada caso con el flag apagado y prendido, y
     el del frontend (`api-problems-contract.test.ts`) lee las dos respuestas;
   - fakes de e2e: siguen la fase del run de Playwright (`API_STATUS_V2` en su entorno,
     `tests/e2e/fixtures/contracts.ts`: `apiStatusV2`, `apiStatus`, `staleTripStatus`);
   - servidor MCP (`tools/mcp-tplan/`) y scripts de CI: no leen ninguno de estos status ni piden paginas; no cambian.
2. **Fase B, el interruptor.** Los cambios de los puntos 4, 6, 7 y 8 estan detras de una sola variable,
   `API_STATUS_V2` (`backend/src/http/status-v2.ts`), apagada por defecto: cualquier valor que no sea `true` o `1` es
   apagado. Esta en `SERVER_ENV_CONTRACT`, en `deploy/selfhost/docker-compose.prod.yml` (default `false`) y en
   `deploy/selfhost/.env.example`. Rollback: sacarla (o ponerla en `false`) y reiniciar el backend.
3. **Fase C, despues.** Borrar la mitad vieja: las ramas `!apiStatusV2` del backend, las variantes viejas de
   `statusCompat.ts`, el `status` viejo de los contratos y el flag. Va en un commit aparte, cuando el flag lleve
   prendido el plazo sin quejas. No esta hecho. Plazo decidido el 2026-12-17: 30 dias corridos prendido en
   produccion y 14 sin reportes nuevos de 409/412 en `client_errors` (detalle y motivo en
   [fase-c-inventario.md](fase-c-inventario.md) y la ficha 08).

`docs/api/openapi.json` describe los dos lados del flag: cada operacion que cambia lo dice en su descripcion ("With
API_STATUS_V2: ..."), cada codigo de un solo lado dice "(without API_STATUS_V2)" o "(with API_STATUS_V2)" (por ejemplo
el 409 y el 412 de `stale_trip` en cada ruta con If-Match) y cada respuesta de un solo lado lleva `x-api-status-v2`
(`off` u `on`). El documento de la fase C, sin el lado viejo, se genera con
`npm run openapi --workspace=backend -- --phase c --out <archivo>` y no se publica hasta la fase C.

## Decisiones, una por punto

### Punto 4: `GET /users/me` siempre 200

Con el flag, la llamada que crea la fila responde 200. Motivo: un GET lee; que la cuenta es nueva ya lo dice
`onboarding.is_new` en el cuerpo, que es lo que lee el frontend (`modules/passkeyCampaign.ts`). Ningun cliente lee
el 201. Sin el flag sigue 201.

### Punto 5: `Location` en cada 201 (prendido)

Cada alta nombra la fila creada con una ruta absoluta `/api/...`: viaje (tambien el importado), destino, dia, lugar,
tramo, gasto, link de calendario (`/api/trips/{id}/calendar`), oferta de transferencia (`/api/trips/{id}/transfer`)
y la primera llamada a `/users/me` mientras sea 201.

- **Va prendido, sin flag**, porque es aditivo: no cambia ningun status ni cuerpo y ningun cliente lee el header.
- Los tres pedidos de codigo por mail (`/auth/otp-request`, `/auth/email-verify/request`,
  `/auth/password-change/request`) no llevan `Location`: un codigo mandado por mail no es un recurso de la API. RFC
  9110, seccion 15.3.2: un 201 sin `Location` identifica el recurso con la URI pedida. El registro OpenAPI lo dice
  con `noLocation` y `backend/src/routes/location.test.ts` exige que cada 201 tenga `Location` o ese motivo.
- La repeticion con la misma `Idempotency-Key` devuelve el mismo `Location`: se guarda dentro del JSON que ya se
  guardaba (miembro `__location`, que se saca antes de responder), sin columna ni migracion. Una clave guardada antes
  de este cambio repite su cuerpo sin `Location`; las claves vencen a los 7 dias.
- CORS no expone `Location`: ningun cliente de navegador lo lee. Exponerlo es una linea si hace falta.

### Punto 6: reorder invalido

Con el flag:
- un id repetido en `ordered_ids` es un cuerpo mal formado: **422 `invalid_order`** (el mismo code de antes) con un
  issue `{ path: "ordered_ids", code: "duplicate_id", params: { id } }`, antes de leer nada;
- cualquier otro desajuste (falta un lugar, sobra, es de otro dia) es **409 `ordering_mismatch`**, con `instance` y
  un texto para la persona: el dia cambio, se resuelve recargando.

Motivo de los codes: el 422 conserva `invalid_order` para que un cliente que lo mira siga igual; el 409 usa un code
nuevo porque es otro caso. Un orden basado en una vista vieja con `If-Match` sigue siendo `stale_trip` (punto 7) y
llega antes. El frontend trata los tres (400 de hoy, 409 y 422) igual: "este viaje cambio desde otro lado, recarga".

### Punto 7: If-Match vencido como 412

Con el flag, `staleTripResponse` (el unico lugar que lo arma) responde **412**; el cuerpo no cambia: `code:
stale_trip`, mismo `type`, mismo texto. Motivo: RFC 9110 13.1.1 pide 412 para un If-Match falso, y conservar el code
deja igual a todo cliente que lee `code` (el editor, la cola, los fakes). Un code nuevo como `precondition_failed`
obligaria a otra fase sin ganar nada. 428 `precondition_required` y 400 `invalid_if_match` no cambian. No se agregan
`Deprecation` ni `Sunset` a las respuestas viejas: el interruptor es del dueno y no hay clientes de terceros.

### Punto 8: paginacion opcional, sin `/api/v1`

Con el flag, `GET /api/trips`, `GET /api/trips/shared` y `GET /api/trips/{id}/expenses` aceptan `?limit=N` (1 a 100)
y `?cursor=C` (con solo `cursor`, 50 por pagina). La pagina va en el mismo orden que la lista entera, con
`next_cursor` en el sobre (null en la ultima) y `Link: <...>; rel="next"` (RFC 8288). Un `limit` o `cursor`
invalido es 422 `validation_error` con el issue en `limit` o `cursor`. Sin parametros, o sin el flag, la lista entera
de siempre.

- **Que listas:** las que crecen sin un tope chico. Los viajes de una cuenta y los compartidos no tienen tope; los
  gastos llegan a 1000 por viaje. Destinos, dias, lugares y tramos quedan enteros: tienen cuotas (SV-03) y el editor
  los necesita completos. `/api/users/me/trips` queda como alias sin paginar.
- **Cursor por clave** (`created_at` en milisegundos e `id`, en base64url), no por offset: una fila agregada o borrada
  entre dos paginas no repite ni saltea otra. Es opaco para el cliente.
- `next_cursor` en el cuerpo ademas del header porque CORS no expone `Link` al navegador.
- Va detras del flag aunque sea aditivo, para que la fase B sea un solo interruptor.
- El corte se hace sobre la lista ya leida (las listas estan acotadas): achica la respuesta, no la consulta. Si una
  lista crece mucho, el paso siguiente es el keyset en SQL, sin cambiar el contrato.
- **Sin prefijo `/api/v1`**, como pidio el dueno: cambiaria la ruta de todos los clientes, el proxy y la CSP sin
  ganancia mientras la API tenga un solo consumidor.

### Punto 9: las rutas de accion no se renombran

`POST /trips/{id}/share/revoke`, `POST .../activities/reorder`, `POST .../activities/{actId}/move`,
`POST /trips/{id}/calendar/reset`, `POST /trips/{id}/transfer` y `POST /trips/transfers/{id}/accept|decline` quedan
como estan.

Por que:
- Son acciones, no recursos: revocar un link, reordenar, mover, rotar un secreto, ofrecer y aceptar una
  transferencia. Modelarlas como `PATCH` de un recurso inventado (`/order`, `/share`) esconde lo que hacen y no saca
  ningun caso de error.
- Cada una ya esta documentada en OpenAPI con su cuerpo, sus errores y, donde corresponde, su politica de If-Match
  e idempotencia. Un cliente nuevo las encuentra igual.
- Renombrarlas cambia el frontend (`api/client.ts`), los fakes, `contracts/api-preconditions.json`, el registro de
  OpenAPI y cualquier app instalada con un service worker viejo, sin darle nada al usuario.
- El par `/trips/{id}/transfer` y `/trips/transfers/{id}/accept` es la unica asimetria real. Se unifica solo si un dia
  se hace un corte de version, cuando todos los clientes cambian de ruta igual; hoy no hay corte (punto 8).

`backend/src/openapi/openapi.test.ts` fija esas rutas: renombrar una sin actualizar este documento falla.

## Orden de despliegue (accion manual del dueno)

1. Desplegar el frontend de la fase A (este cambio) en produccion y en el respaldo de GitHub Pages, y el backend con
   `API_STATUS_V2` sin definir o en `false`. Nada cambia para nadie salvo el `Location` aditivo.
2. Esperar la ventana de actualizacion del service worker: que las apps instaladas tomen el bundle nuevo. Un minimo
   razonable es una semana, o lo que el dueno vea en `/version.json` y en los logs de que versiones piden la API.
3. En el servidor, poner `API_STATUS_V2=true` en `deploy/selfhost/.env` y redesplegar el backend
   (`deploy/selfhost/scripts/deploy.sh`). Mirar los logs y los avisos de la app un par de dias.
4. **Rollback:** sacar `API_STATUS_V2` (o ponerlo en `false`) y redesplegar el backend. El frontend no se toca: lee
   las dos fases.
5. Fase C, en un commit aparte cuando el dueno lo pida: borrar la mitad vieja (ver arriba).

Para probar la fase B antes en local: `API_STATUS_V2=true` en el entorno del backend, y para los fakes de e2e el mismo
`API_STATUS_V2=true` en el entorno de Playwright.
