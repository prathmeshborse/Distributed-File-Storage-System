// End-to-end smoke test with ONE small chunk:
//   1) upload-init   2) upload the chunk to every target node   3) complete
//
// Run from the project root:   node scripts/smoke-test.mjs
// Optional text to upload:     node scripts/smoke-test.mjs "my own text"
//
// Needs: Postgres up, Master on :3000, storage nodes on :4001-4005.
import { createHash } from 'node:crypto';

const MASTER = process.env.MASTER_URL || 'http://localhost:3000';

const text = process.argv[2] || `hello from the smoke test at ${new Date().toISOString()}`;
const data = Buffer.from(text);
const hash = createHash('sha256').update(data).digest('hex');
console.log(`chunk: ${data.length} bytes, sha256 ${hash.slice(0, 12)}...`);

// 1) Ask the Master where to send the chunk
const initRes = await fetch(`${MASTER}/api/files/upload-init`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
        filename: 'smoke.txt',
        chunks: [{ index: 0, hash, size: data.length }],
    }),
});
const init = await initRes.json();
console.log(`\n1) upload-init: HTTP ${initRes.status}`);
if (!initRes.ok) {
    console.log(init);
    process.exit(1);
}
console.log(`   fileId ${init.fileId}`);

// 2) Send the chunk to each target node with its ticket, and collect the receipts
console.log('\n2) uploading to the target nodes:');
const confirmations = [];
for (const target of init.chunks[0].targets) {
    try {
        const res = await fetch(target.url, {
            method: 'POST',
            headers: { Authorization: `Bearer ${target.ticket}` },
            body: data,
        });
        const body = await res.json();
        console.log(`   ${target.node}: HTTP ${res.status}`);
        if (res.ok && body.receipt) {
            confirmations.push({ node: target.node, receipt: body.receipt });
        }
    } catch (err) {
        // A node that is down is exactly the case the write quorum exists for.
        console.log(`   ${target.node}: FAILED (${err.cause?.code || err.message})`);
    }
}

// 3) Tell the Master which nodes confirmed
const doneRes = await fetch(`${MASTER}/api/files/${init.fileId}/complete`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ chunks: [{ index: 0, confirmations }] }),
});
console.log(`\n3) complete: HTTP ${doneRes.status}`);
console.log(JSON.stringify(await doneRes.json(), null, 2));