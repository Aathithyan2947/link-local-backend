import { Prisma } from '@prisma/client';
import { prisma } from '../../lib/prisma.js';
import { ApiError } from '../../utils/ApiError.js';
import { buildMeta, toPrismaPagination, type PaginationParams } from '../../utils/pagination.js';
import { htmlText, readingMinutes, sanitizePostHtml, slugify } from './blog.html.js';

export interface BlogPostInput {
  title: string;
  slug?: string;
  excerpt?: string;
  contentHtml?: string;
  coverImageUrl?: string | null;
  coverImageAlt?: string | null;
  tags?: string[];
  authorName?: string;
}

const listSelect = {
  id: true,
  slug: true,
  title: true,
  excerpt: true,
  coverImageUrl: true,
  coverImageAlt: true,
  tags: true,
  publishedAt: true,
  updatedAt: true,
  authorName: true,
  contentHtml: true,
} satisfies Prisma.BlogPostSelect;

type ListRow = Prisma.BlogPostGetPayload<{ select: typeof listSelect }>;

/** A list row without the body, with its reading time. */
function card({ contentHtml, ...post }: ListRow) {
  return { ...post, readingMinutes: readingMinutes(contentHtml) };
}

/** Trimmed, without blanks or repeats (ignoring case, the first spelling wins), at most 10. */
function cleanTags(tags: string[] = []): string[] {
  const seen = new Set<string>();
  return tags
    .map((t) => t.trim())
    .filter((t) => t && !seen.has(t.toLowerCase()) && seen.add(t.toLowerCase()))
    .slice(0, 10);
}

// ── Public (the website) ───────────────────────────────────────

export async function listPublished(params: PaginationParams & { tag?: string }) {
  const where: Prisma.BlogPostWhereInput = { status: 'published', ...(params.tag ? { tags: { has: params.tag } } : {}) };
  const [rows, total] = await Promise.all([
    prisma.blogPost.findMany({
      where,
      select: listSelect,
      orderBy: [{ publishedAt: 'desc' }, { id: 'desc' }],
      ...toPrismaPagination(params),
    }),
    prisma.blogPost.count({ where }),
  ]);
  return { items: rows.map(card), meta: buildMeta(params.page, params.pageSize, total) };
}

export async function getPublished(slug: string) {
  const post = await prisma.blogPost.findFirst({
    where: { slug, status: 'published' },
    select: { ...listSelect, createdAt: true },
  });
  if (!post) throw ApiError.notFound('Post not found');
  return { ...post, readingMinutes: readingMinutes(post.contentHtml) };
}

// ── Admin ──────────────────────────────────────────────────────

export async function adminList(params: PaginationParams & { q?: string; status?: 'draft' | 'published' }) {
  const where: Prisma.BlogPostWhereInput = {
    ...(params.status ? { status: params.status } : {}),
    ...(params.q ? { OR: [{ title: { contains: params.q, mode: 'insensitive' } }, { tags: { has: params.q } }] } : {}),
  };
  const [items, total] = await Promise.all([
    prisma.blogPost.findMany({
      where,
      select: { id: true, slug: true, title: true, status: true, publishedAt: true, updatedAt: true, authorName: true, coverImageUrl: true, tags: true },
      orderBy: [{ updatedAt: 'desc' }, { id: 'desc' }],
      ...toPrismaPagination(params),
    }),
    prisma.blogPost.count({ where }),
  ]);
  return { items, meta: buildMeta(params.page, params.pageSize, total) };
}

export async function adminGet(id: number) {
  const post = await prisma.blogPost.findUnique({ where: { id } });
  if (!post) throw ApiError.notFound('Post not found');
  return post;
}

/** A free slug: the wanted one, or the title's, with -2, -3… when taken by another post. */
async function freeSlug(wanted: string, exceptId?: number): Promise<string> {
  const base = slugify(wanted) || 'post';
  for (let n = 1; n < 100; n++) {
    const slug = n === 1 ? base : `${base}-${n}`;
    const taken = await prisma.blogPost.findFirst({ where: { slug, ...(exceptId ? { NOT: { id: exceptId } } : {}) }, select: { id: true } });
    if (!taken) return slug;
  }
  throw ApiError.conflict('Could not find a free link for this post; change its title or link.');
}

export async function create(adminId: number, input: BlogPostInput) {
  const admin = await prisma.admin.findUnique({ where: { id: adminId }, select: { name: true } });
  return prisma.blogPost.create({
    data: {
      title: input.title,
      slug: await freeSlug(input.slug || input.title),
      excerpt: input.excerpt ?? '',
      contentHtml: sanitizePostHtml(input.contentHtml ?? ''),
      coverImageUrl: input.coverImageUrl ?? null,
      coverImageAlt: input.coverImageAlt ?? null,
      tags: cleanTags(input.tags),
      authorAdminId: adminId,
      authorName: input.authorName || admin?.name || 'LinkLocal',
    },
  });
}

export async function update(id: number, input: Partial<BlogPostInput>) {
  const current = await adminGet(id);
  let slug: string | undefined;
  if (input.slug !== undefined && input.slug !== current.slug) {
    slug = slugify(input.slug);
    if (!slug) throw ApiError.badRequest('The link can only use letters, numbers and hyphens.');
    const taken = await prisma.blogPost.findFirst({ where: { slug, NOT: { id } }, select: { id: true } });
    if (taken) throw ApiError.conflict('Another post already uses this link.');
  }
  return prisma.blogPost.update({
    where: { id },
    data: {
      ...(input.title !== undefined ? { title: input.title } : {}),
      ...(slug ? { slug } : {}),
      ...(input.excerpt !== undefined ? { excerpt: input.excerpt } : {}),
      ...(input.contentHtml !== undefined ? { contentHtml: sanitizePostHtml(input.contentHtml) } : {}),
      ...(input.coverImageUrl !== undefined ? { coverImageUrl: input.coverImageUrl } : {}),
      ...(input.coverImageAlt !== undefined ? { coverImageAlt: input.coverImageAlt } : {}),
      ...(input.tags !== undefined ? { tags: cleanTags(input.tags) } : {}),
      ...(input.authorName ? { authorName: input.authorName } : {}),
    },
  });
}

/** What a post still needs before it can go live (empty when ready). */
export function missingForPublish(post: { title: string; excerpt: string; contentHtml: string }): string[] {
  const missing: string[] = [];
  if (post.title.trim().length < 3) missing.push('a title');
  if (post.excerpt.trim().length < 20) missing.push('a summary of at least 20 characters');
  if (htmlText(post.contentHtml).length < 50) missing.push('at least 50 characters of content');
  return missing;
}

export async function publish(id: number) {
  const post = await adminGet(id);
  const missing = missingForPublish(post);
  if (missing.length) throw ApiError.badRequest(`Add ${missing.join(', ')} before publishing.`);
  // Keep the first publish date when a post is taken down and put back.
  return prisma.blogPost.update({ where: { id }, data: { status: 'published', publishedAt: post.publishedAt ?? new Date() } });
}

export async function unpublish(id: number) {
  await adminGet(id);
  return prisma.blogPost.update({ where: { id }, data: { status: 'draft' } });
}

export async function remove(id: number) {
  const post = await adminGet(id);
  await prisma.blogPost.delete({ where: { id } });
  return post;
}
