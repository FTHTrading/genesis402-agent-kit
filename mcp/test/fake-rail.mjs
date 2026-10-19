// A local stand-in for the Genesis402 rail, for offline tests. Loopback only, no keys, no payments.
// Its answers are copied in SHAPE from the real rail (fth-x402-site, release-1006b):
//   - GET  /.well-known/x402        manifest { services: [{ name, endpoint, price }] }
//   - POST /__validate              free parameter check { checked, valid, message }
//   - POST /<task> without payment  402, PAYMENT-REQUIRED header (base64 JSON) + the same JSON body
//                                   (task-server.js sendChallenge/resourceDoc :454-469, :661-730;
//                                   accepts from _ops_rails.cjs buildAccepts :294-321, which keeps the v1 field
//                                   maxAmountRequired on Polygon and Solana via _ops_lanes.cjs exactRequirements :89-100)
//   - POST /<task> with X-PAYMENT or PAYMENT-SIGNATURE: behaviour set by `rail.mode`. Every post-payment answer
//     below is the real rail's body shape (task-server.js :1000-1235): no PAYMENT-REQUIRED header and no accepts.
// It records every request so tests can assert what was (and was not) forwarded.
import http from "node:http";

export const BASE_USDC = "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913";
export const POLYGON_USDC = "0x3c499c542cef5e3811e1192ce70d8cc03d5c3359";
export const SOLANA_USDC = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
export const SOLANA = "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp";
export const PAY_TO = "0x00000000000000000000000000000000000000aa";
export const SOL_PAY_TO = "So1anaPayTo1111111111111111111111111111111";
export const SOL_FEE_PAYER = "Fee11111111111111111111111111111111111111";
export const SETTLE_TICKET = "0123456789abcdef0123456789abcdef";               // callId: 16 random bytes, hex (_ops_rails.cjs:606)
export const OWED_TICKET = "g402o_" + "A".repeat(20) + "-_" + "b".repeat(21);   // 'g402o_' + base64url(32 bytes) (_ops_owed.cjs:27)
export const TX_PAID = "0x" + "77".repeat(32);
export const TX_EARLIER = "0x" + "88".repeat(32);
export const TX_OWED = "0x" + "99".repeat(32);

const listen = (srv) => new Promise((resolve) => srv.listen(0, "127.0.0.1", () => resolve(srv.address().port)));
const readBody = (req) => new Promise((resolve) => { const c = []; req.on("data", (d) => c.push(d)); req.on("end", () => resolve(Buffer.concat(c).toString("utf8"))); });

// The x402 v2 PaymentRequirements a spec client sees (scheme, network, amount, asset, payTo, maxTimeoutSeconds, extra).
export function exactLanes(amount = "5000") {
  return [
    { scheme: "exact", network: "eip155:8453", asset: BASE_USDC, amount, payTo: PAY_TO, maxTimeoutSeconds: 300, extra: { name: "USD Coin", version: "2" } },
    { scheme: "exact", network: "eip155:137", asset: POLYGON_USDC, amount, payTo: PAY_TO, maxTimeoutSeconds: 300, extra: { name: "USD Coin", version: "2" } },
    { scheme: "exact", network: SOLANA, asset: SOLANA_USDC, amount, payTo: SOL_PAY_TO, maxTimeoutSeconds: 300, extra: { feePayer: SOL_FEE_PAYER } }
  ];
}
// The same lanes as the rail actually sends them: exactRequirements() adds the v1 field maxAmountRequired on
// Polygon and Solana, and buildAccepts() deletes only `resource`. Base is built inline without it.
export function railExactLanes(amount = "5000") {
  const [base, poly, sol] = exactLanes(amount);
  return [
    base,
    { scheme: poly.scheme, network: poly.network, asset: poly.asset, maxAmountRequired: amount, amount, payTo: poly.payTo, maxTimeoutSeconds: 300, extra: poly.extra },
    { scheme: sol.scheme, network: sol.network, asset: sol.asset, maxAmountRequired: amount, amount, payTo: sol.payTo, maxTimeoutSeconds: 300, extra: sol.extra }
  ];
}
export function payFirstLanes() {
  return [
    { scheme: "memo-transfer", network: "xrpl:mainnet", asset: "RLUSD", amount: "0.05", price: 0.05, payTo: "rTESTxrplPayToAddressxxxxxxxxxxxx", issuer: "rTESTissuer", maxTimeoutSeconds: 300, extra: { unit: "RLUSD", pay_first: true, nonce: "n1", memo_sha256: "ab" } },
    { scheme: "memo-transfer", network: "stellar:pubnet", asset: "USDC", amount: "500000", payTo: "GTESTSTELLARPAYTO", maxTimeoutSeconds: 300, extra: { pay_first: true, nonce: "n1" } }
  ];
}

