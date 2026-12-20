/**
 * Связующий код: экраны, кнопки, фоновая дозагрузка адресов.
 */

import {
  newSession, pauseSession, resumeSession, finishSession,
  isFinished, activeDurationMs,
} from './session.js';
import { totalDistanceM } from './geo.js';
import { buildReport, pointsNeedingAddress } from './report.js';
import { reportTableHtml } from './render.js';
import { APP_VERSION, VERSION_NOTES, versionLabel } from './version.js';
import { buildCsv, buildTextReport } from './csv.js';
import { Geocoder } from './geocoder.js';
import { Tracker } from './tracker.js';
import * as store from './storage.js';
import * as fmt from './format.js';

// ------------------------------------------------------------------ Состояние

let session = null;
let report = null;
let settings = store.loadSettings();
let geocoder = new Geocoder(settings);
let geocodeTimer = null;
let geocoding = false;
let saveTimer = null;

// -------------------------------------------------------------------- Утилиты

const $ = (id) => document.getElementById(id);

function showScreen(name) {
  for (const el of document.querySelectorAll('.screen')) el.classList.remove('active');
  const target = $('screen-' + name);
  if (target) target.classList.add('active');
  window.scrollTo(0, 0);
}

function showAlert(message, kind = 'warn') {
  const box = $('alert-box');
  if (!message) {
    box.classList.add('hidden');
    return;
  }
  box.textContent = message;
  box.classList.remove('hidden');
}

/** Сбрасывает предупреждение, когда ситуация исправилась. */
function clearAlert() {
  $('alert-box').classList.add('hidden');
}

function setText(id, value) {
  const el = $(id);
  if (el) el.textContent = value;
}

function setEnabled(id, enabled) {
  const el = $(id);
  if (el) el.disabled = !enabled;
}

// -------------------------------------------------------------------- Рендер

function render() {
  const state = tracker.state();

  // Кнопки
  setEnabled('btn-start', !state.tracking);
  setEnabled('btn-pause', state.tracking && !state.paused);
  setEnabled('btn-resume', state.tracking && state.paused);
  setEnabled('btn-finish', state.tracking);

  // Статус
  const dot = $('state-dot');
  dot.className = 'dot ' + (!state.tracking ? 'dot-idle' : state.paused ? 'dot-paused' : 'dot-active');
  setText('state-text',
    !state.tracking ? 'Маршрут не начат' : state.paused ? 'Пауза' : 'Запись маршрута');

  // Показатели
  setText('distance', fmt.km(state.distanceM) + ' км');
  setText('duration', fmt.durationHuman(state.elapsedMs));
  setText('speed', state.lastPoint ? fmt.speedKmh(state.lastPoint.speed) + ' км/ч' : '0,0 км/ч');
  setText('points', String(state.points));

  // Адрес
  const address = lastKnownAddress();
  setText('address', address || (state.tracking ? 'Определяется…' : 'Нет данных'));

  // Прогресс определения адресов
  if (session && session.points.length) {
    const withAddr = session.points.filter((p) => p.city || p.street).length;
    const el = $('geocode-progress');
    el.classList.remove('hidden');
    el.textContent = `Адрес определён для ${withAddr} из ${session.points.length} точек`;
  } else {
    $('geocode-progress').classList.add('hidden');
  }

  // Подсказка про экран
  const wl = $('wakelock-hint');
  if (state.tracking && !state.paused && settings.keepScreenOn && !state.wakeLock) {
    wl.classList.remove('hidden');
    wl.textContent = 'Экран может гаснуть — браузер не поддержал удержание. Держите страницу открытой.';
  } else {
    wl.classList.add('hidden');
  }

  // Дата начала
  setText('started-at', session ? 'Начало: ' + fmt.dateTime(session.startMs) : 'Маршрут ещё не начат');

  if (state.error) showAlert(state.error);
}

