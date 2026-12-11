// 🔔 Postou — avisos da Joy no celular (Web Push). Só mostra o recado e abre o Postou ao tocar.
self.addEventListener('install', e => self.skipWaiting());
self.addEventListener('activate', e => e.waitUntil(self.clients.claim()));
self.addEventListener('push', e => {
  let d = {};
  try { d = e.data ? e.data.json() : {}; } catch (_) { d = { body: e.data ? e.data.text() : '' }; }
  e.waitUntil(self.registration.showNotification(d.title || 'Joy · Postou ✈️', {
    body: d.body || 'Tenho um recadinho pra você 💜',
    icon: 'joy-192.png', badge: 'joy-192.png', tag: d.tag || 'postou-joy',
    data: { url: d.url || './' }
  }));
});
self.addEventListener('notificationclick', e => {
  e.notification.close();
  const url = (e.notification.data && e.notification.data.url) || './';
  e.waitUntil(self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(ls => {
    for (const c of ls) { if ('focus' in c) { c.navigate ? c.navigate(url) : 0; return c.focus(); } }
    return self.clients.openWindow(url);
  }));
});
