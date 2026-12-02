(() => {
'use strict';
const E = window.Engine, S = E.STRATEGIES;
// strategies the bot actually runs (others stay defined so old records still display)
const ACTIVE = Object.fromEntries(Object.entries(S).filter(([k]) => E.DEFAULTS.enabled[k]));
const $ = id => document.getElementById(id);

// ---------- tiny DOM helper (all text goes in as text, never HTML) ----------
function h(tag, attrs, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v == null || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k === 'style') el.style.cssText = v;
    else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else el.setAttribute(k, v);
  }
  for (const k of kids.flat()) if (k != null && k !== false) el.append(k instanceof Node ? k : String(k));
  return el;
}

// ---------- settings (per browser) ----------
const PREF_KEY = 'signallab.prefs.v2';
let prefs = { acct: 10000, risk: 0.5, sound: true, notify: false };
try { Object.assign(prefs, JSON.parse(localStorage.getItem(PREF_KEY) || '{}')); } catch {}
const savePrefs = () => { try { localStorage.setItem(PREF_KEY, JSON.stringify(prefs)); } catch {} };
const riskUsd = () => prefs.acct * prefs.risk / 100;

// ---------- formatting ----------
const fmtP = p => E.fmt(p);
const usd = x => (x < 0 ? '−$' : '$') + Math.abs(x).toLocaleString('en-US', { maximumFractionDigits: Math.abs(x) < 100 ? 2 : 0 });
const sgnR = r => (r > 0 ? '+' : r < 0 ? '−' : '') + Math.abs(r).toFixed(2) + 'R';
const sgnUsd = r => (r > 0 ? '+' : '') + usd(r * riskUsd());
const pct = x => Math.round(x * 100) + '%';
function when(t) {
  const d = new Date(t), now = new Date();
  const time = d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  if (d.toDateString() === now.toDateString()) return time;
  return d.toLocaleDateString([], { month: 'short', day: 'numeric' }) + ', ' + time;
}
function ago(t) {
  const s = Math.max(0, (Date.now() - t) / 1000);
  if (s < 60) return 'just now';
  if (s < 3600) return Math.floor(s / 60) + ' min ago';
  if (s < 86400) return Math.floor(s / 3600) + ' h ago';
  return Math.floor(s / 86400) + ' d ago';
}
function until(t) {
  const m = Math.round((t - Date.now()) / 60000);
  if (m <= 0) return 'any moment now';
  if (m < 60) return `in ${m} min`;
  return `in ${Math.floor(m / 60)} h ${m % 60} min`;
}
const coinOf = sym => sym.replace(/USDT$/, '');

// ---------- state ----------
let state = null, seen = null, tab = 'live', firstLoad = true;

async function poll() {
  try {
    const r = await fetch('/api/state', { cache: 'no-store' });
    if (!r.ok) throw new Error('HTTP ' + r.status);
    state = await r.json();
    state.all = state.signals;
    applyFilter();
    onState();
  } catch (e) {
    setBot('err', 'Can\'t reach the bot. Is the server running?');
  }
}
function syncCoinPicker() {
  const sel = $('bSym');
  const want = state.symbols.join(',');
  if (sel.dataset.syms === want) return;
  const cur = sel.value;
  sel.textContent = '';
  for (const sym of state.symbols) sel.append(h('option', { value: sym }, coinOf(sym)));
  if (state.symbols.includes(cur)) sel.value = cur;
  sel.dataset.syms = want;
}
function onState() {
  const st = state;
  syncCoinPicker();
  $('demoBanner').hidden = !st.demo;
  if (st.error && !st.lastScan) setBot('err', 'Starting… ' + st.error);
  else if (st.error) setBot('err', 'Market data problem: ' + st.error.slice(0, 140));
  else if (!st.lastScan) setBot('', 'Bot is starting its first scan…');
  else setBot('ok', `Bot is watching ${watchText()} · checked ${ago(st.lastScan)} · prices from ${st.source}`);

  // new / finished signal alerts
  const ids = new Map(st.signals.map(s => [s.id, s.status]));
  if (seen && !firstLoad) {
    for (const s of st.signals) {
      if (!seen.has(s.id)) alertNew(s);
      else if (!E.FINAL[seen.get(s.id)] && E.FINAL[s.status]) alertDone(s);
    }
  }
  seen = ids; firstLoad = false;
  renderKpis(); renderTab();
}
// "A-grade only" shows just the setups that passed every must-have rule (the ones sent to Telegram)
function applyFilter() { if (state) state.signals = prefs.onlyA ? state.all.filter(s => s.approved) : state.all; }
$('onlyA').checked = prefs.onlyA !== false;
prefs.onlyA = $('onlyA').checked;
$('onlyA').onchange = () => { prefs.onlyA = $('onlyA').checked; savePrefs(); if (state) { applyFilter(); seen = new Map(state.signals.map(s => [s.id, s.status])); renderKpis(); renderTab(); } };
function setBot(kind, text) { const b = $('botStatus'); b.className = 'bot-status ' + kind; $('botText').textContent = text; }

// ---------- KPIs ----------
function renderKpis() {
  const sig = state.signals, st = E.stats(sig);
  $('kWin').textContent = st.closed ? pct(st.winRate) : '–';
  $('kWin').className = 'k-value ' + (st.closed ? (st.winRate >= 0.4 ? 'pos' : 'neg') : '');
  $('kWinSub').textContent = st.closed ? `${st.wins} wins · ${st.losses} losses` : 'No finished trades yet';
  $('kPnl').textContent = st.closed ? sgnUsd(st.totalR) : '–';
  $('kPnl').className = 'k-value ' + (st.totalR > 0 ? 'pos' : st.totalR < 0 ? 'neg' : '');
  $('kPnlSub').textContent = st.closed ? `${sgnR(st.totalR)} · $${prefs.acct.toLocaleString()} demo, ${prefs.risk}% risk` : `on a $${prefs.acct.toLocaleString()} demo, ${prefs.risk}% risk`;
  $('kActive').textContent = st.open + st.pending;
  $('kActiveSub').textContent = `${st.open} running · ${st.pending} waiting for entry`;
  $('kTotal').textContent = sig.length;
  $('kTotalSub').textContent = state.startedAt ? `since ${when(state.startedAt)}` : '';
}

