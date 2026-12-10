// Step 18: the model providers for the staging eval (scripts/eval-staging.mjs).
//
// Both providers return the transcript in ONE shape, so the scoring in claude-eval-score.mjs is
// the same whichever model runs:
//   { type: "mcp_tool_use", id, name }                 a tool the model called
//   { type: "mcp_tool_result", tool_use_id, is_error } its result
//   { type: "text", text }                             the model's words
//
// gemini     (default)  Google Gemini API, generateContent with function calling. This script is
//                       the MCP client (scripts/mcp-client.mjs): it lists the staging tools, offers
//                       only the read-only ones to the model, and runs each call on staging.
// anthropic  (optional) Claude API with the hosted MCP connector, which runs the tools itself.
//                       This is the provider the step 18 README names.
//
// fetchImpl and sleep are injectable so the tests run without a network.

import { READ_ONLY_TOOLS } from "./claude-eval-score.mjs";

export const PROVIDERS = {
  gemini: { keyVar: "GEMINI_API_KEY", defaultModel: "gemini-3.8-flash" },
  anthropic: { keyVar: "ANTHROPIC_API_KEY", defaultModel: "claude-opus-5-5" },
};

export const SYSTEM_PROMPT =
  "You are Stockroom's sales assistant for the signed-in user's company. " +
  "Use the connected Stockroom tools to answer; do not answer business data from memory. " +
  "Never create, change or delete anything.";

const MAX_RESULT_CHARS = 20000; // keep a tool result small enough for the model's context

// ---------------------------------------------------------------- shared HTTP retry

/** Seconds from a Google RetryInfo detail ("12s"), if present. */
function googleRetryDelayMs(detail) {
  const info = detail?.error?.details?.find?.((d) => typeof d?.retryDelay === "string");
  const seconds = info ? Number.parseFloat(info.retryDelay) : NaN;
  return Number.isFinite(seconds) ? Math.min(seconds * 1000, 60000) : null;
}

/** Google's QuotaFailure violations ("which quota ran out"), if the error carries them. */
function quotaViolations(detail) {
  const details = Array.isArray(detail?.error?.details) ? detail.error.details : [];
  return details.flatMap((d) => (Array.isArray(d?.violations) ? d.violations : []));
}

/** True when a 429 says a DAILY quota is used up: waiting minutes will not help. */
export function isDailyQuotaError(detail) {
  return quotaViolations(detail).some((v) => /per ?day/i.test(`${v?.quotaId ?? ""} ${v?.quotaMetric ?? ""}`));
}

/** Thrown when a daily quota is exhausted, so the run can stop early. Still a failure, never a pass. */
export class DailyQuotaError extends Error {
  constructor(message) {
    super(message);
    this.name = "DailyQuotaError";
  }
}

export const REQUEST_TIMEOUT_MS = 120000;

/**
 * POSTs JSON with retries for rate limits (429), server errors (5xx) and network failures
 * (a dropped connection, or no answer within timeoutMs). A daily-quota 429 is not retried: it
 * throws DailyQuotaError at once. Any other error, or running out of attempts, throws: the
 * prompt is then unscored and the gate fails. Error messages carry only the provider's error
 * status, message and quota name, never request headers.
 */
