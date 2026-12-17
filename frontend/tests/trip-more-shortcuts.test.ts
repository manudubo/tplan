// V-02 and V-05 (docs/design/ux-ronda-4/heuristica-wcag22.md): the trip page's "More" sheet offers a way to the "Save for the trip"
// section (it stays at the end of the page, an owner decision) and "Print or save as PDF".
import { describe, it, expect, vi, afterEach } from 'vitest';
import { openTripMore } from '@/modules/tripMore';
import { t } from '@/i18n';

const frame = (): Promise<void> => new Promise((r) => requestAnimationFrame(() => r()));

afterEach(() => { document.body.innerHTML = ''; });

function page(): { opener: HTMLButtonElement; save: HTMLElement; saveBtn: HTMLButtonElement } {
  document.body.innerHTML = `
    <button id="more">More</button>
    <section id="offline-trip"><h2>Use it</h2><button id="offline-trip-save" type="button">Save for the trip</button></section>`;
  const save = document.getElementById('offline-trip')!;
  save.scrollIntoView = vi.fn();
  return { opener: document.getElementById('more') as HTMLButtonElement, save, saveBtn: document.getElementById('offline-trip-save') as HTMLButtonElement };
}

const item = (label: string): HTMLButtonElement | undefined =>
  [...document.querySelectorAll<HTMLButtonElement>('.trip-more-action')].find((b) => b.textContent === label);

describe('More sheet shortcuts', () => {
  it('"Use it without a connection" closes the sheet, scrolls to the section and focuses its button (V-02)', async () => {
    const { opener, save, saveBtn } = page();
    openTripMore(opener, { edit: null, copy: null, calendar: null, cover: null, save, print: null });
    const go = item(t('tripPage.save.title'));
    expect(go, 'save item').toBeDefined();
    go!.click();
    await frame();
    expect(document.querySelector('.trip-more-sheet')).toBeNull();
    expect(save.scrollIntoView).toHaveBeenCalled();
    expect(document.activeElement).toBe(saveBtn);
  });

  it('no save item while the section is hidden', () => {
    const { opener, save } = page();
    save.hidden = true;
    const sheet = openTripMore(opener, { edit: null, copy: null, calendar: null, cover: null, save, print: null });
    expect(item(t('tripPage.save.title'))).toBeUndefined();
    sheet?.close();
  });

  it('"Print or save as PDF" closes the sheet and prints (V-05)', async () => {
    const { opener } = page();
    const print = vi.fn();
    openTripMore(opener, { edit: null, copy: null, calendar: null, cover: null, save: null, print });
    const p = item(t('tripPage.print'));
    expect(p, 'print item').toBeDefined();
    p!.click();
    await frame();
    expect(document.querySelector('.trip-more-sheet')).toBeNull();
    expect(print).toHaveBeenCalledOnce();
  });

  it('the page wires both and shows "More" once the trip is there', async () => {
    const { readFileSync } = await import('node:fs');
    const { resolve } = await import('node:path');
    const src = readFileSync(resolve(__dirname, '../src/pages/tripDetail.ts'), 'utf8');
    const wire = src.slice(src.indexOf('function wireMoreMenu'), src.indexOf('function wireOwnerControls'));
    expect(wire).toContain("save: byId<HTMLElement>('offline-trip')");
    expect(wire).toContain('print: trip ? () => window.print() : null');
    expect(wire).toContain('!!s.print ||');
  });
});
