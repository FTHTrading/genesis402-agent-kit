// 0.4.0 item 1: card-credit payment path. A rail credit token (the rail's prepaid balance, bought by card or with one
// x402 payment) is configured once (GENESIS402_CREDIT_TOKEN, or createServer({ creditToken })) and sent on every paid
// call as the header the rail reads, `X-Genesis402-Credit` (fth-x402-site _ops_credits.cjs header comment and
// TOKEN_RE; task-server.js handleCredit). Loopback fake rail only: no live rail, no key, no payment.
import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { isPaymentRequired } from "@x402/core/schemas";
import { startFakeRail, stubScheme, captureLogs, validPayload, CREDIT_TOKEN, SIG } from "./fake-rail.mjs";

const ADDR = "0x0000000000000000000000000000000000000001";
const PAY_META = "x402/payment";
const RESP_META = "x402/payment-response";

let rail, core;
before(async () => { rail = await startFakeRail(); process.env.GENESIS402_ORIGIN = rail.origin; core = await import("../core.mjs"); });
after(async () => { await rail.close(); });
beforeEach(() => { rail.reset(); rail.credits.set(CREDIT_TOKEN, { credit_id: "cr_000000000001", balance_micros: 5_000_000 }); });

async function connect(opts) {
  const server = await core.createServer({ payer: null, hosted: false, creditToken: CREDIT_TOKEN, ...opts });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await server.connect(st);
  const client = new Client({ name: "credit-test", version: "1" });
  await client.connect(ct); await client.listTools();
  return { client, server, close: async () => { await client.close(); await server.close(); } };
}
const scan = (c, extra = {}) => c.callTool({ name: "genesis402_multi_chain_scan", arguments: { address: ADDR }, ...extra });
// A plain error result (fail) carries its JSON in content[0].text only; richer results carry structuredContent.
const body = (r) => r.structuredContent ?? JSON.parse(r.content[0].text);
const flat = (r) => JSON.stringify(r);
const withEnv = async (vars, fn) => {
  const saved = {};
  for (const k of ["GENESIS402_LIVE", "GENESIS402_CREDIT_TOKEN", "GENESIS402_MAX_USD"]) { saved[k] = process.env[k]; delete process.env[k]; }
  Object.assign(process.env, vars);
  try { return await fn(); } finally { for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } }
};

// ---------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------
test("creditFromEnv: null unless GENESIS402_LIVE=1 and a well-formed GENESIS402_CREDIT_TOKEN are both set", async () => {
  assert.equal(await withEnv({}, () => core.creditFromEnv()), null, "nothing set");
  assert.equal(await withEnv({ GENESIS402_CREDIT_TOKEN: CREDIT_TOKEN }, () => core.creditFromEnv()), null, "token without LIVE=1 stays quote-only");
  assert.equal(await withEnv({ GENESIS402_LIVE: "1" }, () => core.creditFromEnv()), null, "LIVE=1 without a token");
  const c = await withEnv({ GENESIS402_LIVE: "1", GENESIS402_CREDIT_TOKEN: CREDIT_TOKEN }, () => core.creditFromEnv());
  assert.equal(c.token, CREDIT_TOKEN);
  assert.equal(c.maxUsd, 0.25, "default cap, same as the local payer");
  const c2 = await withEnv({ GENESIS402_LIVE: "1", GENESIS402_CREDIT_TOKEN: CREDIT_TOKEN, GENESIS402_MAX_USD: "0.05" }, () => core.creditFromEnv());
  assert.equal(c2.maxUsd, 0.05);
});

test("creditFromEnv: a token that is not a g402c_ token is ignored with a warning that never shows the value", async () => {
  const logs = captureLogs();
  let c;
  try { c = await withEnv({ GENESIS402_LIVE: "1", GENESIS402_CREDIT_TOKEN: "sk_live_THIS_IS_NOT_A_CREDIT_TOKEN" }, () => core.creditFromEnv()); }
  finally { logs.restore(); }
  assert.equal(c, null);
  assert.match(logs.text(), /GENESIS402_CREDIT_TOKEN/);
  assert.ok(!logs.text().includes("THIS_IS_NOT_A_CREDIT_TOKEN"), "the value is never printed");
});

test("createServer({ creditToken }) refuses a malformed token without echoing it", async () => {
  await assert.rejects(core.createServer({ creditToken: "g402c_tooshort" }), (e) => /creditToken/.test(e.message) && !e.message.includes("tooshort"));
});

