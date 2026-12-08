// Genesis402 MCP core: the x402 rail at https://twin.unykorn.org as MCP tools.
// Used by BOTH transports:
//   - index.mjs  : stdio (npx genesis402-mcp). Can pay itself with GENESIS402_PAYER_KEY + GENESIS402_LIVE=1.
//   - http.mjs   : hosted streamable-HTTP endpoint (https://twin.unykorn.org/mcp). Holds NO key, ever.
//                  It returns the price quote, or forwards a payment the CALLER signed
//                  (x402 v2 `payment_signature`), so the caller's wallet always pays for itself.
//
// Safe by default:
//   - Without a payer, a paid tool only returns the price quote (the 402 challenge). Nothing is signed.
//   - The server sets the price. This client never does; it only decides whether to accept it.
//   - Prices and paths come from the live /.well-known/x402 manifest, never hardcoded.
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { wrapFetchWithPaymentFromConfig, decodePaymentResponseHeader } from "@x402/fetch";
import { ExactEvmScheme } from "@x402/evm";
import { isPaymentPayload } from "@x402/core/schemas";
import { privateKeyToAccount } from "viem/accounts";
import { VERDICT_INPUT } from "./lib/schemas.mjs";

export const VERSION = "0.5.0";
const ORIGIN = (process.env.GENESIS402_ORIGIN || "https://twin.unykorn.org").replace(/\/$/, "");
const BASE = "eip155:8453";
const BASE_USDC = "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913";
const PAYMENT_META_KEY = "x402/payment";
const PAYMENT_RESPONSE_META_KEY = "x402/payment-response";
const CREDIT_HEADER = "X-Genesis402-Credit";
const CREDIT_TOKEN_RE = /^g402c_[A-Za-z0-9_-]{43}$/;
const KNOWN_PATHS = Object.freeze({ verdict: "/v1/verdict" });
const MAX_PAYMENT_BYTES = 16 * 1024;

// Seller identity: who is paid and who issues the receipt. The rail names its seller in the 402 (a `seller` block) and in
// /.well-known/x402; this package passes that block through unchanged. Until the rail names one, the package default below is
// reported with source "package": ERC-8004 agent 95721 on Base (IdentityRegistry 0x8004A169FB4a3325136EB29fA0ceB6D2e539a432).
// It is read-only information: nothing here decides a price or a payTo.
const REGISTRY_ADDRESS = "0x8004A169FB4a3325136EB29fA0ceB6D2e539a432";
const PACKAGE_SELLER = {
  agent: "genesis402", name: "Genesis402", agent_id: 95721, registry: `${BASE}:${REGISTRY_ADDRESS}`, registry_address: REGISTRY_ADDRESS, chain: "base", network: BASE,
  card: "https://twin.unykorn.org/.well-known/agent-registration.json", receipts: "https://twin.unykorn.org/receipts", storefront: "https://genesis402.com"
};
let MANIFEST_SELLER = null;
const sellerFrom = (s, source) => (s && typeof s === "object" && Number.isFinite(Number(s.agent_id)) ? { ...s, agent_id: Number(s.agent_id), source } : null);
// The seller to print: the 402's own block, else the manifest's, else the package default (labelled).
const resolveSeller = (challenge) => {
  const found = sellerFrom(challenge && challenge.seller, "rail") || MANIFEST_SELLER || { ...PACKAGE_SELLER, source: "package" };
  const addr = found.registry_address || (String(found.registry || "").split(":")[2] || REGISTRY_ADDRESS);
  return { ...found, registry: found.registry || `${BASE}:${addr}`, registry_address: addr, receipts: found.receipts || `${ORIGIN}/receipts`, chain: found.chain || "base" };
};
// A receipt that names its seller (seller_agent_id, seller_wallet, seller_registry) is reported with that seller, not the rail default.
// A treasury route is sold by a specialist and collected by the rail (collector 95721): its receipt names seller_specialist and collector_agent_id.
const COLLECTOR_ID = 95721;
const hasId = (v) => v !== null && v !== undefined && v !== "" && Number.isFinite(Number(v));
const specialistSeller = (slug, agentId, collector) => ({ agent: slug, name: "Genesis402 " + slug, agent_id: hasId(agentId) ? Number(agentId) : Number(collector) || COLLECTOR_ID, specialist: slug, collector: Number(collector) || COLLECTOR_ID,
  registry: `${BASE}:${REGISTRY_ADDRESS}`, registry_address: REGISTRY_ADDRESS, chain: "base", network: BASE, card: `${ORIGIN}/agents/${slug}/registration.json`, receipts: `${ORIGIN}/receipts?agent=${hasId(agentId) ? Number(agentId) : slug}`, storefront: "https://genesis402.com" });
