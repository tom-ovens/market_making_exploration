"""Quoting strategies.

A strategy is a function called after every book update or fill of one market (its Yes book):

    strategy(ctx) -> (bid, ask)

ctx is a Context: ctx.book (best_bid, best_ask, mid, bids and asks as {price: size}), ctx.inventory (Yes
shares held; negative = short Yes, which on Polymarket means holding No), ctx.wall_ms (UTC time of the
event), ctx.kickoff_ms and ctx.asset. bid and ask are Quote(price, size) or None for no order.

The backtester keeps a resting order unchanged, and so keeps its place in the queue, while the wanted price
stays the same. Any other price cancels it and places a new order at the back of the queue.
"""
from __future__ import annotations

from dataclasses import dataclass
from typing import Callable, NamedTuple

from .data import Asset, px
from .book import Book

TICK = 0.01  # every price in the 2026-12-20 captures is a multiple of 0.01


class Quote(NamedTuple):
    price: float
    size: float


@dataclass
class Context:
    book: Book | None
    inventory: float
    wall_ms: int
    kickoff_ms: int
    asset: Asset


Strategy = Callable[[Context], tuple]


def quote_at_touch(offset_ticks: int = 0, size: float = 100, max_inventory: float = 500,
                   stop_before_kickoff_s: float = 0) -> Strategy:
    """Quote `size` shares at the best bid and best ask ("join the touch"), or offset_ticks ticks behind them.

    Stop adding to a side once the position would exceed max_inventory shares, and stop quoting entirely
    stop_before_kickoff_s seconds before kickoff.
    """
    def strategy(ctx: Context):
        book = ctx.book
        if book is None or book.best_bid is None or book.best_ask is None:
            return None, None
        if ctx.wall_ms >= ctx.kickoff_ms - stop_before_kickoff_s * 1000:
            return None, None
        bid_price = px(book.best_bid - offset_ticks * TICK)
        ask_price = px(book.best_ask + offset_ticks * TICK)
        bid = Quote(bid_price, size) if ctx.inventory + size <= max_inventory and bid_price >= TICK else None
        ask = Quote(ask_price, size) if size - ctx.inventory <= max_inventory and ask_price <= 1 - TICK else None
        return bid, ask
    return strategy
