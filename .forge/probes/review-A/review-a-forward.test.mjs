// Reviewer A scratch tests (FORGE Phase 4, task 30). UNCOMMITTED. Loopback only: no live rail, no keys, no payments.
// Tests named "FINDING" assert the CURRENT (defective or noteworthy) behaviour so the finding is reproducible.
import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { wrapFetchWithPaymentFromConfig } from "@x402/fetch";
import { exactLanes } from "./fake-rail.mjs";
import { startRail, startSink, payload, SIG, decode, captureLogs, b64 } from "./review-a-helpers.mjs";

let rail, sink, core;
before(async () => { rail = await startRail(); sink = await startSink(); process.env.GENESIS402_ORIGIN = rail.origin; core = await import("../core.mjs"); });
after(async () => { await rail.close(); await sink.close(); });
beforeEach(() => { rail.reset(); sink.requests.length = 0; });

async function connect(opts = { payer: null, hosted: true }) {
  const server = await core.createServer(opts);
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await server.connect(st);
  const client = new Client({ name: "review-a", version: "1" });
  await client.connect(ct);
  await client.listTools();
  return { client, close: async () => { await client.close(); await server.close(); } };
}
const ADDR = "0x0000000000000000000000000000000000000001";
const scan = (c, _meta, extra = {}) => c.callTool({ name: "genesis402_multi_chain_scan", arguments: { address: ADDR, ...extra }, ...(_meta ? { _meta } : {}) });
const all = (r) => JSON.stringify(r);

// ---------------------------------------------------------------- S3: origin / redirects
for (const code of [301, 302, 303, 307, 308]) {
  test(`_meta payment: rail ${code} to another origin is refused, sink gets nothing`, async () => {
    rail.onPaid = (req, res) => { res.writeHead(code, { location: sink.url }); res.end(); return true; };
    const s = await connect();
    try {
      const r = await scan(s.client, { "x402/payment": payload(rail.origin) });
      assert.equal(r.isError, true); assert.match(r.content[0].text, /rail_redirect_refused/);
      assert.equal(sink.requests.length, 0); assert.equal(rail.paid().length, 1);
      assert.equal(r._meta?.["x402/payment-response"], undefined);
    } finally { await s.close(); }
  });
  test(`legacy payment_signature: rail ${code} is refused, sink gets nothing`, async () => {
    rail.onPaid = (req, res) => { res.writeHead(code, { location: sink.url }); res.end(); return true; };
    const s = await connect();
    try {
      const r = await scan(s.client, null, { payment_signature: b64(payload(rail.origin)) });
      assert.equal(r.isError, true); assert.equal(sink.requests.length, 0);
    } finally { await s.close(); }
  });
}

test("probe (unpaid) redirect is refused and the _meta payment is never sent anywhere", async () => {
  rail.onProbe = (req, res) => { res.writeHead(307, { location: sink.url }); res.end(); return true; };
  const s = await connect();
  try {
    const r = await scan(s.client, { "x402/payment": payload(rail.origin) });
    assert.equal(r.isError, true); assert.equal(sink.requests.length, 0); assert.equal(rail.paid().length, 0);
  } finally { await s.close(); }
});

test("local payer path (@x402/fetch 2.26 retry): a 307 on the signed retry is not followed", async () => {
  // Stub scheme signs nothing; this exercises @x402/fetch's Request clone keeping redirect:"manual".
  const stub = { scheme: "exact", async createPaymentPayload(v, req) { return { x402Version: v, payload: { signature: SIG, authorization: { value: req.amount } } }; } };
  const paidFetch = wrapFetchWithPaymentFromConfig(fetch, { schemes: [{ network: "eip155:8453", client: stub }], spendControls: false });
  rail.onPaid = (req, res) => { res.writeHead(307, { location: sink.url }); res.end(); return true; };
  const s = await connect({ payer: { paidFetch, maxUsd: 1 }, hosted: false });
  try {
    const r = await scan(s.client);
    assert.equal(r.isError, true); assert.equal(sink.requests.length, 0, "owner's signed authorization never reaches the redirect target");
    assert.equal(rail.paid().length, 1);
  } finally { await s.close(); }
});

