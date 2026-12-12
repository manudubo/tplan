// @vitest-environment node
// UX redesign v2 (docs/design/ux-redesign-v2/05-dashboard-profile.md): the rules of the dashboard cards and the
// profile page that live in CSS and HTML, pinned by reading the files.
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const read = (p: string): string => readFileSync(resolve(__dirname, '..', p), 'utf8');
const dash = read('src/styles/dashboard.css');
const tripView = read('src/styles/trip-view.css');
const account = read('src/styles/account.css');
const profileHtml = read('profile.html');

describe('dashboard cards', () => {
  it('progress uses the accent, never the success green', () => {
    expect(dash).toMatch(/\.trip-card \.trip-card-progress > span \{[^}]*background: var\(--jp-accent\)/);
  });

  it('the cover is a token colour (the accent wash is the fallback), and the generated art uses tokens only', () => {
    expect(tripView).toMatch(/\.trip-card-cover--generated \{[^}]*background-color: var\(--jp-accent-subtle\)/);
    expect(tripView).not.toMatch(/--cover-a/);
    const art = dash.slice(dash.indexOf('the generated cover'), dash.indexOf('the overflow button'));
    expect(art).toMatch(/color-mix\(in srgb, var\(--cv\)/);
    expect(art).not.toMatch(/#[0-9a-f]{3,6}\b|rgb\(|border-radius/i);
  });

  it('a lone card in its group spreads instead of filling one third of the row', () => {
    expect(dash).toMatch(/\.trips-group-cards \{[^}]*repeat\(auto-fit/);
    expect(dash).toMatch(/\.trips-group-cards > \.trip-card:only-of-type/);
  });

  it('New Trip stays in the header row: nothing fixed or floating covers a card (V4-02)', () => {
    expect(dash).not.toMatch(/#new-trip-btn\s*\{[^}]*position:\s*fixed/);
    expect(dash).toMatch(/\.dashboard-header \{ flex-wrap: nowrap; \}/);
  });
});

describe('profile page', () => {
  it('Sign out of the page hides exactly where the top bar carries it', () => {
    expect(account).toMatch(
      /@media \(min-width: 641px\), \(max-width: 640px\) and \(max-height: 500px\) and \(orientation: landscape\) \{\s*\.profile-header \.profile-session \{\s*display: none;/,
    );
  });

  it('the language selector sits in a card with its own heading', () => {
    expect(profileHtml).toMatch(/class="profile-section profile-language" data-language-slot>\s*<h2 class="profile-section-title" id="section-language-title" data-i18n="profile\.language\.title"/);
    expect(account).toMatch(/\.profile-language:not\(:has\(\.language-switch\)\) \{\s*display: none;/);
  });
});
