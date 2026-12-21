import { createReadStream, createWriteStream, mkdirSync, openSync, writeSync, closeSync, writeFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { pipeline } from 'node:stream/promises';
import { createGzip } from 'node:zlib';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const API = 'https://gamma-api.polymarket.com';
const WS = 'wss://ws-subscriptions-clob.polymarket.com/ws/market';
const MATCH_SLUG = /^epl-[^-]+-[^-]+-\d{4}-\d{2}-\d{2}$/;

function arrayField(value, label) {
  const parsed = typeof value === 'string' ? JSON.parse(value) : value;
  if (!Array.isArray(parsed)) throw new Error(`Invalid ${label}`);
  return parsed;
}

export function selectMatches(events) {
  const matches = [];
  const warnings = [];
  const seenAssets = new Set();
  for (const event of events) {
    if (!MATCH_SLUG.test(event.slug ?? '') || event.closed || !event.active) continue;
    const markets = event.markets.filter(m => m.sportsMarketType === 'moneyline');
    const open = markets.filter(m => m.active && !m.closed && m.acceptingOrders && m.enableOrderBook);
    if (markets.length !== 3 || open.length !== 3) {
      warnings.push(`${event.slug}: expected 3 open moneyline markets, found ${open.length} of ${markets.length}`);
    }
    if (!open.length) continue;
    const selected = open.map(m => {
      const outcomes = arrayField(m.outcomes, `${m.id} outcomes`);
      const ids = m.version === 'v2' ? arrayField(m.positionIds, `${m.id} positionIds`)
        : m.version === 'v1' ? arrayField(m.clobTokenIds, `${m.id} clobTokenIds`)
          : (() => { throw new Error(`Unsupported market version ${m.version} for ${m.id}`); })();
      if (outcomes.length !== 2 || !outcomes.includes('Yes') || !outcomes.includes('No') ||
          ids.length !== 2 || ids.some(id => typeof id !== 'string' || !/^\d+$/.test(id))) {
        throw new Error(`Invalid outcomes or asset IDs for market ${m.id}`);
      }
      const assets = ids.map((id, i) => {
        if (seenAssets.has(id)) throw new Error(`Duplicate asset ID ${id}`);
        seenAssets.add(id);
        return { asset_id: id, outcome: outcomes[i] };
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

async function discover() {
  const events = [];
  const seen = new Set();
  const limit = 20;
  for (let offset = 0; ; offset += limit) {
    const response = await fetch(`${API}/events?tag_id=306&closed=false&limit=${limit}&offset=${offset}&order=id&ascending=true`, {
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
  return selectMatches(events);
}

// The No book mirrors the Yes book: a Yes level (p, s) is a No level (1 - p, s) on the opposite side.
// Only Yes books are stored; trades and other messages are kept for both outcomes.
export const BOOK_OUTCOME = 'Yes';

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
    const timer = setTimeout(() => resolve({ active: false, reason: 'helper did not answer' }), 20000);
    child.on('error', error => { clearTimeout(timer); resolve({ active: false, reason: error.message }); });
    child.stdout.on('data', data => {
      clearTimeout(timer);
      resolve(String(data).includes('awake') ? { active: true, pid: child.pid } : { active: false, reason: String(data).trim() });
    });
    child.unref();
  });
}

async function collect(matches, output, durationSeconds, awake = { active: false }) {
  const assets = matches.flatMap(e => e.markets.flatMap(m => m.assets.map(a => a.asset_id)));
  if (!assets.length) throw new Error('No open match-result assets found');
  const bookAssets = matches.flatMap(e => e.markets.flatMap(m => m.assets.filter(a => a.outcome === BOOK_OUTCOME)
    .map(a => a.asset_id)));
  const noToYes = new Map();
  for (const market of matches.flatMap(e => e.markets)) {
    const yes = market.assets.find(a => a.outcome === BOOK_OUTCOME);
    for (const other of market.assets.filter(a => a !== yes)) noToYes.set(other.asset_id, yes.asset_id);
  }
  const filterStats = newFilterStats();
  const fd = openSync(join(output, 'frames.jsonl'), 'wx');
  const counts = {};
  const allSnapshots = new Set();
  const connectionDetails = [];
  let connection = 0;
  let frame = 0;
  let reconnects = 0;
  let errors = 0;
  let firstOpen = false;
  let ws;
  let heartbeat;
  let retry;
  let connectTimeout;
  let endTimer;
  let watchdog;
  let completed = false;
  const suspensions = [];
  const start = Date.now();
  const end = start + durationSeconds * 1000;
  const write = record => writeSync(fd, `${JSON.stringify(record)}\n`);
  const stamp = () => ({ recv_ts: new Date().toISOString(), recv_monotonic_ns: process.hrtime.bigint().toString() });
  const status = (kind, fields = {}) => write({ kind, ...stamp(), connection, ...fields });

  return await new Promise((resolve, reject) => {
    function finish(error) {
      if (completed) return;
      completed = true;
      clearInterval(heartbeat);
      clearTimeout(retry);
      clearTimeout(connectTimeout);
      clearTimeout(endTimer);
      clearInterval(watchdog);
      try {
        if (ws && ws.readyState < WebSocket.CLOSING) ws.close();
        const missing = bookAssets.filter(id => !allSnapshots.has(id));
        status('capture_end', { counts, missing_initial_snapshots: missing, reconnects, errors, no_side_filter: filterStats,
          suspensions });
        closeSync(fd);
        const summary = { started_at: new Date(start).toISOString(), ended_at: new Date().toISOString(),
          requested_duration_seconds: durationSeconds, connections: connection, reconnects, errors,
          counts, assets: assets.length, book_outcome: BOOK_OUTCOME, book_assets: bookAssets.length,
          assets_with_snapshot: bookAssets.length - missing.length, missing_initial_snapshots: missing,
          no_side_filter: filterStats, keep_awake: awake, suspensions, connection_details: connectionDetails.map(detail => ({
            connection: detail.connection, subscribed: detail.subscribed,
            missing_snapshots: bookAssets.filter(id => !detail.snapshots.has(id)),
          })) };
        writeFileSync(join(output, 'summary.json'), `${JSON.stringify(summary, null, 2)}\n`, { flag: 'wx' });
        if (error) reject(error);
        else if (!firstOpen) reject(new Error('WebSocket never connected'));
        else resolve(summary);
      } catch (writeError) { reject(writeError); }
    }
    function connect() {
      if (completed || Date.now() >= end) return finish();
      connection++;
      const current = new WebSocket(WS);
      ws = current;
      const connectionSnapshots = new Set();
      const detail = { connection, subscribed: false, snapshots: connectionSnapshots };
      connectionDetails.push(detail);
      let lastReceived = Date.now();
      status('connecting');
      connectTimeout = setTimeout(() => {
        errors++;
        status('connection_timeout');
        current.close();
      }, 15000);
      current.addEventListener('open', () => {
        clearTimeout(connectTimeout);
        if (completed) return current.close();
        firstOpen = true;
        current.send(JSON.stringify({ type: 'market', assets_ids: assets, initial_dump: true, level: 2 }));
        detail.subscribed = true;
        lastReceived = Date.now();
        status('subscribed', { assets: assets.length });
        heartbeat = setInterval(() => {
          if (current.readyState !== WebSocket.OPEN) return;
          if (Date.now() - lastReceived > 30000) {
            errors++;
            status('heartbeat_timeout');
            current.close();
          } else current.send('PING');
        }, 10000);
      });
      current.addEventListener('message', event => {
        const received = stamp();
        lastReceived = Date.now();
        try {
          if (typeof event.data !== 'string') throw new Error('Unexpected binary WebSocket frame');
          const raw = filterFrame(event.data, noToYes, filterStats);
          if (raw === null) return;
          write({ kind: 'frame', ...received, connection, frame_seq: ++frame,
            ...(raw !== event.data && { filtered: true }), raw });
          countFrame(raw, counts, connectionSnapshots);
          for (const id of connectionSnapshots) allSnapshots.add(id);
        } catch (error) {
          errors++;
          finish(error);
        }
      });
      current.addEventListener('error', () => {
        if (!completed) { errors++; status('websocket_error'); }
      });
      current.addEventListener('close', event => {
        clearTimeout(connectTimeout);
        clearInterval(heartbeat);
        if (completed) return;
        status('disconnected', { code: event.code, reason: event.reason, snapshots: connectionSnapshots.size });
        if (Date.now() >= end) return finish();
        reconnects++;
        retry = setTimeout(connect, Math.min(2000, Math.max(0, end - Date.now())));
      });
    }
    try {
      status('capture_start', { requested_duration_seconds: durationSeconds, keep_awake: awake });
      endTimer = setTimeout(() => finish(), durationSeconds * 1000);
      // If the computer slept anyway (lid closed, power button), timers stop; on waking the clock has jumped.
      // Record the gap and reconnect, so the books restart from fresh snapshots instead of stale state.
      let lastTick = Date.now();
      watchdog = setInterval(() => {
        const now = Date.now();
        if (now - lastTick > 30000) {
          errors++;
          suspensions.push({ from: new Date(lastTick).toISOString(), to: new Date(now).toISOString(),
            seconds: Math.round((now - lastTick) / 1000) });
          status('suspended', { seconds: Math.round((now - lastTick) / 1000) });
          if (ws && ws.readyState === WebSocket.OPEN) ws.close();
        }
        lastTick = now;
      }, 5000);
      connect();
    } catch (error) { finish(error); }
  });
}

async function main() {
  parseDuration(process.argv[2]); // validate before discovery
  const { matches, warnings } = await discover();
  const duration = parseDuration(process.argv[2]); // an end time counts from after discovery
  for (const warning of warnings) console.error(`WARNING: ${warning}`);
  const assets = matches.flatMap(e => e.markets.flatMap(m => m.assets));
  if (!assets.length) throw new Error('No open match-result assets found');
  const output = join('data', `epl-${new Date().toISOString().replace(/[:.]/g, '-')}`);
  mkdirSync('data', { recursive: true });
  mkdirSync(output, { recursive: false });
  writeFileSync(join(output, 'markets.json'), `${JSON.stringify({ discovered_at: new Date().toISOString(), book_outcome: BOOK_OUTCOME, matches, warnings }, null, 2)}\n`, { flag: 'wx' });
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
