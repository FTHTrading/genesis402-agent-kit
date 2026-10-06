// Review B I-4: the root README's family rows must match the rail's free manifest. The snapshot in
// test/fixtures/manifest-prices.json was taken with scripts/readme-price-rows.mjs --write (one free GET of
// https://twin.unykorn.org/.well-known/x402); this test is offline and recomputes every row from it.
// Review B minor M-2: genesis402_call must say that $5 and $25 credit packs are also sold.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { FAMILIES, CREDIT_PACKS, familyOf, summarize, priceCell } from "../scripts/manifest-families.mjs";
import { startFakeRail } from "./fake-rail.mjs";

const snap = JSON.parse(readFileSync(new URL("./fixtures/manifest-prices.json", import.meta.url), "utf8"));
const readme = readFileSync(new URL("../../README.md", import.meta.url), "utf8").replace(/\r\n/g, "\n");
const { families, perCall } = summarize(snap.services);

function tableRows() {
  const start = readme.indexOf("## What is on the rail");
  assert.ok(start >= 0, "README has the 'What is on the rail' section");
  const section = readme.slice(start, readme.indexOf("\n## ", start + 5));
  const rows = section.split("\n").filter((l) => l.startsWith("| ") && !l.startsWith("| Family") && !l.startsWith("|---"));
  return { section, rows: rows.map((l) => { const c = l.split("|").slice(1, -1).map((x) => x.trim()); return { family: c[0], count: Number(c[1]), examples: c[2], price: c[3] }; }) };
}

test("the snapshot is the live manifest shape: 367 per-call endpoints plus 2 credit packs", () => {
  assert.match(snap.generated_at, /^2026-10-06T/);
  assert.equal(snap.services.length, 369);
  assert.equal(perCall, 367);
  assert.equal(families[CREDIT_PACKS].count, 2);
  assert.deepEqual([families[CREDIT_PACKS].min, families[CREDIT_PACKS].max], [5, 25]);
});

test("every README family row's count and price range equal the manifest's", () => {
  const { rows } = tableRows();
  assert.deepEqual(rows.map((r) => r.family), FAMILIES.filter((f) => families[f]), "one row per family, in order");
  for (const r of rows) {
    assert.equal(r.count, families[r.family].count, `${r.family}: count`);
    assert.equal(r.price, priceCell(families[r.family]), `${r.family}: price`);
  }
});

test("the rows sum to the per-call total named in the heading (arithmetic closes)", () => {
  const { section, rows } = tableRows();
  const sum = rows.reduce((n, r) => n + r.count, 0);
  assert.equal(sum, perCall);
  assert.match(section, new RegExp(`## What is on the rail \\(${perCall} per-call endpoints\\)`));
});

test("'Due diligence and risk' reaches $0.75 (examiner-dossier) and web intel reaches $0.02 (summarize-url)", () => {
  const { rows } = tableRows();
  assert.match(rows.find((r) => r.family === "Due diligence and risk").price, /–\$0\.75$/);
  assert.match(rows.find((r) => r.family === "Web and domain intelligence").price, /–\$0\.02$/);
});

test("every backticked example exists in the manifest and belongs to its row's family", () => {
  const { rows } = tableRows();
  const byPath = new Map(snap.services.map((s) => [s.path, s]));
  const byName = new Map(snap.services.map((s) => [s.name, s]));
  for (const r of rows) {
    for (const m of r.examples.matchAll(/`([^`]+)`/g)) {
      const tok = m[1];
      const s = tok.startsWith("/") ? byPath.get(tok) : byName.get(tok);
      assert.ok(s, `${r.family}: example ${tok} is not in the manifest`);
      assert.equal(familyOf(s), r.family, `${r.family}: example ${tok} belongs to ${familyOf(s)}`);
    }
  }
});

test("the README names the manifest generation timestamp and the credit packs", () => {
  const { section } = tableRows();
  assert.ok(section.includes(snap.generated_at.replace(/\.\d+Z$/, "Z")), "generation timestamp noted");
  assert.match(section, /\$5 and \$25/);
});

let rail;
before(async () => { rail = await startFakeRail(); process.env.GENESIS402_ORIGIN = rail.origin; });
after(async () => { await rail.close(); });

test("genesis402_call says $5 and $25 prepaid credit packs are also sold", async () => {
  const core = await import("../core.mjs");
  const server = await core.createServer({ payer: null, hosted: true });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await server.connect(st);
  const client = new Client({ name: "readme-prices", version: "1" });
  await client.connect(ct);
  try {
    const { tools } = await client.listTools();
    const d = tools.find((t) => t.name === "genesis402_call").description;
    assert.match(d, /\$0\.003 to \$0\.75/);
    assert.match(d, /credit packs? of \$5 and \$25/i);
  } finally { await client.close(); await server.close(); }
});
