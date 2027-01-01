// The dashboard must never commit an unsigned revocation list.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { webcrypto } from "node:crypto";
import vm from "node:vm";

const html = readFileSync(new URL("../../Site/dashboard.html", import.meta.url), "utf8");
// The one inline script block (our own file, so plain string search is enough).
const script = html.slice(html.indexOf("<script>") + "<script>".length, html.lastIndexOf("</script>"));
const LID = "11111111-2222-3333-4444-555555555555";

const kp = await webcrypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"]);
const pkcs8 = Buffer.from(await webcrypto.subtle.exportKey("pkcs8", kp.privateKey)).toString("base64");
const PEM = `-----BEGIN PRIVATE KEY-----\n${pkcs8}\n-----END PRIVATE KEY-----`;

// Runs the dashboard script against a stub DOM and an in-memory GitHub API.
function load(signingKey, { conflict = false, corrupt = false } = {}) {
  const puts = [];
  const element = () => ({
    value: "", textContent: "", innerHTML: "", style: {},
    classList: { add() {}, remove() {}, toggle() {} },
    addEventListener() {}, appendChild() {}, querySelector: () => element()
  });
  const elements = {};
  const files = {
    "licenses.json": { licenses: [], updated: "" },
    "revoked.json": { revoked: [], messages: {}, updated: "" }
  };
  const storage = new Map(signingKey ? [["tessera_signing_key", signingKey]] : []);
  const context = vm.createContext({
    crypto: webcrypto, TextEncoder, TextDecoder, btoa, atob, escape, unescape, console,
    setTimeout: () => 0, clearTimeout() {},
    localStorage: {
      getItem: (k) => storage.get(k) ?? null,
      setItem: (k, v) => storage.set(k, v),
      removeItem: (k) => storage.delete(k)
    },
    document: {
      getElementById: (id) => (elements[id] ??= element()),
      querySelector: () => element(), querySelectorAll: () => [],
      createElement: element, addEventListener() {}
    },
    window: { addEventListener() {} },
    fetch: async (url, opts = {}) => {
      const name = Object.keys(files).find((n) => url.includes(n));
      if (opts.method === "PUT") {
        const text = Buffer.from(JSON.parse(opts.body).content, "base64").toString("utf8");
        puts.push({ name, data: JSON.parse(text) });
        if (conflict) return { ok: false, status: 409, statusText: "Conflict" };
        return { ok: true, status: 200, json: async () => ({ content: { sha: "next" } }) };
      }
      const body = corrupt && name === "revoked.json" ? "{" : JSON.stringify(files[name]);
      const content = Buffer.from(body).toString("base64");
      return { ok: true, status: 200, json: async () => ({ sha: "sha", content }) };
    }
  });
  vm.runInContext(script, context);
  vm.runInContext(`config = { token: "t", repo: "o/r", branch: "main", activeApp: 0,
    apps: [{ name: "a", slug: "a", licensesPath: "licenses.json", revokedPath: "revoked.json" }] };`, context);
  elements.revokeLid = { ...element(), value: LID };
  return { context, puts };
}

async function assertSigned(list) {
  const message = new TextEncoder().encode([...list.revoked].sort().join(",") + ":" + list.updated);
  const signature = Buffer.from(list.signature ?? "", "base64");
  assert.ok(await webcrypto.subtle.verify("Ed25519", kp.publicKey, signature, message), "signature must verify");
}

for (const [name, call] of [["revoke", "confirmRevoke()"], ["unrevoke", `unrevoke("${LID}")`]]) {
  test(`${name} commits a signed list`, async () => {
    const { context, puts } = load(PEM);
    await vm.runInContext(call, context);
    const put = puts.find((p) => p.name === "revoked.json");
    assert.ok(put, "revoked.json was written");
    await assertSigned(put.data);
  });

  test(`${name} without a signing key writes nothing`, async () => {
    const { context, puts } = load(null);
    await vm.runInContext(call, context);
    assert.equal(puts.length, 0);
  });

  test(`${name} never replays a signed list over a conflicting change`, async () => {
    const { context, puts } = load(PEM, { conflict: true });
    await vm.runInContext(call, context);
    assert.equal(puts.length, 1);
  });

  test(`${name} writes nothing when the current list cannot be read`, async () => {
    const { context, puts } = load(PEM, { corrupt: true });
    await vm.runInContext(call, context);
    assert.equal(puts.length, 0);
  });
}