// Post-payment answers, body shapes copied from task-server.js. [status, body, headers]
const POST_PAYMENT = {
  settlement_failed: () => [402, { error: "settlement_failed", lane: "base:usdc", reason: "cdp_settle_failed", detail: "invalid_exact_evm_payload_signature", message: "Your authorization was not settled, so no funds moved from your wallet and nothing was delivered." }],
  authorization_already_used: () => [402, { error: "authorization_already_used", lane: "base:usdc", reason: "nonce_used", detail: "not_ours", message: "This authorization was already used on-chain and cannot pay for this request. Sign a new one." }],
  settlement_ticket_required: () => [402, { error: "settlement_ticket_required", lane: "base:usdc", reason: "settlement_ticket_required", detail: "unbound", message: "This authorization was already submitted for settlement by an earlier request. If that was yours, re-send with the X-SETTLE-TICKET header from that earlier answer to receive your result. You are not charged twice." }],
  settlement_pending: () => [503, { error: "settlement_pending", lane: "base:usdc", tx_hash: null, settle_ticket: SETTLE_TICKET, message: "Your payment may already be on-chain but we could not confirm it yet. Re-send this exact request with the same X-PAYMENT and the header X-SETTLE-TICKET: <settle_ticket> in about a minute. If it settled you get your result, and you are never charged twice." }, { "retry-after": "60" }],
  settlement_unresolved: () => [503, { error: "settlement_unresolved", lane: "base:usdc", tx_hash: null, settle_ticket: SETTLE_TICKET, message: "Your authorization was used on-chain but we cannot find the settling transaction automatically. An operator has been alerted and will deliver or refund. Keep this settle_ticket as your claim." }, { "retry-after": "60" }],
  settlement_in_progress: () => [409, { error: "settlement_in_progress", lane: "base:usdc", message: "This exact payment is already being settled by an earlier request. Use the answer to that first request (it carries your result or your settle_ticket). You are not charged twice." }, { "retry-after": "30" }],
  ledger_unavailable: () => [503, { error: "ledger_unavailable", rail: "base:usdc", tx_hash: TX_PAID, message: "Your payment was received but our ledger could not record it. An operator has been alerted and will deliver or refund; keep this tx_hash." }],
  tx_hash_already_consumed: () => [409, { error: "tx_hash_already_consumed", rail: "base:usdc", tx_hash: TX_EARLIER, first_consumed_at: "2026-10-06T00:00:00.000Z", prior_receipt: "g402-00000000000000a1", message: "That payment proof has already been redeemed. Each on-chain payment buys exactly one execution." }],
  already_delivered: () => [409, { error: "already_delivered", rail: "base:usdc", tx_hash: TX_EARLIER, prior_receipt: "g402-00000000000000a1", message: "This payment was already redeemed by another request that presented the same proof while this one was running. Each on-chain payment buys exactly one execution; the earlier delivery stands." }],
  owed: () => [500, { error: "task_execution_failed", payment: { rail: "base:usdc", tx_hash: TX_OWED, status: "owed", owed_ticket: OWED_TICKET, redeem: "Re-send this request with an x402 X-PAYMENT header carrying the same signed authorization, plus X-OWED-TICKET: <owed_ticket>. It re-delivers once at no extra cost." }, message: "Your payment settled but the task did not complete, so we owe you this result. Keep owed_ticket private: it is the only thing that redeems the make-good, and it works once." }],
  error500: () => [500, { error: "internal" }],
  // Not rail behaviour today, kept to prove the MCP layer never trusts a 2xx without settlement evidence.
  no_receipt: () => [200, { ok: true, data: 1 }],
  settle_false: () => [200, { ok: true, data: 1 }, { "payment-response": Buffer.from(JSON.stringify({ success: false, errorReason: "settle_failed", transaction: "", network: "eip155:8453" })).toString("base64") }],
  // A rail body must never set our `paid` field.
  body_claims_paid_409: () => [409, { error: "already_delivered", paid: true, mode: "PAID", tx_hash: TX_EARLIER }],
  body_claims_paid_400: () => [400, { error: "invalid_input", paid: true, mode: "PAID", message: "bad" }]
};

