import { createReadStream, createWriteStream, mkdirSync, openSync, writeSync, closeSync, writeFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { pipeline } from 'node:stream/promises';
import { constants, createGzip } from 'node:zlib';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const API = 'https://gamma-api.polymarket.com';
const WS = 'wss://ws-subscriptions-clob.polymarket.com/ws/market';

// What to capture per league: Gamma tag, slug of a single game's event, and the game-result markets.
// EPL: three Yes/No markets per match (home win, draw, away win). NBA: one market per game whose two
// outcomes are the team names.
export const LEAGUES = {
  epl: { tag_id: 306, slug: /^epl-[^-]+-[^-]+-\d{4}-\d{2}-\d{2}$/, market_types: ['moneyline'], markets_per_match: 3 },
  nba: { tag_id: 745, slug: /^nba-[^-]+-[^-]+-\d{4}-\d{2}-\d{2}$/, market_types: ['moneyline'], markets_per_match: 1 },
};

function arrayField(value, label) {
  const parsed = typeof value === 'string' ? JSON.parse(value) : value;
  if (!Array.isArray(parsed)) throw new Error(`Invalid ${label}`);
  return parsed;
}

export function selectMatches(events, league = LEAGUES.epl) {
  const matches = [];
  const warnings = [];
  const seenAssets = new Set();
  for (const event of events) {
    if (!league.slug.test(event.slug ?? '') || event.closed || !event.active) continue;
    const markets = event.markets.filter(m => league.market_types.includes(m.sportsMarketType));
    const open = markets.filter(m => m.active && !m.closed && m.acceptingOrders && m.enableOrderBook);
    // A game whose markets all stopped trading (finished, waiting for resolution) is skipped quietly.
    if (!open.length) continue;
    if (markets.length !== league.markets_per_match || open.length !== league.markets_per_match) {
      warnings.push(`${event.slug}: expected ${league.markets_per_match} open markets, found ${open.length} of ${markets.length}`);
    }
    const selected = open.map(m => {
      const outcomes = arrayField(m.outcomes, `${m.id} outcomes`);
      const ids = m.version === 'v2' ? arrayField(m.positionIds, `${m.id} positionIds`)
        : m.version === 'v1' ? arrayField(m.clobTokenIds, `${m.id} clobTokenIds`)
          : (() => { throw new Error(`Unsupported market version ${m.version} for ${m.id}`); })();
      if (outcomes.length !== 2 || outcomes[0] === outcomes[1] || outcomes.some(o => typeof o !== 'string' || !o) ||
          ids.length !== 2 || ids.some(id => typeof id !== 'string' || !/^\d+$/.test(id))) {
        throw new Error(`Invalid outcomes or asset IDs for market ${m.id}`);
      }
      // The stored book: Yes for a Yes/No market, otherwise the first listed outcome (NBA: the away team).
      const book = outcomes.includes('Yes') && outcomes.includes('No') ? outcomes.indexOf('Yes') : 0;
      const assets = ids.map((id, i) => {
        if (seenAssets.has(id)) throw new Error(`Duplicate asset ID ${id}`);
        seenAssets.add(id);
        return { asset_id: id, outcome: outcomes[i], book: i === book };
      });
      return {
        id: m.id, condition_id: m.conditionId, question: m.question,
        group_item_title: m.groupItemTitle, version: m.version, assets,
      };
    });
    matches.push({ id: event.id, slug: event.slug, title: event.title, start_time: event.startTime, markets: selected });
  }
  return { matches, warnings };
}

export async function discover(league = LEAGUES.epl) {
  const events = [];
  const seen = new Set();
  const limit = 20;
  for (let offset = 0; ; offset += limit) {
    const response = await fetch(`${API}/events?tag_id=${league.tag_id}&closed=false&limit=${limit}&offset=${offset}&order=id&ascending=true`, {
      signal: AbortSignal.timeout(30000),
    });
    if (!response.ok) throw new Error(`Gamma events HTTP ${response.status} at offset ${offset}`);
    const page = await response.json();
    if (!Array.isArray(page)) throw new Error('Gamma events response is not an array');
    for (const event of page) {
      if (!seen.has(event.id)) {
        seen.add(event.id);
        events.push(event);
      }
    }
    if (page.length < limit) break;
  }
  return selectMatches(events, league);
}

// The two books of a market mirror each other: a level (p, s) of one is a level (1 - p, s) on the opposite
// side of the other. Only one book per market is stored (the asset marked book: true, Yes for Yes/No
// markets); trades and other messages are kept for both outcomes. In the names below, "Yes" means the
// stored book and "No" the other outcome.

const priceUnits = value => Math.round(Number(value) * 1e6);
const mirrors = (yes, no, noToYes) => noToYes.get(no.asset_id) === yes.asset_id && yes.seq === no.seq &&
  yes.epoch === no.epoch && yes.side !== no.side && Number(yes.size) === Number(no.size) &&
  priceUnits(yes.price) + priceUnits(no.price) === 1e6;

export function newFilterStats() {
  return { no_books_dropped: 0, no_changes_dropped: 0, unmirrored_changes: 0 };
}

// Removes No-outcome book snapshots and price changes from a raw frame. Returns the original string when
// nothing was removed, a re-serialized string when something was, or null when nothing remains.
// noToYes maps each No asset ID to the Yes asset ID of the same market.
export function filterFrame(raw, noToYes, stats) {
  if (raw === 'PONG') return raw;
  const parsed = JSON.parse(raw);
  const events = Array.isArray(parsed) ? parsed : [parsed];
  const yesIds = new Set(noToYes.values());
  let changed = false;
  const kept = [];
  for (const event of events) {
    if (event?.event_type === 'book' && noToYes.has(event.asset_id)) {
      stats.no_books_dropped++;
      changed = true;
      continue;
    }
    if (event?.event_type === 'price_change' && Array.isArray(event.price_changes)) {
      const no = event.price_changes.filter(c => noToYes.has(c?.asset_id));
      const yes = event.price_changes.filter(c => !noToYes.has(c?.asset_id));
      stats.unmirrored_changes += no.filter(n => !yes.some(y => mirrors(y, n, noToYes))).length +
        yes.filter(y => yesIds.has(y?.asset_id) && !no.some(n => mirrors(y, n, noToYes))).length;
      if (no.length) {
        changed = true;
        stats.no_changes_dropped += no.length;
        if (yes.length) kept.push({ ...event, price_changes: yes });
        continue;
      }
    }
    kept.push(event);
  }
  if (!changed) return raw;
  if (!kept.length) return null;
  return JSON.stringify(Array.isArray(parsed) ? kept : kept[0]);
}

export function countFrame(raw, counts, snapshots) {
  if (raw === 'PONG') return;
  const parsed = JSON.parse(raw);
  for (const event of Array.isArray(parsed) ? parsed : [parsed]) {
    if (!event || typeof event !== 'object' || typeof event.event_type !== 'string') {
      throw new Error('Unexpected WebSocket message');
    }
    counts[event.event_type] = (counts[event.event_type] ?? 0) + 1;
    if (event.event_type === 'book' && typeof event.asset_id === 'string') snapshots.add(event.asset_id);
  }
}

// Capture length from the command line: a number of seconds, or an end time such as 2026-12-22T00:00:00+01:00.
export function parseDuration(arg, now = Date.now()) {
  if (arg === undefined) return 300;
  const seconds = /^\d+(\.\d+)?$/.test(arg) ? Number(arg) : (Date.parse(arg) - now) / 1000;
  if (!Number.isFinite(seconds) || seconds <= 0) {
    throw new Error('Give a positive number of seconds or a future end time with a UTC offset, e.g. 2026-12-22T00:00:00+01:00');
  }
  return seconds;
}

// On Windows, ask the OS to keep the system and the display awake for as long as this process runs. The
// display matters on Modern Standby laptops: when the screen turns off after the idle timeout, the PC enters
// standby and suspends desktop programs. A PowerShell helper calls SetThreadExecutionState and waits for this
// process to exit, which releases the request; nothing in the power settings is changed.
export function keepAwake() {
  if (process.platform !== 'win32') return Promise.resolve({ active: false, reason: 'not Windows' });
  const script = [
    "$sig = '[DllImport(\"kernel32.dll\")] public static extern uint SetThreadExecutionState(uint esFlags);'",
    '$api = Add-Type -MemberDefinition $sig -Name Power -Namespace KeepAwake -PassThru',
    '# ES_CONTINUOUS | ES_SYSTEM_REQUIRED | ES_DISPLAY_REQUIRED',
    "if ($api::SetThreadExecutionState(0x80000003) -eq 0) { Write-Output 'failed'; exit 1 }",
    "Write-Output 'awake'",
    `Wait-Process -Id ${process.pid}`,
  ].join('\n');
  return new Promise(resolve => {
    let child;
    try {
      child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script],
        { stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true });
    } catch (error) { return resolve({ active: false, reason: error.message }); }
    // The helper's output pipe would keep this process alive after the capture: close it once read.
    const timer = setTimeout(() => { child.stdout.destroy(); resolve({ active: false, reason: 'helper did not answer' }); }, 20000);
    child.on('error', error => { clearTimeout(timer); resolve({ active: false, reason: error.message }); });
    child.stdout.on('data', data => {
      clearTimeout(timer);
      child.stdout.destroy();
      resolve(String(data).includes('awake') ? { active: true, pid: child.pid } : { active: false, reason: String(data).trim() });
    });
    child.unref();
  });
}

