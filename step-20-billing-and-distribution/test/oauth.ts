// Test helpers that run the REAL OAuth flow against the Worker, the same steps
// Claude and ChatGPT take: register a client (DCR), sign in, authorize with
// PKCE, consent, and exchange the code for an access token.
import { exports } from "cloudflare:workers";
import { rawRpc } from "./helpers";

// Pre-generated JWT with a deliberately incorrect audience claim (aud:
// https://evil-domain.com/mcp differs from expected https://learn-mcp-step-18.echomcp.workers.dev/mcp).
// Signed with the project's BETTER_AUTH_SECRET (HS256).
export const WRONG_AUDIENCE_JWT = 'eyJhbGciOiAiSFMyNTYiLCAidHlwIjogIkpXVCJ9.eyJzdWIiOiAidGVzdC11c2VyLTEyMyIsICJvcmdfaWQiOiAidGVzdC1vcmctMTIzIiwgImF1ZCI6ICJodHRwczovL2V2aWwtZG9tYWluLmNvbS9tY3AiLCAiaXNzIjogImh0dHBzOi8vbGVhcm4tbWNwLXN0ZXAtMTcuZWNob21jcC53b3JrZXJzLmRldi9hcGkvYXV0aCIsICJleHAiOiA5OTk5OTk5OTk5LCAiaWF0IjogOTk5OTk5OTk5OX0=.8KygCyp_kAfyPeyD-uZqJzth-gekucfGZ9oJA026f10';

export const BASE = "https://example.com";
export const MCP_URL = `${BASE}/mcp`;
export const CLAUDE_CALLBACK = "https://claude.ai/api/mcp/auth_callback";
export const PASSWORD = "correct-horse-battery-staple";
const SCOPE = "openid profile email offline_access tools:read tools:write tools:admin";

/** Sends one request to the Worker under test. Never follows redirects. */
export function send(path: string, init: RequestInit = {}): Promise<Response> {
  const url = path.startsWith("http") ? path : `${BASE}${path}`;
  return exports.default.fetch(new Request(url, { redirect: "manual", ...init }));
}

/** Turns Set-Cookie headers into one Cookie header for the next request. */
function cookieHeader(response: Response): string {
  return response.headers
    .getSetCookie()
    .map((cookie) => cookie.split(";")[0])
    .join("; ");
}

function jsonPost(path: string, body: unknown, cookie?: string): Promise<Response> {
  return send(path, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json",
      // Better Auth only accepts browser-style POSTs from trusted origins.
      origin: BASE,
      ...(cookie ? { cookie } : {}),
    },
    body: JSON.stringify(body),
  });
}

export type TestUser = { email: string; cookie: string; userId: string };

let counter = 0;
/** Creates a new user (which also creates their personal company) and signs in. */
export async function signUp(name = "Test User"): Promise<TestUser> {
  counter += 1;
  const email = `user${counter}-${crypto.randomUUID().slice(0, 8)}@example.test`;
  const response = await jsonPost("/api/auth/sign-up/email", { email, password: PASSWORD, name });
  if (response.status !== 200) {
    throw new Error(`sign-up failed: HTTP ${response.status} ${await response.text()}`);
  }
  const data = (await response.json()) as { user: { id: string } };
  return { email, cookie: cookieHeader(response), userId: data.user.id };
}

/** Dynamic Client Registration, as an MCP client does on first connect. */
export async function registerClient(
  redirectUris: string[] = [CLAUDE_CALLBACK],
  applicationType: "web" | "native" = "web",
): Promise<string> {
  const response = await jsonPost("/api/auth/oauth2/register", {
    client_name: "Vitest MCP client",
    application_type: applicationType,
    redirect_uris: redirectUris,
    token_endpoint_auth_method: "none",
    grant_types: ["authorization_code", "refresh_token"],
    response_types: ["code"],
  });
  if (response.status !== 200 && response.status !== 201) {
    throw new Error(`register failed: HTTP ${response.status} ${await response.text()}`);
  }
  return ((await response.json()) as { client_id: string }).client_id;
}