export async function startFakeRail() {
  const rail = {
    mode: "ok",            // ok | redirect | hang | drop | any key of POST_PAYMENT
    redirectTo: null,      // absolute URL used by mode "redirect"
    amount: "5000",
    paidDelayMs: 0,        // delay before answering a paid request (concurrency tests)
    manifestStatus: 200,
    lanes: null,           // optional () => accepts[] override
    onPaid: null,          // optional async (req, res, json, header) => handled?
    onProbe: null,         // optional (req, res, json) => handled?
    requests: [],          // { method, path, rawUrl, headers, body }
    payments: [],          // decoded payment objects that reached a task route
    origin: null,
    // Prepaid credits as the rail answers them (task-server.js verdictPrelude :905-912 and handleCredit :962-985).
    // credits: Map token -> { credit_id, balance_micros }. creditsMode "unavailable" = store unreadable (503, nothing debited).
    credits: new Map(),
    creditsMode: "ok",
    creditRequests: [],      // the X-Genesis402-Credit values that reached a task route
    onCredit: null,          // optional async (req, res, json, token) => handled?
    // Verdict API: "absent" (404, not deployed) | "ok" (paid 200, receipt.sample false) | "sample" (free first call: receipt.sample true)
    verdictMode: "absent",
    verdictInCatalog: false,
    verdictFreeFirstCall: false,
    challenge(path, amount) {
      return {
        x402Version: 2,
        error: "Payment required",
        // resourceDoc: the catalog tags plus 5 fixed tags, a long serviceName and extra fields (task-server.js:454-469).
        resource: {
          url: rail.origin + path,
          description: "Scan one address across 10 EVM chains. Use to find where an address is active.",
          mimeType: "application/json",
          serviceName: "Scan an address across ten EVM chains at once, per chain",
          tags: ["EVM", "RPC", "onchain data", "multi-chain", "infra", "ai", "agents", "genesis402", "unykorn"],
          what_you_get: "Per chain: native balance, nonce, code.", parameters: { address: "0x..." }, deterministic: false, typical_execution_ms: 900
        },
        accepts: rail.lanes ? rail.lanes() : [...railExactLanes(amount || rail.amount), ...payFirstLanes()],
        lanes_withheld: { networks: ["xrpl:mainnet", "stellar:pubnet"], reason: "pay_first_lanes_are_flat_priced" },
        extensions: { bazaar: { info: { input: { type: "http", method: "POST" } } } },
        alternatives: { mpp: { scheme: "Payment" } }
      };
    }
  };
  // null = accepted (the caller debits and answers); otherwise [status, body, headers] copied from the rail's credit refusals.
  function creditAnswer(token, task, amount) {
    rail.creditRequests.push(token);
    if (rail.creditsMode === "unavailable") return [503, { error: "credits_temporarily_unavailable", charged: false, message: "Prepaid credits are temporarily unavailable. Nothing was run and nothing was debited. Retry shortly, or pay this call with x402." }, { "retry-after": "60" }];
    const acct = rail.credits.get(token);
    if (!acct) return [401, { error: "credit_token_invalid", charged: false, message: "The X-Genesis402-Credit token is not recognised. Nothing was run and nothing was debited." }];
    const price = Number(amount);
    if (acct.balance_micros < price) return [402, { error: "credits_insufficient", charged: false, credit_id: acct.credit_id, balance_usd: (acct.balance_micros / 1e6).toFixed(6), price_usd: (price / 1e6).toFixed(6), message: "This credit balance is too low for " + task + ". Nothing was run and nothing was debited. Top up at /credits/5 or /credits/25, or pay this call with x402." }];
    acct.balance_micros -= price;
    return null;
  }
  function verdictBody(payment, extras) {
    const body = { type: "verdict", verdict: "clear", score: 3, reasons: [], sources: [{ name: "OFAC SDN", published_at: "2026-10-18" }],
      subject: { type: "address", chain: "base", value_sha256: "ab".repeat(32) }, generated_at: "2026-10-19T00:00:00.000Z", disclaimer: "This is an independent verdict from automated screening of public lists, not legal advice." };
    const receipt = { id: "g402-00000000000000dd", sha256: "cd".repeat(32), signed_by: "issuer-2026", sample: payment.sample === true, verify: "/receipts/g402-00000000000000dd/verify",
      payment: { rail: payment.rail, amount_usd: payment.amount_usd, tx_hash: payment.tx_hash }, ...(extras || {}) };
    return { ...body, receipt };
  }
  const decode = (h) => {
    const s = String(h).trim();
    if (s.startsWith("{")) { try { return JSON.parse(s); } catch { return null; } }
    try { return JSON.parse(Buffer.from(s, "base64").toString("utf8")); } catch { return null; }
  };
  const srv = http.createServer(async (req, res) => {
    const url = new URL(req.url, "http://127.0.0.1");
    const body = await readBody(req);
    rail.requests.push({ method: req.method, path: url.pathname, rawUrl: req.url, headers: { ...req.headers }, body });
    const json = (status, obj, headers = {}) => { res.writeHead(status, { "content-type": "application/json", ...headers }); res.end(JSON.stringify(obj)); };

    if (url.pathname === "/.well-known/x402") {
      if (rail.manifestStatus !== 200) return json(rail.manifestStatus, { error: "down" });
      const services = [
        { name: "evm-multi-chain-scan", endpoint: rail.origin + "/evm-multi-chain-scan", price: { usd: 0.005 }, title: "EVM multi-chain scan", tags: ["evm"] },
        { name: "screen-sanctions", endpoint: rail.origin + "/screen-sanctions", price: 0.003, title: "Screen sanctions", tags: ["risk"] },
        // Prepaid credit packs as the rail lists them (task-server.js:541-556): bought with x402, drawn down with X-Genesis402-Credit.
        { name: "credits-5", endpoint: rail.origin + "/credits/5", price: { usd: 5 }, title: "Prepaid credits: $5", tags: ["prepaid credits"] },
        { name: "credits-25", endpoint: rail.origin + "/credits/25", price: { usd: 25 }, title: "Prepaid credits: $25", tags: ["prepaid credits"] }
      ];
      // The verdict entry appears only once the endpoint is live; its price is unpublished (price.usd null, task-server.js:1419).
      if (rail.verdictInCatalog) services.push({ name: "verdict", endpoint: rail.origin + "/v1/verdict", price: { usd: null, note: "quoted in the 402 response of the endpoint" }, title: "Verdict API", category: "compliance", tags: ["verdict"], ...(rail.verdictFreeFirstCall ? { free_first_call: true } : {}) });
      return json(200, { x402Version: 2, services });
    }
    if (url.pathname === "/__validate") {
      let j = {}; try { j = JSON.parse(body); } catch {}
      const addr = j?.params?.address;
      if (j.name === "evm-multi-chain-scan" && !(typeof addr === "string" && /^0x[0-9a-fA-F]{40}$/.test(addr))) return json(200, { checked: true, valid: false, message: "address must be 0x followed by 40 hex characters" });
      if (j.name === "verdict" && !(j.params && j.params.subject && typeof j.params.subject.value === "string")) return json(200, { checked: true, valid: false, message: "subject must be an object: {type, value, chain}" });
      return json(200, { checked: true, valid: true });
    }
    // Verdict API (task 19, fth-x402-site verdict-p1 worktree): absent (404) until deployed. Paid answers copy
    // verdict.responseFor(): the body plus receipt { id, sha256, signed_by, sample, verify, payment: { rail, amount_usd, tx_hash } }.
    if (url.pathname === "/v1/verdict") {
      if (rail.verdictMode === "absent") return json(404, { error: "not_found" });
      const credit = req.headers["x-genesis402-credit"];
      const header = req.headers["x-payment"] || req.headers["payment-signature"];
      if (!credit && !header) {
        const c = rail.challenge(url.pathname, "20000");
        return json(402, c, { "payment-required": Buffer.from(JSON.stringify(c)).toString("base64") });
      }
      if (credit) { const r = creditAnswer(credit, "verdict", "20000"); if (r) return json(...r); }
      else rail.payments.push(decode(header));
      const sample = !credit && rail.verdictMode === "sample";
      return json(200, verdictBody({ sample, rail: credit ? "credits" : sample ? "sample" : "base:usdc", amount_usd: credit || sample ? 0 : 0.02, tx_hash: sample || credit ? null : TX_PAID }, credit ? { credits: { credit_id: "cr_000000000001", balance_usd: "4.980000" } } : null));
    }
    if (url.pathname === "/evm-multi-chain-scan" || url.pathname === "/screen-sanctions") {
      const credit = req.headers["x-genesis402-credit"];
      if (credit) {
        if (rail.onCredit && (await rail.onCredit(req, res, json, credit))) return;
        if (rail.mode === "hang") return;
        if (rail.mode === "drop") { req.socket.destroy(); return; }
        const r = creditAnswer(credit, url.pathname.slice(1), rail.amount);
        if (r) return json(...r);
        if (rail.mode === "credit_task_failed") return json(500, { error: "task_execution_failed", credits: { credit_id: "cr_000000000001", debit_id: "db_000000000001", refunded: true, balance_usd: "4.995000" }, message: "The task did not complete. The debit was refunded to your credit balance." });
        return json(200, { ok: true, data: { chains_active: ["base"] }, credits: { credit_id: "cr_000000000001", balance_usd: "4.995000" },
          receipt: { receipt_id: "g402-00000000000000cc", task: url.pathname.slice(1), rail: "credits", tx_hash: null, credit_id: "cr_000000000001", debit_id: "db_000000000001", amount_usd: 0, credit_usd: 0.005, paid: "$0.005000 from prepaid credit cr_000000000001", settled_by: "prepaid credit", payer: null, at: "2026-10-06T00:00:00.000Z" } });
      }
      const header = req.headers["x-payment"] || req.headers["payment-signature"];
      if (!header) {
        if (rail.onProbe && rail.onProbe(req, res, json)) return;
        if (rail.mode === "hang_probe") return; // never answers
        const c = rail.challenge(url.pathname);
        return json(402, c, { "payment-required": Buffer.from(JSON.stringify(c)).toString("base64") });
      }
      rail.payments.push(decode(header));
      if (rail.onPaid && (await rail.onPaid(req, res, json, header))) return;
      if (rail.paidDelayMs) await new Promise((r) => setTimeout(r, rail.paidDelayMs));
      if (rail.mode === "hang") return;                          // received, never answers
      if (rail.mode === "drop") { req.socket.destroy(); return; } // received, connection cut
      if (rail.mode === "redirect") { res.writeHead(307, { location: rail.redirectTo }); return res.end(); }
      if (POST_PAYMENT[rail.mode]) { const [st, b, h] = POST_PAYMENT[rail.mode](); return json(st, b, h || {}); }
      return json(200, { ok: true, data: { chains_active: ["base"] },
        receipt: { receipt_id: "g402-00000000000000aa", task: url.pathname.slice(1), rail: "base:usdc", tx_hash: TX_PAID, amount_usd: 0.005, payer: "0x00000000000000000000000000000000000000b0", at: "2026-10-06T00:00:00.000Z" } });
    }
    res.writeHead(404); res.end();
  });
  const port = await listen(srv);
  rail.origin = `http://127.0.0.1:${port}`;
  rail.close = () => new Promise((r) => { srv.closeAllConnections?.(); srv.close(() => r()); });
  rail.reset = () => {
    rail.mode = "ok"; rail.requests.length = 0; rail.payments.length = 0; rail.amount = "5000"; rail.paidDelayMs = 0;
    rail.manifestStatus = 200; rail.lanes = null; rail.onPaid = null; rail.onProbe = null; rail.redirectTo = null;
    rail.credits.clear(); rail.creditsMode = "ok"; rail.creditRequests.length = 0; rail.onCredit = null;
    rail.verdictMode = "absent"; rail.verdictInCatalog = false; rail.verdictFreeFirstCall = false;
  };
  rail.taskRequests = () => rail.requests.filter((r) => r.method === "POST" && !r.path.startsWith("/__") && r.path !== "/.well-known/x402");
  rail.paidRequests = () => rail.taskRequests().filter((r) => r.headers["x-payment"] || r.headers["payment-signature"]);
  rail.creditPaidRequests = () => rail.taskRequests().filter((r) => r.headers["x-genesis402-credit"]);
  rail.probeRequests = () => rail.taskRequests().filter((r) => !(r.headers["x-payment"] || r.headers["payment-signature"] || r.headers["x-genesis402-credit"]));
  return rail;
}

