# Infraestructura, CI/CD y cadena de suministro

Revisé el kit de self-hosting (`deploy/selfhost/`: compose, Caddy, Keycloak, runner, systemd, backups, scripts y sus tests), los scripts de CI y QA (`scripts/`), los 9 archivos de `.github/`, `contracts/`, `config/`, `.claude/` y los archivos de configuración de la raíz.

El kit está muy por encima del promedio de un proyecto personal. Tiene acciones pinneadas por SHA, descargas verificadas con SHA-256, un runner rootless con un usuario dedicado, Caddy con `admin off` y `trusted_proxies` estricto, guardas contra `terraform destroy`, purgas que fallan cerradas y una suite de tests de shell de más de 2000 líneas.

El problema estructural es otro: **el CI de cada push, PR y bump de Dependabot corre en el mismo servidor de producción** (`docs/SELF-HOSTED-RUNNER.md` lo dice: "15 GB RAM shared with the production stack"). Ese código ve por loopback el Keycloak de producción, un gate de admin que se abre con un header forjable y, mientras corren, los tokens de admin del realm master en la línea de comandos. Encima, el runner es persistente y comparte caché de imágenes entre jobs.

El segundo eje son los backups. La copia off-site sale sin cifrar con `.env` y el state de Terraform adentro, y nunca rota, lo que contradice la promesa de borrado.

El tercero es la cadena de suministro. No hay provenance, SBOM ni firma. Las imágenes se construyen en el host de producción con tag `:local`, así que no hay imagen a la que volver. Además, `keycloak-apply.sh` reporta éxito aunque el `terraform apply` falle.

**Respuesta a la pregunta del brief sobre CI y el tema:**
- El job de CI `idp-flow` (`scripts/ci/keycloak-flow.sh`) **no** tiene el problema del tema: monta todos los temas.
- `scripts/ci/local-real-stack.sh:137-138` sí enlaza sólo `japan-trip`. Lo mismo pasa con `smoke.sh:81` y con el fake del smoke, que leen los mensajes del tema v1.
- La dependencia de `registry.terraform.io` **sí** existe en CI (`.github/workflows/keycloak-flow.yml:101`, `scripts/ci/keycloak-flow.sh:245`) y en producción (`deploy/selfhost/scripts/keycloak-apply.sh:329-330`). En ningún lado hay mirror ni caché de providers (ver OPS-08).

## Hallazgos

Conteo: Crítico 0, Alto 4, Medio 14, Bajo 10, Info 3. Ninguno es Crítico porque, según `docs/SELF-HOSTED-RUNNER.md:13`, el repo es privado y los PR de forks están apagados. Si el repo pasa a ser público o se suma un colaborador externo, OPS-01 y OPS-03 suben a Crítico.

### Alto

#### OPS-01. El CI corre en el host de producción y ve la superficie de administración de Keycloak por loopback
- **Dónde:**
  - `.github/workflows/ci.yml:29,47,106,118,131,143,180,192,311,368,416` (`runs-on: vars.RUNNER_LIGHT || vars.RUNNER`), además de `security.yml` y `keycloak-flow.yml`.
  - `deploy/selfhost/docker-compose.prod.yml:229` (`127.0.0.1:${KC_ADMIN_PORT:-28081}:8080`) y `:254` (`127.0.0.1:${PROXY_PORT:-28080}:80`).
  - `deploy/selfhost/scripts/lib/common.sh`, función `kc_admin_gate_content`: confía en `Tailscale-User-Login`.
  - `deploy/selfhost/tests/frontend-static.test.sh:278-279` prueba que un request desde 127.0.0.1 con ese header llega al admin.
  - `deploy/selfhost/tests/scripts.test.sh:1156` ("The CI host may be the production server itself").
  - `deploy/selfhost/runner/travelmap-runner.service`: sin `IPAddressDeny=`, `RestrictAddressFamilies=` ni `ProtectHome=`.
- **Por qué importa:** los pasos `run:` de un job no corren dentro de contenedores. Corren como `gh-runner` en el namespace de red del host, así que cualquier código que ejecute un job (un `postinstall` de npm de un bump de Dependabot, una dependencia transitiva comprometida, un PR propio con un bug) puede:
  1. Pegarle a `127.0.0.1:28081`, que es Keycloak completo: consola, realm master y admin API, sin el gate de Caddy. Queda a una contraseña de distancia, y a fuerza bruta si el realm master no tiene protección contra fuerza bruta.
  2. Pasar el gate de `127.0.0.1:28080` forjando `Tailscale-User-Login`. El gate asume que sólo `tailscale serve` llega a ese puerto, y eso deja de ser cierto con un proceso no confiable en la misma máquina.
  3. Leer los tokens de admin de OPS-05 desde `/proc/*/cmdline`.
  4. Alcanzar el tailnet y la LAN: `docs/SELF-HOSTED-RUNNER.md` lo reconoce en "Not a VM".
  5. Dejar sin memoria a la producción (12 cores y 15 GB compartidos, OPS-18).

  El `.env` con `chmod 600` y el socket de Docker inaccesible son buenas barreras, pero no cubren la red.
- **Cómo arreglarlo:**
  - **Corto plazo, en el host.** Cortá el loopback de producción para el usuario del runner con nftables por UID y agregá sandbox de red a la unidad.
    ```bash
    # /etc/nftables.d/gh-runner.nft
    table inet ghrunner {
      chain out {
        type filter hook output priority 0; policy accept;
        meta skuid "gh-runner" ip daddr 127.0.0.1 tcp dport { 28080, 28081 } reject
        meta skuid "gh-runner" ip daddr { 100.64.0.0/10, 10.0.0.0/8, 172.16.0.0/12, 192.168.0.0/16 } reject
        meta skuid "gh-runner" ip6 daddr fd7a:115c:a1e0::/48 reject
      }
    }
    ```
    ```ini
    # travelmap-runner.service, [Service]
    ProtectHome=tmpfs
    BindPaths=/home/gh-runner
    RestrictAddressFamilies=AF_UNIX AF_INET AF_INET6 AF_NETLINK
    IPAddressDeny=100.64.0.0/10 192.168.0.0/16 10.0.0.0/8 172.16.0.0/12
    MemoryMax=6G
    CPUQuota=600%
    TasksMax=4096
    ```
    Medí primero que la caja rootless (slirp4netns) siga funcionando con `IPAddressDeny`, igual que hicieron con `InaccessiblePaths`.
  - **Gate.** Hacé que Caddy exija además que el request venga del socket de `tailscale serve`. Una opción es escuchar el bloque admin en un socket Unix (`bind unix//run/travelmap/admin.sock`) al que sólo apunta `tailscale serve`. Otra es validar la identidad contra la LocalAPI de Tailscale con `forward_auth` (como hace `tailscale nginx-auth`) en lugar de confiar en el header.
  - **Puerto 28081.** Sacalo del compose de producción o bindealo a un socket o netns aparte. Con `KC_ADMIN_VIA_TAILSCALE=true` no hace falta.
  - **Mediano plazo.** Sacá el CI del host de producción (ver "Propuestas": runner efímero en microVM).
- **Esfuerzo:** M (host y unidad) / L (mover el runner).

#### OPS-02. Backups off-site en texto plano con todos los secretos, y sin rotación (contradice la promesa de borrado)
- **Dónde:**
  - `deploy/selfhost/scripts/backup.sh:6` (copia `.env`), `:68` (`pg_dump` de app y Keycloak), `:77` (tar del state de Terraform), `:93` (`rclone copy` sin cifrado).
  - `deploy/selfhost/.env.example:310-313`: el ejemplo es `gdrive:travelmap-backups` y "backup.sh does NOT rotate the off-site copy".
  - `docker-compose.prod.yml:291`: el ledger de borrados no entra nunca en un backup.
- **Por qué importa:**
  - Un backup contiene todos los secretos de `.env`, el state de Terraform (que incluye la contraseña del owner admin y los client secrets), los hashes y credenciales de Keycloak y los datos personales de la app.
  - Sale sin cifrar a una cuenta de almacenamiento de consumo. Quien comprometa esa cuenta se lleva todo.
  - La retención `BACKUP_KEEP=14` que respalda la promesa de privacidad sólo vale localmente. Off-site, una cuenta borrada sobrevive para siempre.
  - El ledger no se respalda a propósito. Si se pierde el host y se restaura desde off-site, `replay-ledger.sh` no tiene qué reaplicar, así que **reviven las cuentas borradas**.
- **Cómo arreglarlo:** cifrá antes de salir con age (clave privada offline) o pasá a restic, con retención GFS que se aplique también off-site. Mandá el ledger cifrado junto al backup: es una lista de `sub` sin PII.
  ```bash
  # backup.sh, antes de rclone
  : "${BACKUP_AGE_RECIPIENT:?set BACKUP_AGE_RECIPIENT (age public key) in .env}"
  tar -C "$dest" -cf - . | age -r "$BACKUP_AGE_RECIPIENT" > "$tmp/$stamp.tar.age"
  rclone copy "$tmp/$stamp.tar.age" "$BACKUP_RCLONE_REMOTE/" --immutable
  rclone delete "$BACKUP_RCLONE_REMOTE/" --min-age "${BACKUP_OFFSITE_MAX_AGE:-30d}"
  ```
  Con restic, todo eso se reduce a `restic backup` más `restic forget --keep-daily 7 --keep-weekly 4 --prune`, con la contraseña del repo en un archivo `0400` fuera de `.env`. Sacá `.env` del backup diario: va en un sobre age aparte, sólo cuando cambia.
