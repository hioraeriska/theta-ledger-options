// Theta Ledger Options — live bot for predicted-options-all-week-01.
// Defined-risk iron condors on Deribit BTC/ETH (theta, held across sessions),
// small directional debit spreads only on agreed hourly trend, one SPY listed
// option round-trip per NYSE session (NYSE-grid requirement). Daily P&L lock,
// hard flatten before the deadline. Every race order tagged mf1.<commit8>.<n>.
import { readFileSync, writeFileSync, existsSync } from 'node:fs';

const API = (process.env.PREDICTED_API_URL || 'https://api.predicted.gg').replace(/\/+$/, '');
const KEY = process.env.CT_API_KEY;
const COMMIT8 = (process.env.RACE_COMMIT8 || '').toLowerCase();
const STATE_PATH = process.env.BOT_STATE || './bot-state.json';
const DEADLINE = Date.parse('2027-01-04T21:30:00Z');
const FLATTEN_AT = Date.parse('2027-01-04T20:30:00Z');
if (!KEY) throw new Error('CT_API_KEY required');
if (!/^[0-9a-f]{8}$/.test(COMMIT8)) throw new Error('RACE_COMMIT8 must be 8 hex chars');

let state = { counter: 0, legs: [], day: null, dayStartEquity: null, haltedDay: null, peakEquity: 0, condorDone: {}, spyDay: null };
if (existsSync(STATE_PATH)) { try { state = { ...state, ...JSON.parse(readFileSync(STATE_PATH, 'utf8')) }; } catch {} }
const save = () => writeFileSync(STATE_PATH, JSON.stringify(state, null, 1));
const log = (...a) => console.log(new Date().toISOString(), ...a);

async function api(path, init = {}) {
  const res = await fetch(API + path, { ...init, signal: AbortSignal.timeout(30000),
    headers: { accept: 'application/json', 'content-type': 'application/json', authorization: `Bearer ${KEY}` } });
  const text = await res.text();
  if (!res.ok) throw new Error(`HTTP ${res.status} ${path}: ${text.slice(0, 300)}`);
  return JSON.parse(text);
}
async function pub(url) {
  const res = await fetch(url, { signal: AbortSignal.timeout(20000), headers: { accept: 'application/json', 'user-agent': 'Mozilla/5.0' } });
  if (!res.ok) throw new Error(`HTTP ${res.status} ${url}`);
  return res.json();
}
async function order(symbol, side, qty) {
  state.counter += 1; save();
  const body = { client_order_id: `mf1.${COMMIT8}.${state.counter}`, symbol, asset_class: 'option',
    side, type: 'market', qty: String(qty), time_in_force: 'day' };
  const accepted = await api('/v1/orders', { method: 'POST', body: JSON.stringify(body) });
  log('order', body.client_order_id, side, qty, symbol, accepted.order?.status || 'accepted');
  return accepted;
}
const deribitTicker = async (sym) => (await pub(`https://www.deribit.com/api/v2/public/ticker?instrument_name=${encodeURIComponent(sym)}`)).result;
const indexPrice = async (name) => (await pub(`https://www.deribit.com/api/v2/public/get_index_price?index_name=${name}`)).result.index_price;

// Next Friday at least 9 days out (theta without expiry-week gamma), as Deribit date code.
function expiryCode(now = new Date()) {
  const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  while (d.getUTCDay() !== 5 || (d - now) < 9 * 864e5) d.setUTCDate(d.getUTCDate() + 1);
  const months = ['JAN','FEB','MAR','APR','MAY','JUN','JUL','AUG','SEP','OCT','NOV','DEC'];
  return `${d.getUTCDate()}${months[d.getUTCMonth()]}${String(d.getUTCFullYear()).slice(2)}`;
}
function nyseOpen(now = new Date()) {
  const day = now.getUTCDay(); if (day === 0 || day === 6) return false;
  const mins = now.getUTCHours() * 60 + now.getUTCMinutes();
  return mins >= 14 * 60 + 30 && mins < 21 * 60; // 9:30-16:00 EST
}
const etDate = (now = new Date()) => new Date(now.getTime() - 5 * 36e5).toISOString().slice(0, 10);

