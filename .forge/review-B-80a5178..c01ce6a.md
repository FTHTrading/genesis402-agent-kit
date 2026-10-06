FORGE-CLASS: entity=UnyKorn LLC sec=HIGH claims=MARKETING custody=NONE hearth=NONE chain=READ surface=PUBLIC

# Task 30 review B (FORGE Phase 4): spec conformance and compatibility

- Reviewer: B (independent, separate context). Date: 2026-10-06.
- Reviewed: `80a5178..c01ce6a` on `feat/x402-mcp-payments` (f2a13d9, abcd4c9, 92ac85d, a75fe65, c01ce6a), in a detached
  worktree `C:\Users\Kevan\g402kit-reviewB` at `c01ce6a`. The main checkout's branch was not switched.
- Primary sources: `coinbase/x402` @ `dd927a26cfefc98c24b3ec38b3a8f204dad0c60d`, read from GitHub raw:
  `specs/transports-v2/mcp.md`, `specs/extensions/bazaar.md`, `typescript/packages/mcp/src/{server/paymentWrapper.ts,
  utils/encoding.ts, client/x402MCPClient.ts, types/mcp.ts}`. Installed packages: `@x402/mcp` 2.26.0, `@x402/core`
  2.26.0, `@modelcontextprotocol/sdk` 1.30.0. Live rail code: `C:\Users\Kevan\.g402-wt\release-1006b\packages\fth-x402-site`.
- Live data: one free GET of `https://twin.unykorn.org/.well-known/x402` (200, 440,665 bytes, `generated_at`
  2026-10-06T05:40:14.668Z, 369 services). No paid call, no unpaid POST to the live rail, no real key, no payment,
  no commit, no push, no publish, no edit to any production file.

## Verdict

**MERGE-WITH-FIXES. Block publish and hosted deploy until I-1 to I-4 are fixed.** No Critical finding.

The transport follows the spec on the paths the spec defines. Field names, `isError`, `structuredContent`,
`content[0].text`, both `_meta` keys and the PaymentRequired shape all match. The reference client completes
pay-and-retry in-process. All five 0.3.x behaviours still work. S1 to S7 held in every run, including against
rail-shaped answers that the shipped fixture does not produce.

There are four Important problems:
- Two lanes the README advertises cannot be paid by the reference client against the real rail.
- Answers where the buyer may already have paid are labelled `paid: false`.
- The test fixture's post-payment 402 does not match the real rail.
- Two README price rows are wrong.

Reviewer limits, stated per FORGE Phase 4: I could not exercise real signature verification, CDP or relayer
settlement, or the live rail's post-payment answers. Those were out of bounds for this review. I exercised them only
against a fake rail built from the rail's source, so they remain **UNVERIFIED against the served rail**.

## How I ran it

```
git worktree add --detach ../g402kit-reviewB c01ce6a
# node_modules junction -> main checkout's mcp/node_modules (same lockfile, @x402/mcp 2.26.0)
cd ../g402kit-reviewB/mcp && npm run test:offline          # 26 pass, 0 fail (Node 24.16.0)
node --test reviewB-probe/real-shape.test.mjs              # my probes, 8 pass, 1 fail (P2 = finding I-1)
node reviewB-probe/debug-p2.mjs                            # isolates I-1
```

My probe files are untracked and live only in my worktree, not in the branch:
`C:\Users\Kevan\g402kit-reviewB\mcp\reviewB-probe\{real-shape.test.mjs,debug-p2.mjs}`. They use a fake rail whose
answers are copied in shape from the rail source:
- `sendChallenge` / `resourceDoc` (`task-server.js:454-469, 661-730`);
- `buildAccepts` (`_ops_rails.cjs:294-321`);
- `exactRequirements` (`_ops_lanes.cjs:89-100`);
- the post-payment 402, 409, 503 and 500 bodies (`task-server.js:1000-1235`);
- `paidBody` (`_ops_receipt_sign.cjs:94-99`).

