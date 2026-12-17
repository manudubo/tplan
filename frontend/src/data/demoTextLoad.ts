/**
 * Loads the Spanish of the demo's names and notes (data/demoText.es.ts) when the page is Spanish, like a text area of
 * the catalogs (src/i18n/areas/*.ts): its own lazy chunk, awaited before the page module runs, so the first render
 * already has it. build/i18nFirstPaintPlugin.ts preloads it with the other Spanish chunks.
 */
import { locale } from '@/i18n/locale';
import { registerDemoSpanish } from './demoText';

if (locale() === 'es') registerDemoSpanish((await import('./demoText.es')).DEMO_TEXT_ES);
