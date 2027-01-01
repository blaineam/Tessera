/**
 * Tessera Worker — Stripe Fulfillment + Trial Registry + Device Activation
 *
 * A Cloudflare Worker that handles:
 * 1. Stripe webhooks → automatic license generation
 * 2. Trial registration → prevents unlimited trial resets
 * 3. Device activation → seat limiting per license key
 *
 * The trial registry and activation system use Cloudflare KV
 * (free tier: 100K reads/day, 1K writes/day) to store state server-side.
 *
 * Routes:
 *   POST /webhook                — Stripe webhook handler
 *   POST /trial/register         — Register a trial start (app calls this)
 *   POST /trial/check            — Check if a machine already had a trial
 *   POST /activation/activate    — Register a device for a license
 *   POST /activation/deactivate  — Release a device seat
 *   POST /activation/check       — Check if a device is still activated
 *   GET  /health                 — Health check
 *
 * Environment variables (set in Cloudflare dashboard):
 *   STRIPE_WEBHOOK_SECRET  — Stripe webhook signing secret (whsec_...)
 *   STRIPE_SECRET_KEY      — Stripe API secret key (sk_live_...)
 *   GITHUB_TOKEN           — GitHub PAT with repo + actions scope
 *   GITHUB_REPO            — e.g. "username/repo-with-tessera"
 *   GITHUB_WORKFLOW_ID     — e.g. "tessera-generate-license.yml"
 *   TESSERA_APP            — app slug for the workflow `app` input (default: "ari")
 *   TESSERA_PII_PUBLIC_KEY — optional PEM override for the PII encryption key
 *   TRIAL_SECRET           — Shared secret for trial + activation API authentication
 *   MAX_DEVICES            — Maximum devices per license (default: 3)
 *   ALLOWED_ORIGIN         — Allowed CORS origin (default: none — native apps don't need CORS)
 *   LICENSE_PUBLIC_KEYS    — JSON {"<app_id>": "<base64 Ed25519 public key>"}; activation v2 verifies the license key against it
 *   RESPONSE_SIGNING_KEY   — Ed25519 private key (base64, 32 bytes) for signing API responses
 *
 * KV Namespace binding:
 *   TRIAL_KV               — Cloudflare KV namespace for trial + activation records
 *
 * Deploy:
 *   npx wrangler deploy --name tessera
 */

export {
  authorizeActivation,
  verifyLicenseProof,
  verifyRequestHMACv2,
  verifyRequestHMAC,
  computeHMAC
};

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    // CORS headers — restricted to configured origin (native apps don't need CORS)
    const allowedOrigin = env.ALLOWED_ORIGIN || "";
    const requestOrigin = request.headers.get("Origin") || "";
    const corsHeaders = {};

    if (allowedOrigin && requestOrigin === allowedOrigin) {
      corsHeaders["Access-Control-Allow-Origin"] = allowedOrigin;
      corsHeaders["Access-Control-Allow-Methods"] = "POST, OPTIONS";
      corsHeaders["Access-Control-Allow-Headers"] = "Content-Type";
    }

    if (request.method === "OPTIONS") {
      if (!allowedOrigin || requestOrigin !== allowedOrigin) {
        return new Response(null, { status: 403 });
      }
      return new Response(null, { headers: corsHeaders });
    }

    try {
      // --- Health ---
      if (url.pathname === "/health") {
        return jsonResponse({ status: "ok", service: "tessera" }, 200, corsHeaders);
      }

      // --- Rate limiting (basic per-IP) ---
      const clientIP = request.headers.get("CF-Connecting-IP") || "unknown";
      const rateLimitResult = await checkRateLimit(env, clientIP, url.pathname);
      if (!rateLimitResult.allowed) {
        return jsonResponse({ error: "rate limit exceeded" }, 429, corsHeaders);
      }

      // --- Request body size limit (64KB max for API endpoints) ---
      const contentLength = parseInt(request.headers.get("Content-Length") || "0");
      if (contentLength > 65536) {
        return jsonResponse({ error: "request too large" }, 413, corsHeaders);
      }

      // --- Trial Registration ---
      if (url.pathname === "/trial/register" && request.method === "POST") {
        return await handleTrialRegister(request, env, corsHeaders);
      }

      // --- Trial Check ---
      if (url.pathname === "/trial/check" && request.method === "POST") {
        return await handleTrialCheck(request, env, corsHeaders);
      }

      // --- Device Activation ---
      if (url.pathname === "/activation/activate" && request.method === "POST") {
        return await handleActivationActivate(request, env, corsHeaders);
      }

      if (url.pathname === "/activation/deactivate" && request.method === "POST") {
        return await handleActivationDeactivate(request, env, corsHeaders);
      }

      if (url.pathname === "/activation/check" && request.method === "POST") {
        return await handleActivationCheck(request, env, corsHeaders);
      }

      // --- Stripe Webhook ---
      if (url.pathname === "/webhook" && request.method === "POST") {
        return await handleStripeWebhook(request, env);
      }

      return new Response("Not found", { status: 404 });
    } catch (err) {
      console.error("Worker error:", err);
      return jsonResponse({ error: "internal error" }, 500, corsHeaders);
    }
  }
};

// ============================================================
// Rate Limiting (basic per-IP using KV with TTL)
// ============================================================

