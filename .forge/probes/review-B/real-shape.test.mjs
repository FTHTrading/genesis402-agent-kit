// Reviewer B probe (not part of the change under review). A fake rail that mirrors the REAL rail's shapes from
// .g402-wt/release-1006b/packages/fth-x402-site (task-server.js sendChallenge/resourceDoc, _ops_rails.cjs buildAccepts,
// _ops_lanes.cjs exactRequirements, post-payment 402/409/503/500 bodies, receiptSign.paidBody). Loopback only.
// No live rail, no real keys, no payments. The LIVE-mode probe uses an ephemeral in-memory key that holds no funds
// and only ever signs toward 127.0.0.1.
import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { wrapMCPClientWithPaymentFromConfig } from "@x402/mcp";
import { PaymentRequirementsV2Schema, isPaymentRequired } from "@x402/core/schemas";

const BASE_USDC = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913"; // checksummed, as the real rail sends it
const POLY_USDC = "0x3c499c542cEF5E3811e1192ce70d8cC03d5c3359";
const PAY_TO = "0x00000000000000000000000000000000000000aa";
const SIG = "0x" + "5a".repeat(65);
const ADDR = "0x0000000000000000000000000000000000000001";

let rail, core;
function startRealShapeRail() {
  const st = { mode: "ok", amount: "8000", reqs: [], origin: null };
  const challenge = (path) => ({
    x402Version: 2, error: "Payment required",
    resource: { url: st.origin + path, description: "EVM multi-chain scan — Genesis402 / UnyKorn Operator Network", mimeType: "application/json",
      serviceName: "Scan one address across ten EVM chains at once", tags: ["EVM", "RPC", "onchain data", "multi-chain", "infra", "ai", "agents", "genesis402", "unykorn"],
      what_you_get: "x", when_to_use: "y", parameters: { address: "0x..." }, deterministic: false, typical_execution_ms: 900 },
    accepts: [
      { scheme: "exact", network: "eip155:8453", asset: BASE_USDC, amount: st.amount, payTo: PAY_TO, maxTimeoutSeconds: 300, extra: { name: "USD Coin", version: "2" } },
      { scheme: "memo-transfer", network: "xrpl:mainnet", asset: "RLUSD", amount: "0.25", price: 0.25, payTo: "rX", issuer: "rI", maxTimeoutSeconds: 300, extra: { unit: "RLUSD", pay_first: true, nonce: "n", memo_sha256: "m" } },
      // exactRequirements() keeps maxAmountRequired (v1 field) on polygon/solana; buildAccepts deletes only `resource`.
      { scheme: "exact", network: "eip155:137", asset: POLY_USDC, maxAmountRequired: st.amount, amount: st.amount, payTo: PAY_TO, maxTimeoutSeconds: 300, extra: { name: "USD Coin", version: "2" } }
    ],
    lanes_withheld: { networks: ["xrpl:mainnet", "stellar:pubnet"], reason: "pay_first_lanes_are_flat_priced" },
    extensions: { bazaar: { info: { input: { type: "http", method: "POST" } } } },
    alternatives: { mpp: { scheme: "Payment" } }
  });
  const srv = http.createServer((req, res) => {
    const u = new URL(req.url, "http://x"); const chunks = [];
    req.on("data", (d) => chunks.push(d)); req.on("end", () => {
      st.reqs.push({ method: req.method, path: u.pathname, headers: { ...req.headers } });
      const json = (s, o, h = {}) => { res.writeHead(s, { "content-type": "application/json", ...h }); res.end(JSON.stringify(o)); };
      if (u.pathname === "/.well-known/x402") return json(200, { services: [{ name: "evm-multi-chain-scan", endpoint: st.origin + "/evm-multi-chain-scan", price: 0.008 }] });
      if (u.pathname === "/__validate") return json(200, { checked: true, valid: true });
      if (u.pathname !== "/evm-multi-chain-scan") { res.writeHead(404); return res.end(); }
      const hdr = req.headers["x-payment"] || req.headers["payment-signature"];
      if (!hdr) { const c = challenge(u.pathname); return json(402, c, { "payment-required": Buffer.from(JSON.stringify(c)).toString("base64") }); }
      // Post-payment answers, copied in shape from task-server.js 1090-1230 (no PAYMENT-REQUIRED header, no accepts).
      if (st.mode === "settlement_failed") return json(402, { error: "settlement_failed", lane: "base:usdc", reason: "cdp_settle_failed", detail: "x", message: "Your authorization was not settled, so no funds moved from your wallet and nothing was delivered." });
      if (st.mode === "pending") return json(503, { error: "settlement_pending", lane: "base:usdc", tx_hash: null, settle_ticket: "tkt-0123456789abcdef", message: "Your payment may already be on-chain ... Re-send ... X-SETTLE-TICKET" }, { "retry-after": "60" });
      if (st.mode === "already_delivered") return json(409, { error: "already_delivered", rail: "base:usdc", tx_hash: "0x" + "88".repeat(32), prior_receipt: "g402-1", message: "already redeemed" });
      if (st.mode === "owed") return json(500, { error: "task_execution_failed", payment: { rail: "base:usdc", tx_hash: "0x" + "99".repeat(32), status: "owed", owed_ticket: "owed-abc", redeem: "Re-send ... X-OWED-TICKET" } });
      const receipt = { receipt_id: "g402-00000000000000aa", task: "evm-multi-chain-scan", rail: "base:usdc", tx_hash: "0x" + "77".repeat(32), amount_usd: 0.008, payer: "0x00000000000000000000000000000000000000b0", at: "2026-10-06T00:00:00.000Z" };
      return json(200, { ok: true, receipt, chains_active: ["base"] });
    });
  });
  return new Promise((r) => srv.listen(0, "127.0.0.1", () => { st.origin = `http://127.0.0.1:${srv.address().port}`; st.close = () => new Promise((z) => srv.close(z)); r(st); }));
}

