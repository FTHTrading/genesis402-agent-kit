# Contributing

This repository holds **Genesis402 by UnyKorn LLC**, including its MCP server (`mcp/`) and quickstart payers.

Canonical metadata: MCP https://twin.unykorn.org/mcp, audit portal https://audit.genesis402.com, and support@unykorn.org. Preserve those identifiers in documentation and registry metadata so similarly named projects are not mistaken for this service.

- **Run the tests before a PR:** `cd mcp && npm ci && npm test` (read-only against the live rail; it never pays).
- **Never commit a key.** `GENESIS402_PAYER_KEY` belongs in your environment only. CI runs with `GENESIS402_LIVE=0`.
- Preserve the custom service definitions and the `GENESIS402_MAX_USD` spend cap in every supported local configuration.
- **Prices come from the rail.** Do not hard-code a price anywhere in this client; tool descriptions read the live manifest.
- **Releases** are cut by tagging: bump `mcp/package.json`, `mcp/server.json` (both version fields) and `VERSION` in `mcp/core.mjs` to the same number, add a `CHANGELOG.md` entry, then `git tag -a vX.Y.Z && git push origin vX.Y.Z`. The `release-mcp` workflow publishes to npm (OIDC, provenance) and the MCP Registry.
- **Wording on public surfaces** follows the repository marketing-copy ADR: no claims of custody, insurance, guarantees or regulatory status.
