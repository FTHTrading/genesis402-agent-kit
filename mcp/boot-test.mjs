// Boots the MCP server over stdio exactly as Claude Desktop / Cursor would,
// and lists the tools it advertises. Never sets GENESIS402_LIVE.
import { spawn } from "node:child_process";
import http from "node:http";

const fakeRail = http.createServer((req, res) => {
  const chunks = [];
  req.on("data", (chunk) => chunks.push(chunk));
  req.on("end", () => {
    const body = Buffer.concat(chunks).toString("utf8");
    const send = (status, data, headers = {}) => {
      res.writeHead(status, { "content-type": "application/json", ...headers });
      res.end(JSON.stringify(data));
    };
    const origin = `http://127.0.0.1:${fakeRail.address().port}`;
    if (req.url === "/.well-known/x402") {
      return send(200, { services: [{ name: "evm-multi-chain-scan", endpoint: `${origin}/evm-multi-chain-scan`, price: { usd: 0.01 } }] });
    }
    if (req.url === "/__validate") {
      const input = JSON.parse(body);
      return send(200, input.params?.address === "nope"
        ? { checked: true, valid: false, message: "address is invalid" }
        : { checked: true, valid: true });
    }
    if (req.url === "/evm-multi-chain-scan") {
      const challenge = { x402Version: 2, accepts: [{ scheme: "exact", network: "eip155:8453", asset: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", amount: "10000", payTo: "0x00000000000000000000000000000000000000aa" }] };
      return send(402, challenge, { "payment-required": Buffer.from(JSON.stringify(challenge)).toString("base64") });
    }
    return send(404, { error: "not_found" });
  });
});
await new Promise((resolve) => fakeRail.listen(0, "127.0.0.1", resolve));
const origin = `http://127.0.0.1:${fakeRail.address().port}`;
const p = spawn(process.execPath, ["index.mjs"], {
  stdio: ["pipe", "pipe", "pipe"],
  env: { ...process.env, GENESIS402_ORIGIN: origin, GENESIS402_LIVE: "0" }
});
let buf = "";
const seen = new Map();

p.stdout.on("data", (d) => {
  buf += d.toString();
  let i;
  while ((i = buf.indexOf("\n")) >= 0) {
    const line = buf.slice(0, i).trim();
    buf = buf.slice(i + 1);
    if (!line) continue;
    try { const m = JSON.parse(line); if (m.id != null) seen.set(m.id, m); } catch {}
  }
});
p.stderr.on("data", (d) => process.stderr.write("[server] " + d));

const send = (o) => p.stdin.write(JSON.stringify(o) + "\n");
const waitFor = (id, ms = 20000) => new Promise((res, rej) => {
  const t0 = Date.now();
  const iv = setInterval(() => {
    if (seen.has(id)) { clearInterval(iv); res(seen.get(id)); }
    else if (Date.now() - t0 > ms) { clearInterval(iv); rej(new Error(`timeout waiting for id ${id}`)); }
  }, 100);
});

try {
  send({ jsonrpc: "2.0", id: 1, method: "initialize",
    params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "boot-test", version: "1" } } });
  const init = await waitFor(1);
  console.log("initialize ->", init.result?.serverInfo?.name, init.result?.serverInfo?.version);

  send({ jsonrpc: "2.0", method: "notifications/initialized" });
  send({ jsonrpc: "2.0", id: 2, method: "tools/list" });
  const list = await waitFor(2);
  const tools = list.result?.tools || [];
  console.log(`\ntools/list -> ${tools.length} tools\n`);
  for (const t of tools) console.log("  " + t.name.padEnd(32) + " :: " + t.description.slice(0, 78));
  const noSchema = tools.filter((t) => !t.outputSchema || t.outputSchema.type !== "object");
  if (noSchema.length) throw new Error("tools without an outputSchema: " + noSchema.map((t) => t.name).join(", "));
  console.log(`\noutputSchema -> declared on all ${tools.length} tools`);

  // Exercise the free catalog tool and the invalid-input guard.
  send({ jsonrpc: "2.0", id: 3, method: "tools/call",
    params: { name: "genesis402_catalog", arguments: { filter: "xrpl" } } });
  const catRes = (await waitFor(3)).result;
  const cat = JSON.parse(catRes.content[0].text);
  if (!catRes.structuredContent || catRes.structuredContent.matched !== cat.matched) throw new Error("catalog: structuredContent missing or out of sync with text");
  console.log(`\ncatalog(filter=xrpl) -> ${cat.matched} of ${cat.total_endpoints}, mode: ${cat.payer_mode}`);

  send({ jsonrpc: "2.0", id: 4, method: "tools/call",
    params: { name: "genesis402_call", arguments: { endpoint: "evm-multi-chain-scan", arguments: {}, params: { address: "nope" } } } });
  const badCall = await waitFor(4);
  const badTxt = badCall.result.content[0].text;
  console.log(`\ninvalid params -> isError=${badCall.result.isError}`);
  console.log("  " + badTxt.replace(/\s+/g, " ").slice(0, 150));

  send({ jsonrpc: "2.0", id: 5, method: "tools/call",
    params: { name: "genesis402_call", arguments: { endpoint: "totally-not-real", params: {} } } });
  const unknown = await waitFor(5);
  console.log(`\nunknown endpoint -> isError=${unknown.result.isError}`);
  console.log("  " + unknown.result.content[0].text.replace(/\s+/g, " ").slice(0, 150));

  send({ jsonrpc: "2.0", id: 6, method: "tools/call",
    params: { name: "genesis402_call", arguments: { endpoint: "evm-multi-chain-scan", params: { address: "0x0000000000000000000000000000000000000000" } } } });
  const quote = await waitFor(6);
  const q = JSON.parse(quote.result.content[0].text);
  if (!quote.result.isError || quote.result.structuredContent?.mode !== "PAYMENT_REQUIRED") throw new Error("quote: structuredContent missing or wrong mode: " + JSON.stringify(quote.result).slice(0, 300));
  console.log(`\nvalid params -> mode=${q.mode} price=$${q.price?.usd} (nothing signed)`);
} catch (e) {
  console.error("BOOT TEST FAILED:", e.message);
  p.kill();
  process.exit(1);
}
p.kill();
await new Promise((resolve) => fakeRail.close(resolve));
process.exit(0);
