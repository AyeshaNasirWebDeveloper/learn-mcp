// Step 18: the Gemini staging eval (scripts/eval-providers.mjs, scripts/mcp-client.mjs).
// No network: Gemini and the staging server are replaced by fakes, so these tests check
// response parsing, the tool loop, scoring and failure handling, not the model's quality.
import { describe, expect, it } from "vitest";
import { scorePrompt, summarize } from "../scripts/claude-eval-score.mjs";
import {
  DailyQuotaError,
  PROVIDERS,
  isDailyQuotaError,
  anthropicProvider,
  geminiProvider,
  parseGeminiResponse,
  postJson,
  runGeminiPrompt,
  toGeminiDeclaration,
} from "../scripts/eval-providers.mjs";
import { createMcpClient, parseRpcBody } from "../scripts/mcp-client.mjs";

const json = (status: number, body: unknown, headers: Record<string, string> = { "content-type": "application/json" }) =>
  new Response(JSON.stringify(body), { status, headers });
const noSleep = async () => {};
const modelSays = (...parts: unknown[]) => ({ candidates: [{ content: { role: "model", parts }, finishReason: "STOP" }] });
const call = (name: string, args: Record<string, unknown> = {}, id?: string) => ({ functionCall: { name, args, ...(id ? { id } : {}) } });
const okResult = { content: [{ type: "text", text: "ok" }], structuredContent: { rows: 1 } };

describe("Gemini response parsing", () => {
  it("reads function calls, text and keeps the model content whole (thought signatures)", () => {
    const parsed = parseGeminiResponse(modelSays({ text: "Let me check." }, { ...call("find_products", { query: "tea" }, "c1"), thoughtSignature: "sig" }));
    expect(parsed.calls).toEqual([{ id: "c1", rawId: "c1", name: "find_products", args: { query: "tea" } }]);
    expect(parsed.text).toBe("Let me check.");
    expect(parsed.content.parts[1]).toHaveProperty("thoughtSignature", "sig");
  });

  it("ignores thought text and fails on a blocked prompt, no candidate or a bad stop", () => {
    expect(parseGeminiResponse(modelSays({ text: "thinking", thought: true }, { text: "Hi" })).text).toBe("Hi");
    expect(() => parseGeminiResponse({ promptFeedback: { blockReason: "SAFETY" } })).toThrow(/blocked/);
    expect(() => parseGeminiResponse({ candidates: [] })).toThrow(/no candidate/);
    expect(() => parseGeminiResponse({ candidates: [{ content: { parts: [] }, finishReason: "MALFORMED_FUNCTION_CALL" }] })).toThrow(/MALFORMED_FUNCTION_CALL/);
  });

  it("turns an MCP tool into a declaration with its JSON Schema, minus $schema", () => {
    const d = toGeminiDeclaration({ name: "list_orders", description: "Lists orders", inputSchema: { $schema: "x", type: "object", properties: { limit: { type: "integer" } } } });
    expect(d).toEqual({ name: "list_orders", description: "Lists orders", parametersJsonSchema: { type: "object", properties: { limit: { type: "integer" } } } });
  });
});

