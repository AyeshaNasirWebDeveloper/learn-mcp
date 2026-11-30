// Shared helpers: talk to the Worker over real MCP HTTP requests, and reset KV.
// From Step 04 every MCP request needs an access token. Each test file signs a
// user in ONCE (useSignedInUser) through the real OAuth flow, and rpc() then
// sends that user's token. testScope() is that user's KV scope.
import { env, exports } from "cloudflare:workers";
import { beforeAll } from "vitest";
import type { NoteScope } from "../src/notes-store";
import { accessTokenFor, decodeJwt, signUp } from "./oauth";

const MCP_URL = "https://example.com/mcp";

export type ToolResult = {
  content?: { type: string; text: string }[];
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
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
  error?: { code: number; message: string };
};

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
let currentScope: NoteScope | undefined;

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

/** The KV scope (org + user) of the signed-in test user. */
export function testScope(): NoteScope {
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

  return exports.default.fetch(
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
            "io.modelcontextprotocol/clientCapabilities": {},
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

/** Deletes every key in the simulated NOTES namespace so each test starts empty. */
export async function clearNotes(): Promise<void> {
  let cursor: string | undefined;
  do {
    const page = await env.NOTES.list({ cursor });
    await Promise.all(page.keys.map((key) => env.NOTES.delete(key.name)));
    cursor = page.list_complete ? undefined : page.cursor;
  } while (cursor);
}

export async function allKeyNames(): Promise<string[]> {
  const names: string[] = [];
  let cursor: string | undefined;
  do {
    const page = await env.NOTES.list({ cursor });
    names.push(...page.keys.map((key) => key.name));
    cursor = page.list_complete ? undefined : page.cursor;
  } while (cursor);
  return names.sort();
}

/**
 * A KV wrapper that throws on chosen write operations, to simulate KV failing
 * halfway through a two-step change. Reads and everything else pass through.
 */
export function failingKv(
  shouldFail: (method: "put" | "delete", key: string) => boolean,
): KVNamespace {
  return new Proxy(env.NOTES, {
    get(target, property) {
      const value = Reflect.get(target, property);
      if (typeof value !== "function") return value;
      if (property === "put" || property === "delete") {
        return (key: string, ...rest: unknown[]) => {
          if (shouldFail(property, key)) return Promise.reject(new Error("simulated KV failure"));
          return (value as (...args: unknown[]) => unknown).call(target, key, ...rest);
        };
      }
      return value.bind(target);
    },
  });
}

/**
 * The invariant these tests check in the SIMULATED KV after a failed write: no
 * `<scope>note:` key exists without its `<scope>id:` locator. Real KV is eventually
 * consistent, so this proves our write ORDER, not what every location sees.
 * (The reverse is allowed: a locator without a note is never listed.)
 */
export async function noteKeysMissingLocator(): Promise<string[]> {
  const missing: string[] = [];
  for (const name of await allKeyNames()) {
    const match = /^(org:[^:]+:user:[^:]+:)note:.*:([^:]+)$/.exec(name);
    if (!match) continue;
    const [, scope, id] = match;
    if ((await env.NOTES.get(`${scope}id:${id}`)) === null) missing.push(name);
  }
  return missing;
}
