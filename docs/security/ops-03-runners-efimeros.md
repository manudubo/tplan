# Runbook: imágenes por digest, build fuera del host y runners efímeros (OPS-01, OPS-03)

Auditoría 2026-12-12 (`docs/audits/2026-12-12-auditoria-completa/10-infra-ci-supply-chain.md`), hallazgos
OPS-01 (el push a `main` construye y despliega en el host de producción), OPS-03 (runner persistente con estado
compartido: digests, limpieza, runners efímeros) y, de paso, OPS-04 y OPS-09. Sigue a la ola 3
(`docs/security/ola3-infra-runbook.md`), que ya sacó del host los PR y Dependabot.

Todo está **preparado en el repo y no aplicado**: nadie tocó el servidor, los runners, GHCR, las variables
del repositorio ni el DNS. Hasta que hagas los pasos de abajo, el comportamiento es exactamente el de hoy.

## Qué hay en el repo

| Pieza | Archivo | Qué hace | Se activa con |
|---|---|---|---|
| Digests de imágenes de terceros | `deploy/selfhost/scripts/pin-image-digests.sh`, `deploy/selfhost/image-digests.pending` | Lista cada imagen de terceros de los compose, los Dockerfiles y el CI (servicios y contenedores de los workflows, el BuildKit del builder de releases, `scripts/ci/keycloak-flow.sh` y `registration-stack.sh`); `--write` escribe `nombre:tag@sha256:<digest>`; `--check` (en `scripts.test.sh`) falla con una imagen nueva sin digest | Paso 1 |
| Reuso verificado en CI | `scripts/ci/docker-pull-retry.sh` | Una imagen fijada por digest sólo se reusa si su RepoDigest coincide; si no, se baja de nuevo | Ya activo para imágenes fijadas (hoy ninguna de CI) |
| Limpieza entre jobs | `deploy/selfhost/runner/job-cleanup.sh`, `job-cleanup.conf.example` | Vacía `_work`, `_diag` y `~/.cache`, poda Docker con retención y avisa de unidades de usuario raras | Paso 2 |
| Red cortada por usuario de runner | `deploy/selfhost/runner/nftables-runner.sh` | Tabla nftables por UID: sin puertos de producción en loopback, sin tailnet, LAN ni metadata | Paso 3 |
| Build en GitHub y deploy por digest | `.github/workflows/release-images.yml`, `deploy/selfhost/scripts/deploy-release.sh`, `frontend-build-args.sh`, `systemd/examples/travelmap-release.*.example` | Con `MAIN_BUILD_ON_GITHUB=true`, todo el CI de `main` corre en GitHub, las imágenes se construyen allá y el host sólo recibe un manifiesto y despliega por digest | Pasos 4 y 5 |
| Provenance firmada por imagen | `release-images.yml` (`actions/attest-build-provenance`), `deploy-release.sh` (`RELEASE_VERIFY_ATTESTATION`) | Attestation SLSA por imagen en GHCR; el host la verifica con `gh attestation verify` antes del pull | Paso 7 (el host); la firma sale sola con el paso 5 |
| Deploy sin runner en el host (modelo pull) | `deploy/selfhost/scripts/pull-release.sh`, `systemd/examples/travelmap-pull-release.*.example`, puntero `travelmap-release:main` de `release-images.yml` | El host lee el último release de GHCR con un timer y lo despliega con `deploy-release.sh`; ningún runner vive en el servidor | `docs/security/pull-deploy-sin-runner.md` |
| Runner efímero | `deploy/selfhost/runner/jit-runner.sh`, `travelmap-runner-jit.service.example` | Un registro JIT por job, limpieza antes y después | Paso 6 |

## Orden recomendado

Cada paso es independiente y tiene su vuelta atrás. El orden va de menor a mayor riesgo; los pasos 4 y 5
son los que cierran OPS-01.

### 1. Fijar las imágenes por digest

En tu máquina (o en el servidor), con red y con `crane`, `docker buildx` o `skopeo` instalado:

```bash
cd deploy/selfhost
./scripts/pin-image-digests.sh --list      # las 9 referencias de image-digests.pending, con archivo y línea
./scripts/pin-image-digests.sh --write     # resuelve cada una y la reescribe con @sha256:...
git -C ../.. diff                          # sólo cambian líneas de imagen, también en .github/workflows y scripts/ci;
                                           # image-digests.pending queda con comentarios
./scripts/pin-image-digests.sh --check     # "every third-party image is pinned by digest"
```

