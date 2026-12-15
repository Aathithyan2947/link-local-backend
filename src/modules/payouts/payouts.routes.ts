import { Router } from 'express';
import { z } from 'zod';
import { authenticate, requireAdminRole } from '../../middleware/auth.js';
import { validate, getValidatedQuery } from '../../middleware/validate.js';
import { asyncHandler } from '../../utils/asyncHandler.js';
import { ok, paginated } from '../../utils/http.js';
import { paginationSchema } from '../../utils/pagination.js';
import { ApiError } from '../../utils/ApiError.js';
import { writeAudit } from '../admin/audit.js';
import * as service from './payouts.service.js';

const idOf = (raw: unknown) => {
  const id = Number(raw);
  if (!Number.isInteger(id) || id < 1) throw ApiError.badRequest('Invalid id');
  return id;
};

/** A payee's own payouts: where their share of payments goes, and what's on its way. */
export const payoutsRouter = Router();
payoutsRouter.use(authenticate('user'));

const bankInput = z.object({
  accountNumber: z.string().trim().regex(/^\d{9,18}$/, 'Enter 9 to 18 digits'),
  ifsc: z.string().trim().toUpperCase().regex(/^[A-Z]{4}0[A-Z0-9]{6}$/, 'Enter a valid IFSC code, like HDFC0001234'),
  beneficiaryName: z.string().trim().min(3).max(120).optional(),
});

const accountInput = bankInput.extend({
  legalName: z.string().trim().min(4, 'Enter your name as on your PAN').max(200),
  businessType: z.enum(['individual', 'proprietorship']).default('individual'),
  pan: z.string().trim().toUpperCase().regex(/^[A-Z]{5}[0-9]{4}[A-Z]$/, 'Enter a valid PAN, like ABCPE1234F'),
  acceptTerms: z.literal(true, 'Accept the payout terms to continue'),
});

payoutsRouter.get(
  '/me',
  asyncHandler(async (req, res) => ok(res, await service.payoutOverview(req.auth!.sub))),
);

payoutsRouter.post(
  '/account',
  validate({ body: accountInput }),
  asyncHandler(async (req, res) => ok(res, await service.setupPayoutAccount(req.auth!.sub, req.body), 201)),
);

payoutsRouter.put(
  '/account/bank',
  validate({ body: bankInput }),
  asyncHandler(async (req, res) => ok(res, await service.updatePayoutBank(req.auth!.sub, req.body))),
);

/** Payouts in the admin portal. Moving money (release, retry): super admins only. */
export const adminPayoutsRouter = Router();
adminPayoutsRouter.use(authenticate('admin'));

const listQuery = paginationSchema.extend({
  pageSize: z.coerce.number().int().min(1).max(100).default(20),
  status: z
    .enum(['awaiting_account', 'sending', 'created', 'processed', 'failed', 'cancelled', 'reversed', 'partially_reversed'])
    .optional(),
  q: z.string().trim().max(80).optional(),
  payeeUserId: z.coerce.number().int().positive().optional(),
});

adminPayoutsRouter.get(
  '/',
  validate({ query: listQuery }),
  asyncHandler(async (req, res) => {
    const { items, meta, totals } = await service.adminListPayouts(getValidatedQuery<z.infer<typeof listQuery>>(req));
    res.json({ success: true, data: items, meta, totals });
  }),
);

const accountsQuery = paginationSchema.extend({
  pageSize: z.coerce.number().int().min(1).max(100).default(20),
  status: z.enum(['requested', 'needs_clarification', 'under_review', 'activated', 'suspended']).optional(),
  q: z.string().trim().max(80).optional(),
});

adminPayoutsRouter.get(
  '/accounts',
  validate({ query: accountsQuery }),
  asyncHandler(async (req, res) => {
    const { items, meta } = await service.adminListPayoutAccounts(getValidatedQuery<z.infer<typeof accountsQuery>>(req));
    paginated(res, items, meta);
  }),
);

adminPayoutsRouter.post(
  '/accounts/:id/refresh',
  asyncHandler(async (req, res) => ok(res, await service.adminRefreshPayoutAccount(idOf(req.params.id)))),
);

adminPayoutsRouter.post(
  '/:id/release',
  requireAdminRole('super_admin'),
  asyncHandler(async (req, res) => {
    const id = idOf(req.params.id);
    const row = await service.adminReleasePayout(id);
    await writeAudit(req.auth!.sub, 'release_payout', 'payout', id, { amountPaise: row.amountPaise });
    ok(res, row);
  }),
);

adminPayoutsRouter.post(
  '/:id/retry',
  requireAdminRole('super_admin'),
  asyncHandler(async (req, res) => {
    const id = idOf(req.params.id);
    const row = await service.adminRetryPayout(id);
    await writeAudit(req.auth!.sub, 'retry_payout', 'payout', id, { status: row.status });
    ok(res, row);
  }),
);
