// Per-company settings (book lesson 19.11: each company's own rules without
// per-company code). Stored in Neon (public.company_settings, migration 0007)
// under forced row-level security, on whichever database the tenant router
// chose, and cached in Workers KV under tenantKey(ctx, "settings") =
// "org:<orgId>:settings".
//
// Cache rules:
// - The key always comes from the verified context, so two companies can
//   never read or overwrite each other's entry.
// - Every update deletes the entry AFTER the database transaction commits, so
//   the next read reloads the new values. KV is eventually consistent, so
//   another location may serve the old values for up to the cache TTL; that is
//   acceptable for display settings and is why nothing security-relevant
//   (roles, membership, tier) is ever cached here.
// - What comes back from KV is validated with the same Zod schema; a bad or
//   foreign-looking entry is ignored and reloaded from the database.
import { z } from "zod";
import type { Query, TenantDb } from "./db";
import { tenantKey, type TenantContext } from "./tenant";

export const CACHE_TTL_SECONDS = 300;

export const companySettingsSchema = z.object({
  currency: z.string().regex(/^[A-Z]{3}$/),
  fiscal_year_start_month: z.number().int().min(1).max(12),
  sales_threshold: z.string().regex(/^\d{1,10}\.\d{2}$/),
  updated_at: z.string().nullable(),
  is_default: z.boolean(),
});
export type CompanySettings = z.infer<typeof companySettingsSchema>;

/** Used until an admin saves the company's own settings. */
export const DEFAULT_SETTINGS: CompanySettings = {
  currency: "PKR",
  fiscal_year_start_month: 7,
  sales_threshold: "100000.00",
  updated_at: null,
  is_default: true,
};

const cachedSchema = z.object({ orgId: z.string(), settings: companySettingsSchema });

export const SELECT_SETTINGS_SQL = `
SELECT currency, fiscal_year_start_month, sales_threshold::text AS sales_threshold,
       to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS updated_at
FROM public.company_settings WHERE org_id = $1`;

export const UPSERT_SETTINGS_SQL = `
INSERT INTO public.company_settings (org_id, currency, fiscal_year_start_month, sales_threshold, updated_by, updated_at)
VALUES ($1, $2, $3::smallint, $4::numeric, $5, now())
ON CONFLICT (org_id) DO UPDATE
   SET currency = EXCLUDED.currency,
       fiscal_year_start_month = EXCLUDED.fiscal_year_start_month,
       sales_threshold = EXCLUDED.sales_threshold,
       updated_by = EXCLUDED.updated_by,
       updated_at = now()`;

function fromRow(row: Record<string, unknown> | undefined): CompanySettings {
  if (!row) return DEFAULT_SETTINGS;
  return companySettingsSchema.parse({
    currency: String(row.currency),
    fiscal_year_start_month: Number(row.fiscal_year_start_month),
    sales_threshold: String(row.sales_threshold),
    updated_at: row.updated_at === null || row.updated_at === undefined ? null : String(row.updated_at),
    is_default: false,
  });
}

/** Reads the caller's settings: KV first, then the company's own database. */
export async function getCompanySettings(
  ctx: TenantContext,
  db: TenantDb,
  cache: KVNamespace,
): Promise<{ settings: CompanySettings; source: "cache" | "database" }> {
  const key = tenantKey(ctx, "settings");
  const cached = cachedSchema.safeParse(await cache.get(key, "json").catch(() => null));
  // The stored orgId must match too: a defence against a key-building bug.
  if (cached.success && cached.data.orgId === ctx.orgId) {
    return { settings: cached.data.settings, source: "cache" };
  }
  const [rows] = await db.read([{ text: SELECT_SETTINGS_SQL, params: [ctx.orgId] }]);
  const settings = fromRow(rows[0]);
  await cache.put(key, JSON.stringify({ orgId: ctx.orgId, settings }), { expirationTtl: CACHE_TTL_SECONDS });
  return { settings, source: "database" };
}

export type SettingsChange = {
  currency?: string;
  fiscal_year_start_month?: number;
  sales_threshold?: number;
};

/** Saves a change (merged onto the current values) and clears the cache entry. Admin check is the caller's job. */
export async function updateCompanySettings(
  ctx: TenantContext,
  db: TenantDb,
  cache: KVNamespace,
  change: SettingsChange,
): Promise<CompanySettings> {
  const saved = await db.write(async (query: Query) => {
    const [current] = await query(SELECT_SETTINGS_SQL, [ctx.orgId]);
    const base = fromRow(current);
    const next = {
      currency: change.currency ?? base.currency,
      month: change.fiscal_year_start_month ?? base.fiscal_year_start_month,
      threshold: change.sales_threshold !== undefined ? change.sales_threshold.toFixed(2) : base.sales_threshold,
    };
    await query(UPSERT_SETTINGS_SQL, [ctx.orgId, next.currency, next.month, next.threshold, ctx.userId]);
    const [after] = await query(SELECT_SETTINGS_SQL, [ctx.orgId]);
    return fromRow(after);
  });
  // After the commit: the next read anywhere reloads from the database.
  await cache.delete(tenantKey(ctx, "settings"));
  return saved;
}
