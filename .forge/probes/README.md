# Phase 4 reviewer probes (task 30), kept as evidence

These are the reviewers' raw scratch files, moved here so the `mcp/test/*.test.mjs` glob stays clean.
They are NOT run by `npm run test:offline`, and their relative imports no longer resolve from this folder.

- `review-A/`: Reviewer A's loopback probes. Tests named `FINDING` asserted the then-current, unsafe behaviour.
- `review-B/`: Reviewer B's real-rail-shape probes (copied from the detached worktree `g402kit-reviewB`).

Every finding they reproduce is now covered by a committed test that asserts the SAFE behaviour; see
`.forge/task-30-fixes-report.md` for the finding -> commit -> test table.
