/**
 * Load the `palette` text area: English now, Spanish only when the page is Spanish (its own lazy chunk).
 * The palette module (modules/commandPalette) and the top bar's Commands button import it.
 */
import { locale } from '../locale';
import { registerCatalog } from '../registry';
import { en } from '../catalog/en/palette';

registerCatalog('en', en);
if (locale() === 'es') registerCatalog('es', (await import('../catalog/es/palette')).es);
