import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { LEAGUES, bookMaps, countFrame, filterFrame, gzipSink, newFilterStats, parseDuration, selectMatches } from '../collect.mjs';
import { frameLines } from '../reconstruct.mjs';
import { plan, segmentDir } from '../service.mjs';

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
    { asset_id: '22', outcome: 'Yes', book: true }, { asset_id: '23', outcome: 'No', book: false },
  ]);
  assert.equal(matches[0].markets.length, 3);
  assert.deepEqual(warnings, []);
});

test('flags partial games and rejects invalid assets', () => {
  const event = { slug: 'epl-ars-mun-2026-12-20', active: true, markets: [
    market('1'), { ...market('2'), acceptingOrders: false }, market('3'),
  ] };
  assert.equal(selectMatches([event]).warnings.length, 1);
  const finished = { ...event, markets: event.markets.map(m => ({ ...m, acceptingOrders: false })) };
  assert.deepEqual(selectMatches([finished]), { matches: [], warnings: [] });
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

const yesChange = (seq, side, price, size) => ({ asset_id: 'y', epoch: 'e', seq, side, price, size });
const noChange = (seq, side, price, size) => ({ asset_id: 'n', epoch: 'e', seq, side, price, size });

test('drops No books and mirrored No changes but keeps trades for both outcomes', () => {
  const noToYes = new Map([['n', 'y']]);
  const stats = newFilterStats();
  const trade = { event_type: 'last_trade_price', asset_id: 'n', price: '0.88' };
  const raw = JSON.stringify([
    { event_type: 'book', asset_id: 'y', bids: [] }, { event_type: 'book', asset_id: 'n', bids: [] }, trade,
    { event_type: 'price_change', market: 'm', price_changes: [yesChange(5, 'BUY', '0.24', '10'), noChange(5, 'SELL', '0.76', '10')] },
  ]);
  const kept = JSON.parse(filterFrame(raw, noToYes, stats));
  assert.deepEqual(kept.map(e => e.asset_id ?? e.price_changes.map(c => c.asset_id).join()), ['y', 'n', 'y']);
  assert.deepEqual(kept[1], trade);
  assert.deepEqual(stats, { no_books_dropped: 1, no_changes_dropped: 1, unmirrored_changes: 0 });
});

test('keeps untouched frames verbatim, drops No-only frames and counts unmirrored changes', () => {
  const noToYes = new Map([['n', 'y']]);
  const stats = newFilterStats();
  const untouched = '{"event_type":"last_trade_price","asset_id":"n","price":"0.88"}';
  assert.equal(filterFrame(untouched, noToYes, stats), untouched);
  assert.equal(filterFrame('PONG', noToYes, stats), 'PONG');
  assert.equal(filterFrame('{"event_type":"book","asset_id":"n"}', noToYes, stats), null);
  const lopsided = { event_type: 'price_change', market: 'm', price_changes: [yesChange(6, 'BUY', '0.24', '10'), noChange(6, 'SELL', '0.75', '10')] };
  assert.equal(JSON.parse(filterFrame(JSON.stringify(lopsided), noToYes, stats)).price_changes.length, 1);
  assert.equal(stats.unmirrored_changes, 2);
});

test('reads a duration in seconds or an end time with an offset', () => {
  const now = Date.parse('2026-12-21T18:40:00Z');
  assert.equal(parseDuration(undefined, now), 300);
  assert.equal(parseDuration('30', now), 30);
  assert.equal(parseDuration('2026-12-22T00:00:00+01:00', now), 4 * 3600 + 20 * 60);
  assert.throws(() => parseDuration('2026-12-21T00:00:00+01:00', now), /future end time/);
  assert.throws(() => parseDuration('-5', now), /positive/);
});

test('selects NBA game moneylines and stores the first team\'s book', () => {
  const game = { id: '9', slug: 'nba-chi-cha-2026-12-23', active: true, closed: false, title: 'Bulls vs. Hornets', markets: [
    { ...market('7', 'v1'), outcomes: '["Bulls", "Hornets"]' }, { ...market('8', 'v1'), sportsMarketType: 'spreads' },
  ] };
  const season = { ...game, slug: 'nba-2027-champion' };
  const { matches, warnings } = selectMatches([game, season], LEAGUES.nba);
  assert.deepEqual(warnings, []);
  assert.deepEqual(matches[0].markets.map(m => m.assets), [[
    { asset_id: '72', outcome: 'Bulls', book: true }, { asset_id: '73', outcome: 'Hornets', book: false },
  ]]);
  assert.deepEqual(bookMaps(matches), { assets: ['72', '73'], bookAssets: ['72'], noToYes: new Map([['73', '72']]) });
  assert.equal(selectMatches([game]).matches.length, 0); // not an EPL slug
});

test('starts a new segment at start, on new markets and when due, and stops when no game is open', () => {
  const current = { bookAssets: ['a', 'b'], startedAt: 0 };
  const segmentMs = 3600000;
  assert.deepEqual(plan({ current: null, bookAssets: [], now: 0, segmentMs }), { action: 'none' });
  assert.equal(plan({ current: null, bookAssets: ['a'], now: 0, segmentMs }).action, 'start');
  assert.deepEqual(plan({ current, bookAssets: ['a'], now: 1000, segmentMs }), { action: 'none' });
  assert.deepEqual(plan({ current, bookAssets: ['a', 'c'], now: 1000, segmentMs }), { action: 'start', reason: '1 new markets' });
  assert.deepEqual(plan({ current, bookAssets: ['a', 'b'], now: segmentMs, segmentMs }), { action: 'start', reason: 'scheduled' });
  assert.equal(plan({ current, bookAssets: [], now: 1000, segmentMs }).action, 'stop');
  assert.equal(segmentDir('d', 'nba', new Date('2026-12-23T01:02:03.456Z')),
    join('d', 'nba', '2026-12-23', 'nba-2026-12-23T01-02-03-456Z'));
});

test('reads a gzip capture cut off by a crash up to its last complete line', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'frames-'));
  const lines = Array.from({ length: 2000 }, (_, i) => JSON.stringify({ kind: 'frame', frame_seq: i + 1, raw: 'x'.repeat(i % 50) }));
  const whole = gzipSync(`${lines.join('\n')}\n`);
  writeFileSync(join(dir, 'frames.jsonl.gz'), whole.subarray(0, Math.floor(whole.length * 0.6)));
  const read = [];
  for await (const line of frameLines(dir)) read.push(line);
  assert.ok(read.length > 100 && read.length < 2000);
  assert.deepEqual(read, lines.slice(0, read.length));
});

test('the gzip sink writes a readable file, flushed while still open', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'sink-'));
  const sink = gzipSink(join(dir, 'frames.jsonl.gz'), 20);
  sink.write('{"a":1}\n');
  await new Promise(resolve => setTimeout(resolve, 100));
  const partial = [];
  for await (const line of frameLines(dir)) partial.push(line);
  assert.deepEqual(partial, ['{"a":1}']); // readable before close, as after a crash
  sink.write('{"a":2}\n');
  await sink.close();
  const read = [];
  for await (const line of frameLines(dir)) read.push(line);
  assert.deepEqual(read, ['{"a":1}', '{"a":2}']);
});