const SLUG = /^[a-z][a-z0-9-]{0,39}$/;
const receiptSeller = (r) => {
  if (r && typeof r.seller_specialist === "string" && SLUG.test(r.seller_specialist)) return { seller: { ...specialistSeller(r.seller_specialist, r.seller_agent_id, r.collector_agent_id), source: "rail" } };
  return r && Number.isFinite(Number(r.seller_agent_id)) ? { seller: { agent_id: Number(r.seller_agent_id), registry: r.seller_registry, pay_to: r.seller_wallet } } : null;
};
// A route the manifest lists with its own seller (a desk-sold route) keeps that seller on paths that have no 402 in hand (payment_signature, FREE).
// A route the manifest lists with a `specialist` (and no seller of its own) is sold by that specialist; the collector is the rail (95721), and the payTo the rail quotes is not touched.
const routeSeller = (name) => {
  const s = CATALOG.get(name);
  if (s && s.seller) return { seller: s.seller };
  if (s && typeof s.specialist === "string" && SLUG.test(s.specialist)) return { seller: { ...specialistSeller(s.specialist, null, COLLECTOR_ID), ...(MANIFEST_SELLER && MANIFEST_SELLER.pay_to ? { pay_to: MANIFEST_SELLER.pay_to } : {}), source: "rail" } };
  return null;
};
const receiptsUrl = (seller) => seller.receipts || `${ORIGIN}/receipts`;
const withSeller = (obj, challenge) => { const seller = resolveSeller(challenge); return { ...obj, seller, receipts_url: receiptsUrl(seller) }; };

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
    MANIFEST_SELLER = sellerFrom(j.seller, "rail");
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

function decodeChallenge(res, body) {
  const h = res.headers.get("payment-required");
  if (h) { try { return JSON.parse(Buffer.from(h, "base64").toString("utf8")); } catch {} }
  return body && body.accepts ? body : null;
}
function baseQuote(challenge) {
  const a = (challenge?.accepts || []).find((x) => x.network === BASE && String(x.asset).toLowerCase() === BASE_USDC);
  if (!a) return null;
  const raw = String(a.amount ?? a.maxAmountRequired ?? "");
  if (!/^\d{1,30}$/.test(raw)) return null;
  const atomic = BigInt(raw);
  return { atomic: atomic.toString(), usd: Number(atomic) / 1e6, payTo: a.payTo, network: a.network };
}
async function preValidate(name, params) {
  try {
    const r = await fetch(ORIGIN + "/__validate", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name, params: params || {} }) });
    if (!r.ok) return null;
    const j = await r.json();
    return j.checked === true && j.valid === false ? j : null;
  } catch { return null; }
}

const isObj = (v) => !!v && typeof v === "object" && !Array.isArray(v);
const lc = (s) => String(s ?? "").toLowerCase();
const B64_RE = /^[A-Za-z0-9+/]+={0,2}$/;

function parseAtomic(v) {
  const s = String(v ?? "");
  return /^\d+$/.test(s) ? BigInt(s) : null;
}

function decodePaymentHeader(h) {
  if (typeof h !== "string") return null;
  const s = h.trim();
  if (!s || /^Payment\s/i.test(s)) return null;
  let text = s;
  if (!s.startsWith("{")) {
    if (!B64_RE.test(s) || s.length % 4 !== 0) return null;
    text = Buffer.from(s, "base64").toString("utf8");
    if (Buffer.from(text, "utf8").toString("base64") !== s) return null;
  }
  try {
    const j = JSON.parse(text);
    return isObj(j) ? j : null;
  } catch {
    return null;
  }
}

function laneMatches(lane, accepted) {
  if (!isObj(lane) || !isObj(accepted)) return false;
  const laneAtomic = parseAtomic(lane.amount ?? lane.maxAmountRequired);
  const accAtomic = parseAtomic(accepted.amount ?? accepted.maxAmountRequired);
  if (laneAtomic === null || accAtomic === null || laneAtomic !== accAtomic) return false;
  return (
    lane.scheme === accepted.scheme &&
    lane.network === accepted.network &&
    lc(lane.asset) === lc(accepted.asset) &&
    lc(lane.payTo) === lc(accepted.payTo)
  );
}

function checkSignedPayment(header, challenge) {
  const p = decodePaymentHeader(header);
  if (!p || !isObj(p.accepted)) return { ok: false, error: "invalid_payment_signature" };
  const lanes = Array.isArray(challenge?.accepts) ? challenge.accepts : [];
  const matchedLane = lanes.find((lane) => laneMatches(lane, p.accepted));
  if (!matchedLane) return { ok: false, error: "quote_changed" };
  const quotedAtomic = parseAtomic(matchedLane.amount ?? matchedLane.maxAmountRequired);
  const base = isObj(p.payload) ? p.payload : p;
  const auth = isObj(base.authorization) ? base.authorization : isObj(base.auth) ? base.auth : base;
  if (!isObj(auth) || auth.value === undefined || auth.to === undefined) return { ok: false, error: "invalid_payment_signature" };
  const authAtomic = parseAtomic(auth.value);
  if (authAtomic === null || authAtomic !== quotedAtomic || lc(auth.to) !== lc(matchedLane.payTo)) {
    return { ok: false, error: "quote_changed" };
  }
  const pl = isObj(p.payload) ? p.payload : null;
  for (const c of [pl && pl.authorization, pl && pl.auth, pl, p.authorization, p.auth]) {
    if (!isObj(c)) continue;
    if (c.value !== undefined) {
      const v = parseAtomic(c.value);
      if (v === null || v !== quotedAtomic) return { ok: false, error: "quote_changed" };
    }
    if (c.to !== undefined && lc(c.to) !== lc(matchedLane.payTo)) return { ok: false, error: "quote_changed" };
  }
  return { ok: true, lane: matchedLane, atomic: quotedAtomic.toString() };
}