describe("Gemini tool loop and scoring", () => {
  const prompt = { id: "eval-x", request: "Find tea", expected_tool: "find_products" };

  it("runs the expected tool on staging, sends the result back, and passes", async () => {
    const sent: unknown[][] = [];
    const replies = [modelSays(call("find_products", { query: "tea" }, "c1")), modelSays({ text: "Found 2 teas." })];
    const ran: string[] = [];
    const transcript = await runGeminiPrompt({
      prompt,
      generate: async (contents) => (sent.push(structuredClone(contents)), replies.shift()),
      mcp: { callTool: async (name) => (ran.push(name), okResult) },
    });
    expect(ran).toEqual(["find_products"]);
    expect(scorePrompt(prompt, transcript)).toMatchObject({ pass: true, reason: "expected tool called" });
    // second request: user, model call (as returned), functionResponse with the call id
    expect(sent[1]).toHaveLength(3);
    expect(sent[1]?.[2]).toEqual({ role: "user", parts: [{ functionResponse: { id: "c1", name: "find_products", response: { result: JSON.stringify({ rows: 1 }) } } }] });
  });

  it("fails a prompt when the tool returns an error, a different tool is used, or none", async () => {
    const once = (reply: unknown) => {
      const replies = [reply, modelSays({ text: "done" })];
      return async () => replies.shift();
    };
    const errored = await runGeminiPrompt({ prompt, generate: once(modelSays(call("find_products"))), mcp: { callTool: async () => ({ ...okResult, isError: true }) } });
    expect(scorePrompt(prompt, errored).reason).toBe("expected tool returned an error");
    const thrown = await runGeminiPrompt({ prompt, generate: once(modelSays(call("find_products"))), mcp: { callTool: async () => { throw new Error("HTTP 500"); } } });
    expect(scorePrompt(prompt, thrown).reason).toBe("expected tool returned an error");
    const other = await runGeminiPrompt({ prompt, generate: once(modelSays(call("list_products"))), mcp: { callTool: async () => okResult } });
    expect(scorePrompt(prompt, other).reason).toBe("a different tool was called");
    const none = await runGeminiPrompt({ prompt, generate: async () => modelSays({ text: "Tea is popular." }), mcp: { callTool: async () => okResult } });
    expect(scorePrompt(prompt, none).reason).toBe("no tool called");
  });

  it("never runs a tool that was not offered (a write tool)", async () => {
    const ran: string[] = [];
    const replies = [modelSays(call("create_order", { productId: 1 })), modelSays({ text: "I can't." })];
    const transcript = await runGeminiPrompt({ prompt, generate: async () => replies.shift(), mcp: { callTool: async (n) => (ran.push(n), okResult) } });
    expect(ran).toEqual([]);
    expect(transcript).toContainEqual({ type: "mcp_tool_result", tool_use_id: "0:call_0", is_error: true });
  });

  it("offers Gemini only the read-only tools from tools/list", () => {
    const tools = [{ name: "find_products" }, { name: "create_order" }, { name: "list_orders" }];
    const provider = geminiProvider({ apiKey: "k", model: "m", tools, mcp: { listTools: async () => tools, callTool: async () => okResult } });
    expect(provider.offered).toEqual(["find_products", "list_orders"]);
  });

  it("keeps the 27/30 gate: an API failure leaves a prompt unscored and fails the run", () => {
    const pass = (id: string) => ({ id, expected: "x", called: ["x"], pass: true, reason: "" });
    expect(summarize(Array.from({ length: 29 }, (_, i) => pass(`p${i}`)), 0.9, 30).gate).toBe("FAIL");
    expect(summarize(Array.from({ length: 30 }, (_, i) => pass(`p${i}`)), 0.9, 30).gate).toBe("PASS");
  });
});