The LIVE-mode probe uses an ephemeral key generated in memory. It holds no funds, is never written or logged, and
signs only toward 127.0.0.1.

## Findings

### Critical

None.

### Important

**I-1. The reference client cannot pay the real rail's Polygon or Solana lanes. The `accepted` match fails.**

- **Where:** `mcp/core.mjs:94-96` (`exactAccepts` copies entries verbatim) and `mcp/core.mjs:138-141` (`matchAccepted`).
- **What the real rail sends:** its Polygon and Solana `exact` entries carry the v1 field `maxAmountRequired`
  (`_ops_lanes.cjs:95`). `buildAccepts` deletes only `resource` (`_ops_rails.cjs:315`).
- **What the client does:** `@x402/mcp` 2.26.0 parses the PaymentRequired through the zod schema and keeps
  `result.data` (`node_modules/@x402/mcp/dist/esm/index.mjs:753-755`). That strips `maxAmountRequired`, so the
  client echoes an `accepted` without it.
- **Result:** `matchAccepted` deep-compares every non-`extra` field and refuses the payment with "No matching payment
  requirements". It fails closed: nothing is forwarded and nothing is charged. But a Polygon-only or Solana-only
  payer can never pay over MCP, although `mcp/README.md` advertises "Polygon or Solana when quoted".
- **Base is unaffected:** the Base entry has no `maxAmountRequired`, so Base payers work.
- **Why the tests miss it:** the fixture's exact lanes have no extra keys (`mcp/test/fake-rail.mjs:17-22`).
- **Version note:** the source at `dd927a26` returns `obj` instead (`x402MCPClient.ts:717-723`), so its behaviour
  differs from 2.26.0. The same failure hits any client that re-serialises requirements through a schema, such as a
  typed SDK in another language.

Reproduction:
- `reviewB-probe/real-shape.test.mjs` P2: the reference client with a stub registered on `eip155:137` gets back
  isError "No matching payment requirements found…".
- `debug-p2.mjs`: the reference client sends `accepted` without `maxAmountRequired`, while a verbatim echo of the
  same entry is forwarded and PAID.
- P3 shows the same refusal for a schema-normalising client.

Fix:
1. Normalise each presented `exact` entry to the PaymentRequirementsV2 fields (`scheme, network, amount, asset,
   payTo, maxTimeoutSeconds, extra`). This is exactly what any spec client will see anyway.
2. Match on the normalised form.
3. Keep S4: amount, asset, payTo, network and extra stay byte-for-byte as quoted.
4. Add a fixture lane with `maxAmountRequired`, and a Polygon-only reference-client test.

**I-2. When the buyer may have paid, the result says `paid: false`, and MCP has no way to recover.**

- **Where:** `mcp/core.mjs:235`. The legacy path has the same shape at `mcp/core.mjs:176`, which predates this task.
- **What the rail can answer after it receives a payment** (none of these is a 402):
  - 503 `settlement_pending` or `settlement_unresolved`, with a `settle_ticket` (`task-server.js:1093-1099`);
  - 409 `settlement_in_progress` (`:1084-1088`) and 409 `already_delivered` (`:1194-1195`);
  - 503 `ledger_unavailable` after payment (`:1141`);
  - 500 with an `owed_ticket` (`:1226-1229`).
- **What the MCP server does:** it answers each of these with `fail({ status, paid: false, ...body })`. The body
  itself says the money "may already be on-chain", "was received" or is "owed". So the result asserts `paid: false`
  where payment is unknown or did happen. This falls under HEARTH rule 5 and ANVIL Part III (Money).
- **Recovery is HTTP-only:** the rail's instructions need the `X-SETTLE-TICKET` or `X-OWED-TICKET` header plus the
  same `X-PAYMENT`. The MCP path cannot send either header.
