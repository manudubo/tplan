/**
 * "More" on the trip page (V4-02): on a phone the header's actions (Edit trip, Copy public link, Add to calendar, the cover link) sit
 * behind one button, so the first screen shows the plan and not a stack of buttons.
 *
 * A sheet (modules/sheet.ts: a native <dialog>, focus trapped, Escape and the close button, focus back to the button), not a pop-up menu:
 * it sits at the thumb and is the same frame as every other dialog of the app (docs/practices/dialogs.md).
 *
 * The page keeps the real controls (they are the desktop row, and their wiring and tests stay as they were). The sheet borrows them:
 *  - Edit trip and the cover link: a link of the same address and words.
 *  - Copy public link: a button that presses the real one and mirrors its label ("Copied!") while it says so.
 *  - Add to calendar: the calendar panel itself is moved into the sheet (it is a disclosure with its own states and focus handling)
 *    and put back where it was when the sheet closes.
 * Everything shown is read from the controls (text nodes only, never HTML).
 *
 * Two shortcuts of the trip, for every visitor (docs/design/ux-ronda-4/heuristica-wcag22.md):
 *  - V-02 "Use it without a connection": the section stays at the end of the page (owner, device pass 2026-11-19); the item takes
 *    the person there and puts the focus on its button, so the core offline task does not need several screens of scrolling.
 *  - V-05 "Print or save as PDF": the print document was only reachable from the browser's menu (hidden in the share sheet on a phone).
 */

import { t } from '@/i18n';
import '@/styles/trip-more.css';
import { openSheet, type SheetHandle } from '@/modules/sheet';

export interface TripMoreSources {
  edit: HTMLAnchorElement | null;
  copy: HTMLButtonElement | null;
  calendar: HTMLElement | null;
  cover: HTMLAnchorElement | null;
  /** The "Save for the trip" section (V-02); offered while it is on the page. */
  save?: HTMLElement | null;
  /** Prints the trip (V-05); null before the trip has loaded. */
  print?: (() => void) | null;
}

const shown = (el: HTMLElement | null | undefined): el is HTMLElement => !!el && !el.hidden;

function link(from: HTMLAnchorElement): HTMLAnchorElement {
  const a = document.createElement('a');
  a.className = 'btn btn-secondary trip-more-action';
  a.href = from.getAttribute('href') ?? '#';
  a.textContent = from.textContent;
  return a;
}

let open: SheetHandle | null = null;

export function openTripMore(opener: HTMLElement | null, src: TripMoreSources): SheetHandle | null {
  if (open) return open;
  const list = document.createElement('div');
  list.className = 'trip-more-list';

  if (shown(src.edit)) list.append(link(src.edit));
  if (shown(src.cover)) list.append(link(src.cover));

  let stopMirror: (() => void) | null = null;
  const copy = src.copy;
  if (shown(copy)) {
    const real = copy;
    const mine = document.createElement('button');
    mine.type = 'button';
    mine.className = 'btn btn-secondary trip-more-action';
    mine.textContent = real.textContent;
    // The real button changes its own label to say "Copied!" or "Could not copy" and puts it back after two seconds: say the same here.
    const mirror = new MutationObserver(() => { mine.textContent = real.textContent; });
    mirror.observe(real, { childList: true, characterData: true, subtree: true });
    stopMirror = () => mirror.disconnect();
    mine.addEventListener('click', () => { real.click(); });
    list.append(mine);
  }

  // The calendar panel goes in as it is and comes back to its place on close.
  const calendar = src.calendar && !src.calendar.hidden ? src.calendar : null;
  const home = calendar ? { parent: calendar.parentElement, next: calendar.nextSibling } : null;
  if (calendar) list.append(calendar);

  const action = (label: string, run: () => void): void => {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'btn btn-secondary trip-more-action';
    b.textContent = label;
    // The sheet closes first (focus goes back to "More"), then the action moves on from there.
    b.addEventListener('click', () => { sheet.close(); requestAnimationFrame(run); });
    list.append(b);
  };
  const save = src.save;
  if (shown(save)) {
    action(t('tripPage.save.title'), () => {
      save.scrollIntoView({ block: 'start' });
      const target = save.querySelector<HTMLElement>('button:not([hidden]):not([disabled])') ?? save.querySelector<HTMLElement>('h2');
      if (target && !target.matches('button')) target.setAttribute('tabindex', '-1');
      target?.focus({ preventScroll: true });
    });
  }
  const print = src.print;
  if (print) action(t('tripPage.print'), print);

  const sheet = openSheet({
    title: t('tripPage.moreTitle'),
    body: list,
    opener,
    className: 'trip-more-sheet',
    onClose: () => {
      open = null;
      stopMirror?.();
      if (calendar && home?.parent) home.parent.insertBefore(calendar, home.next && home.next.parentNode === home.parent ? home.next : null);
    },
  });
  open = sheet;
  return sheet;
}
