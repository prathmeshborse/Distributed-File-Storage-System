-- Distributed File Storage System: metadata schema
-- Postgres is the source of truth for WHAT exists and WHERE it actually is.
-- (The hash ring only decides where chunks SHOULD go. Reads use chunk_locations.)

-- Make re-running this file safe while you are experimenting.
DROP TABLE IF EXISTS chunk_locations;
DROP TABLE IF EXISTS chunks;
DROP TABLE IF EXISTS files;
DROP TABLE IF EXISTS nodes;
DROP TABLE IF EXISTS users;

CREATE TABLE users (
    id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    email         TEXT NOT NULL UNIQUE,
    password_hash TEXT NOT NULL,
    created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- One row per storage server. Heartbeats live in Redis; this table is the durable record.
CREATE TABLE nodes (
    id             TEXT PRIMARY KEY,                 -- e.g. 'node-1'
    address        TEXT NOT NULL,                    -- e.g. 'http://storage-1:4001'
    status         TEXT NOT NULL DEFAULT 'alive'
                   CHECK (status IN ('alive', 'dead', 'draining')),
    last_heartbeat TIMESTAMPTZ,                      -- when the Master last saw this node come alive
    status_changed_at TIMESTAMPTZ NOT NULL DEFAULT now() -- when the status last changed (repair waits after a death)
);

CREATE TABLE files (
    id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id      UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    filename     TEXT NOT NULL,
    total_size   BIGINT NOT NULL CHECK (total_size >= 0),
    total_chunks INT NOT NULL CHECK (total_chunks > 0),
    status       TEXT NOT NULL DEFAULT 'uploading'
                 CHECK (status IN ('uploading', 'complete', 'failed')),
    created_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- One row per chunk of a file. chunk_index gives the order for reassembly.
CREATE TABLE chunks (
    id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    file_id     UUID NOT NULL REFERENCES files(id) ON DELETE CASCADE,
    chunk_index INT NOT NULL CHECK (chunk_index >= 0),
    chunk_hash  CHAR(64) NOT NULL,                   -- SHA-256 hex
    size        INT NOT NULL CHECK (size > 0),
    UNIQUE (file_id, chunk_index)                    -- a file cannot have two chunk #3
);

-- "This chunk is on this node." One row per replica.
--   pending   = ticket issued, node has not confirmed yet
--   committed = node confirmed it wrote the chunk to disk
--   lost      = node died or the chunk was found corrupt
CREATE TABLE chunk_locations (
    chunk_id   UUID NOT NULL REFERENCES chunks(id) ON DELETE CASCADE,
    node_id    TEXT NOT NULL REFERENCES nodes(id),
    status     TEXT NOT NULL DEFAULT 'pending'
               CHECK (status IN ('pending', 'committed', 'lost')),
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (chunk_id, node_id)                  -- same chunk on same node only once
);

-- Indexes for the queries the system runs constantly.
CREATE INDEX idx_files_user            ON files (user_id);
CREATE INDEX idx_chunks_hash           ON chunks (chunk_hash);
CREATE INDEX idx_locations_node_status ON chunk_locations (node_id, status);
CREATE INDEX idx_locations_chunk       ON chunk_locations (chunk_id, status);

-- Seed some nodes so you can experiment right away.
INSERT INTO nodes (id, address) VALUES
    ('node-1', 'http://localhost:4001'),
    ('node-2', 'http://localhost:4002'),
    ('node-3', 'http://localhost:4003'),
    ('node-4', 'http://localhost:4004'),
    ('node-5', 'http://localhost:4005');