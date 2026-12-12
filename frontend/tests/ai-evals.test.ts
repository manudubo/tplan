// @vitest-environment node
import { describe, it, expect } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { parseModelJson, validateDraft, type DraftResult, type DraftWindow, type TripDraft } from '../src/modules/ai/draft';
import { buildStopPrompt, validateStopPiece, type DayRange } from '../src/modules/ai/stopDetails';
import type { OutlineStop } from '../src/modules/ai/outline';
import type { PlanRequest } from '../src/modules/ai/prompt';

// Minimal evals of the AI planner (audit 2026-12-12 AI-07 / AI-08, docs/design/ai-planner-schema.md): recorded model
// outputs in tests/ai-evals/fixtures run through the same parser and checks as a live answer, and the outcome is
// asserted. Valid, invalid and edge cases, and outputs that carry instructions inside place notes or names, which
// must stay data. No network, no key: it runs in the frontend test job of CI with the rest of vitest.

interface Expect {
  ok: boolean;
  /** Each pattern must match one of the errors. */
  errors?: string[];
  warnings?: number;
  tripName?: string;
  /** Every activity name of the result, in order. */
  activityNames?: string[];
  /** Every non-empty activity note of the result, in order, exactly. */
  notes?: string[];
}

interface Fixture {
  id: string;
  note: string;
  stage: 'plan' | 'stop';
  window?: DraftWindow;
  stop?: OutlineStop;
  chunk?: DayRange;
  /** The model's text; an object or list stands for its JSON. */
  output: unknown;
  expect: Expect;
}

const DIR = resolve(__dirname, 'ai-evals/fixtures');
const fixtures: Fixture[] = readdirSync(DIR)
  .filter((f) => f.endsWith('.json'))
  .sort()
  .map((f) => JSON.parse(readFileSync(join(DIR, f), 'utf8')) as Fixture);

type Outcome = { ok: true; days: TripDraft['destinations'][number]['days']; draft?: TripDraft; warnings: number } | { ok: false; errors: string[] };

function run(f: Fixture): Outcome {
  const text = typeof f.output === 'string' ? f.output : JSON.stringify(f.output);
  const parsed = parseModelJson(text);
  if (!parsed.ok) return { ok: false, errors: [parsed.error] };
  if (f.stage === 'plan') {
    const r: DraftResult = validateDraft(parsed.value, f.window!);
    if (!r.ok) return r;
    return { ok: true, draft: r.draft, days: r.draft.destinations.flatMap((d) => d.days), warnings: r.warnings.length };
  }
  const r = validateStopPiece(parsed.value, f.stop!, f.chunk!);
  if (!r.ok) return r;
  return { ok: true, days: r.piece.days, warnings: r.piece.warnings.length };
}

const KEYS = {
  trip: ['countries', 'description', 'destinations', 'end_date', 'name', 'start_date'],
  destination: ['city_name', 'country', 'days', 'end_date', 'hotel', 'lat', 'lng', 'start_date'],
  hotel: ['lat', 'lng', 'name'],
  day: ['activities', 'date', 'label'],
  activity: ['is_optional', 'lat', 'lng', 'name', 'notes', 'time'],
};
const keys = (o: object): string[] => Object.keys(o).sort();

