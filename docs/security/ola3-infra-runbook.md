# Runbook: activar la ola 3 de infraestructura (runners, consola de admin por tailnet, QA con LLM)

Auditoría 2026-12-12 (`docs/audits/2026-12-12-auditoria-completa/`), hallazgos A1, OPS-01, OPS-03,
OPS-04, IDP-04, A3, AI-01, AI-02, AI-03 y OPS-06. Rama `wip/ola3-k`.

Todo lo de esta ola está **preparado en el repo y no aplicado**: nadie tocó el servidor, Keycloak,
Tailscale, los runners ni los secretos de GitHub. Este documento es lo que tenés que hacer vos, en
orden de prioridad, con cómo verificar cada paso y cómo volver atrás.

| Prioridad | Cambio | Commit | Hallazgos | Qué hacés vos |
|---|---|---|---|---|
| 1 | PR y Dependabot en runners de GitHub; self-hosted sólo para `main`; `npm ci --ignore-scripts`; cooldown de Dependabot | `2739d34` | A1, OPS-01, OPS-04 (OPS-03 en parte) | Mergear y comprobar dónde corre cada job (sección 1) |
| 1 | Keycloak de CI escucha sólo en loopback | `275e4d8` | IDP-04 | Nada; verificar la primera corrida (sección 2) |
| 2 | Consola de admin de Keycloak sólo por un listener de la tailnet; 404 siempre en el sitio público | `e86d28f` | A3 (y la parte de OPS-01 que pasaba por el header) | Deploy, `tailscale serve`, Frontend URL del realm `master`, prueba externa (sección 3) |
| 3 | Workflow de QA con LLM partido en `analyze` (sin escritura) y `publish` (sin secretos) | `372f0db` | AI-01, AI-02, AI-03, OPS-06 | Variable `QA_IDP_ORIGIN`, permisos por defecto, limpieza (sección 4) |

Las prioridades siguen el orden del README de la auditoría ("Esta semana", puntos 1, 4 y 5).

Antes de empezar: la rama es local. Abrí un PR de `wip/ola3-k` contra `main`. Ese mismo PR ya es la
primera prueba de la sección 1: sus jobs tienen que correr en runners de GitHub.

---

## 1. Runners: el código no confiable sale del host de producción (A1, OPS-01, OPS-04)

### Qué cambió

- Cada `runs-on` de `ci.yml`, `security.yml`, `keycloak-flow.yml` y `visual-baselines.yml` que podía
  caer en el self-hosted lo elige (`vars.RUNNER_LIGHT` o
  `vars.RUNNER`) **sólo** si se dan las cuatro cosas: ref `refs/heads/main`, actor distinto de `dependabot[bot]` y evento `push`,
  `schedule` o `workflow_dispatch`. Todo lo demás (cualquier PR, cualquier rama de Dependabot, ramas
  feature) cae en `ubuntu-latest`. Los workflows de deploy y el de QA ya corrían en runners de GitHub;
  sólo cambia su `npm ci`.
- Toda instalación (`npm ci`, `npm i`, `npx --yes`) corre sin scripts de instalación
  (`--ignore-scripts` o `npm_config_ignore_scripts`). Los navegadores de Playwright se instalan en su
  paso explícito.
- `.github/dependabot.yml`: `cooldown` de 7 días (30 para una mayor de npm) antes de proponer una
  versión.
- Guardado por `frontend/tests/workflows-runner-trust.test.ts`: evalúa la expresión de cada job contra
  un PR, un PR de Dependabot y una rama feature, y falla si alguno cae en el self-hosted.

### Qué hacés

1. Revisá el PR y mergealo. No hay secretos ni variables nuevas: `RUNNER` y `RUNNER_LIGHT` siguen
   igual (`docs/CI-COST.md`).
2. Recomendado, en GitHub (Settings > Actions > General):
   - "Fork pull request workflows from outside collaborators": "Require approval for all outside
     collaborators". El repo es público.
   - "Workflow permissions": "Read repository contents and packages permissions". Los workflows piden
     lo que necesitan por job.
