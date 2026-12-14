// @vitest-environment node
import { describe, it, expect, vi } from 'vitest';
import type { HtmlTagDescriptor } from 'vite';
import { AI_PAGES, buildCsp, cspPlugin, pageAllowsAiProviders } from '../build/cspPlugin';
import { AI_PROVIDERS, aiProviderCspSources, providerUrl } from '../src/data/aiProviders';

// AI-BYOK-01: connect-src is widened to the exact provider hosts, and only on the page that hosts the
// "Plan with AI" dialog (docs/design/AI-ITINERARY-BYOK.md, sections 4 and 12).

const CFG = { apiUrl: 'https://api.example.com/api', keycloakUrl: 'https://auth.example.com', target: 'build' } as const;

function connectSrc(csp: string): string[] {
  const d = csp.split(';').map((x) => x.trim()).find((x) => x.startsWith('connect-src '));
  return d!.split(/\s+/).slice(1);
}

const EXPECTED_HOSTS = [
  'https://generativelanguage.googleapis.com',
  'https://api.openai.com',
  'https://openrouter.ai',
];

describe('provider registry', () => {
  it('lists exactly the reviewed hosts, as bare https origins, once each', () => {
    expect(aiProviderCspSources()).toEqual(EXPECTED_HOSTS);
    for (const p of AI_PROVIDERS) {
      const u = new URL(p.origin);
      expect(u.protocol).toBe('https:');
      expect(u.origin).toBe(p.origin);
      expect(p.origin).not.toContain('*');
    }
    expect(new Set(aiProviderCspSources()).size).toBe(AI_PROVIDERS.length);
  });

  it('every request URL stays on its own origin, even with a hostile model id', () => {
    for (const p of AI_PROVIDERS) {
      for (const model of [p.defaultModel, '../../evil', 'a b/c?x=1#y', 'https://evil.example']) {
        expect(new URL(providerUrl(p, model)).origin).toBe(p.origin);
      }
    }
  });
});

describe('connect-src', () => {
  it('is NOT widened by default (every other page keeps the narrow policy)', () => {
    const sources = connectSrc(buildCsp(CFG));
    for (const host of EXPECTED_HOSTS) expect(sources).not.toContain(host);
  });

  it('adds exactly the provider hosts, no wildcard, when asked', () => {
    const base = connectSrc(buildCsp(CFG));
    const wide = connectSrc(buildCsp({ ...CFG, aiProviders: true }));
    expect(wide.filter((s) => !base.includes(s))).toEqual(EXPECTED_HOSTS);
    expect(wide.some((s) => s.includes('*') || s === 'https:' || s === 'http:')).toBe(false);
    // Everything else in the policy is untouched.
    const rest = (csp: string) => csp.split(';').map((x) => x.trim()).filter((x) => !x.startsWith('connect-src '));
    expect(rest(buildCsp({ ...CFG, aiProviders: true }))).toEqual(rest(buildCsp(CFG)));
  });

  it('every host the dialog can call is allowed on the page that hosts it', () => {
    const wide = connectSrc(buildCsp({ ...CFG, aiProviders: true }));
    for (const p of AI_PROVIDERS) expect(wide).toContain(new URL(providerUrl(p, p.defaultModel)).origin);
  });
});

describe('which pages get the hosts', () => {
  it('only dashboard.html', () => {
    expect(AI_PAGES).toEqual(['dashboard.html']);
    expect(pageAllowsAiProviders('/repo/frontend/dashboard.html')).toBe(true);
    expect(pageAllowsAiProviders('C:\\repo\\frontend\\dashboard.html')).toBe(true);
    expect(pageAllowsAiProviders('/dashboard.html?x=1')).toBe(true);
    for (const other of ['/repo/index.html', '/repo/trip-edit.html', '/repo/trip.html', '/repo/mydashboard.html', '', undefined]) {
      expect(pageAllowsAiProviders(other)).toBe(false);
    }
  });

  it('the plugin applies it per page', () => {
    const plugin = cspPlugin() as unknown as {
      configResolved: (c: unknown) => void;
      transformIndexHtml: { handler: (html: string, ctx: { path: string; filename: string }) => HtmlTagDescriptor[] };
    };
    plugin.configResolved({
      command: 'build',
      env: { VITE_API_URL: 'https://api.example.com/api', VITE_KEYCLOAK_URL: 'https://auth.example.com' },
      logger: { warn: vi.fn() },
    });
    const csp = (file: string): string => {
      const tag = plugin.transformIndexHtml.handler('<html></html>', { path: `/${file}`, filename: `/repo/frontend/${file}` })[0]!;
      return String((tag.attrs as Record<string, string>)['content']);
    };
    expect(connectSrc(csp('dashboard.html'))).toEqual(expect.arrayContaining(EXPECTED_HOSTS));
    for (const other of ['index.html', 'trip.html', 'trip-edit.html', 'profile.html', 'kyoto.html']) {
      for (const host of EXPECTED_HOSTS) expect(connectSrc(csp(other))).not.toContain(host);
    }
  });
});
