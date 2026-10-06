// Reviewer A's Phase 4 probes that already held, kept as regression tests (origin, redirects, re-pricing, leaks,
// PaymentRequired fidelity). Loopback fake rail only: no live rail, no keys, no payments.
import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { wrapFetchWithPaymentFromConfig } from "@x402/fetch";
import { startFakeRail, startSink, exactLanes, validPayload, decodeHeader, captureLogs, b64, SIG, PAY_TO } from "./fake-rail.mjs";

let rail, sink, core;
before(async () => { rail = await startFakeRail(); sink = await startSink(); process.env.GENESIS402_ORIGIN = rail.origin; core = await import("../core.mjs"); });
after(async () => { await rail.close(); await sink.close(); });
beforeEach(() => { rail.reset(); sink.requests.length = 0; });

async function connect(opts = { payer: null, hosted: true }) {
  const server = await core.createServer(opts);
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await server.connect(st);
  const client = new Client({ name: "regressions", version: "1" });
  await client.connect(ct);
  await client.listTools();
  return { client, close: async () => { await client.close(); await server.close(); } };
}
const ADDR = "0x0000000000000000000000000000000000000001";
const scan = (c, _meta, extra = {}) => c.callTool({ name: "genesis402_multi_chain_scan", arguments: { address: ADDR, ...extra }, ...(_meta ? { _meta } : {}) });
const all = (r) => JSON.stringify(r);
const redirectTo = (code) => (req, res) => { res.writeHead(code, { location: sink.url }); res.end(); return true; };

for (const code of [301, 302, 303, 307, 308]) {
  test(`_meta payment: a rail ${code} to another origin is refused and the target receives nothing`, async () => {
    rail.onPaid = redirectTo(code);
    const s = await connect();
    try {
      const r = await scan(s.client, { "x402/payment": validPayload(rail.origin) });
      assert.equal(r.isError, true); assert.match(r.content[0].text, /rail_redirect_refused/);
      assert.equal(sink.requests.length, 0); assert.equal(rail.paidRequests().length, 1);
      assert.equal(r._meta?.["x402/payment-response"], undefined);
    } finally { await s.close(); }
  });
  test(`legacy payment_signature: a rail ${code} is refused and the target receives nothing`, async () => {
    rail.onPaid = redirectTo(code);
    const s = await connect();
    try {
      const r = await scan(s.client, null, { payment_signature: b64(validPayload(rail.origin)) });
      assert.equal(r.isError, true); assert.equal(sink.requests.length, 0);
    } finally { await s.close(); }
  });
}

test("an unpaid-probe redirect is refused and the _meta payment is never sent anywhere", async () => {
  rail.onProbe = redirectTo(307);
  const s = await connect({ payer: null, hosted: true, quoteCacheMs: 0 });
  try {
    const r = await scan(s.client, { "x402/payment": validPayload(rail.origin) });
    assert.equal(r.isError, true); assert.equal(sink.requests.length, 0); assert.equal(rail.paidRequests().length, 0);
  } finally { await s.close(); }
});

test("local payer (@x402/fetch 2.26 signed retry): a 307 on the signed retry is not followed", async () => {
  // The stub scheme signs nothing; this exercises @x402/fetch's Request clone keeping redirect:"manual".
  const stub = { scheme: "exact", async createPaymentPayload(v, req) { return { x402Version: v, payload: { signature: SIG, authorization: { value: req.amount } } }; } };
  const paidFetch = wrapFetchWithPaymentFromConfig(fetch, { schemes: [{ network: "eip155:8453", client: stub }], spendControls: false });
  rail.onPaid = redirectTo(307);
  const s = await connect({ payer: { paidFetch, maxUsd: 1 }, hosted: false });
  try {
    const r = await scan(s.client);
    assert.equal(r.isError, true); assert.equal(sink.requests.length, 0, "the owner's signed authorization never reaches the redirect target");
    assert.equal(rail.paidRequests().length, 1);
  } finally { await s.close(); }
});

test("genesis402_call: absolute URLs and path tricks in `endpoint` never leave the rail origin (catalog loaded)", async () => {
  const s = await connect();
  try {
    for (const endpoint of [sink.url, "//" + sink.host + "/collect", "/\\" + sink.host, "../../" + sink.host, "evm-multi-chain-scan/../../x", "@" + sink.host, "evm-multi-chain-scan?x=1"]) {
      const r = await s.client.callTool({ name: "genesis402_call", arguments: { endpoint, params: { address: ADDR } }, _meta: { "x402/payment": validPayload(rail.origin) } });
      assert.equal(r.isError, true, endpoint); assert.match(r.content[0].text, /unknown_endpoint/, endpoint);
    }
    assert.equal(sink.requests.length, 0); assert.equal(rail.paidRequests().length, 0);
  } finally { await s.close(); }
});