3. Recomendado, en el servidor (no está en el repo; es la mitigación de corto plazo de OPS-01):
   reglas nftables por UID para que `gh-runner` no llegue a `127.0.0.1:28080`, `28081`, `28082` ni a
   la tailnet o la LAN, y sandbox de red en `travelmap-runner.service`. El bloque sugerido está en
   `10-infra-ci-supply-chain.md`, OPS-01; agregale el puerto nuevo `28082` (sección 3).

### Cómo verificás

- En el PR: cada job muestra "Runner name: GitHub Actions ..." en "Set up job". Ninguno dice
  `travelmap-ci` ni `travelmap-light`.
- Después del merge, el push a `main`: los jobs vuelven a tu servidor (`travelmap-ci` /
  `travelmap-light`).
- El próximo PR de Dependabot: runners de GitHub, y la versión propuesta tiene al menos 7 días.
- `npm ci` en los logs aparece con `--ignore-scripts`.

### Cómo volvés atrás

- Si un job de `main` falla en el self-hosted por algo de este cambio: `git revert 2739d34` en un PR.
  Devuelve los PR al servidor de producción; no lo dejes así más que lo necesario.
- Si preferís que todo corra en GitHub mientras investigás: borrá las variables `RUNNER` y
  `RUNNER_LIGHT` (la próxima corrida es GitHub-hosted), como dice `docs/SELF-HOSTED-RUNNER.md`.

### Lo que no resuelve (OPS-03)

Los PR ya no tocan el runner persistente, así que el camino realista para envenenar la caché de
imágenes, `~/.cache/ms-playwright` o una unidad de usuario se cierra. Quedan pendientes, sin preparar
en esta ola: verificar el digest al reusar imágenes en `scripts/ci/docker-pull-retry.sh`, un hook
post-job que limpie `_work`, la caché y las imágenes, y el runner efímero con JIT config. Un push a
`main` sigue corriendo en el host de producción.

---

## 2. Keycloak de CI sólo en loopback (IDP-04)

### Qué cambió

`scripts/ci/keycloak-flow.sh` arranca Keycloak con `KC_HTTP_HOST=127.0.0.1` y, cuando queda
healthy, `assert_loopback_only` lee los sockets del contenedor y hace fallar el job si el puerto HTTP
o el de management escuchan fuera de loopback.

### Qué hacés

Nada. Llega con el merge de la sección 1.

### Cómo verificás

En la primera corrida de `keycloak-flow.yml`, el paso `scripts/ci/keycloak-flow.sh start` imprime
"Keycloak listens on loopback only (ports ...)" y el job sigue verde. Si en cambio aparece el aviso
"could not read the Keycloak container's sockets: loopback check skipped", el chequeo no corrió en ese
runner: revisá el log de ese paso antes de confiar en el resultado.
Si querés comprobarlo a mano durante un job en tu servidor: `ss -ltn` no muestra el puerto de ese
Keycloak en `0.0.0.0` ni en la IP de la tailnet.

### Cómo volvés atrás

`git revert 275e4d8`. Sólo si el job falla por el chequeo y no por Keycloak; en ese caso mirá primero
qué dirección reportó.

---

## 3. Consola de admin de Keycloak sólo por la tailnet (A3)

### Qué cambió

| | Antes | Ahora |
|---|---|---|
| `https://<PUBLIC_HOST>/auth/admin*` y `/auth/realms/master*` | 404, salvo `Tailscale-User-Login` igual a tu login | 404 siempre, con cualquier header; también cualquier `/auth` con `;` (`/auth/admin;x/` pasaba el matcher y Keycloak lo servía) |
| Dónde vive el gate por login | dentro del sitio público (`keycloak_routes`) | sitio aparte de Caddy `:8081`, publicado en `127.0.0.1:28082` (`KC_ADMIN_PROXY_PORT`) |
| Cómo llegás a la consola | `https://<PUBLIC_HOST>/auth/admin/` desde la tailnet | `https://<PUBLIC_HOST>:9443/auth/admin/` (`KC_ADMIN_TAILNET_PORT`), sólo por `tailscale serve`, nunca Funnel |
| `KC_HOSTNAME_ADMIN` con el gate encendido | `https://<PUBLIC_HOST>/auth` | `https://<PUBLIC_HOST>:9443/auth` |

