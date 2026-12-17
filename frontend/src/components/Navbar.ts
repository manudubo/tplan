import { toggleTheme, getTheme } from '@/modules/theme';
import { locale, t } from '@/i18n';
import { escapeHtml } from '@/modules/utils';
import { initKeycloakForNav, isAuthenticated, getUserInfo, login, logout, HOME_HREF, onAuthStatusChange } from '@/auth/keycloak';
import { registrationEnabled, wireSignUpButton } from '@/auth/registration';
import { showSignUpNotice } from '@/auth/authStatusUI';
import { confirmSignOut } from '@/auth/signOutGuard';
import './BottomNav';

export interface NavDestination {
  id: string | number;
  label: string; // city_name
  tripId: string | number;
  index?: number;
}

/** URL of the TPlan logo (public/brand/tplan-logo.svg, one colour, viewBox 1657x638). It is a file, not inline markup, so its
 *  ~5 KB stay out of every page's JavaScript (bundle budget); the service worker precaches it. */
export const BRAND_LOGO_URL = `${import.meta.env.BASE_URL}brand/tplan-logo.svg`;

/** The logo as a box painted with the text colour through a CSS mask: it follows light/dark and the accent and stays
 *  vector-crisp. Decorative: the link (aria-label) or the visually hidden `.brand-name` carries the accessible name. */
export const BRAND_LOGO = '<span class="brand-logo" aria-hidden="true"></span>';

const MY_TRIPS_ICON = '<svg class="nav-link-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 7h18v13H3z"/><path d="M9 7V4h6v3"/><path d="M3 13h18"/></svg>';

/** One <bottom-nav> per page, added by the first top bar so every page that has the bar gets it. */
function mountBottomNav(): void {
  if (!document.querySelector('bottom-nav')) document.body.append(document.createElement('bottom-nav'));
}

class TravelNav extends HTMLElement {
  private shadow: ShadowRoot;
  private destinations: NavDestination[] = [];
  private offAuth: (() => void) | null = null;

  constructor() {
    super();
    this.shadow = this.attachShadow({ mode: 'open' });
  }

  connectedCallback(): void {
    // Parse destinations from attribute if provided
    const attr = this.getAttribute('destinations');
    if (attr) {
      try {
        this.destinations = JSON.parse(attr) as NavDestination[];
      } catch {
        this.destinations = [];
      }
    }

    this.lang = locale(); // pages that are not translated as a whole keep lang="en" on <html>
    this.render();
    this.setupEventListeners();
    mountBottomNav();

    // Silently check auth state and update nav auth UI; also on late answers / retries.
    this.offAuth?.();
    this.offAuth = onAuthStatusChange(() => this.updateAuthUI());
    // Anonymous public pages skip the silent check (keycloak.ts: canSkipSessionCheck); Sign in starts it.
    initKeycloakForNav()
      .then(() => {
        this.updateAuthUI();
      })
      .catch(() => {
        this.updateAuthUI();
      });
  }

  disconnectedCallback(): void {
    this.offAuth?.();
    this.offAuth = null;
  }

  /**
   * Set the destination list dynamically (called after trip loads).
   */
  public setDestinations(destinations: NavDestination[]): void {
    this.destinations = destinations;
    this.render();
    this.setupEventListeners();
    // Re-run auth UI update after re-render
    this.updateAuthUI();
  }

  private updateAuthUI(): void {
    const authed = isAuthenticated();
    const loginBtn = this.shadow.querySelector<HTMLButtonElement>('.nav-auth-login');
    const signupBtn = this.shadow.querySelector<HTMLButtonElement>('.nav-auth-signup');
    const logoutBtn = this.shadow.querySelector<HTMLButtonElement>('.nav-auth-logout');
    const userLabel = this.shadow.querySelector<HTMLAnchorElement>('.nav-auth-user');

    if (loginBtn) {
      loginBtn.hidden = authed;
    }
    if (signupBtn) {
      // The landing hero owns Sign up (one primary action; nothing repeated between header and page).
      signupBtn.hidden = authed || !registrationEnabled() || this.getCurrentPage() === 'index';
    }
    if (logoutBtn) {
      logoutBtn.hidden = !authed;
    }
    if (userLabel) {
      if (authed) {
        const info = getUserInfo();
        const name = info?.name?.split(' ')[0] ?? info?.preferredUsername ?? '';
        userLabel.textContent = name;
        userLabel.title = name;
        userLabel.href = new URL('profile.html', window.location.href).href;
        userLabel.hidden = !name;
      } else {
        userLabel.hidden = true;
      }
    }
  }

