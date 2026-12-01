import { createHmac, timingSafeEqual } from 'node:crypto';

// ============================================================================
// FORMAT OVERVIEW
// ============================================================================
// A Ticket is a single URL-safe string structured similarly to a JWT:
//   <payloadBase64>.<signatureBase64>
//
// 1. payloadBase64:
//    JSON object containing permissions, encoded in Base64URL:
//    {
//      op:   'put' | 'get',        // The action allowed
//      hash: '<chunk sha256>',     // The specific content-addressed chunk
//      node: 'node-2',             // The specific node targeted
//      exp:  <unix timestamp sec>  // Expiration time in seconds
//    }
//
// 2. signatureBase64:
//    An HMAC-SHA256 signature generated across `payloadBase64` using a shared
//    secret key, proving the payload was not forged or altered.
// ============================================================================

/**
 * Helper: Converts any Buffer or string into a URL-safe Base64 string.
 * Base64URL replaces '+' with '-' and '/' with '_', making the token safe
 * to use inside HTTP headers, query parameters, and URLs without encoding issues.
 */
function toBase64Url(buf) {
	return Buffer.from(buf).toString('base64url');
}

/**
 * ISSUANCE FUNCTION (Runs on the Auth / Master Coordinator)
 * 
 * Creates a signed ticket authorizing an operation on a specific chunk & node.
 * 
 * @param {Object} claim - { op: 'put'|'get', hash: string, node: string }
 * @param {string} secret - The private HMAC shared secret key
 * @param {number} ttlSeconds - Time-To-Live in seconds (default: 5 minutes)
 * @param {number} now - Current time in ms (parameterized for deterministic testing)
 * @returns {string} The serialized ticket: `<payloadB64>.<signatureB64>`
 */
export function signTicket({ op, hash, node }, secret, ttlSeconds = 300, now = Date.now()) {
	const payload = {
		op,
		hash,
		node,
		// Convert current milliseconds to whole seconds and add TTL
		exp: Math.floor(now / 1000) + ttlSeconds,
	};

	// Step 1: Serialize and encode the payload
	const payloadB64 = toBase64Url(JSON.stringify(payload));

	// Step 2: Compute HMAC-SHA256 signature using the secret key
	const signature = createHmac('sha256', secret).update(payloadB64).digest();

	// Step 3: Return concatenated payload and signature
	return `${payloadB64}.${toBase64Url(signature)}`;
}

/**
 * VERIFICATION FUNCTION (Runs on the Storage Node)
 * 
 * Inspects an incoming ticket to verify that it is authentic, unexpired,
 * and matches the exact HTTP action the client is attempting to perform.
 * 
 * @param {string} token - The incoming `<payloadB64>.<signatureB64>` string
 * @param {string} secret - The private HMAC secret known by the storage node
 * @param {Object} expected - The action being attempted: { op, hash, node }
 * @param {number} now - Current time in ms (default: system clock)
 * @returns {{ ok: boolean, reason?: string }}
 */
export function verifyTicket(token, secret, expected, now = Date.now()) {
	// --------------------------------------------------------------------------
	// STEP 1: Format Checks
	// --------------------------------------------------------------------------
	if (typeof token !== 'string') {
		return { ok: false, reason: 'malformed' };
	}

	// Must have exactly two parts: [payload, signature]
	const parts = token.split('.');
	if (parts.length !== 2) {
		return { ok: false, reason: 'malformed' };
	}
	const [payloadB64, signatureB64] = parts;

	// --------------------------------------------------------------------------
	// STEP 2: Cryptographic Verification (BEFORE touching the payload!)
	// SECURITY RULE: Never parse or trust unauthenticated user input.
	// --------------------------------------------------------------------------

	// Recompute what the signature SHOULD be using our local secret
	const expectedSig = createHmac('sha256', secret).update(payloadB64).digest();

	// Decode the signature the client sent
	const clientSig = Buffer.from(signatureB64, 'base64url');

	// Compare using constant-time comparison (prevents timing-attack exploits).
	// Note: timingSafeEqual throws a RangeError if buffer lengths differ.
	if (expectedSig.length !== clientSig.length || !timingSafeEqual(expectedSig, clientSig)) {
		return { ok: false, reason: 'bad signature' };
	}

	// --------------------------------------------------------------------------
	// STEP 3: Parse Payload
	// At this point, we know with mathematical certainty that this payload was
	// created by our Coordinator and has not been tampered with by anyone.
	// --------------------------------------------------------------------------
	let payload;
	try {
		const jsonString = Buffer.from(payloadB64, 'base64url').toString('utf8');
		payload = JSON.parse(jsonString);
	} catch {
		return { ok: false, reason: 'malformed' };
	}

	// --------------------------------------------------------------------------
	// STEP 4: Expiration Check
	// Compare timestamps (convert `now` ms to seconds to match payload.exp)
	// --------------------------------------------------------------------------
	const nowSeconds = Math.floor(now / 1000);
	if (payload.exp < nowSeconds) {
		return { ok: false, reason: 'expired' };
	}

	// --------------------------------------------------------------------------
	// STEP 5: Authorization Scope Checks
	// Prevent replay / reuse attacks on the wrong endpoint, chunk, or node.
	// --------------------------------------------------------------------------
	if (payload.op !== expected.op) {
		return { ok: false, reason: 'wrong operation' };
	}
	if (payload.hash !== expected.hash) {
		return { ok: false, reason: 'wrong chunk' };
	}
	if (payload.node !== expected.node) {
		return { ok: false, reason: 'wrong node' };
	}

	// --------------------------------------------------------------------------
	// SUCCESS: All security checks passed
	// --------------------------------------------------------------------------
	return { ok: true };
}


