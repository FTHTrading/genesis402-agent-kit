// Price-range claims must match the rail after release 1006b (live 2026-10-06 05:10Z, per coordinator):
// per-call prices run $0.003 to $0.75 (examiner-dossier $0.75; the $5 and $25 credit packs are not
// per-call prices). No surface may still claim a $0.001 per-call price. Offline: fake rail only.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { startFakeRail } from "./fake-rail.mjs";

let rail, core;
before(async () => { rail = await startFakeRail(); process.env.GENESIS402_ORIGIN = rail.origin; core = await import("../core.mjs"); });
after(async () => { await rail.close(); });

const read = (rel) => readFileSync(new URL(rel, import.meta.url), "utf8");

test("served instructions and tool descriptions state $0.003 to $0.75 and never $0.001", async () => {
  const server = await core.createServer({ payer: null, hosted: true });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await server.connect(st);
  const client = new Client({ name: "price-claims", version: "1" });
  await client.connect(ct);
  try {
    const instructions = client.getInstructions();
    assert.ok(!instructions.includes("$0.001"), "instructions still claim $0.001");
    assert.match(instructions, /\$0\.003 to \$0\.75 a call/);
    const { tools } = await client.listTools();
    for (const t of tools) assert.ok(!t.description.includes("$0.001"), `${t.name} description still claims $0.001`);
  } finally { await client.close(); await server.close(); }
});

test("README files never claim a $0.001 price", () => {
  for (const rel of ["../../README.md", "../README.md"]) {
    const s = read(rel);
    assert.ok(!s.includes("$0.001"), `${rel} still claims $0.001`);
  }
  assert.match(read("../../README.md"), /USDC · \$0\.003 to \$0\.75 a call/);
});
