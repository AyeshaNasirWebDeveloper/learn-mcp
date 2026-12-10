// Shared shapes for the tools: what comes OUT (outputs). Keeping them in one
// pure file means the server and the tests agree on the same definitions.
// The Step 02-04 notes schemas were removed at the start of Step 05; the sales
// tools' schemas are added here next.
import { z } from "zod";
import { confirmationTokenField } from "./confirmations";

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

// ---------- Step 07: company tools ----------

// list_my_companies: names and roles only. Company ids are never shown,
// because no tool takes one.
export const listMyCompaniesOutputSchema = z.object({
  companies: z.array(z.object({ name: z.string(), role: z.enum(["admin", "member"]), current: z.boolean() })),
});

export const companySettingsOutputSchema = z.object({
  currency: z.string(),
  fiscal_year_start_month: z.number(),
  sales_threshold: z.string(),
  updated_at: z.string().nullable(),
  is_default: z.boolean(),
});

// Tight inputs: an ISO 4217-style code, a month, a non-negative amount.
// At least one field must be given (checked in the tool).
export const updateCompanySettingsInputSchema = z
  .strictObject({
    currency: z
      .string()
      .regex(/^[A-Z]{3}$/)
      .optional()
      .describe("Three-letter currency code in capitals, for example PKR, USD or EUR."),
    fiscal_year_start_month: z
      .number()
      .int()
      .min(1)
      .max(12)
      .optional()
      .describe("The month the company's fiscal year starts, 1 (January) to 12 (December)."),
    sales_threshold: z
      .number()
      .min(0)
      .max(1_000_000_000)
      .multipleOf(0.01)
      .optional()
      .describe("The sales amount the company watches for, 0 to 1,000,000,000, at most 2 decimals."),
  })
  .refine((v) => v.currency !== undefined || v.fiscal_year_start_month !== undefined || v.sales_threshold !== undefined, {
    message: "Give at least one of currency, fiscal_year_start_month or sales_threshold.",
  });

const email = z.email().max(254).describe("The person's email address (the one they sign in with).");

export const inviteMemberInputSchema = z.strictObject({
  email,
  role: z.enum(["member", "admin"]).default("member").describe('Their role in your company: "member" (default) or "admin".'),
});
export const inviteMemberOutputSchema = z.object({ name: z.string(), email: z.string(), role: z.enum(["admin", "member"]) });

export const removeMemberInputSchema = z.strictObject({ email, confirmation_token: confirmationTokenField });
export const removeMemberOutputSchema = z.object({ name: z.string(), email: z.string(), removed: z.boolean() });