`deploy.sh` rechaza `KC_ADMIN_TAILNET_PORT` igual a 443, 8443 o 10000 (los puertos que Funnel puede
abrir) y un mismo puerto en dos de `PROXY_PORT`, `KC_ADMIN_PORT` y `KC_ADMIN_PROXY_PORT`. Los scripts
(`keycloak-apply.sh`, `backup.sh`, `add-user.sh`, `status.sh`) siguen hablando con
`127.0.0.1:28081`, sin cambios.

**Por qué hace falta el Frontend URL del realm `master`.** `docs/SELF-HOSTING.md` ("Admin console")
midió que la consola carga en la URL de `KC_HOSTNAME_ADMIN`, pero `keycloak-js` hace el login y el
iframe de 3p-cookies contra `authServerUrl`, que es la URL frontend del realm `master` (por defecto
`KC_HOSTNAME`, la pública). Como la pública ahora responde 404 para `master` sin excepción, la consola
no puede iniciar sesión hasta que el realm `master` tenga como Frontend URL
`https://<PUBLIC_HOST>:9443/auth`. Ese atributo no lo maneja Terraform (`master-passkeys.tf` ignora
`attributes`), así que es un paso manual. `smoke.sh` avisa con un `[WARN]` mientras el issuer de
`master` no sea esa URL. **No verificado contra un Keycloak real**: que la consola complete el login
de punta a punta con esta combinación. El paso 6 lo comprueba y la vuelta atrás está abajo.

Sigue pendiente de A3, sin preparar en esta ola: exigir MFA en el realm `master` (passkeys con
`master_passkeys_enabled`, MASTER-PASSKEY-01 en `docs/SELF-HOSTING.md`, o la acción requerida de OTP).

### Qué hacés (en el servidor, con el PR mergeado)

1. Traé el código y desplegá. El hash del gate cambia, así que el proxy se recrea, y Keycloak también
   porque cambia `KC_HOSTNAME_ADMIN`:

   ```bash
   cd deploy/selfhost
   git pull
   ss -ltn | grep -E ':(28080|28081|28082)\b'   # 28082 tiene que estar libre (o ser nuestro)
   ./scripts/deploy.sh --no-build
   ```

   Desde este momento A3 está cerrado: el sitio público devuelve 404 para la consola con cualquier
   header. La consola por la tailnet todavía no anda (pasos 2 y 3).

2. Exponé el listener sólo dentro de la tailnet:

   ```bash
   sudo tailscale serve --bg --https=9443 http://127.0.0.1:28082
   tailscale serve status    # 9443 -> http://127.0.0.1:28082, y 443 -> 127.0.0.1:28080 como antes
   tailscale funnel status   # Funnel sólo en 443; 9443 no aparece como Funnel
   ```

   Nunca corras `tailscale funnel` sobre 9443 ni sobre 28082. Si cambiaste los puertos en `.env`,
   usá los tuyos.

3. Fijá el Frontend URL del realm `master` con `kcadm.sh` dentro del contenedor (la consola todavía no
   puede iniciar sesión, por eso no se hace desde ahí):

   ```bash
   docker exec -it travelmap-keycloak /opt/keycloak/bin/kcadm.sh config credentials \
     --server http://localhost:8080/auth --realm master --user <OWNER_ADMIN_USERNAME>   # pide la contraseña
   docker exec travelmap-keycloak /opt/keycloak/bin/kcadm.sh update realms/master \
     -s 'attributes.frontendUrl=https://<PUBLIC_HOST>:9443/auth'
   ```

   El contenedor se llama `<COMPOSE_PROJECT_NAME>-keycloak` (`travelmap-keycloak` por defecto).

