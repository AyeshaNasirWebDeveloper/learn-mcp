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
    // what matters is that our exact /mcp URL is an audience.
    expect([payload.aud].flat()).toContain(MCP_URL);
    expect(payload.iss).toBe(`${BASE}/api/auth`);
    expect(typeof payload.org_id).toBe("string");
    expect(typeof payload.exp).toBe("number");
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

  it("a legacy tools/call runs as the signed-in user and sees only their notes", async () => {
    const owner = await accessTokenFor(await signUp("Legacy Owner"));
    const stranger = await accessTokenFor(await signUp("Legacy Stranger"));
    const init = await legacy(
      "initialize",
      { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "legacy-test", version: "1.0.0" } },
      owner,
    );
    expect(init.status).toBe(200);

    const created = await legacy(
      "tools/call",
      { name: "create_note", arguments: { account: "Legacy Co", title: "Legacy note", body: "owner only" } },
      owner,
    );
    expect(created.status).toBe(200);
    expect(await created.text()).toContain("Created note");

    const strangerList = await legacy("tools/call", { name: "list_notes", arguments: {} }, stranger);
    expect(strangerList.status).toBe(200);
    expect(await strangerList.text()).toContain("No notes found");

    const ownerList = await legacy("tools/call", { name: "list_notes", arguments: {} }, owner);
    expect(await ownerList.text()).toContain("Legacy note");
  });
});
