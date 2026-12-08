// In-memory sources and sinks (browser-safe). Used by the stop/start scenario.

// An upload source over bytes already in memory.
export function memorySource(name, bytes) {
  return {
    name,
    size: bytes.length,
    read: async (offset, length) => bytes.subarray(offset, offset + length),
    close: async () => {},
  };
}

// A download sink that collects the file in memory; finish() returns the bytes.
export function memorySink(totalSize) {
  const buffer = new Uint8Array(totalSize);
  return {
    write: async (offset, bytes) => buffer.set(bytes, offset),
    finish: async () => buffer,
    abort: async () => {},
  };
}

// `size` random bytes (crypto.getRandomValues fills at most 64 KiB per call).
export function randomBytes(size) {
  const bytes = new Uint8Array(size);
  for (let off = 0; off < size; off += 65536) {
    globalThis.crypto.getRandomValues(bytes.subarray(off, Math.min(off + 65536, size)));
  }
  return bytes;
}
