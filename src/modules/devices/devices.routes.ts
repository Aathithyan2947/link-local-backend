import { Router } from 'express';
import { z } from 'zod';
import { authenticate } from '../../middleware/auth.js';
import { validate } from '../../middleware/validate.js';
import { asyncHandler } from '../../utils/asyncHandler.js';
import { ok } from '../../utils/http.js';
import { prisma } from '../../lib/prisma.js';

/** The member's phones that receive push notifications (Firebase registration tokens). */
export const devicesRouter = Router();
devicesRouter.use(authenticate('user'));

const tokenField = z.string().trim().min(20).max(4096);

devicesRouter.post(
  '/',
  validate({
    body: z.object({
      token: tokenField,
      platform: z.enum(['ios', 'android']),
      deviceName: z.string().trim().max(100).optional(),
    }),
  }),
  asyncHandler(async (req, res) => {
    const { token, platform, deviceName } = req.body as { token: string; platform: string; deviceName?: string };
    // A phone that signs in to another account now notifies that account only.
    await prisma.userDevice.upsert({
      where: { deviceToken: token },
      create: { userId: req.auth!.sub, deviceType: platform, deviceToken: token, deviceName, lastActiveAt: new Date() },
      update: { userId: req.auth!.sub, deviceType: platform, deviceName, isActive: true, lastActiveAt: new Date() },
    });
    ok(res, { registered: true });
  }),
);

/** On log out: this phone stops getting the account's notifications. */
devicesRouter.post(
  '/unregister',
  validate({ body: z.object({ token: tokenField }) }),
  asyncHandler(async (req, res) => {
    await prisma.userDevice.updateMany({
      where: { deviceToken: (req.body as { token: string }).token, userId: req.auth!.sub },
      data: { isActive: false },
    });
    ok(res, { unregistered: true });
  }),
);
