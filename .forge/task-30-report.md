FORGE-CLASS: entity=UnyKorn LLC sec=HIGH claims=MARKETING custody=NONE hearth=NONE chain=READ surface=PUBLIC

# Task 30 report: x402 MCP transport for genesis402-mcp

Date: 2026-10-06. Branch `feat/x402-mcp-payments` (from `main` @ `80a5178`). Contact: kevan@unykorn.org.

**State: LOCAL/DEMO.** Built and tested offline against a loopback fake rail. Not published to npm or the MCP
Registry, not pushed, not deployed to the hosted `/mcp`. The live rail was not called; no wallet, key or payment
was used. Phase 4 (two independent reviewers, `sec=HIGH`) has NOT happened.

## Spec followed

- `coinbase/x402` `specs/transports-v2/mcp.md` at `dd927a26cfefc98c24b3ec38b3a8f204dad0c60d` (main, read 2026-10-06).
- Reference code at the same commit: `typescript/packages/mcp/src/server/paymentWrapper.ts`,
  `src/utils/encoding.ts`, `src/client/x402MCPClient.ts`, `src/types/mcp.ts`.
- Reference packages in tests: `@x402/mcp` 2.26.0 (devDependency, exact pin) with `@x402/core` 2.26.0
  (`~2.26.0` runtime dependency, used for `isPaymentPayload`). The repo's `packages/mcp/package.json` at that
  commit says 2.10.0 and npm `latest` is 2.28.0; 2.26.0 was chosen to match the installed `@x402/core`.

Confirmed field names (from the spec text, not guessed): `isError: true` + `structuredContent` = PaymentRequired +
`content[0].text` = `JSON.stringify(structuredContent)`; request `_meta["x402/payment"]`; response
`_meta["x402/payment-response"]`.

Rail mapping (from `.g402-wt/release-1006b/packages/fth-x402-site`): payment read from `X-PAYMENT` or
`PAYMENT-SIGNATURE`, JSON or base64 JSON (`task-server.js:951`, `_ops_rails.cjs:392`); 402 carries
`PAYMENT-REQUIRED` (base64) and the same JSON body (`task-server.js:661-730`); pay-first lanes use scheme
`memo-transfer` (`_ops_lanes.cjs:200`); a paid 200 has no `PAYMENT-RESPONSE` header and carries
`receipt.tx_hash`/`receipt.payer` in the body (`task-server.js:1163-1207`).

## What was built (REAL in code, LOCAL/DEMO in deployment)

- `mcp/core.mjs`: payment-required signaling, `_meta` payment intake with structural and lane-match checks,
  single forward to the configured rail origin in `PAYMENT-SIGNATURE`, `x402/payment-response` on success,
  rail 402 mapped to PaymentRequired with the rail's reason, `redirect: "manual"` on every rail request,
  exact-only `accepts`, legacy switch `quoteStyle` / `GENESIS402_QUOTE_STYLE=legacy`, exported
  `PAYMENT_META_KEY` / `PAYMENT_RESPONSE_META_KEY`, extended `outputSchema`.
- `mcp/index.d.ts`, `mcp/README.md`, root `README.md`, `mcp/CHANGELOG.md` (0.4.0 "unreleased (proposed)").
- `mcp/boot-test.mjs` expects the new shape.
- Tests: `mcp/test/fake-rail.mjs`, `x402-mcp.test.mjs` (22), `boot-offline.test.mjs` (1),
  `http-offline.test.mjs` (1), `price-claims.test.mjs` (2). Script `npm run test:offline`.
- Price range (coordinator item, separate commits): "$0.001 to $0.25" -> "$0.003 to $0.75".
- ADRs: `docs/decisions/ADR-0001-x402-mcp-transport.md`, `ADR-0002-marketing-copy.md` (folder created).

## Tests

`npm run test:offline` (mcp/): **26 pass, 0 fail** (run 2026-10-06 on this branch).

| Column | Items |
|---|---|
| Running and verified (offline) | 26 offline tests; `node --check` on core/http/index/boot-test/smoke |
| Written, not run (live rail / hosted server) | `smoke.mjs` (price band updated to 0.003-0.75), `http-test.mjs`, `npm test` (it runs smoke against the live rail) |
| Documents | brief, this report, ADR-0001, ADR-0002 |

