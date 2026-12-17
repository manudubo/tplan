# Upgrade planificado de hono, Node y Postgres

Estado: **primer experimento implementado (2026-12-17), sin correr en CI ni en el servidor**. Node 22 y Postgres 16
siguen siendo el default; el cambio de cada uno es una variable de `.env` y una acción manual del dueño.

## Versiones de hoy (leídas del repo el 2026-12-13)
| Pieza | Versión | Dónde |
|---|---|---|
| hono | 4.13.24 | `package-lock.json` (`backend/package.json` pide `^4.13.24`) |
| @hono/node-server | 2.1.11 | `package-lock.json` |
| Node | 22 | `deploy/selfhost/backend/Dockerfile` y `frontend/Dockerfile` (`node:22-alpine`), CI `^22.12.0` |
| Postgres | 16 | `docker-compose.prod.yml` (`postgres:16-alpine`, sobreescribible con `POSTGRES_IMAGE`), CI `postgres:16.15-alpine`, `pg_dump` 16 en `ci-tools.sh` |

Producción comparte el Postgres entre la app y Keycloak 26.8.1 (`KC_DB_URL` en el mismo compose).

## Versiones destino
- **Node 24:** ya figura en `engines` (`^22.12.0 || ^24.0.0 || >=26.0.0`). Es el único destino que el repo fija.
- **hono:** seguir en 4.x. Las menores y parches llegan por Dependabot (grupo `npm-minor-patch`, espera de 7 días);
  las mayores están ignoradas a propósito en `.github/dependabot.yml` y se hacen a mano.
- **Postgres:** el repo no fija destino. Cómo elegirlo: la mayor más alta que (1) Keycloak 26.8.1 lista como base
  soportada, (2) tiene imagen oficial alpine en `public.ecr.aws/docker/library/postgres`, y (3) tiene paquete
  `postgresql-client-N` para `ci-tools.sh`. Anotar la elección en esta ficha.

## Ficha
- **Hipótesis:** subir con un paso por pieza (primero Node, después Postgres) y con el CI como red evita un salto
  grande sin vuelta atrás.
- **Primer experimento:** un job de CI aparte (no requerido) que corra `backend` y `frontend` con Node 24 y otro el
  backend contra la imagen nueva de Postgres, incluido `backend/tests/system/upgrade-path.test.ts`.
- **Métrica:** las dos suites completas pasan igual que en Node 22 / Postgres 16; tiempo del job dentro del 10 %.
- **Riesgo:** Node es reversible (cambiar `NODE_IMAGE`). Postgres no: el directorio de datos de una mayor no abre
  en otra, hace falta `pg_dump`/restore (`deploy/selfhost/scripts/backup.sh` ya hace `pg_dump -Fc` de las dos bases)
  o `pg_upgrade`. El CI fija `16.15` y prod usa `16` flotante: unificarlos al subir.
- **Acción manual del dueño:** el cambio de imagen de Postgres en el servidor, con backup verificado antes.

## Implementado (2026-12-17)
Rama `ux5/upgrade`. Nada se corrió contra el servidor.

- **Postgres de CI = Postgres de prod.** `test-backend` usa el mismo digest que el default de `POSTGRES_IMAGE`
  (`16.16-alpine`, `sha256:32d89e53…`, espejo ECR). El `pg_dump` del chequeo de esquema de `upgrade-path.test.ts`
  corre dentro del contenedor del servicio (`scripts/ci/pg-dump-service.sh`, `PG_DUMP`), así que el cliente del
  runner ya no tiene que seguir a la mayor del servidor; el test elige el `pg_dump` de la mayor del servidor.
- **Node 24.** Workflow nuevo `.github/workflows/upgrade-compat.yml` (no requerido; ningún deploy lo sigue): en PRs
  que tocan una versión, los martes y a mano. Jobs `node24-frontend` y `node24-backend` (suites completas).
  `.nvmrc` = `22`, y `frontend/tests/workflows-upgrade.test.ts` exige que `engines`, los dos `Dockerfile` y todo
  `setup-node` fuera de ese workflow digan la misma mayor. Los builds del compose pasan `NODE_IMAGE` sin valor: sin
  la variable manda el `ARG` del Dockerfile.
  - **Decisión: el default sigue en 22.** El job de 24 nunca corrió (no hay Node 24 acá) y es la única compuerta.
    Pasar a 24 es una línea en el `.env` del servidor (`NODE_IMAGE=…node:24-alpine@sha256:deb5d667…`, comentada
    en `.env.example`) y se revierte borrándola; cambiar el default del repo vendría después, en un PR que toque
    `.nvmrc`, `Dockerfile` y `setup-node` juntos (el test de arriba lo obliga).
- **Postgres destino: 18** (fuentes y fechas en `docs/security/upgrade-postgres-18-postgis.md`). Keycloak 26.8.x
  lista 14 a 18 y prueba con 18; hay `postgres:18-alpine` (18.7) y `postgis/postgis:18-3.7-alpine` (solo amd64);
  PGDG publica `postgresql-client-18` para noble. Job `postgres18-backend` en el mismo workflow, sobre la imagen
  postgis 18 y con `REQUIRE_POSTGIS=1`, corre toda la suite del backend (incluye `upgrade-path.test.ts`).
- **Compose.** `POSTGRES_VOLUME` (default `pgdata`) y el volumen nuevo `pgdata18`; `PGDATA` fijo en
  `/var/lib/postgresql/data` (las imágenes 18+ lo movieron). Sin variables no cambia nada, salvo que el primer
  deploy recrea el contenedor de Postgres una vez porque cambió su entorno.
- **`restore.sh`** restaura dumps con PostGIS (crea la extensión como `postgres` y filtra de la lista las entradas
  de superusuario) y rechaza, antes de tocar nada, un dump con PostGIS sobre una imagen sin PostGIS.
- **Runbook** del upgrade en vivo, con backup, drill, restauración de las dos bases, verificación y rollback:
  `docs/security/upgrade-postgres-18-postgis.md`.

### hono: plan para el dueño (no hecho)
Hoy: `hono` 4.13.24, `@hono/node-server` 2.1.11, `@hono/zod-validator` 0.9.1 (lockfile). En npm, el 2026-12-17:
`hono` `latest` = 5.0.3 (`latest-4` = 4.13.27), `@hono/node-server` 2.1.13 (peer `hono: ^4 || ^5.0.0-0`),
`@hono/zod-validator` 0.9.1 (peer `hono: >=4.11.2`). Subir a 5 cambia el lockfile, que las reglas de los agentes
prohíben; queda como acción manual, en un PR propio y después de los upgrades de Node y Postgres:

```sh
git switch -c chore/hono-5 origin/main
npm install hono@^5.0.3 @hono/node-server@^2.1.13 --workspace=backend
npm ls hono                                   # una sola copia, 5.x
(cd backend && npx tsc --noEmit && npx vitest run)
npm run openapi --workspace=backend && git diff --stat docs/api/openapi.json   # tiene que quedar igual
(cd frontend && npm run typecheck && npx vitest run)
```

Leer antes la guía de migración de hono 4 a 5 y quitar `hono` de los `ignore` de `.github/dependabot.yml` solo
si se decide seguir las mayores automáticamente. Mientras tanto, las 4.x siguen llegando por Dependabot.

### Escrito, sin correr
Los tres jobs de `upgrade-compat.yml`, el compose sobre la 18, el runbook y las ramas PostGIS de los tests del
backend (acá no hay Node 24, ni PostGIS, ni red para bajar imágenes). `shellcheck` tampoco está acá.
