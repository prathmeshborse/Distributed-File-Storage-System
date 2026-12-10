# Distributed File Storage System

A scaled-down implementation of a GFS/HDFS-style distributed file store, with a web interface that lets you watch it work. Files are split into chunks, spread across storage nodes with consistent hashing, replicated three times, verified with SHA-256, and repaired automatically when a node dies.

It runs on one machine and has no login, by design: the algorithms are real implementations, while the hardware and network are simulated with local processes. See [Known limitations](#known-limitations).

![The web interface after a node crashed during an upload and its missing copies were repaired](docs/images/web-ui.png)

---

## Contents

1. [What it does](#what-it-does)
2. [Architecture](#architecture)
3. [How it works](#how-it-works)
4. [Project structure](#project-structure)
5. [Tech stack](#tech-stack)
6. [Running it](#running-it)
7. [Using it](#using-it)
8. [Tests](#tests)
9. [Benchmarks and experiments](#benchmarks-and-experiments)
10. [From the original version to this one](#from-the-original-version-to-this-one)
11. [Known limitations](#known-limitations)
12. [Roadmap](#roadmap)
13. [Documentation](#documentation)
14. [References](#references)

---

## What it does

| Feature | Details |
|---|---|
| Chunked storage | Files are cut into 5 MB chunks; each chunk is identified by its SHA-256 fingerprint |
| Placement | A consistent hash ring with 150 virtual nodes per node picks 3 different nodes for every chunk |
| Replication with a write quorum | The client sends each chunk to its 3 nodes in parallel; a file is saved once every chunk has 2 confirmed copies |
| Signed permissions | Every read, write and copy needs a short-lived HMAC ticket for exactly one operation on one chunk on one node; nodes return signed receipts |
| Verified downloads | Every chunk is checked against its fingerprint; a missing or corrupt copy is skipped and the next one tried |
| Failure detection | Nodes send heartbeats every 5 s; the Master marks a silent node dead after about 14 s |
| Self-repair | Chunks with missing copies are copied node to node, after a 60 s grace period for nodes that are only restarting |
| Web interface | Watch every copy land, crash a node mid-upload, and see the repair, with a plain-language explanation at every step |
| Crash test | One click (or `npm run e2e:stop-start`) crashes a node mid-upload, restarts it, and checks 7 things |

---

## Architecture

```mermaid
flowchart LR
    UI["Frontend<br/>(browser)"] -- "metadata and tickets" --> M["Master"]
    CLI["Command line"] -- "metadata and tickets" --> M
    M --> PG[("PostgreSQL<br/>files, chunks,<br/>chunk_locations, nodes")]
    M --> R[("Redis<br/>heartbeats")]
    UI == "chunk bytes, direct" ==> N["Storage nodes 1-5"]
    CLI == "chunk bytes, direct" ==> N
    N -. "signed heartbeats" .-> M
    N -. "repair copies, node to node" .-> N
    K["Cluster controller<br/>(dev only)"] -. "start / stop" .-> N
    UI -. "Stop / Start buttons" .-> K
```

| Component | Role |
|---|---|
| **Master** (`backend/master`, :3000) | Decides where chunks go, issues tickets, checks the write quorum, keeps metadata in PostgreSQL, detects failures and runs repair. File bytes never pass through it. |
| **Storage nodes** (`backend/storage-node`, :4001-4005) | Store and serve chunks after checking tickets and fingerprints, copy chunks from each other for repair, send heartbeats. They know nothing about files. |
| **Cluster controller** (`backend/cluster-controller`, :4100) | Dev only: runs the five nodes as processes and stops or starts them over HTTP, so a node can be crashed on purpose. |
| **Frontend** (`frontend`, :5173) | The web interface. Uploads and downloads run in the browser, straight to the nodes. |
| **Command line** (`cli`) | `npm run upload` and `npm run download`, using the same engine as the frontend. |
| **PostgreSQL** | Durable source of truth: files, chunks, nodes, and which node holds which copy. |
| **Redis** | Soft state only: one expiring key per node heartbeat. Safe to lose; it refills within seconds. |

---

## How it works

**Upload.** The client hashes every chunk and asks the Master where they go. The Master picks 3 nodes per chunk on the hash ring, records the copies as `pending`, and returns a signed ticket for each. The client sends the bytes directly to the nodes; each node checks the ticket and the fingerprint, writes the chunk safely (temp file, fsync, atomic rename) and returns a signed receipt. The client hands the receipts to the Master, which saves the file only if every chunk has at least 2 verified copies.

**Download.** The Master lists each chunk's committed copies on alive nodes, with a read ticket for each. The client fetches every chunk, checks its fingerprint, and moves to the next copy if a node is down or returns damaged data. The file appears only when every chunk is verified.

**Failure and repair.** A crashed node stops sending heartbeats; its Redis key expires, and the Master marks it dead about 14 seconds after the crash. Every 5 seconds the Master looks for chunks with fewer than 3 healthy copies. Copies on a node that died less than 60 seconds ago still count, in case it is only restarting. After that, the Master tells a healthy node to copy the chunk directly from another node, and records the copy once its receipt checks out.

Diagrams and details for each flow: [docs/architecture.md](docs/architecture.md).

---

## Project structure

```text
.
├── backend/
│   ├── master/                 the Master
│   │   ├── db/                 schema.sql, reset.js
│   │   ├── src/
│   │   │   ├── server.js       wiring only
│   │   │   ├── app.js          the HTTP API
│   │   │   ├── config.js       every setting, checked at startup
│   │   │   ├── routes/         upload, files, heartbeat, admin
│   │   │   ├── domain/         pure logic: hash ring, placement, quorum, manifest, heartbeats, repair plan
│   │   │   ├── services/       failure monitor, repair loop, node-to-node copy, event log
│   │   │   └── infra/          PostgreSQL, Redis
│   │   └── test/
│   ├── storage-node/           server.js, chunkStore.js (the safe write path), replicate.js, heartbeat.js
│   └── cluster-controller/     dev only: runs the 5 nodes, stop/start over HTTP
├── frontend/                   the web interface (React, Vite, Tailwind CSS)
│   ├── src/components/         page sections
│   ├── src/lib/                what to show: grid cells, the "Happening now" sentence, polling
│   └── test/
├── shared/
│   ├── common/                 used everywhere: tickets, cluster layout, CORS, settings reader, test runner
│   └── client-core/            upload/download engine with live events (browser and Node), crash test
├── cli/                        upload.js, download.js
├── scripts/                    test-all.js, e2e/ (smoke, stop-start), bench/ (detection, recovery, streams)
├── tests/                      cross-service integration test
├── docs/
└── docker-compose.yml          PostgreSQL and Redis only
```

All packages are npm workspaces: one `npm install` at the root sets up everything.

---

## Tech stack

| Technology | Used for |
|---|---|
| **Node.js, Express 5** | The Master and storage nodes. Streams with backpressure keep memory flat for large chunks. |
| **PostgreSQL** | Durable metadata with transactions and constraints. |
| **Redis** | Heartbeat keys with an expiry. |
| **HMAC-SHA256 tickets** | Permission for one operation on one chunk on one node, with an expiry. Also used for receipts and heartbeats. |
| **React, Vite, Tailwind CSS** | The frontend. |
| **Fetch and Web Crypto** | The shared upload/download engine, so the same code runs in the browser and in Node. |
| **Docker (Compose)** | Runs PostgreSQL and Redis. |
| **npm workspaces, Prettier** | One install for every package; one code style. |

---

## Running it

Requirements: Node.js 20.19 or newer, and Docker (on macOS, Colima or Docker Desktop).

**Once:**

```bash
npm install            # every package
npm run infra:up       # PostgreSQL (dfs-postgres) and Redis (dfs-redis) in Docker
npm run db:reset       # create the tables (erases existing metadata)
npm test               # 202 tests, no servers needed
```

**Every time, in three terminals:**

```bash
npm run nodes          # cluster controller + 5 storage nodes (ports 4001-4005)
npm run master         # the Master on :3000; wait about 20 s before crashing nodes
npm run web            # the frontend on http://127.0.0.1:5173 (opens in your browser)
```

**When you are done:** Ctrl+C in each terminal, then `npm run infra:down`.

All commands and settings: [docs/development.md](docs/development.md).

---

## Using it

### In the browser

1. **Upload a file.** Choose any file and set the speed to Slow, which pauses before each chunk.
2. **Break a node.** While the chunks are landing, press **Stop** on a node. Its copies turn red, the node card says the Master has not noticed yet, and the upload still succeeds because each chunk only needs 2 of its 3 copies.
3. **Watch it heal.** About 14 seconds later the Master marks the node offline. Press **Start** to bring it back; the repair loop fills the missing copies in amber.

The **Happening now** panel explains each moment in plain words. **Run the crash test** does all of this automatically and checks the result.

### On the command line

```bash
npm run upload -- myfile.bin --delay-ms 500      # prints a file id; --events shows every step
npm run download -- <file id> myfile.out
npm run e2e:stop-start                            # the crash test, with pass/fail per check
curl -X POST http://127.0.0.1:4100/nodes/node-3/stop     # crash a node by hand
curl http://127.0.0.1:3000/api/admin/nodes               # watch the Master notice
```

Every endpoint: [docs/api.md](docs/api.md).

---

## Tests

```bash
npm test
```

202 tests in 16 files, none needing a database or running servers: the hash ring, placement, write quorum and receipt forgery, manifests, heartbeats and the failure monitor, repair planning, the safe write path, node-to-node copy, the controller, the upload/download engine against fake servers, the frontend's grid and narration logic, and the real repair cycle against real node code.

End-to-end checks against the running system: `npm run e2e:smoke` and `npm run e2e:stop-start`.

---

## Benchmarks and experiments

Everything runs on one laptop, so these are relative measurements, not production figures.

| Measurement | Result |
|---|---|
| Hash ring balance, 150 virtual nodes, 10 nodes, 100,000 keys | Busiest node 8.7% over its fair share; removing a node moves 10.4% of keys (plain `hash % N` moves 89.9%) |
| Bytes the client sends per upload | 3.0x the file size at 3 replicas |
| Failure detection, kill to marked dead | 12.0, 13.9, 14.5 s (median 13.9); 14.4 s and 17 s in later runs |
| Full recovery after killing a node | 85.8 s (60 s of it is the grace period); 77 s in a later run |
| Crash test: node killed mid-upload and restarted | Upload succeeded; the missing copies were repaired 2 to 5 s after the upload finished; download byte-identical. Passed 7 of 7 checks on every run |

Setups, more measurements and every live failure experiment: [docs/benchmarks-and-experiments.md](docs/benchmarks-and-experiments.md).

---

## From the original version to this one

The [original version](https://github.com/prathmeshborse/Distributed-File-Storage-System/tree/fe1473793f94f4b1d21cf4d80ab1bbf8c04931d9) (commit `fe14737`, "working CLI Prototype built") had the whole storage system working from the command line. Every one of its algorithms is unchanged; what changed is how the project is organised and what you can do with it.

| | Original | Now |
|---|---|---|
| Storage logic (ring, tickets, quorum, safe writes, download failover, heartbeats, repair) | Built and tested | The same code and the same 135 tests |
| Interface | Command line only | A web interface plus the command line, sharing one upload/download engine |
| Seeing a failure | `lsof`, `kill` and log reading | Stop / Start buttons, a live grid of every copy, and a plain-language explanation |
| Crash testing | By hand | One click, or `npm run e2e:stop-start`, with 7 automatic checks |
| API for a frontend | Upload, download, node status | Also: file list, per-chunk replica map, node storage stats, live event log, settings, CORS |
| Starting the nodes | Shell scripts | `npm run nodes` (the cluster controller) |
| Folders | 25 files in one Master folder; scripts mixed with tests | `backend/`, `frontend/`, `shared/`; Master split into routes, domain logic, services, infra |
| Shared code | The ticket code copied into two places | One `shared/common` package via npm workspaces |
| Settings | Read in many files, never checked | One checked `config.js` per service: bad values stop it at startup |
| Running on Linux / Docker | The Master would not start (file-name casing) | Works; tested on Linux and macOS |
| Database | Included a placeholder user | No users table (no login, by design) |
| Docker | PostgreSQL and Redis started by hand | `docker-compose.yml`, `npm run infra:up` |
| Tests | 135 tests; one suite failed on Linux | 202 tests, all passing |
| Documentation | One long README | This README plus `docs/` |

The full list of what moved where, and why: [docs/changes-from-original.md](docs/changes-from-original.md).

---

## Known limitations

| Limitation | What would change at larger scale |
|---|---|
| The Master and the single PostgreSQL instance are single points of failure | A replicated Master with leader election and a replicated metadata store |
| Everything runs on one machine: no independent hardware failure, no real network faults | A multi-machine deployment, with fault injection such as Toxiproxy |
| No login, by design: the project runs on one machine | JWT authentication and per-user authorization |
| The Master and all nodes share one HMAC secret, so one compromised node could forge tickets | Asymmetric signatures (Ed25519): the Master signs, nodes only hold the public key |
| Client fan-out multiplies the client's upload by the replica count (3.0x measured) | Pipelined replication, as in HDFS and GFS |
| Full replication costs 3x storage | Erasure coding for cold data |
| A dead node is still offered to clients for about 14 s, until it is detected | Faster heartbeats, at the cost of more false alarms; failover and the write quorum absorb it meanwhile |
| A corrupt chunk stays marked `committed` until a client happens to read it | A background scrubber that re-hashes stored chunks |
| When a dead node returns after repair, some chunks keep 4 copies | Excess-replica cleanup, as HDFS does |
| Rejected or abandoned uploads leave chunk files and `uploading` rows behind | A background job that expires stale uploads and removes orphans |
| Tickets last 5 minutes, so a very long transfer would need fresh ones | The client asks the Master for fresh tickets mid-transfer |
| The frontend's event list lives in the Master's memory and starts empty after a restart | A small events table |
| No encryption at rest or in transit | Encrypted volumes and TLS between all components |

---

## Roadmap

Done:

- [x] Consistent hash ring with virtual nodes, measured
- [x] Signed tickets, signed receipts, and a 2-of-3 write quorum
- [x] Parallel upload and download with SHA-256 verification and failover
- [x] Heartbeat failure detection with a fail-static monitor
- [x] Automatic re-replication with a grace period and a throttle
- [x] Live failure experiments
- [x] Clean structure: backend, frontend, shared; checked settings; npm workspaces
- [x] Web interface with live replica grid, crash controls and plain-language narration
- [x] Automatic crash test (browser and command line)
- [x] Docker Compose for PostgreSQL and Redis

Possible next steps:

- [ ] Integrity scrubber, excess-replica cleanup, abandoned-upload cleanup
- [ ] Docker Compose for the whole cluster
- [ ] Resumable uploads and fresh tickets for long transfers
- [ ] Pipelined replication and erasure coding
- [ ] Prioritized repair and hedged reads

---

## Documentation

| Document | Contents |
|---|---|
| [docs/architecture.md](docs/architecture.md) | Components, upload/download/repair flows with diagrams, data model, code layout |
| [docs/api.md](docs/api.md) | Every endpoint of the Master, the nodes and the controller; the event log; upload events |
| [docs/development.md](docs/development.md) | Commands, configuration, the test files, where new code goes |
| [docs/design-decisions.md](docs/design-decisions.md) | Why each major choice was made |
| [docs/benchmarks-and-experiments.md](docs/benchmarks-and-experiments.md) | Measurements and live failure experiments |
| [docs/changes-from-original.md](docs/changes-from-original.md) | The original version compared with this one, file by file |
| [docs/learning-notes.md](docs/learning-notes.md) | Long explanations: streaming writes, tickets, the hash ring |
| [frontend/README.md](frontend/README.md) | How the web interface is put together |

---

## References

- Ghemawat, Gobioff, Leung. *The Google File System* (SOSP 2003)
- DeCandia et al. *Dynamo: Amazon's Highly Available Key-value Store* (SOSP 2007)
- Apache HDFS architecture documentation
- Karger et al. *Consistent Hashing and Random Trees* (1997)
