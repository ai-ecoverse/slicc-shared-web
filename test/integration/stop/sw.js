self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (event) => event.waitUntil(self.clients.claim()));
const held = [];
self.addEventListener('fetch', (event) => {
  if (new URL(event.request.url).pathname !== '/exhaust') return;
  setTimeout(() => {
    for (;;) held.push(new Array(1e5).fill(held.length));
  }, 1000);
  event.respondWith(new Response('exhausting'));
});
