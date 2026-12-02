// Security checks for the OAuth server and the /mcp gate.
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { isAllowedClientIdUrl, workersMetadataFetch } from "../src/cimd";
import { isApprovedRedirectUri } from "../src/redirect-policy";
import { rawRpc } from "./helpers";
import {
  BASE,
  CLAUDE_CALLBACK,
  MCP_URL,
  accessTokenFor,
  authorize,
  authorizeAndConsent,
  decodeJwt,
  exchangeCode,
  pkcePair,
  registerClient,
  send,
  signUp,
  type TestUser,
} from "./oauth";

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

// Any tool call goes through the same token gate. From Step 05 the probe is
// list_company_members (the KV notes tools were removed).
const callProbe = (token: string | undefined) =>
  rawRpc("tools/call", { name: "list_company_members", arguments: {} }, "list_company_members", token);

describe("discovery (what clients read after a 401)", () => {
  it("/mcp without a token is 401 with a resource_metadata link", async () => {
    const response = await callProbe(undefined);
    expect(response.status).toBe(401);
    const challenge = response.headers.get("www-authenticate") ?? "";
    expect(challenge).toMatch(/^Bearer /);
    expect(challenge).toContain(`resource_metadata="${BASE}/.well-known/oauth-protected-resource`);
  });

  it("protected-resource metadata names /mcp and our auth server", async () => {
    for (const path of ["/.well-known/oauth-protected-resource", "/.well-known/oauth-protected-resource/mcp"]) {
      const response = await send(path);
      expect(response.status).toBe(200);
      const metadata = (await response.json()) as { resource: string; authorization_servers: string[] };
      expect(metadata.resource).toBe(MCP_URL);
      expect(metadata.authorization_servers).toEqual([`${BASE}/api/auth`]);
    }
  });

  it("authorization-server metadata: S256 only, DCR on, CIMD NOT advertised", async () => {
    const response = await send("/.well-known/oauth-authorization-server/api/auth");
    expect(response.status).toBe(200);
    const metadata = (await response.json()) as Record<string, unknown>;
    expect(metadata.issuer).toBe(`${BASE}/api/auth`);
    expect(metadata.code_challenge_methods_supported).toEqual(["S256"]);
    expect(metadata.registration_endpoint).toBe(`${BASE}/api/auth/oauth2/register`);
    expect(metadata.client_id_metadata_document_supported).toBeUndefined();
  });
});

