/* EpaChurch Web Push service worker.
 * Shows task/event notifications and opens the relevant in-app page on tap.
 * No caching of app data is done here, so attendance/records still require a
 * live authenticated session.
 */
self.addEventListener('install', () => {
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(self.clients.claim());
});

self.addEventListener('push', (event) => {
  let payload = {};
  try {
    payload = event.data ? event.data.json() : {};
  } catch (e) {
    payload = { title: 'EpaChurch', body: event.data ? event.data.text() : '' };
  }
  const title = payload.title || 'EpaChurch';
  const options = {
    body: payload.body || '',
    icon: '/icon-192.png',
    badge: '/icon-192.png',
    tag: payload.tag || undefined,
    renotify: Boolean(payload.tag),
    data: {
      url: payload.url || '/',
      taskId: payload.taskId || null,
      eventId: payload.eventId || null,
    },
  };
  event.waitUntil(self.registration.showNotification(title, options));
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const url = (event.notification.data && event.notification.data.url) || '/';
  event.waitUntil(
    (async () => {
      const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
      for (const client of windows) {
        try {
          const target = new URL(url, self.location.origin);
          const current = new URL(client.url);
          if (current.origin === self.location.origin) {
            await client.focus();
            if ('navigate' in client) {
              try {
                await client.navigate(target.href);
              } catch (e) {
                /* navigation may be refused; the focused window is still useful */
              }
            }
            return;
          }
        } catch (e) {
          /* try the next window */
        }
      }
      if (self.clients.openWindow) await self.clients.openWindow(url);
    })(),
  );
});
