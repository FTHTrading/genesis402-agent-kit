# ADR-0001: genesis402-mcp follows the x402 MCP transport

- **Status:** Proposed (awaiting two-reviewer FORGE Phase 4 and Kevan's go before any publish or deploy)
- **Date:** 2026-10-06
- **Deciders:** Kevan, Claude
- **Scope:** `mcp/` (npm `genesis402-mcp`, hosted `https://twin.unykorn.org/mcp`), FORGE task 30
- **Entity:** UnyKorn LLC. Contact: kevan@unykorn.org

## Context

A paid Genesis402 MCP tool called without payment returned a *success* result (`mode: "QUOTE_ONLY"`), and
payment arrived as a tool argument (`payment_signature`). Standard x402 MCP payer clients do not recognise
either, so they never pay (gap M2, `dev/platforms/agent-economy-2026-10/03-STANDARDS-GAPS.md`).

Primary source, read 2026-10-06:

- `coinbase/x402` `specs/transports-v2/mcp.md` at commit `dd927a26cfefc98c24b3ec38b3a8f204dad0c60d`.
- Reference implementation at the same commit: `typescript/packages/mcp/src/server/paymentWrapper.ts`,
  `src/utils/encoding.ts`, `src/client/x402MCPClient.ts`, `src/types/mcp.ts` (`MCP_PAYMENT_META_KEY =
  "x402/payment"`, `MCP_PAYMENT_RESPONSE_META_KEY = "x402/payment-response"`).
- Reference package exercised in tests: `@x402/mcp` 2.26.0 with `@x402/core` 2.26.0 (npm). The repo's
  `typescript/packages/mcp/package.json` at that commit reads 2.10.0; npm `latest` reads 2.28.0.

## Decision

Paid tools speak the x402 MCP transport by default:

1. Unpaid call: `isError: true`, `structuredContent` = `PaymentRequired`
   (`x402Version: 2`, `error`, `resource {url, description, mimeType}`, `accepts`), `content[0].text` =
   `JSON.stringify(structuredContent)`.
2. Payment: `params._meta["x402/payment"]` = `PaymentPayload`. Checked with `@x402/core/schemas`
   `isPaymentPayload`, `x402Version` 2, scheme `exact`, at most 16 KiB, and matched to a lane the rail quotes
   right now with the reference rule (`findMatchingRequirements`: all fields except `extra` deep-equal; quoted
   `extra` contained in `accepted.extra`). A payload that fails any check is answered with `PaymentRequired`
   and a reason (spec: "Payment Invalid") and is not forwarded.
3. Forward: once, to `<configured rail origin><endpoint path>`, as base64 JSON in `PAYMENT-SIGNATURE` (the
   x402 v2 HTTP header; the rail reads `X-PAYMENT` or `PAYMENT-SIGNATURE`, JSON or base64 JSON:
   `fth-x402-site/task-server.js:951`, `_ops_rails.cjs:392`). `redirect: "manual"`; a 3xx is an error.
4. Success: the existing `PAID` result plus `_meta["x402/payment-response"]` = `SettleResponse`. The rail
   sends no `PAYMENT-RESPONSE` header today, so it is built from the paid body's `receipt.tx_hash` and
   `receipt.payer` with the network of the matched lane; a `PAYMENT-RESPONSE` header wins if one appears.
5. Rail 402 after a forwarded payment: `isError` `PaymentRequired` with `error: "Payment rejected by the
   rail: <reason>"` and a fresh exact-only `accepts`; never a paid result, no `x402/payment-response`.

Presentation rules:

- `accepts` holds only `scheme: "exact"` entries, deep-copied from the rail's 402 unchanged (amount, asset,
  payTo, network, maxTimeoutSeconds, extra). Pay-first lanes (`scheme: "memo-transfer"`, XRPL and Stellar)
  are never presented as exact; their networks are listed in `pay_first_lanes_http_only` and they remain
  payable over HTTP only.
- `resource` is trimmed to the spec's `{url, description, mimeType}`. The rail's `serviceName` and `tags`
  are dropped because `@x402/core` 2.26.0 limits `tags` to 5 and `serviceName` to 32 characters and the rail
  can exceed both, which would make the reference client not recognise the 402. `resource.url` stays the
  rail's HTTP URL (the reference allows a custom URL; default would be `mcp://tool/<name>`).
