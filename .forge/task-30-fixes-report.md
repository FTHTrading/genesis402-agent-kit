FORGE-CLASS: entity=UnyKorn LLC sec=HIGH claims=MARKETING custody=NONE hearth=NONE chain=READ surface=PUBLIC

# Task 30 fixes report: Phase 4 findings (reviews A and B) on the x402 MCP transport

Date: 2026-10-06. Branch `feat/x402-mcp-payments`, from `c01ce6a` to `23092f3` (+ this report); re-review fixes
`78c4500..20ebcab` appended in the section "Re-review fixes" at the end. Contact:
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
| B minor: extra unpaid request (SUPERSEDED: reuse removed in `c61348b`, re-review M-7) | `853a589` | lanes-and-schema: "a _meta payment matching a quote this server issued moments ago is forwarded without a second unpaid probe", "with the quote cache off ...", "a payment that does not match the cached quote ..." |
| B minor: ADR-0001 2.26.0 vs dd927a26 | `23092f3` | document (ADR-0001 Amendment 1) |
| B minor: VERSION 0.4.0 | not changed | proposed diff below |
| Q2 price_above_cap wording | `853a589` | payment-recovery: "local payer: price_above_cap names GENESIS402_MAX_USD and says examiner-dossier needs 0.75" |
| Reviewer A probes that held | `cb94760` | security-regressions (redirects x5 codes x2 paths, probe redirect, local-payer redirect, endpoint tricks, no retry, re-pricing, leaks, odd-lane fidelity) |

## What was built (REAL in code, LOCAL/DEMO in deployment)

- `mcp/core.mjs`: v2-only `accepts` and match; post-payment mapping table (ADR-0001 Amendment 1); recovery tickets
  (`_meta["genesis402/settle-ticket"]`, `settle_ticket` on `genesis402_call`) forwarded only to the configured origin
  as `X-SETTLE-TICKET` / `X-OWED-TICKET`; in-process single-flight; `RAIL_TIMEOUTS` (20 s quote, 60 s paid);
  local-payer send tracking; 60 s quote cache (removed later, `c61348b`); https-only origin; catalog-down endpoint check; schema changes;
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
  `rate_limited`). (SUPERSEDED by re-review M-3, `6cb8967`: pre-settlement `ledger_unavailable` with `charged: false` and no
  `tx_hash` is now "not charged".) `ledger_unavailable` is always "may have settled" as instructed, even when the rail adds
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
- Single-flight is per process (the quote cache was removed in `c61348b`). The hosted service runs one process today (UNVERIFIED);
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

## Re-review fixes (`.forge/recheck-c01ce6a..36cb172.md`)

**State: LOCAL/DEMO**, as above. Not re-reviewed again, not exercised against the served rail, no publish, push, deploy
or live call (no network call at all in this round), no Co-Authored-By. Tests were run one file at a time (low memory).

| Column | Items |
|---|---|
| Running and verified (offline) | 16 test files, run one at a time: **188 tests, 188 pass, 0 fail** (Node 24.16.0, after `20ebcab`). `node --check` on core, http, index, boot-test, smoke. `npm ci --offline --ignore-scripts` on a clean copy of `package.json` + `package-lock.json`: OK, one copy each of `@x402/core` 2.26.0, `viem` 2.56.6, `zod` 3.25.76. |
| RED evidence | At `aa2ee0c`: 188 tests, 159 pass, 29 fail (file by file). |
| Written, not run | `smoke.mjs`, `http-test.mjs`, `npm test` (live rail / hosted server). |
| Documents | ADR-0001 Amendment 2, ADR-0003 Amendment 1, README, CHANGELOG, this section |

Commits, in order: `78c4500` (re-review record and probes, outside the test glob), `aa2ee0c` (RED), `c61348b` (M-7),
`6cb8967` (M-1..M-4, ADR info, M-10), `5fb91b5` (M-5, M-6), `a8801be` (I-1), `e3cbd2b` (M-8), `c0e0812` (M-9),
`bcc67f5` (test fix), `20ebcab` (docs).

Test defect, stated: the RED pin test in `aa2ee0c` had lost its regex backslashes (`/^d+.d+.d+$/`, written through a
template string), so it could never pass. It was found only after `c0e0812` was committed and is fixed in `bcc67f5`.
The corrected test fails on the ranged `viem`/`zod` of `aa2ee0c` and passes on `c0e0812`.

### Finding -> commit -> test

