// What the MCP server says after it has forwarded a caller's payment (review A I-1, I-2, M-1..M-4;
// review B I-2, I-3). Loopback fake rail only, its answers copied in shape from the real rail. No keys, no payments.
import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { isPaymentRequired } from "@x402/core/schemas";
import { wrapMCPClientWithPaymentFromConfig } from "@x402/mcp";
import {
  startFakeRail, startSink, exactLanes, validPayload, b64, stubScheme, captureLogs,
  SIG, NONCE, SETTLE_TICKET, OWED_TICKET, TX_EARLIER, TX_OWED, TX_PAID
} from "./fake-rail.mjs";

const PAY = "x402/payment";
const RESP = "x402/payment-response";
const TICKET = "genesis402/settle-ticket";
const MAY = "Your payment may already have been taken. Do not pay again.";
const ADDR = "0x0000000000000000000000000000000000000001";

let rail, sink, core;
before(async () => { rail = await startFakeRail(); sink = await startSink(); process.env.GENESIS402_ORIGIN = rail.origin; core = await import("../core.mjs"); });
after(async () => { await rail.close(); await sink.close(); });
beforeEach(() => { rail.reset(); sink.requests.length = 0; });

async function connect(opts = {}) {
  const server = await core.createServer({ payer: null, hosted: true, ...opts });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await server.connect(st);
  const client = new Client({ name: "recovery-test", version: "1" });
  await client.connect(ct);
  await client.listTools(); // the SDK client then validates structuredContent against outputSchema, isError included
  return { client, server, close: async () => { await client.close(); await server.close(); } };
}
const scan = (c, _meta, args = {}) => c.callTool({ name: "genesis402_multi_chain_scan", arguments: { address: ADDR, ...args }, ...(_meta ? { _meta } : {}) });
const pay = () => ({ [PAY]: validPayload(rail.origin) });
const text = (r) => r.content.map((c) => c.text || "").join("\n");

function assertMayHaveSettled(r, label) {
  assert.equal(r.isError, true, label);
  const sc = r.structuredContent;
  assert.ok(sc, `${label}: structuredContent present`);
  assert.equal(sc.paid, "unknown", `${label}: paid must not be false when the buyer may have paid`);
  assert.equal(sc.payment_status, "may_have_settled", label);
  assert.equal(sc.message, MAY, label);
  assert.ok(!isPaymentRequired(sc), `${label}: no PaymentRequired (an auto-paying client must not sign again)`);
  let parsed = null; try { parsed = JSON.parse(r.content[0].text); } catch {}
  assert.ok(!parsed || !isPaymentRequired(parsed), `${label}: content[0].text is not a PaymentRequired either`);
  assert.ok(!/"paid":\s*false/.test(text(r)), `${label}: text never says paid:false`);
  assert.ok(!/re-sent unchanged/.test(text(r)), `${label}: no unbacked "may be re-sent unchanged" promise`);
  assert.equal(r._meta?.[RESP], undefined, `${label}: no settlement response`);
  assert.equal(typeof sc.recovery?.how_to_recover, "string", `${label}: how_to_recover`);
  return sc;
}

// ---------------------------------------------------------------------------------------- buyer may have paid
for (const mode of ["settlement_pending", "settlement_unresolved", "ledger_unavailable", "already_delivered", "settlement_in_progress", "tx_hash_already_consumed", "owed", "settlement_ticket_required"]) {
  test(`rail '${mode}' after a forwarded payment: paid "unknown", "do not pay again", no PaymentRequired`, async () => {
    const s = await connect();
    try {
      rail.mode = mode;
      const r = await scan(s.client, pay());
      assertMayHaveSettled(r, mode);
      assert.equal(rail.paidRequests().length, 1, "forwarded once, never retried by the server");
    } finally { await s.close(); }
  });
}

test("settlement_pending: the rail's settle ticket is surfaced in structuredContent.recovery with how to recover", async () => {
  const s = await connect();
  try {
    rail.mode = "settlement_pending";
    const sc = assertMayHaveSettled(await scan(s.client, pay()), "pending");
    assert.equal(sc.recovery.ticket, SETTLE_TICKET);
    assert.equal(sc.recovery.ticket_header, "X-SETTLE-TICKET");
    assert.match(sc.recovery.how_to_recover, /genesis402\/settle-ticket/);
    assert.match(sc.recovery.how_to_recover, /same payment/i);
  } finally { await s.close(); }
});

