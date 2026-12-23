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
import { x402Client, x402HTTPClient, decodePaymentResponseHeader } from "@x402/fetch";
import { ExactEvmScheme } from "@x402/evm";
import { privateKeyToAccount } from "viem/accounts";

export const VERSION = "0.4.2";
export const BRAND = "Genesis402 by UnyKorn LLC";
export const SERVER_NAME = "io.github.FTHTrading/genesis402-mcp";
export const MCP_URL = "https://twin.unykorn.org/mcp";
export const AUDIT_URL = "https://audit.genesis402.com";
export const SUPPORT_EMAIL = "support@unykorn.org";
const ORIGIN = (process.env.GENESIS402_ORIGIN || "https://twin.unykorn.org").replace(/\/$/, "");
const BASE = "eip155:8453";
const BASE_USDC = "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913";

// Seller identity: who is paid and who issues the receipt. The rail names its seller in the 402 (a `seller` block) and in
// /.well-known/x402; this package passes that block through unchanged. Until the rail names one, the package default below is
// reported with source "package": ERC-8004 agent 95721 on Base (IdentityRegistry 0x8004A169FB4a3325136EB29fA0ceB6D2e539a432).
// It is read-only information: nothing here decides a price or a payTo.
const REGISTRY_ADDRESS = "0x8004A169FB4a3325136EB29fA0ceB6D2e539a432";
const PACKAGE_SELLER = {
  agent: "genesis402", name: BRAND, agent_id: 95721, registry: `${BASE}:${REGISTRY_ADDRESS}`, registry_address: REGISTRY_ADDRESS, chain: "base", network: BASE,
  card: "https://twin.unykorn.org/.well-known/agent-registration.json", receipts: "https://twin.unykorn.org/receipts", storefront: AUDIT_URL, operator: "UnyKorn LLC", support_email: SUPPORT_EMAIL
};
let MANIFEST_SELLER = null;
const SELLER_TEXT = new Set(["agent", "name", "registry", "registry_address", "chain", "pay_to", "card", "specialist", "receipts", "storefront", "operator", "support_email"]);
const sellerFrom = (s, source) => {
  if (!s || typeof s !== "object" || !Number.isFinite(Number(s.agent_id))) return null;
  const officialCollector = s.agent === "genesis402" || Number(s.agent_id) === COLLECTOR_ID;
  // Optional fields of the wrong type are dropped: a bad seller block must not turn a paid result into a schema error.
  const clean = Object.fromEntries(Object.entries(s).filter(([k, v]) => !SELLER_TEXT.has(k) || typeof v === "string"));
  if (hasId(clean.collector)) clean.collector = Number(clean.collector); else delete clean.collector;
  return {
    ...clean,
    agent_id: Number(s.agent_id),
    ...(officialCollector ? { name: BRAND, operator: "UnyKorn LLC", support_email: SUPPORT_EMAIL, storefront: clean.storefront || AUDIT_URL } : {}),
    source
  };
};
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
const specialistSeller = (slug, agentId, collector) => ({ agent: slug, name: `${BRAND} — ${slug}`, agent_id: hasId(agentId) ? Number(agentId) : Number(collector) || COLLECTOR_ID, specialist: slug, collector: Number(collector) || COLLECTOR_ID,
  registry: `${BASE}:${REGISTRY_ADDRESS}`, registry_address: REGISTRY_ADDRESS, chain: "base", network: BASE, card: `${ORIGIN}/agents/${slug}/registration.json`, receipts: `${ORIGIN}/receipts?agent=${hasId(agentId) ? Number(agentId) : slug}`, storefront: AUDIT_URL, operator: "UnyKorn LLC", support_email: SUPPORT_EMAIL });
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

