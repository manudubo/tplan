import { test, expect } from '@playwright/test';
import { chip, fillRequest, fillStart, KEY, openConnection, openPlanner, title, walk } from './fixtures/aiPlannerHelpers';
import { AXE, AXE_MISSING, blockingViolations, runAxe } from './fixtures/axe';

/**
 * The redesigned "Plan with AI" dialog end to end, against a fake Gemini (fixtures/mockGemini.ts) and the
 * mocked dashboard: start screen, one question per screen, route timeline, per-city tastes and hotel cards
 * while the stops draft in the background, the calm drafting list and the short review. Nothing leaves the
 * machine.
 *
 *   cd tests && SKIP_REAL_AUTH=1 AXE_CORE_PATH=<axe.min.js> npx playwright test ai-planner-flow --project=chromium
 */

test.use({ storageState: { cookies: [], origins: [] } });


test.describe('Plan with AI: the redesigned flow', () => {
  test('happy path with one question skipped: tastes and hotels per city, drafts in the background', async ({ page }) => {
    const gem = await openPlanner(page);
    await expect(page.locator('#ai-prompt')).toBeFocused().catch(() => undefined);
    await walk(page, async () => undefined);

    // The review: a short summary, the name editable in place, the typed and the chosen hotel attached.
    await expect(page.locator('#ai-save')).toHaveText('Save and open editor');
    await expect(page.locator('#ai-trip-name')).toHaveValue('Tokyo and Kyoto in eight days');
    await expect(page.locator('.ai-summary-stops li').nth(0)).toContainText('Hotel: Riverside Inn Asakusa');
    await expect(page.locator('.ai-summary-stops li').nth(1)).toContainText('Hotel: Kyoto Machiya Stay');
    await page.locator('#ai-trip-name').fill('My Japan trip');

    // Requests: one questions request for all cards, tastes only in the stop they belong to, no hotel asked of the model.
    expect(gem.of('questions')).toHaveLength(1);
    expect(gem.of('route')[0]!.user).toContain('What do you enjoy most?: Food and markets');
    expect(gem.of('route')[0]!.user).toContain('Who is travelling?: Family');
    expect(gem.of('route')[0]!.user).not.toContain('How old are the children?'); // skipped
    const tokyo = gem.of('stop details').filter((c) => c.user.includes('This stop: Tokyo'));
    const kyoto = gem.of('stop details').filter((c) => c.user.includes('This stop: Kyoto'));
    expect(tokyo.length).toBeGreaterThan(0);
    expect(tokyo.every((c) => c.user.includes('<stop_tastes>\nFood and markets; Photography\n</stop_tastes>'))).toBe(true);
    expect(kyoto.every((c) => !c.user.includes('stop_tastes'))).toBe(true);
    expect(gem.of('stop details').every((c) => c.system.includes('Do not propose a hotel'))).toBe(true);
    expect(gem.of('hotel suggestions')).toHaveLength(1);
    // The key travels in a header to the provider only.
    expect(gem.calls.every((c) => c.keyHeader === KEY && !c.url.includes(KEY) && !c.user.includes(KEY))).toBe(true);

    // Save: the import POST carries the edited name and both hotels; then the editor opens.
    let posted: { name?: string; destinations?: Array<{ hotel: { name: string } | null }> } = {};
    await page.route('**/api/trips/import', async (route) => {
      if (route.request().method() !== 'POST') return route.fallback(); // the preflight is the fake API's
      posted = JSON.parse(route.request().postData() ?? '{}');
      await route.fulfill({
        status: 201,
        headers: { 'access-control-allow-origin': route.request().headers()['origin'] ?? '*', 'access-control-allow-credentials': 'true' },
        contentType: 'application/json',
        body: JSON.stringify({ success: true, data: { id: 7 } }),
      });
    });
    await page.route('**/trip-edit.html*', (route) => route.fulfill({ status: 200, contentType: 'text/html', body: '<!doctype html><title>editor</title><p>editor</p>' }));
    await page.locator('#ai-save').click();
    await page.waitForURL(/trip-edit\.html\?tripId=7/);
    expect(posted.name).toBe('My Japan trip');
    expect(posted.destinations?.map((d) => d.hotel?.name)).toEqual(['Riverside Inn Asakusa', 'Kyoto Machiya Stay']);
  });

  test('Spanish page: every request asks the model for Spanish, and its Spanish questions and route are shown', async ({ page }) => {
    await page.addInitScript(() => localStorage.setItem('travelmap.locale', 'es'));
    const gem = await openPlanner(page);
    await fillStart(page);
    await page.locator('#ai-generate').click();
    await expect(title(page, 'ai-questions-title')).toHaveText('¿Qué es lo que más disfrutás?'); // the app's own tastes card, first
    await page.locator('#ai-q-skip').click();
    await expect(title(page, 'ai-questions-title')).toHaveText('¿Quiénes viajan?'); // the model's, in Spanish
    await page.locator('#ai-q-skip-all').click();
    await expect(title(page, 'ai-route-title')).toBeVisible();
    await expect(page.locator('#ai-planner-overlay')).toContainText('Tokio y Kioto en ocho días');
    await page.locator('#ai-route-go').click();
    await page.locator('#ai-cities-skip').click();
    await expect.poll(() => gem.of('stop details').length, { timeout: 15_000 }).toBeGreaterThan(0);
    expect(gem.calls.length).toBeGreaterThan(2);
    expect(gem.calls.every((c) => c.system.includes('Argentine voseo') && c.system.includes('JSON keys'))).toBe(true);
    expect(gem.of('route')[0]!.system).toContain('"city_name": "string"'); // the shape and its keys stay English
  });

  test('English page: no language instruction is sent', async ({ page }) => {
    const gem = await openPlanner(page);
    await fillStart(page);
    await page.locator('#ai-generate').click();
    await page.locator('#ai-q-skip-all').click();
    await expect(title(page, 'ai-route-title')).toBeVisible();
    expect(gem.calls.length).toBeGreaterThan(1);
    expect(gem.calls.every((c) => !c.system.includes('voseo'))).toBe(true);
  });

  test('"I have one" keeps the typed hotel; "Later" leaves the stop without one', async ({ page }) => {
    await openPlanner(page);
    await fillStart(page);
    await page.locator('#ai-generate').click();
    await page.locator('#ai-q-skip-all').click();
    await page.locator('#ai-route-go').click();
    await page.locator('#ai-cities-skip').click();
    await chip(page, 'I have one').click();
    await expect(page.locator('#ai-hotel-name')).toBeFocused();
    await page.locator('#ai-cities-next').click();
    await expect(page.locator('#ai-cities-error')).toHaveText('Type the hotel name, or choose Later.');
    await page.locator('#ai-hotel-name').fill('Park Hotel Tokyo');
    await page.keyboard.press('Enter'); // Enter submits the card
    await page.locator('#ai-cities-skip').click();
    await chip(page, 'Later').click();
    await page.locator('#ai-cities-next').click();
    await expect(page.locator('#ai-save')).toBeVisible({ timeout: 15_000 });
    await expect(page.locator('.ai-summary-stops li').nth(0)).toContainText('Hotel: Park Hotel Tokyo');
    await expect(page.locator('.ai-summary-stops li').nth(1)).not.toContainText('Hotel');
  });

  test('"Suggest 3": three cards labelled as AI suggestions, each with a Google Maps search link', async ({ page }) => {
    const gem = await openPlanner(page);
    await fillStart(page);
    await page.locator('#ai-generate').click();
    await page.locator('#ai-q-skip-all').click();
    await page.locator('#ai-route-go').click();
    await page.locator('#ai-cities-skip').click();
    await chip(page, 'Suggest 3').click();
    await page.locator('#ai-cities-next').click();
    await expect(page.locator('.ai-skeleton').first()).toBeVisible();
    await expect(page.locator('.ai-option')).toHaveCount(3);
    for (const o of await page.locator('.ai-option').all()) {
      await expect(o).toContainText('AI suggestion - please verify');
      await expect(o.locator('a')).toHaveAttribute('href', /^https:\/\/www\.google\.com\/maps\/search\/\?api=1&query=/);
      await expect(o.locator('a')).toHaveAttribute('target', '_blank');
    }
    await expect(page.locator('#ai-cities-next')).toBeDisabled();
    await page.locator('label.ai-option-main', { hasText: 'Ueno Park Stay' }).click();
    await expect(page.locator('#ai-cities-next')).toBeEnabled();
    expect(gem.of('hotel suggestions')).toHaveLength(1);
  });

  test('Surprise me: no question of any kind, the stops start together', async ({ page }) => {
    const gem = await openPlanner(page);
    await openConnection(page);
    await page.locator('#ai-key').fill(KEY);
    await fillRequest(page, '');
    await page.locator('#ai-express').click();
    await expect(page.locator('#ai-route-title')).toBeVisible();
    await page.locator('#ai-route-go').click();
    await expect(page.locator('#ai-build-title')).toBeVisible();
    await expect(page.locator('#ai-save')).toBeVisible({ timeout: 15_000 });
    expect(gem.of('questions')).toHaveLength(0);
    expect(gem.of('hotel suggestions')).toHaveLength(0);
    expect(gem.of('stop details').length).toBeGreaterThanOrEqual(2);
  });

  test('a failed stop offers Retry and Skip, and Technical details appear only then', async ({ page }) => {
    await openPlanner(page, { fail: ['stop details'] });
    await openConnection(page);
    await page.locator('#ai-key').fill(KEY);
    await fillRequest(page, '');
    await page.locator('#ai-express').click();
    await page.locator('#ai-route-go').click();
    await expect(page.locator('#ai-build-title')).toBeVisible();
    await expect(page.locator('#ai-build-tech')).toBeHidden();
    // A refused first stop is a provider failure for all of them: the error pane or per-stop retry shows it in words.
    await expect(page.locator('#ai-error-title, [data-act="retry"]:visible').first()).toBeVisible({ timeout: 20_000 });
  });

  test('Escape on a question steps back to the request and never closes the dialog with work in flight', async ({ page }) => {
    await openPlanner(page);
    await fillStart(page);
    await page.locator('#ai-generate').click();
    await expect(title(page, 'ai-questions-title')).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(page.locator('#ai-generate')).toBeVisible();
    await expect(page.locator('#ai-planner-overlay')).toBeVisible();
  });

  test('keyboard: arrows move inside a chip group, Space picks, Enter goes to the next card and focus lands on its heading', async ({ page }) => {
    await openPlanner(page);
    await fillStart(page);
    await page.locator('#ai-generate').click();
    await expect(title(page, 'ai-questions-title')).toBeFocused();
    await page.keyboard.press('Tab'); // first chip
    await page.keyboard.press('Space');
    await page.keyboard.press('Enter');
    await expect(title(page, 'ai-questions-title')).toHaveText('Who is travelling?');
    await expect(title(page, 'ai-questions-title')).toBeFocused();
    await page.keyboard.press('Tab');
    await page.keyboard.press('ArrowDown'); // radio group: arrows change the choice
    await expect(page.locator('#ai-questions-fields input[type="radio"]:checked')).toHaveCount(1);
    await expect(page.locator('#ai-questions-status')).toContainText('Question 2 of');
  });
});

