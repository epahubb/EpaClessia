import sharp from 'sharp';
import { decodeImageDataUrl, ImageValidationError, type DecodedImage } from './images';

/**
 * Every member portrait is stored as a JPEG no larger than 500 KB, flattened
 * onto a white background. The browser attempts AI background removal first;
 * this server-side step is the guarantee: even an API client that bypasses the
 * browser, or an older PNG with transparency, ends up with the same shape.
 */
export const MAX_PROFILE_PHOTO_BYTES = 500 * 1024;

export type NormalizedPortrait = DecodedImage;

/**
 * Re-encode one portrait: max 512 px on the long edge, white background,
 * JPEG quality reduced (and finally dimensions reduced) until it fits 500 KB.
 */
export async function normalizePortraitBuffer(input: Buffer): Promise<NormalizedPortrait> {
  const base = sharp(input, { limitInputPixels: 40_000_000, animated: false })
    .rotate()
    .resize({ width: 512, height: 512, fit: 'inside', withoutEnlargement: true })
    .flatten({ background: '#ffffff' })
    .toColourspace('srgb');

  for (const quality of [82, 70, 55, 40]) {
    const buffer = await base.clone().jpeg({ quality, mozjpeg: true }).toBuffer();
    if (buffer.length <= MAX_PROFILE_PHOTO_BYTES) {
      return { buffer, bytes: buffer.length, mimeType: 'image/jpeg' };
    }
  }

  // Quality alone was not enough (unusual for a 512 px portrait, but possible
  // for very detailed images). Shrink the dimensions rather than refuse.
  for (const dimension of [420, 360, 300, 240, 192]) {
    const buffer = await base
      .clone()
      .resize({ width: dimension, height: dimension, fit: 'inside', withoutEnlargement: true })
      .jpeg({ quality: 70, mozjpeg: true })
      .toBuffer();
    if (buffer.length <= MAX_PROFILE_PHOTO_BYTES) {
      return { buffer, bytes: buffer.length, mimeType: 'image/jpeg' };
    }
  }

  throw new ImageValidationError('Photo could not be compressed below 500 KB.', 413);
}

/** Enforce size and white background even for API clients bypassing the browser. */
export async function decodeProfileImageDataUrl(value: unknown): Promise<DecodedImage> {
  const source = decodeImageDataUrl(value, 25 * 1024 * 1024);
  try {
    return await normalizePortraitBuffer(source.buffer);
  } catch (error) {
    if (error instanceof ImageValidationError) throw error;
    throw new ImageValidationError('That photo could not be decoded. Please upload a valid JPG, PNG or WebP portrait.');
  }
}
