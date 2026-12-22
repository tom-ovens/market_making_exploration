"""Python twin of test/backtest.test.mjs. Run from the project root: python -m unittest discover -s test"""
import unittest

from mm.backtester import Backtester
from mm.book import Book, Books
from mm.data import Asset
from mm.strategies import quote_at_touch


def asset(start_time='2100-01-01T00:00:00Z'):
    return Asset('y', 'Yes', 'm', '1', 'Will Q win on 2100-01-01?', 'M', 'm-2100-01-01', start_time, True)


def book(bids, asks):
    return Book(dict(bids), dict(asks), None, None)


def setup(latency_ms=0, start_time='2100-01-01T00:00:00Z', **params):
    return Backtester(quote_at_touch(size=10, **params), latency_ms, {'y': asset(start_time)})


def orders(bt):
    return bt.market('y').orders


def bid_order(bt):
    return next(o for o in orders(bt) if o.side == 'BUY')


class BacktesterTest(unittest.TestCase):
    def test_joins_back_of_queue_and_fills_after_queue_ahead_trades(self):
        bt = setup()
        bt.on_book('y', book([(0.4, 30)], [(0.41, 50)]), 0, 0)
        self.assertEqual(bid_order(bt).price, 0.4)
        self.assertEqual(bid_order(bt).queue_ahead, 30)
        bt.on_trade('y', 'SELL', 0.4, 25, 1, 0)
        self.assertEqual(bt.market('y').fills, [])
        bt.on_trade('y', 'SELL', 0.4, 8, 2, 0)
        fills = [(f['side'], f['price'], f['size'], f['reason']) for f in bt.market('y').fills]
        self.assertEqual(fills, [('BUY', 0.4, 3, 'queue')])
        self.assertEqual(bt.market('y').inventory, 3)

    def test_cancellations_only_move_us_forward_when_level_shrinks_below_queue(self):
        bt = setup()
        bt.on_book('y', book([(0.4, 30)], [(0.41, 50)]), 0, 0)
        bt.on_book('y', book([(0.4, 40)], [(0.41, 50)]), 1, 0)  # someone joins behind us
        self.assertEqual(bid_order(bt).queue_ahead, 30)
        bt.on_book('y', book([(0.4, 12)], [(0.41, 50)]), 2, 0)  # level shrinks below 30
        self.assertEqual(bid_order(bt).queue_ahead, 12)

    def test_fills_on_trade_through_and_on_crossing_book(self):
        bt = setup(max_inventory=100)
        bt.on_book('y', book([(0.4, 30)], [(0.41, 50)]), 0, 0)
        bt.on_trade('y', 'SELL', 0.39, 4, 1, 0)
        self.assertEqual([f['reason'] for f in bt.market('y').fills], ['through'])
        bt.on_book('y', book([(0.4, 30)], [(0.41, 50)]), 2, 0)
        ask = next(o for o in orders(bt) if o.side == 'SELL')
        bt.on_book('y', book([(0.42, 7), (0.4, 30)], [(0.43, 50)]), 3, 0)  # a bid now sits above our ask
        last = bt.market('y').fills[-1]
        self.assertEqual((last['reason'], last['price'], last['size']), ('cross', ask.price, 7))

    def test_stale_order_can_fill_before_its_cancel_arrives(self):
        bt = setup(latency_ms=500)
        bt.on_book('y', book([(0.4, 30)], [(0.41, 50)]), 0, 0)
        self.assertFalse(any(o.active for o in orders(bt)))
        bt.on_book('y', book([(0.4, 30)], [(0.41, 50)]), 0.6, 0)
        self.assertTrue(bid_order(bt).active)
        bt.on_book('y', book([(0.39, 30)], [(0.4, 5), (0.41, 50)]), 0.7, 0)  # book drops to our bid
        last = bt.market('y').fills[-1]
        self.assertEqual((last['reason'], last['size']), ('cross', 5))

    def test_stops_at_kickoff_and_respects_inventory_limit(self):
        bt = setup(start_time='1970-01-01T00:00:01Z', max_inventory=10)
        bt.on_book('y', book([(0.4, 0.5)], [(0.41, 50)]), 0, 0)
        bt.on_trade('y', 'SELL', 0.4, 20, 1, 0)
        self.assertEqual(bt.market('y').inventory, 10)
        self.assertFalse(any(o.side == 'BUY' for o in orders(bt)))
        bt.on_book('y', book([(0.4, 30)], [(0.41, 50)]), 2, 1000)
        self.assertEqual(orders(bt), [])


class BooksTest(unittest.TestCase):
    def test_replaces_sizes_removes_levels_and_ignores_regressions(self):
        books = Books()
        books.snapshot('y', 'e', 10, [(0.4, 20), (0.39, 10)], [(0.41, 10), (0.42, 30)])
        [(_, b)] = books.apply([('y', 'BUY', 0.4, 5, 'e', 11)])
        self.assertEqual(b.bids[0.4], 5)
        [(_, b)] = books.apply([('y', 'SELL', 0.41, 0, 'e', 12)])
        self.assertEqual(b.best_ask, 0.42)
        self.assertEqual(b.mid, 0.41)
        self.assertEqual(books.apply([('y', 'BUY', 0.4, 1, 'e', 9)]), [])  # regression ignored
        self.assertIsNone(books.snapshot('y', 'e', 9, [], []))  # stale snapshot ignored


if __name__ == '__main__':
    unittest.main()