test("genesis402_call: absolute URLs and path tricks in `endpoint` never leave the rail origin (catalog loaded)", async () => {
  const s = await connect();
  try {
    for (const endpoint of [sink.url, "//" + sink.host + "/collect", "/\\" + sink.host, "../../" + sink.host, "evm-multi-chain-scan/../../x", "@" + sink.host, "evm-multi-chain-scan?x=1"]) {
      const r = await s.client.callTool({ name: "genesis402_call", arguments: { endpoint, params: { address: ADDR } }, _meta: { "x402/payment": payload(rail.origin) } });
      assert.equal(r.isError, true, endpoint); assert.match(r.content[0].text, /unknown_endpoint/, endpoint);
    }
    assert.equal(sink.requests.length, 0); assert.equal(rail.paid().length, 0);
  } finally { await s.close(); }
});

// ---------------------------------------------------------------- double forward
test("FINDING: concurrent calls carrying the SAME _meta payload are each forwarded (no MCP-side single-use guard)", async () => {
  let inflight = 0, peak = 0;
  rail.onPaid = async (req, res, json) => { inflight++; peak = Math.max(peak, inflight); await new Promise((r) => setTimeout(r, 50)); inflight--; json(200, { ok: true, receipt: { tx_hash: "0x" + "77".repeat(32) } }); return true; };
  const s = await connect();
  try {
    const p = payload(rail.origin);
    const rs = await Promise.all(Array.from({ length: 5 }, () => scan(s.client, { "x402/payment": p })));
    assert.equal(rail.paid().length, 5, "same signed authorization forwarded 5 times");
    assert.ok(peak >= 2, "and concurrently");
    assert.equal(rs.filter((r) => r._meta?.["x402/payment-response"]?.success).length, 5, "fake rail (no dedupe) => five PAID results for one authorization");
  } finally { await s.close(); }
});

test("the server never retries a forward on its own (rail 500 => exactly one forward)", async () => {
  rail.onPaid = (req, res, json) => { json(500, { error: "internal" }); return true; };
  const s = await connect();
  try { const r = await scan(s.client, { "x402/payment": payload(rail.origin) }); assert.equal(r.isError, true); assert.equal(rail.paid().length, 1); }
  finally { await s.close(); }
});

// ---------------------------------------------------------------- re-priced / memo / mismatch
test("re-priced variants are refused before forwarding", async () => {
  const s = await connect();
  try {
    const base = exactLanes()[0];
    const variants = [
      { ...base, amount: "4999" }, { ...base, amount: 5000 }, { ...base, payTo: "0x00000000000000000000000000000000000000bb" },
      { ...base, asset: base.asset.toUpperCase() }, { ...base, network: "eip155:84532" }, { ...base, maxTimeoutSeconds: 3000 },
      { ...base, extra: { name: "USD Coin" } }, { ...base, scheme: "upto" }, { ...base, scheme: "memo-transfer" }
    ];
    for (const accepted of variants) {
      const r = await scan(s.client, { "x402/payment": payload(rail.origin, accepted) });
      assert.equal(r.isError, true, JSON.stringify(accepted)); assert.equal(r.structuredContent?.x402Version ?? 2, 2);
    }
    assert.equal(rail.paid().length, 0);
  } finally { await s.close(); }
});

test("NOTE: accepted matches but inner authorization.value is lower => forwarded (MCP layer is structural only; the rail must enforce)", async () => {
  const s = await connect();
  try {
    await scan(s.client, { "x402/payment": payload(rail.origin, exactLanes()[0], { value: "1" }) });
    assert.equal(rail.paid().length, 1);
    assert.equal(decode(rail.paid()[0].headers["payment-signature"]).payload.authorization.value, "1");
  } finally { await s.close(); }
});

