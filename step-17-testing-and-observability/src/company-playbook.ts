// The company's playbook settings: sales targets, product terms and sign-off
// steps, stored in Neon (public.company_playbook, migration 0010) under forced
// row-level security on whichever database the tenant router chose.
//
// Every statement runs through the TenantDb of the verified caller's company
// (so app.tenant_id is set for the transaction) AND filters on org_id = $1
// from the verified tenant context. No function here takes a company id from
// anywhere else, and nothing is cached: the skill's digest must change the
// moment an admin saves, so the next skills/get reads the database.
//
// The three texts are plain DATA. This file never interprets them; the skill
// renderer (skills/company-playbook.ts) quotes them.
import type { Query, TenantDb } from "./db";
import type { TenantContext } from "./tenant";

export type PlaybookTexts = {
  sales_targets: string;
  product_terms: string;
  signoff_steps: string;
};

/** What a company that has saved nothing yet has. */
export const EMPTY_PLAYBOOK: Readonly<PlaybookTexts> = Object.freeze({
  sales_targets: "",
  product_terms: "",
  signoff_steps: "",
});

export const SELECT_PLAYBOOK_SQL = `
SELECT sales_targets, product_terms, signoff_steps
FROM public.company_playbook WHERE org_id = $1`;

export const UPSERT_PLAYBOOK_SQL = `
INSERT INTO public.company_playbook (org_id, sales_targets, product_terms, signoff_steps, updated_by, updated_at)
VALUES ($1, $2, $3, $4, $5, now())
ON CONFLICT (org_id) DO UPDATE
   SET sales_targets = EXCLUDED.sales_targets,
       product_terms = EXCLUDED.product_terms,
       signoff_steps = EXCLUDED.signoff_steps,
       updated_by = EXCLUDED.updated_by,
       updated_at = now()`;

function fromRow(row: Record<string, unknown> | undefined): PlaybookTexts {
  if (!row) return { ...EMPTY_PLAYBOOK };
  return {
    sales_targets: String(row.sales_targets ?? ""),
    product_terms: String(row.product_terms ?? ""),
    signoff_steps: String(row.signoff_steps ?? ""),
  };
}

/** Reads the caller's own playbook (empty texts if an admin has not saved one). */
export async function getCompanyPlaybook(ctx: TenantContext, db: TenantDb): Promise<PlaybookTexts> {
  const [rows] = await db.read([{ text: SELECT_PLAYBOOK_SQL, params: [ctx.orgId] }]);
  return fromRow(rows[0]);
}

export type PlaybookChange = Partial<PlaybookTexts>;

/** Saves a change (merged onto the current texts). The admin check is the caller's job. */
export async function updateCompanyPlaybook(
  ctx: TenantContext,
  db: TenantDb,
  change: PlaybookChange,
): Promise<PlaybookTexts> {
  return db.write(async (query: Query) => {
    const [current] = await query(SELECT_PLAYBOOK_SQL, [ctx.orgId]);
    const base = fromRow(current);
    const next: PlaybookTexts = {
      sales_targets: change.sales_targets ?? base.sales_targets,
      product_terms: change.product_terms ?? base.product_terms,
      signoff_steps: change.signoff_steps ?? base.signoff_steps,
    };
    await query(UPSERT_PLAYBOOK_SQL, [ctx.orgId, next.sales_targets, next.product_terms, next.signoff_steps, ctx.userId]);
    const [after] = await query(SELECT_PLAYBOOK_SQL, [ctx.orgId]);
    return fromRow(after);
  });
}
