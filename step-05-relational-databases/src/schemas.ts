// Shared shapes for the tools: what comes OUT (outputs). Keeping them in one
// pure file means the server and the tests agree on the same definitions.
// The Step 02-04 notes schemas were removed at the start of Step 05; the sales
// tools' schemas are added here next.
import { z } from "zod";

// ---------- Outputs (what structuredContent really contains) ----------

// list_company_members (admin only). Plain strings on purpose: published
// schemas stay simple so every client accepts them.
export const CompanyMemberSchema = z.object({
  userId: z.string(),
  name: z.string(),
  email: z.string(),
  role: z.enum(["admin", "member"]),
  joinedAt: z.string(),
});

export const listCompanyMembersOutputSchema = z.object({
  members: z.array(CompanyMemberSchema),
  // True when the company has more members than one call returns.
  truncated: z.boolean(),
});

export type CompanyMember = z.infer<typeof CompanyMemberSchema>;
