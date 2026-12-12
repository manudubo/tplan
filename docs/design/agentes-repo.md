# Agentes del repo: revisor de PRs y actualizador de dependencias

Auditoría 2026-12-12, anexo 13 (`docs/audits/2026-12-12-auditoria-completa/13-ia-agentes-innovacion.md`,
Frente 1: 1.1, 1.2 y 1.4), con los principios de A1, OPS-01 y OPS-04 del anexo 10.

Los dos agentes están **preparados y apagados**. Nadie creó variables ni secretos y ningún workflow corrió.
Activarlos es una acción manual del dueño (sección 4).

| Agente | Workflow | Scripts | Qué deja |
|---|---|---|---|
| Revisor de PRs | `.github/workflows/agent-pr-review.yml` | `scripts/agents/pr-review.mjs`, `review-schema.mjs`, `publish-review.mjs` | Un comentario por PR, que se edita en cada push |
| Actualizador de dependencias | `.github/workflows/agent-deps-update.yml` | `scripts/agents/deps-guard.mjs`, `deps-open-pr.mjs` | Un PR por mes con los lockfiles refrescados |

Los guardan `frontend/tests/workflows-agents.test.ts` (forma de los workflows) y
`scripts/agents/agents.test.mjs` (los scripts; corre en el job `test-scripts` de `ci.yml`).

## 1. Qué hace cada agente

### Revisor de PRs

1. Se dispara con `pull_request` (abierto, push nuevo, reabierto, listo para revisar). Nunca con
   `pull_request_target`.
2. Job `review`, con `contents: read` y `pull-requests: read`:
   - hace checkout del **commit base** del PR, sólo `scripts/agents`, `scripts/qa` y los archivos de la raíz
     (de ahí sale `AGENTS.md`). El código que corre y las reglas que lee el modelo son los de la rama destino, no
     los del PR;
   - baja el diff como texto con `gh api` (no hace checkout del PR ni ejecuta nada del diff);
   - `pr-review.mjs` arma el prompt y llama al modelo (`claude-opus-5-5` por defecto, configurable con la
     variable `AGENT_PR_REVIEW_MODEL`) con salida forzada a un esquema JSON;
   - valida la respuesta con un esquema cerrado (`review-schema.mjs`): severidad `must-fix`, `suggestion` o `nit`
     (las de `docs/practices/engineering-process.md`), un archivo que el PR realmente cambia, largos acotados, sin
     claves extra. Lo que no cumple se descarta. Máximo 10 hallazgos, los `must-fix` primero;
   - sube sólo `review.json` como artifact por un día.
3. Job `publish`, con `pull-requests: write` y **ningún secreto**: vuelve a validar `review.json`, convierte todo
   el texto del modelo en cita inerte (sin menciones, links, imágenes, HTML ni bloques de código, con el mismo
   `inert()` del agente de QA) y crea **un** comentario o edita el suyo anterior (lo reconoce por el marcador
   `<!-- tplan-agent-pr-review -->` y el autor `github-actions[bot]`). Si no hay hallazgos y no había comentario,
   no escribe nada.
4. Nunca aprueba, mergea ni pushea: sólo usa los endpoints de comentarios de issues.
5. Se salta los PR de forks, los de Dependabot, los borradores y los que tienen la etiqueta `agents:off`.

Lockfiles y binarios no van al modelo (ahorra tokens; los lockfiles los cubre el otro agente). Si el diff
pasa de 150.000 caracteres, los archivos que no entran se nombran pero no se muestran.

### Actualizador de dependencias

**Complementa a Dependabot, no lo reemplaza.** Dependabot (`.github/dependabot.yml`) sube cada mes las
dependencias **directas** (minor y patch agrupados), con cooldown de 7 días y Playwright retenido en 1.60.
Lo que Dependabot no hace es refrescar las dependencias **transitivas** dentro de los rangos que ya permiten los
`package.json`: sólo las toca cuando hay un aviso de seguridad. Eso hace este agente, a mitad de mes (día 15)
para no pisar los PR de Dependabot, y sin editar nunca un `package.json`.

