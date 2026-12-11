// A token must be issued FOR this server's /mcp URL, or /mcp refuses it (SECURITY.md, R2
// and the token-audience control). Both tests use the real token path: sign-up, consent,
// code exchange and a call to /mcp. Local test harness only; nothing reaches a database
// beyond the test D1, and no production or staging data is touched.
import { describe, expect, it } from "vitest";
import { MCP_URL, WRONG_AUDIENCE_JWT, authorizeAndConsent, exchangeCode, pkcePair, registerClient, signUp } from "../../test/oauth";
import { rawRpc } from "../../test/helpers";

const OTHER_RESOURCE = "https://evil.example.com/mcp";
const LIST = { name: "list_products", arguments: {} };

describe("token audience is checked on /mcp (wrong-audience token)", () => {
  it("accepts a token issued for this server's /mcp URL (positive control)", async () => {
    const user = await signUp("Audience Control");
    const client = await registerClient();
    const { verifier, challenge } = await pkcePair();
    const callback = await authorizeAndConsent({ clientId: client, cookie: user.cookie, challenge, resource: MCP_URL });
    const code = callback.searchParams.get("code");
    expect(code).toBeTruthy();
    const data = (await (await exchangeCode({ clientId: client, code: code!, verifier, resource: MCP_URL })).json()) as { access_token?: string };
    expect(data.access_token).toBeTruthy();

    const response = await rawRpc("tools/call", LIST, LIST.name, data.access_token!);
    expect(response.status).toBe(200);
  });

  it("the server never issues a token for another resource (invalid_target at authorize)", async () => {
    const user = await signUp("Audience Attack");
    const client = await registerClient();
    const { challenge } = await pkcePair();
    const callback = await authorizeAndConsent({ clientId: client, cookie: user.cookie, challenge, resource: OTHER_RESOURCE });
    expect(callback.searchParams.get("code")).toBeNull();
    expect(callback.searchParams.get("error")).toBe("invalid_target");
  });

  it("refuses a valid token whose audience claim was changed to another resource (401)", async () => {
    const user = await signUp("Audience Tamper");
    const client = await registerClient();
    const { verifier, challenge } = await pkcePair();
    const callback = await authorizeAndConsent({ clientId: client, cookie: user.cookie, challenge, resource: MCP_URL });
    const code = callback.searchParams.get("code");
    const data = (await (await exchangeCode({ clientId: client, code: code!, verifier, resource: MCP_URL })).json()) as { access_token?: string };
    const [header, payload, signature] = data.access_token!.split(".");
    const claims = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as Record<string, unknown>;
    claims.aud = OTHER_RESOURCE;
    const tampered = [header, Buffer.from(JSON.stringify(claims)).toString("base64url"), signature].join(".");

    const response = await rawRpc("tools/call", LIST, LIST.name, tampered);
    expect(response.status).toBe(401);
    expect(response.headers.get("www-authenticate") ?? "").toContain("invalid_token");
  });

  it("refuses a token signed with a key this server does not hold (401)", async () => {
    const response = await rawRpc("tools/call", LIST, LIST.name, WRONG_AUDIENCE_JWT);
    expect(response.status).toBe(401);
  });
});