// Indentation multiplies the size of deeply nested or very large answers past the client's message limit, so those stay compact.
const pretty = (obj) => { const flat = JSON.stringify(obj); if (flat.length > 500_000 || /[[{]{50}|(?:\{"[^"]{0,40}":){50}/.test(flat)) return flat; const t = JSON.stringify(obj, null, 2); return t.length > 1_000_000 ? flat : t; };
const text = (obj) => ({ content: [{ type: "text", text: typeof obj === "string" ? obj : pretty(obj) }] });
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
let failedAt = 0; // a manifest that just failed is not asked again for 30 s (10 s if none was ever read), so a paid call is not kept waiting for it
export async function loadCatalog(force) {
  if (!force && ((CATALOG_OK && Date.now() - loadedAt < 10 * 60 * 1000) || Date.now() - failedAt < (CATALOG_OK ? 30_000 : 10_000))) return;
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), 8000);
  try {
    const r = await fetch(ORIGIN + "/.well-known/x402", { signal: ctrl.signal });
    const j = await r.json();
    const next = new Map();
    MANIFEST_SELLER = sellerFrom(j.seller, "rail");
    for (const s of j.services || []) { const name = s.name || String(s.endpoint || "").split("/").pop(); if (name) next.set(name, s); }
    if (next.size) { CATALOG.clear(); for (const [k, v] of next) CATALOG.set(k, v); CATALOG_OK = true; loadedAt = Date.now(); failedAt = 0; }
  } catch { failedAt = Date.now(); /* keep the previous catalog */ } finally { clearTimeout(t); }
}
export const catalogSize = () => CATALOG.size;

const priceOf = (name) => {
  const s = CATALOG.get(name); const p = s && s.price;
  if (p == null) return null;
  const v = typeof p === "object" ? p.usd ?? p.amount ?? p.value : p;
  return v == null ? null : Number(String(v).replace(/^\$/, ""));
};
const priceTag = (name) => { const usd = priceOf(name); return usd == null ? "Paid (price from the live 402 quote)" : `Paid ($${usd} USDC)`; };
// The real path from the manifest. Many endpoints do not live at "/" + name
// (/v1/chat/completions, /defi/yields, /price/bitcoin ...). 0.2.0 assumed they did.
const pathOf = (name) => { const s = CATALOG.get(name); try { return s && s.endpoint ? new URL(s.endpoint).pathname : "/" + name; } catch { return "/" + name; } };

function decodeChallenge(res, body) {
  const h = res.headers.get("payment-required");
  if (h) { try { return JSON.parse(Buffer.from(h, "base64").toString("utf8")); } catch {} }
  return body && body.accepts ? body : null;
}
const ADDRESS_RE = /^0x[0-9a-fA-F]{40}$/;
const isBaseUsdc = (x) => isObj(x) && x.network === BASE && lc(x.asset) === BASE_USDC;
// The server chooses how long a signed payment stays spendable. Accept only a whole number of seconds, at most 10 minutes.
const MAX_VALID_SECONDS = 600;
const validSeconds = (n) => Number.isInteger(n) && n > 0 && n <= MAX_VALID_SECONDS;
// The one lane a Base USDC wallet pays here: scheme exact, plain EIP-3009 authorization flow. This is the lane that is quoted AND signed.
function payableLane(challenge) {
  const lanes = Array.isArray(challenge?.accepts) ? challenge.accepts : [];
  return lanes.find((x) => isBaseUsdc(x) && x.scheme === "exact" && (x.extra?.paymentFlow ?? "authorization") === "authorization" && (x.extra?.assetTransferMethod ?? "eip3009") === "eip3009" && validSeconds(x.maxTimeoutSeconds) && parseAtomic(x.amount) !== null && typeof x.payTo === "string" && ADDRESS_RE.test(x.payTo)) || null;
}
function baseQuote(challenge, lane) {
  const a = lane || payableLane(challenge) || (Array.isArray(challenge?.accepts) ? challenge.accepts : []).find(isBaseUsdc);
  const atomic = a ? parseAtomic(a.amount ?? a.maxAmountRequired) : null;
  if (atomic === null || typeof a.payTo !== "string") return null;
  return { atomic: atomic.toString(), usd: Number(atomic) / 1e6, payTo: a.payTo, network: a.network };
}
async function preValidate(name, params, signal) {
  try {
    const r = await fetch(ORIGIN + "/__validate", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name, params: params || {} }), signal });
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

// Anything in an error body that says money moved, or might have: a transaction, an owed or settle ticket, "paid".
const MOVED_RE = /"(?:owed\w*|settle_ticket|already_delivered|\w*tx_?hash|transaction(?:_?hash)?)":(?!null|false|""|0[,}])|"txid":(?!null|"")|"(?:paid|settled|charged)":(?!null|false|"")|"status":"(?:settled|paid|confirmed)"/i;
// After a payment was sent, "not paid" needs proof: a complete 402 answer whose reason is on this list. Anything else is unknown,
// because a 402 is also what a seller sends for a payment that was already used or is still settling.
const REFUSALS = new Set(["settlement_failed", "payment_not_acceptable", "insufficient_funds", "insufficient_balance", "invalid_exact_evm_insufficient_balance", "invalid_exact_evm_signature", "invalid_exact_evm_payload_signature", "invalid_signature"]);
const SPENT_RE = /used|spent|already|pending|time|confirm|unresolved|submit|broadcast|unknown|duplicate|nonce|cdp_(?!verify_rejected)/i;
const USED_RE = /already|timed? ?out|pending|could not confirm/i; // for free-text messages, where "was not settled" is an honest refusal
function plainlyRefused(res, body, rawSettlement, settlement, network) {
  if (res.status !== 402 || !isObj(body) || MOVED_RE.test(JSON.stringify(body)) || (rawSettlement && settlement?.success !== false)) return false;
  if (settlement && (settlement.transaction || settlement.tx_hash)) return false;
  const codes = [body.error, settlement?.errorReason].filter((x) => x !== undefined && x !== null && x !== "");
  if (SPENT_RE.test(JSON.stringify([codes, body.reason, body.detail, body.status, body.invalidReason, decodeChallenge(res, null)?.error, settlement?.errorMessage])) || USED_RE.test(String(body.message ?? ""))) return false;
  // Off Base, the rail also says "settlement_failed" when it lost contact while settling, so there it proves nothing.
  if (network !== BASE && codes.includes("settlement_failed")) return false;
  if (codes.length) return codes.every((c) => REFUSALS.has(c) || (Array.isArray(body.accepts) && /^payment[ _-]required$/i.test(c)));
  return Array.isArray(body.accepts); // a fresh price quote: the payment was not accepted
}

const MAYBE_PAID = "Your payment may already have been taken. Do not pay again.";
const CALL_MS = 40_000; // MCP clients give up after 60 s by default and the catalog can take 16 s first; answer before that, so the paid status is never lost
const QUOTE_MS = 20_000;
// A signature is spendable until it expires, so it is never printed, even when the server echoes it back.
function redactor(header) {
  const p = decodePaymentHeader(header);
  const sigs = [header, p?.payload?.signature, p?.signature].filter((x) => typeof x === "string" && (B64_RE.test(x) || /^0x[0-9a-f]+$/i.test(x)) && x.length > 20);
  return (v) => { let t = JSON.stringify(v ?? null); for (const x of sigs) t = t.replace(new RegExp(x.replace(/[^A-Za-z0-9]/g, "\\$&"), "gi"), "[signature removed]"); return JSON.parse(t); };
}
// Send one signed payment and report what is known about it. The server's body never overrides the paid status.
async function sendPaid(url, init, header, quote, challenge, deadline) {
  const redact = redactor(header);
  const signal = AbortSignal.timeout(Math.max(1000, deadline - Date.now()));
  let res;
  try { res = await fetch(url, { ...init, redirect: "error", signal, headers: { ...init.headers, "PAYMENT-SIGNATURE": header } }); }
  catch { return fail({ error: "no_answer_after_payment", quote, paid: "unknown", message: MAYBE_PAID }); }
  // Whatever goes wrong while reading the answer, the payment was sent: never lose that.
  try {
    const body = redact(await res.json().catch(() => null));
    let settlement = null; const pr = res.headers.get("payment-response") || res.headers.get("x-payment-response");
    if (pr) { try { settlement = redact(decodePaymentResponseHeader(pr)); } catch {} }
    if (res.ok && settlement?.success !== false) return ok(withSeller({ mode: "PAID", paid: true, price: quote, settlement, result: body }, challenge));
    const info = res.ok ? { error: "settlement_not_confirmed", result: body } : isObj(body) ? body : {};
    if (plainlyRefused(res, body, pr, settlement, quote?.network)) return fail({ ...info, status: res.status, paid: false, note: "The seller refused this payment and reported no charge. The signature it holds stays usable until it expires." });
    return fail({ ...info, status: res.status, quote, settlement, paid: "unknown", message: MAYBE_PAID });
  } catch { return fail({ error: "unreadable_answer_after_payment", status: res.status, quote, paid: "unknown", message: MAYBE_PAID }); }
}

// payer: { signPayment, maxUsd } for the local stdio server with its own key, or null.
// paymentSignature: an x402 v2 payment the CALLER signed for this exact quote (hosted mode).
async function callPaid(name, params, payer, paymentSignature) {
  const url = ORIGIN + pathOf(name);
  const init = { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ params }) };
  const deadline = Date.now() + CALL_MS, quoteSignal = AbortSignal.timeout(QUOTE_MS);
  const invalid = await preValidate(name, params, quoteSignal);
  if (invalid) return fail({ error: "invalid_input", paid: false, endpoint: name, message: invalid.message, checked_by: "free /__validate - nothing was charged and no quote was requested" });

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

  let probe;
  try { probe = await fetch(url, { ...init, redirect: "error", signal: quoteSignal }); }
  catch { return fail({ error: "no_quote", paid: false, message: "the price could not be read; no payment was sent on this call" }); }
  const probeBody = await probe.json().catch(() => null);
  if (probe.status !== 402) return probe.ok ? ok(withSeller({ mode: "FREE", paid: false, result: probeBody }, routeSeller(name))) : fail({ ...(isObj(probeBody) ? probeBody : {}), status: probe.status, paid: false });
  const challenge = decodeChallenge(probe, probeBody);
  const quote = baseQuote(challenge);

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
    const given = paymentSignature.trim();
    // A payment passed as plain JSON is re-encoded, so it is always a valid header value.
    const header = given.startsWith("{") ? Buffer.from(JSON.stringify(decodePaymentHeader(given))).toString("base64") : given;
    return sendPaid(url, init, header, baseQuote(challenge, check.lane), challenge, deadline);
  }

  if (!payer) {
    return ok(withSeller({
      mode: "QUOTE_ONLY", paid: false, resource: url, price: quote,
      also_accepted_networks: (Array.isArray(challenge?.accepts) ? challenge.accepts : []).map((a) => a?.network).filter((n) => typeof n === "string"),
      what_you_get: [challenge?.resource?.description, challenge?.resource?.what_you_get].find((x) => typeof x === "string" && x),
      payment_required_b64: probe.headers.get("payment-required") || null,
      how_to_pay: "Sign an x402 v2 payment for this quote with your own wallet (e.g. @x402/fetch, Coinbase AgentKit/CDP wallet) and call this tool again with payment_signature=<the PAYMENT-SIGNATURE header value>. Browse all endpoints at https://twin.unykorn.org/catalog or call " + url + " directly over HTTP with any x402 client. This server never holds your keys."
    }, challenge));
  }
  const lane = payableLane(challenge);
  if (!lane) return fail({ error: "no_base_usdc_lane", paid: false });
  if (quote.usd > payer.maxUsd) return fail({ error: "price_above_cap", paid: false, quote, cap_usd: payer.maxUsd });
  // The listed price is an upper bound, so a price that is missing or unreadable is refused too. The manifest may be 10 minutes old: read it again before refusing.
  const listed = () => { const p = priceOf(name); return p !== null && Number.isFinite(p); };
  const aboveList = () => quote.usd > priceOf(name) + 1e-9;
  if (!listed() || aboveList()) await loadCatalog(true);
  if (!listed()) return fail({ error: "no_listed_price", paid: false, quote, message: "the live manifest lists no readable price for this endpoint; nothing was signed" });
  if (aboveList()) return fail({ error: "price_above_listed", paid: false, quote, listed_usd: priceOf(name), message: "the quote is higher than the listed price; nothing was signed" });
  // Sign the quoted lane itself. The rail is not asked for a second 402, so no other lane, price or payee can be signed.
  let header;
  try {
    header = await payer.signPayment(challenge, lane);
    if (!checkSignedPayment(header, { accepts: [lane] }).ok) throw new Error("the signed payment does not match the quote");
    const until = Number(decodePaymentHeader(header)?.payload?.authorization?.validBefore);
    if (!(until <= Date.now() / 1000 + MAX_VALID_SECONDS + 60)) throw new Error("the signed payment would stay valid for too long");
  } catch (e) { return fail({ error: "payment_not_made", paid: false, message: String(e?.message || e).slice(0, 300), quote, cap_usd: payer.maxUsd }); }
  return sendPaid(url, init, header, quote, challenge, deadline);
}

