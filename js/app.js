/* Публичный портфель — рендер из data/*.json + best-effort живые цены.
   Кривая капитала строится ТОЛЬКО из ежедневных снапшотов; живые данные
   обновляют карточки, но никогда не трогают график. */
'use strict';

const $ = (id) => document.getElementById(id);

const nf0 = new Intl.NumberFormat('ru-RU', { maximumFractionDigits: 0 });
const nf2 = new Intl.NumberFormat('ru-RU', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const nf4 = new Intl.NumberFormat('ru-RU', { maximumFractionDigits: 4 });

const rubHtml = (v) => nf0.format(Math.round(v)) + '<span class="rub">₽</span>';
const signRubHtml = (v) => (v < 0 ? '−' : '+') + rubHtml(Math.abs(v));
const pctText = (v) => (v < 0 ? '−' : '+') + nf2.format(Math.abs(v)) + '%';

// Клиентские sanity-границы — те же, что в scripts/update_snapshot.py.
const ETH_OK = (v) => v > 100 && v < 100000;
const FX_OK = (v) => v > 30 && v < 500;

const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)').matches;

const state = { cfg: null, snaps: [], baseTotal: null };

async function loadJson(path) {
  // GitHub Pages кэширует JSON на 600 с — пробиваем кэш меткой времени.
  const r = await fetch(path + '?ts=' + Date.now(), { cache: 'no-store' });
  if (!r.ok) throw new Error(path + ': HTTP ' + r.status);
  return r.json();
}

function qty() {
  const p = state.cfg.position;
  if (p.qty_override != null) return p.qty_override;
  if (p.purchase_usdrub) return p.rub_spent / p.purchase_usdrub / p.entry_price_usd;
  return null;
}

function valueAt(ethUsdt, usdRub) {
  const c = state.cfg;
  const p = c.position;
  const q = qty();
  const ethUsd = q * ethUsdt;
  const ethRub = ethUsd * usdRub;
  const totalRub = ethRub + c.cash_rub;
  return {
    ethUsd, ethRub, totalRub,
    totalUsd: ethUsd + c.cash_rub / usdRub,
    plEthRub: ethRub - p.rub_spent,
    plEthPct: (ethRub - p.rub_spent) / p.rub_spent * 100,
    plEthUsdPct: (ethUsdt - p.entry_price_usd) / p.entry_price_usd * 100,
    plTotalRub: totalRub - c.start_capital_rub,
    plTotalPct: (totalRub - c.start_capital_rub) / c.start_capital_rub * 100,
  };
}

// Дата попадает в innerHTML графика — пропускаем только строгий ISO-формат.
const DATE_OK = (s) => typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s);
const fmtDate = (iso) => { const [y, m, d] = iso.split('-'); return `${d}.${m}.${y}`; };
const fmtDateShort = (iso) => { const [, m, d] = iso.split('-'); return `${d}.${m}`; };

function daysSinceStart() {
  const start = new Date(state.cfg.position.entry_date + 'T00:00:00+03:00');
  return Math.max(1, Math.floor((Date.now() - start.getTime()) / 864e5) + 1);
}

function showBanner(text) {
  const b = $('banner');
  b.textContent = text;
  b.hidden = false;
}

/* ---------- рендер значений ---------- */

// Поколение анимации: live-рендер, пришедший во время count-up,
// должен отменить её, иначе она дотикает до устаревшей суммы.
let totalGen = 0;

function countUp(el, from, to) {
  const gen = ++totalGen;
  if (reducedMotion || from === to) { el.innerHTML = rubHtml(to); return; }
  const t0 = performance.now();
  const dur = 900;
  (function tick(now) {
    if (gen !== totalGen) return;
    const t = Math.min(1, (now - t0) / dur);
    const eased = 1 - Math.pow(1 - t, 3);
    el.innerHTML = rubHtml(from + (to - from) * eased);
    if (t < 1) requestAnimationFrame(tick);
  })(t0);
}

