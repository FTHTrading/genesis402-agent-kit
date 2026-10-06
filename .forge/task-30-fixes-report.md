FORGE-CLASS: entity=UnyKorn LLC sec=HIGH claims=MARKETING custody=NONE hearth=NONE chain=READ surface=PUBLIC

# Task 30 fixes report: Phase 4 findings (reviews A and B) on the x402 MCP transport

Date: 2026-10-06. Branch `feat/x402-mcp-payments`, from `c01ce6a` to `23092f3` (+ this report). Contact:
kevan@unykorn.org.

**State: LOCAL/DEMO.** Every fix is built and tested offline against a loopback fake rail whose answers are copied
in shape from the rail source (release-1006b). Not published, not pushed, not deployed. No paid call, no real key,
no payment. The only network call was free GETs of `https://twin.unykorn.org/.well-known/x402` (manifest for the
README rows). The fixes have NOT been re-reviewed (a FORGE Phase 4 pass on `c01ce6a..HEAD` is still due), and none
was exercised against the served rail.

## Tests

| Column | Items |
|---|---|
| Running and verified (offline) | `npm run test:offline`: **126 tests, 126 pass, 0 fail** (Node 24.16.0, run 2026-10-06 after `23092f3`). `node --check` on core, http, index, boot-test, smoke, scripts. |
| RED evidence | At `cb94760` the same glob ran 126 tests: 62 pass, 64 fail. The 62 passing were the original suite plus reviewer A's probes that already held (`security-regressions`), and tests of behaviour that did not change. |
| Written, not run | `smoke.mjs`, `http-test.mjs`, `npm test` (they hit the live rail or hosted server). |
| Documents | this report, ADR-0001 Amendment 1, ADR-0003, README and CHANGELOG edits |

TDD order: tests committed failing first (`cb94760`, tightened in `e168b19`), then fixes in separate commits.
Three later test-only commits corrected test defects found while going GREEN, each before the matching fix:
`20770db` (the stub scheme lacked `findDefaultAsset`, so `@x402/core` spend controls rejected it before signing),
`9e22be6` (the default-limit tests ignored the 1/s refill during the loop), `7584e39` (the catalog-down test counted
the expected manifest retry). One RED test passed before the fix for the wrong reason (it never forwarded);
`e168b19` made it prove the forward.

Scratch files: reviewer A's four files moved from `mcp/test/` and reviewer B's two probe files copied from the
detached worktree into `.forge/probes/` (`ca42239`), outside the test glob, as evidence. Their behaviour is
re-asserted in the committed suites below.

## Finding -> commit -> test

