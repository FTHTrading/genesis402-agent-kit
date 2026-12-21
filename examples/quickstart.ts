// Genesis402 TypeScript Quickstart: Free Quote + Capped Paid Call Architecture
// Run read-only quote check immediately with Node 20+: npx tsx quickstart.ts

const RAIL = "https://twin.unykorn.org";
const MAX_USD = Number(process.env.GENESIS402_MAX_USD ?? "0.25");

interface X402Accept {
  scheme: string;
  network: string;
  amount: string;
  payTo: string;
  asset: string;
}

async function quoteEndpoint(path: string) {
  const res = await fetch(`${RAIL}${path}`);
  if (res.status !== 402) {
    throw new Error(`Expected HTTP 402 quote, got ${res.status}`);
  }
  const encoded = res.headers.get("payment-required");
  if (!encoded) throw new Error("Missing payment-required header");
  const challenge = JSON.parse(Buffer.from(encoded, "base64").toString("utf8"));
  const baseLane: X402Accept | undefined = challenge.accepts.find(
    (a: X402Accept) => a.network === "eip155:8453"
  );
  if (!baseLane) throw new Error("Base USDC lane not listed");

  // Integer micro-USDC comparison (1 USD = 1_000_000 micro-USDC)
  const quotedMicroUsdc = BigInt(baseLane.amount);
  const maxMicroUsdc = BigInt(Math.round(MAX_USD * 1_000_000));
  if (quotedMicroUsdc > maxMicroUsdc) {
    throw new Error(`Quote ${quotedMicroUsdc} micro-USDC exceeds cap ${maxMicroUsdc}`);
  }

  console.log({
    mode: "QUOTE_ONLY",
    endpoint: `${RAIL}${path}`,
    network: baseLane.network,
    price_usd: Number(quotedMicroUsdc) / 1_000_000,
    pay_to: baseLane.payTo,
    seller_agent_erc8004: challenge.seller?.agent_id ?? 95721,
  });
}

quoteEndpoint("/price/bitcoin").catch((err) => {
  console.error(err);
  process.exit(1);
});
