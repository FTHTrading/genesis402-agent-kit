// Genesis402 MCP core: the x402 rail at https://twin.unykorn.org as MCP tools.
// Used by BOTH transports:
//   - index.mjs  : stdio (npx genesis402-mcp). Can pay itself with GENESIS402_PAYER_KEY + GENESIS402_LIVE=1.
//   - http.mjs   : hosted streamable-HTTP endpoint (https://twin.unykorn.org/mcp). Holds NO key, ever.
//                  It answers an unpaid call with an x402 PaymentRequired, and forwards a payment the CALLER
//                  signed (x402 MCP transport `_meta["x402/payment"]`, or the 0.3.x `payment_signature`
//                  argument), so the caller's wallet always pays for itself.
//
// Safe by default:
//   - Without a payment, a paid tool only returns the price (x402 PaymentRequired). Nothing is signed.
//   - The server sets the price. This client never does; it only decides whether to accept it.
//   - Prices and paths come from the live /.well-known/x402 manifest, never hardcoded.
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { wrapFetchWithPaymentFromConfig, decodePaymentResponseHeader } from "@x402/fetch";
import { ExactEvmScheme } from "@x402/evm";
import { privateKeyToAccount } from "viem/accounts";
import { isPaymentPayload } from "@x402/core/schemas";
import { createHash } from "node:crypto";
import { AsyncLocalStorage } from "node:async_hooks";

export const VERSION = "0.4.0";
const ORIGIN = (process.env.GENESIS402_ORIGIN || "https://twin.unykorn.org").replace(/\/$/, "");
const BASE = "eip155:8453";
const BASE_USDC = "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913";
// Payment headers go to this origin, so it must be https; plain http is allowed only for a loopback host (tests,
// a local rail). Refused at startup otherwise (review A M-8).
const ORIGIN_URL = new URL(ORIGIN);
if (!(ORIGIN_URL.protocol === "https:" || (ORIGIN_URL.protocol === "http:" && ["127.0.0.1", "localhost", "[::1]"].includes(ORIGIN_URL.hostname)))) {
  throw new Error(`GENESIS402_ORIGIN must use https:// (plain http:// is allowed only for a loopback host); got ${ORIGIN_URL.protocol}//${ORIGIN_URL.host}`);
}
const ORIGIN_OF = ORIGIN_URL.origin;
// With the manifest unavailable, genesis402_call accepts only a plain path of lowercase names (review A M-7).
const ENDPOINT_PATH_RE = /^\/[a-z0-9-]+(\/[a-z0-9-]+)*$/;
// x402 MCP transport keys, as specified in coinbase/x402 specs/transports-v2/mcp.md (commit dd927a26)
// and exported by the reference package @x402/mcp (MCP_PAYMENT_META_KEY, MCP_PAYMENT_RESPONSE_META_KEY).
export const PAYMENT_META_KEY = "x402/payment";
export const PAYMENT_RESPONSE_META_KEY = "x402/payment-response";
const MAX_PAYLOAD_BYTES = 16 * 1024;
// Prepaid rail credit (fth-x402-site _ops_credits.cjs: "drawn down per call with the header `X-Genesis402-Credit: g402c_…`";
// TOKEN_RE = /^g402c_[A-Za-z0-9_-]{43}$/). The token is a bearer secret: configured once, sent only to the configured
// rail origin, never logged and never echoed into a result.
export const CREDIT_HEADER = "X-Genesis402-Credit";
const CREDIT_TOKEN_RE = /^g402c_[A-Za-z0-9_-]{43}$/;
const CREDIT_TOKEN_RULE = "a rail credit token (g402c_ followed by 43 characters)";
// Endpoints this server knows the path of even when the manifest does not list them yet. The verdict endpoint
// (fth-x402-site verdict-p1 task-server.js CATALOG.verdict path '/v1/verdict') is not deployed at the time of 0.4.0.
const KNOWN_PATHS = Object.freeze({ verdict: "/v1/verdict" });
// Caller-supplied recovery ticket (the rail's settle_ticket or owed_ticket), forwarded only to the configured rail.
export const SETTLE_TICKET_META_KEY = "genesis402/settle-ticket";
// Every rail fetch has a timeout (review A I-1): 20 s for a quote (unpaid probe, /__validate, receipt lookup) and
// 60 s for a request that carries a payment (it may wait on chain settlement). The manifest GET keeps its 8 s.
export const RAIL_TIMEOUTS = Object.freeze({ quoteMs: 20000, paidMs: 60000 });

const text = (obj) => ({ content: [{ type: "text", text: typeof obj === "string" ? obj : JSON.stringify(obj, null, 2) }] });
const fail = (obj) => ({ ...text(obj), isError: true });
// Success results carry the same object twice: as structuredContent (validated
// against the tool's outputSchema) and as its JSON text for clients that only read text.
const ok = (obj) => ({ ...text(obj), structuredContent: obj });

// ---------------------------------------------------------------------------
// Live manifest (shared, refreshed every 10 minutes).
// ---------------------------------------------------------------------------
const CATALOG = new Map(); // name -> service entry from /.well-known/x402
let CATALOG_OK = false;
let loadedAt = 0;
export async function loadCatalog(force) {
  if (!force && CATALOG_OK && Date.now() - loadedAt < 10 * 60 * 1000) return;
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), 8000);
  try {
    const r = await fetch(ORIGIN + "/.well-known/x402", { signal: ctrl.signal });
    const j = await r.json();
    const next = new Map();
    for (const s of j.services || []) { const name = s.name || String(s.endpoint || "").split("/").pop(); if (name) next.set(name, s); }
    if (next.size) { CATALOG.clear(); for (const [k, v] of next) CATALOG.set(k, v); CATALOG_OK = true; loadedAt = Date.now(); }
  } catch { /* keep the previous catalog */ } finally { clearTimeout(t); }
}
export const catalogSize = () => CATALOG.size;

const priceOf = (name) => {
  const s = CATALOG.get(name); const p = s && s.price;
  if (p == null) return null;
  if (typeof p === "string" || typeof p === "number") return Number(p);
  const v = p.usd ?? p.amount ?? p.value; return v == null ? null : Number(v);
};
const priceTag = (name) => { const usd = priceOf(name); return usd == null ? "Paid (price from the live 402 quote)" : `Paid ($${usd} USDC)`; };
// The real path from the manifest. Many endpoints do not live at "/" + name
// (/v1/chat/completions, /defi/yields, /price/bitcoin ...). 0.2.0 assumed they did.
const pathOf = (name) => { const s = CATALOG.get(name); try { return s && s.endpoint ? new URL(s.endpoint).pathname : KNOWN_PATHS[name] || "/" + name; } catch { return KNOWN_PATHS[name] || "/" + name; } };
// The rail's discovery document may flag an endpoint whose first call per wallet is free (ledger class `sample`).
// Only then does a tool description say "first call free" (ADR-0022 string 12).
const sampleOffered = (name) => { const s = CATALOG.get(name); return !!(s && (s.free_first_call === true || s.first_call_free === true)); };
// Where a buyer tops up a credit: the rail's own credit-pack endpoints, read from its catalog (never typed here);
// failing that, the paths the rail's own refusal names. Links only, no amounts of our own.
function topUpLinks(railMessage) {
  const packs = [...CATALOG.values()].filter((x) => /^credits-\d+$/.test(String(x.name))).sort((a, b) => Number(a.name.slice(8)) - Number(b.name.slice(8))).map((x) => ORIGIN + pathOf(x.name));
  if (packs.length) return packs;
  return [...new Set([...String(railMessage || "").matchAll(/\/credits\/\d+/g)].map((m) => ORIGIN + m[0]))];
}

function decodeChallenge(res, body) {
  const h = res.headers.get("payment-required");
  if (h) { try { return JSON.parse(Buffer.from(h, "base64").toString("utf8")); } catch {} }
  return body && body.accepts ? body : null;
}
function baseQuote(challenge) {
  const a = (challenge?.accepts || []).find((x) => x && x.network === BASE && String(x.asset).toLowerCase() === BASE_USDC);
  if (!a) return null;
  // A rail-supplied amount that is not a plain integer string is never fed to BigInt (it would throw).
  const raw = String(a.amount ?? a.maxAmountRequired ?? "");
  if (!/^\d{1,30}$/.test(raw)) return null;
  const atomic = BigInt(raw);
  return { atomic: atomic.toString(), usd: Number(atomic) / 1e6, payTo: a.payTo, network: a.network };
}
async function preValidate(name, params, quoteMs = RAIL_TIMEOUTS.quoteMs) {
  try {
    const r = await fetch(ORIGIN + "/__validate", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name, params: params || {} }), signal: AbortSignal.timeout(quoteMs) });
    if (!r.ok) return null;
    const j = await r.json();
    return j.checked === true && j.valid === false ? j : null;
  } catch { return null; }
}

// ---------------------------------------------------------------------------
// x402 MCP transport helpers (spec: coinbase/x402 specs/transports-v2/mcp.md @ dd927a26).
// ---------------------------------------------------------------------------
// Only `exact` lanes are presented to MCP clients, and only in the x402 v2 PaymentRequirements fields
// (scheme, network, amount, asset, payTo, maxTimeoutSeconds, extra), each value copied verbatim from the
// rail's quote. The rail's Polygon and Solana lanes also carry the v1 field `maxAmountRequired`
// (_ops_lanes.cjs exactRequirements); a spec client parses requirements through the v2 schema and echoes them
// without it, so v1-only fields are neither shown nor matched (review B I-1). Pay-first lanes (scheme
// "memo-transfer", XRPL and Stellar) are never presented as exact; they stay available over HTTP only.
const V2_REQUIREMENT_FIELDS = ["scheme", "network", "amount", "asset", "payTo", "maxTimeoutSeconds", "extra"];
const clone = (v) => JSON.parse(JSON.stringify(v));
const v2Requirement = (a) => { const o = {}; for (const k of V2_REQUIREMENT_FIELDS) if (a[k] !== undefined) o[k] = clone(a[k]); return o; };
const exactAccepts = (challenge) => (Array.isArray(challenge?.accepts) ? challenge.accepts : [])
  .filter((a) => a && typeof a === "object" && a.scheme === "exact" && a.amount !== undefined)
  .map(v2Requirement);
const otherLaneNetworks = (challenge) => [...new Set((Array.isArray(challenge?.accepts) ? challenge.accepts : []).filter((a) => a && a.scheme !== "exact" && typeof a.network === "string").map((a) => a.network))];

const HOW_TO_PAY = "Pay with any x402 MCP client: sign one entry of accepts with your own wallet and call this tool again with the PaymentPayload in params._meta[\"x402/payment\"]. Settlement comes back in _meta[\"x402/payment-response\"]. The base64 PAYMENT-SIGNATURE value is also accepted as payment_signature. The hosted server holds no keys; a local server signs only when started with GENESIS402_LIVE=1 and its owner's key.";

// The spec's PaymentRequired object, plus discriminator fields (mode, paid) that keep the tool's
// outputSchema valid; x402 clients ignore fields they do not know.
function paymentRequiredObject(challenge, url, error, accepts) {
  const r = challenge?.resource && typeof challenge.resource === "object" ? challenge.resource : {};
  const resource = { url: typeof r.url === "string" && r.url ? r.url : url, mimeType: typeof r.mimeType === "string" ? r.mimeType : "application/json" };
  if (typeof r.description === "string") resource.description = r.description;
  const other = otherLaneNetworks(challenge);
  return {
    x402Version: 2, error, resource, accepts,
    mode: "PAYMENT_REQUIRED", paid: false, price: baseQuote({ accepts }),
    how_to_pay: HOW_TO_PAY,
    ...(other.length ? { pay_first_lanes_http_only: other } : {})
  };
}
// isError result carrying PaymentRequired in structuredContent and, identically, in content[0].text.
const paymentRequiredResult = (obj) => ({ content: [{ type: "text", text: JSON.stringify(obj) }], structuredContent: obj, isError: true });
function paymentRequired(challenge, url, error, extra) {
  const accepts = exactAccepts(challenge);
  if (!accepts.length) return fail({ error: "no_exact_lane", paid: false, message: "The rail quoted no x402 exact lane for this endpoint, so it cannot be paid over MCP. Nothing was charged.", pay_first_lanes_http_only: otherLaneNetworks(challenge), resource: url, ...(extra || {}) });
  return paymentRequiredResult({ ...paymentRequiredObject(challenge, url, error, accepts), ...(extra || {}) });
}