- **Esfuerzo:** M.

#### OPS-03. Runner persistente con estado compartido entre jobs: caché de imágenes y de navegadores envenenable
- **Dónde:**
  - `deploy/selfhost/runner/install.sh:36` (`RUNNER_EPHEMERAL` en 0 por defecto), `:147` (`loginctl enable-linger`), `:186`.
  - `scripts/ci/docker-pull-retry.sh:8,98-99`: si la imagen "already present", no la baja ni la verifica.
  - docker-tidy semanal.
  - `travelmap-runner.service`: `_work` se vacía sólo al arrancar el servicio.
  - `docs/SELF-HOSTED-RUNNER.md:221-226`.
- **Por qué importa:** un job comprometido (ver OPS-01) puede dejar persistencia que sobrevive al job:
  - reetiquetar `postgres:16.15-alpine` o `quay.io/keycloak/...` en el store rootless compartido, y el próximo job, incluido el de `main`, corre la imagen envenenada sin volver a bajarla;
  - modificar `~/.cache/ms-playwright`;
  - dejar un servicio de usuario systemd, que el linger mantiene vivo;
  - leer `.credentials`/`.runner` del runner y registrarse como runner del repo.
  
  Dos lanes en el mismo usuario y el mismo daemon comparten todo esto.
- **Cómo arreglarlo:**
  - Ya: verificá digest al reusar imágenes y pinneá cada imagen de CI por digest.
    ```bash
    # docker-pull-retry.sh: la imagen viene como name@sha256:...
    if docker image inspect "$image" >/dev/null 2>&1 \
       && [ "$(docker image inspect -f '{{index .RepoDigests 0}}' "$image")" = "$image" ]; then
      log "$image present, digest verified"; return 0
    fi
    ```
  - Agregá un hook post-job (`ACTIONS_RUNNER_HOOK_JOB_COMPLETED`) que haga `docker system prune -af --volumes`, vacíe `_work` y `~/.cache` salvo una caché de sólo lectura, y liste las unidades de usuario.
  - Destino: runner efímero con JIT config (`POST /repos/{o}/{r}/actions/runners/generate-jitconfig`) desde un wrapper que crea una microVM o contenedor por job (ver "Propuestas").
- **Esfuerzo:** M / L.

#### OPS-04. Las dependencias de cada PR y de cada bump de Dependabot ejecutan scripts de instalación en el host de producción
- **Dónde:**
  - `ci.yml:114,126,139,176,188,201-202,320-321,378-379,426-427` (`npm ci` sin `--ignore-scripts`).
  - `security.yml:70-73,97,123` y `keycloak-flow.yml:88-91`.
  - `.github/dependabot.yml:17-41` (npm mensual, minor y patch agrupados, sin `cooldown`).
- **Por qué importa:** los gusanos de npm de 2025 se propagaron exactamente por `preinstall`/`postinstall` en versiones patch. Un bump de Dependabot que llega como PR del mismo repo corre `npm ci` en el runner de producción **antes** de que alguien lo revise. Sin `cooldown`, una versión publicada hace horas entra en el PR del mes. Es la vía más realista para explotar OPS-01 y OPS-03.
- **Cómo arreglarlo:**
  ```yaml
  # dependabot.yml, en cada ecosistema
      cooldown:
        default-days: 7
        semver-major-days: 30
  ```
  ```ini
  # .npmrc (raíz y tests/)
  ignore-scripts=true
  ```
  Habilitá explícitamente sólo los paquetes que lo necesitan (por ejemplo `npm rebuild esbuild`, o `npx playwright install` como paso separado). Agregá `npm audit signatures` después de `npm ci` para exigir firmas del registro y provenance donde exista. Corré los PR de Dependabot en un runner hospedado por GitHub con esta condición:
  ```yaml
  runs-on: ${{ github.actor == 'dependabot[bot]' && 'ubuntu-24.04' || fromJSON(vars.RUNNER || '"ubuntu-latest"') }}
  ```
- **Esfuerzo:** S / M.

### Medio

#### OPS-05. Automatización con el bootstrap admin del realm master; tokens de admin en argv
- **Dónde:**
  - `docker-compose.prod.yml:224-225` (`KC_BOOTSTRAP_ADMIN_*` permanente en el env del contenedor).
  - `deploy/selfhost/scripts/keycloak-apply.sh:360` y `deploy/selfhost/scripts/add-user.sh:37`, ambos con `-H "Authorization: Bearer $token"`.
  - Las dos usan el password grant de `admin-cli` en el realm master.
- **Por qué importa:** el token del realm master queda visible en `/proc/<pid>/cmdline` para cualquier usuario local, incluido `gh-runner`, mientras corre el curl. El host no monta `/proc` con `hidepid` (no aparece en el repo ni en la doc).

  Además, la cuenta bootstrap, pensada como temporal en Keycloak 26, queda como credencial permanente, se usa con el password grant (sin MFA) y vive en el env del contenedor, visible con `docker inspect`. `purge-unverified.sh` y `replay-ledger.sh` ya resuelven bien lo de argv con `AUTH_FILE`.
- **Cómo arreglarlo:**
  ```bash
  # add-user.sh / keycloak-apply.sh
  auth_file="$(mktemp)"; chmod 600 "$auth_file"; trap 'rm -f "$auth_file"' EXIT
  printf 'Authorization: Bearer %s\n' "$token" > "$auth_file"
  api() { curl -fsS --max-time 15 -H @"$auth_file" "$KC_LOCAL_URL/admin/realms/$REALM$1"; }
  ```
  - Creá con Terraform un cliente confidencial `travelmap-ops` en el realm `japan-trip`, con service account y sólo los roles de `realm-management` que hacen falta (`manage-users`, `view-realm`). Usalo en los scripts con `client_credentials`.
  - Después de crear el admin permanente con MFA, borrá el bootstrap admin (`kc.sh bootstrap-admin` sólo para recuperación) y sacá `KC_BOOTSTRAP_ADMIN_PASSWORD` del compose.
  - Montá `/proc` con `hidepid=invisible,gid=proc`.
- **Esfuerzo:** M.

#### OPS-06. `qa-continuous-audit.yml`: credenciales a una URL arbitraria, token de escritura persistido y salida de un LLM convertida en issues y PR
- **Dónde:** `.github/workflows/qa-continuous-audit.yml`:
  - `:9` (input `base_url`), `:14-17` (`contents`, `pull-requests` e `issues: write` a nivel workflow), `:28` (checkout que persiste el token), `:58-62` (`QA_BASE_URL` arbitrario junto con `QA_USERNAME`/`QA_PASSWORD`), `:67-68` (Gemini), `:76-80` (artefacto de 30 días), `:134-141` (`git push -f`).
  - `scripts/qa/gemini-analyze.mjs:46` (API key en la query string).
  - `scripts/qa/gemini-analyze.test.mjs` no corre en CI.
- **Por qué importa:**
  - Quien dispare el workflow con `base_url=https://atacante/` recibe las credenciales QA en un formulario de login falso.
  - Las capturas autenticadas quedan 30 días como artefacto y se mandan al tier gratuito de Gemini, que puede usar los datos para entrenamiento.
  - El texto que devuelve el LLM se procesa en un job con escritura sobre el repo, así que una página o un dato con prompt injection puede terminar en un issue o PR con contenido controlado.
  - La key en la URL termina en logs de proxies.
- **Cómo arreglarlo:**
  ```yaml
  permissions: {}            # top level
  jobs:
    audit:
      permissions: { contents: read }
      steps:
        - uses: actions/checkout@<sha>
          with: { persist-credentials: false }
        - name: Validate target
          env: { URL: "${{ inputs.base_url }}" }
          run: |
            case "$URL" in ""|https://manudubo.github.io/PruebaMapJapan/*) ;; *) echo "target not allowed"; exit 1;; esac
    report:                  # job separado, recibe sólo JSON validado con esquema
      needs: audit
      permissions: { issues: write }
  ```
  - Mandá la key en el header `x-goog-api-key`.
  - Usá un tier pago o Vertex sin retención, o directamente no mandes capturas autenticadas.
  - Bajá la retención del artefacto a 7 días y borrá el `push -f`: que el job abra el PR desde un artefacto revisado.
- **Esfuerzo:** S / M.

#### OPS-07. `keycloak-apply.sh` reporta éxito aunque falle el `terraform apply`
- **Dónde:** `deploy/selfhost/scripts/keycloak-apply.sh:472`, `tf apply ... | grep -E '^(Apply complete|Error)' || true`.
- **Por qué importa:** `|| true` descarta el código de salida del apply. El chequeo posterior (`:476-479`) sólo compara el issuer, así que un apply parcial (mappers, flujos, el `owner_admin`) imprime "Realm applied" y `deploy.sh` sigue. Además, los errores de Terraform salen por stderr, que no pasa por el `grep`, así que el filtro `Error` del pipe no captura nada.
- **Cómo arreglarlo:**
  ```bash
  step "terraform apply"
  if ! tf apply -input=false -no-color selfhost.tfplan > "$WORK/apply.log" 2>&1; then
    tail -n 40 "$WORK/apply.log" >&2
    die "terraform apply failed: the realm may be half-applied. Fix and re-run; state is in $STATE_DIR."
  fi
  grep -E '^Apply complete' "$WORK/apply.log"
  ```
  Agregá en `scripts.test.sh` un caso con un `tf` falso que salga con 1.
