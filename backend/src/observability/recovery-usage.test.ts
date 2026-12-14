import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { __setLogSinkForTests, setMinLogLevel } from './logger';
import {
  DEFAULT_RECOVERY_ALERT_THRESHOLD,
  DEFAULT_RECOVERY_ALERT_WINDOW_MIN,
  __resetRecoveryUsageForTests,
  getRecoveryUsageCounters,
  noteRecoveryClientUse,
  recoveryAlertConfig,
} from './recovery-usage';

let lines: { level: string; obj: Record<string, unknown>; raw: string }[];
let restore: () => void;

beforeEach(() => {
  setMinLogLevel('info');
  __resetRecoveryUsageForTests();
  lines = [];
  restore = __setLogSinkForTests((level, raw) => lines.push({ level, obj: JSON.parse(raw) as Record<string, unknown>, raw }));
});
afterEach(() => {
  restore();
  setMinLogLevel(process.env['TEST_LOG_LEVEL'] ?? 'warn');
});

const events = (name: string) => lines.filter((l) => l.obj['event'] === name);
const MIN = 60_000;

describe('recoveryAlertConfig', () => {
  it('has safe defaults', () => {
    expect(recoveryAlertConfig(undefined)).toEqual({ threshold: DEFAULT_RECOVERY_ALERT_THRESHOLD, windowMs: DEFAULT_RECOVERY_ALERT_WINDOW_MIN * MIN });
    expect(recoveryAlertConfig({ RECOVERY_ALERT_THRESHOLD: '', RECOVERY_ALERT_WINDOW_MIN: '' })).toEqual(recoveryAlertConfig(undefined));
  });

  it('reads valid values, including 0 to switch the anomaly off', () => {
    expect(recoveryAlertConfig({ RECOVERY_ALERT_THRESHOLD: '2', RECOVERY_ALERT_WINDOW_MIN: '10' })).toEqual({ threshold: 2, windowMs: 10 * MIN });
    expect(recoveryAlertConfig({ RECOVERY_ALERT_THRESHOLD: '0' }).threshold).toBe(0);
  });

  it.each(['abc', '-1', '1.5', '1e3', '99999999', ' '])('falls back to the default for %j', (v) => {
    expect(recoveryAlertConfig({ RECOVERY_ALERT_THRESHOLD: v }).threshold).toBe(DEFAULT_RECOVERY_ALERT_THRESHOLD);
  });

  it('keeps the window within 1 to 1440 minutes', () => {
    expect(recoveryAlertConfig({ RECOVERY_ALERT_WINDOW_MIN: '0' }).windowMs).toBe(DEFAULT_RECOVERY_ALERT_WINDOW_MIN * MIN);
    expect(recoveryAlertConfig({ RECOVERY_ALERT_WINDOW_MIN: '1441' }).windowMs).toBe(DEFAULT_RECOVERY_ALERT_WINDOW_MIN * MIN);
    expect(recoveryAlertConfig({ RECOVERY_ALERT_WINDOW_MIN: '1440' }).windowMs).toBe(1440 * MIN);
  });
});

describe('noteRecoveryClientUse', () => {
  it('logs one info event and counts per operation', () => {
    noteRecoveryClientUse({}, { operation: 'account_recovery', clientId: 'travelmap-recovery' }, 1000);
    noteRecoveryClientUse({}, { operation: 'password_change', clientId: 'travelmap-recovery' }, 2000);
    const used = events('recovery.client_used');
    expect(used).toHaveLength(2);
    expect(used[0]!.level).toBe('info');
    expect(used[0]!.obj).toMatchObject({ operation: 'account_recovery', client_id: 'travelmap-recovery', uses_in_window: 1, total: 1, window_min: 60 });
    expect(used[1]!.obj).toMatchObject({ operation: 'password_change', uses_in_window: 2, total: 2 });
    expect(getRecoveryUsageCounters()).toEqual({ total: 2, anomalies: 0, byOperation: { account_recovery: 1, password_change: 1, passkey_delete: 0, passkey_list: 0 } });
  });

  it('does not alert at or below the threshold, and alerts once above it', () => {
    const env = { RECOVERY_ALERT_THRESHOLD: '3' };
    for (let i = 0; i < 3; i++) noteRecoveryClientUse(env, { operation: 'account_recovery', clientId: 'c' }, 1000 + i);
    expect(events('recovery.client_anomaly')).toHaveLength(0);
    noteRecoveryClientUse(env, { operation: 'account_recovery', clientId: 'c' }, 1004);
    const anomaly = events('recovery.client_anomaly');
    expect(anomaly).toHaveLength(1);
    expect(anomaly[0]!.level).toBe('warn');
    expect(anomaly[0]!.obj).toMatchObject({ uses_in_window: 4, threshold: 3, window_min: 60, anomalies: 1 });
  });

  it('alerts at most once per window, then again after it', () => {
    const env = { RECOVERY_ALERT_THRESHOLD: '1', RECOVERY_ALERT_WINDOW_MIN: '10' };
    for (let i = 0; i < 6; i++) noteRecoveryClientUse(env, { operation: 'account_recovery', clientId: 'c' }, i * 1000);
    expect(events('recovery.client_anomaly')).toHaveLength(1);
    const later = 10 * MIN + 10_000;
    noteRecoveryClientUse(env, { operation: 'account_recovery', clientId: 'c' }, later);
    noteRecoveryClientUse(env, { operation: 'account_recovery', clientId: 'c' }, later + 1);
    expect(events('recovery.client_anomaly')).toHaveLength(2);
    expect(getRecoveryUsageCounters().anomalies).toBe(2);
  });

  it('the window slides: old uses stop counting', () => {
    const env = { RECOVERY_ALERT_THRESHOLD: '2', RECOVERY_ALERT_WINDOW_MIN: '1' };
    for (let i = 0; i < 2; i++) noteRecoveryClientUse(env, { operation: 'account_recovery', clientId: 'c' }, i);
    noteRecoveryClientUse(env, { operation: 'account_recovery', clientId: 'c' }, 2 * MIN);
    expect(events('recovery.client_anomaly')).toHaveLength(0);
    expect(events('recovery.client_used').at(-1)!.obj['uses_in_window']).toBe(1);
  });

  it('threshold 0 keeps the events and the counter but never alerts', () => {
    for (let i = 0; i < 20; i++) noteRecoveryClientUse({ RECOVERY_ALERT_THRESHOLD: '0' }, { operation: 'password_change', clientId: 'c' }, i);
    expect(events('recovery.client_anomaly')).toHaveLength(0);
    expect(events('recovery.client_used')).toHaveLength(20);
  });

  it('logs only a short user_ref, never a full id, and no secret-looking field', () => {
    const id = '933d5198-29b3-481f-9444-b123456fd596';
    noteRecoveryClientUse({}, { operation: 'password_change', clientId: 'travelmap-recovery', userId: id }, 1);
    const line = events('recovery.client_used')[0]!;
    expect(line.obj['user_ref']).toBe('933d5198');
    expect(line.raw).not.toContain(id);
    expect(line.raw).not.toMatch(/redacted|secret|token|@/i);
  });

  it('omits user_ref when no id is given (e-mail recovery)', () => {
    noteRecoveryClientUse({}, { operation: 'account_recovery', clientId: 'c' }, 1);
    expect(events('recovery.client_used')[0]!.obj).not.toHaveProperty('user_ref');
  });
});
