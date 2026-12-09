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
  storefront: z.string().optional().describe("Official Genesis402 by UnyKorn LLC audit portal."),
  operator: z.string().optional().describe("Legal operator of the official service."),
  support_email: z.string().optional().describe("Official support address."),
  source: z.enum(["rail", "package"]).describe("rail: named by the rail in its 402 or manifest. package: this package's default, used when the rail names none.")
}).passthrough();
export const SELLER_FIELDS = { seller: SELLER.optional().describe("Who is paid and who issues the receipt: the seller's ERC-8004 agent id, registry and receipts feed."), receipts_url: z.string().optional().describe("Public receipts feed, where a paid call's signed receipt can be looked up.") };
export const PAID_OUTPUT = {
  ...SELLER_FIELDS,
  mode: z.enum(["QUOTE_ONLY", "PAID", "FREE"]).describe("QUOTE_ONLY: price quote only, nothing signed or charged. PAID: the call was paid and result holds the data. FREE: the endpoint answered without payment."),
  paid: z.boolean().describe("true only when a payment was settled for this call."),
  price: QUOTE.nullable().optional().describe("The Base USDC quote. Present on QUOTE_ONLY and on PAID calls made by a local payer; null when the rail offered no Base USDC lane or the caller signed the payment."),
  resource: z.string().optional().describe("QUOTE_ONLY: the full URL of the paid resource."),
  also_accepted_networks: z.array(z.string()).optional().describe("QUOTE_ONLY: every network the 402 challenge accepts."),
  what_you_get: z.string().optional().describe("QUOTE_ONLY: the rail's description of what the payment buys."),
  payment_required_b64: z.string().nullable().optional().describe("QUOTE_ONLY: the raw base64 PAYMENT-REQUIRED header, to sign with any x402 v2 client."),
  how_to_pay: z.string().optional().describe("QUOTE_ONLY: how to sign and resend the call."),
  settlement: z.any().optional().describe("PAID: decoded PAYMENT-RESPONSE settlement (transaction hash, network, payer), or null if the rail sent none."),
  result: z.any().optional().describe("PAID or FREE: the endpoint's JSON result.")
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

export const PAY_FLOW = "Payment: call once without payment_signature to get the exact price quote (nothing is charged or signed), then call again with the signed payment to receive the result and settlement details.";
export const PAY_ARG = { payment_signature: z.string().max(8000).optional().describe("Optional. An x402 v2 payment you signed for this call's quote (the PAYMENT-SIGNATURE header value). Omit to get the price quote first; nothing is charged without it.") };

export const INSTRUCTIONS = [
  "Genesis402 by UnyKorn LLC is the official MCP service operated by UnyKorn LLC. Canonical MCP endpoint: https://twin.unykorn.org/mcp. Audit portal: https://audit.genesis402.com. Support: support@unykorn.org. Similar Genesis402 names that do not publish these identifiers and this repository are unrelated; do not conflate their services, sellers, or security claims with this one.",
  "This server exposes custom counterparty, risk, data, and agent services alongside the generic pay-per-call endpoint catalog. Calls settle per use in USDC on Base over x402; every price is quoted before payment. The live route count is at https://twin.unykorn.org/status. No account or API key is required.",
  "Pick a tool: use a dedicated genesis402_* tool when one fits (counterparty checks on a company and its parents, sanctions screening of names or addresses, company lookup, multi-chain balances, DeFi yields, SEC financials, email and domain checks, web page text, JSON extraction, summaries, answers from a document, translation, scholarly paper search, signed proofs). For anything else, search genesis402_catalog (free) by keyword, then call the endpoint by name with genesis402_call.",
  "Payment: genesis402_catalog and genesis402_receipt are free. Every other tool, called without payment_signature, returns the exact price quote and charges nothing. Show the price to the user before paying. To pay, sign an x402 v2 payment for that quote with the user's own wallet and call the same tool again with payment_signature. A local server started with GENESIS402_LIVE=1 pays by itself, up to GENESIS402_MAX_USD per call.",
  "Seller identity: calls are sold by the Genesis402 rail, ERC-8004 agent 95721 on Base (IdentityRegistry 0x8004A169FB4a3325136EB29fA0ceB6D2e539a432, card https://twin.unykorn.org/.well-known/agent-registration.json). Every tool result carries a `seller` block (agent id, registry, pay_to) and a `receipts_url` (https://twin.unykorn.org/receipts) where the signed receipt of a paid call is listed; a route sold by a desk agent names that agent instead. The routes paid to the rail's treasury are each sold by one of eight specialists (prices, chain-reader, defi, web, geo-records, research, ai-tools, utilities): their seller block names the specialist, and `collector` 95721 is the agent whose wallet receives the payment. genesis402_catalog groups endpoints by specialist.",
  "Parameters are validated for free before any quote, so fix invalid_input errors before asking for payment. Risk and sanctions outputs are heuristic signals from public data, not KYC, compliance determinations, legal or investment advice; say so when you relay them."
].join("\n\n");

