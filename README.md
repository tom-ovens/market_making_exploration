# Premier League and NBA order-book capture

Collects public Polymarket match-result order books (Premier League and NBA) without placing orders or using credentials. Requires Node.js 22 or newer.

```powershell
node collect.mjs
```

The default capture is 300 seconds; `node collect.mjs 30` captures for 30 seconds, and `node collect.mjs 2026-12-22T00:00:00+01:00` until that time. A second argument picks the league: `node collect.mjs 600 nba`. Discovery happens before the timer starts. For continuous capture on a server, see [Always-on capture on a server](#always-on-capture-on-a-server). Run `node --test` for the focused tests.

Discovery pages through open Premier League events, selects main match events and their open `moneyline` markets, and subscribes to both Yes and No assets for home win, draw and away win. For the NBA, each game has a single `moneyline` market whose two outcomes are the team names; spreads, totals and player props are excluded. Other sports markets are excluded. The list is fixed at startup; newly opened markets are not added mid-capture. `markets.json` maps match, market, condition, outcome, and asset IDs and records discovery warnings.

**Only one book per market is stored**: Yes for a Yes/No market (EPL), the first listed team for an NBA game. `markets.json` marks it with `"book": true` (captures made before that flag store Yes). Below, Yes means the stored book and No the other outcome. Each No book is the mirror of its Yes book: a Yes bid (p, size) is a No ask (1 − p, size) and a Yes ask is a No bid. This was verified on the 2026-12-20 captures, with every level matching after every message. The collector still subscribes to both tokens, because trades are reported once, on whichever token traded. Before writing, it drops No `book` snapshots and No entries in `price_change` events, and keeps `last_trade_price` and all other messages for both outcomes. To put a No trade on the Yes side, a No BUY at p is a Yes SELL at 1 − p with the same size. For each dropped No change, the collector checks that a mirrored Yes change exists in the same event (same sequence, opposite side, same size, complementary price). Any change without one is counted as `unmirrored_changes` in `summary.json` under `no_side_filter`, and makes the run exit with an error.

Each run gets a separate folder under `data`. `frames.jsonl` stores each complete WebSocket message as its original `raw` string (or, when No book data was removed, the re-serialized remainder, marked `filtered: true`; frames left empty are not written), along with UTC `recv_ts`, monotonic nanoseconds, a frame sequence and connection number. A message may contain an array of events. It includes `book`, `price_change`, `last_trade_price`, other received messages and PONGs. Connection lifecycle records and `summary.json` document reconnects, errors, counts and assets missing a snapshot per connection. Ordering is by `frame_seq` and then array position; receive timestamps reflect local receipt, not exchange time.

A reconnect creates a data gap: discard the preceding book state and wait for a fresh `book` for each asset. The capture cannot recover events missed before startup or during disconnects, and snapshots alone do not prove a gap-free feed. Check sequence fields when available. This is aggregated L2 data, not individual order history; `last_trade_price` contains only trade notifications delivered by the feed.

## Always-on capture on a server

`service.mjs` captures continuously, for as long as it runs. It keeps one WebSocket stream per league and cuts it into segments of about an hour. Each segment is an ordinary capture folder (`markets.json`, `frames.jsonl.gz`, `summary.json`), so the reconstruction, the backtesters and the notebooks read it unchanged:

```
data/live/<league>/<UTC day>/<league>-<start time>/
```

Every 5 minutes it asks Polymarket which games are open. A new segment starts when the current one is an hour old, or at once when new games appear, because a subscription cannot be extended. The new segment connects first, and the old one stops only once the new one has a snapshot of every book. So there is no hole between segments, only a few seconds that are in both. Games that finish are dropped at the next segment. The frames are written gzipped and flushed every 10 s: if the process dies, the current segment is readable up to its last flush and has no `summary.json`. Settings are environment variables, described at the top of `service.mjs`.

Try it locally with short segments: `$env:SEGMENT_MINUTES=1; $env:CHECK_SECONDS=30; node service.mjs` (stop with Ctrl+C).

**Installing on a server** (Ubuntu 22.04 or 24.04, 2 vCPU / 4 GB is plenty; rent it in a country where accessing Polymarket is allowed):

```bash
# as root on the server
apt-get update && apt-get install -y git
git clone https://github.com/tom-ovens/market_making_exploration.git /opt/market_making_exploration
bash /opt/market_making_exploration/deploy/setup.sh
```

`deploy/setup.sh` installs Node.js 22 and chrony (clock sync), creates a `capture` user that owns the repository and the data, writes the settings to `/etc/polymarket-capture.env`, and installs and starts the `polymarket-capture` systemd service, which restarts by itself after a crash or a reboot. Useful commands:

```bash
journalctl -u polymarket-capture -f          # live log: segments, warnings, a status line every 5 minutes
systemctl restart polymarket-capture         # after changing /etc/polymarket-capture.env
cd /opt/market_making_exploration && sudo -u capture git pull && systemctl restart polymarket-capture   # update the code
du -sh /opt/market_making_exploration/data/live/*                                                       # data size
```

**Monitoring**: create a free check on healthchecks.io (period 5 minutes), put its ping URL in `HEALTHCHECK_URL` in `/etc/polymarket-capture.env` and restart. The service pings it every 5 minutes, or pings `<url>/fail` when a league with open games received nothing for 60 s or less than 2 GB of disk is left. Healthchecks.io emails you on a failure or when the pings stop (server down).

**Fetching the data** to this PC (Windows includes `scp`):

```powershell
scp -r root@<server-ip>:/opt/market_making_exploration/data/live/nba/2026-12-23 data/live/nba/
```

`data/live/` is git-ignored: a season is several GB, too much for git.

## Version control

GitHub rejects files over 100 MB, so only small or compressed files are committed. After a successful capture, the collector also writes `frames.jsonl.gz`. That compressed copy is committed and the uncompressed `frames.jsonl` is git-ignored: a 2-hour capture shrinks from 247 MB to about 12 MB. The `reconstructed/` folders are git-ignored too, because they can be rebuilt from the raw frames. If a capture fails before the collector compresses it, compress it manually with `gzip -k -9 frames.jsonl`.

## Reconstructing the book

```powershell
node reconstruct.mjs data\epl-2026-12-20T11-15-16-597Z
```

Replace the path with the capture to analyze. It reads `frames.jsonl`, or `frames.jsonl.gz` when the uncompressed file is absent. The command creates a new `reconstructed` subdirectory and refuses to overwrite an existing one. It reconstructs Yes books only. No snapshots and changes, which are still present in captures made before the Yes-only filter, are ignored and counted as `ignored_no_snapshots` and `ignored_no_changes`.

- `book_states.jsonl`: full reconstructed L2 bids (descending) and asks (ascending) after every snapshot and each asset's updates in a price-change event. Prices and sizes remain decimal strings.
- `top_of_book.csv`: one row per reconstructed state with match and outcome metadata, best prices and sizes, spread, midpoint, timestamps and quality flags. Best prices, spread and midpoint are numeric approximations rounded to 12 decimal places. Empty bid or ask gives a null spread and midpoint.
- `reconstruction_summary.json`: coverage and quality checks. Trades remain in the original `frames.jsonl`.

Import `asset_id`, condition IDs and monotonic nanoseconds as text: asset IDs are too large for spreadsheet or JavaScript number precision.

Rows are ordered by `frame_seq`, `event_index`, then `change_index` (the first change for that asset in the event). Changes to one asset within the same event are applied together. Rows are event-driven, not evenly sampled: averages over rows are **not** time-weighted. Use monotonic receive times and capture start/end when computing time-weighted metrics, and don't extrapolate before an asset's first snapshot or across a disconnect.

The reconstruction starts at the first snapshot for each asset, replaces level sizes rather than adding them, and discards previous state on reconnect. A same-epoch backward sequence is ignored; jumps, epoch changes, missing cursors and disagreements with reported best quotes are flagged and remain flagged until a snapshot. Later snapshots at the same cursor are compared to prior full depth; disagreement is flagged. Snapshot cursors that advance are counted, but cannot prove what happened between events. `quality_flags` identify observed issues, not proof of completeness: initial snapshots may be cached, sequence semantics and clock alignment matter, and missing events or feed errors cannot always be detected. Last-trade prices are not used to mutate the book. Feed updates may include linked Yes/No liquidity; don't treat both as independent flow.

References: [Market channel](https://docs.polymarket.com/api-reference/wss/market), [market discovery](https://docs.polymarket.com/market-data/discover-markets), [V2 asset identifiers](https://docs.polymarket.com/migrate/polymarket-v2/api-integrations).

## Backtesting

```powershell
node backtest.mjs data\epl-2026-12-20T12-14-02-650Z offset=0 size=100 max_inventory=500 latency_ms=250 stop_before_kickoff_s=0
```

All parameters are optional; the values above are the defaults. Results go to `<capture>/backtests/<label>/`: `summary.json` (totals and per-market results) and `fills.csv` (one row per simulated fill). Both are git-ignored and can be regenerated.

The backtester replays the capture in order, rebuilds the Yes books, and simulates our own resting limit orders on every Yes book. Our orders are virtual: they are not in the recorded book, so they cannot change what other traders did.

**Strategy** (`strategies.mjs`, `quoteAtTouch`): quote `size` shares at the best bid and best ask, or `offset` ticks behind them. Re-quote after every book update or fill. Stop adding to a side once the position would exceed `max_inventory` shares. Stop quoting at kickoff (or `stop_before_kickoff_s` seconds before it). Keeping the same price keeps the order and its queue position; any other change cancels it and places a new order at the back of the queue. A negative Yes position is equivalent to holding No.

**Fill model.** An order is filled at its own limit price, in one of three ways:
- `queue`: a trade prints at our price. It first consumes the displayed size that was ahead of us when we joined, and any excess fills us.
- `through`: a trade prints at a worse price than ours. It would have hit us first.
- `cross`: the book shows an opposite order at or through our price. On the exchange it would have matched us.

Queue position: on joining, everything displayed at our price is ahead of us. Cancellations are assumed to come from behind us, so our queue estimate only shrinks when the whole level drops below it (pessimistic).

**Latency.** Placements and cancels take effect `latency_ms` after the decision (default 250 ms). An order is fillable until its cancel arrives. An order that would cross the spread when it arrives is rejected (post-only).

**Accounting.**
- `spread_pnl`: the edge at fill, (mid − price) × size for buys and the opposite for sells.
- `inventory_pnl`: everything else, i.e. the mark-to-mid change of the position.
- `pnl`: cash plus final position × final mid.
- `markout_Ns`: the mid N seconds after a fill compared with the fill price, per share. Negative values mean the price moved against us (adverse selection).
- Fees are taken as 0: every trade in the 2026-12-20 capture reports `fee_rate_bps` 0.

**Limits.**
- Data and gaps: L2 data only, with no individual orders. Trades reported by the feed may be incomplete. After a reconnect, our orders are dropped and no fills are assumed during the gap.
- Order handling: the queue model ignores hidden priority rules, our trades don't affect anyone else's behaviour, and there is no minimum order size or tick-size change.
- Sample: results from one 2-hour sample are dominated by noise.

## Python backtester and notebooks

`mm/` is a Python port of the backtester. It gives exactly the same fills as `backtest.mjs`; this was checked on the 2-hour capture at 0 and 250 ms latency, and with quoting continued after kickoff. Use it for analysis in notebooks. Requires Python 3.10+ and `pip install -r requirements.txt`.

```python
from mm import load_events, run_backtest, quote_at_touch
capture = load_events('data/epl-2026-12-20T12-14-02-650Z')   # parse the capture once (~5 s)
result = run_backtest(capture, quote_at_touch(size=100), latency_ms=250)   # ~3 s per run
```

- **`result.summary()`:** the totals.
- **`result.markets`, `result.fills`, `result.tops`:** pandas tables with one row per market, per fill, and per book update.
- **`result.equity()` and `result.equity_by_market()`:** PnL over time; `equity()` also splits it into spread and inventory PnL.
- **`result.markout_curve()`:** average markout per share by horizon and fill reason.

`mm/liquidity.py` measures liquidity:
- `sample_books(capture)` reads every Yes book on a fixed 5-second clock (spread, size at best, depth within 5¢ of the mid, whole book in USD).
- `trades(capture)` lists every trade, with its dollar volume at the price of the token actually traded.
- `market_table` gives per-market totals, and `phase_table` compares pre-match, the last 15 minutes before kickoff and in-play, per minute of observed data.

`load_events` also detects data gaps: no message at all, not even a heartbeat reply, for over 30 seconds. They are listed in `capture.gaps` and excluded from the liquidity measures. The 2026-12-20 2-hour capture has one, from 13:16 to 13:45 UTC: the PC went into standby, and the collector could not notice because its timers were suspended too. Keep the computer awake during captures.

A strategy is any function `strategy(ctx) -> (bid, ask)` returning `Quote(price, size)` or `None` for each side; see `mm/strategies.py`.

Notebooks:
- `notebooks/01_baseline_touch.ipynb` walks through the baseline: PnL over time, PnL per market, one market with its fills, markouts, parameter sweeps, and a template for writing your own strategy.
- `notebooks/02_liquidity.ipynb` explores liquidity: data coverage, displayed depth vs traded volume per market and in total, totals over time, and pre-match vs last 15 minutes vs in-play for the matches that kicked off during the capture.
- `notebooks/03_liquidity_chelsea_villa.ipynb` runs the same analysis on the 21 December evening capture (3.3 h, no gaps), which covers Chelsea vs Aston Villa from 80 minutes before kickoff to the final whistle: prices, trades per minute and depth over the match, before vs during, per market, and in-play in 10-minute windows.
- `notebooks/04_live_epl_nba.ipynb` explores the first 24 hours from the capture server (`data/live`, downloaded with `scp`; see [Always-on capture on a server](#always-on-capture-on-a-server)). Part A: Premier League markets before kickoff (liquidity by distance to the match, a matchday being listed, when people trade). Part B: NBA liquidity by time to tip-off, then the 3 games of the night before, during and after play. `mm.live.load_live` joins a league's hourly segments into one timeline and caches the measures of each segment.

Run the Python tests with `python -m unittest discover -s test`.