before(async () => { rail = await startRealShapeRail(); process.env.GENESIS402_ORIGIN = rail.origin; core = await import("../core.mjs"); });
after(async () => { await rail.close(); });
beforeEach(() => { rail.mode = "ok"; rail.reqs.length = 0; rail.amount = "8000"; });
const paid = () => rail.reqs.filter((r) => r.headers["payment-signature"] || r.headers["x-payment"]);

async function refClient(network, opts = { payer: null, hosted: true }) {
  const server = await core.createServer(opts);
  const [ct, st] = InMemoryTransport.createLinkedPair(); await server.connect(st);
  const mcp = new Client({ name: "rb", version: "1" }); await mcp.connect(ct); await mcp.listTools();
  const stub = { scheme: "exact", async createPaymentPayload(v, req) { return { x402Version: v, payload: { signature: SIG, authorization: { from: "0x00000000000000000000000000000000000000b0", to: req.payTo, value: req.amount, validAfter: "0", validBefore: "9999999999", nonce: "0x" + "c4".repeat(32) } } }; } };
  const x = wrapMCPClientWithPaymentFromConfig(mcp, { schemes: [{ network, client: stub }], spendControls: false });
  return { x, mcp, close: async () => { await mcp.close(); await server.close(); } };
}

test("P1 real-shaped 402 (9 tags, 47-char serviceName, extra resource fields) is recognised by the reference client", async () => {
  const s = await refClient("eip155:8453");
  try {
    const r = await s.mcp.callTool({ name: "genesis402_multi_chain_scan", arguments: { address: ADDR } });
    assert.equal(r.isError, true); assert.ok(isPaymentRequired(r.structuredContent));
    assert.deepEqual(Object.keys(r.structuredContent.resource).sort(), ["description", "mimeType", "url"]);
    assert.equal(r.structuredContent.accepts.length, 2, "base + polygon exact; memo-transfer dropped");
    assert.deepEqual(r.structuredContent.pay_first_lanes_http_only, ["xrpl:mainnet"]);
    // CHECKSUMMED asset from the real rail: baseQuote lowercases the compare, so price is still derived.
    assert.equal(r.structuredContent.price?.atomic, "8000");
  } finally { await s.close(); }
});

test("P2 reference client paying the POLYGON lane (accepts entry carries maxAmountRequired) matches and settles", async () => {
  const s = await refClient("eip155:137");
  try {
    const r = await s.x.callTool("genesis402_multi_chain_scan", { address: ADDR });
    assert.equal(r.paymentMade, true); assert.notEqual(r.isError, true, JSON.stringify(r).slice(0, 300));
    assert.equal(r.paymentResponse.network, "eip155:137");
    const fwd = JSON.parse(Buffer.from(paid()[0].headers["payment-signature"], "base64").toString());
    assert.equal(fwd.accepted.maxAmountRequired, "8000", "reference client echoes unknown requirement fields verbatim");
  } finally { await s.close(); }
});

test("P3 a client that re-serialises accepted through the PaymentRequirementsV2 schema (drops maxAmountRequired) is refused on Polygon", async () => {
  const server = await core.createServer({ payer: null, hosted: true });
  const [ct, st] = InMemoryTransport.createLinkedPair(); await server.connect(st);
  const mcp = new Client({ name: "rb", version: "1" }); await mcp.connect(ct); await mcp.listTools();
  try {
    const pr = (await mcp.callTool({ name: "genesis402_multi_chain_scan", arguments: { address: ADDR } })).structuredContent;
    const poly = PaymentRequirementsV2Schema.parse(pr.accepts.find((a) => a.network === "eip155:137")); // strips unknown keys
    const payload = { x402Version: 2, resource: pr.resource, accepted: poly, payload: { signature: SIG, authorization: { from: "0x00000000000000000000000000000000000000b0", to: PAY_TO, value: "8000", validAfter: "0", validBefore: "9999999999", nonce: "0x" + "c4".repeat(32) } } };
    const r = await mcp.callTool({ name: "genesis402_multi_chain_scan", arguments: { address: ADDR }, _meta: { "x402/payment": payload } });
    console.log("P3 result.error =", r.structuredContent?.error);
    assert.equal(paid().length, 0, "not forwarded");
    assert.match(r.structuredContent.error, /no matching payment requirements/i);
  } finally { await mcp.close(); await server.close(); }
});

