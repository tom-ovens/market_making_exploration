// Event-driven market-making backtester on a captured Polymarket feed.
//
// Replays frames in capture order, rebuilds the Yes books with Reconstructor, and simulates our own
// resting limit orders against the recorded book updates and trades. Our orders are virtual: they are not
// in the recorded book, so they cannot change what other traders did. See README "Backtesting" for the
// fill model and its assumptions.
//
// Usage: node backtest.mjs <capture-dir> [offset=0] [size=100] [max_inventory=500] [latency_ms=250]
//        [stop_before_kickoff_s=0] [label=name]
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { BOOK_OUTCOME, Reconstructor, frameLines, loadAssets } from './reconstruct.mjs';
import { px, quoteAtTouch } from './strategies.mjs';

const EPS = 1e-9;
// Default delay between deciding and the exchange applying a placement or cancel. Zero latency lets a
// strategy re-quote inside a single burst of trades, which no real trader can do.
export const DEFAULT_LATENCY_MS = 250;
export const MARKOUT_HORIZONS_S = [1, 10, 60, 300];

const levelSize = (levels, price) => {
  for (const level of levels) if (px(Number(level.price)) === price) return Number(level.size);
  return 0;
};

export class Backtester {
  // assets: Map of Yes asset ID -> metadata (question, match, start_time ...)
  constructor({ strategy, latencyMs = 0, assets }) {
    this.strategy = strategy;
    this.latency = latencyMs / 1000;
    this.assets = assets;
    this.markets = new Map();
    this.nextId = 1;
  }

  market(id) {
    if (!this.markets.has(id)) {
      const meta = this.assets.get(id);
      this.markets.set(id, { meta, kickoffMs: Date.parse(meta.start_time), book: null, mid: null,
        midT: [], midV: [], orders: [], inventory: 0, cash: 0, fills: [], maxAbsInventory: 0,
        quotedSeconds: { BUY: 0, SELL: 0 }, lastT: null, postOnlyRejects: 0 });
    }
    return this.markets.get(id);
  }

  // A reconnect means a gap in the data: we cannot know what happened to our orders, so we drop them
  // (assume no fills in the gap) and wait for a fresh snapshot before quoting again.
  disconnect() {
    for (const m of this.markets.values()) { m.orders = []; m.book = null; }
  }

  // Bookkeeping at every event of a market: time spent quoting, and pending cancels/placements that are due.
  advance(m, t) {
    if (m.lastT !== null) for (const o of m.orders) if (o.active) m.quotedSeconds[o.side] += t - m.lastT;
    m.lastT = t;
    this.due(m, t);
  }

  due(m, t) {
    m.orders = m.orders.filter(o => o.cancelAt === null || t < o.cancelAt);
    for (const o of m.orders) {
      if (o.active || t < o.activeAt) continue;
      const book = m.book;
      // Post-only: an order that would cross the spread on arrival is rejected instead of taking liquidity.
      const crosses = !book || (o.side === 'BUY' ? book.best_ask != null && o.price >= book.best_ask - EPS
        : book.best_bid != null && o.price <= book.best_bid + EPS);
      if (crosses) { o.rejected = true; m.postOnlyRejects += book ? 1 : 0; continue; }
      o.active = true;
      o.activatedAt = t;
      // We join the back of the queue: everything already displayed at our price is ahead of us.
      o.queueAhead = levelSize(o.side === 'BUY' ? book.bids : book.asks, o.price);
    }
    m.orders = m.orders.filter(o => !o.rejected);
  }

  fill(m, o, quantity, reason, t, recvTs) {
    const size = Math.round(Math.min(quantity, o.remaining) * 1e6) / 1e6;
    if (size <= EPS) return false;
    o.remaining -= size;
    const sign = o.side === 'BUY' ? 1 : -1;
    m.inventory = Math.round((m.inventory + sign * size) * 1e6) / 1e6;
    m.cash -= sign * size * o.price;
    m.maxAbsInventory = Math.max(m.maxAbsInventory, Math.abs(m.inventory));
    m.fills.push({ t, recv_ts: recvTs, side: o.side, price: o.price, size, reason, mid: m.mid,
      queue_wait_s: t - o.activatedAt, inventory_after: m.inventory });
    if (o.remaining <= EPS) m.orders = m.orders.filter(x => x !== o);
    return true;
  }

