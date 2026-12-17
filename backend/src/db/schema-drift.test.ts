/**
 * DB-01 (audit 2026-12-12): schema.ts is the source of truth of the tables, so it must describe exactly what the
 * SQL migrations build. This test builds one database from schema.ts (the DDL drizzle-kit would emit for it) and
 * one from the real migrations, and compares their catalogs: columns, indexes, constraints and tables. Any
 * difference fails, so a migration that adds an index or a CHECK without declaring it in schema.ts (or the other
 * way round) is caught in CI. Functions and triggers live only in the migrations (drizzle cannot declare them),
 * so they are left out of the comparison on purpose.
 */
import { beforeAll, describe, expect, inject, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import pg from 'pg';
import * as schema from './schema';
import { journalTags, scratchDbAt } from '../test-utils/migrations';
import { MIGRATIONS_FOLDER, createDatabase, dropDatabase, uniqueDatabaseName } from '../test-utils/global-setup';
import { POSTGIS_OPTIONAL_OBJECTS } from './postgis';

const CATALOG = `
SELECT 'column' AS kind, c.table_name || '.' || c.column_name AS name,
       c.data_type || coalesce('(' || c.character_maximum_length || ')', '')
         || ' null=' || c.is_nullable || ' default=' || coalesce(c.column_default, '') AS def
  FROM information_schema.columns c WHERE c.table_schema = 'public'
UNION ALL
SELECT 'index', indexname, regexp_replace(indexdef, '^CREATE (UNIQUE )?INDEX \\S+ ON ', 'CREATE \\1INDEX ON ')
  FROM pg_indexes WHERE schemaname = 'public'
UNION ALL
SELECT 'constraint', conrelid::regclass || '.' || conname, pg_get_constraintdef(oid)
  FROM pg_constraint WHERE connamespace = 'public'::regnamespace
UNION ALL
SELECT 'table', tablename, '' FROM pg_tables WHERE schemaname = 'public'
ORDER BY 1, 2`;

/**
 * Migration 0042 adds these only on a server with PostGIS (the upgrade-compat workflow's postgis image): schema.ts
 * cannot declare them, so they are left out of the comparison. Everywhere else they do not exist.
 */
const optional = (row: string) => POSTGIS_OPTIONAL_OBJECTS.some((o) => row.startsWith(`${o} `));

async function catalog(pool: pg.Pool): Promise<string[]> {
  const { rows } = await pool.query<{ kind: string; name: string; def: string }>(CATALOG);
  return rows.map((r) => `${r.kind} ${r.name} ${r.def}`).filter((row) => !optional(row));
}

describe('schema.ts matches the SQL migrations (DB-01)', () => {
  let fromMigrations: string[];
  let fromSchema: string[];
  let leftOver: string[];

  beforeAll(async () => {
    const { generateDrizzleJson, generateMigration } = await import('drizzle-kit/api');
    const ddl = await generateMigration(
      generateDrizzleJson({}),
      generateDrizzleJson(schema as Record<string, unknown>),
    );

    const migrated = await scratchDbAt(journalTags().at(-1)!);
    const server = inject('serverDatabaseUrl');
    const name = uniqueDatabaseName('travelmap_drift');
    const pool = new pg.Pool({ connectionString: await createDatabase(server, name), max: 1 });
    try {
      // drizzle-kit orders statements by table, so a foreign key can come before the unique key it points at.
      // Apply what fails again until nothing more goes through.
      let pending = [...ddl];
      for (let round = 0; pending.length && round < 5; round++) {
        const failed: string[] = [];
        for (const statement of pending) {
          await pool.query(statement).catch(() => failed.push(statement));
        }
        pending = failed;
      }
      leftOver = pending;
      fromMigrations = await catalog(migrated.pool);
      fromSchema = await catalog(pool);
    } finally {
      await migrated.drop();
      await pool.end();
      await dropDatabase(server, name);
    }
  }, 120_000);

  it('every statement drizzle-kit derives from schema.ts applies', () => {
    expect(leftOver).toEqual([]);
  });

  it('nothing the migrations build is missing from schema.ts', () => {
    const declared = new Set(fromSchema);
    expect(fromMigrations.filter((row) => !declared.has(row))).toEqual([]);
  });

  it('nothing in schema.ts is missing from the migrations', () => {
    const built = new Set(fromMigrations);
    expect(fromSchema.filter((row) => !built.has(row))).toEqual([]);
  });
});

describe('the newest drizzle-kit snapshot describes schema.ts (DB-01)', () => {
  // drizzle-kit generate diffs schema.ts against the newest snapshot in meta/. A stale snapshot makes it emit DDL for
  // tables that already exist. Every migration, generated or hand-written (`db:generate -- --custom`), refreshes it.
  it('has the same tables, columns, indexes and constraints as schema.ts', async () => {
    const { generateDrizzleJson } = await import('drizzle-kit/api');
    const meta = path.join(MIGRATIONS_FOLDER, 'meta');
    const newest = fs
      .readdirSync(meta)
      .filter((f) => /^\d{4}_snapshot\.json$/.test(f))
      .sort()
      .at(-1)!;
    const snapshot = JSON.parse(fs.readFileSync(path.join(meta, newest), 'utf8')) as { tables: unknown };
    const current = generateDrizzleJson(schema as Record<string, unknown>) as { tables: unknown };
    expect(snapshot.tables).toEqual(current.tables);
  });
});
