/**
 * Vitest globalSetup — ephemeral Postgres database for the backend suite (ARCH-06).
 *
 * TEST_DATABASE_URL points at a Postgres *server* (any database the role can
 * connect to, usually `postgres`). For each run we CREATE a uniquely named
 * template database, apply every migration in src/db/migrations with Drizzle's
 * migrator (the same path as `npm run db:migrate`), clone it once per vitest
 * worker (CREATE DATABASE ... TEMPLATE), hand the URLs to the test files via
 * `provide`, and DROP everything on teardown. Files in one worker run one at a
 * time on that worker's own database, so `resetDb()` still gives every test an
 * empty schema while the workers run in parallel.
 *
 * No real server → the run fails with instructions. Tests are never skipped:
 * a skipped DB test is a green test that verified nothing.
 */
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import type { GlobalSetupContext } from 'vitest/node';
import { prepareRlsTemplate, rlsTestMode } from './rls-mode';

export const DEFAULT_TEST_DATABASE_URL = 'postgresql://postgres:postgres@localhost:5432/postgres';

export const MIGRATIONS_FOLDER = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../db/migrations',
);

/** Same server/credentials as `serverUrl`, different database name. */
export function withDatabase(serverUrl: string, database: string): string {
  const url = new URL(serverUrl);
  url.pathname = `/${database}`;
  return url.toString();
}

export function uniqueDatabaseName(prefix: string): string {
  const rand = Math.random().toString(36).slice(2, 8);
  return `${prefix}_${Date.now()}_${process.pid}_${rand}`;
}

export async function createDatabase(serverUrl: string, name: string): Promise<string> {
  const admin = new pg.Client({ connectionString: serverUrl });
  try {
    await admin.connect();
  } catch (err) {
    throw new Error(
      `Backend tests need a real Postgres server (ARCH-06). Could not connect to ` +
        `TEST_DATABASE_URL=${redact(serverUrl)}: ${(err as Error).message}\n` +
        `Start one with \`docker compose -f keycloak/docker-compose.yml up -d postgres\` ` +
        `or point TEST_DATABASE_URL at any Postgres 16 server whose role may CREATE DATABASE.`,
    );
  }
  try {
    await admin.query(`CREATE DATABASE "${name}"`);
  } finally {
    await admin.end();
  }
  return withDatabase(serverUrl, name);
}

/** Number of vitest workers (and so of cloned databases); vitest.config.ts uses the same value. */
export function testWorkerCount(): number {
  const fromEnv = Number(process.env['BACKEND_TEST_WORKERS']);
  if (Number.isInteger(fromEnv) && fromEnv >= 1) return fromEnv;
  return Math.max(1, Math.min(4, os.availableParallelism()));
}

/** Name of the database worker `poolId` (1-based, vitest's VITEST_POOL_ID) uses. */
export function workerDatabaseName(prefix: string, poolId: number): string {
  return `${prefix}_w${poolId}`;
}

export async function cloneDatabase(serverUrl: string, template: string, name: string): Promise<void> {
  const admin = new pg.Client({ connectionString: serverUrl });
  await admin.connect();
  try {
    await admin.query(`CREATE DATABASE "${name}" TEMPLATE "${template}"`);
  } finally {
    await admin.end();
  }
}

export async function dropDatabase(serverUrl: string, name: string): Promise<void> {
  const admin = new pg.Client({ connectionString: serverUrl });
  await admin.connect();
  try {
    await admin.query(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
  } finally {
    await admin.end();
  }
}

function redact(url: string): string {
  try {
    const u = new URL(url);
    if (u.password) u.password = '***';
    return u.toString();
  } catch {
    return '(unparseable URL)';
  }
}

export default async function setup({ provide }: GlobalSetupContext) {
  const serverUrl = process.env['TEST_DATABASE_URL'] ?? DEFAULT_TEST_DATABASE_URL;
  const name = uniqueDatabaseName('travelmap_test');
  const templateUrl = await createDatabase(serverUrl, name);

  const pool = new pg.Pool({ connectionString: templateUrl, max: 1 });
  try {
    await migrate(drizzle(pool), { migrationsFolder: MIGRATIONS_FOLDER });
  } finally {
    await pool.end();
  }

  // TEST_DB_RLS=1 (rls-mode.ts): the clones carry the app role and RLS enabled, as the server would after the runbook.
  const rlsMode = rlsTestMode();
  if (rlsMode) await prepareRlsTemplate(templateUrl);

  const workers = testWorkerCount();
  const clones: string[] = [];
  for (let id = 1; id <= workers; id++) {
    const clone = workerDatabaseName(name, id);
    await cloneDatabase(serverUrl, name, clone);
    clones.push(clone);
  }

  provide('databaseUrl', templateUrl);
  provide('databasePrefix', name);
  provide('databaseWorkers', workers);
  provide('serverDatabaseUrl', serverUrl);
  provide('rlsMode', rlsMode);

  return async () => {
    for (const clone of clones) await dropDatabase(serverUrl, clone);
    await dropDatabase(serverUrl, name);
  };
}

declare module 'vitest' {
  export interface ProvidedContext {
    /** Migrated per-run template database; test files use their worker's clone (testDatabaseUrl()). */
    databaseUrl: string;
    /** Name prefix of the template and of its per-worker clones. */
    databasePrefix: string;
    /** How many worker clones exist. */
    databaseWorkers: number;
    /** Server-level URL, for tests that need their own scratch database. */
    serverDatabaseUrl: string;
    /** TEST_DB_RLS=1: routes connect as a non-owner role with row-level security enabled (rls-mode.ts). */
    rlsMode: boolean;
  }
}