function hasMovementEvidence(body, settlement) {
  if (settlement && (settlement.transaction || settlement.tx_hash || settlement.success === true)) return true;
  if (!isObj(body)) return false;
  return Boolean(body.owed_ticket || body.settle_ticket || body.tx_hash || body.transaction || body.already_delivered);
}

const exactAccepts = (challenge) => (Array.isArray(challenge?.accepts) ? challenge.accepts : [])
  .filter((lane) => lane && lane.scheme === "exact" && lane.amount !== undefined)
  .map((lane) => Object.fromEntries(["scheme", "network", "amount", "asset", "payTo", "maxTimeoutSeconds", "extra"]
    .filter((key) => lane[key] !== undefined).map((key) => [key, lane[key]])));
const canonical = (value) => Array.isArray(value) ? value.map(canonical) :
  value && typeof value === "object" ? Object.fromEntries(Object.keys(value).sort().map((key) => [key, canonical(value[key])])) : value;
const same = (left, right) => JSON.stringify(canonical(left)) === JSON.stringify(canonical(right));
const contained = (expected, actual) => expected == null || (!!actual && typeof actual === "object" &&
  Object.keys(expected).every((key) => same(expected[key], actual[key])));
function matchesAccepted(accepts, accepted) {
  if (!isObj(accepted)) return null;
  const { extra: actualExtra, ...actual } = accepted;
  return accepts.find((quoted) => {
    const { extra: quotedExtra, ...requirements } = quoted;
    return same(requirements, actual) && contained(quotedExtra, actualExtra);
  }) || null;
}
function paymentRequired(challenge, url, message, extra = {}) {
  const accepts = exactAccepts(challenge);
  if (!accepts.length) return fail({ mode: "QUOTE_ONLY", paid: false, error: "no_exact_lane", resource: url, price: baseQuote(challenge) });
  const resource = challenge?.resource && typeof challenge.resource === "object"
    ? { url: challenge.resource.url || url, mimeType: challenge.resource.mimeType || "application/json", ...(typeof challenge.resource.description === "string" ? { description: challenge.resource.description } : {}) }
    : { url, mimeType: "application/json" };
  const obj = withSeller({
    x402Version: 2, error: message, resource, accepts,
    mode: "PAYMENT_REQUIRED", paid: false, price: baseQuote({ accepts }), ...extra,
    how_to_pay: `Sign one quoted lane and call this tool again with the PaymentPayload in _meta["${PAYMENT_META_KEY}"] (or the base64 PAYMENT-SIGNATURE value as payment_signature).`
  }, challenge);
  return { ...text(obj), structuredContent: obj, isError: true };
}
const sampleReceipt = (body) => {
  const receipt = isObj(body?.receipt) ? body.receipt : {};
  return receipt.sample === true || receipt.rail === "sample" || receipt.payment?.rail === "sample";
};
const sampleNote = "This was the rail's free first call for this wallet. Nothing was settled or charged.";
const sampleResult = (body, challenge, quote) => ok(withSeller({
  mode: "SAMPLE", paid: false, sample: true, charged_usd: 0, payment_status: "not_charged",
  sample_note: sampleNote, price: quote, settlement: null, result: body
}, challenge));
const redactSecret = (value, secret) => {
  if (typeof value === "string") return value.replaceAll(secret, "[redacted]");
  if (Array.isArray(value)) return value.map((entry) => redactSecret(entry, secret));
  if (isObj(value)) return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, redactSecret(entry, secret)]));
  return value;
};
const paymentResponseMeta = (result, settlement) => settlement
  ? { ...result, _meta: { [PAYMENT_RESPONSE_META_KEY]: settlement } }
  : result;
function validatePaymentPayload(payment, challenge) {
  if (!isObj(payment)) return { error: "invalid_payment_payload" };
  let bytes;
  try { bytes = Buffer.byteLength(JSON.stringify(payment), "utf8"); } catch { return { error: "invalid_payment_payload" }; }
  if (bytes > MAX_PAYMENT_BYTES || payment.x402Version !== 2 || !isPaymentPayload(payment) || payment.accepted?.scheme !== "exact") {
    return { error: "invalid_payment_payload" };
  }
  const lane = matchesAccepted(exactAccepts(challenge), payment.accepted);
  return lane ? { lane } : { error: "quote_changed" };
}
const topUpLinks = () => [...CATALOG.values()]
  .filter((service) => /^credits-\d+$/.test(String(service.name)))
  .sort((a, b) => Number(a.name.slice(8)) - Number(b.name.slice(8)))
  .map((service) => ORIGIN + pathOf(service.name));

