/**
 * لمسة نور — Service Worker (PWA Shell Caching)
 * Network-first with HTTP cache revalidation so updates land immediately,
 * with clean offline fallback. Never caches /api/* or intercepts /video/* streams.
 */

const CACHE_NAME = 'lamsat-noor-v13';
const APP_SHELL = [
  '/',
  '/index.html',
  '/video.html',
  '/styles.css?v=13',
  '/manifest.webmanifest',
  '/assets/icon.svg',
  '/assets/icon-192.png',
  '/assets/icon-512.png',
  '/assets/video-poster.jpg',
  '/src/app.js?v=13',
  '/src/video-player.js?v=10',
  '/src/laser-scanner-engine.js',
  '/src/vision-engine.js?v=13',
  '/src/arabic-voice-coach.js?v=13',
  '/src/safety-storage.js',
  '/src/screen-wake-lock.js',
  '/agent_skills/arabic-web-speech/arabic-speech-config.js',
  '/agent_skills/arabic-web-speech/arabic-speech-matching.js',
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches
      .open(CACHE_NAME)
      .then((cache) =>
        Promise.all(
          APP_SHELL.map((url) =>
            fetch(new Request(url, { cache: 'reload' }))
              .then((res) => (res.ok ? cache.put(url, res) : null))
              .catch(() => null)
          )
        )
      )
      .catch(() => {})
  );
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k)))
    )
  );
  self.clients.claim();
});

self.addEventListener('fetch', (event) => {
  const { request } = event;
  if (request.method !== 'GET') return;

  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;
  if (url.pathname.startsWith('/api/')) return;
  // Never intercept video streaming (HTTP Range / 206 Partial Content)
  if (url.pathname.startsWith('/video/')) return;

  const shouldRevalidate =
    request.mode === 'navigate' ||
    /\.(html|js|css|webmanifest)$/i.test(url.pathname) ||
    url.pathname === '/';

  event.respondWith(
    fetch(request, shouldRevalidate ? { cache: 'no-cache' } : undefined)
      .then((response) => {
        if (response && response.status === 200 && response.type === 'basic') {
          const clone = response.clone();
          caches.open(CACHE_NAME).then((cache) => cache.put(request, clone)).catch(() => {});
        }
        return response;
      })
      .catch(() =>
        caches.match(request).then((hit) => {
          if (hit) return hit;
          if (request.mode === 'navigate') return caches.match('/index.html');
          return new Response('', { status: 503, statusText: 'Offline' });
        })
      )
  );
});
