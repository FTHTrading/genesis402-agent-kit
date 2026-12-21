#!/usr/bin/env bash
# Genesis402 Under-2-Minute Zero-Cost curl Quickstart (No account, no API key, $0 spent)
set -euo pipefail

echo "1. Checking live rail health (360+ endpoints, 5-minute guardian)..."
curl -sS https://twin.unykorn.org/status | head -c 320 && echo -e "\n"

echo "2. Requesting an upfront HTTP 402 price quote (x402 v2 + MPP headers, $0 charged)..."
curl -sSI https://twin.unykorn.org/price/bitcoin | grep -iE "^(HTTP/|payment-required:|www-authenticate:)"

echo -e "\n3. Fetching sample Ed25519-signed receipt and published verification keys..."
curl -sS https://twin.unykorn.org/prove/keys | head -c 260 && echo -e "\n"
curl -sS https://twin.unykorn.org/receipts/sample | head -c 340 && echo -e "\n"
