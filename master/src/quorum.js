import { verifyTicket } from './tickets/ticket.js';

const MAX_CONFIRMATIONS_PER_CHUNK = 10;
const MAX_RECEIPT_LENGTH = 2048;

// Check the shape of what the client sent to /complete:
//   { chunks: [ { index: 0, confirmations: [ { node: 'node-3', receipt: '...' }, ... ] }, ... ] }
// The client must report on EVERY chunk of the file (an empty confirmations list is allowed).
// Returns { ok: true, value: Map(index -> [{ node, receipt }]) } or { ok: false, error }.
export function validateCompleteBody(body, totalChunks) {
    if (!body || typeof body !== 'object' || !Array.isArray(body.chunks)) {
        return { ok: false, error: 'body must look like { chunks: [...] }' };
    }
    if (body.chunks.length !== totalChunks) {
        return {
            ok: false,
            error: `expected a report for all ${totalChunks} chunks, got ${body.chunks.length}`,
        };
    }

    const report = new Map();
    for (const entry of body.chunks) {
        if (!entry || !Number.isInteger(entry.index) || entry.index < 0 || entry.index >= totalChunks) {
            return { ok: false, error: 'every chunk entry needs a valid index' };
        }
        if (report.has(entry.index)) {
            return { ok: false, error: `chunk ${entry.index} is reported twice` };
        }
        if (!Array.isArray(entry.confirmations) || entry.confirmations.length > MAX_CONFIRMATIONS_PER_CHUNK) {
            return { ok: false, error: `chunk ${entry.index}: confirmations must be an array (max ${MAX_CONFIRMATIONS_PER_CHUNK})` };
        }

        const confirmations = [];
        for (const c of entry.confirmations) {
            if (
                !c ||
                typeof c.node !== 'string' ||
                typeof c.receipt !== 'string' ||
                c.receipt.length > MAX_RECEIPT_LENGTH
            ) {
                return { ok: false, error: `chunk ${entry.index}: each confirmation needs a node and a receipt` };
            }
            confirmations.push({ node: c.node, receipt: c.receipt });
        }
        report.set(entry.index, confirmations);
    }

    return { ok: true, value: report };
}

// Decide which confirmations are real, and whether every chunk reached the write quorum.
//   chunks: [{ id, index, hash, plannedNodes: ['node-1', ...] }]   (from the database)
//   report: Map(index -> [{ node, receipt }])                      (from the client)
// A confirmation counts only if ALL of these are true:
//   - the node was actually planned for that chunk
//   - the receipt is genuinely signed by a node (verifyTicket), for THIS chunk and THIS node
//   - the same node was not already counted for this chunk
export function evaluateConfirmations({ chunks, report, quorum, secret, now = Date.now() }) {
    const results = chunks.map((chunk) => {
        const confirmed = [];
        for (const c of report.get(chunk.index) || []) {
            if (confirmed.includes(c.node)) continue;
            if (!chunk.plannedNodes.includes(c.node)) continue;
            const check = verifyTicket(
                c.receipt,
                secret,
                { op: 'stored', hash: chunk.hash, node: c.node },
                now
            );
            if (check.ok) confirmed.push(c.node);
        }
        const unconfirmed = chunk.plannedNodes.filter((n) => !confirmed.includes(n));
        return {
            chunkId: chunk.id,
            index: chunk.index,
            hash: chunk.hash,
            confirmed,
            unconfirmed,
            metQuorum: confirmed.length >= quorum,
        };
    });

    return { ok: results.every((r) => r.metQuorum), chunks: results };
}