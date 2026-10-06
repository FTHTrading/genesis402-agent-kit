# ADR-0002: Marketing copy for genesis402-mcp payment and price strings

- **Status:** Proposed
- **Date:** 2026-10-06
- **Deciders:** Kevan, Claude
- **Scope:** strings served by `mcp/core.mjs` (server instructions, tool descriptions, PaymentRequired
  `how_to_pay`) and the READMEs, as touched by FORGE task 30. Not a full copy audit of the repo.

## Context

FORGE Phase 5 requires a marketing-copy ADR for any surface that is not internal. Task 30 is `claims=MARKETING`:
it changes how payment is described and the per-call price range. No regulated term is introduced.

## Decision

### Approved phrases (as used verbatim)

- "settled per call in USDC over x402 ($0.003 to $0.75 a call)" and "USDC · $0.003 to $0.75 a call".
  Source: coordinator message for task 30, rail release 1006b live 2026-10-06 05:10Z (per-call floor $0.003,
  examiner-dossier $0.75; $5 and $25 credit packs are not per-call prices). UNVERIFIED by this task, which may
  not call the live rail; re-check against `/.well-known/x402` before release.
- "Per-call prices start at $0.003 (floor applied 2026-10-06). The live manifest and `genesis402_catalog` are
  the authoritative prices." The family price ranges in the root README were derived by applying the floor to
  the earlier ranges, not read from the live manifest.
- "The hosted server holds no keys; a local server signs only when started with GENESIS402_LIVE=1 and its
  owner's key."
- "called without payment it returns an x402 PaymentRequired error result with the exact price (nothing is
  charged or signed)".
- "non-custodial gateway operated by UnyKorn LLC" (ADR-0001 framing).

### Forbidden phrases (must not appear in these surfaces)

- "zero-knowledge", "end-to-end encrypted", "we can't read your data".
- "custody" / "custodian" for this product: the server relays a caller-signed authorization and holds nothing.
  No custodian is engaged; none is named.
- "insured", "guaranteed" (for payment, settlement, uptime or results), "licensed", "registered",
  "SEC/FDIC/SIPC" anything.
- "This server never signs" without the local live-mode qualifier (false for a local server the owner started
  with `GENESIS402_LIVE=1`).
- Any per-call price below $0.003 or a range ending at $0.25.
- Retired entity names and identifiers listed in the operator's private rules (not repeated here).

## Justification

Copy must not describe a stronger posture than the implementation provides. The server never takes custody
and the hosted server holds no key; the local server can sign with its owner's key, so the copy says so.

## Consequences

- `mcp/test/price-claims.test.mjs` fails the build if served instructions, tool descriptions or READMEs claim
  `$0.001`.
- New approved phrases require a successor ADR.

## Related

[[ADR-0001-x402-mcp-transport]]