- **What the reference client sees:** `paymentMade: true` with no `paymentResponse` (P4).
- **Related problems:**
  - `rail_unreachable` (`core.mjs:222`) says "The same payment may be re-sent unchanged". If the connection drops
    after the rail began settling, the re-send gets 409 `settlement_in_progress` or 402 `settlement_ticket_required`,
    and the ticket is lost.
  - The forward `fetch` (`core.mjs:221`) has no timeout.

Reproduction: `real-shape.test.mjs` P4 for `pending`, `already_delivered` and `owed`. The printed bodies carry
`"paid":false` next to `settle_ticket`, the `tx_hash` of an already-delivered payment, or `owed_ticket`.

Fix:
1. For any non-2xx answer to a forwarded payment other than a plain 402, drop `paid: false` and add
   `payment_state: "unknown"`, or `"settled"` when the rail returns a `tx_hash`.
2. Keep the rail's ticket in the result.
3. Either accept the ticket on a retry (`_meta["genesis402/settle-ticket"]`, forwarded as `X-SETTLE-TICKET` only to
   the configured origin) or state the HTTP recovery exactly: base64 of the same PaymentPayload as `X-PAYMENT`, plus
   the ticket header.
4. Add a timeout to the forward. Reword `rail_unreachable` so it does not promise a safe blind re-send.
5. This is a buyer-facing money statement, so it needs a founder flag.

**I-3. The test fixture's post-payment 402 does not match the real rail, so the spec's "Payment Invalid" path is
untested and, on the real rail, not followed.**

- **Where:** `mcp/test/fake-rail.mjs:85-88` versus `mcp/core.mjs:229-234`.
- **Fixture versus rail:**
  - The fixture's `reject402` returns a full challenge with `accepts` and a `PAYMENT-REQUIRED` header.
  - Every real post-payment 402 is sent by `send(res, 402, {...})` with no `PAYMENT-REQUIRED` header and no `accepts`
    (`task-server.js:1033, 1047-1050, 1060-1063, 1106-1113, 1123`; `send` at `:430-437` adds only
    content-type/length/cache headers).
- **Consequence:** `core.mjs:232` never runs against the real rail. The real path is `:233`, an isError result that is
  not in PaymentRequired format. The spec table (Payment Invalid, Settlement Failed) and the reference
  `createSettlementFailedResult` both answer in PaymentRequired format.

Reproduction: `real-shape.test.mjs` P4 `settlement_failed` returns
`{"error":"payment_rejected","status":402,"paid":false,"reason":"settlement_failed: …"}`, with
`isPaymentRequired` = false.

Recommendation, split by rail error:
- **`settlement_failed`:** the rail states "no funds moved". Return PaymentRequired using the probe `challenge`
  already passed into `forwardMetaPayment`, with the rail's reason in `error`.
- **`authorization_already_used`, `settlement_ticket_required`, `payment_not_bound`:** keep the current non-payable
  error. A PaymentRequired here would invite an auto-paying client to sign a second authorization while the first
  may already have moved money.
- **Tests:** fix the fixture to the real body shape and test both branches.

**I-4. Two README price rows contradict the live manifest. This is a public marketing claim.**

Checked against the free live manifest (2026-10-06T05:40:14Z):
- **`README.md:134` "Web and domain intelligence":** the row says `$0.003–$0.004`, but its own example
  `/summarize-url` costs **$0.02**. This is one of the 10 rows this task changed and marked UNVERIFIED. It should be
  `$0.003–$0.02`.
- **`README.md:131` "Due diligence and risk":** the row says `$0.008–$0.25`. This task did not change it, but the new
  headline (`README.md:19`) and instructions now say up to $0.75, and the $0.75 endpoint is
  `examiner-dossier` (`/agents/evidence-01/dossier`, tags "due diligence, counterparty, dossier"). Other due-diligence
  routes also sit in this range (`/screen/name` $0.02, `/screen/deal` $0.05, `/report/counterparty` $0.25). The row
  should read `$0.008–$0.75`. Its count of 10 is now low as well; I did not recount it, so the count is UNVERIFIED.

