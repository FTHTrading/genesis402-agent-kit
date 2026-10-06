import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import http from "node:http";
const POLY = "0x3c499c542cEF5E3811e1192ce70d8cC03d5c3359";
const c = (o) => ({ x402Version: 2, error: "Payment required", resource: { url: o + "/svc", mimeType: "application/json" }, accepts: [
  { scheme: "exact", network: "eip155:137", asset: POLY, maxAmountRequired: "8000", amount: "8000", payTo: "0x00000000000000000000000000000000000000aa", maxTimeoutSeconds: 300, extra: { name: "USD Coin", version: "2" } }] });
const srv = http.createServer((q, r) => { const u = new URL(q.url, "http://x"); let b=""; q.on("data",d=>b+=d); q.on("end",()=>{
  if (u.pathname === "/.well-known/x402") { r.writeHead(200,{"content-type":"application/json"}); return r.end(JSON.stringify({ services: [{ name: "svc", endpoint: origin + "/svc", price: 0.008 }] })); }
  if (u.pathname === "/__validate") { r.writeHead(200,{"content-type":"application/json"}); return r.end('{"checked":true,"valid":true}'); }
  if (q.headers["payment-signature"]) { console.log("FORWARDED"); r.writeHead(200,{"content-type":"application/json"}); return r.end('{"ok":true}'); }
  r.writeHead(402,{"content-type":"application/json"}); r.end(JSON.stringify(c(origin))); }); });
await new Promise((z) => srv.listen(0, "127.0.0.1", z)); const origin = `http://127.0.0.1:${srv.address().port}`;
process.env.GENESIS402_ORIGIN = origin;
const core = await import("../core.mjs");
const server = await core.createServer({ payer: null, hosted: true });
const [ct, st] = InMemoryTransport.createLinkedPair(); await server.connect(st);
const mcp = new Client({ name: "d", version: "1" }); await mcp.connect(ct); await mcp.listTools();
const r0 = await mcp.callTool({ name: "genesis402_call", arguments: { endpoint: "svc" } }); console.log("unpaid:", JSON.stringify(r0).slice(0,400)); const pr = r0.structuredContent;
console.log("client sees accepts[0] keys:", Object.keys(pr.accepts[0]).join(","));
const r = await mcp.callTool({ name: "genesis402_call", arguments: { endpoint: "svc" }, _meta: { "x402/payment": { x402Version: 2, accepted: pr.accepts[0], payload: { signature: "0x" + "5a".repeat(65) } } } });
console.log("verbatim echo ->", r.isError ? r.structuredContent?.error || r.content[0].text : "PAID");
const orig = mcp.callTool.bind(mcp); mcp.callTool = (p, ...a) => { if (p._meta) console.log("REF accepted:", JSON.stringify(p._meta["x402/payment"].accepted)); return orig(p, ...a); };
const { wrapMCPClientWithPaymentFromConfig: W } = await import("@x402/mcp");
const stub = { scheme: "exact", async createPaymentPayload(v, req) { return { x402Version: v, payload: { signature: "0x" + "5a".repeat(65) } }; } };
const x = W(mcp, { schemes: [{ network: "eip155:137", client: stub }], spendControls: false });
const rr = await x.callTool("genesis402_call", { endpoint: "svc" }); console.log("REF result:", rr.isError ? JSON.parse(rr.content[0].text).error : "PAID");
await mcp.close(); await server.close(); srv.close();
