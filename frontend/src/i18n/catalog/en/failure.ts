import type { CatalogValue } from '../types';

/**
 * English, area `failure`: the one text of each kind of failure (modules/failure.ts): no connection, server
 * problem, rate limit and expired session. Every screen that cannot do what was asked shows these words, so the
 * same trouble reads the same on the dashboard, the create-trip form, the news and events cards and the trip page.
 * Keys are flat, `area.element.detail`. Add a key here first, then its Spanish in `../es/failure.ts`.
 */
export const en = {
  'failure.network': "Couldn't reach the server. Check your connection and try again.",
  'failure.server': 'The server had a problem. Try again in a moment.',
  'failure.upstream': "The outside service we ask for this isn't answering right now. Everything else works. Try again in a moment.",
  'failure.rate': {
    one: 'Too many requests. Wait {n} second and try again.',
    other: 'Too many requests. Wait {n} seconds and try again.',
  },
  'failure.rateUntil': {
    one: 'Too many requests. You can try again in {n} minute ({time}).',
    other: 'Too many requests. You can try again in {n} minutes ({time}).',
  },
  'failure.rateNoWait': 'Too many requests. Wait a moment and try again.',
  'failure.session': 'Your session ended. Sign in to continue.',
  'failure.retryIn': 'Try again in {n} s',
  'failure.retryInMin': 'Try again in {n} min',
  'failure.kept': 'What you typed is kept.',
} as const satisfies Record<string, CatalogValue>;
