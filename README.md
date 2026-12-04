# Distributed File Storage System

A scaled-down implementation of a GFS/HDFS-style distributed file store. Files are split into chunks, spread across storage nodes with consistent hashing, replicated three times, verified with SHA-256, and repaired automatically when a node dies.

It runs on one machine: the algorithms are real implementations, while the hardware and network are simulated with local processes. See [Known Limitations](#known-limitations).

**Status:** the core system is built and tested: upload with a write quorum, download with failover, heartbeat failure detection, and automatic re-replication. Login, a web UI and Docker Compose for the whole cluster are not built. See [Project Status](#project-status).

---

## Table of Contents

1. [Overview](#overview)
2. [Project Status](#project-status)
3. [Architecture](#architecture)
4. [How It Works](#how-it-works)
5. [Key Design Decisions](#key-design-decisions)
6. [Tech Stack](#tech-stack)
7. [Data Model](#data-model)
8. [API](#api)
9. [Repository Structure](#repository-structure)
10. [Running Locally](#running-locally)
11. [Tests](#tests)
12. [Benchmarks](#benchmarks)
13. [Failure Experiments](#failure-experiments)
14. [Known Limitations](#known-limitations)
15. [Roadmap](#roadmap)
16. [References](#references)

---

## Overview

A single server storing files has three limits: its disk fills up, it is a single point of failure, and its network card caps throughput. This project spreads files over many storage nodes and answers the problems that creates:

- **Where does each piece live?** Consistent hashing with virtual nodes decides placement.
- **What if a machine dies?** Every chunk has 3 copies. Heartbeats detect a dead node, and missing copies are re-created on other nodes.
- **How do we avoid a new bottleneck?** The Master only handles small metadata requests. File bytes flow directly between clients and storage nodes, and repair copies flow directly between storage nodes.
- **How do we keep data correct?** Every chunk is verified with SHA-256 on upload, on download, and on repair. An upload only counts as successful when at least 2 of 3 copies are confirmed with signed receipts.

---

## Project Status

| Component | Status | Evidence |
|---|---|---|
| Storage node: streaming writes, hash check, atomic write, fsync, ticket check, signed receipts | Done | Unit tests, live tests |
| Consistent hash ring with virtual nodes | Done | 12 tests, simulation results below |
| HMAC-signed, expiring, per-node tickets | Done | 10 tests |
| Upload: `upload-init` and `complete` with write quorum (2 of 3) | Done | 30 tests, live failure experiments |
| Download with failover and hash verification | Done | 14 tests, live round trips |
| Heartbeats, failure detection (Redis TTL), fail-static monitor | Done | 20 tests, live experiments |
| Automatic re-replication (grace period, throttle, node-to-node copy) | Done | 28 + 13 + 8 tests, live experiments |
| Command-line client (parallel upload and download) | Done | Live runs |
| Docker Compose for the whole cluster | Not built | PostgreSQL and Redis run in Docker. The Master and nodes run as local processes |
| Login (JWT) | Not built | A fixed placeholder user is used |
| Web UI | Not built | Command-line client only |
| Resumable uploads | Not built | |
| Integrity scrubber, excess-replica cleanup, abandoned-upload cleanup | Not built | See [Known Limitations](#known-limitations) |

---

## Architecture

The core principle is the separation of the **control plane** (metadata, small and cheap) from the **data plane** (file bytes, large and expensive). A 1 GB upload never passes through the Master, so the Master does not become a bandwidth bottleneck.

```mermaid
flowchart LR
    C["Client<br/>command-line scripts"]

    subgraph CP["Control plane"]
        M["Master<br/>Node.js and Express"]
        PG[("PostgreSQL<br/>users, files, chunks,<br/>chunk_locations, nodes")]
        R[("Redis<br/>heartbeat keys with TTL")]
    end

    subgraph DP["Data plane"]
        N1["Storage node 1"]
        N2["Storage node 2"]
        N3["Storage node N"]
    end

    C -- "metadata and tickets" --> M
    M --> PG
    M --> R
    C == "chunk bytes, direct" ==> N1
    C == "chunk bytes, direct" ==> N2
    C == "chunk bytes, direct" ==> N3
    N1 -. "signed heartbeat" .-> M
    N2 -. "signed heartbeat" .-> M
    N3 -. "signed heartbeat" .-> M
    N1 -. "repair copy" .-> N2
```

| Component | Role |
|---|---|
| **Client** | Splits files into 5 MB chunks, hashes each, uploads and downloads in parallel with a bounded worker pool, verifies every chunk, reassembles. |
| **Master** | Validates requests, runs the hash ring, signs expiring tickets, records everything in PostgreSQL, verifies receipts and enforces the write quorum, monitors node health, runs the repair loop. It never touches file bytes. |
| **Storage nodes** | Simple chunk stores: save a chunk, return a chunk, copy a chunk from another node when told to, send heartbeats. They hold no global knowledge. |
| **PostgreSQL** | Durable source of truth: users, files, chunks, nodes, and which node has which chunk. |
| **Redis** | Soft state only: one expiring key per node heartbeat. Safe to lose, it rebuilds within seconds. |

---

## How It Works

### Upload flow

```mermaid
sequenceDiagram
    autonumber
    participant C as Client
    participant M as Master
    participant DB as PostgreSQL
    participant A as Node A
    participant B as Node B

    C->>C: Split into 5MB chunks, SHA-256 each
    C->>M: upload-init with name and chunk hashes
    M->>DB: Create file as uploading, chunk rows, pending locations
    M->>M: Ring over alive nodes picks 3 distinct nodes per chunk
    M-->>C: One signed ticket per chunk per node

    par Chunk to each of its 3 nodes
        C->>A: POST chunk with ticket
        A->>A: Check ticket and hash, write temp file, fsync, rename
        A-->>C: Signed receipt
    and
        C->>B: POST chunk with ticket
        B-->>C: Signed receipt
    end

    C->>M: complete with receipts
    M->>M: Verify receipts, require 2 of 3 per chunk
    M->>DB: Commit confirmed copies, delete unconfirmed, mark file complete
    M-->>C: Result
```

If any chunk has fewer than 2 verified receipts, nothing is committed, the file stays `uploading`, and the client can retry. Chunks that got 2 receipts are recorded as under-replicated, and the repair loop adds the third copy.

### Download flow

```mermaid
sequenceDiagram
    autonumber
    participant C as Client
    participant M as Master
    participant DB as PostgreSQL
    participant A as Node A
    participant B as Node B

    C->>M: GET manifest
    M->>DB: Committed copies on alive nodes
    M-->>C: Chunks with a rotated replica list and get tickets
    C->>A: GET chunk
    A--xC: Node down or corrupt data
    C->>B: GET chunk from the next replica
    B-->>C: Chunk bytes
    C->>C: Verify SHA-256, write at its offset, rename file at the end
```

The client writes to `<output>.partial` and renames it only when every chunk is verified, so a failed download never leaves something that looks like a complete file. The replica list is rotated per chunk so reads spread across nodes instead of always hitting the lowest-numbered one.

### Failure detection and self-healing

```mermaid
flowchart TD
    A["Node sends a signed heartbeat every 5s"] --> B["Master stores a Redis key that expires after 16s"]
    B --> C["Monitor every 3s compares Redis with the nodes table"]
    C --> D{"Heartbeat missing?"}
    D -- no --> A
    D -- yes --> E["Mark node dead in PostgreSQL"]
    E --> F["Repair pass every 5s looks for chunks with fewer than 3 healthy copies"]
    F --> G{"Node dead longer than the 60s grace period?"}
    G -- no --> F
    G -- yes --> H["Ring picks a new node, the target node fetches the chunk from a surviving replica"]
    H --> I["Target verifies the hash and returns a signed receipt"]
    I --> J["Master verifies the receipt and records a committed copy"]
    J --> K{"All chunks at 3 copies?"}
    K -- no --> F
    K -- yes --> L["Healed"]
```

Safety rules built into the loops:

- **Fail static:** if Redis or PostgreSQL cannot be read, the monitor and the repair loop change nothing. "I cannot tell" is never treated as "everything is dead".
- **Warm-up:** for 20 seconds after the Master starts, no node is marked dead, because Redis may simply be empty.
- **Grace period:** a node that died less than 60 seconds ago is expected to return, so its copies still count and no data is moved yet.
- **Throttle:** at most 10 chunk copies per 5-second pass, so repair cannot starve normal traffic.
- **Unreachable targets:** if a repair target stops answering before the Master notices, the pass stops retrying it and avoids it for 30 seconds.

---

## Key Design Decisions

| # | Decision | Choice | Why |
|---|---|---|---|
| 1 | Placement vs. truth | **Placement uses the ring. Reads and repair use `chunk_locations` only.** | The ring's answer depends on current membership. PostgreSQL records where data actually is. The gap between the two (desired vs. actual) is what repair closes. |
| 2 | Hash ring | 150 virtual nodes per node, sorted array, binary search | One point per node gives very uneven load. Virtual nodes average it out and spread a dead node's load across all survivors (measured below). |
| 3 | Replica selection | Walk clockwise until 3 **distinct physical nodes** are found | Adjacent virtual nodes often belong to the same machine. Without the skip, replicas could die together. |
| 4 | Ring key | The chunk hash | Deterministic. Identical chunks always map to the same nodes. |
| 5 | Ring and health | The ring is built from alive nodes only and knows nothing about health | Keeps it a pure, testable function. |
| 6 | Who copies the data on upload | The client sends each chunk to all 3 nodes (fan-out) | Simple, and gives explicit confirmations. Cost: the client uploads 3x the file size (measured). HDFS avoids this by chaining nodes. |
| 7 | Write quorum | 3 copies planned, 2 must be confirmed | One node can fail and uploads still succeed. Fewer than 2 is refused rather than accepted unsafely. |
| 8 | Authorization | HMAC-SHA256 tickets, scoped to one operation, one chunk, one node, with an expiry | Clients talk to nodes directly, so nodes verify requests without calling the Master. |
| 9 | Receipts | Nodes sign a receipt after storing, and the Master verifies it | The Master never trusts a client's claim that a copy exists. |
| 10 | `pending` then `committed` | Intent is recorded first, confirmed later | Reads and repair only trust `committed` copies. |
| 11 | Transactions | `upload-init` is one transaction. `complete` locks the file row (`FOR UPDATE`) | All-or-nothing writes, and no double completion. |
| 12 | Node writes | Temp file, hash check, `fsync`, atomic rename | A half-written or corrupt chunk is never visible. |
| 13 | Heartbeats in Redis | Signed, 5 s interval, 16 s key lifetime, 3 s monitor loop | About 3x the interval, so a node can miss two beats without a false alarm. PostgreSQL is written only when a status changes. |
| 14 | Repair | The target node fetches from a surviving replica. The Master only coordinates | Repair traffic never passes through the Master. |
| 15 | Repair delay | 60 second grace period | Avoids moving data for a node that is only restarting. Cost: a longer window with 2 copies. |

**Why consistent hashing when a central directory exists?** GFS and HDFS place chunks by free space and load, with no hash ring. Consistent hashing is used here as a deterministic, balanced placement policy that needs no per-node load tracking and gives a principled answer for what moves when membership changes (about 1/N of keys). It is not strictly required by this architecture.

**CAP position:** with a write quorum of 2 out of 3, writes stay available with one node down. If fewer than 2 copies can be confirmed, the upload is refused rather than accepted unsafely, so consistency is chosen over availability for that case. Reads fail over to any committed replica.

---

## Tech Stack

| Technology | Used for |
|---|---|
| **Node.js, Express** | Master and storage node HTTP services. Streams with backpressure keep memory flat for large chunks. |
| **PostgreSQL** | Durable metadata with transactions and constraints. |
| **Redis** | Heartbeat keys with an expiry. |
| **HMAC-SHA256 tickets** | Authorization for one operation on one chunk on one node, with an expiry. Also used for receipts and heartbeats. |
| **Docker** | Runs PostgreSQL and Redis. |
| **Node.js scripts** | The command-line client, benchmarks, and fault-injection helpers. |

---

## Data Model

```text
users            (id, email, password_hash, created_at)
nodes            (id, address, status, last_heartbeat, status_changed_at)
files            (id, user_id, filename, total_size, total_chunks, status, created_at)
chunks           (id, file_id, chunk_index, chunk_hash, size)
chunk_locations  (chunk_id, node_id, status, created_at)
```

- `files.status`: `uploading`, `complete`, `failed`.
- `nodes.status`: `alive`, `dead`, `draining`. The monitor writes it only when it changes.
- `nodes.last_heartbeat` is the last time the Master saw the node **come alive**, not the latest heartbeat. The latest beat lives only in Redis.
- `nodes.status_changed_at` tells repair how long a node has been dead.
- `chunk_locations.status`: `pending` (ticket issued), `committed` (a node confirmed it, with a verified receipt), `lost`.
- Locations are rows, not primary and replica columns, so the replica count is flexible and repair is just inserting a row.

---

## API

**Master**

| Method | Endpoint | Purpose |
|---|---|---|
| POST | `/api/files/upload-init` | Validate chunk hashes, choose nodes with the ring, record pending copies, return signed tickets |
| POST | `/api/files/:fileId/complete` | Verify receipts, enforce the write quorum, commit copies |
| GET | `/api/files/:fileId/manifest` | Chunk hashes, sizes, and committed replicas on alive nodes with signed `get` tickets |
| POST | `/api/internal/heartbeat` | Receive a signed heartbeat from a storage node |
| GET | `/api/admin/nodes` | Node list and status |
| GET | `/api/admin/replication` | How many chunks have how many healthy copies |
| GET | `/health` | Master and database check |

**Storage node**

| Method | Endpoint | Purpose |
|---|---|---|
| POST | `/chunks/:hash` | Store a chunk (checks ticket and hash, returns a signed receipt) |
| GET | `/chunks/:hash` | Return a chunk (checks ticket) |
| POST | `/replicate/:hash` | Fetch a chunk directly from another node (only the Master can authorize this) |
| GET | `/health` | Liveness check |

---

## Repository Structure

```text
.
├── master/
│   ├── db/                    schema.sql, seed.sql
│   └── src/
│       ├── server.js, db.js, redis.js
│       ├── uploadInit.js, placement.js          upload-init and ring placement
│       ├── complete.js, quorum.js               complete, receipts and the write quorum
│       ├── download.js, manifest.js             manifest for downloads
│       ├── heartbeatRoute.js, heartbeat.js,     heartbeats and failure detection
│       │   monitor.js, health.js
│       ├── repair.js, repairPlan.js,            automatic re-replication
│       │   repairCycle.js, copyChunk.js
│       ├── replicationRoute.js                  replication health endpoint
│       ├── ring/                                consistent hash ring and its tests
│       └── tickets/                             HMAC tickets and their tests
├── storage-node/
│   └── src/                   server.js, ticket.js, heartbeat.js, replicate.js
├── client/                    upload.mjs, download.mjs
├── scripts/                   start-nodes.sh, start-node.sh, test-all.sh, smoke-test.mjs,
│                              bench-streams.sh, measure-detection.mjs, measure-recovery.mjs,
│                              repair-integration-test.mjs
└── README.md
```

---

## Running Locally

Requirements: Node.js 20 or newer, and Docker (for PostgreSQL and Redis).

**1. Start PostgreSQL and Redis**

```bash
docker run --name dfs-postgres -e POSTGRES_PASSWORD=dfs -e POSTGRES_DB=dfs -p 5432:5432 -d postgres:16
docker run --name dfs-redis -p 6379:6379 -d redis:7
```

**2. Create the tables and the placeholder user**

```bash
docker exec -i dfs-postgres psql -U postgres -d dfs < master/db/schema.sql
docker exec -i dfs-postgres psql -U postgres -d dfs -c "INSERT INTO users (id, email, password_hash) VALUES ('11111111-1111-1111-1111-111111111111', 'test@example.com', 'x') ON CONFLICT DO NOTHING;"
```

`schema.sql` also registers the five storage nodes (`node-1` to `node-5` on ports 4001 to 4005). It drops existing tables, so only run it on a fresh database.

**3. Install dependencies**

```bash
(cd master && npm install)
(cd storage-node && npm install)
```

**4. Start the system** (each in its own terminal, from the project root)

```bash
bash scripts/start-nodes.sh        # five storage nodes
cd master && npm run dev           # the Master
```

Wait about 25 seconds after the Master starts (the warm-up), then check it:

```bash
curl http://localhost:3000/health
curl http://localhost:3000/api/admin/replication
```

**5. Upload and download a file**

```bash
head -c 52428800 /dev/urandom > testdata/demo.bin     # create the folder first: mkdir -p testdata
node client/upload.mjs testdata/demo.bin               # prints a file id
node client/download.mjs <file id> testdata/demo.out
cmp testdata/demo.bin testdata/demo.out && echo IDENTICAL
```

**6. Break something**

```bash
kill $(lsof -ti tcp:4003 -sTCP:LISTEN)                 # kill node-3
node scripts/measure-recovery.mjs node-2               # kill a node and time the healing
bash scripts/start-node.sh 3                           # bring a node back (own terminal)
```

### Configuration

All settings have defaults, so nothing is required to run locally.

| Variable | Default | Meaning |
|---|---|---|
| `TICKET_SECRET` | `dev-secret` | Shared HMAC secret. **Development default only. Set a real secret anywhere else.** |
| `REPLICAS` / `WRITE_QUORUM` | 3 / 2 | Copies per chunk, and confirmations needed. Change them together |
| `HEARTBEAT_INTERVAL_MS` | 5000 | How often a node sends a heartbeat |
| `HEARTBEAT_TTL_SECONDS` | 16 | How long a heartbeat key lives in Redis |
| `MONITOR_INTERVAL_MS` / `WARMUP_MS` | 3000 / 20000 | Monitor loop interval and the start-up warm-up |
| `REPAIR_GRACE_SECONDS` | 60 | How long a dead node's copies still count |
| `REPAIR_INTERVAL_MS` / `REPAIR_MAX_COPIES` | 5000 / 10 | Repair pass interval and the copies allowed per pass |
| `FSYNC` | true | Set `false` on a node only to measure the cost of durability |
| `DATABASE_URL`, `REDIS_URL`, `MASTER_URL` | local defaults | Connection addresses |

---

## Tests

One command runs everything:

```bash
bash scripts/test-all.sh
```

| Suite | Covers | Tests |
|---|---|---|
| `master/src/ring/test.js` | Ring lookup, wraparound, distinct replicas, removal | 12 |
| `master/src/tickets/test.js` | Signing, expiry, tampering, wrong scope | 10 |
| `master/src/placement.test.js` | `upload-init` validation and placement | 13 |
| `master/src/quorum.test.js` | Receipt verification and the write quorum, including forgery | 17 |
| `master/src/manifest.test.js` | Manifest building and replica rotation | 14 |
| `master/src/heartbeat.test.js` | Heartbeat verification, status decisions, fail-static monitor | 20 |
| `master/src/repair.test.js` | Repair planning, the cycle, the loop, avoiding unreachable nodes | 28 |
| `storage-node/src/replicate.test.js` | Node-to-node copy over real HTTP and files | 13 |
| `scripts/repair-integration-test.mjs` | Real repair cycle against real storage-node handlers | 8 |

The logic is kept in small pure functions (the ring, the quorum, the repair planner, the heartbeat decisions) so it can be tested without PostgreSQL or Redis. The SQL and the Express routes are exercised by the live experiments below.

---

## Benchmarks

Everything runs on one laptop, so these are relative measurements, not production figures. Each number comes from a script in this repository.

### Consistent hashing (simulation)

Setup: 10 nodes, 100,000 keys (`chunk-0` to `chunk-99999`), SHA-256 truncated to 32 bits, one node removed for the movement test. Reproduce with `node master/src/ring/experiment.js`. The result is deterministic.

| Virtual nodes per node | Fewest keys on a node | Most keys on a node | Max/min ratio | Busiest node vs. fair share | Keys moved when 1 node is removed |
|---|---|---|---|---|---|
| 1 | 268 | 30,704 | 114.6 | 207% over | 15.0% |
| 10 | 5,372 | 13,792 | 2.57 | 37.9% over | 11.9% |
| 150 | 8,973 | 10,870 | 1.21 | 8.7% over | 10.4% |

A perfect split is 10,000 keys per node. For comparison, plain `hash % N` going from 10 to 9 nodes moves **89.9%** of keys. This measures placement only and says nothing about disk or network behavior.

### System measurements

| Metric | Result | Setup |
|---|---|---|
| Bytes the client sends for an upload | **3.0x** the file size at 3 replicas, 1.0x at 1 replica | The cost of client fan-out |
| Client peak memory | About 429 MiB uploading a 50 MiB file, about 244 MiB uploading a 500 MiB file | `/usr/bin/time -l` on macOS. It does not grow with file size |
| Failure detection time (kill to marked dead) | **12.0, 13.9, 14.5 s** (median 13.9) | 5 s heartbeat, 16 s key lifetime, 3 s monitor loop. 3 runs |
| Full recovery after killing a node | **85.8 s** after the kill | 1 run. The node held 23 chunks (about 115 MiB). 13.8 s detection, 60 s grace period, about 12 s copying. Chunks were under-replicated for 72 s |
| Repair copy rate | At most 10 chunks per 5 s pass (about 10 MiB/s) | The throttle, not the machine, set the speed. Observed passes: 10, 10, 3 chunks |

### Not measured yet

- Upload throughput for 1 stream against several streams at 3 replicas. Early exploratory runs on a single machine were noisy and showed no consistent gain, so no claim is made.
- Upload speed with `fsync` on against off.
- Read distribution before and after replica rotation on the same file. After rotation, the first-choice replicas of a 10-chunk file were spread over 4 of the 5 nodes.
- Recovery time over more than one run, and with different grace periods.

---

## Failure Experiments

Each scenario was run on purpose on the live system, and what actually happened is recorded.

| Scenario | Expected | What actually happened | Fix |
|---|---|---|---|
| `upload-init` with an invalid chunk hash | Rejected before any work | 400 with a clear message, nothing written | None needed |
| `upload-init` with 2 alive nodes but 3 replicas required | Refuse rather than write an under-replicated file | Refused with an error naming the shortfall, nothing written | None needed |
| Error injected in `upload-init` after the inserts, before commit | No partial file left behind | Transaction rolled back, 0 rows in `files`, `chunks` and `chunk_locations` | None needed |
| Storage node request with a missing, wrong-chunk, tampered, or wrong-operation ticket | Rejected without reading the body | 401 with the reason (`malformed`, `wrong chunk`, `bad signature`, `wrong operation`) | None needed |
| Re-upload an already stored chunk | Harmless | Nodes replied 200 `alreadyExisted`, no duplicate files | None needed |
| 1 of 3 target nodes down during an upload | Upload still succeeds, chunk recorded as under-replicated | `complete` returned 200 with 2 confirmed copies, the dead node's pending row was deleted | None needed. Repair restores the third copy |
| 2 of 3 target nodes down during an upload | Quorum fails, nothing falsely committed | `complete` returned 409 (`confirmed: 1, needed: 2`), the file stayed `uploading` and all rows stayed `pending` | None needed. The client may retry |
| Download of an unfinished upload | Not served | 409 `file is uploading, not downloadable` | None needed |
| Client killed in the middle of an upload | Nothing committed or served | File stuck in `uploading`, 0 committed copies, leftover pending rows and chunk files | Abandoned-upload cleanup is future work |
| Download after a storage node is killed | Fail over to another replica | Byte-identical (SHA-256 match). 7 failovers, matching the 7 chunks whose first replica was on the dead node | None needed |
| One stored chunk corrupted on disk, then downloaded | Corrupt copy detected and skipped | Hash check caught it (`corrupt replicas 1`), another replica was used, output byte-identical | The corrupt copy stays marked committed. Needs an integrity scrubber |
| Forged heartbeat | Rejected | 401 `bad signature` | None needed |
| Node status forced to `dead` while its heartbeats continue | Master corrects it | All five nodes returned to `alive` within seconds | None needed |
| Redis stopped | Node statuses must not change | All nodes stayed `alive`, the monitor logged once and resumed when Redis returned | None needed |
| Upload after the Master marked a node dead | No writes to the dead node | `failed node writes 0`, the ring was rebuilt from alive nodes and only the dead node's copies moved elsewhere | None needed |
| Upload right after a kill, before detection | Quorum absorbs the failures | 2 to 4 writes failed (`ECONNREFUSED`), uploads still completed, those chunks ended with 2 copies | Repair restores the third copy (verified byte-identical download) |
| Node killed and stays dead | Detected, then healed after the grace period | Detected after 13.8 s, back to 3 copies for every chunk 85.8 s after the kill | None needed |
| Repair target stops answering before being marked dead | Repair should not keep retrying it | Observed 3 passes of wasted attempts. Now one attempt, then the node is avoided for 30 s (integration test) | Fixed |
| Dead node returns after its chunks were re-replicated | Cluster stays correct | Data intact, but 30 of 60 chunks ended with 4 healthy copies | Not fixed: excess-replica cleanup is future work |

Not yet tried: killing a node *during* a streaming upload or download, restarting the Master mid-operation, and a network drop partway through a file.

---

## Known Limitations

| Limitation | What would change at larger scale |
|---|---|
| The Master and the single PostgreSQL instance are single points of failure | A replicated Master with leader election and a replicated metadata store |
| Everything runs on one machine: no independent hardware failure, no real network faults | A multi-machine deployment, with fault injection such as Toxiproxy |
| No login: a fixed placeholder user owns every file | JWT authentication and per-user authorization |
| The Master and all storage nodes share one HMAC secret, so one compromised node could forge tickets | Asymmetric signatures (Ed25519): the Master signs, nodes only hold the public key |
| Client fan-out multiplies the client's upload by the replica count (3.0x measured) | Pipelined replication, as in HDFS and GFS, where nodes forward to each other |
| Full replication costs 3x storage | Erasure coding for cold data |
| A dead node is still offered to clients for about 14 s, until it is detected | Faster heartbeats, at the cost of more false alarms. Client failover and the write quorum absorb it meanwhile |
| A corrupt chunk stays marked `committed` until a client happens to read it | A background scrubber that re-hashes stored chunks and marks bad copies `lost` |
| When a dead node returns after repair, some chunks keep 4 copies and nothing deletes the extra | Excess-replica cleanup, as HDFS does |
| Abandoned uploads leave `pending` rows, stuck `uploading` files, and orphan chunk files | A background job that expires stale uploads and removes orphans |
| Tickets last 5 minutes, so a very long upload or download would need fresh tickets | The client asks the Master for fresh tickets mid-transfer |
| Repair is sequential and has no priority (a chunk with 1 copy waits as long as one with 2) | Prioritized, parallel repair with an adaptive throttle |
| Reads are only spread by rotation, not by load | Load-aware or nearest-replica selection, and hedged reads for slow nodes |
| No encryption at rest or in transit | Encrypted volumes and TLS between all components |
| No Docker Compose: the Master and nodes run as local processes | One-command startup with per-node internal and external addresses |

---

## Roadmap

Done:

- [x] Consistent hash ring with virtual nodes, measured
- [x] Signed tickets, signed receipts, and a 2-of-3 write quorum
- [x] Parallel upload and download with SHA-256 verification and failover
- [x] Heartbeat failure detection with a fail-static monitor
- [x] Automatic re-replication with a grace period and a throttle
- [x] Live failure experiments

Possible next steps:

- [ ] Docker Compose for the whole cluster
- [ ] Integrity scrubber, excess-replica cleanup, abandoned-upload cleanup
- [ ] Login with JWT, and a web UI
- [ ] Resumable uploads
- [ ] Pipelined replication and erasure coding
- [ ] Prioritized repair and hedged reads

---

## References

- Ghemawat, Gobioff, Leung. *The Google File System* (SOSP 2003)
- DeCandia et al. *Dynamo: Amazon's Highly Available Key-value Store* (SOSP 2007)
- Apache HDFS architecture documentation
- Karger et al. *Consistent Hashing and Random Trees* (1997)
