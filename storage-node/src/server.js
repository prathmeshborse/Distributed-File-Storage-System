import express from 'express';

import { createWriteStream, createReadStream } from 'node:fs';
import { mkdir, rename, rm, open, stat } from 'node:fs/promises';
import { pipeline } from 'node:stream/promises';
import { Transform } from 'node:stream';
import { createHash, randomUUID } from 'node:crypto';
import { startHeartbeat } from './heartbeat.js';
import { createReplicateHandler } from './replicate.js';

import { verifyTicket, signTicket } from './ticket.js';
import path from 'node:path';

const PORT = Number(process.env.PORT || 4001);
const MASTER_URL = process.env.MASTER_URL || 'http://localhost:3000';

const NODE_ID = process.env.NODE_ID || 'node-1';
const TICKET_SECRET = process.env.TICKET_SECRET || 'dev-secret';

// Root directory where stored data and temporary files will reside
const DATA_DIR = process.env.DATA_DIR || './data';

// Directory used for staging chunks while they are being uploaded and verified
const TMP_DIR = path.join(DATA_DIR, 'tmp');

// Safety cap: Maximum allowed chunk size (default: 16 Megabytes).
// Prevents malicious clients from sending an infinite stream and exhausting disk space.
const MAX_CHUNK_BYTES = Number(process.env.MAX_CHUNK_BYTES || 16 * 1024 * 1024);

// Durability flag:
// When true, forces the OS to physically flush disk buffers before answering the client.
// Can be set to 'false' in testing/benchmarking to measure the performance cost of durability.
const FSYNC = process.env.FSYNC !== 'false';

// Regular expression to validate a standard 64-character hexadecimal SHA-256 string
const HASH_RE = /^[a-f0-9]{64}$/;

// ============================================================================
// HELPER FUNCTIONS
// ============================================================================

/**
 * Computes a sharded directory path from a hash.
 * Example: 'abcd1234...' -> 'data/ab/cd/abcd1234...'
 * 
 * WHY: Filesystems degrade in performance if thousands of files sit in a single
 * directory. Sharding (like Git does in .git/objects) keeps folder sizes small.
 */
function chunkPath(hash) {
	return path.join(DATA_DIR, hash.slice(0, 2), hash.slice(2, 4), hash);
}

/**
 * Checks whether a file exists at the given path asynchronously.
 * Returns true if it exists, false if missing (ENOENT), or throws any other disk error.
 */
async function exists(p) {
	try {
		await stat(p);
		return true;
	} catch (err) {
		if (err.code === 'ENOENT') return false; // File does not exist
		throw err; // Permissions issue, disk failure, etc.
	}
}

// Reads "Authorization: Bearer <ticket>" and returns just the ticket (or undefined).
function getBearerToken(req) {
	const header = req.headers.authorization || '';
	const [scheme, token] = header.split(' ');
	return scheme === 'Bearer' ? token : undefined;
}

// Proof for the client that THIS node stored the chunk. The Master verifies it later.
function makeReceipt(hash) {
	return signTicket({ op: 'stored', hash, node: NODE_ID }, TICKET_SECRET, 3600);
}

// ============================================================================
// CUSTOM STREAM CLASS: HashingTransform
// ============================================================================

/**
 * A pass-through Transform Stream.
 * As binary chunks flow through it:
 *  1. Tracks the total byte count (and aborts if it exceeds maxBytes).
 *  2. Feeds the data into an active SHA-256 hash generator.
 *  3. Passes the data downstream completely unmodified.
 */
class HashingTransform extends Transform {
	constructor(maxBytes) {
		super();
		this.hash = createHash('sha256'); // State: Ongoing cryptographic hash calculation
		this.bytes = 0;                   // State: Counter for total uploaded bytes
		this.maxBytes = maxBytes;         // Upper limit threshold
	}

