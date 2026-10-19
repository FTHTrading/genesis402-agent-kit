# Changelog

All notable changes to `genesis402-mcp`. Dates are UTC. Releases are built and signed on GitHub Actions (SLSA provenance) and published to npm and the MCP Registry by `.github/workflows/release-mcp.yml`.

## 0.4.0 - unreleased (built 2026-10-19, not published)
- Prepaid credit payment path: `GENESIS402_CREDIT_TOKEN` (with `GENESIS402_LIVE=1`), or `createServer({ creditToken, creditMaxUsd })`, pays each call from a prepaid Genesis402 credit. The quote is still read first; the token goes to the rail as `X-Genesis402-Credit` and nowhere else (never logged, never in a result). Results say `paid_with: "credit"` and the balance the rail reported. A rejected token, an exhausted balance or an unavailable credit store returns the x402 `PaymentRequired` quote with a `credit` block (`status`, `top_up` links read from the rail's catalog, `balance_url`); nothing is debited and a configured key is not used instead. No answer after the credit call left: `paid: "unknown"`, `credit_call_unconfirmed`, no `PaymentRequired`.
- Free first call: an answer the rail records as a `sample` (free first call per wallet) is labelled `mode: "SAMPLE"`, `paid: false`, `sample: true`, `charged_usd: 0`, with no settlement and no `_meta["x402/payment-response"]`. It is never reported as a payment or a sale. A tool says "first call free" only when the rail's discovery document flags the endpoint (`free_first_call`).
- New tool `genesis402_verdict` for `POST /v1/verdict` (request `{subject:{type,value,chain}}`; `anchor` is never offered or sent). Registered whether or not the manifest lists the endpoint; a rail 404 answers `not_available_yet`. Description uses ADR-0022 wording only and carries no price. `genesis402_call` with endpoint `verdict` resolves to `/v1/verdict` too.
- A paid answer whose settlement hash sits in `receipt.payment.tx_hash` (the verdict response shape) is read as settled; a rail 404 on any paid endpoint is `not_available_yet` (nothing charged).
- `server.json` declares `GENESIS402_CREDIT_TOKEN` (secret). Offline tests: credit path, free sample, verdict tool, claims gate over `mcp/`.
- Paid tools follow the x402 MCP transport (`coinbase/x402` `specs/transports-v2/mcp.md`, commit `dd927a26`). An unpaid call returns `isError: true` with the x402 `PaymentRequired` in `structuredContent` and the same JSON in `content[0].text`. A retry with the `PaymentPayload` in `_meta["x402/payment"]` is forwarded once to the rail in `PAYMENT-SIGNATURE`, and the result carries `_meta["x402/payment-response"]`. Tested with the reference client `@x402/mcp` 2.26.0.
- `accepts` lists only x402 `exact` lanes, copied as the rail quoted them; pay-first lanes (XRPL, Stellar) are named in `pay_first_lanes_http_only` and stay HTTP-only.
- A payment is forwarded only to the configured rail origin, only when it matches a lane currently quoted, and never across a redirect (also for `payment_signature`).
- `payment_signature` and local live mode keep working. `GENESIS402_QUOTE_STYLE=legacy` (or `createServer({ quoteStyle: "legacy" })`) keeps the 0.3.x `QUOTE_ONLY` success result.
- Offline test suite (`npm run test:offline`) against a local fake rail.
- Phase 4 review fixes (reviews A and B, 2026-10-06):
  - When a payment was sent and the rail cannot confirm the outcome (503 settlement_pending/unresolved/ledger_unavailable, 409 already_delivered/settlement_in_progress/tx_hash_already_consumed, 402 settlement_ticket_required, an owed ticket, or no answer), the result says `paid: "unknown"` and "Your payment may already have been taken. Do not pay again.", presents no `PaymentRequired`, and carries `structuredContent.recovery` with the rail's ticket. The ticket comes back in `_meta["genesis402/settle-ticket"]` (or `settle_ticket` on `genesis402_call`) and is forwarded only to the rail as `X-SETTLE-TICKET` / `X-OWED-TICKET`.
  - 402 `settlement_failed` (no funds moved) answers with a fresh `PaymentRequired`; other post-payment 402s are plain errors.
  - `accepts` shows only the x402 v2 requirement fields; the reference client now pays Polygon-only and Solana-only quotes.
  - One forward per payment at a time; rail timeouts 20 s (quote) and 60 s (paid).
  - Hosted: JSON-RPC batches refused, per-IP limit (`MCP_RATE_LIMIT_BURST` 30, `MCP_RATE_LIMIT_PER_MIN` 60), HTTP 413 for bodies over 256 KiB.
  - `GENESIS402_ORIGIN` must be https (http only for loopback). Exact pins on `@x402/*` 2.26.0 and `@modelcontextprotocol/sdk` 1.30.0.
  - New exports: `SETTLE_TICKET_META_KEY`, `RAIL_TIMEOUTS`, `createPayer`, `LOCAL_RECOVERY_WINDOW_MS`.
- Re-review fixes (2026-10-06):
  - Local payer (`GENESIS402_LIVE=1`): after "may already have been taken", a retry of the same call within 30 minutes re-sends the payment it signed (with the ticket) and never signs a second one; the result says it re-used the payment.
  - Answers carrying a settlement tx hash, `tx_hash_invalid`, `authorization_already_used`, and a 3xx after a paid send are "may already have been taken"; pre-settlement `ledger_unavailable` (`charged: false`) is reported as not charged.
  - A recovery re-send that no longer matches the quote gets the recovery error, never a `PaymentRequired`.
  - Every paid tool takes `settle_ticket`. No quote reuse: every paid call is matched against a fresh quote.
  - Hosted per-IP limit keys IPv6 by /64. Exact pins for `viem` 2.56.6 and `zod` 3.25.76.
  - Copy: no "refund"; unresolved settlements say an operator will follow up at kevan@unykorn.org.

## 0.3.10 - 2026-10-06
- Server instructions, the `genesis402_call` description and the listing descriptions say "360+" endpoints instead of a fixed 360 (the live catalog lists 367).

## 0.3.9 - 2026-10-02
- New dedicated tool `genesis402_market_snapshot` (price/market-snapshot, $0.004): USD price with 24-hour and 7-day change for the twelve major coins, or up to 25 named coins, in one call. Accepts CoinGecko ids or major-coin tickers. Coins with no live price are marked unavailable.
- README no longer states a fixed endpoint count; the catalog is the source.

## 0.3.8 - 2026-09-30
- Three dedicated compliance tools: `genesis402_counterparty_report` (report/counterparty, $0.25: company + registered parents + UN/OFAC/EU/UK screening, verdict, signed receipt, branded PDF link, public verify page), `genesis402_sanctions_name_screen` (screen/name, $0.02) and `genesis402_company_lookup` (screen/entity, GLEIF + SEC EDGAR, $0.01). 21 tools total.
- Server instructions and listing descriptions lead with counterparty checks.

## 0.3.7 - 2026-09-30 (not published separately; ships in 0.3.8)
- Spend cap enforced twice for a local payer: against the quote before paying, and by the x402 client's `spendControls` when it signs, so a price that changes between quote and payment is refused.
- A zero, negative or non-numeric `GENESIS402_MAX_USD` now keeps the server quote-only instead of silently disabling the cap.
- A payment the client refuses to sign returns a clean `payment_not_made` tool error.

## 0.3.6 - 2026-09-30
- Four dedicated tools for the research and AI text endpoints: `genesis402_summarize` (text-summarize), `genesis402_answer_from_text` (text-qa), `genesis402_translate` (text-translate), `genesis402_paper_search` (openalex-search). 18 tools total.
- Sharper `genesis402_catalog` and `genesis402_receipt` descriptions: when to use, what they do not do, exact return shape.
- Smoke test: prepaid credit packs (`/credits/5`, `/credits/25`) are excluded from the per-call price band check, which had turned CI red once they went live on the rail.

## 0.3.5 - 2026-09-29
- Type declarations (`index.d.ts`) for `createServer`, `localPayerFromEnv`, `loadCatalog`, `catalogSize`, `VERSION`.
- `exports` map: `import { createServer } from "genesis402-mcp"` resolves to the library (`core.mjs`); the CLI entry is unchanged (`npx genesis402-mcp`).
- Package metadata: homepage, bugs, `sideEffects`; this changelog ships in the tarball. README carries the banner and badges on npm.

## 0.3.4 - 2026-09-28
- Every tool declares an `outputSchema` and returns `structuredContent` alongside text.

## 0.3.3 - 2026-09-28
- Tool descriptions are built from the rail's live `/.well-known/x402` manifest at startup, so prices never go stale in the client.
- Server `instructions` in the handshake; environment defaults documented.

## 0.3.2 - 2026-09-26
- Every tool and parameter described; UnyKorn title and icons in `server.json`. First release on the MCP Registry and Glama.

## 0.3.1 - 2026-09-25
- README rewrite with ADR-approved wording; MIT LICENSE; Dockerfile; `glama.json`.

## 0.3.0 - 2026-09-24
- Hosted streamable-HTTP endpoint (keyless) at `https://twin.unykorn.org/mcp`; real endpoint paths from the manifest; batch-3 named tools.

## 0.1.0 - 2026-09-17
- Initial MCP server: 8 tools, quote-only default, spend cap; Node and Python quickstart payers for Base USDC.
