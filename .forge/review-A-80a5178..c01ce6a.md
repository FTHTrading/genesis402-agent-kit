FORGE-CLASS: entity=UnyKorn LLC sec=HIGH claims=MARKETING custody=NONE hearth=NONE chain=READ surface=PUBLIC

# Review A: task 30, x402 MCP transport (genesis402-mcp)

- **Reviewer:** A (independent Claude agent, FORGE Phase 4, sec=HIGH, two-reviewer rule). Focus: payment security.
- **Commits reviewed:** `80a5178..c01ce6a` on `feat/x402-mcp-payments` (f2a13d9, abcd4c9, 92ac85d, a75fe65, c01ce6a).
- **Files read:** `.forge/task-30-brief.md`, `.forge/task-30-report.md`, `docs/decisions/ADR-0001-x402-mcp-transport.md`,
  `mcp/core.mjs`, `mcp/http.mjs`, `mcp/index.mjs`, `mcp/package.json`, `mcp/test/*`; rail source for mapping
  (`~/.g402-wt/release-1006b/packages/fth-x402-site/task-server.js`, `_ops_rails.cjs`, `_ops_ratelimit.cjs`);
  `node_modules/@x402/fetch` 2.26.0 and `@x402/mcp` 2.26.0 dist.
- **Date:** 2026-10-06. Node v24.16.0. Installed: `@x402/core` 2.26.0, `@x402/fetch` 2.26.0, `@x402/evm` 2.26.0,
  `@x402/mcp` 2.26.0, `@modelcontextprotocol/sdk` 1.30.0.
- **Environment:** loopback fake rails only. No live rail, no hosted MCP, no keys, no payments, no commits, no push.
  No production file was edited.

## How the failure paths were exercised

Scratch tests, uncommitted, in `mcp/test/` (they assert the CURRENT behaviour, so a test named `FINDING` passing
means the finding reproduces):

| File | Tests | What it drives |
|---|---|---|
| `review-a-helpers.mjs` | helper | configurable loopback rail (per-test `onPaid` / `onProbe` / manifest status), cross-origin sink, payload builder, log capture |
| `review-a-forward.test.mjs` | 31 | McpServer over `InMemoryTransport`: redirects, origin/path tricks, concurrency, re-pricing, leaks, PaymentRequired fidelity, rail error mapping, local payer via real `@x402/fetch` wrapper with a stub scheme |
| `review-a-nocatalog.test.mjs` | 1 | manifest down at boot (`CATALOG_OK=false`): endpoint-name tricks on `genesis402_call` |
| `review-a-hosted.test.mjs` | 5 | spawned `http.mjs` (streamable HTTP): oversize `_meta`, oversize body, JSON-RPC batch fan-out, log check |

