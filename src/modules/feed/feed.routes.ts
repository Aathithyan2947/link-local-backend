import { Router } from 'express';
import { z } from 'zod';
import { authenticate } from '../../middleware/auth.js';
import { validate, getValidatedQuery } from '../../middleware/validate.js';
import { asyncHandler } from '../../utils/asyncHandler.js';
import { ok, paginated } from '../../utils/http.js';
import { paginationSchema } from '../../utils/pagination.js';
import * as service from './feed.service.js';
import { postTextField } from '../../lib/contentLimits.js';
import { requireAddressProof } from '../../lib/addressProof.js';
import { areaIdsQuery } from '../../lib/areaIds.js';
import { AUDIENCES } from '../../lib/audience.js';

export const feedRouter = Router();

/** The post types from the Figma (BUG-108). */
const POST_TYPES = ['buyer', 'seller', 'general', 'query', 'help', 'recommendation'] as const;
/** What the four older types became; app builds from before BUG-108 still send them. */
const LEGACY_POST_TYPES: Record<string, (typeof POST_TYPES)[number]> = {
  buy_sell: 'seller',
  ask_help: 'query',
  offer_help: 'help',
  share_update: 'general',
};
const postTypeField = z
  .enum([...POST_TYPES, 'buy_sell', 'ask_help', 'offer_help', 'share_update'])
  .transform((v) => LEGACY_POST_TYPES[v] ?? v);

const listQuery = paginationSchema.extend({
  postType: postTypeField.optional(),
  scope: z.enum(['society', 'lane', 'area', 'city']).optional(),
  areaId: z.coerce.number().int().optional(),
  // Several areas at once, from Home's Community Discussions dropdown (BUG-086).
  areaIds: areaIdsQuery.optional(),
  /** One member's posts (a profile's "View More"), wherever they live. */
  userId: z.coerce.number().int().optional(),
});

const createPostSchema = z.object({
  postType: postTypeField,
  // Optional headline (BUG-108); the app counts to 100 like the Figma's "0/100".
  title: z
    .string()
    .trim()
    .max(100, 'Title can be at most 100 characters')
    .optional()
    .transform((v) => v || undefined),
  // 2000, with the app's message (BUG-070).
  textContent: postTextField.optional(),
  // "Post in" (BUG-115). Older builds send none and keep posting city-wide.
  audience: z.enum(AUDIENCES).optional(),
  notifyReplies: z.boolean().optional(),
  media: z
    .array(z.object({ mediaType: z.enum(['photo', 'video']), url: z.string().url() }))
    .optional(),
});

const likeSchema = z.object({ liked: z.boolean() });
const commentsQuery = paginationSchema.extend({ sort: z.enum(['top', 'newest']).default('top') });

const commentSchema = z.object({
  comment: z.string().min(1).max(2000),
  parentCommentId: z.number().int().optional(),
});

feedRouter.get(
  '/',
  authenticate('user'),
  validate({ query: listQuery }),
  asyncHandler(async (req, res) => {
    const query = getValidatedQuery<z.infer<typeof listQuery>>(req);
    const { items, meta } = await service.listPosts(req.auth!.sub, query);
    paginated(res, items, meta);
  }),
);

feedRouter.get(
  '/:id',
  authenticate('user'),
  asyncHandler(async (req, res) => ok(res, await service.getPost(Number(req.params.id), req.auth!.sub))),
);

feedRouter.post(
  '/',
  authenticate('user'),
  requireAddressProof('create a post'),
  validate({ body: createPostSchema }),
  asyncHandler(async (req, res) => ok(res, await service.createPost(req.auth!.sub, req.body), 201)),
);

feedRouter.post(
  '/:id/like',
  authenticate('user'),
  requireAddressProof('like a post'),
  asyncHandler(async (req, res) =>
    ok(res, await service.toggleLike(req.auth!.sub, Number(req.params.id))),
  ),
);

// Set a like to a given state — idempotent, so repeated taps can't double-count.
feedRouter.put(
  '/:id/like',
  authenticate('user'),
  requireAddressProof('like a post'),
  validate({ body: likeSchema }),
  asyncHandler(async (req, res) =>
    ok(res, await service.setPostLike(req.auth!.sub, Number(req.params.id), req.body.liked)),
  ),
);
feedRouter.put(
  '/comments/:commentId/like',
  authenticate('user'),
  requireAddressProof('like a comment'),
  validate({ body: likeSchema }),
  asyncHandler(async (req, res) =>
    ok(res, await service.setCommentLike(req.auth!.sub, Number(req.params.commentId), req.body.liked)),
  ),
);
// Legacy toggle for a comment like (older app builds).
feedRouter.post(
  '/comments/:commentId/like',
  authenticate('user'),
  requireAddressProof('like a comment'),
  asyncHandler(async (req, res) =>
    ok(res, await service.toggleCommentLike(req.auth!.sub, Number(req.params.commentId))),
  ),
);

// Comments panel: a page of top-level comments, then each thread's replies on demand.
feedRouter.get(
  '/:id/comments',
  authenticate('user'),
  validate({ query: commentsQuery }),
  asyncHandler(async (req, res) => {
    const q = getValidatedQuery<z.infer<typeof commentsQuery>>(req);
    ok(res, await service.listComments(Number(req.params.id), req.auth!.sub, q));
  }),
);
feedRouter.get(
  '/comments/:commentId/replies',
  authenticate('user'),
  asyncHandler(async (req, res) =>
    ok(res, await service.listReplies(Number(req.params.commentId), req.auth!.sub)),
  ),
);

/** How a post was shared. `chat` = sent in a LinkLocal chat; `in_app` is what builds before
 *  in-app sharing sent (kept so they don't break). Sharing to other apps will add its own. */
const shareSchema = z.object({ channel: z.enum(['chat', 'in_app']).default('chat') });

feedRouter.post(
  '/:id/share',
  authenticate('user'),
  validate({ body: shareSchema }),
  asyncHandler(async (req, res) =>
    ok(res, await service.sharePost(req.auth!.sub, Number(req.params.id), req.body.channel), 201),
  ),
);

feedRouter.post(
  '/:id/comments',
  authenticate('user'),
  requireAddressProof('comment on a post'),
  validate({ body: commentSchema }),
  asyncHandler(async (req, res) =>
    ok(
      res,
      await service.addComment(
        req.auth!.sub,
        Number(req.params.id),
        req.body.comment,
        req.body.parentCommentId,
      ),
      201,
    ),
  ),
);
