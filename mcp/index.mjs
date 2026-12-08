#!/usr/bin/env node
// Genesis402 MCP server over stdio (npx genesis402-mcp). All tool logic lives in core.mjs.
// Quote-only unless GENESIS402_LIVE=1 and a payer key or prepaid credit token are set.
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { createServer, creditFromEnv, localPayerFromEnv } from "./core.mjs";

const credit = creditFromEnv();
const hasCreditToken = Boolean(process.env.GENESIS402_CREDIT_TOKEN);
const server = await createServer({ payer: hasCreditToken ? null : localPayerFromEnv(), ...(credit || {}) });
await server.connect(new StdioServerTransport());
