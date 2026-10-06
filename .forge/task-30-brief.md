FORGE-CLASS: entity=UnyKorn LLC sec=HIGH claims=MARKETING custody=NONE hearth=NONE chain=READ surface=PUBLIC

# Task 30 brief: x402 MCP transport for genesis402-mcp

Routing verdict: FULL FORGE (sec=HIGH, surface=PUBLIC). Two independent reviewers required before merge (Phase 4).
Contact: kevan@unykorn.org.

## What

Make the Genesis402 MCP server (`mcp/`, published as `genesis402-mcp` 0.3.10) payable by standard x402 MCP
clients, following the x402 MCP transport exactly as its primary source specifies:

- Spec: `coinbase/x402` `specs/transports-v2/mcp.md` at commit `dd927a26cfefc98c24b3ec38b3a8f204dad0c60d`
  (main, read 2026-10-06).
- Reference code at the same commit: `typescript/packages/mcp/src/server/paymentWrapper.ts`,
  `src/utils/encoding.ts`, `src/client/x402MCPClient.ts`, `src/types/mcp.ts`.
- Reference package used in tests: `@x402/mcp` 2.26.0 (npm), with `@x402/core` 2.26.0.

Spec shape (confirmed from the text, not guessed):

1. Unpaid call to a paid tool returns a tool result with `isError: true`, `structuredContent` = the
   `PaymentRequired` object (`x402Version: 2`, `error`, `resource`, `accepts`), and `content[0].text` =
   `JSON.stringify(structuredContent)`.
2. The client retries with the `PaymentPayload` in `params._meta["x402/payment"]`.
3. On success the server returns the tool result with `_meta["x402/payment-response"]` = `SettleResponse`
   (`success`, `transaction`, `network`, `payer`).
4. Payment invalid or settlement failed: `isError: true` in the same `PaymentRequired` format, with the reason
   in `error`, and none of the tool's content.

## Why

Today an unpaid call returns a *success* result (`mode: "QUOTE_ONLY"`) and payment arrives as a tool argument
`payment_signature`. Standard x402 MCP payer clients (`@x402/mcp`, CDP "discover and pay over MCP") do not
recognise that as a payment request, so they never pay. This is gap M2 in
`dev/platforms/agent-economy-2026-10/03-STANDARDS-GAPS.md` and item 9 of `00-ACTION-PLAN.md`.

## In scope

- `mcp/core.mjs`: payment-required signaling, `_meta["x402/payment"]` intake, forwarding to the rail,
  `_meta["x402/payment-response"]` on success, mapping of rail 402 to MCP payment-required.
- Rail mapping: the rail at `https://twin.unykorn.org` answers x402 v2 402s (`PAYMENT-REQUIRED` header, base64
  JSON, and the same JSON body). It reads a payment from `X-PAYMENT` or `PAYMENT-SIGNATURE` (JSON or base64 JSON)
  (`.g402-wt/release-1006b/packages/fth-x402-site/task-server.js:951`, `_ops_rails.cjs:392`). It does not send a
  `PAYMENT-RESPONSE` header; a paid 200 carries `receipt.tx_hash` / `receipt.payer` in the body
  (`task-server.js:1163-1207`). The MCP server forwards the client's payload base64-encoded in
  `PAYMENT-SIGNATURE` (x402 v2 HTTP transport header name).
- Only `scheme: "exact"` lanes are presented in `accepts`. Pay-first lanes (`scheme: "memo-transfer"`, XRPL and
  Stellar, `_ops_lanes.cjs:200`) are never presented as `exact`; over MCP they are omitted from `accepts` and
  named in a note pointing at the HTTP endpoint.
- Backward compatibility: `payment_signature` argument, local `GENESIS402_LIVE` payer, free tools, and the
  `/__validate` pre-check keep working. The 0.3.x success-shaped quote stays available behind an opt-in
  (`GENESIS402_QUOTE_STYLE=legacy` / `createServer({ quoteStyle: "legacy" })`).
- Version proposal 0.4.0 (unpaid calls change from a success result to an `isError` result). Not published.
- Separate commit (coordinator item): the per-call price range in server instructions and README changes from
  "$0.001 to $0.25" to "$0.003 to $0.75" (rail release 1006b, live 2026-10-06 05:10Z, per coordinator), with a test.

## Out of scope

