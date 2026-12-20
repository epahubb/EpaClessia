import type { Knex } from 'knex';

/**
 * Soft-delete support for member records.
 *
 * Admins remove a member from the normal church workspace, but the record is
 * retained with `deletedAt` so a platform super admin can restore it or erase
 * it permanently. Not every test fixture (or older database snapshot) has the
 * column yet, so the helpers below check the schema once per connection, the
 * same way `memberPhotos.ts` does.
 */
const deletedColumnCache = new WeakMap<object, boolean>();

export async function memberSupportsSoftDelete(database: Knex): Promise<boolean> {
  const key = database as unknown as object;
  const cached = deletedColumnCache.get(key);
  if (cached !== undefined) return cached;
  let present = false;
  try {
    const info = await database('members').columnInfo();
    present = Object.prototype.hasOwnProperty.call(info, 'deletedAt');
  } catch {
    present = false;
  }
  // Only cache a positive result: the server may accept requests while startup
  // migrations are still adding the column, so a transient false must be
  // re-checked next time rather than disabling soft-delete filters forever.
  if (present) deletedColumnCache.set(key, true);
  return present;
}

/**
 * Adds the active-record predicate to a members query. Kept synchronous so a
 * Knex query builder is never accidentally awaited/executed mid-build; callers
 * resolve `memberSupportsSoftDelete(db)` once and pass the boolean in.
 */
export function excludeDeletedMembers<T extends Knex.QueryBuilder>(
  query: T,
  supported: boolean,
  qualifier = '',
): T {
  if (supported) (query as any).whereNull(`${qualifier}deletedAt`);
  return query;
}
