# Architecture

## Overview

A single server storing files has three limits: its disk fills up, it is a single point of failure, and its network card caps throughput. This project spreads files over many storage nodes and answers the problems that creates:

- **Where does each piece live?** Consistent hashing with virtual nodes decides placement.
- **What if a machine dies?** Every chunk has 3 copies. Heartbeats detect a dead node, and missing copies are re-created on other nodes.
- **How do we avoid a new bottleneck?** The Master only handles small metadata requests. File bytes flow directly between clients and storage nodes, and repair copies flow directly between storage nodes.
- **How do we keep data correct?** Every chunk is verified with SHA-256 on upload, on download, and on repair. An upload only counts as successful when at least 2 of 3 copies are confirmed with signed receipts.

## Components

The core principle is the separation of the **control plane** (metadata, small and cheap) from the **data plane** (file bytes, large and expensive). A 1 GB upload never passes through the Master, so the Master does not become a bandwidth bottleneck.

```mermaid
flowchart LR
    C["Clients<br/>frontend (browser), command line"]

    subgraph CP["Control plane"]
        M["Master<br/>Node.js and Express"]
        PG[("PostgreSQL<br/>files, chunks,<br/>chunk_locations, nodes")]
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
| **Client** | Splits files into 5 MB chunks, hashes each, uploads and downloads in parallel with a bounded worker pool, verifies every chunk, reassembles. The engine is `shared/client-core`, used by both the frontend and the command-line tools; it reports every step as an event. |
| **Master** | Validates requests, runs the hash ring, signs expiring tickets, records everything in PostgreSQL, verifies receipts and enforces the write quorum, monitors node health, runs the repair loop. It never touches file bytes. |
| **Storage nodes** | Simple chunk stores: save a chunk, return a chunk, copy a chunk from another node when told to, send heartbeats. They hold no global knowledge. |
| **PostgreSQL** | Durable source of truth: files, chunks, nodes, and which node has which chunk. |
| **Redis** | Soft state only: one expiring key per node heartbeat. Safe to lose, it rebuilds within seconds. |
| **Cluster controller** (dev only) | Runs the five storage nodes as child processes and stops or starts them over HTTP, so a script or the UI can crash a node on purpose. Not part of the storage system itself. |

## Code layout

| Folder | What lives there |
|---|---|
| `backend/master/src/domain/` | Pure logic, no I/O: hash ring, placement, write quorum, manifest, heartbeat decisions, repair planning, API views |
| `backend/master/src/services/` | Background loops and outgoing calls: failure monitor, repair loop, node-to-node copy, event log |
| `backend/master/src/routes/` | HTTP endpoints: upload, files, heartbeat, admin |
| `backend/master/src/infra/` | PostgreSQL and Redis connections |
| `backend/master/src/config.js` | Every Master setting, checked at startup |
| `backend/storage-node/src/` | `server.js` (routes), `chunkStore.js` (the one safe write path), `replicate.js`, `heartbeat.js`, `config.js` |
| `shared/common/` | Code both sides need: tickets, receipts, heartbeats, CORS, cluster layout, settings reader, test runner |
| `shared/client-core/` | Upload and download engine with events, API clients, the stop/start scenario. Runs in Node and the browser |
| `backend/cluster-controller/` | Dev-only process manager for the five nodes |
| `cli/` | `upload.js`, `download.js`: thin wrappers around client-core |
| `frontend/` | The web UI (React + Vite). `src/lib/replicaGrid.js` turns events into grid cells; `src/components/` draws them |

The rule that keeps this testable: anything with a decision in it lives in `domain/` as a pure function
and gets unit tests; `services/` and `routes/` only connect those functions to PostgreSQL, Redis and HTTP.

## Upload flow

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

## Download flow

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

## Failure detection and self-healing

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

## Data model

```text
nodes            (id, address, status, last_heartbeat, status_changed_at)
files            (id, filename, total_size, total_chunks, status, created_at)
chunks           (id, file_id, chunk_index, chunk_hash, size)
chunk_locations  (chunk_id, node_id, status, created_at)
```


- `files.status`: `uploading`, `complete`, `failed`.
- `nodes.status`: `alive`, `dead`, `draining`. The monitor writes it only when it changes.
- `nodes.last_heartbeat` is the last time the Master saw the node **come alive**, not the latest heartbeat. The latest beat lives only in Redis.
- `nodes.status_changed_at` tells repair how long a node has been dead.
- `chunk_locations.status`: `pending` (ticket issued), `committed` (a node confirmed it, with a verified receipt), `lost`.
- Locations are rows, not primary and replica columns, so the replica count is flexible and repair is just inserting a row.
- There are no users: the project runs on one machine and has no login, by design.

## Known limitations

| Limitation | What would change at larger scale |
|---|---|
| The Master and the single PostgreSQL instance are single points of failure | A replicated Master with leader election and a replicated metadata store |
| Everything runs on one machine: no independent hardware failure, no real network faults | A multi-machine deployment, with fault injection such as Toxiproxy |
| No login, by design: the project runs on one machine only | JWT authentication and per-user authorization |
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
| Docker Compose runs only PostgreSQL and Redis; the Master and nodes are local processes | One-command startup with per-node internal and external addresses |