async function checkRateLimit(env, clientIP, pathname) {
  // Rate limit: 30 requests per minute per IP for trial/activation endpoints
  if (!pathname.startsWith("/trial/") && !pathname.startsWith("/activation/")) {
    return { allowed: true };
  }

  const key = `ratelimit:${clientIP}:${Math.floor(Date.now() / 60000)}`;
  const current = parseInt(await env.TRIAL_KV.get(key)) || 0;

  if (current >= 30) {
    return { allowed: false };
  }

  // Increment (TTL of 120 seconds ensures cleanup)
  await env.TRIAL_KV.put(key, String(current + 1), { expirationTtl: 120 });
  return { allowed: true };
}

// ============================================================
// Trial Registry (HMAC-authenticated, MITM-resistant)
// ============================================================
//
// The TRIAL_SECRET never goes over the wire. Both sides prove
// they know it via HMAC:
//
// Request:  {fingerprint, app_id, timestamp, request_hmac}
//   request_hmac = HMAC(secret, fingerprint + ":" + app_id + ":" + timestamp)
//
// Response: {used/allowed, registered_at, nonce, hmac, ed25519_sig}
//   hmac = HMAC(secret, action + ":" + fingerprint + ":" + nonce + ":" + registered_at)
//   ed25519_sig = Ed25519(private_key, action + ":" + fingerprint + ":" + nonce + ":" + registered_at)
//
// The Ed25519 signature provides asymmetric verification — the client can verify
// responses using the public key without the private key ever being in the binary.

// Validate fingerprint format (hex-encoded SHA-256 hash)
function isValidFingerprint(fp) {
  return typeof fp === "string" && /^[0-9a-f]{16,64}$/i.test(fp);
}

// Validate app_id format (bundle identifier style)
function isValidAppId(id) {
  return typeof id === "string" && /^[a-zA-Z0-9._-]{1,256}$/.test(id);
}

async function handleTrialRegister(request, env, corsHeaders) {
  const body = await request.json();
  const { fingerprint, app_id, timestamp, request_hmac } = body;

  if (!fingerprint || !app_id || !timestamp || !request_hmac) {
    return jsonResponse({ error: "missing fields" }, 400, corsHeaders);
  }

  if (!isValidFingerprint(fingerprint) || !isValidAppId(app_id)) {
    return jsonResponse({ error: "invalid field format" }, 400, corsHeaders);
  }

  // Verify request HMAC (proves the app knows the secret)
  const validRequest = await verifyRequestHMAC(fingerprint, app_id, timestamp, request_hmac, env.TRIAL_SECRET);
  if (!validRequest) {
    return jsonResponse({ error: "unauthorized" }, 401, corsHeaders);
  }

  // Reject requests with timestamps more than 5 minutes old (anti-replay)
  const now = Math.floor(Date.now() / 1000);
  if (Math.abs(now - parseInt(timestamp)) > 300) {
    return jsonResponse({ error: "request expired" }, 400, corsHeaders);
  }

  const kvKey = `trial:${app_id}:${fingerprint}`;
  const nonce = crypto.randomUUID();

  // Check if already registered
  const existing = await env.TRIAL_KV.get(kvKey);
  if (existing) {
    const record = safeJsonParse(existing, {});
    const registeredAt = record.registered_at;
    const action = "register:denied";
    const responseHMAC = await computeResponseHMAC(action, fingerprint, nonce, registeredAt, env.TRIAL_SECRET);
    const ed25519Sig = await computeResponseSignature(action, fingerprint, nonce, registeredAt, env.RESPONSE_SIGNING_KEY);

    return jsonResponse({
      allowed: false,
      registered_at: registeredAt,
      nonce,
      hmac: responseHMAC,
      ...(ed25519Sig && { ed25519_sig: ed25519Sig })
    }, 200, corsHeaders);
  }

  // Register — then re-read to mitigate TOCTOU race (two concurrent
  // register requests could both see existing=null and both write).
  const registeredAt = new Date().toISOString();
  const record = {
    registered_at: registeredAt,
    app_id,
    fingerprint_prefix: fingerprint.substring(0, 8)
  };
  await env.TRIAL_KV.put(kvKey, JSON.stringify(record));

  // Re-read to verify our write won (if another request overwrote us,
  // the registered_at will differ — accept whatever is stored).
  const verifyRaw = await env.TRIAL_KV.get(kvKey);
  const verifyRecord = verifyRaw ? safeJsonParse(verifyRaw, {}) : {};
  const actualRegisteredAt = verifyRecord.registered_at || registeredAt;

  const action = "register:ok";
  const responseHMAC = await computeResponseHMAC(action, fingerprint, nonce, actualRegisteredAt, env.TRIAL_SECRET);
  const ed25519Sig = await computeResponseSignature(action, fingerprint, nonce, actualRegisteredAt, env.RESPONSE_SIGNING_KEY);

  return jsonResponse({
    allowed: true,
    registered_at: actualRegisteredAt,
    nonce,
    hmac: responseHMAC,
    ...(ed25519Sig && { ed25519_sig: ed25519Sig })
  }, 200, corsHeaders);
}