  /**
   * Public method — call this after a login event to refresh the auth UI
   * without re-rendering the whole navbar.
   */
  public refreshAuthUI(): void {
    this.updateAuthUI();
  }

  private render(): void {
    const currentPage = this.getCurrentPage();
    const theme = getTheme();

    this.shadow.innerHTML = `
      <style>
        :host {
          display: block;
        }

        /* The page's reset does not reach a shadow root: without this the 44px touch minimums
           below were content boxes (44px plus padding and border) and overflowed the 56px row. */
        *, *::before, *::after {
          box-sizing: border-box;
        }

        nav {
          background: var(--jp-surface);
          border-bottom: 1px solid var(--jp-border);
          /* Full-bleed bar: the host (travel-nav) is a direct child of body and is made sticky by core.css where
             the bottom bar is not shown. */
          position: relative;
          /* Above Leaflet's panes (400) and controls (1000): the open search results hang below the
             bar over the map. Below dialogs (--jp-z-overlay) and toasts. */
          z-index: var(--jp-z-nav);
        }

        /* One row at every width: brand, My Trips, search (the slotted search-bar element), account, theme.
           Positioned so the search field can overlay the whole row when it opens on a phone. */
        .nav-inner {
          position: relative;
          max-width: var(--jp-page-w, 1200px);
          margin: 0 auto;
          padding: 0 var(--jp-gutter, 16px);
          display: flex;
          align-items: center;
          gap: 8px;
          height: 56px;
        }

        a:focus-visible,
        button:focus-visible {
          outline: var(--jp-focus-ring);
          outline-offset: -2px;
        }

        .nav-brand {
          font-weight: 600;
          font-size: 15px;
          color: var(--jp-text);
          text-decoration: none;
          display: flex;
          align-items: center;
          gap: 8px;
          flex-shrink: 0;
          min-height: var(--jp-control-h);
          padding: 0 12px;
          transition: color var(--jp-dur-feedback) var(--jp-ease);
        }

        .nav-brand:hover {
          color: var(--jp-accent-text);
        }

        /* Brand lockup: the TPlan logo (a one-colour SVG file used as a mask over the text colour) at a fixed height, so
           the wordmark reads at the top bar height without distortion (viewBox 1657x638, about 2.6:1). The box keeps its
           size while the file loads (no layout shift). The name is visually hidden text. */
        .brand-logo {
          display: block;
          height: 30px;
          aspect-ratio: 1657 / 638;
          flex-shrink: 0;
          background-color: var(--jp-text);
          -webkit-mask: url("${BRAND_LOGO_URL}") center / contain no-repeat;
          mask: url("${BRAND_LOGO_URL}") center / contain no-repeat;
        }

        .nav-brand:hover .brand-logo {
          background-color: var(--jp-accent-text);
        }

        .nav-brand,
        .nav-brand-text { position: relative; }

        .brand-name {
          position: absolute;
          width: 1px;
          height: 1px;
          margin: -1px;
          padding: 0;
          overflow: hidden;
          clip: rect(0, 0, 0, 0);
          white-space: nowrap;
          border: 0;
        }

        /* Phones only (media block below): the lockup as plain content, not a control (the bottom bar has Home). */
        .nav-brand-text {
          display: none;
        }

        .top-nav {
          list-style: none;
          margin: 0;
          display: flex;
          gap: 4px;
          overflow-x: auto;
          scrollbar-width: thin;
          scrollbar-color: var(--jp-text-tertiary) transparent;
          padding: 4px;
          flex: 1;
          min-width: 0;
        }

        .top-nav li {
          display: flex;
          flex-shrink: 0;
        }

        /* The control criterion (docs/practices/controls.md): every control of the bar is var(--jp-control-h) tall and sits on
           the row's centre line. Links, the account name and Sign out are quiet text controls: no box at rest, a tone
           change and an underline on hover, a heavier tone and a permanent underline for the current page (state is
           never colour alone). Icon buttons are squares of the same height. Only Sign up is filled; Sign in is the one
           outlined style. */
        .nav-link,
        .nav-auth-user,
        .nav-auth-btn,
        .theme-toggle {
          box-sizing: border-box;
          display: inline-flex;
          align-items: center;
          justify-content: center;
          gap: 6px;
          height: var(--jp-control-h);
          min-height: var(--jp-control-h);
          padding: 0 12px;
          border: 1px solid transparent;
          background: transparent;
          font-family: inherit;
          font-size: var(--jp-text-sm);
          font-weight: 500;
          line-height: 1;
          color: var(--jp-text-secondary);
          text-decoration: none;
          white-space: nowrap;
          flex-shrink: 0;
          cursor: pointer;
          transition: color var(--jp-dur-feedback) var(--jp-ease), background-color var(--jp-dur-feedback) var(--jp-ease), border-color var(--jp-dur-feedback) var(--jp-ease);
        }

        .nav-link:hover,
        .nav-auth-user:hover,
        .nav-auth-logout:hover,
        .theme-toggle:hover {
          color: var(--jp-text);
          text-decoration: underline;
          text-underline-offset: 6px;
        }

        .nav-link.is-active {
          color: var(--jp-accent-text);
          text-decoration: underline;
          text-decoration-thickness: 2px;
          text-underline-offset: 6px;
        }

        /* My Trips: the icon takes the label's place on phones (the label stays for screen readers). */
        .nav-link-icon {
          display: none;
          width: 18px;
          height: 18px;
          flex-shrink: 0;
        }

        .nav-auth {
          display: flex;
          align-items: center;
          gap: 6px;
          /* May shrink (the identity label truncates) so Sign out and the theme button never
             get pushed past the viewport edge by a long e-mail address. */
          flex: 0 1 auto;
          min-width: 0;
        }

        .nav-auth-user[hidden],
        .nav-auth-login[hidden],
        .nav-auth-signup[hidden],
        .nav-auth-logout[hidden] {
          display: none !important;
        }

        .nav-auth-user {
          /* Long names / e-mail addresses: one line, ellipsis. The full text stays in the DOM
             (screen readers read it) and in the title tooltip. */
          display: inline-block;
          line-height: calc(var(--jp-control-h) - 2px);
          min-width: 0;
          max-width: 18ch;
          overflow: hidden;
          text-overflow: ellipsis;
        }

        .nav-auth-primary {
          background: var(--jp-accent-solid);
          color: var(--jp-on-accent);
          border-color: var(--jp-accent-solid);
        }

        .nav-auth-primary:hover {
          background: var(--jp-accent-solid-hover);
          border-color: var(--jp-accent-solid-hover);
          color: var(--jp-on-accent);
          text-decoration: none;
        }

        .nav-auth-outline {
          color: var(--jp-text);
          border-color: var(--jp-border-strong);
        }

        .nav-auth-outline:hover {
          border-color: var(--jp-text-secondary);
        }

        /* Icon button: a square of the control height, no label on screen (the aria-label names it). */
        .theme-toggle {
          width: var(--jp-control-h);
          padding: 0;
        }

        .theme-toggle:hover {
          text-decoration: none;
          background: var(--jp-border);
        }

        .theme-toggle svg {
          width: 18px;
          height: 18px;
        }

        .sr-label {
          position: absolute;
          width: 1px;
          height: 1px;
          overflow: hidden;
          clip: rect(0, 0, 0, 0);
          white-space: nowrap;
        }

        /* Phones: everything fits one 56px row down to 320px. */
        @media (max-width: 440px) {
          .nav-inner { gap: 4px; padding: 0 8px; }
          .nav-link-icon { display: block; }
          .top-nav { padding: 0; }
          .nav-link-text {
            position: absolute;
            width: 1px;
            height: 1px;
            overflow: hidden;
            clip: rect(0, 0, 0, 0);
            white-space: nowrap;
          }
        }

        @media (max-width: 400px) {
          .nav-inner { gap: 2px; }
          .nav-auth { gap: 2px; }
          .nav-auth-btn { padding: 0 8px; }
        }

        /* Touch screens: --jp-control-h is 44px there (core.css), so every control above already has the 44px target.
           Only the brand link and the icon-only My Trips link need their square minimum. */
        @media (pointer: coarse) {
          .nav-brand,
          .nav-link { min-width: 44px; }
        }

        /* 320px: every pixel counts for the single row (kept after the touch rules it overrides). */
        @media (max-width: 360px) {
          .nav-inner { padding: 0; }
          .nav-auth-user { padding: 0; }
          .nav-auth-btn { padding: 0 4px; }
        }

        /* Where the bottom bar shows (same condition as <bottom-nav>: up to 640px, not a short landscape) the top bar
           is a slim brand strip: the TPlan logo as plain text (not the Home link, the bar has Home), at the page gutter,
           43px plus its hairline = 44px, under the top safe-area inset. It never repeats what the bar offers (WP-18):
           My Trips, Home, the search field (search-bar's own styles hide it) and the account area. The theme choice is
           not a glyph here: it is a labelled System / Light / Dark selector in the footer and the profile
           (src/modules/themeSwitch.ts), so .theme-toggle goes too. display:none also takes them out of the accessibility
           tree. Keep this condition identical to <bottom-nav> and search-bar. */
        @media (max-width: 640px) and (min-height: 501px), (max-width: 640px) and (orientation: portrait) {
          nav { padding-top: var(--jp-safe-top, 0px); }
          .nav-inner .nav-dup { display: none; }
          .nav-inner { padding-inline: var(--jp-gutter, 16px); height: 43px; }
          .nav-inner .nav-brand,
          .nav-inner .nav-auth,
          .nav-inner .theme-toggle { display: none; }
          .nav-inner .nav-brand-text {
            display: inline-flex;
            align-items: center;
            gap: 8px;
            flex: 0 1 auto;
            min-width: 0;
            padding-inline: 0;
            font-weight: 600;
            font-size: 15px;
            color: var(--jp-text);
            overflow: hidden;
            text-overflow: ellipsis;
            white-space: nowrap;
          }
          .nav-inner .brand-logo { height: 26px; }

          /* Inside the app (everything but the landing, which sets data-phone-brand) the strip would be a whole row for
             a logo: each screen already has its own title and the bottom bar navigates. The strip collapses to nothing but
             stays in the DOM, because the slotted search-bar and its fixed sheet live in it (display:none would take the
             search with it). The safe-area inset stays so nothing sits under a notch. Owner decision, 2026-11-27: "a top
             bar that only holds a theme button takes too much room"; the theme moved to the footer and the profile. */
          :host(:not([data-phone-brand])) nav { border-bottom: 0; background: transparent; }
          :host(:not([data-phone-brand])) .nav-inner { height: 0; min-height: 0; padding-block: 0; overflow: visible; }
          :host(:not([data-phone-brand])) .nav-brand-text { display: none; }
        }

        /* Landscape phone (~375px tall): a 56px bar is 15% of the screen. Slim it;
           the page's own sticky parts (save-status banner) stay. 44px targets stay. */
        @media (max-height: 500px) and (orientation: landscape) {
          .nav-inner { height: auto; min-height: 48px; padding-block: 2px; }
          .top-nav { padding: 0 4px; scrollbar-width: none; }
          .top-nav::-webkit-scrollbar { display: none; }
        }
      </style>
      <nav aria-label="${t('nav.main')}">
        <div class="nav-inner">
          <a href="${HOME_HREF}" class="nav-brand" aria-label="${t('nav.goHome')}">
            ${BRAND_LOGO}
            <span class="brand-name">${t('nav.brand')}</span>
          </a>
          <span class="nav-brand-text">${BRAND_LOGO}<span class="brand-name">${t('nav.brand')}</span></span>
          <ul class="top-nav">${this.renderNavLinks(currentPage)}</ul>
          <slot name="search"></slot>
          <div class="nav-auth">
            <a class="nav-auth-user" hidden></a>
            <button type="button" class="nav-auth-btn nav-auth-login ${registrationEnabled() ? 'nav-auth-outline' : 'nav-auth-primary'}" hidden>${t('nav.signIn')}</button>
            <button type="button" class="nav-auth-btn nav-auth-signup nav-auth-primary" hidden>${t('nav.signUp')}</button>
            <button type="button" class="nav-auth-btn nav-auth-logout" hidden>${t('nav.signOut')}</button>
          </div>
          <button class="theme-toggle" type="button" aria-label="${t('nav.toggleTheme')}">${this.getThemeIcon(theme)}<span class="sr-label">${theme === 'dark' ? t('nav.themeLight') : t('nav.themeDark')}</span></button>
        </div>
      </nav>`;
    // Told to the page's own add-ons (the command palette's button, modules/commandPalette/launcher.ts): a render replaces the shadow tree.
    this.dispatchEvent(new Event('nav-render', { bubbles: true }));
  }