// Structural check only; the rail verifies the signature and rebuilds the amount from its own price table.
function payloadProblem(p) {
  if (!p || typeof p !== "object" || Array.isArray(p)) return "not an object";
  let size; try { size = Buffer.byteLength(JSON.stringify(p), "utf8"); } catch { return "not serialisable"; }
  if (size > MAX_PAYLOAD_BYTES) return `larger than ${MAX_PAYLOAD_BYTES} bytes`;
  if (p.x402Version !== 2) return "x402Version must be 2";
  if (!isPaymentPayload(p)) return "not an x402 v2 PaymentPayload (x402Version, accepted, payload)";
  if (p.accepted.scheme !== "exact") return "only scheme exact is payable over MCP";
  return null;
}
// Same rule as the reference server (x402ResourceServer.findMatchingRequirements), applied to the v2
// requirement fields: every field except `extra` must be deep-equal, and the quoted `extra` must be contained
// in the accepted one. Fields outside the v2 set (e.g. an echoed maxAmountRequired) take no part in the match.
const canon = (v) => (Array.isArray(v) ? v.map(canon) : v && typeof v === "object" ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, canon(v[k])])) : v);
const same = (a, b) => JSON.stringify(canon(a)) === JSON.stringify(canon(b));
const subset = (want, got) => want == null || (!!got && typeof got === "object" && Object.keys(want).every((k) => same(want[k], got[k])));
function matchAccepted(accepts, accepted) {
  const { extra: ae, ...ac } = v2Requirement(accepted);
  return accepts.find((q) => { const { extra: qe, ...qc } = q; return same(qc, ac) && subset(qe, ae); }) || null;
}
// SettleResponse for _meta["x402/payment-response"]: the rail's PAYMENT-RESPONSE header when it sends one,
// otherwise built from the paid body's receipt (the rail returns receipt.tx_hash and receipt.payer).
function settlementOf(res, body, network) {
  const pr = res.headers.get("payment-response") || res.headers.get("x-payment-response");
  if (pr) { try { const d = decodePaymentResponseHeader(pr); if (d && typeof d === "object" && "success" in d) return d; } catch {} }
  // task-server.js paid bodies carry receipt.tx_hash; the verdict response (verdict.responseFor) carries receipt.payment.tx_hash.
  const rc = objOf(body && body.receipt); const pay = objOf(rc.payment);
  const tx = typeof rc.tx_hash === "string" && rc.tx_hash ? rc.tx_hash : typeof pay.tx_hash === "string" && pay.tx_hash ? pay.tx_hash : null;
  if (tx) return { success: true, transaction: tx, network, ...(typeof rc.payer === "string" && rc.payer ? { payer: rc.payer } : {}) };
  return null;
}
// The rail's free first call (ledger class `sample`, task-server.js deliverVerdictSample): receipt.sample true,
// payment rail "sample", amount 0, no tx. Never a settlement, never a sale.
const isSampleReceipt = (body) => { const rc = objOf(body && body.receipt); return rc.sample === true || rc.rail === "sample" || objOf(rc.payment).rail === "sample"; };
const SAMPLE_NOTE = "This answer was the rail's free first call for this wallet (a sample). Nothing was settled or charged: the signed authorization was read, not submitted. It is not a sale and is not to be counted as one.";
const sampleResult = (price, body) => ok({ mode: "SAMPLE", paid: false, sample: true, payment_status: "not_charged", charged_usd: 0, price, settlement: null, sample_note: SAMPLE_NOTE, result: body });
const withPaymentResponse = (result, settle) => (settle ? { ...result, _meta: { [PAYMENT_RESPONSE_META_KEY]: settle } } : result);
const isRedirect = (res) => res.status >= 300 && res.status < 400;
const redirectRefused = (status) => fail({ error: "rail_redirect_refused", status, paid: false, message: "The rail answered with a redirect. This server never follows a redirect, so the request and any payment were not sent to another address." });
// Defense in depth: the URL a payment is sent to is always on the configured rail origin.
const railUrl = (name) => { const u = new URL(ORIGIN + pathOf(name)); if (u.origin !== ORIGIN_OF) throw new Error("endpoint path resolves outside the configured rail origin"); return u.href; };

// ---------------------------------------------------------------------------
// After a payment was forwarded (review A I-2, M-1..M-4; review B I-2, I-3).
// ---------------------------------------------------------------------------
// The rail answers a forwarded payment with one of (fth-x402-site task-server.js, release-1006b):
//   2xx with receipt                                  settled and delivered
//   402 settlement_failed (:1108)                     "no funds moved"                 -> PaymentRequired re-quote
//   402 payment_not_bound / payment_not_verified      pay-first refusals, never reached over MCP -> plain error
//   402 authorization_already_used (:1108)            spent on-chain, not credited     -> may have settled
//   402 settlement_ticket_required (:1108) / other    an earlier request submitted it  -> may have settled
//   503 settlement_pending / settlement_unresolved    with settle_ticket (:1096)       -> may have settled
//   503 ledger_unavailable with tx_hash (:1141)       received, not recorded           -> may have settled
//   503 ledger_unavailable, charged:false, no tx_hash (:1018) refused before settlement -> not charged
//   409 settlement_in_progress (:1086) / tx_hash_already_consumed (:1150) / already_delivered (:1194) -> may have settled
//   any status with tx_hash or payment.tx_hash        money moved (:1141, :1225-1228)  -> may have settled
//   400 tx_hash_invalid (:1145)                       returned after settlement        -> may have settled
//   3xx                                               reached the rail, not followed   -> may have settled
//   no answer at all after the payment left           unknown                          -> may have settled
// "May have settled" is never reported as paid:false and never carries a PaymentRequired, so an auto-paying
// client is not invited to sign a second authorization while the first may already have moved money.
const MAY_HAVE_SETTLED = "Your payment may already have been taken. Do not pay again.";
const SETTLE_TICKET_RE = /^[0-9a-fA-F]{32}$/;              // rail callId, 16 random bytes hex (_ops_rails.cjs:606, :615)
const OWED_TICKET_RE = /^g402o_[A-Za-z0-9_-]{43}$/;          // 'g402o_' + base64url(32 bytes) (_ops_owed.cjs:27)
// A caller's recovery ticket -> [header, value] the rail reads (task-server.js:1073 x-settle-ticket, :1039 x-owed-ticket).
function ticketHeader(t) {
  if (typeof t !== "string") return null;
  if (SETTLE_TICKET_RE.test(t)) return ["X-SETTLE-TICKET", t.toLowerCase()];
  if (OWED_TICKET_RE.test(t)) return ["X-OWED-TICKET", t];
  return null;
}
const str = (v, max) => (typeof v === "string" && v ? v.slice(0, max) : undefined);
const objOf = (v) => (v && typeof v === "object" && !Array.isArray(v) ? v : {});
const SAME_PAYMENT = "call this tool again with the same arguments and the SAME payment in _meta[\"x402/payment\"] (or the same payment_signature). Do not sign a new payment";
function recoveryOf(url, body, reason) {
  const b = objOf(body); const p = objOf(b.payment);
  const r = { resource: url };
  const tx = str(b.tx_hash, 100) || str(p.tx_hash, 100); if (tx) r.tx_hash = tx;
  const prior = str(b.prior_receipt, 80); if (prior) r.prior_receipt = prior;
  const msg = str(b.message, 600); if (msg) r.rail_message = msg;
  const settle = typeof b.settle_ticket === "string" && SETTLE_TICKET_RE.test(b.settle_ticket) ? b.settle_ticket.toLowerCase() : null;
  const owed = typeof p.owed_ticket === "string" && OWED_TICKET_RE.test(p.owed_ticket) ? p.owed_ticket : null;
  const http = (h) => ` Over HTTP: POST recovery.resource with the same PAYMENT-SIGNATURE and the header ${h}: <recovery.ticket>.`;
  if (settle && reason === "settlement_unresolved") {
    Object.assign(r, { ticket: settle, ticket_header: "X-SETTLE-TICKET", how_to_recover: "The rail reports that the authorization was used on-chain but the settling transaction was not found; an operator will follow up at kevan@unykorn.org. Keep recovery.ticket as your claim. Do not sign a new payment. To ask again later, " + SAME_PAYMENT + ", and add _meta[\"genesis402/settle-ticket\"] = recovery.ticket." + http("X-SETTLE-TICKET") });
  } else if (settle) {
    Object.assign(r, { ticket: settle, ticket_header: "X-SETTLE-TICKET", how_to_recover: "Wait about a minute, then " + SAME_PAYMENT + ", and add _meta[\"genesis402/settle-ticket\"] = recovery.ticket (or pass it as this tool's settle_ticket argument). The ticket is sent only to the rail, as X-SETTLE-TICKET. The rail says that if the payment settled you get your result and are not charged twice." + http("X-SETTLE-TICKET") });
  } else if (owed) {
    Object.assign(r, { ticket: owed, ticket_header: "X-OWED-TICKET", how_to_recover: "The rail reports your payment settled but the task did not complete. To get the result, " + SAME_PAYMENT + ", and add _meta[\"genesis402/settle-ticket\"] = recovery.ticket (or pass it as this tool's settle_ticket argument; it is sent to the rail as X-OWED-TICKET). The rail says it re-delivers once at no extra cost. Keep the ticket private." + http("X-OWED-TICKET") });
  } else if (reason === "settlement_in_progress" || reason === "payment_in_progress") {
    r.how_to_recover = "An earlier request carrying this same payment is still being processed. Use the answer to that earlier request: it carries your result or a recovery ticket. Do not sign a new payment.";
  } else if (reason === "already_delivered" || reason === "tx_hash_already_consumed") {
    r.how_to_recover = "The rail reports this payment was already redeemed by an earlier request" + (prior ? " (receipt recovery.prior_receipt, look it up with genesis402_receipt)" : "") + ". Do not sign a new payment for that result.";
  } else if (reason === "settlement_ticket_required") {
    r.how_to_recover = "The rail reports this authorization was already submitted by an earlier request. If that was yours, " + SAME_PAYMENT + ", and add _meta[\"genesis402/settle-ticket\"] = the settle ticket from that earlier answer.";
  } else if (reason === "rail_redirect_refused") {
    r.how_to_recover = "The rail answered the paid request with a redirect, which this server never follows, so nothing was sent to another address. The payment did reach the rail. Do not sign a new payment. Later, " + SAME_PAYMENT + ".";
  } else if (reason === "rail_unreachable") {
    r.how_to_recover = "The rail did not answer after your payment was sent, so it may have been received. Do not sign a new payment. Later, " + SAME_PAYMENT + "; if the rail then answers with a recovery ticket, follow that answer.";
  } else {
    r.how_to_recover = "Do not sign a new payment. Later, " + SAME_PAYMENT + ". Keep recovery.tx_hash if one is shown.";
  }
  return r;
}
function mayHaveSettled(url, status, reason, body) {
  const obj = { mode: "PAYMENT_UNCONFIRMED", error: reason, message: MAY_HAVE_SETTLED, rail_status: status, recovery: recoveryOf(url, body, reason), paid: "unknown", payment_status: "may_have_settled" };
  return { content: [{ type: "text", text: JSON.stringify(obj, null, 2) }], structuredContent: obj, isError: true };
}
// A recovery re-send (a ticket came with the payment) that this server will not forward: never a PaymentRequired and
// never "nothing was charged", because the earlier payment may have moved money (re-review M-5).
function recoveryRefused(url, ticketHdr, reason, detail) {
  const [header, ticket] = ticketHdr;
  const http = ` Recover over HTTP: POST recovery.resource with the same PAYMENT-SIGNATURE (base64 of the same PaymentPayload) and the header ${header}: <recovery.ticket>.`;
  const how = reason === "recovery_quote_changed"
    ? "The rail's quote for this tool changed since your earlier payment (price, pay-to address or lane), so this server will not forward that payment against the new quote. Do not sign a new payment." + http
    : `The payment sent with this recovery ticket is not a valid x402 v2 PaymentPayload (${detail}), so it was not forwarded. Send the exact payment from your earlier attempt together with the ticket. Do not sign a new payment.` + http;
  const obj = { mode: "PAYMENT_UNCONFIRMED", error: reason, message: MAY_HAVE_SETTLED, rail_status: null, recovery: { resource: url, ticket, ticket_header: header, how_to_recover: how }, paid: "unknown", payment_status: "may_have_settled" };
  return { content: [{ type: "text", text: JSON.stringify(obj, null, 2) }], structuredContent: obj, isError: true };
}
function paymentInProgress(url) {
  const obj = { mode: "PAYMENT_UNCONFIRMED", error: "payment_in_progress", message: "This exact payment is already being processed by an earlier call. " + MAY_HAVE_SETTLED, rail_status: null, recovery: recoveryOf(url, null, "payment_in_progress"), paid: "unknown", payment_status: "in_progress" };
  return { content: [{ type: "text", text: JSON.stringify(obj, null, 2) }], structuredContent: obj, isError: true };
}
// Only these rail fields reach a plain error, and our own fields are written last, so a rail body can never set
// `paid`, `mode` or a PaymentRequired shape (review A M-3).
const RAIL_FIELDS = ["error", "reason", "detail", "message", "lane", "rail"];
const railFields = (body) => { const b = objOf(body); const o = {}; for (const k of RAIL_FIELDS) { const v = str(b[k], 600); if (v) o[k] = v; } return o; };
const PAY_FIRST_REFUSALS = new Set(["payment_not_bound", "payment_not_verified"]);
const NOT_CHARGED = new Set(["signature_check_unavailable", "lane_unavailable", "registry_unreachable", "credits_temporarily_unavailable", "rate_limited"]);

