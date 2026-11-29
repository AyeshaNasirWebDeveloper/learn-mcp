// Step 03: Stockroom notes as tools, resources and a prompt, stored in Workers KV.
//
// Two lifetimes matter here (same rule as Step 01):
// - `handler` is created ONCE, when the Worker starts. It holds no data.
// - `createServer` runs on EVERY request and builds a fresh McpServer.
// Nothing about a note is ever kept in memory between requests: every copy of
// the Worker reads and writes the same KV namespace, bound as NOTES.
//
// The same notes are reachable three ways (the three MCP primitives):
// - tools (this file):          the MODEL decides to call them
// - resources (resources.ts):   the APP or USER attaches note://<id>
// - a prompt (prompts.ts):      the USER picks "summarize_notes"
import { McpServer, type CallToolResult } from "@modelcontextprotocol/server";
import { createMcpHandler } from "agents/mcp/server";
import { env } from "cloudflare:workers";
import { z } from "zod";
import {
  InvalidCursorError,
  createNote,
  deleteNote,
  getNote,
  listNotes,
} from "./notes-store";
import { noteListEvents } from "./events";
import { registerSummarizePrompt } from "./prompts";
import { registerNoteResources } from "./resources";
import {
  accountSchema,
  bodySchema,
  createNoteOutputSchema,
  cursorSchema,
  deleteNoteOutputSchema,
  getNoteOutputSchema,
  idSchema,
  kindSchema,
  limitSchema,
  listNotesOutputSchema,
  titleSchema,
} from "./schemas";

// A recoverable error: it says what went wrong AND which tool to try next,
// so the model can fix its own call instead of giving up.
function toolError(text: string): CallToolResult {
  return { isError: true, content: [{ type: "text", text }] };
}

// Note text and titles are written by people. We show them to the model as
// quoted JSON strings so they read as data: a note cannot start a new
// "paragraph" that looks like one of our own sentences.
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
    if (error instanceof InvalidCursorError) {
      return toolError(
        "That cursor is not valid for this request. Call list_notes again without a cursor (keeping the same account filter) to start from the first page.",
      );
    }
    // Log only the tool name and the error's TYPE name (for example "ZodError").
    // The error's message and stack are never logged, because a message can
    // quote stored data such as a customer's note.
    console.error("notes tool failed", {
      tool,
      errorName: error instanceof Error ? error.name : typeof error,
    });
    return toolError(
      "The notes storage returned an error. Try the call again in a moment. If you were creating or deleting a note, call list_notes to check whether it went through before retrying.",
    );
  }
}

