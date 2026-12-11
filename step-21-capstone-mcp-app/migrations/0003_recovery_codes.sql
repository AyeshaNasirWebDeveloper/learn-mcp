-- Single-use recovery codes for passkey account recovery. Only a keyed hash of
-- each code is stored, never the code. A new migration: 0001 and 0002 are applied
-- on staging and production and are never edited.
create table "recovery_code" ("id" text not null primary key, "userId" text not null references "user" ("id") on delete cascade, "codeHash" text not null unique, "usedAt" integer, "createdAt" integer not null);
create index "recovery_code_userId_idx" on "recovery_code" ("userId");
-- Failed recovery attempts per keyed hash of the email (so no email is stored).
-- Rows are written for every email submitted, known or not, so the response
-- cannot reveal which emails have accounts.
create table "recovery_attempt" ("keyHash" text not null primary key, "failures" integer not null, "windowStart" integer not null, "lockedUntil" integer not null default 0);
