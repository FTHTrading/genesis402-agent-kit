// Reviewer A scratch tests (FORGE Phase 4, task 30). UNCOMMITTED. Loopback only.
// Manifest unavailable from boot (CATALOG_OK=false): genesis402_call then accepts any endpoint name.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { startRail, startSink, payload } from "./review-a-helpers.mjs";

let rail, sink, core;
before(async () => { rail = await startRail(); rail.manifestStatus = 503; sink = await startSink(); process.env.GENESIS402_ORIGIN = rail.origin; core = await import("../core.mjs"); });
after(async () => { await rail.close(); await sink.close(); });

test("catalog down: endpoint tricks stay on the configured origin (path only); sink receives nothing", async () => {
  const server = await core.createServer({ payer: null, hosted: true });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await server.connect(st);
  const client = new Client({ name: "review-a", version: "1" }); await client.connect(ct);
  assert.equal(core.catalogSize(), 0);
  const tricks = [sink.url, "//" + sink.host + "/collect", "/\\\\" + sink.host + "/collect", "\\\\" + sink.host, "../../../" + sink.host, "@" + sink.host, "%2F%2F" + sink.host, "x#@" + sink.host, "x?@" + sink.host];
  const seen = [];
  for (const endpoint of tricks) {
    const before = rail.requests.length;
    const r = await client.callTool({ name: "genesis402_call", arguments: { endpoint, params: {} }, _meta: { "x402/payment": payload(rail.origin) } });
    seen.push([endpoint, rail.tasks().slice(-2).map((q) => q.rawUrl).join(","), r.isError ? JSON.parse(r.content[0].text).error ?? "err" : "ok"]);
  }
  for (const s of seen) console.log("[review-a]", JSON.stringify(s));
  assert.equal(sink.requests.length, 0, "nothing reaches another origin");
  console.log("[review-a] paid forwards on rail origin:", rail.paid().length);
  await client.close(); await server.close();
});
