// Who is calling? Every /mcp request passes through here BEFORE any tool runs.
//
// 1. The bearer access token is verified: signature (our own signing keys),
//    type "at+jwt", issuer, audience = exactly our /mcp URL, and expiry.
// 2. userId comes from the token's `sub` claim, orgId from our `org_id` claim.
//    Both were written by our auth server; nothing in the MCP request body
//    (tool arguments, resource URIs, prompt arguments) can change them.
// 3. Step 07: the tenant module (tenant.ts) resolves the WHOLE tenant context
//    once per request: the current membership and role (Better Auth `member`
//    table) and the isolation tier (`tenant` table), in one D1 query. A user
//    removed from the company, or demoted, is affected on the very next call,
//    even while their token is still valid.
// 4. Step 07: a tools/call or prompts/get whose arguments name a company or a
//    user id (org_id, userId, ...) is refused here, before any handler runs.
// 5. Step 07: a company the tenant router cannot serve (a dedicated database
//    that is not configured) is refused with 503, never routed elsewhere.
// 6. Step 20: every tools/call is checked against the company's plan and
//    counted in its usage meter (billing/enforce.ts) before any tool runs.
import { requireMcpAuth } from "@better-auth/mcp";
import type { AuthInfo } from "@modelcontextprotocol/server";
import { env } from "cloudflare:workers";
import { ORG_CLAIM, baseUrl, getAuth, issuer, mcpResource } from "./auth";
import { canRoute } from "./tenant-router";
import { SAFE_ID, findTenantArgumentInRpc, resolveTenant, type TenantContext } from "./tenant";
import { enforcePlan } from "./billing/enforce";

export { parseRole, type Role } from "./tenant";

function forbidden(message: string): Response {
  // A JSON-RPC shaped error, like the 401 that Better Auth sends.
  return Response.json(
    { jsonrpc: "2.0", error: { code: -32003, message }, id: null },
    { status: 403 },
  );
}

function rpcError(status: number, code: number, message: string): Response {
  return Response.json({ jsonrpc: "2.0", error: { code, message }, id: null }, { status });
}

/** Reads the TenantContext that protectMcp attached to the request's AuthInfo. */
export function tenantFromAuthInfo(authInfo: AuthInfo | undefined): TenantContext {
  const ctx = authInfo?.extra?.tenant as Partial<TenantContext> | undefined;
  if (
    !ctx ||
    typeof ctx.userId !== "string" ||
    typeof ctx.orgId !== "string" ||
    typeof ctx.requestId !== "string" ||
    (ctx.role !== "admin" && ctx.role !== "member") ||
    (ctx.tier !== "shared" && ctx.tier !== "dedicated")
  ) {
    // Only reachable through a bug: /mcp never runs without a resolved tenant.
    throw new Error("MCP request reached the server without a resolved tenant context");
  }
  return ctx as TenantContext;
}

/** The body of a POST, parsed once for the argument check (null if it is not JSON). */
async function jsonBody(request: Request): Promise<unknown> {
  if (request.method !== "POST") return null;
  try {
    return await request.clone().json();
  } catch {
    return null;
  }
}

// The "typ" header of a JWT says what KIND of token it is. Only RFC 9068
// access tokens ("at+jwt") may call tools; an ID token, for example, is a
// valid signed JWT from the same server but must never work as an access pass.
// Read only AFTER the signature was verified, so the header is trustworthy.
function tokenType(authorization: string | null): string | null {
  const token = authorization?.replace(/^Bearer\s+/i, "") ?? "";
  const header = token.split(".")[0] ?? "";
  try {
    const json = atob(header.replace(/-/g, "+").replace(/_/g, "/"));
    const typ: unknown = JSON.parse(json).typ;
    return typeof typ === "string" ? typ.toLowerCase() : null;
  } catch {
    return null;
  }
}

function invalidToken(description: string): Response {
  return Response.json(
    { jsonrpc: "2.0", error: { code: -32001, message: description }, id: null },
    {
      status: 401,
      headers: {
        "WWW-Authenticate": `Bearer resource_metadata="${baseUrl()}/.well-known/oauth-protected-resource/mcp", error="invalid_token", error_description="${description}"`,
      },
    },
  );
}

/**
 * Wraps the MCP handler: returns 401 (with discovery info) for a missing or bad
 * token, 403 when the user is no longer a member, and otherwise calls `next`
 * with AuthInfo that carries the verified Identity.
 */
export function protectMcp(
  next: (request: Request, authInfo: AuthInfo) => Promise<Response>,
): (request: Request) => Promise<Response> {
  return (request) =>
    // requireMcpAuth (Better Auth) verifies the signature with our own signing
    // keys (read in-process), the issuer, the audience (exactly our /mcp URL,
    // so a token issued for any other resource fails), the expiry and the
    // `azp` claim. A missing or bad token gets a 401 whose WWW-Authenticate
    // header points to /.well-known/oauth-protected-resource: that is how
    // Claude and ChatGPT discover where to sign in.
    requireMcpAuth(
      getAuth(),
      async (req, claims) => {
        if (tokenType(req.headers.get("authorization")) !== "at+jwt") {
          return invalidToken("Only OAuth access tokens are accepted.");
        }
        const userId = claims.sub;
        const orgId = claims[ORG_CLAIM];
        if (typeof userId !== "string" || !SAFE_ID.test(userId)) {
          return invalidToken("The access token has no valid user.");
        }
        if (typeof orgId !== "string" || !SAFE_ID.test(orgId)) {
          return invalidToken("The access token has no company. Reconnect the server to sign in again.");
        }
        // Checked in D1 on every request, never cached and never read from the token.
        const tenant = await resolveTenant(env.AUTH_DB, { orgId, userId });
        if (tenant === null) {
          return forbidden(
            "You are no longer a member of the company this connection was made for. Reconnect the server to sign in again.",
          );
        }
        // The company comes from the token only. An argument that tries to name
        // a company or a person by id is refused, not silently ignored.
        const body = await jsonBody(req);
        const tenantArgument = findTenantArgumentInRpc(body);
        if (tenantArgument !== null) {
          return rpcError(
            200,
            -32602,
            `Invalid params: "${tenantArgument.slice(0, 40)}" is not allowed. Tools never take a company or user id; the company is the one you connected with. Remove that argument and call again.`,
          );
        }
        if (!canRoute(tenant)) {
          console.error("tenant routing failed", { requestId: tenant.requestId, tier: tenant.tier });
          return rpcError(503, -32003, "Your company's database is not available on this server right now. Ask your Stockroom administrator.");
        }
        // Step 20: the plan and usage check. Last, so a call refused for any
        // reason above is never counted against the company's allowance.
        const refusedByPlan = await enforcePlan(tenant, body);
        if (refusedByPlan) return refusedByPlan;
        const clientId = typeof claims.azp === "string" ? claims.azp : "unknown";
        return next(req, {
          token: (req.headers.get("authorization") ?? "").replace(/^Bearer\s+/i, ""),
          clientId,
          scopes: typeof claims.scope === "string" ? claims.scope.split(" ") : [],
          expiresAt: typeof claims.exp === "number" ? claims.exp : undefined,
          resource: new URL(mcpResource()),
          extra: { tenant },
        });
      },
      { resource: mcpResource(), issuer: issuer() },
    )(request);
}