Rows I checked and found consistent:

| Row | Live price | Note |
|---|---|---|
| Crypto prices | $0.003 | 72 `/price/<coin>` routes |
| DeFi and markets | $0.003–$0.01 | 47 routes |
| Chain reads | $0.003–$0.008 | |
| Deterministic compute | $0.003 | "ENS" means `eth-namehash` at $0.003; the network ENS reads `ens-resolve`, `ens-reverse` and `ens-text` cost $0.005 and fit Chain reads better |
| Public records | $0.003–$0.01 | 12 routes |
| Research | $0.003 | 15 routes |
| Places, time, weather | $0.003 | 10 routes |
| AI on our own GPU | $0.003–$0.01 | 14 `/ai` routes plus 2 `/v1` routes |
| Proofs | $0.003–$0.25 | `json-canonical` $0.003, `prove` $0.25 |

The headline "$0.003 to $0.75 a call" is correct. Excluding the two credit packs, the minimum is 0.003 and the
maximum is 0.75 over 367 services.

Reproduction: `curl -s https://twin.unykorn.org/.well-known/x402`, then read `services[].price.usd` for
`summarize-url` (0.02) and `examiner-dossier` (0.75).

### Minor

- **M-1** `core.mjs:103-114, 263-278`.
  - **Extra fields:** `structuredContent` carries more than the PaymentRequired: `mode`, `paid`, `price`,
    `how_to_pay` and `pay_first_lanes_http_only`. The spec says it is the "Direct `PaymentRequired` object". The
    reference client tolerates this, because it zod-parses and strips them.
  - **Why the fields are needed:** the published `outputSchema` has `required: ["mode","paid"]` and
    `additionalProperties: false` (P6). Making `mode` and `paid` optional would allow a pure spec object.
  - **Note for M3:** with `additionalProperties: false`, adding `extensions` later (M3 Bazaar) without adding it to
    `PAID_OUTPUT` would make SDK clients reject the result.
- **M-2** The `genesis402_call` description (`core.mjs:420`) and the instructions (`core.mjs:397`) say
  "$0.003 to $0.75 … a call". However, `credits-5` ($5) and `credits-25` ($25) appear in the manifest and can be
  called through `genesis402_call`. Suggested fix: "per-call prices $0.003 to $0.75; credit packs $5 and $25".
- **M-3** Every `_meta` payment adds an unpaid probe (`core.mjs:179`). On the rail, `sendChallenge` issues a pay-first
  nonce and MPP challenges for each probe (`task-server.js:695, 706`): one extra round trip plus state churn per paid
  call. This is acceptable for 0.4.0. A cached quote with a short TTL would remove it.
- **M-4** Version drift. The brief and ADR cite the `dd927a26` source. The tested package is 2.26.0, which differs in
  PaymentRequired extraction (see I-1). npm `latest` is 2.28.0. The conformance test should also run against
  `latest`.
- **M-5** `VERSION` and `package.json` read 0.3.10 while `CHANGELOG` describes 0.4.0. That is fine while unreleased,
  but they must be bumped together at release.

## Spec conformance (line by line against mcp.md @ dd927a26)

