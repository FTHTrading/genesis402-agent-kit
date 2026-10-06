// Spend cap for the real-environment staging run (mcp/staging). Pure logic, no network, no keys.
import { test } from "node:test";
import assert from "node:assert/strict";
import { budgetFromEnv, createSpendGuard, guardScheme, DryRunNoSign, SpendRefused } from "../staging/staging-lib.mjs";

const BASE_USDC = "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913";
const POLY_USDC = "0x3c499c542cef5e3811e1192ce70d8cc03d5c3359";
const req = (amount, o = {}) => ({ scheme: "exact", network: "eip155:8453", asset: BASE_USDC, amount: String(amount), payTo: "0x00000000000000000000000000000000000000aa", maxTimeoutSeconds: 300, extra: { name: "USD Coin", version: "2" }, ...o });

test("budget: default $0.10; STAGING_MAX_USD up to $0.25; anything else refused", () => {
  assert.equal(budgetFromEnv({}), 0.10);
  assert.equal(budgetFromEnv({ STAGING_MAX_USD: "0.05" }), 0.05);
  assert.equal(budgetFromEnv({ STAGING_MAX_USD: "0.25" }), 0.25);
  for (const bad of ["0.26", "1", "0", "-0.1", "abc", "Infinity", "NaN"]) assert.throws(() => budgetFromEnv({ STAGING_MAX_USD: bad }), /STAGING_MAX_USD/, bad);
});

test("guard: a $0.01 quote is allowed; anything above $0.01 is refused unless an explicit $0.02 allowance is left", () => {
  const g = createSpendGuard({ budgetUsd: 0.10 });
  const t = g.authorize(req(10000)); g.settle(t, "s1");
  assert.throws(() => g.authorize(req(10001)), SpendRefused);
  assert.throws(() => g.authorize(req(20000)), SpendRefused);
  const g2 = createSpendGuard({ budgetUsd: 0.10, extraCalls: 1 });
  const t2 = g2.authorize(req(20000)); g2.settle(t2, "the $0.02 scenario");
  assert.throws(() => g2.authorize(req(20000)), /above \$0\.01/, "the $0.02 allowance is used once");
  assert.throws(() => g2.authorize(req(20001)), /above \$0\.02/);
});

test("guard: the run total can never pass the budget (checked before every signature)", () => {
  const g = createSpendGuard({ budgetUsd: 0.03 });
  for (let i = 0; i < 3; i++) g.settle(g.authorize(req(10000)), "call " + i);
  assert.throws(() => g.authorize(req(1)), /budget/);
  assert.equal(g.spentAtomic, 30000n);
  assert.equal(g.remainingAtomic, 0n);
});

test("guard: a reservation counts against the total until it is settled or released", () => {
  const g = createSpendGuard({ budgetUsd: 0.01 });
  const t = g.authorize(req(10000));
  assert.throws(() => g.authorize(req(10000)), /budget/, "two signatures in flight cannot exceed the budget");
  g.release(t);
  g.settle(g.authorize(req(10000)), "ok");
  assert.equal(g.spentAtomic, 10000n);
});

test("guard: only USDC on Base or Polygon, scheme exact, integer atomic amounts", () => {
  const g = createSpendGuard({ budgetUsd: 0.10 });
  assert.throws(() => g.authorize(req(10000, { asset: "0x0000000000000000000000000000000000000001" })), SpendRefused);
  assert.throws(() => g.authorize(req(10000, { network: "eip155:1" })), SpendRefused);
  assert.throws(() => g.authorize(req(10000, { scheme: "upto" })), SpendRefused);
  assert.throws(() => g.authorize(req("0.01")), SpendRefused);
  assert.throws(() => g.authorize(req("1e4")), SpendRefused);
  assert.throws(() => g.authorize(null), SpendRefused);
  g.release(g.authorize(req(10000, { network: "eip155:137", asset: POLY_USDC })));
  g.release(g.authorize(req(10000, { asset: BASE_USDC.toUpperCase().replace("0X", "0x") })));
});

test("guardScheme: in dry-run it never calls the signer and spends nothing", async () => {
  let called = 0;
  const inner = { scheme: "exact", async createPaymentPayload() { called++; return { x402Version: 2, payload: { signature: "0xsig" } }; } };
  const g = createSpendGuard({ budgetUsd: 0.10 });
  const s = guardScheme(inner, g, { dryRun: true, label: () => "dry" });
  await assert.rejects(() => s.createPaymentPayload(2, req(10000)), DryRunNoSign);
  assert.equal(called, 0);
  assert.equal(g.spentAtomic, 0n);
  assert.equal(g.remainingAtomic, 100000n, "the dry reservation was released");
});

test("guardScheme: refuses before signing when the guard refuses; records a signature only when one was made", async () => {
  let called = 0; const seen = [];
  const inner = { scheme: "exact", async createPaymentPayload(v, r) { called++; return { x402Version: v, payload: { signature: "0x" + "ab".repeat(65), authorization: { nonce: "0x" + "cd".repeat(32), value: r.amount } } }; } };
  const g = createSpendGuard({ budgetUsd: 0.10 });
  const s = guardScheme(inner, g, { label: () => "scenario", onSigned: (p) => seen.push(p.payload.signature) });
  await assert.rejects(() => s.createPaymentPayload(2, req(250000)), SpendRefused);
  assert.equal(called, 0, "a $0.25 quote never reaches the signer");
  const p = await s.createPaymentPayload(2, req(10000));
  assert.equal(p.payload.authorization.value, "10000");
  assert.equal(called, 1);
  assert.equal(g.spentAtomic, 10000n);
  assert.equal(seen.length, 1);
  assert.deepEqual(g.signatures.map((x) => [x.label, x.atomic]), [["scenario", 10000n]]);
});

test("guardScheme: a signer error releases the reservation", async () => {
  const inner = { scheme: "exact", async createPaymentPayload() { throw new Error("signer down"); } };
  const g = createSpendGuard({ budgetUsd: 0.01 });
  const s = guardScheme(inner, g, { label: () => "x" });
  await assert.rejects(() => s.createPaymentPayload(2, req(10000)), /signer down/);
  assert.equal(g.remainingAtomic, 10000n);
  assert.equal(g.spentAtomic, 0n);
});

test("guardScheme exposes findDefaultAsset for Base and Polygon USDC (needed by @x402 spend controls)", () => {
  const s = guardScheme(null, createSpendGuard({ budgetUsd: 0.1 }), { dryRun: true, label: () => "" });
  assert.equal(s.findDefaultAsset(BASE_USDC, "eip155:8453").decimals, 6);
  assert.equal(s.findDefaultAsset(POLY_USDC, "eip155:137").symbol, "USDC");
  assert.equal(s.findDefaultAsset("0x0000000000000000000000000000000000000001", "eip155:8453"), undefined);
});
