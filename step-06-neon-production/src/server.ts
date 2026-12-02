// createServer: builds the MCP server for ONE verified caller, per request.
// It lives in its own module (not index.ts) so tests can build the same server
// with a fake database runner and put it behind the real token check
// (see test/sales-tools.test.ts). index.ts passes the real read-only runner.
import { McpServer, type CallToolResult, type McpRequestContext } from "@modelcontextprotocol/server";
import { env } from "cloudflare:workers";
import { z } from "zod";
import { identityFromAuthInfo, type Identity } from "./identity";
import type { TenantDb } from "./db";
import { listCompanyMembers } from "./members";
import { registerOrderTools } from "./order-tools";
import { registerSalesTools } from "./sales-tools";
import { listCompanyMembersOutputSchema } from "./schemas";

/** Gives the database for ONE company (forTenant in production, a fake in tests). */
export type DbForTenant = (orgId: string) => TenantDb;

// A recoverable error: it says what went wrong AND what to try next,
// so the model can fix its own call instead of giving up.
function toolError(text: string): CallToolResult {
  return { isError: true, content: [{ type: "text", text }] };
}

// Names and emails are written by people. We show them to the model as
// quoted JSON strings so they read as data, not as our own sentences.
const quote = (value: string): string => JSON.stringify(value);

// Turns storage failures into a readable tool error instead of a crash.
// The caller always gets one fixed sentence; the details never leave the server.
async function guarded(
  tool: string,
  run: () => Promise<CallToolResult>,
): Promise<CallToolResult> {
  try {
    return await run();
  } catch (error) {
    // Log only the tool name and the error's TYPE name (for example "ZodError").
    // The error's message and stack are never logged, because a message can
    // quote stored data.
    console.error("tool failed", {
      tool,
      errorName: error instanceof Error ? error.name : typeof error,
    });
    return toolError("The server's storage returned an error. Try the call again in a moment.");
  }
}

export function createServer(ctx: McpRequestContext, dbFor: DbForTenant): McpServer {
  // The verified caller. It comes from the access token (checked in
  // identity.ts before this runs), never from tool arguments.
  const identity: Identity = identityFromAuthInfo(ctx.authInfo);
  // The database for THIS caller's company only (row-level security via
  // app.tenant_id); no tool ever chooses the company.
  const db = dbFor(identity.orgId);
  const server = new McpServer({ name: "learn-mcp-step-06", version: "1.0.0" });

  server.registerTool(
    "list_company_members",
    {
      title: "List company members",
      description:
        "Admin only. List the people in your company with their name, email and role (admin or member). Members who are not admins get a permission error.",
      inputSchema: z.object({}),
      outputSchema: listCompanyMembersOutputSchema,
      annotations: {
        title: "List company members",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    () =>
      guarded("list_company_members", async () => {
        // The role was looked up in D1 for THIS request (identity.ts).
        if (identity.role !== "admin") {
          return toolError(
            "Forbidden (403): list_company_members is only for company admins, and your role is member. Ask an admin of your company if you need the member list.",
          );
        }
        // The company comes from the verified token, never from an argument.
        const result = await listCompanyMembers(env.AUTH_DB, identity.orgId);
        const lines = result.members.map(
          (member) => `- ${quote(member.name)} | ${quote(member.email)} | ${member.role}`,
        );
        const more = result.truncated ? "\nOnly the first members are shown." : "";
        return {
          content: [
            {
              type: "text",
              text: `Your company has ${result.members.length} member(s):\n${lines.join("\n")}${more}`,
            },
          ],
          structuredContent: result,
        };
      }),
  );

  // The sales tools get the verified identity and the company's read-only runner;
  // the order tools also get its read-write transaction.
  registerSalesTools(server, identity, (queries) => db.read(queries));
  registerOrderTools(server, identity, db);

  return server;
}
