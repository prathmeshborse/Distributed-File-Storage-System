# Development

## Commands

All from the project root.

| Command | What it does |
|---|---|
| `npm install` | Installs everything for every package (npm workspaces) |
| `npm run infra:up` / `infra:down` | Start / stop PostgreSQL and Redis in Docker |
| `npm run db:reset` | Recreate all tables. **Erases all file metadata** |
| `npm run master` | The Master on :3000 |
| `npm run nodes` | The cluster controller on :4100, which starts the five nodes on :4001-4005 |
| `npm run web` | The web UI (Vite dev server) on http://127.0.0.1:5173 |
| `npm run web:build` | A production build of the UI in `web/dist` |
| `npm run upload -- <file> [--streams 4] [--delay-ms 0] [--events] [--json]` | Upload a file |
| `npm run download -- <fileId> <out> [--streams 4] [--force] [--json]` | Download a file |
| `npm test` | Every unit and integration test (no database or servers needed) |
| `npm run e2e:smoke` | One small chunk through upload-init, nodes, complete |
| `npm run e2e:stop-start` | Crash a node mid-upload, restart it, verify repair and the download |
| `npm run measure:detection -- node-2` | Time from kill to "marked dead" |
| `npm run measure:recovery -- node-3` | Time from kill to "every chunk has 3 copies again" |
| `npm run bench:streams -- 200 3` | Upload throughput for 1, 2, 4, 8 parallel streams |
| `npm run ring:experiment` | Hash ring balance and key movement simulation |
| `npm run format` / `format:check` | Prettier |

## Configuration

Every setting has a default, so nothing is required locally. Each service reads its settings once,
in `master/src/config.js` and `storage-node/src/config.js`, and refuses to start with a clear list
if any value is invalid (for example `WRITE_QUORUM` larger than `REPLICAS`).

| Variable | Default | Used by | Meaning |
|---|---|---|---|
| `TICKET_SECRET` | `dev-secret` | both | Shared HMAC secret; must be identical everywhere. Development default only |
| `REPLICAS` / `WRITE_QUORUM` | 3 / 2 | Master | Copies per chunk, and confirmations needed. Quorum may not exceed replicas |
| `TICKET_TTL_SECONDS` | 300 | Master | How long upload and download tickets last |
| `HEARTBEAT_TTL_SECONDS` | 16 | Master | How long a heartbeat key lives in Redis |
| `MONITOR_INTERVAL_MS` / `WARMUP_MS` | 3000 / 20000 | Master | Monitor loop interval, and the start-up warm-up |
| `REPAIR_GRACE_SECONDS` | 60 | Master | How long a dead node's copies still count |
| `REPAIR_INTERVAL_MS` / `REPAIR_MAX_COPIES` | 5000 / 10 | Master | Repair pass interval, copies per pass |
| `EVENT_LOG_SIZE` | 1000 | Master | Events kept for `/api/admin/events` |
| `DATABASE_URL`, `REDIS_URL` | local defaults | Master | Connection addresses |
| `HEARTBEAT_INTERVAL_MS` | 5000 | nodes | How often a node sends a heartbeat |
| `FSYNC` | true | nodes | Set `false` only to measure the cost of durability |
| `MAX_CHUNK_BYTES` | 16 MiB | nodes | Largest chunk a node accepts |
| `MASTER_URL` | `http://localhost:3000` | nodes, CLI | Where the Master is |
| `CORS_ORIGIN` | `*` | all | Which browser origin may call the APIs |
| `NO_AUTOSTART` | unset | controller | Start the controller without starting the nodes |

## Tests

```bash
npm test
```

`scripts/test-all.js` finds every `*.test.js` file and runs it. Each file uses the tiny runner in
`packages/common/src/testing.js` (`test(name, fn)` and `await done()`); tests run one at a time.

| File | Covers |
|---|---|
| `master/test/hashRing.test.js` | Ring lookup, wraparound, distinct replicas, removal |
| `master/test/placement.test.js` | `upload-init` validation and placement |
| `master/test/quorum.test.js` | Receipt verification and the write quorum, including forgery |
| `master/test/manifest.test.js` | Manifest building and replica rotation |
| `master/test/heartbeat.test.js` | Heartbeat verification, status decisions, fail-static monitor |
| `master/test/repair.test.js` | Repair planning, the cycle, the loop, avoiding unreachable nodes |
| `master/test/api-support.test.js` | Config validation, event log, replica map and node views |
| `packages/common/test/tickets.test.js` | Signing, expiry, tampering, wrong scope |
| `packages/common/test/common.test.js` | Receipts, heartbeats, CORS, settings reader, cluster layout matches `schema.sql` |
| `packages/client-core/test/engine.test.js` | Upload and download engines against fake servers: events, quorum, failover |
| `storage-node/test/chunkStore.test.js` | The safe write path: hash check, size limit, no leftovers |
| `storage-node/test/replicate.test.js` | Node-to-node copy over real HTTP and files |
| `cluster-controller/test/controller.test.js` | Process supervision and the controller API, with fake processes |
| `web/test/replicaGrid.test.js` | How upload events and the Master's view become grid cells |
| `tests/repair-integration.test.js` | The real repair cycle against real storage-node handlers |

The end-to-end scripts in `scripts/e2e/` need PostgreSQL, Redis, the Master and the controller running.

## Adding code

- A decision (who gets what, is this valid, what changed) goes in `master/src/domain/` as a pure
  function with a test next to the others in `master/test/`.
- `routes/` and `services/` only connect domain functions to PostgreSQL, Redis and HTTP.
- New settings go in the service's `config.js`, with a range check.
- Anything both the Master and the nodes need goes in `packages/common`.
- Run `npm run format` before committing.
