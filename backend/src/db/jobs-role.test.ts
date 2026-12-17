import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import pg from 'pg';
import { journalTags, scratchDbAt, type ScratchDb } from '../test-utils/migrations';

// Roadmap ficha 06: deploy/selfhost/postgres/roles/jobs-role.sql (prepared, not applied in any live database) gives
// the background jobs a BYPASSRLS login with no DDL. This test runs it on a scratch database at the latest
// migration, turns RLS on for trips, and checks the role still sees every row while it cannot change the schema.

const SCRIPT = new URL('../../../deploy/selfhost/postgres/roles/jobs-role.sql', import.meta.url).pathname;

const hasPsql = (() => {
  try {
    execFileSync('psql', ['--version'], { stdio: 'pipe' });
    return true;
  } catch {
    return false;
  }
})();

let scratch: ScratchDb;
let jobs: pg.Pool;
const jobsRole = `travelmap_jobs_${randomBytes(4).toString('hex')}`;
const jobsPw = randomBytes(12).toString('hex');

function runScript(url: string, ownerRole: string) {
  execFileSync(
    'psql',
    ['-X', '-q', '-v', 'ON_ERROR_STOP=1', '-v', `owner_role=${ownerRole}`, '-v', `jobs_role=${jobsRole}`, '-v', `jobs_pw=${jobsPw}`, '-d', url, '-f', SCRIPT],
    { stdio: 'pipe' },
  );
}

beforeAll(async () => {
  if (!hasPsql) return;
  scratch = await scratchDbAt(journalTags().at(-1)!);
  const owner = (await scratch.pool.query<{ u: string }>('SELECT current_user AS u')).rows[0]!.u;
  runScript(scratch.url, owner);
  runScript(scratch.url, owner); // idempotent
  const url = new URL(scratch.url);
  url.username = jobsRole;
  url.password = jobsPw;
  jobs = new pg.Pool({ connectionString: url.toString(), max: 2 });
}, 60_000);

afterAll(async () => {
  await jobs?.end();
  if (!scratch) return;
  await scratch.drop();
  const admin = new pg.Pool({ connectionString: scratch.url.replace(/\/[^/?]+(\?|$)/, '/postgres$1'), max: 1 });
  await admin.query(`DROP ROLE IF EXISTS "${jobsRole}"`).catch(() => undefined);
  await admin.end();
});

describe.skipIf(!hasPsql)('the background jobs role (ficha 06)', () => {
  it('bypasses RLS but is not a superuser and owns nothing', async () => {
    const { rows } = await jobs.query(`SELECT rolsuper, rolbypassrls, rolcreatedb, rolcreaterole FROM pg_roles WHERE rolname = current_user`);
    expect(rows[0]).toEqual({ rolsuper: false, rolbypassrls: true, rolcreatedb: false, rolcreaterole: false });
    const owned = await jobs.query(`SELECT count(*)::int AS n FROM pg_class WHERE relowner = (SELECT oid FROM pg_roles WHERE rolname = current_user)`);
    expect(owned.rows[0].n).toBe(0);
  });

  it('reads and deletes every user\'s rows with RLS on and no request setting', async () => {
    const a = await scratch.pool.query(`INSERT INTO users (keycloak_id, email, name) VALUES ('kc-j1', 'j1@example.com', 'a') RETURNING id`);
    const b = await scratch.pool.query(`INSERT INTO users (keycloak_id, email, name) VALUES ('kc-j2', 'j2@example.com', 'b') RETURNING id`);
    await scratch.pool.query(`INSERT INTO trips (user_id, name) VALUES ($1, 'A'), ($2, 'B')`, [a.rows[0].id, b.rows[0].id]);
    await scratch.pool.query(`ALTER TABLE trips ENABLE ROW LEVEL SECURITY`);
    try {
      expect((await jobs.query(`SELECT count(*)::int AS n FROM trips`)).rows[0].n).toBe(2);
      expect((await jobs.query(`DELETE FROM trips WHERE user_id = $1`, [b.rows[0].id])).rowCount).toBe(1);
    } finally {
      await scratch.pool.query(`ALTER TABLE trips DISABLE ROW LEVEL SECURITY`);
    }
  });

  it('cannot create, alter, drop or truncate (42501)', async () => {
    for (const ddl of ['CREATE TABLE x_jobs (id int)', 'ALTER TABLE trips ADD COLUMN x int', 'DROP TABLE trips', 'TRUNCATE trips', 'ALTER TABLE trips DISABLE ROW LEVEL SECURITY']) {
      const err = await jobs.query(ddl).catch((e: unknown) => e);
      expect((err as { code?: string }).code, ddl).toBe('42501');
    }
  });
});
