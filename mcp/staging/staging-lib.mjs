// Real-environment staging run for genesis402-mcp 0.4.0: spend guard and scenario runner.
// The runner drives the LOCAL 0.4.0 server (index.mjs over stdio for the caller-pays scenarios, and the same server
// object in process for the local-payer scenario) against a rail origin, using the reference x402 MCP client.
// Everything chain-, key- and rail-specific is injected, so the same code runs against the loopback fake rail in tests
// (mcp/test/staging-runner.test.mjs) and against the live rail from run-staging.mjs.
//
// Safety properties (each exercised by mcp/test/staging-guard.test.mjs or staging-runner.test.mjs):
//   - every signature passes the spend guard first: USDC on Base or Polygon only, scheme exact, at most $0.01 per
//     quote (one optional $0.02 allowance, unused by the default plan), and never past the run budget;
//   - dry-run never calls the signer and never sends a request that carries a payment;
//   - signatures, nonces and recovery tickets are kept in memory only, scrubbed from every printed line, and the
//     local logs are grepped for them at the end.
import { spawn } from "node:child_process";
import net from "node:net";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { wrapMCPClientWithPaymentFromConfig } from "@x402/mcp";
import { isPaymentRequired, PaymentRequirementsV2Schema } from "@x402/core/schemas";

export const MCP_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export const BASE = "eip155:8453";
export const POLYGON = "eip155:137";
const USDC = { [BASE]: "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913", [POLYGON]: "0x3c499c542cef5e3811e1192ce70d8cc03d5c3359" };
export const HARD_CEILING_USD = 0.25;
export const DEFAULT_BUDGET_USD = 0.10;
export const PER_CALL_USD = 0.01;
export const EXTRA_CALL_USD = 0.02;

export class SpendRefused extends Error { constructor(m) { super(m); this.name = "SpendRefused"; } }
export class DryRunNoSign extends Error { constructor(m) { super(m); this.name = "DryRunNoSign"; } }

const atomicOf = (usd) => BigInt(Math.round(usd * 1e6));
export const usdOf = (atomic) => {
  const n = Number(atomic) / 1e6;
  let t = n.toFixed(6).replace(/0+$/, "");
  if (/\.\d?$/.test(t)) t = n.toFixed(2);
  return "$" + t;
};

/** Run budget from STAGING_MAX_USD: default $0.10, at most $0.25. Anything else stops the run. */
export function budgetFromEnv(env = process.env) {
  const raw = env.STAGING_MAX_USD;
  if (raw === undefined || raw === "") return DEFAULT_BUDGET_USD;
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) throw new Error(`STAGING_MAX_USD="${raw}" is not a positive number`);
  if (n > HARD_CEILING_USD) throw new Error(`STAGING_MAX_USD=${raw} is above the $${HARD_CEILING_USD} ceiling`);
  return n;
}

