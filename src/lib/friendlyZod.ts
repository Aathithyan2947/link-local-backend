import { z } from 'zod';

/**
 * What a member reads when a value they sent doesn't fit and the rule has no wording of its own.
 * Without this, zod's own text reaches the app ("Too big: expected string to have <=4000
 * characters"). Set once for the whole API (see app.ts).
 */

/** What to call a field; any other is spelled out from its name ("fullAddress" → "Full address"). */
const LABELS: Record<string, string> = {
  content: 'Your message',
  comment: 'Your comment',
  review: 'Your review',
  rating: 'Your rating',
  reason: 'The reason',
  textContent: 'Your post',
  note: 'Your note',
  specialInstructions: 'Your instructions',
  customizationNotes: 'Your instructions',
  q: 'Your search',
  otp: 'The code',
  code: 'The code',
  lat: 'The location',
  lng: 'The location',
  latitude: 'The location',
  longitude: 'The location',
  pan: 'PAN',
  ifsc: 'IFSC code',
  url: 'The link',
};

function labelOf(path: PropertyKey[] | undefined): string {
  const name = [...(path ?? [])].reverse().find((p): p is string => typeof p === 'string');
  if (!name) return 'Something you entered';
  if (LABELS[name]) return LABELS[name];
  const words = name
    .replace(/Ids?$/, '')
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .toLowerCase()
    .trim();
  return words ? words[0].toUpperCase() + words.slice(1) : 'Something you entered';
}

const count = (n: number | bigint) => Number(n).toLocaleString('en-IN');

export function friendlyIssue(issue: z.core.$ZodRawIssue): string {
  const label = labelOf(issue.path);
  const unclear = `${label} doesn't look right. Please check it.`;
  switch (issue.code) {
    case 'invalid_type':
      if (issue.input === undefined || issue.input === null || issue.input === '') return `${label} is required.`;
      if (issue.expected === 'number') return `${label} must be a number.`;
      if (issue.expected === 'int') return `${label} must be a whole number.`;
      return unclear;
    case 'too_small':
      if (issue.origin === 'string') {
        return issue.minimum <= 1 ? `${label} is required.` : `${label} must be at least ${count(issue.minimum)} characters.`;
      }
      if (issue.origin === 'array') return issue.minimum <= 1 ? `${label}: add at least one.` : `${label}: add at least ${count(issue.minimum)}.`;
      if (issue.origin === 'number' || issue.origin === 'int') {
        return issue.inclusive === false ? `${label} must be more than ${count(issue.minimum)}.` : `${label} must be at least ${count(issue.minimum)}.`;
      }
      return unclear;
    case 'too_big':
      if (issue.origin === 'string') return `${label} is too long. Keep it under ${count(issue.maximum)} characters.`;
      if (issue.origin === 'array') return `${label}: ${count(issue.maximum)} at most.`;
      if (issue.origin === 'number' || issue.origin === 'int') return `${label} can't be more than ${count(issue.maximum)}.`;
      return unclear;
    case 'invalid_format':
      if (issue.format === 'email') return 'Enter a valid email address.';
      if (issue.format === 'url') return 'Enter a valid link.';
      return unclear;
    case 'invalid_value':
      return `${label}: choose one from the list.`;
    default:
      return unclear;
  }
}

export function useFriendlyZodMessages() {
  z.config({ customError: friendlyIssue });
}