test("owed (500): the owed ticket and tx hash are surfaced with X-OWED-TICKET recovery", async () => {
  const s = await connect();
  try {
    rail.mode = "owed";
    const sc = assertMayHaveSettled(await scan(s.client, pay()), "owed");
    assert.equal(sc.recovery.ticket, OWED_TICKET);
    assert.equal(sc.recovery.ticket_header, "X-OWED-TICKET");
    assert.equal(sc.recovery.tx_hash, TX_OWED);
  } finally { await s.close(); }
});

test("already_delivered: the earlier tx hash and prior receipt are surfaced", async () => {
  const s = await connect();
  try {
    rail.mode = "already_delivered";
    const sc = assertMayHaveSettled(await scan(s.client, pay()), "already_delivered");
    assert.equal(sc.recovery.tx_hash, TX_EARLIER);
    assert.equal(sc.recovery.prior_receipt, "g402-00000000000000a1");
  } finally { await s.close(); }
});

test("rail unreachable after the payment was sent (connection cut): may have settled, never 're-send unchanged'", async () => {
  const s = await connect();
  try {
    rail.mode = "drop";
    const r = await scan(s.client, pay());
    assertMayHaveSettled(r, "drop");
    assert.equal(rail.paidRequests().length, 1);
  } finally { await s.close(); }
});

test("the reference client does not sign a second payment when the buyer may already have paid", async () => {
  const server = await core.createServer({ payer: null, hosted: true });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await server.connect(st);
  const mcp = new Client({ name: "ref", version: "1" });
  await mcp.connect(ct); await mcp.listTools();
  const seen = [];
  const x = wrapMCPClientWithPaymentFromConfig(mcp, { schemes: [{ network: "eip155:8453", client: stubScheme(seen) }], spendControls: false });
  try {
    for (const mode of ["settlement_pending", "already_delivered", "owed", "authorization_already_used", "settlement_ticket_required"]) {
      rail.reset(); seen.length = 0; rail.mode = mode;
      const r = await x.callTool("genesis402_multi_chain_scan", { address: ADDR });
      assert.equal(r.isError, true, mode);
      assert.equal(seen.length, 1, `${mode}: signed exactly once`);
      assert.equal(rail.paidRequests().length, 1, `${mode}: forwarded exactly once`);
    }
  } finally { await mcp.close(); await server.close(); }
});

// ---------------------------------------------------------------------------------------- recovery tickets
test("a settle ticket in _meta['genesis402/settle-ticket'] is forwarded as X-SETTLE-TICKET with the same payment", async () => {
  const s = await connect();
  try {
    const p = pay();
    rail.mode = "settlement_pending";
    const first = await scan(s.client, p);
    const ticket = first.structuredContent.recovery.ticket;
    rail.mode = "ok";
    const again = await scan(s.client, { ...p, [TICKET]: ticket });
    assert.notEqual(again.isError, true, text(again).slice(0, 300));
    assert.equal(again.structuredContent.paid, true);
    const paid = rail.paidRequests();
    assert.equal(paid.length, 2);
    assert.equal(paid[0].headers["x-settle-ticket"], undefined, "no ticket on the first send");
    assert.equal(paid[1].headers["x-settle-ticket"], SETTLE_TICKET, "ticket on the re-send");
    assert.equal(paid[1].headers["x-owed-ticket"], undefined);
    for (const q of rail.requests.filter((q) => q !== paid[0] && q !== paid[1])) assert.equal(q.headers["x-settle-ticket"], undefined, `ticket only on the paid forward, not on ${q.path}`);
  } finally { await s.close(); }
});

test("an owed ticket is forwarded as X-OWED-TICKET; genesis402_call also takes it as the settle_ticket argument", async () => {
  const s = await connect();
  try {
    const r = await s.client.callTool({ name: "genesis402_call", arguments: { endpoint: "evm-multi-chain-scan", params: { address: ADDR }, settle_ticket: OWED_TICKET }, _meta: pay() });
    assert.notEqual(r.isError, true, text(r).slice(0, 300));
    const paid = rail.paidRequests();
    assert.equal(paid.length, 1);
    assert.equal(paid[0].headers["x-owed-ticket"], OWED_TICKET);
    assert.equal(paid[0].headers["x-settle-ticket"], undefined);
  } finally { await s.close(); }
});

