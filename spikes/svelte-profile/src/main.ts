/**
 * Spike Svelte 5, profile page entry (docs/design/svelte5-spike-perfil.md). The same start-up as
 * frontend/src/pages/profile.ts, except that the page card is the Svelte component Profile.svelte.
 */
import { mount } from 'svelte';
import '@/modules/formNormalizationInit';
import '@/i18n/areas/profile';
import { initI18n } from '@/i18n';
import '@/styles/core.css';
import '@/styles/auth-ui.css';
import '@/styles/account.css';
import '@/components/Navbar';
import '@/components/SearchBar';
import { initTheme } from '@/modules/theme';
import { initOfflineBanner } from '@/modules/offlineBanner';
import { watchAuth, showAuthUnavailableState, clearAuthUnavailableState } from '@/auth/authStatusUI';
import { installGlobalErrorHandler } from '@/modules/toast';
import Profile from './Profile.svelte';

function init(): void {
  // Mount first: initI18n then fills the language and theme slots the component rendered.
  const view = mount(Profile, { target: document.getElementById('main-content')! });
  initI18n();
  initTheme();
  initOfflineBanner();
  installGlobalErrorHandler();

  // Bounded auth check. Signed out -> landing; Keycloak unreachable -> retryable error state; late sign-in -> load once.
  let loaded = false;
  watchAuth({
    authenticated: () => {
      clearAuthUnavailableState();
      if (loaded) return;
      loaded = true;
      void view.load();
    },
    anonymous: () => {
      window.location.replace(new URL('index.html', window.location.href).href);
    },
    unavailable: () => {
      if (!loaded) showAuthUnavailableState();
    },
  });
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', init);
} else {
  init();
}
