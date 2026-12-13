import { test, expect } from '@playwright/test';
import { askForChanges, HOSTILE, KEY, openWithAgent } from './fixtures/agentFake';

// "Ask AI" in the trip editor (round 3 item 2): the planner agent's review and accept sheet, shown only while the server
// runs the agent (GET /api/agent/status 200; the fakes answer 404 like the real server with AI_AGENT_ENABLED off).
// ESCRITO, SIN CORRER: written where no browser could be started (round 3). Typechecked with `tsc -p tests` only.
test.use({ storageState: { cookies: [], origins: [] } });

test.describe('Ask AI (planner agent)', () => {
  test('off on the server: no entry point and no run', async ({ page }) => {
    await openWithAgent(page, false);
    await expect(page.locator('#te-tool-agent')).toBeHidden();
  });

  test('on: the proposal lists each change as text; the key goes only in X-AI-Key of the run', async ({ page }) => {
    const { agent } = await openWithAgent(page, true);
    await expect(page.locator('#te-tool-agent')).toBeVisible();
    await askForChanges(page);
    const sheet = page.getByRole('dialog', { name: 'Ask AI for changes' });

    await expect(sheet.locator('.te-agent-op-text')).toHaveText([
      'Move “Kinkaku-ji” from Tue 24 Feb in Kyoto to Wed 25 Feb in Kyoto',
      `Add “Nishiki Market ${HOSTILE}” to Tue 24 Feb in Kyoto at 12:00`,
    ]);
    await expect(sheet.locator('.te-agent-final')).toHaveText(`Two changes ${HOSTILE}`);
    await expect(sheet.locator('img')).toHaveCount(0);
    expect(await page.evaluate(() => (window as { __pwned?: number }).__pwned)).toBeUndefined();

    expect(agent.runs).toHaveLength(1);
    const run = agent.runs[0]!;
    expect(run.headers()['x-ai-key']).toBe(KEY);
    expect(run.url()).not.toContain(KEY);
    expect(run.postData() ?? '').not.toContain(KEY);
    const stored = await page.evaluate(() => JSON.stringify({ ...localStorage }) + JSON.stringify({ ...sessionStorage }));
    expect(stored).not.toContain(KEY);
  });

  test('Apply calls the accept endpoint without the key, reloads the trip and closes the sheet', async ({ page }) => {
    const { store, agent } = await openWithAgent(page, true);
    await askForChanges(page);
    const tripReads = () => store.calls.filter((c) => c.method === 'GET' && c.path === '/trips/1').length;
    const before = tripReads();
    await page.getByRole('button', { name: 'Apply changes' }).click();
    await expect(page.getByRole('dialog', { name: 'Ask AI for changes' })).toBeHidden();
    expect(agent.accepts).toHaveLength(1);
    expect(agent.accepts[0]!.headers()['x-ai-key']).toBeUndefined();
    await expect.poll(tripReads).toBeGreaterThan(before);
  });

  test('Discard sends nothing', async ({ page }) => {
    const { agent } = await openWithAgent(page, true);
    await askForChanges(page);
    await page.getByRole('button', { name: 'Discard' }).click();
    await expect(page.locator('.te-agent-message')).toHaveText('Discarded. Nothing changed.');
    await expect(page.locator('.te-agent-state')).toHaveText('Discarded');
    expect(agent.accepts).toHaveLength(0);
  });

  test('390 px: the tool and every control of the sheet are at least 44 px tall', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await openWithAgent(page, true);
    const tool = await page.locator('#te-tool-agent').boundingBox();
    expect(tool!.height).toBeGreaterThanOrEqual(44);
    expect(tool!.width).toBeGreaterThanOrEqual(44);
    await askForChanges(page);
    for (const sel of ['#agent-provider', '#agent-key', '#agent-ask', '.te-agent-accept', '.te-agent-reject', '.jp-sheet__close']) {
      const box = await page.locator(sel).first().boundingBox();
      expect(box, sel).not.toBeNull();
      expect(box!.height, sel).toBeGreaterThanOrEqual(44);
    }
  });
});