// The asset IDs to subscribe to, the stored books, and a map from each other outcome to its stored book.
export function bookMaps(matches) {
  const markets = matches.flatMap(e => e.markets);
  const noToYes = new Map();
  for (const market of markets) {
    const book = market.assets.find(a => a.book);
    if (!book) throw new Error(`No stored book for market ${market.id}`);
    for (const other of market.assets.filter(a => a !== book)) noToYes.set(other.asset_id, book.asset_id);
  }
  return {
    assets: markets.flatMap(m => m.assets.map(a => a.asset_id)),
    bookAssets: markets.flatMap(m => m.assets.filter(a => a.book).map(a => a.asset_id)),
    noToYes,
  };
}

// Where a segment writes its records. Plain: one synchronous write per record. Gzip: compressed on the fly
// and flushed every few seconds, so that if the process dies, everything up to the last flush can be read.
export function plainSink(path) {
  const fd = openSync(path, 'wx');
  return { write: text => writeSync(fd, text), close: async () => closeSync(fd) };
}

export function gzipSink(path, flushMs = 10000) {
  const gzip = createGzip({ level: 9 });
  const done = pipeline(gzip, createWriteStream(null, { fd: openSync(path, 'wx') }));
  done.catch(() => {}); // reported by close()
  const timer = setInterval(() => gzip.flush(constants.Z_SYNC_FLUSH), flushMs);
  return {
    write: text => gzip.write(text),
    close: async () => { clearInterval(timer); gzip.end(); await done; },
  };
}

