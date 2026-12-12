/**
 * System: encrypted backups (OPS-02, M3) and the deletion ledger, end to end.
 *
 * Runs the real deploy/selfhost/scripts/backup.sh, restore.sh and replay-ledger.sh with the real `age` and the
 * real Postgres client tools against the local test server. Only the docker CLI is a stand-in
 * (fixtures/backup-docker-shim.sh): it runs `docker exec <container> pg_dump|pg_restore|psql` locally, on
 * throwaway databases and roles named <prefix>travelmap and <prefix>keycloak, and keeps the ledger volume in a
 * file. The age key pair is generated in a temp dir for this run and deleted after it.
 *
 * What it proves: the backup holds only age files (no SQL, no .env, no ledger in clear), nothing in clear is
 * left next to it, the ledger copy is inside, and a restore with the key brings the data back and deletes
 * again both the accounts in the live ledger and the ones only the backup's copy knows, then writes those
 * back into the live ledger. A wrong or missing key changes nothing.
 *
 * Skipped, with the reason in its title, when age or the Postgres client tools are not installed (or the
 * client is older than the server). BACKUP_TEST_REQUIRE_AGE=1 turns the skip into a failure.
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DEFAULT_TEST_DATABASE_URL, withDatabase } from '../../src/test-utils/global-setup';

const SCRIPTS = fileURLToPath(new URL('../../../deploy/selfhost/scripts/', import.meta.url));
const SHIM = fileURLToPath(new URL('./fixtures/backup-docker-shim.sh', import.meta.url));
const SERVER_URL = process.env['TEST_DATABASE_URL'] ?? DEFAULT_TEST_DATABASE_URL;

const ALICE = '0b1f6c2e-8d3a-4c55-9a40-2f6a7d1e9b10'; // deleted after the backup: only the live ledger knows
const BOB = '11111111-2222-4333-8444-555555555555'; // deleted while the backup ran: only the backup's copy knows
const CAROL = '22222222-3333-4444-8555-666666666666'; // stays

function has(cmd: string): boolean {
  return spawnSync('bash', ['-c', `command -v ${cmd}`], { encoding: 'utf8' }).status === 0;
}

function clientMajor(): number {
  const out = spawnSync('pg_dump', ['--version'], { encoding: 'utf8' }).stdout ?? '';
  return Number(/(\d+)\./.exec(out)?.[1] ?? 0);
}

function missingTools(): string[] {
  const missing = ['age', 'age-keygen', 'pg_dump', 'pg_restore', 'psql', 'mkfifo', 'python3'].filter((t) => !has(t));
  if (spawnSync('tee', ['-p', '/dev/null'], { input: '', encoding: 'utf8' }).status !== 0) missing.push('GNU tee -p');
  return missing;
}

const MISSING = missingTools();
if (MISSING.length > 0 && process.env['BACKUP_TEST_REQUIRE_AGE'] === '1') {
  throw new Error(`encrypted-backup.test.ts needs ${MISSING.join(', ')} (BACKUP_TEST_REQUIRE_AGE=1)`);
}
const TITLE =
  MISSING.length > 0
    ? `encrypted backup and restore (skipped: ${MISSING.join(', ')} not installed)`
    : 'encrypted backup and restore';

interface Run {
  status: number;
  out: string;
}

describe.skipIf(MISSING.length > 0)(TITLE, () => {
  const prefix = `bk${Date.now().toString(36)}${process.pid}_`;
  const appDb = `${prefix}travelmap`;
  const kcDb = `${prefix}keycloak`;
  const marker = `MARKER-cleartext-${Math.random().toString(36).slice(2)}`;
  let work = '';
  let backups = '';
  let ledger = '';
  let key = '';
  let env: NodeJS.ProcessEnv = {};
  let admin: pg.Client;
  let serverMajor = 0;

  const db = async <T extends pg.QueryResultRow>(name: string, sql: string, params: unknown[] = []): Promise<T[]> => {
    const c = new pg.Client({ connectionString: withDatabase(SERVER_URL, name) });
    await c.connect();
    try {
      return (await c.query<T>(sql, params)).rows;
    } finally {
      await c.end();
    }
  };

  const run = (script: string, args: string[], extra: NodeJS.ProcessEnv = {}, input = ''): Run => {
    const r = spawnSync('bash', [path.join(SCRIPTS, script), ...args], {
      env: { ...env, ...extra },
      encoding: 'utf8',
      input,
      timeout: 120_000,
    });
    return { status: r.status ?? -1, out: `${r.stdout}${r.stderr}` };
  };

  const backupNames = (): string[] =>
    fs.readdirSync(backups).filter((n) => /^20\d{6}-\d{6}$/.test(n)).sort();

  const leftovers = (): string[] =>
    fs.readdirSync(backups).filter((n) => n.startsWith('.incomplete-') || n.startsWith('.restore-src-'));

  /** Every file under dir, recursively. */
  const files = (dir: string): string[] =>
    fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
      e.isDirectory() ? files(path.join(dir, e.name)) : [path.join(dir, e.name)],
    );

  const decrypt = (file: string): string => {
    const r = spawnSync('age', ['-d', '-i', key, file], { encoding: 'utf8' });
    expect(r.status, r.stderr).toBe(0);
    return r.stdout;
  };

  const kcUsers = async () =>
    (await db<{ id: string }>(kcDb, 'SELECT id FROM user_entity ORDER BY id')).map((r) => r.id);
  const appUsers = async () =>
    (await db<{ keycloak_id: string }>(appDb, 'SELECT keycloak_id FROM users ORDER BY keycloak_id')).map(
      (r) => r.keycloak_id,
    );

  beforeAll(async () => {
    admin = new pg.Client({ connectionString: SERVER_URL });
    await admin.connect();
    serverMajor = Math.floor(Number((await admin.query('SHOW server_version_num')).rows[0].server_version_num) / 10000);

    work = fs.mkdtempSync(path.join(os.tmpdir(), 'enc-backup-'));
    backups = path.join(work, 'backups');
    ledger = path.join(work, 'ledger-volume.log');
    const bin = path.join(work, 'bin');
    fs.mkdirSync(bin);
    fs.writeFileSync(path.join(bin, 'docker'), `#!/usr/bin/env bash\nexec bash "${SHIM}" "$@"\n`, { mode: 0o755 });

    // Throwaway key pair for this run only: the public half is all the server-side script sees.
    key = path.join(work, 'owner-key.txt');
    expect(spawnSync('age-keygen', ['-o', key], { encoding: 'utf8' }).status).toBe(0);
    const pub = spawnSync('age-keygen', ['-y', key], { encoding: 'utf8' }).stdout.trim();
    const recipients = path.join(work, 'recipients.txt');
    fs.writeFileSync(recipients, `# owner's public key\n${pub}\n`);

    const envFile = path.join(work, '.env');
    fs.writeFileSync(
      envFile,
      [
        'HOST_MODE=single-host',
        'PUBLIC_HOST=backup-test.example.ts.net',
        'EMAIL_FROM=TravelMap <login@example.com>',
        `ENV_SECRET_LINE=${marker}-env`,
        '',
      ].join('\n'),
      { mode: 0o600 },
    );
    const state = path.join(work, 'state');
    fs.mkdirSync(state);
    fs.writeFileSync(path.join(state, 'terraform.tfstate'), `{"secret": "${marker}-state"}`);

    const url = new URL(SERVER_URL);
    env = {
      PATH: `${bin}:${process.env['PATH'] ?? ''}`,
      HOME: work,
      NO_COLOR: '1',
      LC_ALL: 'C',
      SELFHOST_ENV_FILE: envFile,
      SELFHOST_STATE_DIR: state,
      KC_ADMIN_GATE_DIR: path.join(work, 'gate'),
      BACKUP_DIR: backups,
      BACKUP_KEEP: '14',
      BACKUP_AGE_RECIPIENTS_FILE: recipients,
      SHIM_PREFIX: prefix,
      SHIM_LEDGER: ledger,
      SHIM_LOG: path.join(work, 'docker.log'),
      PGHOST: url.hostname,
      PGPORT: url.port || '5432',
      PGUSER: decodeURIComponent(url.username),
      PGPASSWORD: decodeURIComponent(url.password),
      // The Keycloak admin API is not here: delete the user row in the throwaway Keycloak database instead.
      LEDGER_KC_DELETE_CMD:
        `printf '%s\\n' "DELETE FROM user_entity WHERE id = :'id';" | ` +
        `psql -X -q -v ON_ERROR_STOP=1 -d ${kcDb} -v "id=$1"`,
    };

    if (clientMajor() < serverMajor) return; // the test that needs pg_dump reports it below

    await admin.query(`CREATE ROLE "${appDb}" NOLOGIN`);
    await admin.query(`CREATE ROLE "${kcDb}" NOLOGIN`);
    await admin.query(`CREATE DATABASE "${appDb}" OWNER "${appDb}"`);
    await admin.query(`CREATE DATABASE "${kcDb}" OWNER "${kcDb}"`);
    await db(
      appDb,
      `CREATE TABLE users (id serial PRIMARY KEY, keycloak_id text UNIQUE NOT NULL, email text NOT NULL);
       CREATE TABLE trips (id serial PRIMARY KEY, user_id int NOT NULL REFERENCES users ON DELETE CASCADE, name text NOT NULL);
       CREATE TABLE destinations (id serial PRIMARY KEY, trip_id int NOT NULL REFERENCES trips ON DELETE CASCADE, name text NOT NULL);
       CREATE TABLE activities (id serial PRIMARY KEY, destination_id int NOT NULL REFERENCES destinations ON DELETE CASCADE, name text NOT NULL);`,
    );
    for (const [kc, email] of [[ALICE, 'alice'], [BOB, 'bob'], [CAROL, 'carol']] as const) {
      const [u] = await db<{ id: number }>(appDb, 'INSERT INTO users (keycloak_id, email) VALUES ($1, $2) RETURNING id', [
        kc,
        `${email}@example.test`,
      ]);
      const [t] = await db<{ id: number }>(appDb, 'INSERT INTO trips (user_id, name) VALUES ($1, $2) RETURNING id', [
        u!.id,
        `${marker} trip of ${email}`,
      ]);
      const [d] = await db<{ id: number }>(appDb, `INSERT INTO destinations (trip_id, name) VALUES ($1, 'Kyoto') RETURNING id`, [t!.id]);
      await db(appDb, `INSERT INTO activities (destination_id, name) VALUES ($1, 'Fushimi Inari')`, [d!.id]);
    }
    await db(
      kcDb,
      `CREATE TABLE realm (id text PRIMARY KEY);
       CREATE TABLE user_entity (id text PRIMARY KEY, username text NOT NULL);
       CREATE TABLE credential (id serial PRIMARY KEY, user_id text NOT NULL REFERENCES user_entity ON DELETE CASCADE);
       INSERT INTO realm VALUES ('japan-trip');`,
    );
    for (const [kc, name] of [[ALICE, 'alice'], [BOB, 'bob'], [CAROL, 'carol']] as const) {
      await db(kcDb, 'INSERT INTO user_entity (id, username) VALUES ($1, $2)', [kc, name]);
      await db(kcDb, 'INSERT INTO credential (user_id) VALUES ($1)', [kc]);
    }
  });

  afterAll(async () => {
    if (admin) {
      for (const name of [appDb, kcDb, `${appDb}_drill`, `${kcDb}_drill`]) {
        await admin.query(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
      }
      await admin.query(`DROP ROLE IF EXISTS "${appDb}"`);
      await admin.query(`DROP ROLE IF EXISTS "${kcDb}"`);
      await admin.end();
    }
    if (work) fs.rmSync(work, { recursive: true, force: true });
  });

  it('the Postgres client can dump this server', () => {
    expect(clientMajor(), `pg_dump ${clientMajor()} cannot dump a Postgres ${serverMajor} server`).toBeGreaterThanOrEqual(
      serverMajor,
    );
  });

  it('writes only age files, with the deletion ledger inside, and leaves nothing in clear', async () => {
    // Bob deletes his account between the dumps and the ledger copy: the dumps still hold him, the copy lists him.
    const race =
      `printf '%s\\n' "DELETE FROM users WHERE keycloak_id = '${BOB}';" | psql -X -q -d ${appDb} && ` +
      `printf '%s\\n' "DELETE FROM user_entity WHERE id = '${BOB}';" | psql -X -q -d ${kcDb} && ` +
      `printf '%s 2026-12-12T03:30:05.000Z\\n' ${BOB} >> "${ledger}"`;
    const r = run('backup.sh', [], { SHIM_CP_HOOK: race });
    expect(r.status, r.out).toBe(0);
    expect(r.out).toContain('encrypted with age');

    const names = backupNames();
    expect(names).toHaveLength(1);
    const dir = path.join(backups, names[0]!);
    expect(fs.readdirSync(dir).sort()).toEqual([
      'SHA256SUMS',
      'deletion-ledger.log.age',
      'env.age',
      'keycloak.dump.age',
      'terraform.tar.gz.age',
      'travelmap.dump.age',
    ]);
    for (const f of fs.readdirSync(dir).filter((n) => n.endsWith('.age'))) {
      const bytes = fs.readFileSync(path.join(dir, f));
      expect(bytes.subarray(0, 22).toString('latin1'), f).toBe('age-encryption.org/v1\n');
      const text = bytes.toString('latin1');
      expect(text, f).not.toContain('PGDMP');
      expect(text, f).not.toContain(marker);
      expect(text, f).not.toContain('CREATE TABLE');
      expect(text, f).not.toContain(BOB);
    }

    // Nothing in clear anywhere under the backup folder: no working folder, no dump, no copy of .env.
    expect(leftovers()).toEqual([]);
    for (const f of files(backups)) {
      const text = fs.readFileSync(f).toString('latin1');
      expect(text.startsWith('PGDMP'), f).toBe(false);
      expect(text.includes(marker), f).toBe(false);
    }

    // With the owner's key: the ledger copy lists Bob, the dumps are real dumps, .env and the state are whole.
    expect(decrypt(path.join(dir, 'deletion-ledger.log.age'))).toContain(BOB);
    expect(decrypt(path.join(dir, 'env.age'))).toContain(`${marker}-env`);
    const dump = spawnSync('age', ['-d', '-i', key, path.join(dir, 'travelmap.dump.age')]);
    expect(dump.stdout.subarray(0, 5).toString('latin1')).toBe('PGDMP');
    expect((await appUsers()).includes(BOB)).toBe(false);
  });

  it('refuses to restore without the key, or with another key, and changes nothing', async () => {
    await db(appDb, `INSERT INTO trips (user_id, name) SELECT id, 'after the backup' FROM users WHERE keycloak_id = $1`, [CAROL]);
    const before = await appUsers();

    const none = run('restore.sh', ['latest', '--yes']);
    expect(none.status).not.toBe(0);
    expect(none.out).toContain('--identity');

    const other = path.join(work, 'other-key.txt');
    expect(spawnSync('age-keygen', ['-o', other], { encoding: 'utf8' }).status).toBe(0);
    const wrong = run('restore.sh', ['latest', '--yes', '--identity', other]);
    expect(wrong.status).not.toBe(0);
    expect(wrong.out).toContain('Nothing was changed');
    fs.rmSync(other);

    expect(await appUsers()).toEqual(before);
    expect(leftovers()).toEqual([]);
    expect(backupNames()).toHaveLength(1); // no safety backup either: it stopped before
  });

  it('the drill decrypts with the key given on stdin (never written on the server), and cleans up', () => {
    // The runbook's way: ssh server 'restore.sh --drill --identity -' < key on the owner's machine. Node gives
    // the child a socket as stdin, like sshd can, where opening /dev/stdin fails: "-" must read fd 0.
    const r = run('restore.sh', ['--drill', '--identity', '-'], {}, fs.readFileSync(key, 'utf8'));
    expect(r.status, r.out).toBe(0);
    expect(r.out).toContain('Drill passed');
    expect(leftovers()).toEqual([]);
  });

  it('restores the data and deletes again everyone in the live ledger and in the backup copy', async () => {
    // Alice deletes her account after the backup: the live ledger lists her (the server survived). The live
    // ledger lost Bob's line (say, rebuilt from another backup); only the backup's copy still has it.
    await db(appDb, 'DELETE FROM users WHERE keycloak_id = $1', [ALICE]);
    await db(kcDb, 'DELETE FROM user_entity WHERE id = $1', [ALICE]);
    fs.writeFileSync(ledger, `${ALICE} 2026-12-12T09:00:00.000Z\n`);

    const r = run('restore.sh', ['latest', '--yes', '--identity', key]);
    expect(r.status, r.out).toBe(0);
    expect(r.out).toContain('2 account(s) to delete again');

    // Both were in the dumps: Alice is deleted again through the live ledger, Bob through the backup's copy.
    expect(await appUsers()).toEqual([CAROL]);
    expect(await kcUsers()).toEqual([CAROL]);
    expect((await db(kcDb, 'SELECT id FROM realm')).length).toBe(1);
    // Carol's data is the backup's: her trip is back, the row added after the backup is gone.
    const trips = await db<{ name: string }>(appDb, 'SELECT name FROM trips ORDER BY id');
    expect(trips.map((t) => t.name)).toEqual([`${marker} trip of carol`]);
    expect((await db(appDb, 'SELECT id FROM activities')).length).toBe(1);

    // Bob's line went back into the live ledger, once; Alice's stayed.
    const live = fs.readFileSync(ledger, 'utf8');
    expect(live).toContain(ALICE);
    expect(live.split('\n').filter((l) => l.startsWith(BOB))).toEqual([`${BOB} 2026-12-12T03:30:05.000Z`]);

    // The safety backup taken before the restore is encrypted too, and no decrypted copy is left behind.
    expect(backupNames()).toHaveLength(2);
    expect(leftovers()).toEqual([]);
    for (const f of files(backups)) {
      const text = fs.readFileSync(f).toString('latin1');
      expect(text.startsWith('PGDMP'), f).toBe(false);
      expect(text.includes(marker), f).toBe(false);
    }
  });
});
