import { randomUUID } from 'node:crypto';
import * as webpush from 'web-push';
import db from './db';
import { decryptSecret, encryptSecret } from './crypto';

/**
 * Web Push notifications.
 *
 * Standards-based Web Push (VAPID) works in Chrome/Edge/Firefox on Android and
 * desktop, and in Safari 16.4+ on iOS when the app has been added to the Home
 * Screen (Apple's requirement for any web push). The VAPID key pair is
 * generated once and persisted encrypted in `system_settings` unless the
 * deployment supplies VAPID_PUBLIC_KEY / VAPID_PRIVATE_KEY in the environment.
 */

export interface PushPayload {
  title: string;
  body: string;
  url?: string;
  tag?: string;
  taskId?: string;
  data?: Record<string, unknown>;
}

type VapidConfig = { publicKey: string; privateKey: string; subject: string };

let cachedVapid: VapidConfig | null = null;

const vapidSubject = () => process.env.VAPID_SUBJECT || 'mailto:support@ecclesiagh.com';

export async function getVapidConfig(): Promise<VapidConfig> {
  if (cachedVapid) return cachedVapid;

  const envPublic = process.env.VAPID_PUBLIC_KEY;
  const envPrivate = process.env.VAPID_PRIVATE_KEY;
  if (envPublic && envPrivate) {
    cachedVapid = { publicKey: envPublic, privateKey: envPrivate, subject: vapidSubject() };
    return cachedVapid;
  }

  try {
    const row = await db('system_settings').where({ key: 'web_push_vapid' }).first();
    if (row?.value) {
      const stored = typeof row.value === 'string' ? JSON.parse(row.value) : row.value;
      if (stored?.publicKey && stored?.privateKey) {
        cachedVapid = {
          publicKey: String(stored.publicKey),
          privateKey: decryptSecret(String(stored.privateKey)),
          subject: String(stored.subject || vapidSubject()),
        };
        return cachedVapid;
      }
    }
  } catch (error) {
    console.warn('[push] Could not read stored VAPID keys:', (error as Error).message);
  }

  const keys = webpush.generateVAPIDKeys();
  const subject = vapidSubject();
  try {
    const value = JSON.stringify({
      publicKey: keys.publicKey,
      privateKey: encryptSecret(keys.privateKey),
      subject,
    });
    const existing = await db('system_settings').where({ key: 'web_push_vapid' }).first();
    if (existing) {
      await db('system_settings').where({ key: 'web_push_vapid' }).update({ value, updatedAt: new Date() });
    } else {
      await db('system_settings').insert({ key: 'web_push_vapid', value, updatedAt: new Date() });
    }
  } catch (error) {
    console.warn('[push] Could not persist generated VAPID keys:', (error as Error).message);
  }
  cachedVapid = { publicKey: keys.publicKey, privateKey: keys.privateKey, subject };
  return cachedVapid;
}

/** The public half only -- safe to hand to the browser for pushManager.subscribe. */
export async function getVapidPublicKey(): Promise<string> {
  return (await getVapidConfig()).publicKey;
}

/** Store/replace a browser push subscription for one signed-in account. */
export async function savePushSubscription(input: {
  tenantId: string;
  userId: string;
  endpoint: string;
  p256dh: string;
  auth: string;
  userAgent?: string | null;
}): Promise<string> {
  const now = new Date();
  const existing = await db('push_subscriptions').where({ endpoint: input.endpoint }).first();
  if (existing) {
    await db('push_subscriptions').where({ id: existing.id }).update({
      tenantId: input.tenantId,
      userId: input.userId,
      p256dh: input.p256dh,
      auth: input.auth,
      userAgent: input.userAgent || existing.userAgent || null,
      updatedAt: now,
    });
    return existing.id;
  }
  const id = `push_${randomUUID()}`;
  await db('push_subscriptions').insert({
    id,
    tenantId: input.tenantId,
    userId: input.userId,
    endpoint: input.endpoint,
    p256dh: input.p256dh,
    auth: input.auth,
    userAgent: input.userAgent || null,
    createdAt: now,
    updatedAt: now,
  });
  return id;
}

export async function removePushSubscription(userId: string, endpoint?: string): Promise<number> {
  let query = db('push_subscriptions').where({ userId });
  if (endpoint) query = query.where({ endpoint });
  return query.del();
}

