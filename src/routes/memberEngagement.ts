import { Router } from 'express';
import { randomUUID } from 'node:crypto';
import db from '../lib/db';
import { ministryCounts } from '../lib/ministryRoster';
import { memberHasPhotoSelect } from '../lib/memberPhotos';
import { excludeDeletedMembers, memberSupportsSoftDelete } from '../lib/memberSoftDelete';
import { groupWithMeetingDays } from '../lib/groupMeetingDays';
import { toDataUrl } from '../lib/images';
const router = Router();
const handle = (work: any) => async (req: any, res: any) => { try { await work(req, res); } catch (e) { console.error('Member engagement request failed:', e); res.status(500).json({ error: 'Could not load this church feature. Please retry.' }); } };
const context = (req: any) => ({ tenantId: req.tenantId, member: req.memberRecord, user: req.dbUser });
router.get('/branding', handle(async (req: any, res: any) => {
  const church = await db('tenants').where({ id: context(req).tenantId }).first();
  res.json({ name: church?.name || 'Your church', logo: toDataUrl(church?.logoImage, church?.logoMimeType) || church?.logo || null });
}));
router.get('/groups', handle(async (req: any, res: any) => {
  const { tenantId, member } = context(req);
  const hasJoinRequests = await db.schema.hasTable('ministry_join_requests').catch(() => false);
  const [groups, ministries, counts, links, requests] = await Promise.all([
    db('church_groups').where({ tenantId, active: true }).orderBy('name'),
    db('ministries').where({ tenantId, status: 'active' }).orderBy('name'), ministryCounts(db, tenantId),
    member ? db('ministry_members').where({ tenantId, memberId: member.id }).select('ministryId') : Promise.resolve([]),
    member && hasJoinRequests
      ? db('ministry_join_requests').where({ tenantId, memberId: member.id }).select('ministryId', 'status').catch(() => [])
      : Promise.resolve([]),
  ]);
  const joined = new Set(links.map((x: any) => x.ministryId));
  const pending = new Set((requests as any[]).filter(r => r.status === 'pending').map(r => r.ministryId));
  const groupCounts = await excludeDeletedMembers(db('members').where({ tenantId }).whereNotNull('groupId'), await memberSupportsSoftDelete(db)).groupBy('groupId').select('groupId').count('id as count');
  const gc = Object.fromEntries(groupCounts.map(x => [x.groupId, Number(x.count)]));
  res.json([...groups.map(g => ({ ...groupWithMeetingDays(g), kind: 'group', type: 'Group', memberCount: gc[g.id] || 0, joined: member?.groupId === g.id, canJoin: false })),
    ...ministries.map(m => {
      const isMember = joined.has(m.id) || member?.ministryId === m.id;
      const isPending = pending.has(m.id);
      return {
        ...m, kind: 'ministry', memberCount: counts[m.id] || 0,
        joined: isMember, requestPending: isPending,
        canRequest: Boolean(member) && !isMember && !isPending,
        canJoin: false,
      };
    })]);
}));
/**
 * Members may request to join a ministry or department, but the request stays
 * pending until a church admin or that ministry's leader approves it.
 */