function lastKnownAddress() {
  if (!session) return null;
  for (let i = session.points.length - 1; i >= 0; i--) {
    const p = session.points[i];
    if (p.city || p.street) return [p.city, p.street].filter(Boolean).join(', ');
  }
  return null;
}

// -------------------------------------------------------------------- Трекер

const tracker = new Tracker({
  keepScreenOn: settings.keepScreenOn,
  onPoint: () => {
    scheduleSave();
    scheduleGeocode();
  },
  onStateChange: () => render(),
  onError: (message) => showAlert(message),
});

// ------------------------------------------------------------------- Действия

async function startRoute() {
  clearAlert();
  session = newSession(Date.now());
  tracker.attachSession(session);
  const ok = await tracker.start();
  if (!ok) {
    session = null;
    tracker.attachSession(null);
    render();
    return;
  }
  await store.saveCurrent(session);
  scheduleGeocode();
  render();
}

async function pauseRoute() {
  if (!session) return;
  pauseSession(session);
  tracker.pause();
  await store.saveCurrent(session);
  render();
}

async function resumeRoute() {
  if (!session) return;
  resumeSession(session);
  tracker.resume();
  await store.saveCurrent(session);
  render();
}

async function finishRoute() {
  if (!session) return;

  const distance = totalDistanceM(session.points);
  const elapsed = activeDurationMs(session);
  const confirmed = confirm(
    `Закончить маршрут?\n\nПройдено ${fmt.km(distance)} км за ${fmt.durationHuman(elapsed)}.\n` +
    'После завершения будет сформирован отчёт о движении.'
  );
  if (!confirmed) return;

  finishSession(session);
  await tracker.stop();
  cancelGeocode();

  await store.saveFinished(session);
  const finishedId = session.id;

  // Геокодирование завершённого маршрута продолжаем в фоне,
  // но отчёт уже показываем — пользователь не должен ждать.
  continueGeocodingAfterFinish(session);

  session = null;
  tracker.attachSession(null);
  render();

  await openReport(finishedId);
}

// ------------------------------------------------------- Фоновое геокодирование

function scheduleGeocode() {
  if (geocodeTimer || geocoding) return;
  geocodeTimer = setTimeout(() => {
    geocodeTimer = null;
    runGeocodeBatch();
  }, 1500);
}

function cancelGeocode() {
  if (geocodeTimer) {
    clearTimeout(geocodeTimer);
    geocodeTimer = null;
  }
}

/** Определяет адреса порциями: по одному запросу, с учётом лимита сервиса. */
async function runGeocodeBatch() {
  if (geocoding || !session) return;
  geocoding = true;
  try {
    const target = nextGeocodeTarget(session);
    if (!target) {
      geocoding = false;
      return;
    }
    const result = await geocoder.reverse(target.point.lat, target.point.lon);
    if (result) {
      target.point.city = result.city;
      target.point.street = result.street;
      target.point.tried = true;
    } else {
      target.point.tried = true;    // не зацикливаемся на недоступном адресе
    }
    scheduleSave();
    render();
  } finally {
    geocoding = false;
  }
  // Продолжаем со следующей точкой.
  if (session && !isFinished(session)) scheduleGeocode();
}

/**
 * Ищет точку, для которой нужен адрес.
 * Запрашиваем не для каждой точки: если от последнего определённого адреса
 * прошло меньше minGeocodeDistanceM метров — адрес унаследуется при отчёте.
 */
function nextGeocodeTarget(sess) {
  const points = sess.points;
  const minDist = Number(settings.minGeocodeDistanceM) || 100;

  let anchorIdx = -1;
  for (let i = 0; i < points.length; i++) {
    if (points[i].tried && (points[i].city || points[i].street)) anchorIdx = i;
  }

  for (let i = Math.max(0, anchorIdx + 1); i < points.length; i++) {
    if (points[i].tried) continue;
    if (anchorIdx >= 0) {
      const d = haversine(points[anchorIdx], points[i]);
      if (d < minDist) {
        points[i].tried = true;
        continue;
      }
    }
    return { index: i, point: points[i] };
  }
  return null;
}

