// Browser adapters for the upload and download engines (used by the web UI, next phase).

// An upload source backed by a File from <input type="file">.
export function browserFileSource(file) {
  return {
    name: file.name,
    size: file.size,
    async read(offset, length) {
      return new Uint8Array(await file.slice(offset, offset + length).arrayBuffer());
    },
    close: async () => {},
  };
}

// A download sink that collects the chunks in memory and returns a Blob at the end.
// Fine for the file sizes a local demo uses.
export function blobSink(totalSize, type = 'application/octet-stream') {
  const buffer = new Uint8Array(totalSize);
  return {
    async write(offset, bytes) {
      buffer.set(bytes, offset);
    },
    async finish() {
      return new Blob([buffer], { type });
    },
    async abort() {},
  };
}