router.post('/groups/:id/join', handle(async (req: any, res: any) => {
  const { tenantId, member } = context(req);
  if (!member) return res.status(409).json({ error: 'Ask your administrator to link your member profile before requesting to join a ministry.' });
  const ministry = await db('ministries').where({ id: req.params.id, tenantId, status: 'active' }).first();
  if (!ministry) return res.status(404).json({ error: 'Active ministry or department not found.' });
  const existingLink = await db('ministry_members').where({ tenantId, memberId: member.id, ministryId: ministry.id }).first();
  if (existingLink) return res.json({ success: true, status: 'joined', message: 'You are already a member of this ministry.' });
  const existingRequest = await db('ministry_join_requests').where({ tenantId, memberId: member.id, ministryId: ministry.id }).first();
  if (existingRequest?.status === 'pending') {
    return res.json({ success: true, status: 'pending', message: 'Your request is already awaiting approval.' });
  }
  const now = new Date();
  if (existingRequest) {
    await db('ministry_join_requests').where({ id: existingRequest.id, tenantId }).update({
      status: 'pending', requestedAt: now, decidedAt: null, decidedBy: null, updatedAt: now,
    });
  } else {
    await db('ministry_join_requests').insert({
      id: `mjr_${randomUUID()}`, tenantId, memberId: member.id, ministryId: ministry.id,
      status: 'pending', requestedAt: now, createdAt: now, updatedAt: now,
    });
  }
  res.status(201).json({ success: true, status: 'pending', message: `Your request to join ${ministry.name} has been sent for approval.` });
}));
/** A member may cancel their own pending request, but cannot remove themselves from a ministry. */
router.post('/groups/:id/leave', handle(async (req: any, res: any) => {
  const { tenantId, member } = context(req);
  if (!member) return res.status(409).json({ error: 'Ask your administrator to link your member profile first.' });
  const pending = await db('ministry_join_requests')
    .where({ tenantId, memberId: member.id, ministryId: req.params.id, status: 'pending' }).first();
  if (pending) {
    const now = new Date();
    await db('ministry_join_requests').where({ id: pending.id, tenantId }).update({ status: 'cancelled', decidedAt: now, updatedAt: now });
    return res.json({ success: true, status: 'cancelled', message: 'Your join request was cancelled.' });
  }
  const existingLink = await db('ministry_members').where({ tenantId, memberId: member.id, ministryId: req.params.id }).first();
  if (existingLink) return res.status(403).json({ error: 'Only a church administrator can remove you from a ministry or department.' });
  return res.status(404).json({ error: 'No pending join request was found.' });
}));
router.get('/sermons', handle(async (req: any, res: any) => res.json({ data: await db('sermons').where({ tenantId: context(req).tenantId, published: true }).orderBy('date', 'desc').orderBy('createdAt', 'desc').limit(200) })));
const publicPrayer = (p: any) => ({ id: p.id, requesterName: p.requesterName, request: p.request, category: p.category, status: p.status, isPrivate: p.isPrivate, createdAt: p.createdAt });
router.get('/prayers', handle(async (req: any, res: any) => {
  const { tenantId, user } = context(req);
  const [mine, wall] = await Promise.all([db('prayer_requests').where({ tenantId, createdBy: user.uid }).orderBy('createdAt', 'desc').limit(200), db('prayer_requests').where({ tenantId, isPrivate: false }).whereNot('status', 'closed').orderBy('createdAt', 'desc').limit(200)]);
  res.json({ mine: mine.map(publicPrayer), wall: wall.map(publicPrayer) });
}));
router.post('/prayers', handle(async (req: any, res: any) => {
  const { tenantId, member, user } = context(req); const b = req.body || {};
  if (typeof b.request !== 'string' || !b.request.trim() || b.request.length > 4000) return res.status(400).json({ error: 'Enter a prayer request of at most 4,000 characters.' });
  if (b.isPrivate !== undefined && typeof b.isPrivate !== 'boolean' || b.anonymous !== undefined && typeof b.anonymous !== 'boolean') return res.status(400).json({ error: 'Choose valid privacy options.' });
  const category = ['general','healing','family','financial','thanksgiving','guidance'].includes(b.category) ? b.category : 'general';
  const row = { id: randomUUID(), tenantId, requesterName: b.anonymous ? 'Anonymous' : user.name, requesterMemberId: member?.id || null, request: b.request.trim(), category, isPrivate: Boolean(b.isPrivate), status: 'open', createdBy: user.uid, createdAt: new Date(), updatedAt: new Date() };
  await db('prayer_requests').insert(row); res.status(201).json(publicPrayer(row));
}));
const preferences = (m: any) => ({ hasProfile: Boolean(m), directoryOptIn: Boolean(m?.directoryOptIn), directoryShowPhone: Boolean(m?.directoryShowPhone), directoryShowEmail: Boolean(m?.directoryShowEmail) });
router.get('/directory/preferences', handle(async (req: any, res: any) => res.json(preferences(context(req).member))));
router.put('/directory/preferences', handle(async (req: any, res: any) => {
  const { tenantId, member } = context(req); if (!member) return res.status(409).json({ error: 'A linked member profile is required.' });
  const body = req.body || {}; const updates: any = {}; for (const key of ['directoryOptIn','directoryShowPhone','directoryShowEmail']) if (key in body) { if (typeof body[key] !== 'boolean') return res.status(400).json({ error: 'Privacy preferences must be true or false.' }); updates[key] = body[key]; }
  if (Object.keys(updates).length) await db('members').where({ id: member.id, tenantId }).update(updates);
  res.json(preferences({ ...member, ...updates }));
}));
router.get('/directory', handle(async (req: any, res: any) => {
  const photoFlag = await memberHasPhotoSelect(db);
  let query = excludeDeletedMembers(db('members').where({ tenantId: context(req).tenantId, directoryOptIn: true, membershipStatus: 'active' }), await memberSupportsSoftDelete(db)).select('id','firstName','lastName','photoUrl','occupation','phone','email','directoryShowPhone','directoryShowEmail');
  if (photoFlag) query = query.select(photoFlag.expression);
  const rows = await query.orderBy('lastName').limit(1000);
  res.json({ data: rows.map(m => ({ id: m.id, name: [m.firstName,m.lastName].join(' '), photoUrl: m.photoUrl, hasPhoto: Boolean(m.hasPhoto), occupation: m.occupation, phone: m.directoryShowPhone ? m.phone : null, email: m.directoryShowEmail ? m.email : null })) });
}));
/**
 * A directory photo, visible only to signed-in members of the same church and
 * only for a member who has opted into the directory. This is the member-safe
 * counterpart of the church administration photo endpoint, which a MEMBER
 * account cannot reach.
 */
