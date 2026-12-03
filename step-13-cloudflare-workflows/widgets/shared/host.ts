// What a widget component needs from the host, and nothing more.
//
// In production this is the standard MCP Apps `App` (from
// @modelcontextprotocol/ext-apps), which talks to the host over postMessage.
// In tests it is a small fake. Keeping the components behind this narrow
// interface is what lets us test them without a real host, and it documents
// exactly which host features each widget uses.
import type { ZodType } from "zod";

/** The parts of a CallToolResult a widget reads. */
export type ToolResultLike = {
  isError?: boolean;
  content?: unknown[];
  structuredContent?: unknown;
};

export type TextBlock = { type: "text"; text: string };

export interface WidgetHost {
  /** Calls a tool on OUR server, through the host, with the user's own connection. */
  callServerTool(params: { name: string; arguments: Record<string, unknown> }): Promise<ToolResultLike>;
  /** Tells the model something silently (no chat bubble). Optional host feature. */
  updateModelContext(params: { content: TextBlock[] }): Promise<unknown>;
}

/** Where a widget is in its life: waiting for the tool, showing a result, etc. */
export type WidgetState =
  | { phase: "waiting"; input?: Record<string, unknown> }
  | { phase: "result"; input?: Record<string, unknown>; result: ToolResultLike }
  | { phase: "cancelled"; input?: Record<string, unknown> };

/** The first text block of a result (the tool's text answer or error message). */
export function resultText(result: ToolResultLike): string {
  for (const block of result.content ?? []) {
    if (block && typeof block === "object" && (block as { type?: unknown }).type === "text") {
      const text = (block as { text?: unknown }).text;
      if (typeof text === "string") return text;
    }
  }
  return "";
}

export type Parsed<T> = { ok: true; data: T } | { ok: false; message: string };

/**
 * Turns a tool result into checked data. The SAME Zod schema the server
 * declares as the tool's outputSchema is used here, so a widget never renders
 * data of the wrong shape: a tool error, a missing structuredContent (for
 * example a host that cut a too-large result) or any unexpected value becomes
 * a readable message instead of a crash.
 */
export function parseResult<T>(result: ToolResultLike, schema: ZodType<T>): Parsed<T> {
  if (result.isError) return { ok: false, message: resultText(result) || "The tool returned an error." };
  const parsed = schema.safeParse(result.structuredContent);
  if (!parsed.success) return { ok: false, message: "The server's answer was not in the expected format, so it cannot be shown here." };
  return { ok: true, data: parsed.data };
}

/** Errors thrown by the host bridge (for example a missing capability) become text. */
export function errorText(error: unknown): string {
  return error instanceof Error && error.message ? error.message : "The request could not be completed.";
}
