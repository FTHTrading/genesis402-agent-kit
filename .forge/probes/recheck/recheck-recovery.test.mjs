// RE-REVIEW (FORGE Phase 4, sec=HIGH) of task 30 fixes c01ce6a..36cb172. UNCOMMITTED reviewer probes.
// Loopback fake rail only; extra post-payment answers below are copied from the real rail source
// (C:\Users\Kevan\.g402-wt\release-1006b\packages\fth-x402-site\task-server.js, line numbers cited per case).
// A test whose name starts with "FINDING" asserts the CURRENT (defective) behaviour, so passing = reproduced.
import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { isPaymentRequired } from "@x402/core/schemas";
import { wrapMCPClientWithPaymentFromConfig } from "@x402/mcp";
import { startFakeRail, startSink, validPayload, exactLanes, b64, decodeHeader, stubScheme, captureLogs, SIG, NONCE, SETTLE_TICKET, OWED_TICKET, TX_PAID } from "./fake-rail.mjs";

const PAY = "x402/payment";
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
  const client = new Client({ name: "recheck", version: "1" });
  await client.connect(ct); await client.listTools();
  return { client, server, close: async () => { await client.close(); await server.close(); } };
}
const scan = (c, _meta, args = {}) => c.callTool({ name: "genesis402_multi_chain_scan", arguments: { address: ADDR, ...args }, ...(_meta ? { _meta } : {}) });
const pay = (o = {}) => ({ [PAY]: validPayload(rail.origin, exactLanes()[0], o) });
const text = (r) => r.content.map((c) => c.text || "").join("\n");
const says = (r) => text(r).includes(MAY);
// Answer the paid request with a fixed real-rail body.
const answer = (status, body, headers = {}) => { rail.onPaid = async (req, res, json) => { json(status, body, headers); return true; }; };

// ------------------------------------------------------------------ real-rail answers the fixture does not carry
// Each: [label, status, body, expect]  expect = "may" (buyer may have paid) | "not" (rail says nothing moved / refused before settlement)
const REAL = [
  // task-server.js:1018 pre-settlement ledger_unavailable: the rail says "Nothing was charged".
  ["ledger_unavailable PRE-settlement (charged:false, no tx_hash) :1018", 503, { error: "ledger_unavailable", charged: false, message: "Our payment ledger is unavailable, so we cannot record your purchase. Nothing was charged. Retry later." }, "not"],
  ["signature_check_unavailable :1079", 503, { error: "signature_check_unavailable", lane: "base:usdc", reason: "rpc", message: "We could not check your wallet signature right now. Nothing was sent and you were not charged. Retry the same request shortly." }, "not"],
  ["lane_unavailable :1022", 503, { error: "lane_unavailable", lane: "polygon:usdc", reason: "cdp_down", message: "That lane is not currently payable. Nothing was charged." }, "not"],
  ["registry_unreachable :942", 503, { error: "registry_unreachable", charged: false, message: "The GLEIF registry is not answering right now, so this paid call was refused before settlement: you were not charged. Retry shortly." }, "not"],
  ["credits_temporarily_unavailable :948", 503, { error: "credits_temporarily_unavailable", message: "Credit packs are temporarily unavailable. Your payment was refused before settlement: you were not charged." }, "not"],
  ["rate_limited 429 (task-server.js:1417)", 429, { error: "rate_limited", retry_after_s: 5, charged: false, message: "Too many paid requests from this address. Nothing was charged. Retry after the time given." }, "not"],
  ["invalid_input 400 :986", 400, { error: "invalid_input", message: "bad - refused before your payment was verified or settled. Nothing was charged." }, "not"],
  ["lane_not_offered_for_task 400 :1007", 400, { error: "lane_not_offered_for_task", lane: "polygon:usdc", message: "Nothing was claimed or charged." }, "not"],
  ["unknown_network 400 :1003", 400, { error: "unknown_network", message: "X-PAYMENT names a network this rail does not run." }, "not"],
  ["x_payment_undecodable 400 :998", 400, { error: "x_payment_undecodable", message: "X-PAYMENT must be JSON or base64-encoded JSON" }, "not"],
  // task-server.js:1225-1233 delivery failed, payment NOT recorded as owed (proof reclaimed by another request, or redelivery), status 500.
  ["delivery failed, proof released, 500 :1225", 500, { error: "task_execution_failed", payment: { rail: "base:usdc", tx_hash: TX_PAID, status: "proof released — re-present it to retry at no additional cost" }, message: "Your payment verified but the task did not complete. Your payment proof has been released so you can retry without paying again." }, "may"],
  // the same with e.supported set -> status 400 (task-server.js:1225 `e.supported ? 400 : 500`).
  ["delivery failed, proof released, 400 (e.supported) :1225", 400, { error: "unsupported market", supported: ["a", "b"], payment: { rail: "base:usdc", tx_hash: TX_PAID, status: "proof released — re-present it to retry at no additional cost" }, message: "Your payment verified but the task did not complete. Your payment proof has been released so you can retry without paying again." }, "may"],
  // owed with e.supported -> 400 + owed ticket.
  ["delivery failed, owed, 400 (e.supported) :1225", 400, { error: "unsupported market", supported: ["a"], payment: { rail: "base:usdc", tx_hash: TX_PAID, status: "owed", owed_ticket: OWED_TICKET, redeem: "..." }, message: "Your payment settled but the task did not complete, so we owe you this result." }, "may"],
  // tx_hash_invalid: returned AFTER settleExact succeeded (task-server.js:1145): money moved.
  ["tx_hash_invalid 400 after settlement :1145", 400, { error: "tx_hash_invalid", rail: "base:usdc", message: "The payment proof hash contains characters that cannot belong to a transaction hash. Nothing was run." }, "may"],
  // Cloudflare in front of the rail: origin timeout / bad gateway, HTML body.
  ["Cloudflare 524 HTML", 524, "<html>timeout</html>", "may"],
  ["Cloudflare 502 HTML", 502, "<html>bad gateway</html>", "may"]
];

