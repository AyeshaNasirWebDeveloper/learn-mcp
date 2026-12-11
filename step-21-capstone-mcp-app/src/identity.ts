// Who is calling? Every /mcp request passes through here BEFORE any tool runs.
//
// 1. The bearer access token is verified: signature (our own signing keys),
//    type "at+jwt", issuer, audience = exactly our /mcp URL, and expiry.
// 2. userId comes from the token's `sub` claim, orgId from our `org_id` claim.
//    Nothing in the MCP request body (tool arguments, resource URIs, prompt
//    arguments) can change them.
// 3. The role is resolved from the Better Auth `member` table on EVERY request
//    (tenant.ts). A removed member gets 403 on their next call.
// 4. A tools/call, prompts/get or arguments naming a company, user or role is
//    refused here, before any handler runs.
import { requireMcpAuth } from "@better-auth/mcp";
import type { AuthInfo } from "@modelcontextprotocol/server";
import { env } from "cloudflare:workers";
import { ORG_CLAIM, baseUrl, getAuth, issuer, mcpResource } from "./auth";
import { SAFE_ID, findTenantArgumentInRpc, resolveTenant, type TenantContext } from "./tenant";

export { parseRole, type Role } from "./tenant";

function forbidden(message: string): Response {
  return Response.json({ jsonrpc: "2.0", error: { code: -32003, message }, id: null }, { status: 403 });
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
    (ctx.role !== "admin" && ctx.role !== "member")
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

// The "typ" header says what KIND of token it is. Only RFC 9068 access tokens
// ("at+jwt") may call tools. Read only AFTER the signature was verified.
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
 * Wraps the MCP handler: 401 (with discovery info) for a missing or bad token,
 * 403 when the user is no longer a member, and otherwise calls `next` with
 * AuthInfo that carries the verified tenant context.
 */
export function protectMcp(
  next: (request: Request, authInfo: AuthInfo) => Promise<Response>,
): (request: Request) => Promise<Response> {
  return (request) =>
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
        // The company, user and role come from the token and D1 only. An argument
        // that tries to name one is refused, not silently ignored.
        const body = await jsonBody(req);
        const tenantArgument = findTenantArgumentInRpc(body);
        if (tenantArgument !== null) {
          return rpcError(
            200,
            -32602,
            `Invalid params: "${tenantArgument.slice(0, 40)}" is not allowed. Tools never take a company, user or role. Your company is the one you connected with. Remove that argument and call again.`,
          );
        }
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
