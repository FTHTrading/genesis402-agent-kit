# Genesis402 HTTP, x402 v2 & MPP Error-Code Reference

| HTTP Status | Code / Header | Meaning | Charged? | Agent Retry Action |
|---|---|---|---|---|
| `200 OK` | `receipt.receipt_id` / `Payment-Receipt` | Request succeeded; payload + Ed25519-signed receipt returned | Yes (quoted USDC) | Verify `evidence_hash` and Ed25519 signature against `/prove/keys` |
| `400 Bad Request` | JSON validation error | Missing or malformed input parameter caught before settlement | **No (`$0`)** | Fix parameters against `inputSchema` or `POST /__validate`; do not sign payment |
| `402 Payment Required` | `payment-required` (x402 v2) & `WWW-Authenticate: Payment` (MPP) | Upfront price quote on Base, Polygon, Solana, Incentiv (and pay-first lanes where applicable) | **No (`$0`)** | Check quote against `GENESIS402_MAX_USD`; sign single-use USDC authorization and retry |
| `409 Conflict` | Replay / Nonce Consumed | Payment authorization nonce was already redeemed on an earlier delivered call | **No extra charge** | Generate a fresh unpaid quote and new single-use authorization for a new call |
| `502 / 503` (post-settle) | `owed` Make-Good Recorded | Upstream provider failed after payment settled on-chain | Recorded as **owed** | Retry with the same payment proof to receive `$0` make-good redelivery |
| `429 Too Many Requests` | Rate-limit header | Unpaid probe burst exceeded edge rate limit | **No (`$0`)** | Back off exponentially using `Retry-After` |
