/**
 * The pure half of the trip cover picture (docs/design/ux-redesign-v3/02-cover-image.md): what may be picked, which part of
 * it is kept, and how the picture is squeezed under the size budget. No DOM and no canvas here, so it is unit-tested in
 * jsdom; the canvas half is `coverEncode.ts`, loaded only when somebody picks a photo.
 *
 * The picture that reaches the server is never the original: the browser decodes the photo, cuts a 16:9 frame out of it,
 * draws it at most 1280x720 and re-encodes it (WebP, else JPEG) at the highest quality that stays under the budget.
 */

import { formatNumber } from '@/i18n';
import { intlLocale } from '@/i18n/locale';

/** Frame of a cover: 16:9, like the card and the banner it is shown in. */
export const COVER_WIDTH = 1280;
export const COVER_HEIGHT = 720;
/** What the encoder aims at (about 100 KB). */
export const COVER_TARGET_BYTES = 100_000;
/** The server's hard cap (backend COVER_MAX_BYTES); a picture over it is never sent. */
export const COVER_HARD_BYTES = 120_000;
/** The original photo is only decoded, never stored or sent; this just keeps a 200 MB file from freezing a phone. */
export const PICK_MAX_BYTES = 40 * 1024 * 1024;

export type PickProblem = 'not_image' | 'unsupported' | 'source_too_large';

const IMAGE_EXTENSIONS = /\.(jpe?g|png|webp|gif|avif|heic|heif|bmp)$/i;

/**
 * Can this picked file be tried at all? A phone may report an empty type for a HEIC photo, so the extension counts too.
 * SVG is refused by name: it is a document that can carry script, not a photo, and a canvas would never be its way in anyway.
 */
export function checkPickedFile(file: { name: string; type: string; size: number }): PickProblem | null {
  const type = file.type.toLowerCase();
  if (type === 'image/svg+xml' || /\.svgz?$/i.test(file.name)) return 'unsupported';
  const looksLikeImage = type.startsWith('image/') || (type === '' && IMAGE_EXTENSIONS.test(file.name));
  if (!looksLikeImage) return 'not_image';
  if (file.size > PICK_MAX_BYTES) return 'source_too_large';
  return null;
}

/** Where the 16:9 frame sits inside the photo, as 0..1 along the axis that has room (0 = start, 1 = end). */
export interface Focus { x: number; y: number }
export const CENTER: Focus = { x: 0.5, y: 0.5 };

export interface CropRect { sx: number; sy: number; sw: number; sh: number }

const clamp01 = (n: number): number => (Number.isFinite(n) ? Math.min(1, Math.max(0, n)) : 0.5);

/** The largest 16:9 rectangle inside a `srcW` x `srcH` photo, placed by `focus`. A photo narrower than 16:9 slides up and down, a wider one sideways. */
export function cropRect(srcW: number, srcH: number, focus: Focus = CENTER): CropRect {
  const aspect = COVER_WIDTH / COVER_HEIGHT;
  let sw = srcW;
  let sh = Math.round(srcW / aspect);
  if (sh > srcH) { sh = srcH; sw = Math.round(srcH * aspect); }
  return {
    sx: Math.round((srcW - sw) * clamp01(focus.x)),
    sy: Math.round((srcH - sh) * clamp01(focus.y)),
    sw,
    sh,
  };
}

/** Which axes of this photo have room to slide (a photo that is already 16:9 has none, so the position controls stay hidden). */
export function slack(srcW: number, srcH: number): { x: boolean; y: boolean } {
  const { sw, sh } = cropRect(srcW, srcH);
  return { x: srcW - sw > 1, y: srcH - sh > 1 };
}

/** Pixel size of the output for a crop: 1280x720 at most, never enlarged, then scaled by `scale` (a step of the ladder). */
export function outputSize(crop: Pick<CropRect, 'sw' | 'sh'>, scale = 1): { width: number; height: number } {
  const width = Math.max(16, Math.round(Math.min(COVER_WIDTH, crop.sw) * scale));
  return { width, height: Math.max(9, Math.round((width * COVER_HEIGHT) / COVER_WIDTH)) };
}

/** One attempt of the squeeze: encoder quality (0..1) and a size factor applied to the output. */
export interface Attempt { quality: number; scale: number }

/**
 * The attempts, best first: full size at falling quality, and only when even that is too heavy a smaller picture.
 * A flat or small photo is done at the first attempt; a noisy 12-megapixel night shot may go down the whole ladder.
 */
export const ATTEMPTS: readonly Attempt[] = [
  { quality: 0.82, scale: 1 }, { quality: 0.72, scale: 1 }, { quality: 0.62, scale: 1 }, { quality: 0.52, scale: 1 },
  { quality: 0.7, scale: 0.8 }, { quality: 0.58, scale: 0.8 }, { quality: 0.46, scale: 0.8 },
  { quality: 0.6, scale: 0.64 }, { quality: 0.48, scale: 0.64 }, { quality: 0.38, scale: 0.64 },
  { quality: 0.5, scale: 0.5 }, { quality: 0.38, scale: 0.5 }, { quality: 0.3, scale: 0.5 },
];

export interface Encoded<B> { bytes: number; blob: B }
export interface Fitted<B> extends Encoded<B>, Attempt { tries: number }

/**
 * Walk the ladder until a picture fits `budget` bytes. Returns null when even the last step is too heavy: the caller says
 * so and asks for a smaller or simpler picture (it never sends one over the cap). `encode` is injected, so this is the
 * same code in the browser and under test.
 */
export async function fitToBudget<B>(
  encode: (attempt: Attempt) => Promise<Encoded<B>>,
  budget: number = COVER_TARGET_BYTES,
  ladder: readonly Attempt[] = ATTEMPTS,
): Promise<Fitted<B> | null> {
  let tries = 0;
  for (const attempt of ladder) {
    tries += 1;
    const out = await encode(attempt);
    if (out.bytes <= budget) return { ...out, ...attempt, tries };
  }
  return null;
}

/** "84 KB", "1.2 MB" ("1,2 MB" in Spanish): for the line under the preview. Numbers through Intl in the app's language. */
export function formatBytes(bytes: number, tag: string = intlLocale()): string {
  if (bytes < 1000) return `${formatNumber(bytes, undefined, tag)} B`;
  if (bytes < 1_000_000) return `${formatNumber(Math.round(bytes / 1000), undefined, tag)} KB`;
  return `${formatNumber(bytes / 1_000_000, { minimumFractionDigits: 1, maximumFractionDigits: 1 }, tag)} MB`;
}

/** What the server tells the page when a cover write is refused (backend routes/cover.ts), as a problem to show in words. */
export type UploadProblem = 'too_large' | 'unsupported' | 'quota' | 'forbidden' | 'rate' | 'unknown';

export function uploadProblem(status: number, code: string | undefined): UploadProblem {
  if (code === 'cover_quota_exceeded') return 'quota';
  if (status === 413) return 'too_large';
  if (status === 415 || status === 422 || status === 400) return 'unsupported';
  if (status === 403) return 'forbidden';
  if (status === 429) return 'rate';
  return 'unknown';
}
