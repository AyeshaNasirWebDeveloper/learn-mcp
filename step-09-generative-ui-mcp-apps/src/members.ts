// Company membership in the auth database (D1), through Better Auth's
// organization plugin.
//
// Every function takes the company from the VERIFIED tenant context; none of
// them ever sees a company id from tool input. People are named by email, never
// by user id (no tool accepts a user id).
import { getOrgAdapter } from "better-auth/plugins";
import { ORG_OPTIONS, getAuth } from "./auth";
import { parseRole, type Role, type TenantContext } from "./tenant";
import type { CompanyMember } from "./schemas";

export const MAX_MEMBERS = 100;

type MemberRow = {
  userId: string;
  name: string;
  email: string;
  role: string;
  createdAt: string | number;
};

export async function listCompanyMembers(
  db: D1Database,
  orgId: string,
): Promise<{ members: CompanyMember[]; truncated: boolean }> {
  // Ask for one row more than we return, to know whether the list was cut.
  const { results } = await db
    .prepare(
      `SELECT m."userId" AS userId, u."name" AS name, u."email" AS email, m."role" AS role, m."createdAt" AS createdAt
         FROM "member" m JOIN "user" u ON u."id" = m."userId"
        WHERE m."organizationId" = ?
        ORDER BY m."createdAt" ASC, m."userId" ASC
        LIMIT ?`,
    )
    .bind(orgId, MAX_MEMBERS + 1)
    .all<MemberRow>();

  const members = results.slice(0, MAX_MEMBERS).map((row) => ({
    userId: row.userId,
    name: row.name,
    email: row.email,
    role: parseRole(row.role),
    joinedAt: new Date(row.createdAt).toISOString(),
  }));
  return { members, truncated: results.length > MAX_MEMBERS };
}

export type MyCompany = { name: string; role: Role; current: boolean };

/** The companies the CALLER belongs to (their own memberships only), current one marked. */
export async function listMyCompanies(db: D1Database, ctx: TenantContext): Promise<MyCompany[]> {
  const { results } = await db
    .prepare(
      `SELECT o."id" AS id, o."name" AS name, m."role" AS role
         FROM "member" m JOIN "organization" o ON o."id" = m."organizationId"
        WHERE m."userId" = ?
        ORDER BY m."createdAt" ASC
        LIMIT 50`,
    )
    .bind(ctx.userId)
    .all<{ id: string; name: string; role: string }>();
  return results.map((row) => ({ name: row.name, role: parseRole(row.role), current: row.id === ctx.orgId }));
}

/** A refusal the tool shows as-is (it says what to do next). */
export class MemberError extends Error {}

type FoundMember = { memberId: string; userId: string; role: Role; name: string };

async function memberByEmail(db: D1Database, orgId: string, email: string): Promise<FoundMember | null> {
  const row = await db
    .prepare(
      `SELECT m."id" AS memberId, m."userId" AS userId, m."role" AS role, u."name" AS name
         FROM "member" m JOIN "user" u ON u."id" = m."userId"
        WHERE m."organizationId" = ? AND lower(u."email") = lower(?)
        LIMIT 1`,
    )
    .bind(orgId, email)
    .first<{ memberId: string; userId: string; role: string; name: string }>();
  return row === null ? null : { ...row, role: parseRole(row.role) };
}

/**
 * Adds an EXISTING account (found by email) to the caller's company with the
 * given role, through Better Auth's addMember. There is no email sender in this
 * bootcamp yet, so a person without an account is asked to sign up first.
 */
export async function inviteMember(
  db: D1Database,
  ctx: TenantContext,
  email: string,
  role: Role,
): Promise<{ name: string; email: string; role: Role }> {
  const user = await db
    .prepare(`SELECT "id" AS id, "name" AS name, "email" AS email FROM "user" WHERE lower("email") = lower(?) LIMIT 1`)
    .bind(email)
    .first<{ id: string; name: string; email: string }>();
  if (user === null) {
    throw new MemberError(
      `No Stockroom account uses ${JSON.stringify(email)} yet. Ask them to create an account by connecting this server once (the sign-in page has "Create an account"), then call invite_member again.`,
    );
  }
  if (await memberByEmail(db, ctx.orgId, email)) {
    throw new MemberError(`${JSON.stringify(email)} is already a member of your company. Nothing was changed.`);
  }
  // Server-side call (no headers): Better Auth adds exactly this user to
  // exactly the caller's company, from the verified context.
  await getAuth().api.addMember({ body: { userId: user.id, role, organizationId: ctx.orgId } });
  return { name: user.name, email: user.email, role };
}

/**
 * Removes a member (found by email) from the caller's company through the
 * organization plugin's adapter. Their next MCP call is refused (identity.ts
 * re-checks membership on every request), even with a valid token.
 */
export async function removeMember(
  db: D1Database,
  ctx: TenantContext,
  email: string,
): Promise<{ name: string; email: string }> {
  const member = await memberByEmail(db, ctx.orgId, email);
  if (member === null) {
    // Same sentence whether the person does not exist or is in another company.
    throw new MemberError(`No member of your company uses ${JSON.stringify(email)}. Check the address with list_company_members.`);
  }
  if (member.userId === ctx.userId) {
    throw new MemberError("You cannot remove yourself. Ask another admin of your company to do it.");
  }
  if (member.role === "admin") {
    const admins = await db
      .prepare(`SELECT "role" AS role FROM "member" WHERE "organizationId" = ?`)
      .bind(ctx.orgId)
      .all<{ role: string }>();
    if (admins.results.filter((row) => parseRole(row.role) === "admin").length <= 1) {
      throw new MemberError("That person is the company's last admin and cannot be removed.");
    }
  }
  // The cast only widens our concretely-typed auth context to Better Auth's
  // generic AuthContext (its own type is narrower than the one getOrgAdapter
  // names); the object is exactly what the organization plugin itself uses.
  const context = (await getAuth().$context) as unknown as Parameters<typeof getOrgAdapter>[0];
  const adapter = getOrgAdapter(context, ORG_OPTIONS);
  await adapter.deleteMember({ memberId: member.memberId, organizationId: ctx.orgId, userId: member.userId });
  return { name: member.name, email };
}
