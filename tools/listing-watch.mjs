#!/usr/bin/env node
/**
 * Read-only Genesis402 directory & Coinbase CDP Bazaar listing monitor.
 * Queries /v2/x402/discovery/merchant?payTo= directly across the treasury and
 * 5 desk-agent wallets instead of paginating 50,000+ global Bazaar entries.
 *
 * Usage:
 *   node tools/listing-watch.mjs
 *   node tools/listing-watch.mjs --json
 */

const RAIL_ORIGIN = "https://twin.unykorn.org";
const CDP_BASE = "https://api.cdp.coinbase.com/platform/v2/x402/discovery";
const TREASURY_PAYTO = "0x7d9a65d06dcc435a52D5880C6310Bd6E96c156DB";
const DESK_WALLETS = [
  { id: "ceo", agentId: 99541, payTo: "0x1D58C2DAFE422af377bd04270858d97A611cf8Ab", route: "/agents/ceo/brief" },
  { id: "compliance", agentId: 99505, payTo: "0xc4B838ad5Cf8dbD1fb1Ae57074eF02e0b2BD6294", route: "/agents/compliance/verify-entity" },
  { id: "digitalgiant", agentId: 99542, payTo: "0xB98DE730128c4Cd90527bb1eb8Bf6aD8dc13b172", route: "/agents/digitalgiant/arena-status" },
  { id: "evidence-01", agentId: 96494, payTo: "0x117459d013492eC5fF90387B16764e753C506ec9", route: "/agents/evidence-01/dossier" },
  { id: "intake-01", agentId: 96492, payTo: "0x14c8267276346da3dff05162DeB75773288b2af4", route: "/agents/intake-01/market-snapshot" }
];
const CREDIT_PACK_PATHS = new Set(["/credits/5", "/credits/25"]);
const META_PATHS = new Set(["/check", "/health", "/status", "/receipts"]);

async function fetchJson(url, timeoutMs = 15000) {
  const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
  if (!res.ok) throw new Error(`${url} -> HTTP ${res.status}`);
  return res.json();
}

async function fetchMerchantPaths(payTo, maxPages = 6) {
  const indexed = new Set();
  let offset = 0;
  let total = Infinity;
  for (let page = 0; page < maxPages && offset < total; page++) {
    const url = `${CDP_BASE}/merchant?payTo=${encodeURIComponent(payTo)}&limit=100&offset=${offset}`;
    const data = await fetchJson(url);
    const rows = Array.isArray(data.resources) ? data.resources : [];
    total = Number(data.pagination?.total ?? rows.length);
    for (const r of rows) {
      if (!r.resource) continue;
      try {
        const u = new URL(r.resource);
        if (u.host === "twin.unykorn.org") indexed.add(u.pathname);
      } catch {}
    }
    if (rows.length === 0) break;
    offset += rows.length;
  }
  return { indexed, total: Number.isFinite(total) ? total : indexed.size };
}

