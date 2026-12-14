/**
 * The scanner behind tests/i18n-ratchet.test.ts: counts user-visible text that is still hard-coded, so a
 * migrated file cannot regress and an unmigrated one cannot grow (docs/design/I18N-APP.md, section 5).
 *
 * TypeScript (uses the compiler API, already installed): a string or template literal that reads like
 * prose and sits in a text position counts once. Text positions:
 *   - the right side of `x.textContent|innerText|title|placeholder|ariaLabel|alt|label = ...` (and innerHTML);
 *   - arguments of setText(el, X), showToast(X), confirm|alert|prompt(X), createElement(tag, cls, X),
 *     createTextNode(X), insertAdjacentHTML(where, X) and setAttribute('aria-label'|'title'|'placeholder'|'alt', X);
 *   - object properties named text, label, title, placeholder, message, description, heading, hint, detail, ariaLabel;
 *   - any literal that holds markup (`<tag ...>`): its text nodes and its aria-label/title/placeholder/alt values;
 *   - any other sentence of three or more words (validation messages, returned or stored text), except where it
 *     is plainly not shown: console calls, `throw`, `new Error(...)`, imports, comparisons, selectors, listeners.
 * Conditional branches, `+`, `||`, `??`, parentheses and template spans are followed to the literals inside.
 * It is a heuristic: it finds what a reviewer would flag, not every conceivable string.
 *
 * HTML pages: every text node with letters, and every aria-label/placeholder/title/alt/meta description value,
 * that is not covered by `data-i18n` (an ancestor) or `data-i18n-attr` (the same element).
 */

import ts from 'typescript';

const TEXT_ASSIGN = new Set(['textContent', 'innerText', 'title', 'placeholder', 'ariaLabel', 'alt', 'label', 'innerHTML']);
const TEXT_PROPS = new Set(['text', 'label', 'title', 'placeholder', 'message', 'description', 'heading', 'hint', 'detail', 'ariaLabel', 'aria-label']);
const TEXT_ATTRS = new Set(['aria-label', 'title', 'placeholder', 'alt']);
/** callee name -> index of the text argument */
const TEXT_CALLS: Record<string, number> = {
  setText: 1,
  showToast: 0,
  confirm: 0,
  alert: 0,
  prompt: 0,
  createElement: 2,
  createTextNode: 0,
  insertAdjacentHTML: 1,
};

const HOLE = '\u0001';

