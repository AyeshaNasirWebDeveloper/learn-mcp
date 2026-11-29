// A DELIBERATELY BAD tool, kept only to compare against the good notes tools.
//
// This file is NEVER imported by src/index.ts, so it is not part of the
// deployed server. It exists so you can read the difference side by side.
// See ../tool-design-comparison.md for what is wrong with each part.
import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";

export function registerBadNotesTool(server: McpServer, kv: KVNamespace): void {
  server.registerTool(
    // 1. Vague name: "notes" says nothing about reading, saving or deleting.
    "notes",
    {
      // 2. No description at all: the model has only the name to go on.
      description: "",
      // 3. Loose schema: one tool, many jobs, every field a free string.
      inputSchema: z.object({
        action: z.string(),
        id: z.string().optional(),
        text: z.string().optional(),
        who: z.string().optional(),
      }),
      // 4. No annotations: a host must assume this tool can delete data.
      // 5. No outputSchema: the result is just text.
    },
    async ({ action, id, text, who }) => {
      if (action === "save") {
        const newId = crypto.randomUUID();
        await kv.put(newId, JSON.stringify({ who, text }));
        return { content: [{ type: "text", text: newId }] };
      }
      if (action === "remove") {
        // 6. Deletes with no confirmation, and no check that `id` was given.
        await kv.delete(id as string);
        return { content: [{ type: "text", text: "ok" }] };
      }
      if (action === "get") {
        return { content: [{ type: "text", text: (await kv.get(id as string)) ?? "" }] };
      }
      // 7. Opaque failure: tells the model nothing about how to fix the call.
      throw new Error("failed");
    },
  );
}
