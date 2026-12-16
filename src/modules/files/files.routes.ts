import { Router } from 'express';
import { asyncHandler } from '../../utils/asyncHandler.js';
import { ApiError } from '../../utils/ApiError.js';
import { privateFileRedirect } from '../../lib/storage.js';

/**
 * Private files (address proofs): the signed links readableUrl() hands to their owner and
 * admins. A valid, unexpired link redirects to a five-minute S3 URL.
 */
export const filesRouter = Router();

filesRouter.get(
  '/*key',
  asyncHandler(async (req, res) => {
    const parts = (req.params as { key?: string[] }).key ?? [];
    const target = await privateFileRedirect(parts.join('/'), Number(req.query.e), String(req.query.s ?? ''));
    if (!target) throw ApiError.forbidden('This link has expired. Open the document again from the app or admin.');
    res.set('Cache-Control', 'no-store').redirect(302, target);
  }),
);