4. Verificá en el servidor:

   ```bash
   curl -s http://127.0.0.1:28081/auth/realms/master/.well-known/openid-configuration \
     | python3 -c 'import json,sys; print(json.load(sys.stdin)["issuer"])'
   # https://<PUBLIC_HOST>:9443/auth/realms/master
   ./scripts/smoke.sh
   ./scripts/status.sh
   ./scripts/keycloak-apply.sh --dry-run    # el plan no cambia nada por esto
   ```

   `smoke.sh` tiene que mostrar, sin `FAIL`:
   - "admin console and master realm: 404 on the public URL and the local proxy even with the owner's
     Tailscale-User-Login; on the tailnet admin listener 404 without it, served with it";
   - "master realm issuer is the tailnet admin URL".

   `status.sh` muestra el listener de la tailnet con 404 sin identidad y el proxy público con 404 aun
   con tu identidad. El issuer del realm `japan-trip` no cambia.

5. Prueba de header falsificado desde **afuera** de la tailnet (celular con datos móviles y Tailscale
   apagado, u otra red). Como cambiaron el gate y el proxy, borrá antes `FORGED_HEADER_TEST_DONE` en
   `.env`:

   ```bash
   KC_ADMIN_VIA_TAILSCALE=true KC_ADMIN_TAILSCALE_LOGIN=<tu login> PUBLIC_HOST=<PUBLIC_HOST> \
     ./scripts/smoke.sh --public-only
   curl -sk -o /dev/null -w '%{http_code}\n' --max-time 10 https://<PUBLIC_HOST>:9443/auth/admin/
   # 000: desde afuera el puerto 9443 no existe
   ```

   Cuando pase, anotá la fecha: `FORGED_HEADER_TEST_DONE=YYYY-MM-DD` en `.env`.

6. En un dispositivo de tu tailnet (de un usuario, no etiquetado): abrí
   `https://<PUBLIC_HOST>:9443/auth/admin/` e iniciá sesión en `master` con tu cuenta
   `OWNER_ADMIN_*`. En las herramientas de desarrollo no debería haber ningún pedido a
   `https://<PUBLIC_HOST>/auth/realms/master` (sin `:9443`). Si tenés passkeys en `master`, probá
   también ese login.

### Cómo volvés atrás

De menor a mayor:

- **La consola por la tailnet no inicia sesión** (A3 sigue cerrado): `KC_ADMIN_VIA_TAILSCALE=false`
  en `.env` y `./scripts/deploy.sh --no-build`. La consola queda cerrada para todos y `kcadm.sh` en el
  contenedor sigue andando. Para el Frontend URL de `master`, vacialo y comprobá con el `curl` del
  paso 4 que el issuer vuelve a la URL pública:

  ```bash
  docker exec travelmap-keycloak /opt/keycloak/bin/kcadm.sh update realms/master -s 'attributes.frontendUrl='
  ```

  Y sacá el serve: `sudo tailscale serve --https=9443 off`.
- **El listener o un puerto chocan con otra cosa**: cambiá `KC_ADMIN_PROXY_PORT` o
  `KC_ADMIN_TAILNET_PORT` en `.env` (nunca 443, 8443 ni 10000), `./scripts/deploy.sh --no-build`, y
  repetí los pasos 2 a 4 con los puertos nuevos.
- **Volver al gate por header en el nombre público** (reabre A3; sólo si lo anterior no alcanza):
  `git revert e86d28f`, desplegar, vaciar el Frontend URL de `master` y sacar el serve de 9443.

### Documentación que queda desactualizada

`docs/SELF-HOSTING.md`, sección "Admin console" > "Option A", todavía describe el gate por header en
el nombre público y la URL `https://<PUBLIC_HOST>/auth/admin/`. No se tocó en esta rama; actualizala
cuando este cambio esté activo, con lo de esta sección.

---

## 4. Workflow de QA con LLM partido en dos jobs (AI-01, AI-02, AI-03, OPS-06)

### Qué cambió

- `permissions: {}` a nivel de workflow.
- `analyze` (`contents: read`, `issues: read`): Playwright contra el sitio y Gemini. Tiene sólo
  `QA_USERNAME`, `QA_PASSWORD` y `GEMINI_API_KEY`. Sube únicamente `qa-findings.json`, validado contra
  un esquema cerrado, con 3 días de retención. Ya no sube capturas ni telemetría.
