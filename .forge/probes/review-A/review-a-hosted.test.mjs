// Reviewer A scratch tests (FORGE Phase 4, task 30). UNCOMMITTED. Hosted http.mjs against a loopback rail only.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import net from "node:net";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { startRail, payload, SIG } from "./review-a-helpers.mjs";

const freePort = () => new Promise((resolve) => { const s = net.createServer(); s.listen(0, "127.0.0.1", () => { const { port } = s.address(); s.close(() => resolve(port)); }); });
let rail, srv, port, logs = "";
before(async () => {
  rail = await startRail(); port = await freePort();
  const env = { ...process.env, GENESIS402_ORIGIN: rail.origin, MCP_HTTP_PORT: String(port) };
  delete env.GENESIS402_LIVE; delete env.GENESIS402_PAYER_KEY; delete env.GENESIS402_QUOTE_STYLE;
  srv = spawn(process.execPath, ["http.mjs"], { cwd: fileURLToPath(new URL("..", import.meta.url)), env, stdio: ["ignore", "pipe", "pipe"] });
  srv.stdout.on("data", (d) => { logs += d; }); srv.stderr.on("data", (d) => { logs += d; });
  await new Promise((ok, no) => { const t = setTimeout(() => no(new Error(logs)), 15000); const iv = setInterval(() => { if (logs.includes("tools over")) { clearTimeout(t); clearInterval(iv); ok(); } }, 50); });
});
after(async () => { srv.kill(); await rail.close(); });

const post = (body, raw = false) => fetch(`http://127.0.0.1:${port}/mcp`, { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream", "mcp-protocol-version": "2025-06-18" }, body: raw ? body : JSON.stringify(body) });
const call = (id, _meta, args = { address: "0x0000000000000000000000000000000000000001" }) => ({ jsonrpc: "2.0", id, method: "tools/call", params: { name: "genesis402_multi_chain_scan", arguments: args, ...(_meta ? { _meta } : {}) } });

test("oversize _meta payment (20 KiB, under the 256 KiB body cap) is refused and not forwarded", async () => {
  rail.requests.length = 0;
  const p = payload(rail.origin); p.payload.pad = "a".repeat(20 * 1024);
  const r = await post(call(1, { "x402/payment": p }));
  const j = await r.json();
  assert.equal(j.result.isError, true); assert.match(j.result.structuredContent.error, /larger than 16384/);
  assert.equal(rail.paid().length, 0);
});

test("NOTE: body over 256 KiB is cut off (socket destroyed before the 413 is written); no MCP handling, no rail request", async () => {
  rail.requests.length = 0;
  let outcome;
  try { const r = await post(JSON.stringify(call(1, { "x402/payment": { pad: "a".repeat(300 * 1024) } })), true); outcome = r.status; } catch (e) { outcome = String(e.cause?.code || e.cause?.message || e.message); }
  console.log("[review-a] oversize body outcome:", outcome);
  assert.equal(rail.requests.length, 0);
});

test("FINDING: one POSTed JSON-RPC batch fans out to N rail calls and forwards the SAME payment N times", async () => {
  rail.requests.length = 0;
  const N = 50; const p = payload(rail.origin);
  const r = await post(Array.from({ length: N }, (_, i) => call(i + 1, { "x402/payment": p })));
  const txt = await r.text();
  console.log("[review-a] batch status", r.status, "rail requests", rail.requests.length, "paid forwards", rail.paid().length, "body bytes", JSON.stringify(Array.from({ length: N }, (_, i) => call(i + 1, { "x402/payment": p }))).length);
  assert.equal(r.status, 200, txt.slice(0, 200));
  assert.equal(rail.paid().length, N, "same signed authorization forwarded N times from one HTTP request");
});

test("FINDING: unpaid batch amplification: rail requests per 256 KiB POST", async () => {
  rail.requests.length = 0;
  const one = JSON.stringify(call(1)); const N = Math.floor((250 * 1024) / (one.length + 1));
  const r = await post(Array.from({ length: N }, (_, i) => call(i + 1)));
  await r.text();
  console.log("[review-a] unpaid batch of", N, "calls => rail requests", rail.requests.length);
  assert.ok(rail.requests.length >= 2 * N);
});

test("hosted logs never contain the signature after all of the above", () => {
  assert.ok(!logs.includes(SIG.slice(2, 50)));
});