// ---------------------------------------------------------------------------
// The credit path
// ---------------------------------------------------------------------------
test("with a credit token: the quote is read first (free), then the call is sent once with X-Genesis402-Credit and nothing else", async () => {
  const s = await connect();
  try {
    const r = await scan(s.client);
    assert.notEqual(r.isError, true, flat(r).slice(0, 400));
    const sc = r.structuredContent;
    assert.equal(sc.mode, "PAID");
    assert.equal(sc.paid, true);
    assert.equal(sc.paid_with, "credit");
    assert.equal(sc.payment_status, "settled");
    assert.deepEqual(sc.price, { atomic: "5000", usd: 0.005, payTo: "0x00000000000000000000000000000000000000aa", network: "eip155:8453" }, "the quote the rail gave before the credit was drawn");
    assert.equal(sc.credits.credit_id, "cr_000000000001");
    assert.equal(sc.credits.balance_usd, "4.995000");
    assert.equal(sc.result.ok, true);
    const tasks = rail.taskRequests();
    assert.equal(tasks.length, 2, "one free probe, then one credit call");
    assert.ok(!tasks[0].headers["x-genesis402-credit"] && !tasks[0].headers["x-payment"], "the first request carries no credential: it is the price question");
    assert.equal(tasks[1].headers["x-genesis402-credit"], CREDIT_TOKEN, "exact header name and value the rail reads");
    assert.ok(!tasks[1].headers["x-payment"] && !tasks[1].headers["payment-signature"], "no x402 payment header on a credit call");
    assert.equal(rail.paidRequests().length, 0, "no x402 payment was forwarded");
  } finally { await s.close(); }
});

test("the credit token never appears in a result, in structuredContent, in _meta, or in any log", async () => {
  const logs = captureLogs();
  let r, r401;
  const s = await connect();
  try {
    r = await scan(s.client);
    rail.credits.clear();
    r401 = await scan(s.client);
  } finally { await s.close(); logs.restore(); }
  for (const x of [r, r401]) {
    assert.ok(!flat(x).includes(CREDIT_TOKEN), "token in a result");
    assert.ok(!flat(x).includes(CREDIT_TOKEN.slice(6, 30)), "token fragment in a result");
  }
  assert.ok(!logs.text().includes(CREDIT_TOKEN.slice(6, 30)), "token in a log line");
});

test("a rejected token (rail 401 credit_token_invalid) falls back to the x402 PaymentRequired quote-and-stop, with the rail's reason and top-up links", async () => {
  const s = await connect();
  try {
    rail.credits.clear();
    const r = await scan(s.client);
    assert.equal(r.isError, true);
    const sc = r.structuredContent;
    assert.ok(isPaymentRequired(sc), "still a spec PaymentRequired so an x402 client can pay instead");
    assert.equal(sc.paid, false);
    assert.match(sc.error, /credit_token_invalid/);
    assert.match(sc.error, /not recognised/);
    assert.ok(sc.credit && sc.credit.status === "rejected", "credit block says the token was rejected");
    assert.deepEqual(sc.credit.top_up, [rail.origin + "/credits/5", rail.origin + "/credits/25"], "top-up links come from the rail's own catalog (credits-N endpoints), link only");
    assert.ok(!/\$/.test(JSON.stringify(sc.credit)), "no price text of our own in the credit block");
    assert.equal(r.content[0].text, JSON.stringify(sc));
    assert.equal(rail.creditPaidRequests().length, 1, "the token was sent exactly once");
    assert.equal(rail.paidRequests().length, 0);
  } finally { await s.close(); }
});

test("an exhausted balance (rail 402 credits_insufficient) falls back to PaymentRequired with the balance the rail reported and the top-up links", async () => {
  const s = await connect();
  try {
    rail.credits.set(CREDIT_TOKEN, { credit_id: "cr_000000000001", balance_micros: 1000 });
    const r = await scan(s.client);
    assert.equal(r.isError, true);
    const sc = r.structuredContent;
    assert.ok(isPaymentRequired(sc));
    assert.match(sc.error, /credits_insufficient/);
    assert.equal(sc.credit.status, "insufficient");
    assert.equal(sc.credit.credit_id, "cr_000000000001");
    assert.equal(sc.credit.balance_usd, "0.001000", "balance as the rail reported it");
    assert.match(sc.credit.rail_message, /Nothing was run and nothing was debited/);
    assert.ok(sc.credit.top_up.every((u) => u.startsWith(rail.origin + "/credits/")));
    assert.equal(rail.credits.get(CREDIT_TOKEN).balance_micros, 1000, "nothing was debited");
  } finally { await s.close(); }
});

test("credits store unavailable (rail 503) falls back to PaymentRequired and says nothing was debited", async () => {
  const s = await connect();
  try {
    rail.creditsMode = "unavailable";
    const r = await scan(s.client);
    assert.equal(r.isError, true);
    assert.ok(isPaymentRequired(r.structuredContent));
    assert.match(r.structuredContent.error, /credits_temporarily_unavailable/);
    assert.equal(r.structuredContent.credit.status, "unavailable");
  } finally { await s.close(); }
});

test("a quote above the credit cap is refused before the token is sent", async () => {
  const s = await connect({ creditMaxUsd: 0.004 });
  try {
    const r = await scan(s.client);
    assert.equal(r.isError, true);
    assert.equal(body(r).error, "price_above_cap");
    assert.equal(body(r).paid, false);
    assert.equal(rail.creditPaidRequests().length, 0, "token never left");
  } finally { await s.close(); }
});

