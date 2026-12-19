/**
 * Геоматематика и фильтрация GPS-точек.
 * Чистые функции без побочных эффектов — покрыты тестами.
 */

const EARTH_RADIUS_M = 6371008.8;

/** Точность GPS хуже этого значения (метры) — точку в трек не пишем. */
export const MAX_ACCURACY_M = 60;

/** Максимальная правдоподобная скорость (м/с, ≈324 км/ч) — защита от «прыжков». */
export const MAX_SPEED_MPS = 90;

/** Минимальный интервал между точками (мс). */
export const MIN_POINT_INTERVAL_MS = 1000;

/** Расстояние между координатами по формуле гаверсинуса, в метрах. */
export function distanceM(lat1, lon1, lat2, lon2) {
  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lon2 - lon1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2;
  return 2 * EARTH_RADIUS_M * Math.asin(Math.min(1, Math.sqrt(a)));
}

export function distanceBetweenPoints(a, b) {
  return distanceM(a.lat, a.lon, b.lat, b.lon);
}

function toRad(deg) {
  return (deg * Math.PI) / 180;
}

/** Точка пригодна по точности измерения. */
export function isReliable(point) {
  return !point.accuracy || point.accuracy <= MAX_ACCURACY_M;
}

/**
 * Учитывать ли перебег между двумя точками в общем пробеге.
 * Отсекает плохую точность, нефизичные скачки координат и разрывы записи.
 */
export function shouldCount(prev, next) {
  if (!isReliable(next)) return false;
  // Разрыв записи: браузер приостановил геолокацию (свёрнутое окно, погасший
  // экран). Прямую линию через весь город в пробег не берём.
  if (next.gap) return false;
  if (prev.gap) return false;
  const dt = (next.t - prev.t) / 1000;
  if (dt <= 0) return false;
  const d = distanceBetweenPoints(prev, next);
  return d / dt <= MAX_SPEED_MPS;
}

/** Суммарный пробег по списку точек с фильтрацией выбросов. */
export function totalDistanceM(points) {
  let sum = 0;
  for (let i = 1; i < points.length; i++) {
    if (shouldCount(points[i - 1], points[i])) {
      sum += distanceBetweenPoints(points[i - 1], points[i]);
    }
  }
  return sum;
}

/**
 * Нужно ли записать точку: не чаще раза в секунду, не дублировать стоянку
 * и не записывать физически невозможные «телепорты» GPS.
 */
export function shouldRecord(last, next) {
  if (!isReliable(next)) return false;
  if (!last) return true;

  const dt = next.t - last.t;
  if (dt < MIN_POINT_INTERVAL_MS) return false;

  // Телепорт: такое расстояние за такое время автомобиль проехать не мог.
  // Точку не пишем совсем — это мусор от GPS, а не движение.
  if (dt > 0 && distanceBetweenPoints(last, next) / (dt / 1000) > MAX_SPEED_MPS) {
    return false;
  }

  // Телефон стоит на месте — не плодим одинаковые точки.
  if (distanceBetweenPoints(last, next) < 1 && dt < 30_000) return false;

  return true;
}

/** Считает пройденное расстояние живой сессии (для показа на экране). */
export function liveDistanceM(points) {
  return totalDistanceM(points);
}
