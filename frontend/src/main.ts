import '@/modules/formNormalizationInit';
/**
 * Japan Itinerary 2026 - Main Entry Point
 * 
 * Features:
 * - Interactive maps with Leaflet
 * - Global search across all activities and locations
 * - Weather, news, and events widgets
 * - Light/dark theme support
 * - PWA with offline support
 * - Fully accessible (WCAG 2.1)
 */

// Import styles
import '@/i18n/areas/mapText';
import '@/i18n/areas/site';
import { initI18n } from '@/i18n';
import { applyDemoTripName } from '@/modules/demoLabels';
import { applyDemoDates, applyDemoPageTitle, applyDemoTripWhen } from '@/modules/demoTripDates';
import { loadMapWithRetry } from '@/modules/mapLoadError';
import './styles/core.css';

// Import components
import './components/Navbar';
import './components/SearchBar';

// Import modules
import { ITINERARY } from '@/data/itinerary';
import { initTheme } from '@/modules/theme';
import { initOfflineBanner } from '@/modules/offlineBanner';
import { initCountdown } from '@/modules/countdown';
import { initWidgets } from '@/modules/widgets';
import { applyCityDeepLink, renderCityShell } from '@/modules/cityPage';
import { centerNavOnActive } from '@/modules/nav';
import { observeOverviewMap } from '@/modules/overviewLazy';
import { installClientErrorReporter } from '@/modules/clientErrors';

// ============================================
// Application Initialization
// ============================================

/**
 * Initialize the application
 */
// Leaflet-backed map code, loaded lazily so the landing hero never waits for it.
let mapModule: typeof import('@/modules/map') | null = null;

function init(): void {
  // The landing's demo trip name ("Japan 2026") takes its year from the itinerary, in the page's language (DS-13).
  applyDemoTripName();
  // The city pages' date line and the landing's city cards, from the itinerary in the page's language (UX-13).
  applyDemoDates();
  // Initialize theme first for smooth loading
  initI18n();
  applyDemoPageTitle();
  initTheme();
  initOfflineBanner();
  
  // Initialize countdown on index page: to the demo itinerary's first day, or, once it has come, a line saying when the
  // trip ran (UX-13).
  initCountdown(applyDemoTripWhen());
  
  // Center navigation on active item
  requestAnimationFrame(() => {
    setTimeout(centerNavOnActive, 100);
  });

  // Report uncaught errors to the backend (CLIENTERR-01): capped, deduplicated, opt-out friendly.
  installClientErrorReporter();

  // Register PWA Service Worker
  registerServiceWorker();
  schedulePrintStyles();

  // Setup event listeners
  // Leaflet is loaded on demand (see initializeMap): only retheme once it is there.
  window.addEventListener('theme-changed', () => mapModule?.updateMapTheme());

  // Initialize map based on current page
  initializeMap();
  
  // Log initialization complete
  if (import.meta.env.DEV) {
    console.log('Japan Itinerary 2026 initialized');
  }
}

/**
 * The print sheet is only needed on paper, so it stays out of the stylesheet that blocks the first paint: it is
 * fetched once the page is idle (or the moment a print is requested) and applies through its own `@media print`.
 */
function loadPrintStyles(): void {
  void import('./styles/print.css');
}

function schedulePrintStyles(): void {
  window.addEventListener('beforeprint', loadPrintStyles, { once: true });
  if (typeof window.requestIdleCallback === 'function') window.requestIdleCallback(loadPrintStyles, { timeout: 4000 });
  else window.setTimeout(loadPrintStyles, 2000);
}

/**
 * Register Service Worker for PWA functionality
 */
function registerServiceWorker(): void {
  if (!('serviceWorker' in navigator)) return;

  // Only register in production
  if (import.meta.env.PROD) {
    navigator.serviceWorker.register('./sw.js')
      .then(registration => {
        if (import.meta.env.DEV) {
          console.log('SW registered:', registration.scope);
        }
      })
      .catch(err => {
        console.warn('Service Worker registration failed:', err.message);
      });
  }
}

/**
 * Initialize the appropriate map for the current page
 */
function initializeMap(): void {
  const mapEl = document.getElementById('map');
  if (!mapEl) return;

  const page = mapEl.dataset.city;
  
  if (page === 'overview') {
    // Landing demo: below the fold, so it must not compete with the hero (LCP).
    observeOverviewMap(mapEl, () => {
      void loadMapWithRetry(mapEl, () => import('@/modules/overviewMap'), (m) =>
        m.initOverviewMap(mapEl, document.getElementById('overview-cities')),
      );
    });
    return;
  }
  
  if (page && page in ITINERARY) {
    // The activity list and day buttons first (no Leaflet needed): the widgets below it then sit off screen
    // instead of under an empty legend, and nothing moves when the map chunk arrives.
    const shell = renderCityShell(page);
    if (shell) applyCityDeepLink(shell);
    initWidgets(page);
    void loadMapWithRetry(mapEl, () => import('@/modules/map'), (m) => {
      mapModule = m;
      m.initCityMap(page);
    });
  }
}

// ============================================
// Bootstrap
// ============================================

// Initialize when DOM is ready
if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', init);
} else {
  init();
}

// Export for testing
export { init, registerServiceWorker, initializeMap };
