import { createWriteStream, createReadStream } from 'node:fs';
import { mkdir, readdir, rename, rm, open, stat } from 'node:fs/promises';
import { pipeline } from 'node:stream/promises';
import { Transform } from 'node:stream';
import { createHash, randomUUID } from 'node:crypto';
import path from 'node:path';

export const HASH_RE = /^[a-f0-9]{64}$/;

// Passes bytes through unchanged while counting them and computing their SHA-256.
// Aborts the stream (error code TOO_LARGE) once more than maxBytes have arrived.
export class HashingTransform extends Transform {
  constructor(maxBytes) {
    super();
    this.hash = createHash('sha256');
    this.bytes = 0;
    this.maxBytes = maxBytes;
  }

  _transform(chunk, _encoding, cb) {
    this.bytes += chunk.length;
    if (this.bytes > this.maxBytes) {
      const err = new Error('chunk too large');
      err.code = 'TOO_LARGE';
      return cb(err);
    }
    this.hash.update(chunk);
    cb(null, chunk);
  }

  digest() {
    return this.hash.digest('hex');
  }
}

// Everything a storage node does with chunk files on disk. Uploads (server.js) and
// repair copies (replicate.js) both write through `write`, so the safety steps live in one place.
//
// Layout:  <dataDir>/ab/cd/abcd1234...   (sharded like .git/objects, so no folder gets huge)
//          <dataDir>/tmp/                (half-written chunks; emptied at startup)
export function createChunkStore({ dataDir, maxChunkBytes = 16 * 1024 * 1024, fsync = true }) {
  const tmpDir = path.join(dataDir, 'tmp');
  const pathFor = (hash) => path.join(dataDir, hash.slice(0, 2), hash.slice(2, 4), hash);

  // true if the chunk is stored, false if not; other disk errors are thrown.
  async function has(hash) {
    try {
      await stat(pathFor(hash));
      return true;
    } catch (err) {
      if (err.code === 'ENOENT') return false;
      throw err;
    }
  }

  // Size in bytes, or null if the chunk is not stored.
  async function sizeOf(hash) {
    try {
      return (await stat(pathFor(hash))).size;
    } catch (err) {
      if (err.code === 'ENOENT') return null;
      throw err;
    }
  }

  const readStream = (hash) => createReadStream(pathFor(hash));

  // Store the bytes from `source` (a readable stream) as chunk `hash`:
  //   1. stream into a temp file while hashing   (only ~64 KB in memory at a time)
  //   2. reject the bytes if their SHA-256 is not `hash`         -> error code HASH_MISMATCH
  //   3. fsync, so the chunk survives a power cut
  //   4. rename into place: atomic, so readers see the whole chunk or nothing
  // Returns { size }. On any error the temp file is removed and the error is rethrown.
  async function write(hash, source) {
    const tmpPath = path.join(tmpDir, `${hash}.${randomUUID()}.tmp`);
    try {
      await mkdir(tmpDir, { recursive: true });
      const hasher = new HashingTransform(maxChunkBytes);
      await pipeline(source, hasher, createWriteStream(tmpPath));

      const actual = hasher.digest();
      if (actual !== hash) {
        const err = new Error('hash mismatch');
        err.code = 'HASH_MISMATCH';
        err.actual = actual;
        throw err;
      }

      if (fsync) {
        const fh = await open(tmpPath, 'r+');
        try {
          await fh.sync();
        } finally {
          await fh.close();
        }
      }

      const finalPath = pathFor(hash);
      await mkdir(path.dirname(finalPath), { recursive: true });
      await rename(tmpPath, finalPath);
      return { size: hasher.bytes };
    } catch (err) {
      await rm(tmpPath, { force: true }).catch(() => {});
      throw err;
    }
  }

  // Delete leftovers of uploads that were cut off by a crash.
  async function resetTmp() {
    await rm(tmpDir, { recursive: true, force: true });
    await mkdir(tmpDir, { recursive: true });
  }

  // How many chunks are stored, and how many bytes they take. Walks the shard folders.
  async function usage() {
    let chunks = 0;
    let bytes = 0;
    const list = (dir) => readdir(dir, { withFileTypes: true }).catch(() => []);
    for (const a of await list(dataDir)) {
      if (!a.isDirectory() || a.name === 'tmp') continue;
      for (const b of await list(path.join(dataDir, a.name))) {
        if (!b.isDirectory()) continue;
        for (const f of await list(path.join(dataDir, a.name, b.name))) {
          if (!f.isFile() || !HASH_RE.test(f.name)) continue;
          chunks++;
          bytes += (await stat(path.join(dataDir, a.name, b.name, f.name))).size;
        }
      }
    }
    return { chunks, bytes };
  }

  return { dataDir, pathFor, has, sizeOf, readStream, write, resetTmp, usage };
}
