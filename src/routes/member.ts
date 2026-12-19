import memberEngagementRouter from './memberEngagement';
import { allocateMemberId } from '../lib/memberIds';
import { decodeProfileImageDataUrl } from '../lib/profileImages';
import { ImageValidationError, toDataUrl } from '../lib/images';
import { Router, Response, NextFunction } from 'express';
import db from '../lib/db';
import { decryptSensitiveFields } from '../lib/crypto';
import { AuthRequest } from '../middleware/auth';
import {
  initializeTransaction,
  verifyTransaction,
  isPaystackConfigured,
  verifiedPaymentMatches,
} from '../services/paystack';
import { parseQrPayload, checkQrToken, checkEventQrWindow } from '../lib/attendance';
import { excludeDeletedMembers, memberSupportsSoftDelete } from '../lib/memberSoftDelete';
import {
  getTransactionCharge,
  applyTransactionCharge,
} from '../lib/platformSettings';

/**
 * Member self-service API.
 *
 * Mounted behind `authenticate`. Every route is strictly scoped to the
 * authenticated member's own identity and their church (tenant). A member can
 * only ever see and act on their own records.
 */
const router = Router();

const genId = (prefix: string) =>
  `${prefix}_${Date.now()}_${Math.floor(Math.random() * 100000)}`;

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

async function churchCollectionFor(tenantId: string, amount: number) {
  const [paystack, payment, chargeSettings] = await Promise.all([
    getTenantSettings(tenantId, 'paystack'),
    getTenantSettings(tenantId, 'payment'),
    getTransactionCharge(),
  ]);
  const secretKey = String(paystack.secretKey || '');
  if (paystack.enabled === false || !secretKey) {
    throw Object.assign(new Error('Your church has not configured its Paystack secret key.'), { status: 503 });
  }
  // The member bears the service charge: Paystack charges base + fee into the
  // church account. The fee is then tracked as collected platform money for the
  // church to remit separately, so it is never an expense to the church.
  const charge = applyTransactionCharge(amount, { ...chargeSettings, bearer: 'payer' });
  return {
    gateway: {
      secretKey,
      currency: String(payment.currency || paystack.currency || 'GHS'),
    },
    charge,
  };
}

/**
 * Resolve the authenticated member: their user row, tenant, and the matching
 * member record (by email within the tenant, when one exists).
 */
async function resolveMember(req: AuthRequest, res: Response, next: NextFunction) {
  try {
    const dbUser = await db('users').where({ uid: req.user?.uid }).first();
    if (!dbUser) return res.status(401).json({ error: 'User not found' });
    if (!dbUser.tenantId) {
      return res
        .status(400)
        .json({ error: 'No church is associated with this account.' });
    }
    (req as any).dbUser = dbUser;
    (req as any).tenantId = dbUser.tenantId;

    // Accounts created when a member is registered carry an explicit link, so
    // that is trusted first. Matching on email is kept only for accounts that
    // predate the link, and would otherwise pick the wrong person whenever two
    // members share a household address.
    let memberRecord: any = null;
    const softDelete = await memberSupportsSoftDelete(db);
    if (dbUser.memberId) {
      memberRecord = await excludeDeletedMembers(db('members')
        .where({ id: dbUser.memberId, tenantId: dbUser.tenantId }), softDelete)
        .first();
    }
    if (!memberRecord) {
      memberRecord = await excludeDeletedMembers(db('members')
        .where({ tenantId: dbUser.tenantId, portalUserUid: dbUser.uid }), softDelete)
        .first();
    }
    if (!memberRecord && dbUser.email) {
      memberRecord = await excludeDeletedMembers(db('members')
        .where({ tenantId: dbUser.tenantId }), softDelete)
        .whereRaw('lower(email) = ?', [String(dbUser.email).toLowerCase()])
        .first();

      // Repair the missing link so later requests take the direct path above.
      if (memberRecord) {
        await db('users').where({ uid: dbUser.uid }).update({ memberId: memberRecord.id }).catch(() => {});
      }
    }
    (req as any).memberRecord = memberRecord;
    next();
  } catch (error) {
    console.error('resolveMember error:', error);
    res.status(500).json({ error: 'Failed to resolve member context' });
  }
}

router.use(resolveMember);
router.use(memberEngagementRouter);

function ctx(req: AuthRequest) {
  return {
    tenantId: (req as any).tenantId as string,
    user: (req as any).dbUser,
    member: (req as any).memberRecord,
  };
}

