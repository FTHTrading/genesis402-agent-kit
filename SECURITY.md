# Security

Report a vulnerability privately through GitHub private vulnerability reporting for this repository:
https://github.com/FTHTrading/genesis402-agent-kit/security/advisories/new

For urgent routing or questions that do not contain exploit details, write to `support@unykorn.org`.

Please do not open a public issue for security reports. Reports are acknowledged within 3 business days.

## Scope
- `genesis402-mcp`, operated as **Genesis402 by UnyKorn LLC**, and the canonical hosted endpoint `https://twin.unykorn.org/mcp`.
- Official audit evidence is linked from `https://audit.genesis402.com`.
- Projects with similar names are not in scope unless they use the official UnyKorn LLC repository and endpoint identifiers above.
- The rail's endpoints are in scope for authorization and payment-bypass issues: a paid call returning data without a settled payment, receipt forgery, replay of a payment.

## What this client guarantees
- Quote-only by default: nothing is signed or paid unless `GENESIS402_LIVE=1` and `GENESIS402_PAYER_KEY` are set; any quote above `GENESIS402_MAX_USD` (default $0.25) is refused, both against the quote and again by the x402 client when it signs; an invalid cap keeps the server quote-only.
- The local payer signs only the quoted amount to the quoted payee (0.4.2 and later), refuses a quote above the listed price, and signs nothing that stays valid for more than 10 minutes.
- The hosted endpoint holds no keys; payments are signed by the caller's own wallet.
- Releases are built on GitHub Actions and published with SLSA provenance through npm's trusted publisher; no long-lived npm token exists.

## Supported versions
Only the latest published version receives fixes.
