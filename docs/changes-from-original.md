# The original version compared with this one

The original version is commit `fe14737` ("working CLI Prototype built"). Everything since then is in
the git history on top of it:

| Commit | What it did |
|---|---|
| Restructure the project and add the API for a web UI | Clean-up, shared packages, checked settings, new endpoints, cluster controller, upload engine, crash test |
| Make uploads robust to brief connection failures on macOS | `127.0.0.1` instead of `localhost`, retries with a pause, clear error messages |
| Name the compose containers dfs-postgres and dfs-redis | Docker container names |
| Add the web UI | The first frontend |
| Redesign the web UI around the upload, crash and repair flow | The current frontend |
| Separate backend, frontend and shared code; rewrite the README | This folder layout and documentation |

The storage logic itself is the same as in the original: the hash ring, tickets and receipts, the write
quorum, safe chunk writes, download failover, heartbeats and repair. All 135 original tests still pass
unchanged.

## Bugs fixed

| Problem in the original | Effect | Fix |
|---|---|---|
| The ring file was `Hashring.js` but imported as `HashRing.js` | Worked on macOS; on Linux and in Docker the Master could not start | File renamed to match |
| `WRITE_QUORUM` could be set larger than `REPLICAS` | Every upload would fail, with no hint why | Settings are checked at startup |
| Uploads used `localhost` on macOS | Occasional failed copies in the first burst of parallel uploads | `127.0.0.1` everywhere, and retries with a short pause |
| A failed upload hid the reason for each failed copy | Hard to diagnose | Every failed copy shows its error |

## Where every original file went

| Original | Now |
|---|---|
| `master/src/ring/Hashring.js` | `backend/master/src/domain/ring/HashRing.js` |
| `master/src/ring/Experiment.js` | `backend/master/src/domain/ring/experiment.js` (`npm run ring:experiment`) |
| `master/src/placement.js`, `quorum.js`, `manifest.js`, `heartbeat.js`, `repairPlan.js` | `backend/master/src/domain/` |
| `master/src/monitor.js`, `repairCycle.js`, `copyChunk.js` | `backend/master/src/services/` |
| `master/src/health.js` | `backend/master/src/services/nodeHealth.js` |
| `master/src/repair.js` | `backend/master/src/services/repair.js` |
| `master/src/db.js`, `redis.js` | `backend/master/src/infra/` |
| `master/src/uploadInit.js` + `complete.js` | `backend/master/src/routes/upload.js` |
| `master/src/download.js` (manifest) | `backend/master/src/routes/files.js`, with the new file list and replica map |
| `master/src/heartbeatRoute.js` | `backend/master/src/routes/heartbeat.js` |
| `master/src/replicationRoute.js` and the node list in `server.js` | `backend/master/src/routes/admin.js` |
| `master/src/server.js` | `backend/master/src/app.js` (the API) and `server.js` (wiring only) |
| `master/db/schema.sql` | `backend/master/db/schema.sql`, without the users table; `reset.js` added |
| `master/src/tickets/ticket.js` and `storage-node/src/ticket.js` (two copies) | `shared/common/src/tickets.js` (one copy) |
| `storage-node/src/server.js` | `backend/storage-node/src/server.js`, with the write logic moved to `chunkStore.js` |
| `storage-node/src/replicate.js`, `heartbeat.js` | `backend/storage-node/src/` |
| Tests next to the code (`*.test.js`, `test.js`) | `backend/*/test/`, `shared/*/test/` |
| `client/upload.mjs`, `download.mjs` | `cli/upload.js`, `download.js` (the logic is in `shared/client-core`) |
| `scripts/repair-integration-test.mjs` | `tests/repair-integration.test.js` |
| `scripts/smoke-test.mjs` | `scripts/e2e/smoke.js` |
| `scripts/bench-streams.sh`, `measure-detection.mjs`, `measure-recovery.mjs` | `scripts/bench/` (they use the cluster controller instead of `lsof` and `kill`) |
| `scripts/start-nodes.sh`, `start-node.sh` | `backend/cluster-controller/` (`npm run nodes`) |
| `scripts/test-all.sh` | `scripts/test-all.js` (`npm test`) |
| The long teaching comments in the code | `docs/learning-notes.md` |
| The long README | `README.md` and the files in `docs/` |

## Removed

`.DS_Store` files, `storage-node/small.txt`, the per-folder `package-lock.json` files (now one at the root),
the `users` table and `files.user_id`, and the placeholder user in three routes.

## Added

| Added | Purpose |
|---|---|
| `frontend/` | The web interface |
| `shared/client-core/` | Upload and download engine with live events; runs in the browser and in Node; the crash test |
| `backend/cluster-controller/` | Stop and start nodes over HTTP |
| `backend/master/src/config.js`, `backend/storage-node/src/config.js` | Every setting in one place, checked at startup |
| `backend/master/src/services/eventLog.js` | The live event list the frontend shows |
| `backend/master/src/domain/views.js` | The replica map and node summary for the new endpoints |
| `scripts/e2e/stop-start.js` | The crash test from the command line |
| `docker-compose.yml`, `.env.example`, `.editorconfig`, `.prettierrc.json` | Infrastructure and code style |
| `docs/` | Architecture, API, development, design decisions, benchmarks, learning notes, this file |

## API changes

- New on the Master: `GET /api/files`, `GET /api/files/:id`, `GET /api/admin/events`, `GET /api/admin/config`.
- New on each node: `GET /stats`.
- New service: the cluster controller's `/nodes` endpoints.
- Changed: `GET /api/admin/nodes` returns camelCase fields plus heartbeat, chunk and byte counts
  (`last_heartbeat` is now `lastCameAliveAt`, with the same meaning).
- Added fields only: `upload-init` returns `writeQuorum`; `complete` returns `confirmedNodes` per chunk.
- All servers answer CORS requests, so the frontend can call them from the browser.