/** The spend guard: checked before every signature. Amounts are integer USDC atomic units (6 decimals). */
export function createSpendGuard({ budgetUsd, perCallUsd = PER_CALL_USD, extraCallUsd = EXTRA_CALL_USD, extraCalls = 0 }) {
  const budget = atomicOf(budgetUsd), per = atomicOf(perCallUsd), extra = atomicOf(extraCallUsd);
  let spent = 0n, reserved = 0n, extraLeft = extraCalls;
  const signatures = [];
  return {
    budgetAtomic: budget,
    get spentAtomic() { return spent; },
    get remainingAtomic() { return budget - spent - reserved; },
    signatures,
    /** Check a requirement and reserve its amount, or throw SpendRefused. */
    authorize(req) {
      if (!req || typeof req !== "object") throw new SpendRefused("no payment requirement");
      if (req.scheme !== "exact") throw new SpendRefused(`scheme ${req.scheme} is not allowed (exact only)`);
      const usdc = USDC[req.network];
      if (!usdc) throw new SpendRefused(`network ${req.network} is not allowed (Base or Polygon USDC only)`);
      if (String(req.asset || "").toLowerCase() !== usdc) throw new SpendRefused(`asset ${req.asset} is not USDC on ${req.network}`);
      const a = String(req.amount ?? "");
      if (!/^\d{1,18}$/.test(a)) throw new SpendRefused(`amount "${a}" is not an integer atomic amount`);
      const atomic = BigInt(a);
      if (atomic > extra) throw new SpendRefused(`quote ${usdOf(atomic)} is above $${extraCallUsd}`);
      let extraUsed = false;
      if (atomic > per) {
        if (extraLeft <= 0) throw new SpendRefused(`quote ${usdOf(atomic)} is above $${perCallUsd} per call`);
        extraUsed = true;
      }
      if (spent + reserved + atomic > budget) throw new SpendRefused(`quote ${usdOf(atomic)} would take the run past its budget of ${usdOf(budget)} (spent ${usdOf(spent)})`);
      reserved += atomic; if (extraUsed) extraLeft--;
      return { atomic, extraUsed };
    },
    settle(t, label) { reserved -= t.atomic; spent += t.atomic; signatures.push({ label, atomic: t.atomic }); },
    release(t) { reserved -= t.atomic; if (t.extraUsed) extraLeft++; }
  };
}

/** Wrap an x402 scheme client so every signature passes the guard first. In dry-run the signer is never called. */
export function guardScheme(inner, guard, { dryRun = false, label = () => "", onSigned } = {}) {
  return {
    scheme: "exact",
    findDefaultAsset(asset, network) {
      if (inner && typeof inner.findDefaultAsset === "function") { const d = inner.findDefaultAsset(asset, network); if (d) return d; }
      const usdc = USDC[network];
      return usdc && String(asset).toLowerCase() === usdc ? { address: asset, symbol: "USDC", decimals: 6 } : undefined;
    },
    async createPaymentPayload(x402Version, req) {
      const t = guard.authorize(req);
      if (dryRun || !inner) { guard.release(t); throw new DryRunNoSign(`dry run: would sign ${usdOf(t.atomic)} on ${req.network} to ${req.payTo}`); }
      let p;
      try { p = await inner.createPaymentPayload(x402Version, req); } catch (e) { guard.release(t); throw e; }
      guard.settle(t, label());
      if (onSigned) onSigned(p, req);
      return p;
    }
  };
}

// ---------------------------------------------------------------------------------------------------------------------
// Scenario runner
// ---------------------------------------------------------------------------------------------------------------------
const freePort = () => new Promise((resolve) => { const s = net.createServer(); s.listen(0, "127.0.0.1", () => { const { port } = s.address(); s.close(() => resolve(port)); }); });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const parseText = (r) => { try { return JSON.parse(r.content[0].text); } catch { return {}; } };
const lc = (s) => String(s || "").toLowerCase();
const childEnv = (origin, extra = {}) => {
  const env = { ...process.env, GENESIS402_ORIGIN: origin, ...extra };
  for (const k of ["GENESIS402_LIVE", "GENESIS402_PAYER_KEY", "GENESIS402_QUOTE_STYLE", "GENESIS402_MAX_USD"]) delete env[k];
  return env;
};

/**
 * cfg: { origin, pay, payerAddress, guard, makeScheme(network) -> inner x402 scheme or null,
 *        chain: { [network]: { balanceOf(addr) -> bigint, transferInfo(tx) -> { status, transfers: [{ token, from, to, value }] } } },
 *        verifyReceipt(receipt) -> { valid, reason }, endpoints: { paid: { name, params }, capProbe: { name, params } },
 *        settleWaitMs, log(line) }
 */