TDD order: `f2a13d9` RED (22 tests: 17 failing; 5 passing on the old code: four backward-compat guards, and the
log test, which only gains teeth once a `_meta` payment is forwarded), `abcd4c9` GREEN. The runner showed 21 at
RED because the log-capture helper then swallowed one result (see deviations); that test was run alone and failed. Price item: `92ac85d` RED (2 failing), `a75fe65` GREEN.
Two tests were mutation-checked: adding a `console.error` of the payload makes the log test fail; re-enabling
`redirect: "follow"` on `payment_signature` makes the legacy redirect test fail.
`boot-offline.test.mjs` and `http-offline.test.mjs` were added after the GREEN code (integration checks on the
two real transports), so they were not watched failing first.

## Security properties, how each was exercised

| Property | Test |
|---|---|
| S1 payload/signature never logged | "payment payloads and signatures never reach any log" (console + stdout + stderr captured over paid, malformed, rejected and redirect calls); hosted: `http-offline` checks the http.mjs process output |
| S2 never signs / holds keys server-side | `_meta` path has no signer; hosted server started with `payer: null`; reference client test uses a stub that signs nothing |
| S3 configured origin only, no redirects | "cross-origin redirect ... target receives nothing" (sink on another port gets 0 requests), same for `payment_signature`; `railUrl` asserts origin |
| S4 amount/asset/payTo exactly as quoted | "accepts carries only exact lanes, verbatim" (deepEqual against the fake rail's lanes) |
| S5 malformed / mismatched not forwarded | 5 malformed cases, re-priced `accepted`, memo-transfer `accepted`: rail sees 0 paid requests |
| S6 missing payment -> payment-required | "missing payment never forwards and never charges" |
| S7 rail 402 after payment surfaced | "a rail 402 after a forwarded payment is surfaced as an error" (isError, reason in text, no payment-response) |

## Deviations from the brief

- `test:offline` script first committed as `node --test test/` (does not work on Node 24); fixed to a glob in GREEN.
- Log-capture helper first swallowed stdout, which hid one test's result from the node:test runner; fixed to
  record-and-pass-through before GREEN was committed; all 22 results now reported.
- `how_to_pay` first said "This server never holds keys and never signs", false for a local live-mode server;
  reworded (ADR-0002).
- README family price table: lower bounds raised to the $0.003 floor by arithmetic, not read from the live
  manifest (UNVERIFIED). Upper bounds untouched; the $0.75 item's family is not known from here.

## What a client must do to pay

1. `tools/call` a paid tool with no payment. Read `result.structuredContent` (or parse `content[0].text`): an x402
   v2 `PaymentRequired` with `accepts` (exact lanes: USDC on Base `eip155:8453`, Polygon or Solana when quoted).
2. Sign one `accepts` entry with its own wallet (EIP-3009 `transferWithAuthorization` for exact EVM), producing a
   `PaymentPayload { x402Version: 2, resource, accepted: <that entry unchanged>, payload: { signature, authorization } }`.
3. Call the same tool with the same arguments and `params._meta["x402/payment"] = PaymentPayload`.
4. Read the result and `result._meta["x402/payment-response"]` (`success`, `transaction`, `network`, `payer`).
`@x402/mcp` does steps 1-4 itself (`createx402MCPClient` / `wrapMCPClientWithPayment*`). Clients that cannot set
`_meta` can pass the base64 `PAYMENT-SIGNATURE` value as `payment_signature`.

## Known limitations

- Not exercised against the real rail: real signature verification, CDP/relayer settlement, Polygon/Solana lanes,
  `settlement_pending` (503) and `already_delivered` (409) paths are mapped generically (`isError` with the rail body).
- One extra rail request per `_meta` payment (fresh quote to match against).
- `resource` loses the rail's `serviceName`/`tags`; `extensions` (Bazaar) not passed through (M3 open).
- Legacy QUOTE_ONLY consumers must set `GENESIS402_QUOTE_STYLE=legacy` after upgrading.
- `VERSION` and `package.json` still read 0.3.10.

## Version proposal

**0.4.0**: unpaid calls change from a success result to an `isError` result (breaking for structured consumers).
Not bumped, not published.

## Open questions (founder flags)

1. Publish/deploy 0.4.0 to npm, MCP Registry and the hosted `/mcp`? Needs two-reviewer Phase 4 and a deploy
   receipt; root README line 47 describes 0.4.0 behaviour and should merge only with the hosted deploy.
2. Default `GENESIS402_MAX_USD` is $0.25 while per-call prices now reach $0.75 (examiner-dossier): local live mode
   refuses those calls unless raised. Keep or change?
3. `resource.url`: keep the rail HTTP URL, or use `mcp://tool/<name>` as in the spec example (affects Bazaar M3)?
4. Should the rail send a standard `PAYMENT-RESPONSE` header so settlement is not inferred from `receipt`?
5. Verify the $0.003-$0.75 range and README family table against the live manifest before release.
