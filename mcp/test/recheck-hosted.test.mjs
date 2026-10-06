// Re-review of the task 30 fixes (.forge/recheck-c01ce6a..36cb172.md): hosted streamable-HTTP limits, converted to
// tests that assert the SAFE behaviour. Spawns http.mjs against the loopback fake rail. No live rail, keys or payments.
// "KNOWN LIMITATION" tests document a behaviour that is out of this server's reach (see the test name).
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import net from "node:net";
import http from "node:http";
import { readFileSync } from "node:fs";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { startFakeRail, validPayload, SIG, NONCE, SETTLE_TICKET, OWED_TICKET } from "./fake-rail.mjs";

const freePort = () => new Promise((resolve) => { const s = net.createServer(); s.listen(0, "127.0.0.1", () => { const { port } = s.address(); s.close(() => resolve(port)); }); });
const cwd = fileURLToPath(new URL("..", import.meta.url));
const ADDR = "0x0000000000000000000000000000000000000001";

async function startHosted(rail, extraEnv = {}) {
  const port = await freePort();
  const env = { ...process.env, GENESIS402_ORIGIN: rail.origin, MCP_HTTP_PORT: String(port), ...extraEnv };
  delete env.GENESIS402_LIVE; delete env.GENESIS402_PAYER_KEY; delete env.GENESIS402_QUOTE_STYLE;
  const proc = spawn(process.execPath, ["http.mjs"], { cwd, env, stdio: ["ignore", "pipe", "pipe"] });
  const h = { port, proc, logs: "" };
  proc.stdout.on("data", (d) => { h.logs += d; }); proc.stderr.on("data", (d) => { h.logs += d; });
  await new Promise((ok, no) => { const t = setTimeout(() => no(new Error("http.mjs did not start: " + h.logs)), 15000); const iv = setInterval(() => { if (h.logs.includes("tools over")) { clearTimeout(t); clearInterval(iv); ok(); } }, 50); });
  // raw request so we control method, headers and body exactly (fetch refuses a GET body)
  h.raw = (method, path, headers, body) => new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port, method, path, headers, agent: false }, (res) => { let d = ""; res.on("data", (c) => { d += c; }); res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, body: d })); });
    req.on("error", reject); if (body !== undefined) req.write(body); req.end();
  });
  h.stop = () => { proc.kill(); };
  return h;
}
const call = (id, _meta) => ({ jsonrpc: "2.0", id, method: "tools/call", params: { name: "genesis402_multi_chain_scan", arguments: { address: ADDR }, ...(_meta ? { _meta } : {}) } });
const H = (extra = {}) => ({ "content-type": "application/json", accept: "application/json, text/event-stream", "mcp-protocol-version": "2025-06-18", ...extra });

let rail, hosted;
before(async () => { rail = await startFakeRail(); hosted = await startHosted(rail, { MCP_RATE_LIMIT_BURST: "3", MCP_RATE_LIMIT_PER_MIN: "1" }); });
after(async () => { hosted.stop(); await rail.close(); });

let ipSeq = 0; const freshIp = () => `10.9.${Math.floor(ipSeq / 250)}.${(ipSeq++ % 250) + 1}`;

test("batch refusal holds for every body/Accept variant (JSON, SSE accept, whitespace, BOM, text/plain, event-stream content-type)", async () => {
  rail.reset();
  const p = validPayload(rail.origin);
  const batch = JSON.stringify([call(1, { "x402/payment": p }), call(2, { "x402/payment": p })]);
  const variants = [
    ["json accept", H(), batch],
    ["sse-only accept", H({ accept: "text/event-stream" }), batch],
    ["leading whitespace", H(), "\n\t  " + batch],
    ["BOM", H(), "﻿" + batch],
    ["text/plain", H({ "content-type": "text/plain" }), batch],
    ["event-stream content-type", H({ "content-type": "text/event-stream" }), batch],
    ["sse framed body", H({ "content-type": "text/event-stream" }), "data: " + batch + "\n\n"],
    ["chunked", { ...H(), "transfer-encoding": "chunked" }, batch],
    ["query string path", H(), batch, "/mcp?x=1"]
  ];
  const out = {};
  for (const [label, headers, body, path] of variants) {
    const r = await hosted.raw("POST", path || "/mcp", { ...headers, "cf-connecting-ip": freshIp() }, body);
    out[label] = r.status;
    assert.ok(r.status === 400, `${label}: ${r.status} ${r.body.slice(0, 120)}`);
  }
  assert.equal(rail.taskRequests().length, 0, "no rail traffic from any batch variant");
});

test("GET /mcp with Accept: text/event-stream (with and without a batch body) is 405, never processed; other methods too", async () => {
  rail.reset();
  const batch = JSON.stringify([call(1), call(2)]);
  for (const accept of ["text/event-stream", "application/json, text/event-stream"]) {
    const r0 = await hosted.raw("GET", "/mcp", { accept, "cf-connecting-ip": freshIp() });
    assert.equal(r0.status, 405, accept + " (no body)");
    let st; try { st = (await hosted.raw("GET", "/mcp", { accept, "content-type": "application/json", "cf-connecting-ip": freshIp() }, batch)).status; } catch (e) { st = e.code; }
    assert.ok(st === 405 || st === "ECONNRESET", accept + " with body: " + st);
  }
  // A GET whose Accept does not mention text/event-stream is the health document: no JSON-RPC processing.
  const h = await hosted.raw("GET", "/mcp", { accept: "TEXT/EVENT-STREAM" });
  assert.equal(h.status, 200); assert.match(h.body, /holds_keys/);
  for (const m of ["PUT", "DELETE", "PATCH"]) { let st; try { st = (await hosted.raw(m, "/mcp", { ...H(), "cf-connecting-ip": freshIp() }, batch)).status; } catch (e) { st = e.code; } assert.ok(st === 405 || st === "ECONNRESET", m + ": " + st); }
  assert.equal((await hosted.raw("POST", "/mcp/", H({ "cf-connecting-ip": freshIp() }), batch)).status, 404, "/mcp/ is not the endpoint");
  assert.equal(rail.taskRequests().length, 0);
});