for (const mode of ["settlement_failed", "pending", "already_delivered", "owed"]) {
  test(`P4 real rail post-payment answer '${mode}' through the reference client`, async () => {
    const s = await refClient("eip155:8453");
    try {
      rail.mode = mode;
      const r = await s.x.callTool("genesis402_multi_chain_scan", { address: ADDR });
      const sc = JSON.parse(r.content[0].text);
      console.log(`P4 ${mode}: isError=${r.isError} paymentMade=${r.paymentMade} paymentResponse=${JSON.stringify(r.paymentResponse)} isPaymentRequired=${isPaymentRequired(sc)} body=${JSON.stringify(sc).slice(0, 260)}`);
      assert.equal(r.isError, true);
      assert.equal(paid().length, 1, "forwarded once, not retried");
    } finally { await s.close(); }
  });
}

test("P5 LIVE mode (ephemeral in-memory key, loopback only): local payer pays via @x402/fetch, result PAID with payment-response", async () => {
  const { generatePrivateKey } = await import("viem/accounts");
  process.env.GENESIS402_LIVE = "1"; process.env.GENESIS402_PAYER_KEY = generatePrivateKey(); delete process.env.GENESIS402_MAX_USD;
  const payer = core.localPayerFromEnv();
  delete process.env.GENESIS402_PAYER_KEY; delete process.env.GENESIS402_LIVE;
  assert.ok(payer && payer.maxUsd === 0.25);
  const server = await core.createServer({ payer });
  const [ct, st] = InMemoryTransport.createLinkedPair(); await server.connect(st);
  const mcp = new Client({ name: "rb", version: "1" }); await mcp.connect(ct); await mcp.listTools();
  try {
    const r = await mcp.callTool({ name: "genesis402_multi_chain_scan", arguments: { address: ADDR } });
    console.log("P5 live result:", r.isError, r.structuredContent?.mode, JSON.stringify(r._meta));
    assert.notEqual(r.isError, true, r.content[0].text.slice(0, 300));
    assert.equal(r.structuredContent.mode, "PAID");
    assert.equal(r._meta?.["x402/payment-response"]?.network, "eip155:8453");
    // cap: $0.30 quote against the $0.25 default cap is refused before signing
    rail.reqs.length = 0; rail.amount = "300000";
    const c = await mcp.callTool({ name: "genesis402_multi_chain_scan", arguments: { address: ADDR } });
    assert.equal(c.isError, true); assert.match(c.content[0].text, /price_above_cap/); assert.equal(paid().length, 0);
    // a caller's _meta payment wins over the local payer: the caller's payload, not the local signer's, reaches the rail
    rail.reqs.length = 0; rail.amount = "8000";
    const pr = (await mcp.callTool({ name: "genesis402_multi_chain_scan", arguments: { address: ADDR }, _meta: { "x402/payment": { x402Version: 2, accepted: { scheme: "exact", network: "eip155:8453", asset: BASE_USDC, amount: "8000", payTo: PAY_TO, maxTimeoutSeconds: 300, extra: { name: "USD Coin", version: "2" } }, payload: { signature: SIG } } } }));
    assert.notEqual(pr.isError, true);
    const fwd = JSON.parse(Buffer.from(paid()[0].headers["payment-signature"], "base64").toString());
    assert.equal(fwd.payload.signature, SIG);
    assert.equal(paid().length, 1);
  } finally { await mcp.close(); await server.close(); }
});

test("P6 GENESIS402_QUOTE_STYLE=legacy env still accepts a _meta payment and still returns QUOTE_ONLY unpaid", async () => {
  process.env.GENESIS402_QUOTE_STYLE = "legacy";
  const server = await core.createServer({ payer: null, hosted: true });
  delete process.env.GENESIS402_QUOTE_STYLE;
  const [ct, st] = InMemoryTransport.createLinkedPair(); await server.connect(st);
  const mcp = new Client({ name: "rb", version: "1" }); await mcp.connect(ct); await mcp.listTools();
  try {
    const q = await mcp.callTool({ name: "genesis402_call", arguments: { endpoint: "evm-multi-chain-scan", params: { address: ADDR } } });
    assert.notEqual(q.isError, true); assert.equal(q.structuredContent.mode, "QUOTE_ONLY");
    assert.ok(q.structuredContent.payment_required_b64);
    const tools = await mcp.listTools();
    const t = tools.tools.find((x) => x.name === "genesis402_multi_chain_scan");
    console.log("P6 outputSchema additionalProperties =", JSON.stringify(t.outputSchema.additionalProperties), "required =", JSON.stringify(t.outputSchema.required));
  } finally { await mcp.close(); await server.close(); }
});