export async function postJson({ url, headers, body, provider, fetchImpl = fetch, sleep, attempts = 5, onRetry, timeoutMs = REQUEST_TIMEOUT_MS }) {
  const wait = sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  for (let attempt = 1; attempt <= attempts; attempt++) {
    let response;
    try {
      response = await fetchImpl(url, {
        method: "POST",
        headers: { "content-type": "application/json", ...headers },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (error) {
      // Network failure or timeout: the request never got an answer.
      const reason = error?.name === "TimeoutError" || error?.name === "AbortError" ? `no answer within ${Math.round(timeoutMs / 1000)} s` : String(error?.message ?? error);
      if (attempt === attempts) throw new Error(`${provider} API network error: ${reason}`);
      const delay = 2000 * attempt * attempt;
      onRetry?.({ provider, status: 0, kind: `NETWORK (${reason})`, attempt, delayMs: delay });
      await wait(delay);
      continue;
    }
    if (response.ok) return response.json();
    const detail = await response.json().catch(() => ({}));
    const kind = detail?.error?.status ?? detail?.error?.type ?? "error";
    const quotas = quotaViolations(detail).map((v) => v?.quotaId ?? v?.quotaMetric).filter(Boolean);
    const message = `${provider} API ${response.status} ${kind}: ${String(detail?.error?.message ?? "").split("\n")[0].slice(0, 200)}${quotas.length ? ` [quota: ${quotas.join(", ")}]` : ""}`.trim();
    if (response.status === 429 && isDailyQuotaError(detail)) throw new DailyQuotaError(message);
    const retryable = response.status === 429 || response.status >= 500;
    if (!retryable || attempt === attempts) throw new Error(message);
    const delay = googleRetryDelayMs(detail) ?? 2000 * attempt * attempt;
    // Reported so a slow run shows WHY it is slow (rate limit or overload), never with headers.
    onRetry?.({ provider, status: response.status, kind, attempt, delayMs: delay });
    await wait(delay);
  }
  throw new Error("unreachable");
}

// ---------------------------------------------------------------- Gemini

/** An MCP tool as a Gemini function declaration (full JSON Schema via parametersJsonSchema). */
export function toGeminiDeclaration(tool) {
  const { $schema, ...schema } = tool.inputSchema ?? { type: "object", properties: {} };
  return { name: tool.name, description: tool.description ?? "", parametersJsonSchema: schema };
}

/** Reads a generateContent response: the model's content (kept whole, for thought signatures), calls and text. */
export function parseGeminiResponse(json) {
  const blockReason = json?.promptFeedback?.blockReason;
  if (blockReason) throw new Error(`gemini blocked the prompt: ${blockReason}`);
  const candidate = json?.candidates?.[0];
  if (!candidate) throw new Error("gemini returned no candidate");
  const finishReason = candidate.finishReason ?? "STOP";
  const content = candidate.content ?? { role: "model", parts: [] };
  const parts = Array.isArray(content.parts) ? content.parts : [];
  const calls = parts
    .filter((p) => p.functionCall && typeof p.functionCall.name === "string")
    .map((p, i) => ({ id: p.functionCall.id ?? `call_${i}`, rawId: p.functionCall.id, name: p.functionCall.name, args: p.functionCall.args ?? {} }));
  const text = parts.filter((p) => typeof p.text === "string" && !p.thought).map((p) => p.text).join("");
  if (calls.length === 0 && ["SAFETY", "PROHIBITED_CONTENT", "BLOCKLIST", "SPII", "MALFORMED_FUNCTION_CALL", "MISSING_THOUGHT_SIGNATURE", "MALFORMED_RESPONSE"].includes(finishReason)) {
    throw new Error(`gemini stopped: ${finishReason}`);
  }
  return { content: { role: "model", parts }, calls, text, finishReason };
}

/** A tool result for the model: structured content if any, else the text, cut to a safe size. */
function toolResultForModel(result) {
  const payload = result?.structuredContent ?? (result?.content ?? []).filter((c) => c.type === "text").map((c) => c.text).join("\n");
  let text = typeof payload === "string" ? payload : JSON.stringify(payload);
  if (text.length > MAX_RESULT_CHARS) text = `${text.slice(0, MAX_RESULT_CHARS)}… (truncated)`;
  return { result: text, isError: result?.isError === true };
}

/**
 * Runs one prompt through Gemini with the staging tools. generate(contents) returns a raw
 * generateContent response; mcp.callTool runs a tool on staging. Only allowed tools are run.
 */
export async function runGeminiPrompt({ prompt, generate, mcp, allowed = READ_ONLY_TOOLS, maxTurns = 6 }) {
  const transcript = [];
  const contents = [{ role: "user", parts: [{ text: prompt.request }] }];
  for (let turn = 0; turn < maxTurns; turn++) {
    const { content, calls, text } = parseGeminiResponse(await generate(contents));
    if (text) transcript.push({ type: "text", text });
    if (calls.length === 0) return transcript;
    contents.push(content); // exactly as returned, so thought signatures go back unchanged
    const responses = [];
    for (const call of calls) {
      const id = `${turn}:${call.id}`; // unique across turns, for matching results to calls
      // Step 19: the arguments are kept too, so the dashboard eval can check the intents.
      transcript.push({ type: "mcp_tool_use", id, name: call.name, input: call.args ?? {} });
      let outcome;
      if (!allowed.includes(call.name)) {
        // The model was never offered this tool; refuse rather than run anything.
        outcome = { result: `Tool ${call.name} is not available in this eval.`, isError: true };
      } else {
        try {
          outcome = toolResultForModel(await mcp.callTool(call.name, call.args));
        } catch (error) {
          outcome = { result: error instanceof Error ? error.message : String(error), isError: true };
        }
      }
      transcript.push({ type: "mcp_tool_result", tool_use_id: id, is_error: outcome.isError });
      const functionResponse = { name: call.name, response: outcome.isError ? { error: outcome.result } : { result: outcome.result } };
      if (call.rawId) functionResponse.id = call.rawId;
      responses.push({ functionResponse });
    }
    contents.push({ role: "user", parts: responses });
  }
  return transcript;
}

export function geminiProvider({ apiKey, model, mcp, tools, fetchImpl = fetch, sleep, onRetry }) {
  const declarations = tools.filter((t) => READ_ONLY_TOOLS.includes(t.name)).map(toGeminiDeclaration);
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`;
  const generate = (contents) =>
    postJson({
      url,
      headers: { "x-goog-api-key": apiKey },
      body: {
        systemInstruction: { parts: [{ text: SYSTEM_PROMPT }] },
        contents,
        tools: [{ functionDeclarations: declarations }],
        toolConfig: { functionCallingConfig: { mode: "AUTO" } },
      },
      provider: "gemini",
      fetchImpl,
      sleep,
      onRetry,
    });
  return { offered: declarations.map((d) => d.name), runPrompt: (prompt) => runGeminiPrompt({ prompt, generate, mcp }) };
}

// ---------------------------------------------------------------- Anthropic (optional)

export function anthropicProvider({ apiKey, model, mcpUrl, token, fetchImpl = fetch, sleep, onRetry }) {
  const serverName = "stockroom-staging";
  const toolset = {
    type: "mcp_toolset",
    mcp_server_name: serverName,
    default_config: { enabled: false },
    configs: Object.fromEntries(READ_ONLY_TOOLS.map((name) => [name, { enabled: true }])),
  };
  async function runPrompt(prompt) {
    const messages = [{ role: "user", content: prompt.request }];
    const content = [];
    for (let turn = 0; turn < 3; turn++) {
      const result = await postJson({
        url: "https://api.anthropic.com/v1/messages",
        headers: { "x-api-key": apiKey, "anthropic-version": "2023-06-01", "anthropic-beta": "mcp-client-2025-11-20" },
        body: {
          model,
          max_tokens: 4096,
          system: SYSTEM_PROMPT,
          messages,
          mcp_servers: [{ type: "url", url: mcpUrl, name: serverName, authorization_token: token }],
          tools: [toolset],
        },
        provider: "anthropic",
        fetchImpl,
        sleep,
        onRetry,
      });
      content.push(...(result.content ?? []));
      if (result.stop_reason !== "pause_turn") break;
      messages.push({ role: "assistant", content: result.content });
    }
    return content;
  }
  return { offered: [...READ_ONLY_TOOLS], runPrompt };
}
