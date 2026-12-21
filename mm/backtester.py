"""Event-driven market-making backtester (Python port of backtest.mjs; both give the same fills).

Replays a capture in order, rebuilds the Yes books, and simulates our own resting limit orders against the
recorded book updates and trades. Our orders are virtual: they are not in the recorded book, so they cannot
change what other traders did.

Fill model: an order is filled at its own limit price when
  - queue:   a trade prints at our price; it first consumes the displayed size that was ahead of us when we
             joined, and any excess fills us;
  - through: a trade prints at a worse price than ours; it would have hit us first;
  - cross:   the book shows an opposite order at or through our price; on the exchange it would have
             matched us.
Cancellations are assumed to come from behind us: our queue estimate only shrinks when the whole level
drops below it (pessimistic). Placements and cancels take effect latency_ms after the decision; an order is
fillable until its cancel arrives, and one that would cross the spread on arrival is rejected (post-only).
After a reconnect our orders are dropped and no fills are assumed during the gap.
"""
from __future__ import annotations

import math
from bisect import bisect_right
from dataclasses import dataclass, field

import numpy as np
import pandas as pd

from .book import Book, Books
from .data import Asset, Capture
from .strategies import Context, Strategy, quote_at_touch

EPS = 1e-9
# Delay between deciding and the exchange applying a placement or cancel. With zero latency a strategy can
# re-quote inside a single burst of trades and be filled again and again, which no real trader can do.
DEFAULT_LATENCY_MS = 250
MARKOUT_HORIZONS_S = (1, 10, 60, 300)


def _round6(value: float) -> float:
    return math.floor(value * 1e6 + 0.5) / 1e6


def _copy_book(book: Book) -> Book:
    """Frozen copy: the backtester must see the book as it was when an earlier decision became effective."""
    copy = Book.__new__(Book)
    copy.bids, copy.asks = dict(book.bids), dict(book.asks)
    copy.epoch, copy.seq = book.epoch, book.seq
    copy.best_bid, copy.best_ask, copy.mid = book.best_bid, book.best_ask, book.mid
    return copy


class Order:
    __slots__ = ('id', 'side', 'price', 'size', 'remaining', 'active', 'active_at', 'cancel_at', 'queue_ahead',
                 'activated_at', 'rejected')

    def __init__(self, order_id, side, price, size, active_at):
        self.id, self.side, self.price, self.size, self.remaining = order_id, side, price, size, size
        self.active, self.active_at, self.cancel_at = False, active_at, None
        self.queue_ahead, self.activated_at, self.rejected = None, None, False


class MarketState:
    def __init__(self, asset: Asset):
        self.asset = asset
        self.kickoff_ms = asset.kickoff_ms
        self.book: Book | None = None
        self.mid = None
        self.mid_t: list[float] = []
        self.mid_v: list[float] = []
        self.orders: list[Order] = []
        self.inventory = 0.0
        self.cash = 0.0
        self.fills: list[dict] = []
        self.max_abs_inventory = 0.0
        self.quoted_seconds = {'BUY': 0.0, 'SELL': 0.0}
        self.last_t = None
        self.post_only_rejects = 0