async function handleTrialCheck(request, env, corsHeaders) {
  const body = await request.json();
  const { fingerprint, app_id, timestamp, request_hmac } = body;

  if (!fingerprint || !app_id || !timestamp || !request_hmac) {
    return jsonResponse({ error: "missing fields" }, 400, corsHeaders);
  }

  if (!isValidFingerprint(fingerprint) || !isValidAppId(app_id)) {
    return jsonResponse({ error: "invalid field format" }, 400, corsHeaders);
  }

  // Verify request HMAC
  const validRequest = await verifyRequestHMAC(fingerprint, app_id, timestamp, request_hmac, env.TRIAL_SECRET);
  if (!validRequest) {
    return jsonResponse({ error: "unauthorized" }, 401, corsHeaders);
  }

  // Reject stale requests
  const now = Math.floor(Date.now() / 1000);
  if (Math.abs(now - parseInt(timestamp)) > 300) {
    return jsonResponse({ error: "request expired" }, 400, corsHeaders);
  }

  const kvKey = `trial:${app_id}:${fingerprint}`;
  const existing = await env.TRIAL_KV.get(kvKey);
  const nonce = crypto.randomUUID();

  if (existing) {
    const record = safeJsonParse(existing, {});
    const registeredAt = record.registered_at;
    const action = "check:used";
    const responseHMAC = await computeResponseHMAC(action, fingerprint, nonce, registeredAt, env.TRIAL_SECRET);
    const ed25519Sig = await computeResponseSignature(action, fingerprint, nonce, registeredAt, env.RESPONSE_SIGNING_KEY);

    return jsonResponse({
      used: true,
      registered_at: registeredAt,
      nonce,
      hmac: responseHMAC,
      ...(ed25519Sig && { ed25519_sig: ed25519Sig })
    }, 200, corsHeaders);
  }

  const action = "check:fresh";
  const responseHMAC = await computeResponseHMAC(action, fingerprint, nonce, "", env.TRIAL_SECRET);
  const ed25519Sig = await computeResponseSignature(action, fingerprint, nonce, "", env.RESPONSE_SIGNING_KEY);

  return jsonResponse({
    used: false,
    nonce,
    hmac: responseHMAC,
    ...(ed25519Sig && { ed25519_sig: ed25519Sig })
  }, 200, corsHeaders);
}

// --- HMAC Helpers ---

async function verifyRequestHMAC(fingerprint, appId, timestamp, providedHMAC, secret) {
  const message = `${fingerprint}:${appId}:${timestamp}`;
  const expectedHMAC = await computeHMAC(message, secret);
  return timingSafeEqual(expectedHMAC, providedHMAC);
}

// --- Activation request authentication (v2) ---
//
// v2 binds license_id into the request HMAC and, for /activation/activate,
// proves possession of a real, issuer-signed license key:
//   request_hmac = HMAC(secret, "v2:" + kind + ":" + license_id + ":" + fingerprint + ":" + app_id
//                               + ":" + timestamp + ":" + sha256hex(license_key))
//   license_key  = the full "TESS-<payload>.<sig>" key (activate only; "" otherwise)
// The worker verifies the Ed25519 signature with env.LICENSE_PUBLIC_KEYS
// (JSON {"<app_id>": "<base64 32-byte public key>"}) and requires payload.lid to
// equal license_id. Anything missing or malformed fails closed.
// Legacy v1 (license_id not covered) is accepted for check/deactivate only.

async function sha256Hex(text) {
  const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return Array.from(new Uint8Array(d)).map(b => b.toString(16).padStart(2, "0")).join("");
}

function b64urlToBytes(str) {
  if (typeof str !== "string" || !/^[A-Za-z0-9_-]*$/.test(str)) return null;
  let b = str.replace(/-/g, "+").replace(/_/g, "/");
  while (b.length % 4) b += "=";
  try {
    return Uint8Array.from(atob(b), c => c.charCodeAt(0));
  } catch (_) {
    return null;
  }
}

async function verifyRequestHMACv2(kind, licenseId, fingerprint, appId, timestamp, licenseKey, providedHMAC, secret) {
  if (!secret || typeof providedHMAC !== "string") return false;
  const proof = licenseKey ? await sha256Hex(licenseKey) : "";
  const message = `v2:${kind}:${licenseId.toLowerCase()}:${fingerprint}:${appId}:${timestamp}:${proof}`;
  const expected = await computeHMAC(message, secret);
  return timingSafeEqual(expected, providedHMAC);
}

// Returns true only if licenseKey is a validly signed Tessera key whose lid == licenseId.
async function verifyLicenseProof(licenseKey, licenseId, appId, env) {
  try {
    if (typeof licenseKey !== "string" || licenseKey.length > 2048 || !licenseKey.startsWith("TESS-")) return false;
    const keys = safeJsonParse(env.LICENSE_PUBLIC_KEYS || "", null);
    const pubB64 = keys && typeof keys === "object" ? keys[appId] : null;
    if (typeof pubB64 !== "string") return false;
    const parts = licenseKey.slice(5).split(".");
    if (parts.length !== 2) return false;
    const payload = b64urlToBytes(parts[0]);
    const sig = b64urlToBytes(parts[1]);
    if (!payload || !sig || sig.length !== 64) return false;
    const pub = Uint8Array.from(atob(pubB64), c => c.charCodeAt(0));
    if (pub.length !== 32) return false;
    const key = await crypto.subtle.importKey("raw", pub, { name: "Ed25519" }, false, ["verify"]);
    if (!(await crypto.subtle.verify("Ed25519", key, sig, payload))) return false;
    const claims = safeJsonParse(new TextDecoder().decode(payload), null);
    if (!claims || typeof claims.lid !== "string" || claims.lid.toLowerCase() !== licenseId.toLowerCase()) return false;
    if (claims.exp && claims.exp > 0 && Date.now() / 1000 > claims.exp) return false;
    return true;
  } catch (_) {
    return false;
  }
}

