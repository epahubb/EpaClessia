import rateLimit from 'express-rate-limit';
import { createRegisteredMember } from './church';
import { sendEmail } from '../services/email';
import { sendSMS } from '../services/mnotify';
import { decryptSensitiveFields } from '../lib/crypto';
import { Router } from 'express';
import { randomUUID } from 'node:crypto';
import db from '../lib/db';
import { auditLog } from '../middleware/audit';
import type { AuthRequest } from '../middleware/auth';
import { groupWithMeetingDays } from '../lib/groupMeetingDays';
import { memberHasPhotoSelect } from '../lib/memberPhotos';
import { memberSupportsSoftDelete } from '../lib/memberSoftDelete';
import { attendanceDateRange, defaultAttendanceRange, summarizeMemberAttendance } from '../lib/memberAttendance';
import { buildRollCall, normalizePresent, summarizeRollCall } from '../lib/attendance';
const router = Router();
router.use((req: AuthRequest, res, next) => {
  if (!req.user?.tenantId || !['GROUP_LEADER', 'CHURCH_ADMIN', 'PASTOR'].includes(req.user.role)) return res.status(403).json({ error: 'Group leader access required.' });
  next();
});
async function assignedGroup(req: AuthRequest, id: string) {
  let query = db('church_groups').where({ id, tenantId: req.user!.tenantId, active: true });
  if (req.user!.role === 'GROUP_LEADER') query = query.where({ leaderId: req.user!.uid });
  return query.first();
}
function dateRange(req: AuthRequest) { const d = defaultAttendanceRange(); return attendanceDateRange(req.query.from ?? d.from, req.query.to ?? d.to); }
function groupMembersQuery(tenantId: string, groupId: string, supportedSoftDelete: boolean) {
  const query = db('members').where({ tenantId, groupId });
  if (supportedSoftDelete) query.whereNull('deletedAt');
  return query;
}
async function attendance(tenantId: string, groupId: string, range: ReturnType<typeof attendanceDateRange>, memberId?: string) {
  let q = db('event_attendance as a')
    .join('events as e', function () { this.on('e.id', '=', 'a.eventId').andOn('e.tenantId', '=', 'a.tenantId'); })
    .join('members as m', function () { this.on('m.id', '=', 'a.memberId').andOn('m.tenantId', '=', 'a.tenantId'); })
    .where({ 'a.tenantId': tenantId, 'm.groupId': groupId })
    .where('e.startTime', '>=', range.start).where('e.startTime', '<', range.endExclusive);
  if (await memberSupportsSoftDelete(db)) q = q.whereNull('m.deletedAt');
  if (memberId) q = q.where('m.id', memberId);
  const rows = await q.select('a.id', 'a.memberId', 'a.eventId', 'a.present', 'a.status', 'a.method', 'a.checkInAt', 'e.title as eventTitle', 'e.startTime as eventStartTime').orderBy('e.startTime', 'desc').limit(10001);
  if (rows.length > 10000) throw Object.assign(new Error('Too many attendance records. Choose a shorter date range.'), { status: 422 });
  return rows;
}
const handle = (work: any) => async (req: AuthRequest, res: any) => {
  try { await work(req, res); } catch (e: any) { console.error('Group leader request failed:', e); res.status(e.status || 500).json({ error: e.status ? e.message : 'Could not load group information. Please retry.' }); }
};
/**
 * A group member's portrait. Group leaders cannot call the church-admin photo
 * endpoint, so their own group-scoped route serves the image after checking
 * that the member really belongs to a group they lead.
 */
