// Real rail lane shapes (review B I-1), non-integer amounts (review A M-5), the PaymentRequired output schema
// (review B minor M-1) and the cached quote that saves the extra unpaid request (review B minor M-3).
// Loopback fake rail only. The stub scheme signs nothing.
import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { AjvJsonSchemaValidator } from "@modelcontextprotocol/sdk/validation/ajv";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { isPaymentRequired, PaymentRequirementsV2Schema } from "@x402/core/schemas";
import { wrapMCPClientWithPaymentFromConfig } from "@x402/mcp";
import { startFakeRail, exactLanes, railExactLanes, validPayload, decodeHeader, stubScheme, SOLANA, BASE_USDC, PAY_TO } from "./fake-rail.mjs";

const ADDR = "0x0000000000000000000000000000000000000001";
let rail, core;
before(async () => { rail = await startFakeRail(); process.env.GENESIS402_ORIGIN = rail.origin; core = await import("../core.mjs"); });
after(async () => { await rail.close(); });
beforeEach(() => { rail.reset(); });

async function connect(opts = {}) {
  const server = await core.createServer({ payer: null, hosted: true, ...opts });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await server.connect(st);
  const client = new Client({ name: "lanes-test", version: "1" });
  await client.connect(ct);
  const { tools } = await client.listTools();
  return { client, server, tools, close: async () => { await client.close(); await server.close(); } };
}
const scan = (c, _meta) => c.callTool({ name: "genesis402_multi_chain_scan", arguments: { address: ADDR }, ...(_meta ? { _meta } : {}) });

async function refClientPays(network) {
  const server = await core.createServer({ payer: null, hosted: true });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await server.connect(st);
  const mcp = new Client({ name: "ref", version: "1" });
  await mcp.connect(ct); await mcp.listTools();
  const seen = [];
  const x = wrapMCPClientWithPaymentFromConfig(mcp, { schemes: [{ network, client: stubScheme(seen) }], spendControls: false });
  try { return { r: await x.callTool("genesis402_multi_chain_scan", { address: ADDR }), seen }; }
  finally { await mcp.close(); await server.close(); }
}

test("the fixture serves the real rail's v1 field maxAmountRequired on Polygon and Solana", () => {
  const sent = railExactLanes();
  assert.equal(sent[1].maxAmountRequired, "5000");
  assert.equal(sent[2].maxAmountRequired, "5000");
});

test("clients see only scheme, network, amount, asset, payTo, maxTimeoutSeconds, extra (no maxAmountRequired)", async () => {
  const s = await connect();
  try {
    const r = await scan(s.client);
    assert.ok(isPaymentRequired(r.structuredContent));
    assert.deepEqual(r.structuredContent.accepts, exactLanes());
    assert.ok(!JSON.stringify(r.structuredContent).includes("maxAmountRequired"));
    assert.ok(!r.content[0].text.includes("maxAmountRequired"));
  } finally { await s.close(); }
});

test("reference client pays a Polygon-only quote", async () => {
  const { r, seen } = await refClientPays("eip155:137");
  assert.equal(r.paymentMade, true);
  assert.notEqual(r.isError, true, JSON.stringify(r).slice(0, 300));
  assert.equal(seen[0].network, "eip155:137");
  assert.equal(r.paymentResponse?.network, "eip155:137");
  const fwd = decodeHeader(rail.paidRequests()[0].headers["payment-signature"]);
  assert.equal(fwd.accepted.network, "eip155:137");
});

test("reference client pays a Solana-only quote", async () => {
  const { r, seen } = await refClientPays(SOLANA);
  assert.equal(r.paymentMade, true);
  assert.notEqual(r.isError, true, JSON.stringify(r).slice(0, 300));
  assert.equal(seen[0].network, SOLANA);
  assert.equal(r.paymentResponse?.network, SOLANA);
});

test("a client that re-serialises accepted through PaymentRequirementsV2Schema is matched on Polygon and Solana", async () => {
  const s = await connect();
  try {
    const pr = (await scan(s.client)).structuredContent;
    for (const net of ["eip155:137", SOLANA]) {
      const accepted = PaymentRequirementsV2Schema.parse(pr.accepts.find((a) => a.network === net));
      const r = await scan(s.client, { "x402/payment": validPayload(rail.origin, accepted) });
      assert.notEqual(r.isError, true, `${net}: ${r.content[0].text.slice(0, 200)}`);
    }
    assert.equal(rail.paidRequests().length, 2);
  } finally { await s.close(); }
});

test("an echo that still carries the v1 field maxAmountRequired is matched too (source client at dd927a26 echoes it)", async () => {
  const s = await connect();
  try {
    const r = await scan(s.client, { "x402/payment": validPayload(rail.origin, railExactLanes()[1]) });
    assert.notEqual(r.isError, true, r.content[0].text.slice(0, 200));
    assert.equal(rail.paidRequests().length, 1);
  } finally { await s.close(); }
});

