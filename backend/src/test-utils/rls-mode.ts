/**
 * TEST_DB_RLS=1: run the backend suite as production would run with row-level security on (roadmap ficha 06,
 * docs/security/rls-runbook.md). The migrated template gets what scripts/rls.sh and the role scripts do on the server:
 *   - a login role that is neither owner, superuser nor BYPASSRLS (the shape of travelmap_app), with the same grants
 *     as deploy/selfhost/postgres/roles/split-app-role.sql;
 *   - ROW LEVEL SECURITY enabled on every table that has rls_ policies (migration 0041), never FORCE.
 * testEnv() then hands the routes that role, DB_RLS_CONTEXT=true and the superuser URL as DATABASE_URL_JOBS (the
 * BYPASSRLS jobs role). Fixtures and assertions keep using the superuser pool (testPool), as the migrate role would.
 * The CI job `test-backend-rls` (ci.yml) runs it; it is not a required check.
 */
import pg from 'pg';

export const RLS_TEST_ROLE = 'tplan_rls_app';
const RLS_TEST_PASSWORD = 'tplan_rls_app';

export function rlsTestMode(): boolean {
  const v = process.env['TEST_DB_RLS'];
  return v === '1' || v === 'true';
}

/** The same server and database as `url`, logged in as the RLS test role. */
export function asRlsTestRole(url: string): string {
  const u = new URL(url);
  u.username = RLS_TEST_ROLE;
  u.password = RLS_TEST_PASSWORD;
  return u.toString();
}

/** Create the role (once per cluster), grant it the app's privileges and enable RLS on the protected tables. */
export async function prepareRlsTemplate(templateUrl: string): Promise<string[]> {
  const client = new pg.Client({ connectionString: templateUrl });
  await client.connect();
  try {
    try {
      await client.query(`CREATE ROLE ${RLS_TEST_ROLE} LOGIN PASSWORD '${RLS_TEST_PASSWORD}' NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE`);
    } catch (err) {
      const code = (err as { code?: string }).code;
      if (code !== '42710' && code !== '23505') throw err; // made by an earlier or a parallel run
    }
    await client.query(`GRANT USAGE ON SCHEMA public, app_rls, drizzle TO ${RLS_TEST_ROLE}`);
    await client.query(`GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO ${RLS_TEST_ROLE}`);
    await client.query(`GRANT USAGE, SELECT, UPDATE ON ALL SEQUENCES IN SCHEMA public TO ${RLS_TEST_ROLE}`);
    await client.query(`GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA public, app_rls TO ${RLS_TEST_ROLE}`);
    await client.query(`GRANT SELECT ON ALL TABLES IN SCHEMA drizzle TO ${RLS_TEST_ROLE}`);
    const { rows } = await client.query<{ t: string }>(
      `SELECT DISTINCT tablename AS t FROM pg_policies WHERE schemaname = 'public' AND policyname LIKE 'rls\\_%' ORDER BY 1`,
    );
    for (const { t } of rows) await client.query(`ALTER TABLE "${t}" ENABLE ROW LEVEL SECURITY`);
    return rows.map((r) => r.t);
  } finally {
    await client.end();
  }
}