const READY_TIMEOUT_MS = 30000;

// One capture into one folder: a WebSocket subscription that reconnects on its own until stop() is called.
// `ready` resolves once a connection has delivered a snapshot of every stored book (true) or after 30 s
// (false). `done` resolves with the summary after stop(), or rejects on an unexpected message.
export class Segment {
  constructor({ matches, output, sink, info = {} }) {
    Object.assign(this, bookMaps(matches));
    if (!this.assets.length) throw new Error('No open match-result assets found');
    Object.assign(this, { output, sink, info });
    this.filterStats = newFilterStats();
    this.counts = {};
    this.allSnapshots = new Set();
    this.connectionDetails = [];
    this.connection = 0;
    this.frame = 0;
    this.reconnects = 0;
    this.errors = 0;
    this.firstOpen = false;
    this.suspensions = [];
    this.stopping = false;
    this.lastReceived = 0;
    this.done = new Promise((resolve, reject) => { this.resolveDone = resolve; this.rejectDone = reject; });
    this.ready = new Promise(resolve => { this.resolveReady = resolve; });
  }

  write(record) { this.sink.write(`${JSON.stringify(record)}\n`); }
  stamp() { return { recv_ts: new Date().toISOString(), recv_monotonic_ns: process.hrtime.bigint().toString() }; }
  status(kind, fields = {}) { this.write({ kind, ...this.stamp(), connection: this.connection, ...fields }); }

