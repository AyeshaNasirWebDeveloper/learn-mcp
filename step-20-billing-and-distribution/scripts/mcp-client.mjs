// Step 18: a minimal MCP client for the staging eval (Streamable HTTP, MCP 2026-07-28).
//
// Gemini has no hosted MCP connector, so the eval script itself is the MCP client: it lists the
// staging server's tools and calls the ones the model asks for, over the same transport Claude
// and ChatGPT use. Since 2026-07-28 there is no initialize handshake: every request carries its
// own protocol version and client capabilities in _meta, and the SDK checks that the
// Mcp-Method / Mcp-Name headers match the body.
//
// fetchImpl is injectable so the tests can drive it without a network.

export const PROTOCOL_VERSION = "2026-07-28";

/** Reads one JSON-RPC response from a JSON or SSE body, picking the message with our id. */
export function parseRpcBody(body, contentType, id) {
  if ((contentType ?? "").includes("text/event-stream")) {
    const messages = body
      .split("\n")
      .filter((line) => line.startsWith("data:"))
      .map((line) => {
        try {
          return JSON.parse(line.slice(5));
        } catch {
          return null;
        }
      })
      .filter(Boolean);
    const match = messages.find((m) => m.id === id) ?? messages.at(-1);
    if (!match) throw new Error("MCP: no JSON-RPC message in the event stream");
    return match;
  }
  return JSON.parse(body);
}

export function createMcpClient({ url, token, fetchImpl = fetch, clientName = "stockroom-staging-eval" }) {
  let nextId = 1;

  async function request(method, params, nameHeader) {
    const id = nextId++;
    const headers = {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "mcp-protocol-version": PROTOCOL_VERSION,
      "mcp-method": method,
      authorization: `Bearer ${token}`,
    };
    if (nameHeader) headers["mcp-name"] = nameHeader;
    const response = await fetchImpl(url, {
      method: "POST",
      headers,
      body: JSON.stringify({
        jsonrpc: "2.0",
        id,
        method,
        params: {
          ...params,
          _meta: {
            "io.modelcontextprotocol/protocolVersion": PROTOCOL_VERSION,
            "io.modelcontextprotocol/clientCapabilities": {},
            "io.modelcontextprotocol/clientInfo": { name: clientName, version: "1.0.0" },
          },
        },
      }),
    });
    const body = await response.text();
    // Never echo the body of an auth failure: only the status.
    if (response.status === 401 || response.status === 403) throw new Error(`MCP ${method}: HTTP ${response.status} (token rejected)`);
    if (!response.ok) throw new Error(`MCP ${method}: HTTP ${response.status}`);
    const message = parseRpcBody(body, response.headers.get("content-type"), id);
    if (message.error) throw new Error(`MCP ${method}: JSON-RPC error ${message.error.code} ${message.error.message ?? ""}`.trim());
    return message.result;
  }

  return {
    /** All tools, following pagination. */
    async listTools() {
      const tools = [];
      let cursor;
      for (let page = 0; page < 20; page++) {
        const result = await request("tools/list", cursor ? { cursor } : {});
        tools.push(...(result?.tools ?? []));
        cursor = result?.nextCursor;
        if (!cursor) break;
      }
      return tools;
    },
    /** The tool's result as the server sent it ({ content, structuredContent?, isError? }). */
    async callTool(name, args) {
      return request("tools/call", { name, arguments: args ?? {} }, name);
    },
  };
}
