// Review A M-8 (GENESIS402_ORIGIN must be https unless loopback) and review A I-3 / review B minor (exact pins on
// the payment path). Offline: core.mjs makes no network call at import time.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const cwd = fileURLToPath(new URL("..", import.meta.url));
const importWith = (origin) => {
  const env = { ...process.env, GENESIS402_ORIGIN: origin };
  delete env.GENESIS402_LIVE; delete env.GENESIS402_PAYER_KEY;
  return spawnSync(process.execPath, ["--input-type=module", "-e", "await import('./core.mjs'); console.log('IMPORTED');"], { cwd, env, encoding: "utf8", timeout: 20000 });
};

for (const origin of ["http://example.com", "http://twin.unykorn.org", "http://10.0.0.5:8080", "ftp://example.com"]) {
  test(`GENESIS402_ORIGIN=${origin} is refused at startup (payment headers never go out in cleartext)`, () => {
    const r = importWith(origin);
    assert.notEqual(r.status, 0, r.stdout);
    assert.ok(!r.stdout.includes("IMPORTED"));
    assert.match(r.stderr, /GENESIS402_ORIGIN must use https/);
  });
}
for (const origin of ["https://twin.unykorn.org", "http://127.0.0.1:9", "http://localhost:9", "http://[::1]:9"]) {
  test(`GENESIS402_ORIGIN=${origin} is accepted`, () => {
    const r = importWith(origin);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /IMPORTED/);
  });
}

const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
const lock = JSON.parse(readFileSync(new URL("../package-lock.json", import.meta.url), "utf8"));
const EXACT = { "@x402/core": "2.26.0", "@x402/fetch": "2.26.0", "@x402/evm": "2.26.0", "@modelcontextprotocol/sdk": "1.30.0" };

test("payment-path dependencies are exact pins at the versions the tests ran against", () => {
  for (const [name, version] of Object.entries(EXACT)) {
    assert.equal(pkg.dependencies[name], version, `${name} must be pinned exactly (no ~ or ^)`);
    assert.equal(lock.packages[""].dependencies[name], version, `${name}: lockfile root agrees`);
    assert.equal(lock.packages[`node_modules/${name}`].version, version, `${name}: lockfile resolves to ${version}`);
  }
  assert.equal(pkg.devDependencies["@x402/mcp"], "2.26.0");
  assert.equal(lock.packages[""].devDependencies["@x402/mcp"], "2.26.0");
  assert.equal(lock.packages["node_modules/@x402/mcp"].version, "2.26.0");
});

test("@modelcontextprotocol/sdk resolves to 1.30.x and only one copy of @x402/core is installed", () => {
  assert.match(lock.packages["node_modules/@modelcontextprotocol/sdk"].version, /^1\.30\./);
  const cores = Object.keys(lock.packages).filter((k) => k.endsWith("node_modules/@x402/core"));
  assert.deepEqual(cores, ["node_modules/@x402/core"], "a nested second @x402/core would mean two schema versions in one process");
});

// Re-review M-9: viem signs (privateKeyToAccount) and zod validates every tool input; npx consumers get no lockfile,
// so every runtime dependency is an exact pin equal to the version the lockfile resolves.
test("every runtime dependency is an exact pin equal to the lockfile's resolved version (viem 2.56.6, zod 3.25.76 included)", () => {
  for (const [name, spec] of Object.entries(pkg.dependencies)) {
    assert.match(spec, /^\d+\.\d+\.\d+$/, `${name}: "${spec}" is not an exact version`);
    assert.equal(lock.packages[`node_modules/${name}`].version, spec, `${name}: lockfile resolves ${lock.packages[`node_modules/${name}`].version}`);
    assert.equal(lock.packages[""].dependencies[name], spec, `${name}: lockfile root agrees`);
  }
  assert.equal(pkg.dependencies.viem, "2.56.6");
  assert.equal(pkg.dependencies.zod, "3.25.76");
});
