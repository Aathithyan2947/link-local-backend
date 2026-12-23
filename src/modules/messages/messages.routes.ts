import { Router } from 'express';
import { z } from 'zod';
import { authenticate } from '../../middleware/auth.js';
import { getValidatedQuery, validate } from '../../middleware/validate.js';
import { asyncHandler } from '../../utils/asyncHandler.js';
import { ok } from '../../utils/http.js';
import * as service from './messages.service.js';

export const messagesRouter = Router();
const auth = authenticate('user');

const sendSchema = z.object({
  receiverId: z.coerce.number().int(),
  content: z.string().min(1).max(4000),
  messageType: z.enum(['direct', 'enquiry']).optional(),
  entityType: z.enum(['sp_profile', 'event', 'group', 'post']).optional(),
  entityId: z.coerce.number().int().optional(),
  // Made by the sender's phone, one per message: sending it again returns the first.
  clientId: z.string().trim().min(8).max(64).optional(),
});
// No parameters: the whole chat, as app builds before 1.2.4 read it.
const threadQuery = z.object({
  before: z.coerce.number().int().positive().optional(),
  after: z.coerce.number().int().min(0).optional(),
  limit: z.coerce.number().int().min(1).max(100).optional(),
});

messagesRouter.get('/', auth, asyncHandler(async (req, res) => ok(res, await service.listConversations(req.auth!.sub))));
messagesRouter.get('/unread-count', auth, asyncHandler(async (req, res) => ok(res, await service.unreadCount(req.auth!.sub))));
messagesRouter.get(
  '/:userId',
  auth,
  validate({ query: threadQuery }),
  asyncHandler(async (req, res) =>
    ok(res, await service.getThread(req.auth!.sub, Number(req.params.userId), getValidatedQuery<service.ThreadPage>(req))),
  ),
);
messagesRouter.post('/', auth, validate({ body: sendSchema }), asyncHandler(async (req, res) => ok(res, await service.sendMessage(req.auth!.sub, req.body), 201)));
