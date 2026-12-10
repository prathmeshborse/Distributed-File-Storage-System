# Key design decisions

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

## Decisions from the clean-up round

| Decision | Choice | Why |
|---|---|---|
| No users | The `users` table and `user_id` were removed | The project runs on one machine with no login. The placeholder user only caused confusion after database resets |
| One shared package | `shared/common` holds tickets, CORS and the cluster layout; npm workspaces link it | Two identical copies of the ticket code could drift apart, and a security fix would have been needed twice |
| One write path on the node | `chunkStore.write` is used by uploads and by repair copies | The temp file, hash check, fsync and rename rules live in one place |
| Settings checked at startup | `config.js` per service collects every problem and refuses to start | `WRITE_QUORUM > REPLICAS` would make every upload fail; now it is caught before the first request |
| Event log in memory | The last 1000 events, polled with `?after=<id>`, with a `bootId` | Simple, enough for a live panel; nothing durable depends on it |
| Real kills for the stop button | The cluster controller sends SIGKILL to a real process | It shows true failure behaviour (refused connections, missed heartbeats), like the earlier experiments |
| Upload engine shared with the UI | `shared/client-core` uses only `fetch` and Web Crypto | The command line, the scenario test and the frontend run the same code and see the same events |

## Decisions from the frontend and final rounds

| Decision | Choice | Why |
|---|---|---|
| A guided page, not a dashboard | "How it works", a live "Happening now" sentence, and numbered steps (upload, break a node, watch it heal) | The first UI showed everything at once and was hard to follow |
| Narration as a pure function | `frontend/src/lib/story.js` decides the sentence; tested on its own | The most important text on the page is easy to get subtly wrong |
| Two views of each node | The controller's process state next to the Master's status | The gap between them is the failure-detection delay, the thing worth seeing |
| Tailwind CSS v4 | Utility classes, colours from Tailwind's slate and blue scales | One consistent palette with no separate stylesheet to keep in step |
| Own icon set | A dozen simple line icons in `components/icons.jsx` | No icon dependency for a handful of shapes |
| `127.0.0.1` instead of `localhost` | Every service address | On macOS, `localhost` tries IPv6 and IPv4 with a 250 ms limit each, and parallel uploads hit it |
| backend / frontend / shared folders | Services in `backend/`, the UI in `frontend/`, code both use in `shared/` | Shows at a glance what runs where |
