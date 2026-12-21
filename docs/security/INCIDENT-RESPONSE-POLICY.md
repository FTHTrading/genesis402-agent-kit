# Genesis402 Guardian Monitoring & Public Incident Policy

1. **5-Minute Automated Route Sweeps:** The Genesis402 rail guardian probes all advertised routes every 300 seconds (`cycle_ms: 300000`) and publishes raw JSON state at `https://twin.unykorn.org/status` and human summaries at `https://genesis402.com/status/`.
2. **No Silent Zeros:** If an upstream data source fails or times out, the endpoint returns an explicit HTTP error rather than synthetic or empty results.
3. **Automatic `$0` Make-Good Redelivery:** If a caller's USDC payment settles on-chain but upstream delivery fails, the settlement is recorded as `owed` and re-delivered at `$0` when the caller retries with the original payment reference.
4. **48-Hour On-Chain Reconciliation:** Every 4 hours, the guardian reconciles on-chain treasury and specialist-agent wallet inflows over a trailing 48-hour window (`inflows_without_receipt`) and flags any discrepancy publicly in `incidents_24h`.