Un solo comando cubre también lo que corre el CI: el servicio Postgres de `ci.yml`
(`postgres:16.15-alpine`), la imagen de BuildKit del builder de `release-images.yml`
(`BUILDKIT_IMAGE`, hoy `moby/buildkit:buildx-stable-1`, el tag que buildx usa por defecto, pasado con
`--driver-opt image=`) y las imágenes de Keycloak, Mailpit y Postgres de `scripts/ci/keycloak-flow.sh` y
`registration-stack.sh`. Cualquier workflow nuevo con un `image:`, `container:` o `docker://` sólo por tag
hace fallar `--check`. `docker-pull-retry.sh` ya verifica el RepoDigest de una imagen fijada antes de
reusarla, y `local-real-stack.sh` sigue leyendo la versión de Keycloak (el tag, sin el digest).

El digest es el del índice multi-arquitectura (el mismo que resuelve `docker pull nombre:tag`), así que
sirve en amd64 y arm64. El tag queda al lado para leerlo y para Dependabot. Subilo en un PR: el CI corre
`scripts.test.sh` y desde ese momento cualquier imagen nueva sin digest hace fallar el test.

Para renovar (por ejemplo un parche nuevo de `postgres:16-alpine`): `./scripts/pin-image-digests.sh --refresh`
y otro PR. Si `--write` no puede resolver una sola referencia no escribe nada.

Cómo verificás: en el servidor, `./scripts/deploy.sh` construye igual que antes y `docker compose images`
muestra los mismos tags. Vuelta atrás: `git revert` del commit de los digests.

### 2. Limpieza después de cada job en el runner persistente

```bash
sudo mkdir -p /etc/systemd/system/travelmap-runner.service.d
sed "s#@RUNNER_KIT@#$PWD/deploy/selfhost/runner#g" deploy/selfhost/runner/job-cleanup.conf.example \
  | sudo tee /etc/systemd/system/travelmap-runner.service.d/job-cleanup.conf
sudo systemctl daemon-reload && sudo systemctl restart travelmap-runner.service
```

Repetilo con `travelmap-runner-light.service.d` si tenés la instancia `light`. El usuario `gh-runner` tiene
que poder leer y ejecutar `job-cleanup.sh` (no puede escribirlo: si pudiera, un job lo reemplazaría).

Cómo verificás: el próximo job de `main` termina con líneas `job-cleanup: ...` en "Complete job", y
`sudo -u gh-runner ls ~gh-runner/actions-runner/_work` queda vacío. Los jobs con navegador tardan más la
primera vez porque Playwright vuelve a bajar los navegadores; si te molesta, agregá
`Environment=CLEANUP_KEEP_CACHE=ms-playwright` al drop-in (aceptás que un job pueda dejar un navegador
alterado). Vuelta atrás: borrar el drop-in, `daemon-reload`, `restart`.

### 3. nftables por usuario de runner

```bash
cd deploy/selfhost/runner
./nftables-runner.sh render                         # leelo
sudo ./nftables-runner.sh check                     # nft -c: parsea, no carga nada
sudo RUNNER_USERS=gh-runner ./nftables-runner.sh install
```

Toma los puertos de `.env` (`PROXY_PORT`, `KC_ADMIN_PORT`, `KC_ADMIN_PROXY_PORT`). Para que sobreviva a un
reinicio, agregá `include "/etc/nftables.d/travelmap-runner.nft"` en `/etc/nftables.conf` y
`sudo systemctl enable nftables`.

Cómo verificás:

```bash
sudo -u gh-runner curl -s -m 3 -o /dev/null -w '%{http_code}\n' http://127.0.0.1:28081/auth/   # 000 (rechazado)
curl -s -m 3 -o /dev/null -w '%{http_code}\n' http://127.0.0.1:28081/auth/                     # como vos: responde
sudo -u gh-runner curl -s -m 5 -o /dev/null -w '%{http_code}\n' https://github.com/            # 200
sudo nft list table inet travelmap_runner                                                     # contadores
```

Después corré el workflow CI de `main` a mano (Run workflow) y mirá que siga verde. Ojo: si tu DNS está en
la LAN (por ejemplo el router en `192.168.x.x`) y `gh-runner` lo consulta directo, la resolución falla;
con `systemd-resolved` (127.0.0.53) no pasa. Vuelta atrás: `sudo ./nftables-runner.sh remove`.

