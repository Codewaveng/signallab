// Signal Lab server: scans the market on its own, records every signal,
// follows each one to take-profit / stop-loss / expiry, and serves the dashboard.
// No packages needed. Node 18+.  Start:  node server.js
'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');
const E = require('./public/engine.js');

// Settings come from (lowest to highest priority): a .env file next to this script, the environment, then --KEY=value flags.
const env = {};
try {
  for (const line of fs.readFileSync(path.join(__dirname, '.env'), 'utf8').split(/\r?\n/)) {
    const m = /^\s*([A-Z_][A-Z0-9_]*)\s*=\s*(.*?)\s*$/.exec(line);
    if (m) env[m[1]] = m[2].replace(/^(['"])(.*)\1$/, '$2');
  }
} catch {}
Object.assign(env, process.env);
for (const a of process.argv.slice(2)) { const m = /^--([A-Z_]+)=(.*)$/.exec(a); if (m) env[m[1]] = m[2]; } // e.g. --PORT=9000
const PORT = +env.PORT || 8791;
const DEMO = env.DEMO_DATA === '1' || process.argv.includes('--demo'); // generated prices, for testing only
// Default watchlist: 20 liquid Hyperliquid perps, chosen 2026-12-01 from the top-40 by 24h volume.
// Dropped from the top 26: HYPE (0 wins in 9 A-grade backtest trades), WLFI, PUMP, XTEN, CASHCAT, SKY (thin/new or poor results).
const DEFAULT_PAIRS = 'BTC,ETH,SOL,XRP,ZEC,XMR,NEAR,LIT,TRUMP,kPEPE,ENA,AAVE,ZRO,DOGE,UNI,SUI,BNB,ADA,LINK,VVV'
  .split(',').map(c => c.toUpperCase() + 'USDT').join(',');
const SYMBOLS = (env.SYMBOLS || DEFAULT_PAIRS).split(',').map(s => s.trim().toUpperCase()).filter(s => /^[A-Z0-9]{2,20}$/.test(s));
const SCAN_SECONDS = Math.max(20, +env.SCAN_SECONDS || 60);
const BACKFILL_BARS = Math.max(1, +env.BACKFILL_BARS || 2);     // on boot, only signals this fresh are recorded
const DATA_DIR = env.DATA_DIR || path.join(__dirname, 'data');
const STORE = path.join(DATA_DIR, 'signals.json');
const PUBLIC = path.join(__dirname, 'public');
const TG_TOKEN = (env.TELEGRAM_BOT_TOKEN || '').trim();
const TZ = env.TIMEZONE || 'Africa/Lagos';                       // times in messages
const ACCOUNT = +env.ACCOUNT_SIZE || 10000, RISK_PCT = +env.RISK_PCT || 0.5; // for position size in messages
const PUBLIC_URL = env.PUBLIC_URL || env.RENDER_EXTERNAL_URL || '';
const D = E.DEFAULTS;
const SETTINGS = {
  rr: +env.TARGET_R || D.rr, maxBars: +env.MAX_BARS || D.maxBars, limitExpiry: +env.LIMIT_EXPIRY_BARS || D.limitExpiry,
  feePct: +env.FEE_PCT || D.feePct, beAtR: env.BREAKEVEN_AT_R != null ? +env.BREAKEVEN_AT_R : D.beAtR,
  minGrade: env.MIN_GRADE || D.minGrade, smcEntry: D.smcEntry,
};

// Which timeframe each enabled strategy runs on (set in engine.js).
const PLAN = {};
for (const [k, s] of Object.entries(E.STRATEGIES)) if (D.enabled[k]) (PLAN[s.tf] = PLAN[s.tf] || []).push(k);

// ---------------- market data ----------------
const BYBIT_TF = { '1m': '1', '3m': '3', '5m': '5', '15m': '15', '30m': '30', '1h': '60', '4h': '240', '1d': 'D', '1w': 'W' };
const OKX_TF = { '1m': '1m', '3m': '3m', '5m': '5m', '15m': '15m', '30m': '30m', '1h': '1H', '4h': '4H', '1d': '1Dutc', '1w': '1Wutc' };

async function getJson(url) {
  const r = await fetch(url, { headers: { 'User-Agent': 'signal-lab/2.0' }, signal: AbortSignal.timeout(12000) });
  if (!r.ok) throw new Error('HTTP ' + r.status);
  return r.json();
}
const row = r => [+r[0], +r[1], +r[2], +r[3], +r[4], +r[5]];
async function bybit(sym, tf, total) {
  let out = [], end;
  while (out.length < total) {
    const lim = Math.min(1000, total - out.length);
    const j = await getJson(`https://api.bybit.com/v5/market/kline?category=linear&symbol=${sym}&interval=${BYBIT_TF[tf]}&limit=${lim}` + (end ? `&end=${end}` : ''));
    if (j.retCode !== 0) throw new Error(j.retMsg);
    const rows = j.result.list.map(row).reverse();
    if (!rows.length) break;
    out = rows.concat(out); end = rows[0][0] - 1;
    if (rows.length < lim) break;
  }
  return out;
}
async function okx(sym, tf, total) {
  const inst = sym.replace(/USDT$/, '-USDT-SWAP');
  let out = [], after;
  while (out.length < total) {
    const j = await getJson(`https://www.okx.com/api/v5/market/history-candles?instId=${inst}&bar=${OKX_TF[tf]}&limit=100` + (after ? `&after=${after}` : ''));
    if (j.code !== '0') throw new Error(j.msg);
    const rows = j.data.map(row).reverse();
    if (!rows.length) break;
    out = rows.concat(out); after = rows[0][0];
  }
  return out.slice(-total);
}
async function binance(sym, tf, total) {
  let out = [], end;
  while (out.length < total) {
    const lim = Math.min(1500, total - out.length);
    const j = await getJson(`https://fapi.binance.com/fapi/v1/klines?symbol=${sym}&interval=${tf}&limit=${lim}` + (end ? `&endTime=${end}` : ''));
    const rows = j.map(row);
    if (!rows.length) break;
    out = rows.concat(out); end = rows[0][0] - 1;
    if (rows.length < lim) break;
  }
  return out;
}
// Hyperliquid perps (main source). One request returns up to 5000 candles.
// Requests go out one at a time with a gap, so 20 pairs stay well inside Hyperliquid's rate limit.
let hlChain = Promise.resolve();
function hlRequest(body) {
  const run = hlChain.then(async () => {
    for (let k = 0; k < 4; k++) {
      const r = await fetch('https://api.hyperliquid.xyz/info', {
        method: 'POST', headers: { 'Content-Type': 'application/json', 'User-Agent': 'signal-lab/2.0' },
        body: JSON.stringify(body), signal: AbortSignal.timeout(15000),
      });
      if (r.status === 429) { await new Promise(res => setTimeout(res, 4000 * (k + 1))); continue; }
      if (!r.ok) throw new Error('HTTP ' + r.status);
      return r.json();
    }
    throw new Error('rate limited');
  });
  hlChain = run.catch(() => {}).then(() => new Promise(res => setTimeout(res, 1200)));
  return run;
}
// Hyperliquid names 1000x meme coins with a lowercase k (kPEPE, kBONK, kSHIB...)
const hlCoin = sym => { const c = sym.replace(/(USDT|USDC|USD|PERP)$/, ''); return /^K(PEPE|SHIB|BONK|FLOKI|LUNC|DOGS|NEIRO)$/.test(c) ? 'k' + c.slice(1) : c; };
async function hyperliquidRange(sym, tf, startTime, endTime) {
  const j = await hlRequest({ type: 'candleSnapshot', req: { coin: hlCoin(sym), interval: tf, startTime, endTime } });
  if (!Array.isArray(j)) throw new Error('unexpected reply');
  return j.map(c => [+c.t, +c.o, +c.h, +c.l, +c.c, +c.v]);
}
async function hyperliquid(sym, tf, total) {
  const step = E.TF_MS[tf];
  let out = [], end = Date.now();
  while (out.length < total) {
    const want = Math.min(5000, total - out.length);
    const rows = (await hyperliquidRange(sym, tf, end - (want + 1) * step, end)).filter(x => x[0] < (out.length ? out[0][0] : Infinity));
    if (!rows.length) break;
    out = rows.concat(out);
    end = rows[0][0] - 1;
    if (rows.length < want - 2) break; // no older history
  }
  return out;
}
const SOURCES = [['Hyperliquid', hyperliquid], ['Bybit', bybit], ['OKX', okx], ['Binance', binance]];

// Generated prices (only with --demo): a stable random walk per symbol, for testing without internet.
const demoAnchor = Math.floor(Date.now() / 864e5) * 864e5 - 40 * 864e5;
function demoRows(sym, tf, total) {
  const step = E.TF_MS[tf], now = Date.now();
  let seed = [...sym + tf].reduce((a, ch) => (a * 31 + ch.charCodeAt(0)) >>> 0, 7);
  const rnd = () => (seed = (seed * 1664525 + 1013904223) >>> 0) / 4294967296;
  const g = () => Math.sqrt(-2 * Math.log(rnd() || 1e-9)) * Math.cos(2 * Math.PI * rnd());
  const rows = []; let p = { BTCUSDT: 90000, ETHUSDT: 3100, SOLUSDT: 140 }[sym] || 50, drift = 0;
  const vol = 0.0022 * Math.sqrt(step / 9e5);
  for (let t = demoAnchor, k = 0; t + step <= now + step; t += step, k++) {
    if (k % 150 === 0) drift = (rnd() - 0.5) * vol * 0.5;
    const o = p, c = o * (1 + drift + vol * g());
    rows.push([t, o, Math.max(o, c) * (1 + Math.abs(g()) * vol * 0.6), Math.min(o, c) * (1 - Math.abs(g()) * vol * 0.6), c, 100 * (1 + Math.abs(g())) * (rnd() < 0.05 ? 3 : 1)]);
    p = c;
  }
  return rows.slice(-total);
}

const cache = new Map();
const hlStore = new Map(); // sym|tf -> candles kept in memory, topped up with only the newest candles
let lastSource = '', lastError = '';
async function candles(sym, tf, total) {
  const key = `${sym}|${tf}|${total}`, hit = cache.get(key);
  if (hit && Date.now() - hit.at < 20000) return hit.v;
  // fast path: top up the stored Hyperliquid series with the candles since the last one
  const sk = `${sym}|${tf}`, have = hlStore.get(sk), step = E.TF_MS[tf];
  if (!DEMO && have && (have.length >= total || have.full)) {
    try {
      const last = have[have.length - 1].t;
      if (Date.now() - last >= 2 * step) { // a newer candle has closed since the last one we have
        const fresh = await hyperliquidRange(sym, tf, last, Date.now());
        const byT = new Map(have.map(b => [b.t, b]));
        for (const [t, o, h, l, c, v] of fresh) if (t + step - 1 <= Date.now()) byT.set(t, { t, o, h, l, c, v, ct: t + step - 1 });
        const merged = [...byT.values()].sort((a, b) => a.t - b.t).slice(-6000);
        merged.full = have.full;
        hlStore.set(sk, merged);
      }
      const series = hlStore.get(sk);
      const v = { candles: series.slice(-total), source: 'Hyperliquid' };
      cache.set(key, { at: Date.now(), v }); lastSource = 'Hyperliquid';
      return v;
    } catch (e) { hlStore.delete(sk); }
  }
  let rows, source, errors = [];
  if (DEMO) { rows = demoRows(sym, tf, total); source = 'TEST DATA'; }
  else for (const [name, fn] of SOURCES) {
    try { rows = await fn(sym, tf, total); if (!rows.length) throw new Error('no data'); source = name; break; }
    catch (e) { errors.push(`${name}: ${e.cause ? e.cause.code || e.cause.message : e.message}`); }
  }
  if (!rows) throw new Error('No exchange answered (' + errors.join(' | ') + ')');
  const now = Date.now(), seen = new Set(), out = [];
  for (const [t, o, h, l, c, v] of rows) {
    if (seen.has(t) || t + step - 1 > now) continue; // skip duplicates and the candle still forming
    seen.add(t); out.push({ t, o, h, l, c, v, ct: t + step - 1 });
  }
  out.sort((a, b) => a.t - b.t);
  if (source === 'Hyperliquid' && (!have || out.length >= have.length)) {
    const keep = out.slice(-6000); keep.full = out.length < total; // full = no older history exists
    hlStore.set(sk, keep);
  }
  const v = { candles: out, source };
  cache.set(key, { at: Date.now(), v });
  lastSource = source;
  return v;
}
async function market(sym, tf, bars) {
  const htfTf = E.HTF_OF[tf];
  const htfBars = Math.min(1500, Math.ceil(bars * E.TF_MS[tf] / E.TF_MS[htfTf]) + 120);
  const [l, h] = await Promise.all([candles(sym, tf, bars), candles(sym, htfTf, htfBars)]);
  return { ltf: l.candles, htf: h.candles, source: l.source, htfTf };
}

// ---------------- signal store ----------------
let signals = {};
try { signals = JSON.parse(fs.readFileSync(STORE, 'utf8')); } catch { signals = {}; }
let dirty = false;
function persist() {
  if (!dirty) return; dirty = false;
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    const all = Object.values(signals).sort((a, b) => b.t - a.t).slice(0, 5000);
    signals = Object.fromEntries(all.map(s => [s.id, s]));
    fs.writeFileSync(STORE + '.tmp', JSON.stringify(signals));
    fs.renameSync(STORE + '.tmp', STORE);
  } catch (e) { console.error('save failed', e.message); }
}
const KEEP = ['strat', 'side', 't', 'barClose', 'entry', 'sl', 'tp', 'risk', 'kind', 'note', 'why', 'confluence', 'feeR',
  'status', 'r', 'liveR', 'lastPrice', 'runMaxR', 'mfe', 'closeT', 'fillT', 'expiresAt', 'timeLimit', 'grade', 'checks', 'approved', 'exitRule', 'beOn'];
const MAX_DAILY_LOSSES = env.MAX_DAILY_LOSSES != null ? +env.MAX_DAILY_LOSSES : 2; // stop alerting for the day after this many losses
const dayKey = t => new Intl.DateTimeFormat('en-CA', { timeZone: env.TIMEZONE || 'Africa/Lagos' }).format(new Date(t));
function lossesToday() {
  const today = dayKey(Date.now());
  return Object.values(signals).filter(s => s.approved && E.isClosedTrade(s) && s.r <= 0 && dayKey(s.closeT) === today).length;
}

const bootAt = Date.now();
let dailyStopSent = '';
const lastDone = new Map();
let lastScan = 0, scanning = false, scans = 0;
async function scan() {
  if (scanning) return; scanning = true;
  const errs = [];
  for (const sym of SYMBOLS) for (const [tf, strats] of Object.entries(PLAN)) {
    // only work when a new candle has closed on this market (nothing can change in between)
    const doneKey = sym + '|' + tf, step0 = E.TF_MS[tf];
    const latestClosed = Math.floor(Date.now() / step0) * step0 - step0;
    if (lastDone.get(doneKey) === latestClosed) continue;
    try {
      const m = await market(sym, tf, 1500);
      if (m.ltf.length && m.ltf[m.ltf.length - 1].t === latestClosed) lastDone.set(doneKey, latestClosed);
      if (m.ltf.length < 200) throw new Error('not enough candles');
      const enabled = Object.fromEntries(Object.keys(E.STRATEGIES).map(k => [k, strats.includes(k)]));
      const { signals: found } = E.runStrategies(m.ltf, m.htf, Object.assign({}, SETTINGS, { enabled }));
      const step = E.TF_MS[tf], newest = m.ltf[m.ltf.length - 1].t;
      // 1) record brand-new signals: from the latest candles, and not from before the bot started
      for (const s of found) {
        const id = `${sym}|${tf}|${s.strat}|${s.t}|${s.side}`;
        if (signals[id]) continue;
        if (s.t < newest - (BACKFILL_BARS - 1) * step || s.barClose < bootAt - BACKFILL_BARS * step) continue;
        const snap = { id, sym, tf, sentAt: Date.now(), alerts: {} };
        for (const k of KEEP) if (s[k] !== undefined) snap[k] = s[k];
        // daily loss stop: after MAX_DAILY_LOSSES losing trades today, new setups are logged but not sent
        if (snap.approved && MAX_DAILY_LOSSES > 0 && lossesToday() >= MAX_DAILY_LOSSES) {
          snap.approved = false; snap.skip = `Daily stop: ${MAX_DAILY_LOSSES} losses today`;
          if (dayKey(Date.now()) !== dailyStopSent) { dailyStopSent = dayKey(Date.now()); telegram(`🛑 DAILY STOP\n${MAX_DAILY_LOSSES} losing trades today. I'm sitting out the rest of the day, like a disciplined trader would. New setups are still logged on the dashboard.`); }
        }
        signals[id] = snap; dirty = true;
      }
      // 2) follow every unfinished signal on this market against the fresh candles, and send follow-ups
      const opt = Object.assign({}, E.DEFAULTS, SETTINGS);
      const index = new Map(m.ltf.map((b, i) => [b.t, i]));
      const price = m.ltf[m.ltf.length - 1].c;
      for (const s of Object.values(signals)) {
        if (s.sym !== sym || s.tf !== tf) continue;
        // signals saved before follow-ups existed: treat their messages as already sent
        if (!s.alerts) s.alerts = { new: 1, clean: 1, remind: 1, entryCheck: 1, filled: s.fillT ? 1 : 0, result: E.FINAL[s.status] ? 1 : 0 };
        if (E.FINAL[s.status] && s.alerts.result) continue;
        const before = s.alerts.seen || null;
        const i = index.get(s.t);
        if (i != null && !E.FINAL[s.status]) { s.i = i; E.simulate(s, m.ltf, opt, step); delete s.i; }
        if (!E.FINAL[s.status]) s.lastPrice = price;
        followUp(s, before, step);
        s.alerts.seen = s.status;
        dirty = true;
      }
    } catch (e) { errs.push(`${sym} ${tf}: ${e.message}`); }
  }
  lastError = errs.join(' · ');
  lastScan = Date.now(); scans++;
  persist();
  scanning = false;
}

// ---------------- follow-up messages ----------------
// Each signal gets: NEW → (reminder: still valid / too late) → TRIGGERED → +1R update → result.
// Every message is sent at most once per signal (flags saved with the signal, so restarts don't repeat them).
const money = p => E.fmt(p);
const clock = t => new Intl.DateTimeFormat('en-GB', { timeZone: TZ, hour: '2-digit', minute: '2-digit' }).format(new Date(t));
const coin = sym => sym.replace(/USDT$/, '');
const sideWord = s => (s.side === 1 ? 'LONG' : 'SHORT');
const head = s => `${s.side === 1 ? '🟢' : '🔴'} ${sideWord(s)} ${coin(s.sym)} · ${E.STRATEGIES[s.strat].name} (${s.tf})`;
const levels = s => `Entry ${money(s.entry)} · SL ${money(s.sl)} · TP ${money(s.tp)}`;
const riskUsd = () => ACCOUNT * RISK_PCT / 100;
const usd = r => (r < 0 ? '-$' : '+$') + Math.abs(r * riskUsd()).toFixed(0);
const sr = r => (r >= 0 ? '+' : '') + r.toFixed(2) + 'R';
const link = () => (PUBLIC_URL ? `\n${PUBLIC_URL}` : '');

// other live signals on the same coin and side = confluence ("looking clean")
function agreeing(s) {
  const out = new Set(s.confluence || []);
  for (const o of Object.values(signals)) {
    if (o === s || o.sym !== s.sym || o.side !== s.side || o.strat === s.strat) continue;
    const live = !E.FINAL[o.status] || Math.abs(o.t - s.t) <= 4 * E.TF_MS[o.tf];
    if (live && Math.abs(o.t - s.t) <= 6 * 36e5) out.add(o.strat);
  }
  return [...out].map(k => E.STRATEGIES[k].name);
}

function newText(s) {
  const L = s.side === 1;
  const qty = riskUsd() / s.risk;
  const agree = agreeing(s);
  const passed = (s.checks || []).filter(x => x.ok);
  return [
    agree.length ? `🔥 LOOKING CLEAN · ${agree.length + 1} strategies agree` : null,
    `🚨 NEW SIGNAL · Grade ${s.grade}`,
    head(s),
    `🕒 Sent ${clock(s.sentAt)}`,
    s.kind === 'limit'
      ? `📥 Order: LIMIT ${L ? 'BUY' : 'SELL'} at ${money(s.entry)}`
      : `📥 Order: MARKET ${L ? 'BUY' : 'SELL'} now (CMP about ${money(s.entry)})`,
    `🛑 Stop loss: ${money(s.sl)}`,
    s.exitRule ? `🎯 Take profit: when price snaps back (I'll message you "CLOSE NOW"). Max target ${money(s.tp)}` : `🎯 Take profit: ${money(s.tp)}`,
    SETTINGS.beAtR ? `🛡 At +${SETTINGS.beAtR}R I'll tell you to move the stop to entry` : null,
    `📦 Size: ${qty < 1 ? qty.toPrecision(3) : qty.toFixed(2)} ${coin(s.sym)} (risking $${riskUsd().toFixed(0)})`,
    s.kind === 'limit' ? `⏳ Cancel the order if it hasn't filled by ${clock(s.expiresAt)}` : null,
    agree.length ? `🤝 Also agreeing: ${agree.join(', ')}` : null,
    '',
    `Why: ${s.why}`,
    passed.length ? `\nConfirmations:\n${passed.map(x => '✅ ' + x.label).join('\n')}` : null,
    '',
    'Testing only. Not financial advice.' + link(),
  ].filter(x => x != null).join('\n');
}

function followUp(s, before, step) {
  const a = s.alerts, now = Date.now();
  // only approved setups (every must-have rule passed) are sent to Telegram; the rest stay on the dashboard for comparison
  if (!s.approved) { Object.assign(a, { new: 1, clean: 1, remind: 1, filled: 1, entryCheck: 1, half: 1, result: 1 }); return; }
  // signals that existed before follow-ups were added: don't announce them late
  if (!a.new && now - (s.sentAt || 0) > 10 * 60000) a.new = 1;

  if (!a.new) {
    a.new = 1;
    telegram(newText(s));
    const agree = agreeing(s);
    if (agree.length) a.clean = 1;
  }

  // confluence that appears after the signal was sent
  if (!a.clean && !E.FINAL[s.status]) {
    const agree = agreeing(s);
    if (agree.length) {
      a.clean = 1;
      telegram(`🔥 LOOKING CLEAN\n${head(s)}\n${agree.join(' + ')} now agree${agree.length > 1 ? '' : 's'} on ${sideWord(s)} ${coin(s.sym)}.\n${levels(s)}${s.status === 'pending' ? '\nYour limit order is still valid.' : ''}`);
    }
  }

  // limit order waiting: one reminder a third of the way to expiry
  if (s.status === 'pending' && !a.remind && s.expiresAt && now >= s.sentAt + Math.max(10 * 60000, (s.expiresAt - s.sentAt) / 3)) {
    a.remind = 1;
    const away = Math.abs(s.lastPrice - s.entry) / s.entry * 100;
    telegram(`⏳ STILL VALID · not too late\n${head(s)}\nYour LIMIT ${s.side === 1 ? 'BUY' : 'SELL'} at ${money(s.entry)} hasn't filled yet. Price is ${money(s.lastPrice)} (${away.toFixed(2)}% away).\nIf you haven't placed it, you still can. Cancel it at ${clock(s.expiresAt)} if it doesn't fill.\n${levels(s)}`);
  }

  // limit order filled
  if (s.kind === 'limit' && s.fillT && !a.filled && (s.status === 'open' || E.isClosedTrade(s))) {
    a.filled = 1;
    telegram(`🎯 ENTRY TRIGGERED\n${head(s)}\nPrice reached ${money(s.entry)}, the trade is now live.\nSL ${money(s.sl)} · TP ${money(s.tp)}${s.timeLimit ? `\nThe bot closes it at ${clock(s.timeLimit)} if neither is hit.` : ''}`);
  }

  // market order: one candle after the signal, tell them if it's still OK to get in
  if (s.kind === 'market' && s.status === 'open' && !a.entryCheck && now >= s.sentAt + step) {
    a.entryCheck = 1;
    const r = s.liveR || 0;
    if (r >= 0.5) telegram(`⚠️ TOO LATE TO ENTER\n${head(s)}\nPrice already moved ${sr(r)} toward the target (now ${money(s.lastPrice)}). If you're not in, skip this one. Chasing worsens the risk/reward.`);
    else if (r <= -0.5) telegram(`⚠️ CAREFUL · price is moving against the signal\n${head(s)}\nNow ${money(s.lastPrice)}, ${sr(r)} toward the stop. If you're not in yet, skip it.`);
    else telegram(`✅ STILL OK TO ENTER\n${head(s)}\nPrice is ${money(s.lastPrice)}, still close to the entry (${sr(r)}). Same SL ${money(s.sl)} and TP ${money(s.tp)}.`);
  }

  // stop moved to breakeven
  if (s.status === 'open' && s.beOn && !a.be) {
    a.be = 1; a.half = 1;
    telegram(`🛡 MOVE STOP TO ENTRY\n${head(s)}\nPrice reached +${SETTINGS.beAtR}R. Move your stop loss to ${money(s.entry)} now, so this trade can't turn into a loss.`);
  }
  // halfway to target (only when breakeven management is off)
  if (!SETTINGS.beAtR && s.status === 'open' && !a.half && (s.liveR || 0) >= 1) {
    a.half = 1;
    telegram(`📈 +1R · halfway to TP\n${head(s)}\nPrice ${money(s.lastPrice)}. Many traders move the stop to entry (${money(s.entry)}) here so the trade can't lose.`);
  }

  // final result
  if (E.FINAL[s.status] && !a.result) {
    a.result = 1;
    const H = head(s);
    const byRule = s.exitRule && Math.abs(s.r + 1 + (s.feeR || 0)) > 1e-6 && s.status !== 'breakeven';
    if (byRule) telegram(`${s.r > 0 ? '✅ CLOSE NOW · PROFIT' : '⚠️ CLOSE NOW · small loss'}\n${H}\nPrice snapped back, the exit signal fired. Close the trade at market.\n${sr(s.r)} (${usd(s.r)} on your settings)${link()}`);
    else if (s.status === 'win') telegram(`✅ TAKE PROFIT HIT · PROFIT\n${H}\n${sr(s.r)} (${usd(s.r)} on your settings)\nClosed ${clock(s.closeT)}${link()}`);
    else if (s.status === 'breakeven') telegram(`🛡 BREAKEVEN\n${H}\nPrice came back to your entry after the stop was moved there. No loss except fees (${sr(s.r)}).${link()}`);
    else if (s.status === 'loss') telegram(`❌ STOP LOSS HIT · LOSS\n${H}\n${sr(s.r)} (${usd(s.r)} on your settings)\nClosed ${clock(s.closeT)}${link()}`);
    else if (s.status === 'timeout') telegram(`⏱ TIME LIMIT · trade closed\n${H}\nNeither SL nor TP was hit in time. Result ${sr(s.r)} (${usd(s.r)}).`);
    else if (s.status === 'missed') telegram(`⌛ TOO LATE · no trade\n${H}\nPrice hit the target before reaching your entry. Cancel the limit order.`);
    else telegram(`⌛ EXPIRED · no trade\n${H}\nPrice never came back to ${money(s.entry)}. Cancel the limit order.`);
  }
}

// ---------------- telegram bot ----------------
// Setup: put TELEGRAM_BOT_TOKEN in .env (or Render's Environment), start the server, then send /start to your bot.
// The first chat that sends /start becomes the owner; everyone else is ignored.
const TG_FILE = path.join(DATA_DIR, 'telegram.json');
let tg = { chatId: env.TELEGRAM_CHAT_ID || null, offset: 0, name: null };
try { tg = Object.assign(tg, JSON.parse(fs.readFileSync(TG_FILE, 'utf8'))); if (env.TELEGRAM_CHAT_ID) tg.chatId = env.TELEGRAM_CHAT_ID; } catch {}
let tgError = '';
function saveTg() { try { fs.mkdirSync(DATA_DIR, { recursive: true }); fs.writeFileSync(TG_FILE, JSON.stringify(tg)); } catch {} }
async function tgCall(method, body, timeoutMs = 10000) {
  const r = await fetch(`https://api.telegram.org/bot${TG_TOKEN}/${method}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(timeoutMs),
  });
  const j = await r.json().catch(() => ({}));
  if (!j.ok) throw new Error(j.description || 'HTTP ' + r.status);
  return j.result;
}
const outbox = [];
let sending = false;
function telegram(text, chatId) {
  if (!TG_TOKEN || !(chatId || tg.chatId)) return;
  outbox.push({ chat_id: chatId || tg.chatId, text });
  drain();
}
async function drain() {
  if (sending) return; sending = true;
  while (outbox.length) {
    const msg = outbox[0];
    try { await tgCall('sendMessage', Object.assign({ disable_web_page_preview: true }, msg)); outbox.shift(); tgError = ''; }
    catch (e) {
      tgError = e.message;
      const wait = /retry after (\d+)/i.exec(e.message);
      if (wait) { await new Promise(r => setTimeout(r, (+wait[1] + 1) * 1000)); continue; }
      outbox.shift(); console.error('telegram send failed:', e.message);
    }
    await new Promise(r => setTimeout(r, 400)); // stay well under Telegram's rate limit
  }
  sending = false;
}
function statusText() {
  const all = Object.values(signals), st = E.stats(all);
  const active = all.filter(s => s.status === 'open' || s.status === 'pending');
  return [
    `📊 SIGNAL LAB`,
    `Win rate: ${st.closed ? Math.round(st.winRate * 100) + '%' : '-'} (${st.wins}W / ${st.losses}L)`,
    `Profit: ${st.closed ? `${sr(st.totalR)} (${usd(st.totalR)})` : '-'}`,
    `Active now: ${active.length} · Signals sent: ${all.length}`,
    `Last scan: ${lastScan ? clock(lastScan) : 'starting'} · prices from ${lastSource || '...'}`,
  ].join('\n') + link();
}
function activeText() {
  const active = Object.values(signals).filter(s => s.status === 'open' || s.status === 'pending').sort((a, b) => b.t - a.t);
  if (!active.length) return 'No active signals right now. I will message you the moment one appears.';
  return active.map(s => `${head(s)}\n${s.status === 'pending' ? `⏳ Waiting: LIMIT at ${money(s.entry)} until ${clock(s.expiresAt)}` : `▶ Running: ${sr(s.liveR || 0)} now`}\n${levels(s)}`).join('\n\n');
}
function strategiesText() {
  const all = Object.values(signals);
  return '🏆 BY STRATEGY\n' + Object.entries(E.STRATEGIES).map(([k, d]) => {
    const st = E.stats(all.filter(s => s.strat === k));
    return `${d.name}: ${st.closed ? `${Math.round(st.winRate * 100)}% wins, ${sr(st.totalR)} over ${st.closed} trades` : 'no finished trades yet'}`;
  }).join('\n');
}
async function tgPoll() {
  if (!TG_TOKEN) return;
  for (;;) {
    try {
      const ups = await tgCall('getUpdates', { offset: tg.offset, timeout: 25, allowed_updates: ['message'] }, 35000);
      for (const u of ups) {
        tg.offset = u.update_id + 1;
        const m = u.message; if (!m || !m.text) continue;
        const chat = String(m.chat.id), cmd = m.text.trim().split(/[\s@]/)[0].toLowerCase();
        if (!tg.chatId && cmd === '/start') {
          tg.chatId = chat; tg.name = m.chat.first_name || m.chat.title || null; saveTg();
          telegram('✅ Connected. I will send you every Signal Lab signal and follow up on each one: still valid, triggered, too late, +1R, take profit or stop loss.\n\nCommands:\n/status - win rate and profit\n/active - signals running now\n/strategies - results per strategy', chat);
          continue;
        }
        if (chat !== String(tg.chatId)) { telegram('This bot is private.', chat); continue; }
        if (cmd === '/status' || cmd === '/start') telegram(statusText());
        else if (cmd === '/active') telegram(activeText());
        else if (cmd === '/strategies') telegram(strategiesText());
        else telegram('Commands: /status, /active, /strategies');
      }
      saveTg(); tgError = '';
    } catch (e) {
      tgError = e.message;
      await new Promise(r => setTimeout(r, 15000));
    }
  }
}

// ---------------- http ----------------
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.json': 'application/json' };
function send(res, code, body, type = 'application/json') {
  const buf = Buffer.from(typeof body === 'string' ? body : JSON.stringify(body));
  res.writeHead(code, { 'Content-Type': type, 'Content-Length': buf.length, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
  res.end(buf);
}
const btCache = new Map();
const server = http.createServer(async (req, res) => {
  const u = new URL(req.url, 'http://x');
  try {
    if (u.pathname === '/health') return send(res, 200, { ok: true, lastScan });
    if (u.pathname === '/api/state') {
      return send(res, 200, {
        now: Date.now(), startedAt: bootAt, lastScan, scans, scanEvery: SCAN_SECONDS, source: lastSource, error: lastError,
        demo: DEMO, symbols: SYMBOLS, plan: PLAN, settings: SETTINGS,
        telegram: { configured: !!TG_TOKEN, linked: !!(TG_TOKEN && tg.chatId), name: tg.name, error: tgError },
        signals: Object.values(signals).sort((a, b) => b.t - a.t).slice(0, 2000),
      });
    }
    if (u.pathname === '/api/telegram/test' && req.method === 'POST') {
      if (!TG_TOKEN) return send(res, 400, { error: 'No bot token set yet.' });
      if (!tg.chatId) return send(res, 400, { error: 'Send /start to your bot in Telegram first.' });
      telegram('👋 Test message from Signal Lab. Alerts are working.\n\n' + statusText());
      return send(res, 200, { ok: true });
    }
    if (u.pathname === '/api/candles') {
      const sym = (u.searchParams.get('symbol') || '').toUpperCase(), tf = u.searchParams.get('tf') || '15m';
      if (!/^[A-Z0-9]{2,20}$/.test(sym) || !E.TF_MS[tf]) return send(res, 400, { error: 'Bad symbol or timeframe' });
      const c = await candles(sym, tf, 1000);
      return send(res, 200, { source: c.source, candles: c.candles });
    }
    if (u.pathname === '/api/backtest') {
      const sym = (u.searchParams.get('symbol') || 'BTCUSDT').toUpperCase(), tf = u.searchParams.get('tf') || '15m';
      const bars = Math.min(6000, Math.max(500, +u.searchParams.get('bars') || 3000));
      const rr = Math.min(10, Math.max(0.5, +u.searchParams.get('rr') || SETTINGS.rr));
      if (!/^[A-Z0-9]{2,20}$/.test(sym) || !E.TF_MS[tf] || !E.HTF_OF[tf]) return send(res, 400, { error: 'Bad symbol or timeframe' });
      const key = `${sym}|${tf}|${bars}|${rr}`, hit = btCache.get(key);
      if (hit && Date.now() - hit.at < 120000) return send(res, 200, hit.v);
      const m = await market(sym, tf, bars);
      const r = E.runStrategies(m.ltf, m.htf, Object.assign({}, SETTINGS, { rr }));
      const per = {}, perA = {};
      const strip = st => { delete st.curve; return st; };
      for (const k of Object.keys(E.STRATEGIES)) {
        per[k] = strip(E.stats(r.signals.filter(s => s.strat === k)));
        perA[k] = strip(E.stats(r.signals.filter(s => s.strat === k && s.approved)));
      }
      const v = {
        symbol: sym, tf, rr, source: m.source, from: m.ltf[0].t, to: m.ltf[m.ltf.length - 1].t, bars: m.ltf.length,
        stats: per, statsApproved: perA,
        totalAll: strip(E.stats(r.signals)), totalApproved: strip(E.stats(r.signals.filter(s => s.approved))),
        trades: r.signals.map(s => { const o = { sym, tf }; for (const k of KEEP) if (s[k] !== undefined) o[k] = s[k]; return o; }),
        candles: m.ltf.slice(-1500),
      };
      btCache.set(key, { at: Date.now(), v });
      return send(res, 200, v);
    }
    // static files
    let p = decodeURIComponent(u.pathname);
    if (p === '/') p = '/index.html';
    const file = path.normalize(path.join(PUBLIC, p));
    if (!file.startsWith(PUBLIC + path.sep)) return send(res, 403, 'Forbidden', 'text/plain');
    fs.readFile(file, (err, data) => {
      if (err) return send(res, 404, 'Not found', 'text/plain');
      res.writeHead(200, { 'Content-Type': TYPES[path.extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-cache' });
      res.end(data);
    });
  } catch (e) {
    send(res, 502, { error: e.message });
  }
});

server.listen(PORT, () => {
  console.log(`Signal Lab running on http://localhost:${PORT}${DEMO ? '  (TEST DATA mode)' : ''}`);
  console.log(`Watching ${SYMBOLS.join(', ')} · ${Object.entries(PLAN).map(([tf, s]) => tf + ': ' + s.join('/')).join(' · ')}`);
  console.log(!TG_TOKEN ? 'Telegram alerts: off (add TELEGRAM_BOT_TOKEN to the .env file to turn on)'
    : tg.chatId ? 'Telegram alerts: on' : 'Telegram: token found. Open your bot in Telegram and send /start to connect.');
  tgPoll();
  scan();
  setInterval(scan, SCAN_SECONDS * 1000);
});
for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => { dirty = true; persist(); process.exit(0); });
