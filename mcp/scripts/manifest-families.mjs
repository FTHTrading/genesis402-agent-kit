// Family rules for the root README table "What is on the rail". Pure functions, no network.
// Used by scripts/readme-price-rows.mjs (live manifest) and test/readme-prices.test.mjs (committed snapshot).
// First matching rule wins; every per-call service lands in exactly one family, so the counts sum to the total.

export const FAMILIES = [
  "Crypto prices", "DeFi and markets", "Chain reads: 10 EVM chains + BTC, SOL, XLM, XRP", "Deterministic compute",
  "Due diligence and risk", "Public records", "Research", "Web and domain intelligence", "Places, time, weather",
  "AI on our own GPU", "Proofs", "Other"
];
export const CREDIT_PACKS = "Prepaid credit packs";

const READ_TAGS = ["EVM chain read", "EVM contract read", "XRP Ledger read", "Stellar read", "Solana read", "Bitcoin read", "Composite read"];

/** Family of one manifest service ({ path, tags }). */
export function familyOf({ path, tags = [] }) {
  const p = path;
  if (p.startsWith("/credits/")) return CREDIT_PACKS;
  if (p.startsWith("/price/") || ["/token-price", "/native-price", "/token-price-at", "/token-price-change"].includes(p)) return "Crypto prices";
  if (p.startsWith("/defi/") || p === "/agents/intake-01/market-snapshot") return "DeFi and markets";
  if (p.startsWith("/records/")) return "Public records";
  if (p.startsWith("/research/")) return "Research";
  if (p.startsWith("/geo/")) return "Places, time, weather";
  if (p.startsWith("/web/") || ["/web-extract", "/summarize-url"].includes(p)) return "Web and domain intelligence";
  if (p.startsWith("/ai/") || p.startsWith("/v1/") || p === "/llm") return "AI on our own GPU";
  if (["/genesis-sim", "/wallet-ops"].includes(p)) return "Other";
  if (["/risk", "/wallet-brief", "/token-brief", "/rwa-screen"].includes(p) || /^\/(screen|report)\//.test(p) || p.startsWith("/agents/evidence-01/") || tags.includes("risk")) return "Due diligence and risk";
  if (["/prove", "/verify-receipt"].includes(p)) return "Proofs";
  if (tags.includes("Deterministic compute") || p === "/hash") return "Deterministic compute";
  if (tags.some((t) => READ_TAGS.includes(t)) || ["/evm-balance", "/evm-contract", "/evm-tx", "/xrpl-account", "/stellar-account", "/solana-account"].includes(p)) return "Chain reads: 10 EVM chains + BTC, SOL, XLM, XRP";
  return "Other";
}

export const usdOf = (price) => (price && typeof price === "object" ? Number(price.usd ?? price.amount) : Number(price));

/** Reduce a live manifest to the snapshot shape: [{ name, path, usd, tags }]. */
export function snapshotOf(manifest) {
  return (manifest.services || []).map((s) => ({ name: s.name, path: new URL(s.endpoint).pathname, usd: usdOf(s.price), tags: s.tags || [] }));
}

/** { family: { count, min, max } } over a snapshot, plus the per-call total (credit packs excluded). */
export function summarize(services) {
  const out = {};
  for (const s of services) {
    const f = familyOf(s);
    const o = (out[f] ||= { count: 0, min: Infinity, max: -Infinity });
    o.count++; o.min = Math.min(o.min, s.usd); o.max = Math.max(o.max, s.usd);
  }
  const perCall = Object.entries(out).filter(([f]) => f !== CREDIT_PACKS).reduce((n, [, o]) => n + o.count, 0);
  return { families: out, perCall };
}

const money = (n) => "$" + String(n);
export const priceCell = ({ min, max }) => (min === max ? money(min) : `${money(min)}–${money(max)}`);
