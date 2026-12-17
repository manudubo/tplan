# Runbook: Postgres 16 a 18 con PostGIS (fichas 01 y 07)

Estado: **preparado, sin correr**. Ningún agente corrió nada de esto contra el servidor (Legion). Todo lo que
sigue es una acción manual del dueño, en `deploy/selfhost` del servidor.

Qué cambia: el mismo contenedor `postgres` sirve las dos bases (`travelmap` y `keycloak`), así que pasan juntas
de `postgres:16-alpine` a `postgis/postgis:18-3.7-alpine`. No es un cambio en el lugar: se hace un backup, se
arranca la 18 sobre un volumen **nuevo** (`pgdata18`) y se restaura ahí. El volumen viejo (`pgdata`) queda
intacto, y eso es el rollback.

## Por qué 18 (verificado el 2026-12-17)

| Criterio | Fuente | Resultado |
|---|---|---|
| Keycloak 26.8.1 la soporta | https://www.keycloak.org/server/db y https://www.keycloak.org/server/supported-configurations | PostgreSQL 18.x, 17.x, 16.x, 15.x, 14.x; probada con 18. La 19 no figura. |
| Imagen oficial alpine | Docker Hub `library/postgres` (y su espejo `public.ecr.aws/docker/library/postgres`) | `18-alpine` = `18.7-alpine`, `sha256:5a7b763f3942d5a6fb42d1d966db8b86de69dfb6ebe7a95670231bc110622a9d` |
| Imagen con PostGIS de la misma mayor | Docker Hub `postgis/postgis` | `18-3.7-alpine`, `sha256:c4a1cca6bb0bc00169f4956a5b67e89d209babb43fab1771c3a8dffdfc7155f8`, **solo amd64** |
| `postgresql-client-18` para `ci-tools.sh` | https://www.postgresql.org/download/linux/ubuntu/ (repositorio PGDG) | Publicado para noble (24.04) y jammy; Ubuntu 26.04 trae 18 propio |

