// Which OAuth redirect (callback) URIs this server will send an authorization
// code to. A code sent to the wrong address is a stolen sign-in, so this is an
// exact allowlist, not a hostname check.
//
// Better Auth already requires the redirect_uri to EXACTLY match one the client
// registered. Because Dynamic Client Registration lets anyone register any
// address, we add this second rule at authorization time: the address must
// also be one of the callbacks the vendors document for their MCP clients.
//
// Sources (checked 2026-11-29):
// - Claude (claude.ai and Claude Desktop): https://claude.com/docs/connectors/building/authentication
// - ChatGPT: https://developers.openai.com/apps-sdk/build/auth

/** Exact callback URLs, compared as whole strings (no prefix matching). */
export const EXACT_CALLBACKS: readonly string[] = [
  "https://claude.ai/api/mcp/auth_callback",
  "https://chatgpt.com/connector_platform_oauth_redirect",
];

// ChatGPT's per-server callback is https://chatgpt.com/connector/oauth/{callback_id}.
// The id is one path segment of URL-safe characters; nothing may follow it.
const CHATGPT_CALLBACK_ID = /^https:\/\/chatgpt\.com\/connector\/oauth\/[A-Za-z0-9_-]{1,128}$/;

// Local development tools (MCP Inspector, Claude Code) run a tiny callback
// server on the developer's own machine. Only real loopback addresses, plain
// http (there is no certificate on localhost), and the documented paths.
const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);
const LOOPBACK_PATHS = new Set(["/callback", "/oauth/callback", "/oauth/callback/debug"]);

function isLoopbackCallback(uri: string): boolean {
  let url: URL;
  try {
    url = new URL(uri);
  } catch {
    return false;
  }
  return (
    url.protocol === "http:" &&
    LOOPBACK_HOSTS.has(url.hostname) &&
    url.username === "" &&
    url.password === "" &&
    url.search === "" &&
    url.hash === "" &&
    LOOPBACK_PATHS.has(url.pathname) &&
    // Reject odd spellings that parse to the same URL (for example a trailing
    // "#" or an encoded path): the URI must be exactly what URL prints back.
    url.href === uri
  );
}

/** True only for a callback URI on the allowlist above. */
export function isApprovedRedirectUri(uri: string): boolean {
  if (EXACT_CALLBACKS.includes(uri)) return true;
  if (CHATGPT_CALLBACK_ID.test(uri)) return true;
  return isLoopbackCallback(uri);
}
