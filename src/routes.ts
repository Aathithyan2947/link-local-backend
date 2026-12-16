import { Router } from 'express';
import { authRouter } from './modules/auth/auth.routes.js';
import { mastersRouter } from './modules/masters/masters.routes.js';
import { addressesRouter } from './modules/addresses/addresses.routes.js';
import { geoRouter } from './modules/geo/geo.routes.js';
import { profilesRouter } from './modules/profiles/profiles.routes.js';
import { homeRouter } from './modules/home/home.routes.js';
import { membersRouter } from './modules/members/members.routes.js';
import { feedRouter } from './modules/feed/feed.routes.js';
import {
  eventsRouter,
  groupsRouter,
  serviceProvidersRouter,
  reviewsRouter,
} from './modules/discovery/discovery.routes.js';
import { adminRouter } from './modules/admin/admin.routes.js';
import { adminBlogRouter, blogRouter } from './modules/blog/blog.routes.js';
import { adminPaymentsRouter, paymentsRouter } from './modules/payments/payments.routes.js';
import { adminPayoutsRouter, payoutsRouter } from './modules/payouts/payouts.routes.js';
import { filesRouter } from './modules/files/files.routes.js';
import { devicesRouter } from './modules/devices/devices.routes.js';
import { mediaRouter } from './modules/media/media.routes.js';
import { ordersRouter } from './modules/orders/orders.routes.js';
import { messagesRouter } from './modules/messages/messages.routes.js';
import { notificationsRouter } from './modules/notifications/notifications.routes.js';
import { usersRouter } from './modules/users/users.routes.js';
import { referralsRouter } from './modules/referrals/referrals.routes.js';

export const router = Router();

router.use('/auth', authRouter);
router.use('/users', usersRouter);
router.use('/masters', mastersRouter);
router.use('/addresses', addressesRouter);
router.use('/geo', geoRouter);
router.use('/profiles', profilesRouter);
router.use('/home', homeRouter);
router.use('/members', membersRouter);
router.use('/posts', feedRouter);
router.use('/events', eventsRouter);
router.use('/groups', groupsRouter);
router.use('/service-providers', serviceProvidersRouter);
router.use('/reviews', reviewsRouter);
router.use('/media', mediaRouter);
router.use('/orders', ordersRouter);
router.use('/messages', messagesRouter);
router.use('/notifications', notificationsRouter);
router.use('/referrals', referralsRouter);
router.use('/blog-posts', blogRouter);
router.use('/admin/blog-posts', adminBlogRouter);
router.use('/payments', paymentsRouter);
router.use('/admin/payments', adminPaymentsRouter);
router.use('/payouts', payoutsRouter);
router.use('/files', filesRouter);
router.use('/devices', devicesRouter);
router.use('/admin/payouts', adminPayoutsRouter);
router.use('/admin', adminRouter);
