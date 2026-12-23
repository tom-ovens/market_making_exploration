import { createReadStream, existsSync, mkdirSync, openSync, closeSync, readFileSync, writeFileSync, writeSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { constants as zlibConstants, createGunzip } from 'node:zlib';
import { pipeline as streamPipeline } from 'node:stream';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

function priceKey(value) {
  if (typeof value !== 'string' || !/^(?:0|1)(?:\.\d+)?$/.test(value) || Number(value) > 1) {
    throw new Error(`Invalid price: ${value}`);
  }
  const [whole, fraction = ''] = value.split('.');
  const trimmed = fraction.replace(/0+$/, '');
  return trimmed ? `${whole}.${trimmed}` : whole;
}

function sizeValue(value) {
  if (typeof value !== 'string' || !/^\d+(?:\.\d+)?$/.test(value)) throw new Error(`Invalid size: ${value}`);
  return value;
}

function levels(entries) {
  if (!Array.isArray(entries)) throw new Error('Invalid snapshot levels');
  const result = new Map();
  for (const entry of entries) {
    const price = priceKey(entry.price);
    const size = sizeValue(entry.size);
    if (result.has(price)) throw new Error(`Duplicate snapshot price ${price}`);
    if (Number(size) > 0) result.set(price, size);
  }
  return result;
}

function ordered(side, descending) {
  return [...side].sort((a, b) => descending ? Number(b[0]) - Number(a[0]) : Number(a[0]) - Number(b[0]))
    .map(([price, size]) => ({ price, size }));
}

function cursor(event) {
  if (event.epoch == null && event.seq == null) return null;
  if (typeof event.epoch !== 'string' || !Number.isSafeInteger(event.seq) || event.seq < 0) {
    throw new Error('Invalid sequence cursor');
  }
  return { epoch: event.epoch, seq: event.seq };
}

// Only one book per market is reconstructed: the other outcome's book is its mirror (level at 1 - price,
// same size, opposite side). The stored book is the asset marked book: true in markets.json; captures made
// before that flag existed are Yes/No markets whose stored book is Yes. Below, "Yes" means the stored book.
export const isBookAsset = asset => asset.book ?? asset.outcome === 'Yes';

function decimalResult(value) {
  return Number(value.toFixed(12));
}

// Whether a book already shows a change: the level has the change's size (or is absent for size 0).
function shownIn(state, change) {
  const side = change.side === 'BUY' ? state.bids : change.side === 'SELL' ? state.asks : null;
  if (!side) return false;
  const level = side.get(priceKey(change.price));
  const size = Number(sizeValue(change.size));
  return size === 0 ? level === undefined : level !== undefined && Number(level) === size;
}

export class Reconstructor {
  constructor(assets) {
    this.assets = assets;
    this.books = new Map();
    this.connection = null;
    this.counts = { snapshots: 0, updates: 0, missing_snapshot: 0, sequence_jumps: 0,
      sequence_regressions: 0, epoch_changes: 0, unsequenced: 0, stale_snapshots: 0, bbo_mismatches: 0,
      same_sequence_snapshot_matches: 0, same_sequence_snapshot_mismatches: 0, advanced_snapshots: 0,
      ignored_no_snapshots: 0, ignored_no_changes: 0, changes_already_in_snapshot: 0 };
    // changes_already_in_snapshot: changes at or before the sequence of the snapshot just received
  }

  changeConnection(connection) {
    if (this.connection !== connection) {
      this.connection = connection;
      this.books.clear();
    }
  }

  checkAsset(id, market) {
    const asset = this.assets.get(id);
    if (!asset) throw new Error(`Unknown asset ${id}`);
    if (asset.condition_id !== market) throw new Error(`Market mismatch for asset ${id}`);
    return asset;
  }

  snapshot(event, context) {
    const asset = this.checkAsset(event.asset_id, event.market);
    if (!isBookAsset(asset)) { this.counts.ignored_no_snapshots++; return null; }
    const next = cursor(event);
    const previous = this.books.get(event.asset_id);
    if (previous?.cursor && next && previous.cursor.epoch === next.epoch && next.seq < previous.cursor.seq) {
      this.counts.stale_snapshots++;
      previous.flags.add('stale_snapshot_ignored');
      return null;
    }
    const flags = new Set();
    if (!next) { flags.add('unsequenced'); this.counts.unsequenced++; }
    const state = { bids: levels(event.bids), asks: levels(event.asks), cursor: next, flags, fromSnapshot: true };
    if (previous?.cursor && next && previous.cursor.epoch === next.epoch) {
      if (next.seq > previous.cursor.seq) this.counts.advanced_snapshots++;
      else if (next.seq === previous.cursor.seq) {
        const same = (left, right) => left.size === right.size &&
          [...left].every(([price, size]) => right.has(price) && Number(size) === Number(right.get(price)));
        if (same(previous.bids, state.bids) && same(previous.asks, state.asks)) {
          this.counts.same_sequence_snapshot_matches++;
        } else {
          this.counts.same_sequence_snapshot_mismatches++;
          flags.add('snapshot_disagreement');
        }
      }
    }
    this.books.set(event.asset_id, state);
    this.counts.snapshots++;
    return this.row(asset, state, event, context, 'book');
  }

  update(event, context) {
    if (!Array.isArray(event.price_changes)) throw new Error('Invalid price_changes');
    const groups = new Map();
    for (const [index, change] of event.price_changes.entries()) {
      const asset = this.checkAsset(change.asset_id, event.market);
      if (!isBookAsset(asset)) { this.counts.ignored_no_changes++; continue; }
      if (!groups.has(change.asset_id)) groups.set(change.asset_id, { asset, changes: [], firstIndex: index });
      groups.get(change.asset_id).changes.push(change);
    }
    const rows = [];
    for (const [id, group] of groups) {
      const state = this.books.get(id);
      if (!state) { this.counts.missing_snapshot++; continue; }
      let priorInEvent = null;
      let lastApplied = null;
      for (const change of group.changes) {
        const next = cursor(change);
        const current = state.cursor;
        if (!next || !current) {
          state.flags.add('unsequenced');
          this.counts.unsequenced++;
        } else if (next.epoch !== current.epoch) {
          state.flags.add('epoch_changed');
          this.counts.epoch_changes++;
        } else if (state.fromSnapshot && priorInEvent === null &&
            (next.seq < current.seq || (next.seq === current.seq && shownIn(state, change)))) {
          // Right after a snapshot, the feed can still deliver changes it already includes: older ones (lower
          // sequence) or the one at its own sequence. Nothing to apply.
          this.counts.changes_already_in_snapshot++;
          continue;
        } else if (next.seq < current.seq || (next.seq === current.seq && priorInEvent !== next.seq)) {
          state.flags.add('sequence_regression');
          this.counts.sequence_regressions++;
          continue;
        } else if (next.seq > current.seq + 1) {
          state.flags.add('sequence_jump');
          this.counts.sequence_jumps++;
        }
        if (change.side !== 'BUY' && change.side !== 'SELL') throw new Error(`Invalid side ${change.side}`);
        const side = change.side === 'BUY' ? state.bids : state.asks;
        const price = priceKey(change.price);
        const size = sizeValue(change.size);
        if (Number(size) === 0) side.delete(price);
        else side.set(price, size);
        state.cursor = next;
        state.fromSnapshot = false;
        priorInEvent = next?.seq ?? null;
        lastApplied = change;
      }
      if (!lastApplied) continue;
      this.counts.updates++;
      const row = this.row(group.asset, state, event, { ...context, change_index: group.firstIndex }, 'price_change');
      if ((lastApplied.best_bid != null && Number(lastApplied.best_bid) !== (row.best_bid ?? 0)) ||
          (lastApplied.best_ask != null && Number(lastApplied.best_ask) !== (row.best_ask ?? 1))) {
        state.flags.add('bbo_mismatch');
        this.counts.bbo_mismatches++;
        row.quality_flags = [...state.flags];
      }
      rows.push(row);
    }
    return rows;
  }

  row(asset, state, event, context, eventType) {
    const bids = ordered(state.bids, true);
    const asks = ordered(state.asks, false);
    const bestBid = bids.length ? Number(bids[0].price) : null;
    const bestAsk = asks.length ? Number(asks[0].price) : null;
    const both = bestBid !== null && bestAsk !== null;
    return {
      ...context, event_type: eventType, exchange_ts_ms: event.timestamp ?? null,
      ...asset, epoch: state.cursor?.epoch ?? null, seq: state.cursor?.seq ?? null,
      quality_flags: [...state.flags], bids, asks, best_bid: bestBid, best_bid_size: bids[0]?.size ?? null,
      best_ask: bestAsk, best_ask_size: asks[0]?.size ?? null,
      spread: both ? decimalResult(bestAsk - bestBid) : null,
      midpoint: both ? decimalResult((bestAsk + bestBid) / 2) : null,
      crossed: both && bestBid > bestAsk,
    };
  }
}

const columns = ['recv_ts', 'recv_monotonic_ns', 'connection', 'frame_seq', 'event_index', 'change_index',
  'event_type', 'exchange_ts_ms', 'match', 'match_slug', 'start_time', 'question', 'market_id', 'condition_id',
  'asset_id', 'outcome', 'epoch', 'seq', 'quality_flags', 'best_bid', 'best_bid_size', 'best_ask',
  'best_ask_size', 'spread', 'midpoint', 'crossed'];

function csvRow(row) {
  return columns.map(key => {
    const value = Array.isArray(row[key]) ? row[key].join('|') : row[key];
    if (value == null) return '';
    const text = String(value);
    return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
  }).join(',') + '\n';
}

// Asset metadata from a capture's markets.json, keyed by asset ID (both outcomes).
export function loadAssets(inputDir) {
  const manifest = JSON.parse(readFileSync(join(inputDir, 'markets.json'), 'utf8'));
  const assets = new Map();
  for (const match of manifest.matches) for (const market of match.markets) for (const asset of market.assets) {
    if (assets.has(asset.asset_id)) throw new Error(`Duplicate asset ${asset.asset_id}`);
    assets.set(asset.asset_id, { match: match.title, match_slug: match.slug, start_time: match.start_time,
      question: market.question, market_id: market.id, condition_id: market.condition_id,
      asset_id: asset.asset_id, outcome: asset.outcome, book: asset.book ?? asset.outcome === 'Yes' });
  }
  if (!assets.size) throw new Error('No assets in manifest');
  return assets;
}

// Lines of a capture's frames.jsonl, or of frames.jsonl.gz when the uncompressed file is absent. A gzip file
// cut off by a crash (the live service flushes every few seconds) is read up to where it stops, and a last
// line that was cut in the middle is dropped.
export async function* frameLines(inputDir) {
  const plain = join(inputDir, 'frames.jsonl');
  let input;
  if (existsSync(plain)) input = createReadStream(plain);
  else {
    input = createGunzip({ finishFlush: zlibConstants.Z_SYNC_FLUSH });
    streamPipeline(createReadStream(`${plain}.gz`), input, error => { if (error) input.destroy(error); });
  }
  let previous;
  for await (const line of createInterface({ input, crlfDelay: Infinity })) {
    if (previous !== undefined) yield previous;
    previous = line;
  }
  if (previous === undefined) return;
  try { JSON.parse(previous); } catch { return; }
  yield previous;
}

export async function reconstruct(inputDir, outputDir) {
  const assets = loadAssets(inputDir);
  mkdirSync(outputDir);
  const json = openSync(join(outputDir, 'book_states.jsonl'), 'wx');
  const csv = openSync(join(outputDir, 'top_of_book.csv'), 'wx');
  const engine = new Reconstructor(assets);
  const outputAssets = new Set();
  const flagCounts = {};
  let rows = 0;
  let lastFrame = 0;
  let crossed = 0;
  try {
    writeSync(csv, columns.join(',') + '\n');
    for await (const line of frameLines(inputDir)) {
      const frame = JSON.parse(line);
      if (frame.kind !== 'frame') continue;
      if (!Number.isSafeInteger(frame.frame_seq) || frame.frame_seq !== lastFrame + 1) throw new Error('Invalid frame sequence');
      lastFrame = frame.frame_seq;
      if (!frame.recv_ts || !frame.recv_monotonic_ns) throw new Error('Missing receive timestamp');
      engine.changeConnection(frame.connection);
      if (frame.raw === 'PONG') continue;
      const raw = JSON.parse(frame.raw);
      for (const [eventIndex, event] of (Array.isArray(raw) ? raw : [raw]).entries()) {
        const context = { recv_ts: frame.recv_ts, recv_monotonic_ns: frame.recv_monotonic_ns,
          connection: frame.connection, frame_seq: frame.frame_seq, event_index: eventIndex, change_index: null };
        let produced = [];
        if (event.event_type === 'book') {
          const row = engine.snapshot(event, context);
          if (row) produced = [row];
        } else if (event.event_type === 'price_change') produced = engine.update(event, context);
        for (const row of produced) {
          writeSync(json, JSON.stringify(row) + '\n');
          writeSync(csv, csvRow(row));
          rows++;
          if (row.crossed) crossed++;
          for (const flag of row.quality_flags) flagCounts[flag] = (flagCounts[flag] ?? 0) + 1;
          outputAssets.add(row.asset_id);
        }
      }
    }
  } finally {
    closeSync(json);
    closeSync(csv);
  }
  const bookAssets = [...assets.values()].filter(isBookAsset).map(a => a.asset_id);
  const summary = { input_dir: resolve(inputDir), assets_expected: bookAssets.length,
    assets_reconstructed: outputAssets.size, rows, crossed_rows: crossed, row_quality_flags: flagCounts, ...engine.counts,
    missing_assets: bookAssets.filter(id => !outputAssets.has(id)) };
  writeFileSync(join(outputDir, 'reconstruction_summary.json'), JSON.stringify(summary, null, 2) + '\n', { flag: 'wx' });
  return summary;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const input = process.argv[2];
  if (!input || process.argv.length !== 3) {
    console.error('Usage: node reconstruct.mjs <capture-directory>');
    process.exitCode = 1;
  } else {
    reconstruct(input, join(input, 'reconstructed')).then(summary => console.log(JSON.stringify(summary, null, 2)))
      .catch(error => { console.error(error); process.exitCode = 1; });
  }
}