/** A CSS value, a class list or a url: text that is code, not words. */
function isCodeLike(clean: string): boolean {
  if (/\.(json|html|css|js|svg|png|txt)$/.test(clean)) return true; // a file name
  if (/^\/[\w-]+\//.test(clean)) return true; // an API path such as /trips/${}/days
  if (/^[a-z-]+\(/.test(clean)) return true; // hsl(...), url(...), linear-gradient(...)
  const words = clean.split(' ');
  if (words.some((w) => w.includes('_'))) return true; // snake_case keys such as trip_weather_v1_...
  // "btn btn-secondary": every word is a lowercase kebab token and one has a hyphen
  return words.length > 1 && words.every((w) => /^[a-z][a-z0-9]*([-_][a-z0-9]+)*$/.test(w)) && words.some((w) => /[-_]/.test(w));
}

/** Two or more letters, and either several words or a capitalised word: a label or a sentence, not a token. */
export function readsLikeProse(text: string): boolean {
  const clean = text.split(HOLE).join(' ').replace(/\s+/g, ' ').trim();
  if (!clean) return false;
  const letters = clean.match(/\p{L}/gu)?.length ?? 0;
  if (letters < 2) return false;
  if (/^[\w./:#?&=%-]+$/.test(clean) && !/^[A-Z]/.test(clean)) return false; // id, class, path, url, key
  if (/^https?:\/\//.test(clean) || /\.(html|css|js|json|svg|png)\b/.test(clean)) return false;
  if (isCodeLike(clean)) return false;
  return /\s/.test(clean) || /^\p{Lu}/u.test(clean);
}

/** Text of a literal with every `${...}` replaced by a hole marker. Null when `node` is not a text literal. */
function literalText(node: ts.Node): string | null {
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return node.text;
  if (ts.isTemplateExpression(node)) {
    return node.head.text + node.templateSpans.map((s) => HOLE + s.literal.text).join('');
  }
  return null;
}

/** The literals an expression can evaluate to, following the usual combinators. */
function literalsOf(node: ts.Node, out: ts.Node[] = []): ts.Node[] {
  if (ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isNonNullExpression(node) || ts.isSatisfiesExpression(node)) {
    return literalsOf(node.expression, out);
  }
  if (ts.isConditionalExpression(node)) {
    literalsOf(node.whenTrue, out);
    return literalsOf(node.whenFalse, out);
  }
  if (ts.isBinaryExpression(node)) {
    const op = node.operatorToken.kind;
    if (op === ts.SyntaxKind.PlusToken || op === ts.SyntaxKind.BarBarToken || op === ts.SyntaxKind.QuestionQuestionToken) {
      literalsOf(node.left, out);
      return literalsOf(node.right, out);
    }
    return out;
  }
  if (literalText(node) !== null) out.push(node);
  return out;
}

const NOT_SHOWN_CALLS = new Set([
  'log', 'warn', 'error', 'info', 'debug', 'querySelector', 'querySelectorAll', 'addEventListener', 'removeEventListener',
  'getAttribute', 'hasAttribute', 'removeAttribute', 'matches', 'closest', 'getElementById', 'contains', 'add', 'remove', 'toggle',
  'test', 'exec', 'match', 'includes', 'startsWith', 'endsWith', 'getItem', 'setItem', 'removeItem', 'reportClientError', 'fetch',
]);

/** True when the literal sits where its text is a code-level value, not something the person reads. */
function inHiddenContext(node: ts.Node): boolean {
  for (let p: ts.Node | undefined = node.parent; p && !ts.isStatement(p) && !ts.isFunctionLike(p); p = p.parent) {
    if (ts.isThrowStatement(p) || ts.isCaseClause(p) || ts.isImportDeclaration(p)) return true;
    if (ts.isNewExpression(p) && /Error$/.test(p.expression.getText())) return true;
    if (ts.isBinaryExpression(p)) {
      const op = p.operatorToken.kind;
      if (op === ts.SyntaxKind.EqualsEqualsEqualsToken || op === ts.SyntaxKind.ExclamationEqualsEqualsToken
        || op === ts.SyntaxKind.EqualsEqualsToken || op === ts.SyntaxKind.ExclamationEqualsToken || op === ts.SyntaxKind.InKeyword) return true;
    }
    if (ts.isCallExpression(p)) {
      const name = calleeName(p);
      if (name && NOT_SHOWN_CALLS.has(name)) return true;
    }
  }
  return false;
}

/** A sentence (three or more words, no code punctuation) outside the hidden contexts. */
function isMessageLiteral(node: ts.Node, text: string): boolean {
  const clean = text.split(HOLE).join(' ').replace(/\s+/g, ' ').trim();
  if (isCodeLike(clean) || clean.split(' ').length < 3 || !/\p{Ll}{3}/u.test(clean) || /[{};[\]<>=]|^[.#]/.test(clean)) return false;
  return !inHiddenContext(node);
}

const looksLikeMarkup = (text: string): boolean => /<[a-zA-Z][^>]*>/.test(text);

/** The prose text nodes and text attribute values in a markup string (holes marked). */
export function markupTexts(source: string): string[] {
  const markup = source.replace(/<(style|script)\b[\s\S]*?<\/\1>/gi, '');
  const found: string[] = [];
  for (const attr of markup.matchAll(/\b(aria-label|title|placeholder|alt)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)) {
    const value = attr[2] ?? attr[3] ?? '';
    if (readsLikeProse(value)) found.push(value);
  }
  for (const seg of markup.replace(/<[^>]*>/g, '\n').split('\n')) {
    if (readsLikeProse(seg)) found.push(seg.trim());
  }
  return found;
}

function calleeName(call: ts.CallExpression): string | null {
  const e = call.expression;
  if (ts.isIdentifier(e)) return e.text;
  if (ts.isPropertyAccessExpression(e)) return e.name.text;
  return null;
}

function propertyName(name: ts.PropertyName): string | null {
  if (ts.isIdentifier(name) || ts.isStringLiteral(name)) return name.text;
  return null;
}

/** Hard-coded user-visible literals in one TypeScript source, with their line numbers. */
export function findTsLiterals(source: string, fileName = 'file.ts'): Array<{ line: number; text: string }> {
  const file = ts.createSourceFile(fileName, source, ts.ScriptTarget.ES2022, true, ts.ScriptKind.TS);
  const counted = new Set<ts.Node>();
  const found: Array<{ line: number; text: string }> = [];

  const countNode = (node: ts.Node, asText: boolean): void => {
    if (counted.has(node)) return;
    const text = literalText(node);
    if (text === null) return;
    const texts = looksLikeMarkup(text)
      ? markupTexts(text)
      : asText ? (readsLikeProse(text) ? [text] : []) : isMessageLiteral(node, text) ? [text] : [];
    if (texts.length > 0) {
      counted.add(node);
      const line = file.getLineAndCharacterOfPosition(node.getStart()).line + 1;
      for (const found1 of texts) found.push({ line, text: found1.split(HOLE).join('${}') });
    }
  };
  const countExpression = (expr: ts.Node | undefined): void => {
    if (expr) literalsOf(expr).forEach((lit) => countNode(lit, true));
  };

  const visit = (node: ts.Node): void => {
    if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken && ts.isPropertyAccessExpression(node.left)) {
      if (TEXT_ASSIGN.has(node.left.name.text)) countExpression(node.right);
    } else if (ts.isCallExpression(node)) {
      const name = calleeName(node);
      if (name === 'setAttribute' && node.arguments.length >= 2) {
        const attr = node.arguments[0];
        if (attr && ts.isStringLiteral(attr) && TEXT_ATTRS.has(attr.text)) countExpression(node.arguments[1]);
      } else if (name && name in TEXT_CALLS) {
        countExpression(node.arguments[TEXT_CALLS[name]!]);
      }
    } else if (ts.isPropertyAssignment(node)) {
      const name = propertyName(node.name);
      if (name && TEXT_PROPS.has(name)) countExpression(node.initializer);
    } else if (!ts.isImportDeclaration(node)) {
      countNode(node, false); // markup held in any other literal
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  return found;
}

export function countTsLiterals(source: string, fileName = 'file.ts'): number {
  return findTsLiterals(source, fileName).length;
}

const VOID = new Set(['area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'param', 'source', 'track', 'wbr']);

/** Hard-coded user-visible text in an HTML page that no `data-i18n` covers. */
export function findHtmlText(html: string): string[] {
  const body = html.replace(/<!--[\s\S]*?-->/g, '').replace(/<![^>]*>/g, '').replace(/<(script|style)\b[\s\S]*?<\/\1>/gi, '');
  const stack: Array<{ tag: string; covered: boolean }> = [];
  const found: string[] = [];
  const token = /<(\/?)([a-zA-Z][\w-]*)([^>]*)>|([^<]+)/g;
  for (const m of body.matchAll(token)) {
    if (m[4] !== undefined) {
      if (readsLikeProse(m[4]) && !stack.some((s) => s.covered)) found.push(m[4].trim());
      continue;
    }
    const closing = m[1] === '/';
    const tag = (m[2] ?? '').toLowerCase();
    const attrs = m[3] ?? '';
    if (closing) {
      const at = stack.map((s) => s.tag).lastIndexOf(tag);
      if (at >= 0) stack.length = at;
      continue;
    }
    // data-demo-range / data-demo-card: the demo's date lines, written by modules/demoTripDates.ts from the itinerary in
    // the page's language (UX-13); the HTML text is only the English no-script fallback, like a data-i18n element's.
    const covered = /\bdata-i18n\s*=|\bdata-demo-(?:range|card)\s*=/.test(attrs);
    const attrKeys = /\bdata-i18n-attr\s*=\s*"([^"]*)"/.exec(attrs)?.[1] ?? '';
    const coveredAttrs = new Set(attrKeys.split(';').map((p) => p.split(':')[0]?.trim() ?? ''));
    const shown = ['aria-label', 'placeholder', 'title', 'alt'];
    for (const attr of shown) {
      const value = new RegExp(`\\b${attr}\\s*=\\s*"([^"]*)"`).exec(attrs)?.[1];
      if (value !== undefined && readsLikeProse(value) && !coveredAttrs.has(attr)) found.push(value);
    }
    if (tag === 'meta' && /\bname\s*=\s*"description"/.test(attrs)) {
      const value = /\bcontent\s*=\s*"([^"]*)"/.exec(attrs)?.[1];
      if (value !== undefined && readsLikeProse(value) && !coveredAttrs.has('content')) found.push(value);
    }
    if (!VOID.has(tag) && !attrs.trim().endsWith('/')) stack.push({ tag, covered });
  }
  return found;
}

export function countHtmlText(html: string): number {
  return findHtmlText(html).length;
}