// ============================================================================
// ARCHITECTURE, ROLES & SECURITY REFERENCE GUIDE
// ============================================================================
/*
  1. THE THREE ROLES:
  -------------------
  * ACTOR A: The Client (Untrusted)
	- Web browser, mobile app, or CLI.
	- NEVER possesses the SECRET key.
	- Only receives the finished ticket string and forwards it to storage nodes.
	- Can inspect payload data (Base64 is readable), but CANNOT modify it.

  * ACTOR B: The Master / Coordinator (Trusted)
	- Has access to user databases, auth tokens, and permissions.
	- Holds the SECRET key in its local environment variables.
	- Calls `signTicket(...)` to issue short-lived tickets for valid requests.

  * ACTOR C: The Storage Node (Trusted)
	- Holds the exact same SECRET key in its local environment variables.
	- Runs `verifyTicket(...)` before accepting uploads or serving downloads.
	- Does not need to call the Master database; it verifies mathematically!


  2. END-TO-END REQUEST FLOW:
  ---------------------------
   Client (Untrusted)        Coordinator (Trusted)        Storage Node (Trusted)
	   │                              │                              │
	   │── 1. "Can I upload chunk X?"─►│                              │
	   │   (Sends user credentials)   │                              │
	   │                              │── Check user permissions     │
	   │                              │── signTicket(claim, SECRET)  │
	   │◄── 2. Returns Ticket ────────┤                              │
	   │       (payload.signature)    │                              │
	   │                                                             │
	   │── 3. POST /chunks/X ────────────────────────────────────────►│
	   │      Header: Bearer <ticket>                                │
	   │      Body:   [raw binary bytes...]                          │── verifyTicket(ticket,
	   │                                                             │                SECRET,
	   │                                                             │                expected)
	   │                                                             │── [Valid!] Stores chunk
	   │◄── 4. HTTP 201 Created ─────────────────────────────────────│


  3. KEY SECURITY PRINCIPLES IMPLEMENTED HERE:
  --------------------------------------------
  A. Authentication Before Processing (DoS Protection):
	 We verify the HMAC signature *before* parsing the JSON. If an attacker
	 sends a 100MB malformed string, we discard it at Step 2 without spending
	 CPU or memory parsing it in Step 3.

  B. Timing-Attack Defense (`timingSafeEqual`):
	 Standard string equality (`===`) exits early on the first mismatched
	 character. Attackers can measure the response time in nanoseconds to
	 guess valid signatures character-by-character. `timingSafeEqual` always
	 compares every byte, taking constant time regardless of where mismatches occur.

  C. Replay & Misuse Defense:
	 Tickets are bound to:
	   - A single operation (`op: 'put'`) -> cannot be used to read or delete.
	   - A single chunk hash (`hash`)      -> cannot be reused for another file.
	   - A single node (`node: 'node-2'`)  -> cannot be forwarded to node-3.
	   - A short TTL (`exp`)               -> expires quickly (e.g., 5 minutes).

  D. Encoding != Encryption:
	 Base64URL is NOT encryption. Anyone who intercepts the token can read the
	 payload contents. It only provides INTEGRITY (tamper-proofing), not secrecy.
*/