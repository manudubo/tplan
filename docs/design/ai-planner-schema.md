# Esquema del planner IA: una fuente, salida estructurada y evals

Auditoría 2026-12-12: AI-07, FM1-04, I-2 (y los evals mínimos de AI-08).

## Una sola fuente

- El viaje que devuelve el modelo es el cuerpo de `POST /api/trips/import`. Su esquema zod es `ImportTripSchema`
  (`backend/src/validation/import.ts`); `AiPlanSchema` en `backend/src/validation/ai-plan-schema.ts` es ese mismo
  objeto, no una copia.
- `aiPlanJsonSchema()` lo pasa a JSON Schema con `zod-to-json-schema` (entrada de los transforms, sin `$ref`) y se queda
  con el **perfil de modelo**: `type`, `properties`, `required`, `items`, `minItems`, `maxItems`. Los "X o null" quedan
  como `type: [X, "null"]`.
- Las reglas de valor (largo de texto, patrones, formato de fecha, rango de coordenadas) quedan afuera a propósito: el
  navegador las repara (recorta texto, quita horas y coordenadas inválidas con aviso, rechaza fechas con su mensaje) y
  el servidor las exige al guardar con el mismo zod.
- El resultado se commitea en `frontend/src/data/generated/aiPlan.schema.json`. Regenerar:
  `npm run gen:ai-plan-schema --workspace=backend`. `ai-plan-schema.test.ts` falla si el archivo quedó viejo.

## En el navegador

- `modules/ai/jsonSchema.ts`: validador mínimo, sin dependencias. Implementa sólo esas palabras clave (más
  `additionalProperties: false`) y rechaza cualquier otra al cargar el esquema.
- `modules/ai/planSchema.ts`: `AI_PLAN_SCHEMA` (viaje completo) y `STOP_DAYS_SCHEMA` (`{ days }` de una parada,
  sacado del mismo documento).
- `validateDraft` valida primero la estructura con el esquema; los errores salen con los mensajes de siempre del
  planner (y `ai.draft.shape`, que nombra el campo, para el resto). Después hace lo que el esquema no expresa: limpieza
  de texto, fechas de calendario, ventana pedida, solapamientos, totales, recorte de coordenadas y horas. Los nombres
  faltantes siguen como antes: sin nombre de viaje o ciudad se rechaza; actividad u hotel sin nombre se descarta.

## Salida estructurada por proveedor

`AiProvider.structuredOutput` (`frontend/src/data/aiProviders.ts`). Se manda el **perfil estricto** del esquema
(`strictProfile`): todas las claves requeridas, `additionalProperties: false`, coordenadas como número. Es más estricto
que el que valida la respuesta, así que lo que el proveedor garantiza siempre pasa la validación, que se hace igual.

| Proveedor | Pedido | Fuente (revisada 2026-12-12) |
|---|---|---|
| Gemini | `generationConfig.responseMimeType: application/json` + `responseJsonSchema`, con `minItems`/`maxItems` | Gemini API, guía "Structured outputs" y referencia de `GenerationConfig` |
| OpenAI | `response_format: { type: json_schema, json_schema: { name, strict: true, schema } }`, sin topes de lista | OpenAI, guía "Structured model outputs" (Chat Completions) |
| OpenRouter | sin cambios (sin `response_format`) | Su guía dice que el pedido falla si el modelo ruteado no lo soporta y no aclara `openrouter/auto` |

Sin confirmar en vivo (no hay claves en este entorno): la guía de Gemini muestra para REST también la forma
`generationConfig.responseFormat.text.schema`; se usa `responseJsonSchema`, que es el campo de la referencia y el que
usa su SDK. No se pudo leer la lista de palabras clave soportadas del modo estricto de OpenAI, por eso no se le mandan
`minItems`/`maxItems`. Si un proveedor responde 400 nombrando el esquema, se repite una vez con el pedido JSON simple.
El planner no tiene adaptador de Anthropic.

## Evals mínimos

`frontend/tests/ai-evals/fixtures/*.json`: salidas grabadas del modelo (válidas, inválidas, bordes y dos con
instrucciones dentro de notas y nombres de lugares). `frontend/tests/ai-evals.test.ts` las pasa por el mismo parser y
validador que una respuesta real y verifica el resultado: aceptado o rechazado con el motivo, contenido exacto, ninguna
clave fuera del contrato, y que el texto inyectado queda como dato (no cambia el viaje y no puede falsificar un
delimitador al volver a un prompt). Corre en el job `test-frontend` de CI con el resto de vitest: sin red ni claves.

Para sumar un caso: un JSON con `id` (`plan-` o `stop-` más `valid`, `invalid`, `edge` o `injection`), `note`,
`stage`, `window` (plan) o `stop` y `chunk` (stop), `output` (texto, u objeto que se serializa) y `expect`.

## Pendiente

- Las otras etapas (preguntas, ruta, hotel, ajuste de ruta) siguen con su forma en texto y su validador propio.
- Medir con claves reales la tasa de respuestas válidas al primer intento con y sin esquema (experimento de I-2).