for (const [label, status, body, expect] of REAL) {
  test(`real-rail answer after a forwarded payment: ${label} -> expected ${expect === "may" ? "'may have been taken'" : "plain refusal, no 'may'"}`, async (t) => {
    const s = await connect();
    try {
      if (typeof body === "string") rail.onPaid = async (req, res) => { res.writeHead(status, { "content-type": "text/html" }); res.end(body); return true; };
      else answer(status, body);
      const r = await scan(s.client, pay());
      assert.equal(rail.paidRequests().length, 1);
      assert.equal(r.isError, true, label);
      assert.ok(!isPaymentRequired(r.structuredContent || {}), "no PaymentRequired");
      const sc = r.structuredContent || JSON.parse(r.content[0].text);
      const got = says(r) ? "may" : "not";
      t.diagnostic(`${label}: mcp says ${got}; paid=${JSON.stringify(sc.paid)} error=${sc.error}`);
      if (expect === "may" && got !== "may") assert.fail(`FINDING (may have paid but told paid=${JSON.stringify(sc.paid)}): ${label}`);
      if (expect === "not" && got === "may") assert.fail(`FINDING (rail said nothing was charged, MCP says 'may already have been taken'): ${label}`);
    } finally { await s.close(); }
  });
}

// ------------------------------------------------------------------ redirect after the payment left
test("FINDING: a 3xx answer to a forwarded PAID request is reported paid:false although the rail received the payment", async () => {
  const s = await connect();
  try {
    rail.mode = "redirect"; rail.redirectTo = sink.url;
    const r = await scan(s.client, pay());
    assert.equal(rail.paidRequests().length, 1, "the payment reached the rail");
    assert.equal(sink.requests.length, 0, "and nothing reached the redirect target");
    assert.equal(r.structuredContent, undefined);
    const j = JSON.parse(r.content[0].text);
    assert.equal(j.error, "rail_redirect_refused");
    assert.equal(j.paid, false, "reproduced: paid:false after the payment was delivered to the rail");
    assert.ok(!says(r));
  } finally { await s.close(); }
});

