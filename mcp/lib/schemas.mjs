// Zod output schemas and server instructions.
import { z } from "zod";

export const QUOTE = z.object({
  atomic: z.string().describe("Price in USDC atomic units (6 decimals), as a decimal string."),
  usd: z.number().describe("Price in US dollars."),
  payTo: z.string().describe("Address the payment settles to."),
  network: z.string().describe("CAIP-2 network id of the lane, eip155:8453 (Base).")
});
export const SELLER = z.object({
  agent: z.string().optional(), name: z.string().optional(),
  agent_id: z.number().describe("ERC-8004 agent id of the seller on Base. 95721 is the Genesis402 rail; a route sold by a desk agent names that agent."),
  registry: z.string().describe("CAIP-10 style registry reference, eip155:8453:<IdentityRegistry address>."),
  registry_address: z.string().describe("ERC-8004 IdentityRegistry contract address on Base."),
  chain: z.string().describe("Chain name, base."),
  pay_to: z.string().optional().describe("The Base address this route is paid to, as quoted in the 402."),
  card: z.string().optional().describe("The seller's ERC-8004 registration file."),
  specialist: z.string().optional().describe("Present when the route is sold by one of the rail's eight specialists (prices, chain-reader, defi, web, geo-records, research, ai-tools, utilities)."),
  collector: z.number().optional().describe("ERC-8004 id of the collecting agent whose wallet receives the payment (95721). Present with specialist."),
  receipts: z.string().optional().describe("Public feed of signed receipts for paid calls."),
  source: z.enum(["rail", "package"]).describe("rail: named by the rail in its 402 or manifest. package: this package's default, used when the rail names none.")
}).passthrough();
export const SELLER_FIELDS = { seller: SELLER.optional().describe("Who is paid and who issues the receipt: the seller's ERC-8004 agent id, registry and receipts feed."), receipts_url: z.string().optional().describe("Public receipts feed, where a paid call's signed receipt can be looked up.") };
export const PAID_OUTPUT = {
  ...SELLER_FIELDS,
  mode: z.enum(["PAYMENT_REQUIRED", "QUOTE_ONLY", "PAID", "PAID_UNCONFIRMED", "PAYMENT_UNCONFIRMED", "FREE", "SAMPLE"]).describe("PAYMENT_REQUIRED: an x402 quote, nothing signed or charged. PAYMENT_UNCONFIRMED: payment may have been taken; do not pay again. PAID: settled. FREE: answered without payment. SAMPLE: the rail's free first call."),
  paid: z.union([z.boolean(), z.literal("unknown")]).describe("true only when settlement was confirmed; unknown means payment may have been taken."),
  payment_status: z.enum(["settled", "may_have_settled", "not_charged", "may_have_been_drawn"]).optional(),
  price: QUOTE.nullable().optional().describe("The Base USDC quote. Present on QUOTE_ONLY and on PAID calls made by a local payer; null when the rail offered no Base USDC lane or the caller signed the payment."),
  resource: z.union([z.string(), z.object({ url: z.string(), description: z.string().optional(), mimeType: z.string().optional() }).passthrough()]).optional().describe("The paid resource URL or x402 ResourceInfo."),
  also_accepted_networks: z.array(z.string()).optional().describe("QUOTE_ONLY: every network the 402 challenge accepts."),
  what_you_get: z.string().optional().describe("QUOTE_ONLY: the rail's description of what the payment buys."),
  payment_required_b64: z.string().nullable().optional().describe("QUOTE_ONLY: the raw base64 PAYMENT-REQUIRED header, to sign with any x402 v2 client."),
  how_to_pay: z.string().optional().describe("QUOTE_ONLY: how to sign and resend the call."),
  settlement: z.any().optional().describe("PAID: decoded PAYMENT-RESPONSE settlement (transaction hash, network, payer), or null if the rail sent none."),
  result: z.any().optional().describe("PAID, SAMPLE or FREE: the endpoint's JSON result."),
  x402Version: z.number().int().optional(),
  error: z.string().optional(),
  accepts: z.array(z.record(z.any())).optional(),
  credit: z.object({ status: z.enum(["rejected", "insufficient", "unavailable"]), top_up: z.array(z.string()), balance_url: z.string(), credit_id: z.string().optional(), balance_usd: z.string().optional(), rail_message: z.string().optional() }).optional(),
  paid_with: z.literal("credit").optional(),
  credits: z.object({ credit_id: z.string().optional(), debit_id: z.string().optional(), balance_usd: z.string().optional(), balance_restored: z.boolean().optional() }).optional(),
  recovery: z.object({ resource: z.string().optional(), balance_url: z.string().optional(), how_to_recover: z.string() }).optional(),
  sample: z.literal(true).optional(),
  charged_usd: z.literal(0).optional()
};
export const CATALOG_OUTPUT = {
  ...SELLER_FIELDS,
  origin: z.string().describe("Rail origin the catalog was read from."),
  total_endpoints: z.number().int().describe("Number of endpoints in the live manifest."),
  matched: z.number().int().describe("Number of endpoints matching the filter."),
  payer_mode: z.string().describe("QUOTE_ONLY, HOSTED, or LIVE (cap $X) for a local self-paying server."),
  endpoints: z.array(z.object({
    name: z.string().describe("Endpoint name to pass to genesis402_call."),
    path: z.string().describe("HTTP path on the rail."),
    price_usd: z.number().nullable().describe("Price per call in USD, null if the manifest carries none."),
    title: z.string().optional().describe("Short human title."),
    parameters: z.any().optional().describe("Parameter schema from the manifest."),
    specialist: z.string().optional().describe("The specialist that sells this endpoint; absent for a desk-sold or ungrouped route.")
  })).describe("Matching endpoints, at most 400, grouped by specialist (routes without one last)."),
  by_specialist: z.record(z.number().int()).describe("Endpoints per specialist across the whole catalog; \"none\" counts the routes with no specialist.")
};
export const RECEIPT_OUTPUT = {
  ...SELLER_FIELDS,
  receipt_id: z.string().describe("The id that was looked up."),
  receipt: z.record(z.any()).describe("The receipt exactly as published on the rail's receipts feed.")
};

