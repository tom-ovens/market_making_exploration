"""Liquidity measures: displayed book depth sampled on a regular clock, and the traded volume.

Book rows from the feed arrive when something changes, so averaging them would over-weight busy moments.
sample_books instead reads every Yes book at fixed time steps (default every 5 s), which makes plain averages
over the samples time-weighted. Samples inside a data gap (reconnect, or no message at all for over 30 s,
e.g. while the computer slept) are NaN, and per-minute rates use only the minutes actually observed.

Definitions (all on the Yes book; the No book is its mirror):
  spread          best ask - best bid
  best_*_size     shares displayed at the best bid / best ask
  depth_band_*    displayed liquidity within `band` of the mid on both sides (default 5 cents), in shares and in
                  USD (shares x price: the cash those orders commit)
  book_usd        all displayed orders, both sides, in USD
  volume_usd      for a trade, shares x the price of the token actually traded (a No trade is valued at its No
                  price, not at the Yes-equivalent price)
"""
from __future__ import annotations

import numpy as np
import pandas as pd

from .book import Books
from .data import Capture

PHASES = ('pre-match', 'last 15 min before kickoff', 'in-play')


def sample_books(capture: Capture, step_s: float = 5.0, band: float = 0.05) -> pd.DataFrame:
    """One row per Yes book per time step. A book with no data yet (or during a reconnect gap) gives NaN."""
    grid = np.arange(0.0, capture.duration_s + 1e-9, step_s)
    asset_ids = list(capture.yes_assets)
    columns = {k: [] for k in ('t', 'asset_id', 'best_bid', 'best_ask', 'best_bid_size', 'best_ask_size',
                               'depth_band_shares', 'depth_band_usd', 'book_usd')}
    books = Books()

    def snapshot(t: float) -> None:
        for asset_id in asset_ids:
            b = books.books.get(asset_id)
            columns['t'].append(t)
            columns['asset_id'].append(asset_id)
            if b is None:
                for k in ('best_bid', 'best_ask', 'best_bid_size', 'best_ask_size', 'depth_band_shares',
                          'depth_band_usd', 'book_usd'):
                    columns[k].append(np.nan)
                continue
            mid = b.mid
            bids, asks = b.bids, b.asks
            columns['best_bid'].append(np.nan if b.best_bid is None else b.best_bid)
            columns['best_ask'].append(np.nan if b.best_ask is None else b.best_ask)
            columns['best_bid_size'].append(bids[b.best_bid] if b.best_bid is not None else 0.0)
            columns['best_ask_size'].append(asks[b.best_ask] if b.best_ask is not None else 0.0)
            if mid is None:
                columns['depth_band_shares'].append(np.nan)
                columns['depth_band_usd'].append(np.nan)
            else:
                in_band = [(p, s) for p, s in bids.items() if p >= mid - band - 1e-9] + \
                          [(p, s) for p, s in asks.items() if p <= mid + band + 1e-9]
                columns['depth_band_shares'].append(sum(s for _, s in in_band))
                columns['depth_band_usd'].append(sum(p * s for p, s in in_band))
            columns['book_usd'].append(sum(p * s for p, s in bids.items()) + sum(p * s for p, s in asks.items()))

    i = 0
    for event in capture.events:
        kind = event[0]
        if kind == 'connection':
            books.reset()
            continue
        t = event[1]  # for a gap: its start
        while i < len(grid) and grid[i] < t:  # sample the state as it was just before this event
            snapshot(grid[i])
            i += 1
        if kind == 'gap':
            books.reset()  # state unknown until fresh snapshots
        elif kind == 'book':
            _, _, _, asset_id, epoch, seq, bids, asks = event
            books.snapshot(asset_id, epoch, seq, bids, asks)
        elif kind == 'changes':
            books.apply(event[4])
    while i < len(grid):
        snapshot(grid[i])
        i += 1
    df = pd.DataFrame(columns)
    df['spread'] = df['best_ask'] - df['best_bid']
    return _annotate(df, capture)


def trades(capture: Capture) -> pd.DataFrame:
    """One row per trade reported by the feed (both outcomes), with its Yes-book view and its USD volume."""
    rows = [e for e in capture.events if e[0] == 'trade']
    df = pd.DataFrame(rows, columns=['kind', 't', 'wall_ms', 'asset_id', 'taker_side', 'yes_price', 'size',
                                     'traded_outcome', 'traded_price']).drop(columns=['kind', 'wall_ms'])
    df['volume_usd'] = df['size'] * df['traded_price']
    return _annotate(df, capture)