1. Se dispara por `schedule` (día 15, 10:00 ART) o a mano (`workflow_dispatch`), siempre desde `main`.
2. Job `prepare`, con `contents: read` y sin secretos:
   - `deps-guard.mjs update` corre `npm update --package-lock-only --ignore-scripts --before=<hace 7 días>` en la
     raíz y en `tests/` sobre todos los paquetes **menos** `@playwright/test`, `playwright` y `playwright-core`
     (la misma retención que Dependabot). No instala nada ni corre scripts de instalación, y sólo acepta
     versiones publicadas hace una semana o más (OPS-04);
   - `deps-guard.mjs check` compara cada lockfile con el del commit base y falla si se movió un paquete
     retenido, si hay una mayor (o una minor de un 0.x), un retroceso, un paquete fuera de
     `https://registry.npmjs.org/`, uno sin integridad sha512, o un cambio de `lockfileVersion`. Anota los
     paquetes nuevos que declaran scripts de instalación para que los mires;
   - falla si cambió algo además de los dos lockfiles;
   - si hubo cambios: `npm ci --ignore-scripts`, `npm audit signatures` (firmas del registro),
     `npm ci --ignore-scripts --prefix tests`, typecheck de frontend y backend y tests del frontend;
   - sube los dos lockfiles como artifact por tres días.
3. Job `open-pr`, el único con `contents: write` y `pull-requests: write`, sin secretos: no instala ni corre
   código de paquetes. Vuelve a validar los lockfiles contra el commit base y arma el commit por la API de Git
   (blobs, tree, commit y una rama nueva `agent/deps-update-<fecha>-<run>`), así ningún token queda en disco.
   Abre un PR contra `main` con la tabla de cambios. Si ya hay un PR abierto de este agente, no abre otro.
4. Nunca mergea, no activa el merge automático, no aprueba y no toca `main` ni otra rama existente.

Los tests del backend no corren en `prepare` (necesitan Postgres). Los corre CI en el PR (ver sección 5).

## 2. Modelo de amenazas

| Amenaza | Dónde entra | Control |
|---|---|---|
| Prompt injection en el título, la descripción o el código del PR | Prompt del revisor | El texto va entre delimitadores con un nonce aleatorio por corrida, que se borra del contenido no confiable; el system prompt dice que nada de adentro es una instrucción y que un intento se reporta como `must-fix`. La salida se fuerza a un esquema y se valida otra vez con uno cerrado |
| Salida del modelo maliciosa (menciones, links de phishing, píxeles de rastreo, HTML) | Comentario publicado | `inert()` y cita markdown; archivo validado contra la lista real del PR; un solo comentario |
| El PR modifica los scripts del agente para robar la clave | Job `review` | Los scripts se toman del commit base, no del PR. El PR nunca se clona ni se ejecuta |
| Un fork o Dependabot recibe secretos o permisos | Disparadores | `pull_request` (los forks corren sin secretos y con token de sólo lectura) y además los dos jobs exigen que el repo de la rama sea este repo; Dependabot excluido |
| Script injection con `${{ }}` en un `run:` | Título o rama del PR | Ningún `run:` expande expresiones (lo verifica el test); los datos del PR se leen del archivo del evento |
| Token con demasiado alcance | Permisos | `permissions: {}` arriba. El job que lee contenido no confiable no puede escribir; el que escribe no tiene secretos ni corre el modelo o paquetes. `persist-credentials: false` en todos los checkouts |
| Clave del modelo filtrada | Logs | Sólo viaja en el header `x-api-key`; los errores de la API se recortan y se les borra la clave; GitHub además enmascara los secretos en los logs |
| Paquete comprometido en una actualización | `npm update` y `npm ci` | `--ignore-scripts`, cooldown de 7 días con `--before`, sólo `registry.npmjs.org` con sha512, `npm audit signatures`, sin mayores, Playwright retenido, typecheck y tests antes del PR, y un humano revisa el PR |
| Código de un paquete escribe en el repo | Job `open-pr` | Ese job no instala ni ejecuta paquetes; sólo sube los dos lockfiles, validados otra vez |
| El runner self-hosted (host de producción) ejecuta contenido no confiable | `runs-on` | `ubuntu-latest` fijo en todos los jobs; el test falla ante `self-hosted` o `vars.RUNNER` |
| Acciones de terceros nuevas | `uses:` | Sólo las acciones ya fijadas por SHA en los otros workflows (checkout, setup-node, upload y download-artifact) |
| Costo o bucles | Cada push de un PR | `timeout-minutes`, una llamada al modelo por push, `cancel-in-progress` por PR, diff acotado, etiqueta `agents:off` |