| Spec requirement | Implementation | Status |
|---|---|---|
| Unpaid call: tool result `isError: true` | `paymentRequiredResult` `core.mjs:116` | OK |
| `structuredContent` = PaymentRequired (`x402Version` 2, `error`, `resource`, `accepts`) | `core.mjs:108-113` | OK (superset, M-1) |
| `content[0].text` = `JSON.stringify(structuredContent)` | same object stringified, `core.mjs:116`; asserted by test and by `boot-test.mjs` | OK |
| Request `_meta["x402/payment"]` = PaymentPayload | `PAYMENT_META_KEY` `core.mjs:27`; read at `:403` | OK (matches `MCP_PAYMENT_META_KEY`, `types/mcp.ts`) |
| Response `_meta["x402/payment-response"]` = SettleResponse `{success, transaction, network, payer}` | `core.mjs:28, 144-151` | OK |
| Payment Invalid: isError plus PaymentRequired with reason | malformed and mismatched: OK (`:217, :219`); rail rejection: real rail returns no accepts | Partial (I-3) |
| Settlement failed: no tool content, PaymentRequired format | no content returned: OK; format: see I-3 | Partial (I-3) |
| `error` text on unpaid call | "Payment required to access this tool", identical to the reference `paymentWrapper.ts:186` | OK |
| Matching rule | mirrors `paymentRequirementsMatchAccepted` (core minus `extra` deep-equal, `extra` subset); `dynamicExtraFields` not modelled, which is harmless for the rail's static `extra` | OK as written; brittle against extra top-level keys (I-1) |
| Rejected JSON-RPC 402 error form | ADR-0001 rejects `createPaymentRequiredError` | Correct reading of the spec |

## Decisions I checked

- **Resource trimming is required, not a choice.**
  - The core schema caps `tags` at 5 and `serviceName` at 32 printable ASCII characters (`@x402/core` `ResourceInfoSchema`).
  - The real `resourceDoc` appends 5 fixed tags to the catalog tags (`task-server.js:462`), so it always has at least
    5 and usually 9. `serviceName` is the catalog title, often longer than 32 characters. Untrimmed, the reference
    client would not recognise the 402.
  - P1 shows the trimmed result is recognised with 9 tags and a 47-character serviceName.
  - The same caps apply to `payload.resource`, which the client echoes and the server checks with `isPaymentPayload`.
  - Nothing is lost downstream: the rail rebuilds `resource` and `extensions` itself (`_ops_rails.cjs:549-550`).
- **The `outputSchema` change is required.**
  - SDK 1.30.0 `client/index.js:488-496` validates `structuredContent` whenever it is present, including on `isError`.
  - The server side skips validation on `isError` (`server/mcp.js:193`).
  - The `no_exact_lane` and other `fail()` results carry no `structuredContent`, so the client does not validate them.
  - Verified by P6 and by the passing suite.
- **Rail mapping.**
  - Headers: the rail reads `req.headers['x-payment'] || req.headers['payment-signature']` (`task-server.js:951`) and
    decodes JSON or base64 JSON (`_ops_rails.cjs:392-401`). The `_meta` path sends base64 JSON in
    `PAYMENT-SIGNATURE` only. Correct.
  - Network: the rail selects the lane from `accepted.network` (`_ops_lanes.cjs:42-53`), so using the matched lane's
    network for the settlement block is consistent.
  - Settlement block: `receipt.tx_hash` and `receipt.payer` come from `paidBody` (`_ops_receipt_sign.cjs:94-99`), so
    the inferred settlement is correct. The rail sends no `PAYMENT-RESPONSE` header; `grep` finds it only in the
    CORS expose list at `task-server.js:1375`.
  - Error answers: 503 `settlement_pending` and 409 `already_delivered` reach the client as generic isError with
    `paid: false` (I-2).

## Backward compatibility (0.3.x), as exercised

| Behaviour | Evidence | Result |
|---|---|---|
| `payment_signature` forwards and returns PAID | suite "legacy payment_signature still forwards and returns PAID"; redirect variant | OK |
| `GENESIS402_LIVE=1` local payer | P5: `localPayerFromEnv()` with the default $0.25 cap; real `@x402/fetch` signer with an ephemeral key; PAID plus `x402/payment-response`; a $0.30 quote refused with `price_above_cap` and nothing forwarded; a caller's `_meta` payment wins over the local payer (the caller's signature reaches the rail, once) | OK |
| Free tools | suite "free tools are unchanged" | OK |
| `/__validate` before any quote or forward | suite "invalid parameters are refused for free…" (task route never called, even with `_meta` payment) | OK |
| Legacy quote style | suite `quoteStyle: "legacy"`; P6 `GENESIS402_QUOTE_STYLE=legacy` via env: `QUOTE_ONLY` with `payment_required_b64` | OK |
| Breaking change | the hosted endpoint has no per-request legacy switch, so existing hosted consumers that test `mode === "QUOTE_ONLY"` break; the 0.4.0 bump is right | Noted |

