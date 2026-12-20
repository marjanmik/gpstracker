/**
 * Построение отчёта: разбивка пробега по населённым пунктам, улицам и проездам.
 *
 * Адрес определяется обратным геокодированием не для каждой точки
 * (это медленно и упирается в лимиты сервиса), поэтому адрес, определённый
 * один раз, «протягивается» на последующие точки до появления нового.
 *
 * ПРОЕЗД — непрерывный участок движения по одной улице. Если водитель проехал
 * одну и ту же улицу несколько раз, в отчёте появляется столько проездов,
 * сколько раз он по ней проехал: видно и общее расстояние по улице, и сколько
 * метров пришлось на каждый проезд. Новый проезд начинается, когда:
 *   1. сменилась улица или населённый пункт;
 *   2. водитель развернулся и поехал по той же улице обратно.
 *
 * Разбиение по проездам не меняет общий пробег: суммы по проездам, по улицам,
 * по городам и общий итог всегда совпадают.
 */

import { shouldCount, distanceBetweenPoints, distanceM, MAX_ACCURACY_M, MAX_SPEED_MPS } from './geo.js';
import { activeDurationMs, totalDurationMs } from './session.js';
import { UNKNOWN_PLACE } from './format.js';

/**
 * Отрезки короче этого не задают направление проезда: на коротких отрезках
 * направление сильно дрожит из-за погрешности GPS, и разворот определился бы
 * там, где его нет.
 */
const MIN_DIRECTION_SEGMENT_M = 25;

/** Поворот круче этого угла считается разворотом — начинается новый проезд. */
const REVERSAL_ANGLE_DEG = 120;

/**
 * Возврат к началу текущего проезда (метры). Если машина снова оказалась там,
 * откуда начала ехать по этой улице, значит, она проехала её ещё раз:
 * например, обогнула квартал и опять выехала на ту же улицу в ту же сторону.
 * Такой случай не ловят ни смена улицы (промежуточные могли не определиться),
 * ни разворот (направление движения не менялось).
 */
const LOOP_RETURN_M = 40;