| Finding | Fix commit | Test (file: test name, abbreviated) |
|---|---|---|
| A I-1 batch fan-out | `2604009` | hosted-limits: "a JSON-RPC batch is refused with -32600", "a batch of 50 calls carrying the same payment forwards it zero times" |
| A I-1 per-IP limit (configurable, default) | `2604009` | hosted-limits: "per-client-IP limit ... 429 with Retry-After", "a rate-limited request never reaches the rail", "default per-IP limit is a burst of 30", "an invalid limit configuration never disables the limit" |
| A I-1 timeouts 20 s / 60 s | `853a589` | payment-recovery: "rail fetch timeouts: 20 s for quotes, 60 s for paid forwards", "a paid forward that times out is 'may have settled'", "a quote (unpaid probe) that times out is a plain error" |
| A I-1 single forward per payment | `853a589` | payment-recovery: "concurrent calls carrying the SAME _meta payment are forwarded once", "... SAME payment_signature are forwarded once", "a sequential re-send ... is forwarded again" |
| A I-2 / B I-2 buyer may have paid | `853a589` | payment-recovery: "rail '<mode>' after a forwarded payment: paid unknown ..." x8 (pending, unresolved, ledger_unavailable, already_delivered, in_progress, tx_hash_already_consumed, owed, settlement_ticket_required), "rail unreachable after the payment was sent", "the reference client does not sign a second payment ...", "legacy payment_signature: a buyer-may-have-paid answer is mapped the same way", "local payer: a signed retry that gets no answer ..." |
| A I-2 / B I-2 recovery ticket out and back | `853a589` | payment-recovery: "settlement_pending: the rail's settle ticket is surfaced", "owed (500): the owed ticket ...", "already_delivered: ... prior receipt", "a settle ticket in _meta ... forwarded as X-SETTLE-TICKET", "an owed ticket is forwarded as X-OWED-TICKET; genesis402_call ... settle_ticket", "a settle ticket goes only to the configured rail origin", "a malformed recovery ticket (...) is refused" x5, "a recovery ticket without the payment ... is refused" |
| A I-2 remove "may be re-sent unchanged" | `853a589` | payment-recovery: "core.mjs no longer promises ...", and the assertion in every may-have-settled test |
| A I-3 / B minor exact pins | `94a9441` | origin-and-pins: "payment-path dependencies are exact pins", "@modelcontextprotocol/sdk resolves to 1.30.x and only one copy of @x402/core" |
| B I-1 Polygon/Solana lanes | `fbb50ee` | lanes-and-schema: "clients see only scheme, network, amount, ...", "reference client pays a Polygon-only quote", "... Solana-only quote", "a client that re-serialises accepted through PaymentRequirementsV2Schema ...", "an echo that still carries ... maxAmountRequired ...", "normalising never loosens the match"; x402-mcp: "accepts carries only exact lanes ... v2 fields only" |
| B I-3 402 after payment | `853a589` (fixture in `cb94760`) | payment-recovery: "settlement_failed (no funds moved): spec PaymentRequired re-quote", "authorization_already_used: plain error, no PaymentRequired"; x402-mcp: "a rail 402 settlement_failed ... PaymentRequired re-quote"; lanes-and-schema: "settlement_failed after a cached-quote forward re-quotes from a fresh probe" |
| B I-4 README price rows | `34c13bc` | readme-prices: "every README family row's count and price range equal the manifest's", "the rows sum to the per-call total", "'Due diligence and risk' reaches $0.75 ...", "every backticked example exists ...", "the README names the manifest generation timestamp and the credit packs" |
| B M-2 credit packs in genesis402_call | `34c13bc` | readme-prices: "genesis402_call says $5 and $25 prepaid credit packs are also sold" |
| A M-1 PAYMENT-RESPONSE success:false | `853a589` | payment-recovery: "a 200 whose PAYMENT-RESPONSE says success:false is not reported as paid" |
| A M-2 2xx without receipt | `853a589` | payment-recovery: "a 2xx without a receipt or settlement header is paid 'unknown'" |
| A M-3 rail body overrides paid | `853a589` | payment-recovery: "a rail body claiming paid:true never overrides our paid field (409 and 400)" |
| A M-4 payment_signature echo | `853a589` | payment-recovery: "a payment_signature with CR/LF is refused before sending and never echoed back" |
| A M-5 BigInt | `fbb50ee` | lanes-and-schema: "a rail exact lane whose amount is not an integer string still yields a PaymentRequired" |
| A M-6 | covered by B I-3 | as B I-3 |
| A M-7 catalog down | `ad8ee33` | catalog-down: "catalog down: endpoint tricks are refused ...", "... a plain endpoint name (and a nested path) still works" |
| A M-8 https origin | `ad8ee33` | origin-and-pins: "GENESIS402_ORIGIN=<http/ftp> is refused at startup" x4, "... is accepted" x4 |
| A M-9 413 | `2604009` | hosted-limits: "a body over 256 KiB gets an HTTP 413 answer" |
| B minor: mode/paid optional | `853a589` | lanes-and-schema: "a pure spec PaymentRequired (no mode or paid, with extensions) validates against every paid tool's outputSchema" (SDK's own AJV validator) |
| B minor: extra unpaid request | `853a589` | lanes-and-schema: "a _meta payment matching a quote this server issued moments ago is forwarded without a second unpaid probe", "with the quote cache off ...", "a payment that does not match the cached quote ..." |
| B minor: ADR-0001 2.26.0 vs dd927a26 | `23092f3` | document (ADR-0001 Amendment 1) |
| B minor: VERSION 0.4.0 | not changed | proposed diff below |
| Q2 price_above_cap wording | `853a589` | payment-recovery: "local payer: price_above_cap names GENESIS402_MAX_USD and says examiner-dossier needs 0.75" |
| Reviewer A probes that held | `cb94760` | security-regressions (redirects x5 codes x2 paths, probe redirect, local-payer redirect, endpoint tricks, no retry, re-pricing, leaks, odd-lane fidelity) |

## What was built (REAL in code, LOCAL/DEMO in deployment)

- `mcp/core.mjs`: v2-only `accepts` and match; post-payment mapping table (ADR-0001 Amendment 1); recovery tickets
  (`_meta["genesis402/settle-ticket"]`, `settle_ticket` on `genesis402_call`) forwarded only to the configured origin
  as `X-SETTLE-TICKET` / `X-OWED-TICKET`; in-process single-flight; `RAIL_TIMEOUTS` (20 s quote, 60 s paid);
  local-payer send tracking; 60 s quote cache; https-only origin; catalog-down endpoint check; schema changes;
  `createPayer`, `SETTLE_TICKET_META_KEY`, `RAIL_TIMEOUTS` exports (`index.d.ts`).
- `mcp/http.mjs`: batch refusal, per-IP token bucket, 413.
- `mcp/package.json` / `package-lock.json`: exact pins (lockfile updated with `npm install --package-lock-only
  --offline`, resolved versions unchanged).
- Root `README.md` family table; `mcp/scripts/manifest-families.mjs`, `mcp/scripts/readme-price-rows.mjs`,
  `mcp/test/fixtures/manifest-prices.json` (manifest generated 2026-10-06T06:03:27Z, 369 services).
- Fake rail rebuilt to the real rail's shapes (`mcp/test/fake-rail.mjs`).

## Notes required by the fix brief

- The live rail exempts one IP from its paid-request rate limit: `RATE_LIMIT_EXEMPT_IPS` is set with one entry
  (per the coordinator; the deployed value was not read by this task). The exemption is coded at
  `task-server.js:73`. The hosted MCP's calls to the rail leave from that egress, so the hosted MCP enforces its
  own per-IP limit (`2604009`).
- Timeout values: 20,000 ms for quotes (unpaid probe, `/__validate`, receipt lookup), 60,000 ms for paid forwards
  (`_meta`, `payment_signature`, local payer). The manifest GET keeps its existing 8,000 ms.
- Rate-limit defaults: burst 30, 60 per minute per client IP (same as the rail's own `RL_PAY` defaults,
  `task-server.js:71`). Configurable with `MCP_RATE_LIMIT_BURST` and `MCP_RATE_LIMIT_PER_MIN`.
- `@modelcontextprotocol/sdk` resolves to 1.30.0 in `package-lock.json` (asserted by test).

## Deviations from the fix brief

- `paid: "unknown"` plus `payment_status: "may_have_settled"` are both used (the brief allowed either; the schema
  has both).
- Beyond the listed statuses, any 409, any answer carrying an owed ticket (also a 400), and any other 5xx are
  treated as "may have settled", unless the rail body says `charged: false` or names a known pre-settlement refusal
  (`signature_check_unavailable`, `lane_unavailable`, `registry_unreachable`, `credits_temporarily_unavailable`,
  `rate_limited`). `ledger_unavailable` is always "may have settled" as instructed, even when the rail adds
  `charged: false` (it uses the same code before settlement, `task-server.js:1018`); the message says "may".
- A 2xx whose PAYMENT-RESPONSE says `success: false` (M-1) is answered as "may have settled" rather than as a
  plain "not paid", because a 2xx with a failed settlement header contradicts itself.
- A concurrent duplicate payment gets an error (`payment_in_progress`), not the in-flight result, so a party that
  only holds the payload cannot obtain someone else's paid result through the MCP layer.
- A connection refused before the paid request left is also reported as "may have settled" (it cannot be told
  apart reliably from a drop after sending); the message says "may".
- The settlement_failed re-quote for the local payer (`GENESIS402_LIVE=1`) is a plain error, not a PaymentRequired:
  that server pays for itself.
- ADR-0001 was amended in place by an appended section (as the brief asked) instead of a successor ADR; the new
  copy strings got a successor ADR (ADR-0003), as ADR-0002 requires.
- The README family table gained a twelfth row, "Other" (`/genesis-sim`, `/wallet-ops`, $0.25), so the rows sum to
  the 367 per-call endpoints. Old row counts summed to 346 against a "360" heading.

## Still open / not fixed

- Not re-reviewed: the fixes need a FORGE Phase 4 pass (two reviewers, `sec=HIGH`) before publish or deploy.
- Not exercised against the served rail: real signature verification, CDP/relayer settlement, the rail's
  ticket redemption, Polygon/Solana settlement with an echo that lacks `maxAmountRequired` (UNVERIFIED), and the
  deployed `RATE_LIMIT_EXEMPT_IPS` value.
- Single-flight and the quote cache are per process. The hosted service runs one process today (UNVERIFIED);
  with more than one, the rail's own claim lock (`settlement_in_progress`) remains the cross-process guard.
- The rate-limit key trusts `CF-Connecting-IP`; that is safe only while `http.mjs` listens on 127.0.0.1 behind the
  rail's proxy and Cloudflare (as today).
- Follow-ups out of scope: (1) the rail sending a standard `PAYMENT-RESPONSE` header on paid 200s (review B Q4, a
  rail task with its own receipt); (2) the MCP-shaped Bazaar listing (review B Q3, gap M3; needs a rail change
  because the rail rebuilds `resource` and `extensions`).
- Founder flag carried from review B I-2: the buyer-facing recovery wording is now in ADR-0003 (Proposed), set by
  Kevan's fix brief; it still needs his explicit OK before publish.

## Proposed release diff (NOT applied)

```diff
--- a/mcp/core.mjs
-export const VERSION = "0.3.10";
+export const VERSION = "0.4.0";
--- a/mcp/package.json
-  "version": "0.3.10",
+  "version": "0.4.0",
--- a/mcp/package-lock.json   (root "version" and packages[""].version)
-  "version": "0.3.10",
+  "version": "0.4.0",
--- a/mcp/server.json   (top-level "version" and packages[0].version)
-  "version": "0.3.10",
+  "version": "0.4.0",
--- a/mcp/CHANGELOG.md
-## 0.4.0 - unreleased (proposed, not published)
+## 0.4.0 - <release date>
```

Refresh the README rows and the manifest snapshot first: `node mcp/scripts/readme-price-rows.mjs --write`, then
`npm run test:offline`.
