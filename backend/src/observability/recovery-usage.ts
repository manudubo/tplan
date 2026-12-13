import { log } from './logger';
import type { Env } from '../types';

/**
 * RECOVERY-ALERT-01: detect and alert on use of the `travelmap-recovery` client.
 *
 * That client's service account holds realm-management `manage-users`, so whoever controls the
 * backend can reset any password in the realm (docs/design/DPOP-AND-RECOVERY-SCOPE.md section 3.6,
 * docs/SELF-HOSTING.md "The backend can set passwords"). Narrowing it is a separate, optional spike;
 * this is the cheap detection side: every time the backend asks Keycloak for a recovery-client token
 * (the first step of every Admin API call it makes with that client) one structured event is logged
 * and a counter is bumped, and a burst above a threshold logs a second, louder event.
 *
 *   recovery.client_used     info   one per use: operation, client_id, uses_in_window, total
 *   recovery.client_anomaly  warn   more than RECOVERY_ALERT_THRESHOLD uses inside the window; at
 *                                   most once per window so a flood cannot flood the log
 *
 * scripts/logs-report.sh counts both; scripts/alert-hook.sh can turn the anomaly into a message.
 *
 * Nothing sensitive is logged: no e-mail, no password, no secret, no token. The only identifier is
 * `user_ref`, the first 8 characters of the Keycloak user UUID (password change by id only; the
 * e-mail recovery path logs none). The counters live in this process (as the rate limiter's memory
 * store does): a restart resets them, and the logs remain the durable record.
 *
 * Config (env, safe defaults; invalid values fall back to the default):
 *   RECOVERY_ALERT_THRESHOLD   uses per window above which the anomaly fires (default 5; 0 = never).
 *                              The recovery endpoints already allow 3 per hour per address and 10 per
 *                              hour per IP, so a few uses an hour is a real person.
 *   RECOVERY_ALERT_WINDOW_MIN  sliding window in minutes (default 60, 1 to 1440)
 */
export type RecoveryOperation = 'account_recovery' | 'password_change' | 'passkey_delete' | 'passkey_list';

export const DEFAULT_RECOVERY_ALERT_THRESHOLD = 5;
export const DEFAULT_RECOVERY_ALERT_WINDOW_MIN = 60;

type AlertEnv = Pick<Env, 'RECOVERY_ALERT_THRESHOLD' | 'RECOVERY_ALERT_WINDOW_MIN'>;

export interface RecoveryAlertConfig {
  /** 0 = anomaly detection off (the per-use event and the counter stay). */
  threshold: number;
  windowMs: number;
}

function wholeNumber(raw: string | undefined, fallback: number, min: number, max: number): number {
  const v = raw?.trim() ?? '';
  if (!/^\d+$/.test(v)) return fallback;
  const n = Number(v);
  return n >= min && n <= max ? n : fallback;
}

export function recoveryAlertConfig(env: Partial<AlertEnv> | undefined): RecoveryAlertConfig {
  return {
    threshold: wholeNumber(env?.RECOVERY_ALERT_THRESHOLD, DEFAULT_RECOVERY_ALERT_THRESHOLD, 0, 100_000),
    windowMs: wholeNumber(env?.RECOVERY_ALERT_WINDOW_MIN, DEFAULT_RECOVERY_ALERT_WINDOW_MIN, 1, 1440) * 60_000,
  };
}

export interface RecoveryUsageCounters {
  total: number;
  anomalies: number;
  byOperation: Record<RecoveryOperation, number>;
}

let uses: number[] = [];
let lastAnomalyAt = -Infinity;
const counters: RecoveryUsageCounters = {
  total: 0,
  anomalies: 0,
  byOperation: { account_recovery: 0, password_change: 0, passkey_delete: 0, passkey_list: 0 },
};

/** Snapshot of the in-process counters (a copy). */
export function getRecoveryUsageCounters(): RecoveryUsageCounters {
  return { ...counters, byOperation: { ...counters.byOperation } };
}

/** Test hook. Never called by production code. */
export function __resetRecoveryUsageForTests(): void {
  uses = [];
  lastAnomalyAt = -Infinity;
  counters.total = 0;
  counters.anomalies = 0;
  counters.byOperation = { account_recovery: 0, password_change: 0, passkey_delete: 0, passkey_list: 0 };
}

export interface RecoveryUse {
  operation: RecoveryOperation;
  clientId: string;
  /** Keycloak user UUID when the call is addressed by id; only its first 8 characters are logged. */
  userId?: string | undefined;
}

/** Record one use of the recovery client. Never throws and never blocks the request. */
export function noteRecoveryClientUse(env: Partial<AlertEnv> | undefined, use: RecoveryUse, now: number = Date.now()): void {
  try {
    const cfg = recoveryAlertConfig(env);
    uses = uses.filter((t) => now - t < cfg.windowMs);
    uses.push(now);
    counters.total++;
    counters.byOperation[use.operation]++;

    const windowMin = cfg.windowMs / 60_000;
    log.info('recovery.client_used', {
      operation: use.operation,
      client_id: use.clientId,
      ...(use.userId ? { user_ref: use.userId.slice(0, 8) } : {}),
      uses_in_window: uses.length,
      window_min: windowMin,
      total: counters.total,
    });

    if (cfg.threshold > 0 && uses.length > cfg.threshold && now - lastAnomalyAt >= cfg.windowMs) {
      lastAnomalyAt = now;
      counters.anomalies++;
      log.warn('recovery.client_anomaly', {
        operation: use.operation,
        client_id: use.clientId,
        uses_in_window: uses.length,
        threshold: cfg.threshold,
        window_min: windowMin,
        anomalies: counters.anomalies,
      });
    }
  } catch {
    // Detection must never break a recovery.
  }
}
