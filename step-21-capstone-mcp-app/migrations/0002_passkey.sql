-- Passkey (WebAuthn) credentials, added with the @better-auth/passkey plugin.
-- A new migration rather than an edit of 0001: 0001 is already applied on staging
-- and production, and applied migrations are never changed.
create table "passkey" ("id" text not null primary key, "name" text, "publicKey" text not null, "userId" text not null references "user" ("id") on delete cascade, "credentialID" text not null, "counter" integer not null, "deviceType" text not null, "backedUp" integer not null, "transports" text, "createdAt" date, "aaguid" text);
create index "passkey_userId_idx" on "passkey" ("userId");
create index "passkey_credentialID_idx" on "passkey" ("credentialID");
