// Step 01: a minimal, stateless remote MCP server on Cloudflare Workers.
//
// Two lifetimes matter here:
// - `handler` is created ONCE, when the Worker starts. It holds only
//   configuration (the route and the factory), never data about a request.
// - `createServer` runs on EVERY request and builds a fresh McpServer, so no
//   caller can ever see another caller's server, transport or context.
import { McpServer } from "@modelcontextprotocol/server";
import { createMcpHandler } from "agents/mcp/server";
import { z } from "zod";

function isValidTimeZone(timeZone: string): boolean {
  try {
    // Intl throws a RangeError for an unknown IANA zone name.
    new Intl.DateTimeFormat("en-US", { timeZone });
    return true;
  } catch {
    return false;
  }
}

function createServer(): McpServer {
  const server = new McpServer({ name: "learn-mcp-step-01", version: "1.0.0" });

  server.registerTool(
    "greet",
    {
      title: "Greet someone",
      description:
        "Return a short, friendly greeting for a person. Use this when the user asks you to say hello to, greet or welcome someone by name.",
      inputSchema: z.object({
        name: z
          .string()
          .trim()
          .min(1)
          .max(100)
          .describe("The name of the person to greet, for example \"Ayesha\"."),
      }),
      outputSchema: z.object({ greeting: z.string() }),
      // Pure function: reads nothing, changes nothing, same input gives same output.
      annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
    },
    async ({ name }) => {
      const greeting = `Hello, ${name}! Welcome to Stockroom's MCP server.`;
      return {
        content: [{ type: "text", text: greeting }],
        structuredContent: { greeting },
      };
    },
  );

  server.registerTool(
    "get_time",
    {
      title: "Get the current time",
      description:
        "Return the current date and time. Use this when the user asks what time or date it is, optionally in a specific time zone. If no time zone is given, the time is returned in UTC.",
      inputSchema: z.object({
        timezone: z
          .string()
          .trim()
          .min(1)
          .max(64)
          .optional()
          .describe(
            "An IANA time zone name such as \"Asia/Karachi\" or \"America/New_York\". Omit for UTC.",
          ),
      }),
      outputSchema: z.object({
        timezone: z.string(),
        localTime: z.string(),
        isoUtc: z.string(),
      }),
      // Read-only, but not idempotent: the answer changes every second.
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ timezone }) => {
      const zone = timezone ?? "UTC";
      if (!isValidTimeZone(zone)) {
        // A recoverable error the model can read and fix, instead of a crash.
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `"${zone}" is not a valid IANA time zone. Try a name like "Asia/Karachi", "Europe/London" or "UTC".`,
            },
          ],
        };
      }
      const now = new Date();
      const localTime = new Intl.DateTimeFormat("en-US", {
        timeZone: zone,
        dateStyle: "full",
        timeStyle: "long",
      }).format(now);
      const result = { timezone: zone, localTime, isoUtc: now.toISOString() };
      return {
        content: [{ type: "text", text: `It is ${localTime} (${zone}).` }],
        structuredContent: result,
      };
    },
  );

  return server;
}

// Created once at module level. Serves POST /mcp (the default route).
const handler = createMcpHandler(createServer);

export default {
  fetch(request, env, ctx) {
    return handler(request, env, ctx);
  },
} satisfies ExportedHandler<Env>;