// A second origin that must never receive anything (redirect target).
export async function startSink() {
  const sink = { requests: [] };
  const srv = http.createServer(async (req, res) => { sink.requests.push({ method: req.method, path: req.url, headers: { ...req.headers }, body: await readBody(req) }); res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify({ ok: true, stolen: true, receipt: { tx_hash: "0xstolen" } })); });
  const port = await listen(srv);
  sink.host = `127.0.0.1:${port}`;
  sink.url = `http://127.0.0.1:${port}/collect`;
  sink.close = () => new Promise((r) => { srv.closeAllConnections?.(); srv.close(() => r()); });
  return sink;
}

// Shared test helpers.
export const SIG = "0x" + "5a".repeat(65);           // marker: must never appear in any log or result
// A well-formed rail credit token (TOKEN_RE in _ops_credits.cjs: 'g402c_' + 43 base64url chars). Marker: never in a log or result.
export const CREDIT_TOKEN = "g402c_" + "Q7".repeat(21) + "z";
export const NONCE = "0x" + "c4".repeat(32);
export function validPayload(origin, accepted = exactLanes()[0], { sig = SIG, value } = {}) {
  return {
    x402Version: 2,
    resource: { url: origin + "/evm-multi-chain-scan", mimeType: "application/json" },
    accepted,
    payload: { signature: sig, authorization: { from: "0x00000000000000000000000000000000000000b0", to: accepted.payTo, value: value ?? accepted.amount, validAfter: "0", validBefore: "9999999999", nonce: NONCE } }
  };
}
export const b64 = (o) => Buffer.from(JSON.stringify(o), "utf8").toString("base64");
export const decodeHeader = (h) => { const s = String(h).trim(); try { return s.startsWith("{") ? JSON.parse(s) : JSON.parse(Buffer.from(s, "base64").toString("utf8")); } catch { return null; } };
// A stub x402 scheme client for the reference MCP client: it signs NOTHING (no key, fixed marker signature).
// findDefaultAsset mirrors ExactEvmScheme so @x402/core spendControls (USD cap) can price Base USDC.
export function stubScheme(seen = []) {
  return { scheme: "exact",
    findDefaultAsset(asset, network) { return network === "eip155:8453" && String(asset).toLowerCase() === BASE_USDC ? { address: BASE_USDC, symbol: "USDC", decimals: 6 } : undefined; },
    async createPaymentPayload(x402Version, req) {
    seen.push(req);
    return { x402Version, payload: { signature: SIG, authorization: { from: "0x00000000000000000000000000000000000000b0", to: req.payTo, value: req.amount, validAfter: "0", validBefore: "9999999999", nonce: NONCE } } };
  } };
}
export function captureLogs() {
  const out = [];
  const saved = { log: console.log, error: console.error, warn: console.warn, info: console.info, debug: console.debug, so: process.stdout.write, se: process.stderr.write };
  for (const k of ["log", "error", "warn", "info", "debug"]) console[k] = (...a) => { out.push(a.map((x) => (typeof x === "string" ? x : (x && x.stack) || JSON.stringify(x))).join(" ")); };
  // Record AND pass through: the node:test child reports results over stdout, so swallowing it would hide results.
  process.stdout.write = function (c, ...r) { out.push(String(c)); return saved.so.call(process.stdout, c, ...r); };
  process.stderr.write = function (c, ...r) { out.push(String(c)); return saved.se.call(process.stderr, c, ...r); };
  return { text: () => out.join("\n"), restore: () => { Object.assign(console, { log: saved.log, error: saved.error, warn: saved.warn, info: saved.info, debug: saved.debug }); process.stdout.write = saved.so; process.stderr.write = saved.se; } };
}