- The rail's `extensions` (Bazaar, HTTP-shaped) are not passed through; MCP-shaped Bazaar is gap M3.
- `structuredContent` also carries `mode: "PAYMENT_REQUIRED"`, `paid: false`, `price` (Base USDC quote,
  derived from the exact Base entry) and `how_to_pay`. x402 clients ignore unknown fields (the core schema
  strips them). These keep every tool's `outputSchema` valid: the MCP SDK 1.30.0 client validates
  `structuredContent` against `outputSchema` even on `isError` results (`client/index.js`, `callTool`).

Backward compatibility: `payment_signature` still forwards (now without following redirects); local
`GENESIS402_LIVE=1` payer unchanged (a caller's `_meta` payment wins over the local payer); free tools and
the free `/__validate` pre-check unchanged; `GENESIS402_QUOTE_STYLE=legacy` or
`createServer({ quoteStyle: "legacy" })` restores the 0.3.x `QUOTE_ONLY` success result. A call carrying both
`_meta` payment and `payment_signature` is refused without forwarding.

## Justification

The transport spec and its reference package are the primary source; following them verbatim is what makes
`@x402/mcp` and CDP-style payers work without a custom adapter (ANVIL principle 1). The server stays a
non-custodial gateway: it never signs, never holds the caller's funds, and only relays the caller's signed
authorization to the rail, which verifies and settles.

## Alternatives considered

- **Keep `QUOTE_ONLY` as default, add the spec shape behind a flag** - rejected: standard clients would still
  not pay against the hosted endpoint, which is the point of the task.
- **Present every rail lane in `accepts`, including `memo-transfer`** - rejected: pay-first lanes need a
  per-challenge nonce memo and a settled transaction before the work; a standard client would either skip them
  or mis-handle them, and the task forbids presenting them as exact.
- **Use `createPaymentWrapper` from `@x402/mcp` on the server** - rejected for now: it needs an
  `x402ResourceServer` with a facilitator to verify and settle locally. Here the rail verifies and settles; the
  MCP server is a relay. `@x402/mcp` is used as a dev dependency in tests only.
- **Return the JSON-RPC error code 402 form (`createPaymentRequiredError`)** - rejected: the v2 MCP transport
  spec specifies a tool result with `isError: true`; the error form exists in the reference utils but is not
  what the spec text requires.

## Consequences

- Unpaid calls change from success to `isError` results: a breaking change for structured consumers that test
  `mode === "QUOTE_ONLY"`. Proposed version 0.4.0. The legacy switch covers them.
- One extra rail round trip per paid `_meta` call (the probe that fetches the current quote to match against).
- `boot-test.mjs` expects the new shape; CI that runs it against the live rail must run the 0.4.0 code.
- Open: MCP-shaped Bazaar listing (M3), MPP over MCP (P4), MCP protocol 2026-07-28 (M1); whether to also
  accept `_meta` payments for pay-first lanes; default `GENESIS402_MAX_USD` 0.25 versus the $0.75 per-call ceiling.

## Related

[[ADR-0002-marketing-copy]], `.forge/task-30-brief.md`, `.forge/task-30-report.md`

## Amendment 1 (2026-10-06): Phase 4 review fixes

Appended after reviews A and B (`.forge/review-A-80a5178..c01ce6a.md`, `.forge/review-B-80a5178..c01ce6a.md`).
The decisions above stand except where this section narrows them. Status stays Proposed.

**Decision items 2 and presentation, narrowed (review B I-1).** `accepts` entries carry only the x402 v2
PaymentRequirements fields `scheme, network, amount, asset, payTo, maxTimeoutSeconds, extra`, values unchanged.
The rail's Polygon and Solana lanes also carry the v1 field `maxAmountRequired` (`_ops_lanes.cjs`
`exactRequirements`, kept by `_ops_rails.cjs` `buildAccepts`, which deletes only `resource`); it is no longer shown
and no longer takes part in the match. Matching compares the same v2 fields (reference rule: all but `extra` equal,
quoted `extra` contained in `accepted.extra`).

**Decision item 5, replaced (review A I-2, M-6; review B I-2, I-3).** After a forwarded payment:

| Rail answer | MCP answer |
|---|---|
| 2xx with receipt or PAYMENT-RESPONSE `success: true` | PAID, `paid: true`, `x402/payment-response` |
| 2xx with PAYMENT-RESPONSE `success` not true | isError, `paid: "unknown"` (never paid; review A M-1) |
| 2xx with no settlement evidence | PAID_UNCONFIRMED, result returned, `paid: "unknown"` (review A M-2) |
| 402 `settlement_failed` ("no funds moved") | spec PaymentRequired re-quote from a fresh probe, reason in `error` |
| 402 `settlement_ticket_required` | may have settled (below) |
| 402 other (`authorization_already_used`, ...) | plain isError, `paid: false`, no PaymentRequired |
| 409 any; 503 `settlement_pending`/`settlement_unresolved`/`ledger_unavailable`; owed ticket in any status; other 5xx unless the rail says `charged: false`; no answer after the payment left | may have settled |

