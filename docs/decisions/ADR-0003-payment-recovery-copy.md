# ADR-0003: Copy for payments whose outcome is unknown, credit packs and the family table

- **Status:** Proposed (successor to ADR-0002 for the phrases below; ADR-0002 otherwise stands)
- **Date:** 2026-10-06
- **Deciders:** Kevan (delegated the wording through the task-30 fix brief), Claude
- **Scope:** strings served by `mcp/core.mjs` and the READMEs, as changed by the task-30 Phase 4 fixes

## Context

Reviews A (I-2) and B (I-2) found that the MCP server told buyers `paid: false` when the rail had said their money
"may already be on-chain", "was received" or is "owed". That is a buyer-facing money statement. ADR-0002 requires a
successor ADR for new approved phrases.

## Decision

### Approved phrases (verbatim)

- "Your payment may already have been taken. Do not pay again." (the `message` of every result where a payment was
  sent and the outcome is unknown). Wording set by Kevan in the fix brief.
- "This exact payment is already being processed by an earlier call." (concurrent duplicate of one payment).
- `how_to_recover` lines that relay the rail, always attributed: "The rail reports ...", "The rail says ...". They
  never state an outcome the rail did not state.
- "Per-call prices $0.003 to $0.75 USDC; prepaid credit packs of $5 and $25 are also sold" (`genesis402_call`).
  Source: live manifest `/.well-known/x402` generated 2026-10-06T06:03:27Z (one free GET): per-call minimum 0.003,
  maximum 0.75 over 367 per-call services; `credits-5` and `credits-25` priced 5 and 25.
- Root README family table: counts and ranges exactly as computed by `mcp/scripts/manifest-families.mjs` from that
  manifest, with the generation timestamp in the note below the table.

### Forbidden phrases (in addition to ADR-0002)

- "The same payment may be re-sent unchanged" (unbacked: a re-send without the rail's ticket can land in
  `settlement_ticket_required`).
- `paid: false` or "nothing was charged" on any result where a payment left this server and the rail did not say
  that nothing moved.
- "Payment rejected" for a post-payment answer that is not a rejection (pending, in progress, already delivered,
  owed).

## Justification

The copy must not describe a stronger or weaker outcome than the rail reported. "May" is the honest state when the
rail is pending or silent, and "Do not pay again" protects the buyer from a second authorization; the recovery
ticket gives them a way to collect what they paid for.

## Consequences

- `mcp/test/payment-recovery.test.mjs` asserts the exact message and the absence of `paid: false`, of the
  "re-sent unchanged" text and of any PaymentRequired on these results.
- `mcp/test/readme-prices.test.mjs` fails the build if a README family row drifts from the committed manifest
  snapshot; refresh both with `node mcp/scripts/readme-price-rows.mjs --write` before a release.

## Related

[[ADR-0001-x402-mcp-transport]] (Amendment 1), [[ADR-0002-marketing-copy]]

## Amendment 1 (2026-10-06): re-review copy fixes

- Forbidden in MCP-authored copy (how_to_recover, messages, READMEs): "refund" and any promise of one. The rail's own
  words still reach the buyer unedited in `recovery.rail_message`.
- Approved: "an operator will follow up at kevan@unykorn.org" (settlement unresolved; local payer cannot re-send).
- Approved, narrowed README line: "It carries no `PaymentRequired`, so a client that sends the recovery ticket does
  not sign again." (Replaces "so a paying client does not sign again", which was true only within one `callTool`.)
- Approved (local payer): "This retry re-sent the payment signed for the earlier attempt; no new payment was signed."
  and the local how_to_recover "This server kept the payment it signed for this call. Call this same tool again with
  the same arguments before <time>: it re-sends that same payment ... and signs nothing new."
- `paid: false` is now never used for 402 `authorization_already_used` (ADR-0001 Amendment 2 aligned to this ADR).
