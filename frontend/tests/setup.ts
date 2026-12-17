import { beforeEach } from 'vitest';
import { registerCatalog } from '@/i18n';
import { es as es_core } from '@/i18n/catalog/es/core';
import { es as es_trips } from '@/i18n/catalog/es/trips';
import { es as es_dashboard } from '@/i18n/catalog/es/dashboard';
import { es as es_profile } from '@/i18n/catalog/es/profile';
import { es as es_deleted } from '@/i18n/catalog/es/deleted';
import { es as es_trip } from '@/i18n/catalog/es/trip';
import { es as es_map } from '@/i18n/catalog/es/mapText';
import { es as es_editor } from '@/i18n/catalog/es/editor';
import { es as es_site } from '@/i18n/catalog/es/site';
import { es as es_privacy } from '@/i18n/catalog/es/privacy';
import { es as es_ai } from '@/i18n/catalog/es/ai';
import { es as es_collab } from '@/i18n/catalog/es/collab';
import { es as es_sheet } from '@/i18n/catalog/es/sheet';
import { es as es_inapp } from '@/i18n/catalog/es/inapp';
import { es as es_failure } from '@/i18n/catalog/es/failure';
import { es as es_quick } from '@/i18n/catalog/es/quick';
import { es as es_savedTrip } from '@/i18n/catalog/es/savedTrip';
import { es as es_queue } from '@/i18n/catalog/es/queue';
import { es as es_addplace } from '@/i18n/catalog/es/addplace';
import { es as es_tripDocs } from '@/i18n/catalog/es/tripDocs';
import { es as es_hints } from '@/i18n/catalog/es/hints';
import { es as es_palette } from '@/i18n/catalog/es/palette';
import '@/i18n/areas/core';
import '@/i18n/areas/trips';
import '@/i18n/areas/dashboard';
import '@/i18n/areas/profile';
import '@/i18n/areas/deleted';
import '@/i18n/areas/privacy';
import '@/i18n/areas/trip';
import '@/i18n/areas/mapText';
import '@/i18n/areas/editor';
import '@/i18n/areas/site';
import '@/i18n/areas/ai';
import '@/i18n/areas/collab';
import '@/i18n/areas/sheet';
import '@/i18n/areas/inapp';
import '@/i18n/areas/failure';
import '@/i18n/areas/quick';
import '@/i18n/areas/savedTrip';
import '@/i18n/areas/queue';
import '@/i18n/areas/addplace';
import '@/i18n/areas/tripDocs';
import '@/i18n/areas/hints';
import '@/i18n/areas/palette';
import { __resetLocaleForTests } from '@/i18n/locale';
import { registerDemoSpanish } from '@/data/demoText';
import { DEMO_TEXT_ES } from '@/data/demoText.es';

// Production loads, per page, only the text areas the page shows, and Spanish only for a Spanish page. Tests switch language
// at will and use every page's code, so every area (English by the imports above, Spanish here) is registered up front.
registerCatalog('es', es_core);
registerCatalog('es', es_trips);
registerCatalog('es', es_dashboard);
registerCatalog('es', es_profile);
registerCatalog('es', es_deleted);
registerCatalog('es', es_privacy);
registerCatalog('es', es_trip);
registerCatalog('es', es_map);
registerCatalog('es', es_editor);
registerCatalog('es', es_site);
registerCatalog('es', es_ai);
registerCatalog('es', es_collab);
registerCatalog('es', es_sheet);
registerCatalog('es', es_inapp);
registerCatalog('es', es_failure);
registerCatalog('es', es_quick);
registerCatalog('es', es_savedTrip);
registerCatalog('es', es_queue);
registerCatalog('es', es_addplace);
registerCatalog('es', es_tripDocs);
registerCatalog('es', es_hints);
registerCatalog('es', es_palette);
// The Spanish of the demo's place names and notes (P-01), a lazy chunk in production like the areas above.
registerDemoSpanish(DEMO_TEXT_ES);


// The language is deterministic in tests: English (jsdom's navigator is en-US) unless a test sets another.
beforeEach(() => {
  __resetLocaleForTests();
});

if (typeof PromiseRejectionEvent === 'undefined') {
  (globalThis as Record<string, unknown>).PromiseRejectionEvent = class PromiseRejectionEvent extends Event {
    readonly promise: Promise<unknown>;
    readonly reason: unknown;
    constructor(type: string, init: { promise: Promise<unknown>; reason: unknown; cancelable?: boolean }) {
      super(type, { cancelable: init.cancelable ?? false });
      this.promise = init.promise;
      this.reason = init.reason;
    }
  };
}

// Files that touch no DOM run in node (`// @vitest-environment node`, audit 2026-12-12 QA-10): no window there. Node has its
// own navigator, whose language follows the machine; pin it to jsdom's so a test resolves the same language on any host.
if (typeof window === 'undefined') {
  if (typeof navigator !== 'undefined') {
    Object.defineProperty(navigator, 'language', { configurable: true, value: 'en-US' });
    Object.defineProperty(navigator, 'languages', { configurable: true, value: ['en-US', 'en'] });
  }
} else Object.defineProperty(window, 'matchMedia', {
  writable: true,
  value: (query: string) => ({
    matches: false,
    media: query,
    onchange: null,
    addListener: () => {},
    removeListener: () => {},
    addEventListener: () => {},
    removeEventListener: () => {},
    dispatchEvent: () => false,
  }),
});
