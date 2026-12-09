// Types for scripts/eval-providers.mjs, so the TypeScript tests can import it.
import type { McpClient, McpTool } from "./mcp-client.mjs";
import type { EvalPrompt } from "./claude-eval-score.mjs";
type FetchImpl = (url: string, init: RequestInit) => Promise<Response>;
export type TranscriptBlock =
  | { type: "mcp_tool_use"; id: string; name: string }
  | { type: "mcp_tool_result"; tool_use_id: string; is_error: boolean }
  | { type: "text"; text: string };
export interface RetryInfo { provider: string; status: number; kind: string; attempt: number; delayMs: number }
export interface Provider { offered: string[]; runPrompt(prompt: EvalPrompt): Promise<unknown[]> }
export declare const PROVIDERS: Record<string, { keyVar: string; defaultModel: string }>;
export declare const SYSTEM_PROMPT: string;
export declare function postJson(options: {
  url: string;
  headers: Record<string, string>;
  body: unknown;
  provider: string;
  fetchImpl?: FetchImpl;
  sleep?: (ms: number) => Promise<void>;
  attempts?: number;
  onRetry?: (info: RetryInfo) => void;
  timeoutMs?: number;
}): Promise<any>;
export declare const REQUEST_TIMEOUT_MS: number;
export declare function isDailyQuotaError(detail: unknown): boolean;
export declare class DailyQuotaError extends Error {}
export declare function toGeminiDeclaration(tool: McpTool): { name: string; description: string; parametersJsonSchema: Record<string, unknown> };
export declare function parseGeminiResponse(json: unknown): {
  content: { role: string; parts: unknown[] };
  calls: { id: string; rawId?: string; name: string; args: Record<string, unknown> }[];
  text: string;
  finishReason: string;
};
export declare function runGeminiPrompt(options: {
  prompt: EvalPrompt;
  generate: (contents: unknown[]) => Promise<unknown>;
  mcp: Pick<McpClient, "callTool">;
  allowed?: string[];
  maxTurns?: number;
}): Promise<TranscriptBlock[]>;
export declare function geminiProvider(options: { apiKey: string; model: string; mcp: McpClient; tools: McpTool[]; fetchImpl?: FetchImpl; sleep?: (ms: number) => Promise<void>; onRetry?: (info: RetryInfo) => void }): Provider;
export declare function anthropicProvider(options: { apiKey: string; model: string; mcpUrl: string; token: string; fetchImpl?: FetchImpl; sleep?: (ms: number) => Promise<void>; onRetry?: (info: RetryInfo) => void }): Provider;