// ------------------------------------------------------------------ the ticket cannot move the request or swap the payment
test("ticket: header-injection and origin tricks are refused; the ticket only ever reaches the rail origin, only on the paid request", async () => {
  const s = await connect();
  try {
    const tricks = [SETTLE_TICKET + "\nHost: evil", SETTLE_TICKET + " ", " " + SETTLE_TICKET, SETTLE_TICKET + "\u0000", "g402o_" + "A".repeat(43) + "\r\nX-Forwarded-Host: evil", "g402o_" + "A".repeat(42), "http://evil/" + SETTLE_TICKET, SETTLE_TICKET.toUpperCase() + "0"];
    for (const t of tricks) {
      const r = await scan(s.client, { ...pay(), [TICKET]: t });
      assert.match(text(r), /invalid_recovery_ticket/, JSON.stringify(t));
      assert.ok(!text(r).includes(t.trim()), "not echoed");
    }
    assert.equal(rail.paidRequests().length, 0, "nothing forwarded for any malformed ticket");
    // a valid ticket via genesis402_call AND _meta, different values -> refused (conflict)
    const c = await s.client.callTool({ name: "genesis402_call", arguments: { endpoint: "evm-multi-chain-scan", params: { address: ADDR }, settle_ticket: SETTLE_TICKET }, _meta: { ...pay(), [TICKET]: "f".repeat(32) } });
    assert.match(text(c), /invalid_recovery_ticket/);
    assert.equal(rail.paidRequests().length, 0);
    // a valid ticket: header only on the paid forward to the rail origin; upper-case normalised
    const ok = await scan(s.client, { ...pay(), [TICKET]: SETTLE_TICKET.toUpperCase() });
    assert.notEqual(ok.isError, true);
    const sent = rail.requests.filter((q) => q.headers["x-settle-ticket"]);
    assert.equal(sent.length, 1);
    assert.equal(sent[0].headers["x-settle-ticket"], SETTLE_TICKET);
    assert.ok(sent[0].headers["payment-signature"], "ticket travels only with the payment");
    assert.equal(sink.requests.length, 0);
  } finally { await s.close(); }
});

test("ticket: the server forwards exactly the caller's payment (no substitution); binding ticket<->payment is left to the rail", async () => {
  const s = await connect();
  try {
    const a = validPayload(rail.origin);
    const b = validPayload(rail.origin, exactLanes()[0], { sig: "0x" + "ab".repeat(65) });
    await scan(s.client, { [PAY]: a, [TICKET]: SETTLE_TICKET });
    await scan(s.client, { [PAY]: b, [TICKET]: SETTLE_TICKET });
    const paid = rail.paidRequests();
    assert.equal(paid.length, 2);
    assert.deepEqual(decodeHeader(paid[0].headers["payment-signature"]), a);
    assert.deepEqual(decodeHeader(paid[1].headers["payment-signature"]), b, "a different payment with the same ticket is forwarded as given; the rail's ticket check (callId bound to the first submitter) decides");
  } finally { await s.close(); }
});

test("ticket and payload never reach any log, including invalid-ticket, conflict and recovery paths", async () => {
  const s = await connect();
  const cap = captureLogs();
  try {
    for (const mode of ["settlement_pending", "settlement_unresolved", "owed", "settlement_ticket_required", "drop", "error500"]) { rail.reset(); rail.mode = mode; await scan(s.client, pay()); }
    rail.reset();
    await scan(s.client, { ...pay(), [TICKET]: SETTLE_TICKET });
    await scan(s.client, { ...pay(), [TICKET]: OWED_TICKET });
    await scan(s.client, { ...pay(), [TICKET]: SETTLE_TICKET + "\r\nX: 1" });
    await scan(s.client, { [TICKET]: OWED_TICKET });
    await s.client.callTool({ name: "genesis402_call", arguments: { endpoint: "evm-multi-chain-scan", params: { address: ADDR }, settle_ticket: OWED_TICKET, payment_signature: b64(validPayload(rail.origin)) } });
  } finally { cap.restore(); await s.close(); }
  const logged = cap.text();
  for (const m of [SETTLE_TICKET, OWED_TICKET, SIG.slice(2, 40), NONCE.slice(2, 40)]) assert.ok(!logged.includes(m), "logged " + m.slice(0, 10));
});