  private renderNavLinks(currentPage: string): string {
    const dashboardActive = currentPage === 'dashboard';

    let links = '';
    links += `<li class="nav-dup"><a href="dashboard.html" class="nav-link${dashboardActive ? ' is-active' : ''}" ${dashboardActive ? 'aria-current="page"' : ''} title="${t('dashboard.title')}">${MY_TRIPS_ICON}<span class="nav-link-text">${t('dashboard.title')}</span></a></li>`;

    // Dynamic destination links. Not on the trip page itself: its own city tabs list the same
    // cities, and a second scrolling row of them above the content only pushed it down.
    if (this.destinations.length > 0 && currentPage !== 'trip') {
      const params = new URLSearchParams(window.location.search);
      const currentTripId = params.get('tripId');
      const currentDestIndex = parseInt(params.get('destIndex') ?? '-1', 10);

      for (let i = 0; i < this.destinations.length; i++) {
        const dest = this.destinations[i]!;
        const idx = dest.index !== undefined ? dest.index : i;
        const href = `trip.html?tripId=${dest.tripId}&destIndex=${idx}`;
        const isActive =
          currentPage === 'trip' &&
          currentTripId === String(dest.tripId) &&
          currentDestIndex === idx;
        links += `<li><a href="${href}" class="nav-link${isActive ? ' is-active' : ''}" ${isActive ? 'aria-current="page"' : ''} title="${escapeHtml(dest.label)}">${escapeHtml(dest.label)}</a></li>`;
      }
    }

    return links;
  }