// Map the rail's answer to a forwarded payment. `requote(reason)` returns the PaymentRequired re-quote for
// settlement_failed; null for the local payer (which answers with a plain error instead).
async function mapPaidAnswer(res, body, { url, network, price, requote }) {
  const b = objOf(body);
  const err = str(b.error, 80) || null;
  if (res.ok) {
    if (isSampleReceipt(body)) return sampleResult(price, body);
    const settle = settlementOf(res, body, network);
    if (settle && settle.success === true) return withPaymentResponse(ok({ mode: "PAID", paid: true, payment_status: "settled", price, settlement: settle, result: body }), settle);
    // A PAYMENT-RESPONSE with success:false on a 2xx contradicts itself: never reported as paid (review A M-1).
    if (settle) return mayHaveSettled(url, res.status, "settlement_reported_failed", null);
    // A 2xx with no receipt and no PAYMENT-RESPONSE: the result is returned, payment is unknown (review A M-2).
    return ok({ mode: "PAID_UNCONFIRMED", paid: "unknown", payment_status: "may_have_settled", message: MAY_HAVE_SETTLED + " The rail returned a result but no settlement evidence (no receipt, no PAYMENT-RESPONSE).", price, settlement: null, result: body });
  }
  const p = objOf(b.payment);
  const tx = str(b.tx_hash, 100) || str(p.tx_hash, 100);
  if (p.status === "owed" || typeof p.owed_ticket === "string") return mayHaveSettled(url, res.status, err || "task_execution_failed", body);
  if (res.status === 402) {
    if (err === "settlement_failed" && requote) return requote(`Payment not settled by the rail (settlement_failed${b.reason ? ": " + str(b.reason, 120) : ""}). The rail reports that no funds moved. Sign a new payment for this quote to retry.`);
    if (err === "settlement_failed" || PAY_FIRST_REFUSALS.has(err)) return fail({ ...railFields(body), error: err, status: 402, paid: false });
    // authorization_already_used (spent on-chain, not credited), settlement_ticket_required and anything else: the
    // authorization may have moved money, so never paid:false (ADR-0003; ADR-0001 Amendment 2).
    return mayHaveSettled(url, 402, err || "payment_rejected", body);
  }
  // An answer naming a settlement transaction means money moved, whatever the status (re-review M-1, M-2).
  if (tx || err === "tx_hash_invalid") return mayHaveSettled(url, res.status, err || "rail_error", body);
  if (res.status === 409) return mayHaveSettled(url, 409, err || "conflict", body);
  if (res.status >= 500) {
    // ledger_unavailable before settlement says charged:false and carries no tx_hash (:1018): not charged (re-review M-3).
    if (b.charged === false || NOT_CHARGED.has(err)) return fail({ ...railFields(body), status: res.status, paid: false });
    return mayHaveSettled(url, res.status, err || "rail_error", body);
  }
  return fail({ ...railFields(body), status: res.status, paid: false });
}

// One forward per signed payment at a time, in this process (review A I-1). A concurrent duplicate gets
// "payment already in progress"; a sequential re-send (recovery) is forwarded normally and the rail decides.
const INFLIGHT = new Set();
const decodeSignature = (s) => { const t = String(s).trim(); try { return t.startsWith("{") ? JSON.parse(t) : JSON.parse(Buffer.from(t, "base64").toString("utf8")); } catch { return null; } };
const paymentKey = (p) => { try { return createHash("sha256").update(typeof p === "string" ? "s:" + p : "o:" + JSON.stringify(canon(p))).digest("hex"); } catch { return null; } };

// Unpaid probe with a timeout. Every paid call gets a fresh one: a quote is never reused (re-review M-7). A stale
// quote could forward a payment for an old price, and the rail's Base relayer accepts up to 2x the price
// (_ops_settle_base.cjs:212, :326), so a stale quote after a price cut could overcharge the buyer.
async function probe(url, init, quoteMs) {
  let res;
  try { res = await fetch(url, { ...init, signal: AbortSignal.timeout(quoteMs) }); } catch { return { unreachable: true }; }
  if (isRedirect(res)) return { redirect: res.status };
  const body = await res.json().catch(() => null);
  if (res.status !== 402) return { res, body };
  return { res, body, challenge: decodeChallenge(res, body) };
}
const quoteUnreachable = () => fail({ error: "rail_unreachable", stage: "quote", paid: false, message: "The rail did not answer the price request in time. No payment was sent and nothing was charged." });

// The local payer marks, per call, whether a request carrying a payment header actually left this process, so a
// failure after that point is "may have settled" and not "payment_not_made".
const SEND_TRACK = new AsyncLocalStorage();
function trackingFetch(input, init) {
  const st = SEND_TRACK.getStore();
  if (st) {
    const h = new Headers(input instanceof Request ? input.headers : undefined);
    if (init && init.headers) new Headers(init.headers).forEach((v, k) => h.set(k, v));
    if (h.has("payment-signature") || h.has("x-payment")) {
      st.sentPayment = true;
      // Kept in memory only (never logged), so a retry can re-send this exact payment instead of signing again.
      st.header = h.has("payment-signature") ? ["PAYMENT-SIGNATURE", h.get("payment-signature")] : ["X-PAYMENT", h.get("x-payment")];
    }
  }
  return fetch(input, init);
}

// ---------------------------------------------------------------------------
// Local payer recovery (re-review I-1). In local mode calling the tool IS paying, so after an answer that says the
// payment may already have been taken, the server keeps the payment it signed (and the rail's ticket) in memory,
// keyed by the rail endpoint and the normalized arguments, for LOCAL_RECOVERY_WINDOW_MS. A retry of the same call in
// that window re-sends that exact payment (with the ticket) and never signs a new one; if the rail's quote changed
// (payTo or amount), it refuses to sign. The entry is dropped when the re-send settles, when the rail says
// settlement_failed (no money moved), or when the window ends.
// ---------------------------------------------------------------------------
export const LOCAL_RECOVERY_WINDOW_MS = 30 * 60 * 1000;
// Per payer (the payment belongs to the key that signed it): payer -> Map(key -> { header: [name, value], payTo, amount, ticketHdr, at }).
const LOCAL_ATTEMPTS = new WeakMap();
const attemptsOf = (payer) => { let m = LOCAL_ATTEMPTS.get(payer); if (!m) { m = new Map(); LOCAL_ATTEMPTS.set(payer, m); } return m; };
const localKey = (url, params) => createHash("sha256").update(url + "\n" + JSON.stringify(canon(params ?? {}))).digest("hex");
function localAttempt(payer, key, windowMs) {
  const m = attemptsOf(payer); const a = m.get(key);
  if (a && Date.now() - a.at >= windowMs) { m.delete(key); return null; }
  return a || null;
}
function rememberLocalAttempt(payer, key, entry) {
  const m = attemptsOf(payer);
  m.delete(key); m.set(key, entry);
  while (m.size > 256) m.delete(m.keys().next().value);
}
const isMayHaveSettled = (r) => r && r.isError && r.structuredContent && r.structuredContent.payment_status === "may_have_settled";
const reText = (r, sc) => ({ ...r, content: [{ type: "text", text: JSON.stringify(sc, null, 2) }], structuredContent: sc });
// Local-mode recovery wording: the agent does not hold the payment, this server does.
function withLocalRecovery(r, until) {
  const sc = r.structuredContent;
  const how = `This server kept the payment it signed for this call. Call this same tool again with the same arguments before ${until}: it re-sends that same payment${sc.recovery && sc.recovery.ticket ? " with the rail's recovery ticket" : ""} and signs nothing new. Do not pay for this call any other way.`;
  return reText(r, { ...sc, recovery: { ...(sc.recovery || {}), how_to_recover: how } });
}
const REUSE_NOTE = "This retry re-sent the payment signed for the earlier attempt; no new payment was signed.";
function withReuse(r) {
  if (r.structuredContent) return reText(r, { ...r.structuredContent, reused_payment: true, reuse_note: REUSE_NOTE });
  let o; try { o = JSON.parse(r.content[0].text); } catch { o = { message: r.content[0].text }; }
  return { ...r, content: [{ type: "text", text: JSON.stringify({ ...o, reused_payment: true, reuse_note: REUSE_NOTE }, null, 2) }] };
}
async function resendLocal(payer, url, init, prior, key, ticketHdr, challenge, quote, timeouts, windowMs) {
  const until = new Date(prior.at + windowMs).toISOString();
  const lane = exactAccepts(challenge).find((a) => a.network === BASE && String(a.asset).toLowerCase() === BASE_USDC);
  if (!lane || lane.payTo !== prior.payTo || lane.amount !== prior.amount) {
    const t = ticketHdr || prior.ticketHdr;
    const obj = { mode: "PAYMENT_UNCONFIRMED", error: "local_payment_unresolved", message: MAY_HAVE_SETTLED, rail_status: null,
      recovery: { resource: url, ...(t ? { ticket: t[1], ticket_header: t[0] } : {}), how_to_recover: `This server already signed a payment for this call and its outcome is not known. The rail's quote has changed since (price or pay-to address), so this server will not re-send that payment and will not sign a second one for this call before ${until}.` + (t ? ` To recover it over HTTP, POST recovery.resource with the same payment and the header ${t[0]}: <recovery.ticket>; the operator can help at kevan@unykorn.org.` : " The operator can help at kevan@unykorn.org.") },
      paid: "unknown", payment_status: "may_have_settled" };
    return { content: [{ type: "text", text: JSON.stringify(obj, null, 2) }], structuredContent: obj, isError: true };
  }
  const t = ticketHdr || prior.ticketHdr;
  const hk = paymentKey(decodeSignature(prior.header[1]) ?? prior.header[1]);
  if (hk && INFLIGHT.has(hk)) return paymentInProgress(url);
  if (hk) INFLIGHT.add(hk);
  try {
    let res, body = null, r;
    try { res = await fetch(url, { ...init, headers: { ...init.headers, [prior.header[0]]: prior.header[1], ...(t ? { [t[0]]: t[1] } : {}) }, signal: AbortSignal.timeout(timeouts.paidMs) }); }
    catch { res = null; }
    if (!res) r = mayHaveSettled(url, null, "rail_unreachable", null);
    else if (isRedirect(res)) r = mayHaveSettled(url, res.status, "rail_redirect_refused", null);
    else { body = await res.json().catch(() => null); r = await mapPaidAnswer(res, body, { url, network: BASE, price: quote, requote: null }); }
    const sc = r.structuredContent || {};
    if (sc.paid === true || (res && res.status === 402 && objOf(body).error === "settlement_failed")) attemptsOf(payer).delete(key);
    else if (isMayHaveSettled(r)) {
      if (sc.recovery && sc.recovery.ticket) prior.ticketHdr = [sc.recovery.ticket_header, sc.recovery.ticket];
      else if (t) prior.ticketHdr = t;
      r = withLocalRecovery(r, until);
    }
    return withReuse(r);
  } finally { if (hk) INFLIGHT.delete(hk); }
}