router.get('/members/:memberId/photo', handle(async (req: AuthRequest, res: any) => {
  const tenantId = req.user!.tenantId!;
  let memberQuery = db('members').where({ id: req.params.memberId, tenantId });
  if (await memberSupportsSoftDelete(db)) memberQuery = memberQuery.whereNull('deletedAt');
  const member = await memberQuery.select('id', 'groupId', 'photo', 'photoMimeType', 'photoUpdatedAt').first();
  if (!member) return res.status(404).json({ error: 'Member photo not found.' });
  if (req.user!.role === 'GROUP_LEADER') {
    const group = await db('church_groups').where({ id: member.groupId, tenantId, active: true, leaderId: req.user!.uid }).first();
    if (!group) return res.status(404).json({ error: 'Member photo not found.' });
  }
  if (!member.photo) return res.status(404).json({ error: 'This member has no photo.' });
  const buf = Buffer.isBuffer(member.photo) ? member.photo : Buffer.from(member.photo);
  res.setHeader('Content-Type', member.photoMimeType || 'image/jpeg');
  res.setHeader('Content-Length', String(buf.length));
  res.setHeader('Cache-Control', 'private, max-age=300');
  if (member.photoUpdatedAt) res.setHeader('ETag', `W/"${new Date(member.photoUpdatedAt).getTime()}"`);
  res.end(buf);
}));
router.use(auditLog('ACCESS_GROUP_CARE', 'group_care'));
router.get('/groups', handle(async (req: AuthRequest, res: any) => {
  let q = db('church_groups').where({ tenantId: req.user!.tenantId, active: true });
  if (req.user!.role === 'GROUP_LEADER') q = q.where({ leaderId: req.user!.uid });
  res.json({ data: (await q.orderBy('name')).map(groupWithMeetingDays) });
}));
router.get('/groups/:id/overview', handle(async (req: AuthRequest, res: any) => {
  const group = await assignedGroup(req, req.params.id); if (!group) return res.status(404).json({ error: 'Assigned group not found.' });
  let range; try { range = dateRange(req); } catch (e: any) { return res.status(400).json({ error: e.message }); }
  const tenantId = req.user!.tenantId;
  const photoFlag = await memberHasPhotoSelect(db);
  let memberQuery = groupMembersQuery(tenantId, group.id, await memberSupportsSoftDelete(db)).select('id', 'firstName', 'lastName', 'membershipId', 'phone', 'email', 'membershipStatus');
  if (photoFlag) memberQuery = memberQuery.select(photoFlag.expression);
  const members = await memberQuery.orderBy('lastName').limit(2001);
  if (members.length > 2000) return res.status(422).json({ error: 'This group exceeds 2,000 members. Split the group before loading its care dashboard.' });
  const marks = await attendance(tenantId, group.id, range);
  const ids = members.map(m => m.id);
  const followups = ids.length ? await db('group_followups').where({ tenantId, groupId: group.id }).whereIn('memberId', ids).orderBy('createdAt', 'desc').limit(1000) : [];
  res.json({ group: groupWithMeetingDays(group), from: range.from, to: range.to,
    members: members.map(m => { const s = summarizeMemberAttendance(marks.filter(a => a.memberId === m.id)); return { ...m, attendance: { present: s.present, absent: s.absent, unmarked: s.unmarked, rate: s.rate, marked: s.marked } }; }), followups });
}));
router.get('/groups/:id/members/:memberId/attendance', handle(async (req: AuthRequest, res: any) => {
  const group = await assignedGroup(req, req.params.id); if (!group) return res.status(404).json({ error: 'Assigned group not found.' });
  const member = await groupMembersQuery(req.user!.tenantId!, group.id, await memberSupportsSoftDelete(db)).where({ id: req.params.memberId }).select('id').first();
  if (!member) return res.status(404).json({ error: 'Group member not found.' });
  let range; try { range = dateRange(req); } catch (e: any) { return res.status(400).json({ error: e.message }); }
  res.json({ records: await attendance(req.user!.tenantId, group.id, range, member.id), from: range.from, to: range.to });
}));
/** Events a group leader can take attendance for (recent and upcoming). */
router.get('/groups/:id/events', handle(async (req: AuthRequest, res: any) => {
  const group = await assignedGroup(req, req.params.id); if (!group) return res.status(404).json({ error: 'Assigned group not found.' });
  const events = await db('events')
    .where({ tenantId: req.user!.tenantId })
    .select('id', 'title', 'description', 'location', 'startTime', 'endTime', 'category')
    .orderBy('startTime', 'desc')
    .limit(300);
  res.json({ data: events });
}));
/** Roll-call sheet for this group at one event: only the leader's own members. */
router.get('/groups/:id/events/:eventId/rollcall', handle(async (req: AuthRequest, res: any) => {
  const group = await assignedGroup(req, req.params.id); if (!group) return res.status(404).json({ error: 'Assigned group not found.' });
  const tenantId = req.user!.tenantId!;
  const event = await db('events').where({ id: req.params.eventId, tenantId }).first();
  if (!event) return res.status(404).json({ error: 'Event not found.' });
  const photoFlag = await memberHasPhotoSelect(db);
  let memberQuery = groupMembersQuery(tenantId, group.id, await memberSupportsSoftDelete(db))
    .where((qb: any) => qb.whereNull('membershipStatus').orWhereNotIn('membershipStatus', ['deceased', 'transferred']))
    .select('id', 'firstName', 'lastName', 'membershipId');
  if (photoFlag) memberQuery = memberQuery.select(photoFlag.expression);
  const members = await memberQuery.orderBy('lastName').orderBy('firstName').limit(2001);
  if (members.length > 2000) return res.status(422).json({ error: 'This group exceeds 2,000 members.' });
  const rows = members.length
    ? await db('event_attendance').where({ tenantId, eventId: event.id }).whereIn('memberId', members.map((m: any) => m.id))
    : [];
  const entries = buildRollCall(members as any[], rows as any[]).map(e => ({
    ...e,
    name: [e.firstName, e.lastName].filter(Boolean).join(' ').trim() || e.membershipId || 'Unnamed member',
    groupName: group.name,
    recordedAt: e.checkInAt,
  }));
  res.json({
    event: { id: event.id, title: event.title, startTime: event.startTime, endTime: event.endTime },
    group: { id: group.id, name: group.name },
    entries,
    data: entries,
    summary: summarizeRollCall(entries),
  });
}));
/** Save manual attendance for this group's members only. */
router.post('/groups/:id/events/:eventId/rollcall', handle(async (req: AuthRequest, res: any) => {
  const group = await assignedGroup(req, req.params.id); if (!group) return res.status(404).json({ error: 'Assigned group not found.' });
  const tenantId = req.user!.tenantId!;
  const event = await db('events').where({ id: req.params.eventId, tenantId }).first();
  if (!event) return res.status(404).json({ error: 'Event not found.' });
  const entries = Array.isArray(req.body?.entries) ? req.body.entries : null;
  if (!entries || entries.length === 0) return res.status(400).json({ error: 'Choose at least one member to mark.' });
  if (entries.length > 2000) return res.status(413).json({ error: 'Too many entries in one request.' });
  const validIds = new Set((await groupMembersQuery(tenantId, group.id, await memberSupportsSoftDelete(db))
    .where((qb: any) => qb.whereNull('membershipStatus').orWhereNotIn('membershipStatus', ['deceased', 'transferred']))
    .select('id')).map((m: any) => String(m.id)));
  if (entries.some((entry: any) => !entry?.memberId || !validIds.has(String(entry.memberId)))) return res.status(404).json({ error: 'One or more selected members are not in your assigned group.' });
  const markedBy = req.user?.uid || null;
  const now = new Date();
  let inserted = 0, updated = 0;
  await db.transaction(async trx => {
    for (const entry of entries) {
      const memberId = String(entry.memberId);
      const present = normalizePresent(entry.present);
      const existing = await trx('event_attendance').where({ tenantId, eventId: event.id, memberId }).first();
      const values = { present, method: 'manual', status: present ? 'checked_in' : 'absent', checkedInBy: markedBy, checkInAt: present ? now : null };
      if (existing) { await trx('event_attendance').where({ id: existing.id }).update(values); updated += 1; }
      else { await trx('event_attendance').insert({ tenantId, eventId: event.id, memberId, createdAt: now, ...values }); inserted += 1; }
    }
  });
  res.json({ success: true, inserted, updated, saved: entries.length });
}));
router.post('/groups/:id/followups', handle(async (req: AuthRequest, res: any) => {
  const group = await assignedGroup(req, req.params.id); if (!group) return res.status(404).json({ error: 'Assigned group not found.' });
  const b = req.body || {};
  const member = await groupMembersQuery(req.user!.tenantId!, group.id, await memberSupportsSoftDelete(db)).where({ id: String(b.memberId || '') }).select('id').first();
  if (!member) return res.status(404).json({ error: 'Group member not found.' });
  if (!['call', 'visit', 'check-in', 'prayer', 'other'].includes(b.type) || typeof b.note !== 'string' || !b.note.trim() || b.note.length > 2000) return res.status(400).json({ error: 'Choose a care type and enter a note of at most 2,000 characters.' });
  if (b.dueAt && !Number.isFinite(new Date(b.dueAt).getTime())) return res.status(400).json({ error: 'Choose a valid follow-up date and time.' });
  const row = { id: randomUUID(), tenantId: req.user!.tenantId, groupId: group.id, memberId: member.id, createdBy: req.user!.uid, type: b.type, note: b.note.trim(), dueAt: b.dueAt ? new Date(b.dueAt) : null, status: 'open', createdAt: new Date(), updatedAt: new Date() };
  await db('group_followups').insert(row); res.status(201).json(row);
}));
router.patch('/groups/:id/followups/:followupId', handle(async (req: AuthRequest, res: any) => {
  const group = await assignedGroup(req, req.params.id); if (!group) return res.status(404).json({ error: 'Assigned group not found.' });
  const followup = await db('group_followups').where({ id: req.params.followupId, tenantId: req.user!.tenantId, groupId: group.id }).first();
  if (!followup || !await groupMembersQuery(req.user!.tenantId!, group.id, await memberSupportsSoftDelete(db)).where({ id: followup.memberId }).select('id').first()) return res.status(404).json({ error: 'Follow-up not found.' });
  if (!['open', 'completed'].includes(req.body?.status)) return res.status(400).json({ error: 'Choose open or completed.' });
  await db('group_followups').where({ id: followup.id, tenantId: req.user!.tenantId, groupId: group.id }).update({ status: req.body.status, updatedAt: new Date() }); res.json({ success: true });
}));

