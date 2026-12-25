// Haruka Quiet Bell — live US equities paper bot for predicted-stocks-week-01.
//
// Mechanic: buy only confirmed intraday uptrends in SPY/AAPL/NVDA at 10% of
// equity per name (max two names), lock profit with a trailing stop, and be
// flat before every closing bell. Small, steady, variance-averse: the score
// is MPPM(gamma=10) over five NYSE day splits, so a quiet positive day beats
// a loud coin flip, and paid places need MPPM > 0 (beat cash).
//
// Sessions traded: Mon 2026-12-28, Tue 2026-12-29, Wed 2026-12-30,
// 09:30-16:00 America/New_York (21:30-04:00 WIB). Entries 09:45-14:30 ET,
// hard flatten 15:40 ET, never overnight.
//
// predicted.gg serves no quotes, so signals come from Yahoo Finance public
// 5-minute candles; exits prefer the venue mark price from /v1/positions.
// Every race order is tagged mf1.<commit8>.<n> with a persisted counter.
// State (seq, fills, day locks, peaks, heartbeat) lives outside the repo in
// BOT_STATE so a watchdog can prove the bot is alive and restart it safely.
//
// Env (never commit keys): CT_API_KEY, RACE_COMMIT8 (submitted commit, 8 hex).
// Optional: PREDICTED_API_URL, BOT_STATE, DRY_RUN=1, SELFTEST=1, POLL_SEC.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const API = (process.env.PREDICTED_API_URL || process.env.CT_API_URL || 'https://api.predicted.gg').replace(/\/+$/, '');
const KEY = process.env.CT_API_KEY || '';
const COMMIT8 = (process.env.RACE_COMMIT8 || '').toLowerCase();
const DRY = process.env.DRY_RUN === '1';
const POLL_SEC = Math.max(20, Number(process.env.POLL_SEC || 60));
const STATE_PATH = process.env.BOT_STATE || path.join(os.homedir(), '.predicted-stocks-week-01', 'state.json');

const SYMBOLS = ['SPY', 'AAPL', 'NVDA']; // explicitly supported stock instruments
const SIZE_FRAC = 0.10;        // 10% of equity per position
const MAX_POSITIONS = 2;       // <= 20% gross exposure
const MAX_ENTRIES_DAY = 2;
const TARGET = 0.009;          // +0.9% take profit (net of ~0.1%/side fees)
const STOP = -0.0045;          // -0.45% hard stop
const TRAIL_ARM = 0.005;       // trailing stop arms at +0.5%
const TRAIL_GIVEBACK = 0.003;  // exit 0.3% below peak once armed (locks >= +0.2% gross)
const MAX_HOLD_MS = 3 * 3600e3;
const DAY_PROFIT_LOCK = 0.004; // +0.4% equity on the day: no new entries
const DAY_LOSS_LOCK = -0.003;  // -0.3% equity on the day: no new entries
const FILL_TARGET = 14;        // gate is 10 window fills; keep a buffer
const GUARD_NOTIONAL = 200;    // tiny round-trip size for the fill guard
const SESSION_DATES = new Set(['2026-12-28', '2026-12-29', '2026-12-30']);
const RACE_END_MS = Date.parse('2026-12-30T22:13:00Z');

const sleep = (s) => new Promise((r) => setTimeout(r, s * 1000));
const log = (...a) => console.log(new Date().toISOString(), ...a);

// --- New York clock helpers -------------------------------------------------
const etFmt = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
});
function etNow(now = new Date()) {
  const p = Object.fromEntries(etFmt.formatToParts(now).map((x) => [x.type, x.value]));
  const date = `${p.year}-${p.month}-${p.day}`;
  const minutes = Number(p.hour) * 60 + Number(p.minute);
  return { date, minutes, hhmm: `${p.hour}:${p.minute}` };
}
const inSession = (et) => SESSION_DATES.has(et.date) && et.minutes >= 570 && et.minutes < 960; // 09:30-16:00
const entryWindow = (et) => inSession(et) && et.minutes >= 585 && et.minutes <= 870;           // 09:45-14:30
const flattenTime = (et) => SESSION_DATES.has(et.date) && et.minutes >= 940;                   // 15:40+

