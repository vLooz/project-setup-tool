import { ValidationError } from './errors.js';

export function slugify(input: string): string {
  return input
    .replace(/ß/g, 'ss')
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

/** Turns what a person typed into the name used for the repo, database and hosting project. */
export function validateName(raw: unknown): { slug: string } {
  if (typeof raw !== 'string') throw new ValidationError('Project name must be a string.');
  const trimmed = raw.trim();
  if (trimmed.length < 2 || trimmed.length > 50) {
    throw new ValidationError('Project name must be 2 to 50 characters long.');
  }
  const slug = slugify(trimmed);
  if (slug.length < 2 || slug.length > 40) {
    throw new ValidationError('Project name must reduce to 2 to 40 letters, digits or hyphens.');
  }
  return { slug };
}
