<p align="center">
  <img src="https://raw.githubusercontent.com/FTHTrading/genesis402-agent-kit/main/assets/genesis402-banner.png" alt="Genesis402 by UnyKorn: pay-per-call APIs for AI agents" width="100%">
</p>

<p align="center">
  <a href="https://www.npmjs.com/package/genesis402-mcp"><img src="https://img.shields.io/npm/v/genesis402-mcp?color=c4560a&label=npm" alt="npm version"></a>
  <a href="https://www.npmjs.com/package/genesis402-mcp"><img src="https://img.shields.io/npm/dw/genesis402-mcp?color=6b7280&label=downloads" alt="npm weekly downloads"></a>
  <a href="https://github.com/FTHTrading/genesis402-agent-kit/actions/workflows/ci.yml"><img src="https://img.shields.io/github/actions/workflow/status/FTHTrading/genesis402-agent-kit/ci.yml?branch=main&label=CI" alt="CI"></a>
  <a href="https://github.com/FTHTrading/genesis402-agent-kit/actions/workflows/release-mcp.yml"><img src="https://img.shields.io/badge/provenance-SLSA%20v1%20via%20GitHub%20Actions-1fbf75" alt="SLSA provenance"></a>
  <a href="https://registry.modelcontextprotocol.io/v0/servers?search=genesis402"><img src="https://img.shields.io/badge/MCP%20Registry-io.github.FTHTrading%2Fgenesis402--mcp-0b0d12" alt="MCP Registry"></a>
  <a href="https://glama.ai/mcp/connectors/io.github.FTHTrading/genesis402-mcp"><img src="https://img.shields.io/badge/Glama-connector-0b0d12" alt="Glama"></a>
  <a href="https://github.com/FTHTrading/genesis402-agent-kit/blob/main/LICENSE"><img src="https://img.shields.io/badge/license-MIT-6b7280" alt="MIT"></a>
</p>

# genesis402-mcp

Genesis402: pay-per-call APIs for AI agents over x402.