async function callWithCredit(name, url, init, challenge, quote, credit, quoteStyle) {
  let response;
  try {
    response = await fetch(url, { ...init, headers: { ...init.headers, [CREDIT_HEADER]: credit.token }, redirect: "error", signal: AbortSignal.timeout(60000) });
  } catch {
    const obj = withSeller({
      mode: "PAYMENT_UNCONFIRMED", paid: "unknown", paid_with: "credit", payment_status: "may_have_been_drawn",
      error: "credit_call_unconfirmed", resource: url, price: quote,
      recovery: { resource: url, balance_url: `${ORIGIN}/credits/balance`, how_to_recover: `Check the balance at ${ORIGIN}/credits/balance before paying for this call another way. Retrying draws the credit again.` }
    }, challenge);
    return { ...text(obj), structuredContent: obj, isError: true };
  }
  const body = await response.json().catch(() => null);
  const safeBody = redactSecret(body, credit.token);
  const receipt = isObj(body?.receipt) ? body.receipt : {};
  const credits = isObj(body?.credits) ? body.credits : {};
  const creditSummary = {};
  for (const key of ["credit_id", "debit_id", "balance_usd"]) if (credits[key] !== undefined) creditSummary[key] = String(credits[key]).slice(0, 80);
  if (typeof credits.refunded === "boolean") creditSummary.balance_restored = credits.refunded;
  if (response.ok && sampleReceipt(body)) return sampleResult(safeBody, challenge, quote);
  if (response.ok && (receipt.rail === "credits" || receipt.settled_by === "prepaid credit" || receipt.payment?.rail === "credits")) {
    return ok(withSeller({ mode: "PAID", paid: true, paid_with: "credit", payment_status: "settled", price: quote, settlement: null, credits: creditSummary, result: safeBody }, challenge));
  }
  const error = typeof body?.error === "string" ? redactSecret(body.error, credit.token) : "credit_call_failed";
  if (["credit_token_invalid", "credits_insufficient"].includes(error)) {
    const status = error === "credit_token_invalid" ? "rejected" : "insufficient";
    const creditInfo = {
      status,
      top_up: topUpLinks(),
      balance_url: `${ORIGIN}/credits/balance`,
      ...(typeof body?.credit_id === "string" ? { credit_id: body.credit_id.slice(0, 80) } : {}),
      ...(body?.balance_usd !== undefined ? { balance_usd: String(body.balance_usd).slice(0, 40) } : {})
    };
    const creditFailure = {
      credit: creditInfo
    };
    if (quoteStyle !== "legacy") return paymentRequired(challenge, url, `${error}: the configured prepaid credit could not pay this call.`, creditFailure);
    return ok(withSeller({
      mode: "QUOTE_ONLY", paid: false, error, price: quote, resource: url,
      ...creditFailure
    }, challenge));
  }
  if (credits.refunded === true || body?.charged === false || (response.status >= 400 && response.status < 500 && response.status !== 409)) {
    return fail(withSeller({ mode: "QUOTE_ONLY", paid: false, paid_with: "credit", error, price: quote, credits: creditSummary }, challenge));
  }
  const obj = withSeller({
    mode: "PAYMENT_UNCONFIRMED", paid: "unknown", paid_with: "credit", payment_status: "may_have_been_drawn",
    error: "credit_call_unconfirmed", price: quote, resource: url,
    recovery: { resource: url, balance_url: `${ORIGIN}/credits/balance`, how_to_recover: `Check the balance at ${ORIGIN}/credits/balance before paying for this call another way.` }
  }, challenge);
  return { ...text(obj), structuredContent: obj, isError: true };
}

