#!/usr/bin/env bash
# Starts 5 storage nodes on ports 4001-4005 (node-1 ... node-5).
# Each node keeps its own data folder: storage-node/data/node-1, node-2, ...
# Press Ctrl+C to stop all of them.
#
# Run from the project root:   bash scripts/start-nodes.sh

cd "$(dirname "$0")/../storage-node" || exit 1

pids=()
for i in 1 2 3 4 5; do
  PORT=$((4000 + i)) NODE_ID="node-$i" DATA_DIR="./data/node-$i" node src/server.js &
  pids+=($!)
done

trap 'kill "${pids[@]}" 2>/dev/null' INT TERM EXIT
wait