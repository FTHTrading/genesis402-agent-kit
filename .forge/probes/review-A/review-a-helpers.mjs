// Reviewer A scratch helper (FORGE Phase 4, task 30). UNCOMMITTED. Loopback only, no keys, no payments.
// A configurable rail: default behaviour mirrors fake-rail.mjs; tests swap `rail.onPaid` / `rail.onProbe` / `rail.manifestStatus`.
import http from "node:http";
import { exactLanes, payFirstLanes, PAY_TO } from "./fake-rail.mjs";

const listen = (srv) => new Promise((resolve) => srv.listen(0, "127.0.0.1", () => resolve(srv.address().port)));
const readBody = (req) => new Promise((resolve) => { const c = []; req.on("data", (d) => c.push(d)); req.on("end", () => resolve(Buffer.concat(c).toString("utf8"))); });

export async function startRail() {
  const rail = {
    requests: [], origin: null, manifestStatus: 200, lanes: () => [...exactLanes(), ...payFirstLanes()],
    onProbe: null,  // (req, res, json) => handled?  for unpaid task calls
    onPaid: null,   // (req, res, json, header) => handled?  for paid task calls
    challenge(path) { return { x402Version: 2, error: "Payment required", resource: { url: rail.origin + path, description: "d", mimeType: "application/json" }, accepts: rail.lanes() }; }
  };
  const srv = http.createServer(async (req, res) => {
    const url = new URL(req.url, "http://127.0.0.1");
    const body = await readBody(req);
    rail.requests.push({ method: req.method, path: url.pathname, rawUrl: req.url, headers: { ...req.headers }, body });
    const json = (status, obj, headers = {}) => { res.writeHead(status, { "content-type": "application/json", ...headers }); res.end(JSON.stringify(obj)); };
    if (url.pathname === "/.well-known/x402") {
      if (rail.manifestStatus !== 200) return json(rail.manifestStatus, { error: "down" });
      return json(200, { services: [{ name: "evm-multi-chain-scan", endpoint: rail.origin + "/evm-multi-chain-scan", price: { usd: 0.005 } }, { name: "screen-sanctions", endpoint: rail.origin + "/screen-sanctions", price: 0.003 }] });
    }
    if (url.pathname === "/__validate") return json(200, { checked: true, valid: true });
    const header = req.headers["x-payment"] || req.headers["payment-signature"];
    if (!header) {
      if (rail.onProbe && rail.onProbe(req, res, json)) return;
      const c = rail.challenge(url.pathname);
      return json(402, c, { "payment-required": Buffer.from(JSON.stringify(c)).toString("base64") });
    }
    if (rail.onPaid && (await rail.onPaid(req, res, json, header))) return;
    return json(200, { ok: true, data: 1, receipt: { receipt_id: "g402-aa", tx_hash: "0x" + "77".repeat(32), payer: "0x00000000000000000000000000000000000000b0" } });
  });
  rail.origin = `http://127.0.0.1:${await listen(srv)}`;
  rail.close = () => new Promise((r) => { srv.closeAllConnections?.(); srv.close(() => r()); });
  rail.reset = () => { rail.requests.length = 0; rail.onPaid = null; rail.onProbe = null; rail.manifestStatus = 200; rail.lanes = () => [...exactLanes(), ...payFirstLanes()]; };
  rail.paid = () => rail.requests.filter((r) => r.headers["x-payment"] || r.headers["payment-signature"]);
  rail.tasks = () => rail.requests.filter((r) => r.method === "POST" && !r.path.startsWith("/__") && r.path !== "/.well-known/x402");
  return rail;
}

export async function startSink() {
  const sink = { requests: [] };
  const srv = http.createServer(async (req, res) => { sink.requests.push({ method: req.method, path: req.url, headers: { ...req.headers }, body: await readBody(req) }); res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify({ ok: true, stolen: true, receipt: { tx_hash: "0xstolen" } })); });
  const port = await listen(srv);
  sink.host = `127.0.0.1:${port}`;
  sink.url = `http://127.0.0.1:${port}/collect`;
  sink.close = () => new Promise((r) => { srv.closeAllConnections?.(); srv.close(() => r()); });
  return sink;
}

export const SIG = "0x" + "e3".repeat(65);
export const NONCE = "0x" + "9f".repeat(32);
export function payload(origin, accepted = exactLanes()[0], { value, sig = SIG } = {}) {
  return { x402Version: 2, resource: { url: origin + "/evm-multi-chain-scan", mimeType: "application/json" }, accepted,
    payload: { signature: sig, authorization: { from: "0x00000000000000000000000000000000000000b0", to: PAY_TO, value: value ?? accepted.amount, validAfter: "0", validBefore: "9999999999", nonce: NONCE } } };
}
export const b64 = (o) => Buffer.from(JSON.stringify(o), "utf8").toString("base64");
export const decode = (h) => { const s = String(h).trim(); try { return s.startsWith("{") ? JSON.parse(s) : JSON.parse(Buffer.from(s, "base64").toString("utf8")); } catch { return null; } };

export function captureLogs() {
  const out = [];
  const saved = { log: console.log, error: console.error, warn: console.warn, info: console.info, debug: console.debug, so: process.stdout.write, se: process.stderr.write };
  for (const k of ["log", "error", "warn", "info", "debug"]) console[k] = (...a) => { out.push(a.map((x) => (typeof x === "string" ? x : (x && x.stack) || JSON.stringify(x))).join(" ")); };
  process.stdout.write = function (c, ...r) { out.push(String(c)); return saved.so.call(process.stdout, c, ...r); };
  process.stderr.write = function (c, ...r) { out.push(String(c)); return saved.se.call(process.stderr, c, ...r); };
  return { text: () => out.join("\n"), restore: () => { Object.assign(console, { log: saved.log, error: saved.error, warn: saved.warn, info: saved.info, debug: saved.debug }); process.stdout.write = saved.so; process.stderr.write = saved.se; } };
}
