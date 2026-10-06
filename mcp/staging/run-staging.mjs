#!/usr/bin/env node
// Real-environment staging run of genesis402-mcp 0.4.0 (this tree) against the LIVE rail https://twin.unykorn.org.
//
//   node mcp/staging/run-staging.mjs            dry run (default): quotes, discovery and local checks only; signs nothing
//   node mcp/staging/run-staging.mjs --pay      real run: asks for the Wallet Vault passphrase, then for PAY, then
//                                               pays at most $0.01 per call and at most $0.10 in total
//
// Payer: the Wallet Vault wallet "Genesis402 test payer" 0x68ed1E5B90a6262d43335b2E8Aaa668cD0038821, opened with
// vault-lib openWallet. The passphrase is read from the terminal with typing hidden, used once and never printed,
// stored or passed to a child process. There are no flags or environment variables for secrets.
// Budget: STAGING_MAX_USD (default 0.10, at most 0.25), checked before every signature (staging-lib.mjs).
// Report: .forge/staging-run-<UTC>.md (addresses, tx hashes and receipt ids only).
import readline from "node:readline";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { writeFileSync, mkdirSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { createPublicClient, http, parseAbi, getAddress, decodeEventLog } from "viem";
import { base, polygon } from "viem/chains";
import { privateKeyToAccount } from "viem/accounts";
import { ExactEvmScheme } from "@x402/evm";
import { budgetFromEnv, createSpendGuard, runStaging, reportMarkdown, usdOf, MCP_DIR, BASE, POLYGON } from "./staging-lib.mjs";

const ORIGIN = "https://twin.unykorn.org";
const PAYER = "0x68ed1E5B90a6262d43335b2E8Aaa668cD0038821";            // vault label "Genesis402 test payer"
const WALLET_FILE = "evm-" + PAYER + ".json";                          // vault file name (fund-twins-from-vault.mjs)
const VAULT_LIB = path.join(os.homedir(), "GitHub_Audit", "UnyKorn-X402-aws", "tools", "keygen", "vault-lib.mjs");
const ENDPOINTS = {
  // $0.01 on the live manifest; the example input is the Base USDC contract.
  paid: { name: "check-address", params: { value: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", chain: "base" } },
  // A $0.25 endpoint: only its quote is read, to prove a quote above the cap is refused. It is never paid.
  capProbe: { name: "counterparty-report", params: { query: "Coinbase Global, Inc." } }
};
const RPC = { [BASE]: "https://mainnet.base.org", [POLYGON]: "https://polygon-bor-rpc.publicnode.com" };
const USDC = { [BASE]: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", [POLYGON]: "0x3c499c542cEF5E3811e1192ce70d8cC03d5c3359" };
const ERC20 = parseAbi(["function balanceOf(address) view returns (uint256)", "event Transfer(address indexed from, address indexed to, uint256 value)"]);

const args = process.argv.slice(2);
const unknown = args.filter((a) => !["--pay", "--dry-run"].includes(a));
if (unknown.length || (args.includes("--pay") && args.includes("--dry-run"))) { console.error("usage: node mcp/staging/run-staging.mjs [--dry-run | --pay]"); process.exit(2); }
const PAY = args.includes("--pay");
const stop = (msg) => { console.error("\nSTOPPED: " + msg + "\nNothing was signed or paid by this run."); process.exit(1); };

function ask(question, hidden) {
  return new Promise((resolve) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: true });
    if (hidden) rl._writeToOutput = (s) => { if (s.includes(question)) process.stdout.write(question); else if (s && !s.startsWith("\x1b")) process.stdout.write("*".repeat(s.replace(/[\r\n]/g, "").length)); };
    rl.question(question, (answer) => { rl.close(); if (hidden) process.stdout.write("\n"); resolve(answer.trim()); });
  });
}

// Public RPC reads only: the payer's USDC balance and the USDC Transfer events of a settlement transaction.
function evmChain(def, network) {
  const c = createPublicClient({ chain: def, transport: http(RPC[network], { timeout: 20000 }), pollingInterval: 2000 });
  return {
    balanceOf: (a) => c.readContract({ address: USDC[network], abi: ERC20, functionName: "balanceOf", args: [a] }),
    async transferInfo(hash) {
      const r = await c.waitForTransactionReceipt({ hash, timeout: 90000 });
      const transfers = [];
      for (const l of r.logs) {
        try { const d = decodeEventLog({ abi: ERC20, data: l.data, topics: l.topics }); if (d.eventName === "Transfer") transfers.push({ token: l.address, from: d.args.from, to: d.args.to, value: d.args.value }); } catch { /* not a Transfer */ }
      }
      return { status: r.status, transfers };
    }
  };
}
async function verifyReceipt(receipt) {
  const r = await fetch(ORIGIN + "/receipts/verify", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ receipt }), signal: AbortSignal.timeout(20000) });
  return r.ok ? r.json() : { valid: false, reason: "HTTP " + r.status };
}

