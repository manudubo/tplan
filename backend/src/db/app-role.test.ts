import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import pg from 'pg';
import { journalTags, scratchDbAt, type ScratchDb } from '../test-utils/migrations';

// Audit 2026-12-12, DB-14 / OPS-17: deploy/selfhost/postgres/roles/split-app-role.sql (prepared, not applied in any
// live database) gives the backend a role that reads and writes rows but cannot change the schema. This test runs the
// script on a scratch database migrated to the latest migration, then works as that role.

const SCRIPT = new URL('../../../deploy/selfhost/postgres/roles/split-app-role.sql', import.meta.url).pathname;

// The script is a psql script (\gexec, -v variables); without the psql client the test cannot run it.
const hasPsql = (() => {
  try {
    execFileSync('psql', ['--version'], { stdio: 'pipe' });
    return true;
  } catch {
    return false;
  }
})();

let scratch: ScratchDb;
let app: pg.Pool;
const appRole = `travelmap_app_${randomBytes(4).toString('hex')}`;
const appPw = randomBytes(12).toString('hex');

function runScript(url: string, ownerRole: string) {
  execFileSync('psql', ['-X', '-q', '-v', 'ON_ERROR_STOP=1', '-v', `owner_role=${ownerRole}`, '-v', `app_role=${appRole}`, '-v', `app_pw=${appPw}`, '-d', url, '-f', SCRIPT], {
    stdio: 'pipe',
  });
}

beforeAll(async () => {
  if (!hasPsql) return;
  scratch = await scratchDbAt(journalTags().at(-1)!);
  const owner = (await scratch.pool.query<{ u: string }>('SELECT current_user AS u')).rows[0]!.u;
  runScript(scratch.url, owner);
  runScript(scratch.url, owner); // idempotent
  const url = new URL(scratch.url);
  url.username = appRole;
  url.password = appPw;
  app = new pg.Pool({ connectionString: url.toString(), max: 2 });
}, 60_000);

afterAll(async () => {
  await app?.end();
  if (!scratch) return;
  await scratch.drop();
  const admin = new pg.Pool({ connectionString: scratch.url.replace(/\/[^/?]+(\?|$)/, '/postgres$1'), max: 1 });
  await admin.query(`DROP ROLE IF EXISTS "${appRole}"`).catch(() => undefined);
  await admin.end();
});

const code = (e: unknown) => (e as { code?: string }).code;

describe.skipIf(!hasPsql)('the backend runtime role (DB-14)', () => {
  it('is not a superuser and owns nothing', async () => {
    const { rows } = await app.query(`SELECT rolsuper, rolbypassrls, rolcreatedb, rolcreaterole FROM pg_roles WHERE rolname = current_user`);
    expect(rows[0]).toEqual({ rolsuper: false, rolbypassrls: false, rolcreatedb: false, rolcreaterole: false });
    const owned = await app.query(`SELECT count(*)::int AS n FROM pg_class WHERE relowner = (SELECT oid FROM pg_roles WHERE rolname = current_user)`);
    expect(owned.rows[0].n).toBe(0);
  });

  it('reads and writes rows through the whole tree, with the triggers and sequences the app uses', async () => {
    const u = await app.query(`INSERT INTO users (keycloak_id, email, name) VALUES ('kc-role', 'role@example.com', 'r') RETURNING id`);
    const t = await app.query(`INSERT INTO trips (user_id, name) VALUES ($1, 'T') RETURNING id`, [u.rows[0].id]);
    const d = await app.query(`INSERT INTO destinations (trip_id, city_name, country) VALUES ($1, 'Kyoto', 'Japan') RETURNING id`, [t.rows[0].id]);
    await app.query(`UPDATE destinations SET city_name = 'Osaka' WHERE id = $1`, [d.rows[0].id]);
    await app.query(`DELETE FROM trips WHERE id = $1`, [t.rows[0].id]);
    expect((await app.query(`SELECT count(*)::int AS n FROM destinations`)).rows[0].n).toBe(0);
  });

  it('reads the migration ledger, which the preflight check needs', async () => {
    const { rows } = await app.query(`SELECT count(*)::int AS n FROM drizzle.__drizzle_migrations`);
    expect(rows[0].n).toBe(journalTags().length);
  });

  it('cannot create, alter, drop or truncate (42501 insufficient_privilege)', async () => {
    for (const ddl of [
      'CREATE TABLE evil (id int)',
      'ALTER TABLE trips ADD COLUMN evil int',
      'DROP TABLE trips',
      'TRUNCATE trips',
      'ALTER TABLE activities DISABLE TRIGGER ALL',
      'CREATE FUNCTION evil() RETURNS int LANGUAGE sql AS $$ SELECT 1 $$',
    ]) {
      const err = await app.query(ddl).then(() => null, (e: unknown) => e);
      expect([ddl, code(err)]).toEqual([ddl, expect.stringMatching(/^42501$/)]);
    }
  });

  it('a table a later migration creates as the owner is usable without running the script again', async () => {
    await scratch.pool.query(`CREATE TABLE later_table (id serial PRIMARY KEY, v text)`);
    await app.query(`INSERT INTO later_table (v) VALUES ('ok')`);
    expect((await app.query(`SELECT v FROM later_table`)).rows).toEqual([{ v: 'ok' }]);
  });

  it('gets the session limits from the role itself', async () => {
    const { rows } = await app.query(`SHOW statement_timeout`);
    expect(rows[0].statement_timeout).toBe('15s');
  });
});