// --- State ------------------------------------------------------------------
function loadState() {
  try { return JSON.parse(fs.readFileSync(STATE_PATH, 'utf8')); }
  catch { return { seq: 0, fills: 0, entries: {}, dayStart: {}, cooldownUntil: {}, open: {}, lastBeat: null }; }
}
function saveState(s) {
  fs.mkdirSync(path.dirname(STATE_PATH), { recursive: true });
  const tmp = `${STATE_PATH}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(s, null, 2));
  fs.renameSync(tmp, STATE_PATH); // atomic: a crash never leaves half a state
}

// --- predicted.gg API -------------------------------------------------------
async function api(p, body) {
  const r = await fetch(API + p, {
    method: body ? 'POST' : 'GET',
    headers: { Authorization: `Bearer ${KEY}`, 'Content-Type': 'application/json', 'User-Agent': 'haruka-quiet-bell/1.0' },
    body: body ? JSON.stringify(body) : undefined,
  });
  const t = await r.text();
  if (!r.ok) throw new Error(`HTTP ${r.status} ${p}: ${t.slice(0, 300)}`);
  return JSON.parse(t);
}
async function venuePositions() {
  const out = {};
  for (const p of (await api('/v1/positions')).items || []) {
    const qty = Number(p.qty || 0);
    if (qty !== 0) out[String(p.symbol)] = { qty, mark: p.mark_price != null ? Number(p.mark_price) : null };
  }
  return out;
}

// --- External price feed (Yahoo public chart, 5m candles) -------------------
async function candles(symbol) {
  const url = `https://query1.finance.yahoo.com/v8/finance/chart/${symbol}?interval=5m&range=1d`;
  const r = await fetch(url, { headers: { 'User-Agent': 'Mozilla/5.0 haruka-quiet-bell/1.0', accept: 'application/json' } });
  if (!r.ok) throw new Error(`yahoo ${r.status} ${symbol}`);
  const doc = await r.json();
  const res = doc?.chart?.result?.[0];
  if (!res) throw new Error(`yahoo empty ${symbol}`);
  const q = res.indicators?.quote?.[0] || {};
  const bars = [];
  for (let i = 0; i < (res.timestamp || []).length; i++) {
    const close = q.close?.[i];
    if (close == null) continue;
    bars.push({ ts: res.timestamp[i] * 1000, close, high: q.high?.[i] ?? close, low: q.low?.[i] ?? close, vol: q.volume?.[i] ?? 0 });
  }
  const prevClose = Number(res.meta?.chartPreviousClose || res.meta?.previousClose || 0);
  return { bars, prevClose };
}
const ema = (xs, n) => { const k = 2 / (n + 1); let e = xs[0]; for (const x of xs.slice(1)) e = x * k + e * (1 - k); return e; };

function signal(symbol, feed, spyDayReturn) {
  const { bars, prevClose } = feed;
  if (bars.length < 24 || !(prevClose > 0)) return null; // need ~2h of 5m bars
  const closes = bars.map((b) => b.close);
  const last = closes[closes.length - 1];
  let pv = 0, vol = 0;
  for (const b of bars) { const tp = (b.high + b.low + b.close) / 3; pv += tp * b.vol; vol += b.vol; }
  const vwap = vol > 0 ? pv / vol : last;
  const dayReturn = last / prevClose - 1;
  const momentum30 = last / closes[closes.length - 7] - 1; // last 30 minutes
  const trendUp = ema(closes, 9) > ema(closes, 21);
  const regimeOk = symbol === 'SPY' ? dayReturn > 0 : spyDayReturn > -0.003;
  const ok = trendUp && last > vwap && momentum30 > 0.0015 && dayReturn > -0.002 && dayReturn < 0.025 && regimeOk;
  return { symbol, last, vwap, dayReturn, momentum30, trendUp, ok };
}

// --- Orders -----------------------------------------------------------------
async function order(state, symbol, side, { notional, qty } = {}, why = '') {
  state.seq += 1;
  saveState(state); // persist the counter before sending: gaps are fine, reuse is not
  const body = {
    client_order_id: `mf1.${COMMIT8}.${state.seq}`,
    symbol, asset_class: 'stock', side, type: 'market', time_in_force: 'day',
  };
  if (notional) body.notional = notional.toFixed(2);
  if (qty) body.qty = qty.toFixed(6);
  if (DRY) { log('DRY', side, symbol, body.notional || body.qty, body.client_order_id, why); return { order: { status: 'dry' } }; }
  const res = await api('/v1/orders', body);
  state.fills += 1; // accepted market order during regular hours = a fill
  saveState(state);
  log(side, symbol, body.notional || body.qty, body.client_order_id, 'status', res.order?.status, why, 'fills', state.fills);
  return res;
}

