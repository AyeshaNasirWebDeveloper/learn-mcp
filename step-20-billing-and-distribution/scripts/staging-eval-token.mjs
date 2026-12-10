// Step 18: get a STAGING refresh token for the staging eval in CI (scripts/eval-staging.mjs).
//
//   npm run eval:token:staging
//
// You run this on your own machine. It registers (once) a public OAuth client for the eval,
// opens the staging sign-in page in your browser, and catches the code on a loopback callback
// (http://127.0.0.1:33418/callback, one of the callbacks src/redirect-policy.ts allows). Sign in
// as your STAGING test user and choose the staging test company (Alpha Traders).
//
// The token asks only for: openid, offline_access, tools:read. It can read; it can never write.
//
// Output: the git-ignored file .env.staging-eval with STAGING_EVAL_CLIENT_ID and
// STAGING_EVAL_REFRESH_TOKEN. Nothing secret is printed. Copy them into the GitHub environment
// "staging-eval" (see RELEASE.md), then delete the file. Refresh tokens are single use: run this
// again before each release.

import { createServer } from "node:http";
import { createHash, randomBytes } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";

const MCP_URL = process.env.STAGING_MCP_URL || "https://learn-mcp-step-20.echomcp.workers.dev/mcp";
const ORIGIN = new URL(MCP_URL).origin;
const PORT = 33418;
const REDIRECT_URI = `http://127.0.0.1:${PORT}/callback`;
const SCOPE = "openid offline_access tools:read";
const OUT = path.join(import.meta.dirname, "..", ".env.staging-eval");

// Step 20: only the Step 20 deployment, never a Step 18 or Step 19 Worker.
if (MCP_URL.includes("learn-mcp-step-18") || MCP_URL.includes("learn-mcp-step-19") || !MCP_URL.includes("learn-mcp-step-20")) {
  console.error("Refusing: this helper is for the Step 20 deployment only.");
  process.exit(1);
}

const b64url = (buf) => buf.toString("base64url");
const meta = await (await fetch(`${ORIGIN}/.well-known/oauth-authorization-server`)).json();
for (const key of ["authorization_endpoint", "token_endpoint", "registration_endpoint"]) {
  if (typeof meta[key] !== "string" || new URL(meta[key]).origin !== ORIGIN) {
    console.error(`Unexpected ${key} in the staging metadata.`);
    process.exit(1);
  }
}

// Reuse the client from an earlier run, so only one eval client exists on staging.
let clientId = "";
try {
  const old = await readFile(OUT, "utf8");
  clientId = /^STAGING_EVAL_CLIENT_ID=(.+)$/m.exec(old)?.[1]?.trim() ?? "";
} catch {
  // first run
}
if (!clientId) {
  const reg = await fetch(meta.registration_endpoint, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      client_name: "Stockroom staging eval (CI)",
      // A local command-line client (RFC 8252). Better Auth treats a registration without this
      // as a "web" client, and web clients may not use an http loopback callback.
      application_type: "native",
      redirect_uris: [REDIRECT_URI],
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
      scope: SCOPE,
    }),
  });
  const body = await reg.json().catch(() => ({}));
  if (!reg.ok || typeof body.client_id !== "string") {
    // error_description names only the rejected field (for example the redirect URI), never a secret.
    console.error(`Client registration failed (${reg.status} ${body.error ?? ""}${body.error_description ? `: ${body.error_description}` : ""}).`);
    process.exit(1);
  }
  clientId = body.client_id;
}

const verifier = b64url(randomBytes(32));
const challenge = b64url(createHash("sha256").update(verifier).digest());
const state = b64url(randomBytes(16));
const authorize = new URL(meta.authorization_endpoint);
authorize.search = new URLSearchParams({
  response_type: "code",
  client_id: clientId,
  redirect_uri: REDIRECT_URI,
  scope: SCOPE,
  state,
  code_challenge: challenge,
  code_challenge_method: "S256",
  resource: MCP_URL,
  prompt: "consent",
}).toString();

const code = await new Promise((resolve, reject) => {
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", REDIRECT_URI);
    if (url.pathname !== "/callback") {
      res.writeHead(404).end();
      return;
    }
    const ok = url.searchParams.get("state") === state && url.searchParams.get("code");
    res.writeHead(ok ? 200 : 400, { "content-type": "text/plain" });
    res.end(ok ? "Signed in. You can close this tab and return to the terminal." : "Sign-in failed or state mismatch.");
    server.close();
    if (ok) resolve(url.searchParams.get("code"));
    else reject(new Error(`sign-in failed: ${url.searchParams.get("error") ?? "state mismatch"}`));
  });
  server.listen(PORT, "127.0.0.1", () => {
    console.log("Open this URL in your browser and sign in as your STAGING test user (choose Alpha Traders):\n");
    console.log(authorize.toString());
    console.log("\nWaiting for the sign-in to finish...");
  });
});

const tokenResponse = await fetch(meta.token_endpoint, {
  method: "POST",
  headers: { "content-type": "application/x-www-form-urlencoded" },
  body: new URLSearchParams({
    grant_type: "authorization_code",
    code,
    redirect_uri: REDIRECT_URI,
    client_id: clientId,
    code_verifier: verifier,
    resource: MCP_URL,
  }),
});
const tokens = await tokenResponse.json().catch(() => ({}));
if (!tokenResponse.ok || typeof tokens.refresh_token !== "string") {
  console.error(`Token exchange failed (${tokenResponse.status} ${tokens.error ?? "no refresh token returned"}).`);
  process.exit(1);
}
await writeFile(OUT, `STAGING_EVAL_CLIENT_ID=${clientId}\nSTAGING_EVAL_REFRESH_TOKEN=${tokens.refresh_token}\n`, { mode: 0o600 });
console.log(`\nSaved to ${path.basename(OUT)} (git-ignored). Scope granted: ${tokens.scope ?? "(not reported)"}.`);
console.log("Next: gh secret set -f .env.staging-eval --env staging-eval   (then delete the file)");
