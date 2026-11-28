// Proves the server keeps no state between requests: 20 concurrent greet calls
// with different names must each get back their own name, and nothing else.
import { exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

const MCP_URL = "https://example.com/mcp";

type JsonRpcResponse = {
  jsonrpc: "2.0";
  id: number;
  result?: {
    content?: { type: string; text: string }[];
    structuredContent?: Record<string, unknown>;
    isError?: boolean;
    tools?: { name: string; annotations?: { readOnlyHint?: boolean } }[];
  };
  error?: { code: number; message: string };
};

// A response may come back as plain JSON or as a short SSE stream,
// depending on the handler's response mode, so accept both. For SSE the first
// `data:` line is enough: each request here gets exactly one JSON-RPC response,
// and this server sends no progress or other notifications before it.
async function readJsonRpc(response: Response): Promise<JsonRpcResponse> {
  const body = await response.text();
  if (response.headers.get("content-type")?.includes("text/event-stream")) {
    const dataLine = body
      .split("\n")
      .find((line) => line.startsWith("data:"));
    if (!dataLine) throw new Error(`No data line in SSE body: ${body}`);
    return JSON.parse(dataLine.slice("data:".length)) as JsonRpcResponse;
  }
  return JSON.parse(body) as JsonRpcResponse;
}

// Sends one JSON-RPC request to /mcp. `nameHeader` is the value of Mcp-Name,
// which tools/call needs and tools/list does not.
async function rpc(
  id: number,
  method: string,
  params: Record<string, unknown>,
  nameHeader?: string,
): Promise<JsonRpcResponse> {
  const headers: Record<string, string> = {
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
    "mcp-protocol-version": "2026-07-28",
    // The SDK requires the method (and, for tools/call, the tool name) in
    // headers that match the body, so routers need not parse the body.
    "mcp-method": method,
  };
  if (nameHeader) headers["mcp-name"] = nameHeader;

  const response = await exports.default.fetch(
    new Request(MCP_URL, {
      method: "POST",
      headers,
      body: JSON.stringify({
        jsonrpc: "2.0",
        id,
        method,
        params: {
          ...params,
          // Since 2026-07-28 there is no handshake: each request carries
          // its own protocol version and client capabilities.
          _meta: {
            "io.modelcontextprotocol/protocolVersion": "2026-07-28",
            "io.modelcontextprotocol/clientCapabilities": {},
            "io.modelcontextprotocol/clientInfo": { name: "vitest", version: "1.0.0" },
          },
        },
      }),
    }),
  );
  if (response.status !== 200) {
    // Show the server's explanation, not just the status code.
    throw new Error(`HTTP ${response.status}: ${await response.text()}`);
  }
  return readJsonRpc(response);
}

function callTool(
  id: number,
  name: string,
  args: Record<string, unknown>,
): Promise<JsonRpcResponse> {
  return rpc(id, "tools/call", { name, arguments: args }, name);
}

describe("stateless MCP server", () => {
  it("answers 20 concurrent greet calls, each with its own name", async () => {
    const names = Array.from({ length: 20 }, (_, i) => `Customer-${i + 1}`);

    const responses = await Promise.all(
      names.map((name, i) => callTool(i + 1, "greet", { name })),
    );

    responses.forEach((response, i) => {
      const expectedName = names[i];
      expect(response.error).toBeUndefined();
      expect(response.id).toBe(i + 1);
      const greeting = response.result?.structuredContent?.greeting;
      expect(greeting).toContain(expectedName);
      // No other caller's name may leak into this answer.
      for (const otherName of names) {
        if (otherName !== expectedName) {
          expect(greeting).not.toMatch(new RegExp(`\\b${otherName}\\b`));
        }
      }
    });
  });

  it("returns a readable error for an unknown time zone", async () => {
    const response = await callTool(99, "get_time", { timezone: "Mars/Olympus" });
    expect(response.result?.isError).toBe(true);
    expect(response.result?.content?.[0]?.text).toContain("not a valid IANA time zone");
  });
});

describe("tools behave as documented", () => {
  it("lists exactly greet and get_time, both read-only", async () => {
    const response = await rpc(200, "tools/list", {});
    expect(response.error).toBeUndefined();
    const tools = response.result?.tools ?? [];
    expect(tools.map((tool) => tool.name).sort()).toEqual(["get_time", "greet"]);
    for (const tool of tools) {
      expect(tool.annotations?.readOnlyHint).toBe(true);
    }
  });

  it("greet returns the exact greeting as text and structured content", async () => {
    const response = await callTool(201, "greet", { name: "Ayesha" });
    const expected = "Hello, Ayesha! Welcome to Stockroom's MCP server.";
    expect(response.result?.isError).toBeFalsy();
    expect(response.result?.content?.[0]?.text).toBe(expected);
    expect(response.result?.structuredContent).toEqual({ greeting: expected });
  });

  it("get_time returns the requested IANA time zone", async () => {
    const response = await callTool(202, "get_time", { timezone: "Asia/Karachi" });
    expect(response.result?.isError).toBeFalsy();
    const result = response.result?.structuredContent;
    expect(result?.timezone).toBe("Asia/Karachi");
    const isoUtc = String(result?.isoUtc);
    expect(new Date(isoUtc).toISOString()).toBe(isoUtc);
  });

  it("get_time uses UTC when timezone is omitted, and rejects an empty string", async () => {
    const omitted = await callTool(203, "get_time", {});
    expect(omitted.result?.isError).toBeFalsy();
    expect(omitted.result?.structuredContent?.timezone).toBe("UTC");

    // "Optional" means the field may be left out, not sent empty (strict by choice).
    const empty = await callTool(204, "get_time", { timezone: "" });
    expect(empty.result?.isError).toBe(true);
  });
});
