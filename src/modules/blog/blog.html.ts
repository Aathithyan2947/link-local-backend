import sanitizeHtml from 'sanitize-html';

/**
 * Cleans post HTML from the admin editor before it is stored: only the formatting the editor
 * produces (headings, lists, quotes, links, images) survives; scripts, styles, event handlers and
 * unknown tags are dropped. External links open in a new tab without passing the opener.
 */
export function sanitizePostHtml(html: string): string {
  return sanitizeHtml(html, {
    allowedTags: ['h2', 'h3', 'h4', 'p', 'br', 'strong', 'b', 'em', 'i', 'u', 's', 'a', 'ul', 'ol', 'li', 'blockquote', 'code', 'pre', 'hr', 'img', 'figure', 'figcaption'],
    allowedAttributes: {
      a: ['href', 'title', 'target', 'rel'],
      img: ['src', 'alt', 'title', 'width', 'height'],
    },
    allowedSchemes: ['https', 'http', 'mailto'],
    allowedSchemesByTag: { img: ['https'] },
    transformTags: {
      h1: 'h2', // the post title is the page's only h1
      a: (tagName, attribs) => {
        const href = attribs.href ?? '';
        const external = /^https?:\/\//i.test(href) && !/^https?:\/\/(www\.)?linklocal\.in(\/|$)/i.test(href);
        return {
          tagName,
          attribs: external ? { ...attribs, target: '_blank', rel: 'noopener noreferrer' } : { href, ...(attribs.title ? { title: attribs.title } : {}) },
        };
      },
    },
    exclusiveFilter: (frame) =>
      // empty paragraphs, and images that aren't absolute https URLs (relative ones survive the scheme check)
      (frame.tag === 'p' && !frame.text.trim() && !frame.mediaChildren.length) ||
      (frame.tag === 'img' && !/^https:\/\//i.test(frame.attribs.src ?? '')),
  }).trim();
}

/** Plain text of the HTML, for word counts and checks. */
export function htmlText(html: string): string {
  return sanitizeHtml(html, { allowedTags: [], allowedAttributes: {} }).replace(/\s+/g, ' ').trim();
}

/** Reading time at 200 words a minute, at least 1. */
export function readingMinutes(html: string): number {
  const words = htmlText(html).split(' ').filter(Boolean).length;
  return Math.max(1, Math.round(words / 200));
}

/** "Hello, World! 2026" → "hello-world-2026" */
export function slugify(text: string): string {
  return text
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[’']/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 150)
    .replace(/-+$/g, '');
}
