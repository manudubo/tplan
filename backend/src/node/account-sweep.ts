import { setDeletionLedger } from '../account/deletion';
import { resumeDeletions, sweepOrphans, DEFAULT_MAX_ACCOUNTS } from '../account/sweeper';
import { systemDb } from '../db/rls';
import { sweepExpiredIdempotencyKeys } from '../db/queries/idempotency';
import { log } from '../observability/logger';
import type { Env } from '../types';
import { loadServerConfig, ServerConfigError, type RawEnv, type ServerConfig } from './config';
import { fileDeletionLedger } from './deletion-ledger';

/**
 * Node-side wiring of account deletion (ACC-01): the ledger file, the timer that finishes half-done
 * deletions, and the operator command that also looks for accounts deleted by hand in Keycloak
 * (deploy/selfhost/scripts/sweep-accounts.sh runs it inside the backend container).
 */

/** Install the file ledger when DELETION_LEDGER_PATH is set. Returns whether one is installed. */
export function installDeletionLedger(config: Pick<ServerConfig, 'deletionLedgerPath'>): boolean {
  if (config.deletionLedgerPath === null) return false;
  setDeletionLedger(fileDeletionLedger(config.deletionLedgerPath));
  return true;
}

const FIRST_RUN_DELAY_MS = 60_000;

/**
 * Finish half-done deletions on a timer (ACCOUNT_SWEEP_INTERVAL_MIN, default 15; 0 = off). Only the
 * resumption runs here: it acts on requests people made. The orphan sweep acts on an inference and stays an
 * operator command. Returns a function that stops the timer. The timer never keeps the process alive and a
 * failed pass is logged and tried again at the next one.
 */
export function startAccountSweeper(
  config: Pick<ServerConfig, 'bindings' | 'accountSweepIntervalMin'>,
  timers: { setTimeout: typeof setTimeout; clearTimeout: typeof clearTimeout } = { setTimeout, clearTimeout },
): () => void {
  const everyMs = config.accountSweepIntervalMin * 60_000;
  if (everyMs <= 0) return () => {};
  let stopped = false;
  let handle: ReturnType<typeof setTimeout> | undefined;

  const pass = async () => {
    try {
      // The system handle (DATABASE_URL_JOBS, BYPASSRLS) when row-level security is on: the pass crosses users.
      const db = systemDb(config.bindings);
      if (db) {
        await resumeDeletions(config.bindings, db);
        // Requests sweep expired keys only as far as they can see them (their own, under RLS): finish the job here.
        await sweepExpiredIdempotencyKeys(db);
      }
    } catch (err) {
      log.error('account_deletion.sweep_failed', { error: err });
    }
    if (!stopped) schedule(everyMs);
  };
  const schedule = (ms: number) => {
    handle = timers.setTimeout(() => void pass(), ms);
    handle.unref?.();
  };
  schedule(FIRST_RUN_DELAY_MS);
  return () => {
    stopped = true;
    if (handle !== undefined) timers.clearTimeout(handle);
  };
}

export interface SweepCliIo {
  out: (line: string) => void;
  err: (line: string) => void;
}

const USAGE = 'usage: sweep-accounts [--apply] [--max N]   (without --apply nothing is changed)';

/**
 * `node sweep-accounts.mjs [--apply] [--max N]`: finish half-done deletions, then find (and with --apply
 * erase) the app rows whose Keycloak user no longer exists. Dry run by default. Prints counts only: no
 * e-mail, no name, no Keycloak id. Exit 0 = done (or nothing to do), 1 = aborted or failed, 2 = bad arguments.
 */
export async function runSweepAccounts(argv: readonly string[], raw: RawEnv, io: SweepCliIo): Promise<number> {
  let apply = false;
  let max = DEFAULT_MAX_ACCOUNTS;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--apply') apply = true;
    else if (a === '--dry-run') apply = false;
    else if (a === '--max' && /^\d+$/.test(argv[i + 1] ?? '')) max = Number(argv[++i]);
    else {
      io.err(USAGE);
      return 2;
    }
  }

  let config: ServerConfig;
  try {
    config = loadServerConfig(raw);
  } catch (err) {
    io.err(err instanceof ServerConfigError ? err.message : 'configuration check failed');
    return 1;
  }
  installDeletionLedger(config);
  const env: Env = config.bindings;
  const db = systemDb(env);
  if (!db) {
    io.err('the database is not configured');
    return 1;
  }

  const resumed = await resumeDeletions(env, db, { apply, max });
  io.out(`half-done deletions: ${resumed.found} due, ${resumed.finished} finished, ${resumed.stillPending} still pending, ${resumed.stuck} stuck, ${resumed.purged} placeholder rows purged${apply ? '' : ' (dry run: nothing changed)'}`);
  if (resumed.stuck > 0) io.out('  stuck rows failed 10 times: check the backend log (account_deletion.step_failed), fix the cause, then reset deletion_attempts');

  const orphans = await sweepOrphans(env, db, { apply, max });
  if (orphans.status === 'aborted') {
    io.err(`orphan sweep ABORTED (${orphans.reason}${orphans.orphans !== undefined ? `, ${orphans.orphans} candidates, cap ${max}` : ''}): nothing was erased`);
    return 1;
  }
  io.out(`accounts whose Keycloak user is gone: ${orphans.orphans} of ${orphans.checked}, ${orphans.erased} erased${apply ? '' : ' (dry run: nothing changed; re-run with --apply)'}`);
  return 0;
}
