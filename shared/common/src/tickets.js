import { createHmac, timingSafeEqual } from 'node:crypto';

// A ticket is a short, signed permission slip, shaped like a tiny JWT:
//
//   <payloadBase64url>.<signatureBase64url>
//   payload = { op, hash, node, exp }   exp is a Unix time in seconds
//
// The Master and the storage nodes share one secret. The client never sees the secret:
// it only carries tickets from the Master to the nodes and receipts back.
//
// Operations in use:
//   put        client may store chunk <hash> on <node>
//   get        client (or another node) may read chunk <hash> from <node>
//   replicate  the Master asks <node> to fetch chunk <hash> from another node
//   stored     receipt: <node> proves it wrote chunk <hash> to disk
//   heartbeat  <node> says "I am alive" (hash is the fixed label HEARTBEAT_SUBJECT)
//
// The long explanation (roles, request flow, why each check exists) is in
// docs/learning-notes.md, section "Tickets".

const toBase64Url = (buf) => Buffer.from(buf).toString('base64url');

// Create a signed ticket. `now` is in milliseconds and is a parameter so tests can fix the clock.
export function signTicket({ op, hash, node }, secret, ttlSeconds = 300, now = Date.now()) {
  const payload = { op, hash, node, exp: Math.floor(now / 1000) + ttlSeconds };
  const payloadB64 = toBase64Url(JSON.stringify(payload));
  const signature = createHmac('sha256', secret).update(payloadB64).digest();
  return `${payloadB64}.${toBase64Url(signature)}`;
}

// Check a ticket against the action actually being attempted.
// Returns { ok: true } or { ok: false, reason }.
export function verifyTicket(token, secret, expected, now = Date.now()) {
  if (typeof token !== 'string') return { ok: false, reason: 'malformed' };
  const parts = token.split('.');
  if (parts.length !== 2) return { ok: false, reason: 'malformed' };
  const [payloadB64, signatureB64] = parts;

  // 1) Check the signature BEFORE reading the payload: never parse unauthenticated input.
  //    timingSafeEqual compares every byte, so response time leaks nothing.
  const expectedSig = createHmac('sha256', secret).update(payloadB64).digest();
  const clientSig = Buffer.from(signatureB64, 'base64url');
  if (expectedSig.length !== clientSig.length || !timingSafeEqual(expectedSig, clientSig)) {
    return { ok: false, reason: 'bad signature' };
  }

  // 2) The payload is authentic, so it is safe to parse.
  let payload;
  try {
    payload = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8'));
  } catch {
    return { ok: false, reason: 'malformed' };
  }

  // 3) Not expired, and scoped to exactly this operation, chunk and node.
  if (payload.exp < Math.floor(now / 1000)) return { ok: false, reason: 'expired' };
  if (payload.op !== expected.op) return { ok: false, reason: 'wrong operation' };
  if (payload.hash !== expected.hash) return { ok: false, reason: 'wrong chunk' };
  if (payload.node !== expected.node) return { ok: false, reason: 'wrong node' };

  return { ok: true };
}

// ---------- receipts: "node X stored chunk H" ----------

export const RECEIPT_TTL_SECONDS = 3600;

export function makeReceipt(hash, nodeId, secret, now = Date.now()) {
  return signTicket({ op: 'stored', hash, node: nodeId }, secret, RECEIPT_TTL_SECONDS, now);
}

export function verifyReceipt(receipt, hash, nodeId, secret, now = Date.now()) {
  return verifyTicket(receipt, secret, { op: 'stored', hash, node: nodeId }, now);
}

// ---------- heartbeats: "node X is alive" ----------

// A heartbeat ticket has no chunk, so both sides use this fixed label in the hash field.
export const HEARTBEAT_SUBJECT = 'heartbeat';
// A captured heartbeat stops working after this many seconds.
export const HEARTBEAT_TICKET_TTL_SECONDS = 10;

export function signHeartbeat(nodeId, secret, now = Date.now()) {
  return signTicket(
    { op: 'heartbeat', hash: HEARTBEAT_SUBJECT, node: nodeId },
    secret,
    HEARTBEAT_TICKET_TTL_SECONDS,
    now
  );
}

export function verifyHeartbeat(token, secret, nodeId, now = Date.now()) {
  return verifyTicket(token, secret, { op: 'heartbeat', hash: HEARTBEAT_SUBJECT, node: nodeId }, now);
}
