// Shared shapes for the notes tools: what goes IN (inputs) and what comes OUT
// (outputs). Keeping them in one pure file means the server, the storage layer
// and the tests all agree on the same definitions.
import { z } from "zod";

export const NOTE_KINDS = ["call", "meeting", "email", "other"] as const;

// A KV key may be at most 512 bytes. From Step 04 a key looks like
// `org:<orgId>:user:<userId>:note:<encodedAccount>:<uuid>`. With ids of at most
// 64 characters the scope is at most 139, so 139 + 5 + encoded + 1 + 36 <= 512
// leaves at most 331 for the encoded account. 300 keeps a safety margin.
export const MAX_ENCODED_ACCOUNT_LENGTH = 300;

/**
 * Turns the EXACT account name into a key-safe string.
 *
 * encodeURIComponent escapes ":" (as %3A) and "%" (as %25), so the encoded text
 * can never contain our ":" delimiter, and two different names can never
 * produce the same text. "ABC Foods" -> "ABC%20Foods", "ABC-Foods" stays
 * "ABC-Foods": different. A lossy "slug" would have made them the same.
 *
 * Returns null when the name cannot be encoded (a lone surrogate throws) or the
 * result would not fit in a KV key.
 */
export function encodeAccount(account: string): string | null {
  try {
    const encoded = encodeURIComponent(account);
    return encoded.length <= MAX_ENCODED_ACCOUNT_LENGTH ? encoded : null;
  } catch {
    return null;
  }
}

// Control characters (newlines, tabs, NUL...) make no sense in a name or title,
// and keeping them out keeps the KV metadata small and predictable.
//
// This is checked with .refine(), NOT .regex(). A .regex() is also published to
// clients as a JSON Schema "pattern", and the \p{Cc} syntax is not understood by
// every regex engine (Python's `re` rejects it). A .refine() runs only inside
// this Worker, so the rule is still enforced but never appears in tools/list.
const NO_CONTROL_CHARS = /^[^\p{Cc}]*$/u;
const hasNoControlChars = (value: string): boolean => NO_CONTROL_CHARS.test(value);

// ---------- Inputs ----------

export const accountSchema = z
  .string()
  .trim()
  .min(1)
  .max(100)
  .refine(hasNoControlChars, {
    error: "The account name must not contain control characters or line breaks.",
  })
  .refine((account) => encodeAccount(account) !== null, {
    error:
      "The account name is too long once encoded for storage. Use a shorter name (about 30 characters or fewer if it uses non-Latin letters).",
  })
  .describe(
    "The customer account the note is about, exactly as the company is named, for example \"Karachi Foods\". Matching is exact: \"Karachi Foods\" and \"karachi foods\" are different accounts.",
  );

export const titleSchema = z
  .string()
  .trim()
  .min(1)
  .max(120)
  .refine(hasNoControlChars, { error: "The title must be one line without control characters." })
  .describe("A short one-line title, for example \"Wants price list on Friday\".");

export const bodySchema = z
  .string()
  .trim()
  .min(1)
  .max(2000)
  .describe("The note text: what happened and what to do next. Up to 2,000 characters.");

export const kindSchema = z
  .enum(NOTE_KINDS)
  .describe("What kind of contact this note records: call, meeting, email, or other.");

export const idSchema = z
  .uuid()
  .describe("The note id: a UUID such as \"3f2b8c1e-5a47-4d8e-9b0c-1a2b3c4d5e6f\", taken from list_notes or create_note.");

export const limitSchema = z
  .number()
  .int()
  .min(1)
  .max(50)
  .default(20)
  .describe("How many notes to return at most (1 to 50). Defaults to 20.");

export const cursorSchema = z
  .string()
  .min(1)
  .max(1500)
  .optional()
  .describe(
    "Paging cursor. Copy the nextCursor value from the previous list_notes result to get the next page, and keep the same account filter. Omit it for the first page.",
  );

// ---------- Prompt arguments ----------

// MCP prompt arguments are always strings, and clients publish only each
// argument's name, description and "required" flag (no JSON Schema), so the
// allowed values are listed in the description and checked here on the server.
// Some clients send "" for an optional field the user left blank, so "" means
// "no tag". "Call" or " call " are accepted as "call".
export const promptTagSchema = z
  .preprocess(
    (value) => {
      if (typeof value !== "string") return value;
      const cleaned = value.trim().toLowerCase();
      return cleaned === "" ? undefined : cleaned;
    },
    z.enum(NOTE_KINDS, {
      error: "tag must be one of: call, meeting, email, other (or leave it empty for all kinds).",
    }).optional(),
  )
  .describe(
    "Optional. Only summarize notes of this kind: call, meeting, email or other. Leave empty to include every kind.",
  );

// ---------- Outputs (what structuredContent really contains) ----------

export const NoteSummarySchema = z.object({
  id: z.uuid(),
  account: z.string(),
  title: z.string(),
  kind: z.enum(NOTE_KINDS),
  createdAt: z.iso.datetime(),
});

export const NoteSchema = NoteSummarySchema.extend({ body: z.string() });

export const listNotesOutputSchema = z.object({
  notes: z.array(NoteSummarySchema),
  // Present only when more notes exist.
  nextCursor: z.string().optional(),
});

export const getNoteOutputSchema = z.object({ note: NoteSchema });

export const createNoteOutputSchema = z.object({ note: NoteSummarySchema });

export const deleteNoteOutputSchema = z.object({
  deleted: z.literal(true),
  id: z.uuid(),
});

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
export type NoteKind = (typeof NOTE_KINDS)[number];
export type NoteSummary = z.infer<typeof NoteSummarySchema>;
export type Note = z.infer<typeof NoteSchema>;
