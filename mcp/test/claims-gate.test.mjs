// 0.4.0 item 6: claims gate over the whole mcp/ folder (source, docs, package metadata; not node_modules, not the
// recorded manifest fixture). FORBIDDEN strings from ADR-0022 (DRAFT, dispatch 2026-10-19) and ADR-0002, as whole
// words, case-insensitive. The only tolerated occurrences are the negations ADR-0022 approves verbatim
// ("not a sanctions clearance" / the older "not a clearance"), the historical CHANGELOG line about ADR-approved
// wording (0.3.1, not re-written), the MIT "licensed" in the README footer (a software licence, not a regulatory
// claim), and the scholarly-search example query "zero-knowledge proof rollups" (a paper topic, not a claim about us).
import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const TERMS = ["guaranteed", "insured", "licensed", "certified", "approved", "compliant", "clearance", "cleared", "regulated", "bank-grade", "risk-free", "secured by bitcoin", "backed by bitcoin", "zero-knowledge", "bitgo", "troptions", "unykorn 7777"];
const RE = new RegExp("\\b(" + TERMS.map((t) => t.replace(/[-\s]/g, "[-\\s]")).join("|") + ")\\b", "gi");
const ALLOWED = [
  /not a sanctions clearance/i,
  /is not a\s+clearance/i,
  /not a clearance/i,
  /ADR-approved wording/,
  /MIT licensed/,
  /zero-knowledge proof rollups/
];

function* files(dir) {
  for (const e of readdirSync(dir)) {
    if (e === "node_modules" || e === "fixtures" || e.startsWith(".")) continue;
    const p = join(dir, e);
    if (statSync(p).isDirectory()) yield* files(p);
    else if (/\.(mjs|md|json|ts|yml|yaml)$/.test(e)) yield p;
  }
}

test("mcp/: no forbidden claim word outside the approved negations", () => {
  const hits = [];
  for (const f of files(ROOT)) {
    if (f.endsWith("claims-gate.test.mjs") || f.endsWith("verdict-tool.test.mjs")) continue; // the gate's own word lists
    const lines = readFileSync(f, "utf8").split("\n");
    lines.forEach((line, i) => {
      // Collapse "x\n  clearance" soft wraps: check the line plus its predecessor's tail for the allowed negation.
      const ctx = (i ? lines[i - 1].slice(-40) + " " : "") + line;
      for (const m of line.matchAll(RE)) {
        if (ALLOWED.some((a) => a.test(ctx))) continue;
        hits.push(`${f.slice(ROOT.length)}:${i + 1}: "${m[0]}" in: ${line.trim().slice(0, 140)}`);
      }
    });
  }
  assert.deepEqual(hits, [], "forbidden claim words:\n" + hits.join("\n"));
});
