import multer from 'multer';
import { env } from '../config/env.js';
import { ApiError } from '../utils/ApiError.js';

const ALLOWED = ['application/pdf', 'application/octet-stream', 'video/mp4', 'video/quicktime'];

/**
 * Lets through anything labelled a photo, a PDF, an MP4/MOV video or nothing in particular
 * (octet-stream): apps label a file by the name it was picked with, so the label can't be
 * trusted. uploadMedia decides by the bytes (fileSniff.ts) and refuses what isn't readable.
 */
export const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: env.MAX_UPLOAD_MB * 1024 * 1024 },
  fileFilter: (_req, file, cb) => {
    if (file.mimetype.startsWith('image/') || ALLOWED.includes(file.mimetype)) cb(null, true);
    else cb(ApiError.badRequest(`Unsupported file type: ${file.mimetype}`));
  },
});