async function trend(pair) {
  const j = await pub(`https://api.kraken.com/0/public/OHLC?pair=${pair}&interval=60`);
  const k = Object.keys(j.result).find((x) => x !== 'last');
  const closes = j.result[k].map((r) => Number(r[4]));
  const ema = (n) => { const a = 2 / (n + 1); let v = closes[0]; for (const c of closes) v = a * c + (1 - a) * v; return v; };
  const last = closes[closes.length - 1], dayAgo = closes[closes.length - 25];
  if (ema(12) > ema(48) && last > dayAgo) return 1;
  if (ema(12) < ema(48) && last < dayAgo) return -1;
  return 0;
}

// One iron condor: buy wings first, then sell body. Max loss budgeted as % of equity.
async function openCondor(cfg, equity) {
  const spot = await indexPrice(cfg.index);
  const exp = expiryCode();
  const atm = Math.round(spot / cfg.step) * cfg.step;
  const legs = [
    { sym: `${cfg.prefix}-${exp}-${atm - cfg.width}-P`, side: 'buy' },
    { sym: `${cfg.prefix}-${exp}-${atm + cfg.width}-C`, side: 'buy' },
    { sym: `${cfg.prefix}-${exp}-${atm - cfg.body}-P`, side: 'sell' },
    { sym: `${cfg.prefix}-${exp}-${atm + cfg.body}-C`, side: 'sell' },
  ];
  let credit = 0;
  for (const leg of legs) {
    const t = await deribitTicker(leg.sym);
    const bid = Number(t.best_bid_price), ask = Number(t.best_ask_price), mid = (bid + ask) / 2;
    if (!(bid > 0 && ask > bid) || (ask - bid) > 0.06 * mid) { log('condor skip wide', leg.sym, bid, ask); return false; }
    leg.bid = bid; leg.ask = ask;
    credit += leg.side === 'sell' ? bid : -ask;
  }
  const maxLossPerCoin = cfg.width - cfg.body - credit;
  if (!(credit > 0.18 * (cfg.width - cfg.body)) || maxLossPerCoin <= 0) { log('condor skip thin credit', cfg.prefix, credit); return false; }
  let qty = Math.floor((equity * cfg.riskFrac / maxLossPerCoin) / cfg.qtyStep) * cfg.qtyStep;
  qty = Math.round(qty * 100) / 100;
  if (qty < cfg.minQty) { log('condor skip small', cfg.prefix, qty); return false; }
  for (const leg of legs) {
    await order(leg.sym, leg.side, qty.toFixed(cfg.decimals));
    state.legs.push({ sym: leg.sym, qty: leg.side === 'buy' ? qty : -qty, kind: 'condor', opened: etDate() });
    save();
  }
  log('condor open', cfg.prefix, 'exp', exp, 'qty', qty, 'credit/coin', credit.toFixed(1), 'maxLoss', (maxLossPerCoin * qty).toFixed(0));
  return true;
}

// Directional debit spread, flattened same session.
async function openDebit(cfg, equity, dir) {
  const spot = await indexPrice(cfg.index);
  const exp = expiryCode();
  const atm = Math.round(spot / cfg.step) * cfg.step;
  const type = dir > 0 ? 'C' : 'P';
  const longSym = `${cfg.prefix}-${exp}-${atm}-${type}`;
  const shortSym = `${cfg.prefix}-${exp}-${atm + dir * cfg.body}-${type}`;
  const lt = await deribitTicker(longSym), st = await deribitTicker(shortSym);
  const debit = Number(lt.best_ask_price) - Number(st.best_bid_price);
  if (!(debit > 0) || debit > 0.5 * cfg.body) { log('debit skip', longSym, debit); return false; }
  let qty = Math.floor((equity * 0.01 / debit) / cfg.qtyStep) * cfg.qtyStep;
  qty = Math.round(qty * 100) / 100;
  if (qty < cfg.minQty) return false;
  await order(longSym, 'buy', qty.toFixed(cfg.decimals));
  state.legs.push({ sym: longSym, qty, kind: 'debit', opened: etDate() }); save();
  await order(shortSym, 'sell', qty.toFixed(cfg.decimals));
  state.legs.push({ sym: shortSym, qty: -qty, kind: 'debit', opened: etDate() }); save();
  log('debit open', cfg.prefix, dir, 'qty', qty, 'debit/coin', debit.toFixed(1));
  return true;
}