function render(ethUsdt, usdRub, opts = {}) {
  const c = state.cfg;
  const v = valueAt(ethUsdt, usdRub);

  $('hud-total').innerHTML = rubHtml(v.totalRub);
  $('hud-days').textContent = nf0.format(daysSinceStart());
  $('hud-cash').innerHTML = rubHtml(c.cash_rub);

  if (opts.animate) {
    countUp($('total'), c.start_capital_rub, v.totalRub);
  } else {
    totalGen++; // отменить возможную незавершённую анимацию
    $('total').innerHTML = rubHtml(v.totalRub);
  }

  const chip = $('delta');
  chip.innerHTML = signRubHtml(v.plTotalRub) + ' · ' + pctText(v.plTotalPct);
  chip.classList.toggle('gain', v.plTotalRub >= 0);
  chip.classList.toggle('loss', v.plTotalRub < 0);

  $('eth-qty').textContent = nf4.format(qty()) + ' ETH';
  $('eth-entry').textContent = '$' + nf0.format(c.position.entry_price_usd);
  $('eth-price').textContent = '$' + nf2.format(ethUsdt) +
    ' (' + pctText(v.plEthUsdPct) + ')';
  $('eth-value').innerHTML = rubHtml(v.ethRub) + ' · $' + nf0.format(v.ethUsd);
  const pl = $('eth-pl');
  pl.innerHTML = signRubHtml(v.plEthRub) + ' · ' + pctText(v.plEthPct);
  pl.classList.toggle('gain', v.plEthRub >= 0);
  pl.classList.toggle('loss', v.plEthRub < 0);

  $('cash-value').innerHTML = rubHtml(c.cash_rub);

  if (opts.live) {
    document.body.dataset.trend = state.baseTotal == null ? 'flat'
      : v.totalRub > state.baseTotal ? 'up'
      : v.totalRub < state.baseTotal ? 'down' : 'flat';
  }
}

/* ---------- график ---------- */

function buildChart() {
  const c = state.cfg;
  const box = $('chart');
  if (qty() == null) return;

  const pts = state.snaps.map((s) => ({
    date: s.date,
    total: valueAt(s.eth_usdt, s.usd_rub).totalRub,
  }));
  if (pts.length && DATE_OK(c.position.entry_date) && c.position.entry_date < pts[0].date) {
    pts.unshift({ date: c.position.entry_date, total: c.start_capital_rub });
  }
  if (!pts.length) {
    box.innerHTML = '<p class="empty">Первый снимок появится после ближайшего автоматического обновления.</p>';
    return;
  }

  const W = 720, H = 300, padL = 62, padR = 18, padT = 16, padB = 30;
  const plotW = W - padL - padR, plotH = H - padT - padB;
  const start = c.start_capital_rub;
  const vals = pts.map((p) => p.total);
  let lo = Math.min(...vals, start), hi = Math.max(...vals, start);
  const span = (hi - lo) || start * 0.02;
  lo -= span * 0.07; hi += span * 0.07;

  const x = (i) => pts.length === 1 ? padL + plotW / 2 : padL + (i / (pts.length - 1)) * plotW;
  const y = (v) => padT + (1 - (v - lo) / (hi - lo)) * plotH;
  // при малом разбросе двух знаков после запятой не хватает — подписи слипаются
  const decY = (hi - lo) < 60000 ? 3 : 2;
  const nfY = new Intl.NumberFormat('ru-RU',
    { minimumFractionDigits: decY, maximumFractionDigits: decY });
  const mln = (v) => nfY.format(v / 1e6) + ' млн';

  let s = `<svg viewBox="0 0 ${W} ${H}" preserveAspectRatio="xMidYMid meet" aria-hidden="true">`;
  s += `<defs><linearGradient id="eq" x1="0" y1="0" x2="0" y2="1">
    <stop offset="0" stop-color="rgba(27,79,216,.28)"/>
    <stop offset="1" stop-color="rgba(27,79,216,0)"/></linearGradient></defs>`;

  for (let k = 1; k <= 4; k++) {
    const v = lo + (k / 5) * (hi - lo);
    s += `<line x1="${padL}" y1="${y(v).toFixed(1)}" x2="${W - padR}" y2="${y(v).toFixed(1)}"
      stroke="#d7e6f7" stroke-width="1"/>`;
    s += `<text x="${padL - 8}" y="${(y(v) + 4).toFixed(1)}" text-anchor="end"
      font-size="11" font-family="system-ui" fill="#172554">${mln(v)}</text>`;
  }

  const yStart = y(start);
  s += `<line x1="${padL}" y1="${yStart.toFixed(1)}" x2="${W - padR}" y2="${yStart.toFixed(1)}"
    stroke="#d89800" stroke-width="1.5" stroke-dasharray="6 4"/>`;
  s += `<text x="${W - padR - 4}" y="${(yStart - 6).toFixed(1)}" text-anchor="end"
    font-size="11" font-family="system-ui" fill="#d89800">старт</text>`;

  if (pts.length > 1) {
    const line = pts.map((p, i) => `${x(i).toFixed(1)},${y(p.total).toFixed(1)}`).join(' ');
    s += `<path d="M${padL},${(H - padB).toFixed(1)} L${line.replace(/ /g, ' L')} L${(W - padR).toFixed(1)},${(H - padB).toFixed(1)} Z" fill="url(#eq)" stroke="none"/>`;
    s += `<polyline points="${line}" fill="none" stroke="#1b4fd8" stroke-width="3"
      stroke-linejoin="round" stroke-linecap="round"/>`;
  }

  const dotIdx = pts.length <= 20 ? pts.map((_, i) => i) : [0, pts.length - 1];
  for (const i of dotIdx) {
    const last = i === pts.length - 1;
    const cx = x(i).toFixed(1), cy = y(pts[i].total).toFixed(1);
    if (last) s += `<circle class="last-dot" cx="${cx}" cy="${cy}" r="6" fill="none" stroke="#ffc800" stroke-width="2.5"/>`;
    s += `<circle cx="${cx}" cy="${cy}" r="${last ? 5 : 4}" fill="#fff" stroke="#ffc800" stroke-width="2.5">
      <title>${fmtDateShort(pts[i].date)} — ${nf0.format(Math.round(pts[i].total))} ₽</title></circle>`;
  }

  const nLabels = Math.min(6, pts.length);
  const seen = new Set();
  for (let k = 0; k < nLabels; k++) {
    const i = nLabels === 1 ? 0 : Math.round((k / (nLabels - 1)) * (pts.length - 1));
    if (seen.has(i)) continue;
    seen.add(i);
    const anchor = pts.length === 1 ? 'middle'
      : i === 0 ? 'start' : i === pts.length - 1 ? 'end' : 'middle';
    s += `<text x="${x(i).toFixed(1)}" y="${H - 8}" text-anchor="${anchor}"
      font-size="11" font-family="system-ui" fill="#172554">${fmtDateShort(pts[i].date)}</text>`;
  }

  s += '</svg>';
  box.innerHTML = s;
}

