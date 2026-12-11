// Smoke test of a running server (local `wrangler dev` or a deployed environment).
// Usage (PowerShell):  $env:MCP_URL="http://localhost:8787/mcp"; npm run smoke
// Optional: $env:MCP_TOKEN = a bearer token of a test user you created yourself. The token is
// read from the environment only; it is never written to a file or printed.
import { createMcpClient } from "./mcp-client.mjs";

const url = process.env.MCP_URL;
if (!url) {
  console.error("Set MCP_URL to the /mcp address to test.");
  process.exit(2);
}
const results = [];
const check = (name, ok, detail = "") => {
  results.push({ name, ok });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};

// 1. Without a token the server must refuse and say where to sign in (RFC 9728 discovery).
const anon = await fetch(url, { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }) });
check("unauthenticated /mcp is refused with 401", anon.status === 401, `status ${anon.status}`);
check("the 401 points to the protected-resource metadata", /resource_metadata/.test(anon.headers.get("www-authenticate") ?? ""));

// 2. With a token: the tool list must match the code.
const token = process.env.MCP_TOKEN;
if (!token) {
  console.log("SKIP  signed-in checks: MCP_TOKEN is not set (PENDING: needs a test user's token)");
} else {
  const client = createMcpClient({ url, token });
  const tools = await client.listTools();
  const names = tools.map((t) => t.name).sort();
  check("tools/list returns the 16 Step 21 tools", names.length === 16, `${names.length} tools`);
  const annotated = tools.every((t) => typeof t.annotations?.readOnlyHint === "boolean" || t.annotations === undefined);
  check("every tool is listed with a schema", tools.every((t) => t.inputSchema), annotated ? "" : "annotations partly missing");
}

const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed} passed, ${failed} failed, ${token ? "signed-in checks run" : "signed-in checks SKIPPED"}.`);
process.exit(failed === 0 ? 0 : 1);
