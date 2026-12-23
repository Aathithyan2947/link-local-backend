import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { DeleteObjectsCommand, GetObjectCommand, PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import sharp from 'sharp';
import { env } from '../config/env.js';
import { logger } from './logger.js';
import { destroyByUrl as destroyCloudinary, uploadBuffer } from './cloudinary.js';
import { effectiveType, NOT_A_PHOTO, uploadRefused } from './fileSniff.js';

/**
 * Uploaded files: Amazon S3 on AWS (MEDIA_STORAGE=s3), Cloudinary elsewhere. Callers store the
 * returned URL; old Cloudinary URLs keep working and are cleaned up where they live.
 *
 * On S3, public files sit under public/ and are served straight from the bucket; photos are
 * turned upright, stripped of metadata (camera, GPS) and shrunk; a video gets a poster frame next
 * to it (same name, .jpg), as Cloudinary served one. Private files (address proofs) sit under
 * private/; the stored value is "s3:<key>" and readers get a signed API link instead.
 */

const PRIVATE_PREFIX = 's3:';
const MAX_SIDE = 1600;
const IMMUTABLE = 'public, max-age=31536000, immutable';

let s3: S3Client | undefined;
// Path-style only with a local stand-in for S3 (AWS_ENDPOINT_URL_S3, tests); never set on AWS.
const client = () =>
  (s3 ??= new S3Client({ region: env.MEDIA_REGION, forcePathStyle: Boolean(process.env.AWS_ENDPOINT_URL_S3) }));
const exec = promisify(execFile);

export interface UploadInput {
  buffer: Buffer;
  mimeType: string;
  /** e.g. "posts", "profile-photos", "address-proofs". */
  folder: string;
  /** Only the owner and admins may see it (address proofs). */
  private?: boolean;
}

const EXT: Record<string, string> = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
  'application/pdf': 'pdf',
  'video/mp4': 'mp4',
  'video/quicktime': 'mov',
};

/** A photo made ready to serve: upright, no metadata, at most 1600 px a side. */
async function preparePhoto(buffer: Buffer): Promise<{ body: Buffer; ext: string; type: string }> {
  const image = sharp(buffer, { failOn: 'none' }).rotate().resize({
    width: MAX_SIDE,
    height: MAX_SIDE,
    fit: 'inside',
    withoutEnlargement: true,
  });
  const { hasAlpha } = await sharp(buffer, { failOn: 'none' }).metadata();
  return hasAlpha
    ? { body: await image.png({ compressionLevel: 9 }).toBuffer(), ext: 'png', type: 'image/png' }
    : { body: await image.jpeg({ quality: 82, mozjpeg: true }).toBuffer(), ext: 'jpg', type: 'image/jpeg' };
}

