import type { Knex } from 'knex';

const normalizeSpaces = (value: unknown): string =>
  String(value ?? '').replace(/\s+/g, ' ').trim();

const normalizeName = (value: unknown): string => normalizeSpaces(value).toLowerCase();

/**
 * Picks the account that owns a legacy ministry leader name.
 *
 * Older records kept only the display name in `ministries.leaderName` and
 * left `leaderId` empty, so the named leader could never load their ministry
 * portal. A single exact active match is taken directly. When a church has
 * duplicate accounts with the same name, the account that has actually been
 * set up and used (username, sign-in history, linked member) wins; ties are
 * left alone rather than guessing.
 */
export function chooseMinistryLeaderAccount(users: any[], leaderName: unknown): any | null {
  const wanted = normalizeName(leaderName);
  if (!wanted) return null;
  const matches = (users || []).filter(
    (user) => String(user?.status || 'active').toLowerCase() === 'active'
      && normalizeName(user?.name) === wanted,
  );
  if (matches.length === 1) return matches[0];
  if (matches.length < 2) return null;
  const score = (user: any): number =>
    (user?.username ? 4 : 0) + (user?.lastLogin ? 2 : 0) + (user?.memberId ? 1 : 0);
  const ranked = matches
    .map((user) => ({ user, points: score(user) }))
    .sort((a, b) => b.points - a.points);
  return ranked[0].points > 0 && ranked[0].points > ranked[1].points ? ranked[0].user : null;
}

/**
 * Links legacy ministry leader names back to real accounts on startup.
 *
 * Idempotent: only rows with no `leaderId` and a matching active account are
 * changed. Accounts still holding the generic MEMBER role are promoted so the
 * ministry portal opens for them, matching what assigning a leader does now.
 */
export async function repairMinistryLeaderLinks(database: Knex): Promise<void> {
  if (
    !(await database.schema.hasTable('ministries')) ||
    !(await database.schema.hasTable('users'))
  ) return;

  try {
    const rows = await database('ministries')
      .where(function () {
        this.whereNull('leaderId').orWhere('leaderId', '');
      })
      .whereNotNull('leaderName')
      .select('id', 'tenantId', 'name', 'leaderId', 'leaderName')
      .limit(5000);
    const pending = (rows as any[]).filter((row) => normalizeName(row.leaderName));
    if (!pending.length) return;
    const tenantIds = [...new Set(pending.map((row) => row.tenantId).filter(Boolean).map(String))];
    if (!tenantIds.length) return;

    const accounts = await database('users')
      .whereIn('tenantId', tenantIds)
      .select('uid', 'tenantId', 'name', 'role', 'status', 'username', 'lastLogin', 'memberId');
    const byTenant = new Map<string, any[]>();
    for (const account of accounts as any[]) {
      const key = String(account.tenantId);
      if (!byTenant.has(key)) byTenant.set(key, []);
      byTenant.get(key)!.push(account);
    }

    let linked = 0;
    for (const row of pending) {
      const chosen = chooseMinistryLeaderAccount(byTenant.get(String(row.tenantId)) || [], row.leaderName);
      if (!chosen) continue;
      const displayName = normalizeSpaces(chosen.name) || normalizeSpaces(row.leaderName);
      await database.transaction(async (trx) => {
        await trx('ministries')
          .where({ id: row.id, tenantId: row.tenantId })
          .where(function () {
            this.whereNull('leaderId').orWhere('leaderId', '');
          })
          .update({ leaderId: chosen.uid, leaderName: displayName });
        if (chosen.role === 'MEMBER') {
          await trx('users')
            .where({ uid: chosen.uid, tenantId: row.tenantId, role: 'MEMBER' })
            .update({ role: 'MINISTRY_LEADER' });
          if (await trx.schema.hasTable('user_tenant_roles')) {
            await trx('user_tenant_roles')
              .where({ userId: chosen.uid, tenantId: row.tenantId })
              .update({ role: 'MINISTRY_LEADER' });
          }
          chosen.role = 'MINISTRY_LEADER';
        }
      });
      linked += 1;
    }
    if (linked) {
      console.log(`Linked ${linked} legacy ministry leader name(s) to account(s).`);
    }
  } catch (error) {
    console.error('repairMinistryLeaderLinks error:', error);
  }
}