async function sellAll(state, positions, why) {
  for (const [symbol, pos] of Object.entries(positions)) {
    if (pos.qty > 0) await order(state, symbol, 'sell', { qty: pos.qty }, why);
    delete state.open[symbol];
    state.cooldownUntil[symbol] = Date.now() + 45 * 60e3;
  }
  saveState(state);
}

// Fill guard: prove the pipeline early, then top up with tiny SPY round trips
// only if real strategy fills are short of the buffer. $200 on $100k paper
// equity costs ~$0.40 of fees per round trip and moves MPPM by ~nothing.
async function fillGuard(state, et, positions) {
  const lastDay = et.date === '2026-12-30';
  const due =
    (et.date === '2026-12-28' && et.minutes >= 900 && state.fills === 0) ||          // Mon 15:00 ET pipeline proof
    (et.date === '2026-12-29' && et.minutes >= 900 && state.fills < 7) ||            // Tue 15:00 ET: halfway to target
    (lastDay && et.minutes >= 780 && et.minutes <= 920 && state.fills < FILL_TARGET); // Wed 13:00-15:20 ET
  if (!due || positions.SPY) return false;
  log('fill guard round trip, fills', state.fills, 'target', FILL_TARGET);
  await order(state, 'SPY', 'buy', { notional: GUARD_NOTIONAL }, 'fill-guard');
  await sleep(90);
  const after = await venuePositions();
  if (after.SPY?.qty > 0) await order(state, 'SPY', 'sell', { qty: after.SPY.qty }, 'fill-guard');
  state.cooldownUntil.SPY = Date.now() + 10 * 60e3;
  saveState(state);
  return true;
}

// --- One cycle --------------------------------------------------------------
async function cycle(state) {
  const et = etNow();
  state.lastBeat = new Date().toISOString();
  state.et = `${et.date} ${et.hhmm} ET`;
  if (!inSession(et)) { saveState(state); log('outside session', state.et, 'fills', state.fills); return; }

  const account = await api('/v1/account');
  const equity = Number(account.equity || 0);
  if (!(equity > 0)) throw new Error('equity unavailable');
  if (!state.dayStart[et.date]) state.dayStart[et.date] = equity;
  const dayPnl = equity / state.dayStart[et.date] - 1;
  state.equity = equity; state.dayPnl = dayPnl;
  const positions = await venuePositions();
  log('beat', state.et, 'equity', equity.toFixed(2), 'dayPnl%', (dayPnl * 100).toFixed(3),
    'positions', Object.keys(positions).join(',') || 'flat', 'fills', state.fills);
  saveState(state);

  if (flattenTime(et)) { if (Object.keys(positions).length) await sellAll(state, positions, 'closing-bell'); return; }
  if (await fillGuard(state, et, positions)) return;

  // Exits first: target, stop, trailing profit-lock, trend flip, max hold.
  const feeds = {};
  for (const symbol of SYMBOLS) { try { feeds[symbol] = await candles(symbol); } catch (e) { log('feed error', symbol, String(e).slice(0, 160)); } }
  const spySig = feeds.SPY ? signal('SPY', feeds.SPY, 0) : null;
  for (const [symbol, pos] of Object.entries(positions)) {
    const meta = state.open[symbol] || {};
    const price = pos.mark || (feeds[symbol] ? signal(symbol, feeds[symbol], 0)?.last : null);
    if (!price || !meta.entryPrice) continue;
    const pnl = price / meta.entryPrice - 1;
    meta.peak = Math.max(meta.peak || pnl, pnl);
    state.open[symbol] = meta;
    const sig = feeds[symbol] ? signal(symbol, feeds[symbol], spySig?.dayReturn ?? 0) : null;
    const why =
      pnl >= TARGET ? 'target' :
      pnl <= STOP ? 'stop' :
      meta.peak >= TRAIL_ARM && pnl <= meta.peak - TRAIL_GIVEBACK ? 'trailing-lock' :
      sig && !sig.trendUp && pnl < 0.002 ? 'trend-flip' :
      Date.now() - (meta.ts || Date.now()) > MAX_HOLD_MS ? 'max-hold' : null;
    if (why) {
      await order(state, symbol, 'sell', { qty: pos.qty }, `${why} pnl%=${(pnl * 100).toFixed(3)}`);
      delete state.open[symbol];
      state.cooldownUntil[symbol] = Date.now() + 45 * 60e3;
      saveState(state);
    }
  }

  // Entries: only in the window, under both day locks, capped exposure.
  const held = await venuePositions();
  const entriesToday = state.entries[et.date] || 0;
  if (!entryWindow(et) || entriesToday >= MAX_ENTRIES_DAY) return;
  if (dayPnl >= DAY_PROFIT_LOCK) { log('day profit locked, no new entries'); return; }
  if (dayPnl <= DAY_LOSS_LOCK) { log('day loss locked, no new entries'); return; }
  if (Object.keys(held).length >= MAX_POSITIONS) return;

  const candidates = SYMBOLS
    .filter((s) => !held[s] && feeds[s] && Date.now() > (state.cooldownUntil[s] || 0))
    .map((s) => signal(s, feeds[s], spySig?.dayReturn ?? 0))
    .filter((s) => s && s.ok)
    .sort((a, b) => b.momentum30 - a.momentum30);
  for (const cand of candidates) {
    if (Object.keys(await venuePositions()).length >= MAX_POSITIONS) break;
    if ((state.entries[et.date] || 0) >= MAX_ENTRIES_DAY) break;
    const notional = Math.round(equity * SIZE_FRAC * 100) / 100;
    await order(state, cand.symbol, 'buy', { notional },
      `entry day%=${(cand.dayReturn * 100).toFixed(3)} mom30%=${(cand.momentum30 * 100).toFixed(3)}`);
    state.open[cand.symbol] = { entryPrice: cand.last, ts: Date.now(), peak: 0 };
    state.entries[et.date] = (state.entries[et.date] || 0) + 1;
    saveState(state);
  }
}