## Open questions 2-5: recommendations

- **Q2 (`GENESIS402_MAX_USD` default $0.25 versus $0.75 per call):**
  - **Recommendation:** keep the $0.25 default. It is a spend cap on the owner's own key, and raising a default spend
    limit silently is a one-way door for every existing installation.
  - **Instead:** make the `price_above_cap` error name `GENESIS402_MAX_USD` and the quoted price, and add one README
    line saying that `examiner-dossier` ($0.75) needs `GENESIS402_MAX_USD=0.75`.
  - **Scope:** this affects local live mode only. Hosted and `_meta` payers set their own caps.
- **Q3 (`resource.url`):**
  - **Recommendation:** for 0.4.0 keep the rail's `https://` task URL. Do **not** switch to `mcp://tool/<name>`.
  - **Why not `mcp://tool/<name>`:** it is only the reference wrapper's default and the spec's example. It is not
    dereferenceable, and it is not what the Bazaar keys on.
  - **What the Bazaar expects:** `specs/extensions/bazaar.md` @ dd927a26 (lines 167-200, 268-279) catalogues an MCP
    tool by the tuple (`resource.url`, `input.tool`). `resource.url` is the MCP server's https URL (the example uses
    `https://api.example.com/mcp`), with `extensions.bazaar.info.input = { type: "mcp", tool, inputSchema,
    transport: "streamable-http" }`.
  - **For M3:** use `https://twin.unykorn.org/mcp` plus that extension.
  - **Constraint on M3:** the rail rebuilds `resource` and `extensions` in the payload it settles
    (`_ops_rails.cjs:549-550`, `_ops_lanes.cjs:113-114`). Whatever the MCP server sends never reaches the CDP
    facilitator, so an MCP-shaped Bazaar listing needs a rail change.
  - **CDP docs:** "Discover & pay over MCP" (docs.cdp.coinbase.com/x402/buyer/mcp-payments) confirms buyers pay MCP
    tools via `_meta["x402/payment"]`. It does not specify seller-side MCP keying beyond the bazaar spec.
- **Q4 (rail `PAYMENT-RESPONSE` header):**
  - **Recommendation:** yes. Send the base64 SettleResponse on paid 200s and expose it in CORS. It is the x402 v2 HTTP
    transport's standard settlement channel, it is additive, and `settlementOf` already prefers it. It would also give
    the legacy `payment_signature` path a non-null `settlement`, which today is always null against the real rail.
  - **Scope:** this is a rail change, so it belongs in a separate rail task with its own receipt.
- **Q5 (price claims):**
  - **Headline:** the range `$0.003 to $0.75` is verified against the live manifest (2026-10-06T05:40:14Z).
  - **Rows:** two README rows are wrong, see I-4.
  - **Wording:** "a call" needs the credit-pack qualifier (M-2).

## Security properties (re-exercised)

| Property | Result |
|---|---|
| S1 | Passed in the suite. My probes logged nothing from the payload. |
| S2 | No signer on the `_meta` path; LIVE signer unchanged. |
| S3 | Redirect and sink tests pass; `railUrl` origin check present. |
| S4 | Holds; I-1 asks to normalise unknown top-level keys only. |
| S5 | Holds. |
| S6 | Holds. |
| S7 | Holds on the real-rail shapes as well: no paid result and no `x402/payment-response` on 402, 409, 503 or 500 (P4). |