"May have settled" = isError, `structuredContent` `{ mode: "PAYMENT_UNCONFIRMED", paid: "unknown",
payment_status: "may_have_settled", message: "Your payment may already have been taken. Do not pay again.",
recovery: { ticket, ticket_header, tx_hash, prior_receipt, rail_message, resource, how_to_recover } }`, and no
PaymentRequired anywhere in the result, so an auto-paying client does not sign a second authorization.
The ticket is accepted back in `_meta["genesis402/settle-ticket"]` (or `settle_ticket` on `genesis402_call`),
format-checked (`^[0-9a-fA-F]{32}$` settle ticket, `_ops_rails.cjs:606, :615`; `^g402o_[A-Za-z0-9_-]{43}$` owed
ticket, `_ops_owed.cjs:27`), required to travel with a payment, and sent only on the paid request to the
configured origin, as `X-SETTLE-TICKET` (`task-server.js:1073`) or `X-OWED-TICKET` (`:1039`).
Rail body fields reach a plain error only from `error, reason, detail, message, lane, rail`; our fields are written
last (review A M-3).

**Limits (review A I-1).** Every rail fetch has a timeout: 20 s for a quote (probe, `/__validate`, receipt), 60 s
for a paid forward (`RAIL_TIMEOUTS`; the manifest GET keeps 8 s). A payment already in flight in this process is
not forwarded again; a concurrent duplicate gets `payment_in_progress`. The hosted server refuses JSON-RPC batches
(-32600) and limits each client IP (CF-Connecting-IP, else socket address; `MCP_RATE_LIMIT_BURST` 30,
`MCP_RATE_LIMIT_PER_MIN` 60; invalid values fall back to the defaults). It must, because the rail exempts one
configured IP from its own paid-request limit (`task-server.js:73`, `RATE_LIMIT_EXEMPT_IPS`, one entry set on the
live rail per the coordinator; the value was not read by this task), and the hosted server's rail calls leave from
that egress.

**Consequence item 2, replaced (review B minor M-3).** A `_meta` payment that matches a quote this process obtained
from the rail in the last 60 s (`quoteCacheMs`) is forwarded without a second unpaid probe. A miss, an expired
entry or a malformed payment falls back to a fresh probe. After `settlement_failed` the re-quote is always fresh.

**Output schema (review B minor M-1).** `mode` and `paid` are optional; `paid` is `boolean | "unknown"`;
`extensions` and `resource.serviceName`/`tags` are allowed, so a pure spec PaymentRequired validates.

**Origin and pins (review A M-8, I-3).** `GENESIS402_ORIGIN` must be https (http only for a loopback host).
`@x402/core`, `@x402/fetch`, `@x402/evm` 2.26.0 and `@modelcontextprotocol/sdk` 1.30.0 are exact pins.

**@x402/mcp 2.26.0 (tested) versus the source at `dd927a26` (spec reference).**

- PaymentRequired extraction: 2.26.0 `extractPaymentRequiredFromObject` returns the zod-parsed `result.data`
  (`node_modules/@x402/mcp/dist/esm/index.mjs:753-755`, read by this task), which strips unknown requirement
  fields such as `maxAmountRequired`; the source at `dd927a26` returns the original object
  (`x402MCPClient.ts:717-723`, per review B; UNVERIFIED by this task, which made no GitHub call). A server that
  presents only v2 fields, as above, is matched by both.
- Version labels: the repo's `typescript/packages/mcp/package.json` at `dd927a26` reads 2.10.0 and npm `latest` read
  2.28.0 on 2026-10-06 (task-30 report; UNVERIFIED here). Tests run 2.26.0 only.
- After a paid call returns a PaymentRequired, 2.26.0 signs a corrective payment only when an
  `onPaymentResponse` hook reports `recovered` (`index.mjs:569`; `@x402/core` `client/index.mjs:231-244`); with no
  hook it does not re-sign. The "may have settled" answers carry no PaymentRequired, so they never reach that path.

Out of scope, follow-ups: a standard `PAYMENT-RESPONSE` header on the rail's paid 200 (review B Q4, a rail task) and
the MCP-shaped Bazaar listing (review B Q3, gap M3, needs a rail change because the rail rebuilds `resource` and
`extensions`).

## Amendment 2 (2026-10-06): re-review fixes

