/**
 * Построение отчёта: разбивка пробега по населённым пунктам и улицам.
 *
 * Адрес определяется обратным геокодированием не для каждой точки
 * (это медленно и упирается в лимиты сервиса), поэтому адрес, определённый
 * один раз, «протягивается» на последующие точки до появления нового.
 */

import { shouldCount, distanceBetweenPoints, MAX_ACCURACY_M, MAX_SPEED_MPS } from './geo.js';
import { activeDurationMs, totalDurationMs } from './session.js';
import { UNKNOWN_PLACE } from './format.js';

export function buildReport(session, nowMs = Date.now()) {
  const points = session.points;

  // 1. Протягиваем адреса вперёд.
  const effCity = new Array(points.length).fill(null);
  const effStreet = new Array(points.length).fill(null);
  let lastCity = null;
  let lastStreet = null;
  for (let i = 0; i < points.length; i++) {
    if (points[i].city) lastCity = points[i].city;
    if (points[i].street) lastStreet = points[i].street;
    effCity[i] = lastCity;
    effStreet[i] = lastStreet;
  }

  // 2. Раскладываем расстояния по улицам.
  const perCity = new Map();          // город -> Map(улица -> {distanceM, segments})
  let total = 0;
  let unknownDistance = 0;
  const unknownStreets = new Map();

  for (let i = 1; i < points.length; i++) {
    const prev = points[i - 1];
    const cur = points[i];
    if (!shouldCount(prev, cur)) continue;

    const d = distanceBetweenPoints(prev, cur);
    total += d;

    // Улица отрезка: сначала текущая точка, иначе предыдущая.
    const city = effCity[i] ?? effCity[i - 1];
    const street = effStreet[i] ?? effStreet[i - 1];

    if (city == null && street == null) {
      unknownDistance += d;
      bump(unknownStreets, UNKNOWN_PLACE, d);
    } else {
      const cityKey = city ?? UNKNOWN_PLACE;
      const streetKey = street ?? UNKNOWN_PLACE;
      if (!perCity.has(cityKey)) perCity.set(cityKey, new Map());
      bump(perCity.get(cityKey), streetKey, d);
    }
  }

  // 3. Собираем структуру отчёта.
  const cities = [...perCity.entries()]
    .map(([city, streets]) => {
      const streetRows = [...streets.entries()]
        .map(([street, acc]) => ({ city, street, distanceM: acc.distanceM, segments: acc.segments }))
        .sort((a, b) => b.distanceM - a.distanceM);
      return {
        city,
        distanceM: streetRows.reduce((s, r) => s + r.distanceM, 0),
        streets: streetRows,
      };
    })
    .sort((a, b) => b.distanceM - a.distanceM);

  const unknownCityStreets = [...unknownStreets.entries()]
    .map(([street, acc]) => ({
      city: UNKNOWN_PLACE, street, distanceM: acc.distanceM, segments: acc.segments,
    }))
    .sort((a, b) => b.distanceM - a.distanceM);

  // 4. Скорости и время.
  const movingMs = activeDurationMs(session, nowMs);
  const totalMs = totalDurationMs(session, nowMs);
  const movingSec = movingMs / 1000;

  let maxSpeed = 0;
  for (const p of points) {
    const reliable = !p.accuracy || p.accuracy <= MAX_ACCURACY_M;
    if (!reliable) continue;
    const v = p.speed || 0;
    if (v >= 0 && v <= MAX_SPEED_MPS && v > maxSpeed) maxSpeed = v;
  }

  const geocoded = points.filter((p) => p.city != null || p.street != null).length;

  return {
    session,
    totalDistanceM: total,
    cities,
    unknownCityDistanceM: unknownDistance,
    unknownCityStreets,
    unknownPoints: points.length - geocoded,
    geocodedPoints: geocoded,
    totalPoints: points.length,
    avgSpeedMps: movingSec > 0 ? total / movingSec : 0,
    maxSpeedMps: maxSpeed,
    movingMs,
    pausedMs: Math.max(0, totalMs - movingMs),
  };
}

function bump(map, key, d) {
  const acc = map.get(key) || { distanceM: 0, segments: 0 };
  acc.distanceM += d;
  acc.segments += 1;
  map.set(key, acc);
}

/** Плоский список строк «город + улица + метры» — для таблицы и CSV. */
export function flatRows(report) {
  const rows = [];
  for (const city of report.cities) rows.push(...city.streets);
  rows.push(...report.unknownCityStreets);
  return rows;
}

/** Сколько точек ещё нуждается в определении адреса. */
export function pointsNeedingAddress(session) {
  return session.points.filter((p) => !p.city && !p.street);
}
