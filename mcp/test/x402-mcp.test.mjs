// Offline tests for the x402 MCP transport (coinbase/x402 specs/transports-v2/mcp.md @ dd927a26).
// A local fake rail stands in for https://twin.unykorn.org. Loopback only: no live rail, no keys, no payments.
import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { isPaymentRequired, isPaymentPayload } from "@x402/core/schemas";
import { wrapMCPClientWithPaymentFromConfig } from "@x402/mcp";
import { startFakeRail, startSink, exactLanes, PAY_TO, BASE_USDC } from "./fake-rail.mjs";

const PAY_META = "x402/payment";
const RESP_META = "x402/payment-response";
const SIG = "0x" + "5a".repeat(65);           // marker: must never appear in any log
const NONCE = "0x" + "c4".repeat(32);

let rail, sink, core;

before(async () => {
  rail = await startFakeRail();
  sink = await startSink();
  process.env.GENESIS402_ORIGIN = rail.origin;
  core = await import("../core.mjs");
});
after(async () => { await rail.close(); await sink.close(); });
beforeEach(() => { rail.reset(); sink.requests.length = 0; });

async function connect(opts = { payer: null, hosted: true }) {
  const server = await core.createServer(opts);
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await server.connect(st);
  const client = new Client({ name: "x402-test", version: "1" });
  await client.connect(ct);
  await client.listTools(); // the SDK client caches outputSchema validators here and then validates structuredContent
  return { client, server, close: async () => { await client.close(); await server.close(); } };
}

const ADDR = "0x0000000000000000000000000000000000000001";
const callScan = (client, _meta, extraArgs = {}) =>
  client.callTool({ name: "genesis402_multi_chain_scan", arguments: { address: ADDR, ...extraArgs }, ...(_meta ? { _meta } : {}) });

function validPayload(accepted = exactLanes()[0], sig = SIG) {
  return {
    x402Version: 2,
    resource: { url: rail.origin + "/evm-multi-chain-scan", mimeType: "application/json" },
    accepted,
    payload: { signature: sig, authorization: { from: "0x00000000000000000000000000000000000000b0", to: PAY_TO, value: accepted.amount, validAfter: "0", validBefore: "9999999999", nonce: NONCE } }
  };
}

function captureLogs() {
  const out = [];
  const saved = { log: console.log, error: console.error, warn: console.warn, info: console.info, debug: console.debug, so: process.stdout.write, se: process.stderr.write };
  for (const k of ["log", "error", "warn", "info", "debug"]) console[k] = (...a) => { out.push(a.map((x) => (typeof x === "string" ? x : JSON.stringify(x))).join(" ")); };
  // Record AND pass through: the node:test child reports results over stdout, so swallowing it would hide results.
  process.stdout.write = function (c, ...r) { out.push(String(c)); return saved.so.call(process.stdout, c, ...r); };
  process.stderr.write = function (c, ...r) { out.push(String(c)); return saved.se.call(process.stderr, c, ...r); };
  return { text: () => out.join("\n"), restore: () => { Object.assign(console, { log: saved.log, error: saved.error, warn: saved.warn, info: saved.info, debug: saved.debug }); process.stdout.write = saved.so; process.stderr.write = saved.se; } };
}

// ---------------------------------------------------------------------------
// Payment required signaling (spec: "Payment Required Signaling")
// ---------------------------------------------------------------------------
test("unpaid call to a paid tool returns isError with a spec PaymentRequired in structuredContent and content[0].text", async () => {
  const s = await connect();
  try {
    const r = await callScan(s.client);
    assert.equal(r.isError, true);
    assert.ok(r.structuredContent, "structuredContent present");
    assert.equal(r.structuredContent.x402Version, 2);
    assert.ok(isPaymentRequired(r.structuredContent), "passes @x402/core isPaymentRequired");
    assert.equal(r.content[0].type, "text");
    assert.equal(r.content[0].text, JSON.stringify(r.structuredContent), "content[0].text is JSON.stringify(structuredContent)");
    assert.equal(rail.paidRequests().length, 0, "nothing forwarded with a payment");
  } finally { await s.close(); }
});

