import type { Knex } from 'knex';
import { memberSupportsSoftDelete } from './memberSoftDelete';
import { memberHasPhotoSelect } from './memberPhotos';

/**
 * The members whose records feed one ministry's roster.
 *
 * Two sources are honoured: the member's own `ministryId` (used by older data
 * and by the member form's single-ministry field) and the `ministry_members`
 * join table (used when a member serves in more than one ministry). Reading
 * both is what keeps a newly added member visible immediately, whichever door
 * the assignment came through. Soft-deleted members are excluded.
 */
export function ministryRoster(database: Knex, tenantId: string, ministryId: string, excludeDeleted = false) {
  const query = database('members as m').where('m.tenantId', tenantId).where(function () {
    const link = database('ministry_members as mm')
      .select(database.raw('1'))
      .where('mm.tenantId', tenantId)
      .where('mm.ministryId', ministryId) as any;
    // `whereColumn` is a runtime knex method but is missing from the older
    // bundled type definitions, so it is called through a narrow cast.
    link.whereColumn('mm.memberId', 'm.id');
    this.where('m.ministryId', ministryId).orWhereExists(link);
  });
  if (excludeDeleted) query.whereNull('m.deletedAt');
  return query;
}

/** The set of member ids in each ministry, from both assignment sources. */
async function ministrySets(database: Knex, tenantId: string) {
  let memberQuery = database('members').where({ tenantId });
  if (await memberSupportsSoftDelete(database)) memberQuery = memberQuery.whereNull('deletedAt');
  const members = await memberQuery.select('id', 'ministryId');
  const links = await database('ministry_members').where({ tenantId }).select('memberId', 'ministryId');
  const ids = new Set(members.map((m: any) => m.id));
  const sets = new Map<string, Set<string>>();
  for (const link of [...links, ...members.map((m: any) => ({ memberId: m.id, ministryId: m.ministryId }))] as any[]) {
    if (!link.ministryId || !ids.has(link.memberId)) continue;
    if (!sets.has(link.ministryId)) sets.set(link.ministryId, new Set());
    sets.get(link.ministryId)!.add(link.memberId);
  }
  return sets;
}

export async function ministryCounts(database: Knex, tenantId: string) {
  return Object.fromEntries([...await ministrySets(database, tenantId)].map(([id, set]) => [id, set.size]));
}

/**
 * Member display names per ministry. Bounded per ministry so a table cell is
 * readable; the full roster is still available from the ministry roster
 * endpoint.
 */
export async function ministryMemberPreviews(database: Knex, tenantId: string, limit = 3) {
  const sets = await ministrySets(database, tenantId);
  const ids = [...new Set([...sets.values()].flatMap(set => [...set]))];
  if (!ids.length) return {} as Record<string, Array<{ id: string; name: string; hasPhoto: boolean }>>;
  let query = database('members')
    .where({ tenantId })
    .whereIn('id', ids)
    .select('id', 'firstName', 'lastName', 'membershipId');
  if (await memberSupportsSoftDelete(database)) query = query.whereNull('deletedAt');
  const photoFlag = await memberHasPhotoSelect(database, '');
  if (photoFlag) query = query.select(photoFlag.expression);
  const rows = await query;
  const byId = new Map<string, { id: string; name: string; hasPhoto: boolean }>(
    rows.map((m: any) => [m.id, {
      id: m.id,
      name: `${m.firstName || ''} ${m.lastName || ''}`.trim() || m.membershipId || 'Unnamed member',
      hasPhoto: Boolean(m.hasPhoto),
    }]),
  );
  return Object.fromEntries(
    [...sets].map(([id, set]) => [
      id,
      [...set].map(memberId => byId.get(memberId)).filter(Boolean).slice(0, limit),
    ]),
  );
}

export async function ministryMemberNames(database: Knex, tenantId: string, limit = 20) {
  const sets = await ministrySets(database, tenantId);
  const ids = [...new Set([...sets.values()].flatMap(set => [...set]))];
  if (!ids.length) return {} as Record<string, string[]>;
  let query = database('members')
    .where({ tenantId })
    .whereIn('id', ids)
    .select('id', 'firstName', 'lastName', 'membershipId');
  if (await memberSupportsSoftDelete(database)) query = query.whereNull('deletedAt');
  const rows = await query;
  const byId = new Map<string, string>(
    rows.map((m: any) => [m.id, `${m.firstName || ''} ${m.lastName || ''}`.trim() || m.membershipId || 'Unnamed member']),
  );
  return Object.fromEntries(
    [...sets].map(([id, set]) => [
      id,
      [...set].map(memberId => byId.get(memberId)).filter(Boolean).slice(0, limit) as string[],
    ]),
  );
}