// payer: { paidFetch, maxUsd } for the local stdio server with its own key, or null.
// paymentSignature: an x402 v2 payment the CALLER signed for this exact quote (hosted mode).
async function callPaid(name, params, payer, paymentSignature, payment, credit, quoteStyle) {
  const url = ORIGIN + pathOf(name);
  const init = { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ params }) };
  const invalid = await preValidate(name, params);
  if (invalid) return fail({ error: "invalid_input", endpoint: name, message: invalid.message, checked_by: "free /__validate - nothing was charged and no quote was requested" });
  if (payment !== undefined && paymentSignature !== undefined) return fail({ error: "two_payments", paid: false, message: "Send one payment: either _meta[\"x402/payment\"] or payment_signature." });

  if (paymentSignature !== undefined) {
    if (typeof paymentSignature !== "string" || !paymentSignature.trim() || /^Payment\s/i.test(paymentSignature.trim())) {
      return fail({
        error: "invalid_payment_signature",
        paid: false,
        message: "payment_signature must be a canonical x402 v2 header (MPP credentials are refused); nothing was sent"
      });
    }
    if (!decodePaymentHeader(paymentSignature)) {
      return fail({
        error: "invalid_payment_signature",
        paid: false,
        message: "payment_signature is not a valid canonical x402 v2 payment header; nothing was sent"
      });
    }
  }

  const probe = await fetch(url, { ...init, redirect: "error" });
  const probeBody = await probe.json().catch(() => null);
  if (probe.status !== 402) {
    if (probe.ok) return ok(withSeller({ mode: "FREE", paid: false, result: probeBody }, routeSeller(name)));
    if (name === "verdict" && probe.status === 404) return fail({ mode: "FREE", paid: false, error: "not_available_yet", status: 404, message: "The verdict endpoint is not available on the rail yet. Nothing was charged." });
    return fail({ status: probe.status, ...(isObj(probeBody) ? probeBody : {}) });
  }
  const challenge = decodeChallenge(probe, probeBody);
  const quote = baseQuote(challenge);

  if (payment !== undefined) {
    const checked = validatePaymentPayload(payment, challenge);
    if (checked.error) return paymentRequired(challenge, url, checked.error === "quote_changed"
      ? "No matching payment requirements found: the signed payment does not match the current quote. Nothing was forwarded or charged."
      : "Invalid x402 v2 PaymentPayload. It was not forwarded and nothing was charged.");
    let response;
    try {
      response = await fetch(url, {
        ...init, redirect: "error",
        headers: { ...init.headers, "PAYMENT-SIGNATURE": Buffer.from(JSON.stringify(payment), "utf8").toString("base64") }
      });
    } catch {
      const obj = withSeller({ mode: "PAYMENT_UNCONFIRMED", paid: "unknown", payment_status: "may_have_settled", error: "rail_unreachable", message: "The rail did not answer after the payment was sent. Do not pay again until you have checked whether it settled." }, challenge);
      return { ...text(obj), structuredContent: obj, isError: true };
    }
    const body = await response.json().catch(() => null);
    if (response.ok && sampleReceipt(body)) return sampleResult(body, challenge, quote);
    let settlement = null;
    const settlementHeader = response.headers.get("payment-response") || response.headers.get("x-payment-response");
    if (settlementHeader) { try { settlement = decodePaymentResponseHeader(settlementHeader); } catch {} }
    if (response.ok) {
      const result = ok(withSeller({ mode: "PAID", paid: true, payment_status: "settled", price: quote, settlement, result: body }, challenge));
      return paymentResponseMeta(result, settlement);
    }
    if (hasMovementEvidence(body, settlement)) {
      const obj = withSeller({ mode: "PAYMENT_UNCONFIRMED", paid: "unknown", payment_status: "may_have_settled", status: response.status, error: "payment_unconfirmed", message: "Your payment may already have been taken. Do not pay again.", settlement }, challenge);
      return { ...text(obj), structuredContent: obj, isError: true };
    }
    if (response.status === 402 && body?.error === "settlement_failed") return paymentRequired(decodeChallenge(response, body) || challenge, url, "The rail reports that settlement failed and no funds moved. Sign a new payment only after reviewing the fresh quote.");
    return fail(withSeller({ mode: "QUOTE_ONLY", paid: false, status: response.status, ...(isObj(body) ? body : {}) }, challenge));
  }

  if (paymentSignature !== undefined) {
    const check = checkSignedPayment(paymentSignature, challenge);
    if (!check.ok) {
      return fail({
        error: check.error,
        paid: false,
        message: check.error === "quote_changed" ? "price or payee changed; nothing was paid" : "payment_signature is invalid for this quote; nothing was paid",
        quote
      });
    }
    let res;
    try { res = await fetch(url, { ...init, redirect: "error", headers: { ...init.headers, "PAYMENT-SIGNATURE": paymentSignature.trim() } }); }
    catch {
      const obj = withSeller({ mode: "PAYMENT_UNCONFIRMED", paid: "unknown", payment_status: "may_have_settled", error: "rail_unreachable", message: "The rail did not answer after the payment was sent. Do not pay again until you have checked whether it settled." }, challenge);
      return { ...text(obj), structuredContent: obj, isError: true };
    }
    const body = await res.json().catch(() => null);
    let settlement = null; const pr = res.headers.get("payment-response") || res.headers.get("x-payment-response");
    if (pr) { try { settlement = decodePaymentResponseHeader(pr); } catch {} }
    if (res.ok && sampleReceipt(body)) return sampleResult(body, challenge, quote);
    if (res.ok) {
      const result = ok(withSeller({ mode: "PAID", paid: true, payment_status: "settled", price: quote, settlement, result: body }, challenge));
      return paymentResponseMeta(result, settlement);
    }
    if (hasMovementEvidence(body, settlement)) {
      return fail(withSeller({ mode: "PAYMENT_UNCONFIRMED", status: res.status, paid: "unknown", payment_status: "may_have_settled", message: "Your payment may already have been taken. Do not pay again.", settlement, ...(isObj(body) ? body : {}) }, challenge));
    }
    return fail(withSeller({ mode: "QUOTE_ONLY", status: res.status, paid: false, ...(isObj(body) ? body : {}) }, challenge));
  }

  if (credit) {
    if (!quote) return fail({ error: "price_unknown", paid: false, message: "No Base USDC quote is available; nothing was sent with the credit." });
    if (quote.usd > credit.maxUsd) return fail({ error: "price_above_cap", quote, cap_usd: credit.maxUsd, paid: false });
    return callWithCredit(name, url, init, challenge, quote, credit, quoteStyle);
  }

  if (!payer) {
    if (quoteStyle !== "legacy") return paymentRequired(challenge, url, "Payment required to access this tool.");
    return ok(withSeller({
      mode: "QUOTE_ONLY", paid: false, resource: url, price: quote,
      also_accepted_networks: (challenge?.accepts || []).map((a) => a.network),
      what_you_get: challenge?.resource?.description || challenge?.resource?.what_you_get,
      payment_required_b64: probe.headers.get("payment-required") || null,
      how_to_pay: "Sign an x402 v2 payment for this quote with your own wallet (e.g. @x402/fetch, Coinbase AgentKit/CDP wallet) and call this tool again with payment_signature=<the PAYMENT-SIGNATURE header value>. Browse all endpoints at https://twin.unykorn.org/catalog or call " + url + " directly over HTTP with any x402 client. This server never holds your keys."
    }, challenge));
  }
  if (!quote) return fail({ error: "no_base_usdc_lane" });
  if (quote.usd > payer.maxUsd) return fail({ error: "price_above_cap", quote, cap_usd: payer.maxUsd });
  let res;
  try { res = await payer.paidFetch(url, init); }
  catch (e) { return fail({ error: "payment_not_made", message: String(e?.message || e).slice(0, 300), quote, cap_usd: payer.maxUsd }); }
  const body = await res.json().catch(() => null);
  let settlement = null; const pr = res.headers.get("payment-response") || res.headers.get("x-payment-response");
  if (pr) { try { settlement = decodePaymentResponseHeader(pr); } catch {} }
  return res.ok ? ok(withSeller({ mode: "PAID", paid: true, price: quote, settlement, result: body }, challenge)) : fail({ status: res.status, paid: false, ...body });
}