- **Esfuerzo:** S.

#### OPS-08. `terraform init` depende de `registry.terraform.io` en producción y en CI, sin mirror
- **Dónde:** `keycloak-apply.sh:329-330` y `:77` (imagen `terraform:1.9.8` por tag), `keycloak-flow.yml:101`, `scripts/ci/keycloak-flow.sh:245`.
- **Por qué importa:** si el registry o `releases.hashicorp.com` no responde, no se puede desplegar ni reaplicar el realm, ni siquiera en un restore de emergencia. El lockfile con hashes protege la integridad, pero no la disponibilidad.
- **Cómo arreglarlo:** versioná un filesystem mirror generado y validado con el lock.
  ```bash
  terraform -chdir=terraform/keycloak providers mirror -platform=linux_amd64 ../../deploy/selfhost/terraform-mirror
  ```
  ```hcl
  # deploy/selfhost/terraform.rc  (TF_CLI_CONFIG_FILE)
  provider_installation {
    filesystem_mirror { path = "/mirror" include = ["registry.terraform.io/*/*"] }
    direct { exclude = ["registry.terraform.io/*/*"] }
  }
  ```
  Montá el mirror en el contenedor de Terraform. En CI, usá el mismo `TF_CLI_CONFIG_FILE` con `actions/cache` keyed por `.terraform.lock.hcl`. Pinneá la imagen de Terraform por digest. Para no versionar binarios, otra opción es construir una imagen `travelmap-terraform` con el provider embebido.
- **Esfuerzo:** S / M.

#### OPS-09. Sin provenance, SBOM ni firma; build en el host de producción; sin imagen de rollback
- **Dónde:**
  - `deploy/selfhost/scripts/lib/common.sh:13-15` (`BUILDX_NO_DEFAULT_ATTESTATIONS=1`).
  - `docker-compose.prod.yml:98,179,196` (imágenes `*:local`).
  - `deploy/selfhost/scripts/deploy.sh`: build en el host.
- **Por qué importa:** no se puede responder "qué corre en producción y de qué commit salió". Un deploy roto no tiene vuelta atrás, porque el tag `:local` se pisa. Un CVE en una dependencia no se puede buscar en un inventario.
- **Cómo arreglarlo:** construí en CI (en un runner hospedado por GitHub), publicá en GHCR por digest con attestation y SBOM, y en el host sólo hacé `pull` y verificá la firma.
  ```yaml
  - uses: docker/build-push-action@<sha>
    id: build
    with: { push: true, tags: ghcr.io/manudubo/travelmap-backend:${{ github.sha }}, provenance: mode=max, sbom: true }
  - uses: actions/attest-build-provenance@<sha>
    with: { subject-name: ghcr.io/manudubo/travelmap-backend, subject-digest: ${{ steps.build.outputs.digest }}, push-to-registry: true }
  ```
  ```bash
  # deploy.sh en el host
  gh attestation verify "oci://$IMAGE@$DIGEST" --repo manudubo/PruebaMapJapan || die "unsigned image"
  ```
  Guardá en `.env` el digest anterior (`BACKEND_IMAGE_PREV`) para hacer `deploy.sh --rollback`.
- **Esfuerzo:** M / L.

#### OPS-10. `update.sh` trae código a producción sin verificar firma ni estado de CI
- **Dónde:** `deploy/selfhost/scripts/update.sh` (`git pull --ff-only` y después `deploy.sh`).
- **Por qué importa:** un push a `main` con credenciales robadas, o un fast-forward de un commit con CI en rojo, llega a producción en la próxima corrida.
- **Cómo arreglarlo:**
  ```bash
  git fetch origin main
  git verify-commit origin/main || die "HEAD of main is not signed by an allowed key"
  [ "$(gh api repos/manudubo/PruebaMapJapan/commits/$(git rev-parse origin/main)/status -q .state)" = success ] \
    || die "CI is not green for origin/main"
  git merge --ff-only origin/main
  ```
  Usá `gpg.ssh.allowedSignersFile` con la clave del dueño. Mejor todavía: desplegá digests firmados (OPS-09) y no código.
- **Esfuerzo:** S.

#### OPS-11. Dependencias que Dependabot no ve; herramientas y runtimes envejecidos
- **Dónde:**
  - `docker-compose.prod.yml:26,60,269` (`${CADDY_IMAGE:-...}`, `${POSTGRES_IMAGE:-...16-alpine}`, `${CLOUDFLARED_IMAGE:-cloudflare/cloudflared:2025.9.1}`).
  - `.github/dependabot.yml`, que no cubre:
    - el ecosistema `terraform`;
    - el directorio `/deploy/selfhost/frontend`;
    - las herramientas descargadas con curl: Caddy 2.11.6 en `ci.yml`, gitleaks 8.21.2 en `deploy-frontend.yml` y `security.yml`, el binario de Terraform 1.9.8 y la versión del runner en `install.sh`.
  - Playwright está congelado en `<1.61` (`dependabot.yml:34-38`).
- **Por qué importa:** cloudflared lleva más de 14 meses sin bump, que es la evidencia de que la interpolación `${VAR:-default}` no la sigue nadie, y es el proceso expuesto a Internet en modo túnel. Postgres flota en `16-alpine` en producción mientras CI fija `16.15-alpine`. El Chromium de Playwright 1.60 acumula CVEs, aunque sólo navega páginas de test.
- **Cómo arreglarlo:**
  - Cambiá los defaults a literales `image: cloudflare/cloudflared:2026.x@sha256:...` y dejá el override sólo vía `docker-compose.override.yml`.
  - Agregá `package-ecosystem: terraform` (`/terraform/keycloak`) y el directorio faltante.
  - Para las herramientas de curl, usá un archivo `tools.versions` con comentarios `# renovate: datasource=github-releases depName=caddyserver/caddy` y Renovate, o un workflow mensual que compare contra la última release.
  - Fijá Postgres a `16.15-alpine@sha256:...` en producción, igual que CI.
- **Esfuerzo:** S / M.

#### OPS-12. Endurecimiento incompleto de contenedores y secretos por variables de entorno
- **Dónde:** `docker-compose.prod.yml`:
  - postgres (`:58-90`): sin `cap_drop`, `security_opt` ni `pids_limit`; `APP_DB_PASSWORD`/`KC_DB_PASSWORD` quedan en el env después del init.
  - keycloak (`:191-246`): sin `cap_drop`/`read_only`.
  - migrate (`:179-190`): sin `mem_limit`.
  - ningún servicio tiene `pids_limit`; la red `edge` (`:287`) no es interna.
  - todos los secretos van por `environment:` y no por `secrets:` o `_FILE`.
- **Por qué importa:** los secretos en env se ven con `docker inspect` y en `/proc/1/environ`, y se heredan a cada proceso hijo. Sin `pids_limit`, un fork-bomb en un contenedor tira el host, que es el mismo del CI. Las contraseñas de init de Postgres no hacen falta después del primer arranque y siguen ahí.
- **Cómo arreglarlo:**
  ```yaml
  x-hardening: &hardening
    cap_drop: [ALL]
    security_opt: [no-new-privileges:true]
    pids_limit: 256
  services:
    postgres:
      <<: *hardening
      cap_add: [CHOWN, DAC_OVERRIDE, FOWNER, SETGID, SETUID]   # lo mínimo del entrypoint
      secrets: [app_db_password, kc_db_password]
    keycloak:
      <<: *hardening
      read_only: true
      tmpfs: [/tmp, /opt/keycloak/data/tmp]
      environment:
        KC_DB_PASSWORD_FILE: /run/secrets/kc_db_password   # o leído por un wrapper en el entrypoint
  secrets:
    app_db_password: { file: ./secrets/app_db_password }
  ```
  El backend tiene que aceptar `*_FILE`: un `readSecret(name)` que mire `process.env[name + '_FILE']`. Cada `cap_add` mínimo hay que medirlo.
- **Esfuerzo:** M.

#### OPS-13. Secretos de despliegue a nivel repositorio, sin `environment:` ni `--ignore-scripts`
- **Dónde:** `.github/workflows/deploy-backend.yml:30,71,77,83,89-90`.
- **Por qué importa:** `MIGRATION_DATABASE_URL` (credenciales de DDL de la base de producción en Neon) y `CLOUDFLARE_API_TOKEN` son secretos de repo, así que cualquier workflow de cualquier rama los puede leer. `npm ci --workspace=backend` corre los install scripts de todo el árbol con esas variables a mano en el mismo job.
- **Cómo arreglarlo:**
  ```yaml
  jobs:
    deploy:
      environment: production        # secretos movidos al environment, con branch policy = main
      permissions: { contents: read }
      steps:
        - run: npm ci --workspace=backend --ignore-scripts
  ```
  Pasá los secretos al environment `production` con la regla de rama `main` y, si querés, un revisor requerido. Para Cloudflare, usá un token con alcance mínimo (un solo Worker) y TTL.
- **Esfuerzo:** S.

