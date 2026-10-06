// Review A M-7: with the manifest unavailable from boot, genesis402_call must still refuse endpoint strings that
// are not a plain path of lowercase names (^/[a-z0-9-]+(/[a-z0-9-]+)*$). Loopback only, no keys, no payments.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { isPaymentRequired } from "@x402/core/schemas";
import { startFakeRail, startSink, validPayload } from "./fake-rail.mjs";

let rail, sink, core;
before(async () => { rail = await startFakeRail(); rail.manifestStatus = 503; sink = await startSink(); process.env.GENESIS402_ORIGIN = rail.origin; core = await import("../core.mjs"); });
after(async () => { await rail.close(); await sink.close(); });

async function connect() {
  const server = await core.createServer({ payer: null, hosted: true });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await server.connect(st);
  const client = new Client({ name: "catalog-down", version: "1" }); await client.connect(ct);
  return { client, close: async () => { await client.close(); await server.close(); } };
}

test("catalog down: endpoint tricks are refused before any rail request; nothing reaches another origin", async () => {
  const s = await connect();
  try {
    assert.equal(core.catalogSize(), 0, "the manifest really is unavailable");
    const tricks = [sink.url, "//" + sink.host + "/collect", "/\\" + sink.host + "/collect", "\\\\" + sink.host, "../../../" + sink.host,
      "@" + sink.host, "%2F%2F" + sink.host, "x#@" + sink.host, "x?@" + sink.host, "evm-multi-chain-scan/../../x", "Evm-Multi-Chain-Scan",
      "evm-multi-chain-scan?x=1", "a//b", "a/", "with space", "evm_multi"];
    // Each call retries the manifest GET while it is down; anything else (validate, probe, forward) must not happen.
    const sent = () => rail.requests.filter((q) => q.path !== "/.well-known/x402").length;
    for (const endpoint of tricks) {
      const before = sent();
      const r = await s.client.callTool({ name: "genesis402_call", arguments: { endpoint, params: {} }, _meta: { "x402/payment": validPayload(rail.origin) } });
      assert.equal(r.isError, true, endpoint);
      assert.match(r.content[0].text, /bad_endpoint_name/, endpoint);
      assert.equal(sent(), before, `${endpoint}: no validate, probe or forward request`);
    }
    assert.equal(sink.requests.length, 0);
    assert.equal(rail.paidRequests().length, 0);
  } finally { await s.close(); }
});

test("catalog down: a plain endpoint name (and a nested path of names) still works", async () => {
  const s = await connect();
  try {
    const r = await s.client.callTool({ name: "genesis402_call", arguments: { endpoint: "evm-multi-chain-scan", params: { address: "0x0000000000000000000000000000000000000001" } } });
    assert.equal(r.isError, true);
    assert.ok(isPaymentRequired(r.structuredContent), r.content[0].text.slice(0, 200));
    const nested = await s.client.callTool({ name: "genesis402_call", arguments: { endpoint: "/agents/evidence-01/dossier", params: {} } });
    assert.doesNotMatch(nested.content[0].text, /bad_endpoint_name/);
  } finally { await s.close(); }
});
