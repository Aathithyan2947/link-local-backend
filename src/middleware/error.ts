import type { NextFunction, Request, Response } from 'express';
import { Prisma } from '@prisma/client';
import { MulterError } from 'multer';
import { ApiError } from '../utils/ApiError.js';
import { env } from '../config/env.js';
import { logger } from '../lib/logger.js';

export function notFoundHandler(req: Request, _res: Response, next: NextFunction) {
  next(ApiError.notFound(`Route not found: ${req.method} ${req.originalUrl}`));
}

/**
 * A refused upload (wrong or unreadable file, too large) is logged: it's a 400, which nothing
 * else records, so otherwise "couldn't upload" left no trace. Types and size only, never contents.
 */
function logRefusedUpload(req: Request, err: unknown) {
  if (!req.is('multipart/form-data')) return;
  const refused = (err instanceof ApiError && err.statusCode < 500) || err instanceof MulterError;
  if (!refused) return;
  const file = req.file ?? (Array.isArray(req.files) ? req.files[0] : undefined);
  logger.warn(
    {
      path: req.originalUrl,
      method: req.method,
      userId: req.auth?.sub,
      declaredType: file?.mimetype,
      effectiveType: (err as { uploadEffectiveType?: string }).uploadEffectiveType,
      size: file?.size ?? (Number(req.headers['content-length']) || undefined),
      reason: (err as Error).message,
    },
    'upload refused',
  );
}

// eslint-disable-next-line @typescript-eslint/no-unused-vars
export function errorHandler(err: unknown, req: Request, res: Response, _next: NextFunction) {
  logRefusedUpload(req, err);
  if (err instanceof ApiError) {
    return res
      .status(err.statusCode)
      .json({ success: false, message: err.message, details: err.details, code: err.code });
  }

  if (err instanceof Prisma.PrismaClientKnownRequestError) {
    if (err.code === 'P2002') {
      const target = (err.meta?.target as string[] | undefined)?.join(', ');
      return res
        .status(409)
        .json({ success: false, message: `Duplicate value for ${target ?? 'unique field'}` });
    }
    if (err.code === 'P2025') {
      return res.status(404).json({ success: false, message: 'Record not found' });
    }
    if (err.code === 'P2003') {
      return res.status(400).json({ success: false, message: 'Related record does not exist' });
    }
    if (err.code === 'P2020') {
      return res.status(400).json({ success: false, message: 'A value you entered is too large' });
    }
  }

  // Safety net for a number too big for its column (Postgres 22003 "numeric field overflow"),
  // which Prisma may report without a known code: the input was bad, not the server.
  if (
    (err instanceof Prisma.PrismaClientKnownRequestError || err instanceof Prisma.PrismaClientUnknownRequestError) &&
    /numeric field overflow|22003|out of range/i.test(err.message)
  ) {
    return res.status(400).json({ success: false, message: 'A value you entered is too large' });
  }

  if (err instanceof Prisma.PrismaClientValidationError) {
    return res.status(400).json({ success: false, message: 'Invalid query parameters' });
  }

  if (err instanceof MulterError) {
    const message =
      err.code === 'LIMIT_FILE_SIZE'
        ? `File is too large. Max size is ${env.MAX_UPLOAD_MB}MB.`
        : err.message;
    return res.status(400).json({ success: false, message });
  }

  logger.error({ err }, 'Unhandled error');
  return res.status(500).json({ success: false, message: 'Internal server error' });
}
