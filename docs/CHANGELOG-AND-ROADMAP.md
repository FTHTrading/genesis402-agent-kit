# Genesis402 Changelog & Public Roadmap

## Shipped (Verified Live as of `2026-12-20`)
- **Rail `v4.0.0` (`twin.unykorn.org`):** `377/377` payable Core Rail endpoints (`+ 100` Incentiv 24101 endpoints = `477` total) live over x402 v2 (`exact` EIP-3009) and MPP (`WWW-Authenticate: Payment`, `method="usdc"`), across 5 live mainnet USDC chains (`Base`, `Polygon`, `Solana`, `Incentiv`, and `Stellar Pubnet` flat `$0.25` pay-first; `XRPL` staged), with 5-minute automated guardian checks (`/status`) and 48-hour on-chain settlement reconciliation.
- **Cryptographic Receipts (`/receipts`, `/prove/keys`):** `2,004` cumulative Ed25519-signed receipts (`1,218` outside-wallet paid calls; dual post-quantum `ML-DSA-87` signature active on Base and Incentiv lanes).
- **MCP Integration (`genesis402-mcp` `v0.4.0`):** Zero-install hosted streamable-HTTP MCP at `https://twin.unykorn.org/mcp` (`holds_keys: false`) and npm package `genesis402-mcp` with default `QUOTE_ONLY` mode and `GENESIS402_MAX_USD` spend cap.
- **ERC-8004 On-Chain Identity:** Base Agent `#95721` (`0x8004A169FB4a3325136EB29fA0ceB6D2e539a432`) with unfiltered on-chain Reputation Registry read endpoint (`/agents/genesis402/reputation`).

## Active Phase 1-3 Engineering Roadmap
- **Phase 1 (Days 1-14):** Unify `genesis402.com/openapi.json` with live `v4.0.0` spec, deploy full JSON-LD `@graph` (`HowTo`, `Dataset`, `SoftwareApplication`, `FAQPage`), synchronize hosted MCP to `v0.4.1`, and enrich all 377 Core Rail `extensions.bazaar` route declarations (`GET`/`POST` verb + PNG `iconUrl` + provider prefix).
- **Phase 2 (Days 15-45):** Launch `/telemetry/` per-endpoint latency/uptime view, ship 4 workflow bundles, publish 26 answer-first documentation/cluster guides, and roll out quality-gated programmatic endpoint pages.
- **Phase 3 (Days 46-90):** Latency caching on multi-second research/NLP routes, permissioned outside-buyer case studies, and weekly 5-engine GEO citation optimization.
