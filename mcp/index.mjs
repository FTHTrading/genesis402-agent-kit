#!/usr/bin/env node
// Genesis402 MCP server over stdio (npx genesis402-mcp). All tool logic lives in core.mjs.
// Quote-only unless GENESIS402_LIVE=1 and either GENESIS402_PAYER_KEY (x402, USDC on Base) or
// GENESIS402_CREDIT_TOKEN (prepaid rail credit) is set (cap: GENESIS402_MAX_USD, default 0.25).
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { createServer, localPayerFromEnv, creditFromEnv } from "./core.mjs";

const credit = creditFromEnv();
const server = await createServer({ payer: localPayerFromEnv(), ...(credit ? { creditToken: credit.token, creditMaxUsd: credit.maxUsd } : {}) });
await server.connect(new StdioServerTransport());