// ------------------------------------------------------------------ signature counting with the reference client
const AMBIGUOUS = ["settlement_pending", "settlement_unresolved", "ledger_unavailable", "already_delivered", "settlement_in_progress", "tx_hash_already_consumed", "owed", "settlement_ticket_required", "drop", "error500", "no_receipt", "settle_false"];
for (const aggressive of [false, true]) {
  test(`reference @x402/mcp client (${aggressive ? "with an onPaymentResponse hook that ALWAYS reports recovered" : "default config"}) signs exactly once on every ambiguous rail answer`, async (t) => {
    const server = await core.createServer({ payer: null, hosted: true, timeouts: { quoteMs: 2000, paidMs: 500 } });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await server.connect(st);
    const mcp = new Client({ name: "ref", version: "1" });
    await mcp.connect(ct); await mcp.listTools();
    const seen = [];
    const x = wrapMCPClientWithPaymentFromConfig(mcp, { schemes: [{ network: "eip155:8453", client: stubScheme(seen) }], spendControls: false });
    if (aggressive) x.paymentClient.onPaymentResponse(async () => ({ recovered: true }));
    const counts = {};
    try {
      for (const mode of [...AMBIGUOUS, "hang"]) {
        rail.reset(); seen.length = 0; rail.mode = mode;
        await x.callTool("genesis402_multi_chain_scan", { address: ADDR });
        counts[mode] = seen.length;
        assert.equal(rail.paidRequests().length, 1, `${mode}: one forward`);
      }
      // the extra real-rail shapes, via onPaid
      for (const [label, status, body] of REAL.filter((x) => typeof x[2] === "object")) {
        rail.reset(); seen.length = 0; answer(status, body);
        await x.callTool("genesis402_multi_chain_scan", { address: ADDR });
        counts[label] = seen.length;
      }
      // settlement_failed: the rail says no funds moved; a re-quote is a PaymentRequired
      rail.reset(); seen.length = 0; rail.mode = "settlement_failed";
      await x.callTool("genesis402_multi_chain_scan", { address: ADDR });
      counts.settlement_failed = seen.length;
    } finally { await mcp.close(); await server.close(); }
    t.diagnostic(JSON.stringify(counts));
    for (const [k, n] of Object.entries(counts)) if (k !== "settlement_failed") assert.equal(n, 1, `${k}: signed ${n} times`);
    assert.equal(counts.settlement_failed, aggressive ? 2 : 1, "settlement_failed: a second signature only with a recovery hook, and only where the rail says no funds moved");
  });
}

test("FINDING: an LLM-driven retry after 'may have been taken' (plain callTool again) makes the reference client sign a NEW payment", async () => {
  const server = await core.createServer({ payer: null, hosted: true });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await server.connect(st);
  const mcp = new Client({ name: "ref", version: "1" });
  await mcp.connect(ct); await mcp.listTools();
  const seen = [];
  const x = wrapMCPClientWithPaymentFromConfig(mcp, { schemes: [{ network: "eip155:8453", client: stubScheme(seen) }], spendControls: false });
  try {
    rail.mode = "settlement_pending";
    const r1 = await x.callTool("genesis402_multi_chain_scan", { address: ADDR });
    assert.ok(r1.content[0].text.includes(MAY));
    await x.callTool("genesis402_multi_chain_scan", { address: ADDR });
    assert.equal(seen.length, 2, "two signatures: nothing in the server prevents a fresh quote right after a may-have-settled answer");
    assert.equal(rail.paidRequests().length, 2);
  } finally { await mcp.close(); await server.close(); }
});

// ------------------------------------------------------------------ recovery reachability
test("FINDING: the reference client cannot add the ticket on a NAMED tool (callToolWithPayment overwrites _meta; named tools take no settle_ticket arg)", async () => {
  const server = await core.createServer({ payer: null, hosted: true });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await server.connect(st);
  const mcp = new Client({ name: "ref", version: "1" });
  await mcp.connect(ct); await mcp.listTools();
  const seen = []; const sent = [];
  const x = wrapMCPClientWithPaymentFromConfig(mcp, { schemes: [{ network: "eip155:8453", client: stubScheme(seen) }], spendControls: false });
  x.onAfterPayment(async (ctx) => { sent.push(ctx.paymentPayload); });
  try {
    rail.mode = "settlement_pending";
    const r1 = await x.callTool("genesis402_multi_chain_scan", { address: ADDR });
    const ticket = JSON.parse(r1.content[0].text).recovery.ticket;
    assert.equal(ticket, SETTLE_TICKET);
    rail.mode = "ok";
    // Best a reference-client user can do on the named tool: same payload, ticket as an extra argument.
    const r2 = await x.callToolWithPayment("genesis402_multi_chain_scan", { address: ADDR, settle_ticket: ticket }, sent[0]);
    const last = rail.paidRequests().at(-1);
    assert.equal(last.headers["x-settle-ticket"], undefined, "reproduced: the ticket never reaches the rail on a named tool");
    void r2;
    // Workaround that does work: genesis402_call with settle_ticket and the same payload.
    await x.callToolWithPayment("genesis402_call", { endpoint: "evm-multi-chain-scan", params: { address: ADDR }, settle_ticket: ticket }, sent[0]);
    assert.equal(rail.paidRequests().at(-1).headers["x-settle-ticket"], SETTLE_TICKET, "genesis402_call carries it");
    assert.equal(seen.length, 1, "no new signature in either attempt");
  } finally { await mcp.close(); await server.close(); }
});