describe("API failures", () => {
  it("retries 429 and 5xx, honouring Google's retryDelay, then succeeds", async () => {
    const waits: number[] = [];
    const replies = [
      json(429, { error: { code: 429, status: "RESOURCE_EXHAUSTED", message: "quota", details: [{ retryDelay: "3s" }] } }),
      json(503, { error: { code: 503, status: "UNAVAILABLE", message: "busy" } }),
      json(200, modelSays({ text: "ok" })),
    ];
    const retries: string[] = [];
    const result = await postJson({
      url: "u",
      headers: {},
      body: {},
      provider: "gemini",
      fetchImpl: async () => replies.shift()!,
      sleep: async (ms) => void waits.push(ms),
      onRetry: (info) => void retries.push(`${info.status} ${info.kind} ${info.attempt}`),
    });
    expect(result.candidates).toHaveLength(1);
    expect(waits[0]).toBe(3000);
    expect(retries).toEqual(["429 RESOURCE_EXHAUSTED 1", "503 UNAVAILABLE 2"]);
  });

  it("throws on a non-retryable error or when retries run out, without the key in the message", async () => {
    const bad = () => json(400, { error: { code: 400, status: "INVALID_ARGUMENT", message: "bad schema" } });
    await expect(postJson({ url: "u", headers: { "x-goog-api-key": "SECRET" }, body: {}, provider: "gemini", fetchImpl: async () => bad(), sleep: noSleep })).rejects.toThrow(/gemini API 400 INVALID_ARGUMENT: bad schema/);
    const busy = () => json(429, { error: { status: "RESOURCE_EXHAUSTED", message: "daily quota" } });
    const err = await postJson({ url: "u", headers: { "x-goog-api-key": "SECRET" }, body: {}, provider: "gemini", fetchImpl: async () => busy(), sleep: noSleep, attempts: 3 }).catch((e: Error) => e);
    expect(String(err)).toMatch(/429 RESOURCE_EXHAUSTED/);
    expect(String(err)).not.toContain("SECRET");
  });

  it("retries a network failure or a timeout, then succeeds", async () => {
    const retries: string[] = [];
    const timeout = Object.assign(new Error("timed out"), { name: "TimeoutError" });
    const outcomes: (Error | Response)[] = [new TypeError("fetch failed"), timeout, json(200, modelSays({ text: "ok" }))];
    let signal: AbortSignal | undefined;
    const result = await postJson({
      url: "u",
      headers: {},
      body: {},
      provider: "gemini",
      fetchImpl: async (_u, init) => {
        signal = init.signal ?? undefined;
        const next = outcomes.shift()!;
        if (next instanceof Error) throw next;
        return next;
      },
      sleep: noSleep,
      onRetry: (info) => void retries.push(`${info.status} ${info.kind}`),
    });
    expect(result.candidates).toHaveLength(1);
    expect(retries).toEqual(["0 NETWORK (fetch failed)", "0 NETWORK (no answer within 120 s)"]);
    expect(signal).toBeInstanceOf(AbortSignal); // every request carries the per-request timeout
  });

  it("gives up on repeated network failures with a clear error", async () => {
    const err = await postJson({ url: "u", headers: {}, body: {}, provider: "gemini", fetchImpl: async () => { throw new TypeError("fetch failed"); }, sleep: noSleep, attempts: 2 }).catch((e: Error) => e);
    expect(String(err)).toMatch(/gemini API network error: fetch failed/);
  });

  it("stops at once on a DAILY quota 429 and names the quota; a per-minute 429 is retried", async () => {
    const daily = { error: { code: 429, status: "RESOURCE_EXHAUSTED", message: "You exceeded your current quota.\n* details", details: [{ "@type": "type.googleapis.com/google.rpc.QuotaFailure", violations: [{ quotaMetric: "generativelanguage.googleapis.com/generate_content_free_tier_requests", quotaId: "GenerateRequestsPerDayPerProjectPerModel-FreeTier" }] }, { retryDelay: "40s" }] } };
    const perMinute = { error: { code: 429, status: "RESOURCE_EXHAUSTED", message: "quota", details: [{ violations: [{ quotaId: "GenerateRequestsPerMinutePerProjectPerModel-FreeTier" }] }, { retryDelay: "5s" }] } };
    expect(isDailyQuotaError(daily)).toBe(true);
    expect(isDailyQuotaError(perMinute)).toBe(false);
    let calls = 0;
    const err = await postJson({ url: "u", headers: {}, body: {}, provider: "gemini", fetchImpl: async () => (calls++, json(429, daily)), sleep: noSleep }).catch((e: Error) => e);
    expect(err).toBeInstanceOf(DailyQuotaError);
    expect(calls).toBe(1);
    expect(String(err)).toContain("[quota: GenerateRequestsPerDayPerProjectPerModel-FreeTier]");
    expect(String(err)).not.toContain("* details"); // first line of the message only
    const replies = [json(429, perMinute), json(200, modelSays({ text: "ok" }))];
    expect((await postJson({ url: "u", headers: {}, body: {}, provider: "gemini", fetchImpl: async () => replies.shift()!, sleep: noSleep })).candidates).toHaveLength(1);
  });

  it("a daily quota error is not swallowed by the tool loop (the run can stop early)", async () => {
    const prompt = { id: "q", request: "hi", expected_tool: "find_products" };
    await expect(runGeminiPrompt({ prompt, generate: async () => { throw new DailyQuotaError("gemini API 429"); }, mcp: { callTool: async () => okResult } })).rejects.toBeInstanceOf(DailyQuotaError);
  });

  it("sends the key in a header, never in the URL", async () => {
    let seen: { url: string; headers: Record<string, string> } | undefined;
    const tools = [{ name: "find_products" }];
    const provider = geminiProvider({
      apiKey: "KEY123",
      model: "gemini-3.8-flash",
      tools,
      mcp: { listTools: async () => tools, callTool: async () => okResult },
      fetchImpl: async (url, init) => ((seen = { url, headers: init.headers as Record<string, string> }), json(200, modelSays({ text: "hi" }))),
      sleep: noSleep,
    });
    await provider.runPrompt({ id: "p", request: "hi", expected_tool: "find_products" });
    expect(seen?.url).toBe("https://generativelanguage.googleapis.com/v1beta/models/gemini-3.8-flash:generateContent");
    expect(seen?.url).not.toContain("KEY123");
    expect(seen?.headers["x-goog-api-key"]).toBe("KEY123");
  });

  it("lists both providers with their key variables; Anthropic stays available", () => {
    expect(PROVIDERS.gemini?.keyVar).toBe("GEMINI_API_KEY");
    expect(PROVIDERS.anthropic?.keyVar).toBe("ANTHROPIC_API_KEY");
    expect(anthropicProvider({ apiKey: "k", model: "m", mcpUrl: "https://s/mcp", token: "t" }).offered).toContain("find_products");
  });
});