def _annotate(df: pd.DataFrame, capture: Capture) -> pd.DataFrame:
    """Add time, market label, kickoff and the phase of the match at that time."""
    meta = pd.DataFrame([{'asset_id': a.asset_id, 'market': a.label, 'match': a.match, 'kickoff': a.start_time}
                         for a in capture.yes_assets.values()])
    df = df.merge(meta, on='asset_id', how='left')
    df.insert(1, 'time', pd.to_datetime(capture.start_ms + df['t'] * 1000, unit='ms', utc=True))
    kickoff = pd.to_datetime(df['kickoff'], utc=True)
    df['phase'] = np.where(df['time'] >= kickoff, PHASES[2],
                           np.where(df['time'] >= kickoff - pd.Timedelta(minutes=15), PHASES[1], PHASES[0]))
    df['phase'] = pd.Categorical(df['phase'], categories=PHASES, ordered=True)
    return df


def market_table(samples: pd.DataFrame, trade_rows: pd.DataFrame) -> pd.DataFrame:
    """Per market: time-averaged book measures and traded volume over the whole capture."""
    book = samples.groupby(['market', 'kickoff'], observed=True).agg(
        avg_spread_cents=('spread', lambda s: 100 * s.mean()),
        avg_best_size=('best_bid_size', 'mean'), avg_best_ask_size=('best_ask_size', 'mean'),
        avg_depth_5c_usd=('depth_band_usd', 'mean'), avg_book_usd=('book_usd', 'mean'))
    book['avg_best_size'] = (book['avg_best_size'] + book.pop('avg_best_ask_size')) / 2
    traded = trade_rows.groupby(['market', 'kickoff'], observed=True).agg(
        trades=('size', 'size'), shares_traded=('size', 'sum'), volume_usd=('volume_usd', 'sum'))
    table = book.join(traded, how='left').fillna({'trades': 0, 'shares_traded': 0.0, 'volume_usd': 0.0})
    table['trades'] = table['trades'].astype(int)
    table['volume_share'] = table['volume_usd'] / table['volume_usd'].sum()
    table['depth_share'] = table['avg_depth_5c_usd'] / table['avg_depth_5c_usd'].sum()
    return table.sort_values('volume_usd', ascending=False)


def total_over_time(samples: pd.DataFrame, column: str = 'depth_band_usd') -> pd.Series:
    """Sum of a book measure over all markets at each sample time; NaN while no book has data."""
    return samples.groupby('time')[column].sum(min_count=1)


def phase_table(samples: pd.DataFrame, trade_rows: pd.DataFrame, step_s: float, by=('phase',)) -> pd.DataFrame:
    """Book measures and traded volume per phase, with volumes as rates per minute so that phases of
    different lengths compare. Book measures are summed over the markets selected (total displayed liquidity)
    and averaged over time; spread is averaged over markets and time."""
    keys = list(by)
    total = lambda s: s.sum(min_count=1)  # NaN (not 0) when no book has data, e.g. during a reconnect gap
    per_time = samples.groupby(keys + ['t'], observed=True).agg(
        spread=('spread', 'mean'), best_size=('best_bid_size', total), best_ask=('best_ask_size', total),
        depth_5c_usd=('depth_band_usd', total), book_usd=('book_usd', total))
    per_time['best_size'] += per_time.pop('best_ask')
    book = per_time.groupby(keys, observed=True).agg(
        minutes=('depth_5c_usd', lambda s: s.notna().sum() * step_s / 60), avg_spread_cents=('spread', lambda s: 100 * s.mean()),
        avg_best_level_shares=('best_size', 'mean'), avg_depth_5c_usd=('depth_5c_usd', 'mean'),
        avg_book_usd=('book_usd', 'mean'))
    traded = trade_rows.groupby(keys, observed=True).agg(trades=('size', 'size'), shares_traded=('size', 'sum'),
                                                         volume_usd=('volume_usd', 'sum'),
                                                         median_trade_usd=('volume_usd', 'median'))
    table = book.join(traded, how='left').fillna(0)
    # minutes = time with book data; trades during a data gap were not recorded either
    table['trades_per_min'] = table['trades'] / table['minutes']
    table['volume_usd_per_min'] = table['volume_usd'] / table['minutes']
    table['avg_trade_usd'] = table['volume_usd'] / table['trades'].where(table['trades'] > 0)
    table['turnover_per_hour'] = 60 * table['volume_usd_per_min'] / table['avg_depth_5c_usd']
    return table
