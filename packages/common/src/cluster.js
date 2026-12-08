// The local cluster layout, in one place.
//
// master/db/schema.sql seeds the same five nodes; packages/common/test/cluster.test.js
// fails if the two ever disagree.

export const NODE_COUNT = 5;
export const FIRST_NODE_PORT = 4001;
export const MASTER_PORT = 3000;
export const CONTROLLER_PORT = 4100;

// [{ id: 'node-1', number: 1, port: 4001, address: 'http://localhost:4001' }, ...]
export const NODES = Array.from({ length: NODE_COUNT }, (_, i) => {
  const number = i + 1;
  const port = FIRST_NODE_PORT + i;
  return { id: `node-${number}`, number, port, address: `http://localhost:${port}` };
});

export const nodeById = (id) => NODES.find((n) => n.id === id);
