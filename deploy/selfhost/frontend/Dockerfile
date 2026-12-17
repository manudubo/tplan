# syntax=docker/dockerfile:1.7@sha256:a57df69d0ea827fb7266491f2813635de6f17269be881f696fbfdf2d83dda33e
# TravelMap frontend for self-hosting (FRONTEND_MODE=selfhost, docs/SELF-HOSTING.md "Hosting the
# frontend on this server"). Build context: the repository root.
#   docker build -f deploy/selfhost/frontend/Dockerfile --target proxy .
#
# Targets:
#   dist  - the Vite build output plus its .br/.zst/.gz sidecars (what `docker build --output` or a test can copy out)
#   proxy - the Caddy image the kit already uses, with the build at /srv/frontend. This is what
#           docker-compose.frontend.yml runs as the `proxy` service, so a new build means a new
#           proxy image and a recreated container: no volume to sync, nothing half-updated.
#
# The bundle holds no secret and no host name: the API and Keycloak are root-relative (/api, /auth)
# and resolved against the page's origin at run time (frontend/src/config/configUrl.ts), so the
# same image works under any PUBLIC_HOST. The build args come from the kit's .env through
# docker-compose.frontend.yml; the defaults below are the same-origin values.
#
# Images come from public.ecr.aws (official Docker library mirror), like the other Dockerfiles.
ARG NODE_IMAGE=public.ecr.aws/docker/library/node:22-alpine@sha256:83d923b3c7447fd998cbada9d918d67f64efc7375a104f4ce681f0e8cd496400
ARG CADDY_IMAGE=public.ecr.aws/docker/library/caddy:2.11-alpine@sha256:003a97808e781aa9f7e75cc2f43d34d461099031faf5e20faefb9f61126836f0

FROM ${NODE_IMAGE} AS deps
WORKDIR /app
# npm ci in a workspace repo needs the root manifest/lockfile and every workspace's package.json;
# only the frontend's dependencies are installed.
COPY package.json package-lock.json ./
COPY frontend/package.json frontend/
COPY backend/package.json backend/
# No lifecycle scripts (audit 2026-12-12 OPS-04), as in CI: esbuild and sharp find their platform
# packages without them. Optional extra CA (build-time only, e.g. behind a TLS-intercepting proxy):
#   docker build --secret id=extra_ca,src=/path/ca.crt ...
RUN --mount=type=cache,target=/root/.npm \
    --mount=type=secret,id=extra_ca,required=false \
    if [ -f /run/secrets/extra_ca ]; then export NODE_EXTRA_CA_CERTS=/run/secrets/extra_ca; fi; \
    npm ci --ignore-scripts --workspace=frontend --include-workspace-root=false --no-audit --no-fund