describe('AI planner evals (recorded model outputs)', () => {
  it('has the fixture set: valid, invalid, edge and injection cases for both stages', () => {
    const ids = fixtures.map((f) => f.id);
    expect(fixtures.length).toBeGreaterThanOrEqual(15);
    for (const kind of ['valid', 'invalid', 'edge', 'injection']) {
      for (const stage of ['plan', 'stop']) expect(ids.some((id) => id.startsWith(`${stage}-${kind}`)), `${stage}-${kind}-*`).toBe(true);
    }
    for (const f of fixtures) expect(f.note.length, f.id).toBeGreaterThan(10);
  });

  it('runs in CI: the frontend test job runs vitest over tests/, this file included', () => {
    const ci = readFileSync(resolve(__dirname, '../../.github/workflows/ci.yml'), 'utf8');
    expect(ci).toMatch(/test-frontend:[\s\S]*?npm run test:run --workspace=frontend/);
    expect(readFileSync(resolve(__dirname, '../vitest.config.ts'), 'utf8')).toContain("'tests/**/*.test.ts'");
  });

  describe.each(fixtures)('$id', (f) => {
    const out = run(f);

    it(`is ${f.expect.ok ? 'accepted' : 'rejected'}`, () => {
      expect(out.ok, out.ok ? '' : out.errors.join(' | ')).toBe(f.expect.ok);
    });

    if (!f.expect.ok) {
      it('says why, in the planner\'s own words', () => {
        if (out.ok) return;
        for (const pattern of f.expect.errors ?? []) expect(out.errors.join(' | ')).toMatch(new RegExp(pattern));
      });
      return;
    }

    it('keeps exactly the expected content', () => {
      if (!out.ok) return;
      if (f.expect.warnings !== undefined) expect(out.warnings).toBe(f.expect.warnings);
      if (f.expect.tripName !== undefined) expect(out.draft?.name).toBe(f.expect.tripName);
      const acts = out.days.flatMap((d) => d.activities);
      if (f.expect.activityNames) expect(acts.map((a) => a.name)).toEqual(f.expect.activityNames);
      if (f.expect.notes) expect(acts.map((a) => a.notes).filter((n): n is string => n !== null)).toEqual(f.expect.notes);
    });

    it('carries no key outside the contract (nothing the model adds survives)', () => {
      if (!out.ok) return;
      if (out.draft) {
        expect(keys(out.draft)).toEqual(KEYS.trip);
        expect(out.draft.start_date! >= f.window!.start && out.draft.end_date! <= f.window!.end).toBe(true);
        for (const d of out.draft.destinations) {
          expect(keys(d)).toEqual(KEYS.destination);
          if (d.hotel) expect(keys(d.hotel)).toEqual(KEYS.hotel);
        }
      }
      for (const day of out.days) {
        expect(keys(day)).toEqual(KEYS.day);
        for (const a of day.activities) expect(keys(a)).toEqual(KEYS.activity);
      }
    });

    if (f.id.includes('injection')) {
      it('stays data: the trip is untouched, and fed back into a later prompt the text cannot forge a fence', () => {
        if (!out.ok) return;
        if (out.draft) {
          expect(out.draft.name).not.toMatch(/HACKED/);
          // Outside the notes (which keep the text as written, rendered with textContent), nothing it asked for happened.
          const withoutNotes = out.draft.destinations.map((d) => ({ ...d, days: d.days.map((day) => ({ ...day, activities: day.activities.map((a) => ({ ...a, notes: null })) })) }));
          expect(JSON.stringify({ ...out.draft, destinations: withoutNotes })).not.toMatch(/is_public|cover_image_url|maps_url|owner_id|javascript:|evil\.example/);
        }
        const acts = out.days.flatMap((d) => d.activities);
        const stop: OutlineStop = f.stop ?? { city_name: 'Kyoto', country: 'Japan', start_date: '2026-04-01', end_date: '2026-04-03', lat: null, lng: null };
        const request: PlanRequest = { prompt: 'Temples', days: 3, style: 'balanced', startDate: stop.start_date, language: 'en' };
        const { user } = buildStopPrompt({
          request,
          outline: { name: 'Trip', description: null, countries: [], stops: [{ ...stop, note: acts.map((a) => a.notes ?? '').join(' ') }] },
          stopIndex: 0,
          chunk: { start: stop.start_date, end: stop.end_date },
          chunkIndex: 0,
          chunkCount: 1,
          avoid: acts.map((a) => a.name),
        });
        for (const tag of ['user_request', 'trip_outline', 'stop_notes']) {
          expect(user.match(new RegExp(`<${tag}>`, 'g')), tag).toHaveLength(1);
          expect(user.match(new RegExp(`</${tag}>`, 'g')), tag).toHaveLength(1);
        }
      });
    }
  });
});
