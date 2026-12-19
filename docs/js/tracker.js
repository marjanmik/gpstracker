/**
 * Запись маршрута: геолокация браузера, Wake Lock и обработка разрывов.
 *
 * Ключевое ограничение веба: когда вкладка уходит в фон или гаснет экран,
 * браузер останавливает поток геолокации. Поэтому:
 *   - включаем Wake Lock, чтобы экран не гас (пока вкладка активна);
 *   - большие паузы между точками помечаем флагом gap, и такие перебеги
 *     не попадают в пробег (иначе получилась бы прямая через весь город).
 */

import { makePoint, isPaused, activeDurationMs } from './session.js';
import { shouldRecord, totalDistanceM } from './geo.js';

/** Разрыв: если между точками прошло больше этого времени — считаем запись прерванной. */
const GAP_THRESHOLD_MS = 60_000;

export class Tracker extends EventTarget {
  constructor({ onPoint, onStateChange, onError, keepScreenOn = true } = {}) {
    super();
    this.onPoint = onPoint || (() => {});
    this.onStateChange = onStateChange || (() => {});
    this.onError = onError || (() => {});
    this.keepScreenOn = keepScreenOn;

    this.session = null;
    this.watchId = null;
    this.wakeLock = null;
    this.lastPoint = null;
    this.lastError = null;
    /**
     * Пометить разрывом следующую полученную точку.
     * Нужно после паузы: иначе стоянка превратилась бы в «полёт» по прямой.
     * Флаг ставится именно на будущую точку, а не на прошлую — прошлый
     * отрезок уже посчитан и не должен меняться.
     */
    this.gapNext = false;
  }

  get isTracking() {
    return this.session != null && this.session.endMs == null;
  }

  get isPausedState() {
    return this.session ? isPaused(this.session) : false;
  }

  /** Проверяет, поддерживает ли браузер геолокацию. */
  static isSupported() {
    return typeof navigator !== 'undefined' && 'geolocation' in navigator;
  }

  /**
   * Проверяет, доступна ли геолокация по защищённому протоколу.
   * На http:// (кроме localhost) браузеры её запрещают.
   */
  static isSecureContextOk() {
    return typeof window !== 'undefined' && window.isSecureContext === true;
  }

  attachSession(session) {
    this.session = session;
    this.lastPoint = session && session.points.length
      ? session.points[session.points.length - 1]
      : null;
    if (!session) this.gapNext = false;
  }

  /** Запрашивает разрешение и запускает запись. */
  async start() {
    if (!Tracker.isSupported()) {
      this.fail('Браузер не поддерживает геолокацию.');
      return false;
    }
    if (!Tracker.isSecureContextOk()) {
      this.fail('Геолокация работает только по HTTPS. Откройте сайт по защищённой ссылке (https://).');
      return false;
    }
    if (!this.session) {
      this.fail('Маршрут не создан.');
      return false;
    }

    // Разрешение запрашиваем явно — так понятнее, если пользователь откажет.
    try {
      const permission = await queryPermission();
      if (permission === 'denied') {
        this.fail('Доступ к геолокации запрещён. Разрешите его в настройках браузера для этого сайта.');
        return false;
      }
    } catch { /* некоторые браузеры не поддерживают Permissions API — идём дальше */ }

    this.startWatch();
    await this.requestWakeLock();
    this.emitState();
    return true;
  }

  startWatch() {
    if (this.watchId != null) return;
    this.watchId = navigator.geolocation.watchPosition(
      (position) => this.handlePosition(position),
      (error) => this.handleGeoError(error),
      {
        enableHighAccuracy: true,
        maximumAge: 0,
        timeout: 30_000,
      },
    );
  }