// kind: "activate" | "deactivate" | "check". Returns null if authorized, else a Response.
async function authorizeActivation(body, kind, env, corsHeaders) {
  const { license_id, fingerprint, app_id, timestamp, request_hmac } = body;
  if (typeof timestamp !== "string" || !/^\d{1,12}$/.test(timestamp)) {
    return jsonResponse({ error: "invalid timestamp" }, 400, corsHeaders);
  }
  const v2 = body.v === 2;
  if (v2) {
    const key = kind === "activate" ? body.license_key : "";
    if (kind === "activate" && typeof key !== "string") {
      return jsonResponse({ error: "license proof required" }, 401, corsHeaders);
    }
    const ok = await verifyRequestHMACv2(kind, license_id, fingerprint, app_id, timestamp, key, request_hmac, env.TRIAL_SECRET);
    if (!ok) return jsonResponse({ error: "unauthorized" }, 401, corsHeaders);
    if (kind === "activate" && !(await verifyLicenseProof(key, license_id, app_id, env))) {
      return jsonResponse({ error: "invalid license proof" }, 401, corsHeaders);
    }
    return null;
  }
  if (kind === "activate") {
    return jsonResponse({ error: "client update required" }, 426, corsHeaders);
  }
  const ok = await verifyRequestHMAC(fingerprint, app_id, timestamp, request_hmac, env.TRIAL_SECRET);
  return ok ? null : jsonResponse({ error: "unauthorized" }, 401, corsHeaders);
}

async function computeResponseHMAC(action, fingerprint, nonce, registeredAt, secret) {
  const message = `${action}:${fingerprint}:${nonce}:${registeredAt}`;
  return computeHMAC(message, secret);
}

async function computeHMAC(message, secret) {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(message));
  return btoa(String.fromCharCode(...new Uint8Array(sig)));
}

function timingSafeEqual(a, b) {
  // Avoid early return on length mismatch to prevent timing oracle.
  // Always iterate over the longer string to keep comparison time constant.
  const len = Math.max(a.length, b.length);
  let mismatch = a.length ^ b.length; // non-zero if lengths differ
  for (let i = 0; i < len; i++) {
    mismatch |= (a.charCodeAt(i) || 0) ^ (b.charCodeAt(i) || 0);
  }
  return mismatch === 0;
}

// --- Ed25519 Response Signing ---

async function computeResponseSignature(action, fingerprint, nonce, registeredAt, signingKeyBase64) {
  // No key configured — signing is intentionally disabled
  if (!signingKeyBase64) return null;

  try {
    const keyBytes = Uint8Array.from(atob(signingKeyBase64), c => c.charCodeAt(0));
    // Cloudflare Workers support Ed25519 via crypto.subtle
    const key = await crypto.subtle.importKey(
      "raw",
      keyBytes,
      { name: "Ed25519" },
      false,
      ["sign"]
    );

    const message = `${action}:${fingerprint}:${nonce}:${registeredAt}`;
    const sig = await crypto.subtle.sign("Ed25519", key, new TextEncoder().encode(message));
    return btoa(String.fromCharCode(...new Uint8Array(sig)));
  } catch (err) {
    // Key is configured but invalid — this is a deployment error that must be
    // caught, not silently swallowed. Log generic message (no secret details).
    console.error("CRITICAL: RESPONSE_SIGNING_KEY is set but Ed25519 signing failed. Responses will be unsigned. Check key format (must be 32-byte raw seed, base64-encoded).");
    return null;
  }
}

// ============================================================
// Device Activation (Seat Limiting)
// ============================================================
//
// Each license can be activated on up to MAX_DEVICES machines.
// Activation records are stored in KV under "activation:{license_id}".
//
// KV value format:
// { "devices": [ { "fingerprint": "abc...", "activated_at": "2026-..." } ] }
//
// Uses the same HMAC authentication as the trial registry.

// Validate license_id format (UUID-like) to prevent KV key injection
function isValidLicenseId(id) {
  return typeof id === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id);
}