// payer: { paidFetch, maxUsd } for the local stdio server with its own key, or null.
// paymentSignature: an x402 v2 payment the CALLER signed (0.3.x `payment_signature` argument).
// payment: the CALLER's PaymentPayload from _meta["x402/payment"] (x402 MCP transport), or undefined.
// ticket: the caller's recovery ticket (_meta["genesis402/settle-ticket"] or settle_ticket), or undefined.
// quoteStyle: "x402" (default) answers an unpaid call with PaymentRequired; "legacy" keeps the 0.3.x QUOTE_ONLY result.
async function callPaid(name, params, { payer = null, credit = null, paymentSignature, payment, ticket, quoteStyle = "x402", timeouts = RAIL_TIMEOUTS, localRecoveryWindowMs = LOCAL_RECOVERY_WINDOW_MS } = {}) {
  let url;
  try { url = railUrl(name); } catch (e) { return fail({ error: "bad_endpoint_path", endpoint: name, message: e.message }); }
  // redirect: "manual" on every request: a payment header is never carried to another address.
  const init = { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ params }), redirect: "manual" };
  if (payment !== undefined && paymentSignature) return fail({ error: "two_payments", paid: false, message: "Send the payment once: in _meta[\"x402/payment\"] or as payment_signature, not both. Nothing was forwarded." });
  // A payment_signature goes into an HTTP header: printable ASCII only, checked BEFORE sending, never echoed (review A M-4).
  if (paymentSignature !== undefined && !(typeof paymentSignature === "string" && /^[\x20-\x7e]{1,8000}$/.test(paymentSignature))) {
    return fail({ error: "invalid_payment_signature", paid: false, message: "payment_signature must be the base64 PAYMENT-SIGNATURE value (printable ASCII, no line breaks). It was not forwarded and is not repeated here." });
  }
  let ticketHdr = null;
  if (ticket !== undefined) {
    ticketHdr = ticketHeader(ticket);
    if (!ticketHdr) return fail({ error: "invalid_recovery_ticket", paid: false, message: "A recovery ticket must be exactly the recovery.ticket value from an earlier answer (the rail's settle_ticket, 32 hex characters, or owed_ticket, g402o_...). It was not forwarded and is not repeated here." });
    // In local mode the server itself holds the payment it signed for this call, so the ticket alone is enough.
    if (payment === undefined && !paymentSignature && !(payer && localAttempt(payer, localKey(url, params), localRecoveryWindowMs))) return fail({ error: "ticket_without_payment", paid: false, message: "A recovery ticket only works together with the SAME payment you sent before: put that payment back in _meta[\"x402/payment\"] (or payment_signature). Nothing was forwarded." });
  }
  const key = payment !== undefined ? paymentKey(payment) : paymentSignature ? paymentKey(decodeSignature(paymentSignature) ?? paymentSignature) : null;
  if (key && INFLIGHT.has(key)) return paymentInProgress(url);
  if (key) INFLIGHT.add(key);
  try {
    return await callPaidOnce(name, params, url, init, { payer, credit, paymentSignature, payment, ticketHdr, quoteStyle, timeouts, localRecoveryWindowMs });
  } finally { if (key) INFLIGHT.delete(key); }
}

// A probe answer that is not a 402: a free endpoint's result, or a refusal. 404 = the endpoint is not served by this
// rail yet (the verdict endpoint before its deployment); nothing was sent with a payment or a credit.
function notAQuote(q, name, url) {
  if (q.res.ok) return ok({ mode: "FREE", paid: false, result: q.body });
  if (q.res.status === 404) return fail({ error: "not_available_yet", endpoint: name, status: 404, paid: false, message: `${new URL(url).pathname} is not available yet on this rail (404). Nothing was charged. Try again later.` });
  return fail({ ...railFields(q.body), status: q.res.status, paid: false });
}

// Send the call once with the credit header and map the rail's answer (task-server.js handleCredit):
//   200 with receipt.rail "credits" (amount_usd 0, credit_usd = price) + credits { credit_id, balance_usd }  drawn and delivered
//   401 credit_token_invalid / 402 credits_insufficient / 503 credits_temporarily_unavailable (nothing debited) -> quote-and-stop
//   5xx with credits.refunded after a debit (the rail put the draw back on the balance)                        not paid, balance restored
//   no answer, redirect, or an unexplained status after the request left                                         balance may have been drawn
async function callWithCredit(url, init, challenge, quote, credit, timeouts, stopWithQuote) {
  let res;
  try { res = await fetch(url, { ...init, headers: { ...init.headers, [CREDIT_HEADER]: credit.token }, signal: AbortSignal.timeout(timeouts.paidMs) }); }
  catch { return creditUnconfirmed(url, null, "rail_unreachable"); }
  if (isRedirect(res)) return creditUnconfirmed(url, res.status, "rail_redirect_refused");
  let body = null;
  try { body = await res.json(); } catch (e) { if (e && (e.name === "TimeoutError" || e.name === "AbortError")) return creditUnconfirmed(url, res.status, "rail_unreachable"); }
  const b = objOf(body); const err = str(b.error, 80) || null; const cr = objOf(b.credits);
  // The rail's `refunded` flag is reported as balance_restored (ADR-0003 keeps the word out of this server's copy).
  const creditsOut = (o) => { const out = {}; for (const k of ["credit_id", "debit_id", "balance_usd"]) if (o[k] !== undefined) out[k] = str(String(o[k]), 80); if (typeof o.refunded === "boolean") out.balance_restored = o.refunded; return out; };
  if (res.ok) {
    const rc = objOf(b.receipt);
    if (rc.rail === "credits" || rc.settled_by === "prepaid credit" || objOf(rc.payment).rail === "credits") {
      return ok({ mode: "PAID", paid: true, paid_with: "credit", payment_status: "settled", price: quote, settlement: null, credits: creditsOut(cr), result: body });
    }
    return ok({ mode: "PAID_UNCONFIRMED", paid: "unknown", paid_with: "credit", payment_status: "may_have_been_drawn", message: "The rail returned a result but no credit receipt, so whether the balance was drawn is not known. Check the balance at " + ORIGIN + "/credits/balance before paying for this call another way.", price: quote, settlement: null, credits: creditsOut(cr), result: body });
  }
  const railMsg = str(b.message, 600);
  const stop = (status) => stopWithQuote(`${err}: ${railMsg || "the rail refused the credit"}`, { credit: { status, ...(b.credit_id !== undefined ? { credit_id: str(String(b.credit_id), 80) } : {}), ...(b.balance_usd !== undefined ? { balance_usd: str(String(b.balance_usd), 40) } : {}), ...(railMsg ? { rail_message: railMsg } : {}), top_up: topUpLinks(railMsg), balance_url: ORIGIN + "/credits/balance" } });
  if (err === "credit_token_invalid") return stop("rejected");
  if (err === "credits_insufficient") return stop("insufficient");
  if (err === "credits_temporarily_unavailable") return stop("unavailable");
  if (cr.refunded !== undefined) return fail({ ...railFields(body), status: res.status, paid: false, paid_with: "credit", credits: creditsOut(cr) });
  if (b.charged === false || NOT_CHARGED.has(err) || (res.status >= 400 && res.status < 500 && res.status !== 409)) return fail({ ...railFields(body), status: res.status, paid: false, paid_with: "credit" });
  return creditUnconfirmed(url, res.status, err || "rail_error", railMsg);
}
function creditUnconfirmed(url, status, reason, railMsg) {
  const obj = { mode: "PAYMENT_UNCONFIRMED", error: "credit_call_unconfirmed", reason, paid: "unknown", paid_with: "credit", payment_status: "may_have_been_drawn", rail_status: status,
    message: "The rail did not confirm this credit call, so the balance may have been drawn once for it. The rail puts a failed draw back on the balance by itself. Do not pay for this call another way until you have checked the balance.",
    recovery: { resource: url, balance_url: ORIGIN + "/credits/balance", ...(railMsg ? { rail_message: railMsg } : {}), how_to_recover: "Check the balance, free, with GET " + ORIGIN + "/credits/balance sending the same X-Genesis402-Credit header. The rail puts a failed draw back on the balance; if the balance dropped and no result arrived, the operator can help at kevan@unykorn.org. Calling this tool again draws the balance again." } };
  return { content: [{ type: "text", text: JSON.stringify(obj, null, 2) }], structuredContent: obj, isError: true };
}

