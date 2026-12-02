// Client ID Metadata Documents (CIMD): the client's ID is an https URL, and our
// server fetches that URL to learn the client's name and redirect URIs.
//
// STATUS: OFF BY DEFAULT, and off in production (CIMD_ENABLED = "false").
//
// Why off: fetching a URL that a stranger chose is a server-side request
// forgery risk. Better Auth requires the fetch to resolve DNS once, reject
// private and special-use addresses, PIN the checked address for the
// connection, and refuse redirects. Its ready-made transport does this with
// node:dns + node:https. A Cloudflare Worker's fetch() takes a hostname and
// resolves it itself; we found no Workers API that connects HTTPS to an IP
// address we checked ourselves. So DNS-rebinding protection cannot be
// guaranteed here. Cloudflare blocking private networks plus the allowlist
// below REDUCE the risk; they are NOT equivalent to DNS pinning.
//
// While it is off, the server does not advertise CIMD, and Claude and ChatGPT
// register through Dynamic Client Registration instead (both document that).
import { cimd } from "@better-auth/cimd";

// Only these client_id URLs may ever be fetched. ChatGPT's are documented at
// https://developers.openai.com/apps-sdk/build/auth (checked 2026-11-29).
// Anthropic documents no CIMD URL for claude.ai or Claude Desktop, so none is
// listed for Claude.
const ALLOWED_CLIENT_ID_URLS: readonly RegExp[] = [
  /^https:\/\/chatgpt\.com\/oauth\/client\.json$/,
  /^https:\/\/chatgpt\.com\/oauth\/[A-Za-z0-9_-]{1,128}\/client\.json$/,
];

export function isAllowedClientIdUrl(url: string): boolean {
  return ALLOWED_CLIENT_ID_URLS.some((pattern) => pattern.test(url));
}

/**
 * The strongest transport we can build on Workers. Better Auth itself already
 * passes redirect: "manual", a 5 KB size cap and a timeout; we add a second
 * allowlist check and refuse any redirect response outright.
 */
export async function workersMetadataFetch(
  input: RequestInfo | URL,
  init?: RequestInit,
): Promise<Response> {
  const url = input instanceof Request ? input.url : String(input);
  if (!isAllowedClientIdUrl(url)) {
    throw new TypeError("client_id URL is not on the allowlist");
  }
  const response = await fetch(url, { ...init, redirect: "manual" });
  if (response.status >= 300 && response.status < 400) {
    throw new TypeError("metadata document fetch must not follow redirects");
  }
  return response;
}

/** The Better Auth CIMD plugin, configured for MCP 2026-07-28. Used only when enabled. */
export function cimdPlugin() {
  return cimd({
    fetchClientMetadataResource: workersMetadataFetch,
    metadataProfile: "mcp-2026-07-28",
    isMetadataDocumentUrlAllowed: (url) => isAllowedClientIdUrl(String(url)),
  });
}
