// createServer: builds the MCP server for ONE verified caller, per request.
// Every tool, resource, prompt and skill is registered with that caller's
// TenantContext, so none of them can act for anyone else.
import { McpServer, type McpRequestContext } from "@modelcontextprotocol/server";
import { EXTENSION_ID, RESOURCE_MIME_TYPE } from "@modelcontextprotocol/ext-apps/server";
import type { TenantDb } from "./db";
import { registerInventoryTools } from "./inventory/tools";
import { registerReferenceResources } from "./inventory/resources";
import { tenantFromAuthInfo } from "./identity";
import { createSkillsExtension } from "./skills/index";
import { registerScreenResources } from "./ui/widgets";
import type { TenantContext } from "./tenant";

/** Gives the database for ONE company (the real one in production, a fake in tests). */
export type DbForTenant = (ctx: TenantContext) => TenantDb;

export function createServer(request: McpRequestContext, dbFor: DbForTenant): McpServer {
  // The ONE tenant context for this request, from the token and D1, never from arguments.
  const ctx = tenantFromAuthInfo(request.authInfo);
  // The database for THIS caller's company only.
  const db = dbFor(ctx);

  // MCP Apps is declared so both sides agree on it (since 2026-07-28 a client
  // uses an extension only when both declare it).
  const server = new McpServer(
    { name: "learn-mcp-step-21", version: "1.0.0" },
    {
      capabilities: {
        extensions: {
          [EXTENSION_ID]: { mimeTypes: [RESOURCE_MIME_TYPE] },
        },
      },
    },
  );

  registerInventoryTools(server, ctx, db);
  registerReferenceResources(server, ctx, db);
  registerScreenResources(server);
  createSkillsExtension(ctx, db).attach(server);

  return server;
}
