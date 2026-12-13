# Upgrade planificado de hono, Node y Postgres

Estado: **solo ficha**. Nada implementado: cambiar imágenes o el CI no es un experimento detrás de un flag.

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