#### OPS-14. Instalaciones sin lockfile en CI sobre el runner de producción
- **Dónde:** `ci.yml:283` y `security.yml:73` (`npm i --no-save axe-core@4.12.1`), `security.yml:97` (`npx --yes wait-on@8.0.5`), `security.yml:123` (`npx --yes @lhci/cli@0.14.0`).
- **Por qué importa:** la versión de arriba está fijada, pero sus dependencias transitivas no, y `npx --yes` resuelve en el momento. Es la misma superficie que OPS-04, fuera del lockfile y sin revisión de Dependabot.
- **Cómo arreglarlo:** pasá `axe-core`, `wait-on` y `@lhci/cli` a `devDependencies` de `tests/package.json` (con lock) y llamalos con `npx --no-install`.
- **Esfuerzo:** S.

#### OPS-15. Brechas de fidelidad entre CI y producción
- **Dónde:**
  - `scripts/ci/keycloak-flow.sh` (Keycloak en `start-dev`).
  - `scripts/ci/registration-stack.sh` y `deploy/selfhost/tests/signup-throttle.test.sh` (backend con `npx tsx src/dev.ts`); `registration-stack.sh` usa `PG_IMAGE` `16-alpine`, que flota.
  - `scripts/ci/local-real-stack.sh:137-138` (sólo el tema `japan-trip`, con v4 activo).
  - `deploy/selfhost/scripts/smoke.sh:81` y `deploy/selfhost/tests/smoke-fake-server.py` (mensajes del tema v1).
  - `scripts/ci/changed-paths.sh`: ignora `config/` y `deploy/selfhost/caddy`.
  - `stack-e2e.sh`: staging manual, fuera de CI.
- **Por qué importa:**
  - `start-dev` cambia caché de temas, hostname y HTTP, y no prueba la imagen `--optimized` que corre en producción.
  - `tsx` no prueba el `dist` que se despliega.
  - Un cambio sólo en Caddy o en `config/design-tokens.json` puede saltear los jobs que lo validan.
  - Hoy `jpSignInTitle` es igual en v1 y v4 (lo verifiqué), así que el smoke pasa, pero la deriva está latente.
- **Cómo arreglarlo:**
  - Agregá un job `selfhost-image` que construya las imágenes de `deploy/selfhost/*` y corra `smoke.sh` contra el compose real con `CADDY_VALIDATE=1`.
  - Parametrizá el tema activo desde una sola fuente (`config/deploy-defaults.json`, `"idpTheme": "japan-trip-v4"`) y leela en `local-real-stack.sh`, `smoke.sh` y el fake.
  - Sumá `config/**` y `deploy/selfhost/caddy/**` a los filtros de `changed-paths.sh`.
- **Esfuerzo:** M.

#### OPS-16. Observabilidad y alertas apagadas por defecto; fallas de timers silenciosas; restore drill manual
- **Dónde:**
  - `deploy/selfhost/.env.example` (`ALERT_HOOK=off`, `HEALTHCHECK_PING_URL` vacío).
  - units `travelmap-backup.service` y `travelmap-purge*.service`: sin `OnFailure=`.
  - `deploy/selfhost/keycloak/Dockerfile` (`KC_METRICS_ENABLED=false`).
  - `restore.sh`: el drill se dispara a mano.
  - `lib/checks.sh`: `backup_health_report` sólo avisa.
- **Por qué importa:** si el backup falla una semana, nadie se entera. Un backup que nunca se restaura en automático no está probado. Sin métricas no hay forma de ver el agotamiento de recursos que agrega el CI compartido.
- **Cómo arreglarlo:**
  ```ini
  # travelmap-backup.service
  [Unit]
  OnFailure=travelmap-alert@%n.service
  ```
  - Activá `HEALTHCHECK_PING_URL` (dead-man switch externo) en el instalador por defecto, con una pregunta interactiva.
  - Sumá un timer mensual `travelmap-restore-drill` que restaure el último backup en un proyecto compose efímero (`-p travelmap-drill`, sin puertos) y corra `smoke.sh` contra él.
  - Habilitá `KC_METRICS_ENABLED=true` (health ya está activo) en el puerto de management (9000), sólo en la red interna.
- **Esfuerzo:** M.

#### OPS-17. El rol de la app es dueño del esquema (DDL en runtime)
- **Dónde:** `deploy/selfhost/postgres/init/10-create-databases.sh` y `deploy/selfhost/sql/*.sql`.
- **Por qué importa:** una inyección SQL o un RCE en el backend puede hacer `DROP TABLE` o `ALTER`, o crear funciones `SECURITY DEFINER`. Las migraciones ya corren en un servicio `migrate` aparte, así que el backend no necesita DDL.
- **Cómo arreglarlo:** hacé que el esquema sea de un rol `travelmap_owner` (con `NOLOGIN` y usado sólo por `migrate` vía `SET ROLE`) y dale al rol de la app sólo `USAGE` y `SELECT, INSERT, UPDATE, DELETE` con `ALTER DEFAULT PRIVILEGES`.
- **Esfuerzo:** M.

#### OPS-18. Jobs sin `timeout-minutes` y recursos compartidos con producción
- **Dónde:** `ci.yml` (ningún job tiene timeout, así que rige el default de 360 min), `security.yml`, `scripts/ci/port-lock.sh`.
- **Por qué importa:** un e2e colgado retiene el runner y la memoria del host de producción durante 6 horas. `port-lock.sh` permite que un job tome un lock y bloquee a los siguientes.
- **Cómo arreglarlo:** `timeout-minutes` por job (por ejemplo 15 para unit y 45 para e2e), `MemoryMax`/`CPUQuota` en la unidad (OPS-01) y un TTL en el lock de `port-lock.sh`.
- **Esfuerzo:** S.

### Bajo

#### OPS-19. `persist-credentials` sin desactivar en la mayoría de los checkouts
- **Dónde:** todos los `actions/checkout` de `ci.yml` salvo el del job `changes`, `security.yml` (gitleaks) y `keycloak-flow.yml`.
- **Por qué importa:** el `GITHUB_TOKEN` (de lectura en estos workflows) queda en `.git/config` dentro de `_work`, en un runner persistente.
- **Cómo arreglarlo:** `with: { persist-credentials: false }`. Gitleaks no lo necesita porque lee la historia local.
- **Esfuerzo:** S.

#### OPS-20. Lighthouse sube reportes a almacenamiento público y corre sin sandbox
- **Dónde:** `security.yml:122,129`.
- **Por qué importa:** `temporary-public-storage` publica el reporte en una URL pública de Google. `--no-sandbox` en el host de producción le quita a Chromium su aislamiento frente a la página que carga.
- **Cómo arreglarlo:** `--upload.target=filesystem` más un artefacto. Para el sandbox, habilitá user namespaces para `gh-runner` (`kernel.apparmor_restrict_unprivileged_userns=0` con un perfil AppArmor acotado al binario de Chromium) en lugar de `--no-sandbox`.
- **Esfuerzo:** S.

#### OPS-21. Instalaciones como root fuera de lockfile
- **Dónde:** `deploy/selfhost/scripts/bootstrap.sh` (`curl | sh`), `deploy/selfhost/runner/playwright-deps.sh` (npm como root).
- **Por qué importa:** ejecutan como root código de red sin verificación de hash.
- **Cómo arreglarlo:** descargá a un archivo, verificá el SHA-256 (como ya hacen con Caddy y el runner) y corré npm como `gh-runner` con `--ignore-scripts`, dejando sólo `playwright install-deps` como root.
- **Esfuerzo:** S.

#### OPS-22. Timers de mantenimiento sin hardening de systemd
- **Dónde:** `deploy/selfhost/systemd/*.service` (backup y purge) y los ejemplos de alerta y healthcheck.
- **Por qué importa:** corren como un usuario del grupo docker (equivalente a root) sin ningún sandbox.
- **Cómo arreglarlo:** `NoNewPrivileges=yes`, `ProtectSystem=strict`, `ReadWritePaths=<BACKUP_DIR> <STATE_DIR>`, `PrivateTmp=yes`, `ProtectHome=read-only`, `RestrictSUIDSGID=yes` (medilo: en este host dio ENOSYS en la unidad del runner).
- **Esfuerzo:** S.

#### OPS-23. URLs secretas en argv de curl
- **Dónde:** `deploy/selfhost/scripts/alert-hook.sh` (URL de ntfy) y `healthcheck-ping.sh` (URL del ping).
- **Por qué importa:** son credenciales de tipo capability URL y quedan visibles en `/proc` (ver OPS-05).
- **Cómo arreglarlo:** `curl --config -` con `url = "..."` por stdin, el patrón que ya usa `smoke.sh`.
- **Esfuerzo:** S.

#### OPS-24. Comandos `*_CMD` ejecutados con `bash -c` desde el entorno
- **Dónde:** `purge-events.sh` (`EVENTS_SQL_CMD`), `purge-unverified.sh` (`PURGE_VERIFIED_IDS_CMD`, `PURGE_DB_DELETE_CMD`) y `stats.sh` (`STATS_SQL_CMD`).
- **Por qué importa:** son hooks de test, pero como `.env` se carga, una línea en `.env` se convierte en ejecución de código en cada timer.
- **Cómo arreglarlo:** aceptalos sólo si `TRAVELMAP_TEST_HOOKS=1` viene del entorno del proceso y no de `.env`; `load_env_file` puede rechazar claves `*_CMD`.
- **Esfuerzo:** S.

#### OPS-25. Configuración de ejemplo inconsistente
- **Dónde:**
  - `deploy/selfhost/.env.example:180` y `:300` (`KEYCLOAK_RECOVERY_CLIENT_SECRET` duplicada).
  - `/.env.example` de la raíz: describe el despliegue viejo (Workers y Neon).
  - `config/deploy-defaults.json` no nombra el tema activo.
