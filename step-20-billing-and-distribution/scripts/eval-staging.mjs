// Step 18: the automated eval against STAGING, the release gate before a production approval.
// Step 19: runs against the Step 19 deployment (learn-mcp-step-20, non-production) and has two
// prompt sets: `npm run eval:live` (the 30 Step 18 regression prompts, evals/prompts.json) and
// `npm run eval:dashboard` (--set=dashboard: the 20 dashboard prompts, evals/dashboard-prompts.json,
// scored on the expected tool AND the expected intents). It refuses every Step 18 URL.
//
// It sends each of the 30 prompts in evals/prompts.json to a model that has the deployed staging
// server's read-only tools, and checks that the model called the expected tool and the call did
// not fail (scoring in scripts/claude-eval-score.mjs). The run fails (exit 1) when the pass rate
// is below the minimum (default 0.9 = 27/30, the same bar as the manual client runs), when any
// prompt could not be scored, or when a required setting is missing. It never passes on its own.
//
//   npm run eval:staging
//
// Provider (scripts/eval-providers.mjs), chosen by EVAL_PROVIDER:
//   gemini     (default) GEMINI_API_KEY. Google Gemini API free tier; this script is the MCP client.
//   anthropic  ANTHROPIC_API_KEY. The Claude API with its MCP connector, as the step 18 README
//              specifies. Kept so the gate can switch back by changing one setting.
//
// Staging token (both providers):
//   STAGING_EVAL_CLIENT_ID + STAGING_EVAL_REFRESH_TOKEN, from scripts/staging-eval-token.mjs, or,
//   for a local run, STAGING_MCP_ACCESS_TOKEN (valid one hour).
// Optional: STAGING_MCP_URL (default below), EVAL_MODEL, EVAL_MIN_PASS_RATE, EVAL_DELAY_MS.
//
// Safety: the token carries only tools:read, only the read-only tools are offered to the model,
// and any other tool call is refused before it reaches the server, so the eval cannot write.
// Keys and tokens are never printed; in GitHub Actions they are masked. The refresh token is
// single use (Better Auth rotates it), so each run needs a fresh one: see RELEASE.md.

import { readFile, writeFile, mkdir } from "node:fs/promises";
import path from "node:path";
import { READ_ONLY_TOOLS, expectedToolFor, scoreDashboardPrompt, scorePrompt, summarize } from "./claude-eval-score.mjs";
import { createMcpClient } from "./mcp-client.mjs";
import { DailyQuotaError, PROVIDERS, anthropicProvider, geminiProvider } from "./eval-providers.mjs";

const ROOT = path.join(import.meta.dirname, "..");
const MCP_URL = process.env.STAGING_MCP_URL || "https://learn-mcp-step-20.echomcp.workers.dev/mcp";
const DASHBOARD = process.argv.includes("--set=dashboard");
const PROMPTS_FILE = DASHBOARD ? "dashboard-prompts.json" : "prompts.json";
const score = DASHBOARD ? scoreDashboardPrompt : scorePrompt;
const PROVIDER = (process.env.EVAL_PROVIDER || "gemini").toLowerCase();
const MIN_PASS_RATE = Number(process.env.EVAL_MIN_PASS_RATE || "0.9");
const DELAY_MS = Number(process.env.EVAL_DELAY_MS || (PROVIDER === "gemini" ? "5000" : "0"));

function fail(message) {
  console.error(`eval-staging: ${message}`);
  process.exit(1);
}

function mask(value) {
  // GitHub Actions hides a masked value in every later log line.
  if (process.env.GITHUB_ACTIONS === "true" && value) console.log(`::add-mask::${value}`);
}

// ---- guards: staging only, a real threshold, a known provider with its key ----
if (!MCP_URL.startsWith("https://")) fail("STAGING_MCP_URL must be https");
// Step 20: never against a Step 18 or Step 19 Worker (still graded) or anything that is not Step 20.
if (MCP_URL.includes("learn-mcp-step-18") || MCP_URL.includes("learn-mcp-step-19") || !MCP_URL.includes("learn-mcp-step-20")) fail("refusing: this eval runs only against the Step 20 deployment");
// The step's bar is 27/30. It may be raised, never lowered.
if (!(MIN_PASS_RATE >= 0.9 && MIN_PASS_RATE <= 1)) fail("EVAL_MIN_PASS_RATE must be between 0.9 (27/30) and 1");
const config = PROVIDERS[PROVIDER];
if (!config) fail(`EVAL_PROVIDER must be one of: ${Object.keys(PROVIDERS).join(", ")}`);
const apiKey = process.env[config.keyVar];
if (!apiKey) fail(`${config.keyVar} is not set (EVAL_PROVIDER=${PROVIDER})`);
mask(apiKey);
const MODEL = process.env.EVAL_MODEL || config.defaultModel;

