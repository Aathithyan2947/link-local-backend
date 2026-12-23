import type { NextFunction, Request, Response } from 'express';
import { Prisma } from '@prisma/client';
import { MulterError } from 'multer';
import { ApiError } from '../utils/ApiError.js';
import { env } from '../config/env.js';
import { logger } from '../lib/logger.js';

const SERVER_ERROR = 'Something went wrong on our side. Please try again in a minute.';

export function notFoundHandler(_req: Request, _res: Response, next: NextFunction) {
  // Usually an app build older or newer than this server. The request log has the route.
  next(ApiError.notFound("This isn't available. Please update the app and try again."));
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
  // The phone lost its connection before its whole request arrived: there is nobody to answer and
  // nothing wrong here. The request log notes it as aborted.
  if (req.destroyed && !req.complete) return;
  logRefusedUpload(req, err);
  if (err instanceof ApiError) {
    return res
      .status(err.statusCode)
      .json({ success: false, message: err.message, details: err.details, code: err.code });
  }

  if (err instanceof Prisma.PrismaClientKnownRequestError) {
    if (err.code === 'P2002') {
      return res.status(409).json({ success: false, message: 'That already exists.' });
    }
    if (err.code === 'P2025') {
      return res.status(404).json({ success: false, message: "This isn't available any more." });
    }
    if (err.code === 'P2003') {
      return res.status(400).json({ success: false, message: "Something you picked isn't available any more. Refresh and try again." });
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
    // A value the route didn't check. Nothing the member can fix, so it's logged for us.
    logger.error({ err }, 'invalid database query');
    return res.status(400).json({ success: false, message: 'Something went wrong. Please try again.' });
  }

  if (err instanceof MulterError) {
    const message =
      err.code === 'LIMIT_FILE_SIZE'
        ? `File is too large. Max size is ${env.MAX_UPLOAD_MB}MB.`
        : "We couldn't read that upload. Please try again.";
    return res.status(400).json({ success: false, message });
  }

  logger.error({ err }, 'Unhandled error');
  return res.status(500).json({ success: false, message: SERVER_ERROR });
}
