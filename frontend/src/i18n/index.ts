/**
 * App text in English and Spanish without a library (I18N-01, docs/design/I18N-APP.md).
 *
 *   t('dashboard.newTrip')                      a message
 *   t('dashboard.greeting', { name: 'Ana' })    with {name} placeholders
 *   plural('trip.cities', 3)                    one/other forms chosen with Intl.PluralRules; {n} is the number
 *   tNodes('today.currentlyIn', { city: el })   a message whose placeholders are DOM nodes (no innerHTML)
 *
 * Keys are type-checked against the English catalog, and the Spanish catalog is typed against it, so a
 * missing key is a compile error. Server errors are never translated by the API: pages map the response's
 * stable `code` to a catalog key.
 */

import './areas/core';
import type { English } from './catalog/keys';
import type { CatalogValue, PluralForms } from './catalog/types';
import { CATALOGS, registerCatalog } from './registry';
import { formatNumber } from './format';
import { intlLocale, locale, syncHtmlLang, type Locale } from './locale';
import { mountLanguageSwitch } from './languageSwitch';
import { mountThemeSwitch } from '@/modules/themeSwitch';

export { LOCALES, DEFAULT_LOCALE, locale, setLocale, applyLocaleClaim, intlLocale, resolveLocale, parseLocale } from './locale';
export type { Locale } from './locale';
export { dateLocale, formatNumber, formatDay, formatDateTime, formatList, formatRelativeDays } from './format';

/** Keys of plain messages. */
export type MessageKey = { [K in keyof English]: English[K] extends string ? K : never }[keyof English];
/** Keys of messages with `one` and `other` forms. */
export type PluralKey = Exclude<keyof English, MessageKey>;

export type Vars = Readonly<Record<string, string | number>>;

export { registerCatalog };

// The `core` area is loaded here, for every page. Other areas are loaded by the pages that show them (`areas/<name>.ts`),
// in English now and in Spanish only for a Spanish page, as separate lazy chunks: a page carries only its own text.

/**
 * An object whose properties read the catalog when asked, so a table that is exported as a constant still speaks the
 * language that is active at the moment of use (and tests can switch language).
 */
export function lazyMessages<K extends string>(keys: Readonly<Record<K, MessageKey>>): Readonly<Record<K, string>> {
  const out = {} as Record<K, string>;
  for (const name of Object.keys(keys) as K[]) Object.defineProperty(out, name, { enumerable: true, get: () => t(keys[name]) });
  return out;
}

/** Test-only: the raw catalogs (tests/i18n-catalog.test.ts checks parity). */
export const __CATALOGS_FOR_TESTS = CATALOGS;

const HOLE = /\{(\w+)\}/g;

function fill(template: string, vars: Vars | undefined): string {
  if (!vars) return template;
  return template.replace(HOLE, (hole, name: string) => (name in vars ? String(vars[name]) : hole));
}

/** Spanish value, else English, else undefined (a catalog that skipped the compiler). */
function lookup(key: string, forLocale: Locale): CatalogValue | undefined {
  return CATALOGS[forLocale][key] ?? CATALOGS.en[key];
}

export function isMessageKey(key: string): key is MessageKey {
  return typeof CATALOGS.en[key] === 'string';
}

export function t(key: MessageKey, vars?: Vars, forLocale: Locale = locale()): string {
  const value = lookup(key, forLocale);
  // A plural value asked for as a plain message, or a key that does not exist: show the key, loudly visible in review.
  return typeof value === 'string' ? fill(value, vars) : key;
}

const rulesCache = new Map<string, Intl.PluralRules>();

function pluralCategory(n: number, forLocale: Locale): string {
  const tag = intlLocale(forLocale);
  let rules = rulesCache.get(tag);
  if (!rules) {
    rules = new Intl.PluralRules(tag);
    rulesCache.set(tag, rules);
  }
  return rules.select(n);
}

