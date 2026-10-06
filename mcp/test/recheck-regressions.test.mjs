// Re-review of the task 30 fixes (.forge/recheck-c01ce6a..36cb172.md): 0.3.x and spec-client regressions, committed.
// Loopback fake rail only. The GENESIS402_LIVE=1 case uses a throwaway key generated in memory for this process:
// never funded, never written, never logged, and it signs only toward 127.0.0.1.
import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { wrapMCPClientWithPaymentFromConfig } from "@x402/mcp";
import { generatePrivateKey } from "viem/accounts";
import { startFakeRail, exactLanes, validPayload, b64, decodeHeader, stubScheme, captureLogs, SOLANA, PAY_TO, TX_PAID } from "./fake-rail.mjs";

const ADDR = "0x0000000000000000000000000000000000000001";
let rail, core;
before(async () => { rail = await startFakeRail(); process.env.GENESIS402_ORIGIN = rail.origin; core = await import("../core.mjs"); });
after(async () => { await rail.close(); });
beforeEach(() => { rail.reset(); });

async function connect(opts = {}) {
  const server = await core.createServer({ payer: null, hosted: true, ...opts });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await server.connect(st);
  const client = new Client({ name: "recheck-reg", version: "1" });
  await client.connect(ct); await client.listTools();
  return { client, server, close: async () => { await client.close(); await server.close(); } };
}
const scan = (c, args = {}, _meta) => c.callTool({ name: "genesis402_multi_chain_scan", arguments: { address: ADDR, ...args }, ...(_meta ? { _meta } : {}) });

for (const network of ["eip155:8453", "eip155:137", SOLANA]) {
  test(`reference @x402/mcp client pays a ${network}-only payer end to end (real rail lane shapes incl. maxAmountRequired)`, async () => {
    const s = await connect();
    const seen = [];
    const x = wrapMCPClientWithPaymentFromConfig(s.client, { schemes: [{ network, client: stubScheme(seen) }], spendControls: false });
    try {
      const r = await x.callTool("genesis402_multi_chain_scan", { address: ADDR });
      assert.notEqual(r.isError, true, r.content[0].text.slice(0, 200));
      assert.equal(r.paymentMade, true);
      assert.equal(r.paymentResponse?.success, true);
      assert.equal(r.paymentResponse?.transaction, TX_PAID);
      assert.equal(r.paymentResponse?.network, network);
      assert.equal(seen.length, 1);
      const fwd = rail.paidRequests();
      assert.equal(fwd.length, 1);
      assert.equal(decodeHeader(fwd[0].headers["payment-signature"]).accepted.network, network);
    } finally { await s.close(); }
  });
}

test("legacy payment_signature (base64 and raw JSON) still forwards and returns PAID with settlement", async () => {
  const s = await connect();
  try {
    for (const sig of [b64(validPayload(rail.origin)), JSON.stringify(validPayload(rail.origin))]) {
      rail.reset();
      const r = await scan(s.client, { payment_signature: sig });
      assert.notEqual(r.isError, true, r.content[0].text.slice(0, 200));
      assert.equal(r.structuredContent.mode, "PAID");
      assert.equal(r.structuredContent.paid, true);
      assert.equal(r.structuredContent.settlement.transaction, TX_PAID);
      assert.equal(rail.paidRequests().length, 1);
      assert.equal(rail.paidRequests()[0].headers["payment-signature"], sig);
    }
  } finally { await s.close(); }
});

test("GENESIS402_LIVE=1: localPayerFromEnv signs with the real ExactEvmScheme, pays a $0.005 quote, refuses one above the default $0.25 cap", async () => {
  const saved = { L: process.env.GENESIS402_LIVE, K: process.env.GENESIS402_PAYER_KEY, M: process.env.GENESIS402_MAX_USD };
  const key = generatePrivateKey();
  process.env.GENESIS402_LIVE = "1"; process.env.GENESIS402_PAYER_KEY = key; delete process.env.GENESIS402_MAX_USD;
  const cap = captureLogs();
  let payer;
  try { payer = core.localPayerFromEnv(); } finally { process.env.GENESIS402_LIVE = saved.L ?? ""; if (saved.K === undefined) delete process.env.GENESIS402_PAYER_KEY; else process.env.GENESIS402_PAYER_KEY = saved.K; if (saved.M !== undefined) process.env.GENESIS402_MAX_USD = saved.M; }
  assert.ok(payer, "payer created"); assert.equal(payer.maxUsd, 0.25);
  const s = await connect({ payer, hosted: false });
  let outText = "";
  try {
    const r = await scan(s.client);
    outText += JSON.stringify(r);
    assert.notEqual(r.isError, true, r.content[0].text.slice(0, 300));
    assert.equal(r.structuredContent.mode, "PAID");
    assert.equal(r._meta?.["x402/payment-response"]?.transaction, TX_PAID);
    const sent = decodeHeader(rail.paidRequests()[0].headers["payment-signature"] || rail.paidRequests()[0].headers["x-payment"]);
    assert.equal(sent.accepted.network, "eip155:8453");
    assert.equal(sent.payload.authorization.to.toLowerCase(), PAY_TO);
    assert.equal(sent.payload.authorization.value, "5000");
    assert.match(sent.payload.signature, /^0x[0-9a-f]{130}$/);
    rail.reset(); rail.amount = "300000"; // $0.30
    const over = await scan(s.client);
    outText += JSON.stringify(over);
    assert.equal(over.isError, true); assert.match(over.content[0].text, /price_above_cap/);
    assert.equal(rail.paidRequests().length, 0, "nothing signed or forwarded above the cap");
  } finally { cap.restore(); await s.close(); }
  assert.ok(!cap.text().includes(key.slice(2)), "key never logged");
  assert.ok(!outText.includes(key.slice(2)), "key never in a result");
  // a non-positive cap never disables the cap
  process.env.GENESIS402_LIVE = "1"; process.env.GENESIS402_PAYER_KEY = key; process.env.GENESIS402_MAX_USD = "0";
  const cap2 = captureLogs();
  try { assert.equal(core.localPayerFromEnv(), null); } finally { cap2.restore(); delete process.env.GENESIS402_LIVE; delete process.env.GENESIS402_PAYER_KEY; delete process.env.GENESIS402_MAX_USD; }
  assert.ok(!cap2.text().includes(key.slice(2)));
});

test("free tools unchanged: genesis402_catalog lists the manifest; genesis402_receipt maps a 404 without charging", async () => {
  const s = await connect();
  try {
    const c = await s.client.callTool({ name: "genesis402_catalog", arguments: { filter: "evm" } });
    assert.notEqual(c.isError, true);
    assert.equal(c.structuredContent.matched, 1);
    assert.equal(c.structuredContent.endpoints[0].name, "evm-multi-chain-scan");
    assert.match(c.structuredContent.payer_mode, /HOSTED/);
    const r = await s.client.callTool({ name: "genesis402_receipt", arguments: { receipt_id: "g402-unknown" } });
    assert.equal(r.isError, true); assert.match(r.content[0].text, /404/);
    assert.equal(rail.taskRequests().length, 0, "no task route touched by free tools");
  } finally { await s.close(); }
});