/** Круг засчитываем, только если по улице уже проехали хотя бы столько метров. */
const MIN_PASSAGE_FOR_LOOP_M = 200;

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

  // 2. Раскладываем расстояния по улицам и проездам.
  const perCity = new Map();          // город -> Map(улица -> накопитель)
  const unknownStreets = new Map();
  let total = 0;
  let unknownDistance = 0;
  let totalPassages = 0;

  // Накопитель одной улицы: общее расстояние плюс список проездов.
  const makeStore = () => ({ distanceM: 0, segments: 0, passages: [] });
  const getStore = (cityKey, streetKey) => {
    let streets = perCity.get(cityKey);
    if (!streets) {
      streets = new Map();
      perCity.set(cityKey, streets);
    }
    let store = streets.get(streetKey);
    if (!store) {
      store = makeStore();
      streets.set(streetKey, store);
    }
    return store;
  };

  let unknownStore = null;

  // Состояние текущего проезда.
  let curStore = null;
  let curPassage = null;
  let curHeading = null;              // направление проезда в градусах
  let curStart = null;                // точка начала текущего проезда

  for (let i = 1; i < points.length; i++) {
    const prev = points[i - 1];
    const cur = points[i];
    if (!shouldCount(prev, cur)) continue;

    const d = distanceBetweenPoints(prev, cur);
    total += d;

    // Адрес отрезка: сначала текущая точка, иначе предыдущая.
    const city = effCity[i] ?? effCity[i - 1];
    const street = effStreet[i] ?? effStreet[i - 1];
    const isUnknown = city == null && street == null;

    if (isUnknown) {
      unknownDistance += d;
      if (!unknownStore) {
        unknownStore = makeStore();
        unknownStreets.set(UNKNOWN_PLACE, unknownStore);
      }
    }
    const store = isUnknown ? unknownStore : getStore(city ?? UNKNOWN_PLACE, street ?? UNKNOWN_PLACE);

    // Разворот: направление отрезка противоположно направлению проезда.
    const bearing = bearingDeg(prev, cur);
    const reversed = curHeading != null
      && d >= MIN_DIRECTION_SEGMENT_M
      && angleDiff(bearing, curHeading) > REVERSAL_ANGLE_DEG;

    // Возврат к началу проезда: машина снова там, откуда начала эту улицу,
    // значит проехала её ещё раз (обогнула квартал и опять выехала сюда).
    const loopsBack = curPassage != null
      && curStore === store
      && curPassage.distanceM >= MIN_PASSAGE_FOR_LOOP_M
      && curStart != null
      && distanceM(cur.lat, cur.lon, curStart.lat, curStart.lon) <= LOOP_RETURN_M;

    // Новая улица, разворот или возврат к началу — начинаем новый проезд.
    if (store !== curStore || curPassage == null || reversed || loopsBack) {
      curPassage = { distanceM: 0, segments: 0, startMs: prev.t, endMs: cur.t };
      store.passages.push(curPassage);
      curStore = store;
      curHeading = null;
      curStart = prev;
      totalPassages++;
    }

    curPassage.distanceM += d;
    curPassage.segments += 1;
    curPassage.endMs = cur.t;
    store.distanceM += d;
    store.segments += 1;

    // Направление запоминаем только по достаточно длинным отрезкам.
    if (d >= MIN_DIRECTION_SEGMENT_M) curHeading = bearing;
  }

  // 3. Собираем структуру отчёта.
  const buildStreetRows = (cityName, streetsMap) => [...streetsMap.entries()]
    .map(([street, acc]) => ({
      city: cityName,
      street,
      distanceM: acc.distanceM,
      segments: acc.segments,
      passageCount: acc.passages.length,
      passages: acc.passages.map((p, index) => ({
        index: index + 1,
        city: cityName,
        street,
        distanceM: p.distanceM,
        segments: p.segments,
        startMs: p.startMs,
        endMs: p.endMs,
      })),
    }))
    .sort((a, b) => b.distanceM - a.distanceM);

  const cities = [...perCity.entries()]
    .map(([city, streetsMap]) => {
      const streetRows = buildStreetRows(city, streetsMap);
      return {
        city,
        distanceM: streetRows.reduce((s, r) => s + r.distanceM, 0),
        streets: streetRows,
      };
    })
    .sort((a, b) => b.distanceM - a.distanceM);

  const unknownCityStreets = unknownStore
    ? buildStreetRows(UNKNOWN_PLACE, unknownStreets)
    : [];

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
    totalPassages,
    unknownPoints: points.length - geocoded,
    geocodedPoints: geocoded,
    totalPoints: points.length,
    avgSpeedMps: movingSec > 0 ? total / movingSec : 0,
    maxSpeedMps: maxSpeed,
    movingMs,
    pausedMs: Math.max(0, totalMs - movingMs),
  };
}

/** Направление отрезка в градусах: 0 — на север, 90 — на восток. */
function bearingDeg(a, b) {
  const rad = Math.PI / 180;
  const dLon = (b.lon - a.lon) * rad;
  const y = Math.sin(dLon) * Math.cos(b.lat * rad);
  const x = Math.cos(a.lat * rad) * Math.sin(b.lat * rad)
    - Math.sin(a.lat * rad) * Math.cos(b.lat * rad) * Math.cos(dLon);
  return (Math.atan2(y, x) / rad + 360) % 360;
}

/** Наименьший угол между направлениями (0…180°). */
function angleDiff(a, b) {
  const d = Math.abs(a - b) % 360;
  return d > 180 ? 360 - d : d;
}

/** Плоский список строк «город + улица + метры» — итоги по улицам. */
export function flatRows(report) {
  const rows = [];
  for (const city of report.cities) rows.push(...city.streets);
  rows.push(...report.unknownCityStreets);
  return rows;
}

/**
 * Плоский список ПРОЕЗДОВ: по строке на каждый проезд.
 * Улица повторяется столько раз, сколько раз по ней проехали.
 */
export function passageRows(report) {
  const rows = [];
  for (const city of report.cities) {
    for (const st of city.streets) rows.push(...st.passages);
  }
  for (const st of report.unknownCityStreets) rows.push(...st.passages);
  return rows;
}

/** Сколько точек ещё нуждается в определении адреса. */
export function pointsNeedingAddress(session) {
  return session.points.filter((p) => !p.city && !p.street);
}