router.get('/directory/:id/photo', handle(async (req: any, res: any) => {
  const row = await excludeDeletedMembers(db('members')
    .where({ id: req.params.id, tenantId: context(req).tenantId, directoryOptIn: true, membershipStatus: 'active' }), await memberSupportsSoftDelete(db))
    .select('photo', 'photoMimeType', 'photoUpdatedAt')
    .first();
  if (!row?.photo) return res.status(404).json({ error: 'This member has no directory photo' });
  res.setHeader('Content-Type', row.photoMimeType || 'image/jpeg');
  res.setHeader('Cache-Control', 'private, max-age=300');
  res.end(Buffer.from(row.photo));
}));
/**
 * A family member's portrait, for the member portal's "My family" list.
 * Access is limited to the signed-in member, someone in the same household, or
 * a member who has opted into the public directory.
 */
router.get('/members/:id/photo', handle(async (req: any, res: any) => {
  const { tenantId, member: me } = context(req);
  if (!me) return res.status(403).json({ error: 'Your member profile is not linked yet.' });
  const row = await excludeDeletedMembers(db('members')
    .where({ id: req.params.id, tenantId }), await memberSupportsSoftDelete(db))
    .select('id', 'familyId', 'photo', 'photoMimeType', 'directoryOptIn', 'membershipStatus')
    .first();
  if (!row?.photo) return res.status(404).json({ error: 'This member has no photo' });
  const samePerson = String(row.id) === String(me.id);
  const sameHousehold = Boolean(me.familyId) && String(row.familyId || '') === String(me.familyId);
  const listed = Boolean(row.directoryOptIn) && row.membershipStatus === 'active';
  if (!samePerson && !sameHousehold && !listed) {
    return res.status(403).json({ error: 'You cannot view this member photograph.' });
  }
  res.setHeader('Content-Type', row.photoMimeType || 'image/jpeg');
  res.setHeader('Cache-Control', 'private, max-age=300');
  res.end(Buffer.from(row.photo));
}));
export default router;
