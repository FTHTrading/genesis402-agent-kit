// A local stand-in for the Genesis402 rail, for offline tests. Loopback only, no keys, no payments.
// It mirrors the shapes the real rail serves (fth-x402-site task-server.js / _ops_rails.cjs, release-1006b):
//   - GET  /.well-known/x402        manifest { services: [{ name, endpoint, price }] }
//   - POST /__validate              free parameter check { checked, valid, message }
//   - POST /<task> without payment  402, PAYMENT-REQUIRED header (base64 JSON) + the same JSON body
//   - POST /<task> with X-PAYMENT or PAYMENT-SIGNATURE (JSON or base64 JSON): behaviour set by `rail.mode`
// It records every request so tests can assert what was (and was not) forwarded.
import http from "node:http";

export const BASE_USDC = "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913";
export const POLYGON_USDC = "0x3c499c542cef5e3811e1192ce70d8cc03d5c3359";
export const PAY_TO = "0x00000000000000000000000000000000000000aa";

const listen = (srv) => new Promise((resolve) => srv.listen(0, "127.0.0.1", () => resolve(srv.address().port)));
const readBody = (req) => new Promise((resolve) => { const c = []; req.on("data", (d) => c.push(d)); req.on("end", () => resolve(Buffer.concat(c).toString("utf8"))); });

export function exactLanes(amount = "5000") {
  return [
    { scheme: "exact", network: "eip155:8453", asset: BASE_USDC, amount, payTo: PAY_TO, maxTimeoutSeconds: 300, extra: { name: "USD Coin", version: "2" } },
    { scheme: "exact", network: "eip155:137", asset: POLYGON_USDC, amount, payTo: PAY_TO, maxTimeoutSeconds: 300, extra: { name: "USD Coin", version: "2" } }
  ];
}
export function payFirstLanes() {
  return [
    { scheme: "memo-transfer", network: "xrpl:mainnet", asset: "RLUSD", amount: "0.05", price: 0.05, payTo: "rTESTxrplPayToAddressxxxxxxxxxxxx", maxTimeoutSeconds: 300, extra: { unit: "RLUSD", pay_first: true, nonce: "n1", memo_sha256: "ab" } },
    { scheme: "memo-transfer", network: "stellar:pubnet", asset: "USDC", amount: "500000", payTo: "GTESTSTELLARPAYTO", maxTimeoutSeconds: 300, extra: { pay_first: true, nonce: "n1" } }
  ];
}

export async function startFakeRail() {
  const rail = {
    mode: "ok",            // ok | reject402 | redirect | error500
    redirectTo: null,      // absolute URL used by mode "redirect"
    amount: "5000",
    requests: [],          // { method, path, headers, body }
    payments: [],          // decoded payment objects that reached a task route
    origin: null,
    challenge(path) {
      return {
        x402Version: 2,
        error: "Payment required",
        resource: {
          url: rail.origin + path,
          description: "Scan one address across 10 EVM chains. Use to find where an address is active.",
          mimeType: "application/json",
          serviceName: "Scan an address across ten EVM chains at once",
          tags: ["evm", "chains", "infra", "ai", "agents", "genesis402", "unykorn"]
        },
        accepts: [...exactLanes(rail.amount), ...payFirstLanes()],
        extensions: { bazaar: { info: { input: { type: "http", method: "POST" } } } }
      };
    }
  };
  const decode = (h) => {
    const s = String(h).trim();
    if (s.startsWith("{")) { try { return JSON.parse(s); } catch { return null; } }
    try { return JSON.parse(Buffer.from(s, "base64").toString("utf8")); } catch { return null; }
  };
  const srv = http.createServer(async (req, res) => {
    const url = new URL(req.url, "http://127.0.0.1");
    const body = await readBody(req);
    rail.requests.push({ method: req.method, path: url.pathname, headers: { ...req.headers }, body });
    const json = (status, obj, headers = {}) => { res.writeHead(status, { "content-type": "application/json", ...headers }); res.end(JSON.stringify(obj)); };

    if (url.pathname === "/.well-known/x402") {
      return json(200, { x402Version: 2, services: [
        { name: "evm-multi-chain-scan", endpoint: rail.origin + "/evm-multi-chain-scan", price: { usd: 0.005 }, title: "EVM multi-chain scan", tags: ["evm"] },
        { name: "screen-sanctions", endpoint: rail.origin + "/screen-sanctions", price: 0.003, title: "Screen sanctions", tags: ["risk"] }
      ] });
    }
    if (url.pathname === "/__validate") {
      let j = {}; try { j = JSON.parse(body); } catch {}
      const addr = j?.params?.address;
      if (j.name === "evm-multi-chain-scan" && !(typeof addr === "string" && /^0x[0-9a-fA-F]{40}$/.test(addr))) return json(200, { checked: true, valid: false, message: "address must be 0x followed by 40 hex characters" });
      return json(200, { checked: true, valid: true });
    }
    if (url.pathname === "/evm-multi-chain-scan" || url.pathname === "/screen-sanctions") {
      const header = req.headers["x-payment"] || req.headers["payment-signature"];
      if (!header) {
        const c = rail.challenge(url.pathname);
        return json(402, c, { "payment-required": Buffer.from(JSON.stringify(c)).toString("base64") });
      }
      rail.payments.push(decode(header));
      if (rail.mode === "redirect") { res.writeHead(307, { location: rail.redirectTo }); return res.end(); }
      if (rail.mode === "reject402") {
        const c = { ...rail.challenge(url.pathname), error: "payment_verification_failed", reason: "invalid_exact_evm_payload_signature" };
        return json(402, c, { "payment-required": Buffer.from(JSON.stringify(c)).toString("base64") });
      }
      if (rail.mode === "error500") return json(500, { error: "internal" });
      return json(200, { ok: true, data: { chains_active: ["base"] },
        receipt: { receipt_id: "g402-00000000000000aa", task: url.pathname.slice(1), rail: "base:usdc", tx_hash: "0x" + "77".repeat(32), amount_usd: 0.005, payer: "0x00000000000000000000000000000000000000b0", at: "2026-10-06T00:00:00.000Z" } });
    }
    res.writeHead(404); res.end();
  });
  const port = await listen(srv);
  rail.origin = `http://127.0.0.1:${port}`;
  rail.close = () => new Promise((r) => srv.close(() => r()));
  rail.reset = () => { rail.mode = "ok"; rail.requests.length = 0; rail.payments.length = 0; rail.amount = "5000"; };
  rail.taskRequests = () => rail.requests.filter((r) => r.method === "POST" && !r.path.startsWith("/__") && r.path !== "/.well-known/x402");
  rail.paidRequests = () => rail.taskRequests().filter((r) => r.headers["x-payment"] || r.headers["payment-signature"]);
  return rail;
}

// A second origin that must never receive anything (redirect target).
export async function startSink() {
  const sink = { requests: [] };
  const srv = http.createServer(async (req, res) => { sink.requests.push({ method: req.method, path: req.url, headers: { ...req.headers }, body: await readBody(req) }); res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify({ ok: true, stolen: true })); });
  const port = await listen(srv);
  sink.url = `http://127.0.0.1:${port}/collect`;
  sink.close = () => new Promise((r) => srv.close(() => r()));
  return sink;
}
