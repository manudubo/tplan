# Runbook: push a `main` fuera del host de producción (modelo pull, OPS-01, OPS-03)

Auditoría 2026-12-12 (`docs/audits/2026-12-12-auditoria-completa/10-infra-ci-supply-chain.md`), OPS-01 y
OPS-03. Hoy un push a `main` termina en un job que corre en un runner propio **dentro del host de
producción** (`release-images.yml`, job `deploy`, o todo el CI si `MAIN_BUILD_ON_GITHUB` no está prendida).
Con este modelo el host deja de recibir jobs: un timer del propio host pregunta cada 5 minutos si hay un
release nuevo, lo verifica y lo despliega. Ningún runner de CI vive en el servidor.

Todo está **preparado en el repo y no aplicado**. Hasta que hagas los pasos de abajo no cambia nada.

## Qué hay en el repo

| Pieza | Archivo | Qué hace |
|---|---|---|
| Puntero del release | `.github/workflows/release-images.yml` (último paso de `build`) | Después de las cuatro imágenes y sus attestations, publica `ghcr.io/<dueño>/travelmap-release:main` (y `:<commit>`): una imagen mínima cuyas etiquetas `tplan.release.<CLAVE>` llevan el manifiesto del release |
| Lector en el host | `deploy/selfhost/scripts/pull-release.sh` | Pide a GHCR un token anónimo de lectura, baja el manifiesto y el config del puntero (cada uno contra su sha256), arma el manifiesto y llama a `deploy-release.sh` |
| Unidades | `deploy/selfhost/systemd/examples/travelmap-pull-release.{service,timer}.example` | Servicio oneshot como usuario de deploy y timer cada 5 minutos |
| Interruptor | `RELEASE_PULL_ENABLED` en `.env` | Apagado por defecto: sin `true` el script no lee nada |

## Decisión: de dónde sale el release

Elegido: **una etiqueta en GHCR** (`travelmap-release:main`). Las otras opciones y por qué no:

- **Asset de un GitHub Release.** Si el repositorio es privado, leerlo pide un token de GitHub en el host, y
  cada push a `main` sería un release público más en la página del repo.
- **Archivo en GitHub Pages.** Pages se publica entero desde `deploy-frontend.yml`: sumar un archivo obliga a
  redesplegar el sitio desde otro workflow, y un deploy de Pages fallido dejaría el host sin releases.
- **GHCR** ya es de donde el host baja las imágenes, los paquetes se decidieron públicos
  (`ops-03-runners-efimeros.md`, paso 4), se lee sin secretos y sin escribir nada, y el contenido se
  comprueba por digest.

Qué garantiza cada capa, de afuera hacia adentro:

1. El manifiesto de la etiqueta coincide con su `Docker-Content-Digest` y el config con su digest.
2. Sólo se aceptan las seis claves conocidas, sin espacios, comillas ni `$` (nunca se ejecuta nada).
3. `deploy-release.sh` aplica todos sus controles: prefijo `RELEASE_IMAGE_PREFIX`, `@sha256`, commit en
   `origin/main` y no anterior al checkout (después de un `git fetch`), args del frontend iguales a los del
   `.env`.
4. **Obligatorio en este modo:** `gh attestation verify` de cada imagen (firmada por `release-images.yml` de
   tu repo en un runner de GitHub) antes de cualquier pull. Sin runner, la attestation es lo que ata una
   imagen a tu workflow; por eso `pull-release.sh` no arranca sin `RELEASE_VERIFY_ATTESTATION=true`.
5. Después del pull, el RepoDigest y la etiqueta de revisión de cada imagen (como hoy).

El puntero en sí no se firma: si alguien pudiera cambiar la etiqueta, sólo podría apuntar a imágenes que ya
pasan los controles 3 y 4, es decir a un release legítimo de `main` igual o más nuevo.

## Pasos (acción manual del dueño, en orden)

Requisitos: los pasos 1 a 5 de `ops-03-runners-efimeros.md` (imágenes por digest, build en GitHub,
`RELEASE_IMAGE_PREFIX` en `.env`) y el paso 7 (`gh` instalado y `RELEASE_ATTESTATION_REPO`).

1. **Primer release con el puntero.** Con `MAIN_BUILD_ON_GITHUB=true`, el próximo push a `main` publica
   `travelmap-release`. Mirá en el log de "Release images" la línea `Release pointer ... -> <commit>`.
2. **Hacer público el paquete.** GitHub > Packages > `travelmap-release` > Package settings > Change
   visibility > Public (como los otros cuatro). Sin esto el host no puede leerlo sin token.
