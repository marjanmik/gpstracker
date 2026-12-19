/**
 * Обратное геокодирование (координаты -> город и улица).
 *
 * ВАЖНО про публичный Nominatim: его правила использования
 * (https://operations.osmfoundation.org/policies/nominatim/) требуют
 * не более 1 запроса в секунду, осмысленный User-Agent и кэширование,
 * а для приложений отслеживания транспорта публичный сервис прямо
 * не рекомендован — нужен свой экземпляр или коммерческий провайдер.
 *
 * Поэтому провайдер здесь переключаемый: адрес своего сервиса задаётся
 * в настройках, а результаты кэшируются в localStorage, чтобы одна и та же
 * точка не запрашивалась дважды.
 */

const CACHE_KEY = 'rt_geocache_v1';
const CACHE_LIMIT = 3000;          // максимальное число записей в кэше
const MIN_INTERVAL_MS = 1100;      // не чаще одного запроса в секунду

/** Округление координаты до сетки ~11 м — ключ кэша. */
function cacheKey(lat, lon) {
  return lat.toFixed(4) + ',' + lon.toFixed(4);
}

export class Geocoder {
  constructor({ provider = 'nominatim', customUrl = '', contact = '' } = {}) {
    this.provider = provider;
    this.customUrl = customUrl;
    this.contact = contact;
    this.cache = loadCache();
    this.lastRequestAt = 0;
    this.cacheDirty = false;
  }

  configure({ provider, customUrl, contact }) {
    if (provider !== undefined) this.provider = provider;
    if (customUrl !== undefined) this.customUrl = customUrl;
    if (contact !== undefined) this.contact = contact;
  }

  /** Возвращает {city, street} или null, если определить не удалось. */
  async reverse(lat, lon) {
    const key = cacheKey(lat, lon);
    const cached = this.cache[key];
    if (cached) return { city: cached.c ?? null, street: cached.s ?? null };

    await this.throttle();

    const url = this.buildUrl(lat, lon);
    if (!url) return null;

    try {
      const response = await fetch(url, {
        headers: this.buildHeaders(),
        // Таймаут, чтобы не ждать недоступный сервис бесконечно.
        signal: AbortSignal.timeout(12000),
      });
      if (!response.ok) return null;

      const data = await response.json();
      const result = this.parse(data);
      if (result) this.remember(key, result);
      return result;
    } catch {
      return null;
    }
  }

  buildUrl(lat, lon) {
    if (this.provider === 'custom' && this.customUrl) {
      // В свой URL можно подставить {lat} и {lon}.
      let url = this.customUrl
        .replace('{lat}', encodeURIComponent(lat))
        .replace('{lon}', encodeURIComponent(lon));
      if (!url.includes('lat=')) {
        url += (url.includes('?') ? '&' : '?') + `lat=${lat}&lon=${lon}&format=jsonv2&addressdetails=1`;
      }
      return url;
    }
    if (this.provider === 'nominatim') {
      return 'https://nominatim.openstreetmap.org/reverse'
        + `?format=jsonv2&addressdetails=1&accept-language=ru&zoom=18&lat=${lat}&lon=${lon}`;
    }
    return null;
  }

  buildHeaders() {
    const headers = { Accept: 'application/json' };
    if (this.provider === 'nominatim') {
      // Правила требуют, чтобы приложение было опознаваемо.
      const contact = this.contact ? `; contact: ${this.contact}` : '';
      headers['User-Agent'] = `RouteTracker/1.0 (Web${contact})`;
    }
    return headers;
  }

  parse(data) {
    const address = data?.address;
    if (!address) return null;

    const city = firstOf(address, [
      'city', 'town', 'village', 'hamlet', 'municipality',
      'city_district', 'district', 'county', 'state_district', 'state',
    ]);
    const street = firstOf(address, [
      'road', 'pedestrian', 'footway', 'cycleway', 'path', 'residential',
    ]);

    if (!city && !street) return null;
    return { city, street };
  }

  remember(key, value) {
    this.cache[key] = { c: value.city, s: value.street };
    this.cacheDirty = true;
    const keys = Object.keys(this.cache);
    if (keys.length > CACHE_LIMIT) {
      // Удаляем самые старые записи (порядок вставки сохраняется).
      for (const k of keys.slice(0, keys.length - CACHE_LIMIT)) delete this.cache[k];
    }
    this.scheduleFlush();
  }

  scheduleFlush() {
    if (this.flushTimer) return;
    this.flushTimer = setTimeout(() => {
      this.flushTimer = null;
      this.flush();
    }, 3000);
  }

  flush() {
    if (!this.cacheDirty) return;
    this.cacheDirty = false;
    saveCache(this.cache);
  }

  async throttle() {
    const now = Date.now();
    const wait = MIN_INTERVAL_MS - (now - this.lastRequestAt);
    if (wait > 0) await sleep(wait);
    this.lastRequestAt = Date.now();
  }

  get cacheSize() {
    return Object.keys(this.cache).length;
  }

  clearCache() {
    this.cache = {};
    this.cacheDirty = true;
    this.flush();
    saveCache({});
  }
}

function firstOf(obj, keys) {
  for (const k of keys) {
    const v = obj[k];
    if (typeof v === 'string' && v.trim()) return v.trim();
  }
  return null;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function loadCache() {
  try {
    const raw = localStorage.getItem(CACHE_KEY);
    return raw ? JSON.parse(raw) : {};
  } catch {
    return {};
  }
}

function saveCache(cache) {
  try {
    localStorage.setItem(CACHE_KEY, JSON.stringify(cache));
  } catch {
    // Переполнение localStorage — чистим половину кэша и пробуем снова.
    try {
      const keys = Object.keys(cache);
      const half = {};
      for (const k of keys.slice(Math.floor(keys.length / 2))) half[k] = cache[k];
      localStorage.setItem(CACHE_KEY, JSON.stringify(half));
    } catch { /* сдаёмся молча: кэш — не критичные данные */ }
  }
}