let budget;
try { budget = budgetFromEnv(process.env); } catch (e) { stop(e.message); }
const guard = createSpendGuard({ budgetUsd: budget });
const startedAt = new Date().toISOString().replace(/\.\d+Z$/, "Z");
console.log(`genesis402-mcp 0.4.0 staging run, ${PAY ? "PAY" : "DRY RUN"}, ${startedAt}`);
console.log(`Rail ${ORIGIN}; payer ${PAYER} (vault "Genesis402 test payer"); budget ${usdOf(guard.budgetAtomic)}; at most $0.01 per call.`);
console.log("Check before paying: the payer must be in the rail's INTERNAL_WALLETS so these count as tests, not sales (not verified by this script).");

let account = null;
if (PAY) {
  if (!process.stdin.isTTY) stop("--pay needs an interactive terminal: the vault passphrase is typed, never passed in.");
  console.log(`\nPlan: up to 4 payments of $0.01 (check-address on Base x3: _meta, payment_signature, local payer; Polygon x1 only if funded),`);
  console.log("one replay of the first payment (must not move money), one deliberately bad signature (must not move money).");
  const { openWallet } = await import(pathToFileURL(VAULT_LIB).href);
  let pass = await ask("\nType your Wallet Vault passphrase (shows as *), then Enter: ", true);
  try {
    const w = openWallet(WALLET_FILE, pass);
    const secret = String(w.secret || "");
    account = privateKeyToAccount(secret.startsWith("0x") ? secret : "0x" + secret);
    w.secret = undefined;
  } catch { pass = null; stop("the vault did not open (wrong passphrase, or the wallet file is missing)"); }
  pass = null;
  if (getAddress(account.address) !== getAddress(PAYER)) stop("the vault wallet opened to an unexpected address");
  console.log("Vault opened: the test payer matches.");
  const yes = await ask(`Type PAY to let this run sign up to ${usdOf(guard.budgetAtomic)} from ${PAYER}: `, false);
  if (yes !== "PAY") stop("not confirmed");
}

const out = await runStaging({
  origin: ORIGIN, pay: PAY, payerAddress: PAYER, guard,
  makeScheme: () => (account ? new ExactEvmScheme(account) : null),
  chain: { [BASE]: evmChain(base, BASE), [POLYGON]: evmChain(polygon, POLYGON) },
  verifyReceipt, endpoints: ENDPOINTS
});
account = null;

let commit = "";
try { commit = execFileSync("git", ["rev-parse", "--short", "HEAD"], { cwd: MCP_DIR, encoding: "utf8" }).trim(); } catch { /* not a git checkout */ }
const stamp = startedAt.replace(/:/g, "");
const file = path.join(MCP_DIR, "..", ".forge", `staging-run-${stamp}.md`);
mkdirSync(path.dirname(file), { recursive: true });
writeFileSync(file, reportMarkdown({ mode: PAY ? "pay" : "dry run", origin: ORIGIN, payerAddress: PAYER, startedAt, results: out.results, totals: out.totals, transcript: out.transcript, commit }));
const fails = out.results.filter((r) => r.status === "FAIL").length;
console.log(`\nReport: ${file}`);
console.log(fails ? `${fails} scenario(s) FAILED.` : "No scenario failed.");
process.exit(fails ? 1 : 0);