3. **Probar a mano en el host**, como usuario de deploy, sin cambiar nada:

   ```bash
   cd deploy/selfhost
   # en .env: RELEASE_PULL_ENABLED=true, RELEASE_VERIFY_ATTESTATION=true, RELEASE_ATTESTATION_REPO=<dueño>/<repo>
   ./scripts/pull-release.sh --check     # lee el puntero, valida y verifica attestations; no despliega
   ./scripts/pull-release.sh --dry-run   # muestra lo que haría
   ```

   `--check` tiene que terminar con "Each image has build provenance ..." y "Release ...: images from ...".
4. **Instalar las unidades** (reemplazá `@USER@` por el usuario de deploy y `@SELFHOST_DIR@` por la carpeta
   `deploy/selfhost`):

   ```bash
   for f in travelmap-pull-release.service travelmap-pull-release.timer; do
     sed -e "s#@USER@#<usuario-deploy>#g" -e "s#@SELFHOST_DIR@#$PWD#g" \
       "systemd/examples/$f.example" | sudo tee "/etc/systemd/system/$f" >/dev/null
   done
   sudo systemctl daemon-reload
   sudo systemctl start travelmap-pull-release.service   # una vez, a mano
   journalctl -u travelmap-pull-release.service -n 50
   sudo systemctl enable --now travelmap-pull-release.timer
   ```

5. **Sacar el runner del host.** En GitHub, borrá la variable `RUNNER_DEPLOY` (el job `deploy` deja de correr:
   su `if` la exige). En el host: `sudo systemctl disable --now travelmap-release.path` (el spool ya no
   recibe nada) y el runner que quede (`travelmap-runner.service`, `travelmap-runner-light.service` o
   `travelmap-runner-jit.service`): `sudo systemctl disable --now <unidad>`. Después desregistralo según
   `docs/SELF-HOSTED-RUNNER.md` (`uninstall.sh` con un token de remoción) y comprobá en Settings > Actions >
   Runners que no queda ninguno de este host.
6. **Cortar lo que sobra.** Con el runner fuera: el grupo `travelmap-release` y la carpeta
   `/var/lib/travelmap-release` pueden quedar vacíos o borrarse; el token JIT
   (`/etc/travelmap-runner/jit-token`) se revoca en GitHub y se borra; la tabla nftables del runner
   (`nftables-runner.sh remove`) ya no hace falta.

Cómo verificás: después de un push a `main`, a los 5 minutos como mucho `journalctl -u
travelmap-pull-release.service` muestra "Release ... deployed from ...", `./scripts/status.sh` y
`https://<PUBLIC_HOST>/version.json` muestran el commit nuevo, y `state/release/pull/last-digest` tiene el
digest del puntero. Entre pushes cada tick dice "No new release".

## Qué hace cuando algo falla

- Un release que `deploy-release.sh` rechaza o que falla al desplegar queda en `state/release/pull/failed/`
  y su digest en `state/release/pull/failed-digest`; la unidad falla una vez y los ticks siguientes no lo
  reintentan (dicen cómo). Para reintentar: `rm state/release/pull/failed-digest`. El próximo push a `main`
  trae otro digest y se intenta solo.
- GHCR caído o el paquete privado: la unidad falla con el motivo y el sitio sigue con el release anterior.
- Dos corridas a la vez: la segunda sale sin hacer nada (lock).

## Vuelta atrás, de menor a mayor

- **Release malo:** `./scripts/deploy-release.sh --rollback` (imágenes del release anterior; las migraciones
  no vuelven atrás). Para que el timer no vuelva a desplegar el mismo puntero, el rollback no toca
  `pull/last-digest`: el próximo release nuevo de `main` sí se despliega.
- **Pausar el modo pull:** `sudo systemctl disable --now travelmap-pull-release.timer` o
  `RELEASE_PULL_ENABLED=false` en `.env` (el script sale sin leer nada).
- **Volver al runner en el host:** reinstalá el runner (`install.sh` con un token de registro), volvé a
  poner `RUNNER_DEPLOY` en GitHub y `sudo systemctl enable --now travelmap-release.path`
  (`ops-03-runners-efimeros.md`, pasos 4 y 5).
- **Volver al build en el host:** `MAIN_BUILD_ON_GITHUB=false` y `./scripts/update.sh`, como hasta ahora.

## Verificaciones automáticas

| Qué | Dónde |
|---|---|
| Apagado por defecto, exige attestation, lee el puntero anónimo por digest, token fuera de argv, labels como datos, no redespliega ni reintenta en cada tick, `--check` con el `deploy-release.sh --validate` real | `deploy/selfhost/tests/scripts.test.sh` (pull-release) |
| El puntero se publica al final, después de las attestations, con las mismas claves que leen `pull-release.sh` y `deploy-release.sh` | `frontend/tests/workflows-release-images.test.ts` |
