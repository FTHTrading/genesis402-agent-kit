# Quote-Only Mode, Zero-Cost Validation & Sandbox Testing Guide

Genesis402 is designed so developers and autonomous agents can test discovery, pricing, parameter schemas, and offline receipt verification for **$0.00** before enabling live USDC payments.

## 1. Three Zero-Cost Testing Modes (Live Today)
1. **Hosted MCP Quote-Only (`https://twin.unykorn.org/mcp`):** Add the remote URL to Claude Code, Cursor, VS Code, Codex, or Gemini. The hosted server holds no private keys (`holds_keys: false`). Calling `genesis402_catalog` or `genesis402_receipt` is free; calling any paid tool without a `payment_signature` returns `"mode": "QUOTE_ONLY", "paid": false` with the exact USDC price.
2. **Local MCP Default Quote-Only (`npx -y genesis402-mcp`):** When `GENESIS402_LIVE` is unset or `0`, `genesis402-mcp` never signs transactions and never reads a payer key. Every tool call prints the live quote safely.
3. **Free Pre-Payment Input Validator (`POST /__validate`):** Validate request parameters with the exact schema validator used on the paid execution path. Invalid requests return `HTTP 400` with zero charge.

## 2. Dedicated Low-Balance Wallet & Spend-Cap Sandbox Plan
- When switching from `QUOTE_ONLY` to live execution (`GENESIS402_LIVE=1`), fund a **dedicated single-purpose agent wallet** on Base with `$1.00-$2.00` USDC and set `GENESIS402_MAX_USD=0.05` (or `0.25` for counterparty reports).
- Never pass primary treasury keys into agent environments.