/**
 * Send one payload to every device subscribed by this account.
 *
 * Returns the number accepted by the push service. Gone/expired subscriptions
 * (404/410) are removed so the table does not accumulate dead endpoints.
 */
export async function sendPushToUser(
  userId: string,
  payload: PushPayload,
  tenantId?: string,
): Promise<number> {
  if (!userId) return 0;
  try {
    let query = db('push_subscriptions').where({ userId });
    if (tenantId) query = query.where({ tenantId });
    const subscriptions = await query;
    if (!subscriptions.length) return 0;

    const config = await getVapidConfig();
    let sent = 0;
    for (const sub of subscriptions as any[]) {
      try {
        await webpush.sendNotification(
          { endpoint: sub.endpoint, keys: { p256dh: sub.p256dh, auth: sub.auth } },
          JSON.stringify(payload),
          {
            TTL: 86400,
            urgency: 'high',
            vapidDetails: {
              subject: config.subject,
              publicKey: config.publicKey,
              privateKey: config.privateKey,
            },
          },
        );
        sent += 1;
      } catch (error: any) {
        const status = Number(error?.statusCode || 0);
        if (status === 404 || status === 410) {
          await db('push_subscriptions').where({ id: sub.id }).delete().catch(() => undefined);
        } else {
          console.warn(`[push] Delivery failed for ${userId}:`, error?.message || error);
        }
      }
    }
    return sent;
  } catch (error) {
    console.warn('[push] Could not send notification:', (error as Error).message);
    return 0;
  }
}

export async function sendPushToUsers(
  userIds: string[],
  payload: PushPayload,
  tenantId?: string,
): Promise<number> {
  const unique = [...new Set((userIds || []).filter(Boolean))];
  let total = 0;
  for (const userId of unique) {
    total += await sendPushToUser(userId, payload, tenantId);
  }
  return total;
}

/** Active accounts in one church that hold any of the supplied roles. */
export async function pushToTenantRoles(
  tenantId: string,
  roles: string[],
  payload: PushPayload,
  options: { excludeUserId?: string | null } = {},
): Promise<number> {
  if (!tenantId || !roles.length) return 0;
  try {
    let query = db('users')
      .where({ tenantId })
      .whereIn('role', roles)
      .where(function () {
        this.whereNull('status').orWhere('status', 'active');
      })
      .select('uid');
    if (options.excludeUserId) query = query.whereNot({ uid: String(options.excludeUserId) });
    const rows = await query;
    return sendPushToUsers(rows.map((row: any) => String(row.uid)), payload, tenantId);
  } catch (error) {
    console.warn('[push] Could not resolve role recipients:', (error as Error).message);
    return 0;
  }
}

/** Account linked to a member profile, if one is active. */
export async function pushToMember(
  tenantId: string,
  member: any,
  payload: PushPayload,
  options: { excludeUserId?: string | null } = {},
): Promise<number> {
  if (!tenantId || !member) return 0;
  try {
    let query = db('users')
      .where({ tenantId })
      .where(function () {
        if (member.portalUserUid) this.where('uid', String(member.portalUserUid));
        if (member.id) this.orWhere('memberId', String(member.id));
        if (member.email) this.orWhereRaw('lower(email) = ?', [String(member.email).toLowerCase()]);
        if (!member.portalUserUid && !member.id && !member.email) this.whereRaw('1 = 0');
      })
      .where(function () {
        this.whereNull('status').orWhere('status', 'active');
      })
      .select('uid');
    if (options.excludeUserId) query = query.whereNot({ uid: String(options.excludeUserId) });
    const rows = await query;
    return sendPushToUsers(rows.map((row: any) => String(row.uid)), payload, tenantId);
  } catch (error) {
    console.warn('[push] Could not resolve member recipient:', (error as Error).message);
    return 0;
  }
}

/** Human wording used in task notifications: "due today", "due tomorrow", etc. */
export function dueDatePhrase(dueDate: Date | string | null | undefined, now = new Date()): string {
  if (!dueDate) return 'no due date';
  const due = new Date(dueDate);
  if (Number.isNaN(due.getTime())) return 'no due date';
  const startOfDay = (d: Date) => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  const days = Math.round((startOfDay(due) - startOfDay(now)) / 86400000);
  if (days < 0) return `overdue since ${due.toLocaleDateString(undefined, { month: 'short', day: 'numeric' })}`;
  if (days === 0) return 'due today';
  if (days === 1) return 'due tomorrow';
  return `due ${due.toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric' })}`;
}