  start() {
    this.startedAt = Date.now();
    try {
      this.status('capture_start', this.info);
      this.readyTimer = setTimeout(() => this.resolveReady(false), READY_TIMEOUT_MS);
      // If the computer slept anyway (lid closed, power button), timers stop; on waking the clock has jumped.
      // Record the gap and reconnect, so the books restart from fresh snapshots instead of stale state.
      let lastTick = Date.now();
      this.watchdog = setInterval(() => {
        const now = Date.now();
        if (now - lastTick > 30000) {
          this.errors++;
          this.suspensions.push({ from: new Date(lastTick).toISOString(), to: new Date(now).toISOString(),
            seconds: Math.round((now - lastTick) / 1000) });
          this.status('suspended', { seconds: Math.round((now - lastTick) / 1000) });
          if (this.ws && this.ws.readyState === WebSocket.OPEN) this.ws.close();
        }
        lastTick = now;
      }, 5000);
      this.connect();
    } catch (error) { this.stop(error); }
    return this;
  }

  connect() {
    if (this.stopping) return;
    this.connection++;
    const current = new WebSocket(WS);
    this.ws = current;
    const connectionSnapshots = new Set();
    const detail = { connection: this.connection, subscribed: false, snapshots: connectionSnapshots };
    this.connectionDetails.push(detail);
    let lastReceived = Date.now();
    this.status('connecting');
    this.connectTimeout = setTimeout(() => {
      this.errors++;
      this.status('connection_timeout');
      current.close();
    }, 15000);
    current.addEventListener('open', () => {
      clearTimeout(this.connectTimeout);
      if (this.stopping) return current.close();
      this.firstOpen = true;
      current.send(JSON.stringify({ type: 'market', assets_ids: this.assets, initial_dump: true, level: 2 }));
      detail.subscribed = true;
      lastReceived = Date.now();
      this.status('subscribed', { assets: this.assets.length });
      this.heartbeat = setInterval(() => {
        if (current.readyState !== WebSocket.OPEN) return;
        if (Date.now() - lastReceived > 30000) {
          this.errors++;
          this.status('heartbeat_timeout');
          current.close();
        } else current.send('PING');
      }, 10000);
    });
    current.addEventListener('message', event => {
      if (this.stopping) return;
      const received = this.stamp();
      lastReceived = this.lastReceived = Date.now();
      try {
        if (typeof event.data !== 'string') throw new Error('Unexpected binary WebSocket frame');
        const raw = filterFrame(event.data, this.noToYes, this.filterStats);
        if (raw === null) return;
        this.write({ kind: 'frame', ...received, connection: this.connection, frame_seq: ++this.frame,
          ...(raw !== event.data && { filtered: true }), raw });
        const before = connectionSnapshots.size;
        countFrame(raw, this.counts, connectionSnapshots);
        if (connectionSnapshots.size !== before) {
          for (const id of connectionSnapshots) this.allSnapshots.add(id);
          if (this.bookAssets.every(id => connectionSnapshots.has(id))) this.resolveReady(true);
        }
      } catch (error) {
        this.errors++;
        this.stop(error);
      }
    });
    current.addEventListener('error', () => {
      if (!this.stopping) { this.errors++; this.status('websocket_error'); }
    });
    current.addEventListener('close', event => {
      clearTimeout(this.connectTimeout);
      clearInterval(this.heartbeat);
      if (this.stopping) return;
      this.status('disconnected', { code: event.code, reason: event.reason, snapshots: connectionSnapshots.size });
      this.reconnects++;
      this.retry = setTimeout(() => this.connect(), 2000);
    });
  }