test("accepts carries only exact lanes, as the rail quoted them, in x402 v2 PaymentRequirements fields only", async () => {
  const s = await connect();
  try {
    const r = await callScan(s.client);
    const accepts = r.structuredContent.accepts;
    assert.ok(accepts.length >= 1);
    for (const a of accepts) assert.equal(a.scheme, "exact", "only exact is presented as exact");
    // The rail's Polygon and Solana lanes carry the v1 field maxAmountRequired; clients see only the v2 fields,
    // with amount, asset, payTo, network, maxTimeoutSeconds and extra exactly as quoted (review B I-1).
    assert.deepEqual(accepts, exactLanes(), "exact lanes as quoted, v2 fields only, nothing re-priced or re-addressed");
    for (const a of accepts) assert.deepEqual(Object.keys(a).sort(), ["amount", "asset", "extra", "maxTimeoutSeconds", "network", "payTo", "scheme"]);
    assert.ok(!JSON.stringify(accepts).includes("memo-transfer"), "pay-first lanes never in accepts");
  } finally { await s.close(); }
});

test("free tools are unchanged (catalog is a success result)", async () => {
  const s = await connect();
  try {
    const r = await s.client.callTool({ name: "genesis402_catalog", arguments: {} });
    assert.notEqual(r.isError, true);
    assert.equal(r.structuredContent.origin, rail.origin);
  } finally { await s.close(); }
});

test("invalid parameters are refused for free before any quote or payment", async () => {
  const s = await connect();
  try {
    const r = await s.client.callTool({ name: "genesis402_call", arguments: { endpoint: "evm-multi-chain-scan", params: { address: "nope" } }, _meta: { [PAY_META]: validPayload() } });
    assert.equal(r.isError, true);
    assert.match(r.content[0].text, /invalid_input/);
    assert.equal(rail.taskRequests().length, 0, "the task route was never called");
  } finally { await s.close(); }
});

// ---------------------------------------------------------------------------
// Payment payload transmission + settlement response
// ---------------------------------------------------------------------------
test("payment in _meta['x402/payment'] is forwarded once to the configured rail in PAYMENT-SIGNATURE and settlement comes back in _meta['x402/payment-response']", async () => {
  const s = await connect();
  try {
    const p = validPayload();
    const r = await callScan(s.client, { [PAY_META]: p });
    assert.notEqual(r.isError, true, JSON.stringify(r).slice(0, 400));
    assert.equal(r.structuredContent.mode, "PAID");
    assert.equal(r.structuredContent.paid, true);
    const paid = rail.paidRequests();
    assert.equal(paid.length, 1, "forwarded exactly once");
    assert.equal(paid[0].path, "/evm-multi-chain-scan");
    const hdr = paid[0].headers["payment-signature"];
    assert.ok(hdr, "PAYMENT-SIGNATURE header present");
    assert.deepEqual(JSON.parse(Buffer.from(hdr, "base64").toString("utf8")), p, "payload forwarded unmodified, base64 JSON");
    const pr = r._meta?.[RESP_META];
    assert.ok(pr, "_meta['x402/payment-response'] present");
    assert.equal(pr.success, true);
    assert.equal(pr.transaction, "0x" + "77".repeat(32));
    assert.equal(pr.network, "eip155:8453");
    assert.equal(pr.payer, "0x00000000000000000000000000000000000000b0");
  } finally { await s.close(); }
});

test("genesis402_call accepts a _meta payment too", async () => {
  const s = await connect();
  try {
    const r = await s.client.callTool({ name: "genesis402_call", arguments: { endpoint: "evm-multi-chain-scan", params: { address: ADDR } }, _meta: { [PAY_META]: validPayload() } });
    assert.notEqual(r.isError, true);
    assert.equal(r._meta?.[RESP_META]?.success, true);
    assert.equal(rail.paidRequests().length, 1);
  } finally { await s.close(); }
});

