// The staging scenario runner (mcp/staging) against the loopback fake rail, with a stub signer that holds no key and a
// fake chain. Proves the wiring of every scenario, the dry-run guarantee (no payment header ever leaves) and the cap.
import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { startFakeRail, decodeHeader } from "./fake-rail.mjs";
import { createSpendGuard, runStaging } from "../staging/staging-lib.mjs";

const PAYER = "0x00000000000000000000000000000000000000b0";
const BASE_USDC = "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913";
const ENDPOINTS = {
  paid: { name: "evm-multi-chain-scan", params: { address: "0x0000000000000000000000000000000000000001" } },
  capProbe: { name: "screen-sanctions", params: { address: "0x0000000000000000000000000000000000000001" } }
};

let rail, chainState;
before(async () => { rail = await startFakeRail(); process.env.GENESIS402_ORIGIN = rail.origin; });
after(async () => { await rail.close(); });
beforeEach(() => { rail.reset(); rail.amount = "10000"; installRailBehaviour(); });

// A rail that settles once per nonce, refuses a replay (409, as the real ledger does), fails a garbage signature, and
// quotes the cap-probe endpoint at $0.25.
function installRailBehaviour() {
  chainState = { balances: new Map([["eip155:8453", 1_000_000n], ["eip155:137", 50_000n]]), txs: new Map(), nonces: new Map() };
  rail.onProbe = (req, res, json) => {
    if (!req.url.startsWith("/screen-sanctions")) return false;
    const c = rail.challenge("/screen-sanctions");
    c.accepts = c.accepts.map((a) => (a.scheme === "exact" ? { ...a, amount: "250000", ...(a.maxAmountRequired ? { maxAmountRequired: "250000" } : {}) } : a));
    json(402, c, { "payment-required": Buffer.from(JSON.stringify(c)).toString("base64") });
    return true;
  };
  rail.onPaid = async (req, res, json, header) => {
    const p = decodeHeader(header);
    const sig = p?.payload?.signature || ""; const a = p?.payload?.authorization || {};
    if (sig.startsWith("0x1111")) { json(402, { error: "settlement_failed", lane: "base:usdc", reason: "invalid_signature", message: "Your authorization was not settled, so no funds moved from your wallet and nothing was delivered." }); return true; }
    if (chainState.nonces.has(a.nonce)) { json(409, { error: "tx_hash_already_consumed", rail: "base:usdc", tx_hash: chainState.nonces.get(a.nonce), message: "That payment proof has already been redeemed." }); return true; }
    const tx = "0x" + randomBytes(32).toString("hex");
    const net = p.accepted.network;
    chainState.nonces.set(a.nonce, tx);
    chainState.txs.set(tx, { network: net, transfers: [{ token: p.accepted.asset.toLowerCase(), from: a.from, to: a.to, value: BigInt(a.value) }] });
    chainState.balances.set(net, chainState.balances.get(net) - BigInt(a.value));
    json(200, { ok: true, receipt: { receipt_id: "g402-" + randomBytes(8).toString("hex"), task: "evm-multi-chain-scan", tx_hash: tx, payer: a.from, amount_usd: Number(a.value) / 1e6, signature: { alg: "ed25519" } }, data: 1 });
    return true;
  };
}
const fakeChain = (network) => ({
  async balanceOf(addr) { assert.equal(addr, PAYER); return chainState.balances.get(network); },
  async transferInfo(tx) { const t = chainState.txs.get(tx); return t && t.network === network ? { status: "success", transfers: t.transfers } : { status: "not_found", transfers: [] }; }
});
// A signer stub with no key: unique nonce per payment, garbage-but-unique signature.
const stubSigner = () => ({ scheme: "exact", async createPaymentPayload(v, r) {
  return { x402Version: v, payload: { signature: "0x" + randomBytes(65).toString("hex"), authorization: { from: PAYER, to: r.payTo, value: r.amount, validAfter: "0", validBefore: "9999999999", nonce: "0x" + randomBytes(32).toString("hex") } } };
} });

async function run(pay, opts = {}) {
  const lines = [];
  const out = await runStaging({
    origin: rail.origin, pay, payerAddress: PAYER,
    guard: createSpendGuard({ budgetUsd: opts.budget ?? 0.10 }),
    makeScheme: pay ? () => stubSigner() : () => null,
    chain: { "eip155:8453": fakeChain("eip155:8453"), "eip155:137": fakeChain("eip155:137") },
    verifyReceipt: async (r) => ({ receipt_id: r.receipt_id, valid: /^g402-/.test(r.receipt_id) && !!r.signature }),
    endpoints: ENDPOINTS, settleWaitMs: 50, log: (l) => lines.push(l)
  });
  return { ...out, lines };
}
const byId = (results) => Object.fromEntries(results.map((r) => [r.id, r]));

