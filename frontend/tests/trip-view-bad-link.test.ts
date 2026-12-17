// UX-23 / V-01 (docs/design/ux-ronda-4/heuristica-wcag22.md): a malformed trip link is a dead end, said plainly. The owner's
// ?tripId=abc gets 400 (invalid_id) from the API: that is "trip not found" without Retry, not "the server had a problem".
// `id` is accepted as the guessed name of `tripId`, and the copy for a link without a trip is not technical.
import { describe, it, expect } from 'vitest';
import { describeTripError, parseTripLocation } from '@/modules/tripView';
import { t } from '@/i18n';
import { en } from '@/i18n/catalog/en/trip';
import { es } from '@/i18n/catalog/es/trip';

describe('a malformed trip link (UX-23)', () => {
  it('400 in the owner view is not found, not retryable', () => {
    const p = describeTripError({ status: 400 }, 'owner');
    expect(p.kind).toBe('not-found');
    expect(p.retryable).toBe(false);
    expect(p.title).toBe(t('tripError.notFound.title'));
  });
  it('a 5xx is still retryable', () => {
    expect(describeTripError({ status: 500 }, 'owner').retryable).toBe(true);
  });
  it('?id= is read as the trip id; ?tripId= wins when both are there', () => {
    expect(parseTripLocation('?id=22').tripId).toBe('22');
    expect(parseTripLocation('?tripId=7&id=22').tripId).toBe('7');
    expect(parseTripLocation('').tripId).toBeNull();
  });
  it('the "no trip" copy names no URL and points to My trips, in both languages', () => {
    for (const cat of [en, es] as unknown as Record<string, string>[]) {
      expect(cat['tripPage.noTrip.message']).not.toMatch(/URL|direcci/i);
      expect(cat['tripPage.noTrip.title']).not.toMatch(/specified|indicó/i);
    }
    expect((es as unknown as Record<string, string>)['tripPage.noTrip.message']).toContain('Mis viajes');
  });
});
