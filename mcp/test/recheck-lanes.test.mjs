// Re-review of the task 30 fixes (.forge/recheck-c01ce6a..36cb172.md): v2-only lane match, no quote reuse, in-flight
// dedupe, converted to tests that assert the SAFE behaviour. Loopback fake rail. When the rail source is on this machine,
// its lane selector (_ops_lanes.cjs selectLane, release-1006b) is loaded read-only to check that the lane the rail would
// settle is the lane the MCP layer matched; otherwise that test is skipped. No keys, no payments.
import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { existsSync } from "node:fs";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { isPaymentRequired } from "@x402/core/schemas";
import { startFakeRail, exactLanes, validPayload, decodeHeader, BASE_USDC, PAY_TO, SOLANA } from "./fake-rail.mjs";

const RAIL_DIR = process.env.G402_RAIL_SRC || "C:/Users/Kevan/.g402-wt/release-1006b/packages/fth-x402-site/";
const selectLane = existsSync(RAIL_DIR + "_ops_lanes.cjs") ? createRequire(RAIL_DIR + "x.cjs")("./_ops_lanes.cjs").selectLane : null;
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
  const s = await connect();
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

test("what IS forwarded: v1/top-level extras ride along, but the real rail's selectLane picks the lane the MCP layer matched", { skip: !selectLane && "rail source not on this machine" }, async () => {
  const s = await connect();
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

test("no quote reuse: right after the rail re-priced, a payment for the OLD price is refused against a fresh quote and never forwarded", async () => {
  const s = await connect();
  try {
    await scan(s.client);                 // unpaid call: the rail quoted 5000
    rail.amount = "4000";                 // the rail re-priced down (the Base relayer accepts up to 2x, so a stale 5000 would overpay)
    const old = validPayload(rail.origin, exactLanes("5000")[0]);
    const r = await scan(s.client, { "x402/payment": old });
    assert.equal(rail.probeRequests().length, 2, "every paid call gets a fresh quote");
    assert.equal(rail.paidRequests().length, 0, "the stale-price payment never reached the rail");
    assert.ok(isPaymentRequired(r.structuredContent));
    assert.equal(r.structuredContent.accepts[0].amount, "4000");
  } finally { await s.close(); }
});

test("in-flight dedupe keys are released on every path (ok, timeout, drop, 5xx, malformed, mismatch, redirect)", async () => {
  const s = await connect({ timeouts: { quoteMs: 1000, paidMs: 150 } });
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

test("KNOWN LIMITATION: dedupe is best-effort; the same authorization with one extra top-level field is a different key (the rail's claim lock is the real guard)", async () => {
  const s = await connect();
  try {
    rail.paidDelayMs = 150;
    const p = validPayload(rail.origin);
    await Promise.all([scan(s.client, { "x402/payment": p }), scan(s.client, { "x402/payment": { ...p, note: "x" } })]);
    assert.equal(rail.paidRequests().length, 2, "two concurrent forwards of one authorization (the rail's claim lock is the real guard)");
  } finally { await s.close(); }
});
