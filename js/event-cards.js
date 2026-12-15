/* The event cards on the home and events pages, and the 2027 calendar, all
   built from js/registro-config.js — the same list the sign-up form and the
   server use — so adding an event there is the only step (2026-11-19).
   Redrawn when the language changes. */
import { EVENTS, isOpen, isPast, isCamp } from './registro-config.js';

const lang = () => (typeof I18N !== 'undefined' && I18N.current) || 'es';
const t = (key) => ((typeof BEPRO_TRANSLATIONS !== 'undefined' && BEPRO_TRANSLATIONS[lang()]) || {})[key] || key;
const fill = (key, a, b) => t(key).replace('{a}', a).replace('{b}', b);
const name = (e) => (e.name ? e.name[lang()] : e.leagues.join(' · '));
const divs = (e) => (e.divisions && typeof e.divisions === 'object' ? e.divisions[lang()] : e.divisions || '');
const ages = (e) => (e.ages ? fill('ev_ages', e.ages[0], e.ages[1]) + ' · ' : '') + fill('ev_born', e.years[0], e.years[1]);
/* "Grupos: 2013–2014 · 2015–2016" when the coach splits an event by birth year. */
const groups = (e) => (e.groups ? t('ev_groups') + ' ' + e.groups.map((g) => g[0] + '–' + g[1]).join(' · ') : '');

function el(tag, cls, text) {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text != null) n.textContent = text;
  return n;
}
function cta(primary, key = 'cal_open') {
  const a = el('a', 'btn btn-sm ' + (primary ? 'btn-primary' : 'btn-outline'), t(key));
  a.href = 'registro.html';
  return a;
}
/* Scouting events and the camp are two halves of the site (coach, 2026-11-26). */
const upcoming = () => EVENTS.filter((e) => isOpen(e) && !isCamp(e))
  .sort((x, y) => (x.start || '').localeCompare(y.start || ''));
const camps = () => EVENTS.filter((e) => isOpen(e) && isCamp(e));
/* Camps with all their spots paid (first come, first serve). Only yes/no
   comes from the server, never how many are left (Frank, 2026-12-01). */
const full = new Set();
const prices = {};   // camp id → price from Datos del pago (public for the camp only)
const capLine = (c) => (full.has(c.id) ? t('camp_full') : c.cap ? t('camp_cap').replace('{n}', c.cap) : '');
const campText = () => {
  const c = camps();
  return c.length ? fill('camp_p', Math.min(...c.map((x) => x.years[0])), Math.max(...c.map((x) => x.years[1]))) : '';
};

/* One compact line per event for the home page halves: date, name, ages. */
function row(e, extra) {
  const r = el('a', 'bp-row');
  r.href = isCamp(e) ? '/camp' : 'events.html';
  const main = el('div', 'bp-row-main');
  main.append(el('strong', null, name(e)), el('span', null, ages(e)));
  if (extra) main.append(el('span', 'bp-row-cap', extra));
  r.append(el('div', 'bp-row-date', e.short[lang()]), main);
  return r;
}

function home(box) {
  box.replaceChildren(...upcoming().slice(0, 4).map((e) => row(e)));
}

function homeCamp(box, text) {
  if (text) text.textContent = campText();
  box.replaceChildren(...camps().map((c) => row(c, [prices[c.id], capLine(c)].filter(Boolean).join(' · '))));
}

