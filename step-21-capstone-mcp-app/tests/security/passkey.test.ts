// Passkey sign-in tests (application level, Workers runtime). Every ceremony is
// real WebAuthn: the server verifies the software authenticator's signatures.
// These tests prove the refusals that keep passkeys safe to use.
import { describe, expect, it } from "vitest";
import { BASE, send } from "../../test/oauth";
import { newAuthenticator, signInWithPasskey, signUpWithPasskey, type SoftwareAuthenticator } from "../../test/software-passkey";
import type { Http } from "../../test/http-types";

const http: Http = (path, init) => send(path, init);
const unique = (label: string) => `${label}-${crypto.randomUUID().slice(0, 8)}@example.test`;

describe("passkey sign-up and sign-in", () => {
  it("creates an account with a passkey and a session that reads the user", async () => {
    const email = unique("pk-signup");
    const created = await signUpWithPasskey(http, BASE, { email, name: "Passkey Person" });
    const session = await send("/api/auth/get-session", { headers: { cookie: created.cookie } });
    const body = (await session.json()) as { user?: { email: string } };
    expect(session.status).toBe(200);
    expect(body.user?.email).toBe(email);
  });

  it("signs back in with the same passkey, and refuses a passkey that is not registered", async () => {
    const email = unique("pk-signin");
    const created = await signUpWithPasskey(http, BASE, { email, name: "Again" });
    const cookie = await signInWithPasskey(http, BASE, created.auth);
    expect(cookie).toMatch(/session_token/);
    // A different authenticator with a new credential id has no account behind it.
    const stranger = await newAuthenticator(created.userId);
    await expect(signInWithPasskey(http, BASE, stranger)).rejects.toThrow(/passkey sign-in failed/);
  });

  it("refuses a sign-up that reuses an existing email (no takeover through sign-up)", async () => {
    const email = unique("pk-taken");
    await signUpWithPasskey(http, BASE, { email, name: "First" });
    await expect(signUpWithPasskey(http, BASE, { email, name: "Second" })).rejects.toThrow(/already exists|HTTP 400/);
  });

  it("refuses a signature made with the wrong private key", async () => {
    const created = await signUpWithPasskey(http, BASE, { email: unique("pk-forged"), name: "Forged" });
    const other = await newAuthenticator(created.userId);
    // Same credential id as the real passkey, but signed with another private key.
    const forged: SoftwareAuthenticator = { ...created.auth, privateKey: other.privateKey, publicKey: other.publicKey };
    await expect(signInWithPasskey(http, BASE, forged)).rejects.toThrow(/passkey sign-in failed/);
  });

  it("refuses an assertion made for a different origin (phishing site)", async () => {
    const created = await signUpWithPasskey(http, BASE, { email: unique("pk-origin"), name: "Origin" });
    await expect(signInWithPasskey(http, "https://evil.example.com", created.auth)).rejects.toThrow();
  });

  it("has no password sign-in endpoint any more", async () => {
    const response = await send("/api/auth/sign-in/email", {
      method: "POST",
      headers: { "content-type": "application/json", origin: BASE },
      body: JSON.stringify({ email: unique("pw"), password: "not-a-real-password-123" }),
    });
    expect(response.status).not.toBe(200);
  });
});
