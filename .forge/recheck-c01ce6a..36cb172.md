FORGE-CLASS: entity=UnyKorn LLC sec=HIGH claims=MARKETING custody=NONE hearth=NONE chain=READ surface=PUBLIC

# Task 30 re-review ("scrutinize the healer"): fixes c01ce6a..36cb172

- **Reviewer:** independent Claude agent, FORGE Phase 4 again (sec=HIGH). Date: 2026-10-06. Node v24.16.0.
- **Reviewed:** `c01ce6a..36cb172` on `feat/x402-mcp-payments` (ca42239 .. 36cb172, 15 commits). Detached worktree
  `C:\Users\Kevan\g402kit-recheck` at `36cb172` (the branch is checked out in the main checkout, so `git worktree add`
  of the branch name is refused; the detached worktree has identical content). The main checkout's branch was not
  switched. `node_modules` was a junction to the main checkout's `mcp/node_modules`.
- **Read:** review A, review B, `task-30-fixes-report.md`, ADR-0001 Amendment 1, ADR-0003, full `mcp/core.mjs`
  and `mcp/http.mjs` at 36cb172 plus the diff; rail source in `C:\Users\Kevan\.g402-wt\release-1006b\packages\fth-x402-site`
  (`task-server.js` 940-1235 and 1355-1420, `_ops_lanes.cjs`, `_ops_rails.cjs` 540-620 and 725-745,
  `_ops_settle_base.cjs`, `_ops_ratelimit.cjs`, `_ops_receipt_sign.cjs`); `@x402/mcp` 2.26.0 client
  (`dist/esm/index.mjs` 420-780) and `@x402/core` 2.26.0 `handlePaymentResponse`.
- **Limits kept:** no request to the live rail or the hosted MCP (not even the free manifest; not needed), no publish,
  push or commit, no production file edited, no real key, no payment. One throwaway key was generated in memory
  (viem `generatePrivateKey`) for the GENESIS402_LIVE=1 regression: never funded, never written, never logged
  (asserted), signing only toward 127.0.0.1.
- **State of everything below: LOCAL/DEMO.** All exercised against loopback fakes. Nothing here is verified against
  the served rail.

## How it was exercised