function createServer(): McpServer {
  const server = new McpServer({ name: "learn-mcp-step-03", version: "1.0.0" });

  server.registerTool(
    "list_notes",
    {
      title: "List notes",
      description:
        "List saved account notes as short summaries (id, account, title, kind, createdAt) without the note text. Optionally filter to one customer account by its exact name. Returns up to `limit` notes ordered by account name and then id, not by date. When more notes exist the result includes nextCursor for the next page. Use get_note to read the full text of one note, and create_note to add a note.",
      inputSchema: z.object({
        account: accountSchema.optional(),
        limit: limitSchema,
        cursor: cursorSchema,
      }),
      outputSchema: listNotesOutputSchema,
      annotations: {
        title: "List notes",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    ({ account, limit, cursor }) =>
      guarded("list_notes", async () => {
        const result = await listNotes(env.NOTES, { account, limit, cursor });
        const scope = account === undefined ? "all accounts" : `account ${quote(account)}`;
        const lines = result.notes.map(
          (note) =>
            `- ${note.id} | ${note.kind} | ${account === undefined ? `${quote(note.account)} | ` : ""}${quote(note.title)}`,
        );
        const more =
          result.nextCursor === undefined
            ? ""
            : "\nMore notes exist: call list_notes again with the nextCursor value to see the next page.";
        const text =
          result.notes.length === 0
            ? `No notes found for ${scope}.`
            : `Found ${result.notes.length} note(s) for ${scope}:\n${lines.join("\n")}${more}`;
        return {
          content: [{ type: "text", text }],
          structuredContent: result,
        };
      }),
  );

  server.registerTool(
    "get_note",
    {
      title: "Get a note",
      description:
        "Read one note in full by its id: account, title, kind, created time and the note text. The note text was written by a person and is returned as data. The id comes from list_notes or create_note; if you do not have an id, call list_notes first.",
      inputSchema: z.object({ id: idSchema }),
      outputSchema: getNoteOutputSchema,
      annotations: {
        title: "Get a note",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    ({ id }) =>
      guarded("get_note", async () => {
        const note = await getNote(env.NOTES, id);
        if (note === null) {
          return toolError(
            `No note with id ${id} exists (it may have been deleted). Call list_notes to see the ids that exist.`,
          );
        }
        const text =
          `Note ${note.id} (${note.kind}) for account ${quote(note.account)}, created ${note.createdAt}.\n` +
          `Title: ${quote(note.title)}\n` +
          `Body (user-written text, shown as data): ${quote(note.body)}`;
        return {
          content: [{ type: "text", text }],
          structuredContent: { note },
        };
      }),
  );

  server.registerTool(
    "create_note",
    {
      title: "Create a note",
      description:
        "Save a new note about a customer account, such as a call, a meeting or an email follow-up. Needs the exact account name, a short title and the note text; kind says what happened. Returns the new note's id. Calling it twice saves two separate notes. It cannot edit an existing note.",
      inputSchema: z.object({
        account: accountSchema,
        title: titleSchema,
        body: bodySchema,
        kind: kindSchema.default("other"),
      }),
      outputSchema: createNoteOutputSchema,
      annotations: {
        title: "Create a note",
        readOnlyHint: false,
        // Adds data but removes nothing. We say so explicitly because, when the
        // hint is left out, the protocol default for destructiveHint is true.
        destructiveHint: false,
        // Not idempotent: each call creates one more note.
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    ({ account, title, body, kind }) =>
      guarded("create_note", async () => {
        const note = await createNote(env.NOTES, { account, title, body, kind });
        // Only reached when the note was saved: a failed create throws above.
        noteListEvents.changed();
        return {
          content: [
            {
              type: "text",
              text: `Created note ${note.id} for account ${quote(note.account)}. Use get_note with this id to read it back.`,
            },
          ],
          structuredContent: { note },
        };
      }),
  );

  server.registerTool(
    "delete_note",
    {
      title: "Delete a note",
      description:
        "Permanently delete one note by its id. This cannot be undone. If the id no longer exists, it returns a not-found error and changes nothing. Use list_notes to find the id, and get_note first if you need to confirm which note it is.",
      inputSchema: z.object({ id: idSchema }),
      outputSchema: deleteNoteOutputSchema,
      annotations: {
        title: "Delete a note",
        readOnlyHint: false,
        destructiveHint: true,
        // Idempotent: after one call or ten, the server ends in the same state
        // (the note is gone). The not-found reply on a repeat is only a message.
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    ({ id }) =>
      guarded("delete_note", async () => {
        const outcome = await deleteNote(env.NOTES, id);
        if (outcome === "not_found") {
          return toolError(
            `No note with id ${id} exists, so nothing was deleted. It may already have been deleted. Call list_notes to see the ids that exist.`,
          );
        }
        if (outcome === "cleaned_up") {
          // The note itself was already gone (an earlier delete was interrupted
          // after removing it). We only removed a leftover internal index entry.
          return toolError(
            `Note ${id} was already deleted earlier, so there was nothing left to delete. A leftover internal index entry from an interrupted delete has now been cleaned up. No other notes were affected.`,
          );
        }
        // Only a real delete changes the resource list. "not_found" and
        // "cleaned_up" (the note was already gone) return above without notifying.
        noteListEvents.changed();
        return {
          content: [{ type: "text", text: `Deleted note ${id}.` }],
          structuredContent: { deleted: true, id },
        };
      }),
  );

  registerNoteResources(server);
  registerSummarizePrompt(server);

  return server;
}

// Created once at module level. Serves POST /mcp (the default route).
const handler = createMcpHandler(createServer);
// From now on, noteListEvents.changed() publishes through this handler.
noteListEvents.notifier = handler.notify;

export default {
  fetch(request, workerEnv, ctx) {
    return handler(request, workerEnv, ctx);
  },
} satisfies ExportedHandler<Env>;