test("a settle ticket goes only to the configured rail origin: a redirect on the re-send reaches nobody", async () => {
  const s = await connect();
  try {
    rail.mode = "redirect"; rail.redirectTo = sink.url;
    const r = await scan(s.client, { ...pay(), [TICKET]: SETTLE_TICKET });
    assert.equal(r.isError, true);
    assert.equal(sink.requests.length, 0, "redirect target got nothing");
    assert.equal(rail.paidRequests()[0].headers["x-settle-ticket"], SETTLE_TICKET);
  } finally { await s.close(); }
});

for (const [label, bad] of [["not hex", "zz" + "0".repeat(30)], ["too short", "abc"], ["CR/LF injection", SETTLE_TICKET + "\r\nX-Evil: 1"], ["a number", 12345], ["an object", { t: 1 }]]) {
  test(`a malformed recovery ticket (${label}) is refused, not forwarded and not echoed`, async () => {
    const s = await connect();
    try {
      const r = await scan(s.client, { ...pay(), [TICKET]: bad });
      assert.equal(r.isError, true);
      assert.match(text(r), /invalid_recovery_ticket/);
      assert.equal(rail.paidRequests().length, 0, "nothing forwarded");
      if (typeof bad === "string" && bad.length > 8) assert.ok(!text(r).includes(bad), "ticket not echoed");
    } finally { await s.close(); }
  });
}

test("a recovery ticket without the payment it belongs to is refused and nothing is forwarded", async () => {
  const s = await connect();
  try {
    const r = await scan(s.client, { [TICKET]: SETTLE_TICKET });
    assert.equal(r.isError, true);
    assert.match(text(r), /ticket_without_payment/);
    assert.equal(rail.taskRequests().length, 0);
  } finally { await s.close(); }
});

// ---------------------------------------------------------------------------------------- 402 after payment (B I-3)
test("settlement_failed (no funds moved): spec PaymentRequired re-quote with exact v2 lanes and the rail's reason", async () => {
  const s = await connect();
  try {
    rail.mode = "settlement_failed";
    const r = await scan(s.client, pay());
    assert.equal(r.isError, true);
    assert.ok(isPaymentRequired(r.structuredContent));
    assert.match(r.structuredContent.error, /settlement_failed/);
    assert.deepEqual(r.structuredContent.accepts, exactLanes());
    assert.equal(r.structuredContent.paid, false);
    assert.equal(r._meta?.[RESP], undefined);
  } finally { await s.close(); }
});

// Re-review (ADR-0003 governs): the rail's not_ours state means the authorization was spent on-chain, so this is
// "may already have been taken", never paid:false (ADR-0001 Amendment 2).
test("authorization_already_used: 'may already have been taken', no PaymentRequired, never paid:false", async () => {
  const s = await connect();
  try {
    rail.mode = "authorization_already_used";
    const r = await scan(s.client, pay());
    assert.equal(r.isError, true);
    assert.ok(!r.structuredContent || !isPaymentRequired(r.structuredContent));
    let parsed = null; try { parsed = JSON.parse(r.content[0].text); } catch {}
    assert.ok(!parsed || !isPaymentRequired(parsed));
    assert.match(text(r), /authorization_already_used/);
    assert.equal(r._meta?.[RESP], undefined);
    assertMayHaveSettled(r, "authorization_already_used");
  } finally { await s.close(); }
});

// ---------------------------------------------------------------------------------------- 2xx edge cases (A M-1, M-2)
test("a 200 whose PAYMENT-RESPONSE says success:false is not reported as paid", async () => {
  const s = await connect();
  try {
    rail.mode = "settle_false";
    const r = await scan(s.client, pay());
    assert.equal(r.isError, true);
    assert.notEqual(r.structuredContent?.paid, true);
    assert.ok(!/"mode":\s*"PAID"/.test(text(r)));
    assert.notEqual(r._meta?.[RESP]?.success, true);
  } finally { await s.close(); }
});

