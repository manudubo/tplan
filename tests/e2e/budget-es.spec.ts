import { test, expect, type Browser, type Page } from '@playwright/test';
import { readFileSync } from 'fs';
import { AXE, AXE_MISSING, blockingViolations, runAxe } from './fixtures/axe';
import { DATA, fold, openBudget } from './fixtures/budgetHelpers';
import { expectNoSideScroll } from './fixtures/sideScroll';

/**
 * The Budget step in Spanish (BUDGET-01, I18N-01): labels, category names, chart legend and bar labels, table
 * headers, errors, empty states, number and date formatting, the CSV, the layout at 320 px and axe-core in es-ES.
 * Needs a build with VITE_SPANISH_UI=true (Spanish is off in public builds); user data (descriptions) is not
 * translated. Hermetic (mocked Keycloak, trip API and budget API).
 *
 *   VITE_SPANISH_UI=true npm run build --workspace=frontend && npm run preview --workspace=frontend
 *   cd tests && SKIP_REAL_AUTH=1 npx playwright test budget-es --project=chromium
 */

test.use({ storageState: { cookies: [], origins: [] } });

const ENGLISH = /\b(Planned|Actual|Lodging|Transport|Food|Leisure|Expenses?|Exchange rates?|Breakdown|Download CSV|Edit|Delete|Amount|Category|Description|Share of actual|Difference|Result|Remove rate|Save rate|Add expense|Over budget|Under budget|Main currency|Loading|Choose a currency)\b/;
const KEY_LEAK = /\b(?:editor|common|collab|transit|countries)\.[a-zA-Z]+(?:\.[a-zA-Z_]+)*\b/;


async function spanishPage(browser: Browser, viewport?: { width: number; height: number }, colorScheme: 'light' | 'dark' = 'light') {
  const context = await browser.newContext({ locale: 'es-ES', colorScheme, storageState: { cookies: [], origins: [] }, ...(viewport ? { viewport } : {}) });
  const page = await context.newPage();
  return { page, close: () => context.close() };
}

const visibleText = (page: Page) => page.locator('#main-content').innerText();

async function openAll(page: Page): Promise<void> {
  for (const id of ['budget-add', 'budget-rates', 'budget-breakdown']) await fold(page, id).locator('summary').click();
}

