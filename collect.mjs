import { mkdirSync, openSync, writeSync, closeSync, writeFileSync } from 'node:fs';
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

async function collect(matches, output, durationSeconds) {
  const assets = matches.flatMap(e => e.markets.flatMap(m => m.assets.map(a => a.asset_id)));
  if (!assets.length) throw new Error('No open match-result assets found');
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
  let completed = false;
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
      try {
        if (ws && ws.readyState < WebSocket.CLOSING) ws.close();
        const missing = assets.filter(id => !allSnapshots.has(id));
        status('capture_end', { counts, missing_initial_snapshots: missing, reconnects, errors });
        closeSync(fd);
        const summary = { started_at: new Date(start).toISOString(), ended_at: new Date().toISOString(),
          requested_duration_seconds: durationSeconds, connections: connection, reconnects, errors,
          counts, assets: assets.length, assets_with_snapshot: assets.length - missing.length,
          missing_initial_snapshots: missing, connection_details: connectionDetails.map(detail => ({
            connection: detail.connection, subscribed: detail.subscribed,
            missing_snapshots: assets.filter(id => !detail.snapshots.has(id)),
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
          const raw = event.data;
          write({ kind: 'frame', ...received, connection, frame_seq: ++frame, raw });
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
      status('capture_start', { requested_duration_seconds: durationSeconds });
      endTimer = setTimeout(() => finish(), durationSeconds * 1000);
      connect();
    } catch (error) { finish(error); }
  });
}

async function main() {
  const duration = Number(process.argv[2] ?? 300);
  if (!Number.isFinite(duration) || duration <= 0) throw new Error('Duration must be a positive number of seconds');
  const { matches, warnings } = await discover();
  for (const warning of warnings) console.error(`WARNING: ${warning}`);
  const assets = matches.flatMap(e => e.markets.flatMap(m => m.assets));
  if (!assets.length) throw new Error('No open match-result assets found');
  const output = join('data', `epl-${new Date().toISOString().replace(/[:.]/g, '-')}`);
  mkdirSync('data', { recursive: true });
  mkdirSync(output, { recursive: false });
  writeFileSync(join(output, 'markets.json'), `${JSON.stringify({ discovered_at: new Date().toISOString(), matches, warnings }, null, 2)}\n`, { flag: 'wx' });
  console.log(`Capturing ${matches.length} matches, ${assets.length} assets for ${duration}s in ${output}`);
  const summary = await collect(matches, output, duration);
  console.log(JSON.stringify(summary, null, 2));
  if (summary.missing_initial_snapshots.length || summary.errors || warnings.length ||
      summary.connection_details.some(detail => !detail.subscribed || detail.missing_snapshots.length)) process.exitCode = 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(error => { console.error(error); process.exitCode = 1; });
}
