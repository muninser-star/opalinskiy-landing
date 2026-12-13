const cachePrefix = 'family-menu-offline-';
const cacheName = cachePrefix + 'v1';
const offlinePage = new URL('offline.html', self.registration.scope);

self.addEventListener('install', event => {
  event.waitUntil((async () => {
    const cache = await caches.open(cacheName);
    await cache.add(new Request(offlinePage, { cache: 'reload', credentials: 'omit' }));
    await self.skipWaiting();
  })());
});

self.addEventListener('activate', event => {
  event.waitUntil((async () => {
    const names = await caches.keys();
    await Promise.all(names
      .filter(name => name.startsWith(cachePrefix) && name !== cacheName)
      .map(name => caches.delete(name)));
    await self.clients.claim();
  })());
});

self.addEventListener('fetch', event => {
  const request = event.request;
  if (request.method !== 'GET' || request.mode !== 'navigate') return;

  const url = new URL(request.url);
  if (url.origin !== offlinePage.origin ||
      (url.pathname !== '/menu/' && url.pathname !== '/menu/index.html')) return;

  event.respondWith(fetch(request, { cache: 'no-cache' }).catch(async () => {
    const cache = await caches.open(cacheName);
    return (await cache.match(offlinePage)) || Response.error();
  }));
});