router.post('/groups/:id/members', handle(async (req: AuthRequest, res: any) => {
  const group = await assignedGroup(req, req.params.id); if (!group) return res.status(404).json({ error: 'Assigned group not found.' });
  const allowed = ['firstName','lastName','email','phone','gender','dateOfBirth','occupation','address','username','password','activateNow'];
  const body: any = {}; for (const key of allowed) if (key in (req.body || {})) body[key] = req.body[key];
  if (typeof body.firstName !== 'string' || typeof body.lastName !== 'string' || !body.firstName.trim() || !body.lastName.trim() || body.firstName.length > 120 || body.lastName.length > 120) return res.status(400).json({ error: 'Enter valid first and last names.' });
  if (body.email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(body.email)) return res.status(400).json({ error: 'Enter a valid email address.' });
  if (body.dateOfBirth && !Number.isFinite(new Date(body.dateOfBirth).getTime())) return res.status(400).json({ error: 'Enter a valid birth date.' });
  body.groupId = group.id; body.membershipStatus = 'active'; req.body = body; (req as any).tenantId = req.user!.tenantId;
  await createRegisteredMember(req, res);
}));
router.post('/groups/:id/communications', rateLimit({ windowMs: 60 * 60 * 1000, limit: 10, standardHeaders: true, legacyHeaders: false }), handle(async (req: AuthRequest, res: any) => {
  const group = await assignedGroup(req, req.params.id); if (!group) return res.status(404).json({ error: 'Assigned group not found.' });
  const b = req.body || {}; if (!['email','sms'].includes(b.channel) || typeof b.message !== 'string' || !b.message.trim() || b.message.length > 4000 || typeof b.subject !== 'string' || b.subject.length > 200) return res.status(400).json({ error: 'Choose email or SMS, a subject, and a message of at most 4,000 characters.' });
  if (!Array.isArray(b.memberIds) || !b.memberIds.length || b.memberIds.length > 100 || b.memberIds.some((id: any) => typeof id !== 'string')) return res.status(400).json({ error: 'Select between 1 and 100 group members.' });
  const ids = [...new Set(b.memberIds)]; const tenantId = req.user!.tenantId!;
  const members = await groupMembersQuery(tenantId, group.id, await memberSupportsSoftDelete(db)).whereIn('id', ids as string[]).select('id','email','phone','commPreferences');
  if (members.length !== ids.length) return res.status(404).json({ error: 'A recipient is not in your assigned group.' });
  const row = await db('church_settings').where({ tenantId, key: 'sms' }).first(); let sms: any = {}; try { sms = decryptSensitiveFields(typeof row?.value === 'string' ? JSON.parse(row.value) : row?.value || {}); } catch {}
  const addresses = new Set<string>(); let sent = 0, failed = 0, skipped = 0;
  const eligible = members.filter(m => {
    let preferences: any = {}; try { preferences = typeof m.commPreferences === 'string' ? JSON.parse(m.commPreferences) : m.commPreferences || {}; } catch {}
    const recipient = String(b.channel === 'email' ? m.email || '' : m.phone || '').trim();
    if (!recipient || preferences[b.channel] === false || addresses.has(recipient.toLowerCase())) { skipped++; return false; }
    addresses.add(recipient.toLowerCase()); return true;
  });
  // Reserve atomically so two leaders cannot spend the same church SMS credits.
  if (b.channel === 'sms' && eligible.length) {
    const reserved = await db('tenants').where({ id: tenantId }).where('smsCredits','>=',eligible.length).decrement('smsCredits', eligible.length);
    if (!reserved) return res.status(402).json({ error: 'Insufficient church SMS credits. Ask your administrator to purchase a bundle.', required: eligible.length });
  }
  const escape = (text: string) => text.replace(/[&<>"']/g, char => ({ '&':'&amp;', '<':'&lt;', '>':'&gt;', '"':'&quot;', "'":'&#39;' }[char]!));
  // Small bounded batches avoid blocking every recipient behind one provider call.
  for (let i = 0; i < eligible.length; i += 5) await Promise.all(eligible.slice(i, i + 5).map(async m => {
    const recipient = String(b.channel === 'email' ? m.email || '' : m.phone || '').trim();
    let success = false; try {
      const result: any = b.channel === 'email' ? await sendEmail({ to: recipient, subject: b.subject.trim() || group.name, html: '<p>'+escape(b.message).replace(/\n/g,'<br />')+'</p>', text: b.message }) : await sendSMS(recipient, b.message, { apiKey: sms.apiKey, senderId: sms.senderId }); success = Boolean(result?.success);
    } catch {}
    if (success) sent++; else failed++;
    await db('communications_log').insert({ tenantId, channel: b.channel, recipient, subject: b.subject.trim() || group.name, message: b.message, status: success ? 'sent' : 'failed', sentBy: req.user!.uid, createdAt: new Date() }).catch(() => {});
  }));
  if (b.channel === 'sms' && eligible.length > sent) await db('tenants').where({ id: tenantId }).increment('smsCredits', eligible.length - sent);
  res.json({ sent, failed, skipped, message: failed ? 'Some messages were not sent. Check SMS/email configuration and provider availability.' : 'Message processing complete.' });
}));

export default router;