export function plural(key: PluralKey, n: number, vars?: Vars, forLocale: Locale = locale()): string {
  const value = lookup(key, forLocale);
  if (value === undefined || typeof value === 'string') return key;
  const forms = value as PluralForms & Record<string, string | undefined>;
  const form = forms[pluralCategory(n, forLocale)] ?? forms.other;
  return fill(form, { n: formatNumber(n, undefined, intlLocale(forLocale)), ...vars });
}

/**
 * A message whose placeholders are DOM nodes or text, as nodes: for markup such as
 * "Currently in <strong>Kyoto</strong>" without putting HTML in the catalog.
 */
export function tNodes(key: MessageKey, parts: Readonly<Record<string, string | Node>>, forLocale: Locale = locale()): Node[] {
  const value = lookup(key, forLocale);
  const template = typeof value === 'string' ? value : key;
  const nodes: Node[] = [];
  let last = 0;
  for (const match of template.matchAll(HOLE)) {
    const index = match.index ?? 0;
    if (index > last) nodes.push(document.createTextNode(template.slice(last, index)));
    const part = parts[match[1] ?? ''];
    nodes.push(typeof part === 'string' ? document.createTextNode(part) : (part ?? document.createTextNode(match[0])));
    last = index + match[0].length;
  }
  if (last < template.length) nodes.push(document.createTextNode(template.slice(last)));
  return nodes;
}

/** The `data-i18n-vars` of an element: a JSON object of strings and numbers, or nothing when absent or malformed. */
function varsOf(el: HTMLElement): Vars | undefined {
  const raw = el.dataset['i18nVars'];
  if (!raw) return undefined;
  try {
    const parsed: unknown = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? (parsed as Vars) : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Fill the static text of a page from the catalog. English stays in the HTML as the fallback without
 * JavaScript (a test keeps it equal to the catalog):
 *   data-i18n="key"                           the element's text (wrap text next to an icon in a span)
 *   data-i18n-attr="aria-label:key;title:k2"  attributes
 *   data-i18n-vars='{"city":"Tokyo"}'         values for the {placeholders} of either one (data that is not translated)
 * Keys that are not in the catalog are left alone.
 */
export function applyI18n(root: ParentNode = document): void {
  // On a page that is not translated as a whole, <html lang> stays "en": the filled elements say their own language.
  const own = typeof document !== 'undefined' && document.documentElement.lang !== locale() ? locale() : null;
  root.querySelectorAll<HTMLElement>('[data-i18n]').forEach((el) => {
    const key = el.dataset['i18n'] ?? '';
    if (!isMessageKey(key)) return;
    el.textContent = t(key, varsOf(el));
    if (own) el.lang = own;
  });
  root.querySelectorAll<HTMLElement>('[data-i18n-attr]').forEach((el) => {
    for (const pair of (el.dataset['i18nAttr'] ?? '').split(';')) {
      const [attr, key] = pair.split(':').map((s) => s.trim());
      if (attr && key && isMessageKey(key)) el.setAttribute(attr, t(key, varsOf(el)));
    }
  });
}

/** The mark build/i18nFirstPaintPlugin.ts puts on <html> while the static English text of a Spanish page is hidden. */
export const I18N_PENDING_ATTR = 'data-i18n-pending';

/**
 * Show the page's text again once it is in its language (P-02). On a Spanish page the inline script of
 * build/i18nFirstPaintPlugin.ts hides the English of the HTML before the first paint, so the visitor never sees it
 * switch; the page start-up calls this right after writing the translation.
 */
export function revealTranslatedText(doc: Document | undefined = typeof document === 'undefined' ? undefined : document): void {
  doc?.documentElement.removeAttribute(I18N_PENDING_ATTR);
}

/**
 * Page start-up: the static text and, for a page that is translated as a whole, `<html lang>`. A page that is only
 * partly translated passes `{ htmlLang: false }` (its shared chrome, such as the skip link and the footer, still
 * follows the language and carries its own `lang`).
 */
export function initI18n(options: { htmlLang?: boolean } = {}): void {
  if (options.htmlLang !== false) syncHtmlLang();
  applyI18n(document);
  revealTranslatedText();
  mountLanguageSwitch(document);
  mountThemeSwitch(document);
}