- **Por qué importa:** si la clave está duplicada, gana la última. Quien edite la primera cree que cambió el secreto.
- **Cómo arreglarlo:** borrá el duplicado y agregá a `scripts.test.sh` un test que falle con claves repetidas (`grep -oE '^[A-Z_]+=' | sort | uniq -d`). Mové `/.env.example` a `backend/` con el nombre de su runtime.
- **Esfuerzo:** S.

#### OPS-26. Secreto histórico en la historia de git con rotación no confirmada
- **Dónde:** `.gitleaksignore` (sección "Historical") y `docs/security/gitleaks-triage.md:28-34` ("rotation unconfirmed"). Tipo de secreto: client secret de Keycloak del cliente `japan-trip-worker`. El valor no se transcribe.
- **Por qué importa:** si alguna instancia sigue usando ese valor, cualquiera con acceso de lectura al repo, hoy o en el futuro si se publica, lo tiene.
- **Cómo arreglarlo:** rotalo y registrá la fecha en el triage. Antes de cualquier cambio de visibilidad, reescribí la historia con `git filter-repo`.
- **Esfuerzo:** S.

#### OPS-27. Archivo temporal derivado en lugar de `mktemp`
- **Dónde:** `deploy/selfhost/scripts/replay-ledger.sh` (`"$tmp.err"`).
- **Por qué importa:** el nombre es predecible si `$tmp` vive en un directorio compartido.
- **Cómo arreglarlo:** `err="$(mktemp)"` o un `mktemp -d` para todo.
- **Esfuerzo:** S.

#### OPS-28. Los agentes de IA tienen permiso para instalar paquetes sin confirmación
- **Dónde:** `.claude/settings.json:10` (`"Bash(npm install *)"`).
- **Por qué importa:** un agente que lee una instrucción inyectada (por ejemplo, en un issue creado por OPS-06) puede instalar cualquier paquete, typosquats incluidos, sin pasar por el usuario.
- **Cómo arreglarlo:** dejá `npm ci` y sacá `npm install *`.
- **Esfuerzo:** S.

### Info

#### OPS-29. El hostname real del tailnet está publicado en el repo
- **Dónde:** `deploy/selfhost/.env.example:26,88`, `docs/SELF-HOSTED-RUNNER.md` y `runner.test.sh` (nombre del runner).
- **Por qué importa:** revela el nombre del tailnet y del host. No da acceso, pero facilita el reconocimiento y el phishing dirigido.
- **Cómo arreglarlo:** reemplazalo por `<host>.<tailnet>.ts.net` en los ejemplos.
- **Esfuerzo:** S.

#### OPS-30. HSTS sin `includeSubDomains` ni `preload` en los modos de subdominios
- **Dónde:** `deploy/selfhost/caddy/snippets.caddy:57` (`max-age=31536000`); `frontend-selfhost.caddy:42` sí tiene `includeSubDomains`.
- **Por qué importa:** la primera visita queda expuesta a un downgrade. Es aceptable si el dominio no es tuyo a largo plazo.
- **Cómo arreglarlo:** `max-age=63072000; includeSubDomains; preload` y la inscripción en hstspreload.org, sólo si el dominio es definitivo.
- **Esfuerzo:** S.

#### OPS-31. Peso y vigencia de la documentación versionada
- **Dónde:** `docs/` (700 archivos versionados, unos 75 MB, 498 de ellos PNG) y `.planning/` (518 archivos, unos 11,6 MB, 138 de ellos PNG). Detalle en el manifiesto.
- **Por qué importa:** cada clone baja unos 86 MB de material, en su mayoría capturas históricas. Unos 101 archivos de `docs/` y `.planning/`, además de `SETUP.md`, `DEVELOPMENT.md`, `ANALISIS-REPO.md` y `codex-review.md`, describen el despliegue viejo (Workers y Neon) sin aclararlo.
- **Cómo arreglarlo:** ver el plan de limpieza en el manifiesto.
- **Esfuerzo:** M.

## Lo que está bien

- **Acciones.** Todas las acciones están pinneadas por SHA con comentario de versión. `permissions: contents: read` es el default en `ci.yml`. `deploy-frontend.yml` separa el build (sólo lectura) del deploy (`pages`/`id-token` más el environment `github-pages`). Los `workflow_run` de deploy están bien guardados (rama, evento y conclusión).
- **Descargas.** Caddy, gitleaks, Terraform, el runner de Actions y el jar de FreeMarker se descargan con SHA-256 verificado y, si no coincide, se borran y se aborta. `ci-tools.sh` verifica el fingerprint de la clave del repo PGDG y lo fija con prioridad 100. `webkit-compat-libs.sh` verifica firmas apt sin instalar con `dpkg -i`.
- **Runner.** Docker rootless de un usuario dedicado fuera de `docker`/`sudo`/`adm`. El instalador verifica que ese usuario no pueda leer `.env` ni `docker.sock`. El token de registro nunca toca argv. `NoNewPrivileges`, `PrivateTmp` y `ProtectSystem=full`. Las limitaciones están documentadas con honestidad en "Not a VM".
- **Caddy.**
  - `admin off`, `trusted_proxies` estricto y XFF bien tratado.
  - Logs de acceso sin query strings ni tokens.
  - `strip_tailscale_headers` en los bordes públicos.
  - El import del gate generado va primero y `/auth/admin` más el realm master devuelven 404 desde afuera.
  - Probé contra el Keycloak local la normalización de paths: parámetros de matriz, `%61dmin`, doble barra, mayúsculas y `;x` en segmentos. Todos dan 400 o 404, así que no hay bypass del bloqueo por path.
- **Keycloak.** Imagen optimizada en producción. El listener de e-mail limitado a `UPDATE_CREDENTIAL`/`REMOVE_CREDENTIAL`. `guard_destroys` frena destrucciones de Terraform no esperadas.
- **Backups y borrado.** `umask 077` y `chmod 700`. La rotación local sólo después de que la copia off-site salió bien. `restore.sh` con confirmaciones y reaplicación del ledger de borrados. Purgas que fallan cerradas, con validación de ids por regex y un tope de seguridad.
- **Secretos fuera de argv** en `smoke.sh` (configuración de curl por stdin), `purge-unverified.sh` y `replay-ledger.sh` (`AUTH_FILE` con `mktemp` y `umask 077`) y en la contraseña de `add-user.sh` (`password@-`). `gen-secrets.sh` genera con `/dev/urandom` y nunca imprime. `load_env_file` parsea `.env` sin ejecutarlo. `logs-report.sh` limpia e-mails y JWT. `.gitleaksignore` guarda huellas, nunca valores.
- **Contenedores.** Backend y Caddy con `read_only`, `cap_drop: [ALL]`, `no-new-privileges` y `mem_limit`. Backend con `USER node`. La red `db` es interna. Los `.dockerignore` son correctos. El lockfile de Terraform tiene hashes y CI usa `-lockfile=readonly`.
- **Tests.** Más de 2000 líneas de tests de los scripts con docker falso, más tests del runner, de Caddy, del smoke y de las purgas. Varios verifican explícitamente que no hay secretos en argv ni URLs reales de ping en el repo.
- **`contracts/` y `config/`.** Son fuentes únicas de verdad bien documentadas para los fakes y los tests. El corpus de campos de viaje cubre casos SSRF y de esquema (`[::1]`, `javascript:`, `data:`, `ftp:`, NUL). No tienen secretos ni hosts reales.

## Propuestas de mejora y modernización

### 1. Runner efímero y aislado (resuelve OPS-01, OPS-03, OPS-04 y OPS-18)

La plataforma objetivo es una microVM Firecracker por job, porque comparte el kernel menos que un contenedor. Dos implementaciones posibles: `actuated` (producto) o un wrapper propio con `firecracker-containerd` / `ignite`. Si querés algo más simple, un contenedor sysbox o gVisor por job. Puede seguir en `legion-server` mientras la red esté cortada.

- **Archivo nuevo** `deploy/selfhost/runner/jit-wrapper.sh`: un loop que pide una JIT config y lanza una VM o contenedor que muere al terminar el job.
  ```bash
  while :; do
    jit=$(gh api -X POST repos/manudubo/PruebaMapJapan/actions/runners/generate-jitconfig \
           -f name="eph-$(date +%s)" -F runner_group_id=1 -f 'labels[]=travelmap-ci' -q .encoded_jit_config)
    docker run --rm --runtime=runsc --network=ci-egress --memory=6g --pids-limit=4096 \
      -e ACTIONS_RUNNER_INPUT_JITCONFIG="$jit" ghcr.io/actions/actions-runner@sha256:<digest> \
      ./run.sh --jitconfig "$jit"
  done
  ```
  La credencial para `generate-jitconfig` es una GitHub App con un único permiso (`administration: write` sobre ese repo), guardada en un archivo `0400` de root, nunca en `.env`.
- **Red de salida `ci-egress`:** sólo `github.com`, `*.githubusercontent.com`, `registry.npmjs.org`, `ghcr.io`, `public.ecr.aws`, `quay.io`, `playwright.azureedge.net` y el mirror de Terraform. Se arma con un proxy (Squid o `smokescreen`) y nftables que niega todo lo demás, incluido loopback y tailnet del host.
- **Caché:** de sólo lectura, montada desde un volumen que alimenta únicamente el job de `main`, con claves que dependen del lockfile.
- **Cambios en** `install.sh` (el modo por defecto pasa a ser el wrapper) y `docs/SELF-HOSTED-RUNNER.md`.