// ---------------------------------------------------------------------------
// Negative paths
// ---------------------------------------------------------------------------
for (const [label, bad] of [
  ["a string", () => "not-a-payload"],
  ["x402Version 1", () => ({ x402Version: 1, scheme: "exact", network: "base", payload: { signature: SIG } })],
  ["missing payload", () => ({ x402Version: 2, accepted: exactLanes()[0] })],
  ["missing accepted", () => ({ x402Version: 2, payload: { signature: SIG } })],
  ["an oversize payload", () => ({ ...validPayload(), payload: { signature: SIG, junk: "x".repeat(20000) } })]
]) {
  test(`malformed payment payload (${label}) is an error and is NOT forwarded`, async () => {
    const s = await connect();
    try {
      const r = await callScan(s.client, { [PAY_META]: bad() });
      assert.equal(r.isError, true);
      assert.ok(isPaymentRequired(r.structuredContent), "answered in PaymentRequired format with a reason");
      assert.match(r.structuredContent.error, /invalid payment payload/i);
      assert.equal(rail.paidRequests().length, 0, "nothing forwarded");
    } finally { await s.close(); }
  });
}

test("a payload whose accepted lane does not match the quote (re-priced) is NOT forwarded", async () => {
  const s = await connect();
  try {
    const cheap = { ...exactLanes()[0], amount: "1" };
    const r = await callScan(s.client, { [PAY_META]: validPayload(cheap) });
    assert.equal(r.isError, true);
    assert.ok(isPaymentRequired(r.structuredContent));
    assert.match(r.structuredContent.error, /no matching payment requirements/i);
    assert.equal(rail.paidRequests().length, 0);
  } finally { await s.close(); }
});

test("a pay-first (memo-transfer) lane is never accepted as an MCP payment", async () => {
  const s = await connect();
  try {
    const memo = { scheme: "memo-transfer", network: "xrpl:mainnet", asset: "RLUSD", amount: "0.05", payTo: "rTESTxrplPayToAddressxxxxxxxxxxxx", maxTimeoutSeconds: 300 };
    const r = await callScan(s.client, { [PAY_META]: validPayload(memo) });
    assert.equal(r.isError, true);
    assert.equal(rail.paidRequests().length, 0);
  } finally { await s.close(); }
});

test("missing payment never forwards and never charges", async () => {
  const s = await connect();
  try {
    const r = await callScan(s.client, { other: "meta" });
    assert.equal(r.isError, true);
    assert.ok(isPaymentRequired(r.structuredContent));
    assert.equal(rail.paidRequests().length, 0);
  } finally { await s.close(); }
});

test("a rail 402 settlement_failed after a forwarded payment is surfaced as a PaymentRequired re-quote, not a paid result", async () => {
  const s = await connect();
  try {
    rail.mode = "settlement_failed"; // the real rail's body: no PAYMENT-REQUIRED header, no accepts (task-server.js:1121)
    const r = await callScan(s.client, { [PAY_META]: validPayload() });
    assert.equal(r.isError, true);
    assert.equal(rail.paidRequests().length, 1, "it was forwarded once");
    assert.notEqual(r.structuredContent?.paid, true);
    assert.equal(r._meta?.[RESP_META], undefined, "no settlement response on a rejected payment");
    assert.match(r.content[0].text, /settlement_failed/);
    assert.ok(isPaymentRequired(r.structuredContent), "spec: settlement failed is answered in PaymentRequired format");
    assert.deepEqual(r.structuredContent.accepts, exactLanes(), "a fresh quote, exact lanes only");
  } finally { await s.close(); }
});

test("a cross-origin redirect from the rail is not followed: the target receives nothing", async () => {
  const s = await connect();
  try {
    rail.mode = "redirect"; rail.redirectTo = sink.url;
    const r = await callScan(s.client, { [PAY_META]: validPayload() });
    assert.equal(r.isError, true);
    assert.match(r.content[0].text, /redirect/i);
    assert.equal(sink.requests.length, 0, "redirect target got nothing");
    assert.equal(r._meta?.[RESP_META], undefined);
  } finally { await s.close(); }
});

test("legacy payment_signature argument is not followed across a redirect either", async () => {
  const s = await connect();
  try {
    rail.mode = "redirect"; rail.redirectTo = sink.url;
    const sig = Buffer.from(JSON.stringify(validPayload())).toString("base64");
    const r = await callScan(s.client, null, { payment_signature: sig });
    assert.equal(r.isError, true);
    assert.equal(sink.requests.length, 0);
  } finally { await s.close(); }
});