async function handleActivationActivate(request, env, corsHeaders) {
  const body = await request.json();
  let { license_id, fingerprint, app_id, timestamp, request_hmac } = body;

  if (!license_id || !fingerprint || !app_id || !timestamp || !request_hmac) {
    return jsonResponse({ error: "missing fields" }, 400, corsHeaders);
  }

  if (!isValidLicenseId(license_id)) {
    return jsonResponse({ error: "invalid license_id format" }, 400, corsHeaders);
  }

  if (!isValidFingerprint(fingerprint) || !isValidAppId(app_id)) {
    return jsonResponse({ error: "invalid field format" }, 400, corsHeaders);
  }

  // One canonical spelling per license so case variants cannot open separate seat pools.
  license_id = license_id.toLowerCase();
  body.license_id = license_id;

  const denied = await authorizeActivation(body, "activate", env, corsHeaders);
  if (denied) return denied;

  const now = Math.floor(Date.now() / 1000);
  if (Math.abs(now - parseInt(timestamp)) > 300) {
    return jsonResponse({ error: "request expired" }, 400, corsHeaders);
  }

  const maxDevices = Math.max(1, Math.min(parseInt(env.MAX_DEVICES || "3") || 3, 100));
  const kvKey = `activation:${license_id}`;
  const nonce = crypto.randomUUID();

  // Load existing activation record
  const existing = await env.TRIAL_KV.get(kvKey);
  let record = existing ? safeJsonParse(existing, { devices: [] }) : { devices: [] };
  if (!Array.isArray(record.devices)) record.devices = [];

  // Check if this device is already activated
  const alreadyActive = record.devices.some(d => d.fingerprint === fingerprint);
  if (alreadyActive) {
    const action = "activate:ok";
    const responseHMAC = await computeResponseHMAC(action, fingerprint, nonce, "", env.TRIAL_SECRET);
    const ed25519Sig = await computeResponseSignature(action, fingerprint, nonce, "", env.RESPONSE_SIGNING_KEY);
    return jsonResponse({
      activated: true,
      active: true,
      device_count: record.devices.length,
      max_devices: maxDevices,
      nonce,
      hmac: responseHMAC,
      ...(ed25519Sig && { ed25519_sig: ed25519Sig })
    }, 200, corsHeaders);
  }

  // Check device limit
  if (record.devices.length >= maxDevices) {
    const action = "activate:denied";
    const responseHMAC = await computeResponseHMAC(action, fingerprint, nonce, "", env.TRIAL_SECRET);
    const ed25519Sig = await computeResponseSignature(action, fingerprint, nonce, "", env.RESPONSE_SIGNING_KEY);
    return jsonResponse({
      activated: false,
      active: false,
      device_count: record.devices.length,
      max_devices: maxDevices,
      nonce,
      hmac: responseHMAC,
      ...(ed25519Sig && { ed25519_sig: ed25519Sig })
    }, 200, corsHeaders);
  }

  // Activate this device.
  // Re-read after write to mitigate TOCTOU race where two concurrent requests
  // could both pass the device limit check. If another request snuck in and
  // we now exceed the limit, roll back.
  record.devices.push({
    fingerprint,
    activated_at: new Date().toISOString()
  });
  await env.TRIAL_KV.put(kvKey, JSON.stringify(record));

  // Verify we didn't exceed the limit due to a race
  const verifyRaw = await env.TRIAL_KV.get(kvKey);
  const verifyRecord = verifyRaw ? safeJsonParse(verifyRaw, { devices: [] }) : { devices: [] };
  if ((verifyRecord.devices || []).length > maxDevices) {
    // Race condition — roll back this activation
    verifyRecord.devices = (verifyRecord.devices || []).filter(d => d.fingerprint !== fingerprint);
    await env.TRIAL_KV.put(kvKey, JSON.stringify(verifyRecord));
    const rollbackAction = "activate:denied";
    const rollbackHMAC = await computeResponseHMAC(rollbackAction, fingerprint, nonce, "", env.TRIAL_SECRET);
    const rollbackSig = await computeResponseSignature(rollbackAction, fingerprint, nonce, "", env.RESPONSE_SIGNING_KEY);
    return jsonResponse({
      activated: false,
      active: false,
      device_count: verifyRecord.devices.length,
      max_devices: maxDevices,
      nonce,
      hmac: rollbackHMAC,
      ...(rollbackSig && { ed25519_sig: rollbackSig })
    }, 200, corsHeaders);
  }

  const action = "activate:ok";
  const responseHMAC = await computeResponseHMAC(action, fingerprint, nonce, "", env.TRIAL_SECRET);
  const ed25519Sig = await computeResponseSignature(action, fingerprint, nonce, "", env.RESPONSE_SIGNING_KEY);
  return jsonResponse({
    activated: true,
    device_count: record.devices.length,
    max_devices: maxDevices,
    nonce,
    hmac: responseHMAC,
    ...(ed25519Sig && { ed25519_sig: ed25519Sig })
  }, 200, corsHeaders);
}

async function handleActivationDeactivate(request, env, corsHeaders) {
  const body = await request.json();
  let { license_id, fingerprint, app_id, timestamp, request_hmac } = body;

  if (!license_id || !fingerprint || !app_id || !timestamp || !request_hmac) {
    return jsonResponse({ error: "missing fields" }, 400, corsHeaders);
  }

  if (!isValidLicenseId(license_id)) {
    return jsonResponse({ error: "invalid license_id format" }, 400, corsHeaders);
  }

  if (!isValidFingerprint(fingerprint) || !isValidAppId(app_id)) {
    return jsonResponse({ error: "invalid field format" }, 400, corsHeaders);
  }

  // One canonical spelling per license so case variants cannot open separate seat pools.
  license_id = license_id.toLowerCase();
  body.license_id = license_id;

  const denied = await authorizeActivation(body, "deactivate", env, corsHeaders);
  if (denied) return denied;

  const now = Math.floor(Date.now() / 1000);
  if (Math.abs(now - parseInt(timestamp)) > 300) {
    return jsonResponse({ error: "request expired" }, 400, corsHeaders);
  }

  const kvKey = `activation:${license_id}`;
  const nonce = crypto.randomUUID();

  const existing = await env.TRIAL_KV.get(kvKey);
  let record = existing ? safeJsonParse(existing, { devices: [] }) : { devices: [] };
  if (!Array.isArray(record.devices)) record.devices = [];

  // Remove this device
  record.devices = record.devices.filter(d => d.fingerprint !== fingerprint);
  await env.TRIAL_KV.put(kvKey, JSON.stringify(record));

  // Re-read to confirm deactivation took effect (TOCTOU mitigation)
  const verifyRaw = await env.TRIAL_KV.get(kvKey);
  const verifyRecord = verifyRaw ? safeJsonParse(verifyRaw, { devices: [] }) : { devices: [] };
  const stillActive = (verifyRecord.devices || []).some(d => d.fingerprint === fingerprint);
  if (stillActive) {
    // Race condition — retry removal
    verifyRecord.devices = (verifyRecord.devices || []).filter(d => d.fingerprint !== fingerprint);
    await env.TRIAL_KV.put(kvKey, JSON.stringify(verifyRecord));
  }

  const finalDeviceCount = stillActive ? verifyRecord.devices.length : record.devices.length;
  const action = "deactivate:ok";
  const responseHMAC = await computeResponseHMAC(action, fingerprint, nonce, "", env.TRIAL_SECRET);
  const ed25519Sig = await computeResponseSignature(action, fingerprint, nonce, "", env.RESPONSE_SIGNING_KEY);
  return jsonResponse({
    deactivated: true,
    device_count: finalDeviceCount,
    nonce,
    hmac: responseHMAC,
    ...(ed25519Sig && { ed25519_sig: ed25519Sig })
  }, 200, corsHeaders);
}

