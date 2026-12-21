"""Yes order books rebuilt from snapshots and price changes (same rules as reconstruct.mjs).

A book starts at its first snapshot, each change replaces the size at one price (size 0 removes the level),
and all books are discarded on reconnect. A change whose sequence number goes backwards in the same epoch is
ignored, as is a snapshot older than the current book. reconstruct.mjs also flags data-quality issues;
run it to check a capture, this module only rebuilds the books.
"""
from __future__ import annotations


class Book:
    __slots__ = ('bids', 'asks', 'epoch', 'seq', 'best_bid', 'best_ask', 'mid')

    def __init__(self, bids: dict[float, float], asks: dict[float, float], epoch, seq):
        self.bids = bids  # price -> size
        self.asks = asks
        self.epoch = epoch
        self.seq = seq
        self.refresh()

    def refresh(self) -> None:
        self.best_bid = max(self.bids) if self.bids else None
        self.best_ask = min(self.asks) if self.asks else None
        both = self.best_bid is not None and self.best_ask is not None
        self.mid = round((self.best_bid + self.best_ask) / 2, 12) if both else None

    def level_size(self, side: str, price: float) -> float:
        """Displayed size at a price on our side of the book (BUY: bids, SELL: asks)."""
        return (self.bids if side == 'BUY' else self.asks).get(price, 0.0)


class Books:
    def __init__(self):
        self.books: dict[str, Book] = {}

    def reset(self) -> None:
        self.books.clear()

    def snapshot(self, asset_id: str, epoch, seq, bids, asks) -> Book | None:
        previous = self.books.get(asset_id)
        if (previous is not None and previous.seq is not None and seq is not None and previous.epoch == epoch
                and seq < previous.seq):
            return None  # stale snapshot
        book = Book({p: s for p, s in bids if s > 0}, {p: s for p, s in asks if s > 0}, epoch, seq)
        self.books[asset_id] = book
        return book

    def apply(self, changes) -> list[tuple[str, Book]]:
        """Apply one price_change event; returns (asset_id, book) for each asset that changed, in event order."""
        groups: dict[str, list] = {}
        for change in changes:
            groups.setdefault(change[0], []).append(change)
        updated = []
        for asset_id, group in groups.items():
            book = self.books.get(asset_id)
            if book is None:
                continue  # no snapshot yet on this connection
            prior_in_event = None
            applied = False
            for _, side, price, size, epoch, seq in group:
                sequenced = seq is not None and book.seq is not None
                if sequenced and epoch == book.epoch and (
                        seq < book.seq or (seq == book.seq and prior_in_event != seq)):
                    continue  # sequence regression
                levels = book.bids if side == 'BUY' else book.asks
                if size == 0:
                    levels.pop(price, None)
                else:
                    levels[price] = size
                book.epoch, book.seq = epoch, seq
                prior_in_event = seq
                applied = True
            if applied:
                book.refresh()
                updated.append((asset_id, book))
        return updated