function donorName(user: any, member: any): string {
  return (
    user?.name ||
    [member?.firstName, member?.lastName].filter(Boolean).join(' ') ||
    'Member'
  );
}

/**
 * A knex builder matching only the authenticated member's own donations,
 * whether they were linked by memberId or recorded against their email.
 * Returns a fresh builder on every call.
 */
function ownGiftsQuery(req: AuthRequest) {
  const { tenantId, user, member } = ctx(req);
  const email = user?.email ? String(user.email).toLowerCase() : null;
  return db('donations')
    .where({ tenantId })
    .where(function () {
      if (member?.id) this.orWhere('memberId', member.id);
      if (email) this.orWhereRaw('lower(email) = ?', [email]);
      // A brand-new member with no linkage sees an empty set, never the whole
      // church's giving.
      if (!member?.id && !email) this.whereRaw('1 = 0');
    });
}

/* ------------------------------------------------------------------ */
/* Giving history + summary                                            */
/* ------------------------------------------------------------------ */
router.get('/giving', async (req: AuthRequest, res) => {
  try {
    const limit = Math.min(Number(req.query.limit) || 100, 500);
    const recent = await ownGiftsQuery(req)
      .orderBy('createdAt', 'desc')
      .limit(limit);

    const completed = await ownGiftsQuery(req).where('status', 'completed');
    const currentYear = new Date().getFullYear();
    let thisYear = 0;
    let allTime = 0;
    const byPurpose: Record<string, number> = {};
    for (const g of completed) {
      const amt = Number(g.amount || 0);
      allTime += amt;
      if (new Date(g.createdAt).getFullYear() === currentYear) thisYear += amt;
      const p = g.purpose || 'General';
      byPurpose[p] = (byPurpose[p] || 0) + amt;
    }
    const lastGift = completed
      .slice()
      .sort(
        (a, b) =>
          new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime(),
      )[0];

    res.json({
      data: recent,
      summary: {
        thisYear,
        allTime,
        count: completed.length,
        lastGiftAmount: lastGift ? Number(lastGift.amount || 0) : null,
        lastGiftDate: lastGift ? lastGift.createdAt : null,
        currency: 'GHS',
      },
      byPurpose,
    });
  } catch (error) {
    console.error('Member giving fetch error:', error);
    res.status(500).json({ error: 'Failed to load your giving history' });
  }
});

/* ------------------------------------------------------------------ */
/* Member pledges and church dues                                     */
/* ------------------------------------------------------------------ */

router.get('/pledges', async (req: AuthRequest, res) => {
  try {
    const { tenantId, member } = ctx(req);
    if (!member || member.membershipStatus === 'visitor') {
      return res.status(403).json({ error: 'Only registered church members can view pledges.' });
    }
    const rows = await db('pledges')
      .where({ tenantId, memberId: member.id })
      .orderBy('createdAt', 'desc');
    res.json({ data: rows });
  } catch (error) {
    console.error('Member pledges fetch error:', error);
    res.status(500).json({ error: 'Failed to load your pledges' });
  }
});

router.post('/pledges', async (req: AuthRequest, res) => {
  try {
    const { tenantId, member } = ctx(req);
    if (!member || member.membershipStatus === 'visitor') {
      return res.status(403).json({ error: 'Only registered church members can make a pledge.' });
    }
    const amount = Number(req.body?.amountPledged);
    if (!Number.isFinite(amount) || amount <= 0) {
      return res.status(400).json({ error: 'Please enter a pledge amount greater than zero.' });
    }
    let dueDate: Date | null = null;
    if (req.body?.dueDate) {
      dueDate = new Date(req.body.dueDate);
      if (Number.isNaN(dueDate.getTime())) return res.status(400).json({ error: 'Please choose a valid due date.' });
    }
    const record = {
      id: genId('pld'),
      tenantId,
      memberId: member.id,
      memberName: [member.firstName, member.lastName].filter(Boolean).join(' ') || 'Member',
      purpose: String(req.body?.purpose || 'General').trim() || 'General',
      amountPledged: amount,
      amountPaid: 0,
      currency: 'GHS',
      status: 'active',
      dueDate,
      createdAt: new Date(),
    };
    await db('pledges').insert(record);
    res.status(201).json(record);
  } catch (error) {
    console.error('Member pledge create error:', error);
    res.status(500).json({ error: 'Failed to save your pledge' });
  }
});