// ---------- tabs ----------
for (const b of document.querySelectorAll('.tabs button')) b.onclick = () => {
  tab = b.dataset.tab;
  for (const x of document.querySelectorAll('.tabs button')) x.setAttribute('aria-selected', x === b ? 'true' : 'false');
  for (const p of document.querySelectorAll('.panel')) p.hidden = p.id !== 'tab-' + tab;
  renderTab();
};
function renderTab() {
  if (!state && tab !== 'guide' && tab !== 'backtest') return;
  if (tab === 'live') renderLive();
  if (tab === 'history') renderHistory();
  if (tab === 'perf') renderPerf();
}

// ---------- signal card ----------
function card(s) {
  const L = s.side === 1, st = S[s.strat];
  const qty = riskUsd() / s.risk, notional = qty * s.entry;
  const tpR = Math.abs(s.tp - s.entry) / s.risk;
  const order = s.kind === 'limit'
    ? [h('span', { class: 'badge' }, 'LIMIT ORDER'), `${L ? 'Buy' : 'Sell'} at ${fmtP(s.entry)}`]
    : [h('span', { class: 'badge' }, 'MARKET (CMP)'), `${L ? 'Buy' : 'Sell'} now, around ${fmtP(s.entry)}`];
  return h('article', { class: 'sig' },
    h('div', { class: 'sig-top' },
      h('div', {},
        h('div', {}, h('span', { class: 'side ' + (L ? 'long' : 'short') }, L ? '▲ LONG' : '▼ SHORT'), h('span', { class: 'coin' }, coinOf(s.sym))),
        h('div', { class: 'sig-sub' }, `Sent ${when(s.sentAt || s.barClose)} · ${ago(s.sentAt || s.barClose)}`)),
      h('div', { style: 'display:flex;flex-direction:column;align-items:flex-end;gap:6px' },
        h('span', { class: 'strat-chip', title: st.plain }, h('span', { class: 'dot', style: `background:${st.color}` }), `${st.name} · ${s.tf}`),
        s.grade ? h('span', { class: 'grade g' + s.grade.replace('+', 'p') }, `Grade ${s.grade}`) : null)),
    h('div', { class: 'todo' },
      h('div', { class: 'order-line' }, ...order),
      h('div', { class: 'todo-row' }, h('span', { class: 'lab' }, 'Stop loss (SL)'),
        h('span', { class: 'val neg' }, fmtP(s.sl), h('small', {}, `lose ${usd(riskUsd())} if hit (−1R)`))),
      h('div', { class: 'todo-row' }, h('span', { class: 'lab' }, 'Take profit (TP)'),
        h('span', { class: 'val pos' }, fmtP(s.tp), h('small', {}, `win ${usd(riskUsd() * tpR)} if hit (+${tpR.toFixed(1)}R)`))),
      h('div', { class: 'todo-row' }, h('span', { class: 'lab' }, 'Position size'),
        h('span', { class: 'val' }, `${qty < 1 ? qty.toPrecision(3) : qty.toFixed(2)} ${coinOf(s.sym)}`, h('small', {}, `about ${usd(notional)} position`)))),
    stateBox(s),
    entryHint(s),
    s.checks ? h('details', {}, h('summary', {}, `Grade ${s.grade} · confirmation checklist (${s.checks.filter(x => x.ok).length}/${s.checks.length})`),
      h('ul', { class: 'checklist' }, ...s.checks.map(x => h('li', { class: x.ok ? 'ok' : 'no' }, `${x.ok ? '✅' : x.hard ? '❌' : '➖'} ${x.label}${!x.ok && x.hard ? ' (must-have)' : ''}`))),
      s.skip ? h('p', { style: 'color:var(--warn)' }, s.skip) : null) : null,
    h('details', {}, h('summary', {}, 'Why this signal?'), h('p', {}, s.why || s.note)),
    h('div', { class: 'sig-foot' },
      h('span', { class: 'agree' }, s.confluence && s.confluence.length ? `Also agreed: ${s.confluence.map(c => S[c].name).join(', ')}` : ''),
      h('button', { class: 'btn small', onclick: () => openChart(s) }, 'Show on chart')));
}
// Can I still get in? Only for live signals.
function entryHint(s) {
  if (s.status === 'pending') return h('div', { class: 'entry-hint', style: 'color:var(--info)' }, `👉 Not too late: place the limit order at ${fmtP(s.entry)} if you haven't.`);
  if (s.status !== 'open') return null;
  if (s.kind === 'limit') return h('div', { class: 'entry-hint', style: 'color:var(--muted)' }, '🎯 Entry triggered. If your order didn\'t fill, don\'t chase it.');
  const r = s.liveR || 0;
  if (r >= 0.5) return h('div', { class: 'entry-hint', style: 'color:var(--warn)' }, `⚠️ Too late to enter: price already moved ${sgnR(r)} toward the target.`);
  if (r <= -0.5) return h('div', { class: 'entry-hint', style: 'color:var(--bad)' }, '⚠️ Price is moving against it. Skip if you are not in yet.');
  return h('div', { class: 'entry-hint', style: 'color:var(--good)' }, `✅ Still OK to enter: price ${s.lastPrice ? fmtP(s.lastPrice) : ''} is close to the entry.`);
}
function stateBox(s) {
  const r = s.r, box = (cls, ic, title, small) => h('div', { class: 'state ' + cls }, h('span', { class: 'ic', 'aria-hidden': 'true' }, ic), h('div', {}, h('b', {}, title), small ? h('span', { class: 'small' }, small) : null));
  switch (s.status) {
    case 'pending': return box('pending', '⏳', 'Waiting for price to reach your entry',
      s.expiresAt ? `If it hasn't filled by ${when(s.expiresAt)} (${until(s.expiresAt)}), cancel the order. The bot will mark it expired.` : '');
    case 'open': return box('open', '▶', `Trade is running · now ${sgnR(s.liveR || 0)} (${sgnUsd(s.liveR || 0)})`,
      (s.beOn ? `🛡 Stop moved to entry (${fmtP(s.entry)}): this trade can no longer lose. ` : '') +
      (s.exitRule ? 'Take profit as soon as price closes back past its 5-period average (the bot will tell you). ' : '') +
      (s.timeLimit ? `Closes by itself at ${when(s.timeLimit)} if nothing else happens.` : ''));
    case 'win': return box('win', '✅', `PROFIT · take profit hit · ${sgnR(r)} (${sgnUsd(r)})`, `Closed ${when(s.closeT)}`);
    case 'loss': return box('loss', '❌', `LOSS · ${s.exitRule ? 'closed' : 'stop loss hit'} · ${sgnR(r)} (${sgnUsd(r)})`, `Closed ${when(s.closeT)}`);
    case 'breakeven': return box('timeout', '🛡', `BREAKEVEN · stopped at entry · ${sgnR(r)} (${sgnUsd(r)})`, `The stop had been moved to entry after +1R, so only fees were lost. Closed ${when(s.closeT)}`);
    case 'timeout': return box('timeout', '⏱', `Closed at the time limit · ${sgnR(r)} (${sgnUsd(r)})`, `Neither SL nor TP was hit in time. Closed ${when(s.closeT)}`);
    case 'missed': return box('missed', '➖', 'No trade · missed', 'Price hit the target before your entry filled. Nothing gained or lost.');
    default: return box('expired', '➖', 'No trade · expired', 'Price never came back to the entry. Nothing gained or lost.');
  }
}

