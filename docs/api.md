# API reference

Three HTTP services. All of them answer CORS preflights, so a browser page on another port
(the web UI) can call them directly. There is no login: everything runs on one machine.

| Service | Default address | Started with |
|---|---|---|
| Master | `http://127.0.0.1:3000` | `npm run master` |
| Storage nodes | `http://127.0.0.1:4001` ... `4005` | `npm run nodes` (via the controller) |
| Cluster controller (dev only) | `http://127.0.0.1:4100` | `npm run nodes` |

Errors are always JSON: `{ "error": "message" }`. Sizes are in bytes, times are ISO 8601 (UTC).

`packages/client-core/src/api.js` wraps every read endpoint below (`masterApi`, `controllerApi`).

---

## Master

### Upload

#### `POST /api/files/upload-init`

The client says which chunks it has; the Master decides where each one goes.

```json
{ "filename": "demo.bin", "chunks": [{ "index": 0, "hash": "<sha256 hex>", "size": 5242880 }] }
```

`201`:

```json
{
  "fileId": "uuid",
  "replicas": 3,
  "writeQuorum": 2,
  "ticketTtlSeconds": 300,
  "chunks": [
    {
      "index": 0, "hash": "...", "size": 5242880,
      "targets": [{ "node": "node-2", "url": "http://127.0.0.1:4002/chunks/<hash>", "ticket": "..." }]
    }
  ]
}
```

`targets` is the placement for every chunk, so a UI can draw where each replica is about to go
before a single byte is sent. `400` invalid body, `503` fewer alive nodes than `replicas`.

#### `POST /api/files/:fileId/complete`

The client hands over the receipts the nodes gave it.

```json
{ "chunks": [{ "index": 0, "confirmations": [{ "node": "node-2", "receipt": "..." }] }] }
```

`200` (quorum met for every chunk):

```json
{
  "fileId": "uuid", "status": "complete", "quorum": 2, "replicas": 3,
  "underReplicatedChunks": 1,
  "chunks": [{ "index": 0, "confirmedReplicas": 2, "confirmedNodes": ["node-2", "node-5"], "underReplicated": true }]
}
```

`409` `write quorum not met` with `failedChunks: [{ index, confirmed, needed }]`: nothing is
committed and the client may retry. Calling `complete` twice is harmless.

### Files (read-only)

#### `GET /api/files?status=complete&limit=100`

Newest first. `status` is optional (`uploading`, `complete`, `failed`).

```json
{
  "replicas": 3,
  "files": [
    {
      "id": "uuid", "filename": "q.bin", "totalSize": 30000000, "totalChunks": 6,
      "status": "uploading", "createdAt": "2026-12-08T17:11:15.788Z",
      "chunkHealth": { "healthy": 0, "underReplicated": 0, "unavailable": 6 }
    }
  ]
}
```

A chunk is **healthy** with `replicas` copies that are committed on alive nodes,
**under-replicated** with fewer, and **unavailable** with none.

#### `GET /api/files/:fileId`

The replica map: every chunk, every copy, its status and its node's status. This is the grid the UI draws.

```json
{
  "id": "uuid", "filename": "f12.bin", "totalSize": 12583245, "totalChunks": 3,
  "status": "complete", "createdAt": "...", "replicas": 3,
  "chunkHealth": { "healthy": 3, "underReplicated": 0, "unavailable": 0 },
  "chunks": [
    {
      "chunkId": "uuid", "index": 0, "hash": "...", "size": 5242880,
      "healthyCopies": 3, "state": "healthy",
      "copies": [
        { "node": "node-1", "status": "committed", "nodeStatus": "alive" },
        { "node": "node-2", "status": "committed", "nodeStatus": "alive" },
        { "node": "node-5", "status": "committed", "nodeStatus": "alive" }
      ]
    }
  ]
}
```

`copies[].status`: `pending` (ticket issued, not confirmed), `committed`, `lost`.

#### `GET /api/files/:fileId/manifest`

For downloads: each chunk's committed copies on alive nodes, each with a signed `get` ticket.
The replica list is rotated per chunk to spread reads. `409` if the file is not complete.

### Cluster (read-only)

#### `GET /api/admin/nodes`

```json
[
  {
    "id": "node-1", "address": "http://127.0.0.1:4001",
    "status": "alive",
    "statusChangedAt": "2026-12-08T17:10:39.119Z",
    "lastCameAliveAt": "2026-12-08T17:10:39.119Z",
    "heartbeat": { "live": true, "lastBeatAt": "2026-12-08T17:14:37.287Z", "freeBytes": 63531040768 },
    "chunksStored": 26, "bytesStored": 136314880, "pendingChunks": 5
  }
]
```

- `status` is the Master's decision (`alive`, `dead`). It changes only after the heartbeat key expires.
- `heartbeat.live` is what Redis shows right now (`null` if Redis cannot be read).
- After a node is killed, the controller shows it `stopped` at once. `heartbeat.live` turns `false`
  when its Redis key expires (up to 16 s after its last beat), and `status` turns `dead` at the next
  monitor pass (within 3 s). The gap between the controller's state and `status` (about 14 s,
  measured) is the detection delay; the UI can show both side by side.
- `chunksStored` / `bytesStored` count committed copies; `pendingChunks` counts unconfirmed ones.

#### `GET /api/admin/replication`

