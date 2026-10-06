// Runs boot-test.mjs (the stdio server exactly as Claude Desktop / Cursor start it) against the local
// fake rail instead of the live rail. Loopback only: no keys, no payments.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { startFakeRail } from "./fake-rail.mjs";

test("boot-test passes against the fake rail (stdio transport, quote-only)", async () => {
  const rail = await startFakeRail();
  try {
    const env = { ...process.env, GENESIS402_ORIGIN: rail.origin };
    delete env.GENESIS402_LIVE; delete env.GENESIS402_PAYER_KEY; delete env.GENESIS402_QUOTE_STYLE;
    const cwd = fileURLToPath(new URL("..", import.meta.url));
    const p = spawn(process.execPath, ["boot-test.mjs"], { cwd, env, stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    p.stdout.on("data", (d) => { out += d; });
    p.stderr.on("data", (d) => { out += d; });
    const code = await new Promise((r) => p.on("close", r));
    assert.equal(code, 0, out);
    assert.match(out, /x402 PaymentRequired/);
    assert.equal(rail.paidRequests().length, 0, "boot-test never sends a payment");
  } finally { await rail.close(); }
});