test("a 2xx without a receipt or settlement header is paid 'unknown', not true", async () => {
  const s = await connect();
  try {
    rail.mode = "no_receipt";
    const r = await scan(s.client, pay());
    assert.equal(r.structuredContent.paid, "unknown");
    assert.notEqual(r.structuredContent.mode, "PAID");
    assert.equal(r._meta?.[RESP], undefined);
    assert.deepEqual(r.structuredContent.result, { ok: true, data: 1 }, "the delivered result is still returned");
  } finally { await s.close(); }
});

// ---------------------------------------------------------------------------------------- rail body never sets our fields (A M-3)
test("a rail body claiming paid:true never overrides our paid field (409 and 400)", async () => {
  const s = await connect();
  try {
    rail.mode = "body_claims_paid_409";
    const a = await scan(s.client, pay());
    assert.notEqual(JSON.parse(a.content[0].text).paid, true);
    assert.notEqual(JSON.parse(a.content[0].text).mode, "PAID");
    rail.reset(); rail.mode = "body_claims_paid_400";
    const b = await scan(s.client, pay());
    assert.equal(b.isError, true);
    assert.equal(JSON.parse(b.content[0].text).paid, false);
    assert.notEqual(JSON.parse(b.content[0].text).mode, "PAID");
  } finally { await s.close(); }
});

// ---------------------------------------------------------------------------------------- legacy payment_signature (A M-4)
test("a payment_signature with CR/LF is refused before sending and never echoed back", async () => {
  const s = await connect();
  const cap = captureLogs();
  const secret = "SECRETSIG" + "ab".repeat(20);
  let r;
  try { r = await scan(s.client, null, { payment_signature: "eyJ4\r\n" + secret }); }
  finally { cap.restore(); await s.close(); }
  assert.equal(r.isError, true);
  assert.match(text(r), /invalid_payment_signature/);
  assert.ok(!JSON.stringify(r).includes(secret), "signature value never echoed");
  assert.ok(!cap.text().includes(secret), "never logged");
  assert.equal(rail.paidRequests().length, 0, "rail never reached");
});

test("legacy payment_signature: a buyer-may-have-paid answer is mapped the same way", async () => {
  const s = await connect();
  try {
    rail.mode = "settlement_pending";
    const r = await scan(s.client, null, { payment_signature: b64(validPayload(rail.origin)) });
    const sc = assertMayHaveSettled(r, "legacy pending");
    assert.equal(sc.recovery.ticket, SETTLE_TICKET);
  } finally { await s.close(); }
});

// ---------------------------------------------------------------------------------------- single forward per payment (A I-1)
test("concurrent calls carrying the SAME _meta payment are forwarded once; duplicates get 'payment already in progress'", async () => {
  const s = await connect();
  try {
    rail.paidDelayMs = 150;
    const p = pay();
    const rs = await Promise.all(Array.from({ length: 5 }, () => scan(s.client, p)));
    assert.equal(rail.paidRequests().length, 1, "one forward for one signed authorization");
    const paid = rs.filter((r) => r.structuredContent?.paid === true);
    const dup = rs.filter((r) => r.structuredContent?.payment_status === "in_progress");
    assert.equal(paid.length, 1);
    assert.equal(dup.length, 4);
    for (const r of dup) {
      assert.equal(r.isError, true);
      assert.equal(r.structuredContent.error, "payment_in_progress");
      assert.equal(r.structuredContent.paid, "unknown");
      assert.ok(!isPaymentRequired(r.structuredContent));
    }
  } finally { await s.close(); }
});

test("concurrent calls carrying the SAME payment_signature are forwarded once", async () => {
  const s = await connect();
  try {
    rail.paidDelayMs = 150;
    const sig = b64(validPayload(rail.origin));
    await Promise.all(Array.from({ length: 4 }, () => scan(s.client, null, { payment_signature: sig })));
    assert.equal(rail.paidRequests().length, 1);
  } finally { await s.close(); }
});

test("a sequential re-send after the first answer is forwarded again (the rail decides; recovery needs it)", async () => {
  const s = await connect();
  try {
    const p = pay();
    await scan(s.client, p);
    await scan(s.client, p);
    assert.equal(rail.paidRequests().length, 2);
  } finally { await s.close(); }
});