function haversine(a, b) {
  const R = 6371008.8;
  const dLat = (b.lat - a.lat) * Math.PI / 180;
  const dLon = (b.lon - a.lon) * Math.PI / 180;
  const x = Math.sin(dLat / 2) ** 2 +
    Math.cos(a.lat * Math.PI / 180) * Math.cos(b.lat * Math.PI / 180) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(x)));
}

/** Дозагрузка адресов для завершённого маршрута (кнопка в отчёте). */
async function refreshAddresses(routeId) {
  const loaded = await store.loadRoute(routeId);
  if (!loaded) return;

  const btn = $('btn-refresh-addresses');
  btn.disabled = true;
  const pending = pointsNeedingAddress(loaded);
  let done = 0;

  for (const point of pending) {
    btn.textContent = `Определяем адреса: ${++done} из ${pending.length}`;
    const result = await geocoder.reverse(point.lat, point.lon);
    if (result) {
      point.city = result.city;
      point.street = result.street;
    }
    point.tried = true;
  }

  await store.updateRoute(loaded);
  btn.disabled = false;
  btn.textContent = 'Дозагрузить адреса';
  await openReport(routeId);
}

function continueGeocodingAfterFinish(finished) {
  const pending = pointsNeedingAddress(finished);
  if (!pending.length) return;

  (async () => {
    for (const point of pending) {
      const result = await geocoder.reverse(point.lat, point.lon);
      if (result) {
        point.city = result.city;
        point.street = result.street;
      }
      point.tried = true;
    }
    await store.updateRoute(finished);
  })();
}

// --------------------------------------------------------------------- Отчёт

async function openReport(routeId) {
  showScreen('report');
  $('report-loading').classList.remove('hidden');
  $('report-body').classList.add('hidden');

  const loaded = await store.loadRoute(routeId);
  if (!loaded) {
    $('report-loading').textContent = 'Маршрут не найден.';
    return;
  }

  report = buildReport(loaded, loaded.endMs ?? Date.now());
  renderReport(report);
  $('report-loading').classList.add('hidden');
  $('report-body').classList.remove('hidden');
}

function renderReport(r) {
  const s = r.session;
  $('report-period').textContent =
    `Маршрут с ${fmt.dateTime(s.startMs)} по ${fmt.dateTime(s.endMs ?? Date.now())}`;
  setText('report-version', versionLabel());

  $('report-distance').textContent = fmt.km(r.totalDistanceM) + ' км';

  $('report-times').innerHTML = [
    `Общее время: ${fmt.durationHuman(r.movingMs + r.pausedMs)}`,
    `В движении: ${fmt.durationHuman(r.movingMs)}`,
    `Стоянки (паузы): ${fmt.durationHuman(r.pausedMs)}`,
  ].map((line) => `<div>${escapeHtml(line)}</div>`).join('');

  $('report-speeds').innerHTML = [
    `Средняя скорость: ${fmt.speedKmh(r.avgSpeedMps)} км/ч`,
    `Максимальная скорость: ${fmt.speedKmh(r.maxSpeedMps)} км/ч`,
    `Населённых пунктов: ${r.cities.length}`,
    `Проездов по улицам: ${r.totalPassages}`,
  ].map((line) => `<div>${escapeHtml(line)}</div>`).join('');

  // Предупреждения
  const warning = $('report-warning');
  if (r.totalPoints > 0 && r.geocodedPoints === 0) {
    warning.textContent = 'Адреса не определены: во время поездки не было доступа в интернет '
      + 'или сервис определения адресов был недоступен. Пробег посчитан, но разбивка по улицам пуста.';
    warning.classList.remove('hidden');
  } else if (r.unknownPoints > 0) {
    warning.textContent = `Адрес не определён для ${r.unknownPoints} из ${r.totalPoints} точек — `
      + 'они отнесены к группе «Не определено».';
    warning.classList.remove('hidden');
  } else {
    warning.classList.add('hidden');
  }

  // Таблица
  $('report-table').innerHTML = reportTableHtml(r);
}

