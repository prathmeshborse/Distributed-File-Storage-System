# Distributed File Storage System

A scaled-down implementation of a GFS/HDFS-style distributed file store. Files are split into chunks, spread across storage nodes with consistent hashing, replicated three times, verified with SHA-256, and repaired automatically when a node dies.

It runs on one machine, with no login: the algorithms are real implementations, while the hardware and network are simulated with local processes.

```mermaid
flowchart LR
    C["Client<br/>web UI, CLI"] -- "metadata and tickets" --> M["Master"]
    M --> PG[("PostgreSQL")]
    M --> R[("Redis<br/>heartbeats")]
    C == "chunk bytes, direct" ==> N["Storage nodes 1-5"]
    N -. "signed heartbeats" .-> M
    N -. "repair copies, node to node" .-> N
    K["Cluster controller<br/>(dev only)"] -. "start / stop" .-> N
```

The Master handles only metadata; file bytes flow directly between clients and nodes. Every upload needs 2 of 3 copies confirmed with signed receipts, a dead node is detected in about 14 seconds, and missing copies are re-created after a 60-second grace period.

## Status

| Part | Status |
|---|---|
| Chunk storage, hash ring, signed tickets and receipts, 2-of-3 write quorum | Done |
| Parallel upload and download with verification and failover | Done |
| Heartbeat failure detection, automatic re-replication | Done |
| API for a web UI: CORS, file list, replica map, node stats, event log, config | Done |
| Cluster controller: stop and start nodes over HTTP | Done |
| Stop/start-mid-upload scenario test | Done |
| Web UI: live replica grid, stop/start buttons, activity feed, crash test button | Done |
| Integrity scrubber, excess-replica and abandoned-upload cleanup | Not built |

## Quick start

Requirements: Node.js 20+, Docker (for PostgreSQL and Redis).

```bash
npm install            # one install for every package
npm run infra:up       # PostgreSQL + Redis in Docker
npm run db:reset       # create the tables (erases existing metadata)
```

Then, in three terminals:

```bash
npm run nodes          # cluster controller + 5 storage nodes (ports 4001-4005)
npm run master         # the Master on :3000 (wait ~20 s warm-up before killing nodes)
npm run web            # the web UI on http://127.0.0.1:5173 (opens in your browser)
```

In the UI: choose a file, set the speed to Slow, press Upload, and press Stop on a node while the
chunks are landing. Its copies turn red, the upload still succeeds, and after you press Start the
repair loop fills the gaps in gold. Or press Run crash test to do all of that automatically.

Try it:

```bash
mkdir -p testdata && head -c 52428800 /dev/urandom > testdata/demo.bin
npm run upload -- testdata/demo.bin                     # prints a file id
npm run download -- <file id> testdata/demo.out
cmp testdata/demo.bin testdata/demo.out && echo IDENTICAL

curl -X POST localhost:4100/nodes/node-3/stop           # crash a node
curl localhost:3000/api/admin/nodes                     # watch the Master notice
curl -X POST localhost:4100/nodes/node-3/start          # bring it back

npm run e2e:stop-start                                  # the whole crash-mid-upload test, checked
npm test                                                # all unit and integration tests
```

## Project structure

```text
.
├── master/                  the Master
│   ├── db/                  schema.sql, reset.js
│   ├── src/
│   │   ├── server.js        wiring only
│   │   ├── app.js           the HTTP API
│   │   ├── config.js        every setting, checked at startup
│   │   ├── routes/          upload, files, heartbeat, admin
│   │   ├── domain/          pure logic: ring, placement, quorum, manifest, heartbeat, repair plan, views
│   │   ├── services/        monitor, repair loop, chunk copy, event log
│   │   └── infra/           PostgreSQL, Redis
│   └── test/
├── storage-node/            a storage node: server.js, chunkStore.js, replicate.js, heartbeat.js
├── packages/
│   ├── common/              shared: tickets, CORS, cluster layout, settings reader, test runner
│   └── client-core/         upload/download engine with events (Node and browser), scenario
├── cluster-controller/      dev only: runs the 5 nodes, stop/start over HTTP
├── web/                     the web UI (React + Vite)
├── cli/                     upload.js, download.js
├── scripts/                 test-all.js, e2e/, bench/
├── tests/                   cross-package integration test
├── docs/
└── docker-compose.yml       PostgreSQL and Redis only
```

## Documentation

| Document | Contents |
|---|---|
| [docs/architecture.md](docs/architecture.md) | Components, upload/download/repair flows, data model, known limitations |
| [docs/api.md](docs/api.md) | Every endpoint of the Master, the nodes and the controller, the event log, upload events |
| [docs/design-decisions.md](docs/design-decisions.md) | Why each major choice was made |
| [docs/benchmarks-and-experiments.md](docs/benchmarks-and-experiments.md) | Measurements and live failure experiments |
| [docs/development.md](docs/development.md) | Commands, configuration, tests, where new code goes |
| [docs/learning-notes.md](docs/learning-notes.md) | Long explanations: streaming writes, tickets, the hash ring |

## References

- Ghemawat, Gobioff, Leung. *The Google File System* (SOSP 2003)
- DeCandia et al. *Dynamo: Amazon's Highly Available Key-value Store* (SOSP 2007)
- Apache HDFS architecture documentation
- Karger et al. *Consistent Hashing and Random Trees* (1997)