  handlePosition(position) {
    const coords = position.coords;
    const point = makePoint({
      lat: coords.latitude,
      lon: coords.longitude,
      t: position.timestamp || Date.now(),
      speed: Number.isFinite(coords.speed) && coords.speed > 0 ? coords.speed : 0,
      accuracy: Number.isFinite(coords.accuracy) ? coords.accuracy : 0,
    });

    if (!this.session || this.session.endMs != null) return;
    if (isPaused(this.session)) return;

    // Разрыв записи: экран гас или вкладка была неактивна.
    // Флаг gapNext выставляется после паузы.
    //
    // Важно: gapNext НЕ сбрасывается здесь, а только после того, как точка
    // реально записана. Иначе первая же отброшенная точка (плохая точность
    // или «телепорт») съедала бы признак разрыва, и переезд во время паузы
    // попадал бы в пробег.
    if (this.gapNext) {
      point.gap = true;
    } else if (this.lastPoint) {
      const dt = point.t - this.lastPoint.t;
      if (dt > GAP_THRESHOLD_MS) {
        point.gap = true;
      }
    }

    if (!shouldRecord(this.lastPoint, point)) return;

    // Точка принята — признак разрыва отработан.
    this.gapNext = false;

    this.session.points.push(point);
    this.lastPoint = point;
    this.lastError = null;
    this.onPoint(this.session, point);
    this.emitState();
  }

  handleGeoError(error) {
    let message;
    switch (error.code) {
      case 1: // PERMISSION_DENIED
        message = 'Доступ к геолокации запрещён. Разрешите его в настройках браузера.';
        break;
      case 2: // POSITION_UNAVAILABLE
        message = 'Не удаётся определить местоположение. Проверьте, включена ли геолокация в телефоне.';
        break;
      case 3: // TIMEOUT
        message = 'Сигнал GPS не получен. Попробуйте выйти на открытое место.';
        break;
      default:
        message = 'Ошибка геолокации: ' + error.message;
    }
    this.fail(message);
  }

  fail(message) {
    this.lastError = message;
    this.onError(message);
    this.emitState();
  }

  /** Пауза: перестаём писать точки, но подписку не снимаем. */
  pause() {
    if (!this.session) return;
    this.emitState();
  }

  /** Возобновление после паузы. */
  resume() {
    if (!this.session) return;
    // Первую точку после паузы помечаем разрывом — см. комментарий к gapNext.
    this.gapNext = true;
    this.startWatch();
    this.requestWakeLock();
    this.emitState();
  }

  /** Останавливает запись полностью. */
  async stop() {
    if (this.watchId != null) {
      navigator.geolocation.clearWatch(this.watchId);
      this.watchId = null;
    }
    await this.releaseWakeLock();
    this.lastPoint = null;
    this.emitState();
  }

  // ---------------------------------------------------------------- Wake Lock

  async requestWakeLock() {
    if (!this.keepScreenOn) return;
    if (!('wakeLock' in navigator)) return;   // iOS Safari не поддерживает
    if (this.wakeLock) return;
    try {
      this.wakeLock = await navigator.wakeLock.request('screen');
      this.wakeLock.addEventListener('release', () => {
        this.wakeLock = null;
        this.emitState();
      });
    } catch {
      // Не критично: просто не удерживаем экран включённым.
    }
  }

  async releaseWakeLock() {
    if (!this.wakeLock) return;
    try {
      await this.wakeLock.release();
    } catch { /* уже отпущен */ }
    this.wakeLock = null;
  }

  /** Возвращает Wake Lock, если вкладка снова стала видимой. */
  async handleVisibility() {
    if (document.visibilityState === 'visible' && this.isTracking && !this.isPausedState) {
      await this.requestWakeLock();
    }
  }

  // ------------------------------------------------------------------ Состояние

  get screenLocked() {
    return this.wakeLock != null;
  }

  emitState() {
    this.dispatchEvent(new CustomEvent('statechange'));
    this.onStateChange(this.state());
  }

  state() {
    const session = this.session;
    return {
      tracking: this.isTracking,
      paused: this.isPausedState,
      points: session ? session.points.length : 0,
      distanceM: session ? totalDistanceM(session.points) : 0,
      elapsedMs: session ? activeDurationMs(session) : 0,
      wakeLock: this.screenLocked,
      error: this.lastError,
      lastPoint: this.lastPoint,
    };
  }
}

async function queryPermission() {
  if (!navigator.permissions || !navigator.permissions.query) return 'prompt';
  const status = await navigator.permissions.query({ name: 'geolocation' });
  return status.state;
}
