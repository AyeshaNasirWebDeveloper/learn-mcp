// Who is calling? Every /mcp request passes through here BEFORE any tool runs.
//
// 1. The bearer access token is verified: signature (our own signing keys),
//    type "at+jwt", issuer, audience = exactly our /mcp URL, and expiry.
// 2. userId comes from the token's `sub` claim, orgId from our `org_id` claim.
//    Both were written by our auth server; nothing in the MCP request body
//    (tool arguments, resource URIs, prompt arguments) can change them.
// 3. The membership and role are looked up in D1 on EVERY request, so a user
//    removed from the company, or demoted, is affected on the very next call,
//    even while their token is still valid.
import { requireMcpAuth } from "@better-auth/mcp";
import type { AuthInfo } from "@modelcontextprotocol/server";
import { env } from "cloudflare:workers";
import { ORG_CLAIM, baseUrl, getAuth, issuer, mcpResource } from "./auth";

export type Role = "admin" | "member";

/** The caller, as every tool, resource and prompt sees it. */
export type Identity = {
  userId: string;
  orgId: string;
  role: Role;
};

// Ids are used inside KV key prefixes (org:<orgId>:user:<userId>:...), so they
// must never contain ":" or other characters that could shift a prefix.
// Better Auth ids are random letters and digits; anything else is refused.
const SAFE_ID = /^[A-Za-z0-9_-]{1,64}$/;

/**
 * Better Auth stores roles as a comma-separated list ("admin,member").
 * "owner" (Better Auth's default creator role) is treated as admin too.
 */
export function parseRole(stored: string): Role {
  const roles = stored.split(",").map((role) => role.trim());
  return roles.includes("admin") || roles.includes("owner") ? "admin" : "member";
}

async function currentRole(orgId: string, userId: string): Promise<Role | null> {
  const row = await env.AUTH_DB.prepare(
    `SELECT "role" FROM "member" WHERE "organizationId" = ? AND "userId" = ? LIMIT 1`,
  )
    .bind(orgId, userId)
    .first<{ role: string }>();
  return row === null ? null : parseRole(row.role);
}

function forbidden(message: string): Response {
  // A JSON-RPC shaped error, like the 401 that Better Auth sends.
  return Response.json(
    { jsonrpc: "2.0", error: { code: -32003, message }, id: null },
    { status: 403 },
  );
}

/** Reads the Identity that index.ts attached to the request's AuthInfo. */
export function identityFromAuthInfo(authInfo: AuthInfo | undefined): Identity {
  const extra = authInfo?.extra;
  const userId = extra?.userId;
  const orgId = extra?.orgId;
  const role = extra?.role;
  if (
    typeof userId !== "string" ||
    typeof orgId !== "string" ||
    (role !== "admin" && role !== "member")
  ) {
    // Only reachable through a bug: /mcp never runs without a verified identity.
    throw new Error("MCP request reached the server without a verified identity");
  }
  return { userId, orgId, role };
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
        const role = await currentRole(orgId, userId);
        if (role === null) {
          return forbidden(
            "You are no longer a member of the company this connection was made for. Reconnect the server to sign in again.",
          );
        }
        const clientId = typeof claims.azp === "string" ? claims.azp : "unknown";
        return next(req, {
          token: (req.headers.get("authorization") ?? "").replace(/^Bearer\s+/i, ""),
          clientId,
          scopes: typeof claims.scope === "string" ? claims.scope.split(" ") : [],
          expiresAt: typeof claims.exp === "number" ? claims.exp : undefined,
          resource: new URL(mcpResource()),
          extra: { userId, orgId, role } satisfies Identity,
        });
      },
      { resource: mcpResource(), issuer: issuer() },
    )(request);
}