After the re-review of the fixes (`.forge/recheck-c01ce6a..36cb172.md`). Amendment 1 stands except where this
section replaces it. Status stays Proposed. ADR-0003 governs buyer-facing wording; this amendment aligns with it.

**Post-payment table, rows replaced.**

| Rail answer | MCP answer |
|---|---|
| 402 `authorization_already_used` (rail state `not_ours`: spent on-chain, not credited) | may have settled, never `paid: false` (was: plain error, `paid: false`) |
| 402 other than `settlement_failed` and the pay-first refusals `payment_not_bound` / `payment_not_verified` | may have settled |
| any status with `tx_hash` or `payment.tx_hash` (e.g. delivery failed and proof released, 400 or 500, `task-server.js:1225`) | may have settled |
| 400 `tx_hash_invalid` (returned after settlement, `:1145`) | may have settled |
| 503 `ledger_unavailable` with `charged: false` and no `tx_hash` (pre-settlement, `:1018`) | not charged, `paid: false` (was: may have settled) |
| 3xx to a paid send (`_meta`, `payment_signature`, local payer after signing) | may have settled; the redirect is still never followed |

**Recovery re-send that no longer matches the quote (re-review M-5).** When a recovery ticket comes with a `_meta`
payment that does not match the rail's current quote, or with a malformed payment, the answer is the recovery error
(`recovery_quote_changed` / `invalid_payment_payload`, paid `"unknown"`, the ticket and the HTTP recovery route).
Never a PaymentRequired, never "nothing was charged", nothing forwarded against the new quote.

**Ticket on every paid tool (re-review M-6).** Every paid tool takes `settle_ticket` as an argument as well as
`_meta["genesis402/settle-ticket"]`. `@x402/mcp` 2.26.0 builds `_meta` itself (`callToolWithPayment`), so the
argument is how a standard client sends the ticket on a named tool.

**Quote reuse removed (re-review M-7; replaces Amendment 1 "Consequence item 2").** Every `_meta` payment is matched
against a fresh unpaid probe; `quoteCacheMs` is gone. Why: within the reuse window a payment for an old price was
forwarded after the rail re-priced, and the rail's Base relayer accepts up to 2x the price (`_ops_settle_base.cjs:212,
:326`), so after a price cut a stale quote could overcharge the buyer. The extra unpaid request is the price of never
forwarding against a stale quote. The original consequence of ADR-0001 ("one extra rail round trip per paid `_meta`
call") applies again.

**Local payer recovery (re-review I-1).** With `GENESIS402_LIVE=1` calling the tool is paying. After any "may have
settled" answer to a payment it signed, the server keeps that exact payment and the rail's ticket in memory (never
logged), per payer, keyed by the rail endpoint and the normalized arguments, with the payTo and amount it paid, for
`LOCAL_RECOVERY_WINDOW_MS` (30 minutes). A retry of the same call in that window re-sends the kept payment (with the
ticket) and never signs; if the rail's payTo or amount changed it refuses to sign for that call. The entry is dropped
when the re-send settles, on `settlement_failed` (no money moved), or when the window ends. The result carries
`reused_payment: true` and a `reuse_note`. Deviation from the fix brief, recorded: the brief keyed the entry by
"tool + normalized args + payTo/amount"; here payTo/amount are checked against the entry instead of being part of the
key, so a re-price can never open a second signature for the same call within the window. The "tool" is the rail
endpoint, so `genesis402_call` and the dedicated tool share one entry.

**Per-IP limit key (re-review M-8).** IPv4: the full address. IPv6: the /64. IPv4-mapped IPv6: its IPv4. Only the
first entry of a comma list in `CF-Connecting-IP` counts; a value that is not an IP falls back to the socket address.

**Pins (re-review M-9).** Every runtime dependency is an exact pin: `@x402/core|fetch|evm` 2.26.0, SDK 1.30.0,
`viem` 2.56.6, `zod` 3.25.76. `npm ci --offline --ignore-scripts` succeeds on a clean copy of the manifests.

**Dedupe is best-effort (re-review Info).** The in-process single-flight key is a hash of the whole payload, so the same
authorization with one extra top-level field is a different key; only the payer can produce that, and the rail's claim
lock (`settlement_in_progress`, `_ops_rails.cjs:620-631`) is the real guard.

**Known limitations kept, documented by tests.** A hosted caller's own wallet can sign again on a fresh `callTool`
after a may-have-settled answer (the message is the only guard; the hosted server holds no key). A redelivery 200
(`receipt.redelivery_of`, `amount_usd: 0`) is reported PAID with the earlier settlement in `x402/payment-response`.
A caller already running on the rail host can rotate `CF-Connecting-IP` on the loopback listener.
