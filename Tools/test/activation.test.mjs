import test from "node:test";
import assert from "node:assert/strict";
import { webcrypto as crypto } from "node:crypto";
import worker, { computeHMAC } from "../stripe_worker.js";

globalThis.crypto ??= crypto;

const SECRET = "test-secret";
const APP = "com.example.app";
const LID = "11111111-2222-3333-4444-555555555555";
const FP = "a".repeat(64);

const b64url = (b) => Buffer.from(b).toString("base64url");
const sha256Hex = async (t) =>
  Buffer.from(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(t))).toString("hex");

const kp = await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"]);
const pubB64 = Buffer.from(await crypto.subtle.exportKey("raw", kp.publicKey)).toString("base64");
const otherKp = await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"]);

async function makeKey(lid, exp = 0, signer = kp.privateKey) {
  const payload = new TextEncoder().encode(JSON.stringify({ lid, iat: 1, exp, tier: "pro", feat: 0, v: 1 }));
  const sig = new Uint8Array(await crypto.subtle.sign("Ed25519", signer, payload));
  return `TESS-${b64url(payload)}.${b64url(sig)}`;
}

function makeEnv(extra = {}) {
  const store = new Map();
  return {
    TRIAL_SECRET: SECRET,
    LICENSE_PUBLIC_KEYS: JSON.stringify({ [APP]: pubB64 }),
    TRIAL_KV: {
      get: async (k) => store.get(k) ?? null,
      put: async (k, v) => void store.set(k, v),
      delete: async (k) => void store.delete(k)
    },
    ...extra
  };
}

async function call(env, path, body) {
  const res = await worker.fetch(
    new Request("https://x.test" + path, {
      method: "POST",
      headers: { "content-type": "application/json", "CF-Connecting-IP": "1.2.3." + Math.floor(Math.random() * 250) },
      body: JSON.stringify(body)
    }),
    env
  );
  return { status: res.status, json: await res.json().catch(() => ({})) };
}

const now = () => String(Math.floor(Date.now() / 1000));

async function v2Body({ kind = "activate", lid = LID, key = "", fp = FP, ts = now(), secret = SECRET, hmacKey = key } = {}) {
  const proof = hmacKey ? await sha256Hex(hmacKey) : "";
  const mac = await computeHMAC(`v2:${kind}:${lid}:${fp}:${APP}:${ts}:${proof}`, secret);
  return { v: 2, license_id: lid, fingerprint: fp, app_id: APP, timestamp: ts, request_hmac: mac, ...(key ? { license_key: key } : {}) };
}

async function v1Body(lid = LID) {
  const ts = now();
  const mac = await computeHMAC(`${FP}:${APP}:${ts}`, SECRET);
  return { license_id: lid, fingerprint: FP, app_id: APP, timestamp: ts, request_hmac: mac };
}

test("v2 activate with a real signed key succeeds", async () => {
  const env = makeEnv();
  const r = await call(env, "/activation/activate", await v2Body({ key: await makeKey(LID) }));
  assert.equal(r.status, 200);
  assert.equal(r.json.activated, true);
});

test("activate without license proof fails closed", async () => {
  const env = makeEnv();
  const b = await v2Body();
  const r = await call(env, "/activation/activate", b);
  assert.equal(r.status, 401);
});

test("activate with key signed by a different issuer is rejected", async () => {
  const env = makeEnv();
  const r = await call(env, "/activation/activate", await v2Body({ key: await makeKey(LID, 0, otherKp.privateKey) }));
  assert.equal(r.status, 401);
});

test("activate with a real key for a different license_id is rejected", async () => {
  const env = makeEnv();
  const r = await call(env, "/activation/activate", await v2Body({ key: await makeKey("99999999-2222-3333-4444-555555555555") }));
  assert.equal(r.status, 401);
});

test("activate with expired key is rejected", async () => {
  const env = makeEnv();
  const r = await call(env, "/activation/activate", await v2Body({ key: await makeKey(LID, 5) }));
  assert.equal(r.status, 401);
});

