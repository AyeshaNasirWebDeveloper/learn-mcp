// Shapes of update_company_playbook: what goes in (tight, plain text only) and
// what comes out. Pure file, so the server, the skill renderer and the tests
// agree on the same limits.
//
// Neither schema has a company or user id: the company is always the one in the
// verified token, and z.strictObject refuses any argument that is not listed.
import { z } from "zod";

/** Longest text for each of the three settings. The database CHECK constraints use the same number (migration 0010). */
export const PLAYBOOK_MAX_CHARS = 1000;

// Plain text: letters, digits, punctuation, spaces, newline and tab. Other
// control characters and the invisible "bidi" characters that can make text
// read differently from how it is stored are refused.
// eslint-disable-next-line no-control-regex
const PLAIN_TEXT = /^[^\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F\u202A-\u202E\u2066-\u2069]*$/;

const setting = (what: string) =>
  z
    .string()
    .trim()
    .max(PLAYBOOK_MAX_CHARS, { error: `At most ${PLAYBOOK_MAX_CHARS} characters.` })
    .regex(PLAIN_TEXT, { error: "Plain text only: no control or invisible direction characters." })
    .optional()
    .describe(`${what} Plain text, at most ${PLAYBOOK_MAX_CHARS} characters. Leave it out to keep the current value; send "" to clear it.`);

export const updateCompanyPlaybookInputSchema = z
  .strictObject({
    sales_targets: setting("The company's sales targets, for example a monthly revenue goal."),
    product_terms: setting("The company's product terms, for example pricing, discount or payment terms."),
    signoff_steps: setting("The company's sign-off and approval steps, for example who approves a large order."),
  })
  .refine((input) => Object.values(input).some((value) => value !== undefined), {
    error: "Give at least one of sales_targets, product_terms or signoff_steps.",
  });

export const companyPlaybookOutputSchema = z.object({
  sales_targets: z.string(),
  product_terms: z.string(),
  signoff_steps: z.string(),
  // The SHA-256 digest of the company-playbook SKILL.md as served right now.
  // It changes only when one of the three texts changes.
  skill_digest: z.string(),
});