/** Optional local EIP-3009 Base USDC payer; quote-only unless GENESIS402_LIVE=1 and GENESIS402_PAYER_KEY are set. */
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
  return { paidFetch: wrapFetchWithPaymentFromConfig(fetch, { schemes: [{ network: BASE, client: new ExactEvmScheme(account) }], spendControls: { maxAmountPerPayment: `$${maxUsd}` } }), maxUsd };
}

/** Optional prepaid rail credit; quote-only unless live mode and a well-formed token are configured. */
export function creditFromEnv() {
  const token = process.env.GENESIS402_CREDIT_TOKEN || "";
  if (process.env.GENESIS402_LIVE !== "1" || !token) return null;
  if (!CREDIT_TOKEN_RE.test(token)) {
    process.stderr.write("[genesis402] GENESIS402_CREDIT_TOKEN has an invalid format; staying quote-only\n");
    return null;
  }
  const maxUsd = Number(process.env.GENESIS402_MAX_USD ?? "0.25");
  if (!Number.isFinite(maxUsd) || maxUsd <= 0) {
    process.stderr.write(`[genesis402] GENESIS402_MAX_USD="${process.env.GENESIS402_MAX_USD}" is not positive; staying quote-only\n`);
    return null;
  }
  return { token, maxUsd };
}

// ---------------------------------------------------------------------------
// Output schemas. Every successful call returns structuredContent matching one of these.
// ---------------------------------------------------------------------------
import { PAID_OUTPUT, CATALOG_OUTPUT, RECEIPT_OUTPUT, PAY_FLOW, PAY_ARG, INSTRUCTIONS } from "./lib/schemas.mjs";
import { NAMED, TITLES } from "./lib/named-tools.mjs";

