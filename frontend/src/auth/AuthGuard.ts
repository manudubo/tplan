import { initKeycloak, isAuthenticated, login } from './keycloak';

// ---------------------------------------------------------------------------
// AuthGuard Web Component
//
// Wraps any content that requires authentication. While checking auth status
// the component shows a loading state. If the user is not authenticated they
// are redirected to Keycloak login. Once authenticated the slotted content is
// shown.
//
// Usage in HTML:
//   <auth-guard>
//     <div>Protected content here</div>
//   </auth-guard>
//
// The component renders its slot only after authentication is confirmed.
// ---------------------------------------------------------------------------

const LOADING_TEMPLATE = `
  <style>
    .auth-guard-loading {
      display: flex;
      align-items: center;
      justify-content: center;
      min-height: 200px;
      flex-direction: column;
      gap: 12px;
      font-family: var(--jp-font, 'Inter', -apple-system, BlinkMacSystemFont, 'Helvetica Neue', sans-serif);
      color: var(--jp-text-secondary, #515154);
    }
    .auth-guard-loader {
      width: 96px;
      height: 2px;
      background: var(--jp-border, rgba(0,0,0,0.1));
      overflow: hidden;
    }
    .auth-guard-loader::before {
      content: '';
      display: block;
      width: 40%;
      height: 100%;
      background: var(--jp-accent, #0071e3);
      animation: auth-guard-load var(--jp-dur-loop) var(--jp-ease-inout) infinite;
    }
    @keyframes auth-guard-load {
      0% { transform: translateX(-100%); }
      100% { transform: translateX(250%); }
    }
  </style>
  <div class="auth-guard-loading">
    <div class="auth-guard-loader"></div>
    <span>Checking authentication&hellip;</span>
  </div>
`;

export class AuthGuard extends HTMLElement {
  private _shadow: ShadowRoot;
  constructor() {
    super();
    this._shadow = this.attachShadow({ mode: 'open' });
  }

  connectedCallback(): void {
    // Show loading state immediately
    this._shadow.innerHTML = LOADING_TEMPLATE;
    // Run auth check asynchronously
    this._checkAuth().catch((err) => {
      console.error('AuthGuard: unexpected error during auth check', err);
      this._showError('An unexpected error occurred. Please reload the page.');
    });
  }

  private async _checkAuth(): Promise<void> {
    try {
      await initKeycloak();
    } catch (err) {
      console.error('AuthGuard: failed to initialise Keycloak', err);
      this._showError('Could not connect to the authentication server. Please try again later.');
      return;
    }

    if (isAuthenticated()) {
      this._showContent();
    } else {
      // Redirect to Keycloak login; current URL will be used as post-login redirect
      await login(window.location.href);
    }
  }

  private _showContent(): void {
    // Clear loading state and render slotted content
    this._shadow.innerHTML = `
      <style>
        :host { display: contents; }
      </style>
      <slot></slot>
    `;
  }

  private _showError(message: string): void {
    this._shadow.innerHTML = `
      <style>
        .auth-guard-error {
          display: flex;
          align-items: center;
          justify-content: center;
          min-height: 200px;
          flex-direction: column;
          gap: 12px;
          font-family: var(--jp-font, 'Inter', -apple-system, BlinkMacSystemFont, 'Helvetica Neue', sans-serif);
          color: var(--jp-danger, #ff3b30);
          padding: 24px;
          text-align: center;
        }
        .auth-guard-error-icon {
          font-size: 2rem;
        }
        .auth-guard-retry-btn {
          margin-top: 8px;
          padding: 8px 20px;
          background: var(--jp-danger, #ff3b30);
          color: var(--jp-white);
          border: 1px solid var(--jp-danger, #ff3b30);
          border-radius: 0;
          cursor: pointer;
          font-size: 0.9rem;
        }
        .auth-guard-retry-btn:hover {
          background: var(--jp-danger-hover, #d70015);
        }
      </style>
      <div class="auth-guard-error">
        <div class="auth-guard-error-icon">&#9888;</div>
        <div>${message}</div>
        <button class="auth-guard-retry-btn" id="retry-btn">Retry</button>
      </div>
    `;

    const retryBtn = this._shadow.getElementById('retry-btn');
    if (retryBtn) {
      retryBtn.addEventListener('click', () => {
        this._shadow.innerHTML = LOADING_TEMPLATE;
        this._checkAuth().catch(console.error);
      });
    }
  }
}

// ---------------------------------------------------------------------------
// Register the custom element
// ---------------------------------------------------------------------------

if (!customElements.get('auth-guard')) {
  customElements.define('auth-guard', AuthGuard);
}
