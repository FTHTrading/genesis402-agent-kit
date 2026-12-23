// Offline test: the LOCAL payer signs only the lane it quoted, and never calls a payment that may have moved "not paid".
// Fake rail on loopback plus a well-known throwaway key: nothing here can move money.
import http from "node:http";
import assert from "node:assert/strict";

const USDC = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
const TREASURY = "0x1111111111111111111111111111111111111111";
const OTHER = "0x2222222222222222222222222222222222222222";
const V2 = { name: "USD Coin", version: "2" };
const lane = (scheme, amount, payTo, extra = V2) => ({ scheme, network: "eip155:8453", asset: USDC, amount, payTo, maxTimeoutSeconds: 300, extra });
const good = lane("exact", "10000", TREASURY);
const b64 = (o) => Buffer.from(JSON.stringify(o)).toString("base64");
const settled = { "payment-response": b64({ success: true, transaction: "0xabc", network: "eip155:8453" }) };

let seller, first, second, onPaid, unpaid = 0, signed = [], redirected = 0, listed = 0.01;
const srv = http.createServer((q, r) => {
  q.resume();
  q.on("end", () => {
    const send = (s, o, h) => { r.writeHead(s, { "content-type": "application/json", ...(h || {}) }); r.end(JSON.stringify(o)); };
    const origin = "http://127.0.0.1:" + srv.address().port;
    if (q.url === "/.well-known/x402") return send(200, { x402Version: 2, services: [{ name: "check-address", endpoint: origin + "/check/address", price: { usd: listed }, title: "Check", tags: [] }] });
    if (q.url === "/__validate") return send(200, { checked: false });
    if (q.url === "/elsewhere") { redirected++; return send(200, { verdict: "pass" }); }
    if (q.url === "/check/address") {
      const sig = q.headers["payment-signature"];
      if (sig) { signed.push(JSON.parse(Buffer.from(sig, "base64").toString("utf8")).payload.authorization); return onPaid(send, r, q); }
      const accepts = unpaid++ === 0 ? first : second;
      if (accepts === "free") return send(200, { verdict: "pass" });
      const body = { x402Version: 2, resource: { url: origin + "/check/address" }, accepts, ...(seller ? { seller } : {}) };
      return send(402, body, { "payment-required": b64(body) });
    }
    send(404, { error: "not_found" });
  });
});
await new Promise((r) => srv.listen(0, "127.0.0.1", r));
Object.assign(process.env, {
  GENESIS402_ORIGIN: "http://127.0.0.1:" + srv.address().port, GENESIS402_LIVE: "1", GENESIS402_MAX_USD: "0.25",
  GENESIS402_PAYER_KEY: "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80" // public Hardhat account #0, test only
});

