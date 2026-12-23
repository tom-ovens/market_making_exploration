"""Reading the output of the always-on service (service.mjs): the hourly segments of one league joined into one
timeline.

Each segment is an ordinary capture, read with load_events and measured with sample_books and trades. Two
consecutive segments overlap by a few seconds (the new one connects before the old one stops), so each segment
is kept only from its first frame until the first frame of the next one: no trade is counted twice. Segments
still being written (no summary.json) are skipped.

The measures of each segment are cached next to it (live_cache_*.pkl), because parsing the raw frames is the
slow part. Delete the cache files after changing mm/liquidity.py.
"""
from __future__ import annotations

import json
import pickle
from dataclasses import dataclass
from pathlib import Path

import pandas as pd

from .data import load_events
from .liquidity import sample_books, trades

CACHE_VERSION = 1


@dataclass
class Live:
    league: str
    samples: pd.DataFrame   # sample_books rows of all segments, plus 'mid'; 't' = seconds since the first segment
    trades: pd.DataFrame    # trades rows of all segments, same 't'
    segments: pd.DataFrame  # one row per segment: start, end, reconnects, books, trades, frames
    step_s: float


def finished_segments(league_dir: str | Path) -> list[Path]:
    """Segment folders that have a summary.json, in time order (their names start with the start time)."""
    return sorted((p.parent for p in Path(league_dir).glob('*/*/summary.json')), key=lambda p: p.name)


def _measure(segment: Path, step_s: float, band: float):
    cache = segment / f'live_cache_v{CACHE_VERSION}_{step_s:g}s_{band:g}.pkl'
    if cache.exists():
        return pickle.loads(cache.read_bytes())
    capture = load_events(segment)
    result = (capture.start_ms, sample_books(capture, step_s=step_s, band=band), trades(capture),
              len(capture.yes_assets))
    cache.write_bytes(pickle.dumps(result))
    return result


def load_live(league_dir: str | Path, step_s: float = 10.0, band: float = 0.05, progress: bool = True) -> Live:
    segments = finished_segments(league_dir)
    if not segments:
        raise ValueError(f'No finished segment under {league_dir}')
    measured = []
    for i, segment in enumerate(segments):
        if progress:
            print(f'\r{Path(league_dir).name}: segment {i + 1}/{len(segments)}', end='', flush=True)
        measured.append(_measure(segment, step_s, band))
    if progress:
        print()
    starts = [pd.Timestamp(m[0], unit='ms', tz='UTC') for m in measured]
    samples, trade_rows, info = [], [], []
    for i, (segment, (start_ms, s, t, books)) in enumerate(zip(segments, measured)):
        summary = json.loads((segment / 'summary.json').read_text(encoding='utf8'))
        start = starts[i]
        end = starts[i + 1] if i + 1 < len(segments) else pd.Timestamp(summary['ended_at'])
        samples.append(s[(s['time'] >= start) & (s['time'] < end)])
        trade_rows.append(t[(t['time'] >= start) & (t['time'] < end)])
        info.append({'segment': segment.name, 'start': start, 'end': end, 'minutes': (end - start).total_seconds() / 60,
                     'books': books, 'reconnects': summary['reconnects'], 'errors': summary['errors'],
                     'frames': sum(summary['counts'].values()), 'trades': len(trade_rows[-1])})
    samples = pd.concat(samples, ignore_index=True)
    trade_rows = pd.concat(trade_rows, ignore_index=True)
    origin = starts[0]
    for df in (samples, trade_rows):
        df['t'] = (df['time'] - origin).dt.total_seconds()
    samples['mid'] = (samples['best_bid'] + samples['best_ask']) / 2
    return Live(Path(league_dir).name, samples, trade_rows, pd.DataFrame(info), step_s)
