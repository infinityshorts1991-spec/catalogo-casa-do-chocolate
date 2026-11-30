'use strict';

const CACHE_NAME = 'autonmax-vnext-shell-__BUILD_ID__';
const APP_SHELL_ASSETS = [
  './',
  './index.html',
  './manifest.webmanifest',
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => cache.addAll(APP_SHELL_ASSETS)).catch(() => {})
  );
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(
        keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k))
      )
    ).then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;

  const url = new URL(req.url);
  if (url.origin !== self.location.origin) {
    return;
  }

  const normPath = url.pathname.replace(/\/{2,}/g, '/').toLowerCase();
  if (
    normPath === '/api' ||
    normPath.startsWith('/api/') ||
    normPath === '/health' ||
    normPath === '/loja' ||
    normPath.startsWith('/loja/') ||
    normPath === '/storefront' ||
    normPath.startsWith('/storefront/') ||
    normPath === '/media' ||
    normPath.startsWith('/media/')
  ) {
    return;
  }

  // Network-First: always fetch fresh UI from server when online, falling back to cache only offline.
  event.respondWith(
    fetch(req, { cache: 'no-store' })
      .then((networkRes) => {
        if (networkRes && networkRes.ok && url.origin === self.location.origin) {
          const clone = networkRes.clone();
          caches.open(CACHE_NAME).then((cache) => cache.put(req, clone));
        }
        return networkRes;
      })
      .catch(() => caches.match(req))
  );
});