Complemento opcional, que hay que medir antes como pasó con `InaccessiblePaths`: en un drop-in del runner,
`IPAddressDeny=100.64.0.0/10 10.0.0.0/8 172.16.0.0/12 192.168.0.0/16 169.254.0.0/16`,
`MemoryMax=6G`, `CPUQuota=600%`, `TasksMax=4096`. nftables ya cubre los contenedores rootless; esto sólo
suma un segundo cerrojo para el proceso del runner.

### 4. Preparar el host para recibir releases

Todavía sin prender nada en GitHub.

1. Grupo y spool. El runner sólo escribe el manifiesto; el usuario de deploy (el que corre `deploy.sh`
   y es dueño de `.env`) lo lee:

   ```bash
   sudo groupadd --system travelmap-release
   sudo usermod -aG travelmap-release gh-runner
   sudo usermod -aG travelmap-release <usuario-deploy>
   sudo install -d -m 2770 -o <usuario-deploy> -g travelmap-release /var/lib/travelmap-release/incoming
   sudo systemctl restart travelmap-runner.service      # para que el runner tome el grupo nuevo
   ```

2. En `.env`: `RELEASE_IMAGE_PREFIX=ghcr.io/<tu usuario de GitHub en minúsculas>/travelmap-`.
   Sin esa variable `deploy-release.sh` no hace nada.

3. Unidades de systemd (copiá, reemplazá `@USER@` por el usuario de deploy y `@SELFHOST_DIR@` por la
   carpeta `deploy/selfhost`):

   ```bash
   for f in travelmap-release.path travelmap-release.service; do
     sed -e "s#@USER@#<usuario-deploy>#g" -e "s#@SELFHOST_DIR@#$PWD/deploy/selfhost#g" \
       "deploy/selfhost/systemd/examples/$f.example" | sudo tee "/etc/systemd/system/$f" >/dev/null
   done
   sudo systemctl daemon-reload && sudo systemctl enable --now travelmap-release.path
   ```

4. GHCR. Las imágenes se publican como paquetes de tu cuenta (`travelmap-backend`, `travelmap-backend-tools`,
   `travelmap-keycloak`, `travelmap-proxy`). Si quedan privados, el usuario de deploy necesita
   `docker login ghcr.io` con un token fino de sólo lectura de paquetes; si los hacés públicos, no. Las
   imágenes no llevan secretos (`.env` se monta en tiempo de ejecución), pero sí tu frontend y tu tema de
   Keycloak.

   Decisión tomada: **públicos**. El código, el frontend y el tema ya son públicos en el repo, las imágenes no
   llevan secretos y así el host no guarda un token de GitHub. GHCR crea cada paquete como privado: después del
   primer release, en GitHub, Packages > cada paquete > Package settings > Change visibility > Public. Si
   preferís privados, alcanza con no hacer ese paso y crear el token de lectura de arriba.

Qué chequea `deploy-release.sh` antes de tocar algo: que el manifiesto tenga sólo las claves conocidas, cada
imagen con el prefijo y `@sha256`, que el commit esté en `origin/main` y no sea anterior al checkout (no hay
downgrade silencioso), y con `FRONTEND_MODE=selfhost` que el frontend se haya construido con los mismos
`FEATURE_*`, `REGISTRATION_ENABLED`, `KEYCLOAK_REALM`, `TILE_PROVIDER` y `TILE_URL` que da tu `.env`. Después: backup,
fast-forward del checkout al commit, `docker compose pull` por digest, RepoDigest y label de revisión de
cada imagen, `deploy.sh --no-build` (migraciones y reinicio) y smoke (si falla, el servicio queda en error).

### 5. Prender el build en GitHub (cierra OPS-01)

En GitHub, Settings > Secrets and variables > Actions > Variables:

1. `RUNNER_DEPLOY`: el JSON de etiquetas del runner que va a entregar el manifiesto, por ejemplo
   `["self-hosted","travelmap-light"]`. Es el único job que va a seguir corriendo en el servidor.
2. Si tu `.env` cambia algún `FEATURE_*`, `REGISTRATION_ENABLED`, `KEYCLOAK_REALM`, `TILE_PROVIDER` o `TILE_URL`:
   `RELEASE_FRONTEND_ENV` con esas líneas `NOMBRE=valor` (una por línea). Si no coinciden,
   `deploy-release.sh` rechaza el release y te dice qué valor difiere.
3. Al final, `MAIN_BUILD_ON_GITHUB=true`.

Desde el próximo push a `main`:

