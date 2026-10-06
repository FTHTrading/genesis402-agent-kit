#!/usr/bin/env node
// Recompute the root README's family rows from the rail's FREE manifest (GET /.well-known/x402, no payment) and
// write the snapshot the offline test checks the README against. Network: one free GET. Never pays anything.
//   node scripts/readme-price-rows.mjs            print rows only
//   node scripts/readme-price-rows.mjs --write    also refresh test/fixtures/manifest-prices.json
import { writeFileSync } from "node:fs";
import { FAMILIES, CREDIT_PACKS, snapshotOf, summarize, priceCell } from "./manifest-families.mjs";

const ORIGIN = "https://twin.unykorn.org";
const r = await fetch(ORIGIN + "/.well-known/x402", { signal: AbortSignal.timeout(20000) });
if (!r.ok) { console.error("manifest GET failed: HTTP " + r.status); process.exit(1); }
const manifest = await r.json();
const services = snapshotOf(manifest);
const { families, perCall } = summarize(services);
console.log(`manifest generated_at ${manifest.generated_at}: ${services.length} services, ${perCall} per-call`);
for (const f of FAMILIES) if (families[f]) console.log(`| ${f} | ${families[f].count} | ${priceCell(families[f])} |`);
if (families[CREDIT_PACKS]) console.log(`${CREDIT_PACKS}: ${families[CREDIT_PACKS].count} (${priceCell(families[CREDIT_PACKS])})`);
if (process.argv.includes("--write")) {
  const out = { source: ORIGIN + "/.well-known/x402", generated_at: manifest.generated_at, fetched_at: new Date().toISOString(), services };
  writeFileSync(new URL("../test/fixtures/manifest-prices.json", import.meta.url), JSON.stringify(out, null, 0) + "\n");
  console.log("wrote test/fixtures/manifest-prices.json");
}