async function main() {
  const asJson = process.argv.includes("--json");

  const [oa, wk, mcp, npmLatest, reg, treasury, deskSearch] = await Promise.all([
    fetchJson(`${RAIL_ORIGIN}/openapi.json`),
    fetchJson(`${RAIL_ORIGIN}/.well-known/x402`),
    fetchJson(`${RAIL_ORIGIN}/mcp`),
    fetchJson("https://registry.npmjs.org/genesis402-mcp/latest"),
    fetchJson("https://registry.modelcontextprotocol.io/v0/servers?search=io.github.FTHTrading/genesis402-mcp"),
    fetchMerchantPaths(TREASURY_PAYTO, 6),
    fetchJson(`${CDP_BASE}/search?urlSubstring=${encodeURIComponent("twin.unykorn.org/agents")}&limit=20`).catch(() => ({ resources: [] }))
  ]);

  const deskIndexed = new Map();
  for (const r of Array.isArray(deskSearch.resources) ? deskSearch.resources : []) {
    try {
      const u = new URL(r.resource);
      if (u.host === "twin.unykorn.org") deskIndexed.set(u.pathname, r.accepts?.[0]?.payTo || null);
    } catch {}
  }

  const allDeskChecks = await Promise.all(
    DESK_WALLETS.map(async (w) => {
      const res = await fetchMerchantPaths(w.payTo, 2).catch(() => ({ indexed: new Set(), total: 0 }));
      const present = res.indexed.has(w.route) || deskIndexed.has(w.route);
      if (res.indexed.has(w.route)) deskIndexed.set(w.route, w.payTo);
      return { ...w, indexed: present };
    })
  );

  const openApiPaths = Object.keys(oa.paths || {}).filter((p) => !p.startsWith("/.well-known") && !META_PATHS.has(p));
  const perCallPaths = openApiPaths.filter((p) => !CREDIT_PACK_PATHS.has(p));
  const activeSet = new Set(openApiPaths);

  const allIndexed = new Set([...treasury.indexed, ...deskIndexed.keys()]);
  const perCallIndexed = perCallPaths.filter((p) => allIndexed.has(p));
  const perCallMissing = perCallPaths.filter((p) => !allIndexed.has(p)).sort();
  const creditPacksIndexed = [...CREDIT_PACK_PATHS].filter((p) => allIndexed.has(p));
  const creditPacksUnindexed = [...CREDIT_PACK_PATHS].filter((p) => !allIndexed.has(p)).sort();
  const retiredInBazaar = [...treasury.indexed].filter((p) => !activeSet.has(p)).sort();

  const regVersions = (reg.servers || [])
    .map((x) => x.server || x)
    .filter((x) => x.name === "io.github.FTHTrading/genesis402-mcp")
    .map((x) => x.version);
  const regHasHosted = mcp?.version ? regVersions.includes(mcp.version) : false;

  const report = {
    checked_at: new Date().toISOString(),
    rail: {
      well_known_services: Array.isArray(wk.services) ? wk.services.length : null,
      openapi_paths_total: Object.keys(oa.paths || {}).length,
      payable_per_call_paths: perCallPaths.length,
      credit_pack_paths: [...CREDIT_PACK_PATHS].sort()
    },
    cdp_bazaar: {
      treasury_payTo: TREASURY_PAYTO,
      treasury_pagination_total: treasury.total,
      per_call_indexed: perCallIndexed.length,
      per_call_total: perCallPaths.length,
      per_call_missing: perCallMissing,
      credit_packs_indexed: creditPacksIndexed,
      credit_packs_unindexed: creditPacksUnindexed,
      desk_agents: allDeskChecks,
      retired_paths_still_in_bazaar: retiredInBazaar
    },
    versions: {
      hosted_mcp: mcp?.version || null,
      npm_latest: npmLatest?.version || null,
      official_mcp_registry_has_hosted: regHasHosted,
      official_mcp_registry_latest: regVersions.sort().slice(-1)[0] || null
    }
  };

  if (asJson) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(`Genesis402 Listing Watch (${report.checked_at})`);
    console.log(`- Core Rail: ${report.rail.well_known_services} /.well-known/x402 services | ${report.rail.openapi_paths_total} OpenAPI paths`);
    console.log(`- CDP Bazaar per-call: ${report.cdp_bazaar.per_call_indexed}/${report.cdp_bazaar.per_call_total} indexed (missing: ${perCallMissing.join(", ") || "none"})`);
    console.log(`- CDP Bazaar credit packs unindexed: ${creditPacksUnindexed.join(", ") || "none"}`);
    console.log(`- CDP Bazaar retired paths still listed: ${retiredInBazaar.join(", ") || "none"}`);
    console.log(`- Versions: hosted=${report.versions.hosted_mcp} | npm=${report.versions.npm_latest} | registry=${report.versions.official_mcp_registry_latest} (match=${regHasHosted})`);
  }

  const versionMismatch = !report.versions.hosted_mcp
    || report.versions.hosted_mcp !== report.versions.npm_latest
    || !regHasHosted;
  process.exit(versionMismatch ? 1 : 0);
}

main().catch((err) => {
  console.error("listing-watch error:", err.message);
  process.exit(1);
});
