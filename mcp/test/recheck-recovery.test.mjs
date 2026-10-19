// Re-review of the task 30 fixes (.forge/recheck-c01ce6a..36cb172.md), probes converted to tests that assert the
// SAFE behaviour. Loopback fake rail only; the extra post-payment answers are copied from the real rail source
// (fth-x402-site task-server.js, release-1006b, line numbers per case). No keys, no payments.
// Tests named "KNOWN LIMITATION" document a behaviour the server cannot change on its own; they are not fixes.
import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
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
const answer = (status, body, headers = {}) => { rail.onPaid = async (req, res, json) => { json(status, body, headers); return true; }; };
async function refClient(seen, opts = {}) {
  const server = await core.createServer({ payer: null, hosted: true, ...opts });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await server.connect(st);
  const mcp = new Client({ name: "ref", version: "1" });
  await mcp.connect(ct); await mcp.listTools();
  const x = wrapMCPClientWithPaymentFromConfig(mcp, { schemes: [{ network: "eip155:8453", client: stubScheme(seen) }], spendControls: false });
  return { x, close: async () => { await mcp.close(); await server.close(); } };
}

// ------------------------------------------------------------------ real-rail answers (recheck M-1, M-2, M-3)
// [label, status, body, expect]  expect: "may" (buyer may have paid) | "not" (rail says nothing moved / refused before settlement)
const REAL = [
  ["ledger_unavailable PRE-settlement (charged:false, no tx_hash) :1018", 503, { error: "ledger_unavailable", charged: false, message: "Our payment ledger is unavailable, so we cannot record your purchase. Nothing was charged. Retry later." }, "not"],
  ["signature_check_unavailable :1079", 503, { error: "signature_check_unavailable", lane: "base:usdc", reason: "rpc", message: "We could not check your wallet signature right now. Nothing was sent and you were not charged. Retry the same request shortly." }, "not"],
  ["lane_unavailable :1022", 503, { error: "lane_unavailable", lane: "polygon:usdc", reason: "cdp_down", message: "That lane is not currently payable. Nothing was charged." }, "not"],
  ["registry_unreachable :942", 503, { error: "registry_unreachable", charged: false, message: "The GLEIF registry is not answering right now, so this paid call was refused before settlement: you were not charged. Retry shortly." }, "not"],
  ["credits_temporarily_unavailable :948", 503, { error: "credits_temporarily_unavailable", message: "Credit packs are temporarily unavailable. Your payment was refused before settlement: you were not charged." }, "not"],
  ["rate_limited 429 :1417", 429, { error: "rate_limited", retry_after_s: 5, charged: false, message: "Too many paid requests from this address. Nothing was charged. Retry after the time given." }, "not"],
  ["invalid_input 400 :986", 400, { error: "invalid_input", message: "bad - refused before your payment was verified or settled. Nothing was charged." }, "not"],
  ["lane_not_offered_for_task 400 :1007", 400, { error: "lane_not_offered_for_task", lane: "polygon:usdc", message: "Nothing was claimed or charged." }, "not"],
  ["unknown_network 400 :1003", 400, { error: "unknown_network", message: "X-PAYMENT names a network this rail does not run." }, "not"],
  ["x_payment_undecodable 400 :998", 400, { error: "x_payment_undecodable", message: "X-PAYMENT must be JSON or base64-encoded JSON" }, "not"],
  ["ledger_unavailable POST-settlement (tx_hash) :1141", 503, { error: "ledger_unavailable", rail: "base:usdc", tx_hash: TX_PAID, message: "Your payment was received but our ledger could not record it." }, "may"],
  ["delivery failed, proof released, 500 :1225", 500, { error: "task_execution_failed", payment: { rail: "base:usdc", tx_hash: TX_PAID, status: "proof released — re-present it to retry at no additional cost" }, message: "Your payment verified but the task did not complete." }, "may"],
  ["delivery failed, proof released, 400 (e.supported) :1225", 400, { error: "unsupported market", supported: ["a", "b"], payment: { rail: "base:usdc", tx_hash: TX_PAID, status: "proof released — re-present it to retry at no additional cost" }, message: "Your payment verified but the task did not complete." }, "may"],
  ["delivery failed, owed, 400 (e.supported) :1225", 400, { error: "unsupported market", supported: ["a"], payment: { rail: "base:usdc", tx_hash: TX_PAID, status: "owed", owed_ticket: OWED_TICKET, redeem: "..." }, message: "Your payment settled but the task did not complete, so we owe you this result." }, "may"],
  ["tx_hash_invalid 400 after settlement :1145", 400, { error: "tx_hash_invalid", rail: "base:usdc", message: "The payment proof hash contains characters that cannot belong to a transaction hash. Nothing was run." }, "may"],
  ["authorization_already_used 402 :1108 (spent on-chain, not credited)", 402, { error: "authorization_already_used", lane: "base:usdc", reason: "nonce_used", detail: "not_ours", message: "This authorization was already used on-chain and cannot pay for this request. Sign a new one." }, "may"],
  ["Cloudflare 524 HTML", 524, "<html>timeout</html>", "may"],
  ["Cloudflare 502 HTML", 502, "<html>bad gateway</html>", "may"]
];