describe("MCP client (Streamable HTTP, 2026-07-28)", () => {
  it("sends per-request protocol headers and _meta, follows pagination", async () => {
    const requests: { headers: Record<string, string>; body: any }[] = [];
    const pages = [{ tools: [{ name: "a" }], nextCursor: "n1" }, { tools: [{ name: "b" }] }];
    const client = createMcpClient({
      url: "https://staging/mcp",
      token: "tok",
      fetchImpl: async (_url, init) => {
        const body = JSON.parse(String(init.body));
        requests.push({ headers: init.headers as Record<string, string>, body });
        return json(200, { jsonrpc: "2.0", id: body.id, result: pages.shift() });
      },
    });
    expect((await client.listTools()).map((t) => t.name)).toEqual(["a", "b"]);
    expect(requests[0]?.headers).toMatchObject({ "mcp-protocol-version": "2026-07-28", "mcp-method": "tools/list", authorization: "Bearer tok" });
    expect(requests[0]?.body.params._meta["io.modelcontextprotocol/protocolVersion"]).toBe("2026-07-28");
    expect(requests[1]?.body.params.cursor).toBe("n1");
  });

  it("reads SSE bodies and sets Mcp-Name on tools/call", async () => {
    let headers: Record<string, string> = {};
    const client = createMcpClient({
      url: "u",
      token: "t",
      fetchImpl: async (_u, init) => {
        headers = init.headers as Record<string, string>;
        const id = JSON.parse(String(init.body)).id;
        return new Response(`event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", id, result: okResult })}\n\n`, { headers: { "content-type": "text/event-stream" } });
      },
    });
    expect(await client.callTool("find_products", { query: "tea" })).toEqual(okResult);
    expect(headers["mcp-name"]).toBe("find_products");
    expect(parseRpcBody('data: {"id":2,"result":1}\ndata: {"id":3,"result":2}', "text/event-stream", 3)).toEqual({ id: 3, result: 2 });
  });

  it("throws on a rejected token (without echoing the body) and on a JSON-RPC error", async () => {
    const denied = createMcpClient({ url: "u", token: "t", fetchImpl: async () => new Response("secret-ish body", { status: 401 }) });
    const err = await denied.listTools().catch((e: Error) => e);
    expect(String(err)).toMatch(/401 \(token rejected\)/);
    expect(String(err)).not.toContain("secret-ish");
    const rpcError = createMcpClient({ url: "u", token: "t", fetchImpl: async () => json(200, { jsonrpc: "2.0", id: 1, error: { code: -32602, message: "Unknown tool" } }) });
    await expect(rpcError.callTool("nope", {})).rejects.toThrow(/-32602 Unknown tool/);
  });
});
