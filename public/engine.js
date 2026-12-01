// Signal Lab engine: strategy detection + trade simulation.
// Shared by the server (Node) and the page (browser). No network code here.
// Every rule only uses candles that were already closed at decision time (no lookahead).
(function (root) {
  'use strict';

  const STRATEGIES = {
    smc:  { name: 'SMC',               short: 'SMC', color: '#3b7cff', tf: '15m',
            plain: 'Follows the big players: waits for a fake-out that grabs other traders\' stops, then a real break the other way, and enters on the pullback.' },
    ict:  { name: 'ICT Silver Bullet', short: 'SB',  color: '#9b5cf6', tf: '5m',
            plain: 'Same idea as SMC, but only during one hour of the day (10-11am New York) when big moves often start.' },
    wyck: { name: 'Wyckoff',           short: 'WY',  color: '#e8962f', tf: '15m',
            plain: 'Price goes sideways, then fakes a breakout on heavy volume and snaps back inside. Big buyers or sellers often do this before the real move.' },
    vp:   { name: 'Volume Profile',    short: 'VP',  color: '#14a89a', tf: '15m',
            plain: 'Finds the price zone where most trading happened. Buys when price is rejected at the cheap edge, sells at the expensive edge.' },
    pa:   { name: 'Price Action',      short: 'PA',  color: '#e64980', tf: '15m',
            plain: 'Classic chart reading: a strong reversal candle (pin bar or engulfing) right at support or resistance, in the direction of the bigger trend.' },
  };

  const DEFAULTS = {
    swingN: 3, htfSwingN: 2,
    rr: 2,              // take-profit in R (reward : risk)
    feePct: 0.06,       // per side, % of notional
    maxBars: 96,        // a trade closes at market after this many bars
    limitExpiry: 16,    // a limit entry is cancelled if not filled within this many bars
    minRiskAtr: 0.5, slBufferAtr: 0.1,
    sweepLookback: 30,
    wyRange: 40, wyMaxWidthAtr: 8, wyVolMult: 1.2,
    vpBars: 96, vpBins: 40,
    cooldown: 12, confWindow: 4,
    // trader rules (confirmation layer)
    confirmCandle: true,  // market entries wait for the next candle to close in the trade's direction
    sessionStartUtc: 7, sessionEndUtc: 21, // London + New York hours (8am-10pm Lagos). Asian night chop is skipped.
    minAdx: 20,           // below this the market is ranging/choppy
    trendEma: 200,        // price must be on the right side of the 200 EMA
    minRoomR: 1,          // the next opposite swing level must be at least this far away (in R)
    minGrade: 'A',        // grades A+ and A are "approved" and get sent
    enabled: { smc: true, ict: true, wyck: true, vp: true, pa: true },
  };
  const GRADE_RANK = { 'A+': 3, A: 2, B: 1, C: 0 };

  // ---------- helpers ----------
  function atrSeries(c, n) {
    const out = new Array(c.length).fill(NaN);
    let sum = 0;
    for (let i = 0; i < c.length; i++) {
      const tr = i === 0 ? c[i].h - c[i].l
        : Math.max(c[i].h - c[i].l, Math.abs(c[i].h - c[i - 1].c), Math.abs(c[i].l - c[i - 1].c));
      if (i < n) { sum += tr; if (i === n - 1) out[i] = sum / n; }
      else out[i] = (out[i - 1] * (n - 1) + tr) / n;
    }
    return out;
  }

  function emaSeries(c, n) {
    const out = new Array(c.length).fill(NaN), k = 2 / (n + 1);
    let e = NaN;
    for (let i = 0; i < c.length; i++) {
      e = i === 0 ? c[0].c : c[i].c * k + e * (1 - k);
      if (i >= n - 1) out[i] = e;
    }
    return out;
  }

  // Wilder's ADX: trend strength. Low values = sideways chop.
  function adxSeries(c, n) {
    const len = c.length, out = new Array(len).fill(NaN);
    let tr = 0, pdm = 0, mdm = 0, adx = NaN, dxSum = 0, dxCount = 0;
    for (let i = 1; i < len; i++) {
      const upMove = c[i].h - c[i - 1].h, dnMove = c[i - 1].l - c[i].l;
      const p = upMove > dnMove && upMove > 0 ? upMove : 0, m = dnMove > upMove && dnMove > 0 ? dnMove : 0;
      const t = Math.max(c[i].h - c[i].l, Math.abs(c[i].h - c[i - 1].c), Math.abs(c[i].l - c[i - 1].c));
      if (i <= n) { tr += t; pdm += p; mdm += m; if (i < n) continue; }
      else { tr = tr - tr / n + t; pdm = pdm - pdm / n + p; mdm = mdm - mdm / n + m; }
      const pdi = tr ? 100 * pdm / tr : 0, mdi = tr ? 100 * mdm / tr : 0;
      const dx = pdi + mdi ? 100 * Math.abs(pdi - mdi) / (pdi + mdi) : 0;
      if (dxCount < n) { dxSum += dx; dxCount++; if (dxCount === n) adx = dxSum / n; }
      else adx = (adx * (n - 1) + dx) / n;
      out[i] = adx;
    }
    return out;
  }

  function findSwings(c, n) {
    const highs = [], lows = [];
    for (let i = n; i < c.length - n; i++) {
      let isH = true, isL = true;
      for (let k = 1; k <= n; k++) {
        if (c[i - k].h >= c[i].h || c[i + k].h > c[i].h) isH = false;
        if (c[i - k].l <= c[i].l || c[i + k].l < c[i].l) isL = false;
        if (!isH && !isL) break;
      }
      if (isH) highs.push({ i, p: c[i].h, conf: i + n });
      if (isL) lows.push({ i, p: c[i].l, conf: i + n });
    }
    return { highs, lows };
  }

  // Market structure walked bar by bar: trend, break events, latest confirmed swings.
  function structure(c, sw) {
    const n = c.length;
    const trend = new Array(n).fill(0), lastHi = new Array(n).fill(null), lastLo = new Array(n).fill(null);
    const events = [];
    let hi = null, lo = null, hj = 0, lj = 0, t = 0, hiBroken = false, loBroken = false;
    for (let i = 0; i < n; i++) {
      while (hj < sw.highs.length && sw.highs[hj].conf <= i) { hi = sw.highs[hj]; hiBroken = false; hj++; }
      while (lj < sw.lows.length && sw.lows[lj].conf <= i) { lo = sw.lows[lj]; loBroken = false; lj++; }
      if (hi && !hiBroken && c[i].c > hi.p) {
        events.push({ i, dir: 1, type: t === -1 ? 'CHoCH' : 'BOS', level: hi.p }); t = 1; hiBroken = true;
      } else if (lo && !loBroken && c[i].c < lo.p) {
        events.push({ i, dir: -1, type: t === 1 ? 'CHoCH' : 'BOS', level: lo.p }); t = -1; loBroken = true;
      }
      trend[i] = t; lastHi[i] = hi; lastLo[i] = lo;
    }
    return { trend, events, lastHi, lastLo };
  }

  const nyFmt = new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', hour: 'numeric', minute: 'numeric', hourCycle: 'h23' });
  function nyMinutes(ms) {
    let h = 0, m = 0;
    for (const p of nyFmt.formatToParts(new Date(ms))) { if (p.type === 'hour') h = +p.value % 24; if (p.type === 'minute') m = +p.value; }
    return h * 60 + m;
  }

  function htfContext(ltf, htf, opt) {
    const st = structure(htf, findSwings(htf, opt.htfSwingN));
    const ctx = new Array(ltf.length);
    let j = -1;
    for (let i = 0; i < ltf.length; i++) {
      while (j + 1 < htf.length && htf[j + 1].ct <= ltf[i].ct) j++;
      if (j < 0) { ctx[i] = { bias: 0, eq: NaN }; continue; }
      const hi = st.lastHi[j], lo = st.lastLo[j];
      ctx[i] = { bias: st.trend[j], eq: hi && lo && hi.p > lo.p ? (hi.p + lo.p) / 2 : NaN };
    }
    return ctx;
  }

  function makeSignal(strat, side, c, i, entry, sl, kind, opt, atr, note, why) {
    const minRisk = opt.minRiskAtr * atr[i];
    if (Math.abs(entry - sl) < minRisk) sl = entry - side * minRisk;
    const risk = Math.abs(entry - sl);
    if (!(risk > 0)) return null;
    return { strat, side, i, t: c[i].t, barClose: c[i].ct, entry, sl, tp: entry + side * opt.rr * risk, risk, kind, note, why };
  }

  const up = s => s === 1;
  const trendWord = s => (up(s) ? 'UP' : 'DOWN');

  // ---------- strategies ----------
  function runStrategies(c, htf, userOpt) {
    const opt = Object.assign({}, DEFAULTS, userOpt || {});
    opt.enabled = Object.assign({}, DEFAULTS.enabled, (userOpt && userOpt.enabled) || {});
    const n = c.length;
    const atr = atrSeries(c, 14);
    const st = structure(c, findSwings(c, opt.swingN));
    const ctx = htfContext(c, htf, opt);
    const ny = c.map(b => nyMinutes(b.t));
    const ema = emaSeries(c, opt.trendEma), adx = adxSeries(c, 14);
    const signals = [], lastSig = {};
    const evByBar = new Array(n).fill(null);
    for (const e of st.events) evByBar[e.i] = e;
    let bullSweep = null, bearSweep = null;
    const usedSweep = new Set();
    const cool = (key, i) => lastSig[key] != null && i - lastSig[key] < opt.cooldown;
    // market entries become "candidates" and only turn into signals if the next candle confirms them
    let cands = [];
    const push = s => {
      if (!s) return;
      lastSig[s.strat + s.side] = s.i;
      if (s.kind === 'market' && opt.confirmCandle) cands.push(s); else signals.push(s);
    };

    for (let i = 20; i < n; i++) {
      const b = c[i], a = atr[i];
      if (cands.length) {
        const keep = [];
        for (const s of cands) {
          if (s.i !== i - 1) continue;
          const L = s.side === 1;
          const ok = L ? b.c > s.entry && b.c > b.o && b.l > s.sl : b.c < s.entry && b.c < b.o && b.h < s.sl;
          if (ok && a > 0) {
            const ns = makeSignal(s.strat, s.side, c, i, b.c, s.sl, 'market', opt, atr, s.note + ' · confirmed',
              s.why + ` The next candle closed ${L ? 'higher' : 'lower'} and confirmed the move, so we enter on its close.`);
            if (ns) signals.push(ns);
          }
        }
        cands = keep;
      }
      if (!(a > 0)) continue;
      const buf = opt.slBufferAtr * a;
      const lo = st.lastLo[i], hi = st.lastHi[i];

      if (lo && b.l < lo.p && b.c > lo.p) bullSweep = { i, extreme: b.l, level: lo.p, ny: ny[i] };
      if (hi && b.h > hi.p && b.c < hi.p) bearSweep = { i, extreme: b.h, level: hi.p, ny: ny[i] };
      if (bullSweep && i > bullSweep.i && b.l < bullSweep.extreme) bullSweep.extreme = b.l;
      if (bearSweep && i > bearSweep.i && b.h > bearSweep.extreme) bearSweep.extreme = b.h;

      // --- SMC + ICT Silver Bullet: sweep -> structure shift -> FVG entry ---
      const ev = evByBar[i];
      if (ev) {
        const sweep = ev.dir === 1 ? bullSweep : bearSweep;
        const biasOk = ctx[i].bias === ev.dir;
        if (sweep && i - sweep.i <= opt.sweepLookback && !usedSweep.has(sweep.i + ':' + ev.dir)) {
          let fvg = null;
          for (let k = i; k >= Math.max(sweep.i, 2); k--) {
            if (ev.dir === 1 && c[k].l > c[k - 2].h) { fvg = { top: c[k].l, bot: c[k - 2].h }; break; }
            if (ev.dir === -1 && c[k].h < c[k - 2].l) { fvg = { top: c[k - 2].l, bot: c[k].h }; break; }
          }
          if (fvg) {
            const entry = (fvg.top + fvg.bot) / 2;
            const sl = ev.dir === 1 ? sweep.extreme - buf : sweep.extreme + buf;
            const okSide = ev.dir === 1 ? entry > sl && entry < b.c + a : entry < sl && entry > b.c - a;
            if (okSide) {
              const L = up(ev.dir);
              if (opt.enabled.smc && biasOk && !cool('smc' + ev.dir, i)) {
                push(makeSignal('smc', ev.dir, c, i, entry, sl, 'limit', opt, atr,
                  `4h ${L ? 'bullish' : 'bearish'} · sweep ${fmt(sweep.level)} · ${ev.type} · FVG 50%`,
                  `The 4-hour trend is ${trendWord(ev.dir)}. Price ${L ? 'dipped under a recent low' : 'poked above a recent high'} (${fmt(sweep.level)}) to trigger other traders' stop losses, then snapped back and broke structure the other way. That fast move left a price gap. We ${L ? 'buy' : 'sell'} when price comes back into the middle of that gap.`));
              }
              const inSB = ny[i] >= 600 && ny[i] < 660;
              const sweepToday = sweep.ny >= 480 && sweep.ny < 660 && i - sweep.i <= 12;
              if (opt.enabled.ict && inSB && sweepToday && biasOk && !cool('ict' + ev.dir, i)) {
                push(makeSignal('ict', ev.dir, c, i, entry, sl, 'limit', opt, atr,
                  `10-11am NY · sweep ${fmt(sweep.level)} · ${ev.type} · FVG`,
                  `It's the 10-11am New York "Silver Bullet" hour. Earlier this morning price ran ${L ? 'below the low' : 'above the high'} at ${fmt(sweep.level)}, then reversed hard and broke structure. We ${L ? 'buy' : 'sell'} in the gap that move left, in the same direction as the 4-hour trend.`));
              }
              usedSweep.add(sweep.i + ':' + ev.dir);
            }
          }
        }
      }

      // --- Wyckoff spring / upthrust ---
      if (opt.enabled.wyck && i > opt.wyRange + 1) {
        let rh = -Infinity, rl = Infinity, vs = 0;
        for (let k = i - opt.wyRange; k < i; k++) { rh = Math.max(rh, c[k].h); rl = Math.min(rl, c[k].l); vs += c[k].v; }
        const avgV = vs / opt.wyRange;
        if (rh - rl <= opt.wyMaxWidthAtr * a) {
          const vx = (b.v / avgV).toFixed(1);
          if (b.l < rl && b.c > rl && b.v > opt.wyVolMult * avgV && !cool('wyck1', i)) {
            push(makeSignal('wyck', 1, c, i, b.c, b.l - buf, 'market', opt, atr, `Spring under ${fmt(rl)} · volume x${vx}`,
              `Price was moving sideways between ${fmt(rl)} and ${fmt(rh)}. It just faked a break below the bottom on heavy volume (${vx}x normal) and closed back inside. This "spring" often means big buyers are collecting before a move up.`));
          } else if (b.h > rh && b.c < rh && b.v > opt.wyVolMult * avgV && !cool('wyck-1', i)) {
            push(makeSignal('wyck', -1, c, i, b.c, b.h + buf, 'market', opt, atr, `Upthrust over ${fmt(rh)} · volume x${vx}`,
              `Price was moving sideways between ${fmt(rl)} and ${fmt(rh)}. It just faked a break above the top on heavy volume (${vx}x normal) and closed back inside. This "upthrust" often means big sellers are unloading before a move down.`));
          }
        }
      }

      // --- Volume profile: rejection at value-area edge, with 4h trend ---
      if (opt.enabled.vp && i > opt.vpBars) {
        const vpz = volumeProfile(c, i - opt.vpBars, i, opt.vpBins);
        const range = b.h - b.l;
        if (range > 0) {
          const pos = (b.c - b.l) / range;
          if (ctx[i].bias === 1 && b.l <= vpz.val && b.c > vpz.val && b.c > b.o && pos > 0.6 && !cool('vp1', i)) {
            push(makeSignal('vp', 1, c, i, b.c, b.l - buf, 'market', opt, atr, `Rejected value low ${fmt(vpz.val)} · POC ${fmt(vpz.poc)}`,
              `The 4-hour trend is UP. Price dipped to the cheap edge of the zone where most trading happened recently (${fmt(vpz.val)}) and got pushed back up strongly. We buy, expecting price to return toward the busy middle (${fmt(vpz.poc)}) and beyond.`));
          } else if (ctx[i].bias === -1 && b.h >= vpz.vah && b.c < vpz.vah && b.c < b.o && pos < 0.4 && !cool('vp-1', i)) {
            push(makeSignal('vp', -1, c, i, b.c, b.h + buf, 'market', opt, atr, `Rejected value high ${fmt(vpz.vah)} · POC ${fmt(vpz.poc)}`,
              `The 4-hour trend is DOWN. Price rose to the expensive edge of the zone where most trading happened recently (${fmt(vpz.vah)}) and got pushed back down strongly. We sell, expecting price to return toward the busy middle (${fmt(vpz.poc)}) and beyond.`));
          }
        }
      }

      // --- Price action: pin bar / engulfing at swing level, with 4h trend ---
      if (opt.enabled.pa) {
        const p = c[i - 1];
        const body = Math.abs(b.c - b.o), range = b.h - b.l;
        if (range > 0) {
          const lw = Math.min(b.o, b.c) - b.l, uw = b.h - Math.max(b.o, b.c);
          const bullPin = lw >= 2 * body && lw >= 0.6 * range, bearPin = uw >= 2 * body && uw >= 0.6 * range;
          const bullEng = b.c > b.o && p.c < p.o && b.c > p.o && b.o <= p.c;
          const bearEng = b.c < b.o && p.c > p.o && b.c < p.o && b.o >= p.c;
          if (ctx[i].bias === 1 && lo && b.l <= lo.p + 0.25 * a && b.l >= lo.p - 0.75 * a && (bullPin || bullEng) && !cool('pa1', i)) {
            push(makeSignal('pa', 1, c, i, b.c, Math.min(b.l, p.l) - buf, 'market', opt, atr, `${bullPin ? 'Pin bar' : 'Engulfing'} at support ${fmt(lo.p)}`,
              `The 4-hour trend is UP. Price came back to support at ${fmt(lo.p)} and printed ${bullPin ? 'a pin bar (a long tail underneath: sellers pushed down and got rejected)' : 'a bullish engulfing candle (buyers fully took over the previous red candle)'}. We buy with the stop just under that candle.`));
          } else if (ctx[i].bias === -1 && hi && b.h >= hi.p - 0.25 * a && b.h <= hi.p + 0.75 * a && (bearPin || bearEng) && !cool('pa-1', i)) {
            push(makeSignal('pa', -1, c, i, b.c, Math.max(b.h, p.h) + buf, 'market', opt, atr, `${bearPin ? 'Pin bar' : 'Engulfing'} at resistance ${fmt(hi.p)}`,
              `The 4-hour trend is DOWN. Price came back to resistance at ${fmt(hi.p)} and printed ${bearPin ? 'a pin bar (a long tail on top: buyers pushed up and got rejected)' : 'a bearish engulfing candle (sellers fully took over the previous green candle)'}. We sell with the stop just above that candle.`));
          }
        }
      }
    }

    for (const s of signals) {
      const agree = new Set();
      for (const o of signals) if (o !== s && o.strat !== s.strat && o.side === s.side && Math.abs(o.i - s.i) <= opt.confWindow) agree.add(o.strat);
      s.confluence = [...agree];
    }

    // ---- confirmation checklist: the rules a disciplined trader runs before taking a setup ----
    for (const s of signals) {
      const i = s.i, b = c[i], L = s.side === 1;
      let volAvg = 0; for (let k = Math.max(0, i - 20); k < i; k++) volAvg += c[k].v; volAvg /= Math.min(20, i) || 1;
      const hourUtc = new Date(b.ct + 1).getUTCHours();
      const opp = L ? st.lastHi[i] : st.lastLo[i];
      const roomR = opp ? (L ? opp.p - s.entry : s.entry - opp.p) / s.risk : Infinity;
      const eq = ctx[i].eq;
      const checks = [
        { k: 'trend', hard: true, ok: ctx[i].bias === s.side && (L ? b.c > ema[i] : b.c < ema[i]),
          label: `4h trend and 200 EMA both point ${L ? 'up' : 'down'}` },
        { k: 'session', hard: true, ok: hourUtc >= opt.sessionStartUtc && hourUtc < opt.sessionEndUtc,
          label: 'London / New York hours (no Asian-night chop)' },
        { k: 'chop', hard: true, ok: adx[i] >= opt.minAdx,
          label: `Market is trending, not choppy (ADX ${isFinite(adx[i]) ? adx[i].toFixed(0) : '-'})` },
        { k: 'room', hard: true, ok: roomR >= opt.minRoomR || roomR <= 0,
          label: roomR > 0 && isFinite(roomR) ? `Room to move: next ${L ? 'resistance' : 'support'} is ${roomR.toFixed(1)}R away` : `No ${L ? 'resistance' : 'support'} close in the way` },
        { k: 'location', hard: false, ok: isFinite(eq) && (L ? s.entry < eq : s.entry > eq),
          label: L ? 'Buying at a discount (lower half of the 4h range)' : 'Selling at a premium (upper half of the 4h range)' },
        { k: 'volume', hard: false, ok: b.v >= volAvg,
          label: `Volume above average (${volAvg ? (b.v / volAvg).toFixed(1) : '-'}x)` },
        { k: 'confluence', hard: false, ok: s.confluence.length > 0,
          label: s.confluence.length ? `Other strategies agree (${s.confluence.map(x => STRATEGIES[x].name).join(', ')})` : 'Another strategy agrees' },
      ];
      const hardOk = checks.every(x => !x.hard || x.ok);
      const score = checks.filter(x => !x.hard && x.ok).length;
      s.checks = checks.map(({ k, label, ok, hard }) => ({ k, label, ok, hard }));
      s.grade = !hardOk ? 'C' : score >= 2 ? 'A+' : score === 1 ? 'A' : 'B';
      s.approved = GRADE_RANK[s.grade] >= GRADE_RANK[opt.minGrade];
    }
    const tfMs = n > 1 ? c[1].t - c[0].t : 0;
    for (const s of signals) simulate(s, c, opt, tfMs);
    return { signals, opt };
  }

  function volumeProfile(c, from, to, bins) {
    let hi = -Infinity, lo = Infinity;
    for (let k = from; k < to; k++) { hi = Math.max(hi, c[k].h); lo = Math.min(lo, c[k].l); }
    const step = (hi - lo) / bins || 1;
    const vol = new Array(bins).fill(0);
    let total = 0;
    for (let k = from; k < to; k++) {
      const a = Math.max(0, Math.floor((c[k].l - lo) / step)), z = Math.min(bins - 1, Math.floor((c[k].h - lo) / step));
      const per = c[k].v / (z - a + 1);
      for (let q = a; q <= z; q++) vol[q] += per;
      total += c[k].v;
    }
    let poc = 0;
    for (let q = 1; q < bins; q++) if (vol[q] > vol[poc]) poc = q;
    let upI = poc, dn = poc, acc = vol[poc];
    while (acc < 0.7 * total && (upI < bins - 1 || dn > 0)) {
      const nu = upI < bins - 1 ? vol[upI + 1] : -1, nd = dn > 0 ? vol[dn - 1] : -1;
      if (nu >= nd) { upI++; acc += vol[upI]; } else { dn--; acc += vol[dn]; }
    }
    return { poc: lo + (poc + 0.5) * step, vah: lo + (upI + 1) * step, val: lo + dn * step };
  }

  // ---------- trade simulation ----------
  // status: pending | open | win | loss | timeout | expired | missed
  // Stop and target inside the same candle count as a loss (conservative).
  function simulate(s, c, opt, tfMs) {
    const side = s.side;
    const feeR = (2 * opt.feePct / 100 * s.entry) / s.risk;
    s.feeR = feeR;
    s.expiresAt = s.kind === 'limit' ? s.barClose + opt.limitExpiry * tfMs : null;
    delete s.r; delete s.liveR; delete s.closeT; delete s.fillT;
    let fill = -1;
    if (s.kind === 'market') fill = s.i;
    else {
      for (let j = s.i + 1; j < c.length; j++) {
        if (j - s.i > opt.limitExpiry) { s.status = 'expired'; s.closeT = c[j - 1].ct; return; }
        const b = c[j];
        if (side === 1 ? b.l <= s.entry : b.h >= s.entry) {
          fill = j;
          if (side === 1 ? b.l <= s.sl : b.h >= s.sl) { s.fillT = b.t; done(s, 'loss', -1 - feeR, b.ct, 0); s.runMaxR = 0; return; }
          break;
        }
        if (side === 1 ? b.h >= s.tp : b.l <= s.tp) { s.status = 'missed'; s.closeT = b.ct; return; }
      }
      if (fill < 0) { s.status = 'pending'; return; }
    }
    s.fillT = c[fill].t;
    s.timeLimit = c[fill].ct + opt.maxBars * tfMs;
    let mfe = 0, outcome = null, outR = 0, outT = 0, runMax = 0, runDone = false;
    for (let j = fill + 1; j < c.length; j++) {
      const b = c[j];
      const fav = side === 1 ? (b.h - s.entry) / s.risk : (s.entry - b.l) / s.risk;
      const stopped = side === 1 ? b.l <= s.sl : b.h >= s.sl;
      if (!runDone) { if (stopped) runDone = true; else runMax = Math.max(runMax, fav); if (j - fill >= opt.maxBars) runDone = true; }
      if (!outcome) {
        if (stopped) { outcome = 'loss'; outR = -1 - feeR; outT = b.ct; }
        else if (fav >= opt.rr) { outcome = 'win'; outR = opt.rr - feeR; outT = b.ct; mfe = opt.rr; }
        else {
          mfe = Math.max(mfe, fav);
          if (j - fill >= opt.maxBars) { outcome = 'timeout'; outR = side * (b.c - s.entry) / s.risk - feeR; outT = b.ct; }
        }
      }
      if (outcome && runDone) break;
    }
    s.runMaxR = runMax;
    if (!outcome) {
      const last = c[c.length - 1];
      s.status = 'open'; s.liveR = side * (last.c - s.entry) / s.risk; s.mfe = mfe; s.lastPrice = last.c;
      return;
    }
    done(s, outcome, outR, outT, mfe);
  }
  function done(s, status, r, t, mfe) { s.status = status; s.r = r; s.closeT = t; s.mfe = mfe; }

  const FINAL = { win: 1, loss: 1, timeout: 1, expired: 1, missed: 1 };
  const isClosedTrade = s => s.status === 'win' || s.status === 'loss' || s.status === 'timeout';

  // ---------- stats ----------
  function stats(signals) {
    const done = signals.filter(isClosedTrade);
    const wins = done.filter(s => s.r > 0), losses = done.filter(s => s.r <= 0);
    const gross = wins.reduce((a, s) => a + s.r, 0), grossL = -losses.reduce((a, s) => a + s.r, 0);
    let eq = 0, peak = 0, dd = 0;
    const curve = [];
    for (const s of [...done].sort((a, b) => a.closeT - b.closeT)) { eq += s.r; peak = Math.max(peak, eq); dd = Math.max(dd, peak - eq); curve.push({ t: s.closeT, eq }); }
    const hit = x => done.length ? done.filter(s => (s.runMaxR || 0) >= x).length / done.length : 0;
    return {
      total: signals.length, closed: done.length,
      open: signals.filter(s => s.status === 'open').length,
      pending: signals.filter(s => s.status === 'pending').length,
      expired: signals.filter(s => s.status === 'expired' || s.status === 'missed').length,
      wins: wins.length, losses: losses.length,
      winRate: done.length ? wins.length / done.length : 0,
      totalR: eq, avgR: done.length ? eq / done.length : 0,
      pf: grossL > 0 ? gross / grossL : (gross > 0 ? Infinity : 0),
      maxDD: dd, curve, hit1: hit(1), hit2: hit(2), hit3: hit(3), hit5: hit(5),
    };
  }

  function fmt(p) {
    if (!isFinite(p)) return '-';
    const d = p >= 1000 ? 1 : p >= 10 ? 2 : p >= 1 ? 4 : 6;
    return Number(p.toFixed(d)).toLocaleString('en-US', { minimumFractionDigits: d, maximumFractionDigits: d });
  }

  const HTF_OF = { '1m': '15m', '3m': '1h', '5m': '1h', '15m': '4h', '30m': '4h', '1h': '1d', '4h': '1w' };
  const TF_MS = { '1m': 6e4, '3m': 18e4, '5m': 3e5, '15m': 9e5, '30m': 18e5, '1h': 36e5, '4h': 144e5, '1d': 864e5, '1w': 6048e5 };

  const api = { STRATEGIES, DEFAULTS, FINAL, GRADE_RANK, runStrategies, stats, simulate, volumeProfile, fmt, HTF_OF, TF_MS, nyMinutes, isClosedTrade };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.Engine = api;
})(typeof window !== 'undefined' ? window : globalThis);
