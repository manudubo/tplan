// @vitest-environment node
import { describe, it, expect, vi } from 'vitest';
import { intlLocale } from '@/i18n/locale';
import {
  ATTEMPTS,
  CENTER,
  COVER_HARD_BYTES,
  COVER_HEIGHT,
  COVER_TARGET_BYTES,
  COVER_WIDTH,
  checkPickedFile,
  cropRect,
  fitToBudget,
  formatBytes,
  outputSize,
  slack,
  uploadProblem,
} from '@/modules/coverImage';
import { COVER_LINK_HOSTS, coverLinkCspSources, coverLinkLoads } from '@/data/coverHosts';

describe('checkPickedFile: what may be tried', () => {
  const file = (name: string, type: string, size = 2_000_000) => ({ name, type, size });

  it('accepts photos by type, and a HEIC the phone reports with no type by its extension', () => {
    expect(checkPickedFile(file('a.jpg', 'image/jpeg'))).toBeNull();
    expect(checkPickedFile(file('a.png', 'image/png'))).toBeNull();
    expect(checkPickedFile(file('a.webp', 'image/webp'))).toBeNull();
    expect(checkPickedFile(file('IMG_0001.HEIC', ''))).toBeNull();
    expect(checkPickedFile(file('a.heic', 'image/heic'))).toBeNull();
  });

  it('refuses SVG by type and by name, and anything that is not a picture', () => {
    expect(checkPickedFile(file('a.svg', 'image/svg+xml'))).toBe('unsupported');
    expect(checkPickedFile(file('a.svg', ''))).toBe('unsupported');
    expect(checkPickedFile(file('a.SVGZ', 'image/png'))).toBe('unsupported');
    expect(checkPickedFile(file('notes.pdf', 'application/pdf'))).toBe('not_image');
    expect(checkPickedFile(file('readme', ''))).toBe('not_image');
  });

  it('refuses a source file that would freeze a phone', () => {
    expect(checkPickedFile(file('a.jpg', 'image/jpeg', 41 * 1024 * 1024))).toBe('source_too_large');
    expect(checkPickedFile(file('a.jpg', 'image/jpeg', 30 * 1024 * 1024))).toBeNull();
  });
});

describe('cropRect: the 16:9 frame inside the photo', () => {
  it('a 16:9 photo is kept whole', () => {
    expect(cropRect(1920, 1080)).toEqual({ sx: 0, sy: 0, sw: 1920, sh: 1080 });
    expect(slack(1920, 1080)).toEqual({ x: false, y: false });
  });

  it('a portrait phone photo slides up and down; focus 0, 0.5 and 1 pick the top, the middle and the bottom', () => {
    const top = cropRect(3024, 4032, { x: 0.5, y: 0 });
    const mid = cropRect(3024, 4032, CENTER);
    const bottom = cropRect(3024, 4032, { x: 0.5, y: 1 });
    expect(top).toMatchObject({ sx: 0, sy: 0, sw: 3024, sh: 1701 });
    expect(mid.sy).toBe(Math.round((4032 - 1701) / 2));
    expect(bottom.sy + bottom.sh).toBe(4032);
    expect(slack(3024, 4032)).toEqual({ x: false, y: true });
  });

  it('a panorama slides sideways, and the rectangle is always 16:9 and inside the photo', () => {
    const r = cropRect(6000, 1000, { x: 1, y: 0.5 });
    expect(r.sh).toBe(1000);
    expect(r.sw).toBe(Math.round(1000 * (16 / 9)));
    expect(r.sx + r.sw).toBe(6000);
    expect(slack(6000, 1000)).toEqual({ x: true, y: false });
    for (const [w, h] of [[800, 800], [4000, 3000], [1281, 721], [100, 3000]] as const) {
      const c = cropRect(w, h, { x: 0.3, y: 0.7 });
      expect(c.sx).toBeGreaterThanOrEqual(0);
      expect(c.sy).toBeGreaterThanOrEqual(0);
      expect(c.sx + c.sw).toBeLessThanOrEqual(w);
      expect(c.sy + c.sh).toBeLessThanOrEqual(h);
      expect(Math.abs(c.sw / c.sh - 16 / 9)).toBeLessThan(0.02);
    }
  });

  it('an out-of-range or broken focus is clamped, never outside the photo', () => {
    expect(cropRect(1000, 2000, { x: -5, y: 9 }).sy + cropRect(1000, 2000, { x: -5, y: 9 }).sh).toBe(2000);
    expect(cropRect(1000, 2000, { x: NaN, y: NaN }).sy).toBe(cropRect(1000, 2000, CENTER).sy);
  });
});