This is the MCP server for the [Genesis402](https://twin.unykorn.org) rail: **360 pay-per-call
endpoints** covering DeFi and market data, SEC financials, wallet and token risk signals from
public data, web and domain lookups, AI text tools, and multi-chain reads across EVM chains,
Solana, Bitcoin, Stellar and the XRP Ledger.

Pay only for the call you make: no account, no subscription, no API key.
Prices from $0.003 per call, shown before you pay. This package pays in USDC on Base via x402 v2.

## Quote-only by default

Quote-only by default: nothing is signed or paid until you turn paying on and set a price cap.

Out of the box every paid tool returns the price quote and stops. To enable payment you must
set `GENESIS402_LIVE=1` and *one* of `GENESIS402_PAYER_KEY` (pay in USDC on Base, x402) or
`GENESIS402_CREDIT_TOKEN` (pay from a prepaid Genesis402 credit). Even then, any quote above
`GENESIS402_MAX_USD` (default `$0.25`) is refused rather than paid.

The rail sets the price. This client never does; it only decides whether to accept it.

## Hosted endpoint (no install)

Connect any MCP client that supports streamable HTTP to **https://twin.unykorn.org/mcp**. It
exposes the same 23 tools over every endpoint in the catalog.

- Hosted MCP endpoint at https://twin.unykorn.org/mcp: it holds no keys and never signs.
- Payment follows the x402 MCP transport
  ([`coinbase/x402` `specs/transports-v2/mcp.md`](https://github.com/coinbase/x402/blob/main/specs/transports-v2/mcp.md)).
  An unpaid call to a paid tool returns a tool error (`isError: true`) whose `structuredContent`
  is the x402 `PaymentRequired` (`x402Version: 2`, `accepts`), with the same JSON in `content[0].text`.
- To pay, sign one entry of `accepts` with your own wallet and call the tool again with the
  `PaymentPayload` in `params._meta["x402/payment"]`. Standard x402 MCP clients such as `@x402/mcp`
  do this for you. Settlement comes back in `_meta["x402/payment-response"]`.
- `accepts` lists only x402 `exact` lanes (USDC on Base, and Polygon or Solana when quoted), copied
  as the rail quoted them. The rail's pay-first lanes (XRPL, Stellar) are named in
  `pay_first_lanes_http_only` and are payable over HTTP only.
- Clients that cannot set `_meta` can still pass the base64 `PAYMENT-SIGNATURE` value as the
  `payment_signature` argument.
- If a payment was sent and the rail cannot confirm the outcome (settlement pending, already delivered,
  owed after a failed delivery, or no answer), the result is a tool error with `paid: "unknown"`,
  `payment_status: "may_have_settled"` and the message "Your payment may already have been taken. Do not pay
  again." It carries no `PaymentRequired`, so a client that sends the recovery ticket does not sign again. `structuredContent.recovery`
  holds the rail's recovery ticket and `how_to_recover`: call the tool again with the SAME payment and the
  ticket in `_meta["genesis402/settle-ticket"]` (or `settle_ticket` on `genesis402_call`). The ticket is sent
  only to the rail.
- A payment the rail reports as not settled (`settlement_failed`, no funds moved) is answered with a fresh
  `PaymentRequired`.
- The hosted server accepts one JSON-RPC request per POST (no batches) and limits each client IP
  (`MCP_RATE_LIMIT_BURST`, default 30; `MCP_RATE_LIMIT_PER_MIN`, default 60). Rail requests time out after
  20 s for a quote and 60 s for a paid call.
- A local server started with `GENESIS402_LIVE=1` keeps the payment it signed when the outcome is unknown. Calling the
  same tool again with the same arguments within 30 minutes re-sends that payment (with the rail's ticket) and signs
  nothing new; the result says `reused_payment: true`. Every paid tool also takes the ticket as `settle_ticket`.
- Health check: https://twin.unykorn.org/mcp/health

## Install (local, stdio)

```jsonc
// Claude Desktop: claude_desktop_config.json
// Cursor:         .cursor/mcp.json
{
  "mcpServers": {
    "genesis402": {
      "command": "npx",
      "args": ["-y", "genesis402-mcp"]
    }
  }
}
```

That configuration can browse the catalog and see prices, and cannot spend anything.

To let it pay:

```jsonc
{
  "mcpServers": {
    "genesis402": {
      "command": "npx",
      "args": ["-y", "genesis402-mcp"],
      "env": {
        "GENESIS402_LIVE": "1",
        "GENESIS402_PAYER_KEY": "0x<a funding key you are willing to spend from>",
        "GENESIS402_MAX_USD": "0.05"
      }
    }
  }
}
```

Use a dedicated key holding a few dollars of USDC on Base, never your main wallet.
A call priced above `GENESIS402_MAX_USD` is refused, not paid; `examiner-dossier` costs $0.75 and needs
`GENESIS402_MAX_USD=0.75`.

### Pay from a prepaid credit (no wallet, no key)

A Genesis402 credit is a prepaid balance on the rail, drawn down per call. You get one by buying a
credit pack (`credits-5` or `credits-25` in the catalog, paid once with x402) or from UnyKorn for a
card purchase. It comes as a bearer token (`g402c_…`), shown once. Give it to the server instead of a key:

```jsonc
{
  "mcpServers": {
    "genesis402": {
      "command": "npx",
      "args": ["-y", "genesis402-mcp"],
      "env": {
        "GENESIS402_LIVE": "1",
        "GENESIS402_CREDIT_TOKEN": "g402c_<your credit token>",
        "GENESIS402_MAX_USD": "0.05"
      }
    }
  }
}
```

How it behaves:

- Every paid call still asks the rail for the price first (free). The result shows that quote (`price`),
  `paid_with: "credit"` and the remaining balance the rail reported (`credits.balance_usd`).
- The token is sent only to the rail, as the `X-Genesis402-Credit` header. It is never logged and never
  appears in a result. Keep it secret: anyone holding it can spend the balance.
- A quote above `GENESIS402_MAX_USD` is refused before the token is sent.
- If the rail does not recognise the token, the balance is below the price, or the rail's credit store is
  down, nothing is debited: the call returns the usual x402 `PaymentRequired` quote with a `credit` block
  that says why (`rejected`, `insufficient`, `unavailable`) and `credit.top_up` links to the rail's credit
  packs. With both a credit and a key configured, a refused credit does not fall through to the key.
- If the rail does not answer after the credit call left, the result says `paid: "unknown"` with
  `recovery.balance_url`: check the balance (free, same header) before paying another way. The rail puts
  a failed draw back on the balance by itself.
- The rail's free first call (see below) is not given to credit callers.
- Library use: `createServer({ creditToken, creditMaxUsd })`; `creditFromEnv()` reads the two variables.

### Free first call

Some endpoints give each wallet its first call free (the rail records it as a `sample`, never as a sale).
When the rail answers a paid tool that way, the result is labelled `mode: "SAMPLE"`, `paid: false`,
`sample: true`, with no settlement and no `_meta["x402/payment-response"]`. Nothing was charged: the rail
read the signed authorization and did not submit it. A tool says "first call free" in its description only
when the rail's discovery document flags that endpoint.

## Tools (23)

Each paid tool's description carries its live price, read from the rail's
`/.well-known/x402` manifest at startup, so a price change on the rail never leaves this
client advertising a stale number.

| Tool | Cost | What it does |
|---|---|---|
| `genesis402_catalog` | free | Every endpoint with price, title, path and parameters. Call first. |
| `genesis402_receipt` | free | A paid-call receipt by id from the public receipts feed. |
| `genesis402_call` | per endpoint | Call any endpoint in the catalog by name. |
| `genesis402_wallet_brief` | paid | Wallet risk signals in one call: public sanctions-list check, 10-chain scan, activity and summary, with an evidence hash. |
| `genesis402_token_brief` | paid | Token pre-trade check: metadata, price, holder concentration, source verification, sanctions-list signal. |
| `genesis402_screen_sanctions` | paid | Public-data sanctions-list signal: OFAC SDN digital-currency entries and community blocklists. |
| `genesis402_multi_chain_scan` | paid | One call across 10 EVM chains for a single address. |
| `genesis402_defi_yields` | paid | DeFi yields from 15,000+ pools, filterable by chain, protocol, token, stablecoin-only and minimum TVL. |
| `genesis402_market_snapshot` | paid | Price with 24h and 7d change for the major coins, or up to 25 you name, in one call. |
| `genesis402_sec_financials` | paid | As-reported fundamentals for a US public company from SEC XBRL. |
| `genesis402_email_check` | paid | Email/domain deliverability: MX, provider, SPF, DMARC, disposable flag. |
| `genesis402_whois` | paid | Domain registrar, age, expiry, status and nameservers via RDAP. |
| `genesis402_extract_json` | paid | Extract your fields from any text as JSON; missing fields are null, never invented. |
| `genesis402_web_extract` | paid | Any public web page as clean text, title, headings and links. |
| `genesis402_prove` | paid | A signed Ed25519 receipt binding your SHA-256 digest (or text) to a settled payment. |
| `genesis402_verdict` | paid, price shown before you pay | An independent verdict (clear / caution / block / unknown) with a score from 0 to 100, reasons, named sources and a signed receipt, for one address, contract, agent, domain or transaction (`POST /v1/verdict`). Not legal advice; not a sanctions clearance; a screening signal for your own decision. Answers "not available yet" until the rail serves the endpoint. |
| `genesis402_summarize` | paid | Summary of text you supply: paragraph, bullets or TL;DR, 20 to 400 words. |
| `genesis402_answer_from_text` | paid | One answer from your document plus a supporting quote the rail verifies is in the text. |
| `genesis402_translate` | paid | Translation into any major language; names, numbers and formatting preserved. |
| `genesis402_paper_search` | paid | OpenAlex scholarly search, by relevance or most-cited, with open-access links. |

## How a paid call works

1. **Free validation.** Parameters go to the rail's free `/__validate` first. Bad input is
   refused before a quote is even requested.
2. **Free price.** An unpaid call returns an x402 `PaymentRequired` tool error with the price.
3. **Payment**: your own x402 MCP client retries with `_meta["x402/payment"]`; or, in local live
   mode only and only under your cap, this server pays through the standard x402 v2 client, or draws
   the configured prepaid credit.
4. **Result and receipt.** A signed receipt for every paid call, listed on the rail's public
   [receipts feed](https://twin.unykorn.org/receipts).

One payment buys exactly one execution; re-presenting it returns 409.

## Limits, stated plainly

- Risk and sanctions results are automated heuristic signals from public data. They are not
  KYC, not a compliance determination, and not legal advice. Absence from every list is not a
  clearance.
- `prove` records a claim; it does not evaluate it. The receipt chain is **not externally
  anchored**: a valid receipt shows the rail issued it and has not altered it, not that the
  rail could not have back-dated its own chain.

## Environment

| Variable | Default | Meaning |
|---|---|---|
| `GENESIS402_ORIGIN` | `https://twin.unykorn.org` | Rail origin. |
| `GENESIS402_LIVE` | unset | `1` enables payment. Anything else is quote-only. |
| `GENESIS402_PAYER_KEY` | unset | Private key that funds calls over x402. Live mode needs this or a credit token. |
| `GENESIS402_CREDIT_TOKEN` | unset | Prepaid Genesis402 credit token (`g402c_…`), drawn per call under the cap. Live mode needs this or a key. Sent only to the rail, never shown. |
| `GENESIS402_MAX_USD` | `0.25` | Hard cap per call, checked against the quote and again when signing. Quotes above it are refused; a zero, negative or non-numeric value keeps the server quote-only. |
| `GENESIS402_QUOTE_STYLE` | unset | `legacy` answers an unpaid call with the 0.3.x success result (`mode: "QUOTE_ONLY"`) instead of the x402 `PaymentRequired` tool error. |

## Community

Questions, feedback and a free counterparty report (`/check`): [UnyKorn Discord](https://discord.gg/qqH42PswDd).

## Testing

```bash
node smoke.mjs      # read-only checks against the live rail; never pays
node boot-test.mjs  # boots over stdio and lists the tools a client would see
```

UnyKorn LLC (Wyoming). MIT licensed. Changes: [CHANGELOG](https://github.com/FTHTrading/genesis402-agent-kit/blob/main/mcp/CHANGELOG.md).
Discovery: [`/.well-known/x402`](https://twin.unykorn.org/.well-known/x402) ·
Receipts: [`/receipts`](https://twin.unykorn.org/receipts)