for (const [label, status, body, expect] of REAL) {
  test(`real-rail answer after a forwarded payment: ${label} -> ${expect === "may" ? "'may already have been taken', never paid:false" : "plain refusal, paid:false, no 'may'"}`, async () => {
    const s = await connect();
    try {
      if (typeof body === "string") rail.onPaid = async (req, res) => { res.writeHead(status, { "content-type": "text/html" }); res.end(body); return true; };
      else answer(status, body);
      const r = await scan(s.client, pay());
      assert.equal(rail.paidRequests().length, 1);
      assert.equal(r.isError, true, label);
      assert.ok(!isPaymentRequired(r.structuredContent || {}), "no PaymentRequired");
      const sc = r.structuredContent || JSON.parse(r.content[0].text);
      if (expect === "may") {
        assert.ok(says(r), `${label}: must say 'may already have been taken'`);
        assert.equal(sc.paid, "unknown", `${label}: never paid:false`);
      } else {
        assert.ok(!says(r), `${label}: the rail said nothing was charged`);
        assert.equal(sc.paid, false, label);
      }
    } finally { await s.close(); }
  });
}

// ------------------------------------------------------------------ redirect after the payment left (recheck M-4)
test("a 3xx answer to a forwarded PAID request is 'may already have been taken' (and still not followed)", async () => {
  const s = await connect();
  try {
    rail.mode = "redirect"; rail.redirectTo = sink.url;
    const r = await scan(s.client, pay());
    assert.equal(rail.paidRequests().length, 1, "the payment reached the rail");
    assert.equal(sink.requests.length, 0, "and nothing reached the redirect target");
    assert.ok(says(r));
    assert.equal(r.structuredContent.paid, "unknown");
    assert.match(r.structuredContent.error, /rail_redirect_refused/);
  } finally { await s.close(); }
});

test("a 3xx on the legacy payment_signature forward is 'may already have been taken' too", async () => {
  const s = await connect();
  try {
    rail.mode = "redirect"; rail.redirectTo = sink.url;
    const r = await scan(s.client, null, { payment_signature: b64(validPayload(rail.origin)) });
    assert.ok(says(r)); assert.equal(sink.requests.length, 0);
  } finally { await s.close(); }
});

// ------------------------------------------------------------------ ticket cannot move the request or swap the payment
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
    const c = await s.client.callTool({ name: "genesis402_call", arguments: { endpoint: "evm-multi-chain-scan", params: { address: ADDR }, settle_ticket: SETTLE_TICKET }, _meta: { ...pay(), [TICKET]: "f".repeat(32) } });
    assert.match(text(c), /invalid_recovery_ticket/, "two different tickets are refused");
    assert.equal(rail.paidRequests().length, 0);
    const ok = await scan(s.client, { ...pay(), [TICKET]: SETTLE_TICKET.toUpperCase() });
    assert.notEqual(ok.isError, true);
    const sent = rail.requests.filter((q) => q.headers["x-settle-ticket"]);
    assert.equal(sent.length, 1);
    assert.equal(sent[0].headers["x-settle-ticket"], SETTLE_TICKET, "upper case normalised");
    assert.ok(sent[0].headers["payment-signature"], "ticket travels only with the payment");
    assert.equal(sink.requests.length, 0);
  } finally { await s.close(); }
});