async function handleActivationCheck(request, env, corsHeaders) {
  const body = await request.json();
  let { license_id, fingerprint, app_id, timestamp, request_hmac } = body;

  if (!license_id || !fingerprint || !app_id || !timestamp || !request_hmac) {
    return jsonResponse({ error: "missing fields" }, 400, corsHeaders);
  }

  if (!isValidLicenseId(license_id)) {
    return jsonResponse({ error: "invalid license_id format" }, 400, corsHeaders);
  }

  if (!isValidFingerprint(fingerprint) || !isValidAppId(app_id)) {
    return jsonResponse({ error: "invalid field format" }, 400, corsHeaders);
  }

  // One canonical spelling per license so case variants cannot open separate seat pools.
  license_id = license_id.toLowerCase();
  body.license_id = license_id;

  const denied = await authorizeActivation(body, "check", env, corsHeaders);
  if (denied) return denied;

  const now = Math.floor(Date.now() / 1000);
  if (Math.abs(now - parseInt(timestamp)) > 300) {
    return jsonResponse({ error: "request expired" }, 400, corsHeaders);
  }

  const maxDevices = Math.max(1, Math.min(parseInt(env.MAX_DEVICES || "3") || 3, 100));
  const kvKey = `activation:${license_id}`;
  const nonce = crypto.randomUUID();

  const existing = await env.TRIAL_KV.get(kvKey);
  const record = existing ? safeJsonParse(existing, { devices: [] }) : { devices: [] };

  const isActive = record.devices.some(d => d.fingerprint === fingerprint);
  const action = isActive ? "check:active" : "check:inactive";
  const responseHMAC = await computeResponseHMAC(action, fingerprint, nonce, "", env.TRIAL_SECRET);
  const ed25519Sig = await computeResponseSignature(action, fingerprint, nonce, "", env.RESPONSE_SIGNING_KEY);

  return jsonResponse({
    active: isActive,
    device_count: record.devices.length,
    max_devices: maxDevices,
    nonce,
    hmac: responseHMAC,
    ...(ed25519Sig && { ed25519_sig: ed25519Sig })
  }, 200, corsHeaders);
}

// ============================================================
// Stripe Webhook Handler
// ============================================================

async function handleStripeWebhook(request, env) {
  const body = await request.text();
  const signature = request.headers.get("stripe-signature");

  if (!signature) {
    return new Response("Missing signature", { status: 400 });
  }

  const event = await verifyStripeWebhook(body, signature, env.STRIPE_WEBHOOK_SECRET);
  if (!event) {
    return new Response("Invalid signature", { status: 400 });
  }

  switch (event.type) {
    case "checkout.session.completed":
    // Delayed payment methods complete checkout unpaid and report payment later.
    case "checkout.session.async_payment_succeeded":
      await handleCheckoutCompleted(event.data.object, env);
      break;
    case "invoice.paid":
      await handleInvoicePaid(event.data.object, env);
      break;
    case "customer.subscription.deleted":
      await handleSubscriptionCanceled(event.data.object, env);
      break;
  }

  return jsonResponse({ received: true });
}

// --- Stripe Event Handlers ---

async function handleCheckoutCompleted(session, env) {
  const metadata = session.metadata || {};

  // A license is issued only for a paid session that names an allowed tier.
  if (session.payment_status !== "paid") return;

  // Validate Stripe metadata against allowlists before passing to GitHub dispatch
  const allowedTiers = ["personal", "pro", "team"];
  if (!allowedTiers.includes(metadata.tier)) {
    console.error("Paid checkout session without an allowed metadata.tier; no license issued");
    return;
  }
  const tier = metadata.tier;

  const rawDuration = parseInt(metadata.duration_days || "365", 10);
  const durationDays = String(Number.isFinite(rawDuration) && rawDuration >= 0 && rawDuration <= 3650 ? rawDuration : 365);

  const rawFeatures = parseInt(metadata.features || "0", 10);
  const features = String(Number.isFinite(rawFeatures) && rawFeatures >= 0 ? rawFeatures : 0);

  const customerEmail = sanitizeField(session.customer_email || session.customer_details?.email || "", 254);
  const customerName = sanitizeField(session.customer_details?.name || "", 100);
  const nickname = sanitizeField(customerName || customerEmail.split("@")[0] || "Customer", 100);

  // Validate Stripe IDs before passing to workflow dispatch (defense-in-depth)
  const stripeSessionId = isValidStripeId(session.id, "cs") ? session.id : "";
  const stripeCustomerId = isValidStripeId(session.customer, "cus") ? session.customer : "";

  // One license per checkout session, however often Stripe delivers the event
  // (best effort: Workers KV is eventually consistent). The short-lived claim
  // becomes permanent once the dispatch succeeds, and is released if it fails
  // so that Stripe's retry can try again.
  if (!stripeSessionId) return;
  const claimKey = `stripe_session:${stripeSessionId}`;
  if (await env.TRIAL_KV.get(claimKey)) return;
  await env.TRIAL_KV.put(claimKey, "pending", { expirationTtl: 300 });

  try {
    await triggerLicenseGeneration(env, {
      tier,
      duration_days: durationDays,
      features,
      nickname,
      customer_email: customerEmail,
      stripe_session_id: stripeSessionId,
      stripe_customer_id: stripeCustomerId
    });
  } catch (err) {
    await env.TRIAL_KV.delete(claimKey);
    throw err;
  }
  await env.TRIAL_KV.put(claimKey, "dispatched");
}

