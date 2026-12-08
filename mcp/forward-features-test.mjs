import { after, before, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";

const TOKEN = "g402c_" + "Q7".repeat(21) + "z";
const USDC = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
const TREASURY = "0x00000000000000000000000000000000000000aa";
const PAYMENT_META = "x402/payment";
const RESPONSE_META = "x402/payment-response";
let rail, origin, core, requests, quoteAtomic, verdictAvailable, creditMode;

const send = (res, status, body, headers = {}) => {
  res.writeHead(status, { "content-type": "application/json", ...headers });
  res.end(JSON.stringify(body));
};
const lane = (amount = quoteAtomic) => ({
  scheme: "exact", network: "eip155:8453", asset: USDC, amount, payTo: TREASURY,
  maxTimeoutSeconds: 300, extra: { name: "test" }
});
const challenge = (amount) => ({
  x402Version: 2,
  resource: { url: origin + "/check/address", description: "Test", mimeType: "application/json" },
  accepts: [lane(amount)]
});
const payment = (resource, accepted = lane()) => ({
  x402Version: 2,
  resource: { url: origin + resource, mimeType: "application/json" },
  accepted,
  payload: {
    signature: "0x" + "5a".repeat(65),
    authorization: {
      from: "0x00000000000000000000000000000000000000b0",
      to: accepted.payTo,
      value: accepted.amount,
      validAfter: "0",
      validBefore: "9999999999",
      nonce: "0x" + "c4".repeat(32)
    }
  }
});
const connect = async (options = {}) => {
  await core.loadCatalog(true);
  const server = await core.createServer({ payer: null, ...options });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "forward-features-test", version: "1" });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  return { client, server, close: async () => { await client.close(); await server.close(); } };
};
const callEndpoint = (client, extra = {}) => client.callTool({
  name: "genesis402_call",
  arguments: { endpoint: "check-address", params: {} },
  ...extra
});
const resultBody = (result) => result.structuredContent ?? JSON.parse(result.content[0].text);
const withEnv = async (values, fn) => {
  const keys = ["GENESIS402_LIVE", "GENESIS402_CREDIT_TOKEN", "GENESIS402_MAX_USD"];
  const saved = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
  for (const key of keys) delete process.env[key];
  Object.assign(process.env, values);
  try { return await fn(); }
  finally {
    for (const key of keys) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
  }
};

before(async () => {
  rail = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      const body = Buffer.concat(chunks).toString("utf8");
      requests.push({ path: req.url, headers: req.headers, body });
      if (req.url === "/.well-known/x402") {
        return send(res, 200, { services: [
          { name: "check-address", endpoint: origin + "/check/address", price: { usd: 0.01 } },
          { name: "credits-5", endpoint: origin + "/credits/5", price: { usd: 5 } },
          { name: "credits-25", endpoint: origin + "/credits/25", price: { usd: 25 } }
        ] });
      }
      if (req.url === "/__validate") return send(res, 200, { checked: false });
      if (req.url === "/check/address" || req.url === "/v1/verdict") {
        const isVerdict = req.url === "/v1/verdict";
        if (isVerdict && !verdictAvailable) return send(res, 404, { error: "not_found" });
        if (req.headers["x-genesis402-credit"]) {
          if (creditMode === "insufficient") return send(res, 402, { error: "credits_insufficient", charged: false });
          if (creditMode === "unconfirmed") return send(res, 503, { error: "credits_temporarily_unavailable" });
          return send(res, 200, {
            ok: true,
            receipt: { rail: "credits" },
            credits: { credit_id: "cr_test", balance_usd: "4.99" },
            ...(creditMode === "echo" ? { token_echo: TOKEN } : {})
          });
        }
        if (req.headers["payment-signature"]) {
          const value = isVerdict
            ? { type: "verdict", verdict: "caution", score: 35, reasons: [], sources: [], subject: { type: "address", value_sha256: "abc", chain: "base" } }
            : { ok: true };
          return send(res, 200, { ...value, receipt: { tx_hash: "0xabc" } }, {
            "payment-response": Buffer.from(JSON.stringify({ success: true, transaction: "0xabc", network: "eip155:8453" })).toString("base64")
          });
        }
        const current = challenge(isVerdict ? "20000" : quoteAtomic);
        current.resource.url = origin + req.url;
        return send(res, 402, current, {
          "payment-required": Buffer.from(JSON.stringify(current)).toString("base64")
        });
      }
      send(res, 404, { error: "not_found" });
    });
  });
  await new Promise((resolve) => rail.listen(0, "127.0.0.1", resolve));
  origin = `http://127.0.0.1:${rail.address().port}`;
  process.env.GENESIS402_ORIGIN = origin;
  core = await import("./core.mjs");
});
after(async () => {
  rail.closeAllConnections?.();
  await new Promise((resolve) => rail.close(resolve));
});
beforeEach(() => {
  requests = [];
  quoteAtomic = "10000";
  verdictAvailable = true;
  creditMode = "ok";
});

