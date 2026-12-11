// The server side of the company picker. The picker sends an organization ID chosen in
// the browser, so the server must check membership every time (SECURITY.md, tenant
// isolation). Real sign-ups, real sessions, in the Workers runtime. No production data.
import { describe, expect, it } from "vitest";
import { BASE, send, signUp, type TestUser } from "../../test/oauth";

async function ownOrgs(user: TestUser): Promise<{ id: string; name: string }[]> {
  const response = await send("/api/auth/organization/list", { headers: { cookie: user.cookie, accept: "application/json" } });
  expect(response.status).toBe(200);
  return (await response.json()) as { id: string; name: string }[];
}

async function setActive(user: TestUser, organizationId: string): Promise<Response> {
  return send("/api/auth/organization/set-active", {
    method: "POST",
    headers: { "content-type": "application/json", origin: BASE, cookie: user.cookie },
    body: JSON.stringify({ organizationId }),
  });
}

async function activeOrgOf(user: TestUser): Promise<string | null> {
  const response = await send("/api/auth/get-session", { headers: { cookie: user.cookie, accept: "application/json" } });
  const body = (await response.json()) as { session?: { activeOrganizationId?: string | null } } | null;
  return body?.session?.activeOrganizationId ?? null;
}

describe("company picker: the server checks membership on every choice", () => {
  it("choosing one of the person's own companies is accepted (positive control)", async () => {
    const user = await signUp("Picker Own");
    const [own] = await ownOrgs(user);
    expect(own).toBeTruthy();
    const response = await setActive(user, own.id);
    expect(response.status).toBe(200);
    expect(await activeOrgOf(user)).toBe(own.id);
  });

  it("a company the person does not belong to is refused and the active company does not change", async () => {
    const user = await signUp("Picker Outsider");
    const other = await signUp("Picker Owner");
    const [mine] = await ownOrgs(user);
    const [theirs] = await ownOrgs(other);
    expect(theirs.id).not.toBe(mine.id);

    const before = await activeOrgOf(user);
    const response = await setActive(user, theirs.id);
    expect(response.status).not.toBe(200);
    expect(await activeOrgOf(user)).toBe(before);
    expect(await activeOrgOf(user)).not.toBe(theirs.id);
  });

  it("an organization ID that does not exist is refused", async () => {
    const user = await signUp("Picker Unknown");
    const before = await activeOrgOf(user);
    const response = await setActive(user, "not-a-real-company-id");
    expect(response.status).not.toBe(200);
    expect(await activeOrgOf(user)).toBe(before);
  });
});
