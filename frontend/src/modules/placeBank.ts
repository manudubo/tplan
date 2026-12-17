/**
 * "Repartir en los días" of the place bank (docs/design/PLACE-BANK.md): spread the ideas over the days of a city in one go.
 *
 * The ideas are walked as a nearest-neighbour path (from `start`, the city centre, or from the first idea that has a
 * position), so places close to each other end up on the same day, then the path is cut into one run per day, balanced by
 * count: the sizes differ by one at most and the first days take the extra ones. Ideas without a position keep their order
 * and go at the end of the path. Pure and dependency-free: the view applies the plan through the store.
 */

export interface BankIdea {
  key: string;
  lat: number | null;
  lng: number | null;
}

/** Distance in km on a sphere (enough to order places of one city). */
function km(a: { lat: number; lng: number }, b: { lat: number; lng: number }): number {
  const rad = Math.PI / 180;
  const dLat = (b.lat - a.lat) * rad;
  const dLng = (b.lng - a.lng) * rad;
  const s = Math.sin(dLat / 2) ** 2 + Math.cos(a.lat * rad) * Math.cos(b.lat * rad) * Math.sin(dLng / 2) ** 2;
  return 2 * 6371 * Math.asin(Math.min(1, Math.sqrt(s)));
}

/** The ideas in visiting order: a nearest-neighbour path over those with a position, then the rest as they were. */
export function visitOrder(ideas: readonly BankIdea[], start?: { lat: number; lng: number } | null): BankIdea[] {
  const placed = ideas.filter((i) => i.lat !== null && i.lng !== null && Number.isFinite(i.lat) && Number.isFinite(i.lng));
  const unplaced = ideas.filter((i) => !placed.includes(i));
  const left = [...placed];
  const path: BankIdea[] = [];
  let at = start ?? null;
  while (left.length > 0) {
    let best = 0;
    if (at) {
      let bestKm = Infinity;
      left.forEach((i, n) => {
        const d = km(at!, { lat: i.lat!, lng: i.lng! });
        if (d < bestKm) { bestKm = d; best = n; }
      });
    }
    const next = left.splice(best, 1)[0]!;
    path.push(next);
    at = { lat: next.lat!, lng: next.lng! };
  }
  return [...path, ...unplaced];
}

/** Sizes of `days` runs for `count` ideas, balanced: the first `count % days` runs take one more. */
export function runSizes(count: number, days: number): number[] {
  if (days <= 0) return [];
  const base = Math.floor(count / days);
  const extra = count % days;
  return Array.from({ length: days }, (_, i) => base + (i < extra ? 1 : 0));
}

/**
 * The plan: for each day (by position), the keys of the ideas that go there, in visiting order. Empty when there are no
 * days; a day may get none when there are fewer ideas than days.
 */
export function planDistribution(ideas: readonly BankIdea[], days: number, start?: { lat: number; lng: number } | null): string[][] {
  if (days <= 0) return [];
  const order = visitOrder(ideas, start);
  const out: string[][] = [];
  let i = 0;
  for (const size of runSizes(order.length, days)) {
    out.push(order.slice(i, i + size).map((x) => x.key));
    i += size;
  }
  return out;
}