- Publishing to npm or the MCP Registry, any git push, any deploy of the hosted `/mcp`.
- Bazaar `type: "mcp"` discovery extension (gap M3), MPP-over-MCP (P4), MCP protocol `2026-07-28` (M1).
- Any change to the rail.
- Real wallets, keys, payments, or calls to the live rail.

## Acceptance criteria

1. An unpaid call to any paid tool returns `isError: true`, `structuredContent` that passes `@x402/core`
   `isPaymentRequired`, and `content[0].text === JSON.stringify(structuredContent)`.
2. Every entry in `accepts` has `scheme: "exact"` and is a verbatim copy of an `exact` entry the rail quoted
   (amount, asset, payTo, network, maxTimeoutSeconds, extra unchanged). No `memo-transfer` entry appears in `accepts`.
3. A call carrying a structurally valid v2 `PaymentPayload` in `_meta["x402/payment"]` whose `accepted` matches a
   currently quoted exact lane is forwarded to the rail once, as base64 JSON in `PAYMENT-SIGNATURE`, to
   `<configured origin><endpoint path>` only.
4. On a rail 200 the result is the existing PAID shape plus `_meta["x402/payment-response"]` with
   `success: true`, `transaction`, `network`, `payer`.
5. The reference client `@x402/mcp` 2.26.0 (`createx402MCPClient`, with a stub scheme client that signs nothing)
   completes the pay-and-retry flow against a local fake rail and receives `paymentResponse`.
6. Existing modes still work: `payment_signature` forwards as before; free tools unchanged; invalid parameters are
   refused for free before any quote or forward; `quoteStyle: "legacy"` returns the 0.3.x `QUOTE_ONLY` success.
7. All tools still declare an `outputSchema`, and the payment-required `structuredContent` validates against it
   (the MCP SDK client validates `structuredContent` even on error results; `client/index.js` in SDK 1.30.0).
8. No per-call price claim of "$0.001" or "$0.25" range remains in served instructions or README (separate commit).

## Security properties (each exercised by a test)

- S1 Never log payment payloads or signatures: during paid, malformed and rejected calls, nothing written to
  console or stdout/stderr contains the signature or the encoded payload.
- S2 Never sign or hold keys server-side: the `_meta` path never signs; the hosted server runs with `payer: null`.
  The only signer remains the opt-in local stdio payer (`GENESIS402_LIVE=1`), unchanged.
- S3 Payload forwarded only to the configured rail origin: the forward URL's origin is asserted equal to the
  configured origin before sending; redirects are not followed (`redirect: "manual"`); a 3xx is surfaced as an error
  and the redirect target receives nothing (also applied to the legacy `payment_signature` path).
- S4 Amount, asset and payTo shown exactly as the rail quoted (verbatim copy, asserted field by field).
- S5 Malformed payload (not a v2 PaymentPayload, oversize, non-exact scheme, or `accepted` not matching a quoted
  lane) is answered with a payment-required error and is NOT forwarded.
- S6 Missing payment yields payment-required, never a forward and never a charge.
- S7 A rail 402 after a forwarded payment is surfaced as an error (`isError: true`, reason in `error`), never as a
  paid result, and carries no `x402/payment-response`.

## Claims touched (marketing)

- Instructions/README price range: "$0.003 to $0.75 a call" (coordinator-supplied, from live manifest; UNVERIFIED by
  this task because the live rail may not be called).
- Tool descriptions: "call once without payment to get a payment request (x402 PaymentRequired, nothing is charged)".
  No custody, insurance, licence or guarantee wording.

## Test plan

- New offline suite `mcp/test/x402-mcp.test.mjs` (node:test), local fake rail on 127.0.0.1 (random port), MCP
  client over the SDK `InMemoryTransport`. No network beyond loopback, no keys, no payments.
- RED first: tests committed failing, then implementation.
- Negative tests: missing payment, malformed payload, mismatched `accepted`, rail 402 after payment, cross-origin
  redirect, payload never in logs, memo-transfer never presented as exact.
- Conformance test with the reference client `@x402/mcp` 2.26.0.
- `boot-test.mjs` updated for the new default and run against the fake rail (`GENESIS402_ORIGIN`), not the live rail.
- `smoke.mjs` and `http-test.mjs` hit the live rail / hosted server and are NOT run in this task.