test("http.mjs binds 127.0.0.1 only (source + not reachable on a non-loopback interface)", async () => {
  const src = readFileSync(new URL("../http.mjs", import.meta.url), "utf8");
  assert.match(src, /\.listen\(PORT, "127\.0\.0\.1"/);
  const nets = (await import("node:os")).networkInterfaces();
  const ext = Object.values(nets).flat().find((n) => n && n.family === "IPv4" && !n.internal);
  if (!ext) return; // no external interface on this box
  const ok = await new Promise((resolve) => { const s = net.connect({ host: ext.address, port: hosted.port }); s.on("connect", () => { s.destroy(); resolve(true); }); s.on("error", () => resolve(false)); setTimeout(() => { s.destroy(); resolve(false); }, 1500); });
  assert.equal(ok, false, `listener reachable on ${ext.address}`);
});

test("KNOWN LIMITATION (local only): a caller that already runs on the rail host can rotate CF-Connecting-IP; without the header local callers share one bucket", async () => {
  const statuses = [];
  for (let i = 0; i < 12; i++) { const r = await hosted.raw("POST", "/mcp", H({ "cf-connecting-ip": `198.51.100.${i + 1}` }), JSON.stringify({ jsonrpc: "2.0", id: i, method: "tools/list", params: {} })); statuses.push(r.status); }
  assert.ok(statuses.every((s) => s === 200), `burst is 3 per IP; got ${statuses}`);
  // without the header every direct local caller shares the socket address bucket (127.0.0.1)
  const local = [];
  for (let i = 0; i < 5; i++) local.push((await hosted.raw("POST", "/mcp", H(), JSON.stringify({ jsonrpc: "2.0", id: i, method: "tools/list", params: {} }))).status);
  assert.ok(local.includes(429), `no-header callers share one bucket: ${local}`);
});

const list = (id) => JSON.stringify({ jsonrpc: "2.0", id, method: "tools/list", params: {} });
test("per-IP key: every address in one IPv6 /64 shares one bucket (burst 3, then 429)", async () => {
  const statuses = [];
  for (let i = 0; i < 8; i++) { const r = await hosted.raw("POST", "/mcp", H({ "cf-connecting-ip": `2001:db8:1:2::${(i + 1).toString(16)}` }), list(i)); statuses.push(r.status); }
  assert.deepEqual(statuses.slice(0, 3), [200, 200, 200]);
  assert.ok(statuses.slice(3).every((s) => s === 429), `one /64 is one client: ${statuses}`);
  // written differently (expanded, upper case, IPv4-mapped forms are separate tests) it is still the same /64
  const same = await hosted.raw("POST", "/mcp", H({ "cf-connecting-ip": "2001:DB8:1:2:0:0:0:ffff" }), list(9));
  assert.equal(same.status, 429);
  const other64 = await hosted.raw("POST", "/mcp", H({ "cf-connecting-ip": "2001:db8:1:3::1" }), list(10));
  assert.equal(other64.status, 200, "a different /64 is a different client");
});

test("per-IP key: IPv4 is the full address; whitespace and comma-list variants of one address share its bucket", async () => {
  const v = [];
  for (const ip of ["203.0.113.7", "203.0.113.7 ", " 203.0.113.7", "203.0.113.7, 1.1.1.1", "203.0.113.7,2.2.2.2"]) v.push((await hosted.raw("POST", "/mcp", H({ "cf-connecting-ip": ip }), list(1))).status);
  assert.deepEqual(v, [200, 200, 200, 429, 429]);
  assert.equal((await hosted.raw("POST", "/mcp", H({ "cf-connecting-ip": "203.0.113.8" }), list(2))).status, 200, "a neighbouring IPv4 is its own client");
  const mapped = [];
  for (let i = 0; i < 4; i++) mapped.push((await hosted.raw("POST", "/mcp", H({ "cf-connecting-ip": "::ffff:198.18.0.9" }), list(i))).status);
  assert.deepEqual(mapped, [200, 200, 200, 429], "an IPv4-mapped IPv6 address is keyed as its IPv4 address");
  assert.equal((await hosted.raw("POST", "/mcp", H({ "cf-connecting-ip": "198.18.0.9" }), list(5))).status, 429);
});

test("ticket, payload and signature never appear in hosted process output on paid/ambiguous/recovery calls", async () => {
  const p = validPayload(rail.origin);
  for (const mode of ["settlement_pending", "owed", "drop", "error500"]) {
    rail.reset(); rail.mode = mode;
    await hosted.raw("POST", "/mcp", H({ "cf-connecting-ip": freshIp() }), JSON.stringify(call(1, { "x402/payment": p })));
  }
  rail.reset();
  await hosted.raw("POST", "/mcp", H({ "cf-connecting-ip": freshIp() }), JSON.stringify(call(1, { "x402/payment": p, "genesis402/settle-ticket": SETTLE_TICKET })));
  await hosted.raw("POST", "/mcp", H({ "cf-connecting-ip": freshIp() }), JSON.stringify(call(1, { "x402/payment": p, "genesis402/settle-ticket": OWED_TICKET + "\r\n" })));
  for (const m of [SETTLE_TICKET, OWED_TICKET, SIG.slice(2, 40), NONCE.slice(2, 40)]) assert.ok(!hosted.logs.includes(m), "logged " + m.slice(0, 10));
});