  // Closes the connection, writes the end record and summary.json, and settles `done`.
  stop(error) {
    if (this.stopping) return this.done;
    this.stopping = true;
    clearInterval(this.heartbeat);
    clearTimeout(this.retry);
    clearTimeout(this.connectTimeout);
    clearTimeout(this.readyTimer);
    clearInterval(this.watchdog);
    this.resolveReady(false);
    (async () => {
      if (this.ws && this.ws.readyState < WebSocket.CLOSING) this.ws.close();
      const missing = this.bookAssets.filter(id => !this.allSnapshots.has(id));
      this.status('capture_end', { counts: this.counts, missing_initial_snapshots: missing, reconnects: this.reconnects,
        errors: this.errors, no_side_filter: this.filterStats, suspensions: this.suspensions,
        ...(error && { error: String(error.message ?? error) }) });
      await this.sink.close();
      const summary = { started_at: new Date(this.startedAt).toISOString(), ended_at: new Date().toISOString(),
        ...this.info, connections: this.connection, reconnects: this.reconnects, errors: this.errors,
        counts: this.counts, assets: this.assets.length, book_assets: this.bookAssets.length,
        assets_with_snapshot: this.bookAssets.length - missing.length, missing_initial_snapshots: missing,
        no_side_filter: this.filterStats, suspensions: this.suspensions,
        ...(error && { error: String(error.message ?? error) }),
        connection_details: this.connectionDetails.map(detail => ({
          connection: detail.connection, subscribed: detail.subscribed,
          missing_snapshots: this.bookAssets.filter(id => !detail.snapshots.has(id)),
        })) };
      writeFileSync(join(this.output, 'summary.json'), `${JSON.stringify(summary, null, 2)}\n`, { flag: 'wx' });
      if (error) throw error;
      if (!this.firstOpen) throw new Error('WebSocket never connected');
      return summary;
    })().then(this.resolveDone, this.rejectDone);
    return this.done;
  }
}

async function collect(matches, output, durationSeconds, awake = { active: false }) {
  const segment = new Segment({ matches, output, sink: plainSink(join(output, 'frames.jsonl')),
    info: { requested_duration_seconds: durationSeconds, keep_awake: awake } });
  segment.start();
  const timer = setTimeout(() => segment.stop(), durationSeconds * 1000);
  try { return await segment.done; } finally { clearTimeout(timer); }
}

async function main() {
  parseDuration(process.argv[2]); // validate before discovery
  const leagueName = process.argv[3] ?? 'epl';
  const league = LEAGUES[leagueName];
  if (!league) throw new Error(`Unknown league ${leagueName}; known: ${Object.keys(LEAGUES).join(', ')}`);
  const { matches, warnings } = await discover(league);
  const duration = parseDuration(process.argv[2]); // an end time counts from after discovery
  for (const warning of warnings) console.error(`WARNING: ${warning}`);
  const assets = matches.flatMap(e => e.markets.flatMap(m => m.assets));
  if (!assets.length) throw new Error('No open match-result assets found');
  const output = join('data', `${leagueName}-${new Date().toISOString().replace(/[:.]/g, '-')}`);
  mkdirSync('data', { recursive: true });
  mkdirSync(output, { recursive: false });
  writeFileSync(join(output, 'markets.json'), `${JSON.stringify({ discovered_at: new Date().toISOString(), league: leagueName, matches, warnings }, null, 2)}\n`, { flag: 'wx' });
  const awake = await keepAwake();
  console.log(awake.active ? 'Keeping the computer awake while capturing' : `WARNING: could not keep the computer awake (${awake.reason})`);
  console.log(`Capturing ${matches.length} matches, ${assets.length} assets for ${Math.round(duration)}s ` +
    `(until ${new Date(Date.now() + duration * 1000).toISOString()}) in ${output}`);
  const summary = await collect(matches, output, duration, awake);
  console.log(JSON.stringify(summary, null, 2));
  // Compressed copy for version control; the uncompressed frames.jsonl is git-ignored.
  const frames = join(output, 'frames.jsonl');
  await pipeline(createReadStream(frames), createGzip({ level: 9 }), createWriteStream(`${frames}.gz`, { flags: 'wx' }));
  if (summary.no_side_filter.unmirrored_changes) {
    console.error(`WARNING: ${summary.no_side_filter.unmirrored_changes} price changes had no mirrored Yes/No counterpart`);
  }
  if (summary.missing_initial_snapshots.length || summary.errors || warnings.length || summary.no_side_filter.unmirrored_changes ||
      summary.connection_details.some(detail => !detail.subscribed || detail.missing_snapshots.length)) process.exitCode = 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(error => { console.error(error); process.exitCode = 1; });
}