export async function createServer({
  payer = null,
  hosted = false,
  creditToken = null,
  creditMaxUsd,
  quoteStyle = process.env.GENESIS402_QUOTE_STYLE === "legacy" ? "legacy" : "x402"
} = {}) {
  if (!["x402", "legacy"].includes(quoteStyle)) throw new Error('quoteStyle must be "x402" or "legacy"');
  let credit = null;
  if (creditToken) {
    if (typeof creditToken !== "string" || !CREDIT_TOKEN_RE.test(creditToken)) throw new Error("creditToken has an invalid format");
    const maxUsd = Number(creditMaxUsd ?? process.env.GENESIS402_MAX_USD ?? "0.25");
    if (!Number.isFinite(maxUsd) || maxUsd <= 0) throw new Error("creditMaxUsd must be a positive number");
    credit = { token: creditToken, maxUsd };
  }
  await loadCatalog();
  const server = new McpServer({ name: "genesis402", title: "Genesis402 by UnyKorn", version: VERSION }, { instructions: INSTRUCTIONS });
  const ro = { readOnlyHint: true, openWorldHint: true };
  server.registerTool("genesis402_catalog", { title: "List endpoints and prices (free)", description: "Free, no payment, read-only. Lists Genesis402 endpoints with name, HTTP path, USD price, title and parameter schema, read from the rail's live /.well-known/x402 manifest (refreshed every 10 minutes). Use it to find an endpoint that has no dedicated genesis402_* tool, then pass its exact name and parameters to genesis402_call. Filter by keyword to keep the list short (e.g. \"defi\", \"sec\", \"wiki\"); with no filter it returns every endpoint, up to 400. Returns the rail origin, total endpoint count, number matched, the current payer mode (QUOTE_ONLY, HOSTED or LIVE with its cap) and the matching endpoints.", inputSchema: { specialist: z.string().max(40).optional().describe("Optional specialist to list only its endpoints: prices, chain-reader, defi, web, geo-records, research, ai-tools or utilities."), filter: z.string().max(60).optional().describe("Optional keyword to narrow the list, matched against endpoint name, title and tags, e.g. \"defi\", \"sec\", \"price\". Omit for all endpoints.") }, outputSchema: CATALOG_OUTPUT, annotations: ro }, async ({ filter, specialist }) => {
    await loadCatalog(); const f = (filter || "").toLowerCase();
    const by = {}; for (const s of CATALOG.values()) { const k = s.specialist || "none"; by[k] = (by[k] || 0) + 1; }
    const rows = [...CATALOG.values()].filter((s) => (!f || `${s.name} ${s.title || ""} ${s.specialist || ""} ${(s.tags || []).join(" ")}`.toLowerCase().includes(f)) && (!specialist || s.specialist === specialist))
      .sort((a, b) => { const x = a.specialist || "~", y = b.specialist || "~"; return x < y ? -1 : x > y ? 1 : String(a.name) < String(b.name) ? -1 : 1; })
      .map((s) => ({ name: s.name, path: pathOf(s.name), price_usd: priceOf(s.name), title: s.title, parameters: s.parameters, specialist: s.specialist || undefined }));
    return ok(withSeller({ origin: ORIGIN, total_endpoints: CATALOG.size, matched: rows.length, by_specialist: by, payer_mode: credit ? `CREDIT (cap $${credit.maxUsd})` : payer ? `LIVE (cap $${payer.maxUsd})` : hosted ? "HOSTED: x402 quote, pay with your signed payment" : "QUOTE_ONLY", endpoints: rows.slice(0, 400) }, null));
  });
  server.registerTool("genesis402_receipt", { title: "Look up a receipt (free)", description: "Free, no payment, read-only and idempotent. Fetches one receipt by id from the rail's public receipts feed (twin.unykorn.org/receipts) to confirm that a paid call was settled and delivered. Use after any paid call, or to check a genesis402_prove receipt, using the receipt id returned with that result. It does not list or search receipts; you need the exact id. Returns the receipt exactly as published: the task called, amount in USD, payment rail, settlement transaction hash, settler, payer and timestamp. An unknown id returns an error with HTTP status 404; nothing is charged either way.", inputSchema: { receipt_id: z.string().min(4).max(80).describe("The receipt id exactly as returned with a paid call result or by genesis402_prove, 4 to 80 characters.") }, outputSchema: RECEIPT_OUTPUT, annotations: ro }, async ({ receipt_id }) => {
    const r = await fetch(`${ORIGIN}/receipts/${encodeURIComponent(receipt_id)}`);
    if (!r.ok) return fail({ status: r.status, receipt_id });
    const receipt = await r.json().catch(() => null);
    return receipt && typeof receipt === "object" && !Array.isArray(receipt) ? ok(withSeller({ receipt_id, receipt }, receiptSeller(receipt))) : fail({ error: "malformed_receipt", receipt_id });
  });
  server.registerTool("genesis402_call", { title: "Call any endpoint", description: `Calls any of the ${CATALOG.size ? CATALOG.size + " " : ""}Genesis402 endpoints by name (DeFi, SEC filings, research, web/domain intel, AI text tools, multi-chain reads). Each endpoint has its own price in USDC on Base, listed by genesis402_catalog. Use for any endpoint without a dedicated tool; look up the name and parameters with genesis402_catalog first. Parameters are validated for free before any quote. Without payment (or a local payer or credit token) it returns the exact price quote and signs nothing; with an x402 payment it returns the result plus settlement details.`, inputSchema: { endpoint: z.string().min(2).max(64).describe("Endpoint name exactly as listed by genesis402_catalog, e.g. \"defi-yields\" or \"wallet-brief\" (a leading slash is ignored)."), params: z.record(z.any()).optional().describe("Parameters for that endpoint as an object, matching the parameter schema shown in genesis402_catalog. Omit if the endpoint takes none."), ...PAY_ARG }, outputSchema: PAID_OUTPUT, annotations: { readOnlyHint: false, openWorldHint: true } }, async ({ endpoint, params, payment_signature }, extra) => {
    await loadCatalog(); const name = String(endpoint).replace(/^\//, "");
    if (CATALOG_OK && !CATALOG.has(name) && !KNOWN_PATHS[name]) return fail({ error: "unknown_endpoint", endpoint: name, did_you_mean: [...CATALOG.keys()].filter((k) => k.includes(name) || name.includes(k)).slice(0, 8) });
    const payment = extra?._meta?.[PAYMENT_META_KEY];
    return callPaid(name, params || {}, payer, payment_signature, payment, credit, quoteStyle);
  });
  for (const [tool, endpoint, blurb, schema] of NAMED) {
    if (CATALOG_OK && !CATALOG.has(endpoint)) continue;
    server.registerTool(tool, { title: TITLES[tool] || tool, description: `${priceTag(endpoint)}. ${blurb} ${PAY_FLOW}`, inputSchema: { ...schema, ...PAY_ARG }, outputSchema: PAID_OUTPUT, annotations: { readOnlyHint: false, openWorldHint: true } }, async ({ payment_signature, ...p }, extra) => callPaid(endpoint, p, payer, payment_signature, extra?._meta?.[PAYMENT_META_KEY], credit, quoteStyle));
  }

  server.registerTool("genesis402_verdict", {
    title: "Independent risk verdict",
    description: `Independent verdict on one address, contract, agent, domain or transaction. Returns clear, caution, block or unknown with a score, named reasons and sources, and a signed receipt. A screening signal only, not legal advice or a sanctions clearance. ${PAY_FLOW}`,
    inputSchema: { ...VERDICT_INPUT, ...PAY_ARG },
    outputSchema: PAID_OUTPUT,
    annotations: { readOnlyHint: false, openWorldHint: true }
  }, async ({ subject, payment_signature }, extra) => callPaid("verdict", { subject }, payer, payment_signature, extra?._meta?.[PAYMENT_META_KEY], credit, quoteStyle));

  server.registerPrompt("counterparty-due-diligence", {
    title: "Counterparty registry & sanctions workflow",
    description: "Run GLEIF/SEC entity resolution and consolidated UN/OFAC/EU/UK sanctions screening on a company before transacting.",
    argsSchema: { query: z.string().min(3).max(200).describe("Legal entity name or 20-character LEI.") }
  }, async ({ query }) => ({
    messages: [{
      role: "user",
      content: {
        type: "text",
        text: `Verify counterparty "${query}" using genesis402_counterparty_report (and genesis402_company_lookup if additional parent/SEC filing detail is needed). Quote the exact price first if no payment_signature is provided, summarize any registry match and sanctions signals clearly, and state that outputs are public-data signals rather than legal advice or KYC determinations.`
      }
    }]
  }));

  server.registerPrompt("screen-wallet-sanctions", {
    title: "Wallet risk & multi-chain screening",
    description: "Screen a blockchain wallet for OFAC SDN hits, scam blocklists, and multi-chain activity.",
    argsSchema: { address: z.string().min(4).max(120).describe("Wallet address to screen.") }
  }, async ({ address }) => ({
    messages: [{
      role: "user",
      content: {
        type: "text",
        text: `Screen wallet "${address}" with genesis402_screen_sanctions (any chain) and, if EVM 0x-formatted, genesis402_wallet_brief for balance/activity context. Quote prices first unless payment_signature is supplied, preserve unavailable chain reads distinctly from zero balances, and cite the returned evidence hash and receipt link.`
      }
    }]
  }));

  server.registerPrompt("verify-x402-receipt", {
    title: "Verify signed x402 payment receipt",
    description: "Look up an Ed25519-signed Genesis402 receipt by id and report its settlement metadata.",
    argsSchema: { receipt_id: z.string().min(4).max(80).describe("Genesis402 receipt identifier.") }
  }, async ({ receipt_id }) => ({
    messages: [{
      role: "user",
      content: {
        type: "text",
        text: `Call genesis402_receipt (free) with receipt_id "${receipt_id}" and summarize task, USD amount, settlement lane, transaction hash, seller identity, and timestamp.`
      }
    }]
  }));

  server.registerResource("genesis402-catalog", "genesis402://catalog", {
    title: "Genesis402 live x402 endpoint catalog",
    description: "Live JSON snapshot of payable endpoints, prices, and specialist groupings from /.well-known/x402.",
    mimeType: "application/json"
  }, async (uri) => {
    await loadCatalog();
    const by_specialist = {};
    const endpoints = [];
    for (const s of CATALOG.values()) {
      const k = s.specialist || "none";
      by_specialist[k] = (by_specialist[k] || 0) + 1;
      endpoints.push({ name: s.name, path: pathOf(s.name), price_usd: priceOf(s.name), specialist: s.specialist || undefined, title: s.title });
    }
    return { contents: [{ uri: uri.href, mimeType: "application/json", text: JSON.stringify({ origin: ORIGIN, total_endpoints: endpoints.length, by_specialist, endpoints }, null, 2) }] };
  });

  server.registerResource("genesis402-status", "genesis402://status", {
    title: "Genesis402 rail health & guardian status",
    description: "Current live rail status snapshot from /status (payable counts, deliveries, market standing).",
    mimeType: "application/json"
  }, async (uri) => {
    const r = await fetch(`${ORIGIN}/status`);
    const body = await r.text();
    return { contents: [{ uri: uri.href, mimeType: "application/json", text: body }] };
  });

  server.registerResource("genesis402-seller", "genesis402://seller", {
    title: "Genesis402 ERC-8004 seller identity",
    description: "On-chain Base ERC-8004 seller registration and receipt verification endpoints for agent #95721.",
    mimeType: "application/json"
  }, async (uri) => ({
    contents: [{ uri: uri.href, mimeType: "application/json", text: JSON.stringify(resolveSeller(null), null, 2) }]
  }));

  return server;
}
