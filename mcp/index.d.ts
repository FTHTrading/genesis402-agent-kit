// Type declarations for genesis402-mcp. Hand-maintained; mirrors the exports of core.mjs.
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";

/** Package version, also reported as serverInfo.version in the MCP handshake. */
export declare const VERSION: string;

/**
 * Load (or refresh) the endpoint catalog from the rail's /.well-known/x402 manifest.
 * Cached for 10 minutes unless `force` is true. Never throws: on failure the previous catalog is kept.
 */
export declare function loadCatalog(force?: boolean): Promise<void>;

/** Number of endpoints currently in the catalog (0 until the first successful load). */
export declare const catalogSize: () => number;

/** A payer: a fetch wrapped with x402 payment plus the per-call USD cap it enforces. */
export interface Payer {
  /** fetch that settles 402 challenges with the configured wallet. */
  paidFetch: typeof fetch;
  /** Hard cap per call in USD; quotes above it are refused, never paid. */
  maxUsd: number;
}

/** A prepaid rail credit token. The token is sent only to the configured rail. */
export interface Credit {
  token: string;
  maxUsd: number;
}

/**
 * Build a payer from the environment, or `null` (quote-only) unless BOTH
 * GENESIS402_LIVE=1 and GENESIS402_PAYER_KEY are set. Cap: GENESIS402_MAX_USD (default 0.25).
 */
export declare function localPayerFromEnv(): Payer | null;

/**
 * Build a prepaid credit configuration, or `null` unless GENESIS402_LIVE=1 and
 * GENESIS402_CREDIT_TOKEN is a well-formed rail credit token. The cap is GENESIS402_MAX_USD (default 0.25).
 */
export declare function creditFromEnv(): Credit | null;

export interface CreateServerOptions {
  /** Local payer to settle calls with; `null` disables local signing. */
  payer?: Payer | null;
  /** Hosted mode (keyless): paid tools accept caller-signed x402 payments. */
  hosted?: boolean;
  /** Optional prepaid rail credit for local use. Ignored unless explicitly supplied. */
  creditToken?: string | null;
  /** Per-call quoted-price cap for credit payments. Defaults to GENESIS402_MAX_USD or 0.25. */
  creditMaxUsd?: number;
  /** x402 PaymentRequired by default; `legacy` restores the QUOTE_ONLY success response. */
  quoteStyle?: "x402" | "legacy";
}

/** Create the Genesis402 MCP server with all tools registered. Connect it to any MCP transport. */
export declare function createServer(options?: CreateServerOptions): Promise<McpServer>;
