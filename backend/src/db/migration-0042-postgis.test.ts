// Migration 0042 (roadmap ficha 07, PostGIS for places). Main is deployed before the owner switches the Postgres image,
// so the migration must be a harmless no-op on plain postgres:16-alpine and do its work only where PostGIS exists.
// The tests of the PostGIS branch run where the server ships the extension (the upgrade-compat workflow's postgis
// image, REQUIRE_POSTGIS=1 there turns a skip into a failure); on a plain server they are skipped and say why.
import { readFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import pg from 'pg';
import { afterEach, describe, expect, inject, it } from 'vitest';
import { journalTags, scratchDbAt, type ScratchDb } from '../test-utils/migrations';
import { createDatabase, dropDatabase, uniqueDatabaseName, withDatabase } from '../test-utils/global-setup';
import { POSTGIS_ACTIVITY_INDEX } from './postgis';

const FILE = new URL('./migrations/0042_postgis_places.sql', import.meta.url).pathname;
const BEFORE = '0039_place_bank';
/** Up to 0042 and no further: 0044 adds activities.address, which is not what this file checks. */
const THROUGH = '0042_postgis_places';

let db: ScratchDb | undefined;
afterEach(async () => {
  await db?.drop();
  db = undefined;
});

async function q<T = Record<string, unknown>>(sql: string, params: unknown[] = []): Promise<T[]> {
  return (await db!.pool.query(sql, params)).rows as T[];
}

async function serverHasPostgis(): Promise<boolean> {
  const pool = new pg.Pool({ connectionString: inject('serverDatabaseUrl'), max: 1 });
  try {
    const { rows } = await pool.query(`SELECT 1 FROM pg_available_extensions WHERE name = 'postgis'`);
    return rows.length > 0;
  } finally {
    await pool.end();
  }
}

const AVAILABLE = await serverHasPostgis();
if (!AVAILABLE && process.env['REQUIRE_POSTGIS'] === '1') {
  throw new Error('REQUIRE_POSTGIS=1 but this Postgres server has no postgis extension (pg_available_extensions)');
}

async function populated(): Promise<{ activity: number }> {
  const [u] = await q<{ id: number }>(`INSERT INTO users (keycloak_id, email, name) VALUES ('kc-geo', 'geo@example.com', 'n') RETURNING id`);
  const [t] = await q<{ id: number }>(`INSERT INTO trips (user_id, name) VALUES ($1, 'Kyoto') RETURNING id`, [u!.id]);
  const [d] = await q<{ id: number }>(`INSERT INTO destinations (trip_id, city_name, country) VALUES ($1, 'Kyoto', 'Japan') RETURNING id`, [t!.id]);
  const [day] = await q<{ id: number }>(`INSERT INTO days (destination_id, date) VALUES ($1, '2026-04-01') RETURNING id`, [d!.id]);
  const [a] = await q<{ id: number }>(
    `INSERT INTO activities (day_id, name, lat, lng) VALUES ($1, 'Fushimi Inari', 34.9671, 135.7727) RETURNING id`,
    [day!.id],
  );
  await q(`INSERT INTO activities (day_id, name) VALUES ($1, 'No coordinates')`, [day!.id]);
  return { activity: a!.id };
}

describe('0042 PostGIS for places: the journal', () => {
  it('comes after 0041, and every later entry has a larger `when` than every earlier one', () => {
    const tags = journalTags();
    const at = tags.indexOf('0042_postgis_places');
    expect(at).toBeGreaterThan(tags.indexOf('0041_rls_policies'));
    expect(tags.indexOf('0041_rls_policies')).toBeGreaterThan(-1);
    const journal = JSON.parse(readFileSync(new URL('./migrations/meta/_journal.json', import.meta.url).pathname, 'utf8')) as {
      entries: { tag: string; when: number }[];
    };
    const whens = journal.entries.map((e) => e.when);
    for (let i = 1; i < whens.length; i++) expect(whens[i]!).toBeGreaterThan(whens[i - 1]!);
  });
});

describe.skipIf(AVAILABLE)('0042 on a server without PostGIS (postgres:16-alpine, production before the image switch)', () => {
  it('applies on a populated database as a no-op: rows and columns untouched, no extension, no index, no schema', async () => {
    db = await scratchDbAt(BEFORE);
    const { activity } = await populated();
    const columnsBefore = await q(`SELECT column_name FROM information_schema.columns WHERE table_name = 'activities' ORDER BY 1`);

    await db.migrateTo(THROUGH);

    expect(await q(`SELECT id, name, lat::text, lng::text FROM activities ORDER BY id`)).toEqual([
      { id: activity, name: 'Fushimi Inari', lat: '34.9671000', lng: '135.7727000' },
      { id: activity + 1, name: 'No coordinates', lat: null, lng: null },
    ]);
    expect(await q(`SELECT column_name FROM information_schema.columns WHERE table_name = 'activities' ORDER BY 1`)).toEqual(columnsBefore);
    expect(await q(`SELECT 1 FROM pg_extension WHERE extname = 'postgis'`)).toEqual([]);
    expect(await q(`SELECT 1 FROM pg_indexes WHERE indexname = $1`, [POSTGIS_ACTIVITY_INDEX])).toEqual([]);
    expect(await q(`SELECT 1 FROM pg_namespace WHERE nspname = 'postgis'`)).toEqual([]);
    const applied = await q<{ n: number }>(`SELECT count(*)::int AS n FROM drizzle.__drizzle_migrations`);
    expect(applied[0]!.n).toBe(journalTags().indexOf(THROUGH) + 1);
  });

  it('leaves the function behind, and it answers unavailable every time it is called', async () => {
    db = await scratchDbAt(journalTags().at(-1)!);
    expect(await q(`SELECT tplan_postgis_apply() AS r`)).toEqual([{ r: 'unavailable' }]);
    expect(await q(`SELECT tplan_postgis_apply() AS r`)).toEqual([{ r: 'unavailable' }]);
  });

  it('is idempotent: the file runs again on a migrated database and changes nothing', async () => {
    db = await scratchDbAt(journalTags().at(-1)!);
    await db.pool.query(readFileSync(FILE, 'utf8'));
    expect(await q(`SELECT 1 FROM pg_indexes WHERE indexname = $1`, [POSTGIS_ACTIVITY_INDEX])).toEqual([]);
  });

  it('runs as the least-privilege owner of the database too (the production migrate role is no superuser)', async () => {
    const server = inject('serverDatabaseUrl');
    const role = `tplan_owner_${randomBytes(4).toString('hex')}`;
    const pw = randomBytes(12).toString('hex');
    const name = uniqueDatabaseName('travelmap_0042_owner');
    const admin = new pg.Pool({ connectionString: server, max: 1 });
    try {
      await admin.query(`CREATE ROLE ${role} LOGIN PASSWORD '${pw}'`);
      await createDatabase(server, name);
      await admin.query(`ALTER DATABASE ${name} OWNER TO ${role}`);
      const asOwner = new URL(withDatabase(server, name));
      asOwner.username = role;
      asOwner.password = pw;
      const sup = new pg.Pool({ connectionString: withDatabase(server, name), max: 1 });
      await sup.query(`ALTER SCHEMA public OWNER TO ${role}`);
      await sup.end();
      const own = new pg.Pool({ connectionString: asOwner.toString(), max: 1 });
      try {
        await own.query(readFileSync(FILE, 'utf8').replace(/--> statement-breakpoint/g, ''));
        expect((await own.query(`SELECT tplan_postgis_apply() AS r`)).rows).toEqual([{ r: 'unavailable' }]);
      } finally {
        await own.end();
      }
    } finally {
      await dropDatabase(server, name);
      await admin.query(`DROP ROLE IF EXISTS ${role}`);
      await admin.end();
    }
  });
});

describe.skipIf(!AVAILABLE)('0042 on a server with PostGIS (postgis/postgis image, after the switch)', () => {
  it('installs the extension in schema postgis and indexes the points, without touching rows or columns', async () => {
    db = await scratchDbAt(BEFORE);
    await populated();
    const columnsBefore = await q(`SELECT column_name FROM information_schema.columns WHERE table_name = 'activities' ORDER BY 1`);
    await db.migrateTo(THROUGH);
    expect(await q(`SELECT n.nspname AS s FROM pg_extension e JOIN pg_namespace n ON n.oid = e.extnamespace WHERE e.extname = 'postgis'`)).toEqual([
      { s: 'postgis' },
    ]);
    const [idx] = await q<{ indexdef: string }>(`SELECT indexdef FROM pg_indexes WHERE indexname = $1`, [POSTGIS_ACTIVITY_INDEX]);
    expect(idx!.indexdef).toContain('USING gist');
    expect(idx!.indexdef).toContain('WHERE ((lat IS NOT NULL) AND (lng IS NOT NULL))');
    expect(await q(`SELECT column_name FROM information_schema.columns WHERE table_name = 'activities' ORDER BY 1`)).toEqual(columnsBefore);
    expect(await q(`SELECT count(*)::int AS n FROM activities`)).toEqual([{ n: 2 }]);
  });

  it('is idempotent: calling the function again answers applied and changes nothing', async () => {
    db = await scratchDbAt(journalTags().at(-1)!);
    expect(await q(`SELECT tplan_postgis_apply() AS r`)).toEqual([{ r: 'applied' }]);
    expect(await q(`SELECT count(*)::int AS n FROM pg_indexes WHERE indexname = $1`, [POSTGIS_ACTIVITY_INDEX])).toEqual([{ n: 1 }]);
  });

  it('as the database owner without superuser it answers needs_superuser and leaves nothing behind', async () => {
    const server = inject('serverDatabaseUrl');
    const role = `tplan_owner_${randomBytes(4).toString('hex')}`;
    const pw = randomBytes(12).toString('hex');
    const name = uniqueDatabaseName('travelmap_0042_owner');
    const admin = new pg.Pool({ connectionString: server, max: 1 });
    try {
      await admin.query(`CREATE ROLE ${role} LOGIN PASSWORD '${pw}'`);
      await createDatabase(server, name);
      await admin.query(`ALTER DATABASE ${name} OWNER TO ${role}`);
      const sup = new pg.Pool({ connectionString: withDatabase(server, name), max: 1 });
      await sup.query(`ALTER SCHEMA public OWNER TO ${role}`);
      await sup.end();
      const asOwner = new URL(withDatabase(server, name));
      asOwner.username = role;
      asOwner.password = pw;
      const own = new pg.Pool({ connectionString: asOwner.toString(), max: 1 });
      try {
        await own.query(readFileSync(FILE, 'utf8').replace(/--> statement-breakpoint/g, ''));
        expect((await own.query(`SELECT tplan_postgis_apply() AS r`)).rows).toEqual([{ r: 'needs_superuser' }]);
        expect((await own.query(`SELECT 1 FROM pg_namespace WHERE nspname = 'postgis'`)).rows).toEqual([]);
      } finally {
        await own.end();
      }
    } finally {
      await dropDatabase(server, name);
      await admin.query(`DROP ROLE IF EXISTS ${role}`);
      await admin.end();
    }
  });
});