// --- Self-test (pure logic, no network, no key) -----------------------------
function selftest() {
  const cases = [
    ['2026-12-28T15:00:00Z', true],   // Mon 10:00 ET
    ['2026-12-28T14:00:00Z', false],  // Mon 09:00 ET, pre-open
    ['2026-12-29T20:45:00Z', true],   // Tue 15:45 ET
    ['2026-12-30T21:05:00Z', false],  // Wed 16:05 ET, after close
    ['2026-12-26T15:00:00Z', false],  // Saturday
  ];
  for (const [iso, want] of cases) {
    const got = inSession(etNow(new Date(iso)));
    if (got !== want) throw new Error(`session ${iso}: got ${got} want ${want}`);
  }
  const flat = etNow(new Date('2026-12-30T20:45:00Z')); // Wed 15:45 ET
  if (!flattenTime(flat)) throw new Error('flatten time wrong');
  if (ema([1, 1, 1, 1], 9) !== 1) throw new Error('ema wrong');
  log('selftest ok: session windows, flatten time, ema');
}

async function main() {
  if (process.env.SELFTEST === '1') return selftest();
  if (!KEY || !/^[0-9a-f]{8}$/.test(COMMIT8)) {
    console.error('need CT_API_KEY and RACE_COMMIT8 (8 hex chars of the submitted commit)');
    process.exit(1);
  }
  const state = loadState();
  fs.mkdirSync(path.dirname(STATE_PATH), { recursive: true });
  fs.writeFileSync(path.join(path.dirname(STATE_PATH), 'bot.pid'), String(process.pid));
  log('Haruka Quiet Bell start', 'commit8', COMMIT8, 'seq', state.seq, 'fills', state.fills, DRY ? 'DRY_RUN' : 'live paper');
  while (Date.now() < RACE_END_MS) {
    try { await cycle(state); }
    catch (e) {
      log('cycle error', String(e).slice(0, 300));
      state.lastBeat = new Date().toISOString(); state.lastError = String(e).slice(0, 300);
      try { saveState(state); } catch { /* watchdog will see the stale beat */ }
      if (String(e).includes('429')) await sleep(600);
    }
    if (process.env.ONCE === '1') break;
    await sleep(POLL_SEC);
  }
  log('race window over, fills', state.fills);
}
main().catch((e) => { console.error(e); process.exit(1); });