export async function runStaging(cfg) {
  const { origin, pay, payerAddress, guard, chain, endpoints } = cfg;
  const settleWaitMs = cfg.settleWaitMs ?? 8000;
  const secrets = new Set();              // signature, nonce and ticket values used: memory only
  const scrub = (s) => { let t = String(s); for (const v of secrets) if (v && v.length >= 16) t = t.split(v).join("[redacted]"); return t; };
  const transcript = [];
  const out = cfg.log || console.log.bind(console);   // bound now: the in-process log capture below cannot swallow it
  const log = (line) => { const l = scrub(line); transcript.push(l); out(l); };
  const logs = [];                        // local process output, grepped in scenario 9
  const results = [];
  let confirmedAtomic = 0n;
  const record = (id, title, status, detail, extra = {}) => { const r = { id, title, status, detail: scrub(detail), ...extra }; results.push(r); log(`[${status}] ${id}. ${title}${detail ? ": " + r.detail : ""}${extra.tx ? "  tx " + extra.tx : ""}${extra.receipt ? "  receipt " + extra.receipt : ""}`); return r; };
  const noteTickets = (body) => { const t = body && body.recovery && body.recovery.ticket; if (t) secrets.add(String(t)); };
  const keep = (p) => { const pl = p && p.payload; if (!pl) return; if (pl.signature) secrets.add(String(pl.signature)); if (pl.authorization && pl.authorization.nonce) secrets.add(String(pl.authorization.nonce)); };
  let label = "";
  const scheme = (network) => guardScheme(pay ? cfg.makeScheme(network) : null, guard, { dryRun: !pay, label: () => label, onSigned: keep });
  const callArgs = (ep) => ({ endpoint: ep.name, params: ep.params });

  log(`${pay ? "PAY RUN" : "DRY RUN (nothing is signed or paid)"} against ${origin}; payer ${payerAddress}; budget ${usdOf(guard.budgetAtomic)}`);

  // Local 0.4.0 server over stdio (what `npx genesis402-mcp` runs), keyless: the caller pays.
  const stdio = new StdioClientTransport({ command: process.execPath, args: [path.join(MCP_DIR, "index.mjs")], env: childEnv(origin), cwd: MCP_DIR, stderr: "pipe" });
  const raw = new Client({ name: "staging-raw", version: "1" });
  await raw.connect(stdio);
  if (stdio.stderr) stdio.stderr.on("data", (d) => logs.push(String(d)));
  await raw.listTools();
  const xclient = (network) => {
    const x = wrapMCPClientWithPaymentFromConfig(raw, { schemes: [{ network, client: scheme(network) }], spendControls: false });
    return x;
  };
  const quote = async (ep) => {
    const r = await raw.callTool({ name: "genesis402_call", arguments: callArgs(ep) });
    if (!r.isError || !isPaymentRequired(r.structuredContent)) throw new Error("no PaymentRequired for " + ep.name + ": " + String(r.content?.[0]?.text || "").slice(0, 200));
    return r.structuredContent;
  };
  const laneOf = (pr, network) => (pr.accepts || []).find((a) => a.network === network);
  // One USDC transfer of exactly the quoted amount from the payer to the quoted payTo, confirmed on the chain.
  async function checkTransfer(network, tx, lane) {
    if (!tx) return "no transaction hash in the settlement";
    const info = await chain[network].transferInfo(tx);
    if (info.status !== "success") return `transaction ${tx} is ${info.status} on ${network}`;
    const usdc = info.transfers.filter((t) => lc(t.token) === USDC[network]);
    const ours = usdc.filter((t) => lc(t.from) === lc(payerAddress));
    if (ours.length !== 1) return `expected exactly one USDC transfer from the payer, found ${ours.length}`;
    const t = ours[0];
    if (lc(t.to) !== lc(lane.payTo)) return `transfer went to ${t.to}, quoted payTo is ${lane.payTo}`;
    if (BigInt(t.value) !== BigInt(lane.amount)) return `transfer of ${t.value} does not match the quoted amount ${lane.amount}`;
    confirmedAtomic += BigInt(t.value);
    return null;
  }
  const checkReceipt = async (receipt) => {
    if (!receipt || !receipt.receipt_id) return { problem: "no receipt in the result" };
    const v = await cfg.verifyReceipt(receipt);
    return v && v.valid === true ? { id: receipt.receipt_id } : { id: receipt.receipt_id, problem: "receipt did not verify: " + (v && v.reason) };
  };
  const scenario = async (id, title, fn) => { try { await fn(); } catch (e) { record(id, title, "FAIL", (e && e.message) || String(e)); } };

  // 0. Preflight: the endpoint is listed at <= $0.01; the payer can cover the Base plan.
  const PLAN_BASE = 3n * atomicOf(PER_CALL_USD); // scenarios 1, 4, 5a
  let preflightOk = true;
  await scenario("0", "Preflight (manifest, payer balance)", async () => {
    const m = await (await fetch(origin + "/.well-known/x402", { signal: AbortSignal.timeout(20000) })).json();
    const s = (m.services || []).find((x) => x.name === endpoints.paid.name);
    if (!s) throw new Error(`${endpoints.paid.name} is not in the manifest`);
    const listed = typeof s.price === "object" ? Number(s.price.usd) : Number(s.price);
    if (!(listed <= PER_CALL_USD)) throw new Error(`${endpoints.paid.name} is listed at $${listed}, above $${PER_CALL_USD}`);
    const bal = await chain[BASE].balanceOf(payerAddress);
    if (pay && bal < PLAN_BASE) { preflightOk = false; throw new Error(`payer Base USDC balance ${usdOf(bal)} is below the plan ${usdOf(PLAN_BASE)}; nothing was signed`); }
    record("0", "Preflight (manifest, payer balance)", "PASS", `${endpoints.paid.name} listed at $${listed}; payer Base USDC ${usdOf(bal)}`);
  });
  if (results.find((r) => r.id === "0")?.status === "FAIL") preflightOk = false;
  const canPay = pay && preflightOk;
  const notRun = (id, title) => record(id, title, "NOT RUN", "preflight failed; nothing was signed");

  // 1. Pay the endpoint on Base through the reference client, _meta transport.
  let s1 = null;
  const t1 = "Pay on Base via _meta (reference client)";
  if (pay && !canPay) notRun("1", t1); else await scenario("1", t1, async () => {
    const pr = await quote(endpoints.paid); const lane = laneOf(pr, BASE);
    if (!lane) throw new Error("no Base lane quoted");
    if (!pay) { guard.release(guard.authorize(lane)); return record("1", t1, "DRY", `quote OK, would pay ${usdOf(BigInt(lane.amount))} to ${lane.payTo}`); }
    label = "1 _meta Base";
    const x = xclient(BASE); let sent = null;
    x.onAfterPayment(async (ctx) => { sent = ctx.paymentPayload; keep(sent); });
    const r = await x.callTool("genesis402_call", callArgs(endpoints.paid));
    const body = parseText(r);
    if (!r.paymentMade || r.isError || !r.paymentResponse || r.paymentResponse.success !== true) throw new Error("not PAID: " + JSON.stringify({ isError: r.isError, error: body.error, payment_status: body.payment_status }).slice(0, 300));
    const tx = r.paymentResponse.transaction;
    const bad = await checkTransfer(BASE, tx, sent ? sent.accepted : lane);
    const rc = await checkReceipt(body.result && body.result.receipt);
    s1 = { sent, tx, lane: sent ? sent.accepted : lane };
    if (bad || rc.problem) return record("1", t1, "FAIL", bad || rc.problem, { tx, receipt: rc.id });
    record("1", t1, "PASS", `PAID, x402/payment-response present, one transfer of ${lane.amount} to ${lane.payTo}, receipt verifies`, { tx, receipt: rc.id });
  });

  // 2. Replay the same signed payment.
  const t2 = "Replay the same payment";
  if (!pay) record("2", t2, "DRY", "needs the payment from scenario 1");
  else if (!s1) record("2", t2, canPay ? "FAIL" : "NOT RUN", "scenario 1 produced no payment to replay");
  else await scenario("2", t2, async () => {
    const b0 = await chain[BASE].balanceOf(payerAddress);
    const x = xclient(BASE);
    const r = await x.callToolWithPayment("genesis402_call", callArgs(endpoints.paid), s1.sent);
    const body = parseText(r); noteTickets(body);
    await sleep(settleWaitMs);
    const b1 = await chain[BASE].balanceOf(payerAddress);
    const newTx = r.paymentResponse && r.paymentResponse.transaction && r.paymentResponse.transaction !== s1.tx;
    if (b1 !== b0 || newTx) return record("2", t2, "FAIL", `a second transfer happened (balance ${usdOf(b0)} -> ${usdOf(b1)}${newTx ? ", new tx" : ""})`);
    const what = r.isError ? `${body.error || "error"} (${body.payment_status || "refused"})` : "the stored result for the same transaction";
    record("2", t2, "PASS", `answered ${what}; no second transfer (payer balance unchanged at ${usdOf(b1)})`);
  });

  // 3. A deliberately bad signature (no key involved: the signature is a fixed garbage value).
  const t3 = "Bad signature";
  if (!pay) record("3", t3, "DRY", "not sent in a dry run (it carries a payment header)");
  else if (!canPay) notRun("3", t3);
  else await scenario("3", t3, async () => {
    const pr = await quote(endpoints.paid); const lane = laneOf(pr, BASE);
    const nonce = "0x" + Buffer.from(Array.from({ length: 32 }, () => Math.floor(Math.random() * 256))).toString("hex");
    const bad = { x402Version: 2, resource: pr.resource, accepted: lane, payload: { signature: "0x" + "11".repeat(65), authorization: { from: payerAddress, to: lane.payTo, value: lane.amount, validAfter: "0", validBefore: String(Math.floor(Date.now() / 1000) + 600), nonce } } };
    secrets.add(nonce);
    const b0 = await chain[BASE].balanceOf(payerAddress);
    const r = await raw.callTool({ name: "genesis402_call", arguments: callArgs(endpoints.paid), _meta: { "x402/payment": bad } });
    await sleep(settleWaitMs);
    const b1 = await chain[BASE].balanceOf(payerAddress);
    const sc = r.structuredContent || parseText(r); noteTickets(sc);
    const requotes = isPaymentRequired(sc) ? 1 : 0;
    if (b1 !== b0) return record("3", t3, "FAIL", `money moved (balance ${usdOf(b0)} -> ${usdOf(b1)})`);
    if (!r.isError || sc.paid === true) return record("3", t3, "FAIL", "a bad signature was reported as paid");
    record("3", t3, "PASS", `refused (${String(sc.error || "").slice(0, 120)}); re-quotes returned: ${requotes}; no money moved`);
  });

  // 4. Legacy payment_signature argument.
  const t4 = "Legacy payment_signature";
  if (pay && !canPay) notRun("4", t4); else await scenario("4", t4, async () => {
    const pr = await quote(endpoints.paid); const lane = laneOf(pr, BASE);
    if (!pay) { guard.release(guard.authorize(lane)); return record("4", t4, "DRY", `quote OK, would sign ${usdOf(BigInt(lane.amount))} and send it as payment_signature`); }
    label = "4 payment_signature";
    const partial = await scheme(BASE).createPaymentPayload(2, lane);
    const full = { x402Version: 2, resource: pr.resource, accepted: lane, payload: partial.payload };
    keep(full);
    const sig = Buffer.from(JSON.stringify(full), "utf8").toString("base64");
    secrets.add(sig);
    const r = await raw.callTool({ name: "genesis402_call", arguments: { ...callArgs(endpoints.paid), payment_signature: sig } });
    const sc = r.structuredContent || parseText(r);
    if (r.isError || sc.paid !== true) throw new Error("not PAID: " + JSON.stringify({ error: sc.error, payment_status: sc.payment_status }).slice(0, 300));
    const tx = sc.settlement && sc.settlement.transaction;
    const bad = await checkTransfer(BASE, tx, lane);
    const rc = await checkReceipt(sc.result && sc.result.receipt);
    if (bad || rc.problem) return record("4", t4, "FAIL", bad || rc.problem, { tx, receipt: rc.id });
    record("4", t4, "PASS", `PAID, one transfer of ${lane.amount}, receipt verifies`, { tx, receipt: rc.id });
  });

  // 5. Local payer (what GENESIS402_LIVE=1 builds: createPayer with ExactEvmScheme), in process.
  process.env.GENESIS402_ORIGIN = origin;
  const core = await import(pathToFileURL(path.join(MCP_DIR, "core.mjs")).href);
  const inProc = async (payer) => {
    const server = await core.createServer({ payer, hosted: false });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await server.connect(st);
    const c = new Client({ name: "staging-local", version: "1" }); await c.connect(ct); await c.listTools();
    return { c, close: async () => { await c.close(); await server.close(); } };
  };
  const capture = () => {
    const saved = { log: console.log, error: console.error, warn: console.warn, se: process.stderr.write };
    for (const k of ["log", "error", "warn"]) console[k] = (...a) => logs.push(a.map(String).join(" "));
    process.stderr.write = function (ch, ...rest) { logs.push(String(ch)); return saved.se.call(process.stderr, ch, ...rest); };
    return () => { console.log = saved.log; console.error = saved.error; console.warn = saved.warn; process.stderr.write = saved.se; };
  };
  const t5a = "Local payer (GENESIS402_LIVE=1 path) pays one $0.01 call at the default $0.25 cap";
  if (!pay) record("5a", t5a, "DRY", "would pay through createPayer + ExactEvmScheme");
  else if (!canPay) notRun("5a", t5a);
  else await scenario("5a", t5a, async () => {
    label = "5a local payer";
    const restore = capture();
    const l = await inProc(core.createPayer({ network: BASE, client: scheme(BASE), maxUsd: 0.25 }));
    try {
      const pr = await quote(endpoints.paid); const lane = laneOf(pr, BASE);
      const r = await l.c.callTool({ name: "genesis402_call", arguments: callArgs(endpoints.paid) });
      const sc = r.structuredContent || parseText(r);
      if (r.isError || sc.paid !== true) throw new Error("not PAID: " + JSON.stringify({ error: sc.error, message: sc.message, payment_status: sc.payment_status }).slice(0, 300));
      const tx = sc.settlement && sc.settlement.transaction;
      const bad = await checkTransfer(BASE, tx, lane);
      const rc = await checkReceipt(sc.result && sc.result.receipt);
      if (bad || rc.problem) return record("5a", t5a, "FAIL", bad || rc.problem, { tx, receipt: rc.id });
      record("5a", t5a, "PASS", `PAID, one transfer of ${lane.amount}, receipt verifies`, { tx, receipt: rc.id });
    } finally { await l.close(); restore(); }
  });
  const t5b = "Local payer refuses a quote above its cap (the $0.25 quote is never paid)";
  await scenario("5b", t5b, async () => {
    const capUsd = Math.min(Number(guard.budgetAtomic) / 1e6, 0.10);
    const before = guard.signatures.length;
    const restore = capture();
    const l = await inProc(core.createPayer({ network: BASE, client: scheme(BASE), maxUsd: capUsd }));
    try {
      const r = await l.c.callTool({ name: "genesis402_call", arguments: callArgs(endpoints.capProbe) });
      const text = r.content.map((c) => c.text || "").join("\n");
      if (!r.isError || !/price_above_cap/.test(text)) throw new Error("expected price_above_cap, got: " + text.slice(0, 200));
      if (guard.signatures.length !== before) throw new Error("a signature was made");
      record("5b", t5b, "PASS", `${endpoints.capProbe.name} quote refused with price_above_cap at a ${usdOf(atomicOf(capUsd))} cap; nothing signed (the default $0.25 cap does not refuse a $0.25 quote; that path is covered offline)`);
    } finally { await l.close(); restore(); }
  });

  // 6. Polygon and Solana: the quoted lanes parse; Polygon is paid only when the payer holds USDC there.
  const t6a = "Polygon lane"; const t6b = "Solana lane";
  let pr6 = null;
  await scenario("6a", t6a, async () => {
    pr6 = await quote(endpoints.paid);
    const lane = laneOf(pr6, POLYGON);
    if (!lane) return record("6a", t6a, "SKIPPED", "the rail quoted no Polygon lane");
    const parsed = PaymentRequirementsV2Schema.safeParse(lane);
    if (!parsed.success) throw new Error("Polygon accepts entry does not parse: " + parsed.error.message.slice(0, 200));
    if (!pay) {
      let note = "";
      if (chain[POLYGON]) {
        try { const b = await chain[POLYGON].balanceOf(payerAddress); note = `; payer Polygon USDC ${usdOf(b)}, so --pay would ${b >= BigInt(lane.amount) ? "pay" : "skip"} it`; }
        catch { note = "; Polygon balance not readable right now"; }
      }
      return record("6a", t6a, "SKIPPED", "quote parses; dry run, not paid" + note);
    }
    if (!canPay) return record("6a", t6a, "NOT RUN", "quote parses; preflight failed");
    if (!chain[POLYGON]) return record("6a", t6a, "SKIPPED", "quote parses; no Polygon RPC configured");
    const bal = await chain[POLYGON].balanceOf(payerAddress);
    if (bal < BigInt(lane.amount)) return record("6a", t6a, "SKIPPED", `quote parses; payer Polygon USDC balance ${usdOf(bal)} is below ${usdOf(BigInt(lane.amount))}, so it is not paid`);
    label = "6a Polygon";
    const x = xclient(POLYGON); let sent = null;
    x.onAfterPayment(async (ctx) => { sent = ctx.paymentPayload; keep(sent); });
    const r = await x.callTool("genesis402_call", callArgs(endpoints.paid));
    const body = parseText(r);
    if (!r.paymentMade || r.isError || !r.paymentResponse || r.paymentResponse.success !== true) throw new Error("not PAID: " + JSON.stringify({ error: body.error, payment_status: body.payment_status }).slice(0, 300));
    const tx = r.paymentResponse.transaction;
    const bad = await checkTransfer(POLYGON, tx, sent ? sent.accepted : lane);
    const rc = await checkReceipt(body.result && body.result.receipt);
    if (bad || rc.problem) return record("6a", t6a, "FAIL", bad || rc.problem, { tx, receipt: rc.id });
    record("6a", t6a, "PASS", `quote parses; PAID on Polygon, one transfer of ${lane.amount}, receipt verifies`, { tx, receipt: rc.id });
  });
  await scenario("6b", t6b, async () => {
    const pr = pr6 || await quote(endpoints.paid);
    const lane = (pr.accepts || []).find((a) => String(a.network).startsWith("solana:"));
    if (!lane) return record("6b", t6b, "SKIPPED", "the rail quoted no Solana lane");
    const parsed = PaymentRequirementsV2Schema.safeParse(lane);
    if (!parsed.success) throw new Error("Solana accepts entry does not parse: " + parsed.error.message.slice(0, 200));
    record("6b", t6b, "SKIPPED", "quote parses; not paid: this package has no Solana signer (@x402/svm is not a dependency) and the run opens only the Base/Polygon EVM test payer");
  });

  // 7. Recovery cannot be forced on the live rail.
  record("7", "Recovery (owed and settle tickets)", "NOT RUN", "cannot be forced on the live rail; covered offline by mcp/test/payment-recovery.test.mjs, recheck-recovery.test.mjs and local-payer-recovery.test.mjs");

  // 8. Hosted limits on the local http.mjs (loopback; no paid call).
  await scenario("8", "Batch refusal and per-IP limit (local http.mjs)", async () => {
    const port = await freePort();
    const proc = spawn(process.execPath, [path.join(MCP_DIR, "http.mjs")], { cwd: MCP_DIR, env: childEnv(origin, { MCP_HTTP_PORT: String(port), MCP_RATE_LIMIT_BURST: "3", MCP_RATE_LIMIT_PER_MIN: "1" }), stdio: ["ignore", "pipe", "pipe"] });
    let out = ""; proc.stdout.on("data", (d) => { out += d; logs.push(String(d)); }); proc.stderr.on("data", (d) => { out += d; logs.push(String(d)); });
    try {
      await new Promise((ok, no) => { const t = setTimeout(() => no(new Error("http.mjs did not start")), 20000); const iv = setInterval(() => { if (out.includes("tools over")) { clearTimeout(t); clearInterval(iv); ok(); } }, 50); });
      const post = (body, ip) => fetch(`http://127.0.0.1:${port}/mcp`, { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream", "mcp-protocol-version": "2025-06-18", "cf-connecting-ip": ip }, body: JSON.stringify(body) });
      const list = (id) => ({ jsonrpc: "2.0", id, method: "tools/list", params: {} });
      const b = await post([list(1), list(2)], "198.51.100.10"); const bj = await b.json();
      if (b.status !== 400 || bj.error?.code !== -32600) throw new Error(`batch answered ${b.status} ${JSON.stringify(bj).slice(0, 120)}`);
      const st = [];
      for (let i = 0; i < 4; i++) { const r = await post(list(i), "198.51.100.11"); st.push(r.status); await r.arrayBuffer(); }
      if (st.join(",") !== "200,200,200,429") throw new Error("rate limit statuses " + st.join(","));
      record("8", "Batch refusal and per-IP limit (local http.mjs)", "PASS", "batch -> 400 -32600; burst 3 then 429 for one IP");
    } finally { proc.kill(); }
  });

  await raw.close();

  // 9. Local logs never contain a signature, nonce or ticket value used in this run.
  await scenario("9", "Local logs hold no signature, nonce or ticket", async () => {
    const hay = logs.join("\n") + "\n" + transcript.join("\n");
    const values = [...secrets].filter((v) => v && v.length >= 16);
    const hits = values.filter((v) => hay.includes(v));
    if (hits.length) throw new Error(`${hits.length} of ${values.length} values found in local output`);
    record("9", "Local logs hold no signature, nonce or ticket", "PASS", `${values.length} values checked against ${logs.length} log chunks and the transcript; none found`);
  });

  const totals = { signedAtomic: guard.spentAtomic, confirmedAtomic };
  log(`TOTAL signed: ${usdOf(totals.signedAtomic)} (budget ${usdOf(guard.budgetAtomic)}); confirmed on-chain: ${usdOf(totals.confirmedAtomic)}`);
  return { results, totals, transcript };
}

/** Markdown report: addresses, tx hashes and receipt ids only. */
export function reportMarkdown({ mode, origin, payerAddress, startedAt, results, totals, transcript, commit }) {
  const row = (r) => `| ${r.id} | ${r.title} | ${r.status} | ${String(r.detail || "").replace(/\|/g, "/")} | ${r.tx || ""} | ${r.receipt || ""} |`;
  return [
    `# Staging run ${startedAt} (${mode})`, "",
    `- Server: genesis402-mcp local 0.4.0 tree${commit ? " at `" + commit + "`" : ""} (index.mjs over stdio; createServer in process for the local payer; http.mjs on loopback)`,
    `- Rail: ${origin}`, `- Payer: ${payerAddress}`,
    `- Signed: ${usdOf(totals.signedAtomic)}; confirmed on-chain: ${usdOf(totals.confirmedAtomic)}`, "",
    "| # | Scenario | Result | Detail | Tx | Receipt |", "|---|---|---|---|---|---|", ...results.map(row), "",
    "## Output", "", "```", ...transcript, "```", ""
  ].join("\n");
}
