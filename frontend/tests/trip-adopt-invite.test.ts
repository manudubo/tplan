// UX-21 / V-03 (docs/design/ux-ronda-4/heuristica-wcag22.md): the public view of a shared trip invites the visitor to plan their own;
// the owner's view does not show it.
import { describe, it, expect, beforeEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { syncAdoptInvite } from '@/modules/tripAdopt';

const html = readFileSync(resolve(__dirname, '../trip.html'), 'utf8');

beforeEach(() => {
  document.body.innerHTML = /<main[\s\S]*<\/main>/.exec(html)![0];
});

describe('public view invitation (UX-21)', () => {
  it('is in trip.html, hidden until the page knows the mode, with a translated text', () => {
    const box = document.getElementById('trip-adopt')!;
    expect(box.hidden).toBe(true);
    expect(document.getElementById('trip-adopt-link')!.dataset['i18n']).toBe('tripPage.adopt');
  });
  it('shows in the public view, to the landing for a guest and to My trips when signed in', () => {
    syncAdoptInvite(true, false);
    expect(document.getElementById('trip-adopt')!.hidden).toBe(false);
    expect(document.getElementById('trip-adopt-link')!.getAttribute('href')).toBe('index.html');
    syncAdoptInvite(true, true);
    expect(document.getElementById('trip-adopt-link')!.getAttribute('href')).toBe('dashboard.html');
  });
  it('stays hidden in the owner view', () => {
    syncAdoptInvite(false, true);
    expect(document.getElementById('trip-adopt')!.hidden).toBe(true);
  });
  it('the trip page calls it when a trip is shown', () => {
    const src = readFileSync(resolve(__dirname, '../src/pages/tripDetail.ts'), 'utf8');
    const loaded = src.slice(src.indexOf('function onLoaded'), src.indexOf('async function downloadIcs'));
    expect(loaded).toContain("syncAdoptInvite(mode === 'public', !!getUserInfo())");
  });
});