```json
{ "replicas": 3, "graceSeconds": 60, "total": 40, "underReplicated": 6, "chunksByHealthyCopies": { "2": 6, "3": 34 } }
```

#### `GET /api/admin/config`

The settings a UI needs to explain what it shows (never the secret):

```json
{
  "nodeCount": 5, "replicas": 3, "writeQuorum": 2, "ticketTtlSeconds": 300,
  "heartbeatTtlSeconds": 16, "monitorIntervalMs": 3000, "warmupMs": 20000,
  "repairGraceSeconds": 60, "repairIntervalMs": 5000, "repairMaxCopies": 10,
  "maxChunks": 2000, "maxChunkSize": 8388608
}
```

#### `GET /api/admin/events?after=<id>&limit=200`

Recent cluster events, oldest first. Poll about once a second with the last `id` you saw.

```json
{ "bootId": "uuid", "latestId": 47, "events": [ { "id": 47, "at": "...", "type": "...", "...": "..." } ] }
```

The Master keeps the newest 1000 events in memory. Ids restart when the Master restarts: if
`bootId` changes, start again from `after=0`.

| `type` | Fields |
|---|---|
| `node.dead`, `node.alive` | `nodeId`, `from`, `to` |
| `upload.started` | `fileId`, `filename`, `totalSize`, `totalChunks` |
| `upload.completed` | `fileId`, `filename`, `underReplicatedChunks` |
| `upload.rejected` | `fileId`, `filename`, `reason`, `failedChunks` (chunk indexes) |
| `repair.copied` | `chunkId`, `chunkIndex`, `hash`, `from`, `to` |
| `repair.failed` | `chunkId`, `chunkIndex`, `hash`, `from`, `to`, `reason` |

`chunkId` matches `chunks[].chunkId` in `GET /api/files/:fileId`, so a UI can colour the right cell.

### Other

| Method | Endpoint | Purpose |
|---|---|---|
| `GET` | `/health` | Master up and database reachable |
| `POST` | `/api/internal/heartbeat` | Signed heartbeat from a storage node (nodes only) |

---

## Storage node

| Method | Endpoint | Purpose |
|---|---|---|
| `POST` | `/chunks/:hash` | Store a chunk. `Authorization: Bearer <put ticket>`, raw bytes as the body. `201 { stored, size, receipt }`, or `200` with `alreadyExisted: true` |
| `GET` | `/chunks/:hash` | Return a chunk. `Authorization: Bearer <get ticket>` |
| `POST` | `/replicate/:hash` | Copy a chunk from another node (Master only, `replicate` ticket) |
| `GET` | `/stats` | What is actually on disk: `{ nodeId, chunks, bytes, freeBytes }` |
| `GET` | `/health` | `{ ok: true, nodeId }` |

`/stats` can differ from the Master's `chunksStored`: chunks of rejected or abandoned uploads stay on
disk (see Known limitations in `architecture.md`).

Upload errors: `400` hash mismatch, `401` bad ticket (with the reason), `413` chunk too large, `507` disk full.

---

## Cluster controller (dev only)

Runs the five nodes as child processes so they can be crashed and restarted on purpose.

| Method | Endpoint | Purpose |
|---|---|---|
| `GET` | `/nodes` | Every node's process state |
| `GET` | `/nodes/:id` | One node |
| `GET` | `/nodes/:id/logs` | The node's last 200 output lines |
| `POST` | `/nodes/:id/stop` | Kill it with SIGKILL (a real crash). `?signal=SIGTERM` for a clean stop |
| `POST` | `/nodes/:id/start` | Start it again with the same data folder; replies once it answers `/health` |
| `GET` | `/health` | Controller up |

```json
{
  "id": "node-2", "port": 4002, "address": "http://127.0.0.1:4002",
  "state": "running", "pid": 2417,
  "startedAt": "2026-12-08T17:11:16.141Z", "stoppedAt": null, "uptimeSeconds": 205, "starts": 3,
  "lastExit": { "code": null, "signal": "SIGKILL", "at": "2026-12-08T17:11:15.585Z", "by": "controller" }
}
```

`state`: `stopped`, `starting` (launched, not answering yet), `running`. `lastExit.by` is
`controller` for a requested stop and `itself` for a crash. Stopping a stopped node or starting a
running one is a `409`.

---

## Upload events (client side)

The upload itself happens in the client, so its progress comes from `uploadFile({ onEvent })` in
`@dfs/client-core`, not from the Master:

| `type` | Fields | Meaning |
|---|---|---|
| `hashing` | `done`, `total` | Hashing chunks before upload-init |
| `planned` | `fileId`, `replicas`, `writeQuorum`, `chunks: [{ index, size, hash, nodes }]` | Where every replica will go |
| `replica-start` | `index`, `node` | Sending a chunk to a node |
| `replica-stored` | `index`, `node`, `alreadyExisted` | The node confirmed it with a receipt |
| `replica-failed` | `index`, `node`, `error` | The node refused or was unreachable |
| `chunk-done` | `index`, `confirmed`, `failed`, `done`, `total` | All copies of a chunk finished |
| `completing` | | Sending receipts to the Master |
| `complete` | `fileId`, `underReplicatedChunks`, `chunks` | Quorum met |
| `complete-rejected` | `status`, `error`, `failedChunks` | Quorum not met |

`chunkDelayMs` adds a pause before every chunk ("slow motion"), so there is time to stop a node mid-upload.
