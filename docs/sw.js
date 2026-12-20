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
const CACHE = 'route-tracker-v5';

const SHELL = [
  './',
  './index.html',
  './css/style.css',
  './js/app.js',
  './js/version.js',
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

  // Файл версии всегда берём из сети. Иначе проверка обновлений сравнивала бы
  // сервер с его же закэшированной копией и всегда говорила «версия свежая» —
  // именно из-за этого старая версия могла оставаться на телефоне незамеченной.
  if (url.pathname.endsWith('/js/version.js')) {
    event.respondWith(
      fetch(request).catch(() => caches.match(request).then(
        (cached) => cached || new Response('', { status: 503 })))
    );
    return;
  }

  // Стратегия «сначала кэш, но с обновлением в фоне» (stale-while-revalidate):
  // страница открывается мгновенно из кэша, а свежая копия тихо скачивается
  // и кладётся в кэш — значит, при следующем открытии версия уже новая.
  //
  // Раньше здесь был чистый «сначала кэш»: пользователь мог неделями видеть
  // старую версию и не понимать, обновилось ли приложение.
  event.respondWith(
    caches.match(request).then((cached) => {
      const fromNetwork = fetch(request)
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
          return cached || new Response('Нет соединения', { status: 503, statusText: 'Offline' });
        });

      // Есть кэш — отдаём сразу, обновление идёт в фоне.
      if (cached) return cached;
      return fromNetwork;
    })
  );
});