  onBook(row, t, wallMs, recvTs) {
    const m = this.market(row.asset_id);
    this.advance(m, t);
    m.book = row;
    m.mid = row.midpoint;
    if (row.midpoint !== null) { m.midT.push(t); m.midV.push(row.midpoint); }
    for (const o of m.orders.filter(x => x.active)) {
      // Cross: someone now displays an opposite order at or through our price. On the real exchange it
      // would have matched our resting order, so we are filled up to the size displayed there.
      const opposite = o.side === 'BUY' ? row.asks.filter(l => Number(l.price) <= o.price + EPS)
        : row.bids.filter(l => Number(l.price) >= o.price - EPS);
      const crossing = opposite.reduce((sum, l) => sum + Number(l.size), 0);
      if (crossing > 0 && this.fill(m, o, crossing, 'cross', t, recvTs)) continue;
      // Cancellations: assume orders leave from behind us, so our queue only shrinks when the whole level
      // becomes smaller than the volume we thought was ahead of us (pessimistic).
      o.queueAhead = Math.min(o.queueAhead, levelSize(o.side === 'BUY' ? row.bids : row.asks, o.price));
    }
    this.requote(m, t, wallMs);
  }

  // trade: taker side and price expressed on the Yes book (No trades converted by the caller).
  onTrade(id, trade, t, wallMs, recvTs) {
    const m = this.market(id);
    this.advance(m, t);
    const restingSide = trade.side === 'SELL' ? 'BUY' : 'SELL'; // a taker sell hits bids, a taker buy lifts asks
    let filled = false;
    for (const o of m.orders.filter(x => x.active && x.side === restingSide)) {
      const better = o.side === 'BUY' ? trade.price < o.price - EPS : trade.price > o.price + EPS;
      if (better) {
        // Trade-through: the taker traded at a worse price than ours, so it would have hit us first.
        filled = this.fill(m, o, trade.size, 'through', t, recvTs) || filled;
      } else if (Math.abs(trade.price - o.price) < EPS) {
        // Trade at our price: it consumes the queue ahead of us first; whatever is left fills us.
        const ahead = o.queueAhead;
        o.queueAhead = Math.max(0, ahead - trade.size);
        if (trade.size > ahead) filled = this.fill(m, o, trade.size - ahead, 'queue', t, recvTs) || filled;
      }
    }
    if (filled) this.requote(m, t, wallMs);
  }

  requote(m, t, wallMs) {
    const want = this.strategy({ book: m.book, inventory: m.inventory, wallMs, kickoffMs: m.kickoffMs, meta: m.meta });
    for (const [side, wanted] of [['BUY', want.bid], ['SELL', want.ask]]) {
      let kept = null;
      for (const o of m.orders.filter(x => x.side === side && x.cancelAt === null)) {
        if (!kept && wanted && Math.abs(o.price - wanted.price) < EPS) kept = o; // same price: keep queue position
        else o.cancelAt = t + this.latency; // still live (and fillable) until the cancel reaches the exchange
      }
      if (wanted && !kept) {
        m.orders.push({ id: this.nextId++, side, price: wanted.price, size: wanted.size, remaining: wanted.size,
          active: false, activeAt: t + this.latency, cancelAt: null, queueAhead: null });
      }
    }
    this.due(m, t);
  }

