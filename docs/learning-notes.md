# Learning notes

These are the long explanations that used to live inside the source files. The code now keeps
short comments that say *what* and *why*; this file keeps the step-by-step *how*, so nothing
you wrote while learning was lost.

1. [Streaming a chunk to disk](#1-streaming-a-chunk-to-disk)
2. [Tickets](#2-tickets)
3. [Hash ring](#3-hash-ring)

---

## 1. Streaming a chunk to disk

Code: `backend/storage-node/src/chunkStore.js` (`write`), used by both `POST /chunks/:hash` and `POST /replicate/:hash`.

### Why the storage node has no `express.json()` or `express.raw()`

Those middlewares buffer the entire request body into RAM before calling the route. Without
them, `req` stays a pure readable stream that can be streamed directly to disk, so a chunk never
has to fit in memory.

### The five steps of a safe write

**Step 0: Idempotency check.** If the chunk already exists, it does not need to be written again.
Drain the incoming HTTP body into the void so the TCP connection finishes cleanly, and answer
`200` with `alreadyExisted: true` and a receipt.

**Step 1: Stream pipeline (network -> hasher -> temp file on disk).**

- `req`: readable stream (incoming socket)
- `hasher`: transform stream (counts bytes and computes SHA-256)
- `createWriteStream`: writable stream (saves to disk)

`pipeline` handles backpressure (slows the network if the disk is slow) and cleanup (destroys all
streams if an error occurs).

**Step 2: Verification.** Ensure the client did not send fake data or a corrupted chunk: the
SHA-256 of the bytes must equal the hash in the URL.

**Step 3: Durability (fsync).** Operating systems cache file writes in RAM. Calling fsync forces
the OS to physically write cached blocks to the drive before we tell the client the upload
succeeded (survives power outages).

**Step 4: Atomic publish.** Move the temp file to its final place. Renaming a file on the same
filesystem is an atomic operation in POSIX: a reader sees the whole file or nothing at all, never
a half-written file.

**Sharded paths.** `abcd1234...` is stored at `data/ab/cd/abcd1234...`. Filesystems slow down when
thousands of files sit in one directory; sharding (like Git does in `.git/objects`) keeps every
folder small.

### How `pipeline` works

```text
To understand pipeline, think of it like an assembly line or a series of
connected water pipes.

Normally, if you download a 5 MB file, you might think the server waits for
all 5 MB to arrive in memory, checks it, and saves it. That is NOT what happens
here.

Instead, data travels in tiny pieces called chunks (usually 64 KB each).
pipeline connects three separate machines together so data flows continuously
from the network directly to the hard drive.

1. The Pipeline Assembly Line

Here is what happens during this one line of code:

await pipeline(req, hasher, createWriteStream(tmpPath));

  Incoming HTTP Request                HashingTransform                Disk (File System)
┌───────────────────────┐            ┌───────────────────┐            ┌───────────────────┐
│         req           │            │      hasher       │            │ createWriteStream │
│  (Readable Stream)    │            │(Transform Stream) │            │ (Writable Stream) │
│                       │            │                   │            │                   │
│ Takes bytes from the  │ ──chunk──► │ 1. Count bytes    │ ──chunk──► │ Writes bytes to   │
│ client's network card │  (64 KB)   │ 2. Update hash    │  (64 KB)   │ "tmpPath" on disk │
│                       │            │ 3. Forward chunk  │            │                   │
└───────────────────────┘            └───────────────────┘            └───────────────────┘

2. Tracing ONE Chunk (64 KB) Through the Line

Imagine the client is uploading a 5 MB file. The file is sliced into many small
chunks. Here is the lifecycle of just one chunk:

Step 1: Network arrives
[Client] ──(64 KB)──► [req stream]
                          │
                          ▼
Step 2: req passes it to hasher
                      [hasher._transform(chunk)]
                          │
                          ├──► this.bytes += 65536
                          │    (Is total bytes > 16MB? No? Continue.)
                          │
                          ├──► this.hash.update(chunk)
                          │    (Updates internal SHA-256 calculation)
                          │
                          └──► cb(null, chunk)
                               ("Here is the untouched chunk, send it along!")
                                  │
                                  ▼
Step 3: hasher passes it to the disk writer
                              [createWriteStream]
                                  │
                                  ▼
                              Writes 64 KB to file on disk.

This loop happens over and over until the client finishes sending all bytes.

Memory usage: At any given millisecond, only ~64 KB is in RAM. Even if you
upload a 10 GB file, the server's memory will not spike.

3. What makes pipeline special? (Two Superpowers)

Why use pipeline(...) instead of just writing manual code?

Superpower A: Automatic Backpressure (Traffic Control)

What if the client's network is super fast (1 Gbps), but the server's hard drive
is slow (e.g., busy spinning disk)?

[req: Fast network] ──► [hasher] ──► [Disk: SLOW!]
                                          │
                                       "STOP! I'm full!"
                                          │
   ◄── Pause network socket ──────────────┘

If data arrived faster than the disk could write, your RAM would fill up with
waiting chunks until the server crashed. pipeline automatically manages
backpressure: it tells req to pause reading from the network until the disk
finishes writing.

Superpower B: Safe Error Cleanup

If the client unplugs their Wi-Fi mid-upload, or if the file exceeds
MAX_CHUNK_BYTES:

[req] ──► [hasher: ERROR! File > 16MB] ──X  [Disk Writer]
                 │
                 ▼
        pipeline catches error:
        1. Destroys the network connection.
        2. Closes the open file on disk.
        3. Throws an error to your `catch` block.

Without pipeline, an error at one stage would leave the file descriptor open and
leak memory.

4. The Complete POST Request Flow

Here is how the entire POST /chunks/:hash operation works from start to finish:

Client                         Server (POST /chunks/abc...)                  Disk
  │                                        │                                   │
  │─── 1. POST /chunks/abc ───────────────►│                                   │
  │                                        │─── Check if chunk exists ────────►│
  │                                        │◄── Does not exist ────────────────│
  │                                        │                                   │
  │                                        │                                   │
  │                                        │═══════════════════════════════╗   │
  │                                        ║     START PIPELINE            ║   │
  │─── Sends Chunk 1 ─────────────────────►║ req ──► hasher ──► writeStream║──►│ Writes to tmp file
  │─── Sends Chunk 2 ─────────────────────►║ req ──► hasher ──► writeStream║──►│ Writes to tmp file
  │─── Sends Chunk 3 (Last) ──────────────►║ req ──► hasher ──► writeStream║──►│ Writes to tmp file
  │                                        ║     PIPELINE RESOLVES         ║   │
  │                                        ╚═══════════════════════════════╝   │
  │                                        │                                   │
  │                                        │─── 2. hasher.digest()             │
  │                                        │       Matches "abc"? YES.         │
  │                                        │                                   │
  │                                        │─── 3. fsync() (Flush RAM cache) ─►│
  │                                        │                                   │
  │                                        │─── 4. rename(tmpPath, finalPath) ─►│
  │                                        │       (Atomic file publish)       │
  │                                        │                                   │
  │◄── 5. HTTP 201 Created ────────────────│                                   │
```

---

## 2. Tickets

Code: `shared/common/src/tickets.js`.

### Format

```text
A Ticket is a single URL-safe string structured similarly to a JWT:
  <payloadBase64>.<signatureBase64>

1. payloadBase64:
   JSON object containing permissions, encoded in Base64URL:
   {
     op:   'put' | 'get',        // The action allowed
     hash: '<chunk sha256>',     // The specific content-addressed chunk
     node: 'node-2',             // The specific node targeted
     exp:  <unix timestamp sec>  // Expiration time in seconds
   }

2. signatureBase64:
   An HMAC-SHA256 signature generated across `payloadBase64` using a shared
   secret key, proving the payload was not forged or altered.
```

Since then, more operations use the same format: `replicate` (the Master asks a node to copy a
chunk), `stored` (a node's receipt), and `heartbeat` (a node says it is alive).

### Roles, request flow and security principles

```text
  1. THE THREE ROLES:
  -------------------
  * ACTOR A: The Client (Untrusted)
    - Web browser, mobile app, or CLI.
    - NEVER possesses the SECRET key.
    - Only receives the finished ticket string and forwards it to storage nodes.
    - Can inspect payload data (Base64 is readable), but CANNOT modify it.

  * ACTOR B: The Master / Coordinator (Trusted)
    - Has access to user databases, auth tokens, and permissions.
    - Holds the SECRET key in its local environment variables.
    - Calls `signTicket(...)` to issue short-lived tickets for valid requests.

  * ACTOR C: The Storage Node (Trusted)
    - Holds the exact same SECRET key in its local environment variables.
    - Runs `verifyTicket(...)` before accepting uploads or serving downloads.
    - Does not need to call the Master database; it verifies mathematically!


  2. END-TO-END REQUEST FLOW:
  ---------------------------
   Client (Untrusted)        Coordinator (Trusted)        Storage Node (Trusted)
       │                              │                              │
       │── 1. "Can I upload chunk X?"─►│                              │
       │   (Sends user credentials)   │                              │
       │                              │── Check user permissions     │
       │                              │── signTicket(claim, SECRET)  │
       │◄── 2. Returns Ticket ────────┤                              │
       │       (payload.signature)    │                              │
       │                                                             │
       │── 3. POST /chunks/X ────────────────────────────────────────►│
       │      Header: Bearer <ticket>                                │
       │      Body:   [raw binary bytes...]                          │── verifyTicket(ticket,
       │                                                             │                SECRET,
       │                                                             │                expected)
       │                                                             │── [Valid!] Stores chunk
       │◄── 4. HTTP 201 Created ─────────────────────────────────────│


  3. KEY SECURITY PRINCIPLES IMPLEMENTED HERE:
  --------------------------------------------
  A. Authentication Before Processing (DoS Protection):
     We verify the HMAC signature *before* parsing the JSON. If an attacker
     sends a 100MB malformed string, we discard it at Step 2 without spending
     CPU or memory parsing it in Step 3.

  B. Timing-Attack Defense (`timingSafeEqual`):
     Standard string equality (`===`) exits early on the first mismatched
     character. Attackers can measure the response time in nanoseconds to
     guess valid signatures character-by-character. `timingSafeEqual` always
     compares every byte, taking constant time regardless of where mismatches occur.

  C. Replay & Misuse Defense:
     Tickets are bound to:
       - A single operation (`op: 'put'`) -> cannot be used to read or delete.
       - A single chunk hash (`hash`)      -> cannot be reused for another file.
       - A single node (`node: 'node-2'`)  -> cannot be forwarded to node-3.
       - A short TTL (`exp`)               -> expires quickly (e.g., 5 minutes).

  D. Encoding != Encryption:
     Base64URL is NOT encryption. Anyone who intercepts the token can read the
     payload contents. It only provides INTEGRITY (tamper-proofing), not secrecy.
```

---

## 3. Hash ring

Code: `backend/master/src/domain/ring/HashRing.js`. These are the plans you implemented, kept as written.

### TODO 1: BINARY SEARCH.

```text
Return the index of the first position that is >= h.
If every position is smaller than h, return this.positions.length.

Plan:
  let lo = 0, hi = this.positions.length
  while (lo < hi):
      mid = Math.floor((lo + hi) / 2)
      if this.positions[mid] < h  -> the answer is to the right: lo = mid + 1
      else                         -> the answer is mid or to the left: hi = mid
  return lo

Write the loop yourself. Do NOT use find() or findIndex(): they are O(n).
```

### TODO 2: DISTINCT REPLICAS.

```text
Return an array of up to r DIFFERENT physical node ids for this key.

Plan:
  - empty ring -> return []
  - start at the same index getNode() would use (wrap to 0 if past the end)
  - walk clockwise one position at a time, wrapping around with the % operator
  - for each position, look up its owner; if you have not picked that node yet, pick it
  - stop when you have r nodes OR you have walked the whole ring once
    (if there are fewer than r physical nodes, return as many as exist)

Hint: a Set (or checking result.includes(...)) tells you "already picked this node".
```

### TODO 3: REMOVE A NODE.

```text
Delete the node and ALL of its vnodes from the ring.

Plan:
  - if the node is not in this.nodes, do nothing
  - remove it from this.nodes
  - remove every position owned by this node from this.owners
  - rebuild this.positions without those positions
    (hint: this.positions.filter(...) checking this.owners.get(pos) !== id,
     so do the filter BEFORE you delete from this.owners, or collect the positions first)
```
