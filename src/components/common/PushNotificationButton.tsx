import React, { useEffect, useState } from 'react';
import {
  Alert,
  Button,
  Dialog,
  DialogActions,
  DialogContent,
  DialogTitle,
  IconButton,
  Stack,
  Tooltip,
  Typography,
} from '@mui/material';
import { BellRing } from 'lucide-react';
import api from '../../services/api';

function urlBase64ToUint8Array(base64String: string): Uint8Array {
  const padding = '='.repeat((4 - (base64String.length % 4)) % 4);
  const base64 = (base64String + padding).replace(/-/g, '+').replace(/_/g, '/');
  const rawData = window.atob(base64);
  const outputArray = new Uint8Array(rawData.length);
  for (let i = 0; i < rawData.length; ++i) outputArray[i] = rawData.charCodeAt(i);
  return outputArray;
}

/**
 * Turn on Web Push notifications for this account and device.
 *
 * Works in Chrome/Edge/Firefox on Android and desktop. On iPhone/iPad, Safari
 * 16.4+ supports Web Push only after the app is added to the Home Screen; the
 * dialog explains that when the browser is not running as an installed app.
 */
export default function PushNotificationButton() {
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [supported, setSupported] = useState(true);
  const [enabled, setEnabled] = useState(false);
  const [message, setMessage] = useState('');
  const [severity, setSeverity] = useState<'success' | 'error' | 'info'>('info');

  const isIos = typeof navigator !== 'undefined' && /iPad|iPhone|iPod/.test(navigator.userAgent);
  const isStandalone =
    typeof window !== 'undefined' &&
    (window.matchMedia?.('(display-mode: standalone)').matches || Boolean((navigator as any).standalone));

  useEffect(() => {
    const canPush =
      typeof navigator !== 'undefined' &&
      'serviceWorker' in navigator &&
      'PushManager' in window &&
      'Notification' in window;
    setSupported(canPush);
    if (!canPush) return;
    navigator.serviceWorker
      .register('/push-sw.js')
      .then(() => navigator.serviceWorker.ready)
      .then((reg) => reg.pushManager.getSubscription())
      .then((sub) => setEnabled(Boolean(sub)))
      .catch(() => undefined);
  }, []);

  const enable = async () => {
    setBusy(true);
    setMessage('');
    try {
      if (!supported) throw new Error('This browser does not support push notifications.');
      if (Notification.permission === 'denied') {
        throw new Error('Notifications are blocked for this site. Allow them in your browser settings, then try again.');
      }
      const permission =
        Notification.permission === 'granted' ? 'granted' : await Notification.requestPermission();
      if (permission !== 'granted') throw new Error('Notification permission was not granted.');

      const registration = await navigator.serviceWorker.register('/push-sw.js');
      const ready = await navigator.serviceWorker.ready;
      const { data } = await api.get('/notifications/vapid-key');
      if (!data?.publicKey) throw new Error('Push notifications are not configured on the server yet.');

      let subscription = await ready.pushManager.getSubscription();
      if (!subscription) {
        subscription = await ready.pushManager.subscribe({
          userVisibleOnly: true,
          applicationServerKey: urlBase64ToUint8Array(data.publicKey),
        });
      }
      await api.post('/notifications/subscribe', { subscription: subscription.toJSON() });
      void registration;
      setEnabled(true);
      setSeverity('success');
      setMessage('Push notifications are enabled on this device.');
    } catch (e: any) {
      setSeverity('error');
      setMessage(e?.response?.data?.error || e?.message || 'Could not enable push notifications.');
    } finally {
      setBusy(false);
    }
  };

  const disable = async () => {
    setBusy(true);
    setMessage('');
    try {
      const ready = await navigator.serviceWorker.ready;
      const subscription = await ready.pushManager.getSubscription();
      if (subscription) {
        await api.post('/notifications/unsubscribe', { endpoint: subscription.endpoint });
        await subscription.unsubscribe();
      }
      setEnabled(false);
      setSeverity('info');
      setMessage('Push notifications are turned off on this device.');
    } catch (e: any) {
      setSeverity('error');
      setMessage(e?.response?.data?.error || e?.message || 'Could not turn off notifications.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <Tooltip title="Push notifications">
        <IconButton aria-label="Push notifications" onClick={() => { setOpen(true); setMessage(''); }}>
          <BellRing size={19} />
        </IconButton>
      </Tooltip>
      <Dialog open={open} onClose={() => { if (!busy) setOpen(false); }} fullWidth maxWidth="xs">
        <DialogTitle>Push notifications</DialogTitle>
        <DialogContent>
          <Stack spacing={2} sx={{ mt: 1 }}>
            {message && <Alert severity={severity}>{message}</Alert>}
            {!supported && (
              <Alert severity="info">
                This browser does not support push notifications. On iPhone or iPad, open this site in Safari, tap
                Share → <strong>Add to Home Screen</strong>, open the installed app (iOS 16.4 or later) and enable
                notifications here.
              </Alert>
            )}
            {supported && isIos && !isStandalone && (
              <Alert severity="info">
                On iPhone/iPad, notifications work after adding this app to the Home Screen: tap Share →{' '}
                <strong>Add to Home Screen</strong>, open it from there, and enable notifications again.
              </Alert>
            )}
            {supported && (
              <Alert severity={enabled ? 'success' : 'info'}>
                {enabled
                  ? 'This device is subscribed. Tasks, events, prayers, giving, dues and church updates will appear as push notifications.'
                  : 'Enable notifications to receive task assignments, event changes, prayer updates, giving and dues alerts, and other updates relevant to your role.'}
              </Alert>
            )}
            <Typography variant="body2" color="text.secondary">
              Notifications relevant to your role open the matching page in your workspace. The browser asks for notification permission the first time you enable them.
            </Typography>
          </Stack>
        </DialogContent>
        <DialogActions>
          <Button disabled={busy} onClick={() => setOpen(false)}>Close</Button>
          {supported && enabled && (
            <Button disabled={busy} color="error" onClick={disable}>Turn off</Button>
          )}
          {supported && !enabled && (
            <Button disabled={busy} variant="contained" onClick={enable}>{busy ? 'Enabling…' : 'Enable notifications'}</Button>
          )}
        </DialogActions>
      </Dialog>
    </>
  );
}
