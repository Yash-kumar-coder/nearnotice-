const CACHE_NAME = 'nearnotice-static-v3';
const STATIC = [
  '/index.html', '/manifest.webmanifest', '/manifest.json', '/favicon.svg',
  '/logo.png', '/icon.svg', '/icon-192.png', '/icon-512.png',
];
const STATIC_DESTINATIONS = new Set(['script', 'style', 'image', 'font', 'manifest', 'worker']);

function cacheable(response) {
  return response.ok && !response.redirected && !/\b(private|no-store)\b/i.test(response.headers.get('Cache-Control') || '');
}

self.addEventListener('install', (event) => {
  event.waitUntil((async () => {
    const cache = await caches.open(CACHE_NAME);
    await Promise.allSettled(STATIC.map(async (path) => {
      const response = await fetch(new Request(path, { credentials: 'omit', cache: 'reload' }));
      if (cacheable(response)) await cache.put(path, response);
    }));
    await self.skipWaiting();
  })());
});

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    for (const name of await caches.keys()) {
      if (name !== CACHE_NAME && name.startsWith('nearnotice-')) await caches.delete(name);
    }
    await self.clients.claim();
  })());
});

self.addEventListener('fetch', (event) => {
  const { request } = event;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin || request.method !== 'GET' ||
      request.headers.has('Authorization') || request.headers.has('apikey')) return;

  if (request.mode === 'navigate' &&
      !/^\/(?:api|auth|rest|storage|realtime|feed|geocode|health|docs|notices|reports|support\/tickets)(?:\/|$)/.test(url.pathname)) {
    event.respondWith(fetch(request).catch(async () => {
      const cache = await caches.open(CACHE_NAME);
      return await cache.match('/index.html') ?? new Response('NearNotice is offline.', { status: 503 });
    }));
    return;
  }

  if (url.search || !STATIC_DESTINATIONS.has(request.destination) ||
      !(STATIC.includes(url.pathname) || /^\/assets\/[\w.-]+\.(?:js|css|png|jpe?g|svg|webp|woff2?)$/.test(url.pathname))) return;

  event.respondWith((async () => {
    const cache = await caches.open(CACHE_NAME);
    const cached = await cache.match(request);
    if (cached) return cached;
    const response = await fetch(new Request(request, { credentials: 'omit' }));
    if (cacheable(response)) await cache.put(request, response.clone());
    return response;
  })());
});

self.addEventListener('message', (event) => {
  if (event.data?.type === 'SKIP_WAITING') self.skipWaiting();
});