describe("token validation on /mcp", () => {
  let user: TestUser;
  let token: string;
  beforeAll(async () => {
    user = await signUp("Token Tester");
    token = await accessTokenFor(user);
  });

  it("accepts the real access token", async () => {
    expect((await callProbe(token)).status).toBe(200);
  });

  it("rejects garbage and a token with a broken signature", async () => {
    expect((await callProbe("not-a-jwt")).status).toBe(401);
    const [header, payload] = token.split(".");
    const forged = `${header}.${payload}.${"A".repeat(86)}`;
    expect((await callProbe(forged)).status).toBe(401);
  });

  it("rejects an unsigned (alg none) token claiming to be this user", async () => {
    const encode = (value: unknown) => btoa(JSON.stringify(value)).replace(/=+$/, "").replace(/\+/g, "-").replace(/\//g, "_");
    const { payload } = decodeJwt(token);
    const unsigned = `${encode({ alg: "none", typ: "at+jwt" })}.${encode(payload)}.`;
    expect((await callProbe(unsigned)).status).toBe(401);
  });

  it("rejects an ID token (signed by us, but not an access token for /mcp)", async () => {
    const client = await registerClient();
    const { verifier, challenge } = await pkcePair();
    const callback = await authorizeAndConsent({ clientId: client, cookie: user.cookie, challenge });
    const response = await exchangeCode({ clientId: client, code: callback.searchParams.get("code") ?? "", verifier });
    const { id_token: idToken } = (await response.json()) as { id_token?: string };
    expect(idToken).toBeTruthy();
    expect(decodeJwt(idToken!).header.typ).not.toBe("at+jwt");
    expect((await callProbe(idToken)).status).toBe(401);
  });

  it("rejects the token once it has expired", async () => {
    const { payload } = decodeJwt(token);
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime((Number(payload.exp) + 120) * 1000);
    expect((await callProbe(token)).status).toBe(401);
  });
});

describe("authorization request rules", () => {
  let user: TestUser;
  beforeAll(async () => {
    user = await signUp("Flow Tester");
  });

  // An authorization request that is refused must never send a code anywhere.
  function noCode(response: Response): void {
    const location = response.headers.get("location") ?? "";
    expect(location).not.toContain("code=");
  }

  it("refuses a request without PKCE", async () => {
    const client = await registerClient();
    const response = await authorize({ clientId: client, cookie: user.cookie });
    expect(response.status).not.toBe(200);
    noCode(response);
    expect(response.headers.get("location") ?? "").not.toContain("/consent");
  });

  it("refuses the 'plain' PKCE method (S256 only)", async () => {
    const client = await registerClient();
    const { verifier } = await pkcePair();
    const response = await authorize({ clientId: client, cookie: user.cookie, challenge: verifier, method: "plain" });
    noCode(response);
    expect(response.headers.get("location") ?? "").not.toContain("/consent");
  });

  it("refuses a code exchange with the wrong verifier or none", async () => {
    const client = await registerClient();
    const { challenge } = await pkcePair();
    const callback = await authorizeAndConsent({ clientId: client, cookie: user.cookie, challenge });
    const code = callback.searchParams.get("code") ?? "";
    const wrong = await exchangeCode({ clientId: client, code, verifier: (await pkcePair()).verifier });
    expect(wrong.status).toBe(400);
    const missing = await exchangeCode({ clientId: client, code });
    expect(missing.status).toBe(400);
  });

  it("refuses a token for any resource other than our /mcp", async () => {
    const client = await registerClient();
    const { challenge } = await pkcePair();
    const response = await authorize({
      clientId: client,
      cookie: user.cookie,
      challenge,
      resource: "https://attacker.example/mcp",
    });
    noCode(response);
    expect(response.headers.get("location") ?? "").not.toContain("/consent");
  });

  it("refuses a redirect_uri the client did not register (even an approved one)", async () => {
    const client = await registerClient([CLAUDE_CALLBACK]);
    const { challenge } = await pkcePair();
    const response = await authorize({
      clientId: client,
      cookie: user.cookie,
      challenge,
      redirectUri: "https://chatgpt.com/connector_platform_oauth_redirect",
    });
    noCode(response);
    expect(response.headers.get("location") ?? "").not.toContain("chatgpt.com");
  });

  it("refuses a registered but unapproved callback (no code goes to attacker.example)", async () => {
    let client: string;
    try {
      client = await registerClient(["https://attacker.example/callback"]);
    } catch {
      return; // refused already at registration: also fine
    }
    const { challenge } = await pkcePair();
    const response = await authorize({
      clientId: client,
      cookie: user.cookie,
      challenge,
      redirectUri: "https://attacker.example/callback",
    });
    noCode(response);
    expect(response.headers.get("location") ?? "").not.toContain("attacker.example");
  });

  it("allows a loopback callback for a NATIVE local tool (RFC 8252)", async () => {
    const loopback = "http://127.0.0.1:6274/oauth/callback";
    const client = await registerClient([loopback], "native");
    const { challenge } = await pkcePair();
    const callback = await authorizeAndConsent({ clientId: client, cookie: user.cookie, challenge, redirectUri: loopback });
    expect(callback.origin + callback.pathname).toBe(loopback);
    expect(callback.searchParams.get("code")).toBeTruthy();
  });

  it("refuses a loopback callback for a web client (Better Auth default policy)", async () => {
    await expect(registerClient(["http://127.0.0.1:6274/oauth/callback"], "web")).rejects.toThrow("400");
  });
});

describe("redirect allowlist (unit)", () => {
  it.each([
    "https://claude.ai/api/mcp/auth_callback",
    "https://chatgpt.com/connector_platform_oauth_redirect",
    "https://chatgpt.com/connector/oauth/abc_DEF-123",
    "http://localhost:6274/oauth/callback",
    "http://127.0.0.1/callback",
    "http://[::1]:33418/callback",
  ])("accepts %s", (uri) => {
    expect(isApprovedRedirectUri(uri)).toBe(true);
  });

  it.each([
    "https://claude.ai/api/mcp/auth_callback/extra",
    "https://claude.ai/api/mcp/auth_callback?x=1",
    "http://claude.ai/api/mcp/auth_callback",
    "https://evil.claude.ai/api/mcp/auth_callback",
    "https://chatgpt.com/connector/oauth/abc/def",
    "https://chatgpt.com.evil.example/connector_platform_oauth_redirect",
    "http://localhost.evil.example/callback",
    "https://localhost/callback",
    "http://localhost:6274/somewhere-else",
    "http://user:pass@localhost/callback",
    "http://192.168.1.10/callback",
    "javascript:alert(1)",
  ])("refuses %s", (uri) => {
    expect(isApprovedRedirectUri(uri)).toBe(false);
  });
});

describe("CIMD (off by default)", () => {
  it("allows only ChatGPT's documented client_id URLs", () => {
    expect(isAllowedClientIdUrl("https://chatgpt.com/oauth/client.json")).toBe(true);
    expect(isAllowedClientIdUrl("https://chatgpt.com/oauth/cb_123/client.json")).toBe(true);
    expect(isAllowedClientIdUrl("https://chatgpt.com/oauth/client.json?x=1")).toBe(false);
    expect(isAllowedClientIdUrl("https://evil.example/oauth/client.json")).toBe(false);
    expect(isAllowedClientIdUrl("http://169.254.169.254/latest/meta-data")).toBe(false);
  });

  it("the transport refuses a URL off the allowlist without fetching it", async () => {
    const spy = vi.spyOn(globalThis, "fetch");
    await expect(workersMetadataFetch("http://127.0.0.1/admin")).rejects.toThrow("allowlist");
    expect(spy).not.toHaveBeenCalled();
  });

  it("the transport refuses a redirect response", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(null, { status: 302, headers: { location: "http://127.0.0.1/" } }),
    );
    await expect(workersMetadataFetch("https://chatgpt.com/oauth/client.json")).rejects.toThrow("redirects");
  });
});

describe("sign-in and consent pages", () => {
  it.each(["/sign-in", "/consent"])("%s cannot be framed and runs no inline script", async (path) => {
    const response = await send(path);
    expect(response.status).toBe(200);
    expect(response.headers.get("x-frame-options")).toBe("DENY");
    const csp = response.headers.get("content-security-policy") ?? "";
    expect(csp).toContain("frame-ancestors 'none'");
    expect(csp).toContain("script-src 'self'");
    expect(csp).not.toContain("unsafe-inline");
    expect(response.headers.get("referrer-policy")).toBe("no-referrer");
  });

  it("an unauthenticated authorize request goes to /sign-in, not straight to a code", async () => {
    const client = await registerClient();
    const { challenge } = await pkcePair();
    const response = await authorize({ clientId: client, challenge });
    const location = new URL(response.headers.get("location") ?? "", BASE);
    expect(location.pathname).toBe("/sign-in");
    expect(location.searchParams.get("sig")).toBeTruthy();
  });
});
