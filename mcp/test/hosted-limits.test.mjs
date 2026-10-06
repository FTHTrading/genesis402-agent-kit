// Hosted streamable-HTTP server limits (review A I-1, M-9). Spawns http.mjs against the loopback fake rail.
// No live rail, no keys, no payments.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import net from "node:net";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { startFakeRail, validPayload, SIG } from "./fake-rail.mjs";

const freePort = () => new Promise((resolve) => { const s = net.createServer(); s.listen(0, "127.0.0.1", () => { const { port } = s.address(); s.close(() => resolve(port)); }); });
const cwd = fileURLToPath(new URL("..", import.meta.url));

async function startHosted(rail, extraEnv = {}) {
  const port = await freePort();
  const env = { ...process.env, GENESIS402_ORIGIN: rail.origin, MCP_HTTP_PORT: String(port), ...extraEnv };
  delete env.GENESIS402_LIVE; delete env.GENESIS402_PAYER_KEY; delete env.GENESIS402_QUOTE_STYLE;
  for (const k of Object.keys(extraEnv)) if (extraEnv[k] === undefined) delete env[k];
  const proc = spawn(process.execPath, ["http.mjs"], { cwd, env, stdio: ["ignore", "pipe", "pipe"] });
  const h = { port, proc, logs: "" };
  proc.stdout.on("data", (d) => { h.logs += d; }); proc.stderr.on("data", (d) => { h.logs += d; });
  await new Promise((ok, no) => { const t = setTimeout(() => no(new Error("http.mjs did not start: " + h.logs)), 15000); const iv = setInterval(() => { if (h.logs.includes("tools over")) { clearTimeout(t); clearInterval(iv); ok(); } }, 50); });
  h.post = (body, { ip, raw = false } = {}) => fetch(`http://127.0.0.1:${port}/mcp`, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream", "mcp-protocol-version": "2025-06-18", ...(ip ? { "cf-connecting-ip": ip } : {}) },
    body: raw ? body : JSON.stringify(body)
  });
  h.stop = () => { proc.kill(); };
  return h;
}
const call = (id, _meta) => ({ jsonrpc: "2.0", id, method: "tools/call", params: { name: "genesis402_multi_chain_scan", arguments: { address: "0x0000000000000000000000000000000000000001" }, ...(_meta ? { _meta } : {}) } });
const init = (id) => ({ jsonrpc: "2.0", id, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "limits", version: "1" } } });

let rail, hosted;
before(async () => { rail = await startFakeRail(); hosted = await startHosted(rail, { MCP_RATE_LIMIT_BURST: "4", MCP_RATE_LIMIT_PER_MIN: "1" }); });
after(async () => { hosted.stop(); await rail.close(); });

test("a JSON-RPC batch is refused with -32600 and causes no rail traffic", async () => {
  rail.reset();
  const r = await hosted.post([call(1), call(2)], { ip: "10.0.0.1" });
  assert.equal(r.status, 400);
  const j = await r.json();
  assert.equal(j.jsonrpc, "2.0");
  assert.equal(j.error.code, -32600);
  assert.equal(rail.requests.length, 0);
});

test("a batch of 50 calls carrying the same payment forwards it zero times (was 50)", async () => {
  rail.reset();
  const p = validPayload(rail.origin);
  const r = await hosted.post(Array.from({ length: 50 }, (_, i) => call(i + 1, { "x402/payment": p })), { ip: "10.0.0.2" });
  assert.equal(r.status, 400);
  assert.equal(rail.paidRequests().length, 0);
});

test("per-client-IP limit: over the burst one client gets 429 with Retry-After; another client is unaffected", async () => {
  const statuses = [];
  for (let i = 0; i < 6; i++) { const r = await hosted.post(init(i + 1), { ip: "10.0.0.3" }); statuses.push(r.status); await r.arrayBuffer(); }
  assert.deepEqual(statuses.slice(0, 4), [200, 200, 200, 200]);
  assert.equal(statuses[4], 429);
  const limited = await hosted.post(init(99), { ip: "10.0.0.3" });
  assert.equal(limited.status, 429);
  assert.ok(Number(limited.headers.get("retry-after")) >= 1);
  const j = await limited.json();
  assert.equal(j.jsonrpc, "2.0");
  assert.match(j.error.message, /rate/i);
  const other = await hosted.post(init(100), { ip: "10.0.0.4" });
  assert.equal(other.status, 200);
});

test("a rate-limited request never reaches the rail", async () => {
  for (let i = 0; i < 6; i++) await (await hosted.post(init(i + 1), { ip: "10.0.0.5" })).arrayBuffer();
  rail.reset();
  const r = await hosted.post(call(7, { "x402/payment": validPayload(rail.origin) }), { ip: "10.0.0.5" });
  assert.equal(r.status, 429);
  assert.equal(rail.requests.length, 0);
});

test("a body over 256 KiB gets an HTTP 413 answer (not a cut connection) and no rail request", async () => {
  rail.reset();
  const r = await hosted.post(JSON.stringify(call(1, { "x402/payment": { pad: "a".repeat(300 * 1024) } })), { ip: "10.0.0.6", raw: true });
  assert.equal(r.status, 413);
  await r.arrayBuffer();
  assert.equal(rail.requests.length, 0);
});

test("an oversize _meta payment (20 KiB, under the body cap) is refused and not forwarded", async () => {
  rail.reset();
  const p = validPayload(rail.origin); p.payload.pad = "a".repeat(20 * 1024);
  const r = await hosted.post(call(1, { "x402/payment": p }), { ip: "10.0.0.7" });
  const j = await r.json();
  assert.equal(j.result.isError, true);
  assert.match(j.result.structuredContent.error, /larger than 16384/);
  assert.equal(rail.paidRequests().length, 0);
});

test("the hosted process never logs the signature", () => {
  assert.ok(!hosted.logs.includes(SIG.slice(2, 50)));
});

// The default refills 60 a minute (1 per second), so a few extra requests may pass while the loop runs.
async function burstStatuses(h, ip, n = 45) {
  const statuses = [];
  for (let i = 0; i < n; i++) { const r = await h.post(init(i + 1), { ip }); statuses.push(r.status); await r.arrayBuffer(); if (r.status === 429) break; }
  return statuses;
}
test("default per-IP limit is a burst of 30 (then 429), with no configuration", async () => {
  const r2 = await startFakeRail();
  const h = await startHosted(r2, { MCP_RATE_LIMIT_BURST: undefined, MCP_RATE_LIMIT_PER_MIN: undefined });
  try {
    const statuses = await burstStatuses(h, "10.9.9.9");
    assert.ok(statuses.slice(0, 30).every((s) => s === 200), statuses.join(","));
    assert.equal(statuses.at(-1), 429, statuses.join(","));
    assert.ok(statuses.length <= 36, "the burst is about 30, not unlimited: " + statuses.length);
  } finally { h.stop(); await r2.close(); }
});

test("an invalid limit configuration never disables the limit (falls back to the default)", async () => {
  const r2 = await startFakeRail();
  const h = await startHosted(r2, { MCP_RATE_LIMIT_BURST: "0", MCP_RATE_LIMIT_PER_MIN: "abc" });
  try {
    const statuses = await burstStatuses(h, "10.9.9.8");
    assert.equal(statuses.at(-1), 429, statuses.join(","));
    assert.ok(statuses.length <= 36, "fell back to the default burst: " + statuses.length);
  } finally { h.stop(); await r2.close(); }
});
