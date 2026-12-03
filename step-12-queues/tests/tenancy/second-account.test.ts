// Connecting a second client (ChatGPT) in a browser that is still signed in as
// the first account (the one used for Claude).
//
// Found live on 2026-12-02: Better Auth's authorize endpoint saw the existing
// session cookie, skipped the sign-in page and went straight to consent, so
// ChatGPT was connected as the SAME user and company. That is correct OAuth
// behaviour (single sign-on in one browser), not a tenancy leak, but the person
// had no way to choose another account. The consent and choose-company pages
// now show who is signed in and offer "Use a different account", which signs
// the browser out and resumes the SAME signed authorization request on /sign-in.
// These tests run that exact sequence against the real Worker.
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { rawRpc, readJsonRpc } from "../../test/helpers";
import {
  BASE,
  PASSWORD,
  authorize,
  decodeJwt,
  exchangeCode,
  pkcePair,
  registerClient,
  send,
  signUp,
} from "../../test/oauth";

const CHATGPT_CALLBACK = "https://chatgpt.com/connector_platform_oauth_redirect";

function post(path: string, body: unknown, cookie?: string): Promise<Response> {
  return send(path, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json", origin: BASE, ...(cookie ? { cookie } : {}) },
    body: JSON.stringify(body),
  });
}
const cookiesOf = (response: Response): string =>
  response.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ");

describe("a second account in a browser already signed in as the first", () => {
  it("without switching, the existing session is reused (why ChatGPT got Alpha)", async () => {
    const alpha = await signUp("Alpha Traders Admin");
    const client = await registerClient();
    const { challenge } = await pkcePair();
    const response = await authorize({ clientId: client, cookie: alpha.cookie, challenge });
    // Straight to consent: no sign-in page, because the browser has Alpha's session.
    expect(new URL(response.headers.get("location") ?? "", BASE).pathname).toBe("/consent");
  });

  it("'Use a different account' signs out and the same request continues as a NEW user and company", async () => {
    const alpha = await signUp("Alpha Traders Admin");
    const client = await registerClient([CHATGPT_CALLBACK]);
    const { verifier, challenge } = await pkcePair();

    // 1. ChatGPT starts the flow; the browser is still Alpha -> consent page.
    const start = await authorize({ clientId: client, cookie: alpha.cookie, challenge, redirectUri: CHATGPT_CALLBACK });
    const consentUrl = new URL(start.headers.get("location") ?? "", BASE);
    expect(consentUrl.pathname).toBe("/consent");

    // 2. The page shows who is signed in (get-session) ...
    const session = await send("/api/auth/get-session", { headers: { cookie: alpha.cookie, accept: "application/json" } });
    expect(((await session.json()) as { user: { id: string } }).user.id).toBe(alpha.userId);

    // 3. ... "Use a different account": sign out (the cookie is cleared) ...
    const signOut = await post("/api/auth/sign-out", {}, alpha.cookie);
    expect(signOut.status).toBe(200);

    // 4. ... and on /sign-in with the SAME signed query, create the Beta account.
    const email = `beta-${crypto.randomUUID().slice(0, 8)}@example.test`;
    const signUpResponse = await post("/api/auth/sign-up/email", {
      email,
      password: PASSWORD,
      name: "Beta Retail Admin",
      oauth_query: consentUrl.search.slice(1),
    });
    expect(signUpResponse.status).toBe(200);
    const betaCookie = cookiesOf(signUpResponse);
    const resumed = (await signUpResponse.json()) as { url?: string; redirect?: boolean };
    const betaSession = await send("/api/auth/get-session", { headers: { cookie: betaCookie, accept: "application/json" } });
    const betaId = ((await betaSession.json()) as { user?: { id: string } }).user?.id;
    expect(betaId).toBeDefined();
    expect(betaId).not.toBe(alpha.userId);

    // 5. Better Auth continues the authorization: consent for Beta, then the code.
    let next = new URL(resumed.url ?? "", BASE);
    if (next.pathname === "/consent") {
      const consent = await post("/api/auth/oauth2/consent", { accept: true, oauth_query: next.search.slice(1) }, betaCookie);
      next = new URL(((await consent.json()) as { url: string }).url, BASE);
    }
    expect(`${next.origin}${next.pathname}`).toBe(CHATGPT_CALLBACK);
    const code = next.searchParams.get("code");
    expect(code).toBeTruthy();

    const tokenResponse = await exchangeCode({ clientId: client, code: code!, verifier, redirectUri: CHATGPT_CALLBACK });
    const token = ((await tokenResponse.json()) as { access_token: string }).access_token;
    const claims = decodeJwt(token).payload;

    // 6. The token is Beta's, for Beta's own company, not Alpha's.
    const alphaOrg = await env.AUTH_DB.prepare(`SELECT "organizationId" AS org FROM "member" WHERE "userId" = ?`).bind(alpha.userId).first<{ org: string }>();
    expect(claims.sub).toBe(betaId);
    expect(claims.org_id).not.toBe(alphaOrg?.org);

    // 7. And it works on /mcp, as Beta.
    const list = await rawRpc("tools/call", { name: "list_my_companies", arguments: {} }, "list_my_companies", token);
    expect(list.status).toBe(200);
    const result = (await readJsonRpc(list)).result;
    expect(JSON.stringify(result)).toContain("Beta Retail Admin");
    expect(JSON.stringify(result)).not.toContain("Alpha Traders Admin");
  });

  it("signing the browser out does not end an offline_access connection made earlier", async () => {
    const alpha = await signUp("Alpha Traders Admin");
    const client = await registerClient();
    const { verifier, challenge } = await pkcePair();
    const start = await authorize({ clientId: client, cookie: alpha.cookie, challenge });
    const consentUrl = new URL(start.headers.get("location") ?? "", BASE);
    const consent = await post("/api/auth/oauth2/consent", { accept: true, oauth_query: consentUrl.search.slice(1) }, alpha.cookie);
    const code = new URL(((await consent.json()) as { url: string }).url).searchParams.get("code")!;
    const tokens = (await (await exchangeCode({ clientId: client, code, verifier })).json()) as { refresh_token?: string };
    expect(tokens.refresh_token).toBeTruthy();

    expect((await post("/api/auth/sign-out", {}, alpha.cookie)).status).toBe(200);

    const refreshed = await send("/api/auth/oauth2/token", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
      body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: tokens.refresh_token!, client_id: client, resource: `${BASE}/mcp` }),
    });
    expect(refreshed.status).toBe(200);
    expect(((await refreshed.json()) as { access_token?: string }).access_token).toBeTruthy();
  });
});