- `publish` (`issues: write`, `contents: read`): sin secretos, no instala nada, valida el JSON otra vez
  y abre como máximo 5 issues con el texto citado y la etiqueta `qa-bot`.
- No hay commit, push ni PR, y el informe del modelo no vuelve al próximo prompt.
- `workflow_dispatch` recibe un objetivo con nombre (`pages`, en `scripts/qa/targets.mjs`), no una URL.
  Las credenciales de QA sólo se tipean en una página https del host de la variable `QA_IDP_ORIGIN`.
- La clave de Gemini va en el header `x-goog-api-key`, no en la URL.

### Qué hacés (Settings > Secrets and variables > Actions)

1. **Variable nueva** `QA_IDP_ORIGIN`: el origen https del Keycloak donde la cuenta de QA inicia
   sesión, por ejemplo `https://<PUBLIC_HOST>` (sin path). Sin ella, `analyze` no tipea las
   credenciales en ningún lado y audita sólo lo público.
2. **Secretos** (los mismos nombres de antes, no hay que renombrar): `QA_USERNAME` y `QA_PASSWORD` de
   una cuenta sintética con datos sintéticos, y `GEMINI_API_KEY` de un proyecto de Google Cloud con
   facturación activa (en el nivel pago los prompts y capturas no se usan para entrenar).
3. Settings > Actions > General: "Workflow permissions" en sólo lectura (lo mismo que en la sección 1),
   y "Allow GitHub Actions to create and approve pull requests" apagado: este workflow ya no abre PRs.
4. Limpieza de lo que dejó la versión anterior: cerrá los PR abiertos y borrá las ramas `qa/audit-*`,
   y borrá los artifacts de corridas viejas (capturas de páginas con sesión iniciada, 30 días de
   retención) desde la pestaña Actions.

### Cómo verificás

- Actions > "QA Continuous UX/UI Audit" > Run workflow, target `pages`.
- En "Set up job" de cada job, la sección "GITHUB_TOKEN Permissions" muestra `Contents: read` e
  `Issues: read` en `analyze`, y `Contents: read` e `Issues: write` en `publish`.
- El único artifact es `qa-findings`, con vencimiento a 3 días.
- `publish` abre a lo sumo 5 issues con etiqueta `qa-bot`; no aparece ninguna rama ni PR nuevo.
- Si el log de `analyze` dice "QA_IDP_ORIGIN not configured", falta el paso 1.

### Cómo volvés atrás

- Pausar: Actions > el workflow > "Disable workflow".
- Volver al workflow anterior: `git revert 372f0db`. Reabre AI-01 a AI-03 y OPS-06 (token de
  escritura con salida de un LLM, push forzado y reinyección del informe); no lo recomiendo.

---

## Resumen de verificaciones automáticas

| Qué | Dónde |
|---|---|
| Ningún job de PR, Dependabot o rama feature cae en el self-hosted; toda instalación sin scripts | `frontend/tests/workflows-runner-trust.test.ts` |
| El chequeo de loopback de Keycloak de CI | `frontend/tests/workflows.test.ts` |
| Permisos, secretos por job, artifact y objetivo del workflow de QA | `frontend/tests/workflows-qa-audit.test.ts`, `scripts/qa/*.test.mjs` |
| Ningún sitio público importa el gate ni lee `Tailscale-User-Login`; `:8081` sólo en 127.0.0.1; puertos y validaciones | `deploy/selfhost/tests/scripts.test.sh` |
| Cada path de admin en el sitio público: 404 sin llegar a Keycloak con 12 headers forjados y 16 variantes de escritura; el listener de la tailnet exige el login | `deploy/selfhost/tests/frontend-static.test.sh` (con un binario de Caddy, como en CI) |
| En producción, en cada corrida: header falsificado contra la URL pública, ambos listeners, issuer de `master` | `deploy/selfhost/scripts/smoke.sh`, `status.sh` |
