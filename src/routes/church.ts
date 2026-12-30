import { financeTotals } from '../lib/financeReports';
import { ministryRoster, ministryCounts, ministryMemberNames, ministryMemberPreviews } from '../lib/ministryRoster';
import { memberHasPhotoSelect } from '../lib/memberPhotos';
import { sendPushToUsers, pushToTenantRoles, pushToMember } from '../lib/push';
import { excludeDeletedMembers, memberSupportsSoftDelete } from '../lib/memberSoftDelete';
import { churchAccess } from '../middleware/churchAccess';
import { randomUUID } from 'node:crypto';
import { allocateMemberId, normalizeMemberId, SIX_DIGIT_MEMBER_ID } from '../lib/memberIds';
import { decodeProfileImageDataUrl } from '../lib/profileImages';
import { Router, Response, NextFunction } from 'express';
import type { Knex } from 'knex';
import db from '../lib/db';
import { canonicalRole, isChurchRole } from '../lib/accountRoles';
import { normalizeMeetingDays, groupWithMeetingDays } from '../lib/groupMeetingDays';
import { portalActivationPreference } from '../lib/accountAccess';
import { attendanceDateRange, defaultAttendanceRange, summarizeMemberAttendance } from '../lib/memberAttendance';
import { decryptSensitiveFields } from '../lib/crypto';
import { AuthRequest } from '../middleware/auth';
import { sendSMS } from '../services/mnotify';
import {
  initializeTransaction,
  verifyTransaction,
  isPaystackConfigured,
  verifiedPaymentMatches,
} from '../services/paystack';
import {
  decodeImageDataUrl,
  sniffMimeType,
  ImageValidationError,
} from '../lib/images';
import {
  validateImportRows,
  MAX_IMPORT_ROWS,
  type NormalizedMember,
} from '../lib/memberImport';
import {
  generateQrToken,
  buildQrPayload,
  checkQrToken,
  checkEventQrWindow,
  eventAttendanceWindow,
  buildRollCall,
  summarizeRollCall,
  normalizePresent,
  generateDeviceApiKey,
  QR_TOKEN_TTL_MINUTES,
} from '../lib/attendance';
import {
  REGISTER_DEFINITIONS,
  isRegisterKey,
  registerDefinition,
  validateRegisterEntry,
  filterRegisterEntries,
  acceptsDocuments,
  resolveDocumentKind,
  type RegisterEntry,
  type RegisterKey,
} from '../lib/registers';
import {
  decodeDocumentDataUrl,
  documentToDataUrl,
  DocumentValidationError,
  safeFileName,
  humanFileSize,
  INITIAL_CERTIFICATE_STATUS,
  isCertificateStatus,
  certificateStatusLabel,
  statusAfterCertificateUpload,
  CERTIFICATE_STATUSES,
} from '../lib/documents';
import {
  PERMISSION_CODES,
  PLATFORM_ONLY_PERMISSIONS,
  isChurchEditableRole,
  sanitizePermissions,
  serializePermissions,
  resolveRolePermissions,
} from '../lib/permissions';
import {
  getPlatformGateway,
  getTransactionCharge,
  applyTransactionCharge,
  isSuperadminManagedSetting,
  SUPERADMIN_MANAGED_CHURCH_SETTINGS,
  getPlatformSettings,
} from '../lib/platformSettings';
import {
  normalizePaymentDetails,
  validatePaymentDetails,
  paymentDetailSchema,
  PAYMENT_DETAIL_FIELDS,
} from '../lib/paymentDetails';
import { getPortalProfile } from '../lib/denominations';
import {
  isPartnered,
  normalizeEducation,
  normalizeChildren,
  normalizeMedical,
  normalizeMinistryIds,
  parseJsonColumn,
  toJsonColumn,
  SPOUSE_COLUMNS,
} from '../lib/memberProfile';
import {
  classifyMember,
  resolveThresholds,
  shouldFollowUp,
} from '../lib/engagement';
import { sendEmail, emailTemplate, getEmailConfig } from '../services/email';
import {
  STAT_METRICS,
  UNIT_TYPES,
  buildStatisticsTable,
  filterStatisticRows,
  summarizeStatistics,
  coverage,
  resolvePeriod,
  previousPeriod,
  comparisonPeriod,
  isComparisonMode,
  comparisonModeLabel,
  periodDays,
  metricDefinition,
  isPeriodMetric,
  totalRecords,
  type StatisticRecord,
  type UnitType,
} from '../lib/unitStatistics';
import {
  MEMBER_PORTAL_ROLE,
  generateTempPassword,
  generatePortalUid,
  isUsableLoginEmail,
  normalizeLoginEmail,
  portalInviteSubject,
  portalInviteBody,
  portalInviteSms,
  portalSkipMessage,
  normalizeUsername,
  isUsableUsername,
  suggestUsername,
  validatePortalPassword,
  generateVerificationToken,
  activationUrl,
  activationExpiry,
  checkActivationToken,
  USERNAME_RULES,
  type PortalSkipReason,
} from '../lib/memberPortal';

/**
 * Tenant-scoped church application API.
 *
 * Mounted behind `authenticate`. Every request is locked to the caller's own
 * tenant. SUPER_ADMIN callers may target a specific tenant with `?tenantId=`.
 * This is the core multi-tenant isolation boundary for the church-facing app.
 */
const router = Router();

const genId = (prefix: string) =>
  `${prefix}_${randomUUID()}`;

async function resolveTenant(req: AuthRequest, res: Response, next: NextFunction) {
  try {
    const dbUser = await db('users').where({ uid: req.user?.uid }).first();
    if (!dbUser) return res.status(401).json({ error: 'User not found' });
    (req as any).dbUser = dbUser;

    let tenantId = dbUser.tenantId;
    if (dbUser.role === 'SUPER_ADMIN' && req.query.tenantId) {
      tenantId = String(req.query.tenantId);
    }
    if (!tenantId) {
      return res
        .status(400)
        .json({ error: 'No tenant is associated with this account.' });
    }
    (req as any).tenantId = tenantId;
    next();
  } catch (error) {
    console.error('resolveTenant error:', error);
    res.status(500).json({ error: 'Failed to resolve tenant context' });
  }
}

function requireRole(...roles: string[]) {
  return (req: AuthRequest, res: Response, next: NextFunction) => {
    const role = (req as any).dbUser?.role || req.user?.role;
    if (role === 'SUPER_ADMIN' || roles.includes(role)) return next();
    return res.status(403).json({ error: 'Insufficient permissions' });
  };
}

const tid = (req: AuthRequest): string => (req as any).tenantId;

/**
 * Column list for member queries, with the `photo` bytea column removed.
 *
 * Profile pictures are stored in Postgres (up to 1MB each). A list of 50
 * members selecting `*` would therefore transfer up to 50MB per request, so
 * list and detail reads must never include the binary column -- images are
 * fetched separately from GET /members/:id/photo. The column list is read from
 * the database once and cached, so this stays correct if the schema changes.
 */
let memberColumnsCache: string[] | null = null;
async function memberColumns(): Promise<string[]> {
  if (!memberColumnsCache) {
    const info = await db('members').columnInfo();
    memberColumnsCache = Object.keys(info).filter((c) => c !== 'photo');
  }
  return memberColumnsCache;
}

/** Reports whether a photo exists without transferring its bytes. */
const hasPhotoColumn = () => db.raw('(photo IS NOT NULL) as "hasPhoto"');

/** Maps image validation failures onto their intended HTTP status. */
function handleImageError(error: unknown, res: Response, fallback: string): void {
  if (error instanceof ImageValidationError) {
    res.status(error.status).json({ error: error.message });
    return;
  }
  console.error(`${fallback}:`, error);
  res.status(500).json({ error: fallback });
}

/** Sends a stored image blob with correct type and caching headers. */
function sendImage(
  res: Response,
  raw: Buffer | Uint8Array,
  mimeType?: string | null,
  updatedAt?: Date | string | null,
): void {
  const buf = Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
  res.setHeader('Content-Type', mimeType || sniffMimeType(buf) || 'image/jpeg');
  res.setHeader('Content-Length', String(buf.length));
  // "private": these images sit behind authentication and can be personal
  // data, so shared proxies must not cache them. The ETag lets a browser skip
  // re-downloading an unchanged image.
  res.setHeader('Cache-Control', 'private, max-age=300');
  if (updatedAt) {
    res.setHeader('ETag', `W/"${new Date(updatedAt).getTime()}"`);
  }
  res.end(buf);
}

router.use(resolveTenant);
router.use(churchAccess);

/* ------------------------------------------------------------------ */
/* Members                                                            */
/* ------------------------------------------------------------------ */
/* --- Groups (cells, zones, house fellowships) ------------------------ */

/**
 * The groups a church divides its congregation into.
 *
 * A member belongs to exactly ONE group, which is what separates this from
 * ministries: a member may serve in the choir and the ushers, but lives in one
 * cell. That rule is enforced by storing the group on the member record rather
 * than in a join table, so the database cannot hold a state the church says is
 * impossible.
 */
router.get('/groups', async (req: AuthRequest, res) => {
  try {
    const tenantId = tid(req);
    const data = await db('church_groups')
      .where({ tenantId })
      .orderBy('sortOrder', 'asc')
      .orderBy('name', 'asc');

    // Membership counts, so an admin can see an empty group or an overloaded
    // one without opening each in turn. The names travel with the count so the
    // table can show who is actually in each group instead of an unexplained
    // number.
    const softDelete = await memberSupportsSoftDelete(db);
    const groupPhotoFlag = await memberHasPhotoSelect(db);
    let groupMemberQuery = excludeDeletedMembers(
      db('members').where({ tenantId }).whereNotNull('groupId').select('id', 'firstName', 'lastName', 'groupId'),
      softDelete,
    );
    if (groupPhotoFlag) groupMemberQuery = groupMemberQuery.select(groupPhotoFlag.expression);
    const members = await groupMemberQuery;
    const byGroup = new Map<string, any[]>();
    for (const m of members as any[]) {
      const key = String(m.groupId);
      if (!byGroup.has(key)) byGroup.set(key, []);
      byGroup.get(key)!.push(m);
    }

    res.json({
      data: (data as any[]).map((g) => {
        const roster = byGroup.get(g.id) || [];
        return {
          ...groupWithMeetingDays(g),
          memberCount: roster.length,
          memberNames: roster.map((m) => memberLabel(m)),
          memberPreviews: roster.slice(0, 3).map((m) => ({ id: m.id, name: memberLabel(m), hasPhoto: Boolean(m.hasPhoto) })),
        };
      }),
    });
  } catch (error) {
    console.error('List groups error:', error);
    res.status(500).json({ error: 'Failed to fetch groups' });
  }
});

/**
 * Reads a boolean column that different database drivers return differently.
 *
 * Postgres gives a real boolean, MySQL gives 1/0, and a value round-tripped
 * through JSON can arrive as the string "false". Comparing with `!== false`
 * alone therefore treated a MySQL 0 as active, and retired groups were still
 * offered on the member form.
 */
function isTruthyFlag(value: unknown, whenMissing = true): boolean {
  if (value === null || value === undefined) return whenMissing;
  if (typeof value === 'boolean') return value;
  if (typeof value === 'number') return value !== 0;
  const text = String(value).trim().toLowerCase();
  if (['false', '0', 'no', 'off', ''].includes(text)) return false;
  return true;
}

/**
 * Just id and name, for the single-select on the member form.
 *
 * Retired groups stay on the members already in them but are not offered for
 * new members. `?includeId=` keeps one specific group in the list even when it
 * is retired, so editing a member who is still in it cannot blank their group.
 * Sent with `no-store`: the member form refetches this every time it opens, and
 * a group created seconds earlier must appear immediately.
 */
router.get('/groups/options', async (req: AuthRequest, res) => {
  try {
    const rows = await db('church_groups')
      .where({ tenantId: tid(req) })
      .orderBy('sortOrder', 'asc')
      .orderBy('name', 'asc')
      .select('id', 'name', 'active');

    const keepId = req.query.includeId ? String(req.query.includeId) : '';

    res.setHeader('Cache-Control', 'no-store');
    res.json({
      data: (rows as any[])
        .filter((r) => isTruthyFlag(r.active) || String(r.id) === keepId)
        .map((r) => ({
          value: r.id,
          label: isTruthyFlag(r.active) ? r.name : `${r.name} (inactive)`,
        })),
    });
  } catch (error) {
    console.error('Group options error:', error);
    res.status(500).json({ error: 'Failed to fetch groups' });
  }
});

async function groupLeaderAccount(tenantId: string, uid: unknown) {
  if (!uid) return null;
  return db('users').where({ uid: String(uid), tenantId, status: 'active' }).whereIn('role', ['MEMBER','GROUP_LEADER']).select('uid', 'name', 'role').first();
}

async function ministryLeaderAccount(tenantId: string, uid: unknown) {
  if (!uid) return null;
  return db('users').where({ uid: String(uid), tenantId, status: 'active' }).whereIn('role', ['MEMBER', 'MINISTRY_LEADER']).select('uid', 'name', 'role').first();
}

/** Promote a member account when an administrator assigns it to lead a unit. */
async function promoteMemberAccountRole(trx: any, tenantId: string, leader: any, role: 'GROUP_LEADER' | 'MINISTRY_LEADER') {
  if (!leader || leader.role !== 'MEMBER') return;
  await trx('users').where({ uid: leader.uid, tenantId, role: 'MEMBER' }).update({ role });
  if (await trx.schema.hasTable('user_tenant_roles')) {
    await trx('user_tenant_roles').where({ userId: leader.uid, tenantId }).update({ role });
  }
}

router.post('/groups', requireRole('CHURCH_ADMIN', 'PASTOR'), async (req: AuthRequest, res) => {
  let meetingDays: string[];
  try { meetingDays = normalizeMeetingDays(req.body?.meetingDays ?? req.body?.meetingDay); }
  catch (error) { return res.status(400).json({ error: (error as Error).message }); }
  try {
    const name = String(req.body?.name || '').trim();
    if (!name) return res.status(400).json({ error: 'Please enter a name for the group.' });
    if (name.length > 120) {
      return res.status(400).json({ error: 'A group name cannot be longer than 120 characters.' });
    }

    const duplicate = await db('church_groups')
      .where({ tenantId: tid(req) })
      .whereRaw('LOWER(name) = ?', [name.toLowerCase()])
      .first();
    if (duplicate) {
      return res.status(409).json({ error: `"${name}" is already one of your groups.` });
    }

    const leader = await groupLeaderAccount(tid(req), req.body?.leaderId);
    if (req.body?.leaderId && !leader) return res.status(400).json({ error: 'Choose an active member or Group Leader account from this church.' });
    const group = {
      id: genId('group'),
      tenantId: tid(req),
      name,
      description: req.body?.description || null,
      leaderId: leader?.uid || null,
      leaderName: leader?.name || req.body?.leaderName || null,
      meetingDay: meetingDays.join(', ') || null,
      meetingTime: req.body?.meetingTime || null,
      location: req.body?.location || null,
      sortOrder: Number(req.body?.sortOrder) || 0,
      active: isTruthyFlag(req.body?.active),
      createdAt: new Date(),
    };
    await db.transaction(async trx => {
      await trx('church_groups').insert(group);
      await promoteMemberAccountRole(trx, tid(req)!, leader, 'GROUP_LEADER');
    });
    // `memberCount` is part of the shape the groups table renders, so a newly
    // created group comes back in the same shape as a listed one.
    res.status(201).json({ ...groupWithMeetingDays(group), memberCount: 0 });
  } catch (error) {
    console.error('Create group error:', error);
    res.status(500).json({ error: 'Failed to create group' });
  }
});

router.put('/groups/:id', requireRole('CHURCH_ADMIN', 'PASTOR'), async (req: AuthRequest, res) => {
  let meetingDays: string[] | undefined;
  try {
    if ('meetingDays' in req.body || 'meetingDay' in req.body) {
      meetingDays = normalizeMeetingDays('meetingDays' in req.body ? req.body.meetingDays : req.body.meetingDay);
    }
  } catch (error) { return res.status(400).json({ error: (error as Error).message }); }
  try {
    const tenantId = tid(req);
    const existing = await db('church_groups').where({ id: req.params.id, tenantId }).first();
    if (!existing) return res.status(404).json({ error: 'Group not found' });

    const updates: any = {};
    let chosenLeader: any = null;
    if ('name' in req.body) {
      const name = String(req.body.name || '').trim();
      if (!name) return res.status(400).json({ error: 'Please enter a name for the group.' });
      updates.name = name;
    }
    for (const key of ['description', 'leaderId', 'leaderName', 'meetingTime', 'location']) {
      if (key in req.body) updates[key] = req.body[key] || null;
    }
    if ('leaderId' in req.body) {
      const leader = await groupLeaderAccount(tenantId, req.body.leaderId);
      if (req.body.leaderId && !leader) return res.status(400).json({ error: 'Choose an active member or Group Leader account from this church.' });
      chosenLeader = leader; updates.leaderId = leader?.uid || null; updates.leaderName = leader?.name || null;
    }
    if (meetingDays !== undefined) updates.meetingDay = meetingDays.join(', ') || null;
    if ('sortOrder' in req.body) updates.sortOrder = Number(req.body.sortOrder) || 0;
    if ('active' in req.body) updates.active = isTruthyFlag(req.body.active);

    if (Object.keys(updates).length) {
      await db.transaction(async trx => {
        await trx('church_groups').where({ id: req.params.id, tenantId }).update(updates);
        await promoteMemberAccountRole(trx, tenantId, chosenLeader, 'GROUP_LEADER');
      });
    }

    // Members carry the group name for display, so a rename has to reach them
    // or the register will keep showing a name that no longer exists.
    if (updates.name && updates.name !== existing.name) {
      await db('members').where({ tenantId, groupId: existing.id }).update({ groupName: updates.name });
    }
    res.json({ success: true });
  } catch (error) {
    console.error('Update group error:', error);
    res.status(500).json({ error: 'Failed to update group' });
  }
});

router.delete('/groups/:id', requireRole('CHURCH_ADMIN', 'PASTOR'), async (req: AuthRequest, res) => {
  try {
    const tenantId = tid(req);
    const group = await db('church_groups').where({ id: req.params.id, tenantId }).first();
    if (!group) return res.status(404).json({ error: 'Group not found' });

    const [{ total } = { total: 0 }] = (await excludeDeletedMembers(
      db('members').where({ tenantId, groupId: group.id }).count({ total: '*' }),
      await memberSupportsSoftDelete(db),
    )) as any[];
    const held = Number(total) || 0;
    if (held > 0) {
      // Deleting would quietly empty the group column for real people. Say so
      // instead, and offer the reversible alternative.
      return res.status(409).json({
        error: `${held} member${held === 1 ? '' : 's'} still belong to this group. Move them first, or mark the group inactive instead of deleting it.`,
      });
    }

    await db('church_groups').where({ id: group.id, tenantId }).del();
    res.json({ success: true });
  } catch (error) {
    console.error('Delete group error:', error);
    res.status(500).json({ error: 'Failed to delete group' });
  }
});

/**
 * The people in one group, with enough contact detail for the group table and
 * for a leader to be able to reach them.
 */
router.get('/groups/:id/members', async (req: AuthRequest, res) => {
  try {
    const tenantId = tid(req);
    const group = await db('church_groups').where({ id: req.params.id, tenantId }).first();
    if (!group) return res.status(404).json({ error: 'Group not found' });

    const photoFlag = await memberHasPhotoSelect(db);
    let rosterQuery = excludeDeletedMembers(
      db('members')
        .where({ tenantId, groupId: group.id })
        .select('id', 'firstName', 'lastName', 'membershipId', 'membershipStatus', 'phone', 'email'),
      await memberSupportsSoftDelete(db),
    );
    if (photoFlag) rosterQuery = rosterQuery.select(photoFlag.expression);
    const rows = await rosterQuery
      .orderBy('lastName', 'asc')
      .orderBy('firstName', 'asc')
      .limit(5000);

    res.json({
      group: { id: group.id, name: group.name },
      total: rows.length,
      data: (rows as any[]).map((m) => ({ ...m, name: memberLabel(m) })),
    });
  } catch (error) {
    console.error('GET /groups/:id/members error:', error);
    res.status(500).json({ error: 'Failed to load this group\'s members' });
  }
});

/**
 * Add one or more existing members to a group. This is the admin-side
 * equivalent of editing each member record in turn -- useful when a whole cell
 * is being moved, or when a leader registers people on paper.
 */
router.post('/groups/:id/members', requireRole('CHURCH_ADMIN', 'PASTOR', 'SECRETARY'), async (req: AuthRequest, res) => {
  try {
    const tenantId = tid(req);
    const group = await db('church_groups').where({ id: req.params.id, tenantId }).first();
    if (!group) return res.status(404).json({ error: 'Group not found' });

    const requested: string[] = Array.isArray(req.body?.memberIds)
      ? req.body.memberIds.map((v: any) => String(v))
      : req.body?.memberId
        ? [String(req.body.memberId)]
        : [];
    const ids = [...new Set(requested.filter(Boolean))];
    if (!ids.length) return res.status(400).json({ error: 'Choose at least one member to add.' });
    if (ids.length > 500) return res.status(400).json({ error: 'Add at most 500 members at a time.' });

    const members = await excludeDeletedMembers(db('members').where({ tenantId }).whereIn('id', ids).select('id'), await memberSupportsSoftDelete(db));
    if (members.length !== ids.length) {
      return res.status(400).json({ error: 'One or more chosen members are not in this church.' });
    }

    await db('members')
      .where({ tenantId })
      .whereIn('id', ids)
      .update({ groupId: group.id, groupName: group.name });

    res.json({
      success: true,
      added: ids.length,
      message: `${ids.length} member${ids.length === 1 ? '' : 's'} added to ${group.name}.`,
    });
  } catch (error) {
    console.error('POST /groups/:id/members error:', error);
    res.status(500).json({ error: 'Failed to add members to this group' });
  }
});

/** Remove a member from a group without deleting the person's record. */
router.delete('/groups/:id/members/:memberId', requireRole('CHURCH_ADMIN', 'PASTOR', 'SECRETARY'), async (req: AuthRequest, res) => {
  try {
    const tenantId = tid(req);
    const group = await db('church_groups').where({ id: req.params.id, tenantId }).first();
    if (!group) return res.status(404).json({ error: 'Group not found' });

    const member = await excludeDeletedMembers(db('members').where({ id: req.params.memberId, tenantId, groupId: group.id }), await memberSupportsSoftDelete(db)).first();
    if (!member) return res.status(404).json({ error: 'That member is not in this group.' });

    await db('members').where({ id: member.id, tenantId }).update({ groupId: null, groupName: null });
    res.json({ success: true, message: `${memberLabel(member)} was removed from ${group.name}.` });
  } catch (error) {
    console.error('DELETE /groups/:id/members error:', error);
    res.status(500).json({ error: 'Failed to remove this member from the group' });
  }
});

/* --- Statistical returns for ministries, groups and departments ----- */

/**
 * Every figure on a return is counted from records the church already keeps.
 * Nothing here reads a number that somebody typed onto a statistics sheet.
 *
 * The queries below are the other half of `lib/unitStatistics.ts`: that module
 * says what each figure means and where its underlying fact is recorded, and
 * this one does the counting. Each figure also has a matching drill-down that
 * returns the very rows it counted, so a leader who doubts a number can see the
 * names behind it and go and correct the record itself.
 */

/**
 * Resolve a unit and confirm it belongs to this church.
 *
 * Ministries and departments share the `ministries` table, separated by its
 * `type` column; groups are their own table. Everything below goes through here
 * so no endpoint can be talked into reading another church's figures by passing
 * an id from elsewhere.
 */
async function loadUnit(tenantId: string, unitType: string, unitId: string): Promise<any | null> {
  if (!UNIT_TYPES.includes(unitType as UnitType)) return null;

  if (unitType === 'group') {
    const row = await db('church_groups').where({ id: unitId, tenantId }).first();
    return row ? { ...row, unitType: 'group' } : null;
  }

  const row = await db('ministries').where({ id: unitId, tenantId }).first();
  if (!row) return null;
  // A ministry row's own `type` decides which of the two it is, so a department
  // cannot be addressed as a ministry or the other way round.
  const actual = (row.type || 'ministry') === 'department' ? 'department' : 'ministry';
  if (actual !== unitType) return null;
  return { ...row, unitType: actual };
}

/**
 * The members whose records feed this unit's return.
 *
 * For a group that is everyone whose member record names it; for a ministry or
 * department it is the roster. Members whose standing has ended are kept in the
 * list deliberately: a member who died or transferred out during the period
 * must still be counted in that period's figures.
 */
async function unitMemberIds(tenantId: string, unit: any): Promise<string[]> {
  const supported = await memberSupportsSoftDelete(db);
  if (unit.unitType === 'group') {
    const rows = await excludeDeletedMembers(
      db('members').where({ tenantId, groupId: unit.id }).select('id'),
      supported,
    );
    return rows.map((r: any) => r.id);
  }
  let roster = db('ministry_members').where({ tenantId, ministryId: unit.id }).select('memberId');
  if (supported) {
    roster = roster.whereNotIn('memberId', db('members').where({ tenantId }).whereNotNull('deletedAt').select('id'));
  }
  const rows = await roster;
  return rows.map((r: any) => r.memberId).filter(Boolean);
}

/** Display name for a member row. */
const memberLabel = (m: any): string =>
  `${m?.firstName || ''} ${m?.lastName || ''}`.trim() || m?.membershipId || 'Unnamed member';

/**
 * Members of this unit carrying a dated milestone inside the period.
 *
 * One query shape serves conversion, both baptisms and transfers in, since each
 * is simply a date on the member record.
 */
async function membersWithMilestone(
  tenantId: string,
  memberIds: string[],
  column: string,
  from: Date,
  to: Date,
  extraColumns: string[] = [],
): Promise<any[]> {
  if (!memberIds.length) return [];
  const query = db('members')
    .where({ tenantId })
    .whereIn('id', memberIds)
    .whereNotNull(column)
    .whereBetween(column, [from, to])
    .select('id', 'firstName', 'lastName', 'membershipId', column, ...extraColumns)
    .orderBy(column, 'desc');
  return excludeDeletedMembers(query, await memberSupportsSoftDelete(db));
}

/**
 * Changes of standing recorded inside the period.
 *
 * Read from the history rather than from the member record, because the record
 * only holds how things stand now. Without the history, a member who died in
 * March would go on being counted as a death in every later period.
 */
async function statusChanges(
  tenantId: string,
  memberIds: string[],
  kind: string,
  toStatus: string,
  from: Date,
  to: Date,
  fromStatus?: string,
): Promise<any[]> {
  if (!memberIds.length) return [];
  let q = db('member_status_history')
    .where({ tenantId, kind, toStatus })
    .whereIn('memberId', memberIds)
    .whereBetween('changedAt', [from, to]);
  if (fromStatus) q = q.where({ fromStatus });
  return q.orderBy('changedAt', 'desc');
}

/**
 * Communion attendance by members of this unit.
 *
 * Counted from attendance at services marked as communion, which is the only
 * honest way to get this figure: the church already takes attendance at those
 * services, and asking anyone to also type a total would invite the two to
 * disagree.
 */
async function communionAttendance(
  tenantId: string,
  memberIds: string[],
  from: Date,
  to: Date,
): Promise<any[]> {
  if (!memberIds.length) return [];
  return db('event_attendance as a')
    .join('events as e', 'e.id', 'a.eventId')
    .where('a.tenantId', tenantId)
    .whereIn('a.memberId', memberIds)
    .whereBetween('e.startTime', [from, to])
    // Either flag identifies a communion service: the explicit checkbox on the
    // event, or the category, so churches that already categorise their
    // services get the figure without re-tagging anything.
    .where((b: any) => b.where('e.isCommunion', true).orWhere('e.category', 'communion'))
    .select(
      'a.id as attendanceId',
      'a.memberId',
      'a.checkInAt',
      'e.id as eventId',
      'e.title as eventTitle',
      'e.startTime',
    )
    .orderBy('e.startTime', 'desc');
}

/** Visits logged against this unit or its members. */
async function unitVisits(
  tenantId: string,
  unit: any,
  memberIds: string[],
  role: string,
  from: Date,
  to: Date,
): Promise<any[]> {
  return db('pastoral_visits')
    .where({ tenantId, visitorRole: role })
    .whereBetween('visitDate', [from, to])
    // A visit counts for the unit if it was logged against the unit itself, or
    // against one of its members.
    .where((b: any) => {
      b.where((inner: any) => inner.where({ unitType: unit.unitType, unitId: unit.id }));
      if (memberIds.length) b.orWhereIn('memberId', memberIds);
    })
    .orderBy('visitDate', 'desc');
}

/** Interventional support paid to members of this unit. */
async function supportPayments(
  tenantId: string,
  memberIds: string[],
  from: Date,
  to: Date,
): Promise<any[]> {
  if (!memberIds.length) return [];
  return db('expenses')
    .where({ tenantId, supportType: 'interventional' })
    .whereIn('beneficiaryMemberId', memberIds)
    .whereBetween('date', [from, to])
    .orderBy('date', 'desc');
}

/** Meetings of this unit with attendance logged in the period. */
async function unitMeetings(tenantId: string, unit: any, from: Date, to: Date): Promise<any[]> {
  return db('ministry_attendance')
    .where({ tenantId, ministryId: unit.id })
    .whereBetween('sessionDate', [from, to])
    .orderBy('sessionDate', 'desc');
}

/** Converts credited to members of this unit. */
async function soulsWonBy(
  tenantId: string,
  memberIds: string[],
  from: Date,
  to: Date,
): Promise<any[]> {
  if (!memberIds.length) return [];
  return excludeDeletedMembers(db('members')
    .where({ tenantId })
    // The figure follows the member who did the winning, not the unit the
    // convert happened to join -- which is what makes it different from "new
    // converts" and worth reporting separately.
    .whereIn('wonByMemberId', memberIds)
    .whereNotNull('convertDate')
    .whereBetween('convertDate', [from, to])
    .select('id', 'firstName', 'lastName', 'membershipId', 'convertDate', 'wonByName')
    .orderBy('convertDate', 'desc'), await memberSupportsSoftDelete(db));
}

/**
 * The standing figures: how the unit is, as at the end of the period.
 */
async function standingFigures(tenantId: string, unit: any): Promise<Record<string, number>> {
  const figures: Record<string, number> = {};
  const supported = await memberSupportsSoftDelete(db);

  if (unit.unitType === 'group') {
    const [{ count: total } = { count: 0 }] = await excludeDeletedMembers(db('members')
      .where({ tenantId, groupId: unit.id })
      .whereNotIn('membershipStatus', ['deceased', 'transferred'])
      .count({ count: '*' }), supported);
    figures.totalMembership = Number(total) || 0;

    // A group's officer is its leader, where one is named.
    figures.officers = unit.leaderId || unit.leaderName ? 1 : 0;

    const [{ count: holders } = { count: 0 }] = await excludeDeletedMembers(db('members')
      .where({ tenantId, groupId: unit.id })
      .whereNotIn('membershipStatus', ['deceased', 'transferred'])
      .whereNotNull('office')
      .whereNot({ office: '' })
      .count({ count: '*' }), supported);
    figures.otherOfficeHolders = Math.max(0, (Number(holders) || 0) - figures.officers);
    return figures;
  }

  const roster = await db('ministry_members')
    .where({ tenantId, ministryId: unit.id })
    .whereNot({ status: 'inactive' })
    .select('memberId', 'role');

  figures.totalMembership = roster.length;
  // Anyone on the roster whose role is something other than plain member is an
  // officer of the unit.
  figures.officers = roster.filter(
    (r: any) => r.role && String(r.role).toLowerCase() !== 'member',
  ).length;

  const ids = roster.map((r: any) => r.memberId).filter(Boolean);
  if (ids.length) {
    const [{ count: holders } = { count: 0 }] = await excludeDeletedMembers(db('members')
      .where({ tenantId })
      .whereIn('id', ids)
      .whereNotNull('office')
      .whereNot({ office: '' })
      .count({ count: '*' }), supported);
    // Church offices held by members of the unit, over and above the unit's own
    // officers.
    figures.otherOfficeHolders = Math.max(0, (Number(holders) || 0) - figures.officers);
  } else {
    figures.otherOfficeHolders = 0;
  }
  return figures;
}

/**
 * All seventeen figures for one unit over one period, counted from the records.
 */
async function unitFigures(
  tenantId: string,
  unit: any,
  memberIds: string[],
  from: Date,
  to: Date,
): Promise<Record<string, number>> {
  const [
    standing,
    converts,
    water,
    spirit,
    transfersIn,
    transfersOut,
    backsliders,
    deaths,
    rehabilitated,
    meetings,
    souls,
    communion,
    elderVisits,
    ministerVisits,
    support,
  ] = await Promise.all([
    standingFigures(tenantId, unit),
    membersWithMilestone(tenantId, memberIds, 'convertDate', from, to),
    membersWithMilestone(tenantId, memberIds, 'waterBaptismDate', from, to),
    membersWithMilestone(tenantId, memberIds, 'holySpiritBaptismDate', from, to),
    membersWithMilestone(tenantId, memberIds, 'transferInDate', from, to),
    statusChanges(tenantId, memberIds, 'membership', 'transferred', from, to),
    statusChanges(tenantId, memberIds, 'engagement', 'backslider', from, to),
    statusChanges(tenantId, memberIds, 'membership', 'deceased', from, to),
    // Restoration is a specific transition, not a state: from backslider back
    // to active. Counting members who are merely active now would count most of
    // the church every period.
    statusChanges(tenantId, memberIds, 'engagement', 'active', from, to, 'backslider'),
    unitMeetings(tenantId, unit, from, to),
    soulsWonBy(tenantId, memberIds, from, to),
    communionAttendance(tenantId, memberIds, from, to),
    unitVisits(tenantId, unit, memberIds, 'presiding_elder', from, to),
    unitVisits(tenantId, unit, memberIds, 'minister', from, to),
    supportPayments(tenantId, memberIds, from, to),
  ]);

  return {
    ...standing,
    newConverts: converts.length,
    waterBaptism: water.length,
    holySpiritBaptism: spirit.length,
    transfersIn: transfersIn.length,
    transfersOut: transfersOut.length,
    backsliders: backsliders.length,
    deaths: deaths.length,
    convertsRehabilitated: rehabilitated.length,
    meetingsHeld: meetings.length,
    soulsWon: souls.length,
    lordsSupperAttendance: communion.length,
    presidingElderVisits: elderVisits.length,
    ministerVisitations: ministerVisits.length,
    interventionalSupport:
      Math.round(support.reduce((sum: number, e: any) => sum + (Number(e.amount) || 0), 0) * 100) / 100,
  };
}

/**
 * The individual records behind one figure.
 *
 * This is what makes a counted return trustworthy: every number can be opened,
 * and what comes back is the actual people, services, visits or payments that
 * produced it -- each with a link back to the record itself.
 */
async function unitRecords(
  tenantId: string,
  unit: any,
  memberIds: string[],
  metric: string,
  from: Date,
  to: Date,
): Promise<StatisticRecord[]> {
  const people = (rows: any[], column: string, origin: string, detail?: (r: any) => string | null) =>
    rows.map((r) => ({
      title: memberLabel(r),
      date: r[column] ? new Date(r[column]).toISOString() : null,
      value: 1,
      origin,
      detail: detail ? detail(r) : null,
      memberId: r.id,
      sourceId: r.id,
    }));

  const fromHistory = (rows: any[], origin: string) =>
    rows.map((r) => ({
      title: r.memberName || 'Member',
      date: r.changedAt ? new Date(r.changedAt).toISOString() : null,
      value: 1,
      origin,
      detail: r.fromStatus ? `Changed from ${r.fromStatus}` : r.notes || null,
      memberId: r.memberId,
      sourceId: r.id,
    }));

  switch (metric) {
    case 'newConverts':
      return people(
        await membersWithMilestone(tenantId, memberIds, 'convertDate', from, to, ['wonByName']),
        'convertDate',
        'Member record',
        (r) => (r.wonByName ? `Won by ${r.wonByName}` : null),
      );

    case 'waterBaptism':
      return people(
        await membersWithMilestone(tenantId, memberIds, 'waterBaptismDate', from, to),
        'waterBaptismDate',
        'Member record',
      );

    case 'holySpiritBaptism':
      return people(
        await membersWithMilestone(tenantId, memberIds, 'holySpiritBaptismDate', from, to),
        'holySpiritBaptismDate',
        'Member record',
      );

    case 'transfersIn':
      return people(
        await membersWithMilestone(tenantId, memberIds, 'transferInDate', from, to, ['transferredFrom']),
        'transferInDate',
        'Member record',
        (r) => (r.transferredFrom ? `From ${r.transferredFrom}` : null),
      );

    case 'transfersOut':
      return fromHistory(
        await statusChanges(tenantId, memberIds, 'membership', 'transferred', from, to),
        'Status history',
      );

    case 'backsliders':
      return fromHistory(
        await statusChanges(tenantId, memberIds, 'engagement', 'backslider', from, to),
        'Engagement tracking',
      );

    case 'deaths':
      return fromHistory(
        await statusChanges(tenantId, memberIds, 'membership', 'deceased', from, to),
        'Status history',
      );

    case 'convertsRehabilitated':
      return fromHistory(
        await statusChanges(tenantId, memberIds, 'engagement', 'active', from, to, 'backslider'),
        'Engagement tracking',
      );

    case 'soulsWon':
      return (await soulsWonBy(tenantId, memberIds, from, to)).map((r: any) => ({
        title: memberLabel(r),
        date: r.convertDate ? new Date(r.convertDate).toISOString() : null,
        value: 1,
        origin: 'Member record',
        detail: r.wonByName ? `Won by ${r.wonByName}` : null,
        memberId: r.id,
        sourceId: r.id,
      }));

    case 'meetingsHeld':
      return (await unitMeetings(tenantId, unit, from, to)).map((r: any) => ({
        title: r.title || 'Meeting',
        date: r.sessionDate ? new Date(r.sessionDate).toISOString() : null,
        value: 1,
        origin: 'Attendance session',
        detail: `${r.presentCount ?? 0} present of ${r.totalCount ?? 0}`,
        memberId: null,
        sourceId: r.id,
      }));

    case 'lordsSupperAttendance':
      return (await communionAttendance(tenantId, memberIds, from, to)).map((r: any) => ({
        title: r.eventTitle || 'Communion service',
        date: r.startTime ? new Date(r.startTime).toISOString() : null,
        value: 1,
        origin: 'Communion attendance',
        detail: 'One member partook',
        memberId: r.memberId,
        sourceId: r.eventId,
      }));

    case 'presidingElderVisits':
    case 'ministerVisitations': {
      const role = metric === 'presidingElderVisits' ? 'presiding_elder' : 'minister';
      return (await unitVisits(tenantId, unit, memberIds, role, from, to)).map((r: any) => ({
        title: r.visitorName || (role === 'minister' ? 'Minister' : 'Presiding elder'),
        date: r.visitDate ? new Date(r.visitDate).toISOString() : null,
        value: 1,
        origin: 'Visitation log',
        detail: [r.purpose, r.memberName ? `Visited ${r.memberName}` : null]
          .filter(Boolean)
          .join(' \u2014 ') || null,
        memberId: r.memberId || null,
        sourceId: r.id,
      }));
    }

    case 'interventionalSupport':
      return (await supportPayments(tenantId, memberIds, from, to)).map((r: any) => ({
        title: r.beneficiaryName || 'Member',
        date: r.date ? new Date(r.date).toISOString() : null,
        value: Number(r.amount) || 0,
        origin: 'Expense record',
        detail: r.description || r.category || null,
        memberId: r.beneficiaryMemberId || null,
        sourceId: r.id,
      }));

    default:
      // Standing figures have no list behind them: "which total membership?" has
      // no answer in the way "which baptisms?" does.
      return [];
  }
}

/**
 * Record a change in a member's standing.
 *
 * Called wherever a status actually changes, so the return is complete without
 * anyone filing the same fact twice. Never throws: failing to write a history
 * row must not fail the member edit that caused it.
 */
async function recordStatusChange(
  tenantId: string,
  member: any,
  kind: 'membership' | 'engagement',
  fromStatus: string | null,
  toStatus: string,
  changedBy?: string | null,
  when: Date = new Date(),
): Promise<void> {
  try {
    if (!member?.id || !toStatus || fromStatus === toStatus) return;

    const ministries = await db('ministry_members')
      .where({ tenantId, memberId: member.id })
      .select('ministryId');

    await db('member_status_history').insert({
      id: genId('hist'),
      tenantId,
      memberId: member.id,
      memberName: memberLabel(member),
      kind,
      fromStatus: fromStatus || null,
      toStatus,
      changedAt: when,
      changedBy: changedBy || null,
      notes: null,
      // The unit membership as it was at the time, so a past return is not
      // rewritten by a later change of group.
      groupId: member.groupId || null,
      ministryIds: JSON.stringify(ministries.map((m: any) => m.ministryId)),
      createdAt: new Date(),
    });
  } catch (error) {
    console.error('recordStatusChange error:', error);
  }
}

/**
 * GET /units  -- every ministry, department and group, for the unit picker.
 */
router.get('/units', async (req: AuthRequest, res) => {
  try {
    const tenantId = tid(req);
    const [ministries, groups] = await Promise.all([
      db('ministries').where({ tenantId }).select('id', 'name', 'type', 'leaderName', 'status'),
      db('church_groups').where({ tenantId }).select('id', 'name', 'leaderName', 'active'),
    ]);

    const units = [
      ...(ministries as any[]).map((m) => ({
        id: m.id,
        name: m.name,
        unitType: (m.type || 'ministry') === 'department' ? 'department' : 'ministry',
        leaderName: m.leaderName || null,
        active: m.status !== 'inactive',
      })),
      ...(groups as any[]).map((g) => ({
        id: g.id,
        name: g.name,
        unitType: 'group',
        leaderName: g.leaderName || null,
        active: g.active !== false,
      })),
    ].sort((a, b) => (a.name || '').localeCompare(b.name || ''));

    res.json({ data: units });
  } catch (error) {
    console.error('GET /units error:', error);
    res.status(500).json({ error: 'Failed to load ministries, departments and groups' });
  }
});

/**
 * GET /units/:unitType/:unitId/statistics  -- the statistical return.
 *
 * Accepts `from`, `to` and `q`. The comparison period is always the span of
 * equal length immediately preceding the one asked for, so a custom range is
 * compared against something meaningful rather than a calendar month.
 */
router.get('/units/:unitType/:unitId/statistics', async (req: AuthRequest, res) => {
  try {
    const tenantId = tid(req);
    const unit = await loadUnit(tenantId!, req.params.unitType, req.params.unitId);
    if (!unit) {
      return res.status(404).json({ error: 'That ministry, department or group could not be found.' });
    }

    const period = resolvePeriod(req.query.from as string, req.query.to as string);
    // What this return is measured against. The period just before is the
    // default because it is what most churches mean by "previous", but a
    // year-on-year comparison is the fairer reading for anything seasonal, and
    // a chosen pair of dates covers the rest.
    const mode = isComparisonMode(req.query.compare) ? req.query.compare : 'previous_period';
    const prior = comparisonPeriod(
      period,
      mode,
      req.query.compareFrom as string,
      req.query.compareTo as string,
    );
    const memberIds = await unitMemberIds(tenantId!, unit);

    const [current, previous] = await Promise.all([
      unitFigures(tenantId!, unit, memberIds, period.from, period.to),
      unitFigures(tenantId!, unit, memberIds, prior.from, prior.to),
    ]);

    const full = buildStatisticsTable(current, previous);

    res.json({
      unit: {
        id: unit.id,
        name: unit.name,
        unitType: unit.unitType,
        leaderName: unit.leaderName || null,
        memberCount: memberIds.length,
      },
      period: { from: period.from, to: period.to, days: periodDays(period) },
      previousPeriod: { from: prior.from, to: prior.to },
      // Named so the table can say what the second column actually is, rather
      // than leaving "previous" to be guessed at.
      comparison: {
        mode,
        label: comparisonModeLabel(mode),
        from: prior.from,
        to: prior.to,
        days: periodDays(prior),
      },
      // The summary and the coverage note are built from the unfiltered table:
      // narrowing the rows with the search box must not change the headline.
      summary: summarizeStatistics(full),
      coverage: coverage(full),
      data: filterStatisticRows(full, req.query.q as string),
    });
  } catch (error) {
    console.error('GET unit statistics error:', error);
    res.status(500).json({ error: 'Failed to build the statistics for this unit' });
  }
});

/**
 * GET /units/:unitType/:unitId/statistics/records/:metric
 *
 * The records behind one figure, so any number on the sheet can be traced to
 * the people and documents that produced it.
 */
router.get('/units/:unitType/:unitId/statistics/records/:metric', async (req: AuthRequest, res) => {
  try {
    const tenantId = tid(req);
    const unit = await loadUnit(tenantId!, req.params.unitType, req.params.unitId);
    if (!unit) {
      return res.status(404).json({ error: 'That ministry, department or group could not be found.' });
    }

    const metric = req.params.metric;
    const def = metricDefinition(metric);
    if (!def) return res.status(404).json({ error: 'Unknown figure.' });
    if (!isPeriodMetric(metric)) {
      return res.status(400).json({
        error: `\u201c${def.label}\u201d is a standing figure counted from the roster, so it has no list of events behind it.`,
      });
    }

    const period = resolvePeriod(req.query.from as string, req.query.to as string);
    const memberIds = await unitMemberIds(tenantId!, unit);
    let records = await unitRecords(tenantId!, unit, memberIds, metric, period.from, period.to);

    const search = String(req.query.q || '').trim().toLowerCase();
    if (search) {
      records = records.filter((r) =>
        `${r.title} ${r.detail || ''} ${r.origin}`.toLowerCase().includes(search));
    }

    // Pictures for the people behind the numbers, in one query rather than one
    // image request per row.
    const recordMemberIds = [...new Set(records.map((r: any) => r.memberId).filter(Boolean).map(String))];
    if (recordMemberIds.length) {
      const photoFlag = await memberHasPhotoSelect(db);
      if (photoFlag) {
        const people = await db('members')
          .where({ tenantId: tenantId! })
          .whereIn('id', recordMemberIds)
          .select('id', photoFlag.expression);
        const photoById = new Map((people as any[]).map((p) => [String(p.id), Boolean(p.hasPhoto)]));
        records = records.map((r: any) => ({ ...r, hasPhoto: r.memberId ? Boolean(photoById.get(String(r.memberId))) : false }));
      }
    }

    res.json({
      metric: def,
      period: { from: period.from, to: period.to },
      total: totalRecords(records),
      data: records,
    });
  } catch (error) {
    console.error('GET statistics records error:', error);
    res.status(500).json({ error: 'Failed to load the records behind this figure' });
  }
});

/**
 * GET /statistics/metrics  -- the catalogue, so the page describes each figure
 * exactly as the server counts it.
 */
router.get('/statistics/metrics', async (_req: AuthRequest, res) => {
  res.json({ data: STAT_METRICS });
});

/* --- Visitation log ------------------------------------------------- */

/**
 * Visits by the presiding elder and by ministers.
 *
 * A pastoral record in its own right, which the return then counts. Recorded
 * here rather than as a statistic so that the church keeps the useful part --
 * who was visited, when, and why -- instead of only a tally.
 */
router.get('/visits', async (req: AuthRequest, res) => {
  try {
    const tenantId = tid(req);
    const period = resolvePeriod(req.query.from as string, req.query.to as string);

    let q = db('pastoral_visits')
      .where({ tenantId })
      .whereBetween('visitDate', [period.from, period.to]);

    if (req.query.visitorRole) q = q.where({ visitorRole: String(req.query.visitorRole) });
    if (req.query.unitId) q = q.where({ unitId: String(req.query.unitId) });

    const search = String(req.query.q || '').trim();
    if (search) {
      q = q.where((b: any) =>
        b.whereILike('visitorName', `%${search}%`)
          .orWhereILike('memberName', `%${search}%`)
          .orWhereILike('unitName', `%${search}%`)
          .orWhereILike('purpose', `%${search}%`));
    }

    const rows = await excludeDeletedMembers(q.orderBy('visitDate', 'desc').limit(500), await memberSupportsSoftDelete(db));
    const memberIds = [...new Set((rows as any[]).map((r) => r.memberId).filter(Boolean).map(String))];
    let hasPhotoById = new Map<string, boolean>();
    if (memberIds.length) {
      const photoFlag = await memberHasPhotoSelect(db);
      if (photoFlag) {
        const people = await db('members').where({ tenantId }).whereIn('id', memberIds).select('id', photoFlag.expression);
        hasPhotoById = new Map((people as any[]).map((p) => [String(p.id), Boolean(p.hasPhoto)]));
      }
    }
    res.json({ data: (rows as any[]).map((r) => ({ ...r, hasPhoto: r.memberId ? Boolean(hasPhotoById.get(String(r.memberId))) : false })) });
  } catch (error) {
    console.error('GET /visits error:', error);
    res.status(500).json({ error: 'Failed to load the visitation log' });
  }
});

const VISITOR_ROLES = ['presiding_elder', 'minister', 'pastor', 'elder', 'other'];

router.post('/visits', requireRole('CHURCH_ADMIN', 'PASTOR', 'SECRETARY', 'MINISTRY_LEADER'), async (req: AuthRequest, res) => {
  try {
    const tenantId = tid(req);
    const role = String(req.body?.visitorRole || '');
    if (!VISITOR_ROLES.includes(role)) {
      return res.status(400).json({ error: 'Choose who paid the visit.' });
    }

    const visitDate = req.body?.visitDate ? new Date(req.body.visitDate) : new Date();
    if (Number.isNaN(visitDate.getTime())) {
      return res.status(400).json({ error: 'Enter a valid date for the visit.' });
    }
    // A visit is a record of something that happened; dating one ahead would put
    // it into a return before it took place.
    if (visitDate.getTime() > Date.now() + 60 * 1000) {
      return res.status(400).json({ error: 'That date is in the future. Log the visit once it has happened.' });
    }

    // A visit has to be attached to something, or it can never appear on a
    // return.
    let unit: any = null;
    if (req.body?.unitType && req.body?.unitId) {
      unit = await loadUnit(tenantId!, String(req.body.unitType), String(req.body.unitId));
      if (!unit) return res.status(400).json({ error: 'That ministry, department or group could not be found.' });
    }

    let member: any = null;
    if (req.body?.memberId) {
      member = await db('members').where({ id: req.body.memberId, tenantId }).first();
      if (!member) return res.status(400).json({ error: 'That member is not in this church.' });
    }

    if (!unit && !member) {
      return res.status(400).json({
        error: 'Say who or what was visited \u2014 a ministry, department or group, or a member.',
      });
    }

    const row = {
      id: genId('visit'),
      tenantId,
      visitDate,
      visitorRole: role,
      visitorName: req.body?.visitorName || null,
      purpose: req.body?.purpose || null,
      notes: req.body?.notes || null,
      unitType: unit?.unitType || null,
      unitId: unit?.id || null,
      unitName: unit?.name || null,
      memberId: member?.id || null,
      memberName: member ? memberLabel(member) : null,
      recordedBy: req.user?.uid || null,
      createdAt: new Date(),
    };

    await db('pastoral_visits').insert(row);
    await logActivity(req, 'VISIT_LOGGED', 'pastoral_visits', row.id);
    res.status(201).json({ ...row, success: true });
  } catch (error) {
    console.error('POST /visits error:', error);
    res.status(500).json({ error: 'Failed to log this visit' });
  }
});

router.put('/visits/:id', requireRole('CHURCH_ADMIN', 'PASTOR', 'SECRETARY', 'MINISTRY_LEADER'), async (req: AuthRequest, res) => {
  try {
    const tenantId = tid(req);
    const existing = await db('pastoral_visits').where({ id: req.params.id, tenantId }).first();
    if (!existing) return res.status(404).json({ error: 'That visit could not be found.' });

    const updates: any = {};
    if ('visitorName' in req.body) updates.visitorName = req.body.visitorName || null;
    if ('purpose' in req.body) updates.purpose = req.body.purpose || null;
    if ('notes' in req.body) updates.notes = req.body.notes || null;
    if ('visitorRole' in req.body) {
      if (!VISITOR_ROLES.includes(String(req.body.visitorRole))) {
        return res.status(400).json({ error: 'Choose who paid the visit.' });
      }
      updates.visitorRole = req.body.visitorRole;
    }
    if ('visitDate' in req.body) {
      const when = new Date(req.body.visitDate);
      if (Number.isNaN(when.getTime())) return res.status(400).json({ error: 'Enter a valid date for the visit.' });
      updates.visitDate = when;
    }

    if (!Object.keys(updates).length) {
      return res.status(400).json({ error: 'Nothing was supplied to change.' });
    }

    await db('pastoral_visits').where({ id: req.params.id, tenantId }).update(updates);
    await logActivity(req, 'VISIT_UPDATED', 'pastoral_visits', req.params.id);
    res.json({ ...existing, ...updates, success: true });
  } catch (error) {
    console.error('PUT /visits/:id error:', error);
    res.status(500).json({ error: 'Failed to update this visit' });
  }
});

router.delete('/visits/:id', requireRole('CHURCH_ADMIN', 'PASTOR', 'SECRETARY'), async (req: AuthRequest, res) => {
  try {
    const tenantId = tid(req);
    const existing = await db('pastoral_visits').where({ id: req.params.id, tenantId }).first();
    if (!existing) return res.status(404).json({ error: 'That visit could not be found.' });

    await db('pastoral_visits').where({ id: req.params.id, tenantId }).del();
    await logActivity(req, 'VISIT_DELETED', 'pastoral_visits', req.params.id);
    res.json({ success: true, message: 'The visit was removed from the log.' });
  } catch (error) {
    console.error('DELETE /visits/:id error:', error);
    res.status(500).json({ error: 'Failed to remove this visit' });
  }
});

/* --- Church registers ------------------------------------------------ */

/**
 * The registers: the new converts class, the two baptisms, transfers in and
 * out, marriages, births, children's dedications, deaths, and changes of office.
 *
 * Each register is a door onto facts that already have a home. A baptism
 * entered here sets `waterBaptismDate` on the member, which is the same column
 * the statistical return counts, so the register and the return can never
 * disagree. Nothing here keeps its own tally.
 *
 * Four registers need storage of their own, because none of them is a single
 * fact about a single member: the converts class, marriages (two people), births
 * and dedications (a child who may have no record yet), and office changes (a
 * history, where a member record can only hold the office held now).
 */

const REGISTER_WRITE_ROLES = ['CHURCH_ADMIN', 'PASTOR', 'SECRETARY'];

/** The registers kept in a table of their own, and the table that holds each. */
const REGISTER_TABLES: Record<string, string> = {
  marriage: 'marriages',
  birth: 'births',
  child_dedication: 'dedications',
  promotion: 'office_changes',
  demotion: 'office_changes',
};

/** Reads a request date bound, returning undefined when absent or unreadable. */
function dateBound(raw: any, endOfDay = false): Date | undefined {
  if (!raw) return undefined;
  const when = new Date(String(raw));
  if (Number.isNaN(when.getTime())) return undefined;
  if (endOfDay) when.setHours(23, 59, 59, 999);
  else when.setHours(0, 0, 0, 0);
  return when;
}

function isoOf(value: any): string | null {
  if (!value) return null;
  const when = new Date(value);
  return Number.isNaN(when.getTime()) ? null : when.toISOString();
}

/** Drops the empty particulars so a row never shows a labelled blank. */
function particulars(pairs: Array<[string, any]>): Array<{ label: string; value: string }> {
  return pairs
    .filter(([, value]) => value !== null && value !== undefined && String(value).trim() !== '')
    .map(([label, value]) => ({
      label,
      value: value instanceof Date ? value.toISOString() : String(value),
    }));
}

/** Members carrying a date in the given milestone column, newest first. */
async function milestoneRows(
  tenantId: string,
  dateField: string,
  from?: Date,
  to?: Date,
): Promise<any[]> {
  const q = db('members').where({ tenantId }).whereNotNull(dateField);
  if (from) q.where(dateField, '>=', from);
  if (to) q.where(dateField, '<=', to);
  return excludeDeletedMembers(q.orderBy(dateField, 'desc').limit(1000), await memberSupportsSoftDelete(db));
}

/**
 * How many papers are attached to each entry, in one query rather than one per
 * row, so a register of two hundred baptisms does not become two hundred
 * queries just to show a paperclip.
 */
async function documentCounts(
  tenantId: string,
  register: string,
  entryIds: string[],
): Promise<Map<string, number>> {
  const counts = new Map<string, number>();
  if (!entryIds.length) return counts;
  const rows = await db('register_documents')
    .where({ tenantId, register })
    .whereIn('entryId', entryIds)
    .select('entryId')
    .count({ total: '*' })
    .groupBy('entryId');
  for (const row of rows as any[]) {
    counts.set(row.entryId, Number(row.total) || 0);
  }
  return counts;
}

/** A member's children as an array, whatever state the JSON column is in. */
function parseChildren(raw: any): any[] {
  try {
    const value = typeof raw === 'string' ? JSON.parse(raw) : raw;
    return Array.isArray(value) ? value : [];
  } catch {
    return [];
  }
}

const sameName = (a: any, b: any) =>
  String(a || '').trim().toLowerCase() === String(b || '').trim().toLowerCase();

/**
 * Parent names for a batch of register rows.
 *
 * Older rows (and rows written before the parent's name was copied onto the
 * entry) can carry a parentMemberId but no parentName. Reading the name from
 * the member record at display time means the register never shows "Child of
 * undefined" or a blank parent simply because the two parts of the system were
 * introduced at different times.
 */
async function parentNamesFor(
  tenantId: string,
  rows: any[],
  field = 'parentMemberId',
): Promise<Map<string, string>> {
  const ids = [...new Set(rows.map((r) => r?.[field]).filter(Boolean).map(String))];
  if (!ids.length) return new Map();
  const parents = await db('members')
    .where({ tenantId })
    .whereIn('id', ids)
    .select('id', 'firstName', 'lastName', 'membershipId');
  return new Map((parents as any[]).map((m) => [m.id, memberLabel(m)]));
}

/**
 * Reads one register out of the tables that own its facts.
 *
 * The `origin` on every entry names the place the row was read from, so a
 * leader querying a figure can see it was not typed into a register of its own.
 */
async function readRegister(
  tenantId: string,
  key: RegisterKey,
  from?: Date,
  to?: Date,
): Promise<RegisterEntry[]> {
  const withCounts = async (entries: RegisterEntry[]): Promise<RegisterEntry[]> => {
    const counts = await documentCounts(tenantId, key, entries.map((e) => e.id));
    const memberIds = [...new Set(entries.map((e: any) => e.memberId).filter(Boolean).map(String))];
    const photoById = new Map<string, boolean>();
    if (memberIds.length) {
      const photoFlag = await memberHasPhotoSelect(db);
      if (photoFlag) {
        const people = await db('members').where({ tenantId }).whereIn('id', memberIds).select('id', photoFlag.expression);
        for (const person of people as any[]) photoById.set(String(person.id), Boolean(person.hasPhoto));
      }
    }
    return entries.map((e: any) => ({
      ...e,
      documentCount: counts.get(e.id) || 0,
      hasPhoto: e.memberId ? Boolean(photoById.get(String(e.memberId))) : false,
    }));
  };

  if (key === 'converts') {
    const rows = await milestoneRows(tenantId, 'convertDate', from, to);
    const ids = rows.map((r) => r.id);
    const classes = ids.length
      ? await db('convert_classes').where({ tenantId }).whereIn('memberId', ids)
      : [];
    const groups = await db('convert_class_groups').where({ tenantId });
    const groupName = new Map<string, string>(groups.map((g: any) => [g.id, g.name]));
    const byMember = new Map<string, any>(classes.map((c: any) => [c.memberId, c]));
    return withCounts(
      rows.map((r) => {
        const cls = byMember.get(r.id);
        const finished = cls?.completedDate;
        const className = cls?.convertClassId
          ? groupName.get(cls.convertClassId) || cls?.className
          : cls?.className;
        return {
          id: r.id,
          memberId: r.id,
          memberName: memberLabel(r),
          date: isoOf(r.convertDate),
          detail: className
            ? `${className}${finished ? ' \u2014 completed' : ' \u2014 in class'}`
            : 'Not yet enrolled in a class',
          particulars: particulars([
            ['Won by', r.wonByName || r.wonByMemberId],
            ['Class', className],
            ['Class started', isoOf(cls?.startDate)],
            ['Class completed', isoOf(finished)],
            ['Counsellor', cls?.counsellorName],
            ['Standing', r.membershipStatus],
          ]),
          origin: cls ? 'Member record and new converts class' : 'Member record',
          notes: cls?.notes || null,
        };
      }),
    );
  }

  if (key === 'water_baptism') {
    const rows = await milestoneRows(tenantId, 'waterBaptismDate', from, to);
    return withCounts(
      rows.map((r) => ({
        id: r.id,
        memberId: r.id,
        memberName: memberLabel(r),
        date: isoOf(r.waterBaptismDate),
        detail: `Certificate: ${certificateStatusLabel(r.baptismCertificateStatus)}`,
        particulars: particulars([
          ['Officiating minister', r.baptismOfficiant],
          ['Place', r.baptismVenue],
          ['Certificate', certificateStatusLabel(r.baptismCertificateStatus)],
          ['Group', r.groupName],
        ]),
        origin: 'Member record',
        notes: null,
        certificateStatus: r.baptismCertificateStatus || null,
      })),
    );
  }

  if (key === 'holy_spirit_baptism') {
    const rows = await milestoneRows(tenantId, 'holySpiritBaptismDate', from, to);
    return withCounts(
      rows.map((r) => ({
        id: r.id,
        memberId: r.id,
        memberName: memberLabel(r),
        date: isoOf(r.holySpiritBaptismDate),
        detail: r.holySpiritOccasion || 'Holy Spirit baptism',
        particulars: particulars([
          ['Occasion', r.holySpiritOccasion],
          ['Minister present', r.baptismOfficiant],
          ['Group', r.groupName],
        ]),
        origin: 'Member record',
        notes: null,
      })),
    );
  }

  if (key === 'transfer_in') {
    const rows = await milestoneRows(tenantId, 'transferInDate', from, to);
    return withCounts(
      rows.map((r) => ({
        id: r.id,
        memberId: r.id,
        memberName: memberLabel(r),
        date: isoOf(r.transferInDate),
        detail: r.transferredFrom ? `From ${r.transferredFrom}` : 'Transferred in',
        particulars: particulars([
          ['Transferred from', r.transferredFrom],
          ['Standing', r.membershipStatus],
          ['Group', r.groupName],
        ]),
        origin: 'Member record',
        notes: null,
      })),
    );
  }

  if (key === 'transfer_out') {
    const rows = await milestoneRows(tenantId, 'transferOutDate', from, to);
    return withCounts(
      rows.map((r) => ({
        id: r.id,
        memberId: r.id,
        memberName: memberLabel(r),
        date: isoOf(r.transferOutDate),
        detail: r.transferredTo ? `To ${r.transferredTo}` : 'Transferred out',
        particulars: particulars([
          ['Transferred to', r.transferredTo],
          ['Standing', r.membershipStatus],
          ['Group at the time', r.groupName],
        ]),
        origin: 'Member record and status history',
        notes: null,
      })),
    );
  }

  if (key === 'death') {
    const rows = await milestoneRows(tenantId, 'dateOfDeath', from, to);
    return withCounts(
      rows.map((r) => ({
        id: r.id,
        memberId: r.id,
        memberName: memberLabel(r),
        date: isoOf(r.dateOfDeath),
        detail: r.causeOfDeath || 'Passed on',
        particulars: particulars([
          ['Cause', r.causeOfDeath],
          ['Funeral', isoOf(r.funeralDate)],
          ['Standing', r.membershipStatus],
          ['Group at the time', r.groupName],
        ]),
        origin: 'Member record and status history',
        notes: null,
      })),
    );
  }

  if (key === 'birth') {
    const q = db('births').where({ tenantId }).whereNotNull('dateOfBirth');
    if (from) q.where('dateOfBirth', '>=', from);
    if (to) q.where('dateOfBirth', '<=', to);
    const rows = await q.orderBy('dateOfBirth', 'desc').limit(1000);
    const parentNames = await parentNamesFor(tenantId, rows);
    return withCounts(
      rows.map((r: any) => ({
        id: r.id,
        memberId: r.parentMemberId || null,
        memberName: r.childName || 'Unnamed child',
        date: isoOf(r.dateOfBirth),
        detail: (r.parentName || parentNames.get(r.parentMemberId)) ? `Child of ${r.parentName || parentNames.get(r.parentMemberId)}` : 'Birth',
        particulars: particulars([
          ['Parent', r.parentName || parentNames.get(r.parentMemberId)],
          ['Other parent', r.secondParentName],
          ['Sex', r.gender],
          ['Place of birth', r.placeOfBirth],
        ]),
        origin: 'Birth register and parent record',
        notes: r.notes || null,
        linkLabel: 'Parent record',
      })),
    );
  }

  if (key === 'child_dedication') {
    const q = db('dedications').where({ tenantId }).whereNotNull('dedicationDate');
    if (from) q.where('dedicationDate', '>=', from);
    if (to) q.where('dedicationDate', '<=', to);
    const rows = await q.orderBy('dedicationDate', 'desc').limit(1000);
    const parentNames = await parentNamesFor(tenantId, rows);
    return withCounts(
      rows.map((r: any) => ({
        id: r.id,
        memberId: r.parentMemberId || null,
        memberName: r.childName || 'Unnamed child',
        date: isoOf(r.dedicationDate),
        detail: (r.parentName || parentNames.get(r.parentMemberId)) ? `Child of ${r.parentName || parentNames.get(r.parentMemberId)}` : 'Dedication',
        particulars: particulars([
          ['Parent', r.parentName || parentNames.get(r.parentMemberId)],
          ['Date of birth', isoOf(r.childDateOfBirth)],
          ['Officiating minister', r.officiantName],
          ['Place', r.venue],
        ]),
        origin: 'Dedication register and parent record',
        notes: r.notes || null,
        linkLabel: 'Parent record',
      })),
    );
  }

  if (key === 'promotion' || key === 'demotion') {
    const q = db('office_changes')
      .where({ tenantId, kind: key })
      .whereNotNull('effectiveDate');
    if (from) q.where('effectiveDate', '>=', from);
    if (to) q.where('effectiveDate', '<=', to);
    const rows = await q.orderBy('effectiveDate', 'desc').limit(1000);
    return withCounts(
      rows.map((r: any) => ({
        id: r.id,
        memberId: r.memberId || null,
        memberName: r.memberName || 'Unnamed',
        date: isoOf(r.effectiveDate),
        detail: `${r.fromOffice || 'No office'} \u2192 ${r.toOffice || 'No office'}`,
        particulars: particulars([
          ['Office before', r.fromOffice || 'None'],
          ['Office now', r.toOffice || 'None'],
          ['Reason', r.reason],
          ['Approved by', r.approvedBy],
        ]),
        origin: 'Office register and member record',
        notes: r.notes || null,
      })),
    );
  }

  // Marriages.
  const q = db('marriages').where({ tenantId }).whereNotNull('weddingDate');
  if (from) q.where('weddingDate', '>=', from);
  if (to) q.where('weddingDate', '<=', to);
  const rows = await q.orderBy('weddingDate', 'desc').limit(1000);
  return withCounts(
    rows.map((r: any) => ({
      id: r.id,
      memberId: r.memberId || null,
      memberName: r.memberName || 'Unnamed',
      date: isoOf(r.weddingDate),
      detail: r.spouseName ? `Married ${r.spouseName}` : 'Marriage',
      particulars: particulars([
        ['Spouse', r.spouseName],
        ['Spouse is a member here', r.spouseMemberId ? 'Yes' : ''],
        ['Type', r.marriageType],
        ['Officiating minister', r.officiantName],
        ['Place', r.venue],
      ]),
      origin: 'Marriage register',
      notes: r.notes || null,
    })),
  );
}

/**
 * GET /registers -- the catalogue, so the page builds its own tabs and boxes
 * from the definitions rather than repeating them in the client.
 */
router.get('/registers', async (_req: AuthRequest, res) => {
  res.json({ data: REGISTER_DEFINITIONS, certificateStatuses: CERTIFICATE_STATUSES });
});

/* --- The classes behind the converts dropdown ------------------------ */

/**
 * The intakes a church runs, so a convert is enrolled by choosing a class
 * rather than by typing its name again. Named once, spelt the same everywhere.
 */
router.get('/convert-classes', async (req: AuthRequest, res) => {
  try {
    const rows = await db('convert_class_groups')
      .where({ tenantId: tid(req) })
      .orderBy([{ column: 'sortOrder' }, { column: 'name' }]);
    res.json({ data: rows });
  } catch (error) {
    console.error('GET /convert-classes error:', error);
    res.status(500).json({ error: 'Failed to load the converts classes' });
  }
});

router.post('/convert-classes', requireRole(...REGISTER_WRITE_ROLES), async (req: AuthRequest, res) => {
  try {
    const tenantId = tid(req);
    const name = String(req.body?.name || '').trim();
    if (!name) return res.status(400).json({ error: 'Give the class a name.' });

    const clash = await db('convert_class_groups').where({ tenantId }).whereRaw('LOWER(name) = ?', [name.toLowerCase()]).first();
    if (clash) return res.status(400).json({ error: 'There is already a class by that name.' });

    const row = {
      id: genId('cclassgrp'),
      tenantId,
      name,
      description: req.body?.description || null,
      startDate: req.body?.startDate ? new Date(req.body.startDate) : null,
      endDate: req.body?.endDate ? new Date(req.body.endDate) : null,
      sortOrder: Number(req.body?.sortOrder) || 0,
      active: req.body?.active === false ? false : true,
      createdBy: req.user?.uid || null,
      createdAt: new Date(),
    };
    await db('convert_class_groups').insert(row);
    res.status(201).json({ ...row, success: true });
  } catch (error) {
    console.error('POST /convert-classes error:', error);
    res.status(500).json({ error: 'Failed to add this class' });
  }
});

router.put('/convert-classes/:id', requireRole(...REGISTER_WRITE_ROLES), async (req: AuthRequest, res) => {
  try {
    const tenantId = tid(req);
    const updates: any = {};
    if ('name' in req.body) updates.name = String(req.body.name || '').trim() || null;
    if ('description' in req.body) updates.description = req.body.description || null;
    if ('startDate' in req.body) updates.startDate = req.body.startDate ? new Date(req.body.startDate) : null;
    if ('endDate' in req.body) updates.endDate = req.body.endDate ? new Date(req.body.endDate) : null;
    if ('sortOrder' in req.body) updates.sortOrder = Number(req.body.sortOrder) || 0;
    if ('active' in req.body) updates.active = !!req.body.active;

    const updated = await db('convert_class_groups').where({ id: req.params.id, tenantId }).update(updates);
    if (!updated) return res.status(404).json({ error: 'That class could not be found.' });
    res.json({ success: true });
  } catch (error) {
    console.error('PUT /convert-classes/:id error:', error);
    res.status(500).json({ error: 'Failed to update this class' });
  }
});

/**
 * A class is retired rather than deleted when converts are enrolled in it:
 * removing it outright would leave their enrolment pointing at nothing.
 */
router.delete('/convert-classes/:id', requireRole('CHURCH_ADMIN', 'PASTOR'), async (req: AuthRequest, res) => {
  try {
    const tenantId = tid(req);
    const enrolled = await db('convert_classes')
      .where({ tenantId, convertClassId: req.params.id })
      .count({ total: '*' })
      .first();
    const count = Number((enrolled as any)?.total || 0);
    if (count > 0) {
      await db('convert_class_groups').where({ id: req.params.id, tenantId }).update({ active: false });
      return res.json({
        success: true,
        message: `${count} convert${count === 1 ? ' is' : 's are'} enrolled in this class, so it was closed rather than deleted.`,
      });
    }
    const removed = await db('convert_class_groups').where({ id: req.params.id, tenantId }).del();
    if (!removed) return res.status(404).json({ error: 'That class could not be found.' });
    res.json({ success: true, message: 'The class was removed.' });
  } catch (error) {
    console.error('DELETE /convert-classes/:id error:', error);
    res.status(500).json({ error: 'Failed to remove this class' });
  }
});

/**
 * GET /registers/summary -- how many entries each register holds in a period,
 * for the strip above the tabs.
 */
router.get('/registers/summary', async (req: AuthRequest, res) => {
  try {
    const tenantId = tid(req);
    const from = dateBound(req.query.from);
    const to = dateBound(req.query.to, true);
    const counts: Record<string, number> = {};
    await Promise.all(
      REGISTER_DEFINITIONS.map(async (def) => {
        const entries = await readRegister(tenantId!, def.key, from, to);
        counts[def.key] = entries.length;
      }),
    );
    res.json({ data: counts });
  } catch (error) {
    console.error('GET /registers/summary error:', error);
    res.status(500).json({ error: 'Failed to load the registers' });
  }
});

/**
 * GET /registers/:key/entries -- one register, filtered by period and search.
 */
router.get('/registers/:key/entries', async (req: AuthRequest, res) => {
  try {
    const tenantId = tid(req);
    const key = String(req.params.key);
    if (!isRegisterKey(key)) {
      return res.status(404).json({ error: 'There is no register by that name.' });
    }

    const from = dateBound(req.query.from);
    const to = dateBound(req.query.to, true);
    const entries = await readRegister(tenantId!, key, from, to);
    const filtered = filterRegisterEntries(entries, String(req.query.q || ''));

    res.json({
      register: registerDefinition(key),
      period: { from: from ? from.toISOString() : null, to: to ? to.toISOString() : null },
      total: filtered.length,
      data: filtered,
    });
  } catch (error) {
    console.error('GET /registers/:key/entries error:', error);
    res.status(500).json({ error: 'Failed to load this register' });
  }
});

/**
 * POST /registers/:key/entries -- file an entry.
 *
 * Every branch writes to the member's own record, and the branches that change
 * a member's standing also write a status-history row dated to the event so that
 * a return for a past period keeps the membership it had at the time.
 */
router.post('/registers/:key/entries', requireRole(...REGISTER_WRITE_ROLES), async (req: AuthRequest, res) => {
  try {
    const tenantId = tid(req);
    const key = String(req.params.key);
    if (!isRegisterKey(key)) {
      return res.status(404).json({ error: 'There is no register by that name.' });
    }

    const def = registerDefinition(key)!;
    const body = req.body || {};
    const check = validateRegisterEntry(key, body);
    if (!check.ok) {
      return res.status(400).json({ error: check.errors[0], errors: check.errors });
    }

    // Every register is filed against a member: the person it happened to, or
    // the parent, for a child who may have no record of their own.
    const member = await db('members').where({ id: body[def.memberField], tenantId }).first();
    if (!member) {
      return res.status(400).json({ error: 'That member is not in this church.' });
    }

    const actor = req.user?.uid || null;
    const text = (value: any) => (value === undefined || value === null || String(value).trim() === '' ? null : String(value).trim());
    let entryId = member.id;

    if (key === 'converts') {
      const updates: any = { convertDate: new Date(body.convertDate) };
      if (body.wonByMemberId) {
        const winner = await db('members').where({ id: body.wonByMemberId, tenantId }).first();
        if (!winner) return res.status(400).json({ error: 'The member credited with winning this soul is not in this church.' });
        updates.wonByMemberId = winner.id;
        // Kept alongside the id so a drill-down reads as a name, not an id.
        updates.wonByName = memberLabel(winner);
      }
      await db('members').where({ id: member.id, tenantId }).update(updates);

      // The class is chosen from the church's own list, so a mistyped intake
      // cannot create a class that nobody set up.
      let group: any = null;
      if (body.convertClassId) {
        group = await db('convert_class_groups').where({ id: body.convertClassId, tenantId }).first();
        if (!group) return res.status(400).json({ error: 'That converts class could not be found. Set it up under Settings first.' });
      }

      let counsellor: any = null;
      if (body.counsellorMemberId) {
        counsellor = await db('members').where({ id: body.counsellorMemberId, tenantId }).first();
        if (!counsellor) return res.status(400).json({ error: 'That counsellor is not a member of this church.' });
      }

      const completed = body.classCompletedDate ? new Date(body.classCompletedDate) : null;
      const classRow: any = {
        tenantId,
        memberId: member.id,
        memberName: memberLabel(member),
        convertClassId: group?.id || null,
        // The name is kept beside the id so the register still reads properly if
        // a class is later renamed or retired.
        className: group?.name || null,
        startDate: body.classStartDate ? new Date(body.classStartDate) : group?.startDate || null,
        completedDate: completed,
        status: completed ? 'completed' : 'enrolled',
        counsellorMemberId: counsellor?.id || null,
        counsellorName: counsellor ? memberLabel(counsellor) : null,
        notes: text(body.notes),
      };
      // One class record per convert: filing twice corrects the first entry
      // rather than enrolling the same person twice.
      const existing = await db('convert_classes').where({ tenantId, memberId: member.id }).first();
      if (existing) {
        await db('convert_classes').where({ id: existing.id }).update(classRow);
      } else {
        await db('convert_classes').insert({ ...classRow, id: genId('cclass'), recordedBy: actor, createdAt: new Date() });
      }
    }

    if (key === 'water_baptism') {
      await db('members').where({ id: member.id, tenantId }).update({
        waterBaptismDate: new Date(body.waterBaptismDate),
        baptismOfficiant: text(body.officiantName),
        baptismVenue: text(body.venue),
        // Filing the baptism starts the certificate on its way, so no member is
        // baptised and then quietly forgotten at the certificate stage.
        baptismCertificateStatus: member.baptismCertificateStatus || INITIAL_CERTIFICATE_STATUS,
        baptismCertificateUpdatedAt: new Date(),
      });
    }

    if (key === 'holy_spirit_baptism') {
      await db('members').where({ id: member.id, tenantId }).update({
        holySpiritBaptismDate: new Date(body.holySpiritBaptismDate),
        holySpiritOccasion: text(body.occasion),
        baptismOfficiant: text(body.officiantName) || member.baptismOfficiant || null,
      });
    }

    if (key === 'transfer_in') {
      const when = new Date(body.transferInDate);
      await db('members').where({ id: member.id, tenantId }).update({
        transferInDate: when,
        transferredFrom: text(body.transferredFrom),
        membershipStatus: 'active',
      });
      // A member received from elsewhere is on the roll from the date they were
      // received, so the change of standing is dated to that day.
      if (member.membershipStatus !== 'active') {
        await recordStatusChange(tenantId!, member, 'membership', member.membershipStatus || null, 'active', actor, when);
      }
    }

    if (key === 'transfer_out') {
      const when = new Date(body.transferOutDate);
      await db('members').where({ id: member.id, tenantId }).update({
        transferOutDate: when,
        transferredTo: text(body.transferredTo),
        membershipStatus: 'transferred',
      });
      await recordStatusChange(tenantId!, member, 'membership', member.membershipStatus || null, 'transferred', actor, when);
    }

    if (key === 'death') {
      const when = new Date(body.dateOfDeath);
      await db('members').where({ id: member.id, tenantId }).update({
        dateOfDeath: when,
        causeOfDeath: text(body.causeOfDeath),
        funeralDate: body.funeralDate ? new Date(body.funeralDate) : null,
        membershipStatus: 'deceased',
      });
      await recordStatusChange(tenantId!, member, 'membership', member.membershipStatus || null, 'deceased', actor, when);
    }

    if (key === 'marriage') {
      const when = new Date(body.weddingDate);
      let spouse: any = null;
      if (body.spouseMemberId) {
        spouse = await db('members').where({ id: body.spouseMemberId, tenantId }).first();
        if (!spouse) return res.status(400).json({ error: 'That spouse is not a member of this church.' });
      }
      const spouseName = spouse ? memberLabel(spouse) : text(body.spouseName);

      entryId = genId('marriage');
      await db('marriages').insert({
        id: entryId,
        tenantId,
        weddingDate: when,
        memberId: member.id,
        memberName: memberLabel(member),
        spouseMemberId: spouse?.id || null,
        spouseName,
        marriageType: text(body.marriageType),
        officiantName: text(body.officiantName),
        venue: text(body.venue),
        notes: text(body.notes),
        recordedBy: actor,
        createdAt: new Date(),
      });

      await db('members').where({ id: member.id, tenantId }).update({
        weddingDate: when,
        maritalStatus: 'married',
        spouseName,
        spouseMemberId: spouse?.id || null,
      });
      // Both records are updated, so the marriage is visible from either side
      // rather than only from the record it happened to be filed against.
      if (spouse) {
        await db('members').where({ id: spouse.id, tenantId }).update({
          weddingDate: when,
          maritalStatus: 'married',
          spouseName: memberLabel(member),
          spouseMemberId: member.id,
        });
      }
    }

    if (key === 'birth') {
      let second: any = null;
      if (body.secondParentMemberId) {
        second = await db('members').where({ id: body.secondParentMemberId, tenantId }).first();
        if (!second) return res.status(400).json({ error: 'The other parent is not a member of this church.' });
      }

      entryId = genId('birth');
      const born = new Date(body.dateOfBirth);
      await db('births').insert({
        id: entryId,
        tenantId,
        childName: text(body.childName),
        dateOfBirth: born,
        gender: text(body.gender),
        parentMemberId: member.id,
        parentName: memberLabel(member),
        secondParentMemberId: second?.id || null,
        secondParentName: second ? memberLabel(second) : text(body.secondParentName),
        placeOfBirth: text(body.placeOfBirth),
        notes: text(body.notes),
        recordedBy: actor,
        createdAt: new Date(),
      });

      // The child is added to the parent's record too, so a dedication filed
      // later is entered against a child the church already knows about.
      const children = parseChildren(member.children);
      if (!children.some((c: any) => sameName(c?.name, body.childName))) {
        children.push({
          name: text(body.childName),
          dateOfBirth: born.toISOString().slice(0, 10),
          dedicated: false,
        });
      }
      await db('members').where({ id: member.id, tenantId }).update({
        hasChildren: true,
        children: JSON.stringify(children),
      });
    }

    if (key === 'child_dedication') {
      entryId = genId('dedication');
      const when = new Date(body.dedicationDate);
      await db('dedications').insert({
        id: entryId,
        tenantId,
        childName: text(body.childName),
        childDateOfBirth: body.childDateOfBirth ? new Date(body.childDateOfBirth) : null,
        dedicationDate: when,
        parentMemberId: member.id,
        parentName: memberLabel(member),
        officiantName: text(body.officiantName),
        venue: text(body.venue),
        notes: text(body.notes),
        recordedBy: actor,
        createdAt: new Date(),
      });

      // The same child on the parent's record is marked dedicated, so the two
      // registers agree rather than each holding half the story.
      const children = parseChildren(member.children);
      const dedicatedOn = when.toISOString().slice(0, 10);
      const existing = children.find((c: any) => sameName(c?.name, body.childName));
      if (existing) {
        existing.dedicated = true;
        existing.dedicationDate = dedicatedOn;
      } else {
        children.push({
          name: text(body.childName),
          dateOfBirth: body.childDateOfBirth ? new Date(body.childDateOfBirth).toISOString().slice(0, 10) : null,
          dedicated: true,
          dedicationDate: dedicatedOn,
        });
      }
      await db('members').where({ id: member.id, tenantId }).update({
        hasChildren: true,
        children: JSON.stringify(children),
      });
    }

    if (key === 'promotion' || key === 'demotion') {
      // The office must be one the church recognises, so the register cannot
      // invent titles that the offices list has never heard of.
      let office: any = null;
      if (body.toOffice) {
        office = await db('church_offices')
          .where({ tenantId })
          .whereRaw('LOWER(name) = ?', [String(body.toOffice).toLowerCase()])
          .first();
        if (!office) {
          return res.status(400).json({ error: 'That office is not one this church has set up. Add it under Settings first.' });
        }
      }

      entryId = genId('office');
      await db('office_changes').insert({
        id: entryId,
        tenantId,
        memberId: member.id,
        memberName: memberLabel(member),
        kind: key,
        // Read from the record rather than asked for: the office they hold now
        // is the office they are coming from, and asking invites a wrong answer.
        fromOffice: member.office || null,
        toOffice: office?.name || null,
        effectiveDate: new Date(body.effectiveDate),
        reason: text(body.reason),
        approvedBy: text(body.approvedBy),
        notes: text(body.notes),
        recordedBy: actor,
        createdAt: new Date(),
      });

      await db('members').where({ id: member.id, tenantId }).update({
        office: office?.name || null,
      });
    }

    await logActivity(req, 'REGISTER_ENTRY', 'members', member.id, `${key} recorded`);
    const entries = await readRegister(tenantId!, key);
    res.status(201).json({
      success: true,
      message: acceptsDocuments(key)
        ? 'The entry was filed. You can attach the paperwork now or whenever it arrives.'
        : 'The entry was filed, and the figures it feeds have moved with it.',
      entryId,
      data: entries.find((e) => e.id === entryId) || null,
    });
  } catch (error) {
    console.error('POST /registers/:key/entries error:', error);
    res.status(500).json({ error: 'Failed to file this entry' });
  }
});

/**
 * DELETE /registers/:key/entries/:id -- withdraw an entry filed in error.
 *
 * This clears the fact from the member's record rather than hiding a register
 * row, because the record is where the fact lives. Where the entry had taken
 * the member off the roll, their standing is returned to active and the dated
 * history row is removed, so a past return is not left with a phantom loss.
 */
router.delete('/registers/:key/entries/:id', requireRole('CHURCH_ADMIN', 'PASTOR'), async (req: AuthRequest, res) => {
  try {
    const tenantId = tid(req);
    const key = String(req.params.key);
    if (!isRegisterKey(key)) {
      return res.status(404).json({ error: 'There is no register by that name.' });
    }
    const id = String(req.params.id);

    // The paperwork goes with the entry it belonged to.
    const dropDocuments = () =>
      db('register_documents').where({ tenantId, register: key, entryId: id }).del();

    if (key === 'marriage') {
      const row = await db('marriages').where({ id, tenantId }).first();
      if (!row) return res.status(404).json({ error: 'That entry is no longer in the register.' });
      await db('marriages').where({ id, tenantId }).del();
      const ids = [row.memberId, row.spouseMemberId].filter(Boolean);
      if (ids.length) {
        await db('members').where({ tenantId }).whereIn('id', ids).update({
          weddingDate: null,
          maritalStatus: null,
          spouseMemberId: null,
        });
      }
      await dropDocuments();
      await logActivity(req, 'REGISTER_ENTRY_WITHDRAWN', 'marriages', id, 'marriage withdrawn');
      return res.json({ success: true, message: 'The marriage entry was withdrawn.' });
    }

    if (key === 'birth' || key === 'child_dedication') {
      const table = REGISTER_TABLES[key];
      const row = await db(table).where({ id, tenantId }).first();
      if (!row) return res.status(404).json({ error: 'That entry is no longer in the register.' });
      await db(table).where({ id, tenantId }).del();

      const parent = row.parentMemberId
        ? await db('members').where({ id: row.parentMemberId, tenantId }).first()
        : null;
      if (parent) {
        const children = parseChildren(parent.children);
        const kept =
          key === 'birth'
            ? // A withdrawn birth takes the child off the record entirely.
              children.filter((c: any) => !sameName(c?.name, row.childName))
            : // A withdrawn dedication leaves the child, but no longer dedicated.
              children.map((c: any) =>
                sameName(c?.name, row.childName)
                  ? { ...c, dedicated: false, dedicationDate: null }
                  : c,
              );
        await db('members').where({ id: parent.id, tenantId }).update({
          children: JSON.stringify(kept),
          hasChildren: kept.length > 0,
        });
      }
      await dropDocuments();
      await logActivity(req, 'REGISTER_ENTRY_WITHDRAWN', table, id, `${key} withdrawn`);
      return res.json({ success: true, message: 'The entry was withdrawn from the register.' });
    }

    if (key === 'promotion' || key === 'demotion') {
      const row = await db('office_changes').where({ id, tenantId, kind: key }).first();
      if (!row) return res.status(404).json({ error: 'That entry is no longer in the register.' });
      await db('office_changes').where({ id, tenantId }).del();
      // The member goes back to the office they held before the change.
      if (row.memberId) {
        await db('members').where({ id: row.memberId, tenantId }).update({
          office: row.fromOffice || null,
        });
      }
      await dropDocuments();
      await logActivity(req, 'REGISTER_ENTRY_WITHDRAWN', 'office_changes', id, `${key} withdrawn`);
      return res.json({
        success: true,
        message: row.fromOffice
          ? `The entry was withdrawn, and the member holds ${row.fromOffice} again.`
          : 'The entry was withdrawn, and the member holds no office again.',
      });
    }

    const member = await db('members').where({ id, tenantId }).first();
    if (!member) return res.status(404).json({ error: 'That member is not in this church.' });

    const updates: any = {};
    if (key === 'converts') {
      updates.convertDate = null;
      updates.wonByMemberId = null;
      updates.wonByName = null;
      await db('convert_classes').where({ tenantId, memberId: member.id }).del();
    }
    if (key === 'water_baptism') {
      updates.waterBaptismDate = null;
      updates.baptismVenue = null;
      updates.baptismCertificateStatus = null;
      updates.baptismCertificateUpdatedAt = null;
    }
    if (key === 'holy_spirit_baptism') {
      updates.holySpiritBaptismDate = null;
      updates.holySpiritOccasion = null;
    }
    if (key === 'transfer_in') {
      updates.transferInDate = null;
      updates.transferredFrom = null;
    }
    if (key === 'transfer_out') {
      updates.transferOutDate = null;
      updates.transferredTo = null;
      updates.membershipStatus = 'active';
      await db('member_status_history')
        .where({ tenantId, memberId: member.id, kind: 'membership', toStatus: 'transferred' })
        .del();
    }
    if (key === 'death') {
      updates.dateOfDeath = null;
      updates.causeOfDeath = null;
      updates.funeralDate = null;
      updates.membershipStatus = 'active';
      await db('member_status_history')
        .where({ tenantId, memberId: member.id, kind: 'membership', toStatus: 'deceased' })
        .del();
    }

    await db('members').where({ id: member.id, tenantId }).update(updates);
    await dropDocuments();
    await logActivity(req, 'REGISTER_ENTRY_WITHDRAWN', 'members', member.id, `${key} withdrawn`);
    res.json({ success: true, message: 'The entry was withdrawn from the register.' });
  } catch (error) {
    console.error('DELETE /registers/:key/entries/:id error:', error);
    res.status(500).json({ error: 'Failed to withdraw this entry' });
  }
});

/* --- Paperwork attached to an entry ---------------------------------- */

/** Confirms an entry exists before paperwork is hung off it. */
async function registerEntryExists(
  tenantId: string,
  key: RegisterKey,
  entryId: string,
): Promise<any | null> {
  const table = REGISTER_TABLES[key];
  if (table) {
    const where: any = { id: entryId, tenantId };
    if (key === 'promotion' || key === 'demotion') where.kind = key;
    return db(table).where(where).first();
  }
  // The rest are kept on the member record, so the entry id is a member id.
  return db('members').where({ id: entryId, tenantId }).first();
}

router.get('/registers/:key/entries/:id/documents', async (req: AuthRequest, res) => {
  try {
    const tenantId = tid(req);
    const key = String(req.params.key);
    if (!isRegisterKey(key)) {
      return res.status(404).json({ error: 'There is no register by that name.' });
    }

    const rows = await db('register_documents')
      .where({ tenantId, register: key, entryId: req.params.id })
      .orderBy('createdAt', 'desc')
      // The bytes are deliberately left out: a list of ten certificates should
      // not carry ten megabytes to draw a list of file names.
      .select('id', 'kind', 'fileName', 'mimeType', 'bytes', 'createdAt', 'uploadedBy');

    const kinds = registerDefinition(key)?.documentKinds || [];
    res.json({
      data: rows.map((r: any) => ({
        id: r.id,
        kind: r.kind,
        kindLabel: kinds.find((k) => k.value === r.kind)?.label || 'Other paper',
        fileName: r.fileName,
        mimeType: r.mimeType,
        bytes: r.bytes,
        size: humanFileSize(Number(r.bytes) || 0),
        uploadedAt: isoOf(r.createdAt),
      })),
      kinds,
    });
  } catch (error) {
    console.error('GET register documents error:', error);
    res.status(500).json({ error: 'Failed to load the paperwork for this entry' });
  }
});

/**
 * Attach a document to an entry. Never required: a church should be able to
 * file the fact today and find the paperwork later.
 */
router.post('/registers/:key/entries/:id/documents', requireRole(...REGISTER_WRITE_ROLES), async (req: AuthRequest, res) => {
  try {
    const tenantId = tid(req);
    const key = String(req.params.key);
    if (!isRegisterKey(key)) {
      return res.status(404).json({ error: 'There is no register by that name.' });
    }
    if (!acceptsDocuments(key)) {
      return res.status(400).json({ error: 'This register does not take attachments.' });
    }

    const entry = await registerEntryExists(tenantId!, key, String(req.params.id));
    if (!entry) return res.status(404).json({ error: 'That entry could not be found.' });

    const decoded = decodeDocumentDataUrl(req.body?.dataUrl);
    const kind = resolveDocumentKind(key, req.body?.kind);

    const row = {
      id: genId('doc'),
      tenantId,
      register: key,
      entryId: String(req.params.id),
      memberId: entry.memberId || entry.parentMemberId || entry.id || null,
      kind,
      fileName: safeFileName(req.body?.fileName, `${key}-document`),
      mimeType: decoded.mimeType,
      bytes: decoded.bytes,
      content: decoded.buffer,
      uploadedBy: req.user?.uid || null,
      createdAt: new Date(),
    };
    await db('register_documents').insert(row);

    // Attaching the certificate is what proves it was handed over, so the two
    // are treated as one act rather than asking the church to say so twice.
    let certificateStatus: string | null = null;
    if (key === 'water_baptism' && kind === 'certificate') {
      certificateStatus = statusAfterCertificateUpload();
      await db('members').where({ id: String(req.params.id), tenantId }).update({
        baptismCertificateStatus: certificateStatus,
        baptismCertificateUpdatedAt: new Date(),
      });
    }

    await logActivity(req, 'REGISTER_DOCUMENT_ADDED', 'register_documents', row.id, `${key} ${kind}`);
    res.status(201).json({
      success: true,
      message: certificateStatus
        ? 'The certificate was uploaded and the entry now reads as delivered.'
        : 'The document was attached to this entry.',
      id: row.id,
      size: humanFileSize(decoded.bytes),
      certificateStatus,
    });
  } catch (error) {
    if (error instanceof DocumentValidationError) {
      return res.status(error.status).json({ error: error.message });
    }
    console.error('POST register document error:', error);
    res.status(500).json({ error: 'Failed to attach this document' });
  }
});

/** The document itself, as a data URL the browser can open or save. */
router.get('/register-documents/:docId', async (req: AuthRequest, res) => {
  try {
    const row = await db('register_documents')
      .where({ id: req.params.docId, tenantId: tid(req) })
      .first();
    if (!row) return res.status(404).json({ error: 'That document could not be found.' });

    res.json({
      id: row.id,
      fileName: row.fileName,
      mimeType: row.mimeType,
      bytes: row.bytes,
      size: humanFileSize(Number(row.bytes) || 0),
      dataUrl: documentToDataUrl(row.content, row.mimeType),
    });
  } catch (error) {
    console.error('GET register document error:', error);
    res.status(500).json({ error: 'Failed to open this document' });
  }
});

router.delete('/register-documents/:docId', requireRole(...REGISTER_WRITE_ROLES), async (req: AuthRequest, res) => {
  try {
    const tenantId = tid(req);
    const row = await db('register_documents').where({ id: req.params.docId, tenantId }).first();
    if (!row) return res.status(404).json({ error: 'That document could not be found.' });

    await db('register_documents').where({ id: row.id, tenantId }).del();

    // Removing the certificate means it is no longer evidence of delivery, so
    // the entry goes back to being processed rather than silently staying done.
    if (row.register === 'water_baptism' && row.kind === 'certificate') {
      const remaining = await db('register_documents')
        .where({ tenantId, register: 'water_baptism', entryId: row.entryId, kind: 'certificate' })
        .first();
      if (!remaining) {
        await db('members').where({ id: row.entryId, tenantId }).update({
          baptismCertificateStatus: INITIAL_CERTIFICATE_STATUS,
          baptismCertificateUpdatedAt: new Date(),
        });
      }
    }

    await logActivity(req, 'REGISTER_DOCUMENT_REMOVED', 'register_documents', row.id, row.register);
    res.json({ success: true, message: 'The document was removed.' });
  } catch (error) {
    console.error('DELETE register document error:', error);
    res.status(500).json({ error: 'Failed to remove this document' });
  }
});

/**
 * Move a baptism certificate along by hand, for the stage between writing it
 * and handing it over.
 */
router.put('/registers/water_baptism/entries/:id/certificate', requireRole(...REGISTER_WRITE_ROLES), async (req: AuthRequest, res) => {
  try {
    const tenantId = tid(req);
    const status = req.body?.status;
    if (!isCertificateStatus(status)) {
      return res.status(400).json({ error: 'Choose where the certificate has got to.' });
    }

    const updated = await db('members')
      .where({ id: req.params.id, tenantId })
      .update({ baptismCertificateStatus: status, baptismCertificateUpdatedAt: new Date() });
    if (!updated) return res.status(404).json({ error: 'That member is not in this church.' });

    await logActivity(req, 'BAPTISM_CERTIFICATE_UPDATED', 'members', req.params.id, status);
    res.json({
      success: true,
      status,
      message: `The certificate is now marked \u201c${certificateStatusLabel(status)}\u201d.`,
    });
  } catch (error) {
    console.error('PUT certificate status error:', error);
    res.status(500).json({ error: 'Failed to update the certificate' });
  }
});

/* --- Church offices ------------------------------------------------- */

/**
 * The offices a church recognises (Elder, Deacon, Usher, Choir Master...).
 * Spelt out by the church admin in Settings and offered as a combobox when
 * registering a member, so every church uses its own vocabulary rather than a
 * list we guessed at.
 */
router.get('/offices', async (req: AuthRequest, res) => {
  try {
    const data = await db('church_offices')
      .where({ tenantId: tid(req) })
      .orderBy('sortOrder', 'asc')
      .orderBy('name', 'asc');
    res.json({ data });
  } catch (error) {
    console.error('List offices error:', error);
    res.status(500).json({ error: 'Failed to fetch offices' });
  }
});

/** Just the names, for the combobox on the member form. */
router.get('/offices/options', async (req: AuthRequest, res) => {
  try {
    const rows = await db('church_offices')
      .where({ tenantId: tid(req) })
      .orderBy('sortOrder', 'asc')
      .orderBy('name', 'asc')
      .select('name', 'active');
    // Retired offices stay on the members who already hold them, but are not
    // offered for new members.
    res.json({ data: (rows as any[]).filter((r) => r.active !== false).map((r) => r.name) });
  } catch (error) {
    console.error('Office options error:', error);
    res.status(500).json({ error: 'Failed to fetch offices' });
  }
});

router.post('/offices', requireRole('CHURCH_ADMIN', 'PASTOR'), async (req: AuthRequest, res) => {
  try {
    const name = String(req.body?.name || '').trim();
    if (!name) return res.status(400).json({ error: 'Please enter a name for the office.' });

    const duplicate = await db('church_offices')
      .where({ tenantId: tid(req) })
      .whereRaw('LOWER(name) = ?', [name.toLowerCase()])
      .first();
    if (duplicate) {
      return res.status(409).json({ error: `"${name}" is already one of your offices.` });
    }

    const office = {
      id: genId('office'),
      tenantId: tid(req),
      name,
      description: req.body?.description || null,
      sortOrder: Number(req.body?.sortOrder) || 0,
      active: req.body?.active === undefined ? true : Boolean(req.body.active),
      createdAt: new Date(),
    };
    await db('church_offices').insert(office);
    res.status(201).json(office);
  } catch (error) {
    console.error('Create office error:', error);
    res.status(500).json({ error: 'Failed to create office' });
  }
});

router.put('/offices/:id', requireRole('CHURCH_ADMIN', 'PASTOR'), async (req: AuthRequest, res) => {
  try {
    const existing = await db('church_offices')
      .where({ id: req.params.id, tenantId: tid(req) })
      .first();
    if (!existing) return res.status(404).json({ error: 'Office not found' });

    const updates: any = {};
    let chosenLeader: any = null;
    if ('name' in req.body) {
      const name = String(req.body.name || '').trim();
      if (!name) return res.status(400).json({ error: 'Please enter a name for the office.' });
      updates.name = name;
    }
    if ('description' in req.body) updates.description = req.body.description || null;
    if ('sortOrder' in req.body) updates.sortOrder = Number(req.body.sortOrder) || 0;
    if ('active' in req.body) updates.active = Boolean(req.body.active);

    if (Object.keys(updates).length) {
      await db('church_offices').where({ id: req.params.id, tenantId: tid(req) }).update(updates);
    }

    // Members hold the office by name, so renaming an office keeps them in step
    // instead of leaving them pointing at a name that no longer exists.
    if (updates.name && updates.name !== existing.name) {
      await db('members')
        .where({ tenantId: tid(req), office: existing.name })
        .update({ office: updates.name });
    }
    res.json({ success: true });
  } catch (error) {
    console.error('Update office error:', error);
    res.status(500).json({ error: 'Failed to update office' });
  }
});

router.delete('/offices/:id', requireRole('CHURCH_ADMIN', 'PASTOR'), async (req: AuthRequest, res) => {
  try {
    const office = await db('church_offices')
      .where({ id: req.params.id, tenantId: tid(req) })
      .first();
    if (!office) return res.status(404).json({ error: 'Office not found' });

    const holders = await db('members')
      .where({ tenantId: tid(req), office: office.name })
      .count('id as count')
      .first();
    const count = Number((holders as any)?.count || 0);
    if (count > 0) {
      // Deleting would quietly blank the office on real member records, so the
      // admin is told to deactivate it instead.
      return res.status(409).json({
        error: `${count} member${count === 1 ? '' : 's'} still hold this office. Mark it inactive instead of deleting it.`,
      });
    }

    await db('church_offices').where({ id: req.params.id, tenantId: tid(req) }).delete();
    res.json({ success: true });
  } catch (error) {
    console.error('Delete office error:', error);
    res.status(500).json({ error: 'Failed to delete office' });
  }
});

/**
 * Resolve the one group a member belongs to.
 *
 * The name is stored alongside the id so lists and exports read correctly
 * without a join. Only groups belonging to this church are accepted, so a
 * crafted request cannot attach a member to another tenant's group.
 */
async function applyMemberGroup(tenantId: string, body: any, target: any): Promise<string | null> {
  if (!('groupId' in (body || {}))) return null;

  const groupId = body.groupId ? String(body.groupId) : '';
  if (!groupId) {
    // Explicitly clearing the group is allowed: a member can be between cells.
    target.groupId = null;
    target.groupName = null;
    return null;
  }

  const group = await db('church_groups').where({ id: groupId, tenantId }).first();
  if (!group) return 'That group does not exist in this church.';

  target.groupId = group.id;
  target.groupName = group.name;
  return null;
}

/* --- Member portal access ----------------------------------------------- */

/** Why a portal login could not be created, beyond the two generic cases. */
export type PortalFailureReason = PortalSkipReason | 'username_taken' | 'invalid_username' | 'weak_password' | 'invalid_email' | 'activation_required' | 'credentials_required';

/**
 * The `reason?: undefined` / `message?: undefined` members on the success
 * variant are load-bearing; see the note on ActivationCheck in
 * src/lib/memberPortal.ts. Without `strictNullChecks`, TypeScript does not
 * narrow a union by a boolean discriminant, so reading `.reason` after
 * `if (!portalAccess.created)` would not compile.
 */
export type PortalAccessResult =
  | {
      created: true;
      email: string | null;
      username: string | null;
      /** 'pending' until the member (or the church) activates the account. */
      status: 'pending' | 'active';
      emailSent: boolean;
      smsSent: boolean;
      reset: boolean;
      reason?: undefined;
      message?: undefined;
    }
  | { created: false; reason: PortalFailureReason; message: string };

/**
 * Give a member a way into the member portal.
 *
 * Called when a member is registered, and again if the admin re-sends the
 * invitation. The temporary password is generated here, hashed before it is
 * stored, and sent to the member by email (and by SMS when we have a number).
 * It is never stored in plain text and never returned in the API response:
 * an admin who wants to help a member in gets them a fresh invite rather than
 * reading the old password back out.
 *
 * Delivery failure does not fail provisioning. The account still exists and the
 * admin is told the message did not go out, which is more useful than rolling
 * back an account the member could otherwise have used.
 */
export async function provisionPortalAccess(
  tenantId: string,
  member: any,
  opts: {
    baseUrl: string;
    connection?: Knex.Transaction;
    /** Transaction callers enqueue delivery, then run it only after commit. Never serialize this closure. */
    deferNotifications?: (deliver: () => Promise<void>) => void;
    reset?: boolean;
    /** Username the church admin typed. Falls back to one derived from the name. */
    username?: string;
    /** Password the church admin typed. Falls back to a generated one. */
    password?: string;
    /**
     * Skip email verification and open the account immediately. Used when the
     * church activates a member itself, e.g. for someone standing at the desk
     * without access to their inbox.
     */
    activate?: boolean;
  } = { baseUrl: '' },
): Promise<PortalAccessResult> {
  if (opts.connection && !opts.deferNotifications) throw new Error('Transactional portal provisioning requires after-commit notification scheduling.');
  const database = opts.connection || db;
  const email = normalizeLoginEmail(member?.email) || null;
  if (email && !isUsableLoginEmail(email)) {
    return { created: false, reason: 'invalid_email', message: 'Enter a valid email address, or leave email blank and supply a username and password.' };
  }
  if (!email && (!String(opts.username || '').trim() || !opts.password)) {
    return { created: false, reason: 'credentials_required', message: 'Without an email address, enter both a username and a password to create member login access.' };
  }
  if (!email && !portalActivationPreference(opts.activate)) {
    return { created: false, reason: 'activation_required', message: 'Enable immediate sign-in for a member without an email address.' };
  }
  // The explicit member link is authoritative; email is only a fallback.
  const linked = await database('users').where({ memberId: member.id, tenantId }).first();
  const existing = linked || (email ? await database('users').whereRaw('lower(email) = ?', [email]).first() : null);

  // A username chosen by the admin is validated and checked for collisions
  // before anything is written, so a clash is reported rather than half-applied.
  let username: string | null = null;
  if (opts.username !== undefined && String(opts.username).trim() !== '') {
    if (!isUsableUsername(opts.username)) {
      return { created: false, reason: 'invalid_username', message: USERNAME_RULES };
    }
    username = normalizeUsername(opts.username);
  } else if (!opts.reset || !existing?.username) {
    // Give every new account a username so members have a short thing to type,
    // and make it unique by suffixing rather than failing the registration.
    const base = suggestUsername(member?.firstName, member?.lastName);
    let candidate = base;
    for (let attempt = 1; attempt <= 50; attempt += 1) {
      const clash = await database('users')
        .whereRaw('lower(username) = ?', [candidate])
        .where(function () { this.whereNull('memberId').orWhereNot('memberId', member.id); })
        .first();
      if (!clash) break;
      candidate = `${base.slice(0, 32 - String(attempt).length)}${attempt}`;
    }
    username = candidate;
  }

  if (username) {
    const taken = await database('users')
      .whereRaw('lower(username) = ?', [username])
      .where(function () { this.whereNull('memberId').orWhereNot('memberId', member.id); })
      .first();
    if (taken) {
      return {
        created: false,
        reason: 'username_taken',
        message: `The username "${username}" is already in use. Please choose another.`,
      };
    }
  }

  // A password typed by the admin is checked against a floor that a member can
  // actually be told over the phone; see validatePortalPassword for why the
  // stricter staff policy is not applied to a first-time member credential.
  if (opts.password !== undefined && String(opts.password) !== '') {
    const verdict = validatePortalPassword(opts.password);
    if (!verdict.ok) {
      return { created: false, reason: 'weak_password', message: verdict.error };
    }
  }


  if (existing?.tenantId && existing.tenantId !== tenantId) {
    return { created: false, reason: 'email_taken', message: portalSkipMessage('email_taken') };
  }

  // An address already used by a different person's account must not be taken
  // over: that would hand this member someone else's sign-in.
  if (existing && existing.memberId && existing.memberId !== member.id) {
    return { created: false, reason: 'email_taken', message: portalSkipMessage('email_taken') };
  }
  if (existing && existing.role && existing.role !== MEMBER_PORTAL_ROLE) {
    if (opts.username || opts.password) return { created: false, reason: 'email_taken', message: 'This email belongs to a staff account. Use a different email or leave email blank for a separate username-based member login. Staff passwords are not replaced.' };
    // A staff account (pastor, secretary) already owns this address. Link the
    // member record to it rather than creating a second login for one person,
    // and leave their existing password alone.
    await database('users').where({ uid: existing.uid }).update({ memberId: member.id });
    await database('members')
      .where({ id: member.id, tenantId })
      .update({
        portalUserUid: existing.uid,
        portalInvitedAt: new Date(),
        portalUsername: existing.username || null,
        portalStatus: existing.status || 'active',
      });
    return {
      created: true,
      email,
      username: existing.username || null,
      status: 'active',
      emailSent: false,
      smsSent: false,
      reset: false,
    };
  }

  username = username || existing?.username || null;

  // The admin's password is used as typed; otherwise one is generated. Either
  // way only the hash is stored, so nobody -- including the church -- can read
  // it back afterwards.
  const password =
    opts.password !== undefined && String(opts.password) !== ''
      ? String(opts.password)
      : generateTempPassword();
  const bcrypt = (await import('bcryptjs')).default;
  const hash = await bcrypt.hash(password, 12);
  const name = [member.firstName, member.lastName].filter(Boolean).join(' ') || 'Member';
  const now = new Date();

  // Admin-provisioned access is active by default. An explicit false keeps
  // email verification available when the church prefers it.
  const activateNow = portalActivationPreference(opts.activate);
  const status = activateNow ? 'active' : 'pending';
  const token = activateNow ? null : generateVerificationToken();

  let uid: string;
  if (existing) {
    uid = existing.uid;
    await database('users').where({ uid }).update({
      email,
      password: hash,
      // An admin-chosen password is the credential the member was given, so we
      // do not nag them to change it. A generated one is a stopgap.
      mustChangePassword: !opts.password,
      memberId: member.id,
      tenantId,
      status,
      username: username || existing.username || null,
      verificationToken: token,
      verificationExpiresAt: token ? activationExpiry(now) : null,
      verifiedAt: activateNow ? now : null,
      verifiedBy: activateNow ? 'church' : null,
      name: existing.name || name,
      phone: existing.phone || member.phone || null,
    });
  } else {
    uid = generatePortalUid();
    await database('users').insert({
      uid,
      email,
      username,
      name,
      phone: member.phone || null,
      role: MEMBER_PORTAL_ROLE,
      status,
      tenantId,
      password: hash,
      mustChangePassword: !opts.password,
      memberId: member.id,
      verificationToken: token,
      verificationExpiresAt: token ? activationExpiry(now) : null,
      verifiedAt: activateNow ? now : null,
      verifiedBy: activateNow ? 'church' : null,
      createdAt: now,
    });
  }

  await database('members')
    .where({ id: member.id, tenantId })
    .update({
      portalUserUid: uid,
      portalInvitedAt: now,
      portalPasswordSetAt: null,
      portalUsername: username,
      portalStatus: status,
    });

  const tenant = await database('tenants').where({ id: tenantId }).first();
  const churchName = tenant?.name || 'Your church';
  const loginUrl = `${opts.baseUrl || ''}/login`;
  const invite = {
    memberName: name,
    churchName,
    email: email || '',
    password,
    loginUrl,
    username: username || undefined,
    activationUrl: token ? activationUrl(opts.baseUrl || '', token) : undefined,
  };

  const access: PortalAccessResult = {
    created: true, email, username, status, emailSent: false, smsSent: false, reset: Boolean(opts.reset),
  };
  const deliver = async () => {
    // Email first: it carries the full explanation.
    let emailSent = false;
    try {
      const result = email ? await sendEmail({
        to: email,
        subject: portalInviteSubject(churchName),
        html: emailTemplate({
          title: token ? 'Activate your member portal' : 'Your member portal is ready',
          body: portalInviteBody(invite),
          // The button is the action that is actually needed next: activating,
          // while that is outstanding, and signing in once it is not.
          ctaLabel: token ? 'Activate my account' : 'Sign in',
          ctaUrl: invite.activationUrl || loginUrl,
          footer: `Sent by ${churchName} via Ecclesia.`,
        }),
      }) : null;
      emailSent = Boolean(result?.success);
    } catch (error) {
      console.warn('[members] Portal invitation email delivery failed.');
    }

    // SMS as well when we have a number: many members read a text sooner than an
    // email, and it is the same credentials either way.
    let smsSent = false;
    if (member.phone) {
      try {
        const settings = await getTenantSettings(tenantId, 'sms');
        const result: any = await sendSMS(String(member.phone), portalInviteSms(invite), {
          apiKey: settings?.apiKey,
          senderId: settings?.senderId,
        });
        smsSent = Boolean(result?.success);
      } catch (error) {
        console.warn('[members] Portal invitation SMS delivery failed.');
      }
    }

    await db('communications_log')
      .insert({
        tenantId,
        channel: emailSent ? 'email' : 'sms',
        recipient: email || member.phone || username,
        subject: portalInviteSubject(churchName),
        message: 'Member portal invitation',
        status: emailSent || smsSent ? 'sent' : 'failed',
        createdAt: now,
      })
      .catch((error: any) => { console.warn('[members] Invitation audit write failed after provisioning; account is retained.', { code: error?.code || 'DATABASE_ERROR' }); });

    access.emailSent = emailSent;
    access.smsSent = smsSent;
  };
  if (opts.deferNotifications) opts.deferNotifications(deliver);
  else await deliver();
  return access;
}

/* --- Extended member record (ministries, education, family, medical) --- */

/**
 * Translates the extended sections of the member form into member columns.
 *
 * Only keys the request actually sent are touched, so this is safe for both
 * creating a member and editing one field of an existing member.
 *
 * Two rules are enforced here rather than in the browser, because the browser
 * is a convenience and not a trust boundary:
 *  - Spouse details are cleared when the member is not married or engaged. A
 *    widowed member's record should not silently retain a spouse's phone number.
 *  - Children are cleared when "has children" is unticked, for the same reason.
 */
/**
 * The spiritual milestones the statistical return counts.
 *
 * Dates rather than checkboxes, because a return has to know which period each
 * milestone fell into. This is the only place these facts are entered: the
 * return counts them, so nobody types a baptism total anywhere.
 */
const MILESTONE_DATE_FIELDS = [
  'convertDate',
  'waterBaptismDate',
  'holySpiritBaptismDate',
  'transferInDate',
  'transferOutDate',
  'dateOfDeath',
];

function applyMilestoneFields(body: any, target: any): void {
  for (const field of MILESTONE_DATE_FIELDS) {
    if (field in body) {
      const raw = body[field];
      if (!raw) {
        target[field] = null;
        continue;
      }
      const when = new Date(raw);
      // An unparseable date is left alone rather than written as null: silently
      // erasing a recorded baptism would quietly change a past return.
      if (!Number.isNaN(when.getTime())) target[field] = when;
    }
  }
  if ('transferredFrom' in body) target.transferredFrom = body.transferredFrom || null;
  if ('transferredTo' in body) target.transferredTo = body.transferredTo || null;
  // Who is credited with winning this convert -- the fact that makes "souls won"
  // countable for the unit the winner belongs to.
  if ('wonByMemberId' in body) target.wonByMemberId = body.wonByMemberId || null;
  if ('wonByName' in body) target.wonByName = body.wonByName || null;
}

function applyExtendedMemberFields(body: any, target: any): void {
  if ('office' in body) target.office = body.office || null;
  applyMilestoneFields(body, target);

  // Education
  if ('isEducated' in body) target.isEducated = Boolean(body.isEducated);
  if ('education' in body || 'isEducated' in body) {
    const educated = 'isEducated' in body ? Boolean(body.isEducated) : true;
    target.education = educated ? toJsonColumn(normalizeEducation(body.education)) : null;
  }

  // Family - spouse
  if ('maritalStatus' in body && !isPartnered(body.maritalStatus)) {
    for (const column of SPOUSE_COLUMNS) target[column] = null;
  } else {
    if ('spouseName' in body) target.spouseName = body.spouseName || null;
    if ('spouseMemberId' in body) target.spouseMemberId = body.spouseMemberId || null;
    if ('spousePhone' in body) target.spousePhone = body.spousePhone || null;
    if ('spouseEmail' in body) target.spouseEmail = body.spouseEmail || null;
    if ('spouseAddress' in body) target.spouseAddress = body.spouseAddress || null;
    if ('spouseOccupation' in body) target.spouseOccupation = body.spouseOccupation || null;
    if ('spouseDetails' in body) target.spouseDetails = body.spouseDetails || null;
    if ('spouseDateOfBirth' in body) {
      target.spouseDateOfBirth = body.spouseDateOfBirth ? new Date(body.spouseDateOfBirth) : null;
    }
    if ('weddingDate' in body) {
      target.weddingDate = body.weddingDate ? new Date(body.weddingDate) : null;
    }
  }

  // Family - children
  if ('hasChildren' in body) target.hasChildren = Boolean(body.hasChildren);
  if ('children' in body || 'hasChildren' in body) {
    const has = 'hasChildren' in body ? Boolean(body.hasChildren) : true;
    target.children = has ? toJsonColumn(normalizeChildren(body.children)) : null;
  }

  // Medical
  if ('medical' in body) target.medical = toJsonColumn(normalizeMedical(body.medical));
}

/**
 * Records a member's ministry assignments in `ministry_members`, the table
 * ministry leaders already read from - so a member assigned here immediately
 * appears on their ministry's roster.
 *
 * A member can serve in several ministries, so this replaces the whole set:
 * rows for ministries no longer selected are removed, and existing rows are
 * kept (preserving their role and joined date) rather than deleted and
 * recreated, which would reset a coordinator back to plain member.
 */
async function syncMemberMinistries(
  tenantId: string,
  member: { id: string; firstName?: string; lastName?: string; phone?: string | null; email?: string | null },
  ministryIds: string[],
  createdBy?: string,
  database: Knex = db,
): Promise<void> {
  // Only ministries belonging to this church, so a crafted request cannot
  // attach a member to another church's ministry.
  const valid = ministryIds.length
    ? (await database('ministries').where({ tenantId }).whereIn('id', ministryIds).select('id')).map(
        (m: any) => m.id,
      )
    : [];

  const existing = await database('ministry_members')
    .where({ tenantId, memberId: member.id })
    .select('id', 'ministryId');
  const existingIds = existing.map((r: any) => r.ministryId);

  const toRemove = existing.filter((r: any) => !valid.includes(r.ministryId));
  if (toRemove.length) {
    await database('ministry_members')
      .whereIn('id', toRemove.map((r: any) => r.id))
      .delete();
  }

  const toAdd = valid.filter((id: string) => !existingIds.includes(id));
  if (toAdd.length) {
    const name = `${member.firstName || ''} ${member.lastName || ''}`.trim() || 'Member';
    await database('ministry_members').insert(
      toAdd.map((ministryId: string) => ({
        id: genId('minmem'),
        tenantId,
        ministryId,
        memberId: member.id,
        name,
        role: 'member',
        status: 'active',
        phone: member.phone || null,
        email: member.email || null,
        joinedAt: new Date(),
        createdBy: createdBy || null,
        createdAt: new Date(),
      })),
    );
  }
}

/** The ministries a member is assigned to. */
async function ministryIdsFor(tenantId: string, memberIds: string[]): Promise<Record<string, string[]>> {
  if (!memberIds.length) return {};
  const rows = await db('ministry_members')
    .where({ tenantId })
    .whereIn('memberId', memberIds)
    .select('memberId', 'ministryId');
  const map: Record<string, string[]> = {};
  for (const row of rows as any[]) {
    if (!row.memberId) continue;
    (map[row.memberId] ||= []).push(row.ministryId);
  }
  return map;
}

/** Expands the JSON-stored sections so the browser gets real arrays/objects. */
function expandMemberProfile(member: any, ministryIds: string[] = []): any {
  if (!member) return member;
  return {
    ...member,
    ministryIds,
    education: parseJsonColumn(member.education, [] as any[]),
    children: parseJsonColumn(member.children, [] as any[]),
    medical: parseJsonColumn(member.medical, null as any),
  };
}

/**
 * Marriage is mutual, so linking a spouse writes both records. Without this the
 * link would only exist on whichever profile happened to be edited, and the
 * spouse's own page would show nothing.
 */
async function linkSpouse(tenantId: string, member: any, database: Knex = db): Promise<void> {
  const spouseId = member.spouseMemberId;
  if (!spouseId || spouseId === member.id) return;
  const spouse = await database('members').where({ id: spouseId, tenantId }).first();
  if (!spouse) return;
  const memberName = `${member.firstName || ''} ${member.lastName || ''}`.trim();
  await database('members').where({ id: spouseId, tenantId }).update({
    spouseMemberId: member.id,
    spouseName: spouse.spouseName || memberName || null,
    maritalStatus: spouse.maritalStatus || member.maritalStatus || 'married',
  });
}

/**
 * Children who are members of the church are connected back to their parent,
 * so the child's own record shows who they belong to.
 */
async function linkChildren(tenantId: string, parentId: string, children: any[], database: Knex = db): Promise<void> {
  const childIds = (children || []).map((c: any) => c?.memberId).filter(Boolean);

  // Drop links to children removed from the list, so a correction does not
  // leave a stale parent on someone else's record.
  const stale = database('members').where({ tenantId, parentMemberId: parentId });
  if (childIds.length) stale.whereNotIn('id', childIds);
  await stale.update({ parentMemberId: null });

  if (childIds.length) {
    await database('members')
      .where({ tenantId })
      .whereIn('id', childIds)
      .whereNot({ id: parentId })
      .update({ parentMemberId: parentId });
  }
}

/**
 * GET /members/options -- a compact list for pickers (registers, positions,
 * visitations, group and ministry rosters).
 *
 * The paginated /members list deliberately caps a page at 500 so a list view
 * cannot be asked for ten thousand photographs at once. That cap is right for
 * the register table, but wrong for a dropdown: a church with 900 members was
 * getting an empty "Parent" selector, which is why a child dedication could be
 * filed with no parent attached. This endpoint carries names and contact
 * details only, never photos, and is bounded so it is still predictable.
 */
router.get('/members/options', async (req: AuthRequest, res) => {
  try {
    const tenantId = tid(req);
    const q = String(req.query.q || '').trim();
    if (q.length > 120) return res.status(400).json({ error: 'Search text is too long.' });

    const client = db.client.config.client;
    const like = client === 'pg' ? 'ilike' : 'like';
    let query = excludeDeletedMembers(db('members')
      .where({ tenantId })
      .select('id', 'firstName', 'lastName', 'membershipId', 'membershipStatus', 'groupId', 'ministryId', 'phone', 'email'), await memberSupportsSoftDelete(db));
    const photoFlag = await memberHasPhotoSelect(db);
    if (photoFlag) query = query.select(photoFlag.expression);
    if (q) {
      query = query.where(function () {
        this.where('firstName', like, `%${q}%`)
          .orWhere('lastName', like, `%${q}%`)
          .orWhere('membershipId', like, `%${q}%`)
          .orWhere('phone', like, `%${q}%`)
          .orWhere('email', like, `%${q}%`);
      });
    }

    const rows = await query.orderBy('lastName', 'asc').orderBy('firstName', 'asc').limit(5000);
    res.setHeader('Cache-Control', 'no-store');
    res.json({
      data: (rows as any[]).map((m) => ({ ...m, name: memberLabel(m) })),
      total: rows.length,
      truncated: rows.length === 5000,
    });
  } catch (error) {
    console.error('GET /members/options error:', error);
    res.status(500).json({ error: 'Failed to load the member list' });
  }
});

router.get('/members', async (req: AuthRequest, res) => {
  try {
    const { search = '', status = 'all', familyId, page = 1, limit = 50, sort = 'name' } = req.query;
    const pageNumber = Number(page), pageLimit = Number(limit);
    if (!Number.isInteger(pageNumber) || pageNumber < 1 || !Number.isInteger(pageLimit) || pageLimit < 1 || pageLimit > 500)
      return res.status(400).json({ error: 'Use a positive page and a limit between 1 and 500.' });
    if (typeof search !== 'string' || search.length > 200 || typeof status !== 'string' || !['name', 'newest'].includes(String(sort)))
      return res.status(400).json({ error: 'Invalid member search or sort.' });
    res.set('Cache-Control', 'no-store');
    const offset = (pageNumber - 1) * pageLimit;
    let query = excludeDeletedMembers(db('members').where({ tenantId: tid(req) }), await memberSupportsSoftDelete(db));
    if (search) {
      query = query.where(function () {
        this.where('firstName', db.client.config.client === 'pg' ? 'ilike' : 'like', `%${search}%`)
          .orWhere('lastName', db.client.config.client === 'pg' ? 'ilike' : 'like', `%${search}%`)
          .orWhere('email', db.client.config.client === 'pg' ? 'ilike' : 'like', `%${search}%`)
          .orWhere('phone', db.client.config.client === 'pg' ? 'ilike' : 'like', `%${search}%`)
          .orWhere('membershipId', 'like', `%${search}%`);
      });
    }
    if (status !== 'all') query = query.where('membershipStatus', String(status));
    if (familyId) query = query.where('familyId', String(familyId));
    // The count is cloned BEFORE any .select() is added below. If `query`
    // already carried a select list, knex would emit `select *, count("id")`,
    // which Postgres rejects with error 42803. Order matters here.
    const total = await query.clone().count('id as count').first();
    const data = await query
      .select(await memberColumns())
      .select(hasPhotoColumn())
      .orderBy(sort === 'newest' ? 'createdAt' : 'lastName', sort === 'newest' ? 'desc' : 'asc')
      .orderBy('id', 'asc')
      .limit(Number(limit))
      .offset(offset);
    // Ministry assignments are fetched in one query for the whole page rather
    // than per member, so a 50-member page stays a single extra round trip.
    const ministries = await ministryIdsFor(
      tid(req)!,
      (data as any[]).map((m) => m.id),
    );
    res.json({
      data: (data as any[]).map((m) => expandMemberProfile(m, ministries[m.id] || [])),
      pagination: { total: Number(total?.count || 0), page: Number(page), limit: Number(limit) },
    });
  } catch (error) {
    console.error('List members error:', error);
    res.status(500).json({ error: 'Failed to fetch members' });
  }
});

router.get('/members/:id', async (req: AuthRequest, res) => {
  try {
    const member = await excludeDeletedMembers(db('members')
      .where({ id: req.params.id, tenantId: tid(req) }), await memberSupportsSoftDelete(db))
      .select(await memberColumns())
      .select(hasPhotoColumn())
      .first();
    if (!member) return res.status(404).json({ error: 'Member not found' });
    const ministries = await ministryIdsFor(tid(req)!, [member.id]);
    res.json(expandMemberProfile(member, ministries[member.id] || []));
  } catch (error) {
    res.status(500).json({ error: 'Failed to fetch member' });
  }
});

/**
 * Complete, read-only view of a member and every church relationship that can
 * point at them. The normal member endpoint stays deliberately small for edit
 * forms; this endpoint resolves IDs into names for the details drawer.
 */
router.get('/members/:id/details', async (req: AuthRequest, res) => {
  try {
    const tenantId = tid(req)!;
    const supported = await memberSupportsSoftDelete(db);
    const member = await excludeDeletedMembers(db('members')
      .where({ id: req.params.id, tenantId }), supported)
      .select(await memberColumns())
      .select(hasPhotoColumn())
      .first();
    if (!member) return res.status(404).json({ error: 'Member not found' });

    const personColumns = ['id', 'firstName', 'lastName', 'membershipId', 'email', 'phone', 'membershipStatus'];
    const [family, familyMembers, spouse, parent, linkedChildren, ministries, group, positions, branch,
      donations, memberPledges, duesSchedules, duesPayments] = await Promise.all([
        member.familyId
          ? db('families').where({ id: member.familyId, tenantId }).first()
          : Promise.resolve(null),
        member.familyId
          ? excludeDeletedMembers(db('members').where({ tenantId, familyId: member.familyId }).select(personColumns).orderBy('firstName'), supported)
          : Promise.resolve([]),
        member.spouseMemberId
          ? excludeDeletedMembers(db('members').where({ id: member.spouseMemberId, tenantId }).select(personColumns), supported).first()
          : Promise.resolve(null),
        member.parentMemberId
          ? excludeDeletedMembers(db('members').where({ id: member.parentMemberId, tenantId }).select(personColumns), supported).first()
          : Promise.resolve(null),
        excludeDeletedMembers(db('members').where({ tenantId, parentMemberId: member.id }).select(personColumns).orderBy('firstName'), supported),
        db('ministry_members as mm')
          .where({ 'mm.tenantId': tenantId, 'mm.memberId': member.id })
          .leftJoin('ministries as mn', function () {
            this.on('mn.id', '=', 'mm.ministryId').andOn('mn.tenantId', '=', 'mm.tenantId');
          })
          .select(
            'mm.id as assignmentId', 'mm.ministryId', 'mm.role', 'mm.status', 'mm.joinedAt',
            'mn.name', 'mn.type', 'mn.description', 'mn.leaderName', 'mn.meetingDay',
            'mn.meetingTime', 'mn.location',
          )
          .orderBy('mn.name'),
        member.groupId
          ? db('church_groups').where({ id: member.groupId, tenantId }).first()
          : Promise.resolve(null),
        db('member_positions as mp')
          .where({ 'mp.tenantId': tenantId, 'mp.memberId': member.id })
          .leftJoin('church_positions as cp', function () {
            this.on('cp.id', '=', 'mp.positionId').andOn('cp.tenantId', '=', 'mp.tenantId');
          })
          .leftJoin('ministries as pm', function () {
            this.on('pm.id', '=', 'mp.ministryId').andOn('pm.tenantId', '=', 'mp.tenantId');
          })
          .select(
            'mp.id as assignmentId', 'mp.positionId', 'mp.ministryId', 'mp.startDate',
            'mp.endDate', 'mp.active', 'cp.name', 'cp.category', 'cp.description',
            'cp.linkedRole', 'pm.name as ministryName',
          )
          .orderBy('mp.createdAt', 'desc'),
        member.branchId
          ? db('branches').where({ id: member.branchId, tenantId }).first()
          : Promise.resolve(null),
        db('donations').where({ tenantId }).where(function () {
          this.where('memberId', member.id);
          if (member.email) {
            this.orWhere(function () {
              this.whereNull('memberId').whereRaw('lower(email) = ?', [String(member.email).toLowerCase()]);
            });
          }
        }).orderBy('createdAt', 'desc'),
        db('pledges').where({ tenantId, memberId: member.id }).orderBy('createdAt', 'desc'),
        db('member_dues').where({ tenantId }).orderBy('startDate', 'desc'),
        db('member_dues_payments').where({ tenantId, memberId: member.id }).orderBy('paidAt', 'desc'),
      ]);

    const ministryIds = (ministries as any[]).map((row) => row.ministryId).filter(Boolean);
    const completedGiving = (donations as any[]).filter((row) => row.status === 'completed');
    const givingTotal = completedGiving.reduce((sum, row) => sum + Number(row.amount || 0), 0);
    const pledgedTotal = (memberPledges as any[]).reduce((sum, row) => sum + Number(row.amountPledged || 0), 0);
    const pledgePaid = (memberPledges as any[]).reduce((sum, row) => sum + Number(row.amountPaid || 0), 0);
    const duesPaid = (duesPayments as any[]).filter((row) => row.status === 'completed')
      .reduce((sum, row) => sum + Number(row.amount || 0), 0);
    res.json({
      member: expandMemberProfile(member, ministryIds),
      connections: {
        family,
        familyMembers,
        spouse,
        parent,
        children: linkedChildren,
        ministries,
        group,
        positions,
        branch,
        financial: {
          donations,
          pledges: memberPledges,
          duesSchedules,
          duesPayments,
          summary: {
            givingTotal,
            pledgedTotal,
            pledgePaid,
            pledgeOutstanding: Math.max(0, pledgedTotal - pledgePaid),
            duesPaid,
          },
        },
      },
    });
  } catch (error) {
    console.error('Get member details error:', error);
    res.status(500).json({ error: 'Failed to fetch member details' });
  }
});

/** Date-filtered member attendance; both joins are locked to the active church. */
router.get('/members/:id/attendance', async (req: AuthRequest, res) => {
  let range: ReturnType<typeof attendanceDateRange>;
  try {
    const defaults = defaultAttendanceRange();
    range = attendanceDateRange(req.query.from ?? defaults.from, req.query.to ?? defaults.to);
  } catch (error) {
    return res.status(400).json({ error: (error as Error).message });
  }
  try {
    const tenantId = tid(req)!;
    const member = await excludeDeletedMembers(db('members').where({ id: req.params.id, tenantId }).select('id'), await memberSupportsSoftDelete(db)).first();
    if (!member) return res.status(404).json({ error: 'Member not found' });
    const records = await db('event_attendance as a')
      .innerJoin('events as e', function () {
        this.on('e.id', '=', 'a.eventId').andOn('e.tenantId', '=', 'a.tenantId');
      })
      .where({ 'a.tenantId': tenantId, 'a.memberId': member.id })
      .where('e.startTime', '>=', range.start)
      .where('e.startTime', '<', range.endExclusive)
      .select('a.id', 'a.eventId', 'a.present', 'a.status', 'a.method', 'a.checkInAt',
        'e.title as eventTitle', 'e.startTime as eventStartTime')
      .orderBy('e.startTime', 'desc').orderBy('a.id', 'desc');
    res.json({ records, from: range.from, to: range.to });
  } catch (error) {
    console.error('Get member attendance error:', error);
    res.status(500).json({ error: 'Failed to load member attendance' });
  }
});

/* --- Member profile pictures --------------------------------------- */

/**
 * Serve a member's profile picture as an image response.
 *
 * Returned as raw bytes rather than base64 JSON so the browser can cache it
 * and use it directly in an <img src>. Tenant-scoped: a caller can never read
 * a photo belonging to another church.
 */
router.get('/members/:id/photo', async (req: AuthRequest, res) => {
  try {
    const row = await excludeDeletedMembers(db('members')
      .where({ id: req.params.id, tenantId: tid(req) })
      .select('photo', 'photoMimeType', 'photoUpdatedAt'), await memberSupportsSoftDelete(db))
      .first();
    if (!row || !row.photo) {
      return res.status(404).json({ error: 'This member has no photo' });
    }
    sendImage(res, row.photo, row.photoMimeType, row.photoUpdatedAt);
  } catch (error) {
    console.error('Get member photo error:', error);
    res.status(500).json({ error: 'Failed to fetch member photo' });
  }
});

/**
 * Upload or replace a member's profile picture.
 *
 * Expects { photo: "data:image/jpeg;base64,..." }, already resized and
 * compressed in the browser by src/lib/imageCompress.ts. Everything is
 * re-validated here -- the client is never trusted.
 */
router.post(
  '/members/:id/photo',
  requireRole('CHURCH_ADMIN', 'PASTOR', 'MINISTRY_LEADER', 'SECRETARY'),
  async (req: AuthRequest, res) => {
    try {
      const exists = await db('members')
        .where({ id: req.params.id, tenantId: tid(req) })
        .select('id')
        .first();
      if (!exists) return res.status(404).json({ error: 'Member not found' });

      const img = await decodeProfileImageDataUrl(req.body?.photo);
      await db('members')
        .where({ id: req.params.id, tenantId: tid(req) })
        .update({
          photo: img.buffer,
          photoMimeType: img.mimeType,
          photoUpdatedAt: new Date(),
        });

      await logActivity(req, 'update', 'members', req.params.id, 'photo uploaded');
      res.json({ success: true, bytes: img.bytes, mimeType: img.mimeType });
    } catch (error) {
      handleImageError(error, res, 'Failed to upload member photo');
    }
  },
);

/** Remove a member's profile picture. */
router.delete(
  '/members/:id/photo',
  requireRole('CHURCH_ADMIN', 'PASTOR', 'MINISTRY_LEADER', 'SECRETARY'),
  async (req: AuthRequest, res) => {
    try {
      const updated = await db('members')
        .where({ id: req.params.id, tenantId: tid(req) })
        .update({ photo: null, photoMimeType: null, photoUpdatedAt: null });
      if (!updated) return res.status(404).json({ error: 'Member not found' });
      res.json({ success: true });
    } catch (error) {
      console.error('Delete member photo error:', error);
      res.status(500).json({ error: 'Failed to remove member photo' });
    }
  },
);

export const createRegisteredMember = async (req: AuthRequest, res: Response) => {
  try {
    const { firstName, lastName, email, phone, gender, dateOfBirth, familyId, membershipStatus, notes,
      membershipId, anniversaryDate, maritalStatus, occupation, address, branchId, ministryId, photoUrl,
      photo } = req.body;
    if (!firstName || !lastName) {
      return res.status(400).json({ error: 'firstName and lastName are required' });
    }
    const member: any = {
      id: genId('member'),
      tenantId: tid(req),
      familyId: familyId || null,
      firstName,
      lastName,
      email: email || null,
      phone: phone || null,
      gender: gender || null,
      dateOfBirth: dateOfBirth ? new Date(dateOfBirth) : null,
      membershipStatus: membershipStatus || 'active',
      membershipId: null,
      anniversaryDate: anniversaryDate ? new Date(anniversaryDate) : null,
      maritalStatus: maritalStatus || null,
      occupation: occupation || null,
      address: address || null,
      branchId: branchId || null,
      ministryId: ministryId || null,
      photoUrl: photoUrl || null,
      approvalStatus: 'approved',
      joinDate: new Date(),
      notes: notes || null,
      createdAt: new Date(),
    };

    // Ministries, office, education, family and medical details - shown only
    // for denominations whose portal asks for them, but accepted whenever they
    // are sent so an import or API client is never blocked.
    applyExtendedMemberFields(req.body, member);

    // The one group this member belongs to (a cell, zone or house fellowship).
    const groupError = await applyMemberGroup(tid(req)!, req.body, member);
    if (groupError) return res.status(400).json({ error: groupError });

    // Optional profile picture supplied at creation time, so an admin can add
    // a member and their photo in one step.
    if (photo) {
      const img = await decodeProfileImageDataUrl(photo);
      member.photo = img.buffer;
      member.photoMimeType = img.mimeType;
      member.photoUpdatedAt = new Date();
    }

    const explicitCredentials = Boolean(String(req.body?.username || '').trim() || req.body?.password);
    // Catch malformed explicit credentials before inserting any member row.
    if (explicitCredentials) {
      if (req.body?.username && !isUsableUsername(req.body.username)) return res.status(400).json({ error: USERNAME_RULES });
      if (req.body?.password) {
        const check = validatePortalPassword(req.body.password);
        if (!check.ok) return res.status(400).json({ error: check.error });
      }
    }
    let portalAccess: PortalAccessResult;
    const afterCommit: Array<() => Promise<void>> = [];
    const ministryIds = normalizeMinistryIds(req.body.ministryIds ?? req.body.ministries);
    // Save the member and login together. A rejected or failed account creation
    // rolls back the profile too, so a 201 response cannot conceal broken credentials.
    await db.transaction(async trx => {
      member.membershipId = await allocateMemberId(trx, tid(req)!, membershipId);
      await trx('members').insert(member);
      await syncMemberMinistries(tid(req)!, member, ministryIds, req.user?.uid, trx);
      await linkSpouse(tid(req)!, member, trx);
      await linkChildren(tid(req)!, member.id, normalizeChildren(req.body.children), trx);
      portalAccess = await provisionPortalAccess(tid(req)!, member, {
        connection: trx,
        deferNotifications: deliver => { afterCommit.push(deliver); },
        baseUrl: publicBaseUrl(req),
        username: req.body?.username,
        password: req.body?.password,
        activate: portalActivationPreference(req.body?.activateNow),
      });
      if (explicitCredentials && !portalAccess.created) {
        const failure = new Error(portalAccess.message) as Error & { portalFailure?: PortalAccessResult };
        failure.portalFailure = portalAccess;
        throw failure;
      }
    });

    // A swallowed SQL failure in PostgreSQL can turn COMMIT into a rollback.
    // Verify persisted state on a fresh connection before claiming success or sending credentials.
    const persisted = await db('members').where({ id: member.id, tenantId: tid(req) }).select('id').first();
    const persistedLogin = !portalAccess.created || await db('users').where({ memberId: member.id, tenantId: tid(req) }).select('uid').first();
    if (!persisted || !persistedLogin) {
      console.error('[members] Registration persistence verification failed.', { tenantId: tid(req), memberId: member.id });
      return res.status(503).json({ error: 'Registration could not be verified. Refresh the member list before retrying to avoid duplicates.' });
    }
    console.info('[members] Registration committed.', { tenantId: tid(req), memberId: member.id, portalCreated: portalAccess.created });
    for (const deliver of afterCommit) {
      try { await deliver(); } catch { console.warn('[members] After-commit notification failed; member and account remain saved.'); }
    }
    const newMemberName = memberLabel(member);
    void pushToTenantRoles(tid(req)!, ['CHURCH_ADMIN'], {
      title: 'New member registered',
      body: `${newMemberName} was added to the church register.`,
      url: '/church/members',
      tag: `member-${member.id}`,
    }, { excludeUserId: req.user?.uid || null }).catch(() => undefined);
    void pushToTenantRoles(tid(req)!, ['PASTOR'], {
      title: 'New member registered',
      body: `${newMemberName} was added to the church register.`,
      url: '/pastor/members',
      tag: `member-${member.id}`,
    }, { excludeUserId: req.user?.uid || null }).catch(() => undefined);
    void pushToTenantRoles(tid(req)!, ['SECRETARY'], {
      title: 'New member registered',
      body: `${newMemberName} was added to the church register.`,
      url: '/secretary/members',
      tag: `member-${member.id}`,
    }, { excludeUserId: req.user?.uid || null }).catch(() => undefined);
    // Never echo the raw image bytes back in the JSON response.
    const { photo: _omitPhoto, ...safeMember } = member;
    res.status(201).json({
      ...expandMemberProfile(safeMember, ministryIds),
      hasPhoto: Boolean(member.photo),
      portalAccess,
    });
  } catch (error) {
    if ((error as any)?.portalFailure) {
      const failure = (error as any).portalFailure;
      return res.status(400).json({ error: failure.message, reason: failure.reason });
    }
    if ((error as any)?.status) return res.status((error as any).status).json({ error: (error as Error).message });
    handleImageError(error, res, 'Failed to create member');
  }
};
router.post('/members', requireRole('CHURCH_ADMIN', 'PASTOR', 'MINISTRY_LEADER', 'SECRETARY'), createRegisteredMember);

/**
 * Send (or re-send) a member's portal invitation.
 *
 * Used when a member was registered without an email address, never received
 * the first invitation, or has forgotten the temporary password. Each call
 * issues a NEW password: the old one is a hash we cannot read back, and a fresh
 * credential is safer than any mechanism for recovering the previous one.
 */
router.post('/members/:id/portal-access', requireRole('CHURCH_ADMIN', 'PASTOR', 'SECRETARY'), async (req: AuthRequest, res) => {
  try {
    const tenantId = tid(req);
    const member = await excludeDeletedMembers(db('members').where({ id: req.params.id, tenantId }), await memberSupportsSoftDelete(db)).first();
    if (!member) return res.status(404).json({ error: 'Member not found' });

    // An address can be supplied here, which is how an admin gives portal
    // access to a member registered without one.
    const email = req.body?.email ? String(req.body.email).trim() : '';
    if (email && email.toLowerCase() !== String(member.email || '').toLowerCase()) {
      await db('members').where({ id: member.id, tenantId }).update({ email });
      member.email = email;
    }

    const result = await provisionPortalAccess(tenantId!, member, {
      baseUrl: publicBaseUrl(req),
      reset: true,
      username: req.body?.username,
      password: req.body?.password,
      activate: portalActivationPreference(req.body?.activateNow),
    });

    if (!result.created) {
      return res.status(400).json({ error: result.message, reason: result.reason });
    }

    await logActivity(req, 'MEMBER_PORTAL_INVITE', 'members', member.id);

    const pending = result.status === 'pending';
    res.json({
      success: true,
      email: result.email,
      username: result.username,
      status: result.status,
      emailSent: result.emailSent,
      smsSent: result.smsSent,
      message:
        result.emailSent || result.smsSent
          ? pending
            ? `Sent to ${result.email}. The member must click the activation link before signing in — or you can activate the account here.`
            : `A new portal login was sent to ${result.email}.`
          : result.email ? `The portal login was created for ${result.username || result.email}, but the invitation could not be delivered. Share the chosen credentials securely or check email/SMS settings.` : `Portal access is ready for ${result.username}. The member can sign in with the username and password you entered. Share them securely.`,
    });
  } catch (error) {
    console.error('POST /members/:id/portal-access error:', error);
    res.status(500).json({ error: 'Failed to send the portal invitation' });
  }
});

/**
 * Activate a member's portal account on the church's behalf.
 *
 * The member normally activates themselves from the link in their invitation.
 * This is the other half of that: a member with no working email address, or
 * one standing at the church office, can be vouched for by an admin. The
 * account is marked as activated BY the church rather than by the member, so
 * the distinction survives in the record.
 */
router.post('/members/:id/portal-activate', requireRole('CHURCH_ADMIN', 'PASTOR', 'SECRETARY'), async (req: AuthRequest, res) => {
  try {
    const tenantId = tid(req);
    const member = await excludeDeletedMembers(db('members').where({ id: req.params.id, tenantId }), await memberSupportsSoftDelete(db)).first();
    if (!member) return res.status(404).json({ error: 'Member not found' });

    const account = member.portalUserUid
      ? await db('users').where({ uid: member.portalUserUid }).first()
      : await db('users').where({ memberId: member.id, tenantId }).first();

    if (!account) {
      return res.status(400).json({
        error: 'This member has no portal login yet. Use “Manage member portal access” first.',
      });
    }

    // Deactivating is the same switch in reverse, so both live here rather than
    // in two endpoints that could drift apart.
    const activate = req.body?.active !== false;
    const now = new Date();

    if (activate) {
      await db('users').where({ uid: account.uid }).update({
        status: 'active',
        // The token is spent: leaving it live would keep a second way in that
        // nobody is tracking.
        verificationToken: null,
        verificationExpiresAt: null,
        verifiedAt: account.verifiedAt || now,
        verifiedBy: account.verifiedBy || 'church',
      });
    } else {
      await db('users').where({ uid: account.uid }).update({ status: 'suspended' });
    }

    await db('members')
      .where({ id: member.id, tenantId })
      .update({ portalStatus: activate ? 'active' : 'suspended' });

    await logActivity(req, activate ? 'MEMBER_PORTAL_ACTIVATED' : 'MEMBER_PORTAL_SUSPENDED', 'members', member.id);

    res.json({
      success: true,
      status: activate ? 'active' : 'suspended',
      message: activate
        ? `${member.firstName || 'This member'} can now sign in to the member portal.`
        : `${member.firstName || 'This member'} can no longer sign in to the member portal.`,
    });
  } catch (error) {
    console.error('POST /members/:id/portal-activate error:', error);
    res.status(500).json({ error: 'Failed to change the portal account' });
  }
});

/**
 * POST /members/import  -- bulk member import from a spreadsheet.
 *
 * The browser parses the .xlsx/.csv file (SheetJS) and posts plain JSON rows
 * plus the column mapping the user confirmed. The server then re-runs the SAME
 * validation used for the preview (src/lib/memberImport.ts): a client-side
 * check is a convenience, never a trust boundary.
 *
 * Behaviour that matters to a church secretary uploading a real register:
 *  - The whole import is one transaction. A failure at row 900 rolls back the
 *    earlier 899 rather than leaving a half-imported register that is painful
 *    to reconcile by hand.
 *  - Rows that fail validation are REPORTED, not silently dropped, and are
 *    identified by their spreadsheet row number.
 *  - Members whose email already exists in this church are skipped by default,
 *    so re-uploading a corrected file does not create duplicates.
 */
router.post('/members/import', requireRole('CHURCH_ADMIN', 'PASTOR', 'SECRETARY'), async (req: AuthRequest, res) => {
  try {
    const { rows, mapping, skipExistingEmails = true, dryRun = false } = req.body || {};

    if (!Array.isArray(rows)) {
      return res.status(400).json({ error: 'rows must be an array of spreadsheet rows' });
    }
    if (!mapping || typeof mapping !== 'object') {
      return res.status(400).json({ error: 'mapping must be an object of field -> column name' });
    }
    if (rows.length > MAX_IMPORT_ROWS) {
      return res.status(413).json({
        error: `This import has ${rows.length} rows, which exceeds the limit of ${MAX_IMPORT_ROWS}. Please split the file.`,
      });
    }

    const tenantId = tid(req);
    const validation = validateImportRows(rows, mapping);

    if (validation.fatalErrors.length > 0) {
      return res.status(400).json({
        error: validation.fatalErrors[0],
        fatalErrors: validation.fatalErrors,
      });
    }

    // Which of these emails does this church already have? Chunked because
    // SQLite caps bound parameters near 999, and a 2000-row file would blow
    // straight past that limit in a single whereIn.
    const candidateEmails = Array.from(
      new Set(
        validation.validRows
          .map((r) => r.member!.email?.toLowerCase())
          .filter((e): e is string => Boolean(e)),
      ),
    );
    const existingEmails = new Set<string>();
    for (let i = 0; i < candidateEmails.length; i += 500) {
      const chunk = candidateEmails.slice(i, i + 500);
      const found = await db('members')
        .where({ tenantId })
        .whereIn(db.raw('lower(??)', ['email']) as any, chunk)
        .select('email');
      for (const row of found) {
        if (row.email) existingEmails.add(String(row.email).toLowerCase());
      }
    }

    const skipped: Array<{ rowNumber: number; reason: string }> = [];
    const toInsert: any[] = [];

    validation.validRows.forEach((result, index) => {
      const member = result.member as NormalizedMember;
      const email = member.email?.toLowerCase();

      if (email && existingEmails.has(email) && skipExistingEmails) {
        skipped.push({ rowNumber: result.rowNumber, reason: `A member with email ${email} already exists` });
        return;
      }

      toInsert.push({
        id: genId('member'),
        tenantId,
        familyId: null,
        firstName: member.firstName,
        lastName: member.lastName,
        email: member.email,
        phone: member.phone,
        gender: member.gender,
        dateOfBirth: member.dateOfBirth ? new Date(member.dateOfBirth) : null,
        membershipStatus: member.membershipStatus,
        membershipId: member.membershipId || null,
        anniversaryDate: member.anniversaryDate ? new Date(member.anniversaryDate) : null,
        maritalStatus: member.maritalStatus,
        occupation: member.occupation,
        address: member.address,
        branchId: null,
        ministryId: null,
        photoUrl: null,
        approvalStatus: 'approved',
        joinDate: new Date(),
        notes: member.notes,
        createdAt: new Date(),
      });

      // Guards against the same email appearing twice inside one upload.
      if (email) existingEmails.add(email);
    });

    const summary = {
      totalRows: rows.length,
      imported: dryRun ? 0 : toInsert.length,
      importable: toInsert.length,
      skipped: skipped.length,
      failed: validation.invalidRows.length,
      duplicateEmailsInFile: validation.duplicateEmails,
      skippedRows: skipped,
      failedRows: validation.invalidRows.map((r) => ({ rowNumber: r.rowNumber, errors: r.errors })),
      warnings: validation.rows
        .filter((r) => r.warnings.length > 0)
        .map((r) => ({ rowNumber: r.rowNumber, warnings: r.warnings })),
    };

    // dryRun gives the UI an authoritative server-side preview, including
    // duplicate detection against the live register, before anything is written.
    if (dryRun) {
      return res.json({ success: true, dryRun: true, ...summary });
    }

    if (toInsert.length > 0) {
      await db.transaction(async (trx) => {
        for (const member of toInsert) {
          member.membershipId = await allocateMemberId(trx, tenantId!, member.membershipId);
          await trx('members').insert(member);
        }

      });
    }

    await logActivity(
      req,
      'create',
      'members',
      undefined,
      `imported ${toInsert.length} members from spreadsheet (${skipped.length} skipped, ${validation.invalidRows.length} failed)`,
    );

    res.status(201).json({ success: true, ...summary });
  } catch (error) {
    console.error('POST /members/import error:', error);
    if ((error as any)?.status) return res.status((error as any).status).json({ error: (error as Error).message });
    res.status(500).json({ error: 'Failed to import members' });
  }
});

router.put('/members/:id', requireRole('CHURCH_ADMIN', 'PASTOR', 'MINISTRY_LEADER', 'SECRETARY'), async (req: AuthRequest, res) => {
  try {
    const existing = await excludeDeletedMembers(db('members')
      .where({ id: req.params.id, tenantId: tid(req) }), await memberSupportsSoftDelete(db))
      .first();
    if (!existing) return res.status(404).json({ error: 'Member not found' });
    const allowed = ['firstName', 'lastName', 'email', 'phone', 'gender', 'dateOfBirth', 'familyId', 'membershipStatus', 'notes',
      'membershipId', 'anniversaryDate', 'maritalStatus', 'occupation', 'address', 'branchId', 'ministryId', 'photoUrl', 'approvalStatus'];
    const updates: any = {};
    for (const key of allowed) {
      if (key in req.body) updates[key] = req.body[key];
    }
    if ('membershipId' in updates) {
      const id = normalizeMemberId(updates.membershipId);
      if (!id) return res.status(400).json({ error: 'Member ID must contain exactly six digits.' });
      if (await db('members').where({ tenantId: tid(req), membershipId: id }).whereNot({ id: req.params.id }).first()) return res.status(409).json({ error: 'This member ID is already in use.' });
      updates.membershipId = id;
    }
    // HTML date inputs represent an unset date as an empty string. Writing that
    // string into a Postgres timestamp aborts the entire UPDATE, which made an
    // edit to an unrelated field appear to do nothing. Empty dates explicitly
    // clear the value; populated dates are validated before the write.
    for (const field of ['dateOfBirth', 'anniversaryDate']) {
      if (!(field in updates)) continue;
      if (!updates[field]) {
        updates[field] = null;
        continue;
      }
      const parsed = new Date(updates[field]);
      if (Number.isNaN(parsed.getTime())) {
        return res.status(400).json({ error: `${field} must be a valid date.` });
      }
      updates[field] = parsed;
    }

    // Empty optional text/select values are stored as NULL rather than empty
    // strings, keeping relationship IDs and contact fields consistent.
    for (const field of ['email', 'phone', 'gender', 'familyId', 'notes', 'maritalStatus',
      'occupation', 'address', 'branchId', 'ministryId', 'photoUrl', 'approvalStatus']) {
      if (field in updates && updates[field] === '') updates[field] = null;
    }

    applyExtendedMemberFields(req.body, updates);

    // `photo` is handled separately from the `allowed` list because it needs
    // validation and decoding. Passing photo: null clears the picture.
    if ('photo' in req.body) {
      if (req.body.photo === null || req.body.photo === '') {
        updates.photo = null;
        updates.photoMimeType = null;
        updates.photoUpdatedAt = null;
      } else {
        const img = await decodeProfileImageDataUrl(req.body.photo);
        updates.photo = img.buffer;
        updates.photoMimeType = img.mimeType;
        updates.photoUpdatedAt = new Date();
      }
    }

    // Ministry assignments live in their own table, so a request that changes
    // only ministries has no member columns to update - and must not be
    // rejected as an empty edit.
    const groupError = await applyMemberGroup(tid(req)!, req.body, updates);
    if (groupError) return res.status(400).json({ error: groupError });

    const ministriesSupplied = 'ministryIds' in req.body || 'ministries' in req.body;
    if (ministriesSupplied) updates.ministryId = null; // Multi-ministry assignments supersede legacy single-ministry data.
    if (Object.keys(updates).length === 0 && !ministriesSupplied) {
      return res.status(400).json({ error: 'No updatable fields were supplied' });
    }

    await db.transaction(async trx => {
      if (Object.keys(updates).length > 0) await trx('members').where({ id: req.params.id, tenantId: tid(req) }).update(updates);
      if (ministriesSupplied) await syncMemberMinistries(tid(req)!, { ...existing, ...updates, id: req.params.id }, normalizeMinistryIds(req.body.ministryIds ?? req.body.ministries), req.user?.uid, trx);
    });

    const changedAt = new Date();

    // A change of standing is recorded as it happens. Deaths and transfers out
    // are counted from this history rather than from the member record, because
    // the record only says how things stand now: without the moment of change,
    // a member who died in March would go on being counted as a death in every
    // later period.
    if (updates.membershipStatus && updates.membershipStatus !== existing.membershipStatus) {
      const member = { ...existing, ...updates, id: existing.id };
      await recordStatusChange(
        tid(req)!,
        member,
        'membership',
        existing.membershipStatus || null,
        updates.membershipStatus,
        req.user?.uid,
        changedAt,
      );

      // The matching date is stamped on the member record too, so the register
      // itself reads correctly -- but only when the church has not supplied a
      // more accurate date, which it often will: a death is usually entered days
      // after it happened.
      const stamp: any = {};
      if (updates.membershipStatus === 'deceased' && !existing.dateOfDeath && !('dateOfDeath' in updates)) {
        stamp.dateOfDeath = changedAt;
      }
      if (updates.membershipStatus === 'transferred' && !existing.transferOutDate && !('transferOutDate' in updates)) {
        stamp.transferOutDate = changedAt;
      }
      if (Object.keys(stamp).length) {
        await db('members').where({ id: req.params.id, tenantId: tid(req) }).update(stamp);
      }
    }

    if ('spouseMemberId' in updates && updates.spouseMemberId) {
      await linkSpouse(tid(req)!, { ...existing, ...updates, id: req.params.id });
    }
    if ('children' in req.body || 'hasChildren' in req.body) {
      await linkChildren(tid(req)!, req.params.id, normalizeChildren(req.body.children));
    }
    res.json({ success: true });
  } catch (error) {
    handleImageError(error, res, 'Failed to update member');
  }
});

/**
 * Remove a member from the church workspace by soft deleting the record.
 * The member disappears from every church list, report and portal, while the
 * platform super admin can still restore the row or delete it permanently.
 */
router.delete('/members/:id', requireRole('CHURCH_ADMIN', 'PASTOR'), async (req: AuthRequest, res) => {
  try {
    const existing = await excludeDeletedMembers(db('members')
      .where({ id: req.params.id, tenantId: tid(req) }), await memberSupportsSoftDelete(db))
      .first();
    if (!existing) return res.status(404).json({ error: 'Member not found' });
    await db('members')
      .where({ id: existing.id, tenantId: tid(req) })
      .update({ deletedAt: new Date(), deletedBy: req.user?.uid || null });
    await logActivity(req, 'soft_delete', 'members', existing.id);
    res.json({ success: true, softDeleted: true, message: 'Member moved to deleted members. A super admin can restore or permanently delete them.' });
  } catch (error) {
    console.error('Delete member error:', error);
    res.status(500).json({ error: 'Failed to delete member' });
  }
});

/* ------------------------------------------------------------------ */
/* Families                                                           */
/* ------------------------------------------------------------------ */
router.get('/families', async (req: AuthRequest, res) => {
  try {
    const families = await db('families')
      .where({ tenantId: tid(req) })
      .orderBy('name', 'asc');
    res.json({ data: families });
  } catch (error) {
    res.status(500).json({ error: 'Failed to fetch families' });
  }
});

router.post('/families', requireRole('CHURCH_ADMIN', 'PASTOR', 'MINISTRY_LEADER'), async (req: AuthRequest, res) => {
  try {
    const { name, primaryContactId, address, phone } = req.body;
    if (!name) return res.status(400).json({ error: 'name is required' });
    const family = {
      id: genId('family'),
      tenantId: tid(req),
      name,
      primaryContactId: primaryContactId || null,
      address: address || null,
      phone: phone || null,
      createdAt: new Date(),
    };
    await db('families').insert(family);
    res.status(201).json(family);
  } catch (error) {
    res.status(500).json({ error: 'Failed to create family' });
  }
});

/* ------------------------------------------------------------------ */
/* Events + attendance / check-in                                     */
/* ------------------------------------------------------------------ */
const EVENT_PRIVILEGED_ROLES = new Set(['SUPER_ADMIN', 'CHURCH_ADMIN', 'PASTOR']);
const eventActorRole = (req: AuthRequest): string => String((req as any).dbUser?.role || req.user?.role || '');
const eventActorUid = (req: AuthRequest): string => String((req as any).dbUser?.uid || req.user?.uid || '');
const eventIsPrivileged = (req: AuthRequest): boolean => EVENT_PRIVILEGED_ROLES.has(eventActorRole(req));

/** Accounts of members registered for an event, used for cancellation push. */
async function eventRegisteredUserIds(tenantId: string, eventId: string): Promise<string[]> {
  try {
    const rows = await db('event_attendance')
      .where({ tenantId, eventId })
      .whereIn('status', ['registered', 'checked_in', 'checked_out'])
      .select('memberId');
    const memberIds = new Set<string>();
    const directUids = new Set<string>();
    for (const row of rows as any[]) {
      const id = String(row.memberId || '');
      if (!id) continue;
      if (id.startsWith('u_')) directUids.add(id.slice(2));
      else memberIds.add(id);
    }
    const users = await db('users')
      .where({ tenantId })
      .where(function () { this.whereNull('status').orWhere('status', 'active'); })
      .select('uid', 'memberId', 'email');
    const members = memberIds.size
      ? await db('members').where({ tenantId }).whereIn('id', [...memberIds]).select('id', 'portalUserUid', 'email')
      : [];
    const uids = new Set<string>(directUids);
    for (const m of members as any[]) {
      const match = (users as any[]).find(
        (u) =>
          (m.portalUserUid && String(u.uid) === String(m.portalUserUid)) ||
          String(u.memberId || '') === String(m.id) ||
          (m.email && u.email && String(u.email).toLowerCase() === String(m.email).toLowerCase()),
      );
      if (match) uids.add(String(match.uid));
    }
    return [...uids];
  } catch {
    return [];
  }
}

router.get('/events', async (req: AuthRequest, res) => {
  try {
    const tenantId = tid(req);
    const { upcoming } = req.query;
    let query = db('events').where({ tenantId });
    if (upcoming === 'true') query = query.where('startTime', '>=', new Date());
    const events = (await query.orderBy('startTime', 'asc')) as any[];
    const ids = events.map((e) => e.id);
    const counts = new Map<string, number>();
    if (ids.length) {
      const countRows = await db('event_attendance')
        .where({ tenantId })
        .whereIn('eventId', ids)
        .whereIn('status', ['registered', 'checked_in', 'checked_out'])
        .groupBy('eventId')
        .select('eventId')
        .count('id as count');
      for (const r of countRows as any[]) counts.set(String(r.eventId), Number(r.count) || 0);
    }
    const ministries = await db('ministries').where({ tenantId }).select('id', 'name');
    const groups = await db('church_groups').where({ tenantId }).select('id', 'name');
    const ministryMap = new Map<string, string>((ministries as any[]).map((m) => [String(m.id), m.name]));
    const groupMap = new Map<string, string>((groups as any[]).map((g) => [String(g.id), g.name]));
    const uid = eventActorUid(req);
    const privileged = eventIsPrivileged(req);
    const now = Date.now();

    res.json({
      data: events.map((ev) => {
        const isPast = ev.startTime ? new Date(ev.startTime).getTime() < now : false;
        const status = ev.status || 'scheduled';
        return {
          ...ev,
          status,
          registeredCount: counts.get(String(ev.id)) || 0,
          ministryName: ev.ministryId ? ministryMap.get(String(ev.ministryId)) || null : null,
          groupName: ev.groupId ? groupMap.get(String(ev.groupId)) || null : null,
          isPast,
          locked: isPast || status === 'cancelled',
          canManage: privileged || String(ev.createdBy || '') === uid,
        };
      }),
    });
  } catch (error) {
    console.error('GET /events error:', error);
    res.status(500).json({ error: 'Failed to fetch events' });
  }
});

router.post('/events', requireRole('CHURCH_ADMIN', 'PASTOR', 'MINISTRY_LEADER', 'SECRETARY'), async (req: AuthRequest, res) => {
  try {
    const tenantId = tid(req);
    const { description, location, startTime, endTime, category } = req.body;
    const title = req.body?.title || req.body?.name;
    if (!title || !String(title).trim() || !startTime) {
      return res.status(400).json({
        error: 'An event name and a start time are both required.',
      });
    }
    const start = new Date(startTime);
    if (Number.isNaN(start.getTime())) {
      return res.status(400).json({ error: 'That start time is not a valid date and time.' });
    }
    const end = endTime ? new Date(endTime) : null;
    if (end && Number.isNaN(end.getTime())) {
      return res.status(400).json({ error: 'That end time is not a valid date and time.' });
    }
    if (end && end.getTime() < start.getTime()) {
      return res.status(400).json({ error: 'The end time cannot be before the start time.' });
    }
    const ministryId = req.body.ministryId ? String(req.body.ministryId) : null;
    const groupId = req.body.groupId ? String(req.body.groupId) : null;
    let ministry: any = null;
    if (ministryId) {
      ministry = await db('ministries').where({ id: ministryId, tenantId }).first();
      if (!ministry) return res.status(400).json({ error: 'Choose a ministry from this church.' });
    }
    if (groupId && !await db('church_groups').where({ id: groupId, tenantId }).first()) {
      return res.status(400).json({ error: 'Choose a group from this church.' });
    }
    if (ministryId && groupId) return res.status(400).json({ error: 'An event belongs to either a ministry/department or a group, not both.' });
    const role = eventActorRole(req);
    if (role === 'MINISTRY_LEADER') {
      if (!ministry || String(ministry.leaderId || '') !== eventActorUid(req)) {
        return res.status(403).json({ error: 'You can only create events for a ministry or department you lead.' });
      }
    }

    const event = {
      id: genId('event'),
      tenantId,
      title: String(title).trim(),
      description: description || null,
      location: location || null,
      startTime: start,
      endTime: end,
      category: category || 'service',
      ministryId,
      groupId,
      status: 'scheduled',
      createdBy: eventActorUid(req) || req.user?.uid || null,
      createdAt: new Date(),
    };
    await db('events').insert(event);
    await logActivity(req, 'create', 'events', event.id);
    const when = event.startTime ? new Date(event.startTime).toLocaleString() : 'Soon';
    void pushToTenantRoles(
      tenantId,
      ['CHURCH_ADMIN', 'PASTOR', 'MINISTRY_LEADER', 'GROUP_LEADER', 'FINANCE', 'SECRETARY', 'MEMBER'],
      {
        title: `New event: ${event.title}`,
        body: `${when}${event.location ? ` · ${event.location}` : ''}.`,
        url: '/member/events',
        tag: `event-${event.id}`,
      },
      { excludeUserId: event.createdBy || null },
    ).catch(() => undefined);
    res.status(201).json(event);
  } catch (error) {
    console.error('POST /events error:', error);
    res.status(500).json({ error: 'Failed to create event' });
  }
});

router.put('/events/:id', requireRole('CHURCH_ADMIN', 'PASTOR', 'MINISTRY_LEADER', 'SECRETARY'), async (req: AuthRequest, res) => {
  try {
    const tenantId = tid(req);
    const existing = await db('events').where({ id: req.params.id, tenantId }).first();
    if (!existing) return res.status(404).json({ error: 'Event not found' });
    if (existing.startTime && new Date(existing.startTime).getTime() < Date.now()) {
      return res.status(423).json({ error: 'Past events are locked and cannot be edited, so attendance history stays accurate.' });
    }
    if ((existing.status || 'scheduled') === 'cancelled') {
      return res.status(423).json({ error: 'This event was cancelled and is locked.' });
    }
    const privileged = eventIsPrivileged(req);
    if (!privileged && String(existing.createdBy || '') !== eventActorUid(req)) {
      return res.status(403).json({ error: 'Only the event creator, a pastor or a church admin can edit this event.' });
    }
    const body = req.body || {};
    const updates: any = {};

    if ('title' in body || 'name' in body) {
      const title = String(body.title ?? body.name ?? '').trim();
      if (!title) return res.status(400).json({ error: 'An event name is required.' });
      if (title.length > 200) return res.status(400).json({ error: 'Event name is too long.' });
      updates.title = title;
    }
    if ('description' in body) updates.description = String(body.description ?? '').trim() || null;
    if ('location' in body) updates.location = String(body.location ?? '').trim() || null;
    if ('category' in body) updates.category = String(body.category || 'service');
    if ('ministryId' in body) {
      const ministryId = body.ministryId ? String(body.ministryId) : null;
      let ministry: any = null;
      if (ministryId) {
        ministry = await db('ministries').where({ id: ministryId, tenantId }).first();
        if (!ministry) return res.status(400).json({ error: 'Choose a ministry from this church.' });
      }
      if (eventActorRole(req) === 'MINISTRY_LEADER') {
        if (!ministry || String(ministry.leaderId || '') !== eventActorUid(req)) {
          return res.status(403).json({ error: 'You can only manage events for a ministry or department you lead.' });
        }
      }
      updates.ministryId = ministryId;
      if (ministryId) updates.groupId = null;
    }
    if ('groupId' in body) {
      const groupId = body.groupId ? String(body.groupId) : null;
      if (groupId && !await db('church_groups').where({ id: groupId, tenantId }).first()) {
        return res.status(400).json({ error: 'Choose a group from this church.' });
      }
      if (eventActorRole(req) === 'MINISTRY_LEADER') {
        return res.status(403).json({ error: 'Only a church admin, pastor or event creator can move an event to a group.' });
      }
      updates.groupId = groupId;
      if (groupId) updates.ministryId = null;
    }
    if ('startTime' in body) {
      const start = body.startTime ? new Date(body.startTime) : null;
      if (!start || Number.isNaN(start.getTime())) return res.status(400).json({ error: 'That start time is not a valid date and time.' });
      if (start.getTime() < Date.now()) {
        return res.status(400).json({ error: 'An upcoming event must start in the future.' });
      }
      updates.startTime = start;
    }
    if ('endTime' in body) {
      if (!body.endTime) updates.endTime = null;
      else {
        const end = new Date(body.endTime);
        if (Number.isNaN(end.getTime())) return res.status(400).json({ error: 'That end time is not a valid date and time.' });
        updates.endTime = end;
      }
    }
    const effectiveStart = updates.startTime ?? (existing.startTime ? new Date(existing.startTime) : null);
    const effectiveEnd = 'endTime' in updates ? updates.endTime : (existing.endTime ? new Date(existing.endTime) : null);
    if (effectiveEnd && effectiveStart && effectiveEnd.getTime() < effectiveStart.getTime()) {
      return res.status(400).json({ error: 'The end time cannot be before the start time.' });
    }
    if (!Object.keys(updates).length) return res.status(400).json({ error: 'No event changes were supplied.' });
    await db('events').where({ id: req.params.id, tenantId }).update(updates);
    await logActivity(req, 'update', 'events', req.params.id);
    const updatedEvent = await db('events').where({ id: req.params.id, tenantId }).first();
    const when = updatedEvent?.startTime ? new Date(updatedEvent.startTime).toLocaleString() : 'Soon';
    void pushToTenantRoles(
      tenantId,
      ['CHURCH_ADMIN', 'PASTOR', 'MINISTRY_LEADER', 'GROUP_LEADER', 'SECRETARY', 'MEMBER'],
      {
        title: `Event updated: ${updatedEvent?.title || 'Church event'}`,
        body: `${when}${updatedEvent?.location ? ` · ${updatedEvent.location}` : ''}.`,
        url: '/member/events',
        tag: `event-${updatedEvent?.id || req.params.id}`,
      },
      { excludeUserId: existing.createdBy || eventActorUid(req) || null },
    ).catch(() => undefined);
    res.json({ success: true, event: updatedEvent });
  } catch (error) {
    console.error('PUT /events/:id error:', error);
    res.status(500).json({ error: 'Failed to update event' });
  }
});

/**
 * Cancel an upcoming event. The record stays for history (and as Cancelled in
 * members' events), while everyone holding a registration is notified by push.
 */
router.post('/events/:id/cancel', requireRole('CHURCH_ADMIN', 'PASTOR', 'MINISTRY_LEADER', 'SECRETARY'), async (req: AuthRequest, res) => {
  try {
    const tenantId = tid(req);
    const existing = await db('events').where({ id: req.params.id, tenantId }).first();
    if (!existing) return res.status(404).json({ error: 'Event not found' });
    if (existing.startTime && new Date(existing.startTime).getTime() < Date.now()) {
      return res.status(423).json({ error: 'Past events are locked and cannot be cancelled.' });
    }
    if (!eventIsPrivileged(req) && String(existing.createdBy || '') !== eventActorUid(req)) {
      return res.status(403).json({ error: 'Only the event creator, a pastor or a church admin can cancel this event.' });
    }
    if ((existing.status || 'scheduled') === 'cancelled') {
      return res.json({ success: true, message: 'This event is already cancelled.' });
    }

    const userIds = await eventRegisteredUserIds(tenantId, existing.id);
    await db('events').where({ id: existing.id, tenantId }).update({
      status: 'cancelled',
      cancelledAt: new Date(),
      cancelledBy: eventActorUid(req) || null,
    });
    await db('event_attendance')
      .where({ tenantId, eventId: existing.id, status: 'registered' })
      .update({ status: 'cancelled' });

    if (userIds.length) {
      const when = existing.startTime ? new Date(existing.startTime).toLocaleString() : 'Soon';
      void sendPushToUsers(
        userIds,
        {
          title: `Event cancelled: ${existing.title}`,
          body: `${when}${existing.location ? ` · ${existing.location}` : ''} has been cancelled.`,
          url: '/member/events',
          tag: `event-${existing.id}`,
        },
        tenantId,
      ).catch(() => undefined);
    }
    await logActivity(req, 'cancel', 'events', existing.id, `notified ${userIds.length}`);
    res.json({ success: true, message: 'Event cancelled. Registered members were notified.', notified: userIds.length });
  } catch (error) {
    console.error('POST /events/:id/cancel error:', error);
    res.status(500).json({ error: 'Failed to cancel event' });
  }
});

router.delete('/events/:id', requireRole('CHURCH_ADMIN', 'PASTOR'), async (req: AuthRequest, res) => {
  try {
    const existing = await db('events').where({ id: req.params.id, tenantId: tid(req) }).first();
    if (!existing) return res.status(404).json({ error: 'Event not found' });
    if (existing.startTime && new Date(existing.startTime).getTime() < Date.now()) {
      return res.status(423).json({ error: 'Past events are locked and cannot be deleted.' });
    }
    const deleted = await db('events')
      .where({ id: req.params.id, tenantId: tid(req) })
      .delete();
    if (!deleted) return res.status(404).json({ error: 'Event not found' });
    await db('event_attendance').where({ eventId: req.params.id, tenantId: tid(req) }).delete();
    res.json({ success: true });
  } catch (error) {
    res.status(500).json({ error: 'Failed to delete event' });
  }
});

// Child / member check-in. Returns a short pickup code for child check-in.
router.post('/events/:id/checkin', async (req: AuthRequest, res) => {
  try {
    const event = await db('events')
      .where({ id: req.params.id, tenantId: tid(req) })
      .first();
    if (!event) return res.status(404).json({ error: 'Event not found' });
    const { memberId, childName, guardianName } = req.body;
    if (!memberId && !childName) {
      return res.status(400).json({ error: 'Provide either memberId or childName' });
    }
    const checkInCode = String(Math.floor(1000 + Math.random() * 9000));
    if (req.body.ministryId && !await db('ministries').where({ id: req.body.ministryId, tenantId: tid(req) }).first()) return res.status(400).json({ error: 'Choose a ministry from this church.' });
    const record = {
      ...(req.body.ministryId ? { ministryId: req.body.ministryId } : {}),
      tenantId: tid(req),
      eventId: req.params.id,
      memberId: memberId || null,
      childName: childName || null,
      guardianName: guardianName || null,
      checkInCode,
      status: 'checked_in',
      checkedInBy: req.user?.uid || null,
      checkInAt: new Date(),
      createdAt: new Date(),
    };
    const [insertedId] = await db('event_attendance').insert(record).returning('id');
    const id = typeof insertedId === 'object' ? insertedId.id : insertedId;
    res.status(201).json({ ...record, id, checkInCode });
  } catch (error) {
    console.error('Check-in error:', error);
    res.status(500).json({ error: 'Failed to check in' });
  }
});

router.post('/events/:id/checkout', async (req: AuthRequest, res) => {
  try {
    const { attendanceId, checkInCode } = req.body;
    const match: any = { tenantId: tid(req), eventId: req.params.id, status: 'checked_in' };
    if (attendanceId) match.id = attendanceId;
    if (checkInCode) match.checkInCode = String(checkInCode);
    const updated = await db('event_attendance')
      .where(match)
      .update({ status: 'checked_out', checkOutAt: new Date() });
    if (!updated) return res.status(404).json({ error: 'No matching check-in found' });
    res.json({ success: true });
  } catch (error) {
    res.status(500).json({ error: 'Failed to check out' });
  }
});

router.get('/events/:id/attendance', async (req: AuthRequest, res) => {
  try {
    const rows = await db('event_attendance')
      .where({ eventId: req.params.id, tenantId: tid(req) })
      .orderBy('checkInAt', 'desc');
    res.json({ data: rows, total: rows.length });
  } catch (error) {
    res.status(500).json({ error: 'Failed to fetch attendance' });
  }
});

/* ------------------------------------------------------------------ */
/* Payment gateway resolution                                         */
/* ------------------------------------------------------------------ */

/**
 * The gateway credentials to use for a church's own collections (member
 * giving). Every church has its own Paystack keys; the superadmin Paystack
 * account is reserved for platform purchases and remittances.
 */
async function resolveGateway(tenantId: string): Promise<{ secretKey: string; currency: string; provider: string; enabled: boolean }> {
  const [paystack, payment] = await Promise.all([
    getTenantSettings(tenantId, 'paystack'),
    getTenantSettings(tenantId, 'payment'),
  ]);
  return {
    // Donations and membership payments belong to the church and are therefore
    // initialized and verified with that church's own Paystack secret key.
    secretKey: String(paystack.secretKey || ''),
    currency: String(payment.currency || paystack.currency || 'GHS'),
    provider: String(payment.provider || paystack.provider || 'Paystack'),
    enabled: paystack.enabled === undefined ? true : Boolean(paystack.enabled),
  };
}

/* ------------------------------------------------------------------ */
/* Giving (donations + Paystack)                                      */
/* ------------------------------------------------------------------ */
router.get('/giving', async (req: AuthRequest, res) => {
  try {
    const { status = 'all', page = 1, limit = 50 } = req.query;
    const offset = (Number(page) - 1) * Number(limit);
    let query = db('donations').where({ tenantId: tid(req) });
    if (status !== 'all') query = query.where('status', String(status));
    const total = await query.clone().count('id as count').first();
    const totalAmount = await db('donations')
      .where({ tenantId: tid(req), status: 'completed' })
      .sum('amount as total')
      .first();
    const rows = await query
      .orderBy('createdAt', 'desc')
      .limit(Number(limit))
      .offset(offset);
    const photoFlag = await memberHasPhotoSelect(db);
    const memberIds = [...new Set((rows as any[]).map((r) => r.memberId).filter(Boolean).map(String))];
    let hasPhotoById = new Map<string, boolean>();
    if (photoFlag && memberIds.length) {
      const people = await db('members').where({ tenantId: tid(req) }).whereIn('id', memberIds).select('id', photoFlag.expression);
      hasPhotoById = new Map((people as any[]).map((p) => [String(p.id), Boolean(p.hasPhoto)]));
    }
    const data = (rows as any[]).map((r) => ({
      ...r,
      hasPhoto: r.memberId ? Boolean(hasPhotoById.get(String(r.memberId))) : false,
    }));
    res.json({
      data,
      summary: { totalCompleted: Number(totalAmount?.total || 0) },
      pagination: { total: total?.count || 0, page: Number(page), limit: Number(limit) },
    });
  } catch (error) {
    res.status(500).json({ error: 'Failed to fetch giving records' });
  }
});

// Manually record an offline gift (cash / cheque / bank).
router.post('/giving', requireRole('CHURCH_ADMIN', 'PASTOR', 'MINISTRY_LEADER', 'FINANCE'), async (req: AuthRequest, res) => {
  try {
    const { amount, currency, donorName, paymentMethod, purpose, memberId, email } = req.body;
    if (!Number.isFinite(Number(amount)) || Number(amount) > 999999999999) return res.status(400).json({ error: 'Enter a valid amount.' });
    if (currency && !/^[A-Z]{3}$/.test(currency)) return res.status(400).json({ error: 'Use a three-letter currency code.' });
    const receivedAt = req.body.receivedAt ? new Date(req.body.receivedAt) : new Date();
    if (!Number.isFinite(receivedAt.getTime())) return res.status(400).json({ error: 'Choose a valid collection date and time.' });
    if (memberId && !await excludeDeletedMembers(db('members').where({ id: memberId, tenantId: tid(req) }).select('id'), await memberSupportsSoftDelete(db)).first()) return res.status(400).json({ error: 'Choose a member of this church.' });
    if (!amount || Number(amount) <= 0) {
      return res.status(400).json({ error: 'A positive amount is required' });
    }
    const method = paymentMethod || 'cash';
    // Mobile money, bank transfer, card and cheque gifts must carry enough
    // detail to be reconciled against the wallet or statement later.
    const detailError = validatePaymentDetails(method, req.body);
    if (detailError) return res.status(400).json({ error: detailError });

    if (req.body.ministryId && !await db('ministries').where({ id: req.body.ministryId, tenantId: tid(req) }).first()) return res.status(400).json({ error: 'Choose a ministry from this church.' });
    const record = {
      ...(req.body.ministryId ? { ministryId: req.body.ministryId } : {}),
      tenantId: tid(req),
      amount: Math.round(Number(amount) * 100) / 100,
      receivedAt,
      currency: currency || 'GHS',
      donorName: donorName || 'Anonymous',
      paymentMethod: method,
      purpose: purpose || 'General',
      memberId: memberId || null,
      email: email || null,
      status: 'completed',
      ...normalizePaymentDetails(method, req.body),
      createdAt: new Date(),
    };
    const [insertedId] = await db('donations').insert(record).returning('id');
    const id = typeof insertedId === 'object' ? insertedId.id : insertedId;
    await logActivity(req, 'create', 'donations', String(id));
    void pushToTenantRoles(
      tid(req)!,
      ['FINANCE', 'CHURCH_ADMIN', 'PASTOR'],
      {
        title: `Giving recorded: ${record.currency} ${Number(record.amount).toFixed(2)}`,
        body: `${record.donorName} · ${record.purpose} · ${method.replaceAll('_', ' ')}.`,
        url: '/finance/giving',
        tag: `giving-${String(id)}`,
      },
      { excludeUserId: req.user?.uid || null },
    ).catch(() => undefined);
    if (record.memberId) {
      const giver = await db('members').where({ id: record.memberId, tenantId: tid(req) }).first().catch(() => null);
      if (giver) {
        void pushToMember(tid(req)!, giver, {
          title: 'Giving recorded',
          body: `${record.currency} ${Number(record.amount).toFixed(2)} for ${record.purpose} was recorded.`,
          url: '/member/giving',
          tag: `giving-${String(id)}`,
        }, { excludeUserId: req.user?.uid || null }).catch(() => undefined);
      }
    }
    res.status(201).json({ ...record, id });
  } catch (error) {
    console.error('Record giving error:', error);
    res.status(500).json({ error: 'Failed to record gift' });
  }
});

router.put('/giving/:id', requireRole('CHURCH_ADMIN', 'PASTOR', 'FINANCE'), async (req: AuthRequest, res) => {
  try {
    const tenantId = tid(req)!;
    const existing = await db('donations').where({ id: req.params.id, tenantId }).first();
    if (!existing) return res.status(404).json({ error: 'Giving record not found.' });
    const body = req.body || {};
    const merged = { ...existing, ...body };
    const amount = Number(merged.amount);
    if (!Number.isFinite(amount) || amount <= 0 || amount > 999999999999) return res.status(400).json({ error: 'Enter a valid positive amount.' });
    const currency = String(merged.currency || 'GHS');
    if (!/^[A-Z]{3}$/.test(currency)) return res.status(400).json({ error: 'Use a three-letter currency code.' });
    const receivedAt = new Date(merged.receivedAt || merged.createdAt || new Date());
    if (!Number.isFinite(receivedAt.getTime())) return res.status(400).json({ error: 'Choose a valid collection date and time.' });
    const memberId = merged.memberId ? String(merged.memberId) : null;
    if (memberId && !await excludeDeletedMembers(db('members').where({ id: memberId, tenantId }).select('id'), await memberSupportsSoftDelete(db)).first()) {
      return res.status(400).json({ error: 'Choose a member of this church.' });
    }
    const ministryId = merged.ministryId ? String(merged.ministryId) : null;
    if (ministryId && !await db('ministries').where({ id: ministryId, tenantId }).first()) {
      return res.status(400).json({ error: 'Choose a ministry from this church.' });
    }
    const method = String(merged.paymentMethod || 'cash');
    const detailError = validatePaymentDetails(method, merged);
    if (detailError) return res.status(400).json({ error: detailError });
    const updates: any = {
      amount: Math.round(amount * 100) / 100,
      currency,
      receivedAt,
      donorName: body.donorName !== undefined ? (String(body.donorName || '').trim() || 'Anonymous') : (existing.donorName || 'Anonymous'),
      paymentMethod: method,
      purpose: body.purpose !== undefined ? (String(body.purpose || '').trim() || 'General') : (existing.purpose || 'General'),
      memberId,
      ministryId,
      email: body.email !== undefined ? (String(body.email || '').trim() || null) : (existing.email || null),
      ...normalizePaymentDetails(method, merged),
    };
    await db('donations').where({ id: existing.id, tenantId }).update(updates);
    await logActivity(req, 'update', 'donations', existing.id, `Giving updated to ${currency} ${updates.amount}`);
    void pushToTenantRoles(
      tenantId,
      ['FINANCE', 'CHURCH_ADMIN', 'PASTOR'],
      {
        title: `Giving updated: ${currency} ${updates.amount.toFixed(2)}`,
        body: `${updates.donorName} · ${updates.purpose}.`,
        url: '/finance/giving',
        tag: `giving-${existing.id}`,
      },
      { excludeUserId: req.user?.uid || null },
    ).catch(() => undefined);
    res.json({ success: true, data: await db('donations').where({ id: existing.id, tenantId }).first() });
  } catch (error) {
    console.error('PUT /giving/:id error:', error);
    res.status(500).json({ error: 'Failed to update this giving record.' });
  }
});

router.delete('/giving/:id', requireRole('CHURCH_ADMIN', 'PASTOR', 'FINANCE'), async (req: AuthRequest, res) => {
  try {
    const tenantId = tid(req)!;
    const existing = await db('donations').where({ id: req.params.id, tenantId }).first();
    if (!existing) return res.status(404).json({ error: 'Giving record not found.' });
    await db('donations').where({ id: existing.id, tenantId }).delete();
    await logActivity(req, 'delete', 'donations', existing.id, `Deleted giving ${existing.currency || ''} ${existing.amount}`);
    void pushToTenantRoles(
      tenantId,
      ['FINANCE', 'CHURCH_ADMIN', 'PASTOR'],
      {
        title: 'Giving record deleted',
        body: `${existing.donorName || 'Anonymous'} · ${existing.purpose || 'General'} · ${existing.currency || 'GHS'} ${Number(existing.amount || 0).toFixed(2)} was removed.`,
        url: '/finance/giving',
      },
      { excludeUserId: req.user?.uid || null },
    ).catch(() => undefined);
    res.json({ success: true, message: 'Giving record deleted.' });
  } catch (error) {
    console.error('DELETE /giving/:id error:', error);
    res.status(500).json({ error: 'Failed to delete this giving record.' });
  }
});

// Start an online (Paystack) gift. Returns the authorization URL to redirect to.
router.post('/giving/initialize', async (req: AuthRequest, res) => {
  try {
    const gateway = await resolveGateway(tid(req));
    const secretKey = gateway.secretKey;
    if (!gateway.enabled || !secretKey) {
      return res.status(503).json({ error: 'This church has not configured its Paystack secret key.' });
    }
    const { amount, email, donorName, purpose, memberId, callbackUrl } = req.body;
    if (!amount || Number(amount) <= 0) return res.status(400).json({ error: 'A positive amount is required' });
    if (!email) return res.status(400).json({ error: 'A payer email is required by Paystack' });

    // The platform transaction charge configured by the super admin applies to
    // every transaction and is added on top of the church amount for the payer.
    const charge = applyTransactionCharge(Number(amount), {
      ...(await getTransactionCharge()),
      bearer: 'payer',
    });

    const reference = genId('gift');
    await db('donations').insert({
      tenantId: tid(req),
      amount: charge.baseAmount,
      currency: gateway.currency,
      donorName: donorName || 'Anonymous',
      paymentMethod: 'paystack',
      purpose: purpose || 'General',
      memberId: memberId || null,
      email,
      reference,
      status: 'pending',
      chargeAmount: charge.chargeAmount,
      netAmount: charge.netAmount,
      chargeBearer: 'payer',
      serviceChargeStatus: 'pending_payment',
      createdAt: new Date(),
    });

    const data = await initializeTransaction({
      secretKey,
      email,
      // What the payer is actually billed.
      amount: charge.totalAmount,
      reference,
      currency: gateway.currency,
      callback_url: callbackUrl,
      metadata: {
        tenantId: tid(req),
        purpose: purpose || 'General',
        donorName,
        baseAmount: charge.baseAmount,
        serviceChargeAccrued: charge.chargeAmount,
      },
    });
    res.json({
      authorizationUrl: data?.authorization_url,
      reference,
      accessCode: data?.access_code,
      amount: charge.baseAmount,
      serviceCharge: charge.chargeAmount,
      totalPayable: charge.totalAmount,
    });
  } catch (error) {
    console.error('Giving initialize error:', error);
    res.status(502).json({ error: 'Failed to initialize payment with Paystack' });
  }
});

// Confirm a gift after redirect (server-side verification).
router.get('/giving/verify/:reference', async (req: AuthRequest, res) => {
  try {
    const reference = req.params.reference;
    const donation = await db('donations')
      .where({ reference, tenantId: tid(req) })
      .first();
    if (!donation) return res.status(404).json({ error: 'Gift not found' });

    const gateway = await resolveGateway(tid(req));
    const data = await verifyTransaction(reference, gateway.secretKey);
    const expectedTotal = Number(donation.amount || 0) + Number(donation.chargeAmount || 0);
    const newStatus = verifiedPaymentMatches(data, {
      reference,
      amount: expectedTotal,
      currency: donation.currency || gateway.currency,
    }) ? 'completed' : 'failed';
    await db('donations').where({ reference, tenantId: tid(req) }).update({
      status: newStatus,
      serviceChargeStatus: newStatus === 'completed'
        ? (Number(donation.chargeAmount || 0) > 0 ? 'outstanding' : 'not_applicable')
        : 'payment_failed',
    });
    res.json({ status: newStatus, reference });
  } catch (error) {
    console.error('Giving verify error:', error);
    res.status(502).json({ error: 'Failed to verify payment' });
  }
});

/* ------------------------------------------------------------------ */
/* Church subscription invoices (paid to the platform account)        */
/* ------------------------------------------------------------------ */

router.get('/billing/invoices', requireRole('CHURCH_ADMIN', 'PASTOR', 'FINANCE'), async (req: AuthRequest, res) => {
  try {
    const rows = await db('invoices').where({ tenantId: tid(req) }).orderBy('issueDate', 'desc');
    res.json({ data: rows });
  } catch {
    res.status(500).json({ error: 'Failed to load subscription invoices.' });
  }
});

router.post('/billing/invoices/:id/initialize', requireRole('CHURCH_ADMIN', 'PASTOR', 'FINANCE'), async (req: AuthRequest, res) => {
  try {
    const tenantId = tid(req);
    const invoice = await db('invoices').where({ id: req.params.id, tenantId }).first();
    if (!invoice) return res.status(404).json({ error: 'Subscription invoice not found.' });
    if (invoice.status === 'paid') return res.status(409).json({ error: 'This subscription invoice is already paid.' });
    const gateway = await getPlatformGateway();
    if (!gateway.enabled || !isPaystackConfigured(gateway.secretKey)) {
      return res.status(503).json({ error: 'The superadmin Paystack account is not configured.' });
    }
    const email = req.body?.email || (req as any).dbUser?.email || req.user?.email;
    if (!email) return res.status(400).json({ error: 'A payer email is required by Paystack.' });
    const reference = genId('invpay');
    await db('invoices').where({ id: invoice.id, tenantId }).update({ paymentReference: reference, paymentMethod: 'Paystack', status: 'pending' });
    const data = await initializeTransaction({
      secretKey: gateway.secretKey,
      email,
      amount: Number(invoice.amount || 0),
      reference,
      currency: invoice.currency || gateway.currency,
      callback_url: req.body?.callbackUrl,
      metadata: { tenantId, invoiceId: invoice.id, purpose: 'church_subscription' },
    });
    res.json({ authorizationUrl: data?.authorization_url, accessCode: data?.access_code, reference, amount: Number(invoice.amount || 0) });
  } catch (error: any) {
    console.error('Subscription invoice initialize error:', error);
    res.status(502).json({ error: error?.message || 'Failed to start subscription payment.' });
  }
});

router.get('/billing/invoices/verify/:reference', requireRole('CHURCH_ADMIN', 'PASTOR', 'FINANCE'), async (req: AuthRequest, res) => {
  try {
    const tenantId = tid(req);
    const invoice = await db('invoices').where({ tenantId, paymentReference: req.params.reference }).first();
    if (!invoice) return res.status(404).json({ error: 'Subscription payment not found.' });
    const gateway = await getPlatformGateway();
    const data = await verifyTransaction(req.params.reference, gateway.secretKey);
    const paid = verifiedPaymentMatches(data, {
      reference: req.params.reference,
      amount: Number(invoice.amount || 0),
      currency: invoice.currency || gateway.currency,
    });
    await db.transaction(async (trx) => {
      await trx('invoices').where({ id: invoice.id, tenantId }).update({ status: paid ? 'paid' : 'failed', paidAt: paid ? new Date() : null });
      if (paid) await trx('tenants').where({ id: tenantId }).update({ status: 'active', planId: invoice.planId });
    });
    res.json({ status: paid ? 'completed' : 'failed', amount: Number(invoice.amount || 0), reference: req.params.reference });
  } catch (error) {
    console.error('Subscription invoice verify error:', error);
    res.status(502).json({ error: 'Failed to verify subscription payment.' });
  }
});

/* ------------------------------------------------------------------ */
/* Platform service-charge settlement                                 */
/* ------------------------------------------------------------------ */

async function outstandingServiceChargeRows(tenantId: string) {
  const outstanding = (q: any) => q
    .where({ tenantId, status: 'completed' })
    .where('chargeAmount', '>', 0)
    .where('serviceChargeStatus', 'outstanding');
  const [donations, dues] = await Promise.all([
    outstanding(db('donations')).select('id', 'chargeAmount'),
    outstanding(db('member_dues_payments')).select('id', 'chargeAmount'),
  ]);
  return { donations, dues };
}

async function completeServiceChargeSettlement(tenantId: string, settlementId: string, paid: boolean) {
  await db.transaction(async (trx) => {
    await trx('service_charge_settlements').where({ id: settlementId, tenantId }).update({
      status: paid ? 'completed' : 'failed',
      paidAt: paid ? new Date() : null,
    });
    for (const table of ['donations', 'member_dues_payments']) {
      await trx(table).where({ tenantId, serviceChargeSettlementId: settlementId }).update({
        serviceChargeStatus: paid ? 'settled' : 'outstanding',
        serviceChargeSettlementId: paid ? settlementId : null,
      });
    }
  });
}

router.get('/service-charges/summary', requireRole('CHURCH_ADMIN', 'PASTOR', 'FINANCE'), async (req: AuthRequest, res) => {
  try {
    const tenantId = tid(req);
    const rows = await outstandingServiceChargeRows(tenantId);
    const outstanding = [...rows.donations, ...rows.dues]
      .reduce((sum: number, row: any) => sum + Number(row.chargeAmount || 0), 0);
    const [history, invoices] = await Promise.all([
      db('service_charge_settlements').where({ tenantId }).orderBy('createdAt', 'desc').limit(50),
      db('invoices').where({ tenantId }).orderBy('issueDate', 'desc').limit(50),
    ]);
    const charge = await getTransactionCharge();
    res.json({ outstanding, currency: (await getPlatformGateway()).currency, charge, history, invoices });
  } catch (error) {
    console.error('Service charge summary error:', error);
    res.status(500).json({ error: 'Failed to load platform service charges.' });
  }
});

router.post('/service-charges/initialize', requireRole('CHURCH_ADMIN', 'PASTOR', 'FINANCE'), async (req: AuthRequest, res) => {
  let settlementId: string | null = null;
  try {
    const tenantId = tid(req);
    const gateway = await getPlatformGateway();
    if (!gateway.enabled || !isPaystackConfigured(gateway.secretKey)) {
      return res.status(503).json({ error: 'The superadmin Paystack account is not configured.' });
    }
    const email = req.body?.email || (req as any).dbUser?.email || req.user?.email;
    if (!email) return res.status(400).json({ error: 'A payer email is required by Paystack.' });

    const rows = await outstandingServiceChargeRows(tenantId);
    const amount = [...rows.donations, ...rows.dues]
      .reduce((sum: number, row: any) => sum + Number(row.chargeAmount || 0), 0);
    if (amount <= 0) return res.status(400).json({ error: 'There are no outstanding platform service charges.' });

    settlementId = genId('svcsettle');
    const reference = genId('svc');
    await db.transaction(async (trx) => {
      await trx('service_charge_settlements').insert({
        id: settlementId,
        tenantId,
        amount,
        currency: gateway.currency,
        reference,
        status: 'pending',
        createdBy: req.user?.uid || null,
        createdAt: new Date(),
      });
      if (rows.donations.length) {
        await trx('donations').where({ tenantId }).whereIn('id', rows.donations.map((row: any) => row.id)).update({
          serviceChargeStatus: 'settlement_pending', serviceChargeSettlementId: settlementId,
        });
      }
      if (rows.dues.length) {
        await trx('member_dues_payments').where({ tenantId }).whereIn('id', rows.dues.map((row: any) => row.id)).update({
          serviceChargeStatus: 'settlement_pending', serviceChargeSettlementId: settlementId,
        });
      }
    });

    const data = await initializeTransaction({
      secretKey: gateway.secretKey,
      email,
      amount,
      reference,
      currency: gateway.currency,
      callback_url: req.body?.callbackUrl,
      metadata: { tenantId, settlementId, purpose: 'platform_service_charges' },
    });
    res.json({ authorizationUrl: data?.authorization_url, accessCode: data?.access_code, reference, amount, currency: gateway.currency });
  } catch (error: any) {
    if (settlementId) await completeServiceChargeSettlement(tid(req), settlementId, false).catch(() => {});
    console.error('Service charge initialize error:', error);
    res.status(502).json({ error: error?.message || 'Failed to start the platform service-charge payment.' });
  }
});

router.get('/service-charges/verify/:reference', requireRole('CHURCH_ADMIN', 'PASTOR', 'FINANCE'), async (req: AuthRequest, res) => {
  try {
    const tenantId = tid(req);
    const settlement = await db('service_charge_settlements')
      .where({ tenantId, reference: req.params.reference }).first();
    if (!settlement) return res.status(404).json({ error: 'Service-charge payment not found.' });
    const gateway = await getPlatformGateway();
    const data = await verifyTransaction(req.params.reference, gateway.secretKey);
    const paid = verifiedPaymentMatches(data, {
      reference: req.params.reference,
      amount: Number(settlement.amount || 0),
      currency: settlement.currency || gateway.currency,
    });
    await completeServiceChargeSettlement(tenantId, settlement.id, paid);
    res.json({ status: paid ? 'completed' : 'failed', amount: Number(settlement.amount || 0), reference: req.params.reference });
  } catch (error) {
    console.error('Service charge verify error:', error);
    res.status(502).json({ error: 'Failed to verify the service-charge payment.' });
  }
});

/* ------------------------------------------------------------------ */
/* Communications (SMS / announcements)                               */
/* ------------------------------------------------------------------ */
router.get('/communications', async (req: AuthRequest, res) => {
  try {
    const rows = await db('communications_log')
      .where({ tenantId: tid(req) })
      .orderBy('createdAt', 'desc')
      .limit(200);
    res.json({ data: rows });
  } catch (error) {
    res.status(500).json({ error: 'Failed to fetch communications' });
  }
});

// Broadcast an SMS to selected members (or explicit recipients).
router.post('/communications/sms', requireRole('CHURCH_ADMIN', 'PASTOR', 'MINISTRY_LEADER'), async (req: AuthRequest, res) => {
  try {
    const { message, memberIds, recipients } = req.body;
    if (!message) return res.status(400).json({ error: 'message is required' });

    let numbers: string[] = Array.isArray(recipients) ? recipients.filter(Boolean) : [];
    if (Array.isArray(memberIds) && memberIds.length) {
      const members = await db('members')
        .where({ tenantId: tid(req) })
        .whereIn('id', memberIds)
        .whereNotNull('phone');
      numbers = numbers.concat(members.map((m: any) => m.phone));
    }
    numbers = Array.from(new Set(numbers.filter(Boolean)));
    if (!numbers.length) return res.status(400).json({ error: 'No valid recipients' });

    // Enforce the SMS credit balance: one credit per recipient. Block the send
    // up front if the church does not have enough credits, and point them to
    // the SMS Bundles page to top up.
    const tenant = await db('tenants').where({ id: tid(req) }).first();
    const balance = Number(tenant?.smsCredits || 0);
    if (balance < numbers.length) {
      return res.status(402).json({
        error: 'Insufficient SMS credits',
        message: `This send needs ${numbers.length} credits but only ${balance} are available. Purchase an SMS bundle to continue.`,
        required: numbers.length,
        balance,
      });
    }

    const smsSettings = await getTenantSettings(tid(req), 'sms');
    const results = [];
    for (const number of numbers) {
      const result = await sendSMS(number, message, { apiKey: smsSettings.apiKey, senderId: smsSettings.senderId });
      await db('communications_log').insert({
        tenantId: tid(req),
        channel: 'sms',
        recipient: number,
        subject: null,
        message,
        status: result?.success ? 'sent' : 'failed',
        sentBy: req.user?.uid || null,
        createdAt: new Date(),
      });
      results.push({ number, success: Boolean(result?.success) });
    }
    // Deduct one credit per successfully sent message only.
    const sentCount = results.filter((r) => r.success).length;
    let remainingCredits = balance;
    if (sentCount > 0) {
      remainingCredits = Math.max(0, balance - sentCount);
      await db('tenants').where({ id: tid(req) }).update({ smsCredits: remainingCredits }).catch(() => {});
    }
    res.json({ sent: sentCount, total: results.length, creditsRemaining: remainingCredits, results });
  } catch (error) {
    console.error('Send SMS error:', error);
    res.status(500).json({ error: 'Failed to send SMS' });
  }
});

// Post an announcement to the tenant.
router.post('/communications/announcements', requireRole('CHURCH_ADMIN', 'PASTOR', 'MINISTRY_LEADER'), async (req: AuthRequest, res) => {
  try {
    const { subject, message } = req.body;
    if (!subject) return res.status(400).json({ error: 'subject is required' });
    await db('communications_log').insert({
      tenantId: tid(req),
      channel: 'announcement',
      recipient: 'all',
      subject,
      message: message || null,
      status: 'sent',
      sentBy: req.user?.uid || null,
      createdAt: new Date(),
    });
    void pushToTenantRoles(
      tid(req)!,
      ['CHURCH_ADMIN', 'PASTOR', 'MINISTRY_LEADER', 'GROUP_LEADER', 'FINANCE', 'SECRETARY', 'MEMBER'],
      {
        title: `Announcement: ${subject}`,
        body: String(message || '').trim().slice(0, 180) || 'Open the member portal for details.',
        url: '/member/dashboard',
        tag: `announcement-${Date.now()}`,
      },
      { excludeUserId: req.user?.uid || null },
    ).catch(() => undefined);
    res.status(201).json({ success: true });
  } catch (error) {
    res.status(500).json({ error: 'Failed to post announcement' });
  }
});

/* ------------------------------------------------------------------ */
/* Dashboard summary                                                  */
/* ------------------------------------------------------------------ */
router.get('/dashboard/stats', async (req: AuthRequest, res) => {
  try {
    const tenantId = tid(req);
    const now = new Date();
    const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate());
    const startOfMonth = new Date(now.getFullYear(), now.getMonth(), 1);
    const startOfWeek = new Date(startOfToday);
    startOfWeek.setDate(startOfToday.getDate() - startOfToday.getDay());
    const currentMonth = now.getMonth() + 1;

    const softDelete = await memberSupportsSoftDelete(db);
    const [memberCount, visitorCount, familyCount, upcomingCount, givingTotal, monthGiving, weekGiving, attendanceToday, pendingApprovals] =
      await Promise.all([
        excludeDeletedMembers(db('members').where({ tenantId }), softDelete).count('id as count').first(),
        db('visitors').where({ tenantId }).count('id as count').first().catch(() => ({ count: 0 })),
        db('families').where({ tenantId }).count('id as count').first(),
        db('events').where({ tenantId }).where('startTime', '>=', now).count('id as count').first(),
        db('donations').where({ tenantId, status: 'completed' }).sum('amount as total').first(),
        db('donations').where({ tenantId, status: 'completed' }).where('createdAt', '>=', startOfMonth).sum('amount as total').first(),
        db('donations').where({ tenantId, status: 'completed' }).where('createdAt', '>=', startOfWeek).sum('amount as total').first(),
        db('event_attendance').where({ tenantId }).where('checkInAt', '>=', startOfToday).count('id as count').first().catch(() => ({ count: 0 })),
        excludeDeletedMembers(db('members').where({ tenantId, approvalStatus: 'pending' }), softDelete).count('id as count').first().catch(() => ({ count: 0 })),
      ]);

    const upcomingEventsList = await db('events').where({ tenantId }).where('startTime', '>=', now).orderBy('startTime', 'asc').limit(5).catch(() => []);
    const recentActivities = await db('church_activity_log').where({ tenantId }).orderBy('createdAt', 'desc').limit(8).catch(() => []);
    const givingByPurposeRows = await db('donations').where({ tenantId, status: 'completed' }).select('purpose').sum('amount as total').groupBy('purpose').catch(() => []);

    // Birthdays & anniversaries this month (filtered in JS for cross-DB safety)
    const dobMembers = await excludeDeletedMembers(db('members').where({ tenantId }).whereNotNull('dateOfBirth'), softDelete).catch(() => []) as any[];
    const birthdays = dobMembers
      .filter((m: any) => m.dateOfBirth && new Date(m.dateOfBirth).getMonth() + 1 === currentMonth)
      .map((m: any) => ({ id: m.id, name: `${m.firstName} ${m.lastName || ''}`.trim(), date: m.dateOfBirth }))
      .sort((a: any, b: any) => new Date(a.date).getDate() - new Date(b.date).getDate());
    let anniversaries: any[] = [];
    try {
      const annMembers = await excludeDeletedMembers(db('members').where({ tenantId }).whereNotNull('anniversaryDate'), softDelete);
      anniversaries = annMembers
        .filter((m: any) => m.anniversaryDate && new Date(m.anniversaryDate).getMonth() + 1 === currentMonth)
        .map((m: any) => ({ id: m.id, name: `${m.firstName} ${m.lastName || ''}`.trim(), date: m.anniversaryDate }));
    } catch { anniversaries = []; }

    // Charts: giving last 6 months
    const givingRecords = await db('donations').where({ tenantId, status: 'completed' }).where('createdAt', '>=', new Date(now.getFullYear(), now.getMonth() - 5, 1)).catch(() => []);
    const givingByMonth: Record<string, number> = {};
    for (let i = 5; i >= 0; i--) {
      const d = new Date(now.getFullYear(), now.getMonth() - i, 1);
      givingByMonth[`${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`] = 0;
    }
    for (const g of givingRecords) {
      const d = new Date(g.createdAt);
      const key = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
      if (key in givingByMonth) givingByMonth[key] += Number(g.amount || 0);
    }
    const givingChart = Object.entries(givingByMonth).map(([month, total]) => ({ month, total }));

    // Charts: attendance last 6 weeks
    const attRecords = await db('event_attendance').where({ tenantId }).where('checkInAt', '>=', new Date(now.getTime() - 42 * 24 * 3600 * 1000)).catch(() => []);
    const attendanceChart: any[] = [];
    for (let i = 5; i >= 0; i--) {
      const weekStart = new Date(startOfToday.getTime() - (i * 7 + startOfToday.getDay()) * 24 * 3600 * 1000);
      const weekEnd = new Date(weekStart.getTime() + 7 * 24 * 3600 * 1000);
      const count = attRecords.filter((a: any) => { const t = new Date(a.checkInAt); return t >= weekStart && t < weekEnd; }).length;
      attendanceChart.push({ week: weekStart.toLocaleDateString('en-US', { month: 'short', day: 'numeric' }), attendance: count });
    }

    res.json({
      members: Number(memberCount?.count || 0),
      visitors: Number((visitorCount as any)?.count || 0),
      families: Number(familyCount?.count || 0),
      attendanceToday: Number((attendanceToday as any)?.count || 0),
      pendingApprovals: Number((pendingApprovals as any)?.count || 0),
      upcomingEvents: Number(upcomingCount?.count || 0),
      giving: {
        total: Number(givingTotal?.total || 0),
        thisMonth: Number(monthGiving?.total || 0),
        thisWeek: Number(weekGiving?.total || 0),
        byPurpose: (givingByPurposeRows as any[]).map((r: any) => ({ purpose: r.purpose || 'General', total: Number(r.total || 0) })),
      },
      upcomingEventsList,
      birthdays,
      anniversaries,
      recentActivities,
      charts: { giving: givingChart, attendance: attendanceChart },
      totalGiving: Number(givingTotal?.total || 0),
    });
  } catch (error) {
    res.status(500).json({ error: 'Failed to fetch dashboard stats' });
  }
});

/* ------------------------------------------------------------------ */
/* Church-level settings (Paystack, SMS, general)                     */
/* ------------------------------------------------------------------ */
/* ------------------------------------------------------------------ */
/* Church logo                                                        */
/* ------------------------------------------------------------------ */

/**
 * Serve this church's uploaded logo.
 *
 * NOTE: `tenants.logo` already existed as a plain URL string. The uploaded
 * binary lives in separate columns (`logoImage`/`logoMimeType`), so churches
 * that already point at an external URL keep working unchanged; an upload
 * simply takes precedence in the UI.
 */
router.get('/branding/logo', async (req: AuthRequest, res) => {
  try {
    const row = await db('tenants')
      .where({ id: tid(req) })
      .select('logoImage', 'logoMimeType', 'logoUpdatedAt')
      .first();
    if (!row || !row.logoImage) {
      return res.status(404).json({ error: 'No logo has been uploaded' });
    }
    sendImage(res, row.logoImage, row.logoMimeType, row.logoUpdatedAt);
  } catch (error) {
    console.error('Get church logo error:', error);
    res.status(500).json({ error: 'Failed to fetch church logo' });
  }
});

/** Upload or replace this church's logo (settings screen). */
router.post('/branding/logo', requireRole('CHURCH_ADMIN', 'PASTOR'), async (req: AuthRequest, res) => {
  try {
    const img = decodeImageDataUrl(req.body?.logo ?? req.body?.image ?? req.body?.photo);
    await db('tenants').where({ id: tid(req) }).update({
      logoImage: img.buffer,
      logoMimeType: img.mimeType,
      logoUpdatedAt: new Date(),
    });
    await logActivity(req, 'update', 'tenants', tid(req), 'church logo uploaded');
    res.json({ success: true, bytes: img.bytes, mimeType: img.mimeType });
  } catch (error) {
    handleImageError(error, res, 'Failed to upload church logo');
  }
});

/** Remove this church's uploaded logo. */
router.delete('/branding/logo', requireRole('CHURCH_ADMIN', 'PASTOR'), async (req: AuthRequest, res) => {
  try {
    await db('tenants').where({ id: tid(req) }).update({
      logoImage: null,
      logoMimeType: null,
      logoUpdatedAt: null,
    });
    res.json({ success: true });
  } catch (error) {
    console.error('Delete church logo error:', error);
    res.status(500).json({ error: 'Failed to remove church logo' });
  }
});

const SETTINGS_KEYS = ['general', 'paystack', 'sms', 'email', 'payment', 'integration', 'financial', 'profile', 'backup', 'engagement'];

/**
 * Sections a church may still edit for itself. Everything else in
 * SETTINGS_KEYS -- SMS, email, the payment gateway, integrations and the
 * backup policy -- is provisioned by the super admin on the church's behalf,
 * so those sections are readable here but not writable.
 */
const CHURCH_WRITABLE_SETTINGS = ['general', 'financial', 'profile', 'engagement'];

async function getTenantSettings(tenantId: string, key: string): Promise<any> {
  const row = await db('church_settings').where({ tenantId, key }).first();
  if (!row) return {};
  try {
    const parsed = typeof row.value === 'string' ? JSON.parse(row.value) : row.value;
    return decryptSensitiveFields(parsed) || {};
  } catch {
    return {};
  }
}

function maskSecret(value?: string): string | undefined {
  if (!value) return value;
  if (value.length <= 4) return '\u2022\u2022\u2022\u2022';
  return `${'\u2022'.repeat(Math.max(4, value.length - 4))}${value.slice(-4)}`;
}

router.get('/settings', requireRole('CHURCH_ADMIN', 'PASTOR'), async (req: AuthRequest, res) => {
  try {
    const rows = await db('church_settings').where({ tenantId: tid(req) });
    const out: any = { general: {}, paystack: {}, sms: {} };
    for (const r of rows) {
      try {
        out[r.key] = JSON.parse(r.value);
      } catch {
        /* ignore malformed rows */
      }
    }

    /*
     * Centrally-managed sections: when the super admin has not set anything
     * specific for this church, fall back to the platform-wide configuration
     * so the church can still see what is in force for them. Values are shown
     * read-only; `managedSections` tells the UI which tabs to lock.
     */
    for (const key of SUPERADMIN_MANAGED_CHURCH_SETTINGS) {
      const platform = await getPlatformSettings(key === 'paystack' ? 'payment' : key);
      out[key] = { ...platform, ...(out[key] || {}) };
    }

    // Never expose full secrets to the browser.
    for (const section of Object.keys(out)) {
      for (const field of ['secretKey', 'apiKey', 'password', 'privateKey', 'token']) {
        if (out[section] && typeof out[section][field] === 'string' && out[section][field]) {
          out[section][field] = maskSecret(out[section][field]);
        }
      }
    }

    res.json({
      ...out,
      managedSections: SUPERADMIN_MANAGED_CHURCH_SETTINGS,
      editableSections: CHURCH_WRITABLE_SETTINGS,
    });
  } catch (error) {
    res.status(500).json({ error: 'Failed to load church settings' });
  }
});

router.put('/settings/:key', requireRole('CHURCH_ADMIN', 'PASTOR'), async (req: AuthRequest, res) => {
  try {
    const key = req.params.key;
    if (!SETTINGS_KEYS.includes(key)) {
      return res.status(400).json({ error: 'Unknown settings section' });
    }
    /*
     * SMS, email, payment gateway, integrations and backup are configured by
     * the platform administrator for every church, so a church admin cannot
     * overwrite them here. A super admin acting on a church (resolveTenant
     * lets them pass ?tenantId=) is still allowed through.
     */
    if (isSuperadminManagedSetting(key) && req.user?.role !== 'SUPER_ADMIN') {
      return res.status(403).json({
        error: `The ${key} settings are managed by your platform administrator. Please contact support to change them.`,
      });
    }
    const existing = await getTenantSettings(tid(req), key);
    const incoming = { ...(req.body || {}) };
    // Do not overwrite a stored secret with a masked placeholder from the UI.
    for (const secretField of ['secretKey', 'apiKey']) {
      if (typeof incoming[secretField] === 'string' && incoming[secretField].includes('\u2022')) {
        delete incoming[secretField];
      }
    }
    const merged = { ...existing, ...incoming };
    const value = JSON.stringify(merged);
    const row = await db('church_settings').where({ tenantId: tid(req), key }).first();
    if (row) {
      await db('church_settings').where({ tenantId: tid(req), key }).update({ value, updatedAt: new Date() });
    } else {
      await db('church_settings').insert({ tenantId: tid(req), key, value, updatedAt: new Date() });
    }
    res.json({ success: true });
  } catch (error) {
    console.error('Update church settings error:', error);
    res.status(500).json({ error: 'Failed to save church settings' });
  }
});

/* ================================================================== */
/* Additional church modules                                          */
/* ================================================================== */

async function logActivity(req: AuthRequest, action: string, entity: string, entityId?: string, details?: string) {
  try {
    await db('church_activity_log').insert({
      tenantId: tid(req),
      userId: req.user?.uid || null,
      userName: (req as any).dbUser?.name || req.user?.email || 'system',
      action,
      entity,
      entityId: entityId || null,
      details: details || null,
      ipAddress: (req as any).ip || null,
      createdAt: new Date(),
    });
  } catch { /* non-fatal */ }
}

type CrudOpts = {
  idPrefix: string;
  fields: string[];
  dateFields?: string[];
  numberFields?: string[];
  filterFields?: string[];
  orderBy?: string;
  writeRoles?: string[];
  /**
   * Name of the field holding the payment method (usually 'paymentMethod').
   * When set, the matching transaction details (mobile money sender, bank
   * account, card holder...) are validated and kept with the record.
   */
  paymentDetails?: string;
  /**
   * Returns a message to show the user when the submitted record is not
   * acceptable, or null when it is fine. Runs before anything touches the
   * database, so the user gets a real explanation instead of "Failed to save".
   */
  validate?: (body: any) => string | null | undefined;
};

function registerCrud(basePath: string, table: string, opts: CrudOpts) {
  // Tables a finance officer owns. FINANCE is *appended* rather than swapped in
  // so no role that could already write here loses access.
  const FINANCE_TABLES = ['expenses', 'budgets', 'pledges'];
  const baseWriteRoles = opts.writeRoles || ['CHURCH_ADMIN', 'PASTOR', 'MINISTRY_LEADER'];
  const writeRoles = FINANCE_TABLES.includes(table)
    ? [...baseWriteRoles, 'FINANCE']
    : baseWriteRoles;
  const coerce = (body: any, existing?: any) => {
    const row: any = {};
    // Mobile money / bank / card details arrive as their own fields; normalising
    // first means only the ones that belong to the chosen method are stored.
    if (table === 'service_schedules' && 'meetingDays' in body) body = { ...body, dayOfWeek: normalizeMeetingDays(body.meetingDays).join(', ') };
    const source = opts.paymentDetails
      ? { ...body, ...normalizePaymentDetails(body[opts.paymentDetails] ?? existing?.[opts.paymentDetails], { ...existing, ...body }) }
      : body;
    for (const f of opts.fields) {
      if (f === 'recordedBy') continue; // Actor attribution comes from the authenticated account.
      if (!(f in source)) continue;
      let v = source[f];
      if (opts.dateFields?.includes(f)) v = v ? new Date(v) : null;
      else if (opts.numberFields?.includes(f)) v = v === '' || v == null ? null : Number(v);
      row[f] = v;
    }
    return row;
  };

  /**
   * Returns an error message for a bad submission, or null when it can be
   * saved. Payment details are checked here too, so a mobile money entry
   * without a transaction ID is refused with a clear reason.
   */
  const checkBody = (body: any): string | null => {
    if (opts.fields.includes('currency') && body.currency && !/^[A-Z]{3}$/.test(String(body.currency))) return 'Use an uppercase three-letter currency code.';
    for (const f of opts.numberFields || []) if (body[f] != null && body[f] !== '' && !Number.isFinite(Number(body[f]))) return `${f} must be a finite number.`;
    for (const f of opts.dateFields || []) if (body[f] && !Number.isFinite(new Date(body[f]).getTime())) return `${f} must be a valid date and time.`;
    if (table === 'expenses' && !(Number(body.amount) > 0)) return 'Enter a positive expense amount.';
    const custom = opts.validate?.(body);
    if (custom) return custom;
    if (opts.paymentDetails) {
      const problem = validatePaymentDetails(body[opts.paymentDetails], body);
      if (problem) return problem;
    }
    return null;
  };

  router.get(basePath, async (req: AuthRequest, res) => {
    try {
      let q = db(table).where({ tenantId: tid(req) });
      for (const f of opts.filterFields || []) {
        const val = (req as any).query[f];
        if (val !== undefined && val !== '' && val !== 'all') q = q.where(f, String(val));
      }
      const rows = await q.orderBy(opts.orderBy || 'createdAt', 'desc');
      if (table === 'ministries') {
        // Counts come from the roster, and the names behind each count travel
        // with it so the table can answer "who is in this ministry?" without
        // making the reader open a second screen.
        const counts = await ministryCounts(db, tid(req));
        const names = await ministryMemberNames(db, tid(req));
        const previews = await ministryMemberPreviews(db, tid(req));
        return res.json({
          data: rows.map((r) => ({
            ...r,
            memberCount: counts[r.id] || 0,
            memberNames: names[r.id] || [],
            memberPreviews: previews[r.id] || [],
          })),
        });
      }
      if (table === 'pledges') {
        const photoFlag = await memberHasPhotoSelect(db);
        const memberIds = [...new Set((rows as any[]).map((r) => r.memberId).filter(Boolean).map(String))];
        let hasPhotoById = new Map<string, boolean>();
        if (photoFlag && memberIds.length) {
          const people = await db('members').where({ tenantId: tid(req) }).whereIn('id', memberIds).select('id', photoFlag.expression);
          hasPhotoById = new Map((people as any[]).map((p) => [String(p.id), Boolean(p.hasPhoto)]));
        }
        return res.json({
          data: (rows as any[]).map((r) => ({
            ...r,
            hasPhoto: r.memberId ? Boolean(hasPhotoById.get(String(r.memberId))) : false,
          })),
        });
      }
      res.json({ data: table === 'service_schedules' ? rows.map(r => ({ ...r, meetingDays: normalizeMeetingDays(r.dayOfWeek) })) : rows });
    } catch (e) {
      console.error(`GET ${basePath} error:`, e);
      res.status(500).json({ error: `Failed to load ${table}` });
    }
  });

  router.post(basePath, requireRole(...writeRoles), async (req: AuthRequest, res) => {
    try {
      let body = { ...(req.body || {}) };
      let ministryLeader: any = null;
      // A ministry or department leader must be an active member/leader account
      // in this church; the display name is derived from the account.
      if (table === 'ministries' && 'leaderId' in body) {
        const rawLeaderId = body.leaderId ? String(body.leaderId) : '';
        ministryLeader = rawLeaderId ? await ministryLeaderAccount(tid(req)!, rawLeaderId) : null;
        if (rawLeaderId && !ministryLeader) {
          return res.status(400).json({ error: 'Choose an active member or Ministry Leader account from this church.' });
        }
        body.leaderId = ministryLeader?.uid || null;
        body.leaderName = ministryLeader?.name || null;
      }
      // A pledge is always owned by a real member of this church. The server
      // resolves the display name from the member record instead of trusting a
      // free-text name supplied by the browser.
      if (table === 'pledges') {
        if (!body.memberId) return res.status(400).json({ error: 'Please select a church member for this pledge.' });
        const member = await excludeDeletedMembers(db('members').where({ id: String(body.memberId), tenantId: tid(req) }), await memberSupportsSoftDelete(db)).first();
        if (!member || member.membershipStatus === 'visitor') {
          return res.status(400).json({ error: 'Pledges can only be recorded for members of this church.' });
        }
        body.memberId = member.id;
        body.memberName = memberLabel(member);
      }
      if (body.ministryId && !await db('ministries').where({ id: body.ministryId, tenantId: tid(req) }).first()) return res.status(400).json({ error: 'Choose a ministry from this church.' });
      const problem = checkBody(body);
      if (problem) return res.status(400).json({ error: problem });
      const row: any = { id: genId(opts.idPrefix), tenantId: tid(req), ...coerce(body), createdAt: new Date() };
      if (opts.fields.includes('recordedBy')) row.recordedBy = req.user?.uid || null;
      if (table === 'ministries' && ministryLeader?.role === 'MEMBER') {
        await db.transaction(async trx => {
          await trx(table).insert(row);
          await promoteMemberAccountRole(trx, tid(req)!, ministryLeader, 'MINISTRY_LEADER');
        });
      } else {
        await db(table).insert(row);
      }
      await logActivity(req, 'create', table, row.id);
      if (table === 'sermons' && row.published !== false && row.published !== 0) {
        void pushToTenantRoles(
          tid(req)!,
          ['CHURCH_ADMIN', 'PASTOR', 'MINISTRY_LEADER', 'GROUP_LEADER', 'FINANCE', 'SECRETARY', 'MEMBER'],
          {
            title: `New sermon: ${row.title}`,
            body: row.speaker ? `Shared by ${row.speaker}.` : 'A new sermon is available in the member portal.',
            url: '/member/sermons',
            tag: `sermon-${row.id}`,
          },
          { excludeUserId: req.user?.uid || null },
        ).catch(() => undefined);
      }
      res.status(201).json(row);
    } catch (e: any) {
      console.error(`POST ${basePath} error:`, e);
      // A generic message here is what made "Failed to create..." impossible to
      // act on. The database's own complaint (a missing column, a bad date) is
      // far more useful to whoever has to fix it.
      res.status(500).json({
        error: 'Failed to save this record. Please contact support if the problem persists.',
      });
    }
  });

  router.put(`${basePath}/:id`, requireRole(...writeRoles), async (req: AuthRequest, res) => {
    try {
      const existing = await db(table).where({ id: (req as any).params.id, tenantId: tid(req) }).first();
      if (!existing) return res.status(404).json({ error: 'Not found' });
      let body = { ...(req.body || {}) };
      let chosenMinisterLeader: any = null;
      if (table === 'ministries' && 'leaderId' in body) {
        const rawLeaderId = body.leaderId ? String(body.leaderId) : '';
        chosenMinisterLeader = rawLeaderId ? await ministryLeaderAccount(tid(req)!, rawLeaderId) : null;
        if (rawLeaderId && !chosenMinisterLeader) {
          return res.status(400).json({ error: 'Choose an active member or Ministry Leader account from this church.' });
        }
        body.leaderId = chosenMinisterLeader?.uid || null;
        body.leaderName = chosenMinisterLeader?.name || null;
      }
      if (table === 'pledges' && ('memberId' in body || !existing.memberId)) {
        const memberId = body.memberId || existing.memberId;
        const member = memberId
          ? await excludeDeletedMembers(db('members').where({ id: String(memberId), tenantId: tid(req) }).first(), await memberSupportsSoftDelete(db))
          : null;
        if (!member || member.membershipStatus === 'visitor') {
          return res.status(400).json({ error: 'Pledges can only be recorded for members of this church.' });
        }
        body.memberId = member.id;
        body.memberName = memberLabel(member);
      }
      if (body.ministryId && !await db('ministries').where({ id: body.ministryId, tenantId: tid(req) }).first()) return res.status(400).json({ error: 'Choose a ministry from this church.' });
      const problem = checkBody({ ...existing, ...body });
      if (problem) return res.status(400).json({ error: problem });
      const patch = coerce(body, existing);
      if (table === 'ministries' && chosenMinisterLeader?.role === 'MEMBER') {
        await db.transaction(async trx => {
          await trx(table).where({ id: (req as any).params.id, tenantId: tid(req) }).update(patch);
          await promoteMemberAccountRole(trx, tid(req)!, chosenMinisterLeader, 'MINISTRY_LEADER');
        });
      } else {
        await db(table).where({ id: (req as any).params.id, tenantId: tid(req) }).update(patch);
      }
      await logActivity(req, 'update', table, (req as any).params.id);
      if (table === 'sermons' && existing.published !== false && existing.published !== 0) {
        void pushToTenantRoles(
          tid(req)!,
          ['CHURCH_ADMIN', 'PASTOR', 'MINISTRY_LEADER', 'GROUP_LEADER', 'FINANCE', 'SECRETARY', 'MEMBER'],
          {
            title: `Sermon updated: ${patch.title || existing.title || 'Sermon library'}`,
            body: 'Open the sermon library to see the latest changes.',
            url: '/member/sermons',
            tag: `sermon-${existing.id}`,
          },
          { excludeUserId: req.user?.uid || null },
        ).catch(() => undefined);
      }
      res.json({ success: true });
    } catch (e: any) {
      console.error(`PUT ${basePath} error:`, e);
      res.status(500).json({
        error: 'Failed to update this record. Please contact support if the problem persists.',
      });
    }
  });

  router.delete(`${basePath}/:id`, requireRole('CHURCH_ADMIN', 'PASTOR'), async (req: AuthRequest, res) => {
    try {
      const deleted = await db(table).where({ id: (req as any).params.id, tenantId: tid(req) }).delete();
      if (!deleted) return res.status(404).json({ error: 'Not found' });
      await logActivity(req, 'delete', table, (req as any).params.id);
      res.json({ success: true });
    } catch (e) {
      res.status(500).json({ error: `Failed to delete ${table} record` });
    }
  });
}

router.get('/ministries/:id/overview', requireRole('CHURCH_ADMIN', 'PASTOR', 'SECRETARY'), async (req: AuthRequest, res) => {
  try {
    const tenantId = tid(req); const ministry = await db('ministries').where({ id: req.params.id, tenantId }).first();
    if (!ministry) return res.status(404).json({ error: 'Ministry not found.' });
    const defaults = defaultAttendanceRange(); let range; try { range = attendanceDateRange(req.query.from || defaults.from, req.query.to || defaults.to); } catch (e: any) { return res.status(400).json({ error: e.message }); }
    const photoFlag = await memberHasPhotoSelect(db, 'm.');
    let membersQuery = ministryRoster(db, tenantId, ministry.id, await memberSupportsSoftDelete(db)).select('m.id','m.firstName','m.lastName','m.membershipId','m.phone','m.email','m.membershipStatus');
    if (photoFlag) membersQuery = membersQuery.select(photoFlag.expression);
    const members = await membersQuery.orderBy('m.lastName').limit(2001);
    if (members.length > 2000) return res.status(422).json({ error: 'This ministry exceeds 2,000 members. Use a member export.' });
    const [giving, expenses, events] = await Promise.all([
      db('donations').where({ tenantId, ministryId: ministry.id }).whereRaw('COALESCE("receivedAt", "createdAt") >= ?', [range.start]).whereRaw('COALESCE("receivedAt", "createdAt") < ?', [range.endExclusive]).select('id','amount','currency','purpose','status','donorName','receivedAt','createdAt').limit(10001),
      db('expenses').where({ tenantId, ministryId: ministry.id }).where('date','>=',range.start).where('date','<',range.endExclusive).select('id','amount','currency','description','status','vendor','date').limit(10001),
      db('events').where({ tenantId, ministryId: ministry.id }).where('startTime','>=',range.start).where('startTime','<',range.endExclusive).select('id','title','location','startTime','endTime').orderBy('startTime','desc').limit(1001),
    ]);
    if (giving.length > 10000 || expenses.length > 10000 || events.length > 1000) return res.status(422).json({ error: 'Choose a shorter date range.' });
    const marks = members.length && events.length ? await db('event_attendance').where({ tenantId }).whereIn('memberId', members.map(m => m.id)).whereIn('eventId', events.map(e => e.id)).select('id','memberId','eventId','present','status','checkInAt').limit(10001) : [];
    if (marks.length > 10000) return res.status(422).json({ error: 'Choose a shorter attendance range.' });
    res.json({ ministry: { ...ministry, memberCount: members.length }, from: range.from, to: range.to, members: members.map(m => ({ ...m, attendance: summarizeMemberAttendance(marks.filter(a => a.memberId === m.id).map(a => ({ ...a, eventStartTime: events.find(e => e.id === a.eventId)?.startTime }))) })), giving, expenses, events, totals: financeTotals(giving, expenses, range.from, range.to) });
  } catch (e) { console.error('Ministry overview failed:', e); res.status(500).json({ error: 'Could not load ministry details. Please retry.' }); }
});

registerCrud('/ministries', 'ministries', {
  idPrefix: 'min',
  fields: ['type', 'name', 'description', 'leaderId', 'leaderName', 'meetingDay', 'meetingTime', 'location', 'status'],
  filterFields: ['type', 'status'],
  orderBy: 'name',
});

/**
 * The roster of one ministry or department.
 *
 * A member can serve in several units, so the join table is authoritative;
 * the legacy single `members.ministryId` value is included as well so members
 * assigned before that table existed do not disappear from their own roster.
 */
router.get('/ministries/:id/members', requireRole('CHURCH_ADMIN', 'PASTOR', 'SECRETARY', 'MINISTRY_LEADER'), async (req: AuthRequest, res) => {
  try {
    const tenantId = tid(req);
    const ministry = await db('ministries').where({ id: req.params.id, tenantId }).first();
    if (!ministry) return res.status(404).json({ error: 'Ministry not found' });

    const photoFlag = await memberHasPhotoSelect(db, 'm.');
    let rosterQuery = ministryRoster(db, tenantId, ministry.id, await memberSupportsSoftDelete(db))
      .select('m.id', 'm.firstName', 'm.lastName', 'm.membershipId', 'm.membershipStatus', 'm.phone', 'm.email', 'm.ministryId');
    if (photoFlag) rosterQuery = rosterQuery.select(photoFlag.expression);
    const rows = await rosterQuery
      .orderBy('m.lastName', 'asc')
      .orderBy('m.firstName', 'asc')
      .limit(5000);

    const links = await db('ministry_members')
      .where({ tenantId, ministryId: ministry.id })
      .select('id', 'memberId', 'role', 'status', 'joinedAt');
    const linkByMember = new Map<string, any>((links as any[]).map((l) => [l.memberId, l]));

    res.json({
      ministry: { id: ministry.id, name: ministry.name, type: ministry.type },
      total: rows.length,
      data: (rows as any[]).map((m) => ({
        ...m,
        name: memberLabel(m),
        linkId: linkByMember.get(m.id)?.id || null,
        role: linkByMember.get(m.id)?.role || 'member',
        joinStatus: linkByMember.get(m.id)?.status || 'active',
        joinedAt: linkByMember.get(m.id)?.joinedAt || null,
      })),
    });
  } catch (error) {
    console.error('GET /ministries/:id/members error:', error);
    res.status(500).json({ error: 'Failed to load this ministry\'s members' });
  }
});

/** Add existing members to a ministry or department. */
router.post('/ministries/:id/members', requireRole('CHURCH_ADMIN', 'PASTOR', 'SECRETARY', 'MINISTRY_LEADER'), async (req: AuthRequest, res) => {
  try {
    const tenantId = tid(req);
    const ministry = await db('ministries').where({ id: req.params.id, tenantId }).first();
    if (!ministry) return res.status(404).json({ error: 'Ministry not found' });
    if ((req as any).dbUser?.role === 'MINISTRY_LEADER' && String(ministry.leaderId || '') !== String(req.user?.uid || '')) {
      return res.status(403).json({ error: 'You can only add members to a ministry you lead.' });
    }

    const requested: string[] = Array.isArray(req.body?.memberIds)
      ? req.body.memberIds.map((v: any) => String(v))
      : req.body?.memberId
        ? [String(req.body.memberId)]
        : [];
    const ids = [...new Set(requested.filter(Boolean))];
    if (!ids.length) return res.status(400).json({ error: 'Choose at least one member to add.' });
    if (ids.length > 500) return res.status(400).json({ error: 'Add at most 500 members at a time.' });

    const members = await excludeDeletedMembers(db('members').where({ tenantId }).whereIn('id', ids).select('id', 'firstName', 'lastName', 'phone', 'email'), await memberSupportsSoftDelete(db));
    if (members.length !== ids.length) {
      return res.status(400).json({ error: 'One or more chosen members are not in this church.' });
    }

    const existing = await db('ministry_members').where({ tenantId, ministryId: ministry.id }).whereIn('memberId', ids).select('memberId');
    const already = new Set((existing as any[]).map((r) => r.memberId));
    const toAdd = (members as any[]).filter((m) => !already.has(m.id));

    if (toAdd.length) {
      await db('ministry_members').insert(
        toAdd.map((m) => ({
          id: genId('minmem'),
          tenantId,
          ministryId: ministry.id,
          memberId: m.id,
          name: memberLabel(m),
          role: 'member',
          status: 'active',
          phone: m.phone || null,
          email: m.email || null,
          joinedAt: new Date(),
          createdBy: req.user?.uid || null,
          createdAt: new Date(),
        })),
      );
    }

    // Keep the legacy count column truthful for any screen still reading it.
    const { total } = (await ministryRoster(db, tenantId, ministry.id, await memberSupportsSoftDelete(db)).count({ total: '*' }).first()) as any;
    await db('ministries').where({ id: ministry.id, tenantId }).update({ memberCount: Number(total) || 0 });

    const added = toAdd.length;
    res.json({
      success: true,
      added,
      skipped: ids.length - added,
      message: added
        ? `${added} member${added === 1 ? '' : 's'} added to ${ministry.name}.`
        : 'Those members are already in this ministry.',
    });
  } catch (error) {
    console.error('POST /ministries/:id/members error:', error);
    res.status(500).json({ error: 'Failed to add members to this ministry' });
  }
});

/** Remove a member from a ministry without deleting their church record. */
router.delete('/ministries/:id/members/:memberId', requireRole('CHURCH_ADMIN', 'PASTOR', 'SECRETARY', 'MINISTRY_LEADER'), async (req: AuthRequest, res) => {
  try {
    const tenantId = tid(req);
    const ministry = await db('ministries').where({ id: req.params.id, tenantId }).first();
    if (!ministry) return res.status(404).json({ error: 'Ministry not found' });
    if ((req as any).dbUser?.role === 'MINISTRY_LEADER' && String(ministry.leaderId || '') !== String(req.user?.uid || '')) {
      return res.status(403).json({ error: 'You can only remove members from a ministry you lead.' });
    }

    const member = await excludeDeletedMembers(db('members').where({ id: req.params.memberId, tenantId }), await memberSupportsSoftDelete(db)).first();
    if (!member) return res.status(404).json({ error: 'That member is not in this church.' });

    await db('ministry_members').where({ tenantId, ministryId: ministry.id, memberId: member.id }).del();
    if (member.ministryId === ministry.id) {
      await db('members').where({ id: member.id, tenantId }).update({ ministryId: null });
    }

    const { total } = (await ministryRoster(db, tenantId, ministry.id, await memberSupportsSoftDelete(db)).count({ total: '*' }).first()) as any;
    await db('ministries').where({ id: ministry.id, tenantId }).update({ memberCount: Number(total) || 0 });

    res.json({ success: true, message: `${memberLabel(member)} was removed from ${ministry.name}.` });
  } catch (error) {
    console.error('DELETE /ministries/:id/members error:', error);
    res.status(500).json({ error: 'Failed to remove this member from the ministry' });
  }
});

/* ---- Member join requests for ministries and departments ---------- */

async function manageableMinistry(req: AuthRequest, res: Response, tenantId: string) {
  const ministry = await db('ministries').where({ id: req.params.id, tenantId }).first();
  if (!ministry) { res.status(404).json({ error: 'Ministry not found' }); return null; }
  const role = (req as any).dbUser?.role || req.user?.role;
  if (role === 'MINISTRY_LEADER' && String(ministry.leaderId || '') !== String(req.user?.uid || '')) {
    res.status(403).json({ error: 'You can only manage join requests for a ministry you lead.' });
    return null;
  }
  return ministry;
}

router.get('/ministries/:id/join-requests', requireRole('CHURCH_ADMIN', 'PASTOR', 'MINISTRY_LEADER'), async (req: AuthRequest, res) => {
  try {
    const tenantId = tid(req);
    const ministry = await manageableMinistry(req, res, tenantId);
    if (!ministry) return;
    const photoFlag = await memberHasPhotoSelect(db, 'm.');
    let query = db('ministry_join_requests as r')
      .join('members as m', function () {
        this.on('m.id', '=', 'r.memberId').andOn('m.tenantId', '=', 'r.tenantId');
      })
      .where({ 'r.tenantId': tenantId, 'r.ministryId': ministry.id, 'r.status': 'pending' })
      .select('r.id', 'r.memberId', 'r.ministryId', 'r.requestedAt', 'm.firstName', 'm.lastName', 'm.membershipId', 'm.email', 'm.phone');
    if (await memberSupportsSoftDelete(db)) query = query.whereNull('m.deletedAt');
    if (photoFlag) query = query.select(photoFlag.expression);
    const rows = await query.orderBy('r.requestedAt', 'asc');
    res.json({
      data: (rows as any[]).map(row => ({
        ...row,
        name: [row.firstName, row.lastName].filter(Boolean).join(' ').trim() || row.membershipId || 'Member',
        hasPhoto: Boolean(row.hasPhoto),
      })),
    });
  } catch (error) {
    console.error('GET /ministries/:id/join-requests error:', error);
    res.status(500).json({ error: 'Failed to load join requests' });
  }
});

for (const decision of ['approve', 'reject'] as const) {
  router.post(`/ministries/:id/join-requests/:requestId/${decision}`, requireRole('CHURCH_ADMIN', 'PASTOR', 'MINISTRY_LEADER'), async (req: AuthRequest, res) => {
    try {
      const tenantId = tid(req);
      const ministry = await manageableMinistry(req, res, tenantId);
      if (!ministry) return;
      const request = await db('ministry_join_requests')
        .where({ id: req.params.requestId, tenantId, ministryId: ministry.id, status: 'pending' }).first();
      if (!request) return res.status(404).json({ error: 'Pending join request not found' });
      const now = new Date();
      const actor = req.user?.uid || null;
      if (decision === 'approve') {
        const supported = await memberSupportsSoftDelete(db);
        const member = await excludeDeletedMembers(db('members').where({ id: request.memberId, tenantId }), supported).first();
        if (!member) return res.status(404).json({ error: 'The requesting member could not be found.' });
        await db.transaction(async trx => {
          const existing = await trx('ministry_members').where({ tenantId, ministryId: ministry.id, memberId: member.id }).first();
          if (!existing) {
            await trx('ministry_members').insert({
              id: genId('minmem'), tenantId, ministryId: ministry.id, memberId: member.id,
              name: memberLabel(member), role: 'member', status: 'active',
              phone: member.phone || null, email: member.email || null,
              joinedAt: now, createdBy: actor, createdAt: now,
            });
          }
          await trx('ministry_join_requests').where({ id: request.id, tenantId }).update({
            status: 'approved', decidedAt: now, decidedBy: actor, updatedAt: now,
          });
        });
        const { total } = (await ministryRoster(db, tenantId, ministry.id, await memberSupportsSoftDelete(db)).count({ total: '*' }).first()) as any;
        await db('ministries').where({ id: ministry.id, tenantId }).update({ memberCount: Number(total) || 0 });
        await logActivity(req, 'approve_join_request', 'ministries', ministry.id, `${memberLabel(member)} approved`);
        void pushToMember(
          tenantId,
          member,
          {
            title: `Ministry request approved: ${String(ministry.name || 'Ministry').trim()}`,
            body: `You are now a member of ${String(ministry.name || 'this ministry').trim()}.`,
            url: '/member/groups',
            tag: `ministry-${ministry.id}`,
          },
        ).catch(() => undefined);
        return res.json({ success: true, status: 'approved', message: `${memberLabel(member)} was approved and added to ${ministry.name}.` });
      }
      await db('ministry_join_requests').where({ id: request.id, tenantId }).update({
        status: 'rejected', decidedAt: now, decidedBy: actor, updatedAt: now,
      });
      await logActivity(req, 'reject_join_request', 'ministries', ministry.id);
      const rejectedMember = await db('members').where({ id: request.memberId, tenantId }).first().catch(() => null);
      if (rejectedMember) {
        void pushToMember(
          tenantId,
          rejectedMember,
          {
            title: `Ministry request declined: ${String(ministry.name || 'Ministry').trim()}`,
            body: 'Your request to join this ministry was not approved. Contact the church office if you have questions.',
            url: '/member/groups',
          },
        ).catch(() => undefined);
      }
      return res.json({ success: true, status: 'rejected', message: 'The join request was rejected.' });
    } catch (error) {
      console.error(`POST /ministries/:id/join-requests/:requestId/${decision} error:`, error);
      res.status(500).json({ error: `Failed to ${decision} join request` });
    }
  });
}

registerCrud('/expenses', 'expenses', {
  idPrefix: 'exp',
  fields: [
    'ministryId', 'category', 'description', 'amount', 'currency', 'paymentMethod', 'vendor',
    'status', 'recordedBy', 'date',
    ...PAYMENT_DETAIL_FIELDS,
  ],
  paymentDetails: 'paymentMethod',
  numberFields: ['amount'],
  dateFields: ['date'],
  filterFields: ['category', 'status'],
});
registerCrud('/budgets', 'budgets', {
  idPrefix: 'bud',
  fields: ['category', 'fiscalYear', 'allocated', 'spent', 'notes'],
  numberFields: ['allocated', 'spent'],
  filterFields: ['fiscalYear'],
});
// Staff-recorded dues are a separate ledger, not ordinary donations.
function receiptMetaFor(record: any) {
  const reference = String(record.reference || record.transactionId || record.transferReference || record.externalReference || record.id || '');
  const paidAt = record.receivedAt || record.paidAt || record.createdAt || new Date();
  const suffix = reference.replace(/[^A-Za-z0-9]/g, '').slice(-10).toUpperCase();
  const receiptNumber = `RCPT-${new Date(paidAt).getFullYear()}-${suffix || String(record.id || '').slice(-8).toUpperCase()}`;
  return { receiptNumber, reference };
}

router.get('/dues-payments', requireRole('CHURCH_ADMIN', 'PASTOR', 'FINANCE'), async (req: AuthRequest, res) => {
  try {
    const photoFlag = await memberHasPhotoSelect(db, 'm.');
    let query = db('member_dues_payments as p')
      .leftJoin('members as m', function () { this.on('m.id', '=', 'p.memberId').andOn('m.tenantId', '=', 'p.tenantId'); })
      .leftJoin('member_dues as d', function () { this.on('d.id', '=', 'p.duesId').andOn('d.tenantId', '=', 'p.tenantId'); })
      .where('p.tenantId', tid(req)).select('p.*', 'm.firstName', 'm.lastName', 'm.membershipId', 'd.name as duesName');
    if (photoFlag) query = query.select(photoFlag.expression);
    const data = await query.orderBy('p.paidAt', 'desc');
    res.json({
      data: data.map(r => {
        const receipt = receiptMetaFor(r);
        return {
          ...r,
          hasPhoto: Boolean(r.hasPhoto),
          memberName: `${r.firstName || ''} ${r.lastName || ''}`.trim() || r.memberId,
          receiptNumber: receipt.receiptNumber,
          receiptReference: r.externalReference || receipt.receiptNumber || receipt.reference,
        };
      }),
    });
  } catch (error) { console.error('Dues ledger fetch failed:', error); res.status(500).json({ error: 'Failed to load dues payments.' }); }
});
router.post('/dues-payments', requireRole('CHURCH_ADMIN', 'PASTOR', 'FINANCE'), async (req: AuthRequest, res) => {
  const body = req.body || {}, tenantId = tid(req);
  const amount = Number(body.amount), paidAt = new Date(body.paidAt);
  const requestId = String(body.requestId || '');
  if (typeof body.memberId !== 'string' || !body.memberId || body.memberId.length > 255 || typeof body.duesId !== 'string' || !body.duesId || body.duesId.length > 255) return res.status(400).json({ error: 'Choose a member and dues schedule.' });
  if (typeof body.paidAt !== 'string' || !body.paidAt.trim()) return res.status(400).json({ error: 'Enter a payment date and time.' });
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(requestId)) return res.status(400).json({ error: 'A valid payment request ID is required.' });
  if (!Number.isFinite(amount) || amount <= 0 || amount > 1000000000 || Math.abs(amount * 100 - Math.round(amount * 100)) > 0.00001) return res.status(400).json({ error: 'Enter a positive amount with at most two decimal places.' });
  if (!Number.isFinite(paidAt.getTime()) || paidAt.getTime() > Date.now() + 300000) return res.status(400).json({ error: 'Enter a valid payment date, not in the future.' });
  if (!['cash', 'mobile_money', 'bank', 'cheque', 'card'].includes(body.paymentMethod)) return res.status(400).json({ error: 'Choose a payment method.' });
  const collectionPeriod = String(body.collectionPeriod || '').trim(), notes = String(body.notes || '').trim(), externalReference = String(body.externalReference || '').trim();
  if (!collectionPeriod || collectionPeriod.length > 100 || notes.length > 2000 || externalReference.length > 200) return res.status(400).json({ error: 'Enter a collection period; keep notes and reference within their limits.' });
  if (body.paymentMethod !== 'cash' && !externalReference) return res.status(400).json({ error: 'Enter the payment transaction or receipt reference.' });
  try {
    const softDelete = await memberSupportsSoftDelete(db);
    const row = await db.transaction(async trx => {
      // Serialize entries for this member; retries reuse their request ID.
      let memberQuery = trx('members').where({ id: body.memberId, tenantId });
      if (softDelete) memberQuery = memberQuery.whereNull('deletedAt');
      const member = await memberQuery.forUpdate().first();
      if (!member || member.membershipStatus === 'visitor') throw Object.assign(new Error('Choose a registered member in this church.'), { status: 404 });
      const reference = `dueman_${requestId}`;
      const existing = await trx('member_dues_payments').where({ tenantId, reference }).first();
      if (existing) {
        if (existing.memberId !== member.id || existing.duesId !== body.duesId || Number(existing.amount) !== amount || existing.collectionPeriod !== collectionPeriod || existing.paymentMethod !== body.paymentMethod || existing.externalReference !== externalReference || existing.notes !== notes || new Date(existing.paidAt).getTime() !== paidAt.getTime()) throw Object.assign(new Error('This request ID already belongs to another payment.'), { status: 409 });
        return existing;
      }
      const dues = await trx('member_dues').where({ id: body.duesId, tenantId, active: true }).first();
      if (!dues) throw Object.assign(new Error('Choose an active dues schedule in this church.'), { status: 404 });
      if (!dues.recurring && await trx('member_dues_payments').where({ tenantId, memberId: member.id, duesId: dues.id, status: 'completed' }).first()) throw Object.assign(new Error('This member has already paid this one-time due.'), { status: 409 });
      const saved = { id: genId('duepay'), tenantId, memberId: member.id, duesId: dues.id, amount: Math.round(amount * 100) / 100, currency: dues.currency || 'GHS', chargeAmount: 0, netAmount: amount, totalAmount: amount, serviceChargeStatus: 'not_applicable', status: 'completed', paymentMethod: body.paymentMethod, reference, externalReference, collectionPeriod, notes, recordedBy: req.user!.uid, paidAt, createdAt: new Date() };
      await trx('member_dues_payments').insert(saved);
      await trx('church_activity_log').insert({ tenantId, userId: req.user!.uid, userName: (req as any).dbUser?.name || 'Finance staff', action: 'DUES_PAYMENT_RECORDED', entity: 'member_dues_payments', entityId: saved.id, details: `${saved.currency} ${saved.amount} · ${collectionPeriod}`, ipAddress: req.ip || null, createdAt: new Date() });
      return saved;
    });
    const payingMember = await db('members').where({ id: row.memberId, tenantId }).first().catch(() => null);
    void pushToTenantRoles(
      tenantId,
      ['FINANCE', 'CHURCH_ADMIN', 'PASTOR'],
      {
        title: `Dues payment recorded: ${row.currency} ${Number(row.amount).toFixed(2)}`,
        body: `${memberLabel(payingMember || row.memberId)} · ${collectionPeriod}.`,
        url: '/finance/dues',
        tag: `dues-${row.id}`,
      },
      { excludeUserId: req.user?.uid || null },
    ).catch(() => undefined);
    if (payingMember) {
      void pushToMember(
        tenantId,
        payingMember,
        {
          title: 'Dues payment recorded',
          body: `${row.currency} ${Number(row.amount).toFixed(2)} for ${collectionPeriod} was recorded by the church.`,
          url: '/member/giving',
          tag: `dues-${row.id}`,
        },
        { excludeUserId: req.user?.uid || null },
      ).catch(() => undefined);
    }
    res.status(201).json({ data: row });
  } catch (error: any) { if (!error.status) console.error('Dues payment save failed:', error); res.status(error.status || 500).json({ error: error.status ? error.message : 'Failed to record dues payment. Retry the same submission.' }); }
});

router.put('/dues-payments/:id', requireRole('CHURCH_ADMIN', 'PASTOR', 'FINANCE'), async (req: AuthRequest, res) => {
  try {
    const tenantId = tid(req)!;
    const existing = await db('member_dues_payments').where({ id: req.params.id, tenantId }).first();
    if (!existing) return res.status(404).json({ error: 'Dues payment not found.' });
    const body = req.body || {};
    const merged = { ...existing, ...body };
    const memberId = String(merged.memberId || '');
    const duesId = String(merged.duesId || '');
    if (!memberId || memberId.length > 255 || !duesId || duesId.length > 255) return res.status(400).json({ error: 'Choose a member and dues schedule.' });
    const amount = Number(merged.amount);
    if (!Number.isFinite(amount) || amount <= 0 || amount > 1000000000 || Math.abs(amount * 100 - Math.round(amount * 100)) > 0.00001) {
      return res.status(400).json({ error: 'Enter a positive amount with at most two decimal places.' });
    }
    const paidAt = new Date(merged.paidAt);
    if (!Number.isFinite(paidAt.getTime()) || paidAt.getTime() > Date.now() + 300000) return res.status(400).json({ error: 'Enter a valid payment date, not in the future.' });
    const method = String(merged.paymentMethod || 'cash');
    if (!['cash', 'mobile_money', 'bank', 'cheque', 'card'].includes(method)) return res.status(400).json({ error: 'Choose a payment method.' });
    const collectionPeriod = String(merged.collectionPeriod || '').trim();
    const notes = String(merged.notes || '').trim();
    const externalReference = String(merged.externalReference || '').trim();
    if (!collectionPeriod || collectionPeriod.length > 100 || notes.length > 2000 || externalReference.length > 200) {
      return res.status(400).json({ error: 'Enter a collection period; keep notes and reference within their limits.' });
    }
    if (method !== 'cash' && !externalReference) return res.status(400).json({ error: 'Enter the payment transaction or receipt reference.' });
    const supported = await memberSupportsSoftDelete(db);
    const member = await excludeDeletedMembers(db('members').where({ id: memberId, tenantId }), supported).first();
    if (!member || member.membershipStatus === 'visitor') return res.status(404).json({ error: 'Choose a registered member in this church.' });
    const dues = await db('member_dues').where({ id: duesId, tenantId }).first();
    if (!dues || (!dues.active && String(dues.id) !== String(existing.duesId))) return res.status(404).json({ error: 'Choose an active dues schedule in this church.' });
    if (!dues.recurring) {
      const duplicate = await db('member_dues_payments')
        .where({ tenantId, memberId, duesId, status: 'completed' })
        .whereNot({ id: existing.id })
        .first();
      if (duplicate) return res.status(409).json({ error: 'This member has already paid this one-time due.' });
    }
    await db('member_dues_payments').where({ id: existing.id, tenantId }).update({
      memberId,
      duesId,
      amount: Math.round(amount * 100) / 100,
      currency: dues.currency || existing.currency || 'GHS',
      netAmount: amount,
      totalAmount: amount,
      paymentMethod: method,
      externalReference: externalReference || null,
      collectionPeriod,
      notes: notes || null,
      paidAt,
    });
    await logActivity(req, 'update', 'member_dues_payments', existing.id, `Dues payment updated to ${dues.currency || existing.currency || 'GHS'} ${amount}`);
    void pushToTenantRoles(
      tenantId,
      ['FINANCE', 'CHURCH_ADMIN', 'PASTOR'],
      {
        title: `Dues payment updated: ${dues.currency || existing.currency || 'GHS'} ${amount.toFixed(2)}`,
        body: `${memberLabel(member)} · ${dues.name || 'Dues'} · ${collectionPeriod}.`,
        url: '/finance/dues',
      },
      { excludeUserId: req.user?.uid || null },
    ).catch(() => undefined);
    const updated = await db('member_dues_payments').where({ id: existing.id, tenantId }).first();
    const receipt = receiptMetaFor(updated);
    res.json({ success: true, data: { ...updated, receiptNumber: receipt.receiptNumber, receiptReference: updated.externalReference || receipt.receiptNumber } });
  } catch (error) {
    console.error('PUT /dues-payments/:id error:', error);
    res.status(500).json({ error: 'Failed to update this dues payment.' });
  }
});

router.delete('/dues-payments/:id', requireRole('CHURCH_ADMIN', 'PASTOR', 'FINANCE'), async (req: AuthRequest, res) => {
  try {
    const tenantId = tid(req)!;
    const existing = await db('member_dues_payments').where({ id: req.params.id, tenantId }).first();
    if (!existing) return res.status(404).json({ error: 'Dues payment not found.' });
    await db('member_dues_payments').where({ id: existing.id, tenantId }).delete();
    await logActivity(req, 'delete', 'member_dues_payments', existing.id, `Deleted dues payment ${existing.currency || ''} ${existing.amount}`);
    void pushToTenantRoles(
      tenantId,
      ['FINANCE', 'CHURCH_ADMIN', 'PASTOR'],
      {
        title: 'Dues payment deleted',
        body: `${existing.currency || 'GHS'} ${Number(existing.amount || 0).toFixed(2)} · ${existing.collectionPeriod || 'Member dues'} was removed.`,
        url: '/finance/dues',
      },
      { excludeUserId: req.user?.uid || null },
    ).catch(() => undefined);
    res.json({ success: true, message: 'Dues payment deleted.' });
  } catch (error) {
    console.error('DELETE /dues-payments/:id error:', error);
    res.status(500).json({ error: 'Failed to delete this dues payment.' });
  }
});

registerCrud('/dues', 'member_dues', {
  idPrefix: 'due',
  fields: ['name', 'description', 'amount', 'currency', 'frequency', 'startDate', 'endDate', 'collectionDay', 'recurring', 'active'],
  numberFields: ['amount', 'collectionDay'],
  dateFields: ['startDate', 'endDate'],
  filterFields: ['frequency', 'active'],
  orderBy: 'startDate',
  writeRoles: ['CHURCH_ADMIN', 'PASTOR', 'FINANCE'],
  validate: (body) => {
    if (!String(body?.name || '').trim()) return 'Please give this dues schedule a name.';
    if (!Number(body?.amount) || Number(body.amount) <= 0) return 'The dues amount must be greater than zero.';
    const allowed = ['weekly', 'monthly', 'quarterly', 'yearly', 'one_time'];
    if (!allowed.includes(String(body?.frequency || 'monthly'))) return 'Choose a valid collection frequency.';
    const day = body?.collectionDay;
    if (day !== '' && day != null && (Number(day) < 1 || Number(day) > 31)) return 'Collection day must be between 1 and 31.';
    return null;
  },
});

registerCrud('/pledges', 'pledges', {
  idPrefix: 'pld',
  fields: [
    'memberId', 'memberName', 'purpose', 'amountPledged', 'amountPaid',
    'currency', 'status', 'dueDate', 'paymentMethod',
    ...PAYMENT_DETAIL_FIELDS,
  ],
  paymentDetails: 'paymentMethod',
  numberFields: ['amountPledged', 'amountPaid'],
  dateFields: ['dueDate'],
  filterFields: ['status'],
});
registerCrud('/inventory', 'inventory', {
  idPrefix: 'inv',
  fields: ['name', 'category', 'quantity', 'unitValue', 'condition', 'location', 'notes'],
  // The category is whatever the church types, so the only rules are that it
  // is present and short enough to display in a table.
  validate: (body: any) => {
    const category = String(body?.category ?? '').trim();
    if (!category) return 'Please give this item a category, for example Instruments or Chairs.';
    if (category.length > 60) return 'Please use a shorter category name (60 characters or fewer).';
    return null;
  },
  numberFields: ['quantity', 'unitValue'],
  filterFields: ['category', 'condition'],
  orderBy: 'name',
});
registerCrud('/branches', 'branches', {
  idPrefix: 'brc',
  fields: ['name', 'location', 'pastorName', 'phone', 'email', 'memberCount', 'isMain'],
  numberFields: ['memberCount'],
  orderBy: 'name',
});
registerCrud('/sermons', 'sermons', {
  idPrefix: 'ser',
  fields: ['title', 'speaker', 'seriesName', 'description', 'scripture', 'videoUrl', 'audioUrl', 'notesUrl', 'thumbnailUrl', 'date', 'durationMinutes', 'tags', 'published'],
  numberFields: ['durationMinutes'],
  dateFields: ['date'],
  filterFields: ['seriesName', 'speaker'],
  orderBy: 'date',
  writeRoles: ['CHURCH_ADMIN', 'PASTOR', 'SECRETARY'],
  validate: body => {
    if (!String(body.title || '').trim()) return 'Enter a sermon title.';
    for (const key of ['videoUrl','audioUrl','notesUrl','thumbnailUrl']) if (body[key]) { try { if (!['https:', 'http:'].includes(new URL(body[key]).protocol)) return 'Sermon links must use HTTPS or HTTP.'; } catch { return 'Enter valid sermon links.'; } }
    return null;
  },
});
registerCrud('/service-schedules', 'service_schedules', {
  idPrefix: 'svc',
  // `description` and `active` were missing here, so a form that posted them
  // had those values silently dropped.
  fields: ['name', 'dayOfWeek', 'startTime', 'endTime', 'location', 'branchId', 'description', 'active'],
  orderBy: 'name',
  validate: (body) => {
    if (!String(body?.name || '').trim()) return 'Give the service a name, for example "Sunday First Service".';
    try { if (!normalizeMeetingDays(body?.meetingDays ?? body?.dayOfWeek).length) return 'Choose at least one meeting day.'; } catch { return 'Choose valid meeting days from Sunday to Saturday.'; }
    if (body?.startTime && body?.endTime && String(body.endTime) < String(body.startTime)) {
      return 'The end time cannot be before the start time.';
    }
    return null;
  },
});

/* ---- Church positions (Usher, Treasurer, Choir Lead, ...) ----
 *
 * ROLE decides what the portal permits. POSITION describes a person's place in
 * the church. A member can hold several positions at once, which is why the
 * assignments live in their own table rather than a column on `members`.
 *
 * The position catalogue uses the standard tenant-scoped CRUD helper. The
 * member <-> position assignments need their own endpoints because they join
 * two tables and must validate that both sides belong to the calling church.
 *
 * NOTE: `linkedRole` is descriptive only. Assigning a position does NOT change
 * a member's portal role; that is done from Users & Permissions. Making
 * linkedRole actually grant a role would let anyone who can assign positions
 * escalate privileges, so it stays a label until it is guarded properly.
 */
registerCrud('/positions', 'church_positions', {
  idPrefix: 'pos',
  fields: ['name', 'category', 'description', 'linkedRole', 'active'],
  filterFields: ['category'],
  orderBy: 'name',
  writeRoles: ['CHURCH_ADMIN', 'PASTOR'],
});

/** Every position assignment in this church, with member and position names. */
router.get('/position-assignments', async (req: AuthRequest, res) => {
  try {
    const photoFlag = await memberHasPhotoSelect(db, 'm.');
    let assignmentQuery = db('member_positions as mp')
      .where({ 'mp.tenantId': tid(req) })
      .leftJoin('members as m', 'm.id', 'mp.memberId')
      .leftJoin('church_positions as p', 'p.id', 'mp.positionId')
      .select(
        'mp.id as id',
        'mp.memberId',
        'mp.positionId',
        'mp.ministryId',
        'mp.startDate',
        'mp.endDate',
        'mp.active',
        'm.firstName as memberFirstName',
        'm.lastName as memberLastName',
        'p.name as positionName',
        'p.category as positionCategory',
        'p.linkedRole as positionLinkedRole',
      );
    if (photoFlag) assignmentQuery = assignmentQuery.select(photoFlag.expression);
    const rows = await assignmentQuery.orderBy('mp.createdAt', 'desc');
    res.json({ data: rows });
  } catch {
    res.status(500).json({ error: 'Failed to load position assignments' });
  }
});

/** Positions held by one member. */
router.get('/members/:id/positions', async (req: AuthRequest, res) => {
  try {
    const rows = await db('member_positions as mp')
      .where({ 'mp.tenantId': tid(req), 'mp.memberId': String(req.params.id) })
      .leftJoin('church_positions as p', 'p.id', 'mp.positionId')
      .select(
        'mp.id as id',
        'mp.positionId',
        'mp.ministryId',
        'mp.startDate',
        'mp.active',
        'p.name as positionName',
        'p.category as positionCategory',
      )
      .orderBy('mp.createdAt', 'desc');
    res.json({ data: rows });
  } catch {
    res.status(500).json({ error: 'Failed to load member positions' });
  }
});

/** Assign a position to a member. */
router.post('/position-assignments', requireRole('CHURCH_ADMIN', 'PASTOR'), async (req: AuthRequest, res) => {
  try {
    const { memberId, positionId, ministryId, startDate } = req.body || {};
    if (!memberId || !positionId) {
      return res.status(400).json({ error: 'A member and a position are both required.' });
    }
    const tenantId = tid(req);

    // Both sides must belong to the calling church. Without these two checks a
    // church admin could attach their own position to another church's member,
    // or assign a position belonging to a different tenant.
    const member = await db('members').where({ id: String(memberId), tenantId }).first();
    if (!member) return res.status(404).json({ error: 'Member not found in this church.' });
    const position = await db('church_positions').where({ id: String(positionId), tenantId }).first();
    if (!position) return res.status(404).json({ error: 'Position not found in this church.' });

    const duplicate = await db('member_positions')
      .where({ tenantId, memberId: String(memberId), positionId: String(positionId), active: true })
      .first();
    if (duplicate) return res.status(409).json({ error: 'That member already holds this position.' });

    await db('member_positions').insert({
      tenantId,
      memberId: String(memberId),
      positionId: String(positionId),
      ministryId: ministryId ? String(ministryId) : null,
      startDate: startDate ? new Date(startDate) : new Date(),
      active: true,
      assignedBy: (req as any).user?.uid || null,
      createdAt: new Date(),
    });
    return res.json({ success: true });
  } catch {
    return res.status(500).json({ error: 'Failed to assign position' });
  }
});

/** Remove a position assignment. */
router.delete('/position-assignments/:id', requireRole('CHURCH_ADMIN', 'PASTOR'), async (req: AuthRequest, res) => {
  try {
    // member_positions uses an auto-incrementing integer id, not a prefixed string.
    const id = Number(req.params.id);
    if (!Number.isFinite(id)) return res.status(400).json({ error: 'Invalid assignment id.' });
    const removed = await db('member_positions').where({ id, tenantId: tid(req) }).del();
    if (!removed) return res.status(404).json({ error: 'Assignment not found.' });
    return res.json({ success: true });
  } catch {
    return res.status(500).json({ error: 'Failed to remove position assignment' });
  }
});

/* ---- Visitors (first-time / returning + convert to member) ---- */
router.get('/visitors', async (req: AuthRequest, res) => {
  try {
    const { type = 'all', status } = req.query as any;
    let q = db('visitors').where({ tenantId: tid(req) });
    if (type === 'first_time') q = q.where('isFirstTime', true);
    else if (type === 'returning') q = q.where('isFirstTime', false);
    if (status && status !== 'all') q = q.where('followUpStatus', String(status));
    const rows = await q.orderBy('visitDate', 'desc');
    res.json({ data: rows });
  } catch (e) {
    res.status(500).json({ error: 'Failed to load visitors' });
  }
});
router.post('/visitors', requireRole('CHURCH_ADMIN', 'PASTOR', 'MINISTRY_LEADER', 'SECRETARY'), async (req: AuthRequest, res) => {
  try {
    const b = req.body || {};
    if (!b.firstName) return res.status(400).json({ error: 'firstName is required' });
    const row = {
      id: genId('vis'),
      tenantId: tid(req),
      firstName: b.firstName,
      lastName: b.lastName || null,
      phone: b.phone || null,
      email: b.email || null,
      gender: b.gender || null,
      invitedBy: b.invitedBy || null,
      serviceAttended: b.serviceAttended || null,
      howHeard: b.howHeard || null,
      isFirstTime: b.isFirstTime === false ? false : true,
      visitCount: Number(b.visitCount || 1),
      followUpStatus: b.followUpStatus || 'pending',
      notes: b.notes || null,
      visitDate: b.visitDate ? new Date(b.visitDate) : new Date(),
      createdAt: new Date(),
    };
    await db('visitors').insert(row);
    await logActivity(req, 'create', 'visitors', row.id);
    res.status(201).json(row);
  } catch (e) {
    res.status(500).json({ error: 'Failed to create visitor' });
  }
});
router.put('/visitors/:id', requireRole('CHURCH_ADMIN', 'PASTOR', 'MINISTRY_LEADER', 'SECRETARY'), async (req: AuthRequest, res) => {
  try {
    const existing = await db('visitors').where({ id: req.params.id, tenantId: tid(req) }).first();
    if (!existing) return res.status(404).json({ error: 'Visitor not found' });
    const allowed = ['firstName', 'lastName', 'phone', 'email', 'gender', 'invitedBy', 'serviceAttended', 'howHeard', 'isFirstTime', 'visitCount', 'followUpStatus', 'notes'];
    const updates: any = {};
    for (const k of allowed) if (k in req.body) updates[k] = req.body[k];
    await db('visitors').where({ id: req.params.id, tenantId: tid(req) }).update(updates);
    await logActivity(req, 'update', 'visitors', req.params.id);
    res.json({ success: true });
  } catch (e) {
    res.status(500).json({ error: 'Failed to update visitor' });
  }
});
router.delete('/visitors/:id', requireRole('CHURCH_ADMIN', 'PASTOR'), async (req: AuthRequest, res) => {
  try {
    const deleted = await db('visitors').where({ id: req.params.id, tenantId: tid(req) }).delete();
    if (!deleted) return res.status(404).json({ error: 'Visitor not found' });
    res.json({ success: true });
  } catch (e) {
    res.status(500).json({ error: 'Failed to delete visitor' });
  }
});
router.post('/visitors/:id/convert', requireRole('CHURCH_ADMIN', 'PASTOR'), async (req: AuthRequest, res) => {
  try {
    const v = await db('visitors').where({ id: req.params.id, tenantId: tid(req) }).first();
    if (!v) return res.status(404).json({ error: 'Visitor not found' });
    if (v.convertedMemberId) return res.status(400).json({ error: 'Visitor already converted' });
    const memberId = genId('member');
    let membershipId = '';
    await db.transaction(async trx => {
    membershipId = await allocateMemberId(trx, tid(req)!);
    await trx('members').insert({
      id: memberId,
      tenantId: tid(req),
      membershipId,
      firstName: v.firstName,
      lastName: v.lastName || '',
      email: v.email || null,
      phone: v.phone || null,
      gender: v.gender || null,
      membershipStatus: 'active',
      approvalStatus: 'approved',
      joinDate: new Date(),
      createdAt: new Date(),
    });
    await trx('visitors').where({ id: v.id, tenantId: tid(req) }).update({ followUpStatus: 'converted', convertedMemberId: memberId });
    });
    await logActivity(req, 'convert', 'visitors', v.id, `Converted to member ${membershipId}`);
    res.json({ success: true, memberId, membershipId });
  } catch (e) {
    res.status(500).json({ error: 'Failed to convert visitor' });
  }
});

/* ---- Finance summary ---- */
router.get('/finance/summary', async (req: AuthRequest, res) => {
  try {
    const tenantId = tid(req);
    const donations = await db('donations').where({ tenantId, status: 'completed' });
    const expensesRows = await db('expenses').where({ tenantId });
    const incomeByPurpose: Record<string, number> = {};
    let totalIncome = 0;
    for (const d of donations) {
      totalIncome += Number(d.amount || 0);
      const p = d.purpose || 'General';
      incomeByPurpose[p] = (incomeByPurpose[p] || 0) + Number(d.amount || 0);
    }
    const expensesByCategory: Record<string, number> = {};
    let totalExpenses = 0;
    for (const e of expensesRows) {
      totalExpenses += Number(e.amount || 0);
      const c = e.category || 'General';
      expensesByCategory[c] = (expensesByCategory[c] || 0) + Number(e.amount || 0);
    }
    const pledges = await db('pledges').where({ tenantId });
    const pledgedTotal = pledges.reduce((s: number, p: any) => s + Number(p.amountPledged || 0), 0);
    const pledgePaid = pledges.reduce((s: number, p: any) => s + Number(p.amountPaid || 0), 0);
    res.json({
      totalIncome,
      totalExpenses,
      net: totalIncome - totalExpenses,
      incomeByPurpose: Object.entries(incomeByPurpose).map(([purpose, total]) => ({ purpose, total })),
      expensesByCategory: Object.entries(expensesByCategory).map(([category, total]) => ({ category, total })),
      pledges: { pledgedTotal, pledgePaid, outstanding: pledgedTotal - pledgePaid },
    });
  } catch (e) {
    res.status(500).json({ error: 'Failed to compute finance summary' });
  }
});

/* ---- Users & permissions (church-scoped) ---- */
const CHURCH_ROLES = [
  { role: 'CHURCH_ADMIN', label: 'Church Admin', permissions: ['Full access to all church modules', 'Manage users & roles', 'Manage settings & billing'] },
  { role: 'PASTOR', label: 'Pastor', permissions: ['Members & visitors', 'Finance & giving', 'Events & communication', 'Reports'] },
  { role: 'MINISTRY_LEADER', label: 'Ministry Leader', permissions: ['Assigned ministry members', 'Attendance & events', 'Send communication'] },
  { role: 'GROUP_LEADER', label: 'Group Leader', permissions: ['Assigned group members only', 'Read attendance reports', 'Group follow-up care and meeting schedules'] },
  { role: 'FINANCE', label: 'Finance Officer', permissions: ['Record giving', 'Expenses, budgets & pledges', 'Finance reports'] },
  { role: 'SECRETARY', label: 'Secretary', permissions: ['Members & visitors', 'Mark attendance (QR, roll call, biometric)', 'Events & service calendar'] },
  { role: 'MEMBER', label: 'Member', permissions: ['View own profile', 'Give online', 'View events'] },
];
router.get('/roles', async (_req: AuthRequest, res) => {
  res.json({ data: CHURCH_ROLES });
});

/* ---- Role permission matrix, customisable per church ----
 *
 * Two layers are combined on read:
 *   `role_permissions`        platform-wide defaults, set by the super admin
 *   `church_role_permissions` this church's overrides, keyed (tenantId, role)
 *
 * Because the override table is keyed on the tenant, one church editing
 * "Secretary" is invisible to every other church. A role with no override row
 * reports the platform default and `customised: false`.
 *
 * Platform-level permissions (churches.manage, billing.manage) are stripped on
 * both read and write, so a church admin cannot award their own church control
 * of other tenants or of platform billing.
 *
 * IMPORTANT: these codes currently drive what the UI offers. Route access in
 * this file is still enforced by role name via requireRole(...), so unticking a
 * box here does not by itself revoke an endpoint. Enforcement needs to be moved
 * onto this matrix before it is described to anyone as a security boundary.
 */
router.get('/roles-permissions', requireRole('CHURCH_ADMIN', 'PASTOR'), async (req: AuthRequest, res) => {
  try {
    const defaults = await db('role_permissions').catch(() => [] as any[]);
    const overrides = await db('church_role_permissions')
      .where({ tenantId: tid(req) })
      .catch(() => [] as any[]);
    res.json({
      data: resolveRolePermissions(defaults as any[], overrides as any[]),
      catalog: (PERMISSION_CODES as readonly string[]).filter(
        (c) => !PLATFORM_ONLY_PERMISSIONS.includes(c),
      ),
    });
  } catch {
    res.status(500).json({ error: 'Failed to load role permissions' });
  }
});

/** Save an override for one role, scoped to the calling church. */
router.put('/roles-permissions/:role', requireRole('CHURCH_ADMIN'), async (req: AuthRequest, res) => {
  try {
    const role = String(req.params.role || '').toUpperCase();
    if (!isChurchEditableRole(role)) {
      return res.status(400).json({ error: 'That role cannot be customised by a church.' });
    }
    const codes = sanitizePermissions(req.body?.permissions);
    const tenantId = tid(req);
    const existing = await db('church_role_permissions').where({ tenantId, role }).first();
    if (existing) {
      await db('church_role_permissions')
        .where({ tenantId, role })
        .update({ permissions: serializePermissions(codes), updatedAt: new Date() });
    } else {
      await db('church_role_permissions').insert({
        tenantId,
        role,
        permissions: serializePermissions(codes),
        updatedAt: new Date(),
      });
    }
    return res.json({ success: true, role, permissions: codes });
  } catch {
    return res.status(500).json({ error: 'Failed to save role permissions' });
  }
});

/** Remove this church's override so the role falls back to the platform default. */
router.delete('/roles-permissions/:role', requireRole('CHURCH_ADMIN'), async (req: AuthRequest, res) => {
  try {
    const role = String(req.params.role || '').toUpperCase();
    await db('church_role_permissions').where({ tenantId: tid(req), role }).del();
    return res.json({ success: true, role });
  } catch {
    return res.status(500).json({ error: 'Failed to reset role permissions' });
  }
});
router.get('/users', requireRole('CHURCH_ADMIN', 'PASTOR'), async (req: AuthRequest, res) => {
  try {
    const users = await db('users')
      .where({ tenantId: tid(req) })
      .select('uid', 'email', 'name', 'role', 'status', 'phone', 'lastLogin', 'createdAt')
      .orderBy('createdAt', 'desc');
    res.json({ data: users });
  } catch (e) {
    res.status(500).json({ error: 'Failed to load users' });
  }
});
router.post('/users', requireRole('CHURCH_ADMIN'), async (req: AuthRequest, res) => {
  try {
    const { email, name, role, phone, password } = req.body || {};
    if (!email || !name) return res.status(400).json({ error: 'email and name are required' });
    const exists = await db('users').where({ email }).first();
    if (exists) return res.status(409).json({ error: 'A user with this email already exists' });
    const bcrypt = (await import('bcryptjs')).default;
    const check = validatePortalPassword(password);
    if (!check.ok) return res.status(400).json({ error: check.error });
    const hash = await bcrypt.hash(password, 12);
    const allowedRoles = ['CHURCH_ADMIN', 'PASTOR', 'MINISTRY_LEADER', 'GROUP_LEADER', 'FINANCE', 'SECRETARY', 'MEMBER'];
    const finalRole = allowedRoles.includes(role) ? role : 'MEMBER';
    const uid = genId('user');
    await db('users').insert({
      uid,
      email,
      name,
      phone: phone || null,
      role: finalRole,
      status: 'active',
      tenantId: tid(req),
      password: hash,
      createdAt: new Date(),
    });
    await logActivity(req, 'create', 'users', uid, `Created ${finalRole} ${email}`);
    res.status(201).json({ uid, email, name, role: finalRole, status: 'active' });
  } catch (e) {
    console.error('Create church user error:', e);
    res.status(500).json({ error: 'Failed to create user' });
  }
});
router.put('/users/:uid', requireRole('CHURCH_ADMIN'), async (req: AuthRequest, res) => {
  try {
    const existing = await db('users').where({ uid: req.params.uid, tenantId: tid(req) }).first();
    if (!existing) return res.status(404).json({ error: 'User not found' });
    if (existing.role === 'SUPER_ADMIN') return res.status(403).json({ error: 'Platform administrator accounts cannot be edited by a church.' });
    const allowed = ['name', 'phone', 'role', 'status'];
    const updates: any = {};
    for (const k of allowed) if (k in req.body) updates[k] = req.body[k];
    if ('role' in updates) {
      if (!isChurchRole(updates.role)) return res.status(400).json({ error: 'Choose a supported church role.' });
      updates.role = canonicalRole(updates.role);
    }
    if (!Object.keys(updates).length) return res.status(400).json({ error: 'No account fields were supplied.' });
    await db.transaction(async trx => {
      await trx('users').where({ uid: req.params.uid, tenantId: tid(req) }).update(updates);
      if (updates.role && await trx.schema.hasTable('user_tenant_roles')) await trx('user_tenant_roles').where({ userId: req.params.uid, tenantId: tid(req) }).update({ role: updates.role });
    });
    await logActivity(req, 'update', 'users', req.params.uid);
    res.json({ success: true });
  } catch (e) {
    res.status(500).json({ error: 'Failed to update user' });
  }
});
/**
 * POST /users/:uid/reset-password -- give a staff or leader account a new
 * password. A church administrator may set one explicitly, or leave it blank
 * and receive a generated temporary password to hand over. Admin-set
 * passwords are never emailed automatically, so the administrator remains the
 * one who decides how the credential is delivered.
 */
router.post('/users/:uid/reset-password', requireRole('CHURCH_ADMIN'), async (req: AuthRequest, res) => {
  try {
    const existing = await db('users').where({ uid: req.params.uid, tenantId: tid(req) }).first();
    if (!existing) return res.status(404).json({ error: 'User not found' });
    if (existing.role === 'SUPER_ADMIN') {
      return res.status(403).json({ error: 'Platform administrator passwords can only be reset by a platform administrator.' });
    }

    const supplied = req.body?.password !== undefined ? String(req.body.password) : '';
    const password = supplied || generateTempPassword();
    const check = validatePortalPassword(password);
    if (!check.ok) return res.status(400).json({ error: check.error });

    const bcryptLib = (await import('bcryptjs')).default;
    const hash = await bcryptLib.hash(password, 12);
    await db('users').where({ uid: existing.uid }).update({
      password: hash,
      mustChangePassword: true,
    });
    await logActivity(req, 'PASSWORD_RESET', 'users', existing.uid, `Password reset for ${existing.email || existing.uid}`);

    res.json({
      success: true,
      temporaryPassword: supplied ? undefined : password,
      message: supplied
        ? 'The password was updated. Give it to the account holder privately.'
        : 'A temporary password was generated. Give it to the account holder privately; they will be asked to change it.',
    });
  } catch (e) {
    console.error('Reset user password error:', e);
    res.status(500).json({ error: 'Failed to reset this password' });
  }
});

router.delete('/users/:uid', requireRole('CHURCH_ADMIN'), async (req: AuthRequest, res) => {
  try {
    if (req.params.uid === req.user?.uid) return res.status(400).json({ error: 'You cannot delete your own account' });
    const deleted = await db('users').where({ uid: req.params.uid, tenantId: tid(req) }).delete();
    if (!deleted) return res.status(404).json({ error: 'User not found' });
    await logActivity(req, 'delete', 'users', req.params.uid);
    res.json({ success: true });
  } catch (e) {
    res.status(500).json({ error: 'Failed to delete user' });
  }
});

/* ---- Activity / audit log ---- */
router.get('/activity-log', requireRole('CHURCH_ADMIN', 'PASTOR'), async (req: AuthRequest, res) => {
  try {
    const rows = await db('church_activity_log').where({ tenantId: tid(req) }).orderBy('createdAt', 'desc').limit(300);
    res.json({ data: rows });
  } catch (e) {
    res.status(500).json({ error: 'Failed to load activity log' });
  }
});

/* ------------------------------------------------------------------ */
/* SMS bundles: browse platform packages, check balance, purchase, and */
/* review purchase history. Credits are stored on the tenant record.   */
/* ------------------------------------------------------------------ */

// Active SMS packages offered by the platform (readable by any church user).
router.get('/sms/packages', async (_req: AuthRequest, res) => {
  try {
    const rows = await db('sms_packages')
      .where({ active: true })
      .orderBy('price', 'asc')
      .catch(() => []);
    res.json({ data: rows });
  } catch (e) {
    console.error('GET /sms/packages error:', e);
    res.status(500).json({ error: 'Failed to load SMS packages' });
  }
});

// Current SMS credit balance for the church.
router.get('/sms/balance', async (req: AuthRequest, res) => {
  try {
    const tenant = await db('tenants').where({ id: tid(req) }).first();
    res.json({ credits: Number(tenant?.smsCredits || 0) });
  } catch (e) {
    console.error('GET /sms/balance error:', e);
    res.status(500).json({ error: 'Failed to load SMS balance' });
  }
});

// Purchase history for the church.
router.get('/sms/purchases', async (req: AuthRequest, res) => {
  try {
    const rows = await db('sms_purchases')
      .where({ tenantId: tid(req) })
      .orderBy('createdAt', 'desc')
      .catch(() => []);
    res.json({ data: rows });
  } catch (e) {
    console.error('GET /sms/purchases error:', e);
    res.status(500).json({ error: 'Failed to load SMS purchases' });
  }
});

// Purchase an SMS bundle. If a Paystack `reference` is supplied it is verified
// server-side before credits are granted; otherwise the purchase is recorded
// directly (e.g. manual/offline settlement by an admin). Credits are added to
// the tenant balance atomically and the purchase is logged.
/**
 * Start a Paystack payment for an SMS bundle.
 *
 * This is the missing first half of the SMS purchase flow: it creates the
 * Paystack transaction and returns the authorization URL. The browser sends
 * the user there, and on return the resulting `reference` is submitted to
 * POST /sms/purchase, which verifies it before granting credits.
 */
router.post('/sms/purchase/initialize', requireRole('CHURCH_ADMIN', 'PASTOR'), async (req: AuthRequest, res) => {
  try {
    const tenantId = tid(req);
    const { packageId, email, callbackUrl } = req.body || {};
    if (!packageId) return res.status(400).json({ error: 'packageId is required' });

    const pkg = await db('sms_packages').where({ id: packageId, active: true }).first();
    if (!pkg) return res.status(404).json({ error: 'SMS package not found' });

    const platformGateway = await getPlatformGateway();
    const secretKey = platformGateway.secretKey;
    if (!platformGateway.enabled || !isPaystackConfigured(secretKey)) {
      return res.status(503).json({
        error: 'The platform Paystack account for SMS bundle purchases is not configured.',
      });
    }

    const payerEmail = email || (req as any).dbUser?.email;
    if (!payerEmail) return res.status(400).json({ error: 'A payer email is required by Paystack' });

    const reference = genId('sms');
    const data = await initializeTransaction({
      secretKey,
      email: payerEmail,
      amount: Number(pkg.price || 0),
      reference,
      currency: pkg.currency || platformGateway.currency || 'GHS',
      callback_url: callbackUrl,
      metadata: { tenantId, packageId: pkg.id, credits: Number(pkg.credits || 0), purpose: 'sms_bundle' },
    });

    res.json({
      authorizationUrl: data?.authorization_url,
      reference,
      accessCode: data?.access_code,
      amount: Number(pkg.price || 0),
      credits: Number(pkg.credits || 0),
    });
  } catch (error) {
    console.error('SMS purchase initialize error:', error);
    res.status(502).json({ error: 'Failed to initialize payment with Paystack' });
  }
});

router.post('/sms/purchase', requireRole('CHURCH_ADMIN', 'PASTOR'), async (req: AuthRequest, res) => {
  try {
    const tenantId = tid(req);
    const { packageId, reference } = req.body || {};
    if (!packageId) return res.status(400).json({ error: 'packageId is required' });

    const pkg = await db('sms_packages').where({ id: packageId, active: true }).first();
    if (!pkg) return res.status(404).json({ error: 'SMS package not found' });

    const tenant = await db('tenants').where({ id: tenantId }).first();

    const platformGateway = await getPlatformGateway();
    const paystackReady = platformGateway.enabled && isPaystackConfigured(platformGateway.secretKey);
    const price = Number(pkg.price || 0);

    /*
     * SECURITY: `reference` used to be optional. A POST carrying only a
     * packageId therefore recorded the purchase as 'completed' and credited
     * the church WITHOUT any payment at all -- any church admin or pastor
     * could mint unlimited SMS credits. Payment is now mandatory for any
     * priced package whenever Paystack is configured.
     */
    if (price > 0 && !reference) {
      if (!paystackReady) {
        return res.status(503).json({
          error: 'The platform Paystack account is not configured, so paid SMS bundles cannot be purchased.',
        });
      }
      return res.status(402).json({
        error: 'Payment is required. Start the purchase at /sms/purchase/initialize and submit the returned reference.',
      });
    }

    const status = 'completed';
    if (reference) {
      // Replay guard: a reference may only be redeemed once. Without this, a
      // single real payment could be submitted repeatedly for more credits.
      const alreadyRedeemed = await db('sms_purchases').where({ reference }).first();
      if (alreadyRedeemed) {
        return res.status(409).json({ error: 'This payment reference has already been redeemed.' });
      }

      try {
        const verification: any = await verifyTransaction(reference, platformGateway.secretKey);
        const ok = verifiedPaymentMatches(verification, {
          reference,
          amount: price,
          currency: pkg.currency || platformGateway.currency || 'GHS',
        });
        if (!ok) {
          return res.status(402).json({ error: 'Payment could not be verified for the exact SMS bundle amount.' });
        }
      } catch (verr) {
        console.error('SMS purchase verification error:', verr);
        return res.status(402).json({ error: 'Payment verification failed' });
      }
    }

    const credits = Number(pkg.credits || 0);
    const newBalance = Number(tenant?.smsCredits || 0) + credits;

    // Persist the purchase and update the balance in a single transaction so a
    // failure never leaves credits granted without a purchase record (or vice
    // versa).
    await db.transaction(async (trx) => {
      await trx('sms_purchases').insert({
        packageId: pkg.id,
        packageName: pkg.name,
        credits,
        tenantId,
        tenantName: tenant?.name || null,
        amount: Number(pkg.price || 0),
        currency: pkg.currency || 'GHS',
        status,
        reference: reference || null,
        createdAt: new Date(),
      });
      await trx('tenants').where({ id: tenantId }).update({ smsCredits: newBalance });
    });

    await logActivity(req, 'purchase', 'sms_purchases', pkg.id, `${credits} credits`);

    res.status(201).json({ success: true, credits: newBalance, creditsAdded: credits, status });
  } catch (e) {
    console.error('POST /sms/purchase error:', e);
    res.status(500).json({ error: 'Failed to complete SMS purchase' });
  }
});

/* ------------------------------------------------------------------ */
/* Attendance: QR, manual roll call, biometric devices                */
/* ------------------------------------------------------------------ */

/**
 * Taking attendance is not an admin-only job: the secretary, the pastor on
 * duty and a ministry leader running a group meeting all need it.
 */
const ATTENDANCE_ROLES = ['CHURCH_ADMIN', 'PASTOR', 'SECRETARY', 'MINISTRY_LEADER'];

/** Members who should appear on a roll call. */
function rollCallMembersQuery(tenantId: string, supportedSoftDelete: boolean, event?: any) {
  const query = db('members as m')
    .where({ 'm.tenantId': tenantId })
    // People who died or transferred out should not be listed week after week.
    .where((qb: any) =>
      qb.whereNull('m.membershipStatus').orWhereNotIn('m.membershipStatus', ['deceased', 'transferred']),
    );
  // A ministry/department or group gathering lists only the people in that
  // unit. A church-wide service (no ministryId/groupId) lists everyone.
  if (event?.groupId) {
    query.where('m.groupId', String(event.groupId));
  } else if (event?.ministryId) {
    query.where(function () {
      this.where('m.ministryId', String(event.ministryId)).orWhereExists(
        (db('ministry_members as mm') as any)
          .select(db.raw('1'))
          .where('mm.tenantId', tenantId)
          .where('mm.ministryId', String(event.ministryId))
          .whereColumn('mm.memberId', 'm.id'),
      );
    });
  }
  query
    .select('m.id', 'm.firstName', 'm.lastName', 'm.membershipId', 'm.groupName')
    .orderBy(['m.firstName', 'm.lastName']);
  return excludeDeletedMembers(query, supportedSoftDelete, 'm.');
}

/**
 * Why a code cannot be shown yet, in words a steward can act on.
 */
function qrWindowMessage(
  reason: 'not_started' | 'ended' | 'no_schedule',
  startsAt?: Date,
  endsAt?: Date,
): string {
  if (reason === 'no_schedule') {
    return 'This event has no start time, so attendance cannot be opened. Set its date and time first.';
  }
  if (reason === 'not_started') {
    return `This event has not started yet. The code becomes active at ${startsAt ? startsAt.toLocaleString() : 'the start time'}.`;
  }
  return `This event ended at ${endsAt ? endsAt.toLocaleString() : 'its end time'}, so its code no longer works.`;
}

/** The window, shaped for the display screen. */
function qrWindowPayload(event: any) {
  const window = eventAttendanceWindow(event);
  return {
    startsAt: window ? window.startsAt.toISOString() : null,
    endsAt: window ? window.endsAt.toISOString() : null,
  };
}

/**
 * Issue or rotate an event's QR token.
 *
 * Rotation is the point: the displayed code changes every few minutes so a
 * screenshot forwarded to someone sitting at home stops working. On top of
 * that, a code only exists while the event is actually running.
 */
router.post('/events/:id/qr', requireRole(...ATTENDANCE_ROLES), async (req: AuthRequest, res) => {
  try {
    const tenantId = tid(req);
    const event = await db('events').where({ id: req.params.id, tenantId }).first();
    if (!event) return res.status(404).json({ error: 'Event not found' });

    // Outside the service window there is nothing to issue. Refusing here,
    // rather than only at scan time, keeps a code that cannot work from being
    // printed and handed to a steward.
    const window = checkEventQrWindow(event);
    if (!window.ok) {
      return res.status(409).json({
        error: qrWindowMessage(window.reason, window.startsAt, window.endsAt),
        reason: window.reason,
        active: false,
        ...qrWindowPayload(event),
      });
    }

    const { token, expiresAt } = generateQrToken();
    await db('events')
      .where({ id: event.id, tenantId })
      .update({ qrToken: token, qrTokenExpiresAt: expiresAt });

    res.json({
      eventId: event.id,
      eventTitle: event.title,
      payload: buildQrPayload(event.id, token),
      expiresAt,
      ttlMinutes: QR_TOKEN_TTL_MINUTES,
      active: true,
      ...qrWindowPayload(event),
    });
  } catch (error) {
    console.error('POST /events/:id/qr error:', error);
    res.status(500).json({ error: 'Failed to issue an attendance QR code' });
  }
});

/**
 * Fetch the current QR token, issuing a fresh one when it is missing or has
 * expired, so the display screen can simply poll this endpoint.
 */
router.get('/events/:id/qr', requireRole(...ATTENDANCE_ROLES), async (req: AuthRequest, res) => {
  try {
    const tenantId = tid(req);
    const event = await db('events').where({ id: req.params.id, tenantId }).first();
    if (!event) return res.status(404).json({ error: 'Event not found' });

    // The display screen polls this endpoint, so it is told plainly whether
    // the window is open instead of being handed a code that cannot be used.
    const window = checkEventQrWindow(event);
    if (!window.ok) {
      return res.json({
        eventId: event.id,
        eventTitle: event.title,
        active: false,
        reason: window.reason,
        message: qrWindowMessage(window.reason, window.startsAt, window.endsAt),
        ttlMinutes: QR_TOKEN_TTL_MINUTES,
        ...qrWindowPayload(event),
      });
    }

    let token = event.qrToken;
    let expiresAt = event.qrTokenExpiresAt;

    if (!checkQrToken(event, token || '').ok) {
      const issued = generateQrToken();
      token = issued.token;
      expiresAt = issued.expiresAt;
      await db('events')
        .where({ id: event.id, tenantId })
        .update({ qrToken: token, qrTokenExpiresAt: expiresAt });
    }

    res.json({
      eventId: event.id,
      eventTitle: event.title,
      payload: buildQrPayload(event.id, token),
      expiresAt,
      ttlMinutes: QR_TOKEN_TTL_MINUTES,
      active: true,
      ...qrWindowPayload(event),
    });
  } catch (error) {
    console.error('GET /events/:id/qr error:', error);
    res.status(500).json({ error: 'Failed to load the attendance QR code' });
  }
});

/**
 * Roll call for an event: every member, with whoever has already been marked.
 */
router.get('/events/:id/rollcall', requireRole(...ATTENDANCE_ROLES), async (req: AuthRequest, res) => {
  try {
    const tenantId = tid(req);
    const event = await db('events').where({ id: req.params.id, tenantId }).first();
    if (!event) return res.status(404).json({ error: 'Event not found' });

    const photoFlag = await memberHasPhotoSelect(db, 'm.');
    const memberQuery = rollCallMembersQuery(tenantId, await memberSupportsSoftDelete(db), event);
    if (photoFlag) memberQuery.select(photoFlag.expression);

    const [members, rows] = await Promise.all([
      memberQuery,
      db('event_attendance').where({ tenantId, eventId: event.id }),
    ]);

    const membersById = new Map<string, any>((members as any[]).map((m) => [m.id, m]));

    // The panel shows one name per row, so the register is joined up here
    // rather than leaving the client to guess at first/last name ordering.
    // Without this the sheet rendered a column of blank names.
    const entries = buildRollCall(members as any[], rows as any[]).map((e) => ({
      ...e,
      name:
        [e.firstName, e.lastName].filter(Boolean).join(' ').trim()
        || e.membershipId
        || 'Unnamed member',
      // Roll call is usually taken group by group, so the group travels with
      // the row and can be used to filter the sheet.
      groupName: (membersById.get(e.memberId) || {}).groupName || null,
    }));
    res.json({
      event: { id: event.id, title: event.title, startTime: event.startTime },
      // `entries` is what the roll call panel reads. `data` is kept for the
      // generic unwrap helper used elsewhere in the client.
      entries,
      data: entries,
      summary: summarizeRollCall(entries),
    });
  } catch (error) {
    console.error('GET /events/:id/rollcall error:', error);
    res.status(500).json({ error: 'Failed to load the roll call' });
  }
});

/**
 * Record a manual roll call.
 *
 * Accepts a batch so the secretary can tick a whole list and save once. Marks
 * are upserted, meaning a correction overwrites the earlier mark instead of
 * adding a second conflicting row.
 */
router.post('/events/:id/rollcall', requireRole(...ATTENDANCE_ROLES), async (req: AuthRequest, res) => {
  try {
    const tenantId = tid(req);
    const event = await db('events').where({ id: req.params.id, tenantId }).first();
    if (!event) return res.status(404).json({ error: 'Event not found' });

    const entries = Array.isArray(req.body?.entries) ? req.body.entries : null;
    if (!entries || entries.length === 0) {
      return res.status(400).json({ error: 'entries must be a non-empty array' });
    }
    if (entries.length > 5000) {
      return res.status(413).json({ error: 'Too many entries in one request' });
    }

    // Only accept ids that belong to this church, so a crafted request cannot
    // write attendance rows against another tenant's members.
    const softDelete = await memberSupportsSoftDelete(db);
    const validIds = new Set(
      (await excludeDeletedMembers(db('members').where({ tenantId }).select('id'), softDelete)).map((m: any) => String(m.id)),
    );

    const markedBy = req.user?.uid || null;
    const now = new Date();
    let updated = 0;
    let inserted = 0;
    const skipped: string[] = [];

    await db.transaction(async (trx) => {
      for (const entry of entries) {
        const memberId = String(entry?.memberId || '');
        if (!memberId || !validIds.has(memberId)) {
          if (memberId) skipped.push(memberId);
          continue;
        }

        const present = normalizePresent(entry?.present);
        const existing = await trx('event_attendance')
          .where({ tenantId, eventId: event.id, memberId })
          .first();

        const values = {
          present,
          method: 'manual',
          status: present ? 'checked_in' : 'absent',
          checkedInBy: markedBy,
          checkInAt: present ? now : null,
        };

        if (existing) {
          await trx('event_attendance').where({ id: existing.id }).update(values);
          updated += 1;
        } else {
          await trx('event_attendance').insert({
            tenantId,
            eventId: event.id,
            memberId,
            createdAt: now,
            ...values,
          });
          inserted += 1;
        }
      }
    });

    const [members, rows] = await Promise.all([
      rollCallMembersQuery(tenantId, softDelete, event),
      db('event_attendance').where({ tenantId, eventId: event.id }),
    ]);
    const merged = buildRollCall(members as any[], rows as any[]);

    res.json({
      success: true,
      inserted,
      updated,
      skipped,
      summary: summarizeRollCall(merged),
    });
  } catch (error) {
    console.error('POST /events/:id/rollcall error:', error);
    res.status(500).json({ error: 'Failed to save the roll call' });
  }
});

/* ---- Biometric devices (ZKTeco) ---- */

/** Registered devices. The stored key hash is never returned. */
router.get('/biometric/devices', requireRole('CHURCH_ADMIN', 'PASTOR'), async (req: AuthRequest, res) => {
  try {
    const devices = await db('biometric_devices')
      .where({ tenantId: tid(req) })
      .select('id', 'name', 'serialNumber', 'location', 'active', 'lastSeenAt', 'createdAt')
      .orderBy('createdAt', 'desc');
    res.json({ data: devices });
  } catch (error) {
    console.error('GET /biometric/devices error:', error);
    res.status(500).json({ error: 'Failed to load biometric devices' });
  }
});

/**
 * Register a device and return its API key.
 *
 * The key is shown exactly once and only its hash is stored, so a leaked
 * database does not hand over the ability to post fake attendance.
 */
router.post('/biometric/devices', requireRole('CHURCH_ADMIN'), async (req: AuthRequest, res) => {
  try {
    const tenantId = tid(req);
    const { name, serialNumber, location } = req.body || {};
    if (!name) return res.status(400).json({ error: 'name is required' });

    const { apiKey, apiKeyHash } = generateDeviceApiKey();
    const id = genId('dev');
    await db('biometric_devices').insert({
      id,
      tenantId,
      name: String(name).trim(),
      serialNumber: serialNumber ? String(serialNumber).trim() : null,
      location: location ? String(location).trim() : null,
      apiKeyHash,
      active: true,
      createdAt: new Date(),
    });

    res.status(201).json({
      id,
      name,
      serialNumber: serialNumber || null,
      location: location || null,
      apiKey,
      notice: 'Copy this key into the device now. It cannot be shown again.',
    });
  } catch (error) {
    console.error('POST /biometric/devices error:', error);
    res.status(500).json({ error: 'Failed to register the device' });
  }
});

/** Rotate a device key, for when a device is lost or replaced. */
router.post('/biometric/devices/:id/rotate-key', requireRole('CHURCH_ADMIN'), async (req: AuthRequest, res) => {
  try {
    const tenantId = tid(req);
    const device = await db('biometric_devices').where({ id: req.params.id, tenantId }).first();
    if (!device) return res.status(404).json({ error: 'Device not found' });

    const { apiKey, apiKeyHash } = generateDeviceApiKey();
    await db('biometric_devices').where({ id: device.id, tenantId }).update({ apiKeyHash });
    res.json({
      id: device.id,
      apiKey,
      notice: 'The previous key stopped working immediately.',
    });
  } catch (error) {
    console.error('POST /biometric/devices/:id/rotate-key error:', error);
    res.status(500).json({ error: 'Failed to rotate the device key' });
  }
});

router.put('/biometric/devices/:id', requireRole('CHURCH_ADMIN'), async (req: AuthRequest, res) => {
  try {
    const tenantId = tid(req);
    const { name, serialNumber, location, active } = req.body || {};
    const patch: any = {};
    if (name !== undefined) patch.name = String(name).trim();
    if (serialNumber !== undefined) patch.serialNumber = serialNumber ? String(serialNumber).trim() : null;
    if (location !== undefined) patch.location = location ? String(location).trim() : null;
    if (active !== undefined) patch.active = normalizePresent(active);

    const updated = await db('biometric_devices').where({ id: req.params.id, tenantId }).update(patch);
    if (!updated) return res.status(404).json({ error: 'Device not found' });
    res.json({ success: true });
  } catch (error) {
    console.error('PUT /biometric/devices/:id error:', error);
    res.status(500).json({ error: 'Failed to update the device' });
  }
});

router.delete('/biometric/devices/:id', requireRole('CHURCH_ADMIN'), async (req: AuthRequest, res) => {
  try {
    const deleted = await db('biometric_devices')
      .where({ id: req.params.id, tenantId: tid(req) })
      .delete();
    if (!deleted) return res.status(404).json({ error: 'Device not found' });
    res.json({ success: true });
  } catch (error) {
    console.error('DELETE /biometric/devices/:id error:', error);
    res.status(500).json({ error: 'Failed to remove the device' });
  }
});

/**
 * Recent device punches, newest first.
 *
 * `?status=unmatched` lists fingerprints the system could not tie to a member,
 * which is how an operator finds enrolments that were never linked.
 */
router.get('/biometric/punches', requireRole('CHURCH_ADMIN', 'PASTOR', 'SECRETARY'), async (req: AuthRequest, res) => {
  try {
    const tenantId = tid(req);
    const limit = Math.min(Number(req.query.limit) || 100, 500);
    let q = db('biometric_punches').where({ tenantId });
    if (req.query.status) q = q.where({ status: String(req.query.status) });
    const rows = await q.orderBy('punchedAt', 'desc').limit(limit);
    res.json({ data: rows, total: rows.length });
  } catch (error) {
    console.error('GET /biometric/punches error:', error);
    res.status(500).json({ error: 'Failed to load device punches' });
  }
});

/** Link a member to a fingerprint id enrolled on the device. */
router.post('/members/:id/biometric', requireRole('CHURCH_ADMIN', 'PASTOR', 'SECRETARY'), async (req: AuthRequest, res) => {
  try {
    const tenantId = tid(req);
    const { biometricId } = req.body || {};
    const value = biometricId === null || biometricId === '' ? null : String(biometricId).trim();

    // The same finger cannot belong to two members, or attendance would be
    // credited to whichever row happened to be found first.
    if (value) {
      const clash = await db('members')
        .where({ tenantId, biometricId: value })
        .whereNot({ id: req.params.id })
        .first();
      if (clash) {
        return res.status(409).json({
          error: `That biometric id is already assigned to ${clash.firstName || ''} ${clash.lastName || ''}`.trim(),
        });
      }
    }

    const updated = await db('members')
      .where({ id: req.params.id, tenantId })
      .update({ biometricId: value });
    if (!updated) return res.status(404).json({ error: 'Member not found' });
    res.json({ success: true, biometricId: value });
  } catch (error) {
    console.error('POST /members/:id/biometric error:', error);
    res.status(500).json({ error: 'Failed to link the biometric id' });
  }
});


/* ================================================================== */
/* Church-defined finance purposes (feature: user-added purposes)      */
/* ================================================================== */

/**
 * Purposes used to be a hard-coded list in the finance screen, so a church
 * could not record a gift for anything the developers had not thought of.
 * They are now rows a church owns, and the finance form lets a user type a new
 * one while recording money.
 */
const DEFAULT_FINANCE_PURPOSES = [
  'Tithe',
  'Offering',
  'Welfare',
  'Donation',
  'Building Fund',
  'Missions',
];

registerCrud('/finance-purposes', 'finance_purposes', {
  idPrefix: 'fpp',
  fields: ['name', 'category', 'description', 'active'],
  filterFields: ['category', 'active'],
  orderBy: 'name',
  writeRoles: ['CHURCH_ADMIN', 'PASTOR', 'FINANCE'],
  validate: (body) => {
    const name = String(body?.name || '').trim();
    if (!name) return 'A purpose name is required.';
    if (name.length > 60) return 'A purpose name cannot be longer than 60 characters.';
    return null;
  },
});

/**
 * The list the finance form shows: the church's own purposes, plus the common
 * defaults for a church that has not defined any yet. Duplicates are removed
 * case-insensitively so "Tithe" and "tithe" never appear twice.
 */
router.get('/finance-purposes/options', async (req: AuthRequest, res) => {
  try {
    const category = req.query.category ? String(req.query.category) : null;
    let q = db('finance_purposes').where({ tenantId: tid(req) });
    if (category) q = q.where((b) => b.where('category', category).orWhereNull('category'));
    const rows = await q.orderBy('name', 'asc').catch(() => [] as any[]);
    const custom = rows.filter((r: any) => r.active !== false).map((r: any) => String(r.name));
    const seen = new Set<string>();
    const options: string[] = [];
    for (const name of [...custom, ...DEFAULT_FINANCE_PURPOSES]) {
      const key = name.trim().toLowerCase();
      if (!key || seen.has(key)) continue;
      seen.add(key);
      options.push(name.trim());
    }
    res.json({ data: options, custom });
  } catch (e) {
    console.error('GET /finance-purposes/options error:', e);
    res.json({ data: DEFAULT_FINANCE_PURPOSES, custom: [] });
  }
});

/**
 * Records a purpose typed straight into the giving/pledge form so it is
 * offered next time. Idempotent: re-saving an existing name is a no-op.
 */
router.post('/finance-purposes/remember', requireRole('CHURCH_ADMIN', 'PASTOR', 'MINISTRY_LEADER', 'FINANCE'), async (req: AuthRequest, res) => {
  try {
    const name = String(req.body?.name || '').trim();
    const category = String(req.body?.category || 'giving');
    if (!name) return res.status(400).json({ error: 'A purpose name is required.' });
    if (name.length > 60) return res.status(400).json({ error: 'A purpose name cannot be longer than 60 characters.' });
    if (DEFAULT_FINANCE_PURPOSES.some((p) => p.toLowerCase() === name.toLowerCase())) {
      return res.json({ success: true, existing: true });
    }
    const existing = await db('finance_purposes')
      .where({ tenantId: tid(req) })
      .whereRaw('LOWER(name) = ?', [name.toLowerCase()])
      .first();
    if (existing) return res.json({ success: true, existing: true });
    const row = {
      id: genId('fpp'),
      tenantId: tid(req),
      name,
      category,
      active: true,
      createdBy: req.user?.uid || null,
      createdAt: new Date(),
    };
    await db('finance_purposes').insert(row);
    res.status(201).json({ success: true, data: row });
  } catch (e) {
    console.error('POST /finance-purposes/remember error:', e);
    res.status(500).json({ error: 'Failed to save that purpose' });
  }
});

/* ================================================================== */
/* Inventory categories typed by the church                            */
/* ================================================================== */

const DEFAULT_INVENTORY_CATEGORIES = [
  'Equipment',
  'Instruments',
  'Furniture',
  'Electronics',
  'Vehicles',
];

router.get('/inventory-categories', async (req: AuthRequest, res) => {
  try {
    // Categories come from two places: ones deliberately saved, and ones
    // already in use on existing items, so nothing a church typed is lost.
    const [saved, used] = await Promise.all([
      db('inventory_categories').where({ tenantId: tid(req) }).orderBy('name').catch(() => [] as any[]),
      db('inventory').where({ tenantId: tid(req) }).distinct('category').catch(() => [] as any[]),
    ]);
    const seen = new Set<string>();
    const options: string[] = [];
    const push = (value: unknown) => {
      const name = String(value || '').trim();
      const key = name.toLowerCase();
      if (!name || seen.has(key)) return;
      seen.add(key);
      options.push(name);
    };
    saved.forEach((r: any) => push(r.name));
    used.forEach((r: any) => push(r.category));
    DEFAULT_INVENTORY_CATEGORIES.forEach(push);
    res.json({ data: options });
  } catch (e) {
    console.error('GET /inventory-categories error:', e);
    res.json({ data: DEFAULT_INVENTORY_CATEGORIES });
  }
});

router.post('/inventory-categories', requireRole('CHURCH_ADMIN', 'PASTOR', 'MINISTRY_LEADER'), async (req: AuthRequest, res) => {
  try {
    const name = String(req.body?.name || '').trim();
    if (!name) return res.status(400).json({ error: 'A category name is required.' });
    if (name.length > 60) return res.status(400).json({ error: 'A category name cannot be longer than 60 characters.' });
    const existing = await db('inventory_categories')
      .where({ tenantId: tid(req) })
      .whereRaw('LOWER(name) = ?', [name.toLowerCase()])
      .first();
    if (existing) return res.json({ success: true, existing: true });
    await db('inventory_categories').insert({
      id: genId('invcat'),
      tenantId: tid(req),
      name,
      createdAt: new Date(),
    });
    res.status(201).json({ success: true, name });
  } catch (e) {
    console.error('POST /inventory-categories error:', e);
    res.status(500).json({ error: 'Failed to save that category' });
  }
});

/* ================================================================== */
/* Member engagement: active / inactive / backslider                   */
/* ================================================================== */

/** Church-tunable thresholds, stored in the church's 'engagement' settings. */
async function engagementThresholds(tenantId: string) {
  const saved = await getTenantSettings(tenantId, 'engagement');
  return resolveThresholds(saved);
}

/**
 * Loads every member with their attendance facts and classifies them.
 *
 * Attendance is aggregated in SQL (two grouped queries, not one per member) so
 * this stays a couple of queries regardless of church size.
 */
async function computeEngagement(tenantId: string) {
  const thresholds = await engagementThresholds(tenantId);
  const now = new Date();
  const windowStart = new Date(now.getTime() - thresholds.windowDays * 86400000);

  const cols = await memberColumns();
  const photoFlag = await memberHasPhotoSelect(db);
  let engagementQuery = excludeDeletedMembers(db('members').where({ tenantId }).select(cols), await memberSupportsSoftDelete(db));
  if (photoFlag) engagementQuery = engagementQuery.select(photoFlag.expression);
  const members = await engagementQuery;

  const [totals, windowed] = await Promise.all([
    db('event_attendance')
      .where({ tenantId })
      .whereNotNull('memberId')
      .select('memberId')
      .max('checkInAt as lastAt')
      .count('id as total')
      .groupBy('memberId'),
    db('event_attendance')
      .where({ tenantId })
      .whereNotNull('memberId')
      .where('checkInAt', '>=', windowStart)
      .select('memberId')
      .count('id as recent')
      .groupBy('memberId'),
  ]);

  const lastByMember = new Map<string, { lastAt: any; total: number }>();
  totals.forEach((r: any) => lastByMember.set(String(r.memberId), { lastAt: r.lastAt, total: Number(r.total || 0) }));
  const recentByMember = new Map<string, number>();
  windowed.forEach((r: any) => recentByMember.set(String(r.memberId), Number(r.recent || 0)));

  const results = members.map((m: any) => {
    const agg = lastByMember.get(String(m.id));
    const classified = classifyMember(
      {
        lastAttendedAt: agg?.lastAt || null,
        attendancesInWindow: recentByMember.get(String(m.id)) || 0,
        joinDate: m.joinDate || m.createdAt || null,
      },
      thresholds,
      now,
    );
    // An admin can pin a label (e.g. a member away on a long trip), and the
    // automatic result must not silently override that decision.
    const locked = Boolean(m.engagementLocked);
    return {
      id: m.id,
      firstName: m.firstName,
      lastName: m.lastName,
      name: `${m.firstName || ''} ${m.lastName || ''}`.trim(),
      email: m.email,
      phone: m.phone,
      membershipStatus: m.membershipStatus,
      hasPhoto: Boolean(m.hasPhoto),
      engagementStatus: locked ? m.engagementStatus || classified.status : classified.status,
      engagementLocked: locked,
      computedStatus: classified.status,
      reason: locked ? m.engagementReason || classified.reason : classified.reason,
      lastAttendanceAt: agg?.lastAt || null,
      daysSinceLastAttendance: classified.daysSinceLastAttendance,
      attendancesInWindow: classified.attendancesInWindow,
      totalAttendances: agg?.total || 0,
    };
  });

  return { thresholds, results };
}

/** Engagement breakdown for the whole church. */
router.get('/members/engagement', requireRole('CHURCH_ADMIN', 'PASTOR', 'MINISTRY_LEADER', 'SECRETARY'), async (req: AuthRequest, res) => {
  try {
    const { thresholds, results } = await computeEngagement(tid(req));
    const status = req.query.status ? String(req.query.status) : 'all';
    const filtered = status === 'all' ? results : results.filter((r) => r.engagementStatus === status);
    const summary = results.reduce(
      (acc: Record<string, number>, r) => {
        acc[r.engagementStatus] = (acc[r.engagementStatus] || 0) + 1;
        return acc;
      },
      { active: 0, inactive: 0, backslider: 0, new: 0 },
    );
    res.json({ data: filtered, summary, thresholds, total: results.length });
  } catch (e) {
    console.error('GET /members/engagement error:', e);
    res.status(500).json({ error: 'Failed to work out member engagement' });
  }
});

/** Writes the computed labels onto the member records. */
router.post('/members/engagement/recalculate', requireRole('CHURCH_ADMIN', 'PASTOR'), async (req: AuthRequest, res) => {
  try {
    const tenantId = tid(req);
    const { results } = await computeEngagement(tenantId);
    const now = new Date();
    let updated = 0;
    // Chunked so a large church does not build one enormous transaction.
    for (const r of results) {
      if (r.engagementLocked) continue;
      await db('members').where({ id: r.id, tenantId }).update({
        engagementStatus: r.computedStatus,
        engagementReason: r.reason,
        engagementUpdatedAt: now,
        lastAttendanceAt: r.lastAttendanceAt || null,
        attendanceCount: r.totalAttendances,
      });
      updated += 1;

      // Backsliding and restoration are both changes of standing, and both are
      // recorded here as they are noticed. Only the crossing is recorded, never
      // the fact of still being in a state, so running the recalculation twice
      // cannot count anyone twice.
      //
      // Restoration is deliberately the transition backslider -> active, not the
      // state of being active: counting everyone who is active now would report
      // most of the church as rehabilitated every period.
      if (r.computedStatus !== r.engagementStatus
        && (r.computedStatus === 'backslider'
          || (r.computedStatus === 'active' && r.engagementStatus === 'backslider'))) {
        const member = await db('members').where({ id: r.id, tenantId }).first();
        await recordStatusChange(
          tenantId!,
          member,
          'engagement',
          r.engagementStatus || null,
          r.computedStatus,
          req.user?.uid,
          now,
        );
      }
    }
    await logActivity(req, 'recalculate', 'member_engagement', undefined, `${updated} member(s)`);
    res.json({ success: true, updated });
  } catch (e) {
    console.error('POST /members/engagement/recalculate error:', e);
    res.status(500).json({ error: 'Failed to update member engagement' });
  }
});

/** Manual override: an admin describes a member directly. */
router.put('/members/:id/engagement', requireRole('CHURCH_ADMIN', 'PASTOR'), async (req: AuthRequest, res) => {
  try {
    const allowed = ['active', 'inactive', 'backslider', 'new'];
    const status = String(req.body?.engagementStatus || '').toLowerCase();
    if (!allowed.includes(status)) {
      return res.status(400).json({ error: `Status must be one of: ${allowed.join(', ')}.` });
    }
    const updated = await excludeDeletedMembers(db('members')
      .where({ id: req.params.id, tenantId: tid(req) }), await memberSupportsSoftDelete(db))
      .update({
        engagementStatus: status,
        engagementReason: req.body?.reason ? String(req.body.reason).slice(0, 250) : 'Set manually by a church administrator.',
        // Locking by default is the point of a manual override: the next
        // recalculation must not undo the admin's decision.
        engagementLocked: req.body?.lock === false ? false : true,
        engagementUpdatedAt: new Date(),
      });
    if (!updated) return res.status(404).json({ error: 'Member not found' });
    await logActivity(req, 'update', 'member_engagement', req.params.id, status);
    res.json({ success: true, engagementStatus: status });
  } catch (e) {
    console.error('PUT /members/:id/engagement error:', e);
    res.status(500).json({ error: 'Failed to update that member' });
  }
});

/* ================================================================== */
/* Absence follow-up questionnaires                                    */
/* ================================================================== */

/** Public base URL used to build the questionnaire link. */
function publicBaseUrl(req: AuthRequest): string {
  const configured = process.env.APP_URL || process.env.PUBLIC_URL;
  if (configured) return String(configured).replace(/\/+$/, '');
  const proto = (req.headers['x-forwarded-proto'] as string) || (req as any).protocol || 'https';
  return `${proto}://${req.headers.host}`;
}

/** Long random token: this link is the only credential the member needs. */
const surveyToken = () =>
  `${Math.random().toString(36).slice(2)}${Date.now().toString(36)}${Math.random().toString(36).slice(2)}`;

/** Follow-ups already sent, newest first. */
router.get('/absence/surveys', requireRole('CHURCH_ADMIN', 'PASTOR', 'MINISTRY_LEADER', 'SECRETARY'), async (req: AuthRequest, res) => {
  try {
    const status = req.query.status ? String(req.query.status) : 'all';
    let q = db('absence_surveys').where({ tenantId: tid(req) });
    if (status !== 'all') q = q.where('status', status);
    const rows = await q.orderBy('createdAt', 'desc').limit(500);
    const memberIds = [...new Set((rows as any[]).map((r: any) => r.memberId).filter(Boolean).map(String))];
    let hasPhotoById = new Map<string, boolean>();
    if (memberIds.length) {
      const photoFlag = await memberHasPhotoSelect(db);
      if (photoFlag) {
        const people = await db('members').where({ tenantId: tid(req) }).whereIn('id', memberIds).select('id', photoFlag.expression);
        hasPhotoById = new Map((people as any[]).map((p: any) => [String(p.id), Boolean(p.hasPhoto)]));
      }
    }
    const enriched = (rows as any[]).map((r: any) => ({ ...r, hasPhoto: r.memberId ? Boolean(hasPhotoById.get(String(r.memberId))) : false }));
    const summary = {
      sent: enriched.length,
      responded: enriched.filter((r: any) => r.status === 'responded').length,
      awaiting: enriched.filter((r: any) => r.status !== 'responded').length,
    };
    res.json({ data: enriched, summary });
  } catch (e) {
    console.error('GET /absence/surveys error:', e);
    res.status(500).json({ error: 'Failed to load absence follow-ups' });
  }
});

/**
 * Sends the absence questionnaire.
 *
 * Two ways to choose who gets it:
 *  - `eventId`   : everyone who was not checked in at that service
 *  - otherwise   : members classified inactive or backslider by attendance
 *
 * Each recipient gets an SMS and an email carrying a unique link. Send
 * failures are recorded per-recipient rather than aborting the whole batch, so
 * one bad phone number cannot stop the rest.
 */
router.post('/absence/surveys/send', requireRole('CHURCH_ADMIN', 'PASTOR', 'SECRETARY'), async (req: AuthRequest, res) => {
  try {
    const tenantId = tid(req);
    const { eventId, memberIds } = req.body || {};

    const cols = await memberColumns();
    let targets: any[] = [];
    let event: any = null;

    const softDelete = await memberSupportsSoftDelete(db);
    if (Array.isArray(memberIds) && memberIds.length > 0) {
      targets = await excludeDeletedMembers(db('members').where({ tenantId }).whereIn('id', memberIds.map(String)).select(cols), softDelete);
    } else if (eventId) {
      event = await db('events').where({ id: String(eventId), tenantId }).first();
      if (!event) return res.status(404).json({ error: 'Event not found' });
      const present = await db('event_attendance')
        .where({ tenantId, eventId: event.id })
        .whereNotNull('memberId')
        .pluck('memberId');
      const q = excludeDeletedMembers(db('members').where({ tenantId }).select(cols), softDelete);
      if (present.length > 0) q.whereNotIn('id', present.map(String));
      targets = await q;
    } else {
      const { results } = await computeEngagement(tenantId);
      const absentees = results.filter((r) => shouldFollowUp({
        status: r.engagementStatus as any,
        daysSinceLastAttendance: r.daysSinceLastAttendance,
        attendancesInWindow: r.attendancesInWindow,
        reason: r.reason,
      }));
      if (absentees.length === 0) {
        return res.json({ success: true, sent: 0, skipped: 0, message: 'No members are currently absent enough to follow up.' });
      }
      targets = await db('members').where({ tenantId }).whereIn('id', absentees.map((a) => a.id)).select(cols);
    }

    if (targets.length === 0) {
      return res.json({ success: true, sent: 0, skipped: 0, message: 'Nobody matched, so no messages were sent.' });
    }
    if (targets.length > 1000) {
      return res.status(413).json({ error: 'Too many recipients for one batch. Narrow the selection and try again.' });
    }

    const tenant = await db('tenants').where({ id: tenantId }).first();
    const churchName = tenant?.name || 'your church';
    const smsConfig = await getPlatformSettings('sms');
    const emailConfig = await getEmailConfig();
    const base = publicBaseUrl(req);
    const expiresAt = new Date(Date.now() + 30 * 86400000);

    let sent = 0;
    let skipped = 0;
    const details: any[] = [];

    for (const m of targets) {
      const phone = m.phone ? String(m.phone).trim() : '';
      const email = m.email ? String(m.email).trim() : '';
      if (!phone && !email) {
        skipped += 1;
        details.push({ memberId: m.id, skipped: 'No phone number or email address on file.' });
        continue;
      }

      const token = surveyToken();
      const link = `${base}/absence-survey/${token}`;
      const name = `${m.firstName || ''} ${m.lastName || ''}`.trim() || 'Beloved';
      const message =
        `Hello ${m.firstName || name}, we missed you at ${churchName}` +
        `${event?.title ? ` (${event.title})` : ''}. Please tell us why in one minute: ${link}`;

      let smsStatus = 'not_sent';
      if (phone) {
        const smsResult = await sendSMS(phone, message, {
          apiKey: smsConfig.apiKey,
          senderId: smsConfig.senderId,
        });
        smsStatus = smsResult?.success ? 'sent' : 'failed';
      }

      let emailStatus = 'not_sent';
      if (email) {
        const emailResult = await sendEmail({
          to: email,
          subject: `We missed you at ${churchName}`,
          html: emailTemplate({
            title: `We missed you, ${m.firstName || name}`,
            body:
              `<p>We noticed you were not with us${event?.title ? ` at <b>${event.title}</b>` : ' recently'} and we want to check in on you.</p>` +
              '<p>Would you take a moment to tell us the reason? It goes straight to the pastoral team, and it helps us know how to support you.</p>',
            ctaLabel: 'Tell us why',
            ctaUrl: link,
            footer: `Sent by ${churchName}.`,
          }),
          config: emailConfig,
        });
        emailStatus = emailResult.success ? 'sent' : 'failed';
      }

      await db('absence_surveys').insert({
        id: genId('abs'),
        tenantId,
        memberId: m.id,
        memberName: name,
        eventId: event?.id || null,
        eventName: event?.title || null,
        token,
        status: 'sent',
        smsStatus,
        emailStatus,
        phone: phone || null,
        email: email || null,
        sentAt: new Date(),
        expiresAt,
        createdBy: req.user?.uid || null,
        createdAt: new Date(),
      });

      // Log to the communications trail the church already reviews.
      try {
        await db('communications_log').insert({
          tenantId,
          channel: phone ? 'sms' : 'email',
          recipient: phone || email,
          subject: 'Absence follow-up',
          message,
          status: smsStatus === 'sent' || emailStatus === 'sent' ? 'sent' : 'failed',
          sentBy: req.user?.uid || null,
          createdAt: new Date(),
        });
      } catch { /* non-fatal */ }

      if (smsStatus === 'sent' || emailStatus === 'sent') sent += 1;
      else skipped += 1;
      details.push({ memberId: m.id, name, smsStatus, emailStatus });
    }

    await logActivity(req, 'send', 'absence_surveys', event?.id, `${sent} follow-up(s)`);
    res.status(201).json({ success: true, sent, skipped, total: targets.length, details });
  } catch (e) {
    console.error('POST /absence/surveys/send error:', e);
    res.status(500).json({ error: 'Failed to send the absence follow-up' });
  }
});


/* ------------------------------------------------------------------ */
/* Portal shape for this church's denomination                        */
/* ------------------------------------------------------------------ */

/**
 * Tells the church admin portal which areas to show and what to call them,
 * based on the denomination the superadmin chose at registration.
 *
 * Also reports which optional sections the member registration form should
 * include, which is how Pentecostal & Charismatic churches get ministries,
 * education, family and medical details on their member form.
 *
 * Every denomination still reaches every area of the portal. When a tradition's
 * layout is described, only src/lib/denominations.ts changes and this endpoint
 * starts reporting the narrower list automatically.
 */
router.get('/portal-profile', async (req: AuthRequest, res) => {
  try {
    const tenant = await db('tenants').where({ id: tid(req) }).first();
    const profile = getPortalProfile(tenant?.denomination);
    res.json({
      denomination: profile.denomination,
      denominationLabel: profile.label,
      features: profile.features,
      terminology: profile.terminology,
      // Extra sections the member registration form should include for this
      // tradition, e.g. ministries, education, family and medical details.
      memberSections: profile.memberSections,
    });
  } catch (e) {
    console.error('GET /portal-profile error:', e);
    // A failure here must not blank the sidebar, so fall back to the full
    // portal rather than returning an error the layout would have to handle.
    const profile = getPortalProfile(undefined);
    res.json({
      denomination: profile.denomination,
      denominationLabel: profile.label,
      features: profile.features,
      terminology: profile.terminology,
      // Extra sections the member registration form should include for this
      // tradition, e.g. ministries, education, family and medical details.
      memberSections: profile.memberSections,
    });
  }
});

/* ------------------------------------------------------------------ */
/* Meeting minutes                                                      */
/* ------------------------------------------------------------------ */

/**
 * Minutes are written by the people who run meetings: the secretary, group
 * leaders and ministry leaders, as well as administrators and pastors. A
 * leader may only file minutes for a unit they actually lead; a secretary or
 * administrator may file for the church as a whole or for any unit.
 *
 * The scope is validated against the units in this tenant, never trusted from
 * the browser, so a crafted request cannot hang a minute from another church's
 * ministry.
 */
const MINUTE_READ_ROLES = ['CHURCH_ADMIN', 'PASTOR', 'SECRETARY', 'MINISTRY_LEADER', 'GROUP_LEADER'];

type MinuteScope = { scopeType: string; scopeId: string | null; label: string };

async function minuteScopesFor(req: AuthRequest): Promise<{ manager: boolean; scopes: MinuteScope[] }> {
  const tenantId = tid(req);
  const role = (req as any).dbUser?.role || req.user?.role;
  const uid = String(req.user?.uid || '');
  const manager = role === 'SUPER_ADMIN' || ['CHURCH_ADMIN', 'PASTOR', 'SECRETARY'].includes(role);

  const scopes: MinuteScope[] = [];
  if (manager) {
    scopes.push({ scopeType: 'church', scopeId: null, label: 'Church-wide' });
  }

  const ministryQuery = db('ministries').where({ tenantId }).select('id', 'name', 'type');
  if (!manager) ministryQuery.where({ leaderId: uid });
  const ministries = await ministryQuery.orderBy('name', 'asc');
  for (const m of ministries as any[]) {
    scopes.push({
      scopeType: m.type === 'department' ? 'department' : 'ministry',
      scopeId: m.id,
      label: m.name,
    });
  }

  const groupQuery = db('church_groups').where({ tenantId }).select('id', 'name');
  if (!manager) groupQuery.where({ leaderId: uid });
  const groups = await groupQuery.orderBy('name', 'asc');
  for (const g of groups as any[]) {
    scopes.push({ scopeType: 'group', scopeId: g.id, label: g.name });
  }

  return { manager, scopes };
}

/** Validates and resolves the unit a minute belongs to. */
async function resolveMinuteScope(
  req: AuthRequest,
  input: any,
): Promise<{ error?: string; scope?: MinuteScope }> {
  const allowed = ['church', 'ministry', 'department', 'group'];
  const scopeType = allowed.includes(String(input?.scopeType)) ? String(input.scopeType) : 'church';
  const scopeId = input?.scopeId ? String(input.scopeId) : null;
  const { manager, scopes } = await minuteScopesFor(req);

  if (scopeType === 'church') {
    if (!manager) {
      return { error: 'Only a church administrator, pastor or secretary can write church-wide minutes.' };
    }
    return { scope: { scopeType: 'church', scopeId: null, label: 'Church-wide' } };
  }

  if (!scopeId) return { error: 'Choose the ministry, department or group this meeting belongs to.' };
  const match = scopes.find((s) => s.scopeType === scopeType && String(s.scopeId) === scopeId);
  if (!match) {
    if (manager) {
      return { error: 'That unit could not be found. Choose a ministry, department or group from this church.' };
    }
    return { error: 'You can only write minutes for a ministry, department or group you lead.' };
  }
  return { scope: match };
}

const minuteText = (value: any): string | null =>
  value === undefined || value === null || String(value).trim() === '' ? null : String(value).trim();

router.get('/minutes/context', requireRole(...MINUTE_READ_ROLES), async (req: AuthRequest, res) => {
  try {
    const context = await minuteScopesFor(req);
    res.json(context);
  } catch (error) {
    console.error('GET /minutes/context error:', error);
    res.status(500).json({ error: 'Failed to load the units you can write minutes for' });
  }
});

router.get('/minutes', requireRole(...MINUTE_READ_ROLES), async (req: AuthRequest, res) => {
  try {
    const tenantId = tid(req);
    const role = (req as any).dbUser?.role || req.user?.role;
    const manager = role === 'SUPER_ADMIN' || ['CHURCH_ADMIN', 'PASTOR', 'SECRETARY'].includes(role);
    const uid = String(req.user?.uid || '');

    let query = db('minutes').where({ tenantId });
    const scopeType = String(req.query.scopeType || '');
    if (scopeType && scopeType !== 'all') query = query.where('scopeType', scopeType);
    if (req.query.scopeId) query = query.where('scopeId', String(req.query.scopeId));
    if (req.query.status && req.query.status !== 'all') query = query.where('status', String(req.query.status));

    const from = req.query.from ? new Date(String(req.query.from)) : null;
    const to = req.query.to ? new Date(String(req.query.to)) : null;
    if (from && !Number.isNaN(from.getTime())) query = query.where('meetingDate', '>=', from);
    if (to && !Number.isNaN(to.getTime())) {
      to.setHours(23, 59, 59, 999);
      query = query.where('meetingDate', '<=', to);
    }

    const q = String(req.query.q || '').trim();
    if (q) {
      if (q.length > 120) return res.status(400).json({ error: 'Search text is too long.' });
      query = query.where(function () {
        this.where('title', 'like', `%${q}%`)
          .orWhere('scopeName', 'like', `%${q}%`)
          .orWhere('chairperson', 'like', `%${q}%`)
          .orWhere('secretary', 'like', `%${q}%`);
      });
    }

    const rows = await query.orderBy('meetingDate', 'desc').orderBy('createdAt', 'desc').limit(1000);
    res.setHeader('Cache-Control', 'no-store');
    res.json({
      data: (rows as any[]).map((m) => ({
        ...m,
        canEdit: manager || String(m.createdBy || '') === uid,
        canDelete: manager || String(m.createdBy || '') === uid,
      })),
      total: rows.length,
    });
  } catch (error) {
    console.error('GET /minutes error:', error);
    res.status(500).json({ error: 'Failed to load meeting minutes' });
  }
});

router.get('/minutes/:id', requireRole(...MINUTE_READ_ROLES), async (req: AuthRequest, res) => {
  try {
    const role = (req as any).dbUser?.role || req.user?.role;
    const manager = role === 'SUPER_ADMIN' || ['CHURCH_ADMIN', 'PASTOR', 'SECRETARY'].includes(role);
    const row = await db('minutes').where({ id: req.params.id, tenantId: tid(req) }).first();
    if (!row) return res.status(404).json({ error: 'That minute could not be found.' });
    res.json({
      ...row,
      canEdit: manager || String(row.createdBy || '') === String(req.user?.uid || ''),
      canDelete: manager || String(row.createdBy || '') === String(req.user?.uid || ''),
    });
  } catch (error) {
    console.error('GET /minutes/:id error:', error);
    res.status(500).json({ error: 'Failed to load this minute' });
  }
});

router.post('/minutes', requireRole(...MINUTE_READ_ROLES), async (req: AuthRequest, res) => {
  try {
    const tenantId = tid(req);
    const body = req.body || {};
    const title = minuteText(body.title);
    if (!title) return res.status(400).json({ error: 'Give the minute a title, such as "Board meeting — March".' });
    if (title.length > 200) return res.status(400).json({ error: 'A minute title cannot exceed 200 characters.' });

    const meetingDate = body.meetingDate ? new Date(body.meetingDate) : null;
    if (!meetingDate || Number.isNaN(meetingDate.getTime())) {
      return res.status(400).json({ error: 'Enter the date of the meeting.' });
    }

    const resolved = await resolveMinuteScope(req, body);
    if (resolved.error || !resolved.scope) return res.status(403).json({ error: resolved.error });

    const status = body.status === 'final' ? 'final' : 'draft';
    const id = genId('minute');
    const actor = (req as any).dbUser;
    const row = {
      id,
      tenantId,
      title,
      scopeType: resolved.scope.scopeType,
      scopeId: resolved.scope.scopeId,
      scopeName: resolved.scope.label,
      meetingType: minuteText(body.meetingType),
      meetingDate,
      venue: minuteText(body.venue),
      chairperson: minuteText(body.chairperson),
      secretary: minuteText(body.secretary),
      attendees: minuteText(body.attendees),
      absentees: minuteText(body.absentees),
      agenda: minuteText(body.agenda),
      content: minuteText(body.content),
      resolutions: minuteText(body.resolutions),
      status,
      createdBy: req.user?.uid || null,
      createdByName: actor?.name || req.user?.email || null,
      createdAt: new Date(),
      updatedAt: new Date(),
    };
    await db('minutes').insert(row);
    await logActivity(req, 'MINUTE_RECORDED', 'minutes', id, `${title} (${resolved.scope.label})`);
    res.status(201).json({ success: true, message: 'The minute was saved.', data: row });
  } catch (error) {
    console.error('POST /minutes error:', error);
    res.status(500).json({ error: 'Failed to save this minute' });
  }
});

router.put('/minutes/:id', requireRole(...MINUTE_READ_ROLES), async (req: AuthRequest, res) => {
  try {
    const tenantId = tid(req);
    const existing = await db('minutes').where({ id: req.params.id, tenantId }).first();
    if (!existing) return res.status(404).json({ error: 'That minute could not be found.' });

    const role = (req as any).dbUser?.role || req.user?.role;
    const manager = role === 'SUPER_ADMIN' || ['CHURCH_ADMIN', 'PASTOR', 'SECRETARY'].includes(role);
    if (!manager && String(existing.createdBy || '') !== String(req.user?.uid || '')) {
      return res.status(403).json({ error: 'You can only edit minutes you wrote.' });
    }

    const body = req.body || {};
    const updates: any = {};
    if ('title' in body) {
      const title = minuteText(body.title);
      if (!title) return res.status(400).json({ error: 'A minute must have a title.' });
      updates.title = title;
    }
    if ('meetingDate' in body) {
      const when = body.meetingDate ? new Date(body.meetingDate) : null;
      if (!when || Number.isNaN(when.getTime())) return res.status(400).json({ error: 'Enter a valid meeting date.' });
      updates.meetingDate = when;
    }
    for (const field of ['meetingType', 'venue', 'chairperson', 'secretary', 'attendees', 'absentees', 'agenda', 'content', 'resolutions']) {
      if (field in body) updates[field] = minuteText(body[field]);
    }
    if ('status' in body) updates.status = body.status === 'final' ? 'final' : 'draft';

    if ('scopeType' in body || 'scopeId' in body) {
      const resolved = await resolveMinuteScope(req, {
        scopeType: body.scopeType ?? existing.scopeType,
        scopeId: body.scopeId ?? existing.scopeId,
      });
      if (resolved.error || !resolved.scope) return res.status(403).json({ error: resolved.error });
      updates.scopeType = resolved.scope.scopeType;
      updates.scopeId = resolved.scope.scopeId;
      updates.scopeName = resolved.scope.label;
    }

    if (!Object.keys(updates).length) return res.status(400).json({ error: 'Nothing was changed.' });
    updates.updatedAt = new Date();
    await db('minutes').where({ id: existing.id, tenantId }).update(updates);
    await logActivity(req, 'MINUTE_UPDATED', 'minutes', existing.id);
    res.json({ success: true, message: 'The minute was updated.' });
  } catch (error) {
    console.error('PUT /minutes/:id error:', error);
    res.status(500).json({ error: 'Failed to update this minute' });
  }
});

router.delete('/minutes/:id', requireRole(...MINUTE_READ_ROLES), async (req: AuthRequest, res) => {
  try {
    const tenantId = tid(req);
    const existing = await db('minutes').where({ id: req.params.id, tenantId }).first();
    if (!existing) return res.status(404).json({ error: 'That minute could not be found.' });

    const role = (req as any).dbUser?.role || req.user?.role;
    const manager = role === 'SUPER_ADMIN' || ['CHURCH_ADMIN', 'PASTOR', 'SECRETARY'].includes(role);
    if (!manager && String(existing.createdBy || '') !== String(req.user?.uid || '')) {
      return res.status(403).json({ error: 'You can only delete minutes you wrote.' });
    }

    await db('minutes').where({ id: existing.id, tenantId }).del();
    await logActivity(req, 'MINUTE_DELETED', 'minutes', existing.id, existing.title);
    res.json({ success: true, message: 'The minute was deleted.' });
  } catch (error) {
    console.error('DELETE /minutes/:id error:', error);
    res.status(500).json({ error: 'Failed to delete this minute' });
  }
});

export default router;
