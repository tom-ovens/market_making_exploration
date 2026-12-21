import test from 'node:test';
import assert from 'node:assert/strict';
import { Backtester } from '../backtest.mjs';
import { quoteAtTouch } from '../strategies.mjs';

const meta = { question: 'Q', match: 'M', start_time: '2100-01-01T00:00:00Z' };
const row = (bids, asks) => {
  const b = bids.map(([price, size]) => ({ price: String(price), size: String(size) }));
  const a = asks.map(([price, size]) => ({ price: String(price), size: String(size) }));
  const bestBid = bids.length ? bids[0][0] : null, bestAsk = asks.length ? asks[0][0] : null;
  return { asset_id: 'y', bids: b, asks: a, best_bid: bestBid, best_ask: bestAsk,
    midpoint: bestBid !== null && bestAsk !== null ? (bestBid + bestAsk) / 2 : null };
};
const setup = (latencyMs = 0, params = {}) => new Backtester({ strategy: quoteAtTouch({ size: 10, ...params }),
  latencyMs, assets: new Map([['y', meta]]) });
const orders = bt => bt.market('y').orders;

test('joins the back of the queue and fills only after the queue ahead trades', () => {
  const bt = setup();
  bt.onBook(row([[0.4, 30]], [[0.41, 50]]), 0, 0, '');
  const bid = orders(bt).find(o => o.side === 'BUY');
  assert.equal(bid.price, 0.4);
  assert.equal(bid.queueAhead, 30);
  bt.onTrade('y', { side: 'SELL', price: 0.4, size: 25 }, 1, 0, '');
  assert.equal(bt.market('y').fills.length, 0);
  bt.onTrade('y', { side: 'SELL', price: 0.4, size: 8 }, 2, 0, '');
  assert.deepEqual(bt.market('y').fills.map(f => [f.side, f.price, f.size, f.reason]), [['BUY', 0.4, 3, 'queue']]);
  assert.equal(bt.market('y').inventory, 3);
});

test('cancellations only move us forward when the level shrinks below our queue estimate', () => {
  const bt = setup();
  bt.onBook(row([[0.4, 30]], [[0.41, 50]]), 0, 0, '');
  bt.onBook(row([[0.4, 40]], [[0.41, 50]]), 1, 0, ''); // someone joins behind us
  assert.equal(orders(bt).find(o => o.side === 'BUY').queueAhead, 30);
  bt.onBook(row([[0.4, 12]], [[0.41, 50]]), 2, 0, ''); // level shrinks below 30
  assert.equal(orders(bt).find(o => o.side === 'BUY').queueAhead, 12);
});

test('fills on trade-through and on a crossing book', () => {
  const bt = setup(0, { maxInventory: 100 });
  bt.onBook(row([[0.4, 30]], [[0.41, 50]]), 0, 0, '');
  bt.onTrade('y', { side: 'SELL', price: 0.39, size: 4 }, 1, 0, '');
  assert.deepEqual(bt.market('y').fills.map(f => f.reason), ['through']);
  bt.onBook(row([[0.4, 30]], [[0.41, 50]]), 2, 0, '');
  const ask = orders(bt).find(o => o.side === 'SELL');
  bt.onBook(row([[0.42, 7], [0.4, 30]], [[0.43, 50]]), 3, 0, ''); // a bid now sits above our ask
  assert.equal(bt.market('y').fills.at(-1).reason, 'cross');
  assert.equal(bt.market('y').fills.at(-1).price, ask.price);
  assert.equal(bt.market('y').fills.at(-1).size, 7);
});

test('with latency, a stale order can still be filled before its cancel arrives', () => {
  const bt = setup(500);
  bt.onBook(row([[0.4, 30]], [[0.41, 50]]), 0, 0, '');
  assert.equal(orders(bt).some(o => o.active), false);
  bt.onBook(row([[0.4, 30]], [[0.41, 50]]), 0.6, 0, '');
  assert.equal(orders(bt).find(o => o.side === 'BUY').active, true);
  bt.onBook(row([[0.39, 30]], [[0.4, 5], [0.41, 50]]), 0.7, 0, ''); // book drops to our bid; we want to move
  assert.equal(bt.market('y').fills.at(-1).reason, 'cross');
  assert.equal(bt.market('y').fills.at(-1).size, 5);
});

test('stops quoting at kickoff and respects the inventory limit', () => {
  const bt = new Backtester({ strategy: quoteAtTouch({ size: 10, maxInventory: 10 }), latencyMs: 0,
    assets: new Map([['y', { ...meta, start_time: '1970-01-01T00:00:01Z' }]]) });
  bt.onBook(row([[0.4, 0.5]], [[0.41, 50]]), 0, 0, '');
  bt.onTrade('y', { side: 'SELL', price: 0.4, size: 20 }, 1, 0, '');
  assert.equal(bt.market('y').inventory, 10);
  assert.equal(orders(bt).some(o => o.side === 'BUY'), false);
  bt.onBook(row([[0.4, 30]], [[0.41, 50]]), 2, 1000, '');
  assert.equal(orders(bt).length, 0);
});
