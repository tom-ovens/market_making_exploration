"""Market-making exploration on captured Polymarket order books (Python side).

    from mm import load_events, run_backtest, quote_at_touch
    capture = load_events('data/epl-2026-12-20T12-14-02-650Z')   # parse once (~30 s)
    result = run_backtest(capture, quote_at_touch(size=100), latency_ms=250)
    result.summary(); result.markets; result.fills; result.equity()
"""
from .backtester import DEFAULT_LATENCY_MS, MARKOUT_HORIZONS_S, BacktestResult, run_backtest
from .data import BOOK_OUTCOME, Asset, Capture, load_assets, load_events
from .strategies import TICK, Context, Quote, quote_at_touch

__all__ = ['BOOK_OUTCOME', 'DEFAULT_LATENCY_MS', 'MARKOUT_HORIZONS_S', 'TICK', 'Asset', 'BacktestResult', 'Capture',
           'Context', 'Quote', 'load_assets', 'load_events', 'quote_at_touch', 'run_backtest']
