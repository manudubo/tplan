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

/**
 * Point 6: a reorder whose list is not the day's places. 400 `invalid_order` today (for a changed day and for a repeated id
 * alike); with API_STATUS_V2, 409 `ordering_mismatch` when the day's places changed and 422 `invalid_order` for a repeated
 * id. Each means the same to the editor: its picture of the day is out of date, and a reload fixes it.
 */
export function isOrderingMismatch(err: unknown): boolean {
  const { status, code } = statusAndCode(err);
  return (status === 409 && code === 'ordering_mismatch') || ((status === 400 || status === 422) && code === 'invalid_order');
}
