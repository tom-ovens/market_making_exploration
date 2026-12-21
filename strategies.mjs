// Quoting strategies for backtest.mjs.
//
// A strategy is a function called after every book update or fill of one market (Yes book). It receives
//   { book, inventory, wallMs, kickoffMs, meta }
// where book is the reconstructed Yes book row (best_bid, best_ask, midpoint, bids, asks), inventory is the
// current Yes position in shares (negative = short Yes, which on Polymarket means holding No), and returns
//   { bid: { price, size } | null, ask: { price, size } | null }
// The backtester keeps a resting order unchanged (and so keeps its queue position) when the wanted price is
// the same; any other change cancels it and places a new order at the back of the queue.

export const TICK = 0.01; // all prices observed in the 2026-12-20 captures are multiples of 0.01
export const px = value => Math.round(value * 1e6) / 1e6;

const NONE = { bid: null, ask: null };

// Quote a fixed size at the best bid and best ask (offsetTicks = 0, "join the touch"), or offsetTicks
// ticks behind them. Stop adding to a side once the position would exceed maxInventory shares, and stop
// quoting entirely stopBeforeKickoffS seconds before kickoff.
export function quoteAtTouch({ offsetTicks = 0, size = 100, maxInventory = 500, stopBeforeKickoffS = 0 } = {}) {
  return ({ book, inventory, wallMs, kickoffMs }) => {
    if (!book || book.best_bid == null || book.best_ask == null) return NONE;
    if (wallMs >= kickoffMs - stopBeforeKickoffS * 1000) return NONE;
    const bidPrice = px(book.best_bid - offsetTicks * TICK);
    const askPrice = px(book.best_ask + offsetTicks * TICK);
    return {
      bid: inventory + size <= maxInventory && bidPrice >= TICK ? { price: bidPrice, size } : null,
      ask: size - inventory <= maxInventory && askPrice <= 1 - TICK ? { price: askPrice, size } : null,
    };
  };
}

export const strategies = { touch: quoteAtTouch };
