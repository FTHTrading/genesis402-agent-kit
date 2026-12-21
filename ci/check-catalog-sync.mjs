#!/usr/bin/env node
// Workstream E: Deterministic CI check failing on catalog, OpenAPI, DRY_RUN, or MCP version drift.

const ENDPOINTS = {
  siteOpenApi: 'https://genesis402.com/openapi.json',
  railOpenApi: 'https://twin.unykorn.org/openapi.json',
  railX402: 'https://twin.unykorn.org/.well-known/x402',
  railStatus: 'https://twin.unykorn.org/status',
  hostedMcp: 'https://twin.unykorn.org/mcp',
  npmLatest: 'https://registry.npmjs.org/genesis402-mcp/latest',
};

async function getJson(url) {
  const res = await fetch(url, { headers: { Accept: 'application/json' } });
  if (!res.ok) throw new Error(`${url} returned HTTP ${res.status}`);
  return res.json();
}

async function main() {
  const failures = [];
  const [siteOa, railOa, x402, status, mcp, npmPkg] = await Promise.all([
    getJson(ENDPOINTS.siteOpenApi),
    getJson(ENDPOINTS.railOpenApi),
    getJson(ENDPOINTS.railX402),
    getJson(ENDPOINTS.railStatus),
    getJson(ENDPOINTS.hostedMcp),
    getJson(ENDPOINTS.npmLatest),
  ]);

  if (JSON.stringify(siteOa.info || {}).includes('DRY_RUN')) {
    failures.push('P0 DRIFT: genesis402.com/openapi.json contains DRY_RUN test manifest');
  }
  const sitePaths = Object.keys(siteOa.paths || {}).length;
  const railPaths = Object.keys(railOa.paths || {}).length;
  if (sitePaths !== railPaths) {
    failures.push(`OpenAPI path count drift: genesis402.com (${sitePaths}) !== twin.unykorn.org (${railPaths})`);
  }
  const x402Count = (x402.services || []).length;
  const advertised = status?.endpoints?.advertised;
  if (x402Count !== advertised) {
    failures.push(`Catalog count drift: /.well-known/x402 (${x402Count}) !== /status (${advertised})`);
  }
  const missingMethods = (x402.services || []).filter((s) => !s.method).length;
  if (missingMethods > 0) {
    failures.push(`Bazaar metadata warning: ${missingMethods} services in /.well-known/x402 lack explicit HTTP method`);
  }
  if (mcp.version !== npmPkg.version) {
    failures.push(`MCP version drift: hosted twin.unykorn.org/mcp (${mcp.version}) !== npm (${npmPkg.version})`);
  }

  if (failures.length > 0) {
    console.error('Catalog Sync CI Check FAILED:\n - ' + failures.join('\n - '));
    process.exit(1);
  }
  console.log(`Catalog Sync OK: ${x402Count} services, OpenAPI ${railPaths} paths, MCP v${mcp.version}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
