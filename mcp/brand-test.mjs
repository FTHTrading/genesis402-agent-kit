import fs from "node:fs";
import assert from "node:assert/strict";
import { AUDIT_URL, BRAND, MCP_URL, SERVER_NAME, SUPPORT_EMAIL } from "./core.mjs";

const readJson = (path) => JSON.parse(fs.readFileSync(path, "utf8"));
const pkg = readJson("./package.json");
const server = readJson("./server.json");
const publisher = server._meta?.["io.modelcontextprotocol.registry/publisher-provided"];
const rootReadme = fs.readFileSync("../README.md", "utf8");
const packageReadme = fs.readFileSync("./README.md", "utf8");

assert.equal(BRAND, "Genesis402 by UnyKorn LLC");
assert.equal(SERVER_NAME, server.name);
assert.equal(pkg.mcpName, server.name);
assert.equal(pkg.homepage, AUDIT_URL);
assert.equal(pkg.author.name, "UnyKorn LLC");
assert.equal(pkg.author.email, SUPPORT_EMAIL);
assert.equal(server.title, BRAND);
assert.equal(server.websiteUrl, AUDIT_URL);
assert.ok(server.description.length <= 100);
assert.ok(server.remotes.some((remote) => remote.type === "streamable-http" && remote.url === MCP_URL));
assert.equal(publisher.operator.name, "UnyKorn LLC");
assert.equal(publisher.operator.support_email, SUPPORT_EMAIL);
assert.equal(publisher.official_mcp_endpoint, MCP_URL);
assert.equal(publisher.audit_portal, AUDIT_URL);
assert.match(rootReadme, /Other projects.*similar names.*unrelated/i);
assert.match(packageReadme, /Other projects.*similar names.*unrelated/i);
for (const text of [pkg.description, rootReadme, packageReadme, JSON.stringify(publisher)]) {
  assert.ok(text.includes(MCP_URL), "canonical MCP URL is missing");
  assert.ok(text.includes(AUDIT_URL), "audit URL is missing");
  assert.ok(text.includes(SUPPORT_EMAIL), "support email is missing");
}
assert.equal(server.packages[0].environmentVariables.find((item) => item.name === "GENESIS402_MAX_USD").default, "0.25");
assert.ok(pkg.description.includes("custom x402/MPP"));

console.log("Brand and registry metadata are consistent and disambiguated.");
