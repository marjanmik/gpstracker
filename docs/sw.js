/**
 * Service worker: кэширует оболочку приложения, чтобы оно открывалось без сети.
 *
 * Трек и отчёты живут в IndexedDB, а не здесь, поэтому кэш можно смело
 * обновлять — данные пользователя при этом не теряются.
 */

/**
 * ВАЖНО: при изменении любого файла оболочки поднимайте версию кэша.
 * Стратегия — «сначала кэш», поэтому без этого у пользователей,
 * уже открывавших приложение, останется старая версия кода.
 */
const CACHE = 'route-tracker-v3';

const SHELL = [
  './',
  './index.html',
  './css/style.css',
  './js/app.js',
  './js/geo.js',
  './js/format.js',
  './js/session.js',
  './js/report.js',
  './js/render.js',
  './js/csv.js',
  './js/storage.js',
  './js/geocoder.js',
  './js/tracker.js',
  './manifest.webmanifest',
  './icons/icon-192.png',
  './icons/icon-512.png',
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE)
      // Отдельные файлы могут отсутствовать — установку из-за этого не срываем.
      .then((cache) => Promise.allSettled(SHELL.map((url) => cache.add(url))))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const { request } = event;
  if (request.method !== 'GET') return;

  const url = new URL(request.url);

  // Запросы к сервису геокодирования через кэш не пропускаем:
  // у него свои правила и лимиты.
  if (url.origin !== self.location.origin) return;

  // Стратегия «сначала кэш»: приложение должно открываться мгновенно и офлайн.
  event.respondWith(
    caches.match(request).then((cached) => {
      if (cached) return cached;
      return fetch(request)
        .then((response) => {
          if (response.ok && response.type === 'basic') {
            const copy = response.clone();
            caches.open(CACHE).then((cache) => cache.put(request, copy)).catch(() => {});
          }
          return response;
        })
        .catch(() => {
          // Офлайн и файла нет в кэше — для навигации отдаём главную страницу.
          if (request.mode === 'navigate') return caches.match('./index.html');
          return new Response('Нет соединения', { status: 503, statusText: 'Offline' });
        });
    })
  );
});
