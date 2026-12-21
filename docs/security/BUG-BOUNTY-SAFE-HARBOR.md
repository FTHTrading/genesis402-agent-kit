# Genesis402 Public Vulnerability Disclosure & Safe-Harbor Policy (Draft)

**Contact:** `mailto:security@unykorn.org`  
**Canonical `security.txt`:** `https://genesis402.com/.well-known/security.txt`  
**Approval Gate:** `[BOUNTY_REWARD_AMOUNTS_REQUIRE_FOUNDER_SIGN_OFF]`

## 1. Safe Harbor for Good-Faith Researchers
UnyKorn LLC welcomes good-faith security research against `genesis402.com`, `twin.unykorn.org`, and `FTHTrading/genesis402-agent-kit`. Researchers who comply with this policy are authorized to test protocol invariants without fear of legal action under anti-circumvention or computer-fraud statutes, provided testing:
- Does not degrade availability for outside callers (no volumetric DoS/DDoS).
- Does not access, modify, or exfiltrate another caller's traffic.
- Uses dedicated test wallets with minimal micro-USDC (`$0.001-$0.01`) when testing payment-replay or make-good state transitions.

## 2. Priority Vulnerability Classes
- **Critical `[TIER_1_USD_TBD_BY_OPERATOR]`:** Bypassing x402 v2 or MPP settlement verification to execute paid endpoints without valid settlement, forging an Ed25519 receipt signature accepted by the official verifier, or double-redeeming a single-use payment nonce (bypassing `HTTP 409`).
- **High `[TIER_2_USD_TBD_BY_OPERATOR]`:** Bypassing `GENESIS402_MAX_USD` in `genesis402-mcp` local mode via crafted `payment-required` headers, or causing a settled payment to fail without recording an `owed` make-good entry.
- **Medium `[TIER_3_USD_TBD_BY_OPERATOR]`:** Schema injection or SSRF in `/web-extract` or URL-fetching endpoints.

## 3. Response Targets
- Initial acknowledgement: within 48 hours.
- Triage and remediation timeline: within 7 calendar days.