test("unpaid calls return an x402 PaymentRequired error by default", async () => {
  const s = await connect();
  try {
    const result = await callEndpoint(s.client);
    assert.equal(result.isError, true);
    const body = resultBody(result);
    assert.equal(body.mode, "PAYMENT_REQUIRED");
    assert.equal(body.accepts[0].amount, quoteAtomic);
    assert.deepEqual(JSON.parse(result.content[0].text), body);
  } finally { await s.close(); }
});

test("legacy quote style remains available to existing consumers", async () => {
  const s = await connect({ quoteStyle: "legacy" });
  try {
    const result = await callEndpoint(s.client);
    assert.equal(result.isError, undefined);
    assert.equal(result.structuredContent.mode, "QUOTE_ONLY");
    assert.equal(result.structuredContent.paid, false);
  } finally { await s.close(); }
});

test("creditFromEnv requires explicit live mode and a valid token, and never logs token contents", async () => {
  assert.equal(await withEnv({ GENESIS402_CREDIT_TOKEN: TOKEN }, () => core.creditFromEnv()), null);
  assert.equal(await withEnv({ GENESIS402_LIVE: "1" }, () => core.creditFromEnv()), null);
  const configured = await withEnv({ GENESIS402_LIVE: "1", GENESIS402_CREDIT_TOKEN: TOKEN }, () => core.creditFromEnv());
  assert.deepEqual(configured, { token: TOKEN, maxUsd: 0.25 });
  let warning = "";
  const original = process.stderr.write;
  process.stderr.write = (chunk, ...args) => { warning += String(chunk); return true; };
  try {
    const invalid = await withEnv({ GENESIS402_LIVE: "1", GENESIS402_CREDIT_TOKEN: "sk_live_invalid" }, () => core.creditFromEnv());
    assert.equal(invalid, null);
  } finally { process.stderr.write = original; }
  assert.match(warning, /GENESIS402_CREDIT_TOKEN/);
  assert.ok(!warning.includes("sk_live_invalid"));
});

test("a caller-signed MCP payment must match the current exact lane before forwarding", async () => {
  const s = await connect();
  try {
    const stale = payment("/check/address", lane("20000"));
    const result = await callEndpoint(s.client, { _meta: { [PAYMENT_META]: stale } });
    assert.equal(result.isError, true);
    assert.match(result.structuredContent.error, /matching payment requirements/i);
    assert.equal(requests.filter((request) => request.path === "/check/address" && request.headers["payment-signature"]).length, 0);
  } finally { await s.close(); }
});

test("a matching x402 MCP payment is forwarded once and settlement is returned in _meta", async () => {
  const s = await connect();
  try {
    const result = await callEndpoint(s.client, { _meta: { [PAYMENT_META]: payment("/check/address") } });
    assert.equal(result.structuredContent.mode, "PAID");
    assert.equal(result.structuredContent.paid, true);
    assert.equal(result._meta[RESPONSE_META].transaction, "0xabc");
    const paid = requests.filter((request) => request.path === "/check/address" && request.headers["payment-signature"]);
    assert.equal(paid.length, 1);
    assert.equal(paid[0].headers["x-payment"], undefined);
  } finally { await s.close(); }
});

test("credit tokens are only sent after the quote and are never included in tool results", async () => {
  const s = await connect({ creditToken: TOKEN, creditMaxUsd: 0.25 });
  try {
    const result = await callEndpoint(s.client);
    assert.equal(result.structuredContent.mode, "PAID");
    assert.equal(result.structuredContent.paid_with, "credit");
    assert.equal(result.structuredContent.credits.balance_usd, "4.99");
    const calls = requests.filter((request) => request.path === "/check/address");
    assert.equal(calls.length, 2);
    assert.equal(calls[0].headers["x-genesis402-credit"], undefined);
    assert.equal(calls[1].headers["x-genesis402-credit"], TOKEN);
    assert.ok(!JSON.stringify(result).includes(TOKEN));
  } finally { await s.close(); }
});

