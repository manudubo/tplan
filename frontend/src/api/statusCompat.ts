/**
 * BE-08 phase A (docs/api/status-codes-transition.md): the backend answers new HTTP statuses once the owner sets
 * API_STATUS_V2, and an installed app may run this bundle for days after. Until phase C every check here reads the old
 * and the new answer alike; phase C deletes the old half of each.
 */

function statusAndCode(err: unknown): { status: number | null; code: unknown } {
  const e = err as { status?: unknown; code?: unknown } | null;
  return { status: e && typeof e === 'object' && typeof e.status === 'number' ? e.status : null, code: e?.code };
}

/**
 * Point 7: the row moved on since the version this write sent in If-Match. 409 `stale_trip` today, 412 with the same code
 * under API_STATUS_V2. Any 412 is a failed precondition, whatever its code.
 */
export function isStaleTrip(err: unknown): boolean {
  const { status, code } = statusAndCode(err);
  return (status === 409 && code === 'stale_trip') || status === 412;
}