// ---- an access token for staging ----
async function accessToken() {
  const direct = process.env.STAGING_MCP_ACCESS_TOKEN;
  if (direct) {
    mask(direct);
    return direct;
  }
  const clientId = process.env.STAGING_EVAL_CLIENT_ID;
  const refreshToken = process.env.STAGING_EVAL_REFRESH_TOKEN;
  if (!clientId || !refreshToken) fail("set STAGING_EVAL_CLIENT_ID and STAGING_EVAL_REFRESH_TOKEN (or STAGING_MCP_ACCESS_TOKEN)");
  mask(refreshToken);
  const origin = new URL(MCP_URL).origin;
  const meta = await fetch(`${origin}/.well-known/oauth-authorization-server`);
  if (!meta.ok) fail(`authorization-server metadata returned ${meta.status}`);
  const { token_endpoint: tokenEndpoint } = await meta.json();
  if (typeof tokenEndpoint !== "string" || new URL(tokenEndpoint).origin !== origin) fail("unexpected token endpoint");
  const response = await fetch(tokenEndpoint, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: refreshToken, client_id: clientId, resource: MCP_URL }),
  });
  const body = await response.json().catch(() => ({}));
  if (!response.ok || typeof body.access_token !== "string") {
    // Only the OAuth error code is printed, never the body (it could hold a token).
    fail(`token refresh failed (${response.status} ${body.error ?? "unknown error"}). The refresh token is single use: create a new one with npm run eval:token:staging`);
  }
  mask(body.access_token);
  if (typeof body.refresh_token === "string") mask(body.refresh_token);
  return body.access_token;
}

// ---- main ----
const { prompts } = JSON.parse(await readFile(path.join(ROOT, "evals", PROMPTS_FILE), "utf8"));
if (!Array.isArray(prompts) || prompts.length === 0) fail(`evals/${PROMPTS_FILE} has no prompts`);
for (const p of prompts) if (expectedToolFor(p) === null) fail(`${p.id} names no expected tool or widget`);

const token = await accessToken();
const onRetry = ({ status, kind, attempt, delayMs }) =>
  console.log(`    retry: ${PROVIDER} answered ${status} ${kind}; attempt ${attempt}, waiting ${Math.round(delayMs / 1000)} s`);
let provider;
if (PROVIDER === "gemini") {
  const mcp = createMcpClient({ url: MCP_URL, token });
  let tools;
  try {
    tools = await mcp.listTools();
  } catch (error) {
    fail(`could not list the staging tools: ${error instanceof Error ? error.message : String(error)}`);
  }
  const missing = READ_ONLY_TOOLS.filter((name) => !tools.some((t) => t.name === name));
  if (missing.length) fail(`staging does not list these read-only tools: ${missing.join(", ")}`);
  provider = geminiProvider({ apiKey, model: MODEL, mcp, tools, onRetry });
} else {
  provider = anthropicProvider({ apiKey, model: MODEL, mcpUrl: MCP_URL, token, onRetry });
}
console.log(`Eval against staging: ${prompts.length} prompts, provider ${PROVIDER}, model ${MODEL}, ${provider.offered.length} read-only tools offered, minimum pass rate ${MIN_PASS_RATE}`);

const results = [];
let stoppedEarly = "";
for (const [index, prompt] of prompts.entries()) {
  if (stoppedEarly) break;
  if (index > 0 && DELAY_MS > 0) await new Promise((resolve) => setTimeout(resolve, DELAY_MS)); // free-tier pacing
  try {
    const scored = score(prompt, await provider.runPrompt(prompt));
    results.push(scored);
    console.log(`  ${scored.pass ? "PASS" : "FAIL"}  ${prompt.id}  expected ${scored.expected}  called [${scored.called.join(", ")}]${scored.intents?.length ? `  intents [${scored.intents.join(", ")}]` : ""}  ${scored.reason}`);
  } catch (error) {
    // A prompt that could not run is not scored, so the run can't reach the gate (see summarize).
    console.log(`  ERROR ${prompt.id}  ${error instanceof Error ? error.message : String(error)}`);
    if (error instanceof DailyQuotaError) {
      // Waiting will not bring a daily quota back; the rest of the prompts stay unscored (FAIL).
      stoppedEarly = `daily quota exhausted at ${prompt.id}; ${prompts.length - index - 1} prompts not run`;
      console.log(`  STOP  ${stoppedEarly}`);
    }
  }
}

const summary = summarize(results, MIN_PASS_RATE, prompts.length);
const report = { ranAt: new Date().toISOString(), environment: "step-20", promptSet: PROMPTS_FILE, mcpUrl: MCP_URL, provider: PROVIDER, model: MODEL, stoppedEarly: stoppedEarly || null, summary, results };
await mkdir(path.join(ROOT, "evals", "results"), { recursive: true });
await writeFile(path.join(ROOT, "evals", "results", DASHBOARD ? "dashboard-eval.json" : "live-eval.json"), JSON.stringify(report, null, 2));
const line =
  `${summary.passed}/${prompts.length} passed (${(summary.rate * 100).toFixed(1)}% of all ${prompts.length}), minimum ${(MIN_PASS_RATE * 100).toFixed(0)}%, ` +
  `${summary.total} of ${prompts.length} scored${stoppedEarly ? `; stopped early: ${stoppedEarly}` : ""}`;
await writeFile(
  path.join(ROOT, "evals", "results", DASHBOARD ? "dashboard-eval.md" : "live-eval.md"),
  `# Eval against staging: ${summary.gate}\n\n${line}\n\nProvider ${PROVIDER}, model ${MODEL}, run at ${report.ranAt}.\n\n` +
    results.map((r) => `- ${r.pass ? "PASS" : "FAIL"} ${r.id}: expected ${r.expected}, called ${r.called.join(", ") || "nothing"} (${r.reason})`).join("\n") +
    "\n",
);
if (process.env.GITHUB_STEP_SUMMARY) {
  await writeFile(process.env.GITHUB_STEP_SUMMARY, `### Eval against staging (${PROVIDER}, ${MODEL}): ${summary.gate}\n\n${line}\n`, { flag: "a" });
}
console.log(`Eval against staging: ${summary.gate}. ${line}`);
process.exit(summary.gate === "PASS" ? 0 : 1);
