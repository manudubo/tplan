/**
 * Load the `mapcanvas` text area: English now, Spanish only when the page is Spanish (its own lazy chunk).
 * pages/trip-edit/ui/mapCanvas.ts imports it; the editor gets these texts only when VITE_FEATURE_MAP_CANVAS is on.
 */
import { locale } from '../locale';
import { registerCatalog } from '../registry';
import { en } from '../catalog/en/mapcanvas';

registerCatalog('en', en);
if (locale() === 'es') registerCatalog('es', (await import('../catalog/es/mapcanvas')).es);
