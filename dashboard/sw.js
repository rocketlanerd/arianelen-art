// Service Worker: zeigt Push-Benachrichtigungen für neue Mails an, auch wenn das Dashboard geschlossen ist.
// Absichtlich ohne Offline-Cache, damit Updates der Website sofort ankommen.

self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (event) => event.waitUntil(self.clients.claim()));

self.addEventListener('push', (event) => {
  let data = {};
  try { data = event.data ? event.data.json() : {}; } catch { data = { body: event.data && event.data.text() }; }
  event.waitUntil(self.registration.showNotification(data.title || 'Neue Mail', {
    body: data.body || '',
    tag: data.tag || 'mail',
    icon: '/assets/icon-192.png',
    badge: '/assets/badge-96.png',
    data: { url: data.url || '/dashboard/#mails' },
  }));
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const url = new URL(event.notification.data?.url || '/dashboard/#mails', self.location.origin).href;
  event.waitUntil((async () => {
    const wins = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    for (const w of wins) {
      if (new URL(w.url).pathname.startsWith('/dashboard/')) {
        await w.focus();
        return w.navigate(url);
      }
    }
    return self.clients.openWindow(url);
  })());
});
