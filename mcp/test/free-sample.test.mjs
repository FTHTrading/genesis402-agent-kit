// 0.4.0 item 3: the rail's free first call. The rail (fth-x402-site verdict-p1, task-server.js deliverVerdictSample) answers a
// wallet's first verdict call with a receipt whose class is `sample` (_ops_ledger.cjs: "a free first call is never demand"):
// receipt.sample true, payment.rail "sample", amount_usd 0, tx_hash null. The authorization is read, never submitted.
// This server must label such an answer as a sample and never present it as a settled payment. Loopback fake rail only.
import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { wrapMCPClientWithPaymentFromConfig } from "@x402/mcp";
import { startFakeRail, stubScheme, validPayload, exactLanes, CREDIT_TOKEN, TX_PAID } from "./fake-rail.mjs";

const PAY_META = "x402/payment";
const RESP_META = "x402/payment-response";
const SUBJECT = { type: "address", value: "0x4ed4E862860beD51a9570b96d89aF5E1B0Efefed", chain: "base" };

let rail, core;
before(async () => { rail = await startFakeRail(); process.env.GENESIS402_ORIGIN = rail.origin; core = await import("../core.mjs"); });
after(async () => { await rail.close(); });
beforeEach(() => { rail.reset(); rail.verdictMode = "sample"; });

async function connect(opts = { payer: null, hosted: true }) {
  await core.loadCatalog(true);
  const server = await core.createServer(opts);
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await server.connect(st);
  const client = new Client({ name: "sample-test", version: "1" });
  await client.connect(ct); await client.listTools();
  return { client, server, close: async () => { await client.close(); await server.close(); } };
}
const verdictPayload = () => { const p = validPayload(rail.origin, exactLanes("20000")[0]); p.resource.url = rail.origin + "/v1/verdict"; return p; };
const verdict = (c, extra = {}) => c.callTool({ name: "genesis402_verdict", arguments: { subject: SUBJECT }, ...extra });

test("hosted: a sample answer is labelled SAMPLE, paid false, sample true, no settlement and no x402/payment-response", async () => {
  const s = await connect();
  try {
    const r = await verdict(s.client, { _meta: { [PAY_META]: verdictPayload() } });
    assert.notEqual(r.isError, true, JSON.stringify(r).slice(0, 400));
    const sc = r.structuredContent;
    assert.equal(sc.mode, "SAMPLE");
    assert.equal(sc.paid, false);
    assert.equal(sc.sample, true);
    assert.equal(sc.payment_status, "not_charged");
    assert.equal(sc.settlement, null);
    assert.equal(sc.charged_usd, 0);
    assert.match(sc.sample_note, /free first call/);
    assert.match(sc.sample_note, /not a sale/i);
    assert.equal(sc.result.receipt.sample, true, "the rail's own receipt is passed through");
    assert.equal(sc.result.verdict, "clear");
    assert.equal(r._meta?.[RESP_META], undefined, "no settlement is reported to an x402 client: nothing settled");
    assert.equal(rail.paidRequests().length, 1, "the signed authorization was presented to the rail once (it reads it, never submits it)");
  } finally { await s.close(); }
});

test("reference client @x402/mcp: a sample comes back as a plain result with no paymentResponse", async () => {
  const s = await connect();
  try {
    const x = wrapMCPClientWithPaymentFromConfig(s.client, { schemes: [{ network: "eip155:8453", client: stubScheme() }], spendControls: false });
    const r = await x.callTool("genesis402_verdict", { subject: SUBJECT });
    assert.notEqual(r.isError, true, JSON.stringify(r).slice(0, 300));
    // The reference client returns only content, isError, paymentResponse and paymentMade (no structuredContent).
    const sc = JSON.parse(r.content[0].text);
    assert.equal(sc.mode, "SAMPLE");
    assert.equal(sc.paid, false);
    assert.equal(r.paymentMade, true, "the client did present a signed authorization");
    assert.equal(r.paymentResponse, undefined, "but no settlement was reported, because none happened");
  } finally { await s.close(); }
});

test("local payer: a sample is labelled the same way, one signature, and nothing is kept for recovery", async () => {
  const seen = [];
  const payer = core.createPayer({ network: "eip155:8453", client: stubScheme(seen), maxUsd: 1 });
  const s = await connect({ payer, hosted: false });
  try {
    const r = await verdict(s.client);
    assert.notEqual(r.isError, true, JSON.stringify(r).slice(0, 300));
    assert.equal(r.structuredContent.mode, "SAMPLE");
    assert.equal(r.structuredContent.paid, false);
    assert.equal(r.structuredContent.sample, true);
    assert.equal(seen.length, 1);
    rail.verdictMode = "ok";
    const r2 = await verdict(s.client);
    assert.equal(r2.structuredContent.mode, "PAID", "the next call is an ordinary paid call");
    assert.equal(r2.structuredContent.reused_payment, undefined, "the sample left nothing to recover");
    assert.equal(seen.length, 2);
  } finally { await s.close(); }
});

test("a paid (non-sample) verdict is PAID with the settlement read from receipt.payment.tx_hash", async () => {
  rail.verdictMode = "ok";
  const s = await connect();
  try {
    const r = await verdict(s.client, { _meta: { [PAY_META]: verdictPayload() } });
    assert.notEqual(r.isError, true, JSON.stringify(r).slice(0, 400));
    const sc = r.structuredContent;
    assert.equal(sc.mode, "PAID");
    assert.equal(sc.paid, true);
    assert.equal(sc.sample, undefined);
    assert.equal(sc.settlement.transaction, TX_PAID);
    assert.equal(sc.settlement.network, "eip155:8453");
    assert.equal(r._meta[RESP_META].success, true);
  } finally { await s.close(); }
});

test("a credit-paid verdict is never a sample: PAID via credit, sample false", async () => {
  rail.verdictMode = "sample";
  rail.credits.set(CREDIT_TOKEN, { credit_id: "cr_000000000001", balance_micros: 5_000_000 });
  const s = await connect({ payer: null, hosted: false, creditToken: CREDIT_TOKEN });
  try {
    const r = await verdict(s.client);
    assert.notEqual(r.isError, true, JSON.stringify(r).slice(0, 400));
    assert.equal(r.structuredContent.mode, "PAID");
    assert.equal(r.structuredContent.paid_with, "credit");
    assert.equal(r.structuredContent.sample, undefined);
    assert.equal(r.structuredContent.result.receipt.sample, false);
  } finally { await s.close(); }
});

test("the verdict tool says 'first call free' only when the rail's discovery document flags the endpoint", async () => {
  rail.verdictInCatalog = true; rail.verdictFreeFirstCall = false;
  let s = await connect();
  try {
    const { tools } = await s.client.listTools();
    const t = tools.find((x) => x.name === "genesis402_verdict");
    assert.ok(t, "tool listed");
    assert.ok(!t.description.includes("first call free"), "no sample claim without the discovery flag");
  } finally { await s.close(); }
  rail.verdictFreeFirstCall = true;
  s = await connect();
  try {
    const { tools } = await s.client.listTools();
    const t = tools.find((x) => x.name === "genesis402_verdict");
    assert.ok(t.description.includes("first call free"), "ADR-0022 string 12, only when the rail offers it");
  } finally { await s.close(); }
});