	/**
	 * Internal Node.js method triggered automatically whenever a new chunk arrives.
	 * @param {Buffer} chunk - The raw incoming binary piece (typically ~64KB).
	 * @param {string} _encoding - String encoding (ignored because this is binary).
	 * @param {Function} cb - Callback to notify the stream when processing is complete.
	 */
	_transform(chunk, _encoding, cb) {
		this.bytes += chunk.length;

		// 1. Guardrail: Check if upload exceeds the max allowed limit
		if (this.bytes > this.maxBytes) {
			const err = new Error('chunk too large');
			err.code = 'TOO_LARGE';
			// Calling cb with an error instantly aborts the entire stream pipeline
			return cb(err);
		}

		// 2. Hash computation: Update the running SHA-256 calculation with this piece
		this.hash.update(chunk);

		// 3. Pass-through: Forward the chunk downstream to the file writer untouched
		// Signature: cb(error, dataToSendDownstream)
		cb(null, chunk);
	}

	/**
	 * Finalizes the SHA-256 computation and returns the result as a 64-character hex string.
	 * Should only be called once all data has passed through the stream.
	 */
	digest() {
		return this.hash.digest('hex');
	}
}

// ============================================================================
// EXPRESS APPLICATION SETUP
// ============================================================================

const app = express();

// IMPORTANT ARCHITECTURAL NOTE:
// We intentionally do NOT use `express.json()` or `express.raw()` here.
// Those middlewares buffer the entire request body into RAM before calling routes.
// By leaving them off, `req` remains a pure Readable Stream that can be streamed
// directly to disk without loading the entire payload into RAM.

// Health check endpoint
app.get('/health', (_req, res) => res.json({ ok: true }));

/**
 * POST /chunks/:hash
 * Stores a chunk. The :hash in the URL is the client's CLAIM of what the data hashes to.
 * The server verifies that the uploaded bytes genuinely match that hash.
 */
app.post('/chunks/:hash', async (req, res) => {
	const expected = req.params.hash.toLowerCase();

	// Validate the URL hash parameter
	if (!HASH_RE.test(expected)) {
		return res.status(400).json({ error: 'hash must be 64 hex characters (SHA-256)' });
	}

	const check = verifyTicket(getBearerToken(req), TICKET_SECRET, {
		op: 'put',
		hash: expected,
		node: NODE_ID,
	});

	if (!check.ok) {
		res.set('Connection', 'close'); // do not wait for the unread upload body
		return res.status(401).json({ error: `ticket rejected: ${check.reason}` });
	}


	const finalPath = chunkPath(expected);
	// Temporary file path using a UUID to avoid collisions during concurrent uploads
	const tmpPath = path.join(TMP_DIR, `${expected}.${randomUUID()}.tmp`);

	try {
		// ------------------------------------------------------------------------
		// Step 0: Idempotency Check
		// If the chunk already exists, we do not need to write it again.
		// ------------------------------------------------------------------------
		if (await exists(finalPath)) {
			// Drain the incoming HTTP body into the void so the TCP connection finishes cleanly
			req.resume();
			// return res.status(200).json({ stored: expected, alreadyExisted: true });
			// the "already existed" reply:
			return res.status(200).json({ stored: expected, alreadyExisted: true, receipt: makeReceipt(expected) });
		}

		// ------------------------------------------------------------------------
		// Step 1: Stream Pipeline (Network -> Hasher -> Temp File on Disk)
		// - req: Readable stream (incoming socket)
		// - hasher: Transform stream (counts bytes + computes SHA-256)
		// - createWriteStream: Writable stream (saves to disk)
		// 
		// `pipeline` handles backpressure (slows network if disk is slow)
		// and cleanup (destroys all streams if an error occurs).
		// ------------------------------------------------------------------------
		const hasher = new HashingTransform(MAX_CHUNK_BYTES);
		await pipeline(req, hasher, createWriteStream(tmpPath));

		// ------------------------------------------------------------------------
		// Step 2: Verification
		// Ensure the client didn't send fake data or a corrupted chunk.
		// ------------------------------------------------------------------------
		const actual = hasher.digest();
		if (actual !== expected) {
			await rm(tmpPath, { force: true }); // Delete the bad data
			return res.status(400).json({ error: 'hash mismatch', expected, actual });
		}

		// ------------------------------------------------------------------------
		// Step 3: Durability (fsync)
		// Operating systems cache file writes in RAM. Calling fsync forces the OS
		// to physically write cached blocks to the physical drive before we tell
		// the client the upload succeeded (survives power outages).
		// ------------------------------------------------------------------------
		if (FSYNC) {
			const fh = await open(tmpPath, 'r+');
			try {
				await fh.sync(); // Calls the OS fsync system call
			} finally {
				await fh.close();
			}
		}

		// ------------------------------------------------------------------------
		// Step 4: Atomic Publish
		// Move the temp file to its final resting place.
		// Moving/renaming a file on the same filesystem is an ATOMIC operation in POSIX.
		// A reader will either see the whole file or nothing at all—never a half-written file.
		// ------------------------------------------------------------------------
		await mkdir(path.dirname(finalPath), { recursive: true }); // Ensure subfolders exist
		await rename(tmpPath, finalPath);

		// Upload successful!
		// return res.status(201).json({ stored: expected, size: hasher.bytes });
		// the normal success reply at the end of the try block:
		return res.status(201).json({ stored: expected, size: hasher.bytes, receipt: makeReceipt(expected) });

	} catch (err) {
		// ------------------------------------------------------------------------
		// Error Handling & Cleanup
		// ------------------------------------------------------------------------
		// Always attempt to delete the temporary file if anything fails
		await rm(tmpPath, { force: true }).catch(() => { });

		// If client already closed the connection or timed out, do not respond
		if (res.headersSent || res.destroyed) return;

		if (err.code === 'TOO_LARGE') {
			return res.status(413).json({ error: `chunk exceeds ${MAX_CHUNK_BYTES} bytes` });
		}
		if (err.code === 'ENOSPC') {
			return res.status(507).json({ error: 'insufficient storage' }); // Disk full
		}
		if (err.code === 'ERR_STREAM_PREMATURE_CLOSE') {
			return; // Client cancelled upload mid-flight (closed laptop, killed curl, etc.)
		}

		console.error('write failed:', err);
		return res.status(500).json({ error: 'write failed' });
	}
});

