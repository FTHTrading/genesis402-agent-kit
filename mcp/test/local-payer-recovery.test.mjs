// Re-review I-1: the LOCAL payer (GENESIS402_LIVE=1) must never sign a second payment for a call whose first payment
// may already have been taken. Loopback fake rail; the stub scheme signs nothing (no key, fixed marker signature).
import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { startFakeRail, stubScheme, decodeHeader, captureLogs, SETTLE_TICKET, OWED_TICKET, SIG } from "./fake-rail.mjs";

const MAY = "Your payment may already have been taken. Do not pay again.";
const ADDR = "0x0000000000000000000000000000000000000001";
const OTHER = "0x0000000000000000000000000000000000000002";

let rail, core;
before(async () => { rail = await startFakeRail(); process.env.GENESIS402_ORIGIN = rail.origin; core = await import("../core.mjs"); });
after(async () => { await rail.close(); });
beforeEach(() => { rail.reset(); });

async function local(opts = {}) {
  const seen = [];
  const payer = core.createPayer({ network: "eip155:8453", client: stubScheme(seen), maxUsd: 1 });
  const server = await core.createServer({ payer, hosted: false, ...opts });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await server.connect(st);
  const client = new Client({ name: "local-payer", version: "1" });
  await client.connect(ct); await client.listTools();
  return { client, seen, close: async () => { await client.close(); await server.close(); } };
}
const scan = (c, address = ADDR, args = {}) => c.callTool({ name: "genesis402_multi_chain_scan", arguments: { address, ...args } });
const text = (r) => r.content.map((c) => c.text || "").join("\n");
const sigHeader = (q) => q.headers["payment-signature"] || q.headers["x-payment"];

test("two calls = one signature: the retry re-sends the payment it signed, with the rail's ticket, and says so", async () => {
  const s = await local();
  try {
    rail.mode = "settlement_pending";
    const r1 = await scan(s.client);
    assert.equal(r1.structuredContent.message, MAY);
    assert.ok(!/SAME payment in _meta/.test(r1.structuredContent.recovery.how_to_recover), "local how_to_recover never asks for a payment the agent does not hold");
    assert.match(r1.structuredContent.recovery.how_to_recover, /re-sends/);
    rail.mode = "ok";
    const r2 = await scan(s.client);
    assert.notEqual(r2.isError, true, text(r2).slice(0, 300));
    assert.equal(r2.structuredContent.paid, true);
    assert.equal(r2.structuredContent.reused_payment, true);
    assert.match(r2.structuredContent.reuse_note, /re-sent the payment signed for the earlier attempt/);
    assert.equal(s.seen.length, 1, "one signature in total");
    const paid = rail.paidRequests();
    assert.equal(paid.length, 2);
    assert.equal(sigHeader(paid[1]), sigHeader(paid[0]), "the same signed payment, byte for byte");
    assert.equal(paid[1].headers["x-settle-ticket"], SETTLE_TICKET);
  } finally { await s.close(); }
});

test("while the earlier attempt is unresolved, every retry re-sends it and never signs (3 calls, 1 signature)", async () => {
  const s = await local();
  try {
    rail.mode = "settlement_pending";
    await scan(s.client); await scan(s.client);
    const r3 = await scan(s.client);
    assert.equal(r3.structuredContent.reused_payment, true);
    assert.equal(r3.structuredContent.message, MAY);
    assert.equal(s.seen.length, 1);
    assert.equal(rail.paidRequests().length, 3);
  } finally { await s.close(); }
});

test("an owed ticket is kept and re-sent as X-OWED-TICKET", async () => {
  const s = await local();
  try {
    rail.mode = "owed"; await scan(s.client);
    rail.mode = "ok"; await scan(s.client);
    assert.equal(rail.paidRequests()[1].headers["x-owed-ticket"], OWED_TICKET);
    assert.equal(s.seen.length, 1);
  } finally { await s.close(); }
});

