/**
 * Экспорт отчёта: CSV (для Excel) и текст (для мессенджеров).
 */

import { UNKNOWN_PLACE, km, meters, speedKmh, percent, durationClock, dateTime, durationHuman, timeOnly, passagesLabel } from './format.js';
import { flatRows, passageRows } from './report.js';
import { versionLabel } from './version.js';

const SEP = ';';

function escapeCell(value) {
  const s = String(value ?? '');
  if (s.includes(SEP) || s.includes('"') || s.includes('\n') || s.includes('\r')) {
    return '"' + s.replace(/"/g, '""') + '"';
  }
  return s;
}

function row(cells) {
  return cells.map(escapeCell).join(SEP) + '\r\n';
}

function share(value, total) {
  return total > 0 ? value / total : 0;
}

/** Возвращает содержимое CSV-файла (строка с BOM в начале). */
export function buildCsv(report) {
  const s = report.session;
  const end = s.endMs ?? Date.now();
  let out = '\uFEFF';

  out += row(['ОТЧЁТ О ДВИЖЕНИИ АВТОМОБИЛЯ']);
  out += row(['Маршрут', s.id]);
  out += row(['Начало', dateTime(s.startMs)]);
  out += row(['Окончание', dateTime(end)]);
  out += row(['Общее время', durationClock(report.movingMs + report.pausedMs)]);
  out += row(['Время в движении', durationClock(report.movingMs)]);
  out += row(['Время стоянок (паузы)', durationClock(report.pausedMs)]);
  out += row(['ОБЩЕЕ РАССТОЯНИЕ, км', km(report.totalDistanceM)]);
  out += row(['Средняя скорость, км/ч', speedKmh(report.avgSpeedMps)]);
  out += row(['Максимальная скорость, км/ч', speedKmh(report.maxSpeedMps)]);
  out += row(['Всего точек трека', String(report.totalPoints)]);
  out += row(['Точек с определённым адресом', `${report.geocodedPoints} из ${report.totalPoints}`]);
  out += row(['Всего проездов по улицам', String(report.totalPassages)]);
  out += row([]);

  out += row(['СВОДКА ПО НАСЕЛЁННЫМ ПУНКТАМ']);
  out += row(['Населённый пункт', 'Пройдено, км', 'Доля, %']);
  for (const city of report.cities) {
    out += row([city.city, km(city.distanceM), percent(share(city.distanceM, report.totalDistanceM))]);
  }
  if (report.unknownCityStreets.length) {
    out += row([UNKNOWN_PLACE, km(report.unknownCityDistanceM),
      percent(share(report.unknownCityDistanceM, report.totalDistanceM))]);
  }
  out += row(['ИТОГО', km(report.totalDistanceM), '100,0']);
  out += row([]);

  // Итоги по улицам: одна строка на улицу, независимо от числа проездов.
  out += row(['ИТОГИ ПО УЛИЦАМ']);
  out += row(['№', 'Населённый пункт', 'Улица', 'Проездов', 'Пройдено, км', 'Пройдено, м', 'Доля, %']);
  let n = 1;
  for (const r of flatRows(report)) {
    out += row([String(n++), r.city, r.street, String(r.passageCount ?? 1),
      km(r.distanceM), meters(r.distanceM),
      percent(share(r.distanceM, report.totalDistanceM))]);
  }
  out += row([]);

  // Детализация по проездам: улица повторяется столько раз, сколько проехали.
  out += row(['ДЕТАЛИЗАЦИЯ ПО ПРОЕЗДАМ']);
  out += row(['№', 'Населённый пункт', 'Улица', 'Проезд', 'Начало', 'Окончание',
    'Пройдено, км', 'Пройдено, м', 'Доля, %']);
  let pn = 1;
  for (const p of passageRows(report)) {
    out += row([String(pn++), p.city, p.street, String(p.index),
      p.startMs != null ? timeOnly(p.startMs) : '',
      p.endMs != null ? timeOnly(p.endMs) : '',
      km(p.distanceM), meters(p.distanceM),
      percent(share(p.distanceM, report.totalDistanceM))]);
  }
  out += row([]);
  out += row(['ИТОГО ПРОЙДЕНО, км', km(report.totalDistanceM)]);
  out += row(['Отчёт сформирован', dateTime(Date.now())]);
  // Версия в отчёте: по сохранённому файлу видно, какая сборка его построила
  // и есть ли в ней разбивка по проездам.
  out += row(['Версия приложения', versionLabel()]);

  return out;
}

/** Текстовый вариант — для отправки сообщением. */
export function buildTextReport(report) {
  const s = report.session;
  const end = s.endMs ?? Date.now();
  const lines = [];

  lines.push('ОТЧЁТ О ДВИЖЕНИИ АВТОМОБИЛЯ');
  lines.push(`Начало: ${dateTime(s.startMs)}`);
  lines.push(`Окончание: ${dateTime(end)}`);
  lines.push(`Версия приложения: ${versionLabel()}`);
  lines.push(`Время в движении: ${durationHuman(report.movingMs)}`);
  if (report.pausedMs > 0) lines.push(`Стоянки (паузы): ${durationHuman(report.pausedMs)}`);
  lines.push(`ОБЩЕЕ РАССТОЯНИЕ: ${km(report.totalDistanceM)} км`);
  lines.push(`Средняя скорость: ${speedKmh(report.avgSpeedMps)} км/ч`);
  lines.push(`Максимальная скорость: ${speedKmh(report.maxSpeedMps)} км/ч`);
  lines.push(`Всего проездов по улицам: ${report.totalPassages}`);
  lines.push('');

  for (const city of report.cities) {
    lines.push(`${city.city} — ${km(city.distanceM)} км`);
    for (const st of city.streets) {
      const count = st.passageCount ?? 1;
      // Улица с несколькими проездами: показываем и итог, и каждый проезд.
      if (count > 1) {
        lines.push(`   • ${st.street} — ${km(st.distanceM)} км (${passagesLabel(count)})`);
        for (const p of st.passages) {
          lines.push(`       ${p.index}) ${km(p.distanceM)} км`);
        }
      } else {
        lines.push(`   • ${st.street} — ${km(st.distanceM)} км`);
      }
    }
  }
  if (report.unknownCityStreets.length) {
    lines.push(`${UNKNOWN_PLACE} — ${km(report.unknownCityDistanceM)} км`);
    for (const st of report.unknownCityStreets) {
      const count = st.passageCount ?? 1;
      if (count > 1) {
        lines.push(`   • ${st.street}: ${passagesLabel(count)} — ${km(st.distanceM)} км`);
      }
    }
  }

  return lines.join('\n');
}
