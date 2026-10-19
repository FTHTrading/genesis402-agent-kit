FORGE-CLASS: entity=UnyKorn LLC sec=HIGH claims=REGULATED custody=NONE hearth=NONE chain=READ surface=PUBLIC

# Task mcp-040 brief: genesis402-mcp 0.4.0, a release an agent can pay us through

Date: 2026-10-19. Branch `feat/x402-mcp-payments` (HEAD at start `28e137a`). Dispatched by the session
"System status and downtime check" (local_d57e064a) under Kevan's 2026-10-19 direction "get money coming in from x402"
and the approved Verdict plan Phase A. Routing verdict: FULL FORGE (`sec=HIGH`: a bearer token that spends money;
`claims=REGULATED`: the verdict tool's public wording; `surface=PUBLIC`: an npm package).

## What / why

The 2026-10-10 revenue forensics found that installers of the MCP cannot pay: the local server needs a raw private
key plus Base USDC, and the rail's prepaid credit (bought by card) could not be presented from the MCP at all. 0.4.0
adds the credit path, labels the rail's free first call honestly, and adds the Verdict tool, on top of the 34 commits
of x402 MCP-transport work already on this branch.

## In scope

1. Credit token: `GENESIS402_CREDIT_TOKEN` + `createServer({ creditToken, creditMaxUsd })`, sent as the header the
   rail reads (`X-Genesis402-Credit`, from `_ops_credits.cjs` and `_ops_credits_http_test.cjs`). Quote first; token
   never logged or echoed; a missing/rejected token falls back to the 402 quote-and-stop with top-up links only.
2. x402 USDC path unchanged; both paths covered offline against the fake rail.
3. Free sample: a `sample`-class answer is labelled a sample and never counted as a sale.
4. New tool for `POST /v1/verdict` (`{subject:{type,value,chain}}`), ADR-0022 wording only, no price text, no
   `anchor`, graceful 404.
5. 0.4.0 in package.json, CHANGELOG, README, release checklist in `task-mcp-040-report.md`.
6. Claims gate over `mcp/`.

## Out of scope

npm publish, the hosted MCP on the rail, pushes to shared branches, a per-call credit token for the hosted server,
the rail's discovery flag for the free first call (rail repo), the ADR-0022 approval itself (F-19-2, Kevan + counsel).

## Acceptance criteria

1. Offline suite green including the new tests, with RED watched first for each item.
2. `npm pack --dry-run` builds `genesis402-mcp-0.4.0.tgz`; nothing published.
3. The credit token appears in no log and no result (test with a marker token).
4. A sample result carries `paid: false`, `sample: true`, no `_meta["x402/payment-response"]`.
5. The verdict tool description contains only ADR-0022 approved strings and no price.
6. Claims-gate grep: no forbidden word outside the approved negations, in the files touched.

## Security properties (reviewer exercises them)

- The token leaves this process only in `X-Genesis402-Credit` to `GENESIS402_ORIGIN`, never across a redirect
  (`redirect: "manual"` on every rail request, inherited).
- A rejected credit never triggers a signing key (test: payer + credit, credit 401, zero signatures).
- No answer after the credit call left is never answered with a `PaymentRequired` (an auto-paying client must not
  pay twice).

## Test plan

RED: `mcp/test/credit-token.test.mjs`, `free-sample.test.mjs`, `verdict-tool.test.mjs`, `claims-gate.test.mjs`
written and run against 0.3.10 code (29 of 31 fail). GREEN: `npm run test:offline` whole suite. Smoke: the existing
live-rail dry run (`node mcp/staging/run-staging.mjs`, free requests only, no signing).