async function callPaidOnce(name, params, url, init, { payer, credit, paymentSignature, payment, ticketHdr, quoteStyle, timeouts, localRecoveryWindowMs }) {
  const invalid = await preValidate(name, params, timeouts.quoteMs);
  if (invalid) return fail({ error: "invalid_input", endpoint: name, message: invalid.message, checked_by: "free /__validate - nothing was charged and no quote was requested" });
  const ticketHeaders = ticketHdr ? { [ticketHdr[0]]: ticketHdr[1] } : {};
  const requoteFrom = (first) => async (reason) => {
    const again = await probe(url, init, timeouts.quoteMs);
    const fresh = again.challenge && exactAccepts(again.challenge).length ? again.challenge : first;
    return paymentRequired(fresh, url, reason);
  };

  if (paymentSignature) {
    let res;
    try { res = await fetch(url, { ...init, headers: { ...init.headers, "PAYMENT-SIGNATURE": paymentSignature, "X-PAYMENT": paymentSignature, ...ticketHeaders }, signal: AbortSignal.timeout(timeouts.paidMs) }); }
    catch { return mayHaveSettled(url, null, "rail_unreachable", null); }
    if (isRedirect(res)) return mayHaveSettled(url, res.status, "rail_redirect_refused", null);
    const body = await res.json().catch(() => null);
    const network = str(objOf(objOf(decodeSignature(paymentSignature)).accepted).network, 80) || null;
    return mapPaidAnswer(res, body, { url, network, price: null, requote: requoteFrom(null) });
  }

  // x402 MCP transport: a caller's _meta payment, matched against a fresh quote.
  if (payment !== undefined) {
    const q = await probe(url, init, timeouts.quoteMs);
    if (q.unreachable) return quoteUnreachable();
    if (q.redirect) return redirectRefused(q.redirect);
    if (q.res.status !== 402) return notAQuote(q, name, url);
    return forwardMetaPayment(url, init, q.challenge, payment, ticketHdr, timeouts, requoteFrom(q.challenge));
  }

  const q = await probe(url, init, timeouts.quoteMs);
  if (q.unreachable) return quoteUnreachable();
  if (q.redirect) return redirectRefused(q.redirect);
  if (q.res.status !== 402) return notAQuote(q, name, url);
  const challenge = q.challenge;
  const quote = baseQuote(challenge);
  const legacyQuote = (extra) => ok({
    mode: "QUOTE_ONLY", paid: false, resource: url, price: quote,
    also_accepted_networks: (challenge?.accepts || []).map((a) => a.network),
    what_you_get: challenge?.resource?.description || challenge?.resource?.what_you_get,
    payment_required_b64: q.res.headers.get("payment-required") || null,
    how_to_pay: "Sign an x402 v2 payment for this quote with your own wallet (e.g. @x402/fetch, Coinbase AgentKit/CDP wallet) and call this tool again with payment_signature=<the PAYMENT-SIGNATURE header value>. Or call " + url + " directly over HTTP with any x402 client. This server never holds your keys.",
    ...(extra || {})
  });
  // Prepaid credit: the quote above was shown first; the credit pays only under its cap. A refused credit never
  // falls through to a signing key: it stops with the quote and the rail's top-up links.
  if (credit) {
    const usd = quote ? quote.usd : priceOf(name);
    if (usd == null) return fail({ error: "price_unknown", paid: false, message: "The rail quoted no Base USDC lane and the catalog carries no price, so the credit cap cannot be checked. Nothing was sent with the credit." });
    if (usd > credit.maxUsd) return fail({ error: "price_above_cap", quote, cap_usd: credit.maxUsd, paid: false, message: `This call costs $${usd}, above this server's GENESIS402_MAX_USD cap of $${credit.maxUsd}. Nothing was drawn from the credit. To pay it, restart the server with a higher GENESIS402_MAX_USD.` });
    return callWithCredit(url, init, challenge, quote, credit, timeouts, (reason, extra) => (quoteStyle !== "legacy" ? paymentRequired(challenge, url, reason, extra) : legacyQuote(extra)));
  }
  if (!payer) {
    if (quoteStyle !== "legacy") return paymentRequired(challenge, url, "Payment required to access this tool");
    return legacyQuote();
  }
  if (!quote) return fail({ error: "no_base_usdc_lane" });
  const lkey = localKey(url, params);
  const prior = localAttempt(payer, lkey, localRecoveryWindowMs);
  if (prior) return resendLocal(payer, url, init, prior, lkey, ticketHdr, challenge, quote, timeouts, localRecoveryWindowMs);
  if (quote.usd > payer.maxUsd) return fail({ error: "price_above_cap", quote, cap_usd: payer.maxUsd, message: `This call costs $${quote.usd}, above this server's GENESIS402_MAX_USD cap of $${payer.maxUsd}. Nothing was signed or paid. To pay it, restart the server with a higher GENESIS402_MAX_USD (examiner-dossier costs $0.75 and needs GENESIS402_MAX_USD=0.75).` });
  const track = { sentPayment: false, header: null };
  let res, r;
  try { res = await SEND_TRACK.run(track, () => payer.paidFetch(url, { ...init, signal: AbortSignal.timeout(timeouts.paidMs) })); }
  catch (e) {
    if (!track.sentPayment) return fail({ error: "payment_not_made", paid: false, message: String(e?.message || e).slice(0, 300), quote, cap_usd: payer.maxUsd });
    r = mayHaveSettled(url, null, "rail_unreachable", null);
  }
  if (!r) {
    if (isRedirect(res)) r = track.sentPayment ? mayHaveSettled(url, res.status, "rail_redirect_refused", null) : redirectRefused(res.status);
    else {
      const body = await res.json().catch(() => null);
      if (res.status === 402 && !track.sentPayment) return fail({ ...railFields(body), error: "payment_not_made", status: 402, paid: false });
      r = await mapPaidAnswer(res, body, { url, network: quote.network, price: quote, requote: null });
    }
  }
  // Keep the payment this server signed when its outcome is unknown, so a retry re-sends it instead of signing again.
  if (track.sentPayment && track.header && isMayHaveSettled(r)) {
    const sent = objOf(objOf(decodeSignature(track.header[1])).accepted);
    const lane = exactAccepts(challenge).find((a) => a.network === BASE && String(a.asset).toLowerCase() === BASE_USDC) || {};
    const rc = r.structuredContent.recovery || {};
    const entry = { header: track.header, payTo: str(sent.payTo, 120) || lane.payTo, amount: str(sent.amount, 40) || lane.amount, ticketHdr: rc.ticket ? [rc.ticket_header, rc.ticket] : null, at: Date.now() };
    rememberLocalAttempt(payer, lkey, entry);
    r = withLocalRecovery(r, new Date(entry.at + localRecoveryWindowMs).toISOString());
  }
  return r;
}

// x402 MCP transport: validate the caller's PaymentPayload, match it to a currently quoted exact lane,
// forward it once to the configured rail in PAYMENT-SIGNATURE (base64 JSON), and map the answer back.
// The payload is never logged and never echoed into a result.
async function forwardMetaPayment(url, init, challenge, payment, ticketHdr, timeouts, requote) {
  const ticketHeaders = ticketHdr ? { [ticketHdr[0]]: ticketHdr[1] } : {};
  const problem = payloadProblem(payment);
  if (problem && ticketHdr) return recoveryRefused(url, ticketHdr, "invalid_payment_payload", problem);
  if (problem) return paymentRequired(challenge, url, `Invalid payment payload: ${problem}. It was not forwarded and nothing was charged.`);
  const matched = matchAccepted(exactAccepts(challenge), payment.accepted);
  if (!matched && ticketHdr) return recoveryRefused(url, ticketHdr, "recovery_quote_changed");
  if (!matched) return paymentRequired(challenge, url, "No matching payment requirements found: the payment's accepted lane is not one this tool currently quotes. It was not forwarded and nothing was charged.");
  let res;
  try { res = await fetch(url, { ...init, headers: { ...init.headers, "PAYMENT-SIGNATURE": Buffer.from(JSON.stringify(payment), "utf8").toString("base64"), ...ticketHeaders }, signal: AbortSignal.timeout(timeouts.paidMs) }); }
  catch { return mayHaveSettled(url, null, "rail_unreachable", null); }
  if (isRedirect(res)) return mayHaveSettled(url, res.status, "rail_redirect_refused", null);
  let body = null;
  try { body = await res.json(); } catch (e) { if (e && (e.name === "TimeoutError" || e.name === "AbortError")) return mayHaveSettled(url, res.status, "rail_unreachable", null); }
  return mapPaidAnswer(res, body, { url, network: matched.network, price: null, requote });
}

/** A payer that signs with `client` for `network`, capped at `maxUsd` per call (local stdio server only). */
export function createPayer({ network = BASE, client, maxUsd }) {
  return { paidFetch: wrapFetchWithPaymentFromConfig(trackingFetch, { schemes: [{ network, client }], spendControls: { maxAmountPerPayment: `$${maxUsd}` } }), maxUsd };
}

/**
 * Prepaid rail credit from the environment, or null (quote-only) unless BOTH GENESIS402_LIVE=1 and a well-formed
 * GENESIS402_CREDIT_TOKEN are set. Cap: GENESIS402_MAX_USD (default 0.25), the same rule as the local payer.
 * The token value is never printed.
 */
export function creditFromEnv() {
  const token = process.env.GENESIS402_CREDIT_TOKEN || "";
  if (process.env.GENESIS402_LIVE !== "1" || !token) return null;
  if (!CREDIT_TOKEN_RE.test(token)) { process.stderr.write(`[genesis402] GENESIS402_CREDIT_TOKEN is not ${CREDIT_TOKEN_RULE}; ignored, staying quote-only\n`); return null; }
  const maxUsd = Number(process.env.GENESIS402_MAX_USD ?? "0.25");
  if (!Number.isFinite(maxUsd) || maxUsd <= 0) { process.stderr.write(`[genesis402] GENESIS402_MAX_USD="${process.env.GENESIS402_MAX_USD}" is not a positive number; the credit is not used, staying quote-only\n`); return null; }
  return { token, maxUsd };
}

export function localPayerFromEnv() {
  const key = process.env.GENESIS402_PAYER_KEY || "";
  if (process.env.GENESIS402_LIVE !== "1" || !key) return null;
  const account = privateKeyToAccount(key.startsWith("0x") ? key : `0x${key}`);
  // The cap is enforced twice: against the quote before paying, and by the x402 client's
  // spendControls when it signs, so a price that changes between quote and payment is refused.
  // GENESIS402_MAX_USD defaults to $0.25. A non-numeric, zero or negative value never disables the cap:
  // the server stays quote-only and signs nothing.
  const maxUsd = Number(process.env.GENESIS402_MAX_USD ?? "0.25");
  if (!Number.isFinite(maxUsd) || maxUsd <= 0) {
    process.stderr.write(`[genesis402] GENESIS402_MAX_USD="${process.env.GENESIS402_MAX_USD}" is not a positive number; staying quote-only\n`);
    return null;
  }
  return createPayer({ network: BASE, client: new ExactEvmScheme(account), maxUsd });
}