router.get('/dues', async (req: AuthRequest, res) => {
  try {
    const { tenantId, member } = ctx(req);
    if (!member || member.membershipStatus === 'visitor') {
      return res.status(403).json({ error: 'Only registered church members can view member dues.' });
    }
    const [schedules, payments] = await Promise.all([
      db('member_dues').where({ tenantId, active: true }).orderBy('startDate', 'asc'),
      db('member_dues_payments').where({ tenantId, memberId: member.id }).orderBy('paidAt', 'desc'),
    ]);
    const charge = await getTransactionCharge();
    res.json({ schedules, payments, serviceCharge: { enabled: charge.enabled, percent: charge.percent, flat: charge.flat, cap: charge.cap } });
  } catch (error) {
    console.error('Member dues fetch error:', error);
    res.status(500).json({ error: 'Failed to load member dues' });
  }
});

router.post('/dues/:id/initialize', async (req: AuthRequest, res) => {
  try {
    const { tenantId, user, member } = ctx(req);
    if (!member || member.membershipStatus === 'visitor') {
      return res.status(403).json({ error: 'Only registered members can pay membership dues.' });
    }
    const dues = await db('member_dues').where({ id: req.params.id, tenantId, active: true }).first();
    if (!dues) return res.status(404).json({ error: 'This dues schedule is not active.' });
    const amount = Number(dues.amount);
    if (!Number.isFinite(amount) || amount <= 0) return res.status(400).json({ error: 'This dues schedule has no valid amount.' });
    if (!user?.email) return res.status(400).json({ error: 'Your account needs an email address for Paystack payments.' });

    if (!dues.recurring) {
      const alreadyPaid = await db('member_dues_payments')
        .where({ tenantId, memberId: member.id, duesId: dues.id, status: 'completed' })
        .first();
      if (alreadyPaid) return res.status(409).json({ error: 'You have already paid this one-time membership due.' });
    }

    const collection = await churchCollectionFor(tenantId, amount);
    if (String(dues.currency || 'GHS').toUpperCase() !== String(collection.gateway.currency || 'GHS').toUpperCase()) return res.status(400).json({ error: 'This dues currency is not supported by your church’s online payment gateway. Please contact the finance office for an offline payment.' });
    const reference = genId('duespay');
    await db('member_dues_payments').insert({
      id: genId('duepay'),
      tenantId,
      duesId: dues.id,
      memberId: member.id,
      amount: collection.charge.baseAmount,
      currency: collection.gateway.currency,
      chargeAmount: collection.charge.chargeAmount,
      netAmount: collection.charge.netAmount,
      totalAmount: collection.charge.totalAmount,
      chargeBearer: 'payer',
      serviceChargeStatus: 'pending_payment',
      status: 'pending',
      paymentMethod: 'paystack',
      reference,
      paidAt: null,
      createdAt: new Date(),
    });

    const data = await initializeTransaction({
      secretKey: collection.gateway.secretKey,
      email: user.email,
      amount: collection.charge.totalAmount,
      reference,
      currency: collection.gateway.currency,
      callback_url: req.body?.callbackUrl,
      metadata: {
        tenantId,
        memberId: member.id,
        duesId: dues.id,
        duesName: dues.name,
        baseAmount: collection.charge.baseAmount,
        serviceChargeAccrued: collection.charge.chargeAmount,
        paymentType: 'membership_dues',
      },
    });

    res.json({
      authorizationUrl: data?.authorization_url,
      reference,
      accessCode: data?.access_code,
      amount: collection.charge.baseAmount,
      serviceCharge: collection.charge.chargeAmount,
      totalPayable: collection.charge.totalAmount,
    });
  } catch (error: any) {
    console.error('Member dues initialize error:', error);
    res.status(error?.status || 502).json({ error: error?.message || 'Failed to start the dues payment.' });
  }
});

