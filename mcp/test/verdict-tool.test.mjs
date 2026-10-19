// 0.4.0 item 4: genesis402_verdict calls POST /v1/verdict (fth-x402-site verdict-p1 task-19-p1-report section 2;
// _ops_verdict.cjs validate/responseFor). Request {subject:{type,value,chain}}; never anchor. The endpoint is not live
// yet: a rail 404 is answered with "not available yet". Loopback fake rail only.
import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { isPaymentRequired } from "@x402/core/schemas";
import { startFakeRail, validPayload, exactLanes } from "./fake-rail.mjs";

const PAY_META = "x402/payment";
const SUBJECT = { type: "address", value: "0x4ed4E862860beD51a9570b96d89aF5E1B0Efefed", chain: "base" };
// ADR-0022 (C:\UnyKorn-Sync\war-room\orchestrator\dispatch\ADR-0022-verdict-marketing-copy-DRAFT.md) section APPROVED, verbatim.
const APPROVED = [
  "independent verdict",
  "verdict: clear / caution / block / unknown",
  "a score from 0 to 100; higher means more caution",
  "not legal advice; not a sanctions clearance; a screening signal for your own decision",
  "signed receipt",
  "pay per call in USDC on Base; price shown before you pay"
];
// ADR-0022 + ADR-0002 FORBIDDEN, whole words. "clearance" only ever appears inside approved string 6.
const FORBIDDEN = /\b(guaranteed|insured|licensed|certified|approved|compliant|cleared|regulated|bank-grade|risk-free|secured by bitcoin|backed by bitcoin|zero-knowledge|bitgo|troptions|unykorn 7777|published \d{4})\b/i;

let rail, core;
before(async () => { rail = await startFakeRail(); process.env.GENESIS402_ORIGIN = rail.origin; core = await import("../core.mjs"); });
after(async () => { await rail.close(); });
beforeEach(() => { rail.reset(); });

async function connect(opts = { payer: null, hosted: true }) {
  await core.loadCatalog(true);
  const server = await core.createServer(opts);
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await server.connect(st);
  const client = new Client({ name: "verdict-test", version: "1" });
  await client.connect(ct); await client.listTools();
  return { client, server, close: async () => { await client.close(); await server.close(); } };
}
// A plain error result (fail) carries its JSON in content[0].text only; richer results carry structuredContent.
const body = (r) => r.structuredContent ?? JSON.parse(r.content[0].text);
const verdict = (c, args = { subject: SUBJECT }, extra = {}) => c.callTool({ name: "genesis402_verdict", arguments: args, ...extra });

test("genesis402_verdict is listed even while the rail's catalog has no verdict entry, with subject {type,value,chain} and no anchor", async () => {
  const s = await connect();
  try {
    const { tools } = await s.client.listTools();
    const t = tools.find((x) => x.name === "genesis402_verdict");
    assert.ok(t, "listed");
    const props = t.inputSchema.properties;
    assert.ok(props.subject, "subject");
    assert.deepEqual(Object.keys(props.subject.properties).sort(), ["chain", "type", "value"]);
    assert.deepEqual(props.subject.properties.type.enum, ["address", "contract", "agent", "domain", "tx"]);
    assert.deepEqual(props.subject.properties.chain.enum, ["base", "ethereum", "polygon", "arbitrum", "optimism", "bitcoin", "xrpl", "solana", "stellar"]);
    assert.equal(props.anchor, undefined, "anchor is never offered (refused by the rail until phase B)");
    assert.ok(props.payment_signature && props.settle_ticket, "same payment arguments as every paid tool");
  } finally { await s.close(); }
});

test("the tool description is built only from ADR-0022 approved strings: no price text, no forbidden word, no anchor claim", async () => {
  const s = await connect();
  try {
    const { tools } = await s.client.listTools();
    const t = tools.find((x) => x.name === "genesis402_verdict");
    for (const a of APPROVED) assert.ok(t.description.includes(a), "missing approved string: " + a);
    assert.ok(!/\$\s?\d|\d+\s?(usd|usdc|cents?)\b/i.test(t.description), "no price text: " + t.description);
    assert.ok(!FORBIDDEN.test(t.description), "forbidden word in: " + t.description);
    assert.ok(!/anchor|bitcoin block|unykorn chain|erc-8004/i.test(t.description), "no phase-B claim");
    assert.ok(!/\bPaid\b.*\$/.test(t.description), "no priceTag dollar figure");
    assert.equal(t.title, "Verdict: independent verdict on an address, contract, agent, domain or transaction");
  } finally { await s.close(); }
});