// ---------------------------------------------------------------------------
// Output schemas. Every successful call returns structuredContent matching one of these.
// ---------------------------------------------------------------------------
const QUOTE = z.object({
  atomic: z.string().describe("Price in USDC atomic units (6 decimals), as a decimal string."),
  usd: z.number().describe("Price in US dollars."),
  payTo: z.string().describe("Address the payment settles to."),
  network: z.string().describe("CAIP-2 network id of the lane, eip155:8453 (Base).")
});
// mode and paid are optional so that a pure x402 PaymentRequired object (x402Version, error, resource, accepts,
// extensions) validates as structuredContent too (review B minor M-1).
const PAID_OUTPUT = {
  mode: z.enum(["PAYMENT_REQUIRED", "QUOTE_ONLY", "PAID", "PAID_UNCONFIRMED", "PAYMENT_UNCONFIRMED", "FREE", "SAMPLE"]).optional().describe("PAYMENT_REQUIRED: an x402 PaymentRequired (isError result), nothing signed or charged. QUOTE_ONLY: legacy 0.3.x price quote. PAID: the call was paid and settled, result holds the data. PAID_UNCONFIRMED: the rail returned the data but no settlement evidence. PAYMENT_UNCONFIRMED (isError): a payment was sent and may have been taken; do not pay again, see recovery. FREE: the endpoint answered without payment."),
  paid: z.union([z.boolean(), z.literal("unknown")]).optional().describe("true: a payment was settled for this call. false: nothing was charged. \"unknown\": a payment was sent and may already have been taken; do not pay again."),
  payment_status: z.enum(["settled", "may_have_settled", "in_progress", "not_charged", "may_have_been_drawn"]).optional().describe("settled: paid and settled. may_have_settled: the payment may have been taken; do not pay again, follow recovery.how_to_recover. in_progress: the same payment is being processed by an earlier call."),
  message: z.string().optional().describe("PAYMENT_UNCONFIRMED or PAID_UNCONFIRMED: what to tell the user."),
  rail_status: z.number().int().nullable().optional().describe("PAYMENT_UNCONFIRMED: the rail's HTTP status, null if the rail did not answer."),
  reason: z.string().optional().describe("PAYMENT_UNCONFIRMED (credit path): why the outcome is unknown (rail_unreachable, rail_redirect_refused, or the rail's error code)."),
  recovery: z.object({
    resource: z.string().optional().describe("The rail URL of the paid resource."),
    ticket: z.string().optional().describe("The rail's recovery ticket. Pass it back in _meta[\"genesis402/settle-ticket\"] (or settle_ticket on genesis402_call) together with the SAME payment."),
    ticket_header: z.enum(["X-SETTLE-TICKET", "X-OWED-TICKET"]).optional().describe("The HTTP header the rail reads the ticket from."),
    tx_hash: z.string().optional().describe("Settlement transaction hash, when the rail gave one."),
    prior_receipt: z.string().optional().describe("Receipt id of an earlier delivery of this payment."),
    rail_message: z.string().optional().describe("The rail's own explanation."),
    balance_url: z.string().optional().describe("Credit path: the rail's free balance endpoint (send the same X-Genesis402-Credit header)."),
    how_to_recover: z.string().describe("What to do next. Never: sign a new payment.")
  }).optional().describe("PAYMENT_UNCONFIRMED: how to get the result for a payment that may already have been taken."),
  reused_payment: z.boolean().optional().describe("Local payer only: true when this call re-sent the payment signed for an earlier attempt instead of signing a new one."),
  reuse_note: z.string().optional().describe("Local payer only: says that the earlier payment was re-used."),
  extensions: z.record(z.any()).optional().describe("PAYMENT_REQUIRED: x402 extensions, when present."),
  price: QUOTE.nullable().optional().describe("The Base USDC quote. Present on PAYMENT_REQUIRED, QUOTE_ONLY and on PAID calls made by a local payer; null when the rail offered no Base USDC lane or the caller signed the payment."),
  resource: z.union([z.string(), z.object({ url: z.string(), description: z.string().optional(), mimeType: z.string().optional(), serviceName: z.string().optional(), tags: z.array(z.string()).optional() }).passthrough()]).optional().describe("PAYMENT_REQUIRED: the x402 ResourceInfo { url, description, mimeType }. QUOTE_ONLY: the full URL of the paid resource."),
  x402Version: z.number().int().optional().describe("PAYMENT_REQUIRED: x402 protocol version, 2."),
  error: z.string().optional().describe("PAYMENT_REQUIRED: why payment is required, or why a payment was not accepted. PAYMENT_UNCONFIRMED: the rail's error code."),
  accepts: z.array(z.record(z.any())).optional().describe("PAYMENT_REQUIRED: x402 PaymentRequirements, scheme exact only, exactly as the rail quoted them (amount in atomic units, asset, payTo, network)."),
  pay_first_lanes_http_only: z.array(z.string()).optional().describe("PAYMENT_REQUIRED: networks the rail also takes as pay-first transfers (not x402 exact). Payable over HTTP at resource.url only, never over MCP."),
  also_accepted_networks: z.array(z.string()).optional().describe("QUOTE_ONLY: every network the 402 challenge accepts."),
  what_you_get: z.string().optional().describe("QUOTE_ONLY: the rail's description of what the payment buys."),
  payment_required_b64: z.string().nullable().optional().describe("QUOTE_ONLY: the raw base64 PAYMENT-REQUIRED header, to sign with any x402 v2 client."),
  how_to_pay: z.string().optional().describe("PAYMENT_REQUIRED or QUOTE_ONLY: how to sign and resend the call."),
  settlement: z.any().optional().describe("PAID: settlement (success, transaction hash, network, payer), also returned in _meta[\"x402/payment-response\"]; null if none could be read."),
  result: z.any().optional().describe("PAID, SAMPLE or FREE: the endpoint's JSON result."),
  paid_with: z.literal("credit").optional().describe("Present when this call was paid (or attempted) from the configured prepaid rail credit instead of an x402 payment."),
  credits: z.object({ credit_id: z.string().optional(), debit_id: z.string().optional(), balance_usd: z.string().optional(), balance_restored: z.boolean().optional() }).optional().describe("Credit path: the rail's credit id and remaining balance after this call (balance_restored: true when the rail put a failed call's draw back on the balance). Never the token."),
  credit: z.object({ status: z.enum(["rejected", "insufficient", "unavailable"]), credit_id: z.string().optional(), balance_usd: z.string().optional(), rail_message: z.string().optional(), top_up: z.array(z.string()), balance_url: z.string() }).optional().describe("PAYMENT_REQUIRED after a refused credit: why the configured credit did not pay (rejected = the rail does not recognise the token; insufficient = balance below the price; unavailable = the rail's credit store is down), the balance the rail reported, and where to top up (links to the rail's credit packs). Nothing was debited."),
  sample: z.literal(true).optional().describe("SAMPLE: this was the rail's free first call for this wallet. Nothing was charged. Not a sale."),
  sample_note: z.string().optional().describe("SAMPLE: what to tell the user."),
  charged_usd: z.literal(0).optional().describe("SAMPLE: 0.")
};
const VERDICT_TYPES = ["address", "contract", "agent", "domain", "tx"];
const VERDICT_CHAINS = ["base", "ethereum", "polygon", "arbitrum", "optimism", "bitcoin", "xrpl", "solana", "stellar"];
// Request shape from fth-x402-site _ops_verdict.cjs validate(): subject { type, value, chain }. `anchor` is never offered or sent.
const VERDICT_INPUT = {
  subject: z.object({
    type: z.enum(VERDICT_TYPES).describe("What the value is: address, contract, agent, domain or tx."),
    value: z.string().min(1).max(256).describe("The address, contract address, agent name or id, domain name, or transaction hash, exactly as written."),
    chain: z.enum(VERDICT_CHAINS).optional().describe("Chain the subject lives on. Defaults to base when omitted. Not used for a domain.")
  }).describe("The one subject to screen.")
};
const CATALOG_OUTPUT = {
  origin: z.string().describe("Rail origin the catalog was read from."),
  total_endpoints: z.number().int().describe("Number of endpoints in the live manifest."),
  matched: z.number().int().describe("Number of endpoints matching the filter."),
  payer_mode: z.string().describe("QUOTE_ONLY, HOSTED, or LIVE (cap $X) for a local self-paying server."),
  endpoints: z.array(z.object({
    name: z.string().describe("Endpoint name to pass to genesis402_call."),
    path: z.string().describe("HTTP path on the rail."),
    price_usd: z.number().nullable().describe("Price per call in USD, null if the manifest carries none."),
    title: z.string().optional().describe("Short human title."),
    parameters: z.any().optional().describe("Parameter schema from the manifest.")
  })).describe("Matching endpoints, at most 400.")
};
const RECEIPT_OUTPUT = {
  receipt_id: z.string().describe("The id that was looked up."),
  receipt: z.record(z.any()).describe("The receipt exactly as published on the rail's receipts feed.")
};