router.get('/dues/verify/:reference', async (req: AuthRequest, res) => {
  try {
    const { tenantId, member } = ctx(req);
    if (!member) return res.status(403).json({ error: 'No member record is linked to this account.' });
    const payment = await db('member_dues_payments')
      .where({ tenantId, memberId: member.id, reference: req.params.reference })
      .first();
    if (!payment) return res.status(404).json({ error: 'Dues payment not found.' });

    const collection = await churchCollectionFor(tenantId, Number(payment.amount || 0));
    const data = await verifyTransaction(req.params.reference, collection.gateway.secretKey);
    const status = verifiedPaymentMatches(data, {
      reference: req.params.reference,
      amount: Number(payment.totalAmount || payment.amount || 0),
      currency: payment.currency || collection.gateway.currency,
    }) ? 'completed' : 'failed';
    await db('member_dues_payments')
      .where({ id: payment.id, tenantId })
      .update({
        status,
        paidAt: status === 'completed' ? new Date() : null,
        serviceChargeStatus: status === 'completed'
          ? (Number(payment.chargeAmount || 0) > 0 ? 'outstanding' : 'not_applicable')
          : 'payment_failed',
      });
    res.json({ status, reference: req.params.reference, amount: Number(payment.amount || 0) });
  } catch (error) {
    console.error('Member dues verify error:', error);
    res.status(502).json({ error: 'Failed to verify the dues payment.' });
  }
});

/* ------------------------------------------------------------------ */
/* Annual contribution statement                                      */
/* ------------------------------------------------------------------ */
router.get('/giving/statement', async (req: AuthRequest, res) => {
  try {
    const { tenantId, user, member } = ctx(req);
    const year = Number(req.query.year) || new Date().getFullYear();
    const gifts = await ownGiftsQuery(req)
      .where('status', 'completed')
      .orderBy('createdAt', 'asc');
    const inYear = gifts.filter(
      (g: any) => new Date(g.createdAt).getFullYear() === year,
    );
    const total = inYear.reduce(
      (sum: number, g: any) => sum + Number(g.amount || 0),
      0,
    );
    const tenant = await db('tenants').where({ id: tenantId }).first();

    res.json({
      year,
      currency: 'GHS',
      total,
      count: inYear.length,
      generatedAt: new Date(),
      donor: { name: donorName(user, member), email: user?.email || null },
      church: { name: tenant?.name || 'Your Church' },
      gifts: inYear.map((g: any) => ({
        date: g.createdAt,
        amount: Number(g.amount || 0),
        purpose: g.purpose || 'General',
        method: g.paymentMethod || '—',
        reference: g.reference || null,
      })),
    });
  } catch (error) {
    console.error('Member statement error:', error);
    res.status(500).json({ error: 'Failed to generate your statement' });
  }
});

/* ------------------------------------------------------------------ */
/* Online giving (Paystack) for the logged-in member                  */
/* ------------------------------------------------------------------ */
router.post('/giving/initialize', async (req: AuthRequest, res) => {
  try {
    const { tenantId, user, member } = ctx(req);
    if (!member || member.membershipStatus === 'visitor') {
      return res.status(403).json({ error: 'Only registered members can make an online donation.' });
    }
    const { amount, purpose, callbackUrl } = req.body;
    if (!amount || Number(amount) <= 0) {
      return res.status(400).json({ error: 'Please enter a valid amount.' });
    }
    const email = user?.email;
    if (!email) {
      return res.status(400).json({ error: 'Your account has no email on file, which is required for online giving.' });
    }

    const collection = await churchCollectionFor(tenantId, Number(amount));
    const reference = genId('gift');
    await db('donations').insert({
      tenantId,
      amount: collection.charge.baseAmount,
      currency: collection.gateway.currency,
      donorName: donorName(user, member),
      paymentMethod: 'paystack',
      purpose: purpose || 'General',
      memberId: member.id,
      email,
      reference,
      status: 'pending',
      chargeAmount: collection.charge.chargeAmount,
      netAmount: collection.charge.netAmount,
      chargeBearer: 'payer',
      serviceChargeStatus: 'pending_payment',
      createdAt: new Date(),
    });

    const data = await initializeTransaction({
      secretKey: collection.gateway.secretKey,
      email,
      amount: collection.charge.totalAmount,
      reference,
      currency: collection.gateway.currency,
      callback_url: callbackUrl,
      metadata: {
        tenantId,
        memberId: member.id,
        purpose: purpose || 'General',
        donorName: donorName(user, member),
        baseAmount: collection.charge.baseAmount,
        serviceChargeAccrued: collection.charge.chargeAmount,
      },
    });

    res.json({
      authorizationUrl: data?.authorization_url,
      reference,
      accessCode: data?.access_code,
      amount: collection.charge.baseAmount,
      serviceCharge: collection.charge.chargeAmount,
      totalPayable: collection.charge.totalAmount,
    });
  } catch (error: any) {
    console.error('Member giving initialize error:', error);
    res.status(error?.status || 502).json({ error: error?.message || 'Failed to start your payment. Please try again.' });
  }
});

