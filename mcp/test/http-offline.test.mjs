// The hosted transport (http.mjs, streamable HTTP, keyless) against the local fake rail, driven by the
// reference x402 MCP client (@x402/mcp 2.26.0) with a stub scheme that signs nothing. Loopback only.
import { test } from "node:test";
import assert from "node:assert/strict";
import net from "node:net";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { wrapMCPClientWithPaymentFromConfig } from "@x402/mcp";
import { startFakeRail } from "./fake-rail.mjs";

const freePort = () => new Promise((resolve) => { const s = net.createServer(); s.listen(0, "127.0.0.1", () => { const { port } = s.address(); s.close(() => resolve(port)); }); });
const SIG = "0x" + "6b".repeat(65);

test("hosted streamable-HTTP server: reference client gets PaymentRequired, pays via _meta, gets x402/payment-response", async () => {
  const rail = await startFakeRail();
  const port = await freePort();
  const env = { ...process.env, GENESIS402_ORIGIN: rail.origin, MCP_HTTP_PORT: String(port) };
  delete env.GENESIS402_LIVE; delete env.GENESIS402_PAYER_KEY; delete env.GENESIS402_QUOTE_STYLE;
  const cwd = fileURLToPath(new URL("..", import.meta.url));
  const srv = spawn(process.execPath, ["http.mjs"], { cwd, env, stdio: ["ignore", "pipe", "pipe"] });
  let logs = "";
  srv.stdout.on("data", (d) => { logs += d; });
  srv.stderr.on("data", (d) => { logs += d; });
  try {
    await new Promise((resolve, reject) => { const t = setTimeout(() => reject(new Error("http.mjs did not start: " + logs)), 15000); const iv = setInterval(() => { if (logs.includes("tools over")) { clearTimeout(t); clearInterval(iv); resolve(); } }, 50); });
    const mcp = new Client({ name: "x402-http-ref", version: "1" });
    await mcp.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`)));
    await mcp.listTools();
    const stub = { scheme: "exact", async createPaymentPayload(x402Version, req) {
      return { x402Version, payload: { signature: SIG, authorization: { from: "0x00000000000000000000000000000000000000b0", to: req.payTo, value: req.amount, validAfter: "0", validBefore: "9999999999", nonce: "0x" + "d2".repeat(32) } } };
    } };
    const x = wrapMCPClientWithPaymentFromConfig(mcp, { schemes: [{ network: "eip155:8453", client: stub }], spendControls: false });
    const r = await x.callTool("genesis402_multi_chain_scan", { address: "0x0000000000000000000000000000000000000001" });
    await mcp.close();
    assert.equal(r.paymentMade, true);
    assert.notEqual(r.isError, true);
    assert.equal(r.paymentResponse?.success, true);
    assert.equal(rail.paidRequests().length, 1);
    assert.ok(!logs.includes(SIG.slice(2, 40)), "hosted server never logs the signature");
  } finally {
    srv.kill();
    await rail.close();
  }
});