### 2. Imágenes distroless firmadas y pinneadas por digest (OPS-09, OPS-11, OPS-12)

- `deploy/selfhost/backend/Dockerfile`:
  ```dockerfile
  FROM node:22-alpine@sha256:<d> AS build
  WORKDIR /app
  COPY package*.json ./
  RUN npm ci --ignore-scripts
  COPY . .
  RUN npm run build --workspace=backend && npm prune --omit=dev
  FROM gcr.io/distroless/nodejs22-debian12:nonroot@sha256:<d>
  WORKDIR /app
  COPY --from=build /app/server.mjs ./server.mjs      # el bundle que hoy arranca la imagen
  USER nonroot
  CMD ["--enable-source-maps", "/app/server.mjs"]
  ```
  El `HEALTHCHECK` actual (`deploy/selfhost/backend/Dockerfile:59-60`) ya usa `node -e`, así que funciona sin shell.
- Para Keycloak, mantené la imagen oficial pinneada por digest (ya es UBI minimal). Para Caddy y cloudflared, digests explícitos.
- Workflow nuevo `.github/workflows/release-images.yml` en un runner hospedado: build, push a GHCR, `actions/attest-build-provenance` y firma keyless con cosign (`cosign sign --yes ghcr.io/...@$DIGEST`, con OIDC de Actions y entrada en Rekor). Con eso se llega a SLSA Build L3, porque el builder hospedado y aislado genera la provenance y el proyecto no puede falsificarla.
- `deploy.sh`: `cosign verify --certificate-identity-regexp 'https://github.com/manudubo/PruebaMapJapan/.github/workflows/release-images.yml@refs/heads/main' --certificate-oidc-issuer https://token.actions.githubusercontent.com "$IMG@$DIGEST"` antes de `compose up`, y guarda el digest anterior para hacer rollback.

### 3. SBOM y escaneo

En `release-images.yml`:
```yaml
- uses: anchore/sbom-action@<sha>            # syft
  with: { image: "ghcr.io/manudubo/travelmap-backend@${{ steps.build.outputs.digest }}", format: spdx-json, output-file: sbom.spdx.json }
- uses: actions/attest-sbom@<sha>
  with: { subject-name: ghcr.io/manudubo/travelmap-backend, subject-digest: ${{ steps.build.outputs.digest }}, sbom-path: sbom.spdx.json }
- uses: aquasecurity/trivy-action@<sha>
  with: { scan-type: image, image-ref: "ghcr.io/...@${{ steps.build.outputs.digest }}", severity: CRITICAL,HIGH, ignore-unfixed: true, exit-code: '1', format: sarif, output: trivy.sarif }
- uses: github/codeql-action/upload-sarif@<sha>
  with: { sarif_file: trivy.sarif }
```
Sumá un escaneo semanal con grype sobre los SBOM ya publicados (`grype sbom:sbom.spdx.json`), así los CVE nuevos aparecen sin reconstruir. Agregá `trivy config deploy/selfhost` para el compose y los Dockerfiles, y `trivy fs --scanners secret,misconfig`.

### 4. CodeQL y OpenSSF Scorecard

- `.github/workflows/codeql.yml` con `languages: javascript-typescript, actions`. El lenguaje `actions` analiza los workflows: detecta inyección de expresiones y permisos excesivos, como en OPS-06. Va en `pull_request` y un `schedule` semanal, y corre en un runner hospedado.
- `.github/workflows/scorecard.yml` con `ossf/scorecard-action` (`publish_results: false` mientras el repo sea privado) y SARIF a code scanning. Detecta Pinned-Dependencies, Token-Permissions, Dangerous-Workflow y Branch-Protection.
- Agregá `zizmor` (linter de seguridad de Actions) como job liviano en `ci.yml`.

### 5. Backups cifrados con restic o age (OPS-02, OPS-16)

- `backup.sh`: `restic -r "$BACKUP_RESTIC_REPO" backup --stdin-filename travelmap.dump < <(pg_dump ...)` y lo mismo para Keycloak y el tar de state. Después, `restic forget --keep-daily 7 --keep-weekly 4 --keep-monthly 3 --prune` (alineado con la promesa de privacidad, documentado en `docs/SELF-HOSTING.md`). Al final, `restic check --read-data-subset=5%`.
- Repo restic en S3 o B2 con Object Lock, para protegerlo de ransomware desde el propio host. La contraseña va en `/etc/travelmap/restic.pass` (`0400 root`) y una copia en papel o en un gestor de contraseñas.
- El ledger va en el mismo repo restic, porque contiene `sub` y no PII.
- Unidad nueva `travelmap-restore-drill.timer` (mensual), como describe OPS-16.

### 6. Secretos con sops+age (o Infisical)

- `deploy/selfhost/secrets.enc.yaml` cifrado con `sops --age <clave-del-host>,<clave-offline>`. `deploy.sh` lo descifra a un tmpfs (`/run/travelmap/secrets/`, `0400`) y lo monta como `secrets:` de compose. `.env` queda sólo con valores no secretos.
- Ventajas: el archivo puede versionarse, los cambios de secretos dejan historia auditable y el backup no necesita `.env`.
- Infisical (self-hosted) suma rotación y auditoría, pero agrega otro servicio con estado al mismo host. Para un solo dueño, sops es suficiente.
- En Actions, OIDC hacia Cloudflare y Neon en lugar de tokens de larga vida, donde el proveedor lo soporte. Donde no, environment secrets (OPS-13).

## Innovación

### GitOps para el host
- **Base:** OpenGitOps Principles v1.0 (CNCF, 2021): declarativo, versionado, pull automático y reconciliación continua. Antecedentes en Flux y Argo CD. Para hosts sin Kubernetes: `komodo`, `doco-cd`, o un agente propio.
- **Cómo aplica:** `update.sh` ya es un pull. Le falta lo que hace GitOps de verdad: estado deseado firmado (digests), verificación y reconciliación con detección de drift.
- **Primer experimento:** un timer `travelmap-reconcile` cada 10 minutos que lea `deploy/selfhost/release.json` (digests firmados por el workflow de OPS-09), verifique con cosign, compare con `docker compose images --format json` y, si difiere, despliegue y reporte por `alert-hook.sh`. Sin acceso de escritura desde GitHub al host: el host tira, nadie empuja.
- **Riesgo:** un `release.json` malicioso en `main` se despliega solo. Se mitiga con verificación de firma y rama protegida con revisión. Hay que hacerlo después de OPS-10.

### Entornos efímeros por PR sin exponer producción
- **Base:** "review apps" (Heroku, Vercel previews). Aislamiento por namespace de red (`network namespaces(7)`) y proyectos compose separados.
- **Cómo aplica:** el CI ya levanta un stack real (`local-real-stack.sh`, `registration-stack.sh`). Falta que sea el stack de producción (imágenes, Caddy, Keycloak `--optimized`) en un namespace sin rutas a producción y con datos sintéticos.
- **Primer experimento:** un job `preview` que, dentro de la microVM de la propuesta 1, corra `docker compose -p pr-$N -f docker-compose.prod.yml -f tests/compose.test.yml up` con `mailpit` y un realm efímero. Publica la URL sólo dentro del job (Playwright) o, si se quiere ver a mano, por un túnel temporal (`cloudflared --url`) con Access y un TTL de 2 horas. Ninguna credencial real: todo sale de `gen-secrets.sh` en el momento.
- **Riesgo:** el costo de recursos en el host compartido y la tentación de reutilizar el túnel o secretos de producción. Mitigación: cuotas por VM y secretos generados por job.

### Agentes de IA en CI para triage y auto-fix con permisos mínimos
- **Base:**
  - OWASP Top 10 for LLM Applications 2025 (LLM01 Prompt Injection, LLM06 Excessive Agency).
  - El patrón "dual LLM" de Simon Willison y el paper CaMeL (Debenedetti et al., 2025, "Defeating Prompt Injections by Design").
  - Productos: GitHub Copilot coding agent, `anthropics/claude-code-action`, Dependabot más autofix de code scanning.
- **Cómo aplica:** el repo ya tiene un caso (OPS-06) que muestra el riesgo: un LLM con salida que termina en una acción de escritura.
- **Primer experimento:**
  1. Un agente de triage de fallas de CI que sólo lee logs (`actions: read`) y escribe un comentario en el PR (`pull-requests: write`, sin `contents: write`). Corre en un runner hospedado, sin secretos de deploy.
  2. Auto-fix limitado a `npm audit fix` y bumps de Dependabot con tests rojos: el agente propone un diff como artefacto y un humano lo aplica.
  3. La salida del modelo pasa siempre por un esquema JSON validado antes de cualquier acción.
- **Riesgo:** prompt injection desde logs o contenido del PR hacia acciones con permisos. Por eso: nunca `contents: write` ni secretos en el mismo job que el modelo, y nunca en el runner de producción.

### Policy as code con OPA/Conftest
- **Base:** Open Policy Agent (CNCF graduated) y su lenguaje Rego, Conftest para archivos de configuración. Como alternativas, Kyverno CLI o `checkov`.
- **Cómo aplica:** muchas reglas que hoy son convenciones o tests de shell sueltos se pueden expresar como políticas:
  - todo servicio con `cap_drop: [ALL]` y `pids_limit`;
  - toda imagen con `@sha256:`;
  - ningún secreto en `environment:`;
  - todo workflow con `permissions:` explícito y `persist-credentials: false`;
  - todo job con `timeout-minutes`.