// Confirm a gift after redirect (server-side verification), scoped to the member.
router.get('/giving/verify/:reference', async (req: AuthRequest, res) => {
  try {
    const { tenantId, user, member } = ctx(req);
    const reference = req.params.reference;
    const donation = await db('donations').where({ reference, tenantId }).first();
    if (!donation) return res.status(404).json({ error: 'Gift not found' });

    const email = user?.email ? String(user.email).toLowerCase() : null;
    const isOwn =
      (member?.id && donation.memberId === member.id) ||
      (email && String(donation.email || '').toLowerCase() === email);
    if (!isOwn) return res.status(403).json({ error: 'This gift is not associated with your account.' });

    const collection = await churchCollectionFor(tenantId, Number(donation.amount || 0));
    const data = await verifyTransaction(reference, collection.gateway.secretKey);
    const expectedTotal = Number(donation.amount || 0) + Number(donation.chargeAmount || 0);
    const newStatus = verifiedPaymentMatches(data, {
      reference,
      amount: expectedTotal,
      currency: donation.currency || collection.gateway.currency,
    }) ? 'completed' : 'failed';
    await db('donations').where({ reference, tenantId }).update({
      status: newStatus,
      serviceChargeStatus: newStatus === 'completed'
        ? (Number(donation.chargeAmount || 0) > 0 ? 'outstanding' : 'not_applicable')
        : 'payment_failed',
    });

    res.json({
      status: newStatus,
      reference,
      amount: Number(donation.amount || 0),
      purpose: donation.purpose || 'General',
    });
  } catch (error) {
    console.error('Member giving verify error:', error);
    res.status(502).json({ error: 'Failed to verify your payment.' });
  }
});

/* ------------------------------------------------------------------ */
/* Events (browse, register/RSVP, cancel, self check-in)              */
/* ------------------------------------------------------------------ */

// A stable identity for this member's attendance rows: their member record id
// when one exists, otherwise a user-derived id so registrations still work.
function memberIdentity(req: AuthRequest): string {
  const { user, member } = ctx(req);
  return member?.id || `u_${user?.uid}`;
}

const ACTIVE_ATT = ['registered', 'checked_in', 'checked_out'];

router.get('/events', async (req: AuthRequest, res) => {
  try {
    const { tenantId } = ctx(req);
    const identity = memberIdentity(req);
    // Include events that started within the last 6 hours so members can still
    // self check-in to a service that is currently underway.
    const since = new Date(Date.now() - 6 * 60 * 60 * 1000);
    const events = await db('events')
      .where({ tenantId })
      .andWhere('startTime', '>=', since)
      .orderBy('startTime', 'asc')
      .limit(100);

    const eventIds = events.map((e: any) => e.id);
    const countsByEvent: Record<string, number> = {};
    const mineByEvent: Record<string, any> = {};

    if (eventIds.length) {
      const countRows = await db('event_attendance')
        .where({ tenantId })
        .whereIn('eventId', eventIds)
        .whereIn('status', ACTIVE_ATT)
        .groupBy('eventId')
        .select('eventId')
        .count('id as count');
      for (const r of countRows as any[]) countsByEvent[r.eventId] = Number(r.count);

      const mine = await db('event_attendance')
        .where({ tenantId, memberId: identity })
        .whereIn('eventId', eventIds)
        .whereIn('status', ACTIVE_ATT);
      for (const a of mine as any[]) mineByEvent[a.eventId] = a;
    }

    const data = events.map((e: any) => ({
      ...e,
      registeredCount: countsByEvent[e.id] || 0,
      spotsLeft: e.capacity ? Math.max(0, Number(e.capacity) - (countsByEvent[e.id] || 0)) : null,
      myStatus: mineByEvent[e.id]?.status || null,
      myAttendanceId: mineByEvent[e.id]?.id || null,
      myCheckInCode: mineByEvent[e.id]?.checkInCode || null,
    }));
    res.json({ data });
  } catch (error) {
    console.error('Member events fetch error:', error);
    res.status(500).json({ error: 'Failed to load events' });
  }
});