// ---------- live tab ----------
function renderLive() {
  const sig = state.signals;
  const active = sig.filter(s => s.status === 'open' || s.status === 'pending').sort((a, b) => b.t - a.t);
  const done = sig.filter(s => E.FINAL[s.status]).sort((a, b) => (b.closeT || b.t) - (a.closeT || a.t)).slice(0, 6);
  const a = $('activeCards'); a.textContent = '';
  if (!active.length) a.append(h('div', { class: 'empty-big' },
    h('b', {}, 'No active signals right now.'), h('br'),
    `The bot watches ${state.symbols.length} pairs (${state.symbols.map(coinOf).join(', ')}) and checks each one every time a candle closes. When a setup passes the rules, a card shows up here with the exact order to place`,
    state.telegram && state.telegram.linked ? ' and you get a Telegram message.' : '.',
    h('br'), 'Good setups can take hours. That is normal.'));
  for (const s of active) a.append(card(s));
  const d = $('doneCards'); d.textContent = '';
  if (!done.length) d.append(h('div', { class: 'empty-big' }, 'Finished signals will show here with PROFIT or LOSS.'));
  for (const s of done) d.append(card(s));
}

// ---------- history ----------
function fillFilter(sel, items) {
  const cur = sel.value;
  const keep = sel.options[0];
  sel.textContent = ''; sel.append(keep);
  for (const [v, t] of items) sel.append(h('option', { value: v }, t));
  sel.value = cur;
}
function histRows() {
  const fs = $('fStrat').value, fy = $('fSym').value, fr = $('fRes').value;
  return state.signals.filter(s =>
    (!fs || s.strat === fs) && (!fy || s.sym === fy) &&
    (!fr || (fr === 'win' && E.isClosedTrade(s) && s.r > 0) || (fr === 'loss' && E.isClosedTrade(s) && s.r <= 0) ||
      (fr === 'active' && (s.status === 'open' || s.status === 'pending')) || (fr === 'noentry' && (s.status === 'expired' || s.status === 'missed'))));
}
const RES_TEXT = { win: 'Profit', loss: 'Loss', breakeven: 'Breakeven', timeout: 'Time limit', open: 'Running', pending: 'Waiting', expired: 'Expired', missed: 'Missed' };
function renderHistory() {
  fillFilter($('fStrat'), Object.entries(ACTIVE).map(([k, s]) => [k, s.name]));
  fillFilter($('fSym'), [...new Set(state.signals.map(s => s.sym).concat(state.symbols))].map(x => [x, coinOf(x)]));
  const rows = histRows(), tb = $('histTable').querySelector('tbody');
  tb.textContent = '';
  if (!rows.length) tb.append(h('tr', {}, h('td', { colspan: 10, style: 'text-align:center;color:var(--muted);padding:28px' }, 'No signals yet. They will be listed here as the bot finds them.')));
  for (const s of rows.slice(0, 500)) {
    const r = E.isClosedTrade(s) ? s.r : s.status === 'open' ? s.liveR : null;
    const cls = s.status === 'timeout' ? (s.r > 0 ? 'win' : 'loss') : s.status;
    tb.append(h('tr', { class: 'click', onclick: () => openChart(s) },
      h('td', {}, when(s.sentAt || s.barClose)),
      h('td', {}, h('b', {}, coinOf(s.sym))),
      h('td', { class: s.side === 1 ? 'pos' : 'neg' }, h('b', {}, s.side === 1 ? '▲ Long' : '▼ Short')),
      h('td', {}, h('span', { class: 'dot', style: `background:${S[s.strat].color};margin-right:6px` }), S[s.strat].name),
      h('td', {}, s.kind === 'limit' ? 'Limit' : 'Market'),
      h('td', { class: 'num' }, fmtP(s.entry)), h('td', { class: 'num' }, fmtP(s.sl)), h('td', { class: 'num' }, fmtP(s.tp)),
      h('td', {}, h('span', { class: 'res ' + cls }, s.status === 'timeout' ? (s.r > 0 ? 'Profit (time)' : 'Loss (time)') : RES_TEXT[s.status])),
      h('td', { class: 'num ' + (r > 0 ? 'pos' : r < 0 ? 'neg' : '') }, r == null ? '–' : `${sgnUsd(r)} (${sgnR(r)})`)));
  }
  const st = E.stats(rows);
  $('histSummary').textContent = rows.length ? `${rows.length} signals shown · ${st.closed} finished · win rate ${st.closed ? pct(st.winRate) : '–'} · result ${sgnUsd(st.totalR)} (${sgnR(st.totalR)})` : '';
}
for (const id of ['fStrat', 'fSym', 'fRes']) $(id).onchange = renderHistory;
$('csvBt').onclick = () => {
  if (!state) return;
  const head = ['sent', 'coin', 'side', 'strategy', 'timeframe', 'order', 'entry', 'stop_loss', 'take_profit', 'status', 'result_R', 'result_usd', 'why'];
  const q = v => '"' + String(v).replace(/"/g, '""') + '"';
  const lines = [head.join(',')].concat(histRows().map(s => {
    const r = E.isClosedTrade(s) ? s.r : '';
    return [new Date(s.sentAt || s.barClose).toISOString(), s.sym, s.side === 1 ? 'LONG' : 'SHORT', S[s.strat].name, s.tf, s.kind, s.entry, s.sl, s.tp, s.status,
      r === '' ? '' : r.toFixed(3), r === '' ? '' : (r * riskUsd()).toFixed(2), q(s.why || s.note)].join(',');
  }));
  const a = h('a', { href: URL.createObjectURL(new Blob([lines.join('\n')], { type: 'text/csv' })), download: 'signal-lab-history.csv' });
  document.body.append(a); a.click(); a.remove();
};

// ---------- performance ----------
function renderPerf() {
  const rows = Object.entries(ACTIVE).map(([k, s]) => ({ k, s, st: E.stats(state.signals.filter(x => x.strat === k)) }));
  const ranked = rows.filter(r => r.st.closed >= 5).sort((a, b) => b.st.totalR - a.st.totalR);
  const best = ranked[0] && ranked[0].st.totalR > 0 ? ranked[0] : null;
  const v = $('perfVerdict'); v.textContent = '';
  const total = E.stats(state.signals);
  if (!total.closed) v.append('No finished trades yet. As signals hit their take profit or stop loss, this page will show which strategy is really working.');
  else if (best) v.append(h('b', {}, `${best.s.name} is leading: `), `${pct(best.st.winRate)} wins over ${best.st.closed} trades, ${sgnUsd(best.st.totalR)} (${sgnR(best.st.totalR)}).`,
    best.st.closed < 20 ? ' Still a small sample, so keep testing.' : '');
  else v.append(`No strategy is in profit yet (${total.closed} finished trades). Keep collecting results before deciding.`);

  const g = $('perfGrid'); g.textContent = '';
  for (const r of rows) {
    const st = r.st, isBest = best && best.k === r.k;
    const bestTarget = st.closed >= 5 ? [[1, st.hit1], [2, st.hit2], [3, st.hit3], [5, st.hit5]].reduce((b, [x, p]) => (x * p - (1 - p) > b[0] ? [x * p - (1 - p), x] : b), [-Infinity, 1])[1] : null;
    g.append(h('div', { class: 'sc' + (isBest ? ' best' : '') },
      h('div', { class: 'sc-head' }, h('span', {}, h('span', { class: 'dot', style: `background:${r.s.color};margin-right:8px` }), r.s.name), isBest ? h('span', { class: 'best-tag' }, 'BEST') : null),
      h('div', { class: 'sc-big ' + (st.closed ? (st.totalR >= 0 ? 'pos' : 'neg') : '') }, st.closed ? pct(st.winRate) : '–'),
      h('div', { class: 'bar' }, h('span', { style: `width:${Math.round(st.winRate * 100)}%;background:${r.s.color}` })),
      h('div', { class: 'sc-rows' },
        h('span', {}, 'Finished trades'), h('span', {}, `${st.closed} (${st.wins}W / ${st.losses}L)`),
        h('span', {}, 'Profit'), h('span', { class: st.totalR > 0 ? 'pos' : st.totalR < 0 ? 'neg' : '' }, st.closed ? `${sgnUsd(st.totalR)}` : '–'),
        h('span', {}, 'Average per trade'), h('span', {}, st.closed ? sgnR(st.avgR) : '–'),
        h('span', {}, 'Worst losing run'), h('span', {}, st.closed ? `−${st.maxDD.toFixed(1)}R` : '–'),
        h('span', {}, 'Active now'), h('span', {}, String(st.open + st.pending)),
        h('span', {}, 'No-trade (expired)'), h('span', {}, String(st.expired))),
      h('div', { class: 'sc-note' }, bestTarget ? `Price reached 1R in ${pct(st.hit1)} of trades, 2R in ${pct(st.hit2)}, 3R in ${pct(st.hit3)}. Best target so far: ${bestTarget}R.` : r.s.plain)));
  }
  drawCurve($('perfCurve'), $('perfLegend'), rows.map(r => ({ name: r.s.name, color: r.s.color, curve: r.st.curve })));

  const tb = $('coinTable').querySelector('tbody'); tb.textContent = '';
  const syms = [...new Set(state.signals.map(s => s.sym).concat(state.symbols))];
  for (const sym of syms) {
    const st = E.stats(state.signals.filter(s => s.sym === sym));
    tb.append(h('tr', {}, h('td', {}, h('b', {}, coinOf(sym))), h('td', { class: 'num' }, st.closed), h('td', { class: 'num' }, st.closed ? pct(st.winRate) : '–'),
      h('td', { class: 'num ' + (st.totalR > 0 ? 'pos' : st.totalR < 0 ? 'neg' : '') }, st.closed ? `${sgnUsd(st.totalR)} (${sgnR(st.totalR)})` : '–')));
  }
}

function drawCurve(cv, legendEl, series) {
  const css = getComputedStyle(document.documentElement);
  const muted = css.getPropertyValue('--muted').trim(), line = css.getPropertyValue('--line').trim();
  const dpr = window.devicePixelRatio || 1, w = cv.clientWidth, hgt = cv.clientHeight;
  cv.width = w * dpr; cv.height = hgt * dpr;
  const g = cv.getContext('2d'); g.scale(dpr, dpr); g.clearRect(0, 0, w, hgt);
  const live = series.filter(s => s.curve.length);
  legendEl.textContent = '';
  for (const s of series) legendEl.append(h('span', {}, h('span', { class: 'dot', style: `background:${s.color}` }), `${s.name}${s.curve.length ? ' ' + sgnR(s.curve[s.curve.length - 1].eq) : ''}`));
  if (!live.length) { g.fillStyle = muted; g.font = '14px Inter, sans-serif'; g.fillText('The chart fills in as trades finish.', 12, 30); return; }
  let t0 = Infinity, t1 = -Infinity, lo = 0, hi = 0;
  for (const s of live) for (const p of s.curve) { t0 = Math.min(t0, p.t); t1 = Math.max(t1, p.t); lo = Math.min(lo, p.eq); hi = Math.max(hi, p.eq); }
  t0 -= 1; if (t1 <= t0) t1 = t0 + 1; if (hi - lo < 2) { hi += 1; lo -= 1; }
  const P = { l: 44, r: 12, t: 10, b: 24 };
  const X = t => P.l + (t - t0) / (t1 - t0) * (w - P.l - P.r), Y = v => P.t + (hi - v) / (hi - lo) * (hgt - P.t - P.b);
  const raw = (hi - lo) / 4, mag = Math.pow(10, Math.floor(Math.log10(raw))), step = [1, 2, 5, 10].map(m => m * mag).find(s => s >= raw);
  g.font = '11px JetBrains Mono, monospace'; g.fillStyle = muted; g.strokeStyle = line; g.lineWidth = 1;
  for (let v = Math.ceil(lo / step) * step; v <= hi + 1e-9; v += step) { g.beginPath(); g.moveTo(P.l, Y(v)); g.lineTo(w - P.r, Y(v)); g.stroke(); g.fillText((v > 0 ? '+' : '') + v.toFixed(step < 1 ? 1 : 0) + 'R', 2, Y(v) + 4); }
  g.fillText(new Date(t0).toLocaleDateString([], { month: 'short', day: 'numeric' }), P.l, hgt - 6);
  const endLabel = new Date(t1).toLocaleDateString([], { month: 'short', day: 'numeric' });
  g.fillText(endLabel, w - P.r - g.measureText(endLabel).width, hgt - 6);
  g.strokeStyle = muted; g.setLineDash([4, 4]); g.beginPath(); g.moveTo(P.l, Y(0)); g.lineTo(w - P.r, Y(0)); g.stroke(); g.setLineDash([]);
  for (const s of live) {
    g.strokeStyle = s.color; g.lineWidth = 2; g.beginPath(); g.moveTo(X(t0), Y(0));
    for (const p of s.curve) g.lineTo(X(p.t), Y(p.eq));
    g.stroke();
    const e = s.curve[s.curve.length - 1]; g.fillStyle = s.color; g.beginPath(); g.arc(X(e.t), Y(e.eq), 3.5, 0, 7); g.fill();
  }
}

// ---------- backtest ----------
let btData = null, btChart = null;
$('btRun').onclick = async () => {
  const b = $('btRun'); b.disabled = true; b.textContent = 'Running…';
  const out = $('btOut'); out.textContent = ''; out.append(h('div', { class: 'empty-big' }, 'Downloading past prices and replaying the strategies…'));
  try {
    const q = new URLSearchParams({ symbol: $('bSym').value, tf: $('bTf').value, bars: $('bBars').value, rr: $('bRr').value });
    const r = await fetch('/api/backtest?' + q);
    const j = await r.json();
    if (!r.ok || j.error) throw new Error(j.error || 'HTTP ' + r.status);
    btData = j; renderBacktest();
  } catch (e) {
    out.textContent = ''; out.append(h('div', { class: 'empty-big' }, h('b', {}, 'Could not run the backtest. '), e.message));
  } finally { b.disabled = false; b.textContent = 'Run backtest'; }
};
function renderBacktest() {
  const d = btData, out = $('btOut'); out.textContent = '';
  const rows = Object.entries(ACTIVE).map(([k, s]) => ({ k, s, st: d.stats[k] }));
  const ranked = rows.filter(r => r.st.closed >= 5).sort((a, b) => b.st.totalR - a.st.totalR);
  const best = ranked[0] && ranked[0].st.totalR > 0 ? ranked[0] : null;
  const days = Math.round((d.to - d.from) / 864e5);
  const verdict = h('div', { class: 'verdict' },
    h('div', {}, `Tested ${coinOf(d.symbol)} on ${d.tf} candles over the last ${days} days (${d.bars.toLocaleString()} candles, prices from ${d.source}), target ${d.rr}R.`),
    best ? h('div', { style: 'margin-top:6px' }, h('b', {}, `Best: ${best.s.name}`), ` with ${best.st.closed} trades, ${pct(best.st.winRate)} wins, ${sgnUsd(best.st.totalR)} (${sgnR(best.st.totalR)}) on your demo settings.`)
      : h('div', { style: 'margin-top:6px' }, h('b', {}, 'No strategy made money on this test.'), ' Try another coin, candle size or target.'));
  const tbl = h('table', { class: 'tbl' },
    h('thead', {}, h('tr', {}, ...['Strategy', 'Trades', 'Win rate', 'Profit', 'Avg per trade', 'Worst losing run', 'Reached 1R', 'Reached 2R', 'Reached 3R', 'No-trade'].map(x => h('th', {}, x)))),
    h('tbody', {}, ...rows.map(r => {
      const st = r.st;
      return h('tr', {},
        h('td', {}, h('span', { class: 'dot', style: `background:${r.s.color};margin-right:7px` }), h('b', {}, r.s.name), best && best.k === r.k ? h('span', { class: 'best-tag', style: 'margin-left:8px' }, 'BEST') : null),
        h('td', { class: 'num' }, st.closed), h('td', { class: 'num' }, st.closed ? pct(st.winRate) : '–'),
        h('td', { class: 'num ' + (st.totalR > 0 ? 'pos' : st.totalR < 0 ? 'neg' : '') }, st.closed ? `${sgnUsd(st.totalR)} (${sgnR(st.totalR)})` : '–'),
        h('td', { class: 'num' }, st.closed ? sgnR(st.avgR) : '–'), h('td', { class: 'num' }, st.closed ? `−${st.maxDD.toFixed(1)}R` : '–'),
        h('td', { class: 'num' }, st.closed ? pct(st.hit1) : '–'), h('td', { class: 'num' }, st.closed ? pct(st.hit2) : '–'), h('td', { class: 'num' }, st.closed ? pct(st.hit3) : '–'),
        h('td', { class: 'num' }, st.expired));
    })));
  const explain = h('p', { class: 'hint' }, '"Reached 1R / 2R / 3R" = how often price moved that far in your favour before hitting the stop. If 1R is high but 2R is low, a smaller target would work better for that strategy. Fees are included, and a candle that touches both stop and target counts as a loss.');
  const chartBox = h('div', { id: 'btChart' });
  const tradesTbl = h('table', { class: 'tbl' },
    h('thead', {}, h('tr', {}, ...['Time', 'Signal', 'Strategy', 'Entry', 'Stop', 'Target', 'Result'].map(x => h('th', {}, x)))),
    h('tbody', {}, ...d.trades.slice().sort((a, b) => b.t - a.t).slice(0, 300).map(s => {
      const cls = s.status === 'timeout' ? (s.r > 0 ? 'win' : 'loss') : s.status;
      return h('tr', { class: 'click', onclick: () => focusBt(s) },
        h('td', {}, when(s.barClose)), h('td', { class: s.side === 1 ? 'pos' : 'neg' }, h('b', {}, s.side === 1 ? '▲ Long' : '▼ Short')),
        h('td', {}, h('span', { class: 'dot', style: `background:${S[s.strat].color};margin-right:6px` }), S[s.strat].name),
        h('td', { class: 'num' }, fmtP(s.entry)), h('td', { class: 'num' }, fmtP(s.sl)), h('td', { class: 'num' }, fmtP(s.tp)),
        h('td', {}, h('span', { class: 'res ' + cls }, RES_TEXT[s.status] + (E.isClosedTrade(s) ? ' ' + sgnR(s.r) : ''))));
    })));
  let rulesBox = null;
  if (d.totalApproved) {
    const A = d.totalAll, B = d.totalApproved;
    const line = (name, st) => h('tr', {}, h('td', {}, h('b', {}, name)), h('td', { class: 'num' }, st.closed), h('td', { class: 'num' }, st.closed ? pct(st.winRate) : '–'),
      h('td', { class: 'num ' + (st.totalR > 0 ? 'pos' : st.totalR < 0 ? 'neg' : '') }, st.closed ? `${sgnUsd(st.totalR)} (${sgnR(st.totalR)})` : '–'),
      h('td', { class: 'num' }, st.closed ? sgnR(st.avgR) : '–'));
    rulesBox = h('div', { class: 'card-flat' }, h('h3', {}, 'Do the trader rules help?'),
      h('p', { class: 'hint' }, 'Every signal versus only the approved ones (trend + 200 EMA agree, London/NY hours, trending market, room to target). Only approved signals are sent to Telegram.'),
      h('div', { class: 'table-wrap' }, h('table', { class: 'tbl' },
        h('thead', {}, h('tr', {}, ...['', 'Trades', 'Win rate', 'Profit', 'Avg per trade'].map(x => h('th', {}, x)))),
        h('tbody', {}, line('All signals', A), line('Approved only', B)))));
  }
  out.append(h('div', { class: 'bt-grid' }, verdict, rulesBox, h('div', { class: 'table-wrap' }, tbl), explain,
    h('div', { class: 'card-flat' }, h('h3', {}, 'Chart with every signal'), h('p', { class: 'hint' }, 'Arrows show where each strategy fired. Click a trade below to zoom to it.'), chartBox),
    h('div', { class: 'card-flat' }, h('h3', {}, 'All backtest trades'), h('div', { class: 'table-wrap', style: 'margin-top:8px;max-height:420px;overflow:auto' }, tradesTbl))));
  if (btChart) { btChart.remove(); btChart = null; }
  btChart = makeChart(chartBox);
  btChart.candles.setData(d.candles.map(toBar));
  btChart.candles.setMarkers(d.trades.filter(s => s.t >= d.candles[0].t).map(marker).sort((a, b) => a.time - b.time));
}
function focusBt(s) {
  if (!btChart) return;
  btChart.clearLines(); btChart.lines(s);
  const step = E.TF_MS[s.tf];
  btChart.chart.timeScale().setVisibleRange({ from: (s.t - 50 * step) / 1000, to: ((s.closeT || s.t) + 30 * step) / 1000 });
  $('btChart').scrollIntoView({ behavior: 'smooth', block: 'center' });
}

// ---------- charts ----------
const toBar = b => ({ time: b.t / 1000, open: b.o, high: b.h, low: b.l, close: b.c });
const marker = s => ({ time: s.t / 1000, position: s.side === 1 ? 'belowBar' : 'aboveBar', color: S[s.strat].color, shape: s.side === 1 ? 'arrowUp' : 'arrowDown', text: S[s.strat].short });
function makeChart(el) {
  const css = getComputedStyle(document.documentElement);
  const chart = LightweightCharts.createChart(el, {
    autoSize: true,
    layout: { background: { color: 'transparent' }, textColor: css.getPropertyValue('--muted').trim(), fontFamily: 'Inter, sans-serif' },
    grid: { vertLines: { color: css.getPropertyValue('--line').trim() }, horzLines: { color: css.getPropertyValue('--line').trim() } },
    rightPriceScale: { borderColor: css.getPropertyValue('--line').trim() },
    timeScale: { borderColor: css.getPropertyValue('--line').trim(), timeVisible: true, secondsVisible: false },
  });
  const candles = chart.addCandlestickSeries({ upColor: '#16a865', downColor: '#e04558', borderVisible: false, wickUpColor: '#16a865', wickDownColor: '#e04558' });
  let pl = [];
  return {
    chart, candles,
    remove: () => chart.remove(),
    clearLines: () => { pl.forEach(l => candles.removePriceLine(l)); pl = []; },
    lines: s => {
      pl.push(candles.createPriceLine({ price: s.entry, color: '#7c8799', lineWidth: 2, lineStyle: 0, title: 'Entry' }));
      pl.push(candles.createPriceLine({ price: s.sl, color: '#e04558', lineWidth: 2, lineStyle: 2, title: 'Stop loss' }));
      pl.push(candles.createPriceLine({ price: s.tp, color: '#16a865', lineWidth: 2, lineStyle: 2, title: 'Take profit' }));
    },
  };
}
let dlgChart = null;
async function openChart(s) {
  const dlg = $('chartDlg');
  $('chartTitle').textContent = `${s.side === 1 ? '▲ LONG' : '▼ SHORT'} ${coinOf(s.sym)} · ${S[s.strat].name} · ${s.tf}`;
  $('chartNote').textContent = 'Loading prices…';
  if (!dlg.open) dlg.showModal();
  if (dlgChart) { dlgChart.remove(); dlgChart = null; }
  $('chartBox').textContent = '';
  dlgChart = makeChart($('chartBox'));
  try {
    const r = await fetch(`/api/candles?symbol=${encodeURIComponent(s.sym)}&tf=${encodeURIComponent(s.tf)}`);
    const j = await r.json();
    if (!r.ok || j.error) throw new Error(j.error || 'HTTP ' + r.status);
    dlgChart.candles.setData(j.candles.map(toBar));
    dlgChart.candles.setMarkers([marker(s)]);
    dlgChart.lines(s);
    const step = E.TF_MS[s.tf];
    if (s.t >= j.candles[0].t) dlgChart.chart.timeScale().setVisibleRange({ from: (s.t - 50 * step) / 1000, to: Math.min(Date.now(), (s.closeT || Date.now()) + 30 * step) / 1000 });
    $('chartNote').textContent = (s.why || s.note) + (s.t < j.candles[0].t ? ' (This signal is older than the chart shows.)' : '');
  } catch (e) { $('chartNote').textContent = 'Could not load the chart: ' + e.message; }
}
$('chartClose').onclick = () => $('chartDlg').close();

// ---------- alerts ----------
let audio;
function beep(up) {
  if (!prefs.sound) return;
  try {
    audio = audio || new AudioContext();
    const o = audio.createOscillator(), g = audio.createGain();
    o.frequency.value = up ? 880 : 560; g.gain.value = 0.07; o.connect(g); g.connect(audio.destination); o.start(); o.stop(audio.currentTime + 0.2);
  } catch {}
}
function toast(title, body, color, onclick) {
  const t = h('div', { class: 'toast', style: `border-left-color:${color}`, onclick: () => { onclick && onclick(); t.remove(); } }, h('b', {}, title), body);
  $('toasts').append(t);
  setTimeout(() => t.remove(), 15000);
}
function notify(title, body) {
  if (!prefs.notify || !('Notification' in window) || Notification.permission !== 'granted') return;
  try { new Notification(title, { body }); } catch {}
}
function alertNew(s) {
  const L = s.side === 1;
  const title = `New signal: ${L ? 'LONG' : 'SHORT'} ${coinOf(s.sym)}`;
  const body = `${S[s.strat].name} · ${s.kind === 'limit' ? 'Limit' : 'Market'} at ${fmtP(s.entry)} · SL ${fmtP(s.sl)} · TP ${fmtP(s.tp)}`;
  toast(title, body, L ? 'var(--good)' : 'var(--bad)', () => openChart(s));
  notify(title, body); beep(L);
}
function alertDone(s) {
  if (s.status === 'expired' || s.status === 'missed') return toast(`${coinOf(s.sym)} signal expired`, 'No trade. Cancel the limit order if it is still open.', 'var(--muted)');
  const win = s.r > 0;
  const title = `${win ? 'PROFIT' : 'LOSS'}: ${coinOf(s.sym)} ${S[s.strat].name}`;
  const body = `${sgnR(s.r)} (${sgnUsd(s.r)})`;
  toast(title, body, win ? 'var(--good)' : 'var(--bad)');
  notify(title, body);
}

// ---------- settings dialog ----------
function syncExample() {
  const a = +$('sAcct').value || 0, r = +$('sRisk').value || 0, u = a * r / 100;
  $('sExample').textContent = `Each trade risks ${usd(u)}. A loss costs about ${usd(u)}; a 2R win makes about ${usd(2 * u)}. Keep this small (0.25%–1%) so a losing streak can't hurt the account.`;
}
function syncTelegram() {
  const t = state && state.telegram || {};
  const pill = $('tgPill'), txt = $('tgText');
  $('tgTest').hidden = !t.linked;
  if (t.linked) { pill.className = 'res win'; pill.textContent = 'Connected'; txt.textContent = `Every new signal and every follow-up (still valid, triggered, too late, +1R, TP, SL, looking clean) goes to ${t.name || 'your chat'}. In Telegram you can also send /status, /active or /strategies.`; }
  else if (t.configured) { pill.className = 'res pending'; pill.textContent = 'Almost'; txt.textContent = 'Bot token found. Open your bot in Telegram and send /start to connect it to your chat.'; }
  else { pill.className = 'res expired'; pill.textContent = 'Off'; txt.textContent = 'To get signals on Telegram: create a bot with @BotFather, put its token in the .env file (TELEGRAM_BOT_TOKEN=...) or in Render\'s Environment, restart, then send /start to your bot. Steps are in README.txt.'; }
  if (t.error && t.configured) txt.textContent += ` Last Telegram error: ${t.error}`;
}
$('tgTest').onclick = async () => {
  const b = $('tgTest'); b.disabled = true;
  try { const r = await fetch('/api/telegram/test', { method: 'POST' }); const j = await r.json(); b.textContent = r.ok ? 'Sent ✓ check Telegram' : (j.error || 'Failed'); }
  catch { b.textContent = 'Failed'; }
  setTimeout(() => { b.disabled = false; b.textContent = 'Send a test message'; }, 4000);
};
$('settingsBt').onclick = () => {
  $('sAcct').value = prefs.acct; $('sRisk').value = prefs.risk; $('sSound').checked = prefs.sound; $('sNotify').checked = prefs.notify;
  syncExample(); syncTelegram(); $('setDlg').showModal();
};
$('sAcct').oninput = syncExample; $('sRisk').oninput = syncExample;
$('setClose').onclick = () => $('setDlg').close();
$('setSave').onclick = async () => {
  prefs.acct = Math.max(100, +$('sAcct').value || 10000);
  prefs.risk = Math.min(5, Math.max(0.05, +$('sRisk').value || 0.5));
  prefs.sound = $('sSound').checked; prefs.notify = $('sNotify').checked;
  if (prefs.notify && 'Notification' in window && Notification.permission === 'default') { try { await Notification.requestPermission(); } catch {} }
  savePrefs(); $('setDlg').close();
  if (state) { renderKpis(); renderTab(); }
  if (btData) renderBacktest();
};

// ---------- guide ----------
function renderGuide() {
  const g = $('tab-guide');
  g.append(
    h('h2', {}, 'How Signal Lab works'),
    h('p', { class: 'lead' }, 'A bot that watches the crypto market for you, using 5 well-known trading strategies. When one of them sees a setup, you get a signal. Then the bot follows that signal to the end and records whether it made or lost money, so you can see which strategy actually works.'),
    h('h3', {}, 'What the bot does, step by step'),
    h('ol', { class: 'steps' },
      h('li', {}, 'Every time a candle closes, it downloads the latest perpetual prices from Hyperliquid for every pair it watches.'),
      h('li', {}, 'It runs the Wyckoff strategy on 1-hour candles. Out of 7,680 tested combinations, it was the setup that stayed profitable on history it was never tuned on.'),
      h('li', {}, 'When a rule is met, it sends a signal: LONG or SHORT, the strategy name, the time, the order to place, stop loss and take profit.'),
      h('li', {}, 'It keeps watching. A limit order that never fills is marked expired. A trade ends when it hits take profit (profit) or stop loss (loss), or after a time limit.'),
      h('li', {}, 'Every result goes into History and Win rate, so after a few weeks you can see which strategy deserves your trust.')),
    h('h3', {}, 'Reading a signal'),
    h('dl', { class: 'gloss' },
      h('dt', {}, 'LONG ▲'), h('dd', {}, 'You buy. You make money if the price goes UP.'),
      h('dt', {}, 'SHORT ▼'), h('dd', {}, 'You sell first. You make money if the price goes DOWN.'),
      h('dt', {}, 'Market order (CMP)'), h('dd', {}, 'Enter right now at the current market price. Used when the setup is happening now.'),
      h('dt', {}, 'Limit order'), h('dd', {}, 'Place an order at a set price and wait. It only fills if price comes back to it. If it hasn\'t filled by the time shown on the card, cancel it.'),
      h('dt', {}, 'Stop loss (SL)'), h('dd', {}, 'The price where you admit the idea was wrong and exit with a small loss. Always set it.'),
      h('dt', {}, 'Take profit (TP)'), h('dd', {}, 'The price where you exit with your profit.'),
      h('dt', {}, 'R'), h('dd', {}, '1R is the amount you risk on one trade. With a $10,000 demo and 0.5% risk, 1R = $50. "+2R" means you made twice what you risked ($100). "−1R" means the stop was hit ($50 lost).'),
      h('dt', {}, 'Position size'), h('dd', {}, 'How much coin to buy or sell so that hitting the stop only costs your chosen risk. Change your account size and risk in Settings (the gear icon).'),
      h('dt', {}, 'Win rate'), h('dd', {}, 'Out of all finished trades, how many made money. The bot uses a 1R target (win as much as you risk), so it needs to win more than about 55% of trades after fees to make money.')),
    h('h3', {}, 'The strategies in plain English'),
    h('div', { class: 'strat-explain' }, ...Object.values(ACTIVE).map(s => h('div', { style: `--c:${s.color}` }, h('b', {}, `${s.name} `), h('span', { style: 'color:var(--muted)' }, `(${s.tf} candles)`), h('br'), s.plain))),
    h('h3', {}, 'Copying a signal on Hyperliquid'),
    h('ol', { class: 'steps' },
      h('li', {}, 'Practise first on the Hyperliquid testnet (app.hyperliquid-testnet.xyz) with test funds, or use a small amount.'),
      h('li', {}, 'Open the same coin, for example BTC-USD perpetual.'),
      h('li', {}, 'Choose the order type the card says: Limit (type the entry price) or Market.'),
      h('li', {}, 'Choose Buy/Long or Sell/Short, and enter the position size from the card.'),
      h('li', {}, 'Tick TP/SL and type the take profit and stop loss prices from the card. Then place the order.'),
      h('li', {}, 'For a limit order, cancel it if the card turns to "Expired".')),
    h('h3', {}, 'Where the prices come from'),
    h('p', {}, 'Live candles come straight from Hyperliquid\'s public API, so the levels match what you see on Hyperliquid. If Hyperliquid can\'t be reached, the bot falls back to Bybit, OKX and then Binance, and the status bar at the top tells you which one it is using.'),
    h('h3', {}, 'Good habits for the experiment'),
    h('div', { class: 'callout' },
      h('ul', { style: 'margin:0;padding-left:18px' },
        h('li', {}, 'Wait for 20–50 finished trades per strategy before trusting a win rate.'),
        h('li', {}, 'Use the Backtest tab to check a strategy on months of past prices.'),
        h('li', {}, 'Keep risk small (0.25%–1%) and use the testnet until a strategy has proven itself.'),
        h('li', {}, 'This tool is for demo testing and learning. It is not financial advice, and past results don\'t promise future ones.'))));
}

// ---------- boot ----------
renderGuide();
poll();
setInterval(poll, 15000);
setInterval(() => { if (state) { renderKpis(); if (tab === 'live') renderLive(); onStateStatusOnly(); } }, 30000);
function onStateStatusOnly() { if (state && state.lastScan && !state.error) setBot('ok', `Bot is watching ${watchText()} · checked ${ago(state.lastScan)} · prices from ${state.source}`); }
function watchText() { const c = state.symbols.map(coinOf); return c.length > 5 ? `${c.length} pairs (${c.slice(0, 4).join(', ')}…)` : c.join(', '); }
window.addEventListener('resize', () => { if (state && tab === 'perf') renderPerf(); });
})();
