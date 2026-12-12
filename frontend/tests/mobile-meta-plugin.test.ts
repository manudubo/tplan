// @vitest-environment node
import { describe, it, expect } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  injectMobileMeta,
  mobileMetaPlugin,
  mobileViewportContent,
  THEME_COLOR_DARK,
  THEME_COLOR_LIGHT,
} from '../build/mobileMetaPlugin';

const root = resolve(__dirname, '..');
const PAGE = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <meta name="theme-color" content="#f5f5f7">
  <title>x</title>
</head>
<body></body>
</html>`;

const count = (html: string, re: RegExp): number => (html.match(re) ?? []).length;

describe('mobileViewportContent', () => {
  it('keeps width and initial-scale and adds the two mobile tokens', () => {
    expect(mobileViewportContent('width=device-width, initial-scale=1.0')).toBe(
      'width=device-width, initial-scale=1, viewport-fit=cover, interactive-widget=resizes-content',
    );
  });

  it('drops anything that blocks zoom', () => {
    const out = mobileViewportContent('width=device-width, user-scalable=no, maximum-scale=1');
    expect(out).not.toMatch(/user-scalable|maximum-scale/);
    expect(out).toContain('initial-scale=1');
  });

  it('keeps unrelated tokens and does not repeat injected ones', () => {
    const out = mobileViewportContent('width=500, viewport-fit=contain, minimum-scale=0.5');
    expect(out).toContain('width=device-width');
    expect(out).toContain('minimum-scale=0.5');
    expect(count(out, /viewport-fit/g)).toBe(1);
    expect(out).toContain('viewport-fit=cover');
  });

  it('builds a full value from nothing', () => {
    expect(mobileViewportContent(undefined)).toContain('width=device-width');
  });
});

describe('injectMobileMeta', () => {
  const out = injectMobileMeta(PAGE);

  it('has exactly one viewport meta, with the mobile tokens', () => {
    expect(count(out, /name="viewport"/g)).toBe(1);
    expect(out).toMatch(/name="viewport" content="[^"]*viewport-fit=cover/);
    expect(out).toMatch(/name="viewport" content="[^"]*interactive-widget=resizes-content/);
  });

  it('replaces the single theme-color by a light and a dark one with media', () => {
    expect(count(out, /name="theme-color"/g)).toBe(2);
    expect(out).toContain(`content="${THEME_COLOR_LIGHT}" media="(prefers-color-scheme: light)"`);
    expect(out).toContain(`content="${THEME_COLOR_DARK}" media="(prefers-color-scheme: dark)"`);
  });

  it('adds color-scheme and the app metas', () => {
    expect(out).toContain('<meta name="color-scheme" content="light dark">');
    for (const n of [
      'mobile-web-app-capable',
      'apple-mobile-web-app-capable',
      'apple-mobile-web-app-title',
      'apple-mobile-web-app-status-bar-style',
    ]) {
      expect(count(out, new RegExp(`name="${n}"`, 'g'))).toBe(1);
    }
  });

  it('is idempotent', () => {
    expect(injectMobileMeta(out)).toBe(out);
  });

  it('adds nothing executable (the CSP has no room for a new inline script)', () => {
    expect(out).not.toMatch(/<script/i);
    expect(out).not.toMatch(/\son[a-z]+\s*=/i);
    expect(out).not.toMatch(/javascript:/i);
  });

  it('keeps a page-level color-scheme instead of duplicating it', () => {
    const custom = PAGE.replace('<title>', '<meta name="color-scheme" content="dark">\n<title>');
    const res = injectMobileMeta(custom);
    expect(count(res, /name="color-scheme"/g)).toBe(1);
    expect(res).toContain('content="dark"');
  });

  it('inserts a viewport when a page has none', () => {
    const res = injectMobileMeta('<html><head><title>x</title></head></html>');
    expect(res).toMatch(/name="viewport" content="width=device-width, initial-scale=1/);
  });
});

describe('plugin wiring', () => {
  it('runs on the source HTML (pre), before the CSP plugin hashes the final page', () => {
    const t = mobileMetaPlugin().transformIndexHtml as { order: string; handler: (h: string) => string };
    expect(t.order).toBe('pre');
    expect(t.handler(PAGE)).toContain('viewport-fit=cover');
  });

  it('works on every real page of the app', () => {
    const pages = readdirSync(root).filter((f) => f.endsWith('.html'));
    expect(pages.length).toBeGreaterThanOrEqual(14);
    for (const p of pages) {
      const res = injectMobileMeta(readFileSync(resolve(root, p), 'utf8'));
      expect(count(res, /name="viewport"/g), p).toBe(1);
      expect(count(res, /name="theme-color"/g), p).toBe(2);
      expect(res, p).not.toMatch(/user-scalable|maximum-scale/);
    }
  });
});