// Register / RSVP for an event.
router.post('/events/:id/register', async (req: AuthRequest, res) => {
  try {
    const { tenantId } = ctx(req);
    const identity = memberIdentity(req);
    const event = await db('events').where({ id: req.params.id, tenantId }).first();
    if (!event) return res.status(404).json({ error: 'Event not found' });

    const existing = await db('event_attendance')
      .where({ tenantId, eventId: event.id, memberId: identity })
      .whereIn('status', ACTIVE_ATT)
      .first();
    if (existing) {
      return res.json({ success: true, alreadyRegistered: true, attendanceId: existing.id });
    }

    if (event.capacity) {
      const cnt = await db('event_attendance')
        .where({ tenantId, eventId: event.id })
        .whereIn('status', ACTIVE_ATT)
        .count('id as count')
        .first();
      if (Number(cnt?.count || 0) >= Number(event.capacity)) {
        return res.status(409).json({ error: 'This event is fully booked.' });
      }
    }

    const record = {
      tenantId,
      eventId: event.id,
      memberId: identity,
      status: 'registered',
      createdAt: new Date(),
    };
    const [insertedId] = await db('event_attendance').insert(record).returning('id');
    const id = typeof insertedId === 'object' ? insertedId.id : insertedId;
    res.status(201).json({ success: true, attendanceId: id });
  } catch (error) {
    console.error('Member event register error:', error);
    res.status(500).json({ error: 'Failed to register for this event' });
  }
});

// Cancel a registration (only while still 'registered').
router.post('/events/:id/cancel', async (req: AuthRequest, res) => {
  try {
    const { tenantId } = ctx(req);
    const identity = memberIdentity(req);
    const updated = await db('event_attendance')
      .where({ tenantId, eventId: req.params.id, memberId: identity, status: 'registered' })
      .update({ status: 'cancelled' });
    if (!updated) {
      return res.status(404).json({ error: 'No active registration found to cancel.' });
    }
    res.json({ success: true });
  } catch (error) {
    console.error('Member event cancel error:', error);
    res.status(500).json({ error: 'Failed to cancel your registration' });
  }
});

// Self check-in. Returns a short code the member can show to an usher.
router.post('/events/:id/checkin', async (req: AuthRequest, res) => {
  try {
    const { tenantId, user } = ctx(req);
    const identity = memberIdentity(req);
    const event = await db('events').where({ id: req.params.id, tenantId }).first();
    if (!event) return res.status(404).json({ error: 'Event not found' });

    const att = await db('event_attendance')
      .where({ tenantId, eventId: event.id, memberId: identity })
      .whereIn('status', ['registered', 'checked_in'])
      .first();
    const checkInCode = String(Math.floor(1000 + Math.random() * 9000));

    if (att) {
      if (att.status === 'checked_in') {
        return res.json({ success: true, checkInCode: att.checkInCode, alreadyCheckedIn: true });
      }
      await db('event_attendance').where({ id: att.id }).update({
        status: 'checked_in',
        checkInCode,
        checkInAt: new Date(),
        checkedInBy: user?.uid || null,
      });
      return res.json({ success: true, checkInCode });
    }

    const record = {
      tenantId,
      eventId: event.id,
      memberId: identity,
      status: 'checked_in',
      checkInCode,
      checkInAt: new Date(),
      checkedInBy: user?.uid || null,
      createdAt: new Date(),
    };
    const [insertedId] = await db('event_attendance').insert(record).returning('id');
    const id = typeof insertedId === 'object' ? insertedId.id : insertedId;
    res.status(201).json({ success: true, checkInCode, attendanceId: id });
  } catch (error) {
    console.error('Member self check-in error:', error);
    res.status(500).json({ error: 'Failed to check in' });
  }
});

/* ------------------------------------------------------------------ */
/* Profile (view + self-service edit, family links, member card)      */
/* ------------------------------------------------------------------ */

// Fields a member is allowed to edit about themselves. Admin-controlled fields
// (membershipStatus, approvalStatus, branchId, ministryId, familyId,
// membershipId, joinDate, notes, email) are intentionally excluded.
const SELF_EDITABLE = [
  'firstName',
  'lastName',
  'phone',
  'gender',
  'dateOfBirth',
  'maritalStatus',
  'anniversaryDate',
  'address',
  'occupation',
  'photoUrl',
];

function safeProfile(member: any, commPreferences: any) {
  if (!member) return null;
  const { photo, ...rest } = member;
  return { ...rest, hasPhoto: Boolean(photo), commPreferences };
}

router.get('/photo', async (req: AuthRequest, res) => {
  const { member } = ctx(req);
  if (!member?.photo) return res.status(404).json({ error: 'No profile picture has been uploaded.' });
  res.setHeader('Content-Type', member.photoMimeType || 'image/jpeg');
  res.setHeader('Cache-Control', 'private, no-cache');
  return res.send(Buffer.isBuffer(member.photo) ? member.photo : Buffer.from(member.photo));
});

