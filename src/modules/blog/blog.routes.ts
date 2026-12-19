import { Router } from 'express';
import { z } from 'zod';
import { authenticate } from '../../middleware/auth.js';
import { upload } from '../../middleware/upload.js';
import { validate, getValidatedQuery } from '../../middleware/validate.js';
import { uploadMedia } from '../../lib/storage.js';
import { asyncHandler } from '../../utils/asyncHandler.js';
import { ok, paginated } from '../../utils/http.js';
import { paginationSchema } from '../../utils/pagination.js';
import { ApiError } from '../../utils/ApiError.js';
import { writeAudit } from '../admin/audit.js';
import { effectiveType, uploadRefused } from '../../lib/fileSniff.js';
import { requestWebsiteRebuild } from '../../lib/websiteRebuild.js';
import * as service from './blog.service.js';

/** Published posts, read by the website when it is built. No login. */
export const blogRouter = Router();

const publicListQuery = paginationSchema.extend({
  pageSize: z.coerce.number().int().min(1).max(100).default(50),
  tag: z.string().trim().max(40).optional(),
});

blogRouter.get(
  '/',
  validate({ query: publicListQuery }),
  asyncHandler(async (req, res) => {
    const { items, meta } = await service.listPublished(getValidatedQuery<z.infer<typeof publicListQuery>>(req));
    paginated(res, items, meta);
  }),
);

blogRouter.get(
  '/:slug',
  asyncHandler(async (req, res) => ok(res, await service.getPublished(String(req.params.slug)))),
);

/** Writing and publishing posts: any admin. Every change is in the activity log. */
export const adminBlogRouter = Router();
adminBlogRouter.use(authenticate('admin'));

const postInput = z.object({
  title: z.string().trim().min(3).max(200),
  slug: z.string().trim().max(160).optional(),
  excerpt: z.string().trim().max(320).optional(),
  contentHtml: z.string().max(200_000).optional(),
  coverImageUrl: z.string().url().startsWith('https://').nullable().optional(),
  coverImageAlt: z.string().trim().max(200).nullable().optional(),
  tags: z.array(z.string().trim().min(1).max(40)).max(10).optional(),
  authorName: z.string().trim().min(2).max(120).optional(),
});

const adminListQuery = paginationSchema.extend({
  pageSize: z.coerce.number().int().min(1).max(100).default(20),
  q: z.string().trim().max(100).optional(),
  status: z.enum(['draft', 'published']).optional(),
});

const idOf = (raw: unknown) => {
  const id = Number(raw);
  if (!Number.isInteger(id) || id < 1) throw ApiError.badRequest('Invalid post id');
  return id;
};

adminBlogRouter.get(
  '/',
  validate({ query: adminListQuery }),
  asyncHandler(async (req, res) => {
    const { items, meta } = await service.adminList(getValidatedQuery<z.infer<typeof adminListQuery>>(req));
    paginated(res, items, meta);
  }),
);

// Images for posts (cover or inside the text) → { url }
adminBlogRouter.post(
  '/uploads',
  upload.single('file'),
  asyncHandler(async (req, res) => {
    if (!req.file) throw ApiError.badRequest('file is required');
    const type = await effectiveType(req.file.buffer, req.file.mimetype);
    if (!type?.startsWith('image/')) throw uploadRefused('Only images can be added to posts', type);
    const { url } = await uploadMedia({ buffer: req.file.buffer, mimeType: req.file.mimetype, folder: 'blog' });
    ok(res, { url }, 201);
  }),
);

adminBlogRouter.get(
  '/:id',
  asyncHandler(async (req, res) => ok(res, await service.adminGet(idOf(req.params.id)))),
);

adminBlogRouter.post(
  '/',
  validate({ body: postInput }),
  asyncHandler(async (req, res) => {
    const post = await service.create(req.auth!.sub, req.body);
    await writeAudit(req.auth!.sub, 'create_blog_post', 'blog_post', post.id, { title: post.title });
    ok(res, post, 201);
  }),
);

adminBlogRouter.patch(
  '/:id',
  validate({ body: postInput.partial() }),
  asyncHandler(async (req, res) => {
    const post = await service.update(idOf(req.params.id), req.body);
    await writeAudit(req.auth!.sub, 'update_blog_post', 'blog_post', post.id, { title: post.title });
    // A live post changed: the website shows the new version once rebuilt.
    const websiteRebuild = post.status === 'published' && requestWebsiteRebuild(`updated "${post.title}"`);
    ok(res, { ...post, websiteRebuild });
  }),
);

adminBlogRouter.post(
  '/:id/publish',
  asyncHandler(async (req, res) => {
    const post = await service.publish(idOf(req.params.id));
    await writeAudit(req.auth!.sub, 'publish_blog_post', 'blog_post', post.id, { title: post.title, slug: post.slug });
    ok(res, { ...post, websiteRebuild: requestWebsiteRebuild(`published "${post.title}"`) });
  }),
);

adminBlogRouter.post(
  '/:id/unpublish',
  asyncHandler(async (req, res) => {
    const post = await service.unpublish(idOf(req.params.id));
    await writeAudit(req.auth!.sub, 'unpublish_blog_post', 'blog_post', post.id, { title: post.title });
    ok(res, { ...post, websiteRebuild: requestWebsiteRebuild(`unpublished "${post.title}"`) });
  }),
);

adminBlogRouter.delete(
  '/:id',
  asyncHandler(async (req, res) => {
    const post = await service.remove(idOf(req.params.id));
    await writeAudit(req.auth!.sub, 'delete_blog_post', 'blog_post', post.id, { title: post.title, slug: post.slug });
    const websiteRebuild = post.status === 'published' && requestWebsiteRebuild(`deleted "${post.title}"`);
    ok(res, { id: post.id, websiteRebuild });
  }),
);