test("dry run: every scenario wired, nothing signed, no payment header ever leaves", async () => {
  const { results, totals, lines } = await run(false);
  const r = byId(results);
  for (const id of ["1", "2", "3", "4", "5a"]) assert.equal(r[id].status, "DRY", `${id}: ${r[id].detail}`);
  assert.equal(r["5b"].status, "PASS", r["5b"].detail);
  assert.equal(r["6a"].status, "SKIPPED");
  assert.equal(r["6b"].status, "SKIPPED");
  assert.match(r["6a"].detail, /quote parses/);
  assert.equal(r["7"].status, "NOT RUN");
  assert.equal(r["8"].status, "PASS", r["8"].detail);
  assert.equal(r["9"].status, "PASS", r["9"].detail);
  assert.equal(totals.signedAtomic, 0n);
  assert.equal(rail.paidRequests().length, 0, "dry run never sends a payment");
  assert.ok(lines.some((l) => /DRY RUN/.test(l)));
  assert.ok(lines.some((l) => /would pay \$0\.01/.test(l)));
});

test("pay mode (stub signer, fake chain): every paid scenario passes, one transfer each, total within budget", async () => {
  const { results, totals } = await run(true);
  const r = byId(results);
  for (const id of ["0", "1", "2", "3", "4", "5a", "5b", "6a", "8", "9"]) assert.equal(r[id].status, "PASS", `${id}: ${r[id].detail}`);
  assert.equal(r["6b"].status, "SKIPPED");
  assert.equal(r["7"].status, "NOT RUN");
  assert.match(r["1"].tx, /^0x[0-9a-f]{64}$/);
  assert.match(r["1"].receipt, /^g402-/);
  assert.match(r["2"].detail, /no second transfer/);
  assert.equal(totals.signedAtomic, 40000n, "4 signatures of $0.01: scenarios 1, 4, 5a, 6a");
  assert.equal(totals.confirmedAtomic, 40000n);
  assert.equal(chainState.balances.get("eip155:8453"), 1_000_000n - 30000n);
  assert.equal(chainState.balances.get("eip155:137"), 50_000n - 10000n);
  // the cap probe ($0.25) was never paid
  const paidPaths = rail.paidRequests().map((q) => q.path);
  assert.ok(!paidPaths.includes("/screen-sanctions"));
});

test("pay mode: Polygon is SKIPPED when the payer holds too little USDC there", async () => {
  chainState.balances.set("eip155:137", 0n);
  const r = byId((await run(true)).results);
  assert.equal(r["6a"].status, "SKIPPED");
  assert.match(r["6a"].detail, /balance/);
});

test("pay mode: the budget stops further signatures (budget $0.02 => only two payments, later paid scenarios FAIL with the cap reason)", async () => {
  const { results, totals } = await run(true, { budget: 0.02 });
  assert.equal(totals.signedAtomic, 20000n);
  const r = byId(results);
  assert.ok(["4", "5a", "6a"].some((id) => /budget/.test(r[id].detail || "")), JSON.stringify(results.map((x) => [x.id, x.status, x.detail]).slice(0, 8)));
});

test("pay mode: preflight stops before any signature when the payer's Base balance is too low", async () => {
  chainState.balances.set("eip155:8453", 5000n);
  const { results, totals } = await run(true);
  const r = byId(results);
  assert.equal(r["0"].status, "FAIL");
  assert.match(r["0"].detail, /balance/);
  assert.equal(totals.signedAtomic, 0n);
  assert.equal(rail.paidRequests().length, 0);
});

test("a paid scenario FAILs when the on-chain transfer does not match the quote", async () => {
  const realOnPaid = rail.onPaid;
  rail.onPaid = async (req, res, json, header) => {
    await realOnPaid(req, res, json, header);
    for (const t of chainState.txs.values()) t.transfers[0].value = 9999n; // the chain shows a different amount
    return true;
  };
  const r = byId((await run(true)).results);
  assert.equal(r["1"].status, "FAIL");
  assert.match(r["1"].detail, /transfer/);
});

test("the transcript and the results never contain a signature or nonce that was used", async () => {
  const seen = [];
  const realOnPaid = rail.onPaid;
  rail.onPaid = async (req, res, json, header) => { const p = decodeHeader(header); seen.push(p.payload.signature, p.payload.authorization.nonce); return realOnPaid(req, res, json, header); };
  const { results, lines } = await run(true);
  const all = lines.join("\n") + JSON.stringify(results, (k, v) => (typeof v === "bigint" ? String(v) : v));
  for (const v of seen) assert.ok(!all.includes(v.slice(2, 40)), "leaked " + v.slice(0, 12));
  void BASE_USDC;
});