- **Primer experimento:** `policy/compose.rego` más un job `conftest test deploy/selfhost/docker-compose.prod.yml -p policy/`, y `policy/actions.rego` sobre `.github/workflows/*.yml`. Empezá en modo `warn` (`conftest --no-fail`) y pasá a `deny` regla por regla a medida que se arreglan OPS-11, OPS-12 y OPS-19.
- **Riesgo:** políticas demasiado estrictas que bloquean y se terminan apagando. Se mitiga con excepciones explícitas y fechadas en el propio rego.

### Attestations de GitHub como contrato de despliegue
- **Base:** in-toto Attestation Framework, SLSA v1.0 Build Track, Sigstore (Fulcio, Rekor) y la verificación con `gh attestation verify` (GA desde 2024). Para repos privados, GitHub guarda las attestations en su propio almacén, sin Rekor público.
- **Cómo aplica:** es el eslabón que une las propuestas 2, 3 y GitOps. El host acepta sólo artefactos con provenance del workflow esperado en `main`, más un SBOM attestado y, opcionalmente, una attestation propia de "tests pasados" (predicado custom) emitida por `ci.yml`.
- **Primer experimento:** attestar el `dist/` del frontend que ya publica `deploy-frontend.yml` (tiene `id-token: write`), con `actions/attest-build-provenance` sobre el tar de Pages, y verificarlo en `serve-selfhost-dist.sh` con `gh attestation verify`. Es chico, no toca el backend y prueba toda la cadena.
- **Riesgo:** la verificación pasa a depender de la API de GitHub. Si no responde, no hay despliegue. Mitigación: cachear el bundle de la attestation junto al artefacto y verificar offline con `--bundle`.

## Manifiesto de cobertura

Leí completo, línea por línea, todo el código y la configuración de `deploy/` (84 archivos), `scripts/` (31), `.github/` (9), `config/` (3), `.claude/` (2) y los archivos de configuración de la raíz. Excepciones:

- **`deploy/selfhost/tests/scripts.test.sh`:** las líneas 1-560 las leí línea por línea. Las 561-2012 las leí en dos pasadas: primero la lógica sin las aserciones `expect_*`/`t_ok`/`t_fail` y sin los comentarios, después los comentarios por separado. Las aserciones las muestreé.
- **`contracts/`:** `auth-flows`, `idp-fidelity` y `openmeteo-fidelity` los leí completos. `ai-draft-corpus`, `calendar-feed-corpus`, `trip-field-corpus` y `api-fidelity` los revisé por estructura y con búsqueda completa de URLs, hosts y valores con forma de secreto. Son corpus de datos de prueba sin superficie de operaciones; los casos de URL de `trip-field-corpus` sí los leí.
- **Markdown de la raíz:** relevado como dato (vigencia y referencias), no auditado línea por línea. `AUDITORIA-GEMINI.md` es un symlink a `docs/audits/2026-10-26-AUDITORIA-GEMINI.md` y no lo conté dos veces.

Experimentos, todos contra localhost: normalización de paths de Keycloak en `localhost:8280` y una comparación de mensajes de temas v1 a v4. No contacté hosts del dueño ni de producción y no modifiqué el repo.

### Archivos en alcance

| Archivo | Líneas | Cómo se leyó |
|---|---:|---|
| `.claude/settings.json` | 14 | completo |
| `.claude/skills/ui-review/SKILL.md` | 65 | completo |
| `.github/copilot-instructions.md` | 3 | completo |
| `.github/dependabot.yml` | 104 | completo |
| `.github/workflows/ci.yml` | 458 | completo |
| `.github/workflows/deploy-backend.yml` | 90 | completo |
| `.github/workflows/deploy-frontend.yml` | 111 | completo |
| `.github/workflows/keycloak-flow.yml` | 279 | completo |
| `.github/workflows/qa-continuous-audit.yml` | 149 | completo |
| `.github/workflows/security.yml` | 135 | completo |
| `.github/workflows/visual-baselines.yml` | 95 | completo |
| `config/deploy-defaults.json` | 4 | completo |
| `config/design-tokens.json` | 73 | completo |
| `config/email-theme.json` | 38 | completo |
| `contracts/ai-draft-corpus.json` | 1713 | estructura + búsqueda de URLs/secretos/hosts (datos de prueba, sin superficie de ops) |
| `contracts/api-fidelity.json` | 183 | estructura + búsqueda de URLs/secretos/hosts (datos de prueba, sin superficie de ops) |
| `contracts/auth-flows.json` | 51 | completo |
| `contracts/calendar-feed-corpus.json` | 792 | estructura + búsqueda de URLs/secretos/hosts (datos de prueba, sin superficie de ops) |
| `contracts/idp-fidelity.json` | 50 | completo |
| `contracts/openmeteo-fidelity.json` | 13 | completo |
| `contracts/trip-field-corpus.json` | 658 | estructura + búsqueda de URLs/secretos/hosts (datos de prueba, sin superficie de ops) |
| `deploy/selfhost/.env.example` | 341 | completo |
| `deploy/selfhost/.gitignore` | 7 | completo |
| `deploy/selfhost/.shellcheckrc` | 3 | completo |
| `deploy/selfhost/backend/Dockerfile` | 61 | completo |
| `deploy/selfhost/backend/Dockerfile.dockerignore` | 12 | completo |
| `deploy/selfhost/caddy/frontend-pages.caddy` | 6 | completo |
| `deploy/selfhost/caddy/frontend-selfhost.caddy` | 84 | completo |
| `deploy/selfhost/caddy/single-host.Caddyfile` | 31 | completo |
| `deploy/selfhost/caddy/snippets.caddy` | 138 | completo |
| `deploy/selfhost/caddy/subdomains-https.Caddyfile` | 27 | completo |
| `deploy/selfhost/caddy/subdomains-tunnel.Caddyfile` | 37 | completo |
| `deploy/selfhost/docker-compose.frontend.yml` | 51 | completo |
| `deploy/selfhost/docker-compose.prod.yml` | 294 | completo |
| `deploy/selfhost/frontend/Dockerfile` | 87 | completo |
| `deploy/selfhost/frontend/Dockerfile.dockerignore` | 13 | completo |
| `deploy/selfhost/keycloak/Dockerfile` | 25 | completo |
| `deploy/selfhost/keycloak/Dockerfile.dockerignore` | 2 | completo |
| `deploy/selfhost/postgres/init/10-create-databases.sh` | 25 | completo |
| `deploy/selfhost/runner/ci-tools.sh` | 50 | completo |
| `deploy/selfhost/runner/install.sh` | 334 | completo |
| `deploy/selfhost/runner/playwright-deps.sh` | 73 | completo |
| `deploy/selfhost/runner/travelmap-runner.service` | 42 | completo |
| `deploy/selfhost/runner/uninstall.sh` | 60 | completo |
| `deploy/selfhost/runner/user-units/diag-keep.service` | 6 | completo |
| `deploy/selfhost/runner/user-units/diag-keep.timer` | 9 | completo |
| `deploy/selfhost/runner/user-units/docker-tidy.service` | 8 | completo |
| `deploy/selfhost/runner/user-units/docker-tidy.timer` | 9 | completo |
| `deploy/selfhost/runner/webkit-compat-libs.sh` | 56 | completo |
| `deploy/selfhost/scripts/add-user.sh` | 65 | completo |
| `deploy/selfhost/scripts/alert-hook.sh` | 114 | completo |
| `deploy/selfhost/scripts/backup-timer.sh` | 45 | completo |
| `deploy/selfhost/scripts/backup.sh` | 110 | completo |
| `deploy/selfhost/scripts/bootstrap.sh` | 148 | completo |
| `deploy/selfhost/scripts/compose.sh` | 12 | completo |
| `deploy/selfhost/scripts/deploy.sh` | 143 | completo |
| `deploy/selfhost/scripts/funnel.sh` | 105 | completo |
| `deploy/selfhost/scripts/gen-secrets.sh` | 81 | completo |
| `deploy/selfhost/scripts/healthcheck-ping.sh` | 83 | completo |
| `deploy/selfhost/scripts/keycloak-apply.sh` | 480 | completo |
| `deploy/selfhost/scripts/lib/checks.sh` | 170 | completo |
| `deploy/selfhost/scripts/lib/common.sh` | 467 | completo |
| `deploy/selfhost/scripts/logs-report.sh` | 163 | completo |
| `deploy/selfhost/scripts/mail-test.sh` | 70 | completo |
| `deploy/selfhost/scripts/purge-events.sh` | 73 | completo |
| `deploy/selfhost/scripts/purge-timer.sh` | 67 | completo |
| `deploy/selfhost/scripts/purge-unverified.sh` | 141 | completo |
| `deploy/selfhost/scripts/replay-ledger.sh` | 127 | completo |
| `deploy/selfhost/scripts/restore.sh` | 225 | completo |
| `deploy/selfhost/scripts/smoke.sh` | 587 | completo |
| `deploy/selfhost/scripts/stats.sh` | 94 | completo |
| `deploy/selfhost/scripts/status.sh` | 140 | completo |
| `deploy/selfhost/scripts/sweep-accounts.sh` | 39 | completo |
| `deploy/selfhost/scripts/update.sh` | 69 | completo |
| `deploy/selfhost/sql/stats-active-weekly.sql` | 17 | completo |
| `deploy/selfhost/sql/stats-errors-daily.sql` | 12 | completo |
| `deploy/selfhost/sql/stats-errors-top.sql` | 12 | completo |
| `deploy/selfhost/sql/stats-events-daily.sql` | 15 | completo |
| `deploy/selfhost/systemd/examples/travelmap-alert.service.example` | 17 | completo |
| `deploy/selfhost/systemd/examples/travelmap-alert.timer.example` | 11 | completo |
| `deploy/selfhost/systemd/examples/travelmap-healthcheck.service.example` | 16 | completo |
| `deploy/selfhost/systemd/examples/travelmap-healthcheck.timer.example` | 12 | completo |
| `deploy/selfhost/systemd/travelmap-backup.service` | 13 | completo |
| `deploy/selfhost/systemd/travelmap-backup.timer` | 11 | completo |
| `deploy/selfhost/systemd/travelmap-purge-events.service` | 12 | completo |
| `deploy/selfhost/systemd/travelmap-purge-events.timer` | 11 | completo |
| `deploy/selfhost/systemd/travelmap-purge-unverified.service` | 12 | completo |
| `deploy/selfhost/systemd/travelmap-purge-unverified.timer` | 11 | completo |
| `deploy/selfhost/tests/caddy-access-log.test.sh` | 99 | completo |
| `deploy/selfhost/tests/compose.test.yml` | 75 | completo |
| `deploy/selfhost/tests/fixtures/backend-logs.txt` | 13 | completo |
| `deploy/selfhost/tests/frontend-fake-upstream.py` | 58 | completo |
| `deploy/selfhost/tests/frontend-static.test.sh` | 329 | completo |
| `deploy/selfhost/tests/invite-flow.py` | 72 | completo |
| `deploy/selfhost/tests/kc-user.sh` | 32 | completo |
| `deploy/selfhost/tests/oidc-login.mjs` | 141 | completo |
| `deploy/selfhost/tests/purge-events.test.sh` | 116 | completo |
| `deploy/selfhost/tests/purge-unverified.test.sh` | 174 | completo |
| `deploy/selfhost/tests/runner.test.sh` | 315 | completo |
| `deploy/selfhost/tests/scripts.test.sh` | 2012 | completo (1-560 línea a línea; 561-2012 lógica, comentarios y aserciones en dos pasadas) |
| `deploy/selfhost/tests/signup-throttle.test.sh` | 140 | completo |
| `deploy/selfhost/tests/smoke-fake-server.py` | 301 | completo |
| `deploy/selfhost/tests/stack-e2e.sh` | 277 | completo |
| `deploy/selfhost/tests/stats.test.sh` | 134 | completo |
| `deploy/selfhost/tests/tls-front.Caddyfile` | 19 | completo |
| `scripts/a11y-axe.mjs` | 63 | completo |
| `scripts/ci/actions-minutes.sh` | 134 | completo |
| `scripts/ci/actions-minutes.test.sh` | 35 | completo |
| `scripts/ci/changed-paths.sh` | 45 | completo |
| `scripts/ci/changed-paths.test.sh` | 53 | completo |
| `scripts/ci/docker-pull-retry.sh` | 136 | completo |
| `scripts/ci/docker-pull-retry.test.sh` | 149 | completo |
| `scripts/ci/fixtures/actions-minutes-runs.json` | 13 | completo |
| `scripts/ci/fixtures/job-failure-rate-runs.json` | 13 | completo |
| `scripts/ci/job-failure-rate.sh` | 146 | completo |
| `scripts/ci/job-failure-rate.test.sh` | 118 | completo |
| `scripts/ci/keycloak-flow.sh` | 296 | completo |
| `scripts/ci/lhci-summary.mjs` | 25 | completo |
| `scripts/ci/local-real-stack.sh` | 250 | completo |
| `scripts/ci/mail-sink.mjs` | 152 | completo |
| `scripts/ci/port-lock.sh` | 58 | completo |
| `scripts/ci/port-lock.test.sh` | 30 | completo |
| `scripts/ci/registration-stack.sh` | 168 | completo |
| `scripts/ci/serve-selfhost-dist.sh` | 35 | completo |
| `scripts/dev.js` | 109 | completo |
| `scripts/email-preview.mjs` | 200 | completo |
| `scripts/email-preview/KcEmailHarness.java` | 214 | completo |
| `scripts/gen-idp-tokens.mjs` | 145 | completo |
| `scripts/generate-pwa-icons.mjs` | 33 | completo |
| `scripts/perf/audit.mts` | 83 | completo |
| `scripts/perf/perf.mts` | 96 | completo |
| `scripts/perf/server.mjs` | 22 | completo |
| `scripts/perf/sizes.mjs` | 27 | completo |
| `scripts/qa/e2e-audit.mjs` | 381 | completo |
| `scripts/qa/gemini-analyze.mjs` | 260 | completo |
| `scripts/qa/gemini-analyze.test.mjs` | 100 | completo |
| `package.json` | 25 | completo |
| `.env.example` | 18 | completo |
| `.gitignore` | 64 | completo |
| `.gitleaks.toml` | 21 | completo |
| `.gitleaksignore` | 48 | completo |
| `.claudeignore` | 19 | completo |
| `.graphifyignore` | 7 | completo |
| `uat-passkeys.spec.ts` | 230 | completo |
| `README.md` | 125 | relevamiento como dato (vigencia, referencias a Workers/Neon) |
| `SETUP.md` | 272 | relevamiento como dato (vigencia, referencias a Workers/Neon) |
| `DEVELOPMENT.md` | 390 | relevamiento como dato (vigencia, referencias a Workers/Neon) |
| `CLAUDE.md` | 91 | completo |
| `AGENTS.md` | 15 | completo |
| `GEMINI.md` | 3 | completo |
| `ANALISIS-REPO.md` | 948 | relevamiento como dato (vigencia, referencias a Workers/Neon) |
| `codex-review.md` | 950 | relevamiento como dato (vigencia, referencias a Workers/Neon) |
| **Total** | **22091** | |

