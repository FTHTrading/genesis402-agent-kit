# Independent Security Review Scope — Genesis402 Rail & MCP Kit

**Operator:** UnyKorn LLC (Wyoming)  
**Status:** Draft Scope for Independent Third-Party Review (Never claim "audited" until an independent report is published).

## 1. In-Scope Components
1. **x402 v2 & MPP Payment Settlement Gate (`twin.unykorn.org`):**
   - Exact integer micro-USDC verification (`amount` matching advertised route quote, `payTo` verification, CAIP-2 `network` binding).
   - Single-use nonce / authorization uniqueness and deterministic `HTTP 409 Conflict` rejection on replay attempts across concurrent Worker/origin requests.
   - Pre-payment parameter validation (`POST /__validate` and pre-settle schema check ensuring invalid inputs return `HTTP 400` with zero charge).
2. **Cryptographic Receipt Signing & Verification (`/prove/keys`, `/receipts`):**
   - Canonical payload serialization, `result_sha256` / `evidence_hash` binding, and Ed25519 signature generation/verification (plus dual post-quantum signature path where active).
   - Key-rotation overlap handling in `/prove/keys` so historical receipts remain offline-verifiable indefinitely.
3. **Non-Custodial MCP Server (`FTHTrading/genesis402-agent-kit` / `genesis402-mcp`):**
   - Hosted streamable-HTTP server (`https://twin.unykorn.org/mcp`) `holds_keys: false` invariant (zero secret retention, zero server-side signing).
   - Local stdio client default `QUOTE_ONLY` safety (`GENESIS402_LIVE=0` default) and strict enforcement of `GENESIS402_MAX_USD` ceiling prior to EIP-3009 signing.
4. **Guardian & Make-Good Reconciliation (`/status`):**
   - 4-hour / 48-hour on-chain inflow reconciliation (`inflows_without_receipt == 0`) and `$0` owed-call redelivery state machine.