/* ---------- живые цены (best effort) ---------- */

function withTimeout(ms) {
  const c = new AbortController();
  setTimeout(() => c.abort(), ms);
  return c.signal;
}

async function fetchLive() {
  if (qty() == null) return;
  let eth = null, fx = null;

  try {
    const d = await (await fetch(
      'https://data-api.binance.vision/api/v3/ticker/price?symbol=ETHUSDT',
      { signal: withTimeout(5000) })).json();
    const v = parseFloat(d.price);
    if (ETH_OK(v)) eth = v;
  } catch (e) { /* остаёмся на снапшоте */ }

  try {
    const d = await (await fetch('https://www.cbr-xml-daily.ru/daily_json.js',
      { signal: withTimeout(5000) })).json();
    const v = d.Valute.USD.Value / d.Valute.USD.Nominal;
    if (FX_OK(v)) fx = v;
  } catch (e) { /* попробуем запасной источник */ }
  // запасной источник и при исключении, и при провале sanity-границ
  if (fx == null) {
    try {
      const d = await (await fetch('https://open.er-api.com/v6/latest/USD',
        { signal: withTimeout(5000) })).json();
      const v = d.rates.RUB;
      if (FX_OK(v)) fx = v;
    } catch (e2) { /* остаёмся на снапшоте */ }
  }

  const last = state.snaps[state.snaps.length - 1];
  if (eth == null) return; // без живой цены ETH обновлять нечего
  if (fx == null) {
    if (!last) return;
    fx = last.usd_rub; // живой ETH + курс из снапшота
  }

  render(eth, fx, { live: true });
  $('live').hidden = false;
  const t = new Date().toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' });
  $('live-echo').textContent = '· живые данные ' + t;
}

/* ---------- старт ---------- */

(async function main() {
  try {
    const [cfg, hist] = await Promise.all([
      loadJson('data/config.json'),
      loadJson('data/history.json'),
    ]);
    state.cfg = cfg;
    state.snaps = (hist.snapshots || []).filter((s) => DATE_OK(s.date))
      .slice().sort((a, b) => a.date < b.date ? -1 : 1);
  } catch (e) {
    showBanner('Не удалось загрузить данные портфеля: ' + e.message);
    return;
  }

  document.title = state.cfg.title;
  $('start-date').textContent = fmtDate(state.cfg.position.entry_date);

  if (qty() == null) {
    showBanner('Конфигурация не завершена: в data/config.json не задан курс покупки (purchase_usdrub) или количество (qty_override).');
    return;
  }

  const last = state.snaps[state.snaps.length - 1];
  if (last) {
    state.baseTotal = valueAt(last.eth_usdt, last.usd_rub).totalRub;
    render(last.eth_usdt, last.usd_rub, { animate: true });
    $('updated').textContent = new Date(last.ts_utc).toLocaleString('ru-RU', {
      timeZone: 'Europe/Moscow', day: '2-digit', month: '2-digit',
      year: 'numeric', hour: '2-digit', minute: '2-digit',
    }) + ' МСК';
  } else {
    showBanner('Первый снимок появится после ближайшего автоматического обновления.');
  }

  buildChart();
  fetchLive();
})();
