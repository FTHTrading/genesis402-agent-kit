// RE-REVIEW (FORGE Phase 4) of task 30 fixes: v2-only lane match, quote cache, in-flight dedupe. UNCOMMITTED probes.
// Loopback fake rail; the real rail's lane selector (_ops_lanes.cjs selectLane, release-1006b) is loaded read-only to
// check that what the rail would settle is the lane the MCP layer matched. No keys, no payments.
import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { isPaymentRequired } from "@x402/core/schemas";
import { startFakeRail, exactLanes, validPayload, decodeHeader, BASE_USDC, PAY_TO, SOLANA } from "./fake-rail.mjs";

const RAIL_DIR = "C:/Users/Kevan/.g402-wt/release-1006b/packages/fth-x402-site/";
const { selectLane } = createRequire(RAIL_DIR + "x.cjs")("./_ops_lanes.cjs");
const LANE_OF = { "eip155:8453": "base:usdc", "eip155:137": "polygon:usdc", [SOLANA]: "solana:usdc" };
const ADDR = "0x0000000000000000000000000000000000000001";
let rail, core;
before(async () => { rail = await startFakeRail(); process.env.GENESIS402_ORIGIN = rail.origin; core = await import("../core.mjs"); });
after(async () => { await rail.close(); });
beforeEach(() => { rail.reset(); });

async function connect(opts = {}) {
  const server = await core.createServer({ payer: null, hosted: true, ...opts });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await server.connect(st);
  const client = new Client({ name: "recheck-lanes", version: "1" });
  await client.connect(ct); await client.listTools();
  return { client, close: async () => { await client.close(); await server.close(); } };
}
const scan = (c, _meta) => c.callTool({ name: "genesis402_multi_chain_scan", arguments: { address: ADDR }, ...(_meta ? { _meta } : {}) });