router.get('/profile', async (req: AuthRequest, res) => {
  try {
    const { tenantId, user, member } = ctx(req);

    let family: any = null;
    let familyMembers: any[] = [];
    if (member?.familyId) {
      family = await db('families').where({ id: member.familyId, tenantId }).first();
      familyMembers = await excludeDeletedMembers(db('members')
        .where({ tenantId, familyId: member.familyId }), await memberSupportsSoftDelete(db))
        .whereNot({ id: member.id })
        .select('id', 'firstName', 'lastName', 'phone', 'email', 'gender', 'dateOfBirth');
    }

    let commPreferences: any = {};
    if (member?.commPreferences) {
      try {
        commPreferences = JSON.parse(member.commPreferences);
      } catch {
        commPreferences = {};
      }
    }

    const tenant = await db('tenants').where({ id: tenantId }).first();

    res.json({
      profile: safeProfile(member, commPreferences),
      account: { uid: user?.uid, name: user?.name, email: user?.email, role: user?.role },
      church: tenant ? { id: tenant.id, name: tenant.name, logo: toDataUrl(tenant.logoImage, tenant.logoMimeType) || tenant.logo || null } : null,
      family,
      familyMembers,
      hasMemberRecord: !!member,
    });
  } catch (error) {
    console.error('Member profile fetch error:', error);
    res.status(500).json({ error: 'Failed to load your profile' });
  }
});

router.put('/profile', async (req: AuthRequest, res) => {
  try {
    const { tenantId, user, member } = ctx(req);

    const updates: any = {};
    for (const k of SELF_EDITABLE) if (k in req.body) updates[k] = req.body[k];
    for (const key of ['dateOfBirth', 'anniversaryDate']) {
      if (!(key in updates)) continue;
      if (!updates[key]) updates[key] = null;
      else { const date = new Date(updates[key]); if (Number.isNaN(date.getTime())) return res.status(400).json({ error: 'Enter a valid date.' }); updates[key] = date; }
    }
    if ('photo' in req.body) {
      if (req.body.photo === null || req.body.photo === '') { updates.photo = null; updates.photoMimeType = null; updates.photoUrl = null; }
      else { const image = await decodeProfileImageDataUrl(req.body.photo); updates.photo = image.buffer; updates.photoMimeType = image.mimeType; updates.photoUrl = null; }
      updates.photoUpdatedAt = new Date();
    }
    if ('commPreferences' in req.body) {
      updates.commPreferences = JSON.stringify(req.body.commPreferences || {});
    }

    if (member) {
      await db('members').where({ id: member.id, tenantId }).update(updates);
      const fresh = await db('members').where({ id: member.id, tenantId }).first();
      let commPreferences: any = {};
      if (fresh?.commPreferences) {
        try {
          commPreferences = JSON.parse(fresh.commPreferences);
        } catch {
          commPreferences = {};
        }
      }
      return res.json({ success: true, profile: safeProfile(fresh, commPreferences) });
    }

    // No member record yet: create one for this user (pending admin approval).
    const record: any = {
      id: genId('member'),
      tenantId,
      email: user?.email || null,
      membershipStatus: 'active',
      approvalStatus: 'pending',
      joinDate: new Date(),
      createdAt: new Date(),
      ...updates,
    };
    if (!record.firstName) record.firstName = (user?.name || '').split(' ')[0] || 'Member';
    if (!record.lastName) record.lastName = (user?.name || '').split(' ').slice(1).join(' ') || '';
    await db.transaction(async trx => {
      record.membershipId = await allocateMemberId(trx, tenantId);
      await trx('members').insert(record);
      await trx('users').where({ uid: user.uid }).update({ memberId: record.id });
    });
    let commPreferences: any = {};
    if (record.commPreferences) {
      try {
        commPreferences = JSON.parse(record.commPreferences);
      } catch {
        commPreferences = {};
      }
    }
    res.status(201).json({ success: true, created: true, profile: safeProfile(record, commPreferences) });
  } catch (error) {
    if (error instanceof ImageValidationError) return res.status(error.status).json({ error: error.message });
    console.error('Member profile update error:', error);
    res.status(500).json({ error: 'Failed to update your profile' });
  }
});

/* ------------------------------------------------------------------ */
/* QR self check-in                                                    */
/* ------------------------------------------------------------------ */

