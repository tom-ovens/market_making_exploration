// Always-on capture, meant to run as a service on a server (see deploy/).
//
// One WebSocket stream per league, cut into segments of about an hour. Each segment is an ordinary capture
// folder (markets.json, frames.jsonl.gz, summary.json), so reconstruct.mjs, backtest.mjs and the Python
// package read it like any other capture:
//
//   data/live/<league>/<UTC day>/<league>-<start time>/
//
// Every few minutes the service asks Polymarket which games are open. It starts a new segment when the
// current one is old enough, or at once when new games appear (a subscription cannot be extended). The new
// segment connects first and the old one stops only once the new one has a snapshot of every book, so there
// is no hole between segments, only a few seconds that are in both. If the process dies, the gzip file of the
// current segment is readable up to its last flush (every 10 s) and the segment has no summary.json.
//
// Settings (environment variables):
//   LEAGUES             leagues to capture, comma separated (default epl,nba; see LEAGUES in collect.mjs)
//   DATA_DIR            where to write (default data/live)
//   SEGMENT_MINUTES     segment length (default 60)
//   CHECK_SECONDS       how often to look for new games and segments due (default 300)
//   HEALTHCHECK_URL     optional URL pinged every 5 minutes when all is well, and <url>/fail when not
//                       (healthchecks.io style). Not well: a league with open games received nothing for
//                       60 s, or less than MIN_FREE_GB of disk is left.
//   MIN_FREE_GB         default 2
import { mkdirSync, statfsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { LEAGUES, Segment, bookMaps, discover, gzipSink } from './collect.mjs';

const log = (...parts) => console.log(new Date().toISOString(), ...parts);

// What to do with a league after a discovery: nothing, stop (no open games), or start a new segment.
export function plan({ current, bookAssets, now, segmentMs }) {
  if (!bookAssets.length) return current ? { action: 'stop', reason: 'no open games' } : { action: 'none' };
  if (!current) return { action: 'start', reason: 'start' };
  const known = new Set(current.bookAssets);
  const added = bookAssets.filter(id => !known.has(id)).length;
  if (added) return { action: 'start', reason: `${added} new markets` };
  if (now - current.startedAt >= segmentMs) return { action: 'start', reason: 'scheduled' };
  return { action: 'none' };
}

export function segmentDir(dataDir, league, date) {
  const iso = date.toISOString();
  return join(dataDir, league, iso.slice(0, 10), `${league}-${iso.replace(/[:.]/g, '-')}`);
}

class LeagueCapture {
  constructor(name, settings) {
    this.name = name;
    this.league = LEAGUES[name];
    if (!this.league) throw new Error(`Unknown league ${name}; known: ${Object.keys(LEAGUES).join(', ')}`);
    this.settings = settings;
    this.current = null;
    this.busy = false;
    this.warnings = new Set();
  }

  async check() {
    if (this.busy || this.closed) return;
    this.busy = true;
    try {
      let found;
      try { found = await discover(this.league); } catch (error) {
        log(this.name, 'discovery failed, keeping the current segment:', error.message);
        return;
      }
      for (const warning of found.warnings) if (!this.warnings.has(warning)) log(this.name, 'WARNING', warning);
      this.warnings = new Set(found.warnings);
      const { bookAssets } = bookMaps(found.matches);
      const next = plan({ current: this.current, bookAssets, now: Date.now(), segmentMs: this.settings.segmentMs });
      if (next.action === 'stop') {
        log(this.name, 'no open games, stopping');
        const previous = this.current;
        this.current = null;
        await previous.stop().catch(() => {});
      } else if (next.action === 'start' && !this.closed) await this.rotate(found, next.reason);
    } catch (error) {
      log(this.name, 'check failed:', error.stack ?? error);
    } finally { this.busy = false; }
  }

  async rotate({ matches, warnings }, reason) {
    const output = segmentDir(this.settings.dataDir, this.name, new Date());
    mkdirSync(output, { recursive: true });
    writeFileSync(join(output, 'markets.json'), `${JSON.stringify({ discovered_at: new Date().toISOString(),
      league: this.name, matches, warnings }, null, 2)}\n`, { flag: 'wx' });
    const segment = new Segment({ matches, output, sink: gzipSink(join(output, 'frames.jsonl.gz')),
      info: { league: this.name, reason } });
    segment.done.catch(error => {
      log(this.name, 'segment failed:', error.message, output);
      if (this.current === segment) {
        this.current = null;
        setTimeout(() => this.check(), 5000);
      }
    });
    segment.start();
    const complete = await segment.ready;
    const previous = this.current;
    this.current = segment;
    log(this.name, `segment started (${reason}): ${matches.length} games, ${segment.bookAssets.length} books`,
      complete ? '' : '(some books had no snapshot after 30 s)', output);
    if (previous) await previous.stop().catch(() => {});
    if (this.closed) await segment.stop().catch(() => {}); // shut down while this segment was connecting
  }

  healthy(now) {
    if (!this.current) return true;
    return now - Math.max(this.current.lastReceived, this.current.startedAt) < 60000;
  }

  async close() {
    this.closed = true;
    if (this.current) await this.current.stop().catch(() => {});
  }
}

async function ping(url, problems) {
  try {
    await fetch(problems.length ? `${url.replace(/\/$/, '')}/fail` : url,
      { method: 'POST', body: problems.join('\n') || 'ok', signal: AbortSignal.timeout(10000) });
  } catch (error) { log('health ping failed:', error.message); }
}

async function main() {
  const settings = {
    dataDir: process.env.DATA_DIR || join('data', 'live'),
    segmentMs: Number(process.env.SEGMENT_MINUTES || 60) * 60000,
    checkMs: Number(process.env.CHECK_SECONDS || 300) * 1000,
    minFreeBytes: Number(process.env.MIN_FREE_GB || 2) * 2 ** 30,
  };
  const names = (process.env.LEAGUES || 'epl,nba').split(',').map(n => n.trim()).filter(Boolean);
  const leagues = names.map(name => new LeagueCapture(name, settings));
  mkdirSync(settings.dataDir, { recursive: true });
  log(`capturing ${names.join(', ')} into ${settings.dataDir}, segments of ${settings.segmentMs / 60000} min,` +
    ` checking every ${settings.checkMs / 1000} s`);

  const checkAll = () => Promise.all(leagues.map(l => l.check()));
  await checkAll();
  const checker = setInterval(checkAll, settings.checkMs);

  const health = setInterval(() => {
    const now = Date.now();
    const problems = leagues.filter(l => !l.healthy(now)).map(l => `${l.name}: no data for 60 s`);
    const { bavail, bsize } = statfsSync(settings.dataDir);
    const free = bavail * bsize;
    if (free < settings.minFreeBytes) problems.push(`only ${(free / 2 ** 30).toFixed(1)} GB of disk left`);
    log('status', leagues.map(l => `${l.name}: ${l.current ? `${l.current.frame} frames, ${l.current.reconnects} reconnects`
      : 'idle'}`).join('; '), `| ${(free / 2 ** 30).toFixed(1)} GB free`, problems.length ? `| PROBLEMS: ${problems.join('; ')}` : '');
    if (process.env.HEALTHCHECK_URL) ping(process.env.HEALTHCHECK_URL, problems);
  }, 5 * 60000);

  let stopping = false;
  const shutdown = async signal => {
    if (stopping) return;
    stopping = true;
    log(`${signal}: closing segments`);
    clearInterval(checker);
    clearInterval(health);
    await Promise.all(leagues.map(l => l.close()));
    log('stopped');
    process.exit(0);
  };
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(error => { console.error(error); process.exit(1); });
}

