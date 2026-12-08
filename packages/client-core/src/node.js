// Node-only adapters: read the upload from a file on disk, write the download to one.
// (The browser equivalents are in browser.js.)
import { open, rename, rm, stat } from 'node:fs/promises';
import path from 'node:path';

// An upload source backed by a file. Call close() when finished.
export async function fileSource(filePath) {
  const { size } = await stat(filePath);
  const fh = await open(filePath, 'r');
  return {
    name: path.basename(filePath),
    size,
    async read(offset, length) {
      const buf = Buffer.alloc(length);
      const { bytesRead } = await fh.read(buf, 0, length, offset);
      return bytesRead === length ? buf : buf.subarray(0, bytesRead);
    },
    close: () => fh.close(),
  };
}

// A download sink that writes to "<outputPath>.partial" and renames it only when every chunk
// is verified, so a failed download never leaves a broken file behind.
export async function fileSink(outputPath) {
  const partial = `${outputPath}.partial`;
  const fh = await open(partial, 'w');
  let closed = false;
  const close = async () => {
    if (!closed) {
      closed = true;
      await fh.close();
    }
  };
  return {
    async write(offset, bytes) {
      await fh.write(bytes, 0, bytes.length, offset);
    },
    async finish() {
      await close();
      await rename(partial, outputPath);
      return path.resolve(outputPath);
    },
    async abort() {
      await close();
      await rm(partial, { force: true });
    },
  };
}
