// The local cluster layout, in one place.
//
// backend/master/db/schema.sql seeds the same five nodes; shared/common/test/common.test.js
// fails if the two ever disagree.

// 127.0.0.1 rather than "localhost": on macOS "localhost" means both ::1 (IPv6) and 127.0.0.1,
// Node.js tries both with a 250 ms limit each, and under a burst of parallel uploads those
// attempts can time out even though the server is fine.
export const HOST = '127.0.0.1';

export const NODE_COUNT = 5;
export const FIRST_NODE_PORT = 4001;
export const MASTER_PORT = 3000;
export const CONTROLLER_PORT = 4100;

// [{ id: 'node-1', number: 1, port: 4001, address: 'http://127.0.0.1:4001' }, ...]
export const NODES = Array.from({ length: NODE_COUNT }, (_, i) => {
  const number = i + 1;
  const port = FIRST_NODE_PORT + i;
  return { id: `node-${number}`, number, port, address: `http://${HOST}:${port}` };
});

export const nodeById = (id) => NODES.find((n) => n.id === id);

export const MASTER_URL = `http://${HOST}:${MASTER_PORT}`;
export const CONTROLLER_URL = `http://${HOST}:${CONTROLLER_PORT}`;