test("NOTE: accepted.extra superset is accepted (reference findMatchingRequirements rule) and forwarded verbatim", async () => {
  const s = await connect();
  try {
    const acc = { ...exactLanes()[0], extra: { ...exactLanes()[0].extra, injected: "x" } };
    await scan(s.client, { "x402/payment": payload(rail.origin, acc) });
    assert.equal(rail.paid().length, 1);
  } finally { await s.close(); }
});

// ---------------------------------------------------------------- leaks
test("no payload/signature/nonce in result, structuredContent or _meta on invalid, mismatched, rejected and error paths", async () => {
  const s = await connect();
  const cap = captureLogs();
  const marker = SIG.slice(2, 50); const nonceMarker = "9f".repeat(20);
  try {
    const outs = [];
    outs.push(await scan(s.client, { "x402/payment": { ...payload(rail.origin), x402Version: 1 } }));
    outs.push(await scan(s.client, { "x402/payment": payload(rail.origin, { ...exactLanes()[0], amount: "1" }) }));
    rail.onPaid = (req, res, json) => { json(402, { error: "settlement_failed", reason: "r" }); return true; };
    outs.push(await scan(s.client, { "x402/payment": payload(rail.origin) }));
    rail.onPaid = (req, res, json) => { json(500, { error: "internal" }); return true; };
    outs.push(await scan(s.client, { "x402/payment": payload(rail.origin) }));
    rail.onPaid = null;
    outs.push(await scan(s.client, { "x402/payment": payload(rail.origin) }));
    for (const r of outs) { assert.ok(!all(r).includes(marker), all(r).slice(0, 300)); assert.ok(!all(r).includes(nonceMarker)); }
  } finally { cap.restore(); await s.close(); }
  assert.ok(!cap.text().includes(marker)); assert.ok(!cap.text().includes(b64(payload(rail.origin)).slice(0, 60)));
});

test("FINDING: legacy payment_signature with a CR/LF is echoed back in the error text (undici message), rail never reached", async () => {
  const s = await connect();
  const cap = captureLogs();
  const secret = "SECRETSIG" + "ab".repeat(20);
  let r;
  try { r = await scan(s.client, null, { payment_signature: "eyJ4\n" + secret }); }
  finally { cap.restore(); await s.close(); }
  assert.equal(r.isError, true);
  assert.ok(all(r).includes(secret), "signature value appears in the tool error text: " + r.content[0].text.slice(0, 160));
  assert.equal(rail.paid().length, 0);
  assert.ok(!cap.text().includes(secret), "not logged");
});

