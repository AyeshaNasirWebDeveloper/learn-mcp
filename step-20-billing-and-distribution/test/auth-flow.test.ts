// The OAuth flow end to end, the way Claude and ChatGPT run it.
import { describe, expect, it } from "vitest";
import {
  BASE,
  MCP_URL,
  accessTokenFor,
  decodeJwt,
  registerClient,
  send,
  signUp,
} from "./oauth";

describe("OAuth flow", () => {
  it("issues an at+jwt access token for exactly /mcp, carrying the user and company", async () => {
    const user = await signUp("Ayesha Test");
    const token = await accessTokenFor(user, await registerClient());
    const { header, payload } = decodeJwt(token);
    expect(header.typ).toBe("at+jwt");
    expect(payload.sub).toBe(user.userId);
    // With the "openid" scope Better Auth also adds its own userinfo endpoint;
    // what matters is our exact /mcp URL is an audience.
    expect([payload.aud].flat()).toContain(MCP_URL);
    expect(payload.iss).toBe(`${BASE}/api/auth`);
    expect(typeof payload.org_id).toBe("string");
    expect(typeof payload.exp).toBe("number");
  });

  it("advertises the same signing key that signed the access token", async () => {
    const token = await accessTokenFor(await signUp("Key Check"));
    const { header } = decodeJwt(token);
    const response = await send("/api/auth/jwks");
    expect(response.status).toBe(200);
    const { keys } = (await response.json()) as { keys: { kid?: string }[] };
    expect(keys.some((key) => key.kid === header.kid)).toBe(true);
  });
});

// Claude and ChatGPT still speak the 2025 protocol (initialize + stateless
// calls). That path must be behind the same token check and see the same identity.
describe("2025-era (legacy) clients", () => {
  async function legacy(method: string, params: Record<string, unknown>, token?: string): Promise<Response> {
    return send("/mcp", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        "mcp-protocol-version": "2025-06-18",
        ...(token ? { authorization: `Bearer ${token}` } : {}),
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    });
  }

  it("initialize without a token is 401", async () => {
    const response = await legacy("initialize", {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "legacy-test", version: "1.0.0" },
    });
    expect(response.status).toBe(401);
  });

  it("a legacy tools/call runs as the signed-in user and sees only their own company", async () => {
    // Each sign-up gets its own company. The admin-only member list shows
    // whose identity the call ran as. (Step 04 checked this with KV notes;
    // the notes tools were removed in Step 05.)
    const owner = await accessTokenFor(await signUp("Legacy Owner"));
    const stranger = await accessTokenFor(await signUp("Legacy Stranger"));
    const init = await legacy(
      "initialize",
      { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "legacy-test", version: "1.0.0" } },
      owner,
    );
    expect(init.status).toBe(200);

    const ownerList = await legacy("tools/call", { name: "list_company_members", arguments: {} }, owner);
    expect(ownerList.status).toBe(200);
    const ownerText = await ownerList.text();
    expect(ownerText).toContain("Legacy Owner");
    expect(ownerText).not.toContain("Legacy Stranger");

    const strangerList = await legacy("tools/call", { name: "list_company_members", arguments: {} }, stranger);
    expect(strangerList.status).toBe(200);
    const strangerText = await strangerList.text();
    expect(strangerText).toContain("Legacy Stranger");
    expect(strangerText).not.toContain("Legacy Owner");
  });
});