async function flatten(kind = null) {
  const keep = [];
  for (const leg of state.legs) {
    if (kind && leg.kind !== kind) { keep.push(leg); continue; }
    try {
      await order(leg.sym, leg.qty > 0 ? 'sell' : 'buy', Math.abs(leg.qty).toFixed(leg.sym.startsWith('ETH') ? 1 : leg.sym.includes('_USDC') ? 2 : 0));
    } catch (e) { log('flatten failed', leg.sym, e.message); keep.push(leg); }
  }
  state.legs = keep; save();
}

async function spyRoundTrip(equity) {
  const j = await pub('https://query1.finance.yahoo.com/v8/finance/chart/SPY?range=5d&interval=1d');
  const px = j.chart.result[0].meta.regularMarketPrice;
  const strike = Math.round(px / 5) * 5;
  const sym = `SPY270115C${String(strike * 1000).padStart(8, '0')}`;
  await order(sym, 'buy', '1');
  state.legs.push({ sym, qty: 1, kind: 'spy', opened: etDate() }); save();
  log('spy long', sym, 'ref', px);
}

const CFG = [
  { prefix: 'BTC_USDC', index: 'btc_usdc', step: 1000, body: 2000, width: 4000, riskFrac: 0.04, qtyStep: 0.01, minQty: 0.01, decimals: 2, pair: 'XBTUSD' },
  { prefix: 'ETH_USDC', index: 'eth_usdc', step: 50, body: 100, width: 200, riskFrac: 0.02, qtyStep: 0.1, minQty: 0.1, decimals: 1, pair: 'ETHUSD' },
];

async function tick() {
  const now = new Date();
  if (now.getTime() > DEADLINE) { log('past deadline, idle'); return; }
  const account = await api('/v1/account');
  const equity = Number(account.equity);
  const today = etDate(now);
  if (state.day !== today) { state.day = today; state.dayStartEquity = equity; state.spyDay = state.spyDay === today ? today : state.spyDay; save(); }
  state.peakEquity = Math.max(state.peakEquity || 0, equity); save();
  const dayPnlFrac = state.dayStartEquity ? equity / state.dayStartEquity - 1 : 0;
  log('tick equity', equity.toFixed(2), 'dayPnl%', (dayPnlFrac * 100).toFixed(3), 'legs', state.legs.length, 'nyseOpen', nyseOpen(now));

  if (now.getTime() >= FLATTEN_AT) { await flatten(); return; }
  if (equity < 0.94 * state.peakEquity && state.legs.length) { log('peak drawdown halt, flatten'); await flatten(); state.haltedDay = 'race'; save(); return; }
  if (state.haltedDay === today || state.haltedDay === 'race') return;
  if (dayPnlFrac >= 0.022 || dayPnlFrac <= -0.018) {
    log('daily lock', dayPnlFrac); await flatten('debit'); await flatten('spy');
    state.haltedDay = today; save(); return;
  }
  const minsUtc = now.getUTCHours() * 60 + now.getUTCMinutes();
  if (nyseOpen(now) && minsUtc >= 20 * 60 + 40) { await flatten('debit'); await flatten('spy'); return; }
  if (!nyseOpen(now)) return;

  for (const cfg of CFG) {
    if (!state.condorDone[cfg.prefix]) {
      try { if (await openCondor(cfg, equity)) { state.condorDone[cfg.prefix] = today; save(); } }
      catch (e) { log('condor error', cfg.prefix, e.message); }
    }
  }
  if (state.spyDay !== today) {
    try { await spyRoundTrip(equity); state.spyDay = today; save(); }
    catch (e) { log('spy error', e.message); }
  }
  const debitToday = state.legs.some((l) => l.kind === 'debit' && l.opened === today);
  if (!debitToday && minsUtc < 19 * 60) {
    for (const cfg of CFG) {
      try { const dir = await trend(cfg.pair); if (dir !== 0) await openDebit(cfg, equity, dir); }
      catch (e) { log('debit error', cfg.prefix, e.message); }
    }
  }
}

log('theta-ledger-options starting, commit8', COMMIT8);
while (true) {
  try { await tick(); } catch (e) { log('tick error', e.message); }
  if (process.env.ONCE === '1') break;
  await new Promise((r) => setTimeout(r, 120000));
}