Runs: `node --test test/review-a-forward.test.mjs` 31/31; `review-a-nocatalog` 1/1; `review-a-hosted` 5/5;
`npm run test:offline` (author's 26 + mine 37) **63 pass, 0 fail**.

## Checklist results

| Question | Result | Evidence |
|---|---|---|
| Payload forwarded outside the configured origin? | **No path found.** | 301/302/303/307/308 on the `_meta` forward, the legacy `payment_signature` forward, and the unpaid probe: sink received 0 requests, result `rail_redirect_refused`. Local payer path: `@x402/fetch` 2.26.0 builds `new Request(input, init)` and clones it, so `redirect: "manual"` survives the signed retry; 307 on that retry, sink 0. `genesis402_call` endpoint = absolute URL, `//host`, `/\host`, `../../host`, `@host`, `?`, `#`, `%2F%2F`: with catalog loaded all are `unknown_endpoint`; with catalog down all stay on the rail origin (path only, see M-7). `railUrl` origin assert (core.mjs:155) holds. |
| Forwarded twice? | **Yes, at the MCP layer** (no single-use guard). Server never retries on its own. | 5 concurrent `_meta` calls with one payload: 5 forwards, overlapping. One hosted POST with a 50-item JSON-RPC batch: 50 forwards of the same authorization (I-1). Rail 500: exactly 1 forward. Double charge is left to the rail: claim lock `settlement_in_progress` 409 (task-server.js:1086) and ledger replay `tx_hash_already_consumed` 409 (task-server.js:1150), read, not exercised. |
| Re-priced or memo-transfer slips through? | **No.** | 9 variants refused with 0 forwards: amount 4999, amount as number, other payTo, upper-cased asset, other network, other maxTimeoutSeconds, `extra` missing a quoted key, scheme `upto`, scheme `memo-transfer`. Noted, by design: `accepted.extra` superset is forwarded (reference `findMatchingRequirements` rule); inner `authorization.value` lower than `accepted.amount` is forwarded (core.mjs:123 says structural only). The rail settles at its own price (`priceAtomicOf`, _ops_rails.cjs:489-495, 618); the settler's value check was not exercised here. |
| Payload/signature/nonce in logs, errors, structuredContent, `_meta`? | **Not on the `_meta` path.** One legacy-path echo (M-4). | Invalid version, mismatched lane, rail 402, rail 500 and paid paths: signature and nonce markers absent from every result (content, structuredContent, `_meta`) and from captured console/stdout/stderr. Hosted `http.mjs` process output clean after all hosted tests. |
| PaymentRequired exactly as the rail quoted? | **Yes.** | `accepts` deep-equals the rail's exact lanes incl. a Solana lane with `feePayer`, a float and nested arrays in `extra`; memo-transfer omitted; `content[0].text` parses to the same; `price` = `{atomic:"5000", usd:0.005, payTo, network:"eip155:8453"}`. `resource` is trimmed (ADR-0001 records it). |
| Rail error / rail 402 reported as success with payment-response? | **No** for 400/402/409/500/503 (isError, no `x402/payment-response`). Two 2xx edge cases (M-1, M-2). | see FINDING tests |
| Legacy `payment_signature` safe? | Mostly. Redirects refused (all five codes), never combined with `_meta` (author's test). No structural or lane check (by design, rail decides). Header-invalid value echoed (M-4); error-body spread (M-3). | |
| Hosted `_meta` size / DoS limits? | 16 KiB payload cap works over HTTP (20 KiB `_meta` refused, 0 forwards). 256 KiB body cap holds (connection cut, 0 rail requests, M-9). **No batch limit, no per-client rate limit, no rail fetch timeout** (I-1). | |
| Dependency pins | **Not exact** on the payment path (I-3). | package.json:79-84 |

## Findings

### Critical

None found. No path moved a payload off the configured origin, forwarded a re-priced or pay-first payload,
turned a rail error or rail 402 into a paid result with `x402/payment-response`, or logged a payload or signature.

### Important

**I-1. Hosted server: one HTTP request fans out to unbounded rail traffic, including N forwards of the same payment.
No batch limit, no per-client rate limit, no timeout on rail fetches.**
`mcp/http.mjs:24-48` (no limiter, batches passed to the SDK, which accepts arrays: SDK
`webStandardStreamableHttp.js:499`); `mcp/core.mjs:81, 171, 179, 221` (no `AbortSignal`/timeout on `preValidate`, the
legacy forward, the probe or the `_meta` forward).
- Repro (`review-a-hosted.test.mjs`): one POST of a 50-item batch, all with the same `_meta["x402/payment"]` →
  HTTP 200, **150 rail requests, 50 forwards of the same signed authorization**. One unpaid batch of 1,560
  `tools/call` in a ~250 KiB POST → **3,120 rail requests**.
- Why it matters on this rail: task-server.js:1410-1412 says requests carrying a payment "make outside calls before
  payment is proven, so they are rate-limited per client" and that "the rail's own egress IP (the hosted MCP relays
  many users' paid calls through the public URL) and loopback are exempt" (`RATE_LIMIT_EXEMPT_IPS`, task-server.js:73;
  deployed value UNVERIFIED). If the MCP egress is exempt, `/mcp` is a bypass of the rail's audit-I3 paid-request
  limit, multiplied by batching. Double settlement is still prevented by the rail's claim lock and replay ledger
  (read, not exercised).
- Partly pre-existing (unpaid amplification and legacy `payment_signature` forwarding existed at 80a5178), but this
  task makes `_meta` forwarding the advertised path for every standard x402 client, so it belongs to this review.
- Fix: in `http.mjs` refuse JSON-RPC batches (or allow at most one `tools/call` per POST), add a per-IP token bucket
  (keyed on `cf-connecting-ip` as the rail does), add `AbortSignal.timeout(...)` to every rail fetch in `core.mjs`,
  and add an in-process single-flight keyed on sha256 of the payload so concurrent identical payloads are forwarded
  once (the second gets the first's answer or a "payment already in flight" error). Each with a negative test.

**I-2. Paid-but-not-delivered recovery cannot be done over MCP, and the server's own wording suggests an unsafe retry.**
`mcp/core.mjs:221-222, 229-235`.
- The rail's recovery paths need a header on the re-send: `X-SETTLE-TICKET` after `503 settlement_pending`
  (task-server.js:1096, "Your payment may already be on-chain ... Re-send ... with the header X-SETTLE-TICKET"), and
  `X-OWED-TICKET` after a paid-but-failed delivery (task-server.js:1228). `forwardMetaPayment` can only send
  `PAYMENT-SIGNATURE`.
- Repro (`FINDING: 503 settlement_pending ...`): first call gets 503 with `settle_ticket`; re-sending the same
  `_meta` payment reaches the rail with no `x-settle-ticket`; the rail answers 402 `settlement_ticket_required`
  (task-server.js:1108), which the server maps to `payment_rejected`. An agent that reads "rejected" may sign a new
  payment and pay twice for one result while the first payment may have moved.
- `rail_unreachable` (core.mjs:222) tells the caller "The same payment may be re-sent unchanged." A fetch can fail
  after the rail received and settled the request; then the unchanged re-send lands in exactly the ticket-required
  path above. The statement is not sourced.
- Fix: accept a recovery ticket from the caller (e.g. `_meta["genesis402/settle-ticket"]`, `_meta["genesis402/owed-ticket"]`,
  each validated against `^[0-9a-f]{32}$` / the owed-ticket format) and forward it as the matching header to the same
  origin; map 503 `settlement_pending`/`settlement_unresolved` and the 500 owed body to an explicit isError that says
  "do not sign a new payment" and carries `resource.url` plus the ticket; reword `rail_unreachable` to say the payment
  may have been received and how to recover. ADR-0001 should record the mapping.

**I-3. Payment-path dependencies are ranges, not exact pins; no ADR overrides ANVIL.**
`mcp/package.json:79-84`: `"@x402/core": "~2.26.0"` (used for `isPaymentPayload`, the structural gate before any
forward, core.mjs:18, 129), `"@x402/fetch": "^2.26.0"` and `"@x402/evm": "^2.26.0"` (the local signer path),
`"@modelcontextprotocol/sdk": "^1.20.0"` while ADR-0001 relies on SDK 1.30.0 behaviour.
- ANVIL Part II: "Exact pins on security-critical deps"; Principle 7: "no floating dependency". No ADR names the
  override.
- This is a published npm package started with `npx`: consumers do not get `package-lock.json`, so ranges resolve at
  install time. The task report says npm `latest` for `@x402/*` is 2.28.0 (UNVERIFIED by me, no registry call made);
  `^2.26.0` on `@x402/fetch` would then pull 2.28.x. `@x402/fetch` 2.26.0 depends on `@x402/core ~2.26.0` (verified
  in node_modules); if 2.28.x follows the same pattern (UNVERIFIED) it brings `@x402/core ~2.28`, i.e. two core copies
  with possibly different schemas in one process. The ADR already notes that
  core 2.26.0 schema limits (`tags` <= 5, `serviceName` <= 32) change client behaviour, so a schema change is a real
  behavioural risk.
- Fix: `"@x402/core": "2.26.0"`, `"@x402/fetch": "2.26.0"`, `"@x402/evm": "2.26.0"`, SDK pinned to the version the
  tests ran (1.30.0) or a successor ADR justifying ranges. `@x402/mcp` devDependency is already exact.

### Minor

**M-1. A 200 with `PAYMENT-RESPONSE` `success:false` is a PAID success.** core.mjs:146 returns any decoded header with a
`success` key; core.mjs:225-227 then returns `mode:"PAID", paid:true` with `_meta["x402/payment-response"].success === false`.
Repro: `FINDING: a 200 carrying PAYMENT-RESPONSE success:false ...`. The rail sends no such header today (report), so
latent. Fix: treat `success !== true` as a failure result.

**M-2. Any 2xx without a receipt is reported `paid:true`.** core.mjs:225-227. Repro: rail 200 `{ok:true}` → PAID,
`paid:true`, `settlement:null`, no `_meta`. `paid` is documented as "true only when a payment was settled"
(core.mjs:265). Fix: `paid:true` only with a settlement (receipt or header); otherwise isError "delivered without
settlement evidence" or `paid:false` with the body.

**M-3. Rail error bodies can override `paid:false`.** `fail({ status, paid: false, ...body })` at core.mjs:176, 206 and
235 lets the body win. Repro: rail 409 `{paid:true, mode:"PAID"}` → isError result whose text says `paid:true`.
Fix: spread the body first, then `status` and `paid:false`.

**M-4. Legacy `payment_signature` containing CR/LF is echoed back in the tool error.** core.mjs:171 calls `fetch`
without try/catch; undici throws `Headers.append: "<value>" is an invalid header value.` and the SDK returns that
message as the tool error. Repro: `FINDING: legacy payment_signature with a CR/LF ...` (secret marker found in the
result; not found in logs; rail never reached). Echo goes to the same caller only. Pre-existing (80a5178 core.mjs:89).
Fix: try/catch with a fixed message, and a charset check on `payment_signature` (base64 or JSON characters only).

**M-5. A rail exact lane whose amount is not an integer string crashes `baseQuote`.** core.mjs:76 `BigInt("0.005")`
throws; the caller gets an unstructured SDK error instead of PaymentRequired. Repro: `FINDING: rail exact lane with a
non-integer amount ...`. Rail-controlled input; robustness only. Fix: guard with `/^\d+$/` and return `price: null`.

**M-6. A rail 402 without `accepts` after a forwarded payment is not in PaymentRequired shape.** core.mjs:233 returns
`{error:"payment_rejected", ...}` with no `structuredContent`. The spec's "Payment Invalid" case uses PaymentRequired
format. The rail's post-payment 402s (`settlement_failed`, `authorization_already_used`, `settlement_ticket_required`,
task-server.js:1108) carry no `accepts`, so this is the common case. Fix: re-probe for a fresh quote and answer in
PaymentRequired format, or record the deviation in ADR-0001.

**M-7. With the manifest unavailable, `genesis402_call` accepts any endpoint string.** core.mjs:421-422. Repro
(`review-a-nocatalog.test.mjs`): `x?@host` → rail path `/x?@host`; `../../../host` → `/host`; `%2F%2Fhost`; `//host`
→ `//host`, each probed and the matching payment forwarded on the rail origin. Origin never escapes (verified), so no
exfiltration; it only reaches arbitrary paths and query strings on the rail. Fix: require `^[a-z0-9][a-z0-9-]{1,63}$`
(or the catalog's name format) before building the URL.

**M-8. `GENESIS402_ORIGIN` accepts plain `http://` for non-loopback hosts.** core.mjs:21, 24. A misconfigured operator
would send payment headers in cleartext. Fix: require `https:` unless the host is loopback.

**M-9. Oversize body: the socket is destroyed before the 413 is written.** http.mjs:18. The client sees
`UND_ERR_SOCKET`, not 413; nothing is processed and the rail gets 0 requests (repro in `review-a-hosted`).
Pre-existing, cosmetic.

## Brief security properties, as re-exercised

| Property | Verdict |
|---|---|
| S1 never log payloads/signatures | Holds on all paths I drove (stdio-in-memory and hosted). M-4 is a result echo, not a log. |
| S2 never sign server-side | Holds: `http.mjs:40` `payer: null`; `_meta` path has no signer. |
| S3 configured origin only, no redirects | Holds (5 redirect codes x 3 paths + local payer + 16 endpoint tricks). |
| S4 amount/asset/payTo as quoted | Holds (deep-equal incl. odd lanes). |
| S5 malformed/mismatched not forwarded | Holds (9 re-price variants + author's 7). |
| S6 missing payment never forwards | Holds. |
| S7 rail 402 surfaced as error | Holds; M-6 on its shape. |
| (not in brief) single forward per payment | **Does not hold at the MCP layer** (I-1); the rail is the only guard. |

## Reviewer limits (self-flagged, per FORGE Phase 4)

FORGE requires that for `sec=HIGH` at least one reviewer runs the failure path in a real environment. **I could not**:
my hard limits forbade the live rail, the hosted MCP, keys and payments. Everything above ran against loopback fake
rails. Not exercised by me: real EIP-3009 signature verification, CDP/relayer settlement, the rail's claim lock and
replay ledger under the concurrent forwards in I-1, the settler's `authorization.value` check, the deployed
`RATE_LIMIT_EXEMPT_IPS` value, and Polygon/Solana lanes. I do not approve on trust for those; Reviewer B or a staging
run against a non-production rail with a test wallet must cover them before release.

## Verdict

**merge-with-fixes.**

Merge to the feature line is acceptable; **publish to npm/MCP Registry and deploy to the hosted `/mcp` should wait**
for I-1 (at minimum: refuse batches, rail fetch timeouts, per-IP limit), I-2 (ticket pass-through or explicit
"do not re-sign" mapping, and the `rail_unreachable` wording), and I-3 (exact pins or an ADR). M-1 and M-3 are
one-line fixes worth taking in the same pass. Each fix needs a negative test first (RED), per ANVIL Part III.