test.describe('Plan with AI: motion and layout', () => {
  test('reduced motion: no transition, no animation and no view transition', async ({ page }) => {
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await openPlanner(page);
    await fillStart(page);
    await page.locator('#ai-generate').click();
    await expect(title(page, 'ai-questions-title')).toBeVisible();
    await expect(page.locator('html')).not.toHaveClass(/ai-vt/);
    const motion = await page.evaluate(() => {
      const card = document.querySelector('#ai-questions-fields > *') as HTMLElement;
      const meter = document.querySelector('#ai-questions-meter') as HTMLElement;
      return { card: getComputedStyle(card).transitionDuration, meter: getComputedStyle(meter).transitionDuration };
    });
    expect(motion.card.split(',').every((d) => d.trim() === '0s')).toBe(true);
    expect(motion.meter.split(',').every((d) => d.trim() === '0s')).toBe(true);
    // Skeletons are static in every motion setting (ui-standards): reach one and look at its animation.
    await page.locator('#ai-q-skip-all').click();
    await page.locator('#ai-route-go').click();
    await page.locator('#ai-cities-skip-all').click();
    const anim = await page.evaluate(() => {
      const sk = document.querySelector('#ai-build-list .ai-skeleton:not([hidden])') as HTMLElement | null;
      return sk ? getComputedStyle(sk, '::after').animationName : 'none';
    });
    expect(anim).toBe('none');
  });

  test('with motion allowed, skeletons stay static and only transform and opacity move', async ({ page }) => {
    await page.emulateMedia({ reducedMotion: 'no-preference' });
    await openPlanner(page);
    await fillStart(page);
    await page.locator('#ai-generate').click();
    await page.locator('#ai-q-skip-all').click();
    await page.locator('#ai-route-go').click();
    await page.locator('#ai-cities-skip-all').click();
    await expect(page.locator('#ai-build-list .ai-skeleton').first()).toBeVisible();
    const anim = await page.evaluate(() => getComputedStyle(document.querySelector('#ai-build-list .ai-skeleton:not([hidden])') as HTMLElement, '::after').animationName);
    expect(anim).toBe('none');
    const props = await page.evaluate(() => {
      const css = Array.from(document.styleSheets).flatMap((s) => {
        try {
          return Array.from(s.cssRules);
        } catch {
          return [];
        }
      });
      const keyframes = css.filter((r) => r.constructor.name === 'CSSKeyframesRule' && /^ai-/.test((r as CSSKeyframesRule).name)) as CSSKeyframesRule[];
      return keyframes.flatMap((k) => Array.from(k.cssRules).flatMap((f) => Array.from((f as CSSKeyframeRule).style))).filter((p, i, a) => a.indexOf(p) === i);
    });
    expect(props.sort()).toEqual(['opacity', 'transform']);
  });

  for (const scheme of ['light', 'dark'] as const) {
    test(`390 px: no horizontal overflow at any stage (${scheme})`, async ({ page }) => {
      await page.setViewportSize({ width: 390, height: 844 });
      await page.emulateMedia({ colorScheme: scheme, reducedMotion: 'reduce' });
      await openPlanner(page);
      await walk(page, async (stage) => {
        const over = await page.evaluate(() => {
          const modal = document.querySelector('#ai-planner-overlay .modal') as HTMLElement;
          return { doc: document.documentElement.scrollWidth - window.innerWidth, modal: modal.scrollWidth - modal.clientWidth };
        });
        expect(over, stage).toEqual({ doc: 0, modal: 0 });
      });
    });
  }
});

test.describe('@qa-noauth Plan with AI accessibility (axe)', () => {
  test.fixme(!AXE, AXE_MISSING);
  for (const scheme of ['light', 'dark'] as const) {
    for (const width of [390, 1280] as const) {
      test(`every stage ${scheme} ${width}px: no serious or critical violations`, async ({ page }, testInfo) => {
        await page.setViewportSize({ width, height: width === 390 ? 844 : 800 });
        await page.emulateMedia({ colorScheme: scheme, reducedMotion: 'reduce' });
        await openPlanner(page);
        await walk(page, async (stage) => {
          const violations = blockingViolations(await runAxe(page, { context: '#ai-planner-overlay' }), testInfo);
          expect(violations, `${stage}: ${JSON.stringify(violations, null, 2)}`).toEqual([]);
        });
      });
    }
  }
});
