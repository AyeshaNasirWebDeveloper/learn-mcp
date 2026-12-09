-- Step 07: the tenant registry, in D1 next to Better Auth's organization table.
-- One row per company that is NOT on the default plan. A company without a row
-- is on the "shared" tier (shared Neon tables + row-level security).
--   tier        'shared' or 'dedicated'
--   db_binding  for 'dedicated' only: the Hyperdrive binding of its own Neon
--               database (the router also checks it against an allowlist).
-- Why D1 and not Neon: the router must know WHERE a company's data lives
-- before it can open that database, and it reads this in the same query as
-- the membership check (src/tenant.ts). It holds no business data.
-- Creates one table only; nothing is dropped.
create table "tenant" (
  "org_id" text not null primary key references "organization" ("id") on delete cascade,
  "tier" text not null default 'shared' check ("tier" in ('shared', 'dedicated')),
  "db_binding" text,
  "created_at" text not null default (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  check (("tier" = 'shared' and "db_binding" is null)
      or ("tier" = 'dedicated' and "db_binding" is not null and "db_binding" glob 'HYPERDRIVE_[A-Z0-9_]*'))
);
