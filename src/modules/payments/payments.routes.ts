import { Router, type Request, type Response, type NextFunction } from 'express';
import { z } from 'zod';
import { env } from '../../config/env.js';
import { authenticate, requireAdminRole } from '../../middleware/auth.js';
import { validate, getValidatedQuery } from '../../middleware/validate.js';
import { webhookSignatureValid } from '../../lib/razorpay.js';
import { logger } from '../../lib/logger.js';
import { asyncHandler } from '../../utils/asyncHandler.js';
import { ok, paginated } from '../../utils/http.js';
import { paginationSchema } from '../../utils/pagination.js';
import { ApiError } from '../../utils/ApiError.js';
import { writeAudit } from '../admin/audit.js';
import * as service from './payments.service.js';

const idOf = (raw: unknown) => {
  const id = Number(raw);
  if (!Number.isInteger(id) || id < 1) throw ApiError.badRequest("We couldn't find this payment.");
  return id;
};

/** Paying for an order, a paid event or a paid group: start, confirm, check. */
export const paymentsRouter = Router();
paymentsRouter.use(authenticate('user'));

const intentInput = z.object({
  purpose: z.enum(['order', 'event', 'group']),
  entityId: z.coerce.number().int().positive(),
  couponCode: z.string().trim().max(40).optional(),
});

paymentsRouter.post(
  '/intents',
  validate({ body: intentInput }),
  asyncHandler(async (req, res) => ok(res, await service.createIntent(req.auth!.sub, req.body), 201)),
);

paymentsRouter.get(
  '/intents/:id',
  asyncHandler(async (req, res) => ok(res, await service.getIntent(req.auth!.sub, idOf(req.params.id)))),
);

const verifyInput = z.object({
  gatewayOrderId: z.string().trim().min(1).max(64),
  gatewayPaymentId: z.string().trim().max(64).default(''),
  signature: z.string().trim().max(256).optional(),
});

paymentsRouter.post(
  '/intents/:id/verify',
  validate({ body: verifyInput }),
  asyncHandler(async (req, res) => ok(res, await service.verifyIntent(req.auth!.sub, idOf(req.params.id), req.body))),
);

/**
 * Razorpay webhook. Mounted before express.json (app.ts) so the signature is checked against the
 * exact bytes Razorpay sent.
 */
export async function paymentsWebhook(req: Request, res: Response, next: NextFunction) {
  try {
    if (env.PAYMENTS_MODE !== 'razorpay') throw ApiError.notFound('Not found');
    const raw = req.body instanceof Buffer ? req.body : Buffer.from('');
    if (!webhookSignatureValid(raw, req.header('x-razorpay-signature'))) {
      logger.warn({ ip: req.ip }, 'payments webhook with a bad signature');
      throw ApiError.badRequest('Invalid signature');
    }
    const body = JSON.parse(raw.toString('utf8'));
    const result = await service.handleWebhook(body, req.header('x-razorpay-event-id') ?? undefined);
    res.status(200).json({ success: true, data: result });
  } catch (err) {
    next(err);
  }
}

/** Payments for the admin portal. Refunds: super admins only. */
export const adminPaymentsRouter = Router();
adminPaymentsRouter.use(authenticate('admin'));

const adminListQuery = paginationSchema.extend({
  pageSize: z.coerce.number().int().min(1).max(100).default(20),
  status: z.enum(['created', 'processing', 'paid', 'failed', 'expired', 'refunded', 'partially_refunded']).optional(),
  purpose: z.enum(['order', 'event', 'group']).optional(),
  q: z.string().trim().max(80).optional(),
  from: z.coerce.date().optional(),
  to: z.coerce.date().optional(),
});

adminPaymentsRouter.get(
  '/summary',
  asyncHandler(async (_req, res) => ok(res, await service.adminPaymentsSummary())),
);

adminPaymentsRouter.get(
  '/',
  validate({ query: adminListQuery }),
  asyncHandler(async (req, res) => {
    const { items, meta } = await service.adminListPayments(getValidatedQuery<z.infer<typeof adminListQuery>>(req));
    paginated(res, items, meta);
  }),
);

adminPaymentsRouter.get(
  '/:id',
  asyncHandler(async (req, res) => ok(res, await service.adminGetPayment(idOf(req.params.id)))),
);

const refundInput = z.object({
  amount: z.coerce.number().positive().optional(), // rupees; the whole remainder when left out
  reason: z.string().trim().min(3).max(250),
});

adminPaymentsRouter.post(
  '/:id/refund',
  requireAdminRole('super_admin'),
  validate({ body: refundInput }),
  asyncHandler(async (req, res) => {
    const id = idOf(req.params.id);
    const refund = await service.refundIntent(id, {
      amountPaise: req.body.amount !== undefined ? Math.round(req.body.amount * 100) : undefined,
      reason: req.body.reason,
      initiatedBy: 'admin',
      adminId: req.auth!.sub,
    });
    await writeAudit(req.auth!.sub, 'refund_payment', 'payment', id, { amountPaise: refund.amountPaise, reason: req.body.reason });
    ok(res, refund, 201);
  }),
);

/** The current app's one-step "Pay" endpoints only work with the mock gateway. */
export function mockPaymentsOnly(_req: Request, _res: Response, next: NextFunction) {
  if (env.PAYMENTS_MODE === 'mock') return next();
  next(new ApiError(409, 'Please update the LinkLocal app to pay.', undefined, 'APP_UPDATE_REQUIRED'));
}