test.describe('budget in Spanish', () => {
  test('every part of the step speaks Spanish, with Spanish figures and dates', async ({ browser }) => {
    const { page, close } = await spanishPage(browser);
    try {
      await openBudget(page, DATA);
      await expect(page.locator('html')).toHaveAttribute('lang', 'es');
      await openAll(page);
      await page.locator('#expense-foreign-toggle').click();
      const text = await visibleText(page);
      expect(text).not.toMatch(ENGLISH);
      expect(text).not.toMatch(KEY_LEAK);
      for (const word of [
        'Presupuesto', 'Solo vos podés ver esto', 'Moneda principal', 'Planificado frente a real', 'Resultado', 'Desglose por categoría',
        'Tipos de cambio', 'Agregar un gasto', 'Gastos', 'Descargar CSV', 'Alojamiento', 'Transporte', 'Comida', 'Ocio', 'Otros',
        'Categoría', 'Diferencia', 'Parte del gasto real', '¿Otra moneda?',
      ]) expect(text, word).toContain(word);

      // Currency names follow the language; the amount, rate and date formats do too.
      await expect(page.locator('#budget-base option[value="USD"]')).toHaveText('USD - dólar estadounidense');
      await expect(page.locator('#expense-rate')).toHaveAttribute('placeholder', '0,0066');
      await expect(page.locator('#total-actual')).toHaveText(/^¥?\s?85\.375|85\.375\s?¥|JPY\s?85\.375/);
      await expect(page.locator('#expense-list')).toContainText('2 mar 2026');
      await expect(page.locator('#expense-list')).not.toContainText('2026-03-02');
      await expect(page.locator('#budget-summary .bd-uncounted')).toContainText('no se cuenta hasta que ingreses un tipo de cambio para EUR');
      await expect(page.locator('#total-difference')).toContainText('Por debajo del presupuesto');
      await expect(page.locator('#rate-USD')).toHaveValue('150');
      await expect(page.locator('#budget-rates')).toContainText('con fecha 1 mar 2026');

      // The chart: bar labels, legend and the table twin with its headers.
      const labels = await page.locator('#budget-chart svg.bd-bar').evaluateAll((els) => els.map((e) => e.getAttribute('aria-label') ?? ''));
      expect(labels).toHaveLength(10);
      for (const l of labels) expect(l).toMatch(/^(Alojamiento|Transporte|Comida|Ocio|Otros), (planificado|real): /);
      const heads = await page.locator('#budget-table thead th').allInnerTexts();
      expect(heads.map((h) => h.trim())).toEqual(['Categoría', 'Planificado', 'Real', 'Diferencia', 'Parte del gasto real']);
      await expect(page.locator('#budget-table caption')).toHaveText('Presupuesto por categoría en JPY');
      await expect(page.locator('#budget-table tbody tr').first().locator('td').nth(2)).toContainText('Por debajo del presupuesto en');
    } finally {
      await close();
    }
  });

  test('errors, the empty states and the CSV are Spanish', async ({ browser }) => {
    const { page, close } = await spanishPage(browser);
    try {
      await openBudget(page, { base: 'JPY' });
      await expect(page.locator('#budget-empty')).toHaveText('Todavía no hay gastos. Agregá lo que pensás gastar y lo que gastás realmente.');
      await fold(page, 'budget-breakdown').locator('summary').click();
      await expect(page.locator('#budget-chart-empty')).toHaveText('El desglose aparece cuando se cuenta un gasto.');
      await fold(page, 'budget-rates').locator('summary').click();
      await expect(page.locator('#budget-rates-empty')).toContainText('Todavía no hay tipos de cambio.');

      await fold(page, 'budget-add').locator('summary').click();
      await page.locator('#expense-save').click();
      await expect(page.locator('#expense-description-error, #expense-description ~ .field-error').first()).toContainText('Ingresá una descripción.');
      await expect(page.locator('.field-error').filter({ hasText: 'Ingresá un número.' })).toBeVisible();
      await page.locator('#expense-description').fill('Cena =cmd');
      await page.locator('#expense-amount').fill('1500,5');
      await page.locator('#expense-save').click();
      await expect(page.locator('.field-error').filter({ hasText: 'Demasiados decimales para esta moneda.' })).toBeVisible();

      // A refusal from the server never shows its English text to a Spanish reader.
      await page.route(/\/api\/trips\/1\/expenses$/, (route) => route.request().method() === 'POST'
        ? route.fulfill({ status: 422, contentType: 'application/json', body: JSON.stringify({ success: false, error: 'Validation failed', code: 'validation_error', issues: [{ path: 'description', message: 'Server says no' }] }) })
        : route.fallback());
      await page.locator('#expense-amount').fill('1500');
      await page.locator('#expense-save').click();
      await expect(page.locator('#expense-form-error')).toHaveText('No se pudo guardar. Revisá tu conexión e intentá de nuevo.');
      expect(await visibleText(page)).not.toContain('Server says no');
      await page.unroute(/\/api\/trips\/1\/expenses$/);

      await page.locator('#expense-save').click();
      await expect(page.locator('#expense-list .bd-item')).toHaveCount(1);
      await expect(page.locator('#budget-status')).toHaveText('Se agregó el gasto.');
      const [download] = await Promise.all([page.waitForEvent('download'), page.locator('#budget-csv').click()]);
      const csv = readFileSync((await download.path())!, 'utf8');
      expect(csv.split('\r\n')[0]).toBe('﻿Fecha,Categoría,Descripción,Monto,Moneda,Tipo,Monto en JPY,Tipo de cambio (1 unidad = JPY),Transporte');
      expect(csv).toContain(`,Alojamiento,'Cena =cmd`.replace("'Cena", 'Cena') + ',1500,JPY,Planificado,1500,1');
      expect(csv).toContain('Totales en JPY');
      await expect(page.locator('#budget-status')).toHaveText('Se descargó el presupuesto como archivo CSV.');
    } finally {
      await close();
    }
  });

  test('the API down: the load error and the retry are Spanish', async ({ browser }) => {
    const { page, close } = await spanishPage(browser);
    try {
      await openBudget(page, { mode: 'down' });
      await expect(page.locator('#budget-load-error')).toContainText('No se pudo cargar el presupuesto');
      await expect(page.locator('#budget-retry')).toHaveText('Reintentar');
    } finally {
      await close();
    }
  });

  test('320 px: no sideways scroll with every fold open', async ({ browser }, testInfo) => {
    const { page, close } = await spanishPage(browser, { width: 320, height: 640 });
    try {
      await openBudget(page, DATA);
      await openAll(page);
      await page.locator('#expense-foreign-toggle').click();
      await expectNoSideScroll(page, testInfo, 'budget es-ES 320 px, every fold open');
    } finally {
      await close();
    }
  });

  test.describe('axe in es-ES', () => {
    test.fixme(!AXE, AXE_MISSING);
    for (const scheme of ['light', 'dark'] as const) {
      test(`all folds open ${scheme}: no serious or critical violations`, async ({ browser }, testInfo) => {
        const { page, close } = await spanishPage(browser, { width: 375, height: 740 }, scheme);
        try {
          await openBudget(page, DATA);
          await openAll(page);
          await page.locator('#expense-foreign-toggle').click();
          const violations = blockingViolations(await runAxe(page), testInfo);
          expect(violations, JSON.stringify(violations, null, 2)).toEqual([]);
        } finally {
          await close();
        }
      });
    }
  });
});
