// Offline test (0.4.0): caller-signed payment_signature quote guard (F-31-11).
import http from "node:http";
import assert from "node:assert/strict";

const TREASURY = "0x7d9a65d06dcc435a52D5880C6310Bd6E96c156DB";
const OTHER = "0x1111111111111111111111111111111111111111";
const USDC = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
let paidCalls = 0;
let lastHeaders = null;
let failWithOwed = false;

const srv = http.createServer((q, r) => {
  let b = "";
  q.on("data", (c) => { b += c; });
  q.on("end", () => {
    const send = (s, o, h) => { r.writeHead(s, { "content-type": "application/json", ...(h || {}) }); r.end(JSON.stringify(o)); };
    const origin = "http://127.0.0.1:" + srv.address().port;
    if (q.url === "/.well-known/x402") {
      return send(200, { x402Version: 2, services: [{ name: "check-address", endpoint: origin + "/check/address", price: { usd: 0.01 }, title: "Check", tags: [] }] });
    }
    if (q.url === "/__validate") return send(200, { checked: false });
    if (q.url === "/check/address") {
      if (q.headers["payment-signature"] || q.headers["x-payment"]) {
        paidCalls++;
        lastHeaders = q.headers;
        if (failWithOwed) {
          return send(502, { error: "upstream_timeout", owed_ticket: "ow_12345" });
        }
        return send(200, { verdict: "pass" }, { "payment-response": Buffer.from(JSON.stringify({ success: true, transaction: "0xabc", network: "eip155:8453" })).toString("base64") });
      }
      const body = { x402Version: 2, accepts: [{ scheme: "exact", network: "eip155:8453", asset: USDC, amount: "10000", payTo: TREASURY }] };
      return send(402, body, { "payment-required": Buffer.from(JSON.stringify(body)).toString("base64") });
    }
    send(404, { error: "not_found" });
  });
});

await new Promise((r) => srv.listen(0, "127.0.0.1", r));
process.env.GENESIS402_ORIGIN = "http://127.0.0.1:" + srv.address().port;

const encodeSig = (amount, payTo, innerValue = amount, innerTo = payTo) =>
  Buffer.from(JSON.stringify({
    x402Version: 2,
    accepted: { scheme: "exact", network: "eip155:8453", asset: USDC, amount, payTo },
    payload: { authorization: { to: innerTo, value: innerValue } }
  })).toString("base64");

try {
  const { createServer, loadCatalog } = await import("./core.mjs");
  const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
  const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");

  await loadCatalog(true);
  const server = await createServer({ payer: null, hosted: true });
  const [a, b] = InMemoryTransport.createLinkedPair();
  const c = new Client({ name: "quote-guard-test", version: "1" });
  await Promise.all([server.connect(a), c.connect(b)]);

  // 1. Invalid base64 / raw string refused before paid call
  let res = await c.callTool({ name: "genesis402_call", arguments: { endpoint: "check-address", params: {}, payment_signature: "sig" } });
  assert.equal(res.isError, true);
  assert.match(res.content[0].text, /invalid_payment_signature/);
  assert.equal(paidCalls, 0);

  // 2. MPP credential refused
  res = await c.callTool({ name: "genesis402_call", arguments: { endpoint: "check-address", params: {}, payment_signature: "Payment token=abc" } });
  assert.equal(res.isError, true);
  assert.match(res.content[0].text, /invalid_payment_signature/);
  assert.equal(paidCalls, 0);

  // 3. Mismatched amount refused with quote_changed
  res = await c.callTool({ name: "genesis402_call", arguments: { endpoint: "check-address", params: {}, payment_signature: encodeSig("20000", TREASURY) } });
  assert.equal(res.isError, true);
  assert.match(res.content[0].text, /quote_changed/);
  assert.equal(paidCalls, 0);

  // 4. Mismatched payTo in inner authorization refused
  res = await c.callTool({ name: "genesis402_call", arguments: { endpoint: "check-address", params: {}, payment_signature: encodeSig("10000", TREASURY, "10000", OTHER) } });
  assert.equal(res.isError, true);
  assert.match(res.content[0].text, /quote_changed/);
  assert.equal(paidCalls, 0);

  // 5. Valid payment_signature succeeds with single PAYMENT-SIGNATURE header
  res = await c.callTool({ name: "genesis402_call", arguments: { endpoint: "check-address", params: {}, payment_signature: encodeSig("10000", TREASURY) } });
  assert.equal(res.isError, undefined);
  assert.equal(res.structuredContent.mode, "PAID");
  assert.equal(res.structuredContent.paid, true);
  assert.equal(paidCalls, 1);
  assert.ok(lastHeaders["payment-signature"]);
  assert.equal(lastHeaders["x-payment"], undefined);

  // 6. Non-200 with owed_ticket reports paid: "unknown"
  failWithOwed = true;
  res = await c.callTool({ name: "genesis402_call", arguments: { endpoint: "check-address", params: {}, payment_signature: encodeSig("10000", TREASURY) } });
  assert.equal(res.isError, true);
  const body = JSON.parse(res.content[0].text);
  assert.equal(body.paid, "unknown");
  assert.equal(body.owed_ticket, "ow_12345");

  console.log("ALL PASS: 0.4.0 quote guard verified");
} finally {
  srv.close();
}