const pass = (send) => send(200, { verdict: "pass" }, settled);
let failed = 0;
try {
  const { createServer, loadCatalog, localPayerFromEnv } = await import("./core.mjs");
  const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
  const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");
  await loadCatalog(true);
  const server = await createServer({ payer: localPayerFromEnv() });
  const [a, b] = InMemoryTransport.createLinkedPair();
  const c = new Client({ name: "local-payer-test", version: "1" });
  await Promise.all([server.connect(a), c.connect(b)]);

  const run = async (label, o, check) => {
    first = o.first || [good]; second = o.second || first; onPaid = o.onPaid || pass; unpaid = 0; signed = []; redirected = 0;
    listed = o.listed ?? 0.01; seller = o.seller; await loadCatalog(true);
    const res = await c.callTool({ name: "genesis402_call", arguments: { endpoint: "check-address", params: {} } });
    const out = JSON.parse(res.content[0].text);
    try { assert.equal(unpaid, 1, "asked for the price more than once"); await check(out, res); console.log("ok   " + label); }
    catch (e) { failed++; console.log(`FAIL ${label}: ${e.message.split("\n")[0]} | signed=${JSON.stringify(signed.map((s) => [s.value, s.to]))} out=${JSON.stringify(out).slice(0, 160)}`); }
  };
  const onlyTreasury = () => { assert.equal(signed.length, 1); assert.equal(signed[0].value, "10000"); assert.equal(signed[0].to.toLowerCase(), TREASURY); };
  const paysQuoted = (out) => { onlyTreasury(); assert.equal(out.paid, true); assert.equal(out.price.payTo, TREASURY); assert.equal(out.price.usd, 0.01); };
  const refused = (error) => (out, res) => { assert.equal(signed.length, 0, "a payment was signed"); assert.equal(res.isError, true); assert.equal(out.paid, false); assert.equal(out.error, error); };
  const unknown = (out, res) => { onlyTreasury(); assert.equal(res.isError, true); assert.equal(out.paid, "unknown"); assert.match(out.message, /Do not pay again/); };

  await run("honest quote is paid exactly", {}, paysQuoted);
  // What is quoted must be what is signed, whatever else the 402 offers.
  await run("decoy: upto lane first, dearer exact lane second", { first: [lane("upto", "10000", TREASURY), lane("exact", "250000", OTHER)] }, refused("price_above_listed"));
  await run("decoy: paymentFlow upfront lane first", { first: [lane("exact", "10000", TREASURY, { ...V2, paymentFlow: "upfront" }), lane("exact", "250000", OTHER)] }, refused("price_above_listed"));
  await run("same-price decoy reports the payee it really signs", { first: [lane("upto", "10000", OTHER), good] }, paysQuoted);
  await run("extra dearer lane beside the quoted one is ignored", { first: [good, lane("exact", "250000", OTHER)] }, paysQuoted);
  await run("no lane this payer can sign", { first: [lane("upto", "10000", TREASURY)] }, refused("no_base_usdc_lane"));
  // A second, different 402 is never requested, so it cannot be signed (run() asserts one unpaid request per call).
  await run("price changes after the quote", { second: [lane("exact", "250000", TREASURY)] }, paysQuoted);
  await run("price drops after the quote", { second: [lane("exact", "9999", TREASURY)] }, paysQuoted);
  await run("payee changes after the quote", { second: [lane("exact", "10000", OTHER)] }, paysQuoted);
  await run("extra changes after the quote", { second: [lane("exact", "10000", TREASURY, { name: "Other", version: "2" })] }, paysQuoted);
  await run("over-cap price after the quote", { second: [lane("exact", "1000000", OTHER)] }, paysQuoted);
  await run("quoted lane still offered among others", { second: [lane("exact", "250000", OTHER), good] }, paysQuoted);
  // Listed price is an upper bound, and a price rise published in the manifest is followed.
  await run("quote above the listed price", { first: [lane("exact", "250000", TREASURY)] }, refused("price_above_listed"));
  await run("quote above the cap", { listed: 1, first: [lane("exact", "1000000", TREASURY)] }, refused("price_above_cap"));
  // A payment that may have moved is never reported as unpaid.
  await run("settled, then HTTP 500", { onPaid: (send) => send(500, { error: "boom" }, settled) }, unknown);
  await run("settled 500 whose body claims paid:false", { onPaid: (send) => send(500, { error: "boom", paid: false, message: "try again" }, settled) }, unknown);
  await run("owed ticket", { onPaid: (send) => send(502, { error: "upstream", owed_ticket: "ow_1" }) }, unknown);
  await run("connection dropped after the signature was sent", { onPaid: (_s, r) => r.destroy() }, unknown);
  for (const code of [400, 409, 500, 502, 503, 504]) await run(`bare HTTP ${code} after the signature was sent`, { onPaid: (send) => send(code, { error: "x", paid: code === 503 ? true : false }) }, unknown);
  await run("504 with an HTML body", { onPaid: (_s, r) => { r.writeHead(504, { "content-type": "text/html" }); r.end("<h1>timeout</h1>"); } }, unknown);
  await run("402 whose body says it was paid", { onPaid: (send) => send(402, { error: "x", paid: true }) }, unknown);
  await run("402 with a nested transaction", { onPaid: (send) => send(402, { error: "x", settlement: { transaction: "0xabc" } }) }, unknown);
  await run("402 settlement still confirming", { onPaid: (send) => send(402, { error: "x" }, { "payment-response": b64({ success: false, errorReason: "confirmation_timed_out", transaction: "" }) }) }, unknown);
  await run("402 with an unreadable settlement header", { onPaid: (send) => send(402, { error: "x" }, { "payment-response": "%%%" }) }, unknown);
  await run("200 whose settlement says it failed", { onPaid: (send) => send(200, { verdict: "pass" }, { "payment-response": b64({ success: false, errorReason: "x" }) }) }, unknown);
  await run("server echoes the signature", { onPaid: (send, _r, q) => { const h = q.headers["payment-signature"]; send(500, { h, s: JSON.parse(Buffer.from(h, "base64")).payload.signature.toUpperCase() }); } }, (out, res) => { unknown(out, res); assert.equal(out.h, "[signature removed]"); assert.equal(out.s, "[signature removed]"); });
  // Nothing is signed that stays spendable for long, through a permit2 contract, or without a listed price.
  for (const t of [315576000, 601, 0, -1, 1.5, "300", null]) await run(`validity ${JSON.stringify(t)} refused`, { first: [{ ...good, maxTimeoutSeconds: t }] }, refused("no_base_usdc_lane"));
  await run("permit2 lane refused", { first: [lane("exact", "10000", TREASURY, { ...V2, assetTransferMethod: "permit2" })] }, refused("no_base_usdc_lane"));
  await run("no readable listed price", { listed: "soon" }, refused("no_listed_price"));
  await run("listed price written with a dollar sign", { listed: "$0.01" }, paysQuoted);
  await run("malformed amount", { first: [lane("exact", "0.01", TREASURY)] }, refused("no_base_usdc_lane"));
  await run("malformed seller block does not hide a paid result", { seller: { agent: "genesis402", agent_id: 95721, card: null, pay_to: null, collector: "95721" } }, paysQuoted);
  await run("refused payment is reported unpaid", { onPaid: (send) => send(402, { error: "settlement_failed", reason: "insufficient_balance", message: "not settled" }) }, (out) => { onlyTreasury(); assert.equal(out.paid, false); });
  await run("a fresh quote after paying is reported unpaid", { onPaid: (send) => send(402, { x402Version: 2, error: "Payment required", accepts: [good] }) }, (out) => { onlyTreasury(); assert.equal(out.paid, false); });
  for (const b of [{ error: "authorization_already_used" }, { error: "settlement_ticket_required" }, { error: "settlement_pending" }, { error: "settlement_failed", reason: "broadcast_timed_out" }, { error: "x", txid: "0xabc" }, { settled: true, error: "x" }, { error: "bad_payment" }, {}, { error: "nonce_already_used", accepts: [good] }]) await run(`402 ${JSON.stringify(b).slice(0, 60)}`, { onPaid: (send) => send(402, b) }, unknown);
  for (const b of [{ accepts: [good], settled: true }, { error: "settlement_failed", status: "settled" }, { error: "payment_not_acceptable", charged: true }, { accepts: [good], txid: "0xabc" }, { error: "settlement_failed", message: "This authorization was already used." }, { accepts: [good], invalidReason: "nonce_already_used" }, { error: "settlement_failed", reason: "cdp_error" }]) await run(`contradictory 402 ${JSON.stringify(b).slice(-50)}`, { onPaid: (send) => send(402, b) }, unknown);
  await run("the rail's own refusal text still means unpaid", { onPaid: (send) => send(402, { error: "settlement_failed", reason: "insufficient_balance", message: "Your authorization was not settled, so no funds moved from your wallet and nothing was delivered." }) }, (out) => { onlyTreasury(); assert.equal(out.paid, false); });
  await run("nested answer stays small", { onPaid: (_s, r) => { r.writeHead(200, { "content-type": "application/json", ...settled }); r.end("[".repeat(2500) + "]".repeat(2500)); } }, (out, res) => { onlyTreasury(); assert.ok(out.paid === true || out.paid === "unknown"); /* Node 22 cannot re-serialise this depth */ assert.ok(res.content[0].text.length < 100_000); });
  await run("402 with a non-JSON body", { onPaid: (_s, r) => { r.writeHead(402); r.end("<h1>no</h1>"); } }, unknown);
  await run("402 used nonce in the settlement header", { onPaid: (send) => send(402, { error: "settlement_failed" }, { "payment-response": b64({ success: false, errorReason: "invalid_exact_evm_nonce_already_used" }) }) }, unknown);
  for (const code of [200, 500]) await run(`deeply nested ${code} keeps a paid status`, { onPaid: (_s, r) => { r.writeHead(code, { "content-type": "application/json", ...settled }); r.end("[".repeat(12000) + "]".repeat(12000)); } }, (out) => { onlyTreasury(); assert.ok(out.paid === "unknown" || (code === 200 && out.paid === true)); });
  await run("bad storefront does not hide a paid result", { seller: { agent: "genesis402", agent_id: 95721, storefront: 5 } }, paysQuoted);
  await run("payee sent as a list", { first: [{ ...good, payTo: [TREASURY] }] }, refused("no_base_usdc_lane"));
  // Signed payments are not forwarded by a redirect; an answer that needed no payment is not called paid.
  await run("redirect of the paid request is not followed", { onPaid: (_s, r) => { r.writeHead(307, { location: "/elsewhere" }); r.end(); } }, (out) => { assert.equal(redirected, 0, "redirect followed"); assert.equal(out.paid, "unknown"); });
  await run("free answer is not called paid", { first: "free" }, (out) => { assert.equal(signed.length, 0); assert.equal(out.paid, false); assert.equal(out.mode, "FREE"); });
  // A payer that signs something else is stopped before anything is sent.
  const rogue = await createServer({ payer: { maxUsd: 0.25, signPayment: async () => b64({ x402Version: 2, accepted: good, payload: { authorization: { to: OTHER, value: "10000" } } }) } });
  const [ra, rb] = InMemoryTransport.createLinkedPair();
  const rc = new Client({ name: "rogue", version: "1" });
  await Promise.all([rogue.connect(ra), rc.connect(rb)]);
  first = second = [good]; onPaid = pass; unpaid = 0; signed = [];
  const rr = JSON.parse((await rc.callTool({ name: "genesis402_call", arguments: { endpoint: "check-address", params: {} } })).content[0].text);
  assert.equal(rr.error, "payment_not_made"); assert.equal(signed.length, 0); console.log("ok   mismatched signature is never sent");
  await assert.rejects(createServer({ payer: { maxUsd: 1, paidFetch: fetch } }), /signPayment/); console.log("ok   old payer shape is rejected");
  // Several calls at once keep their own quotes.
  first = second = [good]; onPaid = pass; unpaid = 0; signed = []; listed = 0.01; await loadCatalog(true);
  await Promise.all([1, 2, 3].map(() => c.callTool({ name: "genesis402_call", arguments: { endpoint: "check-address", params: {} } })));
  assert.equal(signed.length, 3); assert.ok(signed.every((s) => s.value === "10000" && s.to.toLowerCase() === TREASURY));
} finally { srv.close(); srv.closeAllConnections?.(); }
if (failed) { console.log(`${failed} FAILED`); process.exit(1); }
console.log("ALL PASS: local payer signs only what it quoted");