  midAt(m, time) {
    let lo = 0, hi = m.midT.length - 1, found = null;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (m.midT[mid] <= time) { found = mid; lo = mid + 1; } else hi = mid - 1;
    }
    return found === null ? null : m.midV[found];
  }

  results(endT) {
    const markets = [];
    for (const [id, m] of this.markets) {
      const mark = m.midV.at(-1) ?? null;
      let spreadPnl = 0;
      const markout = Object.fromEntries(MARKOUT_HORIZONS_S.map(h => [h, { pnl: 0, shares: 0 }]));
      for (const f of m.fills) {
        const sign = f.side === 'BUY' ? 1 : -1;
        if (f.mid !== null) spreadPnl += sign * (f.mid - f.price) * f.size;
        for (const h of MARKOUT_HORIZONS_S) {
          const later = f.t + h <= endT ? this.midAt(m, f.t + h) : null;
          f[`markout_${h}s`] = later === null ? null : sign * (later - f.price);
          if (later !== null) { markout[h].pnl += sign * (later - f.price) * f.size; markout[h].shares += f.size; }
        }
      }
      const pnl = m.cash + (mark ?? 0) * m.inventory;
      markets.push({ asset_id: id, question: m.meta.question, match: m.meta.match, kickoff: m.meta.start_time,
        fills: m.fills.length, bought: m.fills.filter(f => f.side === 'BUY').reduce((s, f) => s + f.size, 0),
        sold: m.fills.filter(f => f.side === 'SELL').reduce((s, f) => s + f.size, 0),
        fills_by_reason: m.fills.reduce((c, f) => ({ ...c, [f.reason]: (c[f.reason] ?? 0) + 1 }), {}),
        final_inventory: m.inventory, max_abs_inventory: m.maxAbsInventory, final_mid: mark,
        cash: m.cash, pnl, spread_pnl: spreadPnl, inventory_pnl: pnl - spreadPnl,
        markout_per_share: Object.fromEntries(MARKOUT_HORIZONS_S.map(h => [`${h}s`,
          markout[h].shares ? markout[h].pnl / markout[h].shares : null])),
        quoted_seconds: m.quotedSeconds, post_only_rejects: m.postOnlyRejects, fill_list: m.fills });
    }
    return markets;
  }
}

export async function backtest(inputDir, params = {}) {
  const all = loadAssets(inputDir);
  const yesByCondition = new Map([...all.values()].filter(a => a.outcome === BOOK_OUTCOME).map(a => [a.condition_id, a]));
  const yesAssets = new Map([...yesByCondition.values()].map(a => [a.asset_id, a]));
  const reconstructor = new Reconstructor(all);
  const strategy = quoteAtTouch({ offsetTicks: params.offset ?? 0, size: params.size ?? 100,
    maxInventory: params.max_inventory ?? 500, stopBeforeKickoffS: params.stop_before_kickoff_s ?? 0 });
  const bt = new Backtester({ strategy, latencyMs: params.latency_ms ?? DEFAULT_LATENCY_MS, assets: yesAssets });
  let start = null, endT = 0, connection = null;
  for await (const line of frameLines(inputDir)) {
    const frame = JSON.parse(line);
    if (frame.kind !== 'frame') continue;
    const ns = BigInt(frame.recv_monotonic_ns);
    start ??= ns;
    const t = Number(ns - start) / 1e9;
    endT = t;
    if (frame.connection !== connection) {
      connection = frame.connection;
      reconstructor.changeConnection(connection);
      bt.disconnect();
    }
    if (frame.raw === 'PONG') continue;
    const wallMs = Date.parse(frame.recv_ts);
    for (const [index, event] of [].concat(JSON.parse(frame.raw)).entries()) {
      const context = { frame_seq: frame.frame_seq, event_index: index, change_index: null };
      if (event.event_type === 'book') {
        const row = reconstructor.snapshot(event, context);
        if (row) bt.onBook(row, t, wallMs, frame.recv_ts);
      } else if (event.event_type === 'price_change') {
        for (const row of reconstructor.update(event, context)) bt.onBook(row, t, wallMs, frame.recv_ts);
      } else if (event.event_type === 'last_trade_price') {
        const asset = all.get(event.asset_id);
        if (!asset) continue;
        const yes = yesByCondition.get(asset.condition_id);
        const isYes = asset.outcome === BOOK_OUTCOME;
        // A No trade is the same trade seen from the other side: No at p = Yes at 1 - p, opposite direction.
        const trade = { price: isYes ? px(Number(event.price)) : px(1 - Number(event.price)), size: Number(event.size),
          side: isYes ? event.side : (event.side === 'BUY' ? 'SELL' : 'BUY') };
        bt.onTrade(yes.asset_id, trade, t, wallMs, frame.recv_ts);
      }
    }
  }
  return { duration_s: endT, markets: bt.results(endT) };
}

