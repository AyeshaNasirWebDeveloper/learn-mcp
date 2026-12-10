// Types for scripts/mcp-client.mjs, so the TypeScript tests can import it.
export interface McpTool { name: string; description?: string; inputSchema?: Record<string, unknown> }
export interface McpToolResult { content?: { type: string; text?: string }[]; structuredContent?: unknown; isError?: boolean }
export interface McpClient {
  listTools(): Promise<McpTool[]>;
  callTool(name: string, args: Record<string, unknown>): Promise<McpToolResult>;
}
export declare const PROTOCOL_VERSION: string;
export declare function parseRpcBody(body: string, contentType: string | null, id: number): any;
export declare function createMcpClient(options: {
  url: string;
  token: string;
  fetchImpl?: (url: string, init: RequestInit) => Promise<Response>;
  clientName?: string;
}): McpClient;
