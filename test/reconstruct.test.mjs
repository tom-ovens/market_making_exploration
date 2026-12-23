import test from 'node:test';
import assert from 'node:assert/strict';
import { Reconstructor } from '../reconstruct.mjs';

const ctx = { frame_seq: 1, event_index: 0, change_index: null };
const asset = { asset_id: 'a', condition_id: 'm', outcome: 'Yes' };
const snapshot = (seq = 10) => ({ event_type: 'book', asset_id: 'a', market: 'm', epoch: 'e', seq,
  bids: [{ price: '0.40', size: '20' }, { price: '0.39', size: '10' }],
  asks: [{ price: '0.42', size: '30' }, { price: '0.41', size: '10' }] });
const change = (seq, side, price, size, extra = {}) => ({ market: 'm', price_changes: [
  { asset_id: 'a', epoch: 'e', seq, side, price, size, ...extra },
] });

test('reconstructs full book, replaces quantities and removes levels', () => {
  const engine = new Reconstructor(new Map([['a', asset]]));
  engine.changeConnection(1);
  const initial = engine.snapshot(snapshot(), ctx);
  assert.equal(initial.best_bid, 0.4);
  assert.equal(initial.best_ask, 0.41);
  assert.equal(initial.spread, 0.01);
  assert.equal(initial.midpoint, 0.405);
  const [updated] = engine.update(change(11, 'BUY', '0.4', '5', { best_bid: '0.40', best_ask: '0.41' }), ctx);
  assert.equal(updated.best_bid_size, '5');
  const [removed] = engine.update(change(12, 'SELL', '0.410', '0'), ctx);
  assert.equal(removed.best_ask, 0.42);
  assert.deepEqual(removed.quality_flags, []);
});

test('flags jumps and quote mismatches until a fresh snapshot', () => {
  const engine = new Reconstructor(new Map([['a', asset]]));
  engine.changeConnection(1);
  engine.snapshot(snapshot(), ctx);
  const [row] = engine.update(change(12, 'BUY', '0.4', '5', { best_bid: '0.39' }), ctx);
  assert.deepEqual(row.quality_flags, ['sequence_jump', 'bbo_mismatch']);
  assert.equal(engine.snapshot(snapshot(9), ctx), null);
  assert.deepEqual(engine.snapshot(snapshot(13), ctx).quality_flags, []);
});

test('ignores pre-snapshot updates after reconnect and records cursor regressions', () => {
  const engine = new Reconstructor(new Map([['a', asset]]));
  engine.changeConnection(1);
  engine.snapshot(snapshot(), ctx);
  assert.deepEqual(engine.update(change(9, 'BUY', '0.4', '5'), ctx), []);
  assert.equal(engine.counts.changes_already_in_snapshot, 1); // older than the snapshot: already in it
  assert.equal(engine.counts.sequence_regressions, 0);
  engine.changeConnection(2);
  assert.deepEqual(engine.update(change(11, 'BUY', '0.4', '5'), ctx), []);
  assert.equal(engine.counts.missing_snapshot, 1);
});

test('applies same-sequence changes in one event before calculating quotes', () => {
  const engine = new Reconstructor(new Map([['a', asset]]));
  engine.changeConnection(1);
  engine.snapshot(snapshot(), ctx);
  const event = change(11, 'BUY', '0.40', '0');
  event.price_changes.push({ asset_id: 'a', epoch: 'e', seq: 11, side: 'BUY', price: '0.39', size: '8', best_bid: '0.39' });
  const [row] = engine.update(event, ctx);
  assert.equal(row.best_bid, 0.39);
  assert.deepEqual(row.quality_flags, []);
});

test('compares later snapshots to the previous state at the same sequence', () => {
  const engine = new Reconstructor(new Map([['a', asset]]));
  engine.changeConnection(1);
  engine.snapshot(snapshot(), ctx);
  engine.snapshot(snapshot(), ctx);
  assert.equal(engine.counts.same_sequence_snapshot_matches, 1);
  const changed = snapshot();
  changed.bids[0].size = '19';
  assert.deepEqual(engine.snapshot(changed, ctx).quality_flags, ['snapshot_disagreement']);
  assert.equal(engine.counts.same_sequence_snapshot_mismatches, 1);
});

test('reconstructs only Yes books and ignores No snapshots and changes', () => {
  const engine = new Reconstructor(new Map([['a', asset], ['b', { asset_id: 'b', condition_id: 'm', outcome: 'No' }]]));
  engine.changeConnection(1);
  engine.snapshot(snapshot(), ctx);
  assert.equal(engine.snapshot({ ...snapshot(), asset_id: 'b' }, ctx), null);
  const event = change(11, 'BUY', '0.4', '5');
  event.price_changes.push({ asset_id: 'b', epoch: 'e', seq: 11, side: 'SELL', price: '0.6', size: '5' });
  const rows = engine.update(event, ctx);
  assert.deepEqual(rows.map(r => r.asset_id), ['a']);
  assert.equal(engine.counts.ignored_no_snapshots, 1);
  assert.equal(engine.counts.ignored_no_changes, 1);
});

test('a change at the snapshot\'s sequence that the snapshot already shows is skipped without a flag', () => {
  const engine = new Reconstructor(new Map([['a', asset]]));
  engine.changeConnection(1);
  engine.snapshot(snapshot(), ctx);
  assert.deepEqual(engine.update(change(10, 'SELL', '0.42', '30'), ctx), []);
  assert.deepEqual(engine.update(change(10, 'BUY', '0.38', '0'), ctx), []); // removal of an absent level
  assert.equal(engine.counts.changes_already_in_snapshot, 2);
  assert.equal(engine.counts.sequence_regressions, 0);
  const [next] = engine.update(change(11, 'BUY', '0.4', '5'), ctx);
  assert.deepEqual(next.quality_flags, []);
  // At the same sequence but different from the snapshot: still a regression.
  engine.snapshot(snapshot(), ctx);
  assert.deepEqual(engine.update(change(10, 'SELL', '0.42', '31'), ctx), []);
  assert.equal(engine.counts.sequence_regressions, 1);
});

test('older changes delivered just after a snapshot are covered by it, but not once the book has moved on', () => {
  const engine = new Reconstructor(new Map([['a', asset]]));
  engine.changeConnection(1);
  engine.snapshot(snapshot(), ctx);
  assert.deepEqual(engine.update(change(8, 'SELL', '0.42', '99'), ctx), []);
  assert.deepEqual(engine.update(change(9, 'BUY', '0.40', '1'), ctx), []);
  assert.equal(engine.counts.changes_already_in_snapshot, 2);
  assert.equal(engine.counts.sequence_regressions, 0);
  const [next] = engine.update(change(11, 'BUY', '0.4', '5'), ctx);
  assert.deepEqual(next.quality_flags, []);
  assert.equal(next.best_bid_size, '5');
  assert.deepEqual(engine.update(change(9, 'BUY', '0.40', '1'), ctx), []);
  assert.equal(engine.counts.sequence_regressions, 1);
});