/**
 * GET /chunks/:hash
 * Streams an existing chunk from disk back to the client.
 */
app.get('/chunks/:hash', async (req, res) => {

	const hash = req.params.hash.toLowerCase();
	if (!HASH_RE.test(hash)) {
		return res.status(400).json({ error: 'hash must be 64 hex characters (SHA-256)' });
	}

	const check = verifyTicket(getBearerToken(req), TICKET_SECRET, {
		op: 'get',
		hash,
		node: NODE_ID,
	});
	if (!check.ok) {
		return res.status(401).json({ error: `ticket rejected: ${check.reason}` });
	}


	const p = chunkPath(hash);
	let st;
	try {
		// Get file metadata to check existence and retrieve byte size
		st = await stat(p);
	} catch (err) {
		if (err.code === 'ENOENT') return res.status(404).json({ error: 'chunk not found' });
		console.error('stat failed:', err);
		return res.status(500).json({ error: 'read failed' });
	}

	// Set HTTP headers informing client of binary data and exact content size
	res.set({
		'Content-Type': 'application/octet-stream',
		'Content-Length': st.size,
	});

	try {
		// Stream data from disk directly into the Express response object
		await pipeline(createReadStream(p), res);
	} catch {
		// Client aborted or closed connection during download; no action needed
	}
});

app.post(
	'/replicate/:hash',
	express.json({ limit: '10kb' }),
	createReplicateHandler({ dataDir: DATA_DIR, nodeId: NODE_ID, secret: TICKET_SECRET, maxChunkBytes: MAX_CHUNK_BYTES })
);
// ============================================================================
// SERVER STARTUP
// ============================================================================

// Cleanup: On server boot, delete any leftover files in tmp/ (which could only
// have come from an ungraceful shutdown/crash during a previous upload).
await rm(TMP_DIR, { recursive: true, force: true });
await mkdir(TMP_DIR, { recursive: true });

// Start the HTTP listener
app.listen(PORT, () => {
	console.log(`storage node listening on :${PORT}, data in ${path.resolve(DATA_DIR)}, fsync=${FSYNC}`);
	startHeartbeat({
		nodeId: NODE_ID,
		secret: TICKET_SECRET,
		masterUrl: MASTER_URL,
		intervalMs: Number(process.env.HEARTBEAT_INTERVAL_MS || 5000),
		dataDir: DATA_DIR,
	});
});


/*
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
*/