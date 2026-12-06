import { describe, it, beforeAll, expect } from "vitest";
import { signUp, registerClient, decodeJwt, rawRpc, WRONG_AUDIENCE_JWT } from "./oauth";

describe("wrong audience JWT rejection", () => {
  let wrongClient: string;
  let wrongAudienceToken: string;

  beforeAll(async () => {
    // Register a second client (no longer needed for audience test,
    // but kept for fixture consistency).
    await registerClient();

    // Sign in a user (no longer needed; we use a manually-generated JWT
    // with a deliberately incorrect audience claim).
    await signUp("Wrong Audience Tester");

    // Use a manually-generated JWT with a deliberately incorrect audience claim.
    // This reaches the audience validation logic in protectMcp and should be rejected.
    wrongAudienceToken = WRONG_AUDIENCE_JWT;
  });

  it("checks the token's audience claim", async () => {
    const { payload } = decodeJwt(wrongAudienceToken);
    // Inspect the audience claim - this test just verifies we can inspect it.
    // The actual rejection test is in the next it block.
    console.log("Token audience:", payload.aud);
  });

  it("rejects a JWT with a different audience at /mcp", async () => {
    // Use rawRpc instead of callProbe (which comes from helpers.ts)
    const response = await rawRpc("tools/call", { name: "list_company_members", arguments: {} }, "list_company_members", wrongAudienceToken);
    // If the token's audience is already different from /mcp, we get 401.
    // If it's the same, we get 200 (which would mean the gap isn't present).
    expect(response.status).toBe(401);
  });
});