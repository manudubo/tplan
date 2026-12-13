/**
 * Pure parts of the command palette: matching, ranking and the arrow-key rule. No DOM, no i18n, so they are unit-tested
 * on their own (tests/command-palette-rank.test.ts).
 */

/** What the list shows and what Enter runs. `keywords` are aliases that match but are never shown. */
export interface PaletteCommand {
  id: string;
  label: string;
  keywords?: string;
  /** Short state shown at the end of the row ("Current"): the state is never colour alone. */
  hint?: string;
  run: () => void;
}

/** Lower case, accents removed, runs of space collapsed: "Español" and "espanol" meet. */
export function normalize(text: string): string {
  return text
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * How well one query token fits a command: label start 100, a label word start 80, inside the label 60,
 * a keyword word start 40, inside a keyword 20, otherwise 0 (no match).
 */
function tokenScore(token: string, label: string, keywords: string): number {
  if (label.startsWith(token)) return 100;
  if (label.split(' ').some((w) => w.startsWith(token))) return 80;
  if (label.includes(token)) return 60;
  if (keywords.split(' ').some((w) => w.startsWith(token))) return 40;
  if (keywords.includes(token)) return 20;
  return 0;
}

/** Sum of the token scores, or 0 when any token misses (every word typed must match, in any order). */
export function scoreCommand(command: Pick<PaletteCommand, 'label' | 'keywords'>, query: string): number {
  const tokens = normalize(query).split(' ').filter(Boolean);
  if (tokens.length === 0) return 1;
  const label = normalize(command.label);
  const keywords = normalize(command.keywords ?? '');
  let total = 0;
  for (const token of tokens) {
    const s = tokenScore(token, label, keywords);
    if (s === 0) return 0;
    total += s;
  }
  return total;
}

/**
 * The commands that match, best first; equal scores keep the order they were declared in (a stable, predictable list).
 * An empty query returns everything in declared order.
 */
export function rankCommands<T extends Pick<PaletteCommand, 'label' | 'keywords'>>(commands: readonly T[], query: string): T[] {
  return commands
    .map((command, order) => ({ command, order, score: scoreCommand(command, query) }))
    .filter((r) => r.score > 0)
    .sort((a, b) => b.score - a.score || a.order - b.order)
    .map((r) => r.command);
}

/**
 * Index the highlighted row moves to for a key, or null when the key is not a list key. Down and Up wrap around (the
 * ARIA combobox pattern); Home and End stay with the text field's caret. Nothing is highlighted when the list is empty.
 */
export function nextActiveIndex(current: number, count: number, key: string): number | null {
  if (key !== 'ArrowDown' && key !== 'ArrowUp') return null;
  if (count <= 0) return -1;
  if (key === 'ArrowDown') return current < 0 || current >= count - 1 ? 0 : current + 1;
  return current <= 0 ? count - 1 : current - 1;
}
