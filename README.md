# Premier League order-book capture

Collects public Polymarket match-result order books without placing orders or using credentials. Requires Node.js 22 or newer.

```powershell
node collect.mjs
```

The default capture is 300 seconds; `node collect.mjs 30` captures for 30 seconds. Discovery happens before the timer starts. Run `node --test` for the focused tests.

Discovery pages through open Premier League events, selects main match events and their open `moneyline` markets, and subscribes to both Yes and No assets for home win, draw and away win. Other sports markets are excluded. The list is fixed at startup; newly opened markets are not added mid-capture. `markets.json` maps match, market, condition, outcome, and asset IDs and records discovery warnings.

**Only Yes books are stored.** Each No book is the mirror of its Yes book: a Yes bid (p, size) is a No ask (1 − p, size) and a Yes ask is a No bid. This was verified on the 2026-12-20 captures, with every level matching after every message. The collector still subscribes to both tokens, because trades are reported once, on whichever token traded. Before writing, it drops No `book` snapshots and No entries in `price_change` events, and keeps `last_trade_price` and all other messages for both outcomes. To put a No trade on the Yes side, a No BUY at p is a Yes SELL at 1 − p with the same size. For each dropped No change, the collector checks that a mirrored Yes change exists in the same event (same sequence, opposite side, same size, complementary price). Any change without one is counted as `unmirrored_changes` in `summary.json` under `no_side_filter`, and makes the run exit with an error.

Each run gets a separate folder under `data`. `frames.jsonl` stores each complete WebSocket message as its original `raw` string (or, when No book data was removed, the re-serialized remainder, marked `filtered: true`; frames left empty are not written), along with UTC `recv_ts`, monotonic nanoseconds, a frame sequence and connection number. A message may contain an array of events. It includes `book`, `price_change`, `last_trade_price`, other received messages and PONGs. Connection lifecycle records and `summary.json` document reconnects, errors, counts and assets missing a snapshot per connection. Ordering is by `frame_seq` and then array position; receive timestamps reflect local receipt, not exchange time.

A reconnect creates a data gap: discard the preceding book state and wait for a fresh `book` for each asset. The capture cannot recover events missed before startup or during disconnects, and snapshots alone do not prove a gap-free feed. Check sequence fields when available. This is aggregated L2 data, not individual order history; `last_trade_price` contains only trade notifications delivered by the feed.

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