FROM deps AS build
COPY frontend/ frontend/
ARG VITE_BASE=/
ARG VITE_API_URL=/api
ARG VITE_KEYCLOAK_URL=/auth
ARG VITE_KEYCLOAK_REALM=japan-trip
ARG VITE_KEYCLOAK_CLIENT_ID=japan-trip-frontend
ARG VITE_REGISTRATION_ENABLED=
ARG VITE_FEATURE_TODAY=
ARG VITE_FEATURE_OFFLINE_TRIP=
ARG VITE_FEATURE_CHANGE_QUEUE=
ARG VITE_FEATURE_COLLAB_VISIBLE=
ARG VITE_FEATURE_ADD_DEFAULT=
ARG VITE_FEATURE_AI_REMEMBER=
ARG VITE_FEATURE_REORDER_MODE=
ARG VITE_FEATURE_MAP_SHEET=
ARG VITE_FEATURE_TRIP_DOCS=
ARG VITE_FEATURE_DEST_FIRST=
ARG VITE_TILE_PROVIDER=
ARG VITE_TILE_URL=
ARG VITE_FEATURE_INDOC_HANDOFF=
ARG VITE_FEATURE_MOTION_V2=
ARG VITE_FEATURE_COVER_THEME=
ARG VITE_FEATURE_PLACE_BANK=
ARG VITE_FEATURE_INVITE_LINK=
ARG VITE_FEATURE_DPOP=
ARG VITE_PASSKEY_SIGNAL=
ARG VITE_STEPUP_ACR=
ARG VITE_WEB_VITALS_BEACON=
ARG VITE_FEATURE_MAP_CANVAS=
ENV VITE_BASE=${VITE_BASE} \
    VITE_API_URL=${VITE_API_URL} \
    VITE_KEYCLOAK_URL=${VITE_KEYCLOAK_URL} \
    VITE_KEYCLOAK_REALM=${VITE_KEYCLOAK_REALM} \
    VITE_KEYCLOAK_CLIENT_ID=${VITE_KEYCLOAK_CLIENT_ID} \
    VITE_REGISTRATION_ENABLED=${VITE_REGISTRATION_ENABLED} \
    VITE_FEATURE_TODAY=${VITE_FEATURE_TODAY} \
    VITE_FEATURE_OFFLINE_TRIP=${VITE_FEATURE_OFFLINE_TRIP} \
    VITE_FEATURE_CHANGE_QUEUE=${VITE_FEATURE_CHANGE_QUEUE} \
    VITE_FEATURE_COLLAB_VISIBLE=${VITE_FEATURE_COLLAB_VISIBLE} \
    VITE_FEATURE_ADD_DEFAULT=${VITE_FEATURE_ADD_DEFAULT} \
    VITE_FEATURE_AI_REMEMBER=${VITE_FEATURE_AI_REMEMBER} \
    VITE_FEATURE_REORDER_MODE=${VITE_FEATURE_REORDER_MODE} \
    VITE_FEATURE_MAP_SHEET=${VITE_FEATURE_MAP_SHEET} \
    VITE_FEATURE_TRIP_DOCS=${VITE_FEATURE_TRIP_DOCS} \
    VITE_FEATURE_DEST_FIRST=${VITE_FEATURE_DEST_FIRST} \
    VITE_TILE_PROVIDER=${VITE_TILE_PROVIDER} \
    VITE_TILE_URL=${VITE_TILE_URL} \
    VITE_FEATURE_INDOC_HANDOFF=${VITE_FEATURE_INDOC_HANDOFF} \
    VITE_FEATURE_MOTION_V2=${VITE_FEATURE_MOTION_V2} \
    VITE_FEATURE_COVER_THEME=${VITE_FEATURE_COVER_THEME} \
    VITE_FEATURE_PLACE_BANK=${VITE_FEATURE_PLACE_BANK} \
    VITE_FEATURE_INVITE_LINK=${VITE_FEATURE_INVITE_LINK} \
    VITE_FEATURE_DPOP=${VITE_FEATURE_DPOP} \
    VITE_PASSKEY_SIGNAL=${VITE_PASSKEY_SIGNAL} \
    VITE_STEPUP_ACR=${VITE_STEPUP_ACR} \
    VITE_WEB_VITALS_BEACON=${VITE_WEB_VITALS_BEACON} \
    VITE_FEATURE_MAP_CANVAS=${VITE_FEATURE_MAP_CANVAS}
# vite build only: `npm run build` also runs tsc over the tests, which CI already did.
# The CSP plugin fails the build on a missing or malformed origin; the base path is validated too.
RUN npm exec --workspace=frontend -- vite build
# Pre-compress the text files (Brotli q11, Zstandard 19, gzip 9) next to the originals: Caddy serves
# the sidecar the browser accepts (`precompressed br zstd gzip` in caddy/frontend-selfhost.caddy), so
# no CPU is spent per request. Runs AFTER the build, which already fixed the service worker version and
# the CSP hashes from the originals; the originals stay byte for byte. To turn it off, delete this
# line: Caddy then falls back to its own `encode zstd gzip`.
RUN node frontend/build/precompress.mjs frontend/dist
# Deployed commit in /version.json (audit 2026-12-12 annex 14; frontend/build/versionFile.mjs). deploy.sh passes
# `git rev-parse HEAD`; empty or not a commit = "unknown". Declared here, after the build and the compression, so a
# new commit only redoes this one small step. The file is under the compression threshold: no stale sidecar.
ARG APP_COMMIT=
RUN node frontend/build/versionFile.mjs frontend/dist "${APP_COMMIT}"

FROM scratch AS dist
COPY --from=build /app/frontend/dist /

FROM ${CADDY_IMAGE} AS proxy
COPY --from=build --chown=root:root /app/frontend/dist /srv/frontend