test("the server never retries a forward on its own (rail 500 => exactly one forward)", async () => {
  rail.mode = "error500";
  const s = await connect();
  try { const r = await scan(s.client, { "x402/payment": validPayload(rail.origin) }); assert.equal(r.isError, true); assert.equal(rail.paidRequests().length, 1); }
  finally { await s.close(); }
});

test("re-priced, re-addressed and non-exact accepted lanes are refused before forwarding", async () => {
  const s = await connect();
  try {
    const base = exactLanes()[0];
    const variants = [
      { ...base, amount: "4999" }, { ...base, amount: 5000 }, { ...base, payTo: "0x00000000000000000000000000000000000000bb" },
      { ...base, asset: base.asset.toUpperCase() }, { ...base, network: "eip155:84532" }, { ...base, maxTimeoutSeconds: 3000 },
      { ...base, extra: { name: "USD Coin" } }, { ...base, scheme: "upto" }, { ...base, scheme: "memo-transfer" }
    ];
    for (const accepted of variants) {
      const r = await scan(s.client, { "x402/payment": validPayload(rail.origin, accepted) });
      assert.equal(r.isError, true, JSON.stringify(accepted));
    }
    assert.equal(rail.paidRequests().length, 0);
  } finally { await s.close(); }
});

test("by design: an accepted.extra superset matches (reference findMatchingRequirements rule) and is forwarded verbatim", async () => {
  const s = await connect();
  try {
    const acc = { ...exactLanes()[0], extra: { ...exactLanes()[0].extra, injected: "x" } };
    await scan(s.client, { "x402/payment": validPayload(rail.origin, acc) });
    assert.equal(rail.paidRequests().length, 1);
    assert.equal(decodeHeader(rail.paidRequests()[0].headers["payment-signature"]).accepted.extra.injected, "x");
  } finally { await s.close(); }
});

test("by design: the MCP layer checks structure only; an inner authorization.value is left for the rail to enforce", async () => {
  const s = await connect();
  try {
    await scan(s.client, { "x402/payment": validPayload(rail.origin, exactLanes()[0], { value: "1" }) });
    assert.equal(rail.paidRequests().length, 1);
    assert.equal(decodeHeader(rail.paidRequests()[0].headers["payment-signature"]).payload.authorization.value, "1");
  } finally { await s.close(); }
});

test("no payload, signature or nonce in any result, structuredContent, _meta or log on invalid, mismatched, rejected and error paths", async () => {
  const s = await connect();
  const cap = captureLogs();
  const marker = SIG.slice(2, 50); const nonceMarker = "c4".repeat(20);
  try {
    const outs = [];
    outs.push(await scan(s.client, { "x402/payment": { ...validPayload(rail.origin), x402Version: 1 } }));
    outs.push(await scan(s.client, { "x402/payment": validPayload(rail.origin, { ...exactLanes()[0], amount: "1" }) }));
    for (const mode of ["settlement_failed", "error500", "settlement_pending", "owed", "ok"]) { rail.mode = mode; outs.push(await scan(s.client, { "x402/payment": validPayload(rail.origin) })); }
    for (const r of outs) { assert.ok(!all(r).includes(marker), all(r).slice(0, 300)); assert.ok(!all(r).includes(nonceMarker)); }
  } finally { cap.restore(); await s.close(); }
  assert.ok(!cap.text().includes(marker)); assert.ok(!cap.text().includes(b64(validPayload(rail.origin)).slice(0, 60)));
});

test("PaymentRequired accepts keep odd lanes byte-for-byte (Solana feePayer, numeric and nested extra)", async () => {
  const sol = { scheme: "exact", network: "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp", asset: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v", amount: "5000", payTo: "So1anaPayTo1111111111111111111111111111111", maxTimeoutSeconds: 60, extra: { feePayer: "Fee11111111111111111111111111111111111111", n: 1.5, nested: { a: [1, "2"] } } };
  rail.lanes = () => [exactLanes()[0], sol, { scheme: "memo-transfer", network: "xrpl:mainnet", asset: "XRP", amount: "1", payTo: "r1" }];
  const s = await connect();
  try {
    const r = await scan(s.client);
    assert.deepEqual(r.structuredContent.accepts, [exactLanes()[0], sol]);
    assert.deepEqual(JSON.parse(r.content[0].text).accepts, [exactLanes()[0], sol]);
    assert.deepEqual(r.structuredContent.price, { atomic: "5000", usd: 0.005, payTo: PAY_TO, network: "eip155:8453" });
  } finally { await s.close(); }
});