class Backtester:
    def __init__(self, strategy: Strategy, latency_ms: float, assets: dict[str, Asset]):
        self.strategy = strategy
        self.latency = latency_ms / 1000
        self.assets = assets
        self.markets: dict[str, MarketState] = {}
        self.next_id = 1
        self.tops = {'asset_id': [], 't': [], 'wall_ms': [], 'best_bid': [], 'best_ask': [], 'mid': []}

    def market(self, asset_id: str) -> MarketState:
        m = self.markets.get(asset_id)
        if m is None:
            m = self.markets[asset_id] = MarketState(self.assets[asset_id])
        return m

    def disconnect(self) -> None:
        for m in self.markets.values():
            m.orders = []
            m.book = None

    def advance(self, m: MarketState, t: float) -> None:
        if m.last_t is not None:
            for o in m.orders:
                if o.active:
                    m.quoted_seconds[o.side] += t - m.last_t
        m.last_t = t
        self.due(m, t)

    def due(self, m: MarketState, t: float) -> None:
        m.orders = [o for o in m.orders if o.cancel_at is None or t < o.cancel_at]
        for o in m.orders:
            if o.active or t < o.active_at:
                continue
            book = m.book
            if book is None:
                crosses = True
            elif o.side == 'BUY':
                crosses = book.best_ask is not None and o.price >= book.best_ask - EPS
            else:
                crosses = book.best_bid is not None and o.price <= book.best_bid + EPS
            if crosses:  # post-only: rejected instead of taking liquidity
                o.rejected = True
                m.post_only_rejects += 1 if book is not None else 0
                continue
            o.active = True
            o.activated_at = t
            o.queue_ahead = book.level_size(o.side, o.price)  # we join the back of the queue
        m.orders = [o for o in m.orders if not o.rejected]

    def fill(self, m: MarketState, o: Order, quantity: float, reason: str, t: float, wall_ms: int) -> bool:
        size = _round6(min(quantity, o.remaining))
        if size <= EPS:
            return False
        o.remaining -= size
        sign = 1 if o.side == 'BUY' else -1
        m.inventory = _round6(m.inventory + sign * size)
        m.cash -= sign * size * o.price
        m.max_abs_inventory = max(m.max_abs_inventory, abs(m.inventory))
        m.fills.append({'t': t, 'wall_ms': wall_ms, 'side': o.side, 'price': o.price, 'size': size,
                        'reason': reason, 'mid': m.mid, 'queue_wait_s': t - o.activated_at,
                        'inventory_after': m.inventory, 'cash_after': m.cash})
        if o.remaining <= EPS:
            m.orders = [x for x in m.orders if x is not o]
        return True

    def on_book(self, asset_id: str, book: Book, t: float, wall_ms: int) -> None:
        m = self.market(asset_id)
        self.advance(m, t)
        m.book = _copy_book(book)
        m.mid = book.mid
        tops = self.tops
        tops['asset_id'].append(asset_id); tops['t'].append(t); tops['wall_ms'].append(wall_ms)
        tops['best_bid'].append(book.best_bid); tops['best_ask'].append(book.best_ask); tops['mid'].append(book.mid)
        if book.mid is not None:
            m.mid_t.append(t)
            m.mid_v.append(book.mid)
        for o in [x for x in m.orders if x.active]:
            # Cross: an opposite order is now displayed at or through our price.
            if o.side == 'BUY':
                crossing = sum(s for p, s in book.asks.items() if p <= o.price + EPS)
            else:
                crossing = sum(s for p, s in book.bids.items() if p >= o.price - EPS)
            if crossing > 0 and self.fill(m, o, crossing, 'cross', t, wall_ms):
                continue
            # Cancellations come from behind us: only a level smaller than our queue estimate moves us forward.
            o.queue_ahead = min(o.queue_ahead, book.level_size(o.side, o.price))
        self.requote(m, t, wall_ms)

    def on_trade(self, asset_id: str, side: str, price: float, size: float, t: float, wall_ms: int) -> None:
        """side is the taker's side on the Yes book: a taker SELL hits our bids, a taker BUY lifts our asks."""
        m = self.market(asset_id)
        self.advance(m, t)
        resting = 'BUY' if side == 'SELL' else 'SELL'
        filled = False
        for o in [x for x in m.orders if x.active and x.side == resting]:
            better = price < o.price - EPS if o.side == 'BUY' else price > o.price + EPS
            if better:  # trade-through: the taker would have hit our better price first
                filled = self.fill(m, o, size, 'through', t, wall_ms) or filled
            elif abs(price - o.price) < EPS:  # at our price: the queue ahead goes first
                ahead = o.queue_ahead
                o.queue_ahead = max(0.0, ahead - size)
                if size > ahead:
                    filled = self.fill(m, o, size - ahead, 'queue', t, wall_ms) or filled
        if filled:
            self.requote(m, t, wall_ms)

    def requote(self, m: MarketState, t: float, wall_ms: int) -> None:
        bid, ask = self.strategy(Context(m.book, m.inventory, wall_ms, m.kickoff_ms, m.asset))
        for side, wanted in (('BUY', bid), ('SELL', ask)):
            kept = None
            for o in [x for x in m.orders if x.side == side and x.cancel_at is None]:
                if kept is None and wanted is not None and abs(o.price - wanted.price) < EPS:
                    kept = o  # same price: keep the order and its queue position
                else:
                    o.cancel_at = t + self.latency  # live, and fillable, until the cancel arrives
            if wanted is not None and kept is None:
                m.orders.append(Order(self.next_id, side, wanted.price, wanted.size, t + self.latency))
                self.next_id += 1
        self.due(m, t)


