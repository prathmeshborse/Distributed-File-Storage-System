#!/usr/bin/env bash
# Start ONE storage node, for example to bring back a node you killed.
#
#   bash scripts/start-node.sh 2     # starts node-2 on port 4002
#
# Uses the same data folder as start-nodes.sh, so the node keeps its chunks.
# Run it in its own terminal (it stays in the foreground). Ctrl+C stops it.

n=${1:?usage: bash scripts/start-node.sh <1-5>}
cd "$(dirname "$0")/../storage-node" || exit 1

PORT=$((4000 + n)) NODE_ID="node-$n" DATA_DIR="./data/node-$n" exec node src/server.js