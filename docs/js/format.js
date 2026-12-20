/** Форматирование чисел, времени и дат для интерфейса и отчёта. */

export const UNKNOWN_PLACE = 'Не определено';

/** Километры с тремя знаками, разделитель — запятая. */
export function km(meters) {
  return (meters / 1000).toFixed(3).replace('.', ',');
}

export function meters(m) {
  return Math.round(m).toString();
}

export function speedKmh(mps) {
  return (mps * 3.6).toFixed(1).replace('.', ',');
}

export function percent(value) {
  return (value * 100).toFixed(1).replace('.', ',');
}

/** «2 ч 05 мин 30 с» — для экрана. */
export function durationHuman(ms) {
  const totalSec = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(totalSec / 3600);
  const m = Math.floor((totalSec % 3600) / 60);
  const s = totalSec % 60;
  const pad = (n) => String(n).padStart(2, '0');
  if (h > 0) return `${h} ч ${pad(m)} мин ${pad(s)} с`;
  if (m > 0) return `${m} мин ${pad(s)} с`;
  return `${s} с`;
}

/** «02:05:30» — для CSV. */
export function durationClock(ms) {
  const totalSec = Math.max(0, Math.floor(ms / 1000));
  const pad = (n) => String(n).padStart(2, '0');
  return `${pad(Math.floor(totalSec / 3600))}:${pad(Math.floor((totalSec % 3600) / 60))}:${pad(totalSec % 60)}`;
}

export function dateTime(ms) {
  return new Date(ms).toLocaleString('ru-RU', {
    day: '2-digit', month: '2-digit', year: 'numeric',
    hour: '2-digit', minute: '2-digit', second: '2-digit',
  });
}

export function dateTimeShort(ms) {
  return new Date(ms).toLocaleString('ru-RU', {
    day: '2-digit', month: '2-digit', year: 'numeric',
    hour: '2-digit', minute: '2-digit',
  });
}

/** Только время «14:35» — для проездов внутри одного маршрута. */
export function timeOnly(ms) {
  return new Date(ms).toLocaleTimeString('ru-RU', {
    hour: '2-digit', minute: '2-digit',
  });
}

/**
 * Русское склонение по числу: word(2, 'проезд', 'проезда', 'проездов') → 'проезда'.
 * Формы: one — 1, 21; few — 2–4, 22–24; many — 0, 5–20, 25–30.
 */
export function plural(n, one, few, many) {
  const abs = Math.abs(n) % 100;
  if (abs >= 11 && abs <= 14) return many;
  const last = abs % 10;
  if (last === 1) return one;
  if (last >= 2 && last <= 4) return few;
  return many;
}

/** «3 проезда» — для подписи улицы в отчёте. */
export function passagesLabel(n) {
  return `${n} ${plural(n, 'проезд', 'проезда', 'проездов')}`;
}

/** Имя файла: 2026-12-19_09-52 */
export function fileTimestamp(ms) {
  const d = new Date(ms);
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}_${pad(d.getHours())}-${pad(d.getMinutes())}`;
}
