/**
 * deploy/selfhost/scripts/rls.sh against a real, migrated scratch database (psql on this machine, as on the server):
 * dry run by default, the refusals that keep RLS from switching on in a way that would hide every row or be ignored,
 * and the round trip enable/disable. The script reaches the database only through RLS_SQL_CMD here.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { journalTags, scratchDbAt, type ScratchDb } from '../test-utils/migrations';

const SCRIPT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../deploy/selfhost/scripts/rls.sh');
const ROLE = 'tplan_rls_sh_probe';

let db: ScratchDb;

beforeAll(async () => {
  // The script talks to Postgres through psql, as on the server; the test needs the client binary.
  execFileSync('psql', ['--version']);
  db = await scratchDbAt(journalTags().at(-1)!);
  try {
    await db.pool.query(`CREATE ROLE ${ROLE} NOLOGIN NOSUPERUSER NOBYPASSRLS`);
  } catch (err) {
    if ((err as { code?: string }).code !== '42710' && (err as { code?: string }).code !== '23505') throw err;
  }
}, 60_000);

afterAll(async () => {
  await db?.drop();
});

function rls(args: string[], env: Record<string, string> = {}) {
  const r = spawnSync('bash', [SCRIPT, ...args], {
    encoding: 'utf8',
    env: {
      PATH: process.env['PATH'] ?? '',
      NO_COLOR: '1',
      SELFHOST_ENV_FILE: '/nonexistent/.env',
      RLS_SQL_CMD: `psql "${db.url}" -v ON_ERROR_STOP=1 -tA -F '|'`,
      ...env,
    },
  });
  return { code: r.status, out: `${r.stdout}${r.stderr}` };
}

async function enabled(): Promise<string[]> {
  const { rows } = await db.pool.query<{ relname: string }>(
    `SELECT relname FROM pg_class WHERE relnamespace = 'public'::regnamespace AND relrowsecurity ORDER BY 1`,
  );
  return rows.map((r) => r.relname);
}

describe('scripts/rls.sh', () => {
  it('status lists the protected tables (from the rls_ policies) and the role checks', () => {
    const r = rls(['status', '--app-role', ROLE]);
    expect(r.code).toBe(0);
    expect(r.out).toContain('trips: off');
    expect(r.out).toContain('0 of 23 protected tables have row-level security on');
    expect(r.out).toContain(`role ${ROLE}: not superuser, not BYPASSRLS, owns no table`);
    expect(r.out).toContain('DB_RLS_CONTEXT is not true');
  });

  it('is a dry run by default: says what it would do and changes nothing', async () => {
    const r = rls(['enable', 'all', '--app-role', ROLE], { DB_RLS_CONTEXT: 'true' });
    expect(r.code).toBe(0);
    expect(r.out).toContain('trips: would enable [dry-run]');
    expect(r.out).toContain('Dry run: nothing changed (23 table(s) to enable)');
    expect(await enabled()).toEqual([]);
  });

  it('refuses to enable while the backend sends no identity, for a missing role, a superuser or a BYPASSRLS role', async () => {
    expect(rls(['enable', 'trips', '--apply', '--app-role', ROLE]).out).toContain('DB_RLS_CONTEXT is not true');
    const on = { DB_RLS_CONTEXT: 'true' };
    expect(rls(['enable', 'trips', '--apply', '--app-role', 'no_such_role_x'], on).out).toContain('does not exist');
    expect(rls(['enable', 'trips', '--apply', '--app-role', 'postgres'], on).out).toContain('is a superuser');
    for (const args of [['enable', 'trips', '--apply', '--app-role', ROLE], ['enable', 'trips', '--apply', '--app-role', 'postgres']]) {
      expect(rls(args).code).toBe(1);
    }
    expect(await enabled()).toEqual([]);
  });

  it('refuses names that are not protected tables, and anything that is not a plain name', async () => {
    const on = { DB_RLS_CONTEXT: 'true' };
    expect(rls(['enable', 'app_events', '--apply', '--app-role', ROLE], on)).toMatchObject({ code: 1 });
    expect(rls(['enable', 'trips;drop table users', '--apply', '--app-role', ROLE], on)).toMatchObject({ code: 1 });
    expect(await enabled()).toEqual([]);
  });

  it('enables one table, then all, never FORCE; disable all is the rollback', async () => {
    const on = { DB_RLS_CONTEXT: 'true' };
    expect(rls(['enable', 'trips', '--apply', '--app-role', ROLE], on)).toMatchObject({ code: 0 });
    expect(await enabled()).toEqual(['trips']);
    const all = rls(['enable', 'all', '--apply', '--app-role', ROLE], on);
    expect(all.out).toContain('trips: already enabled');
    expect((await enabled()).length).toBe(23);
    const { rows } = await db.pool.query(`SELECT 1 FROM pg_class WHERE relforcerowsecurity`);
    expect(rows).toEqual([]);
    expect(rls(['disable', 'all', '--apply'])).toMatchObject({ code: 0 });
    expect(await enabled()).toEqual([]);
  });
});