// ---------------------------------------------------------------------------------------- timeouts (A I-1)
test("rail fetch timeouts: 20 s for quotes, 60 s for paid forwards", () => {
  assert.deepEqual(core.RAIL_TIMEOUTS, { quoteMs: 20000, paidMs: 60000 });
});

test("a paid forward that times out is 'may have settled', not 'not paid'", async () => {
  const s = await connect({ timeouts: { quoteMs: 2000, paidMs: 300 } });
  try {
    rail.mode = "hang";
    const t0 = Date.now();
    const r = await scan(s.client, pay());
    assert.ok(Date.now() - t0 < 5000, "answered within the paid timeout");
    assert.equal(r.structuredContent.error, "rail_unreachable");
    assertMayHaveSettled(r, "timeout");
  } finally { await s.close(); }
});

test("a quote (unpaid probe) that times out is a plain error and nothing is forwarded", async () => {
  const s = await connect({ timeouts: { quoteMs: 300, paidMs: 2000 } });
  try {
    rail.mode = "hang_probe";
    const t0 = Date.now();
    const r = await scan(s.client, pay());
    assert.ok(Date.now() - t0 < 5000);
    assert.equal(r.isError, true);
    assert.match(text(r), /rail_unreachable/);
    assert.equal(rail.paidRequests().length, 0, "the payment was never sent");
    assert.ok(!/may already have been taken/.test(text(r)), "nothing was sent, so no 'may have been taken'");
  } finally { await s.close(); }
});

// ---------------------------------------------------------------------------------------- local payer
test("local payer: a signed retry that gets no answer is 'may have settled', never payment_not_made", async () => {
  const payer = core.createPayer({ network: "eip155:8453", client: stubScheme(), maxUsd: 1 });
  const s = await connect({ payer, hosted: false, timeouts: { quoteMs: 2000, paidMs: 400 } });
  try {
    rail.mode = "hang";
    const r = await scan(s.client);
    assertMayHaveSettled(r, "local payer timeout");
    assert.equal(rail.paidRequests().length, 1);
  } finally { await s.close(); }
});

test("local payer: price_above_cap names GENESIS402_MAX_USD and says examiner-dossier needs 0.75", async () => {
  const payer = core.createPayer({ network: "eip155:8453", client: stubScheme(), maxUsd: 0.001 });
  const s = await connect({ payer, hosted: false });
  try {
    const r = await scan(s.client);
    assert.equal(r.isError, true);
    assert.match(text(r), /price_above_cap/);
    assert.match(text(r), /GENESIS402_MAX_USD/);
    assert.match(text(r), /examiner-dossier/);
    assert.match(text(r), /GENESIS402_MAX_USD=0\.75/);
    assert.equal(rail.paidRequests().length, 0);
  } finally { await s.close(); }
});

// ---------------------------------------------------------------------------------------- logs
test("payloads, signatures and recovery tickets never reach any log on the recovery paths", async () => {
  const s = await connect();
  const cap = captureLogs();
  try {
    for (const mode of ["settlement_pending", "owed", "already_delivered", "settlement_failed", "drop"]) { rail.mode = mode; await scan(s.client, pay()); }
    rail.mode = "ok"; await scan(s.client, { ...pay(), [TICKET]: SETTLE_TICKET });
  } finally { cap.restore(); await s.close(); }
  const logged = cap.text();
  for (const marker of [SIG.slice(2, 40), NONCE.slice(2, 40), SETTLE_TICKET, OWED_TICKET, b64(validPayload(rail.origin)).slice(0, 40)]) assert.ok(!logged.includes(marker), "logged: " + marker.slice(0, 12));
});

test("core.mjs no longer promises that a payment 'may be re-sent unchanged'", () => {
  assert.ok(!readFileSync(new URL("../core.mjs", import.meta.url), "utf8").includes("re-sent unchanged"));
});

test("a normal paid call still settles with x402/payment-response", async () => {
  const s = await connect();
  try {
    const r = await scan(s.client, pay());
    assert.notEqual(r.isError, true);
    assert.equal(r.structuredContent.paid, true);
    assert.equal(r.structuredContent.payment_status, "settled");
    assert.equal(r._meta?.[RESP]?.transaction, TX_PAID);
  } finally { await s.close(); }
});
