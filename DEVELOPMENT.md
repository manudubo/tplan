# Development Guide

Two environments are available: **local** (free, Docker-based, no accounts needed) and **production** (Cloudflare Workers + Neon + Railway, ~$0–$10/month).

---

## Quick start — Local (recommended for development)

### Prerequisites
- [Node.js 20+](https://nodejs.org)
- [Docker Desktop](https://www.docker.com/products/docker-desktop/)

### 1. Install dependencies
```bash
npm install
npm install --prefix tests   # Playwright test runner
```

### 2. Start infrastructure (PostgreSQL + Keycloak)
```bash
cd keycloak
docker compose up -d
```

Wait ~15 seconds for Keycloak to start, then create/configure the realm with Terraform (`terraform/keycloak`, see SETUP.md Step 5 — Terraform is the only source of truth for the realm). Check status:
```bash
docker compose ps
# Both services should show "Up (healthy)"
```

Services started:
| Service    | URL                          | Credentials         |
|------------|------------------------------|---------------------|
| PostgreSQL | `localhost:5432`             | `postgres/postgres` |
| Keycloak   | http://localhost:8080        | `admin/admin`       |

### 3. Initialise the database
```bash
# Create all tables, functions and triggers (always db:migrate, never
# `drizzle-kit push`: push does not create the SQL functions/triggers and
# leaves the database without a migration journal, so a later db:migrate fails)
cd backend
DATABASE_URL=postgresql://postgres:postgres@localhost:5432/japan_trip npm run db:migrate

# Load demo Japan 2026 itinerary
DATABASE_URL=postgresql://postgres:postgres@localhost:5432/japan_trip npx tsx src/db/seed.ts
```

### 4. Start the backend API
```bash
# From project root
npm run dev:backend
# → http://localhost:8787
```

The `backend/.env` file is pre-configured with local credentials — no setup needed.

### 5. Start the frontend
```bash
# From project root — open a new terminal
npm run dev:frontend
# → http://localhost:5173/tplan/
```

The `frontend/.env` file is pre-configured to point at the local backend and Keycloak.

### 6. Verify everything works
```bash
# API health
curl http://localhost:8787/api/health

# Demo trip (Japan 2026, public)
curl http://localhost:8787/api/public/trips/1

# Frontend
open http://localhost:5173/tplan/
```

### Stop everything
```bash
# Kill Node dev servers: Ctrl+C in each terminal

# Stop Docker containers
cd keycloak
docker compose down           # stop but keep data
docker compose down -v        # stop AND delete database
```

---

## Local environment details

### Architecture

```
Frontend (Vite dev)          Backend (Hono + Node)
http://localhost:5173   ──►  http://localhost:8787
                                     │
                              PostgreSQL (Docker)
                              localhost:5432

Keycloak (Docker)
http://localhost:8080
  Realm: japan-trip
  Client: japan-trip-frontend (PKCE, passkeys)
```

### Environment files (gitignored)

**`backend/.env`**
```
DATABASE_URL=postgresql://postgres:postgres@localhost:5432/japan_trip
KEYCLOAK_URL=http://localhost:8080
KEYCLOAK_REALM=japan-trip
```

**`frontend/.env`**
```
VITE_API_URL=http://localhost:8787/api
VITE_KEYCLOAK_URL=http://localhost:8080
VITE_KEYCLOAK_REALM=japan-trip
VITE_KEYCLOAK_CLIENT_ID=japan-trip-frontend
```

### Useful database commands
```bash
cd backend

# Open Drizzle Studio (visual DB browser)
DATABASE_URL=postgresql://postgres:postgres@localhost:5432/japan_trip npm run db:studio

# Generate a new migration after schema changes
DATABASE_URL=postgresql://postgres:postgres@localhost:5432/japan_trip npm run db:generate

# Apply pending migrations
DATABASE_URL=postgresql://postgres:postgres@localhost:5432/japan_trip npm run db:migrate

# Re-seed (idempotent — safe to run multiple times)
DATABASE_URL=postgresql://postgres:postgres@localhost:5432/japan_trip npm run db:seed
# Same, with the demo's place notes in Spanish (default: English, the app default)
SEED_LOCALE=es DATABASE_URL=postgresql://postgres:postgres@localhost:5432/japan_trip npm run db:seed

# Direct psql access
docker exec -it keycloak-postgres-1 psql -U postgres -d japan_trip
```

### Keycloak admin console
- URL: http://localhost:8080/admin
- Username: `admin`
- Password: `admin`
- Realm: `japan-trip`

To enable passkeys for a test user:
1. Log in to the admin console
2. Go to **Users → Add user**, fill in email/username
3. Go to **Credentials → Set password**
4. Log in as that user at http://localhost:5173/tplan/dashboard.html
5. Keycloak will prompt to register a passkey on first login

### Running tests
```bash
# Unit tests (frontend)
npm run test --workspace=frontend

# Unit tests (backend) — need a real Postgres server (ARCH-06). Each run
# creates a throwaway database on it, applies all migrations, and drops it.
# Default server: postgresql://postgres:postgres@localhost:5432/postgres
# (the docker compose Postgres). Override with TEST_DATABASE_URL.
npm run test --workspace=backend

# E2E tests (Playwright — requires both servers running)
npm run test:e2e

# All tests
npm run test:all
```

---

## Production deployment

### Infrastructure costs

| Service           | Provider              | Free tier         | Paid             |
|-------------------|-----------------------|-------------------|------------------|
| Frontend          | GitHub Pages          | Unlimited         | Free             |
| Backend API       | Cloudflare Workers    | 100k req/day      | $5/month         |
| Database          | Neon (PostgreSQL)     | 0.5 GB            | $19/month        |
| Auth (Keycloak)   | Railway               | $5 trial credit   | ~$5/month        |
| **Total**         |                       | **$0**            | **~$24/month**   |

> For a personal travel app, the free tiers of all four services are sufficient indefinitely.

### Step 1 — Neon database (free)

1. Sign up at https://neon.tech (no credit card)
2. Create a project → copy the **Connection string** (starts with `postgresql://`)
3. Run migrations against Neon (use the **direct** URL, not the `-pooler` one):
   ```bash
   cd backend
   DATABASE_URL="<your-neon-direct-url>" npm run db:preflight   # known blockers, e.g. duplicate emails
   DATABASE_URL="<your-neon-direct-url>" npm run db:migrate
   DATABASE_URL="<your-neon-direct-url>" npx tsx src/db/seed.ts   # optional demo data
   ```
   After the first deploy, `deploy-backend.yml` runs `db:preflight` and `db:migrate`
   automatically before every `wrangler deploy`, using the `MIGRATION_DATABASE_URL`
   GitHub secret (see SETUP.md, "Production backend (optional)"). Never use
   `drizzle-kit push` against production: it skips the SQL functions and triggers
   and breaks later `db:migrate` runs.

### Step 2 — Keycloak on Railway (~$5/month)

1. Sign up at https://railway.app
2. New project → **Deploy from GitHub repo** → select this repo
3. Set root directory to `keycloak/`
4. Railway auto-detects the `Dockerfile`
5. Add a PostgreSQL service in the same Railway project
6. Set environment variables on the Keycloak service:
   ```
   KC_DB=postgres
   KC_DB_URL=jdbc:postgresql://<railway-pg-host>/<db>
   KC_DB_USERNAME=<user>
   KC_DB_PASSWORD=<password>
   KC_HOSTNAME=https://<your-railway-domain>.up.railway.app
   KC_HTTP_ENABLED=true
   KC_PROXY_HEADERS=xforwarded
   KC_BOOTSTRAP_ADMIN_USERNAME=admin
   KC_BOOTSTRAP_ADMIN_PASSWORD=<strong-password>
   ```
   Then configure the realm with Terraform and, once the proxy headers are verified, set
   `ssl_required = "all"` (see `keycloak/README.md` → "TLS behind the Railway proxy").
7. Note the public URL (e.g., `https://japan-keycloak.up.railway.app`)

### Step 3 — Backend on Cloudflare Workers (free tier)

1. Sign up at https://cloudflare.com (free, no credit card)
2. Install Wrangler and authenticate:
   ```bash
   npm install -g wrangler
   wrangler login
   ```
3. Set production secrets:
   ```bash
   cd backend
   wrangler secret put DATABASE_URL       # paste your Neon connection string
   wrangler secret put KEYCLOAK_URL       # e.g. https://japan-keycloak.up.railway.app
   wrangler secret put KEYCLOAK_REALM     # japan-trip
   ```
4. Deploy:
   ```bash
   npm run deploy --workspace=backend
   ```
5. Note the Worker URL (e.g., `https://prueba-map-japan-api.<account>.workers.dev`)

### Step 4 — Frontend on GitHub Pages (free)

1. Go to your GitHub repo → **Settings → Pages**
2. Source: **GitHub Actions**
3. Add GitHub Actions secrets (**Settings → Secrets → Actions**):
   ```
   VITE_API_URL          = https://prueba-map-japan-api.<account>.workers.dev/api
   VITE_KEYCLOAK_URL     = https://japan-keycloak.up.railway.app
   VITE_KEYCLOAK_REALM   = japan-trip
   VITE_KEYCLOAK_CLIENT_ID = japan-trip-frontend
   ```
4. Push to `main` — the `deploy-frontend.yml` workflow deploys automatically.
5. Update Keycloak client redirect URIs to include your GitHub Pages URL:
   - In Keycloak admin → Clients → `japan-trip-frontend`
   - Add: `https://<username>.github.io/tplan/*`

### Step 5 — Cloudflare Workers auto-deploy

Add GitHub Actions secrets for Cloudflare:
```
CLOUDFLARE_API_TOKEN   = (from https://dash.cloudflare.com/profile/api-tokens)
CLOUDFLARE_ACCOUNT_ID  = (from Cloudflare dashboard sidebar)
MIGRATION_DATABASE_URL = (direct Neon connection string; see SETUP.md)
```

With `CLOUDFLARE_API_TOKEN` set, the deploy job **fails** if `MIGRATION_DATABASE_URL`
is missing, rather than deploying a Worker its database is not migrated for. Without
`CLOUDFLARE_API_TOKEN` the backend deploy is skipped with a notice (demo-only setup).

From this point, pushing to `main` triggers:
- `deploy-frontend.yml` → builds and deploys frontend to GitHub Pages
- `deploy-backend.yml` → pre-flight checks, `db:migrate`, then deploys the backend to Cloudflare Workers
- `ci.yml` → runs typechecks + unit tests + E2E tests on every PR

---

## Monorepo structure

```
tplan/
├── frontend/                  # Vite + TypeScript SPA
│   ├── src/
│   │   ├── api/client.ts      # Typed API client
│   │   ├── auth/              # Keycloak client + AuthGuard component
│   │   ├── components/        # Navbar, SearchBar (Web Components)
│   │   ├── data/              # Static demo data (itinerary, maps)
│   │   ├── modules/           # map, search, theme, countdown, widgets
│   │   ├── pages/             # dashboard.ts, tripDetail.ts (dynamic pages)
│   │   ├── modules/tripAdapter.ts  # Converts API data → existing map format
│   │   └── types/index.ts     # Shared TypeScript types
│   ├── index.html             # Landing page (static demo, no auth needed)
│   ├── dashboard.html         # User trip dashboard (requires auth)
│   ├── trip.html              # Dynamic trip page (?tripId=)
│   ├── tokyo.html … osaka.html  # Legacy static city pages (still work)
│   └── .env                   # Local env vars (gitignored)
│
├── backend/                   # Hono API (Cloudflare Workers)
│   ├── src/
│   │   ├── auth/keycloak.ts   # JWKS fetcher + JWT verifier (Web Crypto API)
│   │   ├── db/
│   │   │   ├── schema.ts      # Drizzle ORM schema
│   │   │   ├── index.ts       # Dual-driver: pg (local) / neon (production)
│   │   │   ├── seed.ts        # Japan 2026 demo data
│   │   │   ├── migrations/    # SQL migration files
│   │   │   └── queries/       # Typed query helpers per entity
│   │   ├── middleware/        # auth.ts (JWT), cors.ts
│   │   ├── routes/            # trips, users, public, health
│   │   ├── validation/        # Zod schemas for request bodies
│   │   ├── index.ts           # Hono app (Workers entry point)
│   │   └── dev.ts             # Node.js dev entry (@hono/node-server)
│   ├── .env                   # Local env vars (gitignored)
│   └── wrangler.toml          # Cloudflare Workers config
│
├── keycloak/                  # Auth server (Keycloak 25)
│   ├── themes/                # Login/email/account theme (japan-trip)
│   ├── docker-compose.yml     # Local: Keycloak + PostgreSQL
│   ├── Dockerfile             # Production image (Railway)
│   └── railway.toml           # Railway deployment config
│
├── tests/                     # Playwright E2E + integration tests
│   ├── e2e/
│   │   ├── landing.spec.ts
│   │   ├── city-pages.spec.ts
│   │   ├── search.spec.ts
│   │   ├── auth.spec.ts
│   │   ├── trips.spec.ts
│   │   ├── api.spec.ts
│   │   ├── accessibility.spec.ts
│   │   └── pwa.spec.ts
│   ├── playwright.config.ts
│   └── global-setup.ts
│
├── .github/workflows/
│   ├── ci.yml                 # Typecheck + unit + E2E on every PR
│   ├── deploy-frontend.yml    # GitHub Pages on push to main
│   └── deploy-backend.yml     # Cloudflare Workers on push to main
│
├── .env.example               # Template for all env vars
└── DEVELOPMENT.md             # This file
```

---

## API reference

Base URL (local): `http://localhost:8787`

| Method | Endpoint | Auth | Description |
|--------|----------|------|-------------|
| GET | `/api/health` | No | Health check |
| GET | `/api/public/trips/:id` | No | Get a public trip with full details |
| GET | `/api/users/me` | Yes | Get current user (auto-creates on first login) |
| PATCH | `/api/users/me` | Yes | Update profile |
| GET | `/api/trips` | Yes | List user's trips |
| POST | `/api/trips` | Yes | Create a trip |
| GET | `/api/trips/:id` | Yes | Get trip with full nested data |
| PATCH | `/api/trips/:id` | Yes | Update trip |
| DELETE | `/api/trips/:id` | Yes | Delete trip |
| POST | `/api/trips/:id/destinations` | Yes | Add destination to trip |
| PATCH | `/api/trips/:id/destinations/:dId` | Yes | Update destination |
| DELETE | `/api/trips/:id/destinations/:dId` | Yes | Delete destination |
| POST | `/api/trips/:id/destinations/:dId/days` | Yes | Add day |
| POST | `/api/trips/:id/destinations/:dId/days/:dayId/activities` | Yes | Add activity |
| PATCH | `…/activities/:actId` | Yes | Update activity |
| DELETE | `…/activities/:actId` | Yes | Delete activity |
| POST | `…/activities/reorder` | Yes | Reorder activities |
| POST | `…/activities/:actId/move` | Yes | Move an activity to another day of the trip (`target_day_id`, `index?`) |
| PUT | `…/hotel` | Yes | Upsert hotel for destination |
| GET | `/api/trips/:id/transits` | Yes | Legs of the trip in route order |
| POST | `/api/trips/:id/transits` | Yes | Add a leg: `from_destination_id`, `to_destination_id` (both stops of this trip, different), `mode` (flight, train, bus, car, ferry, other), optional `carrier`, `number`, `from_place`, `to_place`, `depart_at`, `arrive_at` (local wall-clock `YYYY-MM-DDTHH:MM`, no zone; arrive not before depart), `reference_code` (booking reference, max 64, never logged), optional `price_minor` + `price_currency` (owner only: integer minor units and an ISO 4217 code, both or neither), `notes`, `order_index` |
| PATCH | `/api/trips/:id/transits/:tId` | Yes | Update a leg (a single changed time is checked against the stored other) |
| DELETE | `/api/trips/:id/transits/:tId` | Yes | Delete a leg (also deleted with its trip or either stop) |

Transit legs (TRANSIT-01, migration 0018): `GET /api/trips/:id` returns them as `transits`. The public share payload (`GET /api/public/trips/:slug`) includes them as it does the hotels, because the route is part of the itinerary the owner chose to share, but projects out `reference_code`: whoever holds a booking reference can manage the booking. The leg's optional price (`price_minor`, `price_currency`, migration 0030) is budget data: collaborators and the public payload never get it, and an expense may point at a leg with `transit_id` (`POST/PATCH /expenses`, a leg of the same trip, `ON DELETE SET NULL`).

Migration numbers 0018 to 0021 (transits, trip_budget, trip_collaborators, trip_calendar_feeds) were renumbered when main took 0015 to 0017. Their SQL files were NOT edited (drizzle identifies a migration by the hash of its content), so comments inside them may still cite the old number (for example `Number 0016` in `0019_trip_budget.sql`). The owner's server applied these four before the renumbering, with the old `when` values and a newest `created_at` of 1791306000000: nothing is applied twice, because drizzle compares `when`, not names.

**Auth header**: `Authorization: Bearer <keycloak-access-token>`