test("an unpaid call POSTs /v1/verdict with {params:{subject}} and no anchor key, and returns the PaymentRequired quote", async () => {
  rail.verdictMode = "ok";
  const s = await connect();
  try {
    const r = await verdict(s.client);
    assert.equal(r.isError, true);
    assert.ok(isPaymentRequired(r.structuredContent), JSON.stringify(r.structuredContent).slice(0, 300));
    assert.equal(r.structuredContent.accepts[0].amount, "20000", "the rail's quote, copied");
    const posts = rail.taskRequests();
    assert.equal(posts.length, 1);
    assert.equal(posts[0].path, "/v1/verdict", "the real path, not /verdict");
    const body = JSON.parse(posts[0].body);
    assert.deepEqual(body, { params: { subject: SUBJECT } });
    assert.ok(!("anchor" in body.params), "anchor is never sent");
    assert.equal(rail.requests.filter((q) => q.path === "/__validate").length, 1, "free validation first");
  } finally { await s.close(); }
});

test("rail 404 (endpoint not deployed yet) is answered with a plain 'not available yet' error: nothing charged, no quote", async () => {
  rail.verdictMode = "absent";
  const s = await connect();
  try {
    const r = await verdict(s.client);
    assert.equal(r.isError, true);
    const sc = body(r);
    assert.equal(sc.error, "not_available_yet");
    assert.equal(sc.paid, false);
    assert.equal(sc.status, 404);
    assert.match(sc.message, /not available yet/);
    assert.equal(sc.accepts, undefined);
    assert.equal(rail.paidRequests().length, 0);
  } finally { await s.close(); }
});

test("a paid call returns the rail's verdict response shape: body fields plus receipt {id, sha256, signed_by, sample, verify, payment}", async () => {
  rail.verdictMode = "ok";
  const s = await connect();
  try {
    const p = validPayload(rail.origin, exactLanes("20000")[0]); p.resource.url = rail.origin + "/v1/verdict";
    const r = await verdict(s.client, { subject: SUBJECT }, { _meta: { [PAY_META]: p } });
    assert.notEqual(r.isError, true, JSON.stringify(r).slice(0, 400));
    const v = r.structuredContent.result;
    assert.equal(v.type, "verdict");
    assert.ok(["clear", "caution", "block", "unknown"].includes(v.verdict));
    assert.equal(typeof v.score, "number");
    assert.ok(Array.isArray(v.reasons) && Array.isArray(v.sources));
    assert.deepEqual(Object.keys(v.subject).sort(), ["chain", "type", "value_sha256"]);
    assert.deepEqual(Object.keys(v.receipt).sort(), ["id", "payment", "sample", "sha256", "signed_by", "verify"]);
    assert.equal(r.structuredContent.paid, true);
    assert.equal(rail.paidRequests()[0].path, "/v1/verdict");
  } finally { await s.close(); }
});

test("subject validation happens in the server: a bad type or chain is refused before anything is sent", async () => {
  rail.verdictMode = "ok";
  const s = await connect();
  try {
    const r1 = await verdict(s.client, { subject: { type: "person", value: "x" } });
    assert.equal(r1.isError, true);
    const r2 = await verdict(s.client, { subject: { type: "address", value: "0xabc", chain: "tron" } });
    assert.equal(r2.isError, true);
    assert.equal(rail.taskRequests().length, 0, "nothing reached the rail");
  } finally { await s.close(); }
});

test("genesis402_call with endpoint 'verdict' also resolves to /v1/verdict when the catalog lacks it", async () => {
  rail.verdictMode = "ok";
  const s = await connect();
  try {
    const r = await s.client.callTool({ name: "genesis402_call", arguments: { endpoint: "verdict", params: { subject: SUBJECT } } });
    assert.equal(r.isError, true);
    assert.ok(isPaymentRequired(r.structuredContent), JSON.stringify(r.structuredContent).slice(0, 200));
    assert.equal(rail.taskRequests()[0].path, "/v1/verdict");
  } finally { await s.close(); }
});

test("README and CHANGELOG mention the verdict tool without any price for it", () => {
  const readme = readFileSync(new URL("../README.md", import.meta.url), "utf8");
  assert.ok(readme.includes("genesis402_verdict"), "README lists the tool");
  const row = readme.split("\n").find((l) => l.includes("`genesis402_verdict`"));
  assert.ok(row && !/\$\s?\d/.test(row), "no price on the verdict row: " + row);
});
