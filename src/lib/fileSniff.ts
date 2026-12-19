import sharp from 'sharp';
import { ApiError } from '../utils/ApiError.js';

const IMAGE_TYPE: Record<string, string> = {
  jpeg: 'image/jpeg',
  png: 'image/png',
  webp: 'image/webp',
  gif: 'image/gif',
  heif: 'image/heif',
  avif: 'image/avif',
  tiff: 'image/tiff',
};

/** Message for a file that should be a photo but can't be read as one. */
export const NOT_A_PHOTO = 'Please choose a JPG or PNG photo.';

/**
 * What an upload really is, from its bytes rather than its label: apps name a file after the
 * one picked, so a cropped JPEG can arrive as "IMG_1234.heic" (image/heic) or with no type at
 * all (application/octet-stream). A PDF by its header, an image by what sharp reads it as,
 * a video as declared. Null for something labelled a photo (or unlabelled) that no image
 * reader can open.
 */
export async function effectiveType(buffer: Buffer, declared: string): Promise<string | null> {
  if (buffer.subarray(0, 5).toString('latin1') === '%PDF-') return 'application/pdf';
  if (declared.startsWith('video/')) return declared;
  try {
    const { format } = await sharp(buffer, { failOn: 'none' }).metadata();
    if (format && IMAGE_TYPE[format]) return IMAGE_TYPE[format];
  } catch {
    // Not an image sharp can read.
  }
  return declared.startsWith('image/') || declared === 'application/octet-stream' ? null : declared;
}

/** A refused upload (400); the error handler logs it with the request, plus [effective]. */
export function uploadRefused(message: string, effective?: string | null): ApiError {
  return Object.assign(ApiError.badRequest(message), { uploadEffectiveType: effective ?? undefined });
}
