#!/usr/bin/env node
// Hosted Genesis402 MCP over streamable HTTP (stateless). Served publicly at
// https://twin.unykorn.org/mcp via the rail's /mcp proxy.
//
// This process holds NO private key and cannot spend anything. Paid tools return the
// x402 quote, or forward a payment the caller signed with their own wallet.
//
// Limits (review A I-1, M-9). The rail exempts its own egress IP from its paid-request rate limit
// (task-server.js:73, RATE_LIMIT_EXEMPT_IPS), and this server's calls to the rail leave from that IP, so this
// server enforces its own limits:
//   - one JSON-RPC request per POST: batches are refused (-32600), so one HTTP request cannot fan out;
//   - a per-client token bucket keyed on CF-Connecting-IP (set by Cloudflare in front of the rail, which
//     passes it through to this loopback listener), else the socket address. An IPv4 client is its full address;
//     an IPv6 client is its /64 (one subscriber usually holds a whole /64, so per-address keys are a free bypass).
//     Only the first entry of a comma list counts, and a value that is not an IP falls back to the socket address. MCP_RATE_LIMIT_BURST (default 30)
//     and MCP_RATE_LIMIT_PER_MIN (default 60), the same defaults as the rail's own paid-request bucket.
//     A missing, zero, negative or non-numeric value falls back to the default; the limit cannot be switched off;
//   - bodies over 256 KiB get an HTTP 413 answer (drained up to 1 MiB, then the connection is cut).
import http from "node:http";
import net from "node:net";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { createServer, loadCatalog, catalogSize, VERSION } from "./core.mjs";

const PORT = Number(process.env.MCP_HTTP_PORT || 3105);
const MAX_BODY = 256 * 1024;
const MAX_DRAIN = 1024 * 1024;
const positive = (v, fallback) => { const n = Number(v); return Number.isFinite(n) && n > 0 ? n : fallback; };
const RL_BURST = positive(process.env.MCP_RATE_LIMIT_BURST, 30);
const RL_PER_MIN = positive(process.env.MCP_RATE_LIMIT_PER_MIN, 60);
let calls = 0;

// Token bucket per client, LRU-bounded (same shape as the rail's _ops_ratelimit.cjs).
function bucket({ capacity, perMinute, maxClients = 50000 }) {
  const perMs = perMinute / 60000;
  const table = new Map();
  return function take(client) {
    const t = Date.now();
    let b = table.get(client);
    if (b) { b.tokens = Math.min(capacity, b.tokens + (t - b.at) * perMs); b.at = t; table.delete(client); }
    else b = { tokens: capacity, at: t };
    table.set(client, b);
    while (table.size > maxClients) table.delete(table.keys().next().value);
    if (b.tokens >= 1) { b.tokens -= 1; return { ok: true }; }
    return { ok: false, retryAfterSec: Math.max(1, Math.ceil((1 - b.tokens) / perMs / 1000)) };
  };
}
const take = bucket({ capacity: RL_BURST, perMinute: RL_PER_MIN });
// IPv6 address -> its 8 hextets (handles "::" and a trailing dotted IPv4).
function hextets(a) {
  a = a.toLowerCase().split("%")[0];
  const v4 = a.match(/^(.*:)(\d+)\.(\d+)\.(\d+)\.(\d+)$/);
  if (v4) { const p = v4.slice(2).map(Number); a = v4[1] + ((p[0] << 8) | p[1]).toString(16) + ":" + ((p[2] << 8) | p[3]).toString(16); }
  const [head, tail] = a.split("::");
  const h = head ? head.split(":") : [];
  const parts = tail === undefined ? h : [...h, ...Array(8 - h.length - (tail ? tail.split(":").length : 0)).fill("0"), ...(tail ? tail.split(":") : [])];
  return parts.map((x) => parseInt(x || "0", 16).toString(16));
}
// Rate-limit key for one client (re-review M-8): IPv4 full address, IPv4-mapped IPv6 as its IPv4, other IPv6 by /64.
function bucketKey(ip) {
  const mapped = ip.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/i);
  if (mapped) return mapped[1];
  if (net.isIPv4(ip)) return ip;
  if (net.isIPv6(ip)) return hextets(ip).slice(0, 4).join(":") + "::/64";
  return ip.slice(0, 64);
}
const clientKey = (req) => {
  const first = String(req.headers["cf-connecting-ip"] || "").split(",")[0].trim();
  return bucketKey(net.isIP(first) ? first : String(req.socket.remoteAddress || "unknown"));
};