test("a timeout after sending is kept too: the retry re-sends the same payment without a ticket", async () => {
  const s = await local({ timeouts: { quoteMs: 2000, paidMs: 300 } });
  try {
    rail.mode = "hang"; const r1 = await scan(s.client);
    assert.equal(r1.structuredContent.message, MAY);
    rail.mode = "ok"; const r2 = await scan(s.client);
    assert.equal(r2.structuredContent.paid, true);
    assert.equal(s.seen.length, 1);
    assert.equal(rail.paidRequests()[1].headers["x-settle-ticket"], undefined);
  } finally { await s.close(); }
});

test("the agent may pass the ticket via genesis402_call: the kept payment is re-sent, nothing new is signed", async () => {
  const s = await local();
  try {
    rail.mode = "settlement_pending";
    const r1 = await scan(s.client);
    rail.mode = "ok";
    const r2 = await s.client.callTool({ name: "genesis402_call", arguments: { endpoint: "evm-multi-chain-scan", params: { address: ADDR }, settle_ticket: r1.structuredContent.recovery.ticket } });
    assert.notEqual(r2.isError, true, text(r2).slice(0, 300));
    assert.doesNotMatch(text(r2), /ticket_without_payment/);
    assert.equal(s.seen.length, 1);
    assert.equal(rail.paidRequests()[1].headers["x-settle-ticket"], SETTLE_TICKET);
  } finally { await s.close(); }
});

test("once the earlier attempt resolved as paid, the next call is a new purchase and signs normally", async () => {
  const s = await local();
  try {
    rail.mode = "settlement_pending"; await scan(s.client);
    rail.mode = "ok"; await scan(s.client);   // re-send settles
    const r3 = await scan(s.client);          // new purchase
    assert.notEqual(r3.structuredContent.reused_payment, true);
    assert.equal(s.seen.length, 2);
  } finally { await s.close(); }
});

test("a definite settlement_failed (no money moved) on the re-send resolves the attempt; the next call signs fresh", async () => {
  const s = await local();
  try {
    rail.mode = "settlement_pending"; await scan(s.client);
    rail.mode = "settlement_failed"; const r2 = await scan(s.client);
    assert.equal(r2.isError, true);
    assert.equal(s.seen.length, 1, "the re-send itself signed nothing");
    rail.mode = "ok"; await scan(s.client);
    assert.equal(s.seen.length, 2);
  } finally { await s.close(); }
});

test("different arguments are a different call: they sign their own payment", async () => {
  const s = await local();
  try {
    rail.mode = "settlement_pending"; await scan(s.client, ADDR);
    rail.mode = "ok"; await scan(s.client, OTHER);
    assert.equal(s.seen.length, 2);
  } finally { await s.close(); }
});

test("if the rail re-priced, the server refuses to sign again for that call (recovery error, nothing forwarded)", async () => {
  const s = await local();
  try {
    rail.mode = "settlement_pending"; await scan(s.client);
    rail.reset(); rail.amount = "6000";
    const r2 = await scan(s.client);
    assert.equal(r2.isError, true);
    assert.equal(r2.structuredContent.message, MAY);
    assert.equal(r2.structuredContent.paid, "unknown");
    assert.equal(rail.paidRequests().length, 0, "nothing re-sent against the new price and nothing new signed");
    assert.equal(s.seen.length, 1);
  } finally { await s.close(); }
});

test("after 30 minutes (window option for the test) the kept payment expires and the next call signs fresh", async () => {
  assert.equal(core.LOCAL_RECOVERY_WINDOW_MS, 30 * 60 * 1000);
  const s = await local({ localRecoveryWindowMs: 200 });
  try {
    rail.mode = "settlement_pending"; await scan(s.client);
    await new Promise((r) => setTimeout(r, 300));
    rail.mode = "ok"; const r2 = await scan(s.client);
    assert.notEqual(r2.structuredContent.reused_payment, true);
    assert.equal(s.seen.length, 2);
  } finally { await s.close(); }
});

test("the kept payment and ticket never reach any log", async () => {
  const s = await local();
  const cap = captureLogs();
  try {
    rail.mode = "settlement_pending"; await scan(s.client);
    rail.mode = "ok"; await scan(s.client);
  } finally { cap.restore(); await s.close(); }
  const logged = cap.text();
  for (const m of [SIG.slice(2, 40), SETTLE_TICKET]) assert.ok(!logged.includes(m));
  void decodeHeader;
});
