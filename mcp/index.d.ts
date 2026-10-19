// Type declarations for genesis402-mcp. Hand-maintained; mirrors the exports of core.mjs.
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";

/** Package version, also reported as serverInfo.version in the MCP handshake. */
export declare const VERSION: string;

/** `_meta` key carrying the caller's x402 PaymentPayload on tools/call (x402 MCP transport). */
export declare const PAYMENT_META_KEY: "x402/payment";

/** `_meta` key carrying the x402 SettleResponse on a paid tool result (x402 MCP transport). */
export declare const PAYMENT_RESPONSE_META_KEY: "x402/payment-response";

/**
 * `_meta` key for a recovery ticket (the rail's settle_ticket or owed_ticket from `recovery.ticket`), sent together
 * with the SAME payment to collect a result that may already be paid. Forwarded only to the configured rail.
 */
export declare const SETTLE_TICKET_META_KEY: "genesis402/settle-ticket";

/** HTTP header the rail reads a prepaid credit token from: "X-Genesis402-Credit". */
export declare const CREDIT_HEADER: "X-Genesis402-Credit";

/** Local payer: a payment whose outcome is unknown is kept and re-sent (never re-signed) on a retry for 30 minutes. */
export declare const LOCAL_RECOVERY_WINDOW_MS: 1800000;

/** Rail fetch timeouts in milliseconds: 20 s for a quote, 60 s for a request carrying a payment. */
export declare const RAIL_TIMEOUTS: Readonly<{ quoteMs: 20000; paidMs: 60000 }>;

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

/** x402 scheme client (e.g. ExactEvmScheme from @x402/evm) used by a local payer to sign. */
export interface SchemeClient { scheme: string; createPaymentPayload(x402Version: number, requirements: unknown): Promise<unknown>; }

/** A local payer that signs with `client` on `network` (default eip155:8453), capped at `maxUsd` per call. */
export declare function createPayer(options: { network?: string; client: SchemeClient; maxUsd: number }): Payer;

/**
 * Build a payer from the environment, or `null` (quote-only) unless BOTH
 * GENESIS402_LIVE=1 and GENESIS402_PAYER_KEY are set. Cap: GENESIS402_MAX_USD (default 0.25).
 */
export declare function localPayerFromEnv(): Payer | null;

/** A prepaid rail credit: the bearer token (g402c_ + 43 characters) and the per-call USD cap it is used under. */
export interface Credit { token: string; maxUsd: number; }

/**
 * Credit from the environment, or `null` (quote-only) unless BOTH GENESIS402_LIVE=1 and a well-formed
 * GENESIS402_CREDIT_TOKEN are set. Cap: GENESIS402_MAX_USD (default 0.25). The token value is never printed.
 */
export declare function creditFromEnv(): Credit | null;

export interface CreateServerOptions {
  /** Payer to settle calls with; `null` keeps every paid tool quote-only. */
  payer?: Payer | null;
  /** Hosted mode (keyless): paid tools return an x402 PaymentRequired and accept a client-signed payment. */
  hosted?: boolean;
  /**
   * Prepaid rail credit token (g402c_ + 43 characters). Every paid call shows the quote, then is drawn from this balance
   * under `creditMaxUsd` and sent only to the rail as X-Genesis402-Credit. A refused or exhausted credit answers with the
   * PaymentRequired quote and top-up links; it never falls through to `payer`. A malformed token throws (value not echoed).
   */
  creditToken?: string | null;
  /** Per-call USD cap for the credit (default GENESIS402_MAX_USD, else 0.25). */
  creditMaxUsd?: number;
  /**
   * "x402" (default): an unpaid call returns an isError result with x402 PaymentRequired (x402 MCP transport).
   * "legacy": the 0.3.x success result with mode "QUOTE_ONLY". Defaults from GENESIS402_QUOTE_STYLE.
   */
  quoteStyle?: "x402" | "legacy";
  /** Local payer: how long a payment whose outcome is unknown is kept and re-sent on a retry (default LOCAL_RECOVERY_WINDOW_MS). */
  localRecoveryWindowMs?: number;
  /** Override the rail fetch timeouts (defaults: RAIL_TIMEOUTS). */
  timeouts?: { quoteMs?: number; paidMs?: number };
}

/** Create the Genesis402 MCP server with all tools registered. Connect it to any MCP transport. */
export declare function createServer(options?: CreateServerOptions): Promise<McpServer>;
