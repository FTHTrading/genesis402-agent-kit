# Staging run: genesis402-mcp 0.4.0 against the live rail

One command runs the real-environment check that FORGE Phase 4 requires before publishing 0.4.0. It drives the
local 0.4.0 server from this tree against the live rail (`https://twin.unykorn.org`). The hosted `/mcp` still runs
0.3.10, so it is not involved. The client is the reference x402 MCP client (`@x402/mcp` 2.26.0).

## The command

From the repository root (`C:\Users\Kevan\genesis402-agent-kit`):

```
node mcp/staging/run-staging.mjs --pay
```

1. It prints the plan.
2. It asks for your **Wallet Vault passphrase**. Typing is hidden; the passphrase is not stored, printed or passed on.
3. It opens the vault wallet **"Genesis402 test payer"** `0x68ed1E5B90a6262d43335b2E8Aaa668cD0038821` and checks that
   the wallet opens to that address.
4. It asks you to type **PAY** before anything is signed.

There are no flags or environment variables for secrets.

Without `--pay` it is a **dry run**. A dry run uses only free requests (manifest, price quotes, public RPC balance
reads) and local checks. It never signs and never sends a payment.

```
node mcp/staging/run-staging.mjs
```

Run the dry run first if anything changed since the last one.

**Before `--pay`, confirm the payer counts as internal.** The test payer must be in the rail's `INTERNAL_WALLETS`;
otherwise these payments are booked as outside sales, not tests. This is UNVERIFIED: the address is not in
`unykorn-control/scripts/rail-internal-wallets.sh`, nor in the rail's built-in list. Check the deployed environment
before `--pay`, or add the address there.

## What it spends

- **At most $0.10** in total (`STAGING_MAX_USD`, default 0.10; the hard ceiling is 0.25).
- **At most $0.01** per call.
- The cap is checked before every signature, and the run never signs a quote above $0.01.

The default plan signs **3 payments of $0.01 on Base**, which is $0.03. If the test payer holds at least $0.01 USDC on
Polygon, it signs a **4th $0.01 payment on Polygon**, for $0.04 in total.

The replay and the bad-signature scenarios must not move any money; they fail if the payer's balance changes. The
$0.25 endpoint (`counterparty-report`) is only quoted, never paid. The run starts only if the payer holds at least
$0.03 USDC on Base.

The dry run at 2026-10-06T09:28:11Z read Base USDC $0.299 and Polygon USDC $0.00, so `--pay` would sign $0.03 and
skip Polygon. That run's report is `.forge/staging-run-2026-10-06T092811Z.md`.

On Base the payment is an EIP-3009 authorization that the rail's facilitator submits, so the payer needs USDC, not
ETH (as `tools/keygen/paid-run.mjs` notes). Polygon is assumed to work the same way; that is UNVERIFIED.

## Results

Each scenario prints one of these results, with the tx hash and receipt id where there is one:

| Result | Meaning |
|---|---|
| PASS | Ran against the live rail and met every check listed below. |
| FAIL | Ran and missed a check. The detail says which. The command exits 1. |
| DRY | Dry run: the wiring and the quote were checked, but nothing was signed. |
| SKIPPED | Not paid, for the reason given (for example, no funds on that lane). Quote parsing was still checked. |
| NOT RUN | Cannot run here: recovery can't be forced on the live rail, or the preflight failed. |

| # | Scenario | PASS means |
|---|---|---|
| 0 | Preflight | `check-address` is listed at no more than $0.01; the payer's Base USDC covers the plan. |
| 1 | Pay `check-address` on Base via `_meta` | All of: PAID; `_meta["x402/payment-response"]` present; the Base RPC shows exactly one USDC transfer of the quoted amount (10000 = $0.01) from the payer to the quoted payTo; the receipt verifies at `POST /receipts/verify`. |
| 2 | Replay the same signed payment | The rail answers "already delivered/redeemed" (MCP: "may already have been taken") or the stored result; the payer's balance is unchanged. |
| 3 | Deliberately bad signature (no key involved) | Refused (normally `settlement_failed`, answered with one PaymentRequired re-quote); the payer's balance is unchanged. |
| 4 | Legacy `payment_signature` | PAID, one matching transfer, the receipt verifies. |
| 5a | Local payer (`GENESIS402_LIVE=1` path: `createPayer` + `ExactEvmScheme`, default $0.25 cap) | PAID, one matching transfer, the receipt verifies. |
| 5b | Cap refusal | The $0.25 quote is refused with `price_above_cap` at the run's $0.10 cap, and nothing is signed. A $0.25 quote is not above the default $0.25 cap; that path is covered by the offline tests. |
| 6a | Polygon | The quoted lane parses as x402 v2. Paid only if the payer holds USDC on Polygon (one matching transfer on the Polygon RPC); otherwise SKIPPED. |
| 6b | Solana | The quoted lane parses. Always SKIPPED for payment: this package has no Solana signer, and the run opens only the EVM test payer. |
| 7 | Recovery (owed and settle tickets) | Always NOT RUN. Covered offline by `mcp/test/payment-recovery.test.mjs`, `recheck-recovery.test.mjs` and `local-payer-recovery.test.mjs`. |
| 8 | Batch and rate limit | Run against a local `http.mjs` on 127.0.0.1, with no paid call: a JSON-RPC batch gets 400 -32600, and one IP gets 429 after a burst of 3. |
| 9 | Logs | No signature, nonce or ticket value used in the run appears in the local server output or in the transcript. |

The run ends with the total signed and the total confirmed on-chain. It writes `.forge/staging-run-<UTC>.md`
(addresses, tx hashes and receipt ids only).

## If something goes wrong

- **Wrong passphrase:** the run stops before anything is signed.
- **The vault opens a different address:** the run stops.
- **Too little USDC on Base:** the preflight fails and no payment scenario runs.
- **A scenario FAILs after paying:** the report holds the tx hash and receipt id. Do not re-run `--pay` before you have
  read the failure, because each run spends again (up to $0.04).

## Files

- `run-staging.mjs`: the command (vault prompt, live origin, public RPC reads).
- `staging-lib.mjs`: the spend guard and scenario runner.
- Tests, run offline against the loopback fake rail with a no-key stub signer: `mcp/test/staging-guard.test.mjs` and
  `mcp/test/staging-runner.test.mjs`.