La 17 cumple lo mismo pero deja una mayor menos de soporte por el mismo trabajo. Las imágenes 18+ movieron
`PGDATA` a `/var/lib/postgresql/18/docker` (docker-library/postgres#1259); el compose ahora fija
`PGDATA: /var/lib/postgresql/data`, que es el valor de la 16 y mantiene el mismo punto de montaje en la 18.

El CI ya prueba esto: el job `postgres18-backend` de `.github/workflows/upgrade-compat.yml` corre la suite
entera del backend (incluido `tests/system/upgrade-path.test.ts`) sobre esa misma imagen, con
`REQUIRE_POSTGIS=1`. `frontend/tests/workflows-upgrade.test.ts` exige que la línea de `.env.example` y la imagen
de ese job sean la misma.

## Antes de empezar

1. El job **Upgrade compatibility / postgres18-backend** está verde en `main` (Actions, o "Run workflow" a mano).
2. El servidor es amd64: `uname -m` dice `x86_64`. La imagen postgis no tiene arm64.
3. Ya está desplegada una versión con la migración `0042_postgis_places` (sobre la 16 es un no-op que deja
   la función `tplan_postgis_apply()`) y con `restore.sh` que entiende dumps con PostGIS.
4. Hay espacio para un segundo volumen del tamaño del actual: `docker system df -v | grep pgdata`.
5. Elegí una ventana: la app y el login quedan caídos desde el paso 3 hasta el 7 (minutos con los datos de hoy).

## Pasos

```sh
cd ~/travelmap/deploy/selfhost      # o donde viva el checkout del servidor
```

1. **Backup verificado.**
   ```sh
   ./scripts/backup.sh
   ./scripts/backup.sh --list                    # anotá el nombre, p. ej. 20261220-030000
   ./scripts/restore.sh --drill latest           # (encriptado: --identity - < clave, desde tu máquina)
   ```
   El drill restaura las dos bases en `*_drill`, compara conteos y las borra. Guardá la salida: esos conteos
   son los que comparás en el paso 7.

2. **Anotá las versiones de hoy** (para el rollback y para comparar):
   ```sh
   ./scripts/compose.sh exec -T postgres psql -U postgres -tAc 'SELECT version()'
   ./scripts/compose.sh exec -T postgres psql -U postgres -d travelmap -tAc \
     'SELECT count(*) FROM drizzle.__drizzle_migrations'
   ```

3. **Pará todo y apuntá a la 18.** En `.env` (es un archivo con secretos: editalo en el servidor, no lo copies):
   ```sh
   ./scripts/compose.sh down                     # sin -v: los volúmenes quedan
   cat >> .env <<'EOF'
   POSTGRES_IMAGE=docker.io/postgis/postgis:18-3.7-alpine@sha256:c4a1cca6bb0bc00169f4956a5b67e89d209babb43fab1771c3a8dffdfc7155f8
   POSTGRES_VOLUME=pgdata18
   EOF
   ./scripts/compose.sh pull postgres
   ```

4. **Arrancá solo Postgres sobre el volumen nuevo.**
   ```sh
   ./scripts/compose.sh up -d postgres
   ./scripts/compose.sh logs postgres | tail -20
   ./scripts/compose.sh exec -T postgres psql -U postgres -tAc 'SELECT version()'          # PostgreSQL 18.x
   ./scripts/compose.sh exec -T postgres psql -U postgres -tAc \
     "SELECT default_version FROM pg_available_extensions WHERE name = 'postgis'"           # 3.7.x
   ./scripts/compose.sh exec -T postgres psql -U postgres -tAc '\l'                          # travelmap y keycloak
   ```
   El volumen vacío corre `postgres/init/10-create-databases.sh`, que crea los roles `travelmap` y `keycloak`
   y sus bases con las contraseñas de `.env`. Nuestro `postgres/init` reemplaza al de la imagen postgis, así que
   la extensión **no** se instala sola en ninguna base; la instala el paso 6.

   Si aplicaste el rol sin DDL (`docs/security/db-app-role.md`, `travelmap_app`): los roles no viajan en el dump,
   y la restauración frena en el primer `GRANT` a un rol que no existe. Corré ahora el paso 2 de ese runbook
   (crea el rol), y otra vez después del paso 5 (vuelve a dar los permisos sobre las tablas restauradas).

5. **Restaurá las dos bases** desde el backup del paso 1:
   ```sh
   ./scripts/restore.sh 20261220-030000 --yes     # el nombre del paso 1; también vale "latest"
   ```
   Hace primero un backup de seguridad (de las bases vacías, inofensivo), verifica los dumps, recrea
   `travelmap` y `keycloak`, restaura, vuelve a aplicar el ledger de borrados y arranca todo. El `pg_restore`
   de la 18 lee dumps de la 16. Un dump que ya trae PostGIS (por ejemplo, si repetís este paso con un backup
   hecho sobre la 18) se restaura igual: `restore.sh` crea la extensión como `postgres` y saca de la lista
   solo las entradas que piden superusuario.

6. **Instalá PostGIS en la base de la app** (como superusuario; las migraciones corren como `travelmap`, que no
   lo es, por eso la 0042 no puede hacerlo sola):
   ```sh
   ./scripts/compose.sh exec -T postgres psql -U postgres -d travelmap -v ON_ERROR_STOP=1 <<'SQL'
   CREATE SCHEMA IF NOT EXISTS postgis AUTHORIZATION travelmap;
   CREATE EXTENSION IF NOT EXISTS postgis SCHEMA postgis;
   SELECT tplan_postgis_apply();
   SQL
   ```
   Tiene que imprimir `applied` (crea el índice GiST `activities_geog_gist_idx`). Es idempotente: correrlo de
   nuevo vuelve a decir `applied` y no cambia nada. Keycloak no usa PostGIS y su base queda sin la extensión.

7. **Desplegá y verificá.**
   ```sh
   ./scripts/deploy.sh                           # preflight, migraciones (no debería aplicar ninguna), smoke
   ./scripts/status.sh
   ./scripts/smoke.sh
   ./scripts/restore.sh --drill latest           # conteos: tienen que coincidir con los del paso 1
   ./scripts/compose.sh exec -T postgres psql -U postgres -d travelmap -tAc \
     'SELECT count(*) FROM drizzle.__drizzle_migrations'                                      # igual que en el paso 2
   ```
   A mano: iniciá sesión en la app (Keycloak con tu passkey), abrí un viaje, editá una actividad y deshacé.

8. **Opcional: lugares cerca del hotel.** `PLACES_NEARBY_ENABLED=true` en `.env` y `./scripts/deploy.sh`. Con
   PostGIS usa el índice; sin PostGIS calcula con haversine y da los mismos resultados. Es una decisión aparte
   del upgrade y se puede dejar apagado.

9. **Unos días después**, si todo anda: borrá el volumen viejo (`docker volume ls | grep pgdata`, luego
   `docker volume rm <proyecto>_pgdata`). Hasta entonces es tu rollback.

## Rollback

Antes del paso 9, en cualquier momento:

```sh
./scripts/compose.sh down
# en .env, borrá (o comentá) las líneas POSTGRES_IMAGE y POSTGRES_VOLUME del paso 3
./scripts/deploy.sh
```

Vuelve la 16 sobre `pgdata`, exactamente como estaba antes del paso 3. **Lo que se escribió en la 18 después
del paso 5 se pierde**: un dump de la 18 no lo lee el `pg_restore` de la 16, y un dump con PostGIS tampoco se
carga en una imagen sin PostGIS (`restore.sh` lo rechaza antes de tocar nada). Si el problema aparece después
de abrir el sitio, decidí entre perder esos cambios o arreglar hacia adelante sobre la 18.

Si el paso 4 o el 5 fallan, no hay nada que recuperar: hacé el rollback, que no toca `pgdata`.

## Qué no cubre

- La 19: Keycloak 26.8 no la lista. Repetir este runbook cuando Keycloak la soporte.
- Servidores arm64: necesitarían otra imagen con PostGIS (no hay oficial alpine arm64 hoy).
- Backups encriptados sobre la 18: `backend/tests/system/encrypted-backup.test.ts` se saltea en los runners de
  GitHub (no tienen `age`), en este job y en `test-backend`. El paso 1 con `--drill` lo cubre en el servidor.
