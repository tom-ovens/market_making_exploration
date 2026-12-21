"""Reading a capture: market manifest, raw frames (plain or gzipped) and a compact event list.

Parsing the raw frames is the slow part of a backtest (about half a minute for the 2-hour capture), so
`load_events` does it once and returns a list of small tuples that `run_backtest` can replay many times.
Only what the backtester needs is kept: Yes book snapshots and Yes price changes (the No book is its
mirror), trades of both outcomes converted to the Yes book, and connection changes.
"""
from __future__ import annotations

import gzip
import json
import math
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
from pathlib import Path

BOOK_OUTCOME = 'Yes'
# The collector pings every 10 s and the server answers PONG, so a silence longer than this means data is
# missing (e.g. the computer went to sleep), even if the connection was not reported as closed.
SILENCE_GAP_S = 30.0
_EPOCH = datetime(1970, 1, 1, tzinfo=timezone.utc)


def px(value: float) -> float:
    """Round a price to 6 decimals, half up (same rounding as the JS backtester)."""
    return math.floor(value * 1e6 + 0.5) / 1e6


def iso_to_ms(text: str) -> int:
    """Milliseconds since the Unix epoch for an ISO-8601 UTC timestamp such as 2026-12-20T12:14:02.656Z."""
    return (datetime.fromisoformat(text.replace('Z', '+00:00')) - _EPOCH) // timedelta(milliseconds=1)


@dataclass(frozen=True)
class Asset:
    asset_id: str
    outcome: str
    condition_id: str
    market_id: str
    question: str
    match: str
    match_slug: str
    start_time: str

    @property
    def kickoff_ms(self) -> int:
        return iso_to_ms(self.start_time)

    @property
    def label(self) -> str:
        """Short market name, e.g. 'Sunderland AFC win' or 'Sunderland AFC vs. Crystal Palace FC draw'."""
        text = self.question.removeprefix('Will ')
        text = text.rsplit(' on 20', 1)[0]
        return text.replace(' end in a draw', ' draw').rstrip('?')


def load_assets(capture_dir: str | Path) -> dict[str, Asset]:
    """All assets of a capture (both outcomes), keyed by asset ID."""
    manifest = json.loads((Path(capture_dir) / 'markets.json').read_text(encoding='utf8'))
    assets: dict[str, Asset] = {}
    for match in manifest['matches']:
        for market in match['markets']:
            for asset in market['assets']:
                if asset['asset_id'] in assets:
                    raise ValueError(f"Duplicate asset {asset['asset_id']}")
                assets[asset['asset_id']] = Asset(asset['asset_id'], asset['outcome'], market['condition_id'],
                                                  market['id'], market['question'], match['title'], match['slug'],
                                                  match['start_time'])
    if not assets:
        raise ValueError('No assets in manifest')
    return assets


def iter_frames(capture_dir: str | Path):
    """Records of frames.jsonl, or of frames.jsonl.gz when the uncompressed file is absent."""
    plain = Path(capture_dir) / 'frames.jsonl'
    opener = open(plain, encoding='utf8') if plain.exists() else gzip.open(f'{plain}.gz', 'rt', encoding='utf8')
    with opener as lines:
        for line in lines:
            yield json.loads(line)


@dataclass
class Capture:
    """A parsed capture, ready to be replayed by run_backtest."""
    directory: Path
    assets: dict[str, Asset]   # every asset, both outcomes
    yes_assets: dict[str, Asset]  # Yes assets only: one per market, the books we trade
    events: list[tuple]
    duration_s: float
    start_ms: int
    gaps: list[tuple[float, float]]  # (from_t, to_t) periods with no message at all for over SILENCE_GAP_S

    def gap_times(self) -> list[tuple]:
        """Gaps as (start, end) UTC timestamps."""
        import pandas as pd
        to_time = lambda t: pd.Timestamp(self.start_ms + t * 1000, unit='ms', tz='UTC')
        return [(to_time(a), to_time(b)) for a, b in self.gaps]


