#!/usr/bin/env python3
"""Genesis402 Python Quickstart: Upfront HTTP 402 Quote + Sample Receipt Inspection ($0 spent)."""
import base64
import json
import os
import urllib.error
import urllib.request

RAIL = "https://twin.unykorn.org"
MAX_MICRO_USDC = int(round(float(os.environ.get("GENESIS402_MAX_USD", "0.25")) * 1_000_000))
UA = "genesis402-python-quickstart/1.0"


def get_quote(path: str) -> dict:
    req = urllib.request.Request(f"{RAIL}{path}", headers={"User-Agent": UA})
    try:
        urllib.request.urlopen(req, timeout=10)
        raise RuntimeError("Expected HTTP 402 Payment Required")
    except urllib.error.HTTPError as err:
        if err.code != 402:
            raise
        pr_b64 = err.headers.get("payment-required")
        challenge = json.loads(base64.b64decode(pr_b64 + "===").decode("utf-8"))
        base_lane = next(a for a in challenge["accepts"] if a["network"] == "eip155:8453")
        amount_micro = int(base_lane["amount"])
        if amount_micro > MAX_MICRO_USDC:
            raise ValueError(f"Quoted {amount_micro} micro-USDC exceeds cap {MAX_MICRO_USDC}")
        return {
            "mode": "QUOTE_ONLY",
            "resource": challenge["resource"]["url"],
            "amount_micro_usdc": amount_micro,
            "price_usd": amount_micro / 1_000_000,
            "pay_to": base_lane["payTo"],
            "x402_version": challenge["x402Version"],
        }


if __name__ == "__main__":
    print(json.dumps(get_quote("/price/bitcoin"), indent=2))