test("normalising never loosens the match: re-priced, re-addressed or other-asset lanes are still refused", async () => {
  const s = await connect();
  try {
    const poly = exactLanes()[1];
    for (const accepted of [{ ...poly, amount: "4999" }, { ...poly, payTo: "0x00000000000000000000000000000000000000bb" }, { ...poly, asset: BASE_USDC }, { ...poly, maxTimeoutSeconds: 3000 }, { ...poly, extra: { name: "USD Coin" } }]) {
      const r = await scan(s.client, { "x402/payment": validPayload(rail.origin, accepted) });
      assert.equal(r.isError, true, JSON.stringify(accepted));
      assert.match(r.structuredContent.error, /no matching payment requirements/i);
    }
    assert.equal(rail.paidRequests().length, 0);
  } finally { await s.close(); }
});

test("a rail exact lane whose amount is not an integer string still yields a PaymentRequired (price null), never a crash", async () => {
  rail.lanes = () => [{ ...exactLanes()[0], amount: "0.005" }];
  const s = await connect({ quoteCacheMs: 0 });
  try {
    const r = await scan(s.client);
    assert.equal(r.isError, true);
    assert.ok(isPaymentRequired(r.structuredContent), r.content[0].text.slice(0, 200));
    assert.equal(r.structuredContent.price, null);
  } finally { await s.close(); }
});

// ---------------------------------------------------------------------------------------- output schema
test("a pure spec PaymentRequired (no mode or paid, with extensions) validates against every paid tool's outputSchema", async () => {
  const s = await connect();
  try {
    const pure = {
      x402Version: 2, error: "Payment required",
      resource: { url: rail.origin + "/evm-multi-chain-scan", description: "d", mimeType: "application/json", serviceName: "Scan", tags: ["evm"] },
      accepts: exactLanes(),
      extensions: { bazaar: { info: { input: { type: "mcp", tool: "genesis402_multi_chain_scan" } } } }
    };
    assert.ok(isPaymentRequired(pure));
    const validator = new AjvJsonSchemaValidator(); // the validator the MCP SDK client runs on structuredContent
    const paidTools = s.tools.filter((t) => t.outputSchema?.properties?.accepts);
    assert.ok(paidTools.length >= 2);
    for (const t of paidTools) {
      const v = validator.getValidator(t.outputSchema)(pure);
      assert.ok(v.valid, `${t.name}: ${v.errorMessage}`);
      assert.ok(!(t.outputSchema.required || []).includes("mode"), `${t.name}: mode optional`);
      assert.ok(!(t.outputSchema.required || []).includes("paid"), `${t.name}: paid optional`);
    }
  } finally { await s.close(); }
});

// ---------------------------------------------------------------------------------------- cached quote
test("a _meta payment matching a quote this server issued moments ago is forwarded without a second unpaid probe", async () => {
  const s = await connect();
  try {
    const unpaid = await scan(s.client);
    assert.ok(isPaymentRequired(unpaid.structuredContent));
    assert.equal(rail.probeRequests().length, 1);
    const r = await scan(s.client, { "x402/payment": validPayload(rail.origin) });
    assert.notEqual(r.isError, true);
    assert.equal(rail.probeRequests().length, 1, "no second unpaid probe");
    assert.equal(rail.paidRequests().length, 1);
  } finally { await s.close(); }
});

test("with the quote cache off (or expired) the server probes again before forwarding", async () => {
  const s = await connect({ quoteCacheMs: 0 });
  try {
    await scan(s.client);
    await scan(s.client, { "x402/payment": validPayload(rail.origin) });
    assert.equal(rail.probeRequests().length, 2);
    assert.equal(rail.paidRequests().length, 1);
  } finally { await s.close(); }
});

test("a payment that does not match the cached quote is checked against a fresh probe, never forwarded on the stale one", async () => {
  const s = await connect();
  try {
    await scan(s.client);                        // caches amount 5000
    rail.amount = "6000";                         // the rail re-prices
    const accepted = { ...exactLanes("6000")[0] };
    const r = await scan(s.client, { "x402/payment": validPayload(rail.origin, accepted) });
    assert.notEqual(r.isError, true, r.content[0].text.slice(0, 200));
    assert.equal(rail.probeRequests().length, 2, "cache miss falls through to a fresh quote");
    assert.equal(rail.paidRequests().length, 1);
  } finally { await s.close(); }
});

test("settlement_failed after a cached-quote forward re-quotes from a fresh probe", async () => {
  const s = await connect();
  try {
    await scan(s.client);
    rail.mode = "settlement_failed"; rail.amount = "7000";
    const r = await scan(s.client, { "x402/payment": validPayload(rail.origin) });
    assert.equal(rail.paidRequests().length, 1, "matched the cached quote and was forwarded");
    assert.ok(isPaymentRequired(r.structuredContent));
    assert.match(r.structuredContent.error, /settlement_failed/);
    assert.equal(rail.probeRequests().length, 2, "a fresh probe after the failure, not the cached quote");
    assert.equal(r.structuredContent.accepts[0].amount, "7000", "the re-quote is the rail's current price");
    assert.equal(r.structuredContent.accepts[0].payTo, PAY_TO);
  } finally { await s.close(); }
});