const EVM_ADDR = z.string().regex(/^0x[0-9a-fA-F]{40}$/);
const CHAIN = z.string().max(24).optional().describe("Optional EVM chain name to focus on, e.g. ethereum or base. Omit to cover all supported chains.");
const NAMED = [
  ["genesis402_counterparty_report", "counterparty-report",
    "Check one company before you deal with it. Resolves the company in the GLEIF register (name or 20-character LEI), follows its registered direct and ultimate parent, and screens every name in that group against the UN, US OFAC SDN, EU and UK sanctions lists. Returns one verdict (clear, review or stop) with every reason sourced, the registry record, the group screened, the list versions used, an Ed25519-signed receipt, a private link to a branded PDF (7 days) and a public verify page. A vague name (e.g. a bare brand) returns review and names the entity it assumed. Screening and registry signals only: not KYC, not a compliance determination, not legal advice.",
    { query: z.string().min(3).max(200).describe("Company legal name (3 to 200 characters) or its 20-character LEI. The exact legal name or LEI gives the most precise result."),
      type: z.enum(["individual", "entity"]).optional().describe("Optional. Used only when no registry record is found and the name is screened as given.") }],
  ["genesis402_sanctions_name_screen", "sanctions-name-screen",
    "Screen one person or organisation name against the UN, US OFAC SDN, EU and UK consolidated sanctions lists, including aliases and transliterations. Returns match, possible match or no match, each hit with list, list id, matched name and score, and the published date and SHA-256 of every list version used. For a company and its parents in one call use genesis402_counterparty_report; for a wallet address use genesis402_screen_sanctions. Screening signal only: not KYC, not a compliance determination, not legal advice.",
    { name: z.string().min(3).max(200).describe("The person or organisation name to screen, 3 to 200 characters."),
      type: z.enum(["individual", "entity", "vessel", "aircraft"]).optional().describe("Optional. Restricts matching to that kind of list entry."),
      dob_year: z.number().int().min(1900).max(2100).optional().describe("Optional four-digit birth year, used to flag hits with an inconsistent date of birth.") }],
  ["genesis402_company_lookup", "entity-lookup",
    "Look up one company worldwide in the official registers: GLEIF (Legal Entity Identifiers, every country) and US SEC EDGAR. By LEI: legal name, status, jurisdiction, addresses, registration authority, renewal dates and its registered direct and ultimate parent. By name: ranked matches, live registrations first, with legal forms understood across languages and names in their own script. By SEC CIK: filer profile, tickers and latest filings. Registry data only: not KYC, not a compliance determination, not legal advice.",
    { query: z.string().min(3).max(200).describe("Company name (3 to 200 characters), 20-character LEI, or SEC CIK.") }],
  ["genesis402_wallet_brief", "wallet-brief",
    "Full risk brief for one EVM wallet in a single call: sanctions-list check (OFAC SDN digital-currency entries), native balance and activity scan across 10 EVM chains, recent activity on the chosen chain and a plain-language summary. Use before sending funds to, or accepting funds from, an unknown address. For a sanctions check alone use genesis402_screen_sanctions (cheaper, any chain); for balances without risk signals use genesis402_multi_chain_scan; for a token contract use genesis402_token_brief. Returns each part with its own sources (a part that cannot be read is marked unavailable with the reason, never zeroed) and an evidence hash over all parts. Heuristic signals from public data: not KYC, not a compliance determination, not legal advice.",
    { address: EVM_ADDR.describe("The EVM wallet address to check, 0x followed by 40 hex characters. Checksum case is optional."), chain: CHAIN }],
  ["genesis402_token_brief", "token-brief",
    "Pre-trade check for one ERC-20 token contract in a single call: name, symbol, decimals and supply, current USD price, top-holder concentration, source-verification status and a sanctions-list check on the contract address. Use before buying, listing or accepting an unfamiliar token. For a wallet rather than a token use genesis402_wallet_brief. Returns each part with its sources (unreadable parts are marked unavailable, never zeroed) and an evidence hash. Signals only, not investment advice.",
    { contract: EVM_ADDR.describe("The ERC-20 token contract address, 0x followed by 40 hex characters. Must be the token contract, not a holder's wallet."),
      chain: z.enum(["base", "ethereum", "polygon", "arbitrum", "optimism"]).optional().describe("Chain the token contract lives on. Defaults to base when omitted.") }],
  ["genesis402_screen_sanctions", "screen-sanctions",
    "List lookup for one address on any chain against OFAC SDN digital-currency entries, community scam-address blocklists and the Blockchain Fraud case registry. Use as a fast, cheap first gate on a counterparty address. For balances plus sanctions plus a summary on an EVM address use genesis402_wallet_brief. Returns whether any list matched, and for every list consulted its dataset name, fetch URL and entry count, plus an evidence hash. A hit means the address appears on a published list; absence from every list is not a clearance. Not a compliance decision, not a finding about any person, not legal advice.",
    { address: z.string().min(4).max(120).describe("The crypto address to screen, on any chain, exactly as written on that chain (4 to 120 characters, no spaces).") }],
  ["genesis402_multi_chain_scan", "evm-multi-chain-scan",
    "Sweeps one address across 10 EVM chains at once and reports where it is actually active. Use to find which networks an address uses before drilling into one chain. No risk scoring or sanctions check: for that use genesis402_wallet_brief. Returns, per chain, the native balance, the number of transactions sent and whether contract bytecode is deployed; chains whose RPC did not answer are listed separately, never counted as inactive. Activity is inferred from nonce, balance and code, so an address that only ever received tokens can show a zero nonce; check its balance field. Public on-chain data with sources and an evidence hash.",
    { address: EVM_ADDR.describe("The EVM address to scan, 0x followed by 40 hex characters. Checksum case is optional.") }],
  ["genesis402_defi_yields", "defi-yields",
    "Ranked DeFi yield pools from DefiLlama (15,000+ pools), filterable by chain, protocol, token, stablecoin-only and minimum TVL. Use to answer 'where is the best yield for X'. For other DeFi or market data search genesis402_catalog and call the endpoint through genesis402_call. All filters are optional and combine with AND; with none set it returns the top pools above $1M TVL. Returns up to limit pools, each with protocol, chain, symbol, TVL, base APY vs reward APY, 30-day mean APY, impermanent-loss risk, exposure and DefiLlama's outlook class. APYs are variable and backward-looking; not investment advice.",
    { chain: z.string().max(40).optional().describe("Filter to one chain by name, e.g. Ethereum, Base, Arbitrum. Omit for all chains."),
      token: z.string().max(20).optional().describe("Token symbol that must be in the pool, e.g. USDC, ETH, WBTC."),
      project: z.string().max(60).optional().describe("Filter to one protocol by its DefiLlama slug, e.g. aave-v3. Omit for all protocols."),
      stablecoin_only: z.boolean().optional().describe("true = only stablecoin pools. Omit or false for all pools."),
      min_tvl_usd: z.number().optional().describe("Minimum pool TVL in US dollars as a plain number. Defaults to 1000000 ($1M) when omitted."),
      sort: z.enum(["apy", "tvl"]).optional().describe("Sort order: 'apy' (highest yield first) or 'tvl' (largest pool first)."),
      limit: z.number().int().min(1).max(100).optional().describe("How many pools to return, 1 to 100.") }],
  ["genesis402_market_snapshot", "market-snapshot",
    "USD price with 24-hour and 7-day change for the major crypto assets in a single call, or for up to 25 coins you name. Use when you need more than one price at once: one payment instead of one per coin. For a single coin, or for a token by contract address, search genesis402_catalog and call the endpoint through genesis402_call. Returns one row per coin with price, both changes, timestamp and pricing confidence, plus how many coins rose and fell over 24 hours. Coins with no live price are marked unavailable, never priced at zero. Third-party market data from DefiLlama, as published: not investment advice and no recommendation.",
    { coins: z.array(z.string().min(1).max(60)).max(25).optional().describe("Up to 25 coins as CoinGecko ids (bitcoin, ethereum, solana) or major-coin tickers (BTC, ETH, SOL). Omit for the twelve major coins.") }],
  ["genesis402_sec_financials", "sec-financials",
    "As-reported fundamentals for one SEC filer from XBRL company facts. Use for quick fundamentals without a data vendor. For other SEC data search genesis402_catalog for \"sec\" and use genesis402_call. Give ticker or cik; one is required. Returns the latest annual and latest quarterly values for revenue, net income, operating income, total assets, liabilities, equity, cash, operating cash flow and diluted EPS, each with period end and filing date. Missing tags are marked unavailable, never estimated. Not investment advice.",
    { ticker: z.string().max(60).optional().describe("Stock ticker, e.g. COIN or AAPL. Provide this or cik."),
      cik: z.string().max(10).optional().describe("SEC Central Index Key, digits only, up to 10, e.g. 320193. Provide this or ticker.") }],
  ["genesis402_email_check", "email-domain-check",
    "Deliverability and trust check for an email address or domain. Use to vet a signup email or an inbound sender. For the domain's registration age and registrar use genesis402_whois. Returns whether it can receive mail (MX), the hosting provider, SPF and DMARC records and policy, a disposable-domain flag and a 0-5 trust score. DNS-only: no SMTP probe, no email sent, the mailbox is never contacted.",
    { email_or_domain: z.string().max(320).describe("A full email address (user@domain.com) or a bare domain (domain.com), without scheme or path.") }],
  ["genesis402_whois", "whois-domain",
    "Registry data for one domain via RDAP. Young domains are a common phishing and fraud signal. Use to vet a website or counterparty domain. For mail setup (MX, SPF, DMARC) use genesis402_email_check; for page content use genesis402_web_extract. Returns registrar, registration and expiry dates, domain age in days, days to expiry, status codes, nameservers and DNSSEC state.",
    { domain: z.string().max(260).describe("The domain to look up, e.g. example.com. No scheme (https://), path or port.") }],
  ["genesis402_extract_json", "text-extract-json",
    "Pull the fields you define out of unstructured text as JSON. Anything the text does not state comes back null, never invented. Use to turn emails, invoices, contracts or listings into structured data. To get a web page's text first use genesis402_web_extract. The field descriptions steer the extraction, so include units and formats (e.g. \"ISO date\", \"number in USD\"). Returns one JSON object with exactly your keys, each holding the extracted value or null.",
    { text: z.string().max(16000).describe("The source text to read, up to 16,000 characters. Trim longer input first."),
      fields: z.record(z.string()).describe("Up to 30 fields: an object mapping each output key to a short description of what it should hold, including unit or format, e.g. { \"invoice_total\": \"total amount due in USD, number\", \"due_date\": \"ISO date\" }.") }],
  ["genesis402_web_extract", "web-extract",
    "Server-side fetch of one public web page, returned as clean readable text. Use when you need a page's actual content. To pull specific fields out of the result use genesis402_extract_json; for domain registration facts use genesis402_whois. Returns the title, meta description, readable text with markdown-style headings (capped at max_chars), up to 40 headings, up to 50 absolute links, the final URL after redirects and a SHA-256 of the fetched bytes. No JavaScript is executed, so client-rendered pages may come back thin. Private or internal addresses are refused, and pages behind a login or paywall are not accessible.",
    { url: z.string().url().describe("Full URL of one public page, starting with http:// or https://."),
      max_chars: z.number().int().min(500).max(60000).optional().describe("Maximum characters of page text to return, 500 to 60,000. Defaults to 20,000. Text past the cap is cut off."),
      include_links: z.boolean().optional().describe("Include the page's links in the result. Defaults to true; set false for text only.") }],
  ["genesis402_prove", "prove",
    "Issue one Ed25519-signed, hash-chained receipt recording that a SHA-256 digest existed at the time of payment. Use as a cheap timestamped proof that you held a document or statement. To look the receipt up later use genesis402_receipt (free). Send text (hashed by the rail, labelled OBSERVED) or a sha256 you computed yourself (labelled ATTESTED; keeps the content private), not both. Returns the receipt bound to your payment transaction, with its truth labels and limitations. It verifies offline with the open verifier at github.com/FTHTrading/402-truth. The rail stores the receipt, never your bytes. Not externally anchored on a public blockchain yet.",
    { sha256: z.string().regex(/^[0-9a-f]{64}$/).optional().describe("Lowercase hex SHA-256 digest (64 characters) of the content to prove. Provide this or text, not both."),
      text: z.string().max(16384).optional().describe("Raw UTF-8 text to hash and prove, up to 16 KiB (16,384 characters). Provide this or sha256, not both."),
      claim: z.string().max(512).optional().describe("Optional short statement bound into the signed receipt, up to 512 characters, e.g. 'Draft v2 of the purchase agreement'.") }],
  ["genesis402_summarize", "text-summarize",
    "Summarize long text you already have (a report, transcript, filing, thread) as a paragraph, bullet list or one-line TL;DR, within a word limit, on UnyKorn's own GPU. Use when the text is in hand; to summarize a live web page by URL instead, call the summarize-url endpoint through genesis402_call. To answer one specific question from the text use genesis402_answer_from_text. Returns the summary in the requested style as JSON. Works only from the supplied text.",
    { text: z.string().min(1).max(24000).describe("The text to summarize, up to 24,000 characters. Trim longer input first."),
      style: z.enum(["paragraph", "bullets", "tldr"]).optional().describe("Output shape: 'paragraph' (default), 'bullets' for a bullet list, or 'tldr' for one or two sentences."),
      max_words: z.number().int().min(20).max(400).optional().describe("Upper bound on summary length in words, 20 to 400. Defaults to 120.") }],
  ["genesis402_answer_from_text", "text-qa",
    "Answer one question strictly from a document you supply, and return the verbatim quote that supports the answer. Use for contract, policy, filing or email questions where the answer must be traceable to the source. For an overview rather than one answer use genesis402_summarize; to pull many named fields at once use genesis402_extract_json. Returns the answer and a supporting quote that the rail verifies appears in the text.",
    { text: z.string().min(1).max(24000).describe("The source document to answer from, up to 24,000 characters."),
      question: z.string().min(3).max(500).describe("One question about the text, up to 500 characters, e.g. 'What is the termination notice period?'.") }],
  ["genesis402_translate", "text-translate",
    "Translate text into any major language while preserving names, numbers and formatting. Use for customer messages, documents or UI strings. To only identify a text's language call the language-detect endpoint through genesis402_call. Returns the translation as JSON.",
    { text: z.string().min(1).max(8000).describe("The text to translate, up to 8,000 characters."),
      to: z.string().min(2).max(40).describe("Target language as a name or ISO 639-1 code, e.g. 'Spanish' or 'es'."),
      from: z.string().min(2).max(40).optional().describe("Source language as a name or ISO code. Omit to auto-detect.") }],
  ["genesis402_paper_search", "openalex-search",
    "Search scholarly literature in OpenAlex and get works with citation counts and open-access links. Use to find research, prior art or the most-cited work on a topic. For preprints by recency search arXiv (arxiv-search) and for one known DOI use crossref-doi, both through genesis402_call. Returns up to limit works, ranked by relevance or by citations.",
    { q: z.string().min(2).max(300).describe("Search terms, e.g. 'stablecoin settlement latency' or an exact paper title."),
      from_year: z.number().int().min(1900).max(2100).optional().describe("Only works published in or after this year, e.g. 2020. Omit for all years."),
      sort: z.enum(["relevance", "cited"]).optional().describe("'relevance' (default) or 'cited' for most-cited first."),
      limit: z.number().int().min(1).max(50).optional().describe("How many works to return, 1 to 50. Defaults to 10.") }]
];
const TITLES = {
  genesis402_wallet_brief: "Wallet risk brief", genesis402_token_brief: "Token pre-trade brief",
  genesis402_screen_sanctions: "Screen address against sanctions lists", genesis402_multi_chain_scan: "Scan address across 10 EVM chains",
  genesis402_defi_yields: "Find DeFi yields", genesis402_market_snapshot: "Market snapshot: major coin prices with 24h and 7d change", genesis402_sec_financials: "Get SEC company financials",
  genesis402_email_check: "Check email or domain deliverability", genesis402_whois: "Look up domain registration (RDAP)",
  genesis402_extract_json: "Extract JSON fields from text", genesis402_web_extract: "Extract text from a web page",
  genesis402_prove: "Issue a signed proof receipt",
  genesis402_counterparty_report: "Counterparty report: company, parents, sanctions verdict", genesis402_sanctions_name_screen: "Screen a name against UN, OFAC, EU, UK sanctions", genesis402_company_lookup: "Look up a company (GLEIF, SEC)",
  genesis402_summarize: "Summarize text", genesis402_answer_from_text: "Answer a question from a document",
  genesis402_translate: "Translate text", genesis402_paper_search: "Search scholarly papers"
};
// Verdict tool copy: only strings from the ADR-0022 list of allowed strings (dispatch ADR-0022-verdict-marketing-copy-DRAFT.md,
// 2026-10-19) joined by neutral connectives; no price text; no anchor, chain or Bitcoin claim (phase B, not live).
const verdictDescription = (sample) => `${sample ? "first call free; " : ""}pay per call in USDC on Base; price shown before you pay. An independent verdict on one address, contract, agent, domain or transaction: verdict: clear / caution / block / unknown, a score from 0 to 100; higher means more caution, the reasons, the named sources, and a signed receipt. It is not legal advice; not a sanctions clearance; a screening signal for your own decision. ${PAY_FLOW}`;
const PAY_FLOW = "Payment (x402 MCP transport): called without payment it returns an x402 PaymentRequired error result with the exact price (nothing is charged or signed); call again with your signed PaymentPayload in _meta[\"x402/payment\"] to receive the result, with settlement in _meta[\"x402/payment-response\"].";
const TICKET_ARG = { settle_ticket: z.string().max(80).optional().describe("Optional. A recovery ticket from an earlier answer (recovery.ticket), sent together with the SAME payment to collect a result that may already be paid. Same as _meta[\"genesis402/settle-ticket\"].") };
const PAY_ARG = { payment_signature: z.string().max(8000).optional().describe("Optional, for clients that cannot set _meta. An x402 v2 payment you signed for this call's price (the base64 PAYMENT-SIGNATURE header value). Prefer _meta[\"x402/payment\"]. Omit to get the price first; nothing is charged without a payment.") };