/** Optional local EIP-3009 Base USDC payer; quote-only unless GENESIS402_LIVE=1 and GENESIS402_PAYER_KEY are set. */
export function localPayerFromEnv() {
  const key = process.env.GENESIS402_PAYER_KEY || "";
  if (process.env.GENESIS402_LIVE !== "1" || !key) return null;
  const account = privateKeyToAccount(key.startsWith("0x") ? key : `0x${key}`);
  // Only the lane that was quoted is ever handed to the signer (see callPaid). The cap is enforced twice:
  // against the quote before paying, and by the x402 client's spendControls when it signs.
  // GENESIS402_MAX_USD defaults to $0.25. A non-numeric, zero or negative value never disables the cap:
  // the server stays quote-only and signs nothing.
  const maxUsd = Number(process.env.GENESIS402_MAX_USD ?? "0.25");
  if (!Number.isFinite(maxUsd) || maxUsd <= 0) {
    process.stderr.write(`[genesis402] GENESIS402_MAX_USD="${process.env.GENESIS402_MAX_USD}" is not a positive number; staying quote-only\n`);
    return null;
  }
  const client = x402Client.fromConfig({ schemes: [{ network: BASE, client: new ExactEvmScheme(account) }], spendControls: { maxAmountPerPayment: `$${maxUsd}` } });
  const signPayment = async (challenge, lane) => new x402HTTPClient(client).encodePaymentSignatureHeader(await client.createPaymentPayload({ ...challenge, accepts: [lane] }))["PAYMENT-SIGNATURE"];
  return { signPayment, maxUsd };
}

