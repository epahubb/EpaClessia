import { Router, Response, NextFunction } from 'express';
import db from '../lib/db';
import type { AuthRequest } from '../middleware/auth';
import {
  getVapidPublicKey,
  savePushSubscription,
  removePushSubscription,
} from '../lib/push';

const router = Router();

router.use(async (req: AuthRequest, res: Response, next: NextFunction) => {
  try {
    const dbUser = await db('users').where({ uid: req.user?.uid }).first();
    if (!dbUser) return res.status(401).json({ error: 'User not found' });
    const tenantId = dbUser.tenantId || req.user?.tenantId || null;
    if (!tenantId) return res.status(400).json({ error: 'No church is associated with this account.' });
    (req as any).dbUser = dbUser;
    (req as any).tenantId = tenantId;
    next();
  } catch (error) {
    console.error('Notifications context error:', error);
    res.status(500).json({ error: 'Could not load notification settings.' });
  }
});

/** Public VAPID key the browser needs to open a push subscription. */
router.get('/vapid-key', async (_req: AuthRequest, res: Response) => {
  try {
    res.json({ publicKey: await getVapidPublicKey() });
  } catch (error) {
    console.error('GET /notifications/vapid-key error:', error);
    res.status(500).json({ error: 'Push notifications are not available right now.' });
  }
});

router.get('/status', async (req: AuthRequest, res: Response) => {
  try {
    const rows = await db('push_subscriptions')
      .where({ userId: req.user!.uid, tenantId: (req as any).tenantId })
      .select('id', 'endpoint', 'updatedAt');
    res.json({ supported: true, subscribed: rows.length > 0, devices: rows.length });
  } catch (error) {
    res.json({ supported: false, subscribed: false, devices: 0 });
  }
});

router.post('/subscribe', async (req: AuthRequest, res: Response) => {
  try {
    const subscription = req.body?.subscription || req.body || {};
    const endpoint = String(subscription?.endpoint || '').trim();
    const p256dh = String(subscription?.keys?.p256dh || '').trim();
    const auth = String(subscription?.keys?.auth || '').trim();
    if (!endpoint || !p256dh || !auth) {
      return res.status(400).json({ error: 'The browser did not return a complete push subscription.' });
    }
    if (!/^https:\/\//i.test(endpoint)) {
      return res.status(400).json({ error: 'Push subscription endpoint must be HTTPS.' });
    }
    if (endpoint.length > 500 || p256dh.length > 255 || auth.length > 255) {
      return res.status(400).json({ error: 'Invalid push subscription.' });
    }

    await savePushSubscription({
      tenantId: (req as any).tenantId,
      userId: req.user!.uid,
      endpoint,
      p256dh,
      auth,
      userAgent: typeof req.headers['user-agent'] === 'string' ? req.headers['user-agent'] : null,
    });
    res.json({ success: true, message: 'Push notifications enabled on this device.' });
  } catch (error) {
    console.error('POST /notifications/subscribe error:', error);
    res.status(500).json({ error: 'Could not save this notification subscription.' });
  }
});

router.post('/unsubscribe', async (req: AuthRequest, res: Response) => {
  try {
    const endpoint = req.body?.endpoint ? String(req.body.endpoint) : undefined;
    await removePushSubscription(req.user!.uid, endpoint);
    res.json({ success: true, message: 'Push notifications turned off on this device.' });
  } catch (error) {
    console.error('POST /notifications/unsubscribe error:', error);
    res.status(500).json({ error: 'Could not update notification settings.' });
  }
});

export default router;