test("the credit response cannot echo the configured bearer token to the caller", async () => {
  creditMode = "echo";
  const s = await connect({ creditToken: TOKEN, creditMaxUsd: 0.25 });
  try {
    const result = await callEndpoint(s.client);
    assert.ok(!JSON.stringify(result).includes(TOKEN));
  } finally { await s.close(); }
});

test("an exhausted credit balance returns the quote without claiming payment", async () => {
  creditMode = "insufficient";
  const s = await connect({ creditToken: TOKEN, creditMaxUsd: 0.25 });
  try {
    const result = await callEndpoint(s.client);
    assert.equal(result.isError, true);
    assert.equal(result.structuredContent.mode, "PAYMENT_REQUIRED");
    assert.equal(result.structuredContent.credit.status, "insufficient");
    assert.equal(result.structuredContent.paid, false);
  } finally { await s.close(); }
});

test("an uncertain credit response warns against paying again", async () => {
  creditMode = "unconfirmed";
  const s = await connect({ creditToken: TOKEN, creditMaxUsd: 0.25 });
  try {
    const result = await callEndpoint(s.client);
    assert.equal(result.isError, true);
    assert.equal(result.structuredContent.mode, "PAYMENT_UNCONFIRMED");
    assert.equal(result.structuredContent.paid, "unknown");
    assert.equal(result.structuredContent.payment_status, "may_have_been_drawn");
  } finally { await s.close(); }
});

test("an over-cap credit call is refused before the token is sent", async () => {
  quoteAtomic = "300000";
  const s = await connect({ creditToken: TOKEN, creditMaxUsd: 0.25 });
  try {
    const result = await callEndpoint(s.client);
    assert.equal(result.isError, true);
    assert.equal(resultBody(result).error, "price_above_cap");
    assert.equal(requests.filter((request) => request.headers["x-genesis402-credit"]).length, 0);
  } finally { await s.close(); }
});

test("genesis402_verdict is listed and calls /v1/verdict with validated subject parameters", async () => {
  const s = await connect();
  try {
    const { tools } = await s.client.listTools();
    const tool = tools.find((entry) => entry.name === "genesis402_verdict");
    assert.ok(tool);
    assert.deepEqual(Object.keys(tool.inputSchema.properties.subject.properties).sort(), ["chain", "type", "value"]);
    const result = await s.client.callTool({
      name: "genesis402_verdict",
      arguments: { subject: { type: "domain", value: "example.com" } }
    });
    assert.equal(result.isError, true);
    assert.equal(result.structuredContent.mode, "PAYMENT_REQUIRED");
    assert.equal(requests.some((request) => request.path === "/v1/verdict"), true);
  } finally { await s.close(); }
});

test("genesis402_verdict accepts a matching caller-signed x402 payment", async () => {
  const s = await connect();
  try {
    const result = await s.client.callTool({
      name: "genesis402_verdict",
      arguments: { subject: { type: "address", value: TREASURY, chain: "base" } },
      _meta: { [PAYMENT_META]: payment("/v1/verdict", lane("20000")) }
    });
    assert.equal(result.structuredContent.mode, "PAID");
    assert.equal(result.structuredContent.result.type, "verdict");
    const paid = requests.find((request) => request.path === "/v1/verdict" && request.headers["payment-signature"]);
    assert.ok(paid);
    assert.deepEqual(JSON.parse(paid.body), { params: { subject: { type: "address", value: TREASURY, chain: "base" } } });
  } finally { await s.close(); }
});

test("an unavailable verdict route returns a non-payable not_available_yet error", async () => {
  verdictAvailable = false;
  const s = await connect();
  try {
    const result = await s.client.callTool({
      name: "genesis402_verdict",
      arguments: { subject: { type: "address", value: TREASURY } }
    });
    assert.equal(result.isError, true);
    assert.equal(resultBody(result).error, "not_available_yet");
    assert.equal(resultBody(result).paid, false);
    assert.equal(requests.filter((request) => request.path === "/v1/verdict").length, 1);
  } finally { await s.close(); }
});