test("activate fails closed when no issuer public key is configured", async () => {
  const env = makeEnv({ LICENSE_PUBLIC_KEYS: undefined });
  const r = await call(env, "/activation/activate", await v2Body({ key: await makeKey(LID) }));
  assert.equal(r.status, 401);
});

test("swapping the license key after HMAC is rejected (key is bound into HMAC)", async () => {
  const env = makeEnv();
  const good = await makeKey(LID);
  const b = await v2Body({ key: good, hmacKey: await makeKey("99999999-2222-3333-4444-555555555555") });
  const r = await call(env, "/activation/activate", b);
  assert.equal(r.status, 401);
});

test("HMAC does not cover a different license_id (v2 binds license_id)", async () => {
  const env = makeEnv();
  const b = await v2Body({ key: await makeKey(LID) });
  b.license_id = "99999999-2222-3333-4444-555555555555";
  const r = await call(env, "/activation/activate", b);
  assert.equal(r.status, 401);
});

test("wrong secret is rejected", async () => {
  const env = makeEnv();
  const r = await call(env, "/activation/activate", await v2Body({ key: await makeKey(LID), secret: "nope" }));
  assert.equal(r.status, 401);
});

test("legacy v1 activate is refused by default and no seat is consumed", async () => {
  const env = makeEnv();
  const r = await call(env, "/activation/activate", await v1Body());
  assert.equal(r.status, 426);
  assert.equal(await env.TRIAL_KV.get(`activation:${LID}`), null);
});

test("a leftover ALLOW_LEGACY_ACTIVATE setting changes nothing", async () => {
  const env = makeEnv({ ALLOW_LEGACY_ACTIVATE: "true" });
  const r = await call(env, "/activation/activate", await v1Body());
  assert.equal(r.status, 426);
  assert.equal(await env.TRIAL_KV.get(`activation:${LID}`), null);
});

test("v1 and v2 check/deactivate keep working for deployed clients", async () => {
  const env = makeEnv();
  assert.equal((await call(env, "/activation/activate", await v2Body({ key: await makeKey(LID) }))).json.activated, true);
  assert.equal((await call(env, "/activation/check", await v1Body())).json.active, true);
  assert.equal((await call(env, "/activation/check", await v2Body({ kind: "check" }))).json.active, true);
  assert.equal((await call(env, "/activation/deactivate", await v2Body({ kind: "deactivate" }))).json.deactivated, true);
  assert.equal((await call(env, "/activation/check", await v2Body({ kind: "check" }))).json.active, false);
});

test("cross-implementation vector (must equal the Swift test's expected MAC)", async () => {
  const mac = await computeHMAC(
    `v2:activate:${LID}:${FP}:com.example.app:1700000000:${await sha256Hex("TESS-x.y")}`,
    "test-secret"
  );

  assert.equal(mac, "0Y0lB0VIkIj+2vb1KrvnW4yw3wOfGwGkXja2qGCpG2w=");
});

test("a check MAC cannot be replayed as a deactivate", async () => {
  const env = makeEnv();
  await call(env, "/activation/activate", await v2Body({ key: await makeKey(LID) }));
  const r = await call(env, "/activation/deactivate", await v2Body({ kind: "check" }));
  assert.equal(r.status, 401);
});

test("non-numeric / malformed timestamps are rejected", async () => {
  const env = makeEnv();
  for (const ts of ["x", "", "1e9", "-5", "99999999999999"]) {
    const r = await call(env, "/activation/check", await v2Body({ kind: "check", ts }));
    assert.equal(r.status, 400, ts);
  }
});

test("uppercase license_id shares the lowercase seat pool", async () => {
  const env = makeEnv({ MAX_DEVICES: "1" });
  const key = await makeKey(LID);
  assert.equal((await call(env, "/activation/activate", await v2Body({ key }))).json.activated, true);
  const upper = LID.toUpperCase();
  const fp2 = "b".repeat(64);
  const r = await call(env, "/activation/activate", await v2Body({ key, lid: upper, fp: fp2 }));
  assert.equal(r.status, 200);
  assert.equal(r.json.activated, false);
});