test("payment payloads and signatures never reach any log", async () => {
  const s = await connect();
  const cap = captureLogs();
  try {
    await callScan(s.client, { [PAY_META]: validPayload() });                       // paid
    await callScan(s.client, { [PAY_META]: { x402Version: 2, payload: { signature: SIG } } }); // malformed
    rail.mode = "settlement_failed"; await callScan(s.client, { [PAY_META]: validPayload() }); // rejected
    rail.mode = "redirect"; rail.redirectTo = sink.url; await callScan(s.client, { [PAY_META]: validPayload() }); // redirect
  } finally { cap.restore(); await s.close(); }
  const logged = cap.text();
  const b64 = Buffer.from(JSON.stringify(validPayload())).toString("base64");
  assert.ok(!logged.includes(SIG.slice(2, 40)), "signature never logged");
  assert.ok(!logged.includes(b64.slice(0, 40)), "encoded payload never logged");
  assert.ok(!logged.includes(NONCE.slice(2, 40)), "authorization nonce never logged");
});

test("_meta payment and payment_signature together are refused, nothing forwarded", async () => {
  const s = await connect();
  try {
    const r = await callScan(s.client, { [PAY_META]: validPayload() }, { payment_signature: Buffer.from(JSON.stringify(validPayload())).toString("base64") });
    assert.equal(r.isError, true);
    assert.equal(rail.paidRequests().length, 0);
  } finally { await s.close(); }
});

// ---------------------------------------------------------------------------
// Backward compatibility
// ---------------------------------------------------------------------------
test("legacy payment_signature still forwards and returns PAID", async () => {
  const s = await connect();
  try {
    const sig = Buffer.from(JSON.stringify(validPayload())).toString("base64");
    const r = await callScan(s.client, null, { payment_signature: sig });
    assert.notEqual(r.isError, true);
    assert.equal(r.structuredContent.mode, "PAID");
    assert.equal(rail.paidRequests().length, 1);
  } finally { await s.close(); }
});

test("quoteStyle 'legacy' keeps the 0.3.x QUOTE_ONLY success result", async () => {
  const s = await connect({ payer: null, quoteStyle: "legacy" });
  try {
    const r = await callScan(s.client);
    assert.notEqual(r.isError, true);
    assert.equal(r.structuredContent.mode, "QUOTE_ONLY");
    assert.equal(r.structuredContent.price.atomic, "5000");
    assert.equal(r.structuredContent.price.payTo, PAY_TO);
  } finally { await s.close(); }
});

// ---------------------------------------------------------------------------
// Conformance with the reference client (@x402/mcp 2.26.0). The stub scheme signs nothing.
// ---------------------------------------------------------------------------
test("reference client @x402/mcp pays and retries through this server", async () => {
  const server = await core.createServer({ payer: null, hosted: true });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await server.connect(st);
  const mcp = new Client({ name: "x402-ref", version: "1" });
  await mcp.connect(ct);
  await mcp.listTools();
  const seen = [];
  const stub = { scheme: "exact", async createPaymentPayload(x402Version, req) {
    seen.push(req);
    return { x402Version, payload: { signature: SIG, authorization: { from: "0x00000000000000000000000000000000000000b0", to: req.payTo, value: req.amount, validAfter: "0", validBefore: "9999999999", nonce: NONCE } } };
  } };
  const x = wrapMCPClientWithPaymentFromConfig(mcp, { schemes: [{ network: "eip155:8453", client: stub }], spendControls: false });
  try {
    const r = await x.callTool("genesis402_multi_chain_scan", { address: ADDR });
    assert.equal(r.paymentMade, true);
    assert.notEqual(r.isError, true);
    assert.equal(r.paymentResponse?.success, true);
    assert.equal(r.paymentResponse?.transaction, "0x" + "77".repeat(32));
    assert.equal(seen.length, 1);
    assert.equal(seen[0].asset, BASE_USDC);
    const fwd = JSON.parse(Buffer.from(rail.paidRequests()[0].headers["payment-signature"], "base64").toString("utf8"));
    assert.ok(isPaymentPayload(fwd), "what reached the rail is a valid x402 PaymentPayload");
  } finally { await mcp.close(); await server.close(); }
});