@dataclass
class BacktestResult:
    capture: Capture
    params: dict
    fills: pd.DataFrame     # one row per fill
    markets: pd.DataFrame   # one row per market (Yes book)
    tops: pd.DataFrame      # best bid / ask / mid after every Yes book update
    _markets_state: dict = field(repr=False, default_factory=dict)

    def summary(self) -> pd.Series:
        f = self.fills
        markout = {}
        for h in MARKOUT_HORIZONS_S:
            valid = f[f[f'markout_{h}s'].notna()]
            shares = valid['size'].sum()
            markout[f'markout_{h}s'] = (valid[f'markout_{h}s'] * valid['size']).sum() / shares if shares else np.nan
        reasons = f['reason'].value_counts()
        return pd.Series({
            'fills': len(f), 'shares_traded': f['size'].sum(), 'markets_with_fills': int((self.markets['fills'] > 0).sum()),
            'pnl': self.markets['pnl'].sum(), 'spread_pnl': self.markets['spread_pnl'].sum(),
            'inventory_pnl': self.markets['inventory_pnl'].sum(),
            **markout,
            'queue_fills': int(reasons.get('queue', 0)), 'cross_fills': int(reasons.get('cross', 0)),
            'through_fills': int(reasons.get('through', 0)),
            'final_abs_inventory': self.markets['final_inventory'].abs().sum(),
        }, name=self.params.get('label', 'result'))

    def _grid(self, step_s: float) -> np.ndarray:
        return np.arange(0.0, self.capture.duration_s + step_s, step_s)

    def equity_by_market(self, step_s: float = 10.0) -> pd.DataFrame:
        """PnL (cash + position marked at the mid) of each market with fills, sampled every step_s seconds."""
        grid = self._grid(step_s)
        columns = {}
        for asset_id, m in self._markets_state.items():
            if not m.fills:
                continue
            mid_idx = np.searchsorted(np.asarray(m.mid_t), grid, side='right') - 1
            mids = np.where(mid_idx >= 0, np.asarray(m.mid_v)[np.maximum(mid_idx, 0)], np.nan)
            fill_t = np.array([x['t'] for x in m.fills])
            idx = np.searchsorted(fill_t, grid, side='right') - 1
            cash = np.where(idx >= 0, np.array([x['cash_after'] for x in m.fills])[np.maximum(idx, 0)], 0.0)
            inv = np.where(idx >= 0, np.array([x['inventory_after'] for x in m.fills])[np.maximum(idx, 0)], 0.0)
            columns[m.asset.label + ('' if m.asset.match_slug.endswith(self._day) else f' ({m.asset.start_time[5:10]})')] = \
                cash + inv * np.nan_to_num(mids)
        return pd.DataFrame(columns, index=self._time_index(grid))

    @property
    def _day(self) -> str:
        return pd.to_datetime(self.capture.start_ms, unit='ms', utc=True).strftime('%Y-%m-%d')

    def _time_index(self, grid: np.ndarray) -> pd.DatetimeIndex:
        return pd.DatetimeIndex(pd.to_datetime(self.capture.start_ms + grid * 1000, unit='ms', utc=True), name='time')

    def equity(self, step_s: float = 10.0) -> pd.DataFrame:
        """Total PnL over time, split into spread PnL (edge earned at each fill against the mid) and inventory
        PnL (everything else: the mark-to-mid change of the positions held)."""
        grid = self._grid(step_s)
        total = self.equity_by_market(step_s).sum(axis=1).to_numpy() if len(self.fills) else np.zeros(len(grid))
        f = self.fills.sort_values('t')
        edge = (np.where(f['side'] == 'BUY', 1, -1) * (f['mid'] - f['price']) * f['size']).fillna(0).cumsum().to_numpy()
        idx = np.searchsorted(f['t'].to_numpy(), grid, side='right') - 1
        spread = np.where(idx >= 0, edge[np.maximum(idx, 0)] if len(edge) else 0.0, 0.0)
        return pd.DataFrame({'pnl': total, 'spread_pnl': spread, 'inventory_pnl': total - spread},
                            index=self._time_index(grid))

    def markout_curve(self, horizons_s=(0.1, 0.5, 1, 2, 5, 10, 30, 60, 120, 300, 600), by: str | None = 'reason') -> pd.DataFrame:
        """Average markout per share (mid h seconds after the fill vs fill price, positive = in our favour),
        weighted by fill size, for each horizon; optionally split by a fills column such as 'reason'."""
        rows = []
        for asset_id, m in self._markets_state.items():
            mid_t = np.asarray(m.mid_t)
            for x in m.fills:
                sign = 1 if x['side'] == 'BUY' else -1
                for h in horizons_s:
                    if x['t'] + h > self.capture.duration_s:
                        continue
                    i = np.searchsorted(mid_t, x['t'] + h, side='right') - 1
                    rows.append({'horizon_s': h, 'reason': x['reason'], 'side': x['side'], 'size': x['size'],
                                 'markout': sign * (m.mid_v[i] - x['price'])})
        df = pd.DataFrame(rows)
        if df.empty:
            return df
        keys = ['horizon_s'] + ([by] if by else [])
        weighted = df.assign(w=df['markout'] * df['size']).groupby(keys)[['w', 'size']].sum()
        return (weighted['w'] / weighted['size']).rename('markout_per_share').unstack(by) if by else \
            (weighted['w'] / weighted['size']).rename('markout_per_share').to_frame()