// Validate a Stripe resource ID format (e.g. sub_xxx, cus_xxx) to prevent URL path injection
function isValidStripeId(id, prefix) {
  return typeof id === "string" && new RegExp(`^${prefix}_[A-Za-z0-9_]+$`).test(id);
}

// Validate GitHub repo format (owner/repo) to prevent URL injection
function isValidGitHubRepo(repo) {
  return typeof repo === "string" && /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo);
}

// Validate workflow ID format to prevent URL injection
function isValidWorkflowId(id) {
  return typeof id === "string" && /^[A-Za-z0-9_.-]+$/.test(id);
}

async function handleInvoicePaid(invoice, env) {
  if (!invoice.subscription) return;
  if (invoice.billing_reason === "subscription_create") return;

  // Validate subscription ID format before using in URL path
  if (!isValidStripeId(invoice.subscription, "sub")) return;

  const subscription = await stripeGet(`/v1/subscriptions/${invoice.subscription}`, env.STRIPE_SECRET_KEY);
  const metadata = subscription.metadata || {};
  if (!metadata.tier) return;

  // Validate metadata from Stripe
  const allowedTiers = ["personal", "pro", "team"];
  if (!allowedTiers.includes(metadata.tier)) return;

  const interval = subscription.items?.data?.[0]?.price?.recurring?.interval || "year";
  const durationDays = interval === "month" ? "35" : "370";
  const customerEmail = sanitizeField(invoice.customer_email || "", 254);
  const nickname = sanitizeField(metadata.nickname || customerEmail.split("@")[0] || "Customer", 100);
  const previousLicenseId = sanitizeField(metadata.tessera_license_id || "", 36);

  const renewalWorkflowId = env.GITHUB_RENEWAL_WORKFLOW_ID || "tessera-renew-license.yml";

  if (!isValidGitHubRepo(env.GITHUB_REPO) || !isValidWorkflowId(renewalWorkflowId)) return;

  await fetch(
    `https://api.github.com/repos/${env.GITHUB_REPO}/actions/workflows/${renewalWorkflowId}/dispatches`,
    {
      method: "POST",
      headers: {
        Authorization: `token ${env.GITHUB_TOKEN}`,
        Accept: "application/vnd.github.v3+json",
        "Content-Type": "application/json",
        "User-Agent": "Tessera-Worker"
      },
      body: JSON.stringify({
        ref: "main",
        inputs: {
          app: dispatchApp(env),
          previous_license_id: previousLicenseId,
          tier: metadata.tier,
          duration_days: durationDays,
          features: /^\d+$/.test(metadata.features) ? metadata.features : "0",
          // PII is encrypted: dispatch inputs are public on this repo.
          nickname_enc: await encryptPii(env, nickname),
          customer_email_enc: await encryptPii(env, customerEmail),
          stripe_subscription_id_enc: await encryptPii(env, invoice.subscription),
          stripe_customer_id_enc: await encryptPii(env, isValidStripeId(invoice.customer, "cus") ? invoice.customer : "")
        }
      })
    }
  );
}

async function handleSubscriptionCanceled(subscription, env) {
  const metadata = subscription.metadata || {};
  if (metadata.license_id && metadata.auto_revoke === "true") {
    // Validate license_id format before logging to prevent log injection
    if (isValidLicenseId(metadata.license_id)) {
      console.log(`Subscription canceled, would auto-revoke ${metadata.license_id}`);
    }
  }
}

// ============================================================
// Customer PII encryption for workflow_dispatch
// ============================================================
//
// workflow_dispatch inputs and run logs are PUBLIC on a public repo, so customer
// PII (email, nickname, Stripe IDs) is encrypted with RSA-OAEP (SHA-256, MGF1
// SHA-256) before dispatch. Only the workflow can decrypt it, using the
// TESSERA_PII_PRIVATE_KEY repo secret:
//   base64 -d | openssl pkeyutl -decrypt -inkey key.pem \
//     -pkeyopt rsa_padding_mode:oaep -pkeyopt rsa_oaep_md:sha256 -pkeyopt rsa_mgf1_md:sha256
// Override with the TESSERA_PII_PUBLIC_KEY env var (PEM) after rotating keys.
const TESSERA_PII_PUBLIC_KEY = `-----BEGIN PUBLIC KEY-----
MIIBojANBgkqhkiG9w0BAQEFAAOCAY8AMIIBigKCAYEAuCoRniuMossO9vRCt8zH
gN+WoQRjkcXskH6GZmZIYC6IL+cxIgNmIuz5umgpBAWLGCtGxh2XKT9sUsR2j/Vq
AC1IaKf8aprfLyB/n9QTv8em0lTr6b1IVnM2rgpjgLZ3Smk+q1F5LoXQnulcENsu
b1izWTMH2K3b9xgqTXIi5XAIyImHq9/h/9nDXQfdkufZM5jMs6ulxWsFVKRvK7Ad
kKortDfS5gJsx67Y3WNkZsS7VVIugkJpgHkqxNZIQA2le9KI2P2lMvDD7jZUrKA3
k3L2uDm3fCnSgryNEY0DGiwtMBBYLlg06VZQt6S4W9vP+DpgGimnxiRBtMFvNCbs
ywM7W/ctmDINFM8vQCln7hOTY/YKpM8qrczkkeLINL70GBtTnZ+0K1PwwyFmI1Cp
f3sbxR0HqqUYdEYGiYhXWJBc2eVS7m9oCd7DPtbZBJfmxNicMkb/at9smLxQnq/A
0zxaCwMJtIdAP5MkgHCC/8hrxVyavWgPt8H7r3v9U+TlAgMBAAE=
-----END PUBLIC KEY-----`;

