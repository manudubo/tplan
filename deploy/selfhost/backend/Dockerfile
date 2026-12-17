# syntax=docker/dockerfile:1.7@sha256:a57df69d0ea827fb7266491f2813635de6f17269be881f696fbfdf2d83dda33e
# TravelMap backend for self-hosting. Build context: the repository root.
#   docker build -f deploy/selfhost/backend/Dockerfile .
#
# Targets:
#   runtime (default) - node + one bundled file (dist/server.mjs), non-root
#   tools             - full backend workspace with dev dependencies, used by
#                       deploy.sh for `db:preflight` and `db:migrate`
#
# Images come from public.ecr.aws (official Docker library mirror) so pulls are
# not subject to Docker Hub's anonymous rate limit.
ARG NODE_IMAGE=public.ecr.aws/docker/library/node:22-alpine@sha256:83d923b3c7447fd998cbada9d918d67f64efc7375a104f4ce681f0e8cd496400

FROM ${NODE_IMAGE} AS deps
WORKDIR /app
# npm ci in a workspace repo needs the root manifest/lockfile and every
# workspace's package.json; only the backend's dependencies are installed.
COPY package.json package-lock.json ./
COPY backend/package.json backend/
COPY frontend/package.json frontend/
# No lifecycle scripts (audit 2026-12-12 OPS-04), as in CI: esbuild and sharp find their platform
# packages without them. Optional extra CA (build-time only, e.g. behind a TLS-intercepting proxy):
#   docker build --secret id=extra_ca,src=/path/ca.crt ...
RUN --mount=type=cache,target=/root/.npm \
    --mount=type=secret,id=extra_ca,required=false \
    if [ -f /run/secrets/extra_ca ]; then export NODE_EXTRA_CA_CERTS=/run/secrets/extra_ca; fi; \
    npm ci --ignore-scripts --workspace=backend --include-workspace-root=false --no-audit --no-fund

FROM deps AS source
COPY backend/ backend/
# Repo-level shared settings (config/*.json) when the repo has them; bound
# instead of COPY'd so a checkout without the folder still builds.
RUN --mount=type=bind,target=/ctx \
    if [ -d /ctx/config ]; then cp -r /ctx/config /app/config; fi

FROM source AS tools
WORKDIR /app/backend
USER node
CMD ["npm", "run", "db:migrate"]

FROM source AS build
RUN npm run build:node --workspace=backend

FROM ${NODE_IMAGE} AS runtime
# Deployed commit (audit 2026-12-12 annex 14): deploy.sh passes `git rev-parse HEAD`. Shown by
# `docker inspect` and scripts/status.sh, and logged at start; the API never serves it (SEC-24).
ARG APP_COMMIT=
LABEL org.opencontainers.image.revision=${APP_COMMIT}
ENV NODE_ENV=production \
    PORT=8787 \
    HOST=0.0.0.0 \
    APP_COMMIT=${APP_COMMIT}
WORKDIR /app
COPY --from=build --chown=root:root /app/backend/dist/server.mjs /app/server.mjs
# Operator mail test (scripts/mail-test.sh): the same mail code as the server, run on demand.
COPY --from=build --chown=root:root /app/backend/dist/mail-test.mjs /app/mail-test.mjs
# Operator account sweep (scripts/sweep-accounts.sh): finishes half-done deletions and finds the rows of
# accounts deleted by hand in the Keycloak console. Dry run by default.
COPY --from=build --chown=root:root /app/backend/dist/sweep-accounts.mjs /app/sweep-accounts.mjs
# The deletion ledger volume (docker-compose.prod.yml) starts with this owner, so the non-root user can append.
RUN mkdir /ledger && chown node:node /ledger && chmod 700 /ledger
USER node
EXPOSE 8787
# Liveness only (no DB): readiness is /api/health/ready, checked by deploy.sh.
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:'+(process.env.PORT||8787)+'/api/health').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"]
CMD ["node", "--enable-source-maps", "/app/server.mjs"]