def _results(bt: Backtester, capture: Capture, params: dict) -> BacktestResult:
    end_t = capture.duration_s
    fill_rows, market_rows = [], []
    for asset_id, m in bt.markets.items():
        mark = m.mid_v[-1] if m.mid_v else None
        spread_pnl = 0.0
        markout = {h: [0.0, 0.0] for h in MARKOUT_HORIZONS_S}
        for x in m.fills:
            sign = 1 if x['side'] == 'BUY' else -1
            if x['mid'] is not None:
                spread_pnl += sign * (x['mid'] - x['price']) * x['size']
            row = {'asset_id': asset_id, 'market': m.asset.label, 'match': m.asset.match,
                   'kickoff': m.asset.start_time, **x}
            for h in MARKOUT_HORIZONS_S:
                later = None
                if x['t'] + h <= end_t:
                    i = bisect_right(m.mid_t, x['t'] + h) - 1
                    later = m.mid_v[i] if i >= 0 else None
                row[f'markout_{h}s'] = None if later is None else sign * (later - x['price'])
                if later is not None:
                    markout[h][0] += sign * (later - x['price']) * x['size']
                    markout[h][1] += x['size']
            fill_rows.append(row)
        pnl = m.cash + (mark or 0.0) * m.inventory
        reasons = {r: sum(1 for x in m.fills if x['reason'] == r) for r in ('queue', 'cross', 'through')}
        market_rows.append({
            'asset_id': asset_id, 'market': m.asset.label, 'match': m.asset.match, 'kickoff': m.asset.start_time,
            'fills': len(m.fills), 'bought': sum(x['size'] for x in m.fills if x['side'] == 'BUY'),
            'sold': sum(x['size'] for x in m.fills if x['side'] == 'SELL'),
            **{f'{r}_fills': n for r, n in reasons.items()},
            'final_inventory': m.inventory, 'max_abs_inventory': m.max_abs_inventory, 'final_mid': mark,
            'cash': m.cash, 'pnl': pnl, 'spread_pnl': spread_pnl, 'inventory_pnl': pnl - spread_pnl,
            **{f'markout_{h}s': (v[0] / v[1] if v[1] else None) for h, v in markout.items()},
            'quoted_bid_s': m.quoted_seconds['BUY'], 'quoted_ask_s': m.quoted_seconds['SELL'],
            'post_only_rejects': m.post_only_rejects,
        })
    fill_columns = ['asset_id', 'market', 'match', 'kickoff', 't', 'wall_ms', 'side', 'price', 'size', 'reason', 'mid',
                    'queue_wait_s', 'inventory_after', 'cash_after'] + [f'markout_{h}s' for h in MARKOUT_HORIZONS_S]
    fills = pd.DataFrame(fill_rows, columns=fill_columns)
    fills.insert(5, 'time', pd.to_datetime(fills['wall_ms'], unit='ms', utc=True))
    fills = fills.drop(columns='wall_ms').sort_values(['t', 'asset_id'], kind='stable').reset_index(drop=True)
    markets = pd.DataFrame(market_rows).sort_values('fills', ascending=False, kind='stable').reset_index(drop=True)
    tops = pd.DataFrame(bt.tops)
    tops.insert(2, 'time', pd.to_datetime(tops['wall_ms'], unit='ms', utc=True))
    tops = tops.drop(columns='wall_ms')
    return BacktestResult(capture, params, fills, markets, tops, dict(bt.markets))


def run_backtest(capture: Capture, strategy: Strategy | None = None, latency_ms: float = DEFAULT_LATENCY_MS,
                 label: str | None = None) -> BacktestResult:
    """Replay a capture (from load_events) with a strategy; defaults to quote_at_touch() at 250 ms latency."""
    strategy = strategy or quote_at_touch()
    bt = Backtester(strategy, latency_ms, capture.yes_assets)
    books = Books()
    for event in capture.events:
        kind = event[0]
        if kind == 'changes':
            _, t, wall_ms, _, changes = event
            for asset_id, book in books.apply(changes):
                bt.on_book(asset_id, book, t, wall_ms)
        elif kind == 'trade':
            _, t, wall_ms, asset_id, side, price, size = event[:7]
            bt.on_trade(asset_id, side, price, size, t, wall_ms)
        elif kind == 'book':
            _, t, wall_ms, asset_id, epoch, seq, bids, asks = event
            book = books.snapshot(asset_id, epoch, seq, bids, asks)
            if book is not None:
                bt.on_book(asset_id, book, t, wall_ms)
        elif kind == 'connection':
            books.reset()  # a reconnect is a gap: drop books and our orders, wait for fresh snapshots
            bt.disconnect()
    return _results(bt, capture, {'latency_ms': latency_ms, 'label': label or 'result'})