// RSA-3072 OAEP-SHA256 plaintext limit: 384 - 2*32 - 2 = 318 bytes.
const PII_MAX_BYTES = 318;

let piiKeyCache = null;

async function importPiiPublicKey(env) {
  const pem = env.TESSERA_PII_PUBLIC_KEY || TESSERA_PII_PUBLIC_KEY;
  if (piiKeyCache && piiKeyCache.pem === pem) return piiKeyCache.key;
  const b64 = pem.replace(/-----[^-]+-----/g, "").replace(/\s+/g, "");
  const der = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
  const key = await crypto.subtle.importKey(
    "spki", der, { name: "RSA-OAEP", hash: "SHA-256" }, false, ["encrypt"]
  );
  piiKeyCache = { pem, key };
  return key;
}

/** Encrypt a PII string for a workflow_dispatch input. "" stays "". */
async function encryptPii(env, value) {
  if (!value) return "";
  const enc = new TextEncoder();
  let chars = Array.from(value);
  let bytes = enc.encode(value);
  while (bytes.length > PII_MAX_BYTES) {
    chars = chars.slice(0, -1);
    bytes = enc.encode(chars.join(""));
  }
  const key = await importPiiPublicKey(env);
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: "RSA-OAEP" }, key, bytes));
  let bin = "";
  for (let i = 0; i < ct.length; i++) bin += String.fromCharCode(ct[i]);
  return btoa(bin);
}

// App slug for the workflow's required `app` input.
function dispatchApp(env) {
  const app = env.TESSERA_APP || "ari";
  return /^[a-z0-9-]+$/.test(app) ? app : "ari";
}

// --- GitHub Action Trigger ---

async function triggerLicenseGeneration(env, params) {
  if (!isValidGitHubRepo(env.GITHUB_REPO) || !isValidWorkflowId(env.GITHUB_WORKFLOW_ID)) {
    throw new Error("Invalid GITHUB_REPO or GITHUB_WORKFLOW_ID configuration");
  }

  const response = await fetch(
    `https://api.github.com/repos/${env.GITHUB_REPO}/actions/workflows/${env.GITHUB_WORKFLOW_ID}/dispatches`,
    {
      method: "POST",
      headers: {
        Authorization: `token ${env.GITHUB_TOKEN}`,
        Accept: "application/vnd.github.v3+json",
        "Content-Type": "application/json",
        "User-Agent": "Tessera-Worker"
      },
      body: JSON.stringify({
        ref: "main",
        inputs: {
          app: dispatchApp(env),
          tier: params.tier,
          duration_days: params.duration_days,
          features: params.features,
          // PII is encrypted: dispatch inputs are public on this repo.
          nickname_enc: await encryptPii(env, params.nickname),
          customer_email_enc: await encryptPii(env, params.customer_email || ""),
          stripe_session_id_enc: await encryptPii(env, params.stripe_session_id || ""),
          stripe_customer_id_enc: await encryptPii(env, params.stripe_customer_id || "")
        }
      })
    }
  );

  if (!response.ok) {
    const text = await response.text();
    throw new Error(`GitHub API error: ${response.status}`);
  }
}

// ============================================================
// Helpers
// ============================================================

function safeJsonParse(str, fallback) {
  try {
    return JSON.parse(str);
  } catch {
    return fallback;
  }
}

/**
 * Sanitize a string field: remove control characters and truncate to maxLen.
 * Prevents injection of newlines, null bytes, and other control chars into
 * downstream systems (GitHub API, email headers, etc.).
 */
function sanitizeField(value, maxLen) {
  if (typeof value !== "string") return "";
  // Strip control characters (U+0000–U+001F, U+007F, U+0080–U+009F)
  const cleaned = value.replace(/[\x00-\x1f\x7f-\x9f]/g, "");
  return cleaned.slice(0, maxLen);
}

function jsonResponse(data, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json", ...extraHeaders }
  });
}

async function stripeGet(path, secretKey) {
  const response = await fetch(`https://api.stripe.com${path}`, {
    headers: {
      Authorization: `Bearer ${secretKey}`,
      "Content-Type": "application/x-www-form-urlencoded"
    }
  });
  return response.json();
}

async function verifyStripeWebhook(payload, sigHeader, secret) {
  const elements = sigHeader.split(",").reduce((acc, item) => {
    const [key, value] = item.split("=");
    acc[key.trim()] = value;
    return acc;
  }, {});

  const timestamp = elements["t"];
  const signature = elements["v1"];
  if (!timestamp || !signature) return null;

  const now = Math.floor(Date.now() / 1000);
  if (Math.abs(now - parseInt(timestamp)) > 300) return null;

  const signedPayload = `${timestamp}.${payload}`;
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );

  const signatureBytes = await crypto.subtle.sign(
    "HMAC",
    key,
    new TextEncoder().encode(signedPayload)
  );

  const expectedSig = Array.from(new Uint8Array(signatureBytes))
    .map(b => b.toString(16).padStart(2, "0"))
    .join("");

  // Constant-time comparison: avoid early return on length mismatch
  const sigLen = Math.max(expectedSig.length, signature.length);
  let mismatch = expectedSig.length ^ signature.length;
  for (let i = 0; i < sigLen; i++) {
    mismatch |= (expectedSig.charCodeAt(i) || 0) ^ (signature.charCodeAt(i) || 0);
  }
  if (mismatch !== 0) return null;

  return JSON.parse(payload);
}