| Finding | Fix commit | Test (file: test name, abbreviated) |
|---|---|---|
| I-1 local payer pays twice | `a8801be` | local-payer-recovery: "two calls = one signature ...", "while the earlier attempt is unresolved, every retry re-sends it (3 calls, 1 signature)", "an owed ticket is kept ...", "a timeout after sending is kept too", "the agent may pass the ticket via genesis402_call", "once ... resolved as paid, the next call ... signs normally", "a definite settlement_failed ... resolves the attempt", "different arguments are a different call", "if the rail re-priced, the server refuses to sign again", "after 30 minutes ... expires", "the kept payment and ticket never reach any log" |
| M-1 `payment.tx_hash` with 400 | `6cb8967` | recheck-recovery: "real-rail answer ...: delivery failed, proof released, 400 (e.supported)" (and the 500 and owed-400 variants) |
| M-2 `tx_hash_invalid` | `6cb8967` | recheck-recovery: "real-rail answer ...: tx_hash_invalid 400 after settlement" |
| M-3 pre-settlement `ledger_unavailable` | `6cb8967` | recheck-recovery: "real-rail answer ...: ledger_unavailable PRE-settlement ... -> plain refusal" (and POST-settlement -> may) |
| M-4 3xx after a paid send | `6cb8967` | recheck-recovery: "a 3xx answer to a forwarded PAID request is 'may already have been taken'", "a 3xx on the legacy payment_signature forward ..." |
| M-5 recovery re-send after a re-price | `5fb91b5` | recheck-recovery: "a recovery re-send after the rail re-priced gets the recovery error ...", "a malformed payment sent with a recovery ticket ..." |
| M-6 ticket on every paid tool | `5fb91b5` | recheck-recovery: "the reference client can recover on a NAMED tool ...", "every paid tool declares the settle_ticket argument" |
| M-7 quote reuse removed | `c61348b` | recheck-lanes: "no quote reuse: right after the rail re-priced, a payment for the OLD price is refused ..."; lanes-and-schema: "every _meta payment is matched against a fresh quote ...", "after a re-price ...", "settlement_failed re-quotes from a fresh probe ..." |
| M-8 /64 key | `e3cbd2b` | recheck-hosted: "per-IP key: every address in one IPv6 /64 shares one bucket", "per-IP key: IPv4 is the full address; whitespace and comma-list variants ..." |
| M-9 exact pins viem/zod | `c0e0812` (test fixed in `bcc67f5`) | origin-and-pins: "every runtime dependency is an exact pin equal to the lockfile's resolved version" |
| M-10 copy: no refund, operator contact, README line | `6cb8967` | recheck-recovery: "our recovery copy never mentions a refund ...", "README says only that a client that sends the recovery ticket does not sign again" |
| Info: ADR disagreement (`authorization_already_used`) | `6cb8967` (code), `20ebcab` (ADR) | payment-recovery: "authorization_already_used: 'may already have been taken' ..."; recheck-recovery matrix row |
| Info: dedupe best-effort | `20ebcab` (ADR sentence) | recheck-lanes: "KNOWN LIMITATION: dedupe is best-effort ..." |
| Reviewer probes that held | `aa2ee0c` | recheck-hosted (batch variants, methods, 127.0.0.1 bind, logs), recheck-lanes (lane mutations, selectLane cross-check, key release), recheck-recovery (ticket tricks, no substitution, logs, reference client signs once x2), recheck-regressions (all) |

### Deviations from the re-review brief

- I-1 keying: the brief said "keyed by tool + normalized args + payTo/amount". The entry is keyed by rail endpoint +
  normalized args, and the payTo/amount it paid are CHECKED on every retry: a changed quote makes the server refuse to
  sign for that call until the window ends, instead of opening a new key that would allow a second signature. The
  rail endpoint stands in for "tool", so `genesis402_call` and the dedicated tool share one entry.
- I-1 scope: entries are per payer object (one per process in practice), in memory only; they do not survive a
  restart of the local server.
- M-5: the brief's "return the recovery error" is applied to a mismatch AND to a malformed payment sent with a
  ticket.
- M-6: `_meta["genesis402/settle-ticket"]` already worked on every tool; the fix adds the `settle_ticket` argument to
  every paid tool, because `@x402/mcp` overwrites `_meta` and the argument is the only route a standard client has.
- M-8: comma lists are reduced to their first entry and non-IP values fall back to the socket address (the brief only
  named /64 and full IPv4).
- Post-payment 402s other than `settlement_failed` and the pay-first refusals are "may have settled" (ADR-0003 reading:
  a payment left and the rail did not say nothing moved).
- The reviewer's "FINDING" tests for behaviour that this task did not change are committed as "KNOWN LIMITATION" tests
  (hosted caller re-signing on a fresh callTool, loopback CF-Connecting-IP rotation, best-effort dedupe, redelivery 200
  reporting the earlier settlement).

### Still open after the re-review fixes

- A real-environment run (re-review "Still required", items 1-10) has not been done by anyone; publish stays blocked.
- A redelivery 200 is still reported PAID with the earlier settlement in `x402/payment-response` (re-review Info; a
  client that books every payment-response as a spend would count it twice). Not in the fix brief.
- Hosted: a caller's own wallet can sign again on a fresh `callTool` after a may-have-settled answer; only the message
  guards it.
- Founder flags: ADR-0003 (with Amendment 1) still needs Kevan's explicit OK; the 0.4.0 bump is still only proposed.
- Follow-ups unchanged: rail `PAYMENT-RESPONSE` header (Q4), MCP-shaped Bazaar listing (Q3).
- Proposed release diff above is unchanged (also add `LOCAL_RECOVERY_WINDOW_MS` to the 0.4.0 notes, done in CHANGELOG).
