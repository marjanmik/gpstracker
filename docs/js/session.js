/**
 * Модель маршрута: точки трека и интервалы записи (старт / пауза / продолжение / финиш).
 *
 * Сегменты нужны, чтобы отделить время в движении от времени стоянок:
 * пауза закрывает текущий сегмент, продолжение открывает новый.
 */

/** Одна точка трека. Адресные поля заполняются асинхронно геокодером. */
export function makePoint({ lat, lon, t, speed = 0, accuracy = 0 }) {
  return { lat, lon, t, speed, accuracy, city: null, street: null, tried: false };
}

export function newSession(nowMs = Date.now()) {
  return {
    id: 'route_' + nowMs,
    startMs: nowMs,
    endMs: null,
    segments: [{ startMs: nowMs, endMs: null }],
    points: [],
  };
}

export function isFinished(session) {
  return session.endMs != null;
}

export function lastSegment(session) {
  return session.segments[session.segments.length - 1];
}

export function isPaused(session, nowMs = Date.now()) {
  return !isFinished(session) && lastSegment(session).endMs != null;
}

export function pauseSession(session, nowMs = Date.now()) {
  if (isFinished(session)) return;
  const seg = lastSegment(session);
  if (seg.endMs == null) seg.endMs = nowMs;
}

export function resumeSession(session, nowMs = Date.now()) {
  if (isFinished(session)) return;
  if (lastSegment(session).endMs != null) {
    session.segments.push({ startMs: nowMs, endMs: null });
  }
}

export function finishSession(session, nowMs = Date.now()) {
  if (isFinished(session)) return;
  pauseSession(session, nowMs);
  session.endMs = nowMs;
}

/** Суммарное время «в движении» (без пауз). */
export function activeDurationMs(session, nowMs = Date.now()) {
  let sum = 0;
  for (const seg of session.segments) {
    const end = seg.endMs ?? (session.endMs ?? nowMs);
    sum += end - seg.startMs;
  }
  return Math.max(0, sum);
}

/** Полное время от старта до финиша, включая паузы. */
export function totalDurationMs(session, nowMs = Date.now()) {
  return Math.max(0, (session.endMs ?? nowMs) - session.startMs);
}

/** Добавляет точку в сессию. Возвращает true, если точка записана. */
export function addPoint(session, point) {
  session.points.push(point);
  return true;
}

/**
 * Версия формата хранения.
 *   v1 — точность и скорость писались только если были ненулевыми, а адрес —
 *        только если был определён. Формат был неоднозначным: при точности 0
 *        скорость читалась как точность, а улица без города — как город.
 *        Оставлен только для чтения старых записей.
 *   v2 — все семь позиций пишутся всегда (пустая строка вместо отсутствующего
 *        значения), а разрывы записи хранятся отдельным списком индексов (gp).
 */
export const STORAGE_FORMAT_VERSION = 2;

/** Компактное представление для хранения в IndexedDB (короткие ключи). */
export function serializeSession(session) {
  // Позиции фиксированы: [lat, lon, t, accuracy, speed, city, street].
  // Пустая строка означает «значения нет» — так «улица без города»
  // не превращается при чтении в город.
  const points = session.points.map((pt) => [
    round6(pt.lat),
    round6(pt.lon),
    Math.round(pt.t / 1000),
    Math.round(pt.accuracy || 0),
    round2(pt.speed || 0),
    pt.city || '',
    pt.street || '',
  ]);

  // Разрывы записи храним отдельным списком индексов: так формат точки
  // остаётся прежним, а флаг не теряется при перезапуске страницы.
  const gaps = [];
  for (let i = 0; i < session.points.length; i++) {
    if (session.points[i].gap) gaps.push(i);
  }

  const raw = {
    v: STORAGE_FORMAT_VERSION,
    id: session.id,
    s: session.startMs,
    e: session.endMs,
    g: session.segments.map((x) => (x.endMs == null ? [x.startMs] : [x.startMs, x.endMs])),
    p: points,
  };
  if (gaps.length) raw.gp = gaps;
  return raw;
}

export function deserializeSession(raw) {
  const gapIndexes = new Set(raw.gp || []);
  const isV2 = raw.v === STORAGE_FORMAT_VERSION;

  const points = (raw.p || []).map((arr, index) => {
    const pt = {
      lat: arr[0], lon: arr[1], t: arr[2] * 1000,
      accuracy: 0, speed: 0, city: null, street: null, tried: false,
      gap: gapIndexes.has(index),
    };

    if (isV2) {
      // v2: позиции фиксированы — значения читаются однозначно.
      pt.accuracy = arr[3] ?? 0;
      pt.speed = arr[4] ?? 0;
      pt.city = arr[5] || null;
      pt.street = arr[6] || null;
    } else {
      // v1: числа и строки могли отсутствовать, поэтому определяем их по типу.
      let i = 3;
      if (typeof arr[i] === 'number') { pt.accuracy = arr[i]; i++; }
      if (typeof arr[i] === 'number') { pt.speed = arr[i]; i++; }
      if (typeof arr[i] === 'string') { pt.city = arr[i]; i++; }
      if (typeof arr[i] === 'string') { pt.street = arr[i]; i++; }
    }

    // Если адрес уже определён — повторно не запрашиваем.
    pt.tried = !!(pt.city || pt.street);
    return pt;
  });

  return {
    id: raw.id,
    startMs: raw.s,
    endMs: raw.e ?? null,
    segments: (raw.g || [[raw.s]]).map((g) => ({ startMs: g[0], endMs: g[1] ?? null })),
    points,
  };
}

function round6(v) { return Math.round(v * 1e6) / 1e6; }
function round2(v) { return Math.round(v * 100) / 100; }
