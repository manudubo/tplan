/**
 * The command palette (lazy chunk). A modal Sheet holding an ARIA combobox: a text field that filters a listbox of
 * commands. Focus stays in the field and the highlighted row is named by aria-activedescendant, so a screen reader
 * hears the row while the caret stays put. Down/Up move (wrapping), Enter runs, Escape closes (the Sheet) and focus
 * returns to what opened it. The Sheet gives the focus trap (modules/modalFocus.ts in browsers without <dialog>), the
 * phone bottom sheet and the keyboard lift. Rows are 44 px and run on tap. Nothing here animates.
 */
import { plural, t } from '@/i18n';
import '@/i18n/areas/palette';
import '@/styles/palette.css';
import { SPANISH_ENABLED, locale, setLocale } from '@/i18n/locale';
import { openSheet, type SheetHandle } from '@/modules/sheet';
import { getThemePreference, setThemePreference } from '@/modules/theme';
import { buildCommands, searchFallback, type PaletteEnv } from './commands';
import { getTripPaletteContext } from './launcher';
import { nextActiveIndex, rankCommands, type PaletteCommand } from './rank';

/** The top bar's search field (components/SearchBar.ts): `open()` is public, its input is in the open shadow root. */
interface SearchHost extends HTMLElement {
  open?: () => Promise<void>;
}

/** Hand a query to the global search as if it had been typed: open the field, put the text in, let the panel run it. */
function searchFor(query: string): void {
  const host = document.querySelector<SearchHost>('search-bar');
  const input = host?.shadowRoot?.querySelector<HTMLInputElement>('.search-input');
  if (!host || !input) return;
  void host.open?.();
  input.value = query;
  input.dispatchEvent(new Event('input', { bubbles: true }));
}

export function realEnv(): PaletteEnv {
  const goTo = (file: string): void => window.location.assign(new URL(file, window.location.href).href);
  return {
    goTo,
    newTrip: () => {
      // On the dashboard the create form is one click away; elsewhere the dashboard opens it when it loads (?new=1).
      const button = document.getElementById('new-trip-btn');
      if (button && !button.hidden) button.click();
      else goTo('dashboard.html?new=1');
    },
    themePreference: getThemePreference,
    setTheme: setThemePreference,
    locale,
    languagesAvailable: SPANISH_ENABLED,
    setLocale: (next) => {
      if (next === locale()) return;
      setLocale(next);
      window.location.reload();
    },
    trip: getTripPaletteContext,
    search: searchFor,
  };
}

let current: { sheet: SheetHandle; input: HTMLInputElement } | null = null;

export function openPalette(opener: HTMLElement | null = null, env: PaletteEnv = realEnv()): void {
  if (current) {
    current.input.focus();
    current.input.select();
    return;
  }

  const commands = buildCommands(env);
  const uid = `jp-palette-${Date.now().toString(36)}`;
  let shown: PaletteCommand[] = [];
  let active = 0;

  const root = document.createElement('div');
  root.className = 'jp-palette';

  const input = document.createElement('input');
  input.type = 'text';
  input.className = 'jp-palette__input';
  input.setAttribute('role', 'combobox');
  input.setAttribute('aria-expanded', 'true');
  input.setAttribute('aria-controls', `${uid}-list`);
  input.setAttribute('aria-autocomplete', 'list');
  input.setAttribute('aria-label', t('palette.label'));
  input.setAttribute('aria-describedby', `${uid}-help`);
  input.placeholder = t('palette.placeholder');
  input.autocomplete = 'off';
  input.autocapitalize = 'off';
  input.spellcheck = false;
  input.enterKeyHint = 'go';

  const help = document.createElement('p');
  help.id = `${uid}-help`;
  help.className = 'sr-only';
  help.textContent = t('palette.help');

  const list = document.createElement('ul');
  list.id = `${uid}-list`;
  list.className = 'jp-palette__list';
  list.setAttribute('role', 'listbox');
  list.setAttribute('aria-label', t('palette.listLabel'));

  const status = document.createElement('p');
  status.className = 'sr-only';
  status.setAttribute('role', 'status');
  status.setAttribute('aria-live', 'polite');

  root.append(input, help, list, status);

  const optionId = (i: number): string => `${uid}-opt-${i}`;

  function highlight(index: number): void {
    active = index;
    list.querySelectorAll<HTMLElement>('[role="option"]').forEach((el, i) => {
      const on = i === index;
      el.setAttribute('aria-selected', on ? 'true' : 'false');
      el.classList.toggle('is-active', on);
      if (on) el.scrollIntoView({ block: 'nearest' });
    });
    if (index >= 0) input.setAttribute('aria-activedescendant', optionId(index));
    else input.removeAttribute('aria-activedescendant');
  }

  function render(): void {
    const query = input.value;
    shown = rankCommands(commands, query);
    // Nothing matches: the one way on is to search the places and notes for what was typed.
    if (shown.length === 0 && query.trim() !== '') shown = [searchFallback(query, env)];
    list.replaceChildren(
      ...shown.map((command, i) => {
        const li = document.createElement('li');
        li.id = optionId(i);
        li.className = 'jp-palette__option';
        li.setAttribute('role', 'option');
        li.setAttribute('aria-selected', 'false');
        const label = document.createElement('span');
        label.className = 'jp-palette__label';
        label.textContent = command.label;
        li.append(label);
        if (command.hint) {
          const hint = document.createElement('span');
          hint.className = 'jp-palette__hint';
          hint.textContent = command.hint;
          li.append(hint);
        }
        li.addEventListener('mousemove', () => {
          if (active !== i) highlight(i);
        });
        li.addEventListener('click', () => run(i));
        return li;
      }),
    );
    status.textContent = plural('palette.count', shown.length);
    highlight(shown.length > 0 ? 0 : -1);
  }

  function run(index: number): void {
    const command = shown[index];
    if (!command) return;
    // Close first so focus is back on the opener, then act (a navigation leaves the page, the search takes the focus).
    sheet.close();
    command.run();
  }

  input.addEventListener('input', render);
  // Keep the caret in the field when a row is pressed: the click then runs it.
  list.addEventListener('mousedown', (e) => e.preventDefault());
  input.addEventListener('keydown', (e) => {
    const next = nextActiveIndex(active, shown.length, e.key);
    if (next !== null) {
      e.preventDefault();
      if (next >= 0) highlight(next);
      return;
    }
    if (e.key === 'Enter' && !e.isComposing) {
      e.preventDefault();
      run(active);
    }
  });

  const sheet = openSheet({
    title: t('palette.title'),
    body: root,
    className: 'jp-palette-panel',
    initialFocus: () => input,
    opener,
    onClose: () => {
      current = null;
    },
  });
  current = { sheet, input };
  render();
}