export const PAY_FLOW = "Payment: call without payment to get the exact price quote (nothing is charged or signed), then call again with a signed x402 v2 PaymentPayload in _meta[\"x402/payment\"] or payment_signature.";
export const PAY_ARG = { payment_signature: z.string().max(8000).optional().describe("Optional. An x402 v2 payment you signed for this call's quote (the PAYMENT-SIGNATURE header value). Omit to get the price quote first; nothing is charged without it.") };

export const VERDICT_INPUT = {
  subject: z.object({
    type: z.enum(["address", "contract", "agent", "domain", "tx"]).describe("What the value is: address, contract, agent, domain or tx."),
    value: z.string().min(1).max(256).describe("The address, contract, agent, domain or transaction identifier to screen."),
    chain: z.enum(["base", "ethereum", "polygon", "arbitrum", "optimism", "bitcoin", "xrpl", "solana", "stellar"]).optional().describe("Chain the subject lives on. Defaults to Base when omitted; not used for a domain.")
  }).describe("The one subject to screen.")
};

export const INSTRUCTIONS = [
  "Genesis402 by UnyKorn: pay-per-call data and tool endpoints for agents, settled per call in USDC on Base over x402. Each endpoint has its own price, quoted before you pay; the current number of paid routes is at https://twin.unykorn.org/status. No accounts or API keys.",
  "Pick a tool: use a dedicated genesis402_* tool when one fits (counterparty checks on a company and its parents, sanctions screening of names or addresses, company lookup, multi-chain balances, DeFi yields, SEC financials, email and domain checks, web page text, JSON extraction, summaries, answers from a document, translation, scholarly paper search, signed proofs). For anything else, search genesis402_catalog (free) by keyword, then call the endpoint by name with genesis402_call.",
  "Payment: genesis402_catalog and genesis402_receipt are free. Every paid tool returns the exact price before payment. Show the price to the user before paying. To pay, sign an x402 v2 payment for that quote with the user's own wallet and call the same tool again with _meta[\"x402/payment\"] or payment_signature. A local server started with GENESIS402_LIVE=1 pays by itself, up to GENESIS402_MAX_USD per call.",
  "Prepaid credit: a local server can use GENESIS402_CREDIT_TOKEN with GENESIS402_LIVE=1. The token is sent only to the rail, never returned or logged; each call is checked against GENESIS402_MAX_USD before the credit request.",
  "Seller identity: calls are sold by the Genesis402 rail, ERC-8004 agent 95721 on Base (IdentityRegistry 0x8004A169FB4a3325136EB29fA0ceB6D2e539a432, card https://twin.unykorn.org/.well-known/agent-registration.json). Every tool result carries a `seller` block (agent id, registry, pay_to) and a `receipts_url` (https://twin.unykorn.org/receipts) where the signed receipt of a paid call is listed; a route sold by a desk agent names that agent instead. The routes paid to the rail's treasury are each sold by one of eight specialists (prices, chain-reader, defi, web, geo-records, research, ai-tools, utilities): their seller block names the specialist, and `collector` 95721 is the agent whose wallet receives the payment. genesis402_catalog groups endpoints by specialist.",
  "Parameters are validated for free before any quote, so fix invalid_input errors before asking for payment. Risk and sanctions outputs are heuristic signals from public data, not KYC, compliance determinations, legal or investment advice; say so when you relay them."
].join("\n\n");