test("ticket: the server forwards exactly the caller's payment (no substitution); the ticket-payment binding is the rail's", async () => {
  const s = await connect();
  try {
    const a = validPayload(rail.origin);
    const b = validPayload(rail.origin, exactLanes()[0], { sig: "0x" + "ab".repeat(65) });
    await scan(s.client, { [PAY]: a, [TICKET]: SETTLE_TICKET });
    await scan(s.client, { [PAY]: b, [TICKET]: SETTLE_TICKET });
    const paid = rail.paidRequests();
    assert.equal(paid.length, 2);
    assert.deepEqual(decodeHeader(paid[0].headers["payment-signature"]), a);
    assert.deepEqual(decodeHeader(paid[1].headers["payment-signature"]), b);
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
const AMBIGUOUS = ["settlement_pending", "settlement_unresolved", "ledger_unavailable", "already_delivered", "settlement_in_progress", "tx_hash_already_consumed", "owed", "settlement_ticket_required", "authorization_already_used", "drop", "error500", "no_receipt", "settle_false"];
for (const aggressive of [false, true]) {
  test(`reference @x402/mcp client (${aggressive ? "with an onPaymentResponse hook that ALWAYS reports recovered" : "default config"}) signs exactly once on every ambiguous rail answer`, async () => {
    const seen = [];
    const c = await refClient(seen, { timeouts: { quoteMs: 2000, paidMs: 500 } });
    if (aggressive) c.x.paymentClient.onPaymentResponse(async () => ({ recovered: true }));
    const counts = {};
    try {
      for (const mode of [...AMBIGUOUS, "hang"]) {
        rail.reset(); seen.length = 0; rail.mode = mode;
        await c.x.callTool("genesis402_multi_chain_scan", { address: ADDR });
        counts[mode] = seen.length;
        assert.equal(rail.paidRequests().length, 1, `${mode}: one forward`);
      }
      for (const [label, status, body] of REAL.filter((x) => typeof x[2] === "object")) {
        rail.reset(); seen.length = 0; answer(status, body);
        await c.x.callTool("genesis402_multi_chain_scan", { address: ADDR });
        counts[label] = seen.length;
      }
      rail.reset(); seen.length = 0; rail.mode = "settlement_failed";
      await c.x.callTool("genesis402_multi_chain_scan", { address: ADDR });
      counts.settlement_failed = seen.length;
    } finally { await c.close(); }
    for (const [k, n] of Object.entries(counts)) if (k !== "settlement_failed") assert.equal(n, 1, `${k}: signed ${n} times`);
    assert.equal(counts.settlement_failed, aggressive ? 2 : 1, "a second signature only where the rail says no funds moved, and only with a recovery hook");
  });
}

test("KNOWN LIMITATION (hosted): a fresh callTool by the agent after 'may have been taken' signs a new payment; the message is the only guard", async () => {
  const seen = [];
  const c = await refClient(seen);
  try {
    rail.mode = "settlement_pending";
    const r1 = await c.x.callTool("genesis402_multi_chain_scan", { address: ADDR });
    assert.ok(r1.content[0].text.includes(MAY));
    await c.x.callTool("genesis402_multi_chain_scan", { address: ADDR });
    assert.equal(seen.length, 2, "the hosted server holds no key and cannot stop a caller's own wallet from signing again");
  } finally { await c.close(); }
});

// ------------------------------------------------------------------ recovery reachability (recheck M-6)
test("the reference client can recover on a NAMED tool: settle_ticket argument (and _meta ticket) reach the rail, no new signature", async () => {
  const seen = []; const sent = [];
  const c = await refClient(seen);
  c.x.onAfterPayment(async (ctx) => { sent.push(ctx.paymentPayload); });
  try {
    rail.mode = "settlement_pending";
    const r1 = await c.x.callTool("genesis402_multi_chain_scan", { address: ADDR });
    const ticket = JSON.parse(r1.content[0].text).recovery.ticket;
    assert.equal(ticket, SETTLE_TICKET);
    assert.match(JSON.parse(r1.content[0].text).recovery.how_to_recover, /settle_ticket/, "how_to_recover names the argument route");
    rail.mode = "ok";
    const r2 = await c.x.callToolWithPayment("genesis402_multi_chain_scan", { address: ADDR, settle_ticket: ticket }, sent[0]);
    assert.notEqual(r2.isError, true, JSON.stringify(r2).slice(0, 300));
    assert.equal(rail.paidRequests().at(-1).headers["x-settle-ticket"], SETTLE_TICKET, "named tool carries the ticket");
    assert.equal(seen.length, 1, "no new signature");
  } finally { await c.close(); }
});

test("every paid tool declares the settle_ticket argument", async () => {
  const s = await connect();
  try {
    const { tools } = await s.client.listTools();
    const paid = tools.filter((t) => t.inputSchema?.properties?.payment_signature);
    assert.ok(paid.length >= 2);
    for (const t of paid) assert.ok(t.inputSchema.properties.settle_ticket, `${t.name} has settle_ticket`);
  } finally { await s.close(); }
});

// ------------------------------------------------------------------ recovery after a re-price (recheck M-5)
test("a recovery re-send after the rail re-priced gets the recovery error, never a PaymentRequired or 'nothing was charged'", async () => {
  const s = await connect();
  try {
    const p = pay();
    rail.mode = "settlement_pending";
    const first = await scan(s.client, p);
    const ticket = first.structuredContent.recovery.ticket;
    rail.reset(); rail.amount = "6000";
    const again = await scan(s.client, { ...p, [TICKET]: ticket });
    assert.equal(again.isError, true);
    assert.ok(!isPaymentRequired(again.structuredContent || {}), "no PaymentRequired");
    let parsed = null; try { parsed = JSON.parse(again.content[0].text); } catch {}
    assert.ok(!parsed || !isPaymentRequired(parsed));
    assert.ok(!/nothing was charged/i.test(text(again)));
    assert.ok(says(again));
    assert.equal(again.structuredContent.paid, "unknown");
    assert.match(again.structuredContent.recovery.how_to_recover, /X-SETTLE-TICKET/, "points to the HTTP recovery");
  } finally { await s.close(); }
});

test("a malformed payment sent with a recovery ticket is refused without a PaymentRequired or 'nothing was charged'", async () => {
  const s = await connect();
  try {
    const r = await scan(s.client, { [PAY]: { x402Version: 2, payload: { signature: SIG } }, [TICKET]: SETTLE_TICKET });
    assert.equal(r.isError, true);
    assert.ok(!isPaymentRequired(r.structuredContent || {}));
    assert.ok(!/nothing was charged/i.test(text(r)));
    assert.equal(rail.paidRequests().length, 0);
  } finally { await s.close(); }
});

// ------------------------------------------------------------------ copy (recheck M-10)
test("our recovery copy never mentions a refund; unresolved settlement names the operator contact", async () => {
  // 0.4.0: the rail's credit answers carry a JSON field literally named `refunded` (task-server.js handleCredit); core.mjs
  // reads it by key and reports it as balance_restored. A key access is not copy, so those accesses are set aside here;
  // every sentence this server writes is still checked.
  const own = (src) => src.replace(/\b[A-Za-z_]+\.refunded\b|\brefunded\b(?=\s*[:=]|["'`])/g, "");
  assert.ok(!/refund/i.test(own(readFileSync(new URL("../core.mjs", import.meta.url), "utf8"))), "core.mjs");
  assert.ok(!/refund/i.test(readFileSync(new URL("../README.md", import.meta.url), "utf8")), "mcp/README.md");
  const s = await connect();
  try {
    rail.mode = "settlement_unresolved";
    const r = await scan(s.client, pay());
    assert.match(r.structuredContent.recovery.how_to_recover, /an operator will follow up at kevan@unykorn\.org/);
    assert.ok(!/refund/i.test(r.structuredContent.recovery.how_to_recover));
  } finally { await s.close(); }
});

test("README says only that a client that sends the recovery ticket does not sign again", () => {
  const s = readFileSync(new URL("../README.md", import.meta.url), "utf8").replace(/\s+/g, " ");
  assert.ok(s.includes("a client that sends the recovery ticket does not sign again"));
  assert.ok(!s.includes("so a paying client does not sign again"));
});

// ------------------------------------------------------------------ redelivery against an owed ticket (task-server.js:1039, :1178)
test("KNOWN LIMITATION: a redelivery 200 (amount_usd 0, redelivery_of) is reported PAID with the EARLIER settlement in x402/payment-response", async () => {
  const s = await connect();
  try {
    const receipt = { receipt_id: "g402-00000000000000bb", task: "evm-multi-chain-scan", rail: "base:usdc", tx_hash: TX_PAID, amount_usd: 0, payer: "0x00000000000000000000000000000000000000b0", redelivery_of: TX_PAID, at: "2026-10-06T00:00:00.000Z" };
    answer(200, { ok: true, receipt, courtesy: "On us. ... NOT charged again.", data: 1 });
    const r = await scan(s.client, { ...pay(), [TICKET]: OWED_TICKET });
    assert.equal(r.structuredContent.paid, true);
    assert.equal(r._meta["x402/payment-response"].transaction, TX_PAID);
  } finally { await s.close(); }
});