test("a caller's own _meta payment wins over the configured credit: the token is not sent", async () => {
  const s = await connect();
  try {
    const r = await scan(s.client, { _meta: { [PAY_META]: validPayload(rail.origin) } });
    assert.notEqual(r.isError, true, flat(r).slice(0, 300));
    assert.equal(r.structuredContent.paid, true);
    assert.equal(r.structuredContent.paid_with, undefined, "an x402 payment, not a credit");
    assert.equal(rail.paidRequests().length, 1);
    assert.equal(rail.creditPaidRequests().length, 0);
    assert.ok(r._meta && r._meta[RESP_META], "x402 settlement still comes back for an x402 payment");
  } finally { await s.close(); }
});

test("credit path with a local payer key configured too: the credit is used and the key signs nothing; a rejected credit stops with the quote, it does not fall through to the key", async () => {
  const seen = [];
  const payer = core.createPayer({ network: "eip155:8453", client: stubScheme(seen), maxUsd: 1 });
  const s = await connect({ payer });
  try {
    const r1 = await scan(s.client);
    assert.equal(r1.structuredContent.paid_with, "credit");
    assert.equal(seen.length, 0, "no signature while the credit pays");
    rail.credits.clear();
    const r2 = await scan(s.client);
    assert.equal(r2.isError, true);
    assert.ok(isPaymentRequired(r2.structuredContent), "quote-and-stop");
    assert.equal(r2.structuredContent.credit.status, "rejected");
    assert.equal(seen.length, 0, "the key did not sign after the credit was rejected");
    assert.equal(rail.paidRequests().length, 0);
  } finally { await s.close(); }
});

test("no answer after the credit call left: the result says the balance may have been drawn, presents no PaymentRequired, and points at /credits/balance", async () => {
  const s = await connect({ timeouts: { paidMs: 300 } });
  try {
    rail.mode = "hang";
    const r = await scan(s.client);
    assert.equal(r.isError, true);
    const sc = r.structuredContent;
    assert.equal(sc.error, "credit_call_unconfirmed");
    assert.equal(sc.paid, "unknown");
    assert.equal(sc.paid_with, "credit");
    assert.equal(sc.accepts, undefined, "no PaymentRequired: an auto-paying client must not pay again for a call that may have been drawn");
    assert.ok(sc.recovery && sc.recovery.balance_url === rail.origin + "/credits/balance");
    assert.match(sc.recovery.how_to_recover, /credits\/balance/);
    assert.match(sc.recovery.how_to_recover, /back on the balance/i, "the rail puts a failed draw back on the balance");
    assert.ok(!/refund/i.test(JSON.stringify(sc)), "ADR-0003: our own copy never says refund");
  } finally { await s.close(); }
});

test("task fails after the debit (rail 500, credits.refunded true): not paid, and the refund is reported", async () => {
  const s = await connect();
  try {
    rail.mode = "credit_task_failed";
    const r = await scan(s.client);
    assert.equal(r.isError, true);
    const sc = body(r);
    assert.equal(sc.paid, false);
    assert.equal(sc.paid_with, "credit");
    assert.equal(sc.error, "task_execution_failed");
    assert.equal(sc.credits.balance_restored, true, "the rail's refunded flag, reported without the word");
    assert.equal(sc.credits.balance_usd, "4.995000");
  } finally { await s.close(); }
});

test("invalid input is refused by the free /__validate before the token is sent", async () => {
  const s = await connect();
  try {
    const r = await s.client.callTool({ name: "genesis402_multi_chain_scan", arguments: { address: "0xnope" } });
    assert.equal(r.isError, true);
    assert.equal(rail.creditPaidRequests().length, 0);
  } finally { await s.close(); }
});

test("genesis402_catalog reports the payer mode as CREDIT", async () => {
  const s = await connect();
  try {
    const r = await s.client.callTool({ name: "genesis402_catalog", arguments: { filter: "scan" } });
    assert.match(r.structuredContent.payer_mode, /^CREDIT/);
    assert.ok(!flat(r).includes(CREDIT_TOKEN.slice(6, 30)));
  } finally { await s.close(); }
});

test("the x402 path is unchanged: without a credit token a hosted server still answers PaymentRequired and forwards a _meta payment", async () => {
  const server = await core.createServer({ payer: null, hosted: true });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await server.connect(st);
  const client = new Client({ name: "x402-unchanged", version: "1" });
  await client.connect(ct); await client.listTools();
  try {
    const q = await scan(client);
    assert.equal(q.isError, true);
    assert.ok(isPaymentRequired(q.structuredContent));
    assert.equal(q.structuredContent.credit, undefined, "no credit block when no credit is configured");
    const p = await scan(client, { _meta: { [PAY_META]: validPayload(rail.origin, undefined, { sig: SIG }) } });
    assert.equal(p.structuredContent.paid, true);
    assert.equal(rail.creditPaidRequests().length, 0);
  } finally { await client.close(); await server.close(); }
});