Archivos en alcance: 136 en los directorios más 8 de configuración y 8 Markdown en la raíz. Sin contar `AUDITORIA-GEMINI.md` (symlink) suman **22.091 líneas**. Ningún archivo en alcance quedó sin abrir.

### Relevamiento de `docs/` y `.planning/` (no auditados línea por línea, por indicación del brief)

| Carpeta | Archivos versionados | Tamaño | Composición | Última modificación |
|---|---:|---:|---|---|
| `docs/` | 700 | ~75 MB | 498 PNG, 159 MD, 13 JSON, 12 JS/MJS, 5 HTML | 2026-12-09 |
| `docs/design/` | 648 | la mayor parte del peso | maquetas y capturas por versión de rediseño (v2, v3, v4, mobile, trip-*) | |
| `docs/audits/` | 31 | | 22 auditorías fechadas (2026-10-15 a 2026-12-11), probes TS, evidencia | |
| `docs/practices/` | 14 | | reglas vinculantes vigentes | |
| `docs/` (raíz y `security/`) | 6 | | `SELF-HOSTING.md` (1963 l.), `SELF-HOSTED-RUNNER.md` (288), `CI-COST.md` (160), `use-cases.md`, `security/gitleaks-triage.md` (39), `security/rfc9700-checklist.md` (48) | |
| `.planning/` | 518 | ~11,6 MB | 375 MD, 138 PNG | 2026-12-08 |
| `.planning/milestones/` | 296 | ~3,4 MB | fases cerradas v2.0 (179), v3.0 (70), v3.1 (47) | |
| `.planning/qa/` | 138 | ~7,8 MB | capturas de QA (screens-theme 96, visual-registration 24, visual 10, visual-demo 8) | |
| `.planning/phases/` | 37 | | fases 20-26 (seguridad, deploy, confiabilidad, supply chain) | |

Leí completos `docs/SELF-HOSTED-RUNNER.md` (secciones de riesgo, lanes y versiones) y `docs/security/gitleaks-triage.md` porque sostienen OPS-01, OPS-03 y OPS-26. Del resto de `docs/` y `.planning/` relevé estructura, tamaños, fechas y referencias desactualizadas: hay unos 101 archivos que mencionan Workers, Neon, Wrangler o Railway.

Plan de limpieza sugerido:
1. Sacá de git los PNG de `docs/design/*` de rediseños cerrados (v2, v3, mobile-enhancement, archive) y de `.planning/qa/*`. Llevalos a un release asset o a Git LFS y dejá un índice en Markdown. Ahorra unos 80 MB por clone.
2. Mové `.planning/milestones/` a una rama `archive/planning` o a un tarball adjunto a un release. Ya está excluido de `.graphifyignore`.
3. Mové `ANALISIS-REPO.md` y `codex-review.md` (2026-07, describen la arquitectura Workers/Neon) a `docs/audits/` con fecha en el nombre y una nota de "histórico". Borrá el symlink `AUDITORIA-GEMINI.md` de la raíz.
4. Marcá `SETUP.md` y `DEVELOPMENT.md` (18 y 24 referencias a Workers/Neon) como camino alternativo o actualizalos. `CLAUDE.md` ya describe el self-hosting y el CI actuales.
5. Mové `uat-passkeys.spec.ts` (raíz, usa por defecto la credencial del admin bootstrap del Keycloak de desarrollo) a `tests/e2e/` o borralo si ya lo cubre `idp-passkey-*.spec.ts`.
