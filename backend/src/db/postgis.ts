// PostGIS (roadmap ficha 07). Migration 0042 creates tplan_postgis_apply(); the extension and its one index exist only
// on a server whose image ships PostGIS (docs/security/upgrade-postgres-18-postgis.md). Nothing here requires them.
import { sql } from 'drizzle-orm';
import type { Db } from '.';

/** The GiST expression index 0042 adds on activities when PostGIS is installed. */
export const POSTGIS_ACTIVITY_INDEX = 'activities_geog_gist_idx';

/**
 * Objects in schema public that exist only with PostGIS, as the schema-drift test names them ("<kind> <name>").
 * schema.ts cannot declare them (drizzle-kit would emit them on every server), so that test leaves them out.
 */
export const POSTGIS_OPTIONAL_OBJECTS = [`index ${POSTGIS_ACTIVITY_INDEX}`] as const;

/** What tplan_postgis_apply() answers. */
export type PostgisApplyResult = 'applied' | 'unavailable' | 'needs_superuser' | `failed:${string}`;

/**
 * The schema the postgis extension lives in, or null when it is not installed. The nearby query qualifies every
 * PostGIS function with it, so it works whatever the search_path, and its expression matches the index's.
 */
export async function postgisSchema(db: Db): Promise<string | null> {
  const result = await db.execute(sql`
    SELECT n.nspname AS schema FROM pg_extension e JOIN pg_namespace n ON n.oid = e.extnamespace WHERE e.extname = 'postgis'`);
  const rows = (Array.isArray(result) ? result : (result as { rows: unknown[] }).rows) as Array<{ schema: string }>;
  return rows[0]?.schema ?? null;
}
