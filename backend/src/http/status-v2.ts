// BE-08 points 4, 6, 7 and 8 (docs/api/status-codes-transition.md): the HTTP status changes of the API, behind one flag.
//
// Off (the default, and anything but "true" or "1"): every route answers exactly the statuses it answered before.
// On: GET /users/me is always 200 (point 4), an invalid reorder is 409 `ordering_mismatch` or 422 `invalid_order`
// (point 6), a failed If-Match is 412 with `code: stale_trip` (point 7), and the growing lists accept `limit` and
// `cursor` (point 8).
//
// The owner turns it on only after the frontend that accepts both statuses (phase A) is deployed and the service
// worker update window has passed; rollback is unsetting it. Removing the old statuses is phase C, a later commit.

/** The environment variable that turns the v2 statuses on. */
export const API_STATUS_V2_FLAG = 'API_STATUS_V2';

export function apiStatusV2(env: { API_STATUS_V2?: string | undefined } | undefined): boolean {
  const v = env?.API_STATUS_V2?.trim().toLowerCase();
  return v === 'true' || v === '1';
}