test("an accepted lane with a payTo, asset or network the rail did not quote never matches (v2 fields compared exactly)", async () => {
  const s = await connect({ quoteCacheMs: 0 });
  try {
    const [base, poly, sol] = exactLanes();
    const bad = [
      ["payTo other", { ...base, payTo: "0x00000000000000000000000000000000000000bb" }],
      ["payTo upper-case", { ...base, payTo: PAY_TO.toUpperCase().replace("0X", "0x") }],
      ["asset checksum-cased", { ...base, asset: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913" }],
      ["asset of Polygon on Base", { ...base, asset: poly.asset }],
      ["network Polygon with Base asset", { ...base, network: "eip155:137" }],
      ["network case", { ...base, network: "EIP155:8453" }],
      ["Solana payTo on Solana lane", { ...sol, payTo: "Attacker1111111111111111111111111111111111" }],
      ["Solana feePayer swapped", { ...sol, extra: { feePayer: "Attacker1111111111111111111111111111111111" } }],
      ["amount as number", { ...base, amount: 5000 }],
      ["maxTimeoutSeconds string", { ...base, maxTimeoutSeconds: "300" }],
      ["extra missing", (({ extra, ...r }) => r)(base)],
      ["v1 only (no amount, maxAmountRequired)", (({ amount, ...r }) => ({ ...r, maxAmountRequired: "5000" }))(base)]
    ];
    for (const [label, accepted] of bad) {
      const r = await scan(s.client, { "x402/payment": validPayload(rail.origin, accepted) });
      assert.equal(r.isError, true, label);
      assert.ok(isPaymentRequired(r.structuredContent), label);
    }
    assert.equal(rail.paidRequests().length, 0, "none forwarded");
  } finally { await s.close(); }
});

test("what IS forwarded: v1/top-level extras ride along, but the real rail's selectLane picks the lane the MCP layer matched", async () => {
  const s = await connect({ quoteCacheMs: 0 });
  try {
    const [base, poly, sol] = exactLanes();
    const cases = [
      ["Base accepted + top-level network polygon (v1 field)", { ...validPayload(rail.origin, base), network: "eip155:137" }],
      ["Base accepted + top-level xrpl network and asset RLUSD", { ...validPayload(rail.origin, base), network: "xrpl:mainnet", asset: "RLUSD" }],
      ["Polygon accepted + maxAmountRequired '1' inside accepted", validPayload(rail.origin, { ...poly, maxAmountRequired: "1" })],
      ["Solana accepted + extra superset", validPayload(rail.origin, { ...sol, extra: { ...sol.extra, foo: "bar" } })],
      ["Base accepted + extra superset with a payTo key", validPayload(rail.origin, { ...base, extra: { ...base.extra, payTo: "0x00000000000000000000000000000000000000bb" } })]
    ];
    for (const [label, payload] of cases) {
      rail.reset();
      const r = await scan(s.client, { "x402/payment": payload });
      const fwd = rail.paidRequests();
      assert.equal(fwd.length, 1, label + ": forwarded");
      const sent = decodeHeader(fwd[0].headers["payment-signature"]);
      assert.deepEqual(sent, payload, label + ": forwarded verbatim");
      assert.equal(selectLane(sent), LANE_OF[payload.accepted.network], label + ": rail lane = matched lane");
      void r;
    }
  } finally { await s.close(); }
});

test("FINDING (bounded): within the 60 s quote cache a payment for the OLD price is forwarded after the rail re-priced", async () => {
  const s = await connect(); // default quoteCacheMs 60 s
  try {
    await scan(s.client); // unpaid call: quote 5000 cached
    rail.amount = "4000"; // rail re-priced down
    const old = validPayload(rail.origin, exactLanes("5000")[0]);
    const r = await scan(s.client, { "x402/payment": old });
    assert.equal(rail.probeRequests().length, 1, "no fresh probe on the paid call");
    assert.equal(rail.paidRequests().length, 1, "reproduced: the stale-price payment reached the rail");
    void r;
    // with the cache off the same payment is refused against the fresh quote
    rail.reset(); rail.amount = "4000";
    const s2 = await connect({ quoteCacheMs: 0 });
    try {
      const r2 = await scan(s2.client, { "x402/payment": old });
      assert.ok(isPaymentRequired(r2.structuredContent));
      assert.equal(rail.paidRequests().length, 0);
    } finally { await s2.close(); }
  } finally { await s.close(); }
});

test("in-flight dedupe keys are released on every path (ok, timeout, drop, 5xx, malformed, mismatch, redirect)", async () => {
  const s = await connect({ quoteCacheMs: 0, timeouts: { quoteMs: 1000, paidMs: 150 } });
  try {
    const modes = ["ok", "hang", "drop", "error500", "settlement_pending", "redirect"];
    const payloads = Array.from({ length: 60 }, (_, i) => validPayload(rail.origin, exactLanes()[0], { sig: "0x" + i.toString(16).padStart(130, "0") }));
    for (const mode of modes) {
      rail.reset(); rail.mode = mode; rail.redirectTo = "http://127.0.0.1:9/x";
      await Promise.all(payloads.map((p) => scan(s.client, { "x402/payment": p })));
    }
    // malformed and mismatched payloads also take the key
    await Promise.all(payloads.map((p) => scan(s.client, { "x402/payment": { ...p, accepted: { ...p.accepted, payTo: "0x00000000000000000000000000000000000000bb" } } })));
    await Promise.all(payloads.map((p) => scan(s.client, { "x402/payment": { ...p, x402Version: 1 } })));
    // now every payload again, concurrently: none may be reported "in progress"
    rail.reset();
    const rs = await Promise.all(payloads.map((p) => scan(s.client, { "x402/payment": p })));
    assert.equal(rs.filter((r) => r.structuredContent?.payment_status === "in_progress").length, 0, "a key leaked");
    assert.equal(rail.paidRequests().length, payloads.length);
  } finally { await s.close(); }
});

test("dedupe is best-effort only: the same authorization with one extra top-level field is a different key and is forwarded concurrently", async () => {
  const s = await connect({ quoteCacheMs: 0 });
  try {
    rail.paidDelayMs = 150;
    const p = validPayload(rail.origin);
    await Promise.all([scan(s.client, { "x402/payment": p }), scan(s.client, { "x402/payment": { ...p, note: "x" } })]);
    assert.equal(rail.paidRequests().length, 2, "two concurrent forwards of one authorization (the rail's claim lock is the real guard)");
  } finally { await s.close(); }
});
