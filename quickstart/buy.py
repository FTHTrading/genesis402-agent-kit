"""Buy one Genesis402 call from Python.

  pip install "x402[httpx,evm]" eth-account xrpl-py
  python buy.py genesis-sim '{"n":20,"epochs":20}'                       # quote only
  PAYER_KEY=0x... LIVE=1 python buy.py genesis-sim '{"n":20,"epochs":20}' # $0.25 USDC on Base
  XRPL_SEED=s... LIVE=1 RAIL=xrpl python buy.py genesis-sim '{"n":20}'   # 0.05 XRP on XRPL
"""
import asyncio, base64, json, os, sys

import httpx

ORIGIN = os.getenv("ORIGIN", "https://twin.unykorn.org")
task = sys.argv[1] if len(sys.argv) > 1 else "genesis-sim"
params = json.loads(sys.argv[2]) if len(sys.argv) > 2 else {}
URL = f"{ORIGIN}/{task}"
BODY = {"params": params}


BASE_USDC = "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913"
MAYBE_PAID = "The payment may already have been taken: do not pay again."


def payable(a: dict) -> bool:
    """A Base USDC lane this script can sign, valid for at most 10 minutes."""
    extra, seconds = a.get("extra") or {}, a.get("maxTimeoutSeconds")
    return (
        a.get("network") == "eip155:8453" and a.get("scheme") == "exact" and str(a.get("asset")).lower() == BASE_USDC
        and extra.get("paymentFlow", "authorization") == "authorization" and extra.get("assetTransferMethod", "eip3009") == "eip3009"
        and type(seconds) is int and 0 < seconds <= 600
    )


async def main() -> None:
    async with httpx.AsyncClient(timeout=60) as http:
        probe = await http.post(URL, json=BODY)
    if probe.status_code != 402:
        print(probe.status_code, probe.text)
        return
    challenge = json.loads(base64.b64decode(probe.headers["payment-required"]))
    base = next((a for a in challenge["accepts"] if payable(a)), None)
    xrp = next((a for a in challenge["accepts"] if a["network"] == "xrpl:mainnet"), None)
    print("402 challenge:", {"base_usdc": base and int(base["amount"]) / 1e6, "base_payee": base and base["payTo"], "xrpl_xrp": xrp and int(xrp["amount"]) / 1e6})
    if os.getenv("LIVE") != "1":
        print("Quote only. Set LIVE=1 plus PAYER_KEY (Base) or XRPL_SEED with RAIL=xrpl to pay.")
        return

    if os.getenv("RAIL") == "xrpl":
        if xrp is None:
            raise SystemExit("no XRPL price offered")
        # XRPL is pay-first: submit the payment, then present the validated tx hash.
        from xrpl.asyncio.clients import AsyncWebsocketClient
        from xrpl.asyncio.transaction import submit_and_wait
        from xrpl.models.transactions import Memo, Payment
        from xrpl.utils import xrp_to_drops
        from xrpl.wallet import Wallet

        # Cap the XRP spend (default 0.1 XRP = 100000 drops); the rail quotes a flat 0.05 XRP.
        max_drops = int(os.getenv("MAX_XRP_DROPS", "100000"))
        if int(xrp["amount"]) > max_drops:
            raise SystemExit(f"XRPL price {xrp['amount']} drops above cap {max_drops}")
        wallet = Wallet.from_seed(os.environ["XRPL_SEED"])
        async with AsyncWebsocketClient("wss://xrplcluster.com") as client:
            # memo = sha256(nonce) binds the payment to this challenge
            memo = Memo(memo_data=xrp["extra"]["memo_sha256"].upper())
            tx = await submit_and_wait(Payment(account=wallet.address, destination=xrp["payTo"], amount=xrp["amount"], memos=[memo]), client, wallet)
        tx_hash = tx.result["hash"]
        print("XRPL payment validated:", tx_hash)
        async with httpx.AsyncClient(timeout=60) as http:
            res = await http.post(URL, json=BODY, headers={"X-PAYMENT": json.dumps({"network": "xrpl:mainnet", "txHash": tx_hash, "nonce": xrp["extra"]["nonce"]})})
        print(res.status_code, res.text)
        return

    # Base: sign an EIP-3009 authorization for the quoted lane and send it once. httpx does not follow redirects by default.
    if base is None:
        raise SystemExit("no Base USDC price this script can pay")
    if int(base["amount"]) > 250_000:
        raise SystemExit(f"price {base['amount']} above cap 250000")
    from eth_account import Account
    from x402 import x402Client
    from x402.http import x402HTTPClient
    from x402.mechanisms.evm import EthAccountSigner
    from x402.mechanisms.evm.exact.register import register_exact_evm_client

    client = x402Client().set_spend_controls({"max_amount_per_payment": "$0.25"})
    register_exact_evm_client(client, EthAccountSigner(Account.from_key(os.environ["PAYER_KEY"])))
    quoted = base64.b64encode(json.dumps({**challenge, "accepts": [base]}).encode()).decode()
    signature, _ = await x402HTTPClient(client).handle_402_response({"payment-required": quoted}, None, URL)
    try:
        async with httpx.AsyncClient(timeout=50) as http:
            res = await asyncio.wait_for(http.post(URL, json=BODY, headers=signature), 50)
    except (httpx.HTTPError, asyncio.TimeoutError):
        raise SystemExit(f"No answer after the payment was sent. {MAYBE_PAID}")
    print(res.status_code, res.text)
    if not res.is_success:
        raise SystemExit(f"HTTP {res.status_code} after the payment was sent. {MAYBE_PAID}")


asyncio.run(main())