const round = (value, digits = 2) => value === null ? null : Number(value.toFixed(digits));

export function summarize(result, params) {
  const ms = result.markets;
  const sum = key => ms.reduce((s, m) => s + m[key], 0);
  const fills = ms.flatMap(m => m.fill_list);
  const shares = fills.reduce((s, f) => s + f.size, 0);
  const markout = Object.fromEntries(MARKOUT_HORIZONS_S.map(h => {
    const valid = fills.filter(f => f[`markout_${h}s`] !== null);
    const n = valid.reduce((s, f) => s + f.size, 0);
    return [`${h}s`, n ? round(valid.reduce((s, f) => s + f[`markout_${h}s`] * f.size, 0) / n, 4) : null];
  }));
  return { params, duration_s: round(result.duration_s, 1), markets: ms.length, markets_with_fills: ms.filter(m => m.fills).length,
    fills: fills.length, shares_traded: round(shares), pnl: round(sum('pnl')), spread_pnl: round(sum('spread_pnl')),
    inventory_pnl: round(sum('inventory_pnl')), markout_per_share: markout,
    fills_by_reason: fills.reduce((c, f) => ({ ...c, [f.reason]: (c[f.reason] ?? 0) + 1 }), {}),
    final_abs_inventory: round(ms.reduce((s, m) => s + Math.abs(m.final_inventory), 0)) };
}

async function main() {
  const [inputDir, ...rest] = process.argv.slice(2);
  if (!inputDir) throw new Error('Usage: node backtest.mjs <capture-dir> [key=value ...]');
  const params = {};
  for (const arg of rest) {
    const [key, value] = arg.split('=');
    params[key] = key === 'label' ? value : Number(value);
    if (key !== 'label' && !Number.isFinite(params[key])) throw new Error(`Invalid ${arg}`);
  }
  const label = params.label ?? `touch-off${params.offset ?? 0}-size${params.size ?? 100}-inv${params.max_inventory ?? 500}` +
    `-lat${params.latency_ms ?? DEFAULT_LATENCY_MS}ms-stop${params.stop_before_kickoff_s ?? 0}s`;
  delete params.label;
  const result = await backtest(inputDir, params);
  const summary = summarize(result, params);
  const out = join(inputDir, 'backtests', label);
  mkdirSync(out, { recursive: true });
  const perMarket = result.markets.map(({ fill_list, ...m }) => m);
  writeFileSync(join(out, 'summary.json'), JSON.stringify({ ...summary, per_market: perMarket }, null, 2) + '\n');
  const cols = ['recv_ts', 't', 'question', 'side', 'price', 'size', 'reason', 'mid', 'queue_wait_s', 'inventory_after',
    ...MARKOUT_HORIZONS_S.map(h => `markout_${h}s`)];
  const lines = result.markets.flatMap(m => m.fill_list.map(f => cols.map(c => {
    const v = c === 'question' ? m.question : f[c];
    return v == null ? '' : /[",]/.test(String(v)) ? `"${String(v).replace(/"/g, '""')}"` : String(v);
  }).join(',')));
  writeFileSync(join(out, 'fills.csv'), [cols.join(','), ...lines].join('\n') + '\n');
  console.log(JSON.stringify(summary, null, 2));
  console.table(perMarket.filter(m => m.fills).sort((a, b) => b.fills - a.fills).map(m => ({
    market: m.question.replace(/^Will /, '').replace(/ on 20\d\d-\d\d-\d\d\?$/, ''), kickoff: m.kickoff.slice(5, 16).replace('T', ' '),
    fills: m.fills, bought: round(m.bought, 0), sold: round(m.sold, 0), inv: round(m.final_inventory, 0),
    pnl: round(m.pnl), spread: round(m.spread_pnl), inventory: round(m.inventory_pnl),
    mo10s: round(m.markout_per_share['10s'], 4), mo60s: round(m.markout_per_share['60s'], 4) })));
  console.log(`Results in ${out}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(error => { console.error(error); process.exitCode = 1; });
}