// ---------------------------------------------------------------- PaymentRequired fidelity
test("PaymentRequired accepts are byte-for-byte the rail's exact lanes, incl. odd lanes (Solana feePayer, numeric extra)", async () => {
  const sol = { scheme: "exact", network: "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp", asset: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v", amount: "5000", payTo: "So1anaPayTo1111111111111111111111111111111", maxTimeoutSeconds: 60, extra: { feePayer: "Fee11111111111111111111111111111111111111", n: 1.5, nested: { a: [1, "2"] } } };
  rail.lanes = () => [exactLanes()[0], sol, { scheme: "memo-transfer", network: "xrpl:mainnet", asset: "XRP", amount: "1", payTo: "r1" }];
  const s = await connect();
  try {
    const r = await scan(s.client);
    assert.deepEqual(r.structuredContent.accepts, [exactLanes()[0], sol]);
    assert.deepEqual(JSON.parse(r.content[0].text).accepts, [exactLanes()[0], sol]);
    assert.deepEqual(r.structuredContent.price, { atomic: "5000", usd: 0.005, payTo: exactLanes()[0].payTo, network: "eip155:8453" });
  } finally { await s.close(); }
});

test("FINDING: rail exact lane with a non-integer amount makes baseQuote throw (BigInt) -> generic SDK error instead of PaymentRequired", async () => {
  rail.lanes = () => [{ ...exactLanes()[0], amount: "0.005" }];
  const s = await connect();
  try {
    const r = await scan(s.client);
    assert.equal(r.isError, true); assert.equal(r.structuredContent, undefined); assert.match(r.content[0].text, /BigInt|SyntaxError|Cannot convert/);
  } finally { await s.close(); }
});

// ---------------------------------------------------------------- rail error / 402 never success
test("rail 402 (no accepts) after payment => isError payment_rejected, no payment-response", async () => {
  rail.onPaid = (req, res, json) => { json(402, { error: "authorization_already_used", reason: "nonce_used", message: "m" }); return true; };
  const s = await connect();
  try {
    const r = await scan(s.client, { "x402/payment": payload(rail.origin) });
    assert.equal(r.isError, true); assert.equal(r._meta?.["x402/payment-response"], undefined);
    assert.match(r.content[0].text, /payment_rejected/); assert.equal(r.structuredContent, undefined, "not in PaymentRequired shape (spec says Payment Invalid uses PaymentRequired)");
  } finally { await s.close(); }
});

for (const st of [400, 409, 500, 503]) {
  test(`rail ${st} after payment => isError, no payment-response`, async () => {
    rail.onPaid = (req, res, json) => { json(st, { error: "x", tx_hash: "0x" + "11".repeat(32), settle_ticket: "t" }); return true; };
    const s = await connect();
    try { const r = await scan(s.client, { "x402/payment": payload(rail.origin) }); assert.equal(r.isError, true); assert.equal(r._meta?.["x402/payment-response"], undefined); }
    finally { await s.close(); }
  });
}

test("FINDING: rail error body can override paid:false (spread order) -> isError result that says paid:true", async () => {
  rail.onPaid = (req, res, json) => { json(409, { error: "already_delivered", paid: true, mode: "PAID" }); return true; };
  const s = await connect();
  try { const r = await scan(s.client, { "x402/payment": payload(rail.origin) }); assert.equal(r.isError, true); assert.equal(JSON.parse(r.content[0].text).paid, true); }
  finally { await s.close(); }
});

test("FINDING: a 2xx without a receipt is reported PAID paid:true with no settlement evidence", async () => {
  rail.onPaid = (req, res, json) => { json(200, { ok: true }); return true; };
  const s = await connect();
  try { const r = await scan(s.client, { "x402/payment": payload(rail.origin) }); assert.notEqual(r.isError, true); assert.equal(r.structuredContent.paid, true); assert.equal(r.structuredContent.settlement, null); assert.equal(r._meta, undefined); }
  finally { await s.close(); }
});

test("FINDING: a 200 carrying PAYMENT-RESPONSE success:false is still a PAID success result", async () => {
  rail.onPaid = (req, res, json) => { json(200, { ok: true }, { "payment-response": b64({ success: false, errorReason: "settle_failed", transaction: "", network: "eip155:8453" }) }); return true; };
  const s = await connect();
  try {
    const r = await scan(s.client, { "x402/payment": payload(rail.origin) });
    assert.notEqual(r.isError, true); assert.equal(r.structuredContent.mode, "PAID"); assert.equal(r.structuredContent.paid, true);
    assert.equal(r._meta["x402/payment-response"].success, false);
  } finally { await s.close(); }
});

test("FINDING: 503 settlement_pending returns a settle_ticket, but the _meta path cannot carry X-SETTLE-TICKET on a re-send", async () => {
  let n = 0;
  rail.onPaid = (req, res, json) => { n++; if (n === 1) { json(503, { error: "settlement_pending", settle_ticket: "a".repeat(32) }); return true; } json(402, { error: "settlement_ticket_required" }); return true; };
  const s = await connect();
  try {
    const p = payload(rail.origin);
    const r1 = await scan(s.client, { "x402/payment": p }); assert.match(r1.content[0].text, /settle_ticket/);
    const r2 = await scan(s.client, { "x402/payment": p }, {});
    assert.equal(r2.isError, true);
    assert.equal(rail.paid()[1].headers["x-settle-ticket"], undefined, "no way to forward the ticket over MCP");
  } finally { await s.close(); }
});
