import type { Knex } from 'knex';

const normalizeText = (value: unknown): string =>
  String(value ?? '').trim().replace(/\s+/g, ' ').toLowerCase();

const phoneDigits = (value: unknown): string =>
  String(value ?? '').replace(/\D/g, '');

const memberDisplayName = (member: any): string =>
  [member?.firstName, member?.lastName].filter(Boolean).join(' ').trim().replace(/\s+/g, ' ');

/**
 * Find the registered member a manually added ministry roster row belongs to.
 *
 * Contacts take precedence over names. If a row supplies an email or phone we
 * only link on an exact unique contact match, never by name alone, so a
 * different person with a similar name cannot be merged accidentally.
 */
export function findMatchingMember(
  members: any[],
  entry: { name?: string | null; email?: string | null; phone?: string | null },
): any | null {
  const email = normalizeText(entry.email);
  if (email) {
    const matches = (members || []).filter((m) => normalizeText(m.email) === email);
    return matches.length === 1 ? matches[0] : null;
  }
  const phone = phoneDigits(entry.phone);
  if (phone) {
    const matches = (members || []).filter((m) => phoneDigits(m.phone) === phone);
    return matches.length === 1 ? matches[0] : null;
  }
  const name = normalizeText(entry.name);
  if (!name) return null;
  const matches = (members || []).filter((m) => normalizeText(memberDisplayName(m)) === name);
  return matches.length === 1 ? matches[0] : null;
}

/**
 * Repairs legacy ministry roster rows after the soft-delete rollout:
 *  - removes links pointing at members that no longer exist (old hard deletes),
 *  - links manually typed roster rows to their unique registered member and
 *    removes the duplicate link when the member is already on that roster.
 *
 * Without this, an old ministry roster row can outlive the member record and
 * keep showing in ministry screens even after the member is deleted.
 */
export async function repairMinistryMemberLinks(database: Knex): Promise<void> {
  if (
    !(await database.schema.hasTable('ministry_members')) ||
    !(await database.schema.hasTable('members'))
  ) return;

  try {
    const orphaned = await database('ministry_members as mm')
      .leftJoin('members as m', function () {
        this.on('m.id', '=', 'mm.memberId').andOn('m.tenantId', '=', 'mm.tenantId');
      })
      .whereNotNull('mm.memberId')
      .whereNull('m.id')
      .select('mm.id')
      .limit(10000);
    if (orphaned.length) {
      await database('ministry_members').whereIn('id', orphaned.map((row: any) => row.id)).delete();
      console.log(`Removed ${orphaned.length} orphaned ministry member link(s).`);
    }

    const manual = await database('ministry_members').whereNull('memberId').limit(5000);
    if (!manual.length) return;
    const tenantIds = [...new Set(manual.map((row: any) => row.tenantId).filter(Boolean).map(String))];
    if (!tenantIds.length) return;

    const members = await database('members')
      .whereIn('tenantId', tenantIds)
      .select('id', 'tenantId', 'firstName', 'lastName', 'email', 'phone');
    const byTenant = new Map<string, any[]>();
    for (const member of members as any[]) {
      const key = String(member.tenantId);
      if (!byTenant.has(key)) byTenant.set(key, []);
      byTenant.get(key)!.push(member);
    }

    let linked = 0;
    let duplicatesRemoved = 0;
    for (const row of manual as any[]) {
      const match = findMatchingMember(byTenant.get(String(row.tenantId)) || [], {
        name: row.name,
        email: row.email,
        phone: row.phone,
      });
      if (!match) continue;
      const existing = await database('ministry_members')
        .where({ tenantId: row.tenantId, ministryId: row.ministryId, memberId: match.id })
        .first();
      if (existing) {
        await database('ministry_members').where({ id: row.id, tenantId: row.tenantId }).delete();
        duplicatesRemoved += 1;
      } else {
        await database('ministry_members')
          .where({ id: row.id, tenantId: row.tenantId })
          .update({ memberId: match.id, name: memberDisplayName(match) || row.name });
        linked += 1;
      }
    }
    if (linked || duplicatesRemoved) {
      console.log(`Repaired ministry roster: ${linked} manual entr${linked === 1 ? 'y' : 'ies'} linked to members, ${duplicatesRemoved} duplicate(s) removed.`);
    }
  } catch (error) {
    console.error('repairMinistryMemberLinks error:', error);
  }
}
