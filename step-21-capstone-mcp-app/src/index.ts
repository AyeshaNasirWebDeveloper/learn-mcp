// Stockroom Inventory: the Step 21 capstone MCP server (one Worker,
// learn-mcp-step-21). Multi-tenant inventory and purchasing for small
// distributors and retailers, with four MCP Apps screens, the reorder playbook
// (Skills over MCP with a plain-tool fallback) and reference resources.
//
// Request routing:
//   /mcp                                 the MCP server, ONLY with a verified access token
//   /api/auth/*                          Better Auth (sign-in, OAuth authorize/token/register, JWKS)
//   /.well-known/*                       discovery metadata that MCP clients read after a 401
//   /sign-in, /consent, /choose-company  the small pages of the sign-in flow
//
// Two lifetimes (same rule as Step 01):
// - `handler` is created ONCE, when the Worker starts. It holds no data.
// - `createServer` runs on EVERY request and builds a fresh McpServer for one caller.
// Must be first: initialises zod before the MCP SDK uses it (see zod-init.ts).
import "./zod-init";
import {
  oauthProviderAuthServerMetadata,
  oauthProviderOpenIdConfigMetadata,
} from "@better-auth/oauth-provider";
import { createMcpHandler } from "agents/mcp/server";
import { AUTH_BASE_PATH, CHOOSE_COMPANY_PAGE, CONSENT_PAGE, RECOVERY_CODES_PAGE, SIGN_IN_PAGE, getAuth } from "./auth";
import { dbForTenant } from "./database";
import { protectMcp } from "./identity";
import { chooseCompanyPage, consentPage, pageAsset, recoveryCodesPage, signInPage } from "./pages";
import { createServer } from "./server";

// Created once at module level. Serves POST /mcp (the default route).
const handler = createMcpHandler((ctx) => createServer(ctx, dbForTenant));

// /mcp: verify the token first; only then does the MCP handler run, with the verified tenant in authInfo.
const protectedMcp = protectMcp((request, authInfo) => handler.fetch(request, { authInfo }));

const DISCOVERY_AUTH_SERVER = new Set([
  "/.well-known/oauth-authorization-server",
  `/.well-known/oauth-authorization-server${AUTH_BASE_PATH}`,
]);
const DISCOVERY_OPENID = new Set([
  "/.well-known/openid-configuration",
  `/.well-known/openid-configuration${AUTH_BASE_PATH}`,
  `${AUTH_BASE_PATH}/.well-known/openid-configuration`,
]);
const DISCOVERY_PROTECTED_RESOURCE = new Set([
  "/.well-known/oauth-protected-resource",
  "/.well-known/oauth-protected-resource/mcp",
]);

export default {
  async fetch(request) {
    const { pathname } = new URL(request.url);

    if (pathname === "/mcp") {
      // A CORS preflight carries no token by design; it only gets CORS headers.
      if (request.method === "OPTIONS") return handler.fetch(request);
      return protectedMcp(request);
    }

    // The static pages never need Better Auth, so they are served BEFORE getAuth().
    // Serving them first keeps the Better Auth instance (and its async setup) created
    // by a request that also awaits it (see the Step 04 note in auth.ts).
    if (request.method === "GET") {
      if (pathname === SIGN_IN_PAGE) return signInPage();
      if (pathname === CONSENT_PAGE) return consentPage();
      if (pathname === CHOOSE_COMPANY_PAGE) return chooseCompanyPage();
      if (pathname === RECOVERY_CODES_PAGE) return recoveryCodesPage();
      const asset = pageAsset(pathname);
      if (asset) return asset;
    }

    const isAuthRoute =
      DISCOVERY_AUTH_SERVER.has(pathname) ||
      DISCOVERY_OPENID.has(pathname) ||
      DISCOVERY_PROTECTED_RESOURCE.has(pathname) ||
      pathname === AUTH_BASE_PATH ||
      pathname.startsWith(`${AUTH_BASE_PATH}/`);
    if (!isAuthRoute) return new Response("Not Found", { status: 404 });

    const auth = getAuth();
    if (DISCOVERY_AUTH_SERVER.has(pathname)) return oauthProviderAuthServerMetadata(auth)(request);
    if (DISCOVERY_OPENID.has(pathname)) return oauthProviderOpenIdConfigMetadata(auth)(request);
    return auth.handler(request);
  },
} satisfies ExportedHandler<Env>;
