import { describe, it, expect } from "vitest";
import { signUp, registerClient, pkcePair, authorizeAndConsent } from "./oauth";

describe("unconfigured resource/audience rejection", () => {
  it("authorization server rejects an unconfigured resource with invalid_target", async () => {
    // Register a client and sign in a user.
    const clientId = await registerClient();
    const user = await signUp("Wrong Audience Tester");
    const { challenge } = await pkcePair();

    // Request a token for a resource that is NOT configured as a protected
    // resource by the mcp() plugin. The authorization server must reject this
    // with `invalid_target`, not issue a token with a mismatched audience.
    //
    // NOTE: This tests the authorization server's resource validation.
    // It does NOT test requireMcpAuth's audience-mismatch rejection branch,
    // because requireMcpAuth is only reached with a validly-signed token whose
    // `aud` matches mcpResource(), and the authorization server never issues
    // a token with `aud` != mcpResource() in this test setup.
    const callback = await authorizeAndConsent({
      clientId,
      cookie: user.cookie,
      challenge,
      resource: "https://wrong-audience.example.com/mcp",
    });

    // The callback should carry error=invalid_target and no authorization code.
    expect(callback.searchParams.get("error")).toBe("invalid_target");
    expect(callback.searchParams.get("code")).toBeNull();
  });
});