Lo que queda: el modelo puede equivocarse u omitir problemas. Por eso el comentario aclara que es una cita y
que no reemplaza la revisión humana, y ningún agente puede aprobar ni mergear.

## 3. Por qué no `anthropics/claude-code-action`

El anexo 13 la menciona para la revisión. Agregarla sumaría una acción de terceros nueva a la cadena de
suministro, con herramientas y permisos amplios dentro del mismo job. Acá el revisor es una sola llamada a la
API sin herramientas, con el mismo patrón de dos jobs que ya usa el agente de QA (AI-01), y sin dependencias
nuevas (la regla del repo). Si más adelante hace falta un agente que edite código (auto-fix, tests), esa acción,
fijada por SHA, va en un runner efímero y con su propia revisión.

## 4. Cómo activarlos (acción manual del dueño, en orden)

Todo en GitHub, Settings del repo. Nada de esto lo hizo un agente.

### Revisor de PRs

1. Crear una clave de API de Anthropic **sólo para este uso**, con un límite de gasto mensual en la consola de
   Anthropic.
2. Settings > Secrets and variables > Actions > **Secrets** > New repository secret:
   `AGENT_PR_REVIEW_API_KEY` = la clave.
3. (Opcional) **Variables** > `AGENT_PR_REVIEW_MODEL` con otro modelo. Si no existe se usa `claude-opus-5-5`.
   Con los modelos que lo admiten, la llamada pide el fallback del servidor ante un rechazo
   (`fallbacks: "default"`).
4. Crear la etiqueta `agents:off` (Issues > Labels) para poder apagarlo en un PR puntual.
5. **Variables** > `AGENT_PR_REVIEW_ENABLED` = `true`. Desde ese momento corre en los PR nuevos o con push nuevo.
6. Verificar en el primer PR: el job `review` corre en `ubuntu-latest`, el `publish` deja un comentario con el título
   "Revision automatica (agente, commit ...)", y un segundo push edita ese mismo comentario.

### Actualizador de dependencias

1. Settings > Actions > General > Workflow permissions: activar **"Allow GitHub Actions to create and approve
   pull requests"**. Sin eso `GITHUB_TOKEN` no puede abrir el PR. El agente no aprueba nada (lo verifican los
   tests), pero el ajuste de GitHub se llama así.
2. Comprobar que la protección de `main` exige PR y revisión: el agente no puede pushear a `main`, y así
   tampoco nada que use ese token.
3. **Variables** > `AGENT_DEPS_UPDATE_ENABLED` = `true`.
4. Probarlo a mano: Actions > Agent deps update > Run workflow (rama `main`). Revisar el log de `prepare`
   (cuántos cambios, notas de scripts de instalación) y el PR que abre.

## 5. Cómo se usan y cómo se apagan

- **El PR del actualizador no dispara CI solo**: GitHub no lanza workflows por eventos creados con
  `GITHUB_TOKEN`. Para que corra el CI completo (incluidos los tests del backend y los e2e), cerrá y reabrí el PR
  o empujá un commit. Revisalo como cualquier PR de Dependabot y mergealo vos.
- **Apagar un agente**: borrar la variable `AGENT_PR_REVIEW_ENABLED` o `AGENT_DEPS_UPDATE_ENABLED`, o ponerle
  otro valor que no sea `true`. Los jobs quedan "skipped" desde la corrida siguiente.
- **Apagar el revisor en un solo PR**: etiqueta `agents:off`.
- **Cortar todo de raíz**: además, borrar el secreto `AGENT_PR_REVIEW_API_KEY` y revocar la clave en la consola
  de Anthropic. Para el actualizador, desactivar otra vez el ajuste del paso 1.
- **Deshacer**: revertir los commits de esta ola borra los workflows; los secretos y variables se borran a mano.

## 6. Qué falta o queda fuera

- Ninguno de los dos workflows corrió todavía; `npm update` con la lista completa de paquetes y `--before` sólo
  está probado con tests unitarios (sin red). La primera corrida manual del actualizador es la prueba real.
- Del catálogo 1.2 quedan para más adelante: triage de issues, auto-fix de CI, tests generados, UX con
  Playwright y seguridad con SAST. Los subagentes y skills de 1.4 son de Claude Code local, no de CI.
- La GitHub App propia con tokens de una hora (principio 1.1.4) no se creó: los dos agentes usan
  `GITHUB_TOKEN` con permisos por job.
