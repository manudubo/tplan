import { describe, it, expect, afterAll } from 'vitest';
import { readFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import type pg from 'pg';
import { testPool, closeTestPool } from '../../test-utils/db';

// Innovation programme (audit 2026-12-12), local proof of row-level security: rls-idempotency-keys.sql applied to a
// copy of idempotency_keys in a throwaway schema, inside one transaction that is always rolled back. Nothing is left in
// the test database, no migration is involved, and the real public.idempotency_keys is never touched or locked.
// Card: docs/design/innovacion/rls.md.

const SQL = readFileSync(new URL('./rls-idempotency-keys.sql', import.meta.url).pathname, 'utf8');

afterAll(closeTestPool);

const code = (e: unknown) => (e as { code?: string }).code;

/**
 * Runs `body` in a transaction with: a scratch schema holding a copy of idempotency_keys (no FKs, so no users rows are
 * needed), two rows per user for users 1 and 2, a non-superuser app role and a non-superuser owner role. Rolled back.
 */
async function inLab(applyRls: boolean, body: (c: pg.PoolClient, roles: { app: string; owner: string }) => Promise<void>) {
  const tag = randomBytes(4).toString('hex');
  const schema = `rls_lab_${tag}`;
  const app = `rls_app_${tag}`;
  const owner = `rls_owner_${tag}`;
  const c = await testPool().connect();
  try {
    await c.query('BEGIN');
    await c.query(`CREATE SCHEMA ${schema}`);
    await c.query(`CREATE TABLE ${schema}.idempotency_keys (LIKE public.idempotency_keys INCLUDING ALL)`);
    await c.query(`CREATE ROLE ${app} NOLOGIN`);
    await c.query(`CREATE ROLE ${owner} NOLOGIN`);
    await c.query(`ALTER TABLE ${schema}.idempotency_keys OWNER TO ${owner}`);
    await c.query(`GRANT USAGE ON SCHEMA ${schema} TO ${app}, ${owner}`);
    await c.query(`GRANT SELECT, INSERT, UPDATE, DELETE ON ${schema}.idempotency_keys TO ${app}`);
    await c.query(`SET LOCAL search_path = ${schema}`);
    await c.query(
      `INSERT INTO idempotency_keys (user_id, key, request_hash) VALUES
         (1, 'a1', repeat('a', 64)), (1, 'a2', repeat('a', 64)), (2, 'b1', repeat('b', 64)), (2, 'b2', repeat('b', 64))`,
    );
    if (applyRls) await c.query(SQL);
    await body(c, { app, owner });
  } finally {
    await c.query('ROLLBACK').catch(() => undefined);
    c.release();
  }
}

async function as(c: pg.PoolClient, role: string, userId: string | null) {
  await c.query(`SET LOCAL ROLE ${role}`);
  if (userId !== null) await c.query(`SELECT set_config('app.user_id', $1, true)`, [userId]);
}

async function keys(c: pg.PoolClient, where = 'true'): Promise<string[]> {
  const { rows } = await c.query<{ key: string }>(`SELECT key FROM idempotency_keys WHERE ${where} ORDER BY key`);
  return rows.map((r) => r.key);
}

describe('RLS on idempotency_keys (local experiment, not a migration)', () => {
  it('without the policy, the app role reads every user\'s rows (the baseline the experiment changes)', async () => {
    await inLab(false, async (c, r) => {
      await as(c, r.app, '1');
      expect(await keys(c)).toEqual(['a1', 'a2', 'b1', 'b2']);
    });
  });

  it('the owner of the rows reads them; another user\'s rows are invisible, even when asked for by user_id', async () => {
    await inLab(true, async (c, r) => {
      await as(c, r.app, '1');
      expect(await keys(c)).toEqual(['a1', 'a2']);
      expect(await keys(c, 'user_id = 2')).toEqual([]);
      await c.query(`SELECT set_config('app.user_id', '2', true)`);
      expect(await keys(c)).toEqual(['b1', 'b2']);
    });
  });

  it('cannot update or delete another user\'s rows (zero rows affected)', async () => {
    await inLab(true, async (c, r) => {
      await as(c, r.app, '1');
      expect((await c.query(`UPDATE idempotency_keys SET status = 200 WHERE user_id = 2`)).rowCount).toBe(0);
      expect((await c.query(`DELETE FROM idempotency_keys WHERE user_id = 2`)).rowCount).toBe(0);
      expect((await c.query(`DELETE FROM idempotency_keys WHERE key = 'a1'`)).rowCount).toBe(1);
    });
  });

  it('cannot insert a row for another user (WITH CHECK)', async () => {
    await inLab(true, async (c, r) => {
      await as(c, r.app, '1');
      await c.query('SAVEPOINT s');
      const err = await c.query(`INSERT INTO idempotency_keys (user_id, key, request_hash) VALUES (2, 'x', repeat('x', 64))`).catch((e) => e);
      expect(code(err)).toBe('42501');
      await c.query('ROLLBACK TO SAVEPOINT s');
      await c.query(`INSERT INTO idempotency_keys (user_id, key, request_hash) VALUES (1, 'x', repeat('x', 64))`);
      expect(await keys(c)).toEqual(['a1', 'a2', 'x']);
    });
  });

  it('fails closed: no app.user_id, or an empty one, reads nothing', async () => {
    await inLab(true, async (c, r) => {
      await as(c, r.app, null);
      expect(await keys(c)).toEqual([]);
      await c.query(`SELECT set_config('app.user_id', '', true)`);
      expect(await keys(c)).toEqual([]);
    });
  });

  it('FORCE ROW LEVEL SECURITY holds the table owner to the policy too', async () => {
    await inLab(true, async (c, r) => {
      await as(c, r.owner, '2');
      expect(await keys(c)).toEqual(['b1', 'b2']);
    });
  });
});