function escapeHtml(text) {
  return String(text ?? '').replace(/[&<>"']/g, (ch) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[ch]));
}

// ------------------------------------------------------------------- История

async function openHistory() {
  showScreen('history');
  const routes = await store.listRoutes();
  const list = $('history-list');
  $('history-empty').classList.toggle('hidden', routes.length > 0);

  list.innerHTML = routes.map((r) => {
    const d = r.endMs && r.startMs ? r.endMs - r.startMs : 0;
    const cities = r.cities.length ? r.cities.join(', ') : 'Адреса не определены';
    return `<div class="history-item" data-id="${escapeHtml(r.id)}">
      <div class="date">${escapeHtml(fmt.dateTimeShort(r.startMs))}</div>
      <div class="dist">${fmt.km(r.distanceM)} км · ${escapeHtml(fmt.durationHuman(d))}</div>
      <div class="cities">${escapeHtml(cities)}</div>
      <div class="actions">
        <button data-open="${escapeHtml(r.id)}">Открыть отчёт</button>
        <button class="del" data-delete="${escapeHtml(r.id)}">Удалить</button>
      </div>
    </div>`;
  }).join('');
}

// ------------------------------------------------------------------ Настройки

function openSettings() {
  showScreen('settings');
  $('set-provider').value = settings.geocoder;
  $('set-custom-url').value = settings.customGeocoderUrl || '';
  $('set-contact').value = settings.contact || '';
  $('set-distance').value = settings.minGeocodeDistanceM;
  setText('set-distance-label', String(settings.minGeocodeDistanceM));
  $('set-wakelock').checked = !!settings.keepScreenOn;
  setText('cache-size', String(geocoder.cacheSize));
  showVersion();
  showCacheVersion();
  updateStorageInfo();
}

async function updateStorageInfo() {
  const est = await store.estimateUsage();
  const el = $('storage-info');
  if (!est.quota) {
    el.textContent = 'Объём хранилища: браузер не сообщает.';
    return;
  }
  const usedMb = (est.usage / 1024 / 1024).toFixed(1);
  const totalMb = (est.quota / 1024 / 1024).toFixed(0);
  el.textContent = `Занято на устройстве: ${usedMb} МБ из ${totalMb} МБ.`;
}

function applySettings() {
  settings = {
    ...settings,
    geocoder: $('set-provider').value,
    customGeocoderUrl: $('set-custom-url').value.trim(),
    contact: $('set-contact').value.trim(),
    minGeocodeDistanceM: Number($('set-distance').value) || 100,
    keepScreenOn: $('set-wakelock').checked,
  };
  store.saveSettings(settings);
  geocoder.configure(settings);
  tracker.keepScreenOn = settings.keepScreenOn;
  if (settings.keepScreenOn && tracker.isTracking && !tracker.isPausedState) {
    tracker.requestWakeLock();
  } else if (!settings.keepScreenOn) {
    tracker.releaseWakeLock();
  }
}

// -------------------------------------------------------------------- Сохранение

/** Периодически сохраняет активный маршрут — чтобы данные не потерялись. */
function scheduleSave() {
  if (saveTimer) return;
  saveTimer = setTimeout(() => {
    saveTimer = null;
    if (session) store.saveCurrent(session);
  }, 5000);
}

// ----------------------------------------------------------------- Восстановление

async function restoreIfAny() {
  const current = await store.loadCurrent();
  if (!current || isFinished(current)) {
    await store.clearCurrent();
    return;
  }

  // Маршрут был активен, но страница закрылась — значит запись прервана.
  // Закрываем текущий сегмент, чтобы «висящее» время не попало в отчёт,
  // и просим пользователя продолжить запись вручную.
  const segment = current.segments[current.segments.length - 1];
  if (segment && segment.endMs == null) segment.endMs = Date.now();

  session = current;
  tracker.attachSession(current);
  // Следующая точка после возобновления — с разрывом: за время простоя
  // машина могла уехать, и прямую через город в пробег брать нельзя.
  tracker.gapNext = true;

  showAlert('Запись была прервана (страница закрылась). '
    + 'Нажмите «Продолжить», чтобы возобновить маршрут, или «Закончить маршрут».');
  render();
}

// ---------------------------------------------------------------------- Версия

/**
 * Показывает версию приложения в интерфейсе.
 *
 * Нужно, чтобы не угадывать, обновилось ли приложение на телефоне: service
 * worker держит копию в офлайн-кэше, и старая версия может открываться даже
 * после выкладывания новой.
 */
function showVersion() {
  setText('app-version', versionLabel());
  setText('settings-version', versionLabel());
  setText('settings-notes', VERSION_NOTES);
}

/** Версия кэша service worker — по ней видно, какая сборка закэширована. */
async function showCacheVersion() {
  try {
    const cacheNames = await caches.keys();
    const appCaches = cacheNames.filter((n) => n.startsWith('route-tracker'));
    setText('settings-cache-version',
      appCaches.length ? 'Кэш: ' + appCaches.join(', ') : 'Кэш ещё не создан');
  } catch {
    setText('settings-cache-version', 'Кэш недоступен в этом браузере');
  }
}

/**
 * Проверяет, не вышла ли новая версия.
 *
 * Запрашивает version.js в обход кэша: если на сервере версия отличается от
 * загруженной, значит, приложение обновилось, а на телефоне ещё старая копия.
 * Это и есть самая частая причина «функция не появилась».
 */
async function checkForUpdate({ silent = false } = {}) {
  const status = $('update-status');
  const badge = $('update-available');
  try {
    const response = await fetch('js/version.js?nocache=' + Date.now(), {
      cache: 'no-store',
    });
    if (!response.ok) throw new Error('нет ответа');
    const text = await response.text();
    const m = text.match(/APP_VERSION\s*=\s*['"]([^'"]+)['"]/);
    const serverVersion = m ? m[1] : null;

    if (serverVersion && serverVersion !== APP_VERSION) {
      badge.classList.remove('hidden');
      status.textContent = `На сервере версия ${serverVersion}, у вас ${APP_VERSION}. `
        + 'Нажмите «Обновить приложение».';
      return { serverVersion, updated: true };
    }

    badge.classList.add('hidden');
    status.textContent = serverVersion
      ? `Установлена последняя версия (${APP_VERSION}).`
      : 'Не удалось определить версию на сервере.';
    return { serverVersion, updated: false };
  } catch (e) {
    badge.classList.add('hidden');
    if (!silent) {
      status.textContent = 'Не удалось проверить обновление: нет связи с сервером.';
    }
    return { updated: false, error: true };
  }
}

/**
 * Сбрасывает офлайн-кэш и перезагружает страницу.
 *
 * Именно это лечит «на телефоне старая версия»: снимает регистрацию service
 * worker вместе с его кэшем. Данные маршрутов лежат в IndexedDB и НЕ теряются —
 * кэш хранит только код приложения.
 */
async function updateApp() {
  const status = $('update-status');
  const btn = $('btn-check-update');
  btn.disabled = true;
  status.textContent = 'Обновляем…';

  try {
    if ('serviceWorker' in navigator) {
      const regs = await navigator.serviceWorker.getRegistrations();
      await Promise.all(regs.map((r) => r.unregister()));
    }
    if (typeof caches !== 'undefined') {
      const keys = await caches.keys();
      await Promise.all(keys.filter((k) => k.startsWith('route-tracker')).map((k) => caches.delete(k)));
    }
  } catch { /* не критично: перезагрузка всё равно поможет */ }

  status.textContent = 'Готово, перезагружаем…';
  location.reload();
}

// ------------------------------------------------------------------- Инициализация

function bindEvents() {
  $('btn-start').addEventListener('click', startRoute);
  $('btn-pause').addEventListener('click', pauseRoute);
  $('btn-resume').addEventListener('click', resumeRoute);
  $('btn-finish').addEventListener('click', finishRoute);

  $('btn-history').addEventListener('click', openHistory);
  $('btn-settings').addEventListener('click', openSettings);

  for (const btn of document.querySelectorAll('[data-back]')) {
    btn.addEventListener('click', () => {
      showScreen('record');
      render();
    });
  }

  // История: делегирование кликов
  $('history-list').addEventListener('click', async (event) => {
    const openId = event.target.dataset.open;
    const delId = event.target.dataset.delete;
    if (openId) {
      await openReport(openId);
    } else if (delId) {
      if (confirm('Удалить маршрут и его отчёт? Действие необратимо.')) {
        await store.deleteRoute(delId);
        await openHistory();
      }
    }
  });

  // Отчёт
  $('btn-share-csv').addEventListener('click', downloadCsv);
  $('btn-share-text').addEventListener('click', shareText);
  $('btn-refresh-addresses').addEventListener('click', async () => {
    if (report) await refreshAddresses(report.session.id);
  });

  // Настройки
  $('set-provider').addEventListener('change', applySettings);
  $('set-custom-url').addEventListener('change', applySettings);
  $('set-contact').addEventListener('change', applySettings);
  $('set-wakelock').addEventListener('change', applySettings);
  $('set-distance').addEventListener('input', () => {
    setText('set-distance-label', $('set-distance').value);
  });
  $('set-distance').addEventListener('change', applySettings);
  $('btn-clear-cache').addEventListener('click', () => {
    geocoder.clearCache();
    setText('cache-size', '0');
    alert('Кэш адресов очищен.');
  });

  // Версия и обновление
  $('btn-check-update').addEventListener('click', async () => {
    const result = await checkForUpdate({ silent: true });
    if (result.updated) {
      await updateApp();
    } else if (!result.error) {
      $('update-status').textContent = `Установлена последняя версия (${APP_VERSION}).`;
    }
  });
  $('update-available').addEventListener('click', updateApp);

  // Возврат к вкладке — снова удерживаем экран и сохраняем трек
  document.addEventListener('visibilitychange', () => {
    tracker.handleVisibility();
    if (document.visibilityState === 'visible' && session) {
      store.saveCurrent(session);
      render();
    }
  });

  window.addEventListener('beforeunload', () => {
    if (session) store.saveCurrent(session);
  });
}

function downloadCsv() {
  if (!report) return;
  const csv = buildCsv(report);
  const blob = new Blob([csv], { type: 'text/csv;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `otchet_${fmt.fileTimestamp(report.session.startMs)}.csv`;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

async function shareText() {
  if (!report) return;
  const text = buildTextReport(report);
  if (navigator.share) {
    try {
      await navigator.share({ title: 'Отчёт о движении', text });
      return;
    } catch { /* пользователь отменил — предложим копирование */ }
  }
  try {
    await navigator.clipboard.writeText(text);
    alert('Отчёт скопирован в буфер обмена.');
  } catch {
    alert('Не удалось скопировать. Выделите текст вручную.');
  }
}

async function init() {
  bindEvents();

  if (!Tracker.isSupported()) {
    showAlert('Этот браузер не поддерживает геолокацию. Откройте сайт в Chrome или Safari.');
    setEnabled('btn-start', false);
  } else if (!Tracker.isSecureContextOk()) {
    showAlert('Геолокация доступна только по HTTPS. Откройте сайт по защищённой ссылке (https://).');
    setEnabled('btn-start', false);
  }

  await restoreIfAny();
  showVersion();
  render();

  // Регистрируем service worker (для установки на домашний экран и офлайн-оболочки)
  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('sw.js').catch(() => { /* не критично */ });
  }

  // Тихая проверка обновления при запуске: если на сервере новее, внизу
  // главного экрана появится заметная пометка «Есть обновление».
  checkForUpdate({ silent: true }).catch(() => { /* нет сети — не беда */ });
}

init();