/** A frame from about a second in, as a JPEG; null when ffmpeg can't read the video. */
async function videoPoster(buffer: Buffer, ext: string): Promise<Buffer | null> {
  const dir = await mkdtemp(path.join(tmpdir(), 'poster-'));
  try {
    const input = path.join(dir, `in.${ext}`);
    const output = path.join(dir, 'poster.jpg');
    await writeFile(input, buffer);
    await exec(env.FFMPEG_PATH, ['-v', 'error', '-ss', '1', '-i', input, '-frames:v', '1', '-vf', 'scale=720:-2', '-y', output], {
      timeout: 30_000,
    }).catch(() =>
      // Shorter than a second: take the first frame.
      exec(env.FFMPEG_PATH, ['-v', 'error', '-i', input, '-frames:v', '1', '-vf', 'scale=720:-2', '-y', output], { timeout: 30_000 }),
    );
    return await readFile(output);
  } catch (err) {
    logger.warn({ err }, 'video poster failed');
    return null;
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function put(key: string, body: Buffer, contentType: string) {
  await client().send(
    new PutObjectCommand({ Bucket: env.MEDIA_BUCKET, Key: key, Body: body, ContentType: contentType, CacheControl: IMMUTABLE }),
  );
}

const folderName = (folder: string) => folder.replace(/^link-local\//, '').replace(/[^a-z0-9-]/gi, '-');

/** Files other than photos that may be stored. */
const ACCEPTED_FILES = ['application/pdf', 'video/mp4', 'video/quicktime'];

/**
 * Stores an upload and returns what to save: a public URL, or "s3:<key>" for a private file,
 * with what the file turned out to be. The bytes decide that, not the app's label (see
 * [effectiveType]); something that should be a photo but can't be read as one is refused (400).
 */
export async function uploadMedia(input: UploadInput): Promise<{ url: string; type: string }> {
  const type = await effectiveType(input.buffer, input.mimeType);
  if (!type) throw uploadRefused(NOT_A_PHOTO);
  if (!type.startsWith('image/') && !ACCEPTED_FILES.includes(type)) {
    throw uploadRefused('Choose a photo, a PDF or an MP4 video.', type);
  }
  if (env.MEDIA_STORAGE !== 's3') {
    const { url } = await uploadBuffer(input.buffer, { folder: `link-local/${folderName(input.folder)}` });
    return { url, type };
  }
  const isPhoto = type.startsWith('image/');
  const isVideo = type.startsWith('video/');
  let prepared: Awaited<ReturnType<typeof preparePhoto>> | null = null;
  if (isPhoto) {
    try {
      prepared = await preparePhoto(input.buffer);
    } catch {
      // e.g. an iPhone HEIC (HEVC), which this server's image library can't decode.
      throw uploadRefused(NOT_A_PHOTO, type);
    }
  }
  const ext = prepared?.ext ?? EXT[type] ?? 'bin';
  const now = new Date();
  const stem = `${input.private ? 'private' : 'public'}/${folderName(input.folder)}/${now.getUTCFullYear()}/${String(now.getUTCMonth() + 1).padStart(2, '0')}/${randomBytes(12).toString('hex')}`;
  const key = `${stem}.${ext}`;

  await put(key, prepared?.body ?? input.buffer, prepared?.type ?? type);
  if (isVideo) {
    const poster = await videoPoster(input.buffer, ext);
    if (poster) await put(`${stem}.jpg`, poster, 'image/jpeg');
  }
  return { url: input.private ? `${PRIVATE_PREFIX}${key}` : `${env.MEDIA_PUBLIC_BASE_URL}/${key}`, type };
}

/** The S3 key behind a stored value, when it's one of ours. */
function keyOf(stored: string): string | null {
  if (stored.startsWith(PRIVATE_PREFIX)) return stored.slice(PRIVATE_PREFIX.length);
  if (env.MEDIA_PUBLIC_BASE_URL && stored.startsWith(`${env.MEDIA_PUBLIC_BASE_URL}/`)) {
    return stored.slice(env.MEDIA_PUBLIC_BASE_URL.length + 1);
  }
  return null;
}

/**
 * Best-effort deletion of an uploaded file given its stored value (S3, with a video's poster, or
 * Cloudinary). Never throws: a cleanup failure must not break the caller's request.
 */
export async function deleteMedia(stored: string | null | undefined, resourceType: 'image' | 'video' | 'raw' = 'image') {
  if (!stored) return;
  const key = keyOf(stored);
  if (!key) return destroyCloudinary(stored, resourceType);
  if (!env.MEDIA_BUCKET) return;
  const keys = [key];
  if (/\.(mp4|mov)$/i.test(key)) keys.push(key.replace(/\.[a-z0-9]+$/i, '.jpg'));
  try {
    await client().send(new DeleteObjectsCommand({ Bucket: env.MEDIA_BUCKET, Delete: { Objects: keys.map((Key) => ({ Key })) } }));
  } catch (err) {
    logger.error({ err, key }, 's3 delete failed');
  }
}

// ── Private files: signed API links ────────────────────────────

const LINK_SECONDS = 3600;
const signature = (key: string, expires: number) =>
  createHmac('sha256', `${env.JWT_ACCESS_SECRET}:files`).update(`${key}|${expires}`).digest('base64url');

/**
 * What to hand a reader for a stored file: private files become an API link that works for an
 * hour (the API checks it and redirects to S3); anything else is returned as it is.
 */
export function readableUrl(stored: string): string;
export function readableUrl(stored: string | null | undefined): string | null;
export function readableUrl(stored: string | null | undefined): string | null {
  if (!stored || !stored.startsWith(PRIVATE_PREFIX)) return stored ?? null;
  const key = stored.slice(PRIVATE_PREFIX.length);
  const expires = Math.floor(Date.now() / 1000) + LINK_SECONDS;
  return `${env.API_PUBLIC_URL}/files/${key.split('/').map(encodeURIComponent).join('/')}?e=${expires}&s=${signature(key, expires)}`;
}

/** Checks a signed link and returns a short-lived S3 URL for it; null when it's invalid or old. */
export async function privateFileRedirect(key: string, expires: number, sig: string): Promise<string | null> {
  if (!key.startsWith('private/') || !env.MEDIA_BUCKET) return null;
  if (!Number.isFinite(expires) || expires < Date.now() / 1000) return null;
  const expected = Buffer.from(signature(key, expires));
  const given = Buffer.from(sig);
  if (expected.length !== given.length || !timingSafeEqual(expected, given)) return null;
  return getSignedUrl(client(), new GetObjectCommand({ Bucket: env.MEDIA_BUCKET, Key: key }), { expiresIn: 300 });
}

/** Proof rows as readers get them: each private file as a signed link. */
export function withReadableDocs<T extends { docUrl: string }>(docs: T[]): T[] {
  return docs.map((d) => ({ ...d, docUrl: readableUrl(d.docUrl) }));
}

/** An address (with its proof rows) as its owner gets it. */
export function withReadableAddress<T extends { verificationDocs: { docUrl: string }[] }>(address: T): T;
export function withReadableAddress<T extends { verificationDocs: { docUrl: string }[] }>(address: T | null): T | null;
export function withReadableAddress<T extends { verificationDocs: { docUrl: string }[] }>(address: T | null): T | null {
  return address ? { ...address, verificationDocs: withReadableDocs(address.verificationDocs) } : null;
}
