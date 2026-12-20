import test from 'node:test';
import assert from 'node:assert/strict';
import { countFrame, selectMatches } from '../collect.mjs';

const market = (id, version = 'v2') => ({
  id, version, sportsMarketType: 'moneyline', active: true, closed: false,
  acceptingOrders: true, enableOrderBook: true, outcomes: '["Yes","No"]',
  positionIds: [`${id}0`, `${id}1`], clobTokenIds: `["${id}2","${id}3"]`,
});

test('selects only open match moneylines and both protocol-specific assets', () => {
  const event = { id: '1', slug: 'epl-ars-mun-2026-12-20', active: true, closed: false,
    markets: [market('1'), market('2', 'v1'), market('3'), { ...market('4'), sportsMarketType: 'spread' }] };
  const other = { ...event, slug: 'epl-ars-mun-2026-12-20-halftime-result' };
  const { matches, warnings } = selectMatches([event, other]);
  assert.equal(matches.length, 1);
  assert.deepEqual(matches[0].markets[1].assets, [
    { asset_id: '22', outcome: 'Yes' }, { asset_id: '23', outcome: 'No' },
  ]);
  assert.equal(matches[0].markets.length, 3);
  assert.deepEqual(warnings, []);
});

test('flags partial games and rejects invalid assets', () => {
  const event = { slug: 'epl-ars-mun-2026-12-20', active: true, markets: [
    market('1'), { ...market('2'), acceptingOrders: false }, market('3'),
  ] };
  assert.equal(selectMatches([event]).warnings.length, 1);
  assert.throws(() => selectMatches([{ ...event, markets: [{ ...market('1'), positionIds: ['bad', '2'] }] }]), /Invalid outcomes/);
});

test('counts batched snapshots and updates without altering raw event values', () => {
  const counts = {};
  const snapshots = new Set();
  countFrame(JSON.stringify([{ event_type: 'book', asset_id: '1', bids: [] }, { event_type: 'book', asset_id: '2' }]), counts, snapshots);
  countFrame('{"event_type":"price_change","price_changes":[]}', counts, snapshots);
  countFrame('{"event_type":"last_trade_price","price":"0.4"}', counts, snapshots);
  countFrame('PONG', counts, snapshots);
  assert.deepEqual(counts, { book: 2, price_change: 1, last_trade_price: 1 });
  assert.deepEqual([...snapshots], ['1', '2']);
  assert.throws(() => countFrame('invalid', counts, snapshots), SyntaxError);
});