describe('outputSize', () => {
  it('is at most 1280x720, 16:9, and never enlarges a small crop', () => {
    expect(outputSize({ sw: 4000, sh: 2250 })).toEqual({ width: COVER_WIDTH, height: COVER_HEIGHT });
    expect(outputSize({ sw: 640, sh: 360 })).toEqual({ width: 640, height: 360 });
    expect(outputSize({ sw: 4000, sh: 2250 }, 0.5)).toEqual({ width: 640, height: 360 });
  });
});

describe('fitToBudget: the quality and size ladder', () => {
  it('stops at the first attempt that fits, with the best quality that does', async () => {
    const encode = vi.fn(async ({ quality, scale }: { quality: number; scale: number }) => ({ bytes: Math.round(300_000 * quality * scale), blob: `q${quality}s${scale}` }));
    const out = await fitToBudget(encode);
    expect(out).not.toBeNull();
    expect(out!.bytes).toBeLessThanOrEqual(COVER_TARGET_BYTES);
    // every earlier attempt was too big, so none better was skipped
    const earlier = ATTEMPTS.slice(0, out!.tries - 1);
    for (const a of earlier) expect(Math.round(300_000 * a.quality * a.scale)).toBeGreaterThan(COVER_TARGET_BYTES);
    expect(encode).toHaveBeenCalledTimes(out!.tries);
  });

  it('a small picture is done in one try at the top quality', async () => {
    const out = await fitToBudget(async () => ({ bytes: 20_000, blob: 'x' }));
    expect(out).toMatchObject({ quality: ATTEMPTS[0]!.quality, scale: 1, tries: 1 });
  });

  it('gives up (null) when even the smallest step is over budget: nothing over the cap is ever returned', async () => {
    const encode = vi.fn(async () => ({ bytes: COVER_HARD_BYTES + 1, blob: 'x' }));
    expect(await fitToBudget(encode, COVER_HARD_BYTES)).toBeNull();
    expect(encode).toHaveBeenCalledTimes(ATTEMPTS.length);
  });

  it('the ladder only goes down: quality falls inside a size, and a smaller size is only tried after the full size', () => {
    let lastScale = 1;
    let lastQuality = 1;
    for (const a of ATTEMPTS) {
      expect(a.scale).toBeLessThanOrEqual(lastScale);
      if (a.scale === lastScale) expect(a.quality).toBeLessThan(lastQuality);
      lastScale = a.scale;
      lastQuality = a.quality;
    }
  });
});

describe('formatBytes and uploadProblem', () => {
  it('writes sizes a person can read', () => {
    expect(formatBytes(512)).toBe('512 B');
    expect(formatBytes(84_300)).toBe('84 KB');
    expect(formatBytes(1_250_000)).toBe('1.3 MB');
  });

  it('writes the decimal in the app\'s language: "1,3 MB" in Spanish', () => {
    // The default is the app's own tag (intlLocale()); this file runs in node, without the storage that picks Spanish.
    expect(formatBytes(1_250_000, intlLocale('es'))).toBe('1,3 MB');
    expect(formatBytes(5_000_000, intlLocale('es'))).toBe('5,0 MB');
    expect(formatBytes(5_000_000, intlLocale('en'))).toBe('5.0 MB');
  });

  it('maps the server refusals to the problem the person is told', () => {
    expect(uploadProblem(413, 'cover_too_large')).toBe('too_large');
    expect(uploadProblem(413, 'cover_quota_exceeded')).toBe('quota');
    expect(uploadProblem(415, 'cover_unsupported_type')).toBe('unsupported');
    expect(uploadProblem(422, 'cover_malformed')).toBe('unsupported');
    expect(uploadProblem(403, 'insufficient_role')).toBe('forbidden');
    expect(uploadProblem(429, undefined)).toBe('rate');
    expect(uploadProblem(500, undefined)).toBe('unknown');
  });
});

describe('cover link hosts', () => {
  it('only the hosts the CSP lets load images are called loadable, over https', () => {
    expect(coverLinkLoads('https://upload.wikimedia.org/wikipedia/commons/a.jpg')).toBe(true);
    expect(coverLinkLoads('https://commons.wikimedia.org/wiki/Special:FilePath/x.jpg')).toBe(true);
    expect(coverLinkLoads('http://upload.wikimedia.org/a.jpg')).toBe(false);
    expect(coverLinkLoads('https://example.com/a.jpg')).toBe(false);
    expect(coverLinkLoads('https://upload.wikimedia.org.evil.test/a.jpg')).toBe(false);
    expect(coverLinkLoads('not a url')).toBe(false);
    expect(coverLinkCspSources()).toEqual(COVER_LINK_HOSTS.map((h) => `https://${h}`));
  });
});