  private getCurrentPage(): string {
    const path = window.location.pathname;
    const filename = path.split('/').pop() ?? '';
    return filename.replace('.html', '') || 'index';
  }

  private getThemeIcon(theme: string): string {
    if (theme === 'dark') {
      return `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="5"/><path d="M12 1v2m0 18v2M4.22 4.22l1.42 1.42m12.72 12.72l1.42 1.42M1 12h2m18 0h2M4.22 19.78l1.42-1.42M18.36 5.64l1.42-1.42"/></svg>`;
    }
    return `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M21 12.79A9 9 0 1111.21 3 7 7 0 0021 12.79z"/></svg>`;
  }

  private setupEventListeners(): void {
    const themeBtn = this.shadow.querySelector('.theme-toggle');
    if (themeBtn) {
      themeBtn.addEventListener('click', () => {
        toggleTheme();
        const currentTheme = getTheme();
        themeBtn.innerHTML = `${this.getThemeIcon(currentTheme)}<span class="sr-label">${currentTheme === 'dark' ? t('nav.themeLight') : t('nav.themeDark')}</span>`;
      });
    }

    const loginBtn = this.shadow.querySelector<HTMLButtonElement>('.nav-auth-login');
    if (loginBtn) {
      loginBtn.addEventListener('click', () => {
        login(new URL('dashboard.html', window.location.href).href);
      });
    }

    wireSignUpButton(
      this.shadow.querySelector<HTMLButtonElement>('.nav-auth-signup'),
      () => showSignUpNotice('unavailable'),
      new URL('dashboard.html', window.location.href).href,
    );

    const logoutBtn = this.shadow.querySelector<HTMLButtonElement>('.nav-auth-logout');
    if (logoutBtn) {
      logoutBtn.addEventListener('click', () => {
        // Changes made on this phone and not sent yet go with a sign-out (WP-11): ask first, only when there are some.
        void confirmSignOut(getUserInfo()?.id).then((go) => {
          if (go) void logout(new URL('index.html', window.location.href).href);
        });
      });
    }
  }
}

customElements.define('travel-nav', TravelNav);
export default TravelNav;