function readBody(req) {
  return new Promise((resolve, reject) => {
    let n = 0; let tooLarge = false; let done = false; const chunks = [];
    const finish = (fn, v) => { if (!done) { done = true; fn(v); } };
    req.on("data", (c) => {
      n += c.length;
      if (n > MAX_DRAIN) { finish(reject, Object.assign(new Error("too_large"), { code: 413, cut: true })); req.destroy(); return; }
      if (n > MAX_BODY) { tooLarge = true; chunks.length = 0; return; } // keep draining so the 413 can be read
      chunks.push(c);
    });
    req.on("end", () => {
      if (tooLarge) return finish(reject, Object.assign(new Error("too_large"), { code: 413 }));
      try { finish(resolve, chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : undefined); }
      catch { finish(reject, Object.assign(new Error("bad_json"), { code: 400, rpc: -32700 })); }
    });
    req.on("error", (e) => finish(reject, e));
    req.on("close", () => finish(reject, Object.assign(new Error("closed"), { cut: true })));
  });
}
const rpcError = (res, status, code, message, headers = {}) => {
  if (res.headersSent || res.destroyed) return;
  res.writeHead(status, { "content-type": "application/json", ...headers });
  res.end(JSON.stringify({ jsonrpc: "2.0", error: { code, message }, id: null }));
};

http.createServer(async (req, res) => {
  const url = new URL(req.url, "http://localhost");
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Headers", "content-type, mcp-session-id, mcp-protocol-version, accept");
  res.setHeader("Access-Control-Expose-Headers", "mcp-session-id, retry-after");
  if (req.method === "OPTIONS") { res.writeHead(204); return res.end(); }
  if (url.pathname === "/mcp/health" || (url.pathname === "/mcp" && req.method === "GET" && !String(req.headers.accept || "").includes("text/event-stream"))) {
    res.writeHead(200, { "content-type": "application/json" });
    return res.end(JSON.stringify({ ok: true, service: "genesis402-mcp (hosted)", version: VERSION, transport: "streamable-http", endpoint: "https://twin.unykorn.org/mcp", tools_backed_by_endpoints: catalogSize(), holds_keys: false, calls }));
  }
  if (url.pathname !== "/mcp") { res.writeHead(404); return res.end(); }
  if (req.method !== "POST") { res.writeHead(405, { allow: "POST, GET, OPTIONS" }); return res.end(); }
  const lim = take(clientKey(req));
  if (!lim.ok) {
    req.resume();
    return rpcError(res, 429, -32000, "Rate limited: too many requests from this address. Nothing was forwarded or charged. Retry after the time given.", { "retry-after": String(lim.retryAfterSec) });
  }
  let body;
  try { body = await readBody(req); }
  catch (e) {
    if (e.cut) return;
    if (e.code === 413) return rpcError(res, 413, -32600, "Request body larger than 256 KiB. Nothing was processed.", { connection: "close" });
    return rpcError(res, 400, e.rpc || -32600, "Request body is not valid JSON.");
  }
  // One JSON-RPC request per POST: a batch would let one HTTP request fan out to many rail calls (review A I-1).
  if (Array.isArray(body)) return rpcError(res, 400, -32600, "Invalid Request: JSON-RPC batches are not accepted by this server. Send one request per POST.");
  calls++;
  try {
    const server = await createServer({ payer: null, hosted: true });
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    res.on("close", () => { transport.close(); server.close(); });
    await server.connect(transport);
    await transport.handleRequest(req, res, body);
  } catch (e) {
    if (!res.headersSent) { res.writeHead(500, { "content-type": "application/json" }); res.end(JSON.stringify({ jsonrpc: "2.0", error: { code: -32603, message: "internal error" }, id: null })); }
  }
}).listen(PORT, "127.0.0.1", async () => { await loadCatalog(true); console.log(`[genesis402-mcp-http] 127.0.0.1:${PORT} tools over ${catalogSize()} endpoints (per-IP limit: burst ${RL_BURST}, ${RL_PER_MIN}/min)`); });
