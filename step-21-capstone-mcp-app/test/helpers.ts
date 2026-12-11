// Shared helpers: talk to the Worker over real MCP HTTP requests.
// From Step 04 every MCP request needs an access token. Each test file signs a
// user in ONCE (useSignedInUser) through the real OAuth flow, and rpc() then
// sends that user's token. testScope() is that user's company and user id.
// (The Step 02-04 KV helpers were removed at the start of Step 05.)
import { exports } from "cloudflare:workers";
import { beforeAll } from "vitest";
import { accessTokenFor, decodeJwt, signUp } from "./oauth";

const MCP_URL = "https://example.com/mcp";

/** The verified company and user of the signed-in test user. */
export type TestScope = { orgId: string; userId: string };

export type ToolResult = {
  content?: { type: string; text: string }[];
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
  // Step 16: a destructive tool's first call returns an input_required result
  // (elicitation path) or a fallback token in its text (no form support).
  resultType?: "input_required" | "complete" | "task";
  inputRequests?: Record<string, { method: string; params?: Record<string, unknown> }>;
  requestState?: string;
  tools?: {
    name: string;
    title?: string;
    description?: string;
    inputSchema?: { required?: string[]; properties?: Record<string, unknown> };
    outputSchema?: unknown;
    annotations?: Record<string, unknown>;
  }[];
};

export type JsonRpcResponse = {
  jsonrpc: "2.0";
  id: number;
  result?: ToolResult;
  error?: { code: number; message: string; data?: unknown };
};

/**
 * Step 16: the token a destructive tool returns in its text when the client
 * cannot show an elicitation form. Tests that are about something else call
 * the tool again with `confirmation_token` set to this, so they keep testing
 * the business behaviour without repeating the two-call dance everywhere.
 */
export function fallbackConfirmationToken(result: ToolResult): string | undefined {
  const text = result.content?.map((part) => part.text).join("\n") ?? "";
  return text.match(/"confirmation_token":\s*"([^"]+)"/)?.[1];
}

// A response may be plain JSON or a short SSE stream. For SSE the first `data:`
// line is enough: each request here gets exactly one JSON-RPC response.
async function readJsonRpc(response: Response): Promise<JsonRpcResponse> {
  const body = await response.text();
  if (response.headers.get("content-type")?.includes("text/event-stream")) {
    const dataLine = body.split("\n").find((line) => line.startsWith("data:"));
    if (!dataLine) throw new Error(`No data line in SSE body: ${body}`);
    return JSON.parse(dataLine.slice("data:".length)) as JsonRpcResponse;
  }
  return JSON.parse(body) as JsonRpcResponse;
}

let nextId = 1;

let currentToken: string | undefined;
// Where MCP requests go. Default: the real Worker. sales-tools.test.ts points it
// at the same server built with a fake database, behind the real token check.
type Fetcher = (request: Request) => Promise<Response>;
let mcpFetcher: Fetcher = (request) => exports.default.fetch(request);

/** Sends MCP requests to `fetcher` instead of the Worker (undefined = back to the Worker). */
export function setMcpFetcher(fetcher: Fetcher | undefined): void {
  mcpFetcher = fetcher ?? ((request) => exports.default.fetch(request));
}
let currentScope: TestScope | undefined;

/** Signs a fresh user in before this file's tests; rpc() then sends their token. */
export function useSignedInUser(name = "Test User"): void {
  beforeAll(async () => {
    const token = await accessTokenFor(await signUp(name));
    setToken(token);
  });
}

/** Switches the token rpc() sends (undefined = send no token at all). */
export function setToken(token: string | undefined): void {
  currentToken = token;
  if (token === undefined) {
    currentScope = undefined;
    return;
  }
  const { payload } = decodeJwt(token);
  currentScope = { orgId: String(payload.org_id), userId: String(payload.sub) };
}

/** The company and user of the signed-in test user. */
export function testScope(): TestScope {
  if (!currentScope) throw new Error("No signed-in test user: call useSignedInUser()");
  return currentScope;
}

export async function rpc(
  method: string,
  params: Record<string, unknown>,
  nameHeader?: string,
): Promise<JsonRpcResponse> {
  const response = await rawRpc(method, params, nameHeader, currentToken);
  if (response.status !== 200) {
    throw new Error(`HTTP ${response.status}: ${await response.text()}`);
  }
  return readJsonRpc(response);
}

/** One MCP request with an explicit token (or none). Returns the raw HTTP response. */
export async function rawRpc(
  method: string,
  params: Record<string, unknown>,
  nameHeader: string | undefined,
  token: string | undefined,
  // Step 14: the capabilities THIS request declares (for example the Tasks extension).
  clientCapabilities: Record<string, unknown> = {},
): Promise<Response> {
  const id = nextId++;
  const headers: Record<string, string> = {
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
    "mcp-protocol-version": "2026-07-28",
    // The SDK requires these headers to match the body (SEP-2243).
    "mcp-method": method,
  };
  if (nameHeader) headers["mcp-name"] = nameHeader;
  if (token !== undefined) headers.authorization = `Bearer ${token}`;

  return mcpFetcher(
    new Request(MCP_URL, {
      method: "POST",
      headers,
      body: JSON.stringify({
        jsonrpc: "2.0",
        id,
        method,
        params: {
          ...params,
          // Since 2026-07-28 there is no handshake: each request carries its
          // own protocol version and client capabilities.
          _meta: {
            "io.modelcontextprotocol/protocolVersion": "2026-07-28",
            "io.modelcontextprotocol/clientCapabilities": clientCapabilities,
            "io.modelcontextprotocol/clientInfo": { name: "vitest", version: "1.0.0" },
          },
        },
      }),
    }),
  );
}

export { readJsonRpc };

/** Calls a tool and returns its result (throws if the server sent a protocol error). */
export async function callTool(
  name: string,
  args: Record<string, unknown>,
): Promise<ToolResult> {
  const response = await rpc("tools/call", { name, arguments: args }, name);
  if (response.error || !response.result) {
    throw new Error(`Protocol error for ${name}: ${JSON.stringify(response.error)}`);
  }
  return response.result;
}