const INSTRUCTIONS = [
  "Genesis402 by UnyKorn: 360+ pay-per-call data and tool endpoints for agents, settled per call in USDC over x402 ($0.003 to $0.75 a call). No accounts or API keys.",
  "Pick a tool: use a dedicated genesis402_* tool when one fits (counterparty checks on a company and its parents, sanctions screening of names or addresses, company lookup, multi-chain balances, DeFi yields, SEC financials, email and domain checks, web page text, JSON extraction, summaries, answers from a document, translation, scholarly paper search, signed proofs). For anything else, search genesis402_catalog (free) by keyword, then call the endpoint by name with genesis402_call.",
  "Payment: genesis402_catalog and genesis402_receipt are free. Every other tool, called without payment, returns an x402 PaymentRequired tool error (isError, x402Version 2, accepts) with the exact price, and charges nothing. Show the price to the user before paying. To pay, sign one entry of accepts with the user's own wallet and call the same tool again with the PaymentPayload in _meta[\"x402/payment\"] (standard x402 MCP clients do this), or pass the base64 PAYMENT-SIGNATURE value as payment_signature. Settlement comes back in _meta[\"x402/payment-response\"]. A local server started with GENESIS402_LIVE=1 pays by itself, up to GENESIS402_MAX_USD per call.",
  "Prepaid credit: a local server started with GENESIS402_LIVE=1 and GENESIS402_CREDIT_TOKEN (a rail credit token, bought by card or with one x402 payment) pays each call from that balance, under GENESIS402_MAX_USD, after showing the quote; the token is sent only to the rail and never shown. A refused or exhausted credit returns the PaymentRequired quote with `credit.top_up` links; nothing is debited. A result with mode SAMPLE was the rail's free first call for that wallet: nothing was charged, and it is not a purchase.",
  "Parameters are validated for free before any quote, so fix invalid_input errors before asking for payment. Risk and sanctions outputs are heuristic signals from public data, not KYC, compliance determinations, legal or investment advice; say so when you relay them."
].join("\n\n");

const metaValue = (extra, key) => { const m = extra && extra._meta; return m && typeof m === "object" && Object.prototype.hasOwnProperty.call(m, key) ? m[key] : undefined; };
const paymentOf = (extra) => metaValue(extra, PAYMENT_META_KEY);
// The recovery ticket, from _meta or the settle_ticket argument. Two different tickets are refused (an object fails the format check).
const ticketOf = (extra, arg) => { const m = metaValue(extra, SETTLE_TICKET_META_KEY); return m !== undefined && arg !== undefined && m !== arg ? { conflict: true } : m !== undefined ? m : arg; };

export async function createServer({ payer = null, hosted = false, creditToken = null, creditMaxUsd, quoteStyle = process.env.GENESIS402_QUOTE_STYLE === "legacy" ? "legacy" : "x402", timeouts = {}, localRecoveryWindowMs = LOCAL_RECOVERY_WINDOW_MS } = {}) {
  const t = { ...RAIL_TIMEOUTS, ...timeouts };
  let credit = null;
  if (creditToken != null && creditToken !== "") {
    if (typeof creditToken !== "string" || !CREDIT_TOKEN_RE.test(creditToken)) throw new Error(`creditToken is not ${CREDIT_TOKEN_RULE}`);
    const cap = creditMaxUsd === undefined ? Number(process.env.GENESIS402_MAX_USD ?? "0.25") : Number(creditMaxUsd);
    if (!Number.isFinite(cap) || cap <= 0) throw new Error("creditMaxUsd (or GENESIS402_MAX_USD) must be a positive number");
    credit = { token: creditToken, maxUsd: cap };
  }
  const opts = { payer, credit, quoteStyle, timeouts: t, localRecoveryWindowMs };
  await loadCatalog();
  const server = new McpServer({ name: "genesis402", title: "Genesis402 by UnyKorn", version: VERSION }, { instructions: INSTRUCTIONS });
  const ro = { readOnlyHint: true, openWorldHint: true };
  server.registerTool("genesis402_catalog", { title: "List endpoints and prices (free)", description: "Free, no payment, read-only. Lists Genesis402 endpoints with name, HTTP path, USD price, title and parameter schema, read from the rail's live /.well-known/x402 manifest (refreshed every 10 minutes). Use it to find an endpoint that has no dedicated genesis402_* tool, then pass its exact name and parameters to genesis402_call. Filter by keyword to keep the list short (e.g. \"defi\", \"sec\", \"wiki\"); with no filter it returns every endpoint, up to 400. Returns the rail origin, total endpoint count, number matched, the current payer mode (QUOTE_ONLY, HOSTED or LIVE with its cap) and the matching endpoints.", inputSchema: { filter: z.string().max(60).optional().describe("Optional keyword to narrow the list, matched against endpoint name, title and tags, e.g. \"defi\", \"sec\", \"price\". Omit for all endpoints.") }, outputSchema: CATALOG_OUTPUT, annotations: ro }, async ({ filter }) => {
    await loadCatalog(); const f = (filter || "").toLowerCase();
    const rows = [...CATALOG.values()].filter((s) => !f || `${s.name} ${s.title || ""} ${(s.tags || []).join(" ")}`.toLowerCase().includes(f)).map((s) => ({ name: s.name, path: pathOf(s.name), price_usd: priceOf(s.name), title: s.title, parameters: s.parameters }));
    return ok({ origin: ORIGIN, total_endpoints: CATALOG.size, matched: rows.length, payer_mode: credit ? `CREDIT (cap $${credit.maxUsd}): prepaid rail credit, drawn per call after the quote` : payer ? `LIVE (cap $${payer.maxUsd})` : hosted ? "HOSTED: x402 PaymentRequired, pay with your own signed _meta[\"x402/payment\"] or payment_signature" : "QUOTE_ONLY", endpoints: rows.slice(0, 400) });
  });
  server.registerTool("genesis402_receipt", { title: "Look up a receipt (free)", description: "Free, no payment, read-only and idempotent. Fetches one receipt by id from the rail's public receipts feed (twin.unykorn.org/receipts) to confirm that a paid call was settled and delivered. Use after any paid call, or to check a genesis402_prove receipt, using the receipt id returned with that result. It does not list or search receipts; you need the exact id. Returns the receipt exactly as published: the task called, amount in USD, payment rail, settlement transaction hash, settler, payer and timestamp. An unknown id returns an error with HTTP status 404; nothing is charged either way.", inputSchema: { receipt_id: z.string().min(4).max(80).describe("The receipt id exactly as returned with a paid call result or by genesis402_prove, 4 to 80 characters.") }, outputSchema: RECEIPT_OUTPUT, annotations: ro }, async ({ receipt_id }) => {
    let r;
    try { r = await fetch(`${ORIGIN}/receipts/${encodeURIComponent(receipt_id)}`, { signal: AbortSignal.timeout(t.quoteMs) }); }
    catch { return fail({ error: "rail_unreachable", receipt_id }); }
    if (!r.ok) return fail({ status: r.status, receipt_id });
    const receipt = await r.json().catch(() => null);
    return receipt && typeof receipt === "object" && !Array.isArray(receipt) ? ok({ receipt_id, receipt }) : fail({ error: "malformed_receipt", receipt_id });
  });
  server.registerTool("genesis402_call", { title: "Call any endpoint", description: `Calls any of the ${CATALOG.size || "360+"} Genesis402 endpoints by name (DeFi, SEC filings, research, web/domain intel, AI text tools, multi-chain reads). Per-call prices $0.003 to $0.75 USDC; prepaid credit packs of $5 and $25 are also sold (credits-5, credits-25). Use for any endpoint without a dedicated tool; look up the name and parameters with genesis402_catalog first. Parameters are validated for free before any quote. Without payment (or a local payer) it returns an x402 PaymentRequired error result with the exact price and signs nothing; with a payment in _meta[\"x402/payment\"] (or payment_signature) it returns the result plus the settlement details.`, inputSchema: { endpoint: z.string().min(2).max(64).describe("Endpoint name exactly as listed by genesis402_catalog, e.g. \"defi-yields\" or \"wallet-brief\" (a leading slash is ignored)."), params: z.record(z.any()).optional().describe("Parameters for that endpoint as an object, matching the parameter schema shown in genesis402_catalog. Omit if the endpoint takes none."), ...PAY_ARG, ...TICKET_ARG }, outputSchema: PAID_OUTPUT, annotations: { readOnlyHint: false, openWorldHint: true } }, async ({ endpoint, params, payment_signature, settle_ticket }, extra) => {
    await loadCatalog(); const name = String(endpoint).replace(/^\//, "");
    if (CATALOG_OK && !CATALOG.has(name) && !KNOWN_PATHS[name]) return fail({ error: "unknown_endpoint", endpoint: name, did_you_mean: [...CATALOG.keys()].filter((k) => k.includes(name) || name.includes(k)).slice(0, 8) });
    if (!CATALOG_OK && !ENDPOINT_PATH_RE.test("/" + name)) return fail({ error: "bad_endpoint_name", paid: false, message: "The endpoint catalog is unavailable right now, so only a plain endpoint name (lowercase letters, digits and hyphens, optionally separated by /) is accepted. Nothing was sent." });
    return callPaid(name, params || {}, { ...opts, paymentSignature: payment_signature, payment: paymentOf(extra), ticket: ticketOf(extra, settle_ticket) });
  });
  for (const [tool, endpoint, blurb, schema] of NAMED) {
    // Every paid tool takes the recovery ticket as an argument too (re-review M-6): x402 MCP clients such as
    // @x402/mcp build _meta themselves, so an argument is the only way they can send it on a named tool.
    if (CATALOG_OK && !CATALOG.has(endpoint)) continue;
    server.registerTool(tool, { title: TITLES[tool] || tool, description: `${priceTag(endpoint)}. ${blurb} ${PAY_FLOW}`, inputSchema: { ...schema, ...PAY_ARG, ...TICKET_ARG }, outputSchema: PAID_OUTPUT, annotations: { readOnlyHint: false, openWorldHint: true } }, async ({ payment_signature, settle_ticket, ...p }, extra) => callPaid(endpoint, p, { ...opts, paymentSignature: payment_signature, payment: paymentOf(extra), ticket: ticketOf(extra, settle_ticket) }));
  }
  // Verdict API (POST /v1/verdict): registered whether or not the manifest lists it yet; a rail 404 answers "not available yet".
  server.registerTool("genesis402_verdict", { title: "Verdict: independent verdict on an address, contract, agent, domain or transaction", description: verdictDescription(sampleOffered("verdict")), inputSchema: { ...VERDICT_INPUT, ...PAY_ARG, ...TICKET_ARG }, outputSchema: PAID_OUTPUT, annotations: { readOnlyHint: false, openWorldHint: true } },
    async ({ subject, payment_signature, settle_ticket }, extra) => callPaid("verdict", { subject }, { ...opts, paymentSignature: payment_signature, payment: paymentOf(extra), ticket: ticketOf(extra, settle_ticket) }));
  return server;
}
