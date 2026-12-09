// Step 18: post-deploy smoke test for one environment. Needs no secrets and
// prints no secrets. It proves the Worker is up and protected:
//   - POST /mcp without a token is refused with 401 and a WWW-Authenticate
//     header that points at the protected-resource metadata,
//   - the protected-resource metadata names THIS environment's /mcp URL
//     (so tokens are minted for the right audience),
//   - the authorization-server metadata and the JWKS are served.
//
//   node scripts/smoke.mjs https://learn-mcp-step-18-staging.echomcp.workers.dev
//
// Exit code 0 = all checks passed, 1 = at least one failed (CI stops here).
const base = (process.argv[2] ?? "").replace(/\/+$/, "");
if (!/^https:\/\/[a-z0-9.-]+$/.test(base)) {
  console.error("usage: node scripts/smoke.mjs https://<host>");
  process.exit(1);
}

const results = [];
async function check(name, fn) {
  try {
    await fn();
    results.push({ name, ok: true });
    console.log(`PASS  ${name}`);
  } catch (error) {
    results.push({ name, ok: false });
    console.log(`FAIL  ${name}: ${error instanceof Error ? error.message : String(error)}`);
  }
}
function assert(condition, message) {
  if (!condition) throw new Error(message);
}
async function getJson(path) {
  const response = await fetch(`${base}${path}`, { headers: { accept: "application/json" } });
  assert(response.ok, `${path} returned ${response.status}`);
  return response.json();
}

await check("POST /mcp without a token is 401 with WWW-Authenticate", async () => {
  const response = await fetch(`${base}/mcp`, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
  });
  assert(response.status === 401, `expected 401, got ${response.status}`);
  const header = response.headers.get("www-authenticate") ?? "";
  assert(header.includes("resource_metadata"), "WWW-Authenticate has no resource_metadata");
});

await check("protected-resource metadata names this environment's /mcp", async () => {
  const meta = await getJson("/.well-known/oauth-protected-resource/mcp");
  assert(meta.resource === `${base}/mcp`, `resource is ${meta.resource}, expected ${base}/mcp`);
  assert(Array.isArray(meta.authorization_servers) && meta.authorization_servers.length > 0, "no authorization_servers");
});

await check("authorization-server metadata is served for this host", async () => {
  const meta = await getJson("/.well-known/oauth-authorization-server/api/auth");
  assert(typeof meta.issuer === "string" && meta.issuer.startsWith(base), `issuer ${meta.issuer} is not on ${base}`);
  assert(typeof meta.token_endpoint === "string", "no token_endpoint");
});

await check("JWKS is served", async () => {
  const jwks = await getJson("/api/auth/jwks");
  assert(Array.isArray(jwks.keys), "no keys array");
});

const failed = results.filter((r) => !r.ok).length;
console.log(`\nsmoke ${base}: ${results.length - failed}/${results.length} passed`);
process.exit(failed === 0 ? 0 : 1);
