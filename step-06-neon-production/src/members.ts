// Reads a company's members from the auth database (D1).
// The caller passes the company from the VERIFIED identity; this function
// never sees tool input. The SQL filters by that one organizationId, so the
// result can only contain people from the caller's own company.
import { parseRole } from "./identity";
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
