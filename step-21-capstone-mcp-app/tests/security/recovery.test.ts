// Recovery-code tests (application level, Workers runtime, real D1 and real
// Better Auth). They prove: single use, hashed storage, brute-force lockout,
// regeneration invalidating old codes, ownership, and replacement passkeys.
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { BASE, send } from "../../test/oauth";
import { attestNone, newAuthenticator, signUpWithPasskey, type SoftwareAuthenticator } from "../../test/software-passkey";
import type { Http } from "../../test/http-types";

const http: Http = (path, init) => send(path, init);
const unique = (label: string) => `${label}-${crypto.randomUUID().slice(0, 8)}@example.test`;
const JSON_POST = (cookie?: string) => ({
  "content-type": "application/json",
  accept: "application/json",
  origin: BASE,
  ...(cookie ? { cookie } : {}),
});
const cookieOf = (r: Response) => r.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ");

async function makeCodes(cookie: string): Promise<string[]> {
  const r = await send("/api/auth/recovery/generate-codes", { method: "POST", headers: JSON_POST(cookie) });
  expect(r.status).toBe(200);
  expect(r.headers.get("cache-control")).toBe("no-store");
  return ((await r.json()) as { codes: string[] }).codes;
}
const useCode = (email: string, code: string) =>
  send("/api/auth/recovery/use-code", { method: "POST", headers: JSON_POST(), body: JSON.stringify({ email, code }) });

describe("recovery codes", () => {
  it("can only be made by a signed-in user", async () => {
    const r = await send("/api/auth/recovery/generate-codes", { method: "POST", headers: JSON_POST() });
    expect(r.status).toBe(401);
  });

  it("makes ten codes in the right format, and stores only hashes", async () => {
    const user = await signUpWithPasskey(http, BASE, { email: unique("rc-format"), name: "Format" });
    const codes = await makeCodes(user.cookie);
    expect(codes).toHaveLength(10);
    for (const code of codes) expect(code).toMatch(/^[0-9A-HJKMNP-TV-Z]{4}(-[0-9A-HJKMNP-TV-Z]{4}){3}$/);
    expect(new Set(codes).size).toBe(10);
    const rows = await env.AUTH_DB.prepare(`SELECT "codeHash" FROM "recovery_code" WHERE "userId" = ?`).bind(user.userId).all<{ codeHash: string }>();
    expect(rows.results).toHaveLength(10);
    for (const row of rows.results) {
      expect(row.codeHash).toMatch(/^[0-9a-f]{64}$/);
      for (const code of codes) expect(row.codeHash).not.toContain(code.replace(/-/g, ""));
    }
  });

  it("signs the user in once, then refuses the same code again", async () => {
    const email = unique("rc-once");
    const user = await signUpWithPasskey(http, BASE, { email, name: "Once" });
    const [code] = await makeCodes(user.cookie);
    const first = await useCode(email, code);
    expect(first.status).toBe(200);
    expect(cookieOf(first)).toMatch(/session_token/);
    const again = await useCode(email, code);
    expect(again.status).toBe(401);
  });

  it("accepts the code without dashes and in lower case", async () => {
    const email = unique("rc-loose");
    const user = await signUpWithPasskey(http, BASE, { email, name: "Loose" });
    const [code] = await makeCodes(user.cookie);
    const loose = code.replace(/-/g, "").toLowerCase();
    expect((await useCode(email, loose)).status).toBe(200);
  });

  it("refuses another user's code, even with that user's email in the request", async () => {
    const victim = await signUpWithPasskey(http, BASE, { email: unique("rc-victim"), name: "Victim" });
    const attackerEmail = unique("rc-attacker");
    await signUpWithPasskey(http, BASE, { email: attackerEmail, name: "Attacker" });
    const [victimCode] = await makeCodes(victim.cookie);
    expect((await useCode(attackerEmail, victimCode)).status).toBe(401);
  });

  it("invalidates every older code when new codes are made", async () => {
    const email = unique("rc-regen");
    const user = await signUpWithPasskey(http, BASE, { email, name: "Regen" });
    const [oldCode] = await makeCodes(user.cookie);
    const [newCode] = await makeCodes(user.cookie);
    expect((await useCode(email, oldCode)).status).toBe(401);
    expect((await useCode(email, newCode)).status).toBe(200);
  });

  it("locks an email after five wrong codes, even for the right code", async () => {
    const email = unique("rc-lock");
    const user = await signUpWithPasskey(http, BASE, { email, name: "Lock" });
    const [code] = await makeCodes(user.cookie);
    for (let i = 0; i < 5; i += 1) {
      expect((await useCode(email, "AAAA-AAAA-AAAA-AAAA")).status).toBe(401);
    }
    expect((await useCode(email, code)).status).toBe(429);
  });

  it("gives the same answer for an unknown email as for a wrong code", async () => {
    const known = unique("rc-known");
    await signUpWithPasskey(http, BASE, { email: known, name: "Known" });
    const unknown = await useCode(unique("rc-nobody"), "AAAA-AAAA-AAAA-AAAA");
    const wrong = await useCode(known, "AAAA-AAAA-AAAA-AAAA");
    expect(unknown.status).toBe(wrong.status);
    expect(await unknown.text()).toBe(await wrong.text());
  });

  it("lets a recovered user add a replacement passkey", async () => {
    const email = unique("rc-replace");
    const user = await signUpWithPasskey(http, BASE, { email, name: "Replace" });
    const [code] = await makeCodes(user.cookie);
    const recovered = await useCode(email, code);
    const cookie = cookieOf(recovered);
    const optionsResponse = await send("/api/auth/passkey/generate-register-options", { headers: { cookie } });
    expect(optionsResponse.status).toBe(200);
    const challengeCookie = cookieOf(optionsResponse) || cookie;
    const options = (await optionsResponse.json()) as { challenge: string; rp: { id?: string } };
    const replacement: SoftwareAuthenticator = await newAuthenticator(user.userId);
    const credential = await attestNone(replacement, options, BASE);
    const verify = await send("/api/auth/passkey/verify-registration", {
      method: "POST",
      headers: JSON_POST(`${cookie}; ${challengeCookie}`),
      body: JSON.stringify({ response: credential, name: "Replacement" }),
    });
    expect(verify.status).toBe(200);
    const passkeys = await env.AUTH_DB.prepare(`SELECT count(*) AS n FROM "passkey" WHERE "userId" = ?`).bind(user.userId).first<{ n: number }>();
    expect(Number(passkeys?.n)).toBe(2);
  });
});
