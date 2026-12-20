/**
 * Отрисовка таблицы отчёта: населённые пункты -> улицы -> проезды.
 *
 * Вынесено из app.js отдельным модулем, чтобы разметку можно было проверить
 * тестом: ошибка в ней видна только при выполнении и привела бы к пустому
 * экрану отчёта.
 */

import * as fmt from './format.js';

export function escapeHtml(text) {
  return String(text ?? '').replace(/[&<>"']/g, (ch) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[ch]));
}

/**
 * Одна улица в таблице.
 *
 * Если по улице проехали один раз — обычная строка. Если несколько, под ней
 * раскрываются проезды: «Проезд 1 · 14:35–14:38 — 1,234 км». Так видно и общее
 * расстояние по улице, и сколько пришлось на каждый проезд.
 */
export function streetBlockHtml(street, totalDistanceM) {
  const share = totalDistanceM > 0 ? street.distanceM / totalDistanceM : 0;
  const count = street.passageCount || 1;

  const badge = count > 1
    ? `<span class="passages">${escapeHtml(fmt.passagesLabel(count))}</span>`
    : '';
  // Каждая улица — свой контейнер. Без него нельзя было бы скруглить низ
  // группы проездов: все строки таблицы одного типа (div), и :last-child
  // указал бы на последнюю строку ВСЕЙ таблицы, а не этой улицы.
  const parts = [
    `<div class="street-block">`,
    `<div class="street-row${count > 1 ? ' street-row-multi' : ''}">`
    + `<span class="name">${escapeHtml(street.street)}${badge}</span>`
    + `<span class="num">${fmt.km(street.distanceM)} км · ${fmt.percent(share)} %</span></div>`,
  ];

  if (count > 1) {
    for (const p of street.passages || []) {
      const time = p.startMs != null && p.endMs != null
        ? `${fmt.timeOnly(p.startMs)}–${fmt.timeOnly(p.endMs)}`
        : '';
      parts.push(`<div class="passage-row">`
        + `<span class="name">Проезд ${p.index}${time ? ' · ' + escapeHtml(time) : ''}</span>`
        + `<span class="num">${fmt.km(p.distanceM)} км</span></div>`);
    }
  }
  parts.push('</div>');
  return parts.join('');
}

/** Полная таблица отчёта: города, улицы, проезды и итоговая строка. */
export function reportTableHtml(report, unknownPlace = fmt.UNKNOWN_PLACE) {
  const parts = [];
  const total = report.totalDistanceM;

  for (const city of report.cities) {
    const share = total > 0 ? city.distanceM / total : 0;
    parts.push(`<div class="city-header"><span>${escapeHtml(city.city)}</span>`
      + `<span class="num">${fmt.km(city.distanceM)} км · ${fmt.percent(share)} %</span></div>`);
    for (const st of city.streets) parts.push(streetBlockHtml(st, total));
  }

  if (report.unknownCityStreets.length) {
    const share = total > 0 ? report.unknownCityDistanceM / total : 0;
    parts.push(`<div class="city-header"><span>${escapeHtml(unknownPlace)}</span>`
      + `<span class="num">${fmt.km(report.unknownCityDistanceM)} км · ${fmt.percent(share)} %</span></div>`);
    for (const st of report.unknownCityStreets) parts.push(streetBlockHtml(st, total));
  }

  parts.push(`<div class="total-row"><span>Общее расстояние за маршрут</span>`
    + `<span>${fmt.km(total)} км</span></div>`);
  return parts.join('');
}
