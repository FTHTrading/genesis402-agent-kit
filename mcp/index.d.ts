// Type declarations for genesis402-mcp. Hand-maintained; mirrors the exports of core.mjs.
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";

/** Package version, also reported as serverInfo.version in the MCP handshake. */
export declare const VERSION: string;
/** Canonical display name used across package and registry metadata. */
export declare const BRAND: string;
/** MCP Registry identity for this package. */
export declare const SERVER_NAME: string;
/** Canonical hosted Streamable HTTP endpoint. */
export declare const MCP_URL: string;
/** Official audit portal. */
export declare const AUDIT_URL: string;
/** Official operator support address. */
export declare const SUPPORT_EMAIL: string;

/**
 * Load (or refresh) the endpoint catalog from the rail's /.well-known/x402 manifest.
 * Cached for 10 minutes unless `force` is true. Never throws: on failure the previous catalog is kept.
 */
export declare function loadCatalog(force?: boolean): Promise<void>;

/** Number of endpoints currently in the catalog (0 until the first successful load). */
export declare const catalogSize: () => number;

/** A payer: signs exactly the quoted payment, plus the per-call USD cap it enforces. */
export interface Payer {
  /**
   * Sign one x402 v2 payment for `lane`, the entry of `challenge.accepts` that was quoted, and return the
   * PAYMENT-SIGNATURE header value. A signature for any other amount or payee is refused and never sent.
   */
  signPayment: (challenge: unknown, lane: unknown) => Promise<string>;
  /** Hard cap per call in USD; quotes above it are refused, never paid. */
  maxUsd: number;
}

/**
 * Build a payer from the environment, or `null` (quote-only) unless BOTH
 * GENESIS402_LIVE=1 and GENESIS402_PAYER_KEY are set. Cap: GENESIS402_MAX_USD (default 0.25).
 */
export declare function localPayerFromEnv(): Payer | null;

export interface CreateServerOptions {
  /** Payer to settle calls with; `null` keeps every paid tool quote-only. */
  payer?: Payer | null;
  /** Hosted mode (keyless): paid tools return the x402 quote and accept a client-supplied payment_signature. */
  hosted?: boolean;
}

/** Create the Genesis402 MCP server with all tools registered. Connect it to any MCP transport. */
export declare function createServer(options?: CreateServerOptions): Promise<McpServer>;