New adversarial probes, uncommitted. Copies kept outside the test glob at
`C:\Users\Kevan\genesis402-agent-kit\.forge\probes\recheck\` (copy into `mcp/test/` to run; they import
`./fake-rail.mjs` and `../core.mjs`).

| File | Tests | Result | What it drives |
|---|---|---|---|
| `recheck-recovery.test.mjs` | 27 | 24 pass, **3 fail** | 16 real-rail post-payment answers the fixture lacks (matrix asserts the CORRECT outcome, so each fail is a finding: M-1, M-2, M-3); ticket injection/origin/substitution; ticket and payload logging; reference client signature counting on 28 rail answers, default and with an always-`recovered` hook; LLM retry; named-tool recovery; recovery after re-price; local payer recovery; redelivery 200 |
| `recheck-hosted.test.mjs` | 6 | 6 pass | spawned `http.mjs`: 9 batch variants, GET/PUT/DELETE/PATCH with SSE Accept and bodies, 127.0.0.1 bind, CF-Connecting-IP rotation from loopback, IPv6 /64 rotation, hosted process logs |
| `recheck-lanes.test.mjs` | 5 | 5 pass | 12 lane mutations (payTo, asset, network, case, types, extra), forwarded-payload lane cross-checked with the REAL rail `selectLane` (`_ops_lanes.cjs:42`), quote cache after a re-price, in-flight key release on 8 paths x 60 payloads, dedupe key variance |
| `recheck-regressions.test.mjs` | 6 | 6 pass | reference client Base-only / Polygon-only / Solana-only, legacy `payment_signature` base64 and raw JSON, GENESIS402_LIVE=1 with the real `ExactEvmScheme` signer and the default $0.25 cap, free tools |

Tests named `FINDING ...` assert the current (defective) behaviour, so "pass" there means reproduced.

Regression runs:

| Command | Result |
|---|---|
| `node --test` on the 13 committed `test/*.test.mjs` files (recheck files excluded) | **126 tests, 126 pass, 0 fail** |
| `npm run test:offline` (glob, recheck files present) | 170 tests, 167 pass, 3 fail (the 3 intended matrix failures above) |
| `node --check` core, http, index, boot-test, smoke | all OK |
| `npm ci --offline --ignore-scripts` on a clean copy of `package.json` + `package-lock.json` (scratchpad) | OK, 111 packages from cache, integrity checked by npm; `npm ls @x402/core`: one copy, 2.26.0, deduped under fetch/evm/mcp |
| Lockfile | lockfileVersion 3, 112 entries, 0 missing `integrity`; `@x402/core|fetch|evm|mcp` 2.26.0 and SDK 1.30.0 in both `package.json` and `package-lock.json` (root entry and `node_modules/*` entries agree) |
| `smoke.mjs`, `http-test.mjs`, `npm test` | not run (they hit the live rail or hosted server) |

## Fake rail versus the real rail

`mcp/test/fake-rail.mjs` matches the real body shapes it carries (settlement_failed, authorization_already_used,
settlement_ticket_required, settlement_pending/unresolved with `settle_ticket` and Retry-After, settlement_in_progress,
post-settlement ledger_unavailable with `tx_hash`, tx_hash_already_consumed, already_delivered, owed 500; Base lane
without and Polygon/Solana lanes with `maxAmountRequired`). Missing, all present in `task-server.js`:

- pre-settlement 503 `ledger_unavailable` with `charged:false` and no `tx_hash` (:1018);
- delivery failed but NOT owed (proof reclaimed by another request, or a redelivery), 500 or **400** when the task
  error has `supported` (:1225, `e.supported ? 400 : 500`), body `payment.tx_hash` + `status: 'proof released ...'`;
- owed with status **400** (same line);
- 400 `tx_hash_invalid`, returned after `settleExact` succeeded (:1145);
- pre-settlement refusals: 503 `signature_check_unavailable` (:1079), `lane_unavailable` (:1022),
  `registry_unreachable` (:942), `credits_temporarily_unavailable` (:948), 429 `rate_limited` (:1417), 400
  `invalid_input`, `lane_not_offered_for_task`, `unknown_network`, `x_payment_undecodable`;
- redelivery 200 (`amount_usd: 0`, `redelivery_of`, courtesy "NOT charged again", :1039, :1178);
- ticket semantics: the fake answers 200 whatever ticket is sent; the real rail binds a settle ticket to the first
  submitter's callId (`_ops_rails.cjs:620-631`, `_ops_settle_base.cjs:439-444`) and an owed ticket to the same payment
  (`owed.matchAsync`, :1039).

All of these were added as probes (recheck-recovery matrix); results below.

## Findings

### Critical

None. No path moved a payment or a ticket off the configured origin, substituted a payment, logged a ticket or a
payload, or made the reference client sign twice inside one `callTool` on an ambiguous answer.

### Important

**I-1. The local payer (GENESIS402_LIVE=1) has no recovery path, and a retry after "may have been taken" signs and
sends a second payment from the owner's key.**
`mcp/core.mjs:342` (ticket requires a caller payment), `:390-412` (local payer always signs a fresh payment),
`:211, :222-236` (how_to_recover tells the caller to resend "the SAME payment", which a local-payer caller never holds).
- Repro: `recheck-recovery.test.mjs` "FINDING: local payer has no recovery path ...": rail `settlement_pending` ->
  result says "Your payment may already have been taken. Do not pay again." with a ticket; `genesis402_call` with that
  `settle_ticket` -> `ticket_without_payment`; a plain retry of the tool -> **2 signatures, 2 forwards**.
- Why it matters: in local mode calling the tool IS paying. An LLM that retries a failed tool (normal behaviour)
  cannot follow "do not pay again", and the ticket the rail issued for the first payment can never be redeemed over
  MCP. Capped at GENESIS402_MAX_USD per call (default $0.25), but it is the exact double-pay class the fixes target.
- Fix: after a may-have-settled answer the local payer keeps `{url, params hash} -> {payload, ticket}` (in memory,
  never logged) and, on the next call for the same endpoint and params, re-sends that payload with the ticket instead
  of signing; or refuses to auto-pay that endpoint+params for a window and says why. Local-mode `how_to_recover`
  must not ask for a payment the agent does not have. Negative test first: retry => 1 signature total.

### Minor

**M-1. A 400 that carries `payment.tx_hash` (delivery failed, proof released, not owed) is reported `paid:false`.**
`mcp/core.mjs:281` (any other 4xx -> `fail({... paid:false})`). The rail sends this at `task-server.js:1225` when the
task error has `supported` and no owed ticket was written (proof reclaimed by another request, or a redelivery). Money
moved; ADR-0003 forbids `paid:false` there. Repro: recheck-recovery matrix "delivery failed, proof released, 400"
(fails: MCP says `paid=false`). The 500 variant is correct (may have settled).
Fix: before the status switch, any non-2xx body with `tx_hash` or `payment.tx_hash` is may-have-settled (except 402
`settlement_failed`).

**M-2. 400 `tx_hash_invalid` (returned after settlement) is reported `paid:false`.** Same line, `task-server.js:1145`.
Rare (facilitator hashes are hex). Repro: matrix "tx_hash_invalid 400 after settlement". Same one-line fix as M-1
(add `tx_hash_invalid` to the may-have-settled set).

**M-3. Pre-settlement `ledger_unavailable` (`charged:false`, "Nothing was charged") is answered "Your payment may
already have been taken".** `mcp/core.mjs:252, 277` (checked before `charged === false` at :278). Recorded as a
deliberate deviation in the fixes report, but the two rail variants are distinguishable: pre-settlement has
`charged:false` and no `tx_hash` (:1018), post-settlement has `tx_hash` and no `charged` (:1141). The re-review brief
requires "never when the rail says nothing was charged". Repro: matrix "ledger_unavailable PRE-settlement" (fails).
Fix: `ledger_unavailable` with `charged === false` and no `tx_hash` -> plain `paid:false`.

**M-4. A 3xx answer to a forwarded paid request is reported `paid:false`** although the payment reached the rail.
`mcp/core.mjs:180` (`redirectRefused` sets `paid:false`, says the payment "w[as] not sent to another address"), used
after a paid send at `:366, :409, :426`. The real rail never redirects; a proxy or Cloudflare rule could. Repro:
"FINDING: a 3xx answer to a forwarded PAID request ...". Origin protection holds (sink received 0). Fix: after a paid
send, a 3xx is may-have-settled (keep refusing to follow it).

**M-5. A recovery re-send after the rail re-priced (or rotated payTo, or withdrew a lane) never reaches the rail and
is answered with a PaymentRequired that says "nothing was charged".** `mcp/core.mjs:375-381, 421-422`. Repro:
"FINDING: a recovery re-send after the rail re-priced ...": 0 forwards, `isPaymentRequired` true. The ticket the
rail issued becomes unredeemable over MCP, and the PaymentRequired invites a second payment (an auto-paying client
with a recovery hook would sign it). Fix: when a recovery ticket is present, skip the quote match (keep the
structural check, origin, timeouts) and let the rail decide; or answer a mismatch with a plain error pointing to the
HTTP recovery, never a PaymentRequired.

**M-6. Standard x402 MCP clients cannot add the ticket on a named tool.** `@x402/mcp` 2.26.0 `callToolWithPayment`
builds `_meta` itself (`index.mjs:540-542`) and named tools take no `settle_ticket` argument (`core.mjs:650` vs
`:642`); the extra argument is dropped. Repro: "FINDING: the reference client cannot add the ticket on a NAMED tool"
(ticket never reaches the rail; the `genesis402_call` route with `settle_ticket` works, 0 extra signatures).
The owed-ticket `how_to_recover` (`core.mjs:226`) does not mention the `genesis402_call` route. Fix: add `TICKET_ARG`
to every paid tool, or name the `genesis402_call` route in every `how_to_recover`.

**M-7. The 60 s quote cache forwards a payment for the old price after the rail re-priced.** `mcp/core.mjs:46,
375-376`. Repro: "FINDING (bounded): within the 60 s quote cache ...": rail 5000 -> 4000, a 5000 payment is forwarded
with no fresh probe; with the cache off it is refused. Outcome is the rail's: price up -> the stale payment is
underpaid and refused (`_ops_settle_base.cjs:324` `base_underpaid`; CDP verify), price down -> the Base relayer
accepts up to 2x the price (`_ops_settle_base.cjs:212, :326`), so the buyer can overpay by the delta. CDP behaviour on
overpayment UNVERIFIED. Prices change only on deploy, so the window is small. Fix options: drop the cache, or shorten
it and flush it on any `settlement_failed`/price change, or accept and record in ADR-0001.

**M-8. Per-IP limit key is the full address string.** `mcp/http.mjs:45-49`. Repro: "FINDING: per-IP key is the full
address ...": 8 addresses in one IPv6 /64 all served past a burst of 3; comma variants are separate buckets.
Real-world bypass for any client with an IPv6 /64 (common). The rail's own limiter has the same shape
(`_ops_ratelimit.cjs:27-31`). Fix: key IPv6 by /64 (and reject or normalise comma lists). Spoofing from outside:
see "Per-IP spoofing" below.

**M-9. `viem` is a range (`^2.40.0`, `mcp/package.json:83`) on the signing path** (`privateKeyToAccount`,
`core.mjs:17, 440`; `@x402/evm` requires `^2.48.11`, lockfile resolves 2.56.6). ANVIL Part II "exact pins on
security-critical deps". `npx` consumers get no lockfile, so viem floats. Fix: pin `viem` (and `zod`, used for every
input schema) exactly, or a successor ADR.

**M-10. Copy.**
- `core.mjs:222` (settlement_unresolved `how_to_recover`): "The rail reports ... that an operator will deliver or
  refund." It is attributed relay (ADR-0003 allows that), but it is MCP-authored copy that names a refund. The brief
  says recovery copy must not promise a refund. Suggest: "The rail reports that an operator has been alerted. Keep
  recovery.ticket as your claim." The rail's own words still reach the buyer in `recovery.rail_message`. Founder call.
- `mcp/README.md:58`: "It carries no `PaymentRequired`, so a paying client does not sign again." True within one
  `callTool`; a new `callTool` signs again (repro: "FINDING: an LLM-driven retry ..."). Suggest "does not sign again on
  its own for that call".
- Grep of every added line (core, http, both READMEs, CHANGELOG, index.d.ts; 407 lines) against
  `04-PRESENCE-PACK.md` §2.4 plus "guarantee", "safe", "refund": only the `refund` hit above and "a leading slash is
  ignored" (not the marketing word). No "guarantee", "safe", "insured", "custody", "licensed", "verified" about us,
  BitGo, Fireblocks, 7777, TROPTIONS, LEI/MIC.

### Info

- **Dedupe is best-effort.** The same authorization with one extra top-level field hashes differently and is
  forwarded concurrently (repro in recheck-lanes). Only the payer can do this; the rail's claim lock
  (`settlement_in_progress`, `_ops_rails.cjs:620-631`) is the real guard. Worth one sentence in ADR-0001.
- **Redelivery 200** (owed-ticket make-good, `amount_usd: 0`) is reported `mode: PAID, paid: true` with
  `x402/payment-response` = the EARLIER settlement (repro "INFO: a redelivery 200 ..."). A client that books every
  payment-response as a spend would count it twice. Consider `payment_status: "settled_earlier"` when
  `receipt.redelivery_of` is set.
- **ADR-0003 vs ADR-0001.** ADR-0003 forbids `paid:false` where a payment left and the rail did not say nothing
  moved; ADR-0001 Amendment 1 maps 402 `authorization_already_used` to `paid:false`. The rail's `not_ours` state means
  the authorization was spent on-chain, not credited to us (`_ops_settle_base.cjs:439, 499-501`). One of the two ADRs
  should name this case explicitly.
- **LLM retry.** With the reference client, a fresh `callTool` after a may-have-settled answer probes, gets a new
  PaymentRequired and signs a new payment (2 signatures). The server cannot prevent this; the "Do not pay again"
  message is the only guard. Consider a short-lived per-(payer, endpoint, params) note in the next PaymentRequired
  `error` text ("a payment for this call from <from> may already have settled ...").

## Answers to the re-review questions

### 1. Recovery path

| Question | Answer | Evidence |
|---|---|---|
| Ticket makes the server forward to a different origin? | **No.** | Ticket only becomes a header on the paid request to `railUrl()` (origin-asserted, `redirect: "manual"`); 8 injection/URL/whitespace/NUL/case tricks refused with `invalid_recovery_ticket`, 0 forwards, not echoed; conflicting `_meta` and argument tickets refused; ticket header present only on the paid request (never the probe or `/__validate`); redirect on the re-send reaches the sink 0 times (committed test + recheck). |
| Ticket replays a different payment? | **The server never substitutes.** It forwards exactly the caller's payload; a different payload with the same ticket is forwarded as given and the binding is the rail's (settle ticket = first submitter's callId; owed ticket matched to the same payment). Not exercised against the real rail. | recheck "ticket: the server forwards exactly the caller's payment" |
| Ticket ever logged? | **No.** | in-process capture over 6 ambiguous modes, valid/invalid/conflicting/owed tickets, `payment_signature` + ticket; spawned `http.mjs` stdout/stderr after paid, ambiguous and recovery calls. No ticket, signature or nonce marker. |
| "may already have been taken" in EVERY ambiguous case? | **Not every.** Missing on 400 + `payment.tx_hash` (M-1), 400 `tx_hash_invalid` (M-2), 3xx after a paid send (M-4). Present on all fixture modes, 500 proof-released, 400/500 owed, Cloudflare 502/524 HTML, drop, hang/timeout, 2xx without receipt, 2xx with `success:false`. | matrix |
| Never when the rail says nothing was charged? | **One exception:** pre-settlement `ledger_unavailable` (M-3, documented deviation). Correct for signature_check_unavailable, lane_unavailable, registry_unreachable, credits_temporarily_unavailable, rate_limited 429, invalid_input, lane_not_offered_for_task, unknown_network, x_payment_undecodable, settlement_failed. Quote-stage timeout says "nothing was charged" correctly. | matrix |
| Reference client signs twice on an ambiguous answer? | **No (1 signature on all 28 answers),** default config AND with an `onPaymentResponse` hook that always returns `recovered:true`. Only `settlement_failed` (rail: "no funds moved") gets a 2nd signature, and only with that hook. A NEW `callTool` by the agent does sign again (Info). The local payer does sign again (I-1). | recheck "reference @x402/mcp client ... signs exactly once" x2 |

### 2. Fan-out limits

- **Batch refusal holds** for JSON, SSE-only Accept, leading whitespace, BOM, `text/plain`, `text/event-stream`
  content-type, SSE-framed body, chunked transfer, `/mcp?x=1`: all 400, 0 rail requests. GET with
  `Accept: text/event-stream` (with or without a body) and PUT/DELETE/PATCH: 405 (or connection reset when a body is
  sent), 0 rail requests. `/mcp/` is 404.
- **Bind:** `http.mjs:112` listens on `127.0.0.1` only; connecting to the machine's non-loopback IPv4 on that port
  fails (recheck-hosted).
- **Per-IP spoofing:** a direct local caller can rotate `CF-Connecting-IP` and is never limited (12 rotated values
  past a burst of 3; without the header all local callers share the 127.0.0.1 bucket). **Actual risk: low.** Reaching
  127.0.0.1:3105 needs code execution (or an SSRF that can POST) on the rail host, and such a caller can already call
  the rail directly from loopback, which the rail exempts from its own limit (`task-server.js:73`, `RL_EXEMPT` includes
  127.0.0.1). Remote callers reach `http.mjs` only through the rail's `/mcp` pass-through (`task-server.js:1364-1366`,
  headers copied verbatim) behind the Cloudflare tunnel; whether Cloudflare overwrites a client-supplied
  `CF-Connecting-IP` and whether the origin is reachable other than through the tunnel are **UNVERIFIED** here and
  belong in the real-environment run. The practical bypass is IPv6 rotation (M-8).
- **In-flight dedupe memory:** no leak found. Keys are added and removed in one `try/finally` (`core.mjs:345-349`);
  every rail fetch has a timeout. 60 distinct payments x 8 paths (ok, hang/timeout, drop, 500, pending, redirect,
  mismatch, malformed) concurrently, then all 60 again: 0 `payment_in_progress`. `QUOTES` is bounded at 512
  (`:295`), the IP table at 50,000 (`http.mjs:39`).
- **60 s quote reuse:** see M-7. A stale-price payment IS forwarded within 60 s; the rail refuses underpayment and
  accepts overpayment up to 2x on the Base relayer path.

### 3. Lane fields

With only the 7 v2 fields presented and matched, **no client payload matched a lane with a different payTo, asset or
network**: 12 mutations refused (other payTo, payTo case, checksum-cased asset, Polygon asset on Base, Polygon network
with Base asset, network case, Solana payTo, Solana feePayer, number amount, string maxTimeoutSeconds, missing
`extra`, v1-only lane), 0 forwards. What does pass is forwarded verbatim, including conflicting top-level v1 fields
(`network`, `asset`), an `accepted.maxAmountRequired` of "1" and `extra` supersets; for every such payload the real
rail's `selectLane` returns the lane the MCP layer matched (it reads `accepted.network` first), and the rail rebuilds
`accepted` from its own table before settling (`_ops_lanes.cjs:105-116`, `_ops_rails.cjs:547-570`).
`payload.authorization.to` is not checked by MCP (structural only); the rail checks it (`_ops_settle_base.cjs:204,
321, 430`) and CDP verifies it.

### 4. Pins

Exact in `package.json` and lockfile for `@x402/core|fetch|evm` 2.26.0 and the SDK 1.30.0 (`@x402/mcp` dev 2.26.0);
`npm ci --offline` works on a clean copy; all 112 lock entries have `integrity`. Transitive ranges inside the pinned
packages (`@x402/fetch` -> `@x402/core ~2.26.0`, `@x402/evm` -> `viem ^2.48.11`) resolve to one `@x402/core` today.
Open: `viem` and `zod` ranges (M-9).

### 5. Regressions

Committed suite 126/126. Reference client pays Base-only, Polygon-only and Solana-only quotes end to end with the
real lane shapes (`maxAmountRequired` present on the wire, not in `accepts`). Legacy `payment_signature` (base64 and raw
JSON) forwards verbatim and returns PAID with settlement. GENESIS402_LIVE=1 via `localPayerFromEnv()` with the real
`ExactEvmScheme`: PAID, forwarded authorization `to` = payTo, `value` 5000, 65-byte signature; a $0.30 quote refused
with `price_above_cap` and nothing forwarded; `GENESIS402_MAX_USD=0` -> no payer; key never logged or returned. Free
tools: catalog filter works, receipt 404 mapped, no task route touched.

### 6. Copy

See M-10. No forbidden phrase from §2.4; no "guarantee" or "safe"; one MCP-authored "refund".

## Verdict

**Ready for a staging run of the hosted `/mcp` path. Not ready for publish.**

The Phase 4 fixes hold on every path I could drive. There is no Critical finding, and no Important finding on the
hosted path. Before publish to npm or the MCP Registry:
- fix I-1 (local payer double-pay and recovery), which ships in the same npm package;
- take M-1 to M-4, which are one-line mapping fixes;
- decide M-5 to M-10.

Every fix needs a RED test first, as before.

## Still required: a real-environment run (not done by any reviewer)

No reviewer has exercised a real signature and settlement. FORGE Phase 4 (sec=HIGH) requires at least one run in a
real environment before publish. That means a real signature and settlement against the live rail (or a staging rail
with real settlers), from an **internal test wallet**, with Kevan's go per run. It must cover:

1. **Base, hosted `/mcp` through Cloudflare and the rail proxy.**
   - Use the reference `@x402/mcp` client: an unpaid call gives a PaymentRequired, then a signed `_meta` payment.
   - Expect PAID, with `x402/payment-response.transaction` equal to an on-chain USDC transfer of exactly the quoted
     amount to the quoted payTo.
   - Check the receipt with `genesis402_receipt`.
   - Exercise both settlers: CDP, and the relayer fallback.
2. **Polygon-only and Solana-only payers.**
   - Real settlement of an `accepted` that lacks `maxAmountRequired` (UNVERIFIED today).
3. **Legacy `payment_signature`** on the hosted endpoint, and **GENESIS402_LIVE=1** stdio with the internal wallet
   key at the default cap, including `price_above_cap`.
4. **Recovery, end to end.**
   - Force a `settlement_pending` on a staging rail (settler timeout injection). Re-send the SAME payment over MCP with
     `_meta["genesis402/settle-ticket"]` and expect delivery with exactly one on-chain transfer.
   - Force a post-settlement task failure to get an owed ticket. Redeem it over MCP as `X-OWED-TICKET` and expect a
     redelivery with no second transfer.
   - Resend once without the ticket and expect `settlement_ticket_required` mapped to may-have-settled.
   - If I-1 is fixed by then, repeat with GENESIS402_LIVE=1.
5. **`settlement_failed`.**
   - Send a deliberately bad signature. Expect 402 `settlement_failed`, an MCP re-quote, and no on-chain movement.
6. **Concurrency.**
   - Two concurrent identical payments through one hosted process: one gets `payment_in_progress`.
   - If more than one MCP process runs (single process is UNVERIFIED), concurrent forwards across processes:
     expect the rail's 409 `settlement_in_progress` and one transfer.
7. **Limits through the real path.**
   - Confirm that `http.mjs` sees the true client IP in `CF-Connecting-IP`, and that a client-supplied value is
     overwritten by Cloudflare.
   - Confirm the rail origin is reachable only through the tunnel.
   - Confirm the deployed `RATE_LIMIT_EXEMPT_IPS` equals the MCP egress IP.
   - Burst 31 from one IP gives 429.
   - A JSON-RPC batch gives 400 -32600 with 0 rail requests.
   - A body over 256 KiB gives 413.
8. **Timeouts.**
   - A slow settle (more than 60 s, under Cloudflare's 100 s) gives may-have-settled, never `paid:false`.
9. **Logs.**
   - After the run, grep the rail and MCP journals for the signature, nonce and ticket markers used. Expect none.
10. **Verify served.**
    - `GET https://twin.unykorn.org/mcp/health` shows the new version.
    - A deploy receipt names the rollback (FORGE Phase 6).

Founder flags still open: ADR-0003 wording (Proposed; the `refund` phrase in M-10 included) and the 0.4.0 version bump.