test("FINDING: a recovery re-send after the rail re-priced gets a PaymentRequired ('nothing was charged') instead of reaching the rail", async () => {
  const s = await connect({ quoteCacheMs: 0 });
  try {
    const p = pay();
    rail.mode = "settlement_pending";
    const first = await scan(s.client, p);
    const ticket = first.structuredContent.recovery.ticket;
    rail.reset(); rail.amount = "6000"; // price changed before the buyer came back with the ticket
    const again = await scan(s.client, { ...p, [TICKET]: ticket });
    assert.equal(rail.paidRequests().length, 0, "reproduced: the recovery never reaches the rail");
    assert.ok(isPaymentRequired(again.structuredContent), "reproduced: answered with a PaymentRequired, which invites a second payment");
    assert.match(again.structuredContent.error, /nothing was charged/);
  } finally { await s.close(); }
});

// ------------------------------------------------------------------ local payer (GENESIS402_LIVE=1 behaviour)
test("FINDING: local payer has no recovery path, and a retry after 'may have been taken' signs and forwards a SECOND payment", async () => {
  const seen = [];
  const payer = core.createPayer({ network: "eip155:8453", client: stubScheme(seen), maxUsd: 1 });
  const s = await connect({ payer, hosted: false });
  try {
    rail.mode = "settlement_pending";
    const r1 = await scan(s.client);
    assert.equal(r1.structuredContent.message, MAY);
    assert.match(r1.structuredContent.recovery.how_to_recover, /SAME payment/);
    // the agent tries to follow how_to_recover: it does not hold the payment the local server signed
    const r2 = await s.client.callTool({ name: "genesis402_call", arguments: { endpoint: "evm-multi-chain-scan", params: { address: ADDR }, settle_ticket: r1.structuredContent.recovery.ticket } });
    assert.match(text(r2), /ticket_without_payment/, "recovery refused: the local server never exposes the payment it signed");
    // a plain retry signs again
    await scan(s.client);
    assert.equal(seen.length, 2, "reproduced: two signatures from the owner's key for one result");
    assert.equal(rail.paidRequests().length, 2);
  } finally { await s.close(); }
});

// ------------------------------------------------------------------ redelivery against an owed ticket (task-server.js:1039, :1178)
test("INFO: a redelivery 200 (amount_usd 0, redelivery_of, 'NOT charged again') is reported PAID paid:true with x402/payment-response success:true", async () => {
  const s = await connect();
  try {
    const receipt = { receipt_id: "g402-00000000000000bb", task: "evm-multi-chain-scan", rail: "base:usdc", tx_hash: TX_PAID, amount_usd: 0, paid: "$0 (on us: re-delivery against earlier payment of $0.005)", settled_by: "earlier settlement " + TX_PAID, payer: "0x00000000000000000000000000000000000000b0", redelivery_of: TX_PAID, at: "2026-10-06T00:00:00.000Z" };
    answer(200, { ok: true, receipt, courtesy: "On us. ... the authorization you just sent was NOT submitted and your wallet was NOT charged again.", data: 1 });
    const r = await scan(s.client, { ...pay(), [TICKET]: OWED_TICKET });
    assert.equal(r.structuredContent.mode, "PAID");
    assert.equal(r.structuredContent.paid, true);
    assert.equal(r._meta["x402/payment-response"].success, true);
    assert.equal(r._meta["x402/payment-response"].transaction, TX_PAID, "the EARLIER settlement is reported as this call's settlement");
  } finally { await s.close(); }
});