function base64Url(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

export async function pkcePair(): Promise<{ verifier: string; challenge: string }> {
  const verifier = base64Url(crypto.getRandomValues(new Uint8Array(32)));
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
  return { verifier, challenge: base64Url(new Uint8Array(digest)) };
}

export type AuthorizeOptions = {
  clientId: string;
  cookie?: string;
  redirectUri?: string;
  challenge?: string;
  method?: string;
  resource?: string;
  /** Scopes to request; defaults to SCOPE. A subset of the client's scopes is allowed. */
  scope?: string;
};

/** GET /oauth2/authorize. Returns the raw response (normally a redirect). */
export function authorize(options: AuthorizeOptions): Promise<Response> {
  const params = new URLSearchParams({
    response_type: "code",
    client_id: options.clientId,
    redirect_uri: options.redirectUri ?? CLAUDE_CALLBACK,
    scope: options.scope ?? SCOPE,
    state: "test-state",
    resource: options.resource ?? MCP_URL,
  });
  if (options.challenge !== undefined) {
    params.set("code_challenge", options.challenge);
    params.set("code_challenge_method", options.method ?? "S256");
  }
  return send(`/api/auth/oauth2/authorize?${params}`, {
    headers: options.cookie ? { cookie: options.cookie } : {},
  });
}

/** Follows authorize -> consent and returns the URL the client is sent back to. */
export async function authorizeAndConsent(options: AuthorizeOptions & { cookie: string }): Promise<URL> {
  const response = await authorize(options);
  const location = response.headers.get("location");
  if (!location) throw new Error(`authorize did not redirect: HTTP ${response.status} ${await response.text()}`);
  let target = new URL(location, BASE);
  // Step 07: a user in more than one company is first sent to /choose-company.
  // The test continues with the company already active in the session (set
  // with /organization/set-active beforehand), as the page's Continue does.
  if (target.pathname === "/choose-company") {
    const resumed = await jsonPost(
      "/api/auth/oauth2/continue",
      { postLogin: true, oauth_query: target.search.slice(1) },
      options.cookie,
    );
    const data = (await resumed.json()) as { url?: string };
    if (!data.url) throw new Error(`continue failed: HTTP ${resumed.status} ${JSON.stringify(data)}`);
    target = new URL(data.url, BASE);
  }
  if (target.pathname !== "/consent") return target;
  const consent = await jsonPost(
    "/api/auth/oauth2/consent",
    { accept: true, oauth_query: target.search.slice(1) },
    options.cookie,
  );
  const data = (await consent.json()) as { url?: string };
  if (!data.url) throw new Error(`consent failed: HTTP ${consent.status} ${JSON.stringify(data)}`);
  return new URL(data.url, BASE);
}

/** POST /oauth2/token with an authorization code. Returns the raw response. */
export function exchangeCode(options: {
  clientId: string;
  code: string;
  verifier?: string;
  redirectUri?: string;
  resource?: string;
}): Promise<Response> {
  const body = new URLSearchParams({
    grant_type: "authorization_code",
    code: options.code,
    client_id: options.clientId,
    redirect_uri: options.redirectUri ?? CLAUDE_CALLBACK,
    resource: options.resource ?? MCP_URL,
  });
  if (options.verifier !== undefined) body.set("code_verifier", options.verifier);
  return send("/api/auth/oauth2/token", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
    body,
  });
}

/** The whole flow for one user: returns an access token for /mcp. */
export async function accessTokenFor(user: TestUser, clientId?: string, scope?: string): Promise<string> {
  const client = clientId ?? (await registerClient());
  const { verifier, challenge } = await pkcePair();
  const callback = await authorizeAndConsent({ clientId: client, cookie: user.cookie, challenge, scope });
  const code = callback.searchParams.get("code");
  if (!code) throw new Error(`no code in callback: ${callback.href}`);
  const response = await exchangeCode({ clientId: client, code, verifier });
  const data = (await response.json()) as { access_token?: string };
  if (!data.access_token) throw new Error(`token failed: HTTP ${response.status} ${JSON.stringify(data)}`);
  return data.access_token;
}

/** Decodes a JWT's header and payload WITHOUT verifying it (tests only). */
export function decodeJwt(token: string): { header: Record<string, unknown>; payload: Record<string, unknown> } {
  const [header = "", payload = ""] = token.split(".");
  const decode = (part: string) => JSON.parse(atob(part.replace(/-/g, "+").replace(/_/g, "/")));
  return { header: decode(header), payload: decode(payload) };
}

/** Re-export rawRpc from test/helpers for convenience in audience-related tests. */
export { rawRpc };