function campCards(box, text) {
  if (text) text.textContent = campText();
  box.replaceChildren(...camps().map((c) => {
    const card = el('article', 'ev26-card ev26-featured');
    const ul = el('ul', 'ev26-leagues');
    ul.append(el('li', null, name(c) + ' · ' + fill('camp_group', c.years[0], c.years[1])));
    if (c.time) ul.append(el('li', 'ev26-div', c.time[lang()]));
    ul.append(el('li', 'ev26-div', t('camp_includes')));
    if (prices[c.id]) ul.append(el('li', 'ev26-div ev26-price', t('camp_price').replace('{p}', prices[c.id])));
    if (capLine(c)) ul.append(el('li', 'ev26-div', capLine(c)));
    if (c.bring) ul.append(el('li', 'ev26-div', t('camp_bring')));
    if (c.refund) ul.append(el('li', 'ev26-div', c.refund[lang()]));
    const btn = full.has(c.id) ? el('span', 'cal-tag', t('camp_full')) : cta(true);
    if (!full.has(c.id)) { btn.textContent = t('split_camp_btn'); btn.href = '/camp'; }
    card.append(el('div', 'ev26-date', c.dates[lang()]), el('div', 'ev26-years', ages(c)), ul, btn);
    return card;
  }));
}

function openCards(box) {
  box.replaceChildren(...upcoming().map((e, i) => {
    const card = el('article', 'ev26-card' + (i === 0 ? ' ev26-featured' : ''));
    const ul = el('ul', 'ev26-leagues');
    ul.append(el('li', null, name(e)));
    if (divs(e)) ul.append(el('li', 'ev26-div', divs(e)));
    if (groups(e)) ul.append(el('li', 'ev26-div', groups(e)));
    card.append(el('div', 'ev26-date', e.short[lang()]), el('div', 'ev26-years', ages(e)), ul, cta(i === 0));
    return card;
  }));
}

function calendar(box) {
  const year = EVENTS.filter((e) => (e.start || '').startsWith('2027') && !e.dropped);
  const head = el('div', 'cal-row cal-head');
  ['#', t('cal_month'), t('cal_dates'), t('cal_ages'), t('cal_event'), ''].forEach((h) => head.append(el('div', null, h)));
  box.replaceChildren(head, ...year.map((e, i) => {
    const row = el('div', 'cal-row' + (isOpen(e) ? ' cal-open' : ''));
    const month = new Date(e.start + 'T12:00:00Z').toLocaleDateString(lang() === 'en' ? 'en-US' : 'es-MX', { month: 'long', timeZone: 'UTC' });
    const ev = el('div', 'cal-ev');
    ev.append(el('strong', null, name(e)), el('span', null, divs(e)));
    if (e.ages) ev.append(el('span', 'cal-ev-ages', fill('ev_ages', e.ages[0], e.ages[1])));
    if (groups(e)) ev.append(el('span', 'cal-ev-ages', groups(e)));
    const status = el('div', 'cal-status');
    status.append(isPast(e) ? el('span', 'cal-tag', t('cal_done'))
      : isOpen(e) ? cta(false) : el('span', 'cal-tag', t('cal_soon')));
    row.append(el('div', 'cal-n', String(i + 1)), el('div', 'cal-month', month),
      el('div', 'cal-dates', e.dates[lang()].replace(/ de [a-z]+$/i, '').replace(/^[A-Za-z]+ /, '')),
      el('div', 'cal-ages', e.ages ? e.ages[0] + '–' + e.ages[1] : ''), ev, status);
    return row;
  }));
}

function draw() {
  const h = document.getElementById('homeEventCards');
  const o = document.getElementById('evOpenCards');
  const c = document.getElementById('evCalendar');
  const hc = document.getElementById('homeCampCards');
  const ec = document.getElementById('evCampCards');
  if (hc) homeCamp(hc, document.getElementById('homeCampText'));
  if (ec) campCards(ec, document.getElementById('evCampText'));
  if (h) home(h);
  if (o) openCards(o);
  if (c) calendar(c);
}

draw();
if (camps().length && (document.getElementById('homeCampCards') || document.getElementById('evCampCards'))) {
  fetch('/api/register?full').then((r) => (r.ok ? r.json() : {})).then((d) => {
    (d.full || []).forEach((id) => full.add(id));
    Object.assign(prices, d.prices || {});
    if (full.size || Object.keys(prices).length) draw();
  }).catch(() => {});
}
// i18n.js switches the language on the same click; redraw right after it.
document.addEventListener('click', (e) => { if (e.target.closest('.lang-btn')) setTimeout(draw); });