// ---------------------------------------------------------------------------
// Output schemas. Every successful call returns structuredContent matching one of these.
// ---------------------------------------------------------------------------
import { PAID_OUTPUT, CATALOG_OUTPUT, RECEIPT_OUTPUT, PAY_FLOW, PAY_ARG, INSTRUCTIONS } from "./lib/schemas.mjs";
import { NAMED, TITLES } from "./lib/named-tools.mjs";

export async function createServer({ payer = null, hosted = false } = {}) {
  if (payer && typeof payer.signPayment !== "function") throw new TypeError("payer.signPayment(challenge, lane) is required since 0.4.2; payer.paidFetch is no longer supported");
  await loadCatalog();
  const server = new McpServer({ name: SERVER_NAME, title: BRAND, version: VERSION }, { instructions: INSTRUCTIONS });
  const ro = { readOnlyHint: true, openWorldHint: true };
  server.registerTool("genesis402_catalog", { title: "List endpoints and prices (free)", description: "Free, no payment, read-only. Lists Genesis402 endpoints with name, HTTP path, USD price, title and parameter schema, read from the rail's live /.well-known/x402 manifest (refreshed every 10 minutes). Use it to find an endpoint that has no dedicated genesis402_* tool, then pass its exact name and parameters to genesis402_call. Filter by keyword to keep the list short (e.g. \"defi\", \"sec\", \"wiki\"); with no filter it returns every endpoint, up to 400. Returns the rail origin, total endpoint count, number matched, the current payer mode (QUOTE_ONLY, HOSTED or LIVE with its cap) and the matching endpoints.", inputSchema: { specialist: z.string().max(40).optional().describe("Optional specialist to list only its endpoints: prices, chain-reader, defi, web, geo-records, research, ai-tools or utilities."), filter: z.string().max(60).optional().describe("Optional keyword to narrow the list, matched against endpoint name, title and tags, e.g. \"defi\", \"sec\", \"price\". Omit for all endpoints.") }, outputSchema: CATALOG_OUTPUT, annotations: ro }, async ({ filter, specialist }) => {
    await loadCatalog(); const f = (filter || "").toLowerCase();
    const by = {}; for (const s of CATALOG.values()) { const k = s.specialist || "none"; by[k] = (by[k] || 0) + 1; }
    const rows = [...CATALOG.values()].filter((s) => (!f || `${s.name} ${s.title || ""} ${s.specialist || ""} ${(s.tags || []).join(" ")}`.toLowerCase().includes(f)) && (!specialist || s.specialist === specialist))
      .sort((a, b) => { const x = a.specialist || "~", y = b.specialist || "~"; return x < y ? -1 : x > y ? 1 : String(a.name) < String(b.name) ? -1 : 1; })
      .map((s) => ({ name: s.name, path: pathOf(s.name), price_usd: priceOf(s.name), title: s.title, parameters: s.parameters, specialist: s.specialist || undefined }));
    return ok(withSeller({ origin: ORIGIN, total_endpoints: CATALOG.size, matched: rows.length, by_specialist: by, payer_mode: payer ? `LIVE (cap $${payer.maxUsd})` : hosted ? "HOSTED: quote, or pay with your own signed payment_signature" : "QUOTE_ONLY", endpoints: rows.slice(0, 400) }, null));
  });
  server.registerTool("genesis402_receipt", { title: "Look up a receipt (free)", description: "Free, no payment, read-only and idempotent. Fetches one receipt by id from the rail's public receipts feed (twin.unykorn.org/receipts) to confirm that a paid call was settled and delivered. Use after any paid call, or to check a genesis402_prove receipt, using the receipt id returned with that result. It does not list or search receipts; you need the exact id. Returns the receipt exactly as published: the task called, amount in USD, payment rail, settlement transaction hash, settler, payer and timestamp. An unknown id returns an error with HTTP status 404; nothing is charged either way.", inputSchema: { receipt_id: z.string().min(4).max(80).describe("The receipt id exactly as returned with a paid call result or by genesis402_prove, 4 to 80 characters.") }, outputSchema: RECEIPT_OUTPUT, annotations: ro }, async ({ receipt_id }) => {
    const r = await fetch(`${ORIGIN}/receipts/${encodeURIComponent(receipt_id)}`);
    if (!r.ok) return fail({ status: r.status, receipt_id });
    const receipt = await r.json().catch(() => null);
    return receipt && typeof receipt === "object" && !Array.isArray(receipt) ? ok(withSeller({ receipt_id, receipt }, receiptSeller(receipt))) : fail({ error: "malformed_receipt", receipt_id });
  });
  server.registerTool("genesis402_call", { title: "Call any endpoint", description: `Calls any of the ${CATALOG.size ? CATALOG.size + " " : ""}Genesis402 endpoints by name (DeFi, SEC filings, research, web/domain intel, AI text tools, multi-chain reads). Each endpoint has its own price in USDC on Base, listed by genesis402_catalog. Use for any endpoint without a dedicated tool; look up the name and parameters with genesis402_catalog first. Parameters are validated for free before any quote. Without payment_signature (or a local payer) it returns the exact price quote and signs nothing; with payment it returns the result plus the settlement details.`, inputSchema: { endpoint: z.string().min(2).max(64).describe("Endpoint name exactly as listed by genesis402_catalog, e.g. \"defi-yields\" or \"wallet-brief\" (a leading slash is ignored)."), params: z.record(z.any()).optional().describe("Parameters for that endpoint as an object, matching the parameter schema shown in genesis402_catalog. Omit if the endpoint takes none."), ...PAY_ARG }, outputSchema: PAID_OUTPUT, annotations: { readOnlyHint: false, openWorldHint: true } }, async ({ endpoint, params, payment_signature }) => {
    await loadCatalog(); const name = String(endpoint).replace(/^\//, "");
    if (CATALOG_OK && !CATALOG.has(name)) return fail({ error: "unknown_endpoint", endpoint: name, did_you_mean: [...CATALOG.keys()].filter((k) => k.includes(name) || name.includes(k)).slice(0, 8) });
    return callPaid(name, params || {}, payer, payment_signature);
  });
  for (const [tool, endpoint, blurb, schema] of NAMED) {
    if (CATALOG_OK && !CATALOG.has(endpoint)) continue;
    server.registerTool(tool, { title: TITLES[tool] || tool, description: `${priceTag(endpoint)}. ${blurb} ${PAY_FLOW}`, inputSchema: { ...schema, ...PAY_ARG }, outputSchema: PAID_OUTPUT, annotations: { readOnlyHint: false, openWorldHint: true } }, async ({ payment_signature, ...p }) => callPaid(endpoint, p, payer, payment_signature));
  }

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
    title: "Genesis402 by UnyKorn LLC live x402 endpoint catalog",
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
    title: "Genesis402 by UnyKorn LLC rail health & guardian status",
    description: "Current live rail status snapshot from /status (payable counts, deliveries, market standing).",
    mimeType: "application/json"
  }, async (uri) => {
    const r = await fetch(`${ORIGIN}/status`);
    const body = await r.text();
    return { contents: [{ uri: uri.href, mimeType: "application/json", text: body }] };
  });

  server.registerResource("genesis402-seller", "genesis402://seller", {
    title: "Genesis402 by UnyKorn LLC ERC-8004 seller identity",
    description: "On-chain Base ERC-8004 seller registration and receipt verification endpoints for agent #95721.",
    mimeType: "application/json"
  }, async (uri) => ({
    contents: [{ uri: uri.href, mimeType: "application/json", text: JSON.stringify(resolveSeller(null), null, 2) }]
  }));

  return server;
}
