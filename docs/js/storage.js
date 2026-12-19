/**
 * Хранилище маршрутов и настроек.
 *
 * Маршруты — в IndexedDB (там места намного больше, чем в localStorage,
 * а трек за долгую поездку легко превышает лимит localStorage в ~5 МБ).
 * Настройки — в localStorage, они крошечные.
 */

import { serializeSession, deserializeSession, activeDurationMs } from './session.js';
import { totalDistanceM } from './geo.js';

const DB_NAME = 'route-tracker';
const DB_VERSION = 1;
const STORE_ROUTES = 'routes';
const STORE_META = 'meta';       // служебное: активная сессия, черновики
const KEY_CURRENT = 'current';

const SETTINGS_KEY = 'rt_settings';

// ------------------------------------------------------------------ IndexedDB

let dbPromise = null;

function openDb() {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE_ROUTES)) {
        db.createObjectStore(STORE_ROUTES, { keyPath: 'id' });
      }
      if (!db.objectStoreNames.contains(STORE_META)) {
        db.createObjectStore(STORE_META);
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  return dbPromise;
}

function tx(storeName, mode, fn) {
  return openDb().then((db) => new Promise((resolve, reject) => {
    const transaction = db.transaction(storeName, mode);
    const store = transaction.objectStore(storeName);
    let result;
    try {
      result = fn(store);
    } catch (e) {
      reject(e);
      return;
    }
    transaction.oncomplete = () => {
      // Возвращаем именно результат запроса: у get() он может быть undefined,
      // если записи нет, и это надо отличать от самого объекта запроса.
      if (result && typeof result === 'object' && 'result' in result) {
        resolve(result.result);
      } else {
        resolve(result);
      }
    };
    transaction.onerror = () => reject(transaction.error);
    transaction.onabort = () => reject(transaction.error);
  }));
}

/** Доступен ли IndexedDB (в приватном режиме некоторых браузеров — нет). */
export async function isStorageAvailable() {
  try {
    await openDb();
    return true;
  } catch {
    return false;
  }
}

// ------------------------------------------------------------- активная сессия

export async function saveCurrent(session) {
  return tx(STORE_META, 'readwrite', (store) =>
    store.put(serializeSession(session), KEY_CURRENT));
}

export async function loadCurrent() {
  const raw = await tx(STORE_META, 'readonly', (store) => store.get(KEY_CURRENT));
  if (!raw) return null;
  try {
    return deserializeSession(raw);
  } catch {
    return null;
  }
}

export async function clearCurrent() {
  return tx(STORE_META, 'readwrite', (store) => store.delete(KEY_CURRENT));
}

// ------------------------------------------------------------- готовые маршруты

/** Сохраняет завершённый маршрут и снимает его из «текущих». */
export async function saveFinished(session) {
  const record = serializeSession(session);
  record.finished = true;
  record.summary = buildSummary(session);
  await tx(STORE_ROUTES, 'readwrite', (store) => store.put(record));
  await clearCurrent();
  return session.id;
}

/**
 * Краткая сводка для истории — считается заранее,
 * чтобы список не разбирал все точки каждого маршрута.
 *
 * Расчёт намеренно переиспользует общие функции из geo.js/session.js,
 * а не повторяет формулы: раньше здесь была своя копия, которая не знала
 * про разрывы записи (флаг gap) и завышала пробег в истории — цифры
 * в списке расходились с отчётом.
 */
export function buildSummary(session) {
  const cities = new Set();
  for (const p of session.points) if (p.city) cities.add(p.city);

  const distance = totalDistanceM(session.points);
  const activeMs = activeDurationMs(session, session.endMs ?? Date.now());

  return {
    distanceM: distance,
    points: session.points.length,
    cities: [...cities],
    startMs: session.startMs,
    endMs: session.endMs,
    avgSpeedMps: activeMs > 0 ? distance / (activeMs / 1000) : 0,
  };
}

/** Список маршрутов для истории, новые сначала. */
export async function listRoutes() {
  const all = await tx(STORE_ROUTES, 'readonly', (store) => store.getAll());
  return (all || [])
    .filter((r) => r.finished)
    .map((r) => ({
      id: r.id,
      startMs: r.summary?.startMs ?? r.s,
      endMs: r.summary?.endMs ?? r.e,
      distanceM: r.summary?.distanceM ?? 0,
      points: r.summary?.points ?? (r.p || []).length,
      cities: r.summary?.cities ?? [],
      avgSpeedMps: r.summary?.avgSpeedMps ?? 0,
    }))
    .sort((a, b) => b.startMs - a.startMs);
}

export async function loadRoute(id) {
  const raw = await tx(STORE_ROUTES, 'readonly', (store) => store.get(id));
  if (!raw) return null;
  try {
    return deserializeSession(raw);
  } catch {
    return null;
  }
}

/** Перезаписывает маршрут (используется при дозагрузке адресов). */
export async function updateRoute(session) {
  const record = serializeSession(session);
  record.finished = true;
  record.summary = buildSummary(session);
  return tx(STORE_ROUTES, 'readwrite', (store) => store.put(record));
}

export async function deleteRoute(id) {
  return tx(STORE_ROUTES, 'readwrite', (store) => store.delete(id));
}

// -------------------------------------------------------------- оценка объёма

/** Примерный объём сохранённых маршрутов в байтах. */
export async function estimateUsage() {
  try {
    if (navigator.storage && navigator.storage.estimate) {
      const est = await navigator.storage.estimate();
      return { usage: est.usage || 0, quota: est.quota || 0 };
    }
  } catch { /* не поддерживается — не критично */ }
  return { usage: 0, quota: 0 };
}

// -------------------------------------------------------------------- настройки

const DEFAULT_SETTINGS = {
  geocoder: 'nominatim',       // nominatim | custom
  customGeocoderUrl: '',       // свой URL обратного геокодирования
  contact: '',                 // e-mail для User-Agent (требование OSM)
  minGeocodeDistanceM: 100,    // как часто запрашивать адрес
  keepScreenOn: true,          // Wake Lock во время записи
};

export function loadSettings() {
  try {
    const raw = localStorage.getItem(SETTINGS_KEY);
    if (!raw) return { ...DEFAULT_SETTINGS };
    return { ...DEFAULT_SETTINGS, ...JSON.parse(raw) };
  } catch {
    return { ...DEFAULT_SETTINGS };
  }
}

export function saveSettings(settings) {
  try {
    localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings));
  } catch { /* приватный режим — молча игнорируем */ }
}

export { DEFAULT_SETTINGS };