/**
 * Record attendance by scanning the QR code displayed at the service.
 *
 * The member is identified from their own session, never from the QR code, so
 * scanning a code can only ever mark the person actually signed in. The event
 * lookup is scoped to the member's church, so a code leaked from another
 * congregation resolves to nothing.
 */
router.post('/attendance/scan', async (req: AuthRequest, res) => {
  try {
    const { tenantId, user } = ctx(req);
    const identity = memberIdentity(req);

    const raw = req.body?.payload ?? req.body?.code ?? '';
    const parsed = parseQrPayload(String(raw));
    if (!parsed) {
      return res.status(400).json({
        error: 'That does not look like an attendance code. Please scan the code shown at your service.',
      });
    }

    const event = await db('events').where({ id: parsed.eventId, tenantId }).first();
    if (!event) return res.status(404).json({ error: 'That attendance code is not for one of your church events.' });

    // A code is only good while the service is running. This is checked before
    // the token so an early arrival is told "not started yet" rather than the
    // misleading "that code is not valid".
    const window = checkEventQrWindow(event);
    if (!window.ok) {
      const message =
        window.reason === 'not_started'
          ? `${event.title} has not started yet. Attendance opens at ${window.startsAt ? new Date(window.startsAt).toLocaleString() : 'the start time'}.`
          : window.reason === 'ended'
            ? `${event.title} has already ended, so attendance is closed.`
            : 'Attendance is not open for this event.';
      return res.status(409).json({ error: message, reason: window.reason });
    }

    const check = checkQrToken(event, parsed.token);
    if (!check.ok) {
      // 410 for an expired code: the request was well-formed, the code is simply
      // no longer current, and the member should scan the refreshed one.
      if (check.reason === 'expired') {
        return res.status(410).json({
          error: 'That code has expired. Please scan the current code on the screen.',
          reason: 'expired',
        });
      }
      return res.status(400).json({
        error: 'That attendance code is not valid.',
        reason: check.reason,
      });
    }

    const now = new Date();
    const existing = await db('event_attendance')
      .where({ tenantId, eventId: event.id, memberId: identity })
      .first();

    if (existing) {
      // Already counted present: report success rather than an error, so a
      // second scan is reassuring instead of alarming.
      if (existing.present && existing.method === 'qr') {
        return res.json({
          success: true,
          alreadyRecorded: true,
          eventTitle: event.title,
          message: 'Your attendance was already recorded. Thank you!',
        });
      }
      await db('event_attendance').where({ id: existing.id }).update({
        present: true,
        method: 'qr',
        status: 'checked_in',
        checkInAt: now,
        checkedInBy: user?.uid || null,
      });
    } else {
      await db('event_attendance').insert({
        tenantId,
        eventId: event.id,
        memberId: identity,
        present: true,
        method: 'qr',
        status: 'checked_in',
        checkInAt: now,
        checkedInBy: user?.uid || null,
        createdAt: now,
      });
    }

    res.json({
      success: true,
      alreadyRecorded: false,
      eventId: event.id,
      eventTitle: event.title,
      message: `Attendance recorded for ${event.title}. Thank you!`,
    });
  } catch (error) {
    console.error('POST /attendance/scan error:', error);
    res.status(500).json({ error: 'Failed to record your attendance' });
  }
});

/** The member's own recent attendance history. */
router.get('/attendance/history', async (req: AuthRequest, res) => {
  try {
    const { tenantId } = ctx(req);
    const identity = memberIdentity(req);
    const limit = Math.min(Number(req.query.limit) || 25, 100);

    const rows = await db('event_attendance')
      .where({ 'event_attendance.tenantId': tenantId, 'event_attendance.memberId': identity })
      .leftJoin('events', function () { this.on('events.id', '=', 'event_attendance.eventId').andOn('events.tenantId', '=', 'event_attendance.tenantId'); })
      .select(
        'event_attendance.id',
        'event_attendance.eventId',
        'event_attendance.present',
        'event_attendance.method',
        'event_attendance.status',
        'event_attendance.checkInAt',
        'events.title as eventTitle',
        'events.startTime as eventStartTime',
      )
      .orderBy('event_attendance.checkInAt', 'desc')
      .limit(limit);

    res.json({ data: rows, total: rows.length });
  } catch (error) {
    console.error('GET /attendance/history error:', error);
    res.status(500).json({ error: 'Failed to load your attendance history' });
  }
});

export default router;