- CI, Security, Keycloak flow y Visual baselines corren en runners de GitHub ("Runner name: GitHub
  Actions ..." en "Set up job"). Ojo con los minutos: `docs/CI-COST.md`.
- "Release images" corre después de un CI verde: `build` en `ubuntu-latest` (permisos `contents: read`,
  `packages: write`), `deploy` en tu servidor sin token (`GITHUB_TOKEN Permissions` vacío), sin checkout y sin
  instalar nada.
- En el servidor: `journalctl -u travelmap-release.service -n 100`, `./scripts/status.sh` muestra el commit
  nuevo, y `https://<PUBLIC_HOST>/version.json` también (con `FRONTEND_MODE=selfhost`).
- El manifiesto queda en `deploy/selfhost/state/release/done/` (o `failed/`), y el release vigente en
  `state/release/current.env`.

Mientras esté prendido no corras `update.sh` (reconstruye en el host); si lo hacés, el próximo release vuelve
a dejar las imágenes de GitHub. `./scripts/compose.sh up` sin las variables de imagen usaría las `:local`:
para comandos a mano, usá `deploy-release.sh`.

Vuelta atrás, de menor a mayor:

- Release malo: `./scripts/deploy-release.sh --rollback` (imágenes del release anterior; las migraciones no
  vuelven atrás, el checkout queda donde está).
- Volver al build en el host: borrá `MAIN_BUILD_ON_GITHUB` (o ponela en `false`) y corré
  `./scripts/update.sh`. El CI de `main` vuelve a los runners del servidor.
- Apagar la recepción: `sudo systemctl disable --now travelmap-release.path`.

Limpieza de imágenes viejas en el host (opcional; un rollback vuelve a bajar por digest):
`docker image prune -a --filter until=336h`.

### 6. Runner efímero (JIT)

Alternativa preferida: el modelo pull (`docs/security/pull-deploy-sin-runner.md`) saca el último job del
servidor y este paso deja de hacer falta. El runner JIT sirve si todavía querés un runner propio en el host.

Con el paso 5 hecho, en el servidor sólo queda el job de entrega, así que alcanza con un runner y puede ser
efímero.

1. Token: un token fino de GitHub (o de una GitHub App) con **Administration: write** sólo sobre este
   repositorio. Guardalo como root: `sudo install -d -m 0700 /etc/travelmap-runner` y
   `sudo install -m 0400 /dev/stdin /etc/travelmap-runner/jit-token` (pegalo y Ctrl-D). Nunca en `.env`.
2. Sacá el registro persistente, conservando los archivos del runner: `sudo RUNNER_REMOVE_TOKEN=<token de
   remoción> deploy/selfhost/runner/uninstall.sh` según `docs/SELF-HOSTED-RUNNER.md`, y comprobá que no queda
   `~gh-runner/actions-runner/.runner`. Si desinstala también la carpeta, corré `install.sh` sin
   `RUNNER_TOKEN` (instala sin registrar).
3. Probalo a mano una vez: `sudo deploy/selfhost/runner/jit-runner.sh --once` y lanzá un workflow que use
   ese label. Antes podés ver el plan sin tocar nada con `DRY_RUN=1`.
4. Instalá la unidad: copiá `travelmap-runner-jit.service.example` a
   `/etc/systemd/system/travelmap-runner-jit.service`, reemplazá `@USER@`, `@UID@` (`id -u gh-runner`),
   `@RUNNER_DIR@` y `@RUNNER_KIT@`, ajustá `RUNNER_LABELS` al label de `RUNNER_DEPLOY`, y
   `sudo systemctl disable --now travelmap-runner.service && sudo systemctl enable --now travelmap-runner-jit.service`.

Cómo verificás: en Settings > Actions > Runners aparece un runner `eph-...` por job y desaparece al
terminar; `journalctl -u travelmap-runner-jit.service` muestra la limpieza antes y después. Vuelta atrás:
`sudo systemctl disable --now travelmap-runner-jit.service` y reinstalar el persistente con `install.sh`
y un token de registro.

### 7. Verificar la provenance de cada imagen antes del pull (opcional, recomendado)

Desde este cambio, `release-images.yml` (job `build`, el único con `id-token: write` y `attestations: write`)
firma una attestation de provenance SLSA por imagen con `actions/attest-build-provenance` (fijada por SHA,
v3.2.0) y la sube a GHCR al lado de la imagen (`push-to-registry: true`). No hace falta prender nada en
GitHub: sale sola con el paso 5.

Decisión tomada: la versión fijada es v3.2.0 (`96278af6caaf10aea03fd8d33a09a777ca52d62f`, el commit al que
apunta el tag, leído con `git ls-remote` sin tocar nada). Hay una v4, pero desde acá no se pudieron leer sus
entradas; la v3 conserva las de la v2 (`subject-name`, `subject-digest`, `push-to-registry`) y corre en
Node 24. Subir a v4 es un PR de Dependabot revisado como cualquier otro. Para ver el SHA de un tag:

```bash
git ls-remote https://github.com/actions/attest-build-provenance 'refs/tags/v3.2.0' 'refs/tags/v3.2.0^{}'
# si aparece una línea ^{} (tag anotado), el SHA a fijar es el de esa línea
```

En el host, como usuario de deploy:

1. Instalá `gh` (paquete oficial de GitHub CLI). Probalo a mano con el primer release:

   ```bash
   gh attestation verify oci://ghcr.io/<dueño>/travelmap-backend@sha256:<digest> \
     --repo <dueño>/<repo> --signer-workflow <dueño>/<repo>/.github/workflows/release-images.yml \
     --deny-self-hosted-runners --bundle-from-oci
   ```

   El digest sale de `state/release/current.env`. Si `gh` pide `gh auth login` aun leyendo de GHCR, usá un
   token fino **sin ningún permiso** (sólo lectura pública); no le des acceso a paquetes ni a código.
2. En `.env`: `RELEASE_VERIFY_ATTESTATION=true` y `RELEASE_ATTESTATION_REPO=<dueño>/<repo>`.
   `RELEASE_ATTESTATION_SOURCE=api` sólo si preferís leer la attestation desde la API de GitHub en vez de GHCR.
3. `./scripts/deploy-release.sh --validate state/release/current.env` tiene que terminar con
   "Each image has build provenance ...".

Qué chequea: cada imagen del release, por digest, firmada por `release-images.yml` de ese repositorio en un
runner de GitHub (no self-hosted). Si una falla, el release se corta antes del backup, del checkout y del
pull, y el manifiesto queda en `state/release/failed/`. Vuelta atrás: `RELEASE_VERIFY_ATTESTATION=false`.

### 8. Lo que falta (no preparado acá)

- **cosign.** Las attestations de GitHub ya cubren la provenance; cosign sólo sumaría una firma con clave
  propia, que no hace falta mientras la identidad sea el workflow de este repositorio.
- **Digests reales.** BuildKit y las imágenes de CI ya están en la lista de `pin-image-digests.sh`; los
  digests los escribe el paso 1 (necesita los registros, no se resuelven desde el repo).
- **Imágenes del entorno de desarrollo** (`keycloak/docker-compose.yml`, `npm run dev`): quedan por tag a
  propósito; corren en la máquina de quien desarrolla, nunca en un runner ni en el servidor.
- **Aislamiento fuerte.** El runner JIT sigue compartiendo el kernel del host. Decisión y pasos en
  `docs/security/ops-03-runner-microvm.md`: primero el modelo pull (ningún runner en el servidor); si se
  mantienen runners propios, una VM KVM descartable por job (libvirt, overlay sobre imagen base, red con
  salida sólo a Internet). Firecracker y gVisor quedan descartados por ahora, con las condiciones para
  revisarlo.

## Verificaciones automáticas

| Qué | Dónde |
|---|---|
| Ninguna imagen de terceros nueva sin digest (kit, workflows, scripts de CI); escritura todo o nada; sólo cambian líneas de imagen | `deploy/selfhost/tests/scripts.test.sh` (pin) |
| El builder de releases corre la imagen de BuildKit fijada o pendiente de fijar | `frontend/tests/workflows-release-images.test.ts` |
| Manifiesto: claves, prefijo, digest, commit de main sin downgrade, args del frontend; override de imágenes en compose | `deploy/selfhost/tests/scripts.test.sh` (deploy-release) |
| Con `MAIN_BUILD_ON_GITHUB=true` ningún job de `main` cae en el host salvo la entrega; ningún PR llega al host | `frontend/tests/workflows-runner-trust.test.ts` |
| Permisos, secretos, provenance, SBOM, attestation por imagen y el job del host sin token ni instalación | `frontend/tests/workflows-release-images.test.ts` |
| `gh attestation verify` opcional antes de cualquier pull, con repo, workflow firmante y runner de GitHub | `deploy/selfhost/tests/scripts.test.sh` (deploy-release attestation) |
| Reuso de imagen fijada sólo con RepoDigest igual | `scripts/ci/docker-pull-retry.test.sh` |
| Limpieza, JIT (token fuera de argv y de la salida) y reglas nftables | `deploy/selfhost/tests/runner.test.sh` |
