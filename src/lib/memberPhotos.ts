import type { Knex } from 'knex';

/**
 * Schema-aware member photograph support.
 *
 * Production stores portraits in `members.photo`, but not every database that
 * the test suite builds includes that column in its minimal fixture. Reading
 * `photo` unconditionally therefore turned a harmless "does this list want
 * avatars?" question into a 500 on those schemas. The result is cached per
 * Knex instance (a WeakMap, so test databases do not leak into each other).
 */
const photoColumnCache = new WeakMap<object, boolean>();

export async function memberPhotoColumn(database: Knex): Promise<boolean> {
  const key = database as unknown as object;
  const cached = photoColumnCache.get(key);
  if (cached !== undefined) return cached;

  let present = false;
  try {
    const info = await database('members').columnInfo();
    present = Object.prototype.hasOwnProperty.call(info, 'photo');
  } catch {
    present = false;
  }
  photoColumnCache.set(key, present);
  return present;
}

/**
 * The `hasPhoto` select expression, or null when this schema has no photo
 * column. `qualifier` is the table alias used by the query (e.g. `'m.'`).
 *
 * The expression is returned inside an object on purpose: a Knex Raw is a
 * thenable that executes itself when awaited, so an async function cannot
 * resolve directly to one without running the fragment as a whole query.
 */
export async function memberHasPhotoSelect(
  database: Knex,
  qualifier = '',
): Promise<{ expression: any } | null> {
  if (!(await memberPhotoColumn(database))) return null;
  return { expression: database.raw(`(${qualifier}photo IS NOT NULL) as "hasPhoto"`) };
}