# Event tuples (first element is the kind):
#   ('connection', connection)
#   ('book', t, wall_ms, yes_asset_id, epoch, seq, bids, asks)       bids/asks: list of (price, size)
#   ('changes', t, wall_ms, condition_id, changes)                   changes: list of (yes_asset_id, side, price,
#                                                                     size, epoch, seq), Yes book only
#   ('gap', from_t, to_t)                                            no message at all (not even PONG) between
#                                                                    from_t and to_t: the book state is unknown
#   ('trade', t, wall_ms, yes_asset_id, taker_side, price, size, outcome, traded_price)
#                                                                    taker_side and price on the Yes book;
#                                                                    outcome/traded_price: token actually traded
# t is seconds since the first frame (monotonic clock); wall_ms is the UTC receive time in milliseconds.

def load_events(capture_dir: str | Path) -> Capture:
    directory = Path(capture_dir)
    assets = load_assets(directory)
    yes_by_condition = {a.condition_id: a for a in assets.values() if a.outcome == BOOK_OUTCOME}
    events: list[tuple] = []
    start_ns = None
    start_ms = None
    t = 0.0
    connection = None
    gaps = []
    for frame in iter_frames(directory):
        if frame.get('kind') != 'frame':
            continue
        ns = int(frame['recv_monotonic_ns'])
        if start_ns is None:
            start_ns, start_ms = ns, iso_to_ms(frame['recv_ts'])
        previous_t, t = t, (ns - start_ns) / 1e9
        if t - previous_t > SILENCE_GAP_S:
            gaps.append((previous_t, t))
            events.append(('gap', previous_t, t))
        if frame['connection'] != connection:
            connection = frame['connection']
            events.append(('connection', connection))
        if frame['raw'] == 'PONG':
            continue
        wall_ms = iso_to_ms(frame['recv_ts'])
        parsed = json.loads(frame['raw'])
        for event in parsed if isinstance(parsed, list) else [parsed]:
            kind = event.get('event_type')
            if kind == 'book':
                asset = assets.get(event['asset_id'])
                if asset is None or asset.outcome != BOOK_OUTCOME:
                    continue
                bids = [(px(float(l['price'])), float(l['size'])) for l in event['bids']]
                asks = [(px(float(l['price'])), float(l['size'])) for l in event['asks']]
                events.append(('book', t, wall_ms, asset.asset_id, event.get('epoch'), event.get('seq'), bids, asks))
            elif kind == 'price_change':
                changes = []
                for c in event['price_changes']:
                    asset = assets.get(c['asset_id'])
                    if asset is None:
                        raise ValueError(f"Unknown asset {c['asset_id']}")
                    if asset.outcome != BOOK_OUTCOME:
                        continue
                    if c['side'] not in ('BUY', 'SELL'):
                        raise ValueError(f"Invalid side {c['side']}")
                    changes.append((asset.asset_id, c['side'], px(float(c['price'])), float(c['size']),
                                    c.get('epoch'), c.get('seq')))
                if changes:
                    events.append(('changes', t, wall_ms, event['market'], changes))
            elif kind == 'last_trade_price':
                asset = assets.get(event['asset_id'])
                if asset is None:
                    continue
                yes = yes_by_condition[asset.condition_id]
                price = float(event['price'])
                if asset.outcome == BOOK_OUTCOME:
                    side, price = event['side'], px(price)
                else:  # a No trade at p is the same trade on the Yes book at 1 - p, in the opposite direction
                    side, price = ('SELL' if event['side'] == 'BUY' else 'BUY'), px(1 - price)
                events.append(('trade', t, wall_ms, yes.asset_id, side, price, float(event['size']), asset.outcome,
                               float(event['price'])))
    return Capture(directory, assets, {a.asset_id: a for a in yes_by_condition.values()}, events, t, start_ms or 0,
                   gaps)
