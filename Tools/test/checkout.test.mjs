// A license is issued once per paid checkout session with an allowed tier.
import test from "node:test";
import assert from "node:assert/strict";
import { createHmac, webcrypto } from "node:crypto";
import worker from "../stripe_worker.js";

globalThis.crypto ??= webcrypto;

const SECRET = "whsec_test";

function makeEnv() {
  const store = new Map();
  return {
    STRIPE_WEBHOOK_SECRET: SECRET,
    GITHUB_REPO: "owner/repo",
    GITHUB_WORKFLOW_ID: "generate.yml",
    GITHUB_TOKEN: "t",
    TRIAL_KV: {
      get: async (k) => store.get(k) ?? null,
      put: async (k, v) => void store.set(k, v),
      delete: async (k) => void store.delete(k)
    }
  };
}

function stubGitHub(t, statuses = []) {
  const dispatches = [];
  t.mock.method(globalThis, "fetch", async (url, opts) => {
    dispatches.push(JSON.parse(opts.body));
    return new Response(null, { status: statuses.shift() ?? 204 });
  });
  return dispatches;
}

const session = (extra = {}) => ({
  id: "cs_test_abc123",
  payment_status: "paid",
  metadata: { tier: "pro" },
  ...extra
});

async function deliver(env, object, type = "checkout.session.completed") {
  const body = JSON.stringify({ type, data: { object } });
  const t = Math.floor(Date.now() / 1000);
  const v1 = createHmac("sha256", SECRET).update(`${t}.${body}`).digest("hex");
  const res = await worker.fetch(
    new Request("https://x.test/webhook", { method: "POST", headers: { "stripe-signature": `t=${t},v1=${v1}` }, body }),
    env
  );
  return res.status;
}

test("a paid session dispatches once, however often it is delivered", async (t) => {
  const dispatches = stubGitHub(t);
  const env = makeEnv();
  assert.equal(await deliver(env, session()), 200);
  assert.equal(await deliver(env, session()), 200);
  assert.equal(await deliver(env, session(), "checkout.session.async_payment_succeeded"), 200);
  assert.equal(dispatches.length, 1);
  assert.equal(dispatches[0].inputs.tier, "pro");
});

test("an unpaid session issues nothing until payment succeeds", async (t) => {
  const dispatches = stubGitHub(t);
  const env = makeEnv();
  await deliver(env, session({ payment_status: "unpaid" }));
  assert.equal(dispatches.length, 0);
  await deliver(env, session(), "checkout.session.async_payment_succeeded");
  assert.equal(dispatches.length, 1);
});

test("a missing or unknown tier issues nothing", async (t) => {
  const dispatches = stubGitHub(t);
  const env = makeEnv();
  await deliver(env, session({ metadata: {} }));
  await deliver(env, session({ metadata: { tier: "enterprise" } }));
  assert.equal(dispatches.length, 0);
});

test("a failed dispatch can be retried", async (t) => {
  const dispatches = stubGitHub(t, [500]);
  t.mock.method(console, "error", () => {});
  const env = makeEnv();
  assert.equal(await deliver(env, session()), 500);
  assert.equal(await deliver(env, session()), 200);
  assert.equal(dispatches.length, 2);
});
